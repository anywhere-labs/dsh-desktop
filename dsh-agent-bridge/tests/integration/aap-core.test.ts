import {
  AapError,
  AgentDescriptorSchema,
  SnapshotSchema,
  TimelineSliceSchema,
  applyWatchEvent,
  mergeTimelineSlice,
  type ClientSessionView,
  type WatchEvent,
} from '@anywhere-labs/aap'
import SessionTitle from '@deepseek-ai/dsh-session-title'
import assert from 'node:assert/strict'
import test from 'node:test'
import { DshAapHandler } from '../../src/aap/handler.js'
import { DshHost } from '../../src/host/dsh-host.js'
import { InteractionHub } from '../../src/host/interactions.js'
import { silentLog } from '../../src/host/log.js'
import { modelValue, OPTION } from '../../src/host/options.js'
import { startHost } from '../fixtures/host.js'

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`)
}

test('AAP core: discovery, inspect_context cascade, session lifecycle, snapshot/pagination, watch and non-interrupting unsubscribe', async () => {
  const fixture = await startHost()
  await fixture.ctx.plugin(SessionTitle, { fallbackMaxWords: 10, fallbackMaxBytes: 100, maxTitleBytes: 200 }).await()
  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog, { runtimeVersion: '0.2.3-test', bridgeVersion: '1.0.0' })

  try {
    // 1. Agent discovery & watch_agents first-frame snapshot
    const { agents } = await handler.getAgents({}, {})
    assert.equal(agents.length, 1)
    AgentDescriptorSchema.parse(agents[0])
    assert.equal(agents[0]!.id, 'dsh')
    assert.equal(agents[0]!.status, 'ready')

    const watchAgentsAc = new AbortController()
    for await (const ev of handler.watchAgents({}, { signal: watchAgentsAc.signal })) {
      assert.equal(ev.type, 'agents_snapshot')
      assert.equal(ev.agents.length, 1)
      watchAgentsAc.abort()
    }

    // 2. Pre-session inspect_context cascading model -> effort & vision capability
    const ctxDefault = await handler.inspectContext({ cwd: fixture.workspace }, {})
    assert.equal(ctxDefault.capabilities.input_image.available, true)
    assert.equal(ctxDefault.capabilities.rewind.supported, false)

    const ctxThinking = await handler.inspectContext({
      cwd: fixture.workspace,
      draft_selections: { [OPTION.model]: modelValue({ provider: 'test', model: 'thinking' }) },
    }, {})
    assert.equal(ctxThinking.capabilities.input_image.available, false)
    assert.equal(ctxThinking.capabilities.input_image.reason, 'model_no_vision')
    const effortSel = ctxThinking.selections.find(s => s.id === OPTION.effort)
    assert.ok(effortSel, 'thinking model should expose reasoning_effort selection')
    assert.deepEqual(effortSel.options?.map(o => o.value), ['low', 'high'])

    // 3. Idempotent createSession by client_request_id + rename + multi-turn conversation
    const created1 = await handler.createSession({ client_request_id: 'req-create-1', cwd: fixture.workspace, title: '初始标题' }, {})
    const created2 = await handler.createSession({ client_request_id: 'req-create-1', cwd: fixture.workspace, title: '初始标题' }, {})
    assert.equal(created1.session.id, created2.session.id)
    assert.equal(created1.session.title, '初始标题')
    const sessionId = created1.session.id

    const renamed = await handler.renameSession({ session_id: sessionId, title: '  核心联调会话  ' }, {})
    assert.equal(renamed.session.title, '核心联调会话')

    // Create another session with initial_send atomically
    const withInitial = await handler.createSession({
      cwd: fixture.workspace,
      initial_send: { client_msg_id: 'cmsg-initial', parts: [{ type: 'text', text: '首轮问好' }] },
    }, {})
    assert.equal(withInitial.send_result?.outcome, 'started')
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: withInitial.session.id, max_turns: 5 }, {})
      return snap.turns.length === 1 && snap.turns[0]?.status === 'completed' && snap.session.status === 'idle'
    })
    await handler.deleteSession({ session_id: withInitial.session.id }, {})

    for (let i = 1; i <= 3; i++) {
      const r1 = await handler.send({
        session_id: sessionId,
        client_msg_id: `cmsg-${i}`,
        parts: [{ type: 'text', text: `第 ${i} 轮你好` }],
      }, {})
      const r2 = await handler.send({
        session_id: sessionId,
        client_msg_id: `cmsg-${i}`,
        parts: [{ type: 'text', text: `第 ${i} 轮你好` }],
      }, {})
      assert.deepEqual(r1, r2, 'duplicate client_msg_id must be idempotent')
      await waitFor(async () => {
        const snap = await handler.getSnapshot({ session_id: sessionId, max_turns: 10 }, {})
        return snap.turns.length >= i && snap.turns.at(-1)?.status === 'completed' && snap.session.status === 'idle'
      })
    }

    // 4. Bounded tail Snapshot + native backwards pagination + epoch_mismatch
    const tailSnap = await handler.getSnapshot({ session_id: sessionId, max_turns: 2 }, {})
    SnapshotSchema.parse(tailSnap)
    assert.equal(tailSnap.turns.length, 2)
    assert.equal(tailSnap.has_more, true)
    assert.ok(tailSnap.turns[0]!.seq < tailSnap.turns[1]!.seq)

    const older = await handler.getTimeline({
      session_id: sessionId,
      epoch: tailSnap.epoch,
      before_turn_seq: tailSnap.turns[0]!.seq,
      max_turns: 2,
    }, {})
    TimelineSliceSchema.parse(older)
    assert.equal(older.turns.length, 1)
    assert.ok(older.turns[0]!.seq < tailSnap.turns[0]!.seq)
    assert.equal(older.has_more, false)

    // Invariant #2 & #4: merging backwards slice into snapshot reproduces full history
    let mergedView = applyWatchEvent(undefined, { type: 'snapshot', snapshot: tailSnap })!
    mergedView = mergeTimelineSlice(mergedView, older)
    assert.equal(mergedView.turns.length, 3)
    assert.equal(mergedView.has_more, false)

    // Invariant #2 & #4: streaming draft item_upsert preserves item.id on commit and backfills stable_id
    const streamAc = new AbortController()
    const streamEvents: WatchEvent[] = []
    let draftItemId: string | undefined
    let committedItemId: string | undefined
    let committedStableId: string | undefined
    let openedMidway = false
    const streamWatch = (async () => {
      for await (const ev of handler.watchSession({ session_id: sessionId, max_turns: 10 }, { signal: streamAc.signal })) {
        streamEvents.push(ev)
        if (ev.type === 'item_upsert' && ev.item.type === 'message') {
          const text = ev.item.parts.map(p => p.type === 'text' ? p.text : '').join('')
          if (!ev.item.stable_id && text.includes('你好前半')) {
            draftItemId = ev.item.id
            if (!openedMidway) {
              openedMidway = true
              fixture.adapter.midway.open()
            }
          } else if (ev.item.stable_id && text.includes('后半')) {
            committedItemId = ev.item.id
            committedStableId = ev.item.stable_id
            streamAc.abort()
          }
        }
      }
    })()

    await waitFor(() => streamEvents.some(ev => ev.type === 'snapshot'))
    await handler.send({ session_id: sessionId, client_msg_id: 'cmsg-seg', parts: [{ type: 'text', text: '分段' }] }, {})
    await streamWatch
    assert.ok(draftItemId, 'streaming draft should emit item_upsert before commit')
    assert.equal(committedItemId, draftItemId, 'committed assistant message must reuse draft item.id')
    assert.ok(committedStableId, 'committed assistant message must backfill stable_id')
    await waitFor(async () => (await handler.getSession({ session_id: sessionId }, {})).session.status === 'idle')

    await assert.rejects(
      () => handler.getTimeline({ session_id: sessionId, epoch: 'wrong-epoch', before_turn_seq: tailSnap.turns[0]!.seq, max_turns: 2 }, {}),
      (err: unknown) => err instanceof AapError && err.code === 'epoch_mismatch',
    )

    // 5. Fork at specific historical turn (turn 1) & verify forked session history stops at turn 1
    const firstTurnId = older.turns[0]!.id
    const forked = await handler.forkSession({ session_id: sessionId, upto_turn_id: firstTurnId }, {})
    assert.notEqual(forked.session.id, sessionId)
    assert.equal(forked.session.forked_from?.session_id, sessionId)
    assert.equal(forked.session.forked_from?.turn_id, firstTurnId)
    const forkedSnap = await handler.getSnapshot({ session_id: forked.session.id, max_turns: 10 }, {})
    assert.equal(forkedSnap.turns.length, 1)

    // 6. Watch stream live reduction + Invariant #7 (unsubscribing watch MUST NOT interrupt running turn)
    const watchAc = new AbortController()
    let liveView: ClientSessionView | undefined
    const watchDone = (async () => {
      for await (const ev of handler.watchSession({ session_id: sessionId, max_turns: 10 }, { signal: watchAc.signal })) {
        liveView = applyWatchEvent(liveView, ev)
        if (liveView?.session.status === 'running' && liveView.turns.length >= 5) {
          watchAc.abort()
        }
      }
    })()

    const holdRes = await handler.send({
      session_id: sessionId,
      client_msg_id: 'cmsg-hold',
      parts: [{ type: 'text', text: '等待' }],
    }, {})
    assert.equal(holdRes.outcome, 'started')
    await watchDone

    // Session MUST still be running after the observer disconnected!
    const { session: stillRunning } = await handler.getSession({ session_id: sessionId }, {})
    assert.equal(stillRunning.status, 'running')

    // Explicit interrupt stops the running turn
    await handler.interrupt({ session_id: sessionId }, {})
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sessionId, max_turns: 10 }, {})
      return snap.session.status === 'idle' && snap.turns.at(-1)?.status === 'interrupted'
    })

    // 7. watchSessions receives snapshot + live upsert + delete when archiving forked session
    const watchSessionsAc = new AbortController()
    const sessionEvents: string[] = []
    const watchSessionsDone = (async () => {
      for await (const ev of handler.watchSessions({ cwd: fixture.workspace }, { signal: watchSessionsAc.signal })) {
        sessionEvents.push(ev.type)
        if (ev.type === 'session_deleted' && ev.session_id === forked.session.id) {
          watchSessionsAc.abort()
        }
      }
    })()

    await waitFor(() => sessionEvents.includes('sessions_snapshot'))
    await handler.deleteSession({ session_id: forked.session.id }, {})
    await watchSessionsDone
    assert.equal(sessionEvents[0], 'sessions_snapshot')
    assert.ok(sessionEvents.includes('session_deleted'))

    const listed = await handler.getSessions({ cwd: fixture.workspace }, {})
    assert.ok(listed.sessions.some(s => s.id === sessionId))
    assert.ok(!listed.sessions.some(s => s.id === forked.session.id))
  } finally {
    handler.close()
    await hub.close()
    await fixture.close()
  }
})

test('AAP core: reopening existing session and paginating backwards preserve session.updated_at', async () => {
  const fixture = await startHost()
  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler1 = new DshAapHandler(host, hub, silentLog, { runtimeVersion: '0.2.3-test', bridgeVersion: '1.0.0' })
  let handler2: DshAapHandler | undefined

  try {
    const created = await handler1.createSession({ cwd: fixture.workspace }, {})
    const sessionId = created.session.id
    const totalTurns = 12
    for (let i = 1; i <= totalTurns; i++) {
      await handler1.send({
        session_id: sessionId,
        client_msg_id: `preserve-turn-${i}`,
        parts: [{ type: 'text', text: `历史第 ${i} 轮` }],
      }, {})
      await waitFor(async () => {
        const snap = await handler1.getSnapshot({ session_id: sessionId, max_turns: totalTurns }, {})
        return snap.turns.length >= i && snap.turns.at(-1)?.status === 'completed' && snap.session.status === 'idle'
      })
    }
    handler1.close()

    // Ensure wall clock advances past the session's persisted updated_at before reopening
    await new Promise(resolve => setTimeout(resolve, 60))

    handler2 = new DshAapHandler(host, hub, silentLog, { runtimeVersion: '0.2.3-test', bridgeVersion: '1.0.0' })
    const listedBefore = await handler2.getSessions({ cwd: fixture.workspace }, {})
    const existing = listedBefore.sessions.find(s => s.id === sessionId)
    assert.ok(existing, 'persisted session must appear in getSessions')
    const persistedUpdatedAt = existing.updated_at

    await new Promise(resolve => setTimeout(resolve, 40))

    // Opening via getSnapshot hydrates from DSH without touching updated_at
    const snap = await handler2.getSnapshot({ session_id: sessionId, max_turns: 1 }, {})
    assert.equal(snap.session.updated_at, persistedUpdatedAt, 'getSnapshot hydration must preserve updated_at')
    assert.equal(snap.has_more, true)
    assert.equal((await handler2.getSession({ session_id: sessionId }, {})).session.updated_at, persistedUpdatedAt)

    // Paginating backwards through all turns must keep updated_at unchanged
    let oldestSeq = snap.turns[0]!.seq
    let loadedTurns = snap.turns.length
    let hasMore: boolean = snap.has_more
    while (hasMore) {
      const page = await handler2.getTimeline({
        session_id: sessionId,
        epoch: snap.epoch,
        before_turn_seq: oldestSeq,
        max_turns: 4,
      }, {})
      assert.ok(page.turns.length > 0, 'backwards pagination should return older turns while has_more is true')
      loadedTurns += page.turns.length
      oldestSeq = page.turns[0]!.seq
      hasMore = page.has_more
      assert.equal(
        (await handler2.getSession({ session_id: sessionId }, {})).session.updated_at,
        persistedUpdatedAt,
        'getTimeline backwards pagination must preserve updated_at',
      )
    }
    assert.equal(loadedTurns, totalTurns)

    // Opening watchSession must also preserve updated_at
    const watchAc = new AbortController()
    for await (const ev of handler2.watchSession({ session_id: sessionId, max_turns: 2 }, { signal: watchAc.signal })) {
      assert.equal(ev.type, 'snapshot')
      assert.equal(ev.snapshot.session.updated_at, persistedUpdatedAt)
      watchAc.abort()
    }

    const listedAfter = await handler2.getSessions({ cwd: fixture.workspace }, {})
    assert.equal(listedAfter.sessions.find(s => s.id === sessionId)?.updated_at, persistedUpdatedAt)
  } finally {
    handler1.close()
    handler2?.close()
    await hub.close()
    await fixture.close()
  }
})

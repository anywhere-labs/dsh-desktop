import { AapError, InteractionSchema, SnapshotSchema, type WatchEvent } from '@anywhere-labs/aap'
import { randomUUID } from 'node:crypto'
import { stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { DshAapHandler } from '../../src/aap/handler.js'
import { DshHost } from '../../src/host/dsh-host.js'
import { interactionPeer } from '../../src/host/interaction-stream.js'
import { InteractionHub } from '../../src/host/interactions.js'
import { silentLog } from '../../src/host/log.js'
import { modelValue, OPTION } from '../../src/host/options.js'
import { record } from '../../src/host/types.js'
import { startHost } from '../fixtures/host.js'

/** Valid 1x1 red PNG bytes (67 bytes). */
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`)
}

test('AAP Invariant #5: concurrent send idempotency, unified UserItem echo, queue, cancelQueued, promoteQueued and steer', async () => {
  const fixture = await startHost()
  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog)

  try {
    const { session } = await handler.createSession({ cwd: fixture.workspace }, {})
    const sid = session.id

    // 1. Concurrent + sequential duplicate send with the same client_msg_id
    const [r1, r2] = await Promise.all([
      handler.send({ session_id: sid, client_msg_id: 'cmsg-idem-1', parts: [{ type: 'text', text: '测试幂等' }] }, {}),
      handler.send({ session_id: sid, client_msg_id: 'cmsg-idem-1', parts: [{ type: 'text', text: '测试幂等' }] }, {}),
    ])
    const r3 = await handler.send({ session_id: sid, client_msg_id: 'cmsg-idem-1', parts: [{ type: 'text', text: '测试幂等' }] }, {})
    assert.equal(r1.outcome, 'started')
    assert.deepEqual(r1, r2)
    assert.deepEqual(r1, r3)

    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
      return snap.session.status === 'idle' && snap.turns.length === 1 && snap.turns[0]?.status === 'completed'
    })

    const snap1 = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
    const userItems1 = snap1.turns[0]!.items.filter(it => it.type === 'user')
    assert.equal(userItems1.length, 1, 'same client_msg_id must produce exactly one UserItem')
    assert.equal(userItems1[0]!.id, r1.item_id, 'SendResult.item_id must match UserItem.id')
    assert.equal(userItems1[0]!.type === 'user' && userItems1[0]!.client_msg_id, 'cmsg-idem-1')
    assert.ok(userItems1[0]!.stable_id, 'DSH commit must backfill stable_id on UserItem')

    // 2. Start a holding turn ("等待"), queue messages, cancel one, promote via interrupt_and_send
    const holdRes = await handler.send({ session_id: sid, client_msg_id: 'cmsg-hold-1', parts: [{ type: 'text', text: '等待' }] }, {})
    assert.equal(holdRes.outcome, 'started')
    await waitFor(async () => (await handler.getSession({ session_id: sid }, {})).session.status === 'running')

    const q1 = await handler.send({ session_id: sid, client_msg_id: 'cmsg-q1', parts: [{ type: 'text', text: '待取消消息' }], delivery: 'queue' }, {})
    assert.equal(q1.outcome, 'queued')
    assert.ok(q1.queue_id)

    const q2 = await handler.send({ session_id: sid, client_msg_id: 'cmsg-q2', parts: [{ type: 'text', text: '插队执行' }], delivery: 'auto' }, {})
    assert.equal(q2.outcome, 'queued')
    assert.notEqual(q1.queue_id, q2.queue_id)

    await waitFor(async () => (await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})).queued.length === 2)

    // Cancel q1 and verify not_found on cancelling a nonexistent queue_id
    await handler.cancelQueued({ session_id: sid, queue_id: q1.queue_id }, {})
    await waitFor(async () => (await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})).queued.length === 1)
    await assert.rejects(
      () => handler.cancelQueued({ session_id: sid, queue_id: 'nonexistent-queue-id' }, {}),
      (err: unknown) => err instanceof AapError && err.code === 'not_found',
    )

    // Promote q2 via interrupt_and_send: interrupts holding turn and runs q2 to completion
    const promoted = await handler.promoteQueued({ session_id: sid, queue_id: q2.queue_id, mode: 'interrupt_and_send' }, {})
    assert.equal(promoted.outcome, 'started')
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      return snap.session.status === 'idle' && snap.turns.length >= 3 && snap.turns.at(-1)?.status === 'completed'
    })
    const snapAfterPromote = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
    assert.equal(snapAfterPromote.queued.length, 0)
    assert.equal(snapAfterPromote.turns[1]?.status, 'interrupted')
    assert.equal(snapAfterPromote.turns[2]?.status, 'completed')

    // 3. Direct mid-turn steer + promoteQueued(mode: 'steer') during segmented turn
    const segRes = await handler.send({ session_id: sid, client_msg_id: 'cmsg-seg-1', parts: [{ type: 'text', text: '分段' }] }, {})
    assert.equal(segRes.outcome, 'started')
    await waitFor(() => fixture.adapter.midway.reached > 0)

    const steered = await handler.send({
      session_id: sid,
      client_msg_id: 'cmsg-steer-1',
      parts: [{ type: 'text', text: '中途补充' }],
      delivery: 'steer',
    }, {})
    assert.equal(steered.outcome, 'steered')

    const qSteer = await handler.send({
      session_id: sid,
      client_msg_id: 'cmsg-qsteer-1',
      parts: [{ type: 'text', text: '排队转插话' }],
      delivery: 'queue',
    }, {})
    assert.equal(qSteer.outcome, 'queued')
    const promotedSteer = await handler.promoteQueued({ session_id: sid, queue_id: qSteer.queue_id, mode: 'steer' }, {})
    assert.equal(promotedSteer.outcome, 'steered')

    fixture.adapter.midway.open()
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      return snap.session.status === 'idle' && snap.turns.at(-1)?.status === 'completed'
    })
    const finalSnap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
    const segTurn = finalSnap.turns.at(-1)!
    const steeredItems = segTurn.items.filter(it => it.type === 'user' && it.client_msg_id === 'cmsg-steer-1')
    assert.equal(steeredItems.length, 1, 'steered client_msg_id must have exactly one UserItem')
    assert.equal(steeredItems[0]!.id, steered.item_id)
  } finally {
    handler.close()
    await hub.close()
    await fixture.close()
  }
})

test('AAP selections cascade (model -> effort + input_image), preset locking after first turn, and runCommand', async () => {
  const fixture = await startHost()
  fixture.ctx.commands.register({
    name: 'ping',
    description: 'Return pong notice.',
    handler({ rawInput }) {
      return { kind: 'success', text: rawInput ? `pong:${rawInput.trim()}` : 'pong' }
    },
  })
  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog)

  try {
    const { session } = await handler.createSession({ cwd: fixture.workspace }, {})
    const sid = session.id

    // Before first turn, preset is selectable and can be switched from standard -> minimal
    const initialPreset = session.selections.find(s => s.id === OPTION.preset)
    assert.ok(initialPreset)
    assert.notEqual(initialPreset.disabled, true)

    const afterPreset = await handler.setSelections({ session_id: sid, values: { [OPTION.preset]: 'minimal' } }, {})
    assert.equal(afterPreset.selections.find(s => s.id === OPTION.preset)?.value, 'minimal')

    // Cascade model -> thinking: effort appears, input_image becomes unavailable (model_no_vision)
    const watchAc = new AbortController()
    const upserts: WatchEvent[] = []
    const watchTask = (async () => {
      for await (const ev of handler.watchSession({ session_id: sid, max_turns: 5 }, { signal: watchAc.signal })) {
        upserts.push(ev)
        if (ev.type === 'session_upsert' && ev.session.capabilities.input_image.reason === 'model_no_vision') {
          watchAc.abort()
        }
      }
    })()
    await waitFor(() => upserts.some(e => e.type === 'snapshot'))

    const cascaded = await handler.setSelections({
      session_id: sid,
      values: { [OPTION.model]: modelValue({ provider: 'test', model: 'thinking' }) },
    }, {})
    await watchTask
    const effort = cascaded.selections.find(s => s.id === OPTION.effort)
    assert.ok(effort)
    assert.deepEqual(effort.options?.map(o => o.value), ['low', 'high'])
    assert.equal(effort.value, 'low')

    const afterEffort = await handler.setSelections({ session_id: sid, values: { [OPTION.effort]: 'high' } }, {})
    assert.equal(afterEffort.selections.find(s => s.id === OPTION.effort)?.value, 'high')

    const { session: updatedSession } = await handler.getSession({ session_id: sid }, {})
    assert.equal(updatedSession.capabilities.input_image.available, false)
    assert.equal(updatedSession.capabilities.input_image.reason, 'model_no_vision')

    // Unknown selection key throws invalid_argument
    await assert.rejects(
      () => handler.setSelections({ session_id: sid, values: { unknown_key: 'x' } }, {}),
      (err: unknown) => err instanceof AapError && err.code === 'invalid_argument',
    )

    // Action commands run via runCommand
    const pingRes = await handler.runCommand({ session_id: sid, command_id: 'ping', args: 'hello' }, {})
    assert.equal(pingRes.notice, 'pong:hello')

    // Cancelling /wait via AbortSignal stops the command cleanly
    const cmdAc = new AbortController()
    const waitCmd = handler.runCommand({ session_id: sid, command_id: 'wait' }, { signal: cmdAc.signal })
    await waitFor(() => fixture.waits.started === 1)
    cmdAc.abort()
    await assert.rejects(
      () => waitCmd,
      (err: unknown) => err instanceof AapError && err.code === 'cancelled',
    )
    assert.equal(fixture.waits.stopped, 1)

    await assert.rejects(
      () => handler.runCommand({ session_id: sid, command_id: 'does_not_exist' }, {}),
      (err: unknown) => err instanceof AapError && err.code === 'not_found',
    )

    // After first turn starts, preset is locked (disabled: true) and cannot be changed
    await handler.send({ session_id: sid, client_msg_id: 'cmsg-lock-1', parts: [{ type: 'text', text: '锁定模式' }] }, {})
    await waitFor(async () => (await handler.getSession({ session_id: sid }, {})).session.status === 'idle')

    const lockedSession = (await handler.getSession({ session_id: sid }, {})).session
    assert.equal(lockedSession.selections.find(s => s.id === OPTION.preset)?.disabled, true)
    await assert.rejects(
      () => handler.setSelections({ session_id: sid, values: { [OPTION.preset]: 'standard' } }, {}),
      (err: unknown) => err instanceof AapError && err.code === 'invalid_argument',
    )
  } finally {
    handler.close()
    await hub.close()
    await fixture.close()
  }
})

test('AAP Invariant #8: local host-path image and file attachments transfer zero base64 over AAP frames', async () => {
  const fixture = await startHost()
  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog)

  try {
    const imgPath = join(fixture.workspace, 'pixel.png')
    const binPath = join(fixture.workspace, 'report.bin')
    await writeFile(imgPath, Buffer.from(PNG_1X1_BASE64, 'base64'))
    await writeFile(binPath, Buffer.from('hello-binary-payload-12345', 'utf8'))

    const { session } = await handler.createSession({ cwd: fixture.workspace }, {})
    const sid = session.id

    // Relative / nonexistent paths rejected
    await assert.rejects(
      () => handler.send({
        session_id: sid,
        client_msg_id: 'cmsg-rel',
        parts: [{ type: 'attachment', path: 'relative/pixel.png' }],
      }, {}),
      (err: unknown) => err instanceof AapError && err.code === 'invalid_argument',
    )

    // Send image + binary file by local host filesystem path
    const res = await handler.send({
      session_id: sid,
      client_msg_id: 'cmsg-att-1',
      parts: [
        { type: 'text', text: '请查看附件' },
        { type: 'attachment', path: imgPath, media_type: 'image/png', name: 'pixel.png' },
        { type: 'attachment', path: binPath, media_type: 'application/octet-stream', name: 'report.bin' },
      ],
    }, {})
    assert.equal(res.outcome, 'started')

    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
      return snap.session.status === 'idle' && snap.turns[0]?.status === 'completed'
    })

    const snap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
    SnapshotSchema.parse(snap)
    const serialized = JSON.stringify(snap)
    assert.ok(!serialized.includes(PNG_1X1_BASE64), 'AAP snapshot must never inline base64 bytes')

    const userItem = snap.turns[0]!.items.find(it => it.type === 'user')
    assert.ok(userItem && userItem.type === 'user')
    const attachments = userItem.parts.filter(p => p.type === 'attachment')
    assert.equal(attachments.length, 2)

    const imgPart = attachments.find(p => p.name === 'pixel.png')
    const filePart = attachments.find(p => p.name === 'report.bin')
    assert.ok(imgPart && imgPart.type === 'attachment')
    assert.ok(filePart && filePart.type === 'attachment')
    assert.equal(imgPart.media_type, 'image/png')
    assert.ok(imgPart.path.startsWith('/'), 'stored image must resolve to an absolute host path')
    assert.ok(filePart.path.startsWith('/'), 'stored file must resolve to an absolute host path')
    assert.ok((await stat(imgPart.path)).isFile(), 'resolved image path must exist on host filesystem')
    assert.ok((await stat(filePart.path)).isFile(), 'resolved file path must exist on host filesystem')

    // Switch to non-vision model: sending image must be rejected with unsupported_capability
    await handler.setSelections({
      session_id: sid,
      values: { [OPTION.model]: modelValue({ provider: 'test', model: 'thinking' }) },
    }, {})
    await assert.rejects(
      () => handler.send({
        session_id: sid,
        client_msg_id: 'cmsg-no-vision',
        parts: [{ type: 'attachment', path: imgPath, media_type: 'image/png' }],
      }, {}),
      (err: unknown) => err instanceof AapError && err.code === 'unsupported_capability',
    )
  } finally {
    handler.close()
    await hub.close()
    await fixture.close()
  }
})

test('AAP Invariants #1 & #3: stateful interaction across client reconnect, concurrent interact race, question form, and DSH Desktop arbitration', async () => {
  const fixture = await startHost()
  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog)

  try {
    await waitFor(() => hub.available.approvals && hub.available.questions)
    const { session } = await handler.createSession({ cwd: fixture.workspace }, {})
    const sid = session.id

    // 1. Tool approval ("调用工具"): Client A sees interaction then disconnects; Client B resolves; concurrent Client C gets interaction_closed
    const clientAAc = new AbortController()
    let seenInteractionId: string | undefined
    const clientAWatch = (async () => {
      for await (const ev of handler.watchSession({ session_id: sid, max_turns: 10 }, { signal: clientAAc.signal })) {
        if (ev.type === 'interactions_upsert' && ev.interactions.length > 0) {
          seenInteractionId = ev.interactions[0]!.id
          clientAAc.abort()
        }
      }
    })()

    await handler.send({ session_id: sid, client_msg_id: 'cmsg-tool-1', parts: [{ type: 'text', text: '调用工具' }] }, {})
    await clientAWatch
    assert.ok(seenInteractionId, 'Client A should observe pending approval interaction')

    // Client A is now disconnected; Client B fetches snapshot and still sees the pending interaction (Invariant #1)
    const snapB = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
    SnapshotSchema.parse(snapB)
    assert.equal(snapB.session.status, 'waiting_interaction')
    assert.equal(snapB.session.pending_interaction_count, 1)
    assert.equal(snapB.interactions.length, 1)
    const interaction = snapB.interactions[0]!
    InteractionSchema.parse(interaction)
    assert.equal(interaction.id, seenInteractionId)
    assert.equal(interaction.role, 'permission')
    assert.equal(interaction.blocking, true)

    // Two concurrent clients click simultaneously: first wins, second gets interaction_closed (Invariant #3)
    const [resB, resC] = await Promise.allSettled([
      handler.interact({ session_id: sid, interaction_id: interaction.id, action_id: 'allow_once' }, {}),
      handler.interact({ session_id: sid, interaction_id: interaction.id, action_id: 'reject' }, {}),
    ])
    const fulfilled = [resB, resC].filter(r => r.status === 'fulfilled')
    const rejected = [resB, resC].filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
    assert.ok(rejected[0]!.reason instanceof AapError && rejected[0]!.reason.code === 'interaction_closed')

    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      return snap.session.status === 'idle' && snap.turns[0]?.status === 'completed'
    })
    const completedToolSnap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
    assert.equal(completedToolSnap.interactions.length, 0)
    const msgText = completedToolSnap.turns[0]!.items
      .filter(it => it.type === 'message')
      .flatMap(it => it.parts)
      .map(p => p.type === 'text' ? p.text : '')
      .join('')
    assert.ok(msgText.includes('工具完成'))

    // 2. Ask user question ("提问"): invalid form input leaves interaction open; valid form resolves
    await handler.send({ session_id: sid, client_msg_id: 'cmsg-ask-1', parts: [{ type: 'text', text: '提问' }] }, {})
    await waitFor(async () => (await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})).interactions.length === 1)

    const qSnap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
    const qInt = qSnap.interactions[0]!
    InteractionSchema.parse(qInt)
    assert.equal(qInt.role, 'question')

    // Missing required field `notes` -> invalid_argument AND interaction remains open
    await assert.rejects(
      () => handler.interact({ session_id: sid, interaction_id: qInt.id, action_id: 'submit', input: { mode: '标准' } }, {}),
      (err: unknown) => err instanceof AapError && err.code === 'invalid_argument',
    )
    assert.equal((await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})).interactions.length, 1)

    // Valid answer resolves interaction and completes turn
    const answered = await handler.interact({
      session_id: sid,
      interaction_id: qInt.id,
      action_id: 'submit',
      input: { mode: '快速', notes: '保留日志' },
    }, {})
    assert.deepEqual(answered, { resolved: true })

    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      return snap.session.status === 'idle' && snap.turns.length === 2 && snap.turns[1]?.status === 'completed'
    })

    // 3. DSH Desktop answering first automatically closes AAP interaction & late AAP caller receives interaction_closed
    const desktopAbort = new AbortController()
    let desktopClientId: string | undefined
    const open = fixture.ctx.typertGateway.wireStream.open as (...args: unknown[]) => Promise<AsyncIterable<unknown>>
    const desktopStreamTask = (async () => {
      const stream = await Reflect.apply(open, fixture.ctx.typertGateway.wireStream, [
        '$events', { args: {} }, (async function* () {})(), interactionPeer(fixture.ctx.connection), desktopAbort.signal,
      ])
      for await (const raw of stream) {
        const frame = record(raw)
        if (frame.type === 'ready' && typeof frame.clientId === 'string') {
          desktopClientId = frame.clientId
        } else if (frame.type === 'waterfall' && frame.event === 'approval/request' && typeof frame.eventId === 'string') {
          // Wait briefly until AAP has observed the pending interaction, then answer from DSH Desktop!
          const evId = frame.eventId
          void (async () => {
            await waitFor(async () => (await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})).interactions.some(i => i.id === evId))
            const fetchHandler = fixture.ctx.connection.createSharedFetchHandler('/api')
            const req = new Request('http://127.0.0.1/api/$events/result', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                type: 'client-request',
                rpcId: randomUUID(),
                method: '$events/result',
                payload: { args: { clientId: desktopClientId, eventId: evId, outcome: { kind: 'result', value: 'allowed-once' } } },
              }),
            })
            await Reflect.apply(fetchHandler.fetch, fetchHandler, [req, interactionPeer(fixture.ctx.connection)])
          })()
        }
      }
    })().catch(() => undefined)

    await waitFor(() => desktopClientId !== undefined)

    let desktopWonInteractionId: string | undefined
    const watchDesktopAc = new AbortController()
    const watchDesktop = (async () => {
      for await (const ev of handler.watchSession({ session_id: sid, max_turns: 10 }, { signal: watchDesktopAc.signal })) {
        if (ev.type === 'interactions_upsert' && ev.interactions.length > 0 && !desktopWonInteractionId) {
          desktopWonInteractionId = ev.interactions[0]!.id
        } else if (ev.type === 'interactions_upsert' && ev.interactions.length === 0 && desktopWonInteractionId) {
          watchDesktopAc.abort()
        }
      }
    })()

    await handler.send({ session_id: sid, client_msg_id: 'cmsg-desktop-1', parts: [{ type: 'text', text: '调用工具' }] }, {})
    await watchDesktop
    assert.ok(desktopWonInteractionId)

    // Late AAP interact call MUST receive interaction_closed!
    await assert.rejects(
      () => handler.interact({ session_id: sid, interaction_id: desktopWonInteractionId!, action_id: 'allow_once' }, {}),
      (err: unknown) => err instanceof AapError && err.code === 'interaction_closed',
    )

    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      return snap.session.status === 'idle' && snap.turns.length === 3 && snap.turns[2]?.status === 'completed'
    })
    desktopAbort.abort()
    await desktopStreamTask
  } finally {
    handler.close()
    await hub.close()
    await fixture.close()
  }
})

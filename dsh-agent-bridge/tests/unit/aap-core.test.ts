import {
  AapError,
  AapSessionEngine,
  AgentDescriptorSchema,
  SelectionSchema,
  SessionCapabilitiesSchema,
  TurnSchema,
  applyWatchEvent,
  mergeTimelineSlice,
  type ClientSessionView,
  type WatchEvent,
} from '@anywhere-labs/aap'
import type { SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller'
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildAgentCapabilities, buildSessionCapabilities } from '../../src/aap/capabilities.js'
import { buildCommands, buildSelections, resolveDraftState } from '../../src/aap/selections.js'
import { DshSessionTrack } from '../../src/aap/session-track.js'
import { DshTimelineProjector, dshBlocksToAapParts, dshInboxToQueued, dshTodosToChecklist } from '../../src/aap/timeline.js'
import type { DshHost } from '../../src/host/dsh-host.js'
import { silentLog } from '../../src/host/log.js'
import { modelValue, OPTION } from '../../src/host/options.js'

const CATALOG: ModelCatalog = {
  default: { provider: 'demo', model: 'text' },
  routableProviders: ['demo'],
  failures: [],
  groups: [{
    id: 'demo',
    name: 'Demo',
    models: [
      { id: 'text', name: 'Text' },
      {
        id: 'thinking',
        name: 'Thinking',
        reasoning: {
          defaultEffort: 'low',
          efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
        },
      },
    ],
  }],
}

test('AAP capabilities reflect session status, vision support and unsupported rewind', () => {
  const agentCaps = buildAgentCapabilities(true)
  assert.equal(agentCaps.inspect_context.available, true)

  const idleCaps = buildSessionCapabilities({
    status: 'idle',
    canRename: true,
    hasAttachments: true,
    modelAcceptsImage: false,
    hasFileUpload: true,
  })
  SessionCapabilitiesSchema.parse(idleCaps)
  assert.equal(idleCaps.send.available, true)
  assert.equal(idleCaps.steer.available, false)
  assert.equal(idleCaps.rewind.supported, false)
  assert.equal(idleCaps.input_image.supported, true)
  assert.equal(idleCaps.input_image.available, false)
  assert.equal(idleCaps.input_image.reason, 'model_no_vision')

  const runningCaps = buildSessionCapabilities({
    status: 'running',
    canRename: true,
    hasAttachments: true,
    modelAcceptsImage: true,
    hasFileUpload: true,
  })
  assert.equal(runningCaps.send.available, false)
  assert.equal(runningCaps.steer.available, true)
  assert.equal(runningCaps.queue.available, true)
  assert.equal(runningCaps.interrupt.available, true)
  assert.equal(runningCaps.delete.available, false)
})

test('AAP selections cascade model -> effort and lock agent preset after first turn', () => {
  const base = {
    catalog: CATALOG,
    model: CATALOG.default,
    permission: { choices: [{ id: 'workspace-write', name: 'Workspace' }, { id: 'full-auto', name: 'Full Auto' }], current: 'workspace-write' },
    preset: { choices: [{ id: 'standard', name: '标准' }, { id: 'minimal', name: '极简' }], current: 'standard', locked: false },
    plan: { active: false },
    team: { active: true },
  }

  const initial = buildSelections(base)
  for (const s of initial) SelectionSchema.parse(s)
  assert.equal(initial.find(s => s.id === OPTION.effort), undefined)

  const drafted = resolveDraftState(base, { [OPTION.model]: modelValue({ provider: 'demo', model: 'thinking' }) })
  const cascaded = buildSelections(drafted)
  const effort = cascaded.find(s => s.id === OPTION.effort)
  assert.ok(effort)
  assert.equal(effort.value, 'low')
  assert.deepEqual(effort.options?.map(o => o.value), ['low', 'high'])

  const locked = buildSelections({ ...base, preset: { ...base.preset, locked: true } })
  const presetSel = locked.find(s => s.id === OPTION.preset)
  assert.equal(presetSel?.disabled, true)

  const commands = buildCommands([
    { name: 'compact', description: 'Compact context', source: 'command', inputHint: '<note>' },
    { name: 'review', description: 'Review PR', source: 'skill' },
  ])
  assert.equal(commands[0]?.execution, 'action')
  assert.equal(commands[1]?.execution, 'turn')
})

test('DshTimelineProjector keeps stable item.id across assistant streaming and commit, plus tool calls and turn status', () => {
  const projector = new DshTimelineProjector('sess-1')
  const ev = (seq: number, type: string, data: Record<string, unknown>, time = 1_700_000_000_000 + seq * 100): SessionWireEvent => ({
    seq, type, time, data,
  } as unknown as SessionWireEvent)

  projector.applyEvent(ev(1, 'turn/start', { turn: 1 }))
  projector.applyEvent(ev(2, 'user/message', {
    id: 'u-native-1',
    turn: 1,
    source: { kind: 'user', rpcId: 'cmsg-1' },
    content: [{ type: 'text', text: '检查 auth.ts' }],
  }))

  // Stream a reasoning block and text block before assistant/message commits
  projector.applyAssistantStream({ type: 'start', attemptId: 'att-1' as never, revision: 1, startedAfterSeq: 2 as never, turn: 1, step: 1 })
  projector.applyAssistantStream({ type: 'chunk', attemptId: 'att-1' as never, revision: 1, index: 0, time: 1, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } })
  projector.applyAssistantStream({ type: 'chunk', attemptId: 'att-1' as never, revision: 1, index: 1, time: 2, chunk: { type: 'reasoning-delta', index: 0, text: '先读文件' } })
  projector.applyAssistantStream({ type: 'chunk', attemptId: 'att-1' as never, revision: 1, index: 2, time: 3, chunk: { type: 'block-start', index: 1, blockType: 'text' } })
  const streamMut = projector.applyAssistantStream({ type: 'chunk', attemptId: 'att-1' as never, revision: 1, index: 3, time: 4, chunk: { type: 'text-delta', index: 1, text: '正在检查' } })
  assert.equal(streamMut.itemsUpserted.length, 1)
  const draftId = streamMut.itemsUpserted[0]!.item.id

  // Commit assistant/message: must replace the same item.id in-place and backfill stable_id
  projector.applyAssistantStream({ type: 'end', attemptId: 'att-1' as never, revision: 1, index: 4, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 3 } })
  projector.applyEvent(ev(3, 'assistant/message', {
    turn: 1,
    step: 1,
    usage: { inputTokens: 120, outputTokens: 45 },
    message: {
      id: 'asst-uuid-1',
      content: [
        { type: 'reasoning', text: '先读文件' },
        { type: 'text', text: '正在检查 auth.ts' },
      ],
    },
  }))

  projector.applyEvent(ev(4, 'tool/call', { turn: 1, callId: 'call-1', name: 'read_file', arguments: '{"path":"/tmp/auth.ts"}' }))
  projector.applyEvent(ev(5, 'tool/result', { turn: 1, message: { toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: 'export const ok = true' }] } }))
  projector.applyEvent(ev(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))

  const turns = projector.getTurnsSorted()
  assert.equal(turns.length, 1)
  TurnSchema.parse(turns[0])
  assert.equal(turns[0]!.id, 'turn:1')
  assert.equal(turns[0]!.status, 'completed')
  assert.equal(projector.getTurnEndSeq('turn:1'), 6)

  const items = turns[0]!.items
  assert.equal(items.length, 4)
  assert.equal(items[0]!.type, 'user')
  assert.equal(items[0]!.type === 'user' && items[0]!.client_msg_id, 'cmsg-1')
  assert.equal(items[1]!.type, 'thinking')
  assert.equal(items[2]!.type, 'message')
  assert.equal(items[2]!.id, draftId, 'committed message must keep draft item.id')
  assert.equal(items[2]!.stable_id, 'asst-uuid-1')
  assert.equal(items[3]!.type, 'tool')
  assert.equal(items[3]!.type === 'tool' && items[3]!.status, 'completed')
  assert.equal(items[3]!.type === 'tool' && items[3]!.kind, 'read')
  assert.deepEqual(projector.getUsageTotals(), { input_tokens: 120, output_tokens: 45 })
})

test('DshTimelineProjector maps attachments as path references without base64 and parses inbox/todos', () => {
  const parts = dshBlocksToAapParts('sess-1', [
    { type: 'text', text: '看截图' },
    { type: 'image', attachment: { attachmentId: 'att-42', mediaType: 'image/png', name: 'shot.png', size: 1024 } },
  ], (_kind, att) => `/var/dsh/attachments/${String(att.attachmentId)}.png`)

  assert.deepEqual(parts, [
    { type: 'text', text: '看截图' },
    { type: 'attachment', path: '/var/dsh/attachments/att-42.png', media_type: 'image/png', name: 'shot.png', size_bytes: 1024 },
  ])

  const queued = dshInboxToQueued('sess-1', {
    'next-step': [],
    'next-turn': [{ id: 'q-1', source: { rpcId: 'cmsg-q1' }, content: [{ type: 'text', text: '排队消息' }], time: 1_700_000_000_000 }],
  })
  assert.equal(queued.length, 1)
  assert.equal(queued[0]!.id, 'q-1')
  assert.equal(queued[0]!.client_msg_id, 'cmsg-q1')

  const checklist = dshTodosToChecklist([
    { content: '第一步', status: 'completed' },
    { content: '第二步', status: 'in_progress' },
    { content: '第三步', status: 'pending' },
  ])
  assert.deepEqual(checklist.map(c => c.status), ['completed', 'in_progress', 'pending'])

  // Validate AgentDescriptorSchema sanity
  AgentDescriptorSchema.parse({
    id: 'dsh',
    title: 'DeepSeek Harness',
    protocol_version: '0.1',
    status: 'ready',
    auth: { status: 'authenticated', methods: [] },
    capabilities: buildAgentCapabilities(true),
  })
})

test('AAP invariants #2 & #4: pagination boundaries, epoch_mismatch, idempotent upsert reduction and slice merge', () => {
  const projector = new DshTimelineProjector('sess-page')
  const ev = (seq: number, type: string, data: Record<string, unknown>): SessionWireEvent => ({
    seq, type, time: 1_700_000_000_000 + seq * 100, data,
  } as unknown as SessionWireEvent)

  for (let t = 1; t <= 5; t++) {
    const base = (t - 1) * 4 + 1
    projector.applyEvent(ev(base, 'turn/start', { turn: t }))
    projector.applyEvent(ev(base + 1, 'user/message', { id: `u-${t}`, turn: t, source: { kind: 'user', rpcId: `cmsg-${t}` }, content: [{ type: 'text', text: `Q${t}` }] }))
    projector.applyEvent(ev(base + 2, 'assistant/message', { turn: t, step: 1, message: { id: `a-${t}`, content: [{ type: 'text', text: `A${t}` }] } }))
    projector.applyEvent(ev(base + 3, 'turn/end', { turn: t, reason: { kind: 'completed' } }))
  }

  const engine = new AapSessionEngine()
  const now = new Date().toISOString()
  engine.registerSession({
    id: 'sess-page',
    agent: { id: 'dsh' },
    title: 'Page Test',
    status: 'idle',
    created_at: now,
    updated_at: now,
    capabilities: buildSessionCapabilities({ status: 'idle', canRename: true, hasAttachments: true, modelAcceptsImage: true, hasFileUpload: true }),
    selections: [],
    commands: [],
    actions: [],
  }, { epoch: 'epoch_1', load: { state: 'ready' } })

  for (const turn of projector.getTurnsSorted()) {
    engine.upsertTurn('sess-page', turn, { silent: true })
  }

  // Bounded tail snapshot: strictly <= max_turns
  const tail = engine.getSnapshot('sess-page', 2)
  assert.deepEqual(tail.turns.map(t => t.seq), [4, 5])
  assert.equal(tail.has_more, true)

  // First backwards page
  const page1 = engine.getTimeline({ session_id: 'sess-page', epoch: 'epoch_1', before_turn_seq: 4, max_turns: 2 })
  assert.deepEqual(page1.turns.map(t => t.seq), [2, 3])
  assert.equal(page1.has_more, true)

  // Second backwards page reaches beginning
  const page2 = engine.getTimeline({ session_id: 'sess-page', epoch: 'epoch_1', before_turn_seq: 2, max_turns: 2 })
  assert.deepEqual(page2.turns.map(t => t.seq), [1])
  assert.equal(page2.has_more, false)

  // Boundary before oldest turn yields empty slice
  const empty = engine.getTimeline({ session_id: 'sess-page', epoch: 'epoch_1', before_turn_seq: 1, max_turns: 2 })
  assert.deepEqual(empty.turns, [])
  assert.equal(empty.has_more, false)

  // epoch_mismatch & invalid max_turns errors
  assert.throws(
    () => engine.getTimeline({ session_id: 'sess-page', epoch: 'epoch_stale', before_turn_seq: 4, max_turns: 2 }),
    (err: unknown) => err instanceof AapError && err.code === 'epoch_mismatch',
  )
  assert.throws(
    () => engine.getTimeline({ session_id: 'sess-page', epoch: 'epoch_1', max_turns: 0 }),
    (err: unknown) => err instanceof AapError && err.code === 'invalid_argument',
  )

  // Invariant #2: idempotent duplicate watch event reduction & mergeTimelineSlice equivalence
  let view: ClientSessionView | undefined = applyWatchEvent(undefined, { type: 'snapshot', snapshot: tail })
  assert.ok(view)
  const dupEvent: WatchEvent = { type: 'item_upsert', epoch: tail.epoch, turn_id: tail.turns[1]!.id, item: tail.turns[1]!.items[1]! }
  const once = applyWatchEvent(view, dupEvent)
  const twice = applyWatchEvent(once, dupEvent)
  assert.deepEqual(once, twice, 're-applying the same item_upsert must be idempotent')

  view = mergeTimelineSlice(view, page1)
  view = mergeTimelineSlice(view, page2)
  assert.deepEqual(view.turns.map(t => t.seq), [1, 2, 3, 4, 5])
  assert.equal(view.has_more, false)
})

test('DshSessionTrack preserves session.updated_at during initial hydration and backwards pagination', async () => {
  const persistedUpdatedAt = '2025-01-15T12:00:00.000Z'
  const turn1Time = Date.parse('2024-12-31T22:00:00.000Z')
  const turn2Time = Date.parse('2024-12-31T23:00:00.000Z')
  const makeRecord = (seq: number, type: string, data: Record<string, unknown>, time: number) => ({
    type: 'event' as const,
    event: { seq, type, time, data } as unknown as SessionWireEvent,
  })

  const engine = new AapSessionEngine()
  engine.registerSession({
    id: 'sess-preserve',
    agent: { id: 'dsh' },
    title: 'Historical Session',
    status: 'idle',
    created_at: '2024-12-31T21:00:00.000Z',
    updated_at: persistedUpdatedAt,
    capabilities: buildSessionCapabilities({ status: 'idle', canRename: true, hasAttachments: true, modelAcceptsImage: true, hasFileUpload: true }),
    selections: [],
    commands: [],
    actions: [],
  }, { epoch: 'epoch_1', load: { state: 'loading' } })

  let eventsCalls = 0
  const fakeHost = {
    controller: {
      async *follow(_req: unknown, signal: AbortSignal) {
        yield {
          type: 'snapshot',
          hasMore: true,
          header: { origin: 'user', createdAt: turn1Time, cwd: '/tmp/ws' },
          records: [
            makeRecord(5, 'turn/start', { turn: 2 }, turn2Time),
            makeRecord(6, 'user/message', { id: 'u-2', turn: 2, source: { kind: 'user', rpcId: 'c-2' }, content: [{ type: 'text', text: 'Q2' }] }, turn2Time + 10),
            makeRecord(7, 'assistant/message', { turn: 2, step: 1, message: { id: 'a-2', content: [{ type: 'text', text: 'A2' }] } }, turn2Time + 20),
            makeRecord(8, 'turn/end', { turn: 2, reason: { kind: 'completed' } }, turn2Time + 30),
          ],
          projections: { values: {} },
        }
        await new Promise<void>(resolve => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
      async events() {
        eventsCalls += 1
        return {
          hasMore: false,
          records: [
            makeRecord(1, 'turn/start', { turn: 1 }, turn1Time),
            makeRecord(2, 'user/message', { id: 'u-1', turn: 1, source: { kind: 'user', rpcId: 'c-1' }, content: [{ type: 'text', text: 'Q1' }] }, turn1Time + 10),
            makeRecord(3, 'assistant/message', { turn: 1, step: 1, message: { id: 'a-1', content: [{ type: 'text', text: 'A1' }] } }, turn1Time + 20),
            makeRecord(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }, turn1Time + 30),
          ],
        }
      },
    },
    live: () => undefined,
    resolveAttachmentPath: () => undefined,
    workspaces: { archivedSessionIds: [] },
  } as unknown as DshHost

  const track = new DshSessionTrack('sess-preserve', fakeHost, engine, silentLog, {
    refreshSessionMeta: async () => undefined,
  })

  try {
    await track.ensureReady(1)
    assert.equal(
      engine.getSession('sess-preserve').updated_at,
      persistedUpdatedAt,
      'initial hydration must not overwrite persisted updated_at with turn time or wall clock',
    )
    assert.equal(track.hasMoreHistory, true)

    await track.ensureHistoryBefore(2, 1)
    assert.equal(eventsCalls, 1)
    assert.equal(track.hasMoreHistory, false)
    assert.equal(
      engine.getSession('sess-preserve').updated_at,
      persistedUpdatedAt,
      'backwards pagination must not overwrite persisted updated_at',
    )
    assert.deepEqual(engine.getSnapshot('sess-preserve', 10).turns.map(t => t.seq), [1, 2])
  } finally {
    track.close()
  }
})

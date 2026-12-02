import { AapError, AapSessionEngine, InteractionSchema } from '@anywhere-labs/aap'
import type { SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller'
import assert from 'node:assert/strict'
import test from 'node:test'
import { inferMediaType } from '../../src/aap/attachments.js'
import { buildSessionCapabilities } from '../../src/aap/capabilities.js'
import { approvalToInteraction, questionToInteraction } from '../../src/aap/interactions.js'
import { DshTimelineProjector, dshBlocksToAapParts, userItemIdOf } from '../../src/aap/timeline.js'
import { QUESTION_DECLINED } from '../../src/host/interactions.js'

test('approvalToInteraction maps DSH approvals to valid AAP permission interactions', () => {
  const mapped = approvalToInteraction(
    { eventId: 'ev-approve-1', toolName: 'danger', reason: '修改 /etc/hosts', callId: 'call-9' },
    { turnId: 'turn:2' },
  )
  InteractionSchema.parse(mapped.interaction)
  assert.equal(mapped.interaction.id, 'ev-approve-1')
  assert.equal(mapped.interaction.role, 'permission')
  assert.equal(mapped.interaction.blocking, true)
  assert.equal(mapped.interaction.turn_id, 'turn:2')
  assert.equal(mapped.interaction.item_id, 'tool:call-9')
  assert.deepEqual(mapped.interaction.actions.map(a => a.id), ['allow_once', 'reject'])

  assert.deepEqual(mapped.resolve('allow_once', undefined), { kind: 'result', value: 'allowed-once' })
  assert.deepEqual(mapped.resolve('reject', undefined), { kind: 'result', value: 'rejected' })
  assert.throws(
    () => mapped.resolve('allow_always', undefined),
    (err: unknown) => err instanceof AapError && err.code === 'invalid_argument',
  )
})

test('questionToInteraction maps forms, multi-select, custom answers, plan-review and approval intents', () => {
  // 1. Multi-question form (single_select + free text + multi_select)
  const form = questionToInteraction({
    eventId: 'ev-q-1',
    questions: [
      { id: 'mode', header: '模式', question: '选择模式', options: [{ label: '标准' }, { label: '快速', description: '少做检查' }] },
      { id: 'tags', question: '选择标签', multiSelect: true, options: [{ label: '前端' }, { label: '后端' }] },
      { id: 'notes', question: '其他要求' },
    ],
  })
  InteractionSchema.parse(form.interaction)
  assert.equal(form.interaction.role, 'question')
  const submitAction = form.interaction.actions.find(a => a.id === 'submit')
  assert.equal(submitAction?.kind, 'form')
  assert.equal(submitAction.fields.length, 3)
  assert.equal(submitAction.fields[0]!.input.type, 'single_select')
  assert.equal(submitAction.fields[1]!.input.type, 'multi_select')
  assert.equal(submitAction.fields[2]!.input.type, 'text')

  assert.deepEqual(
    form.resolve('submit', { mode: '快速', tags: ['前端', '自定义标签'], notes: '尽快完成' }),
    {
      kind: 'result',
      value: {
        answers: [
          { id: 'mode', selected: ['快速'] },
          { id: 'tags', selected: ['前端'], custom: '自定义标签' },
          { id: 'notes', selected: [], custom: '尽快完成' },
        ],
      },
    },
  )

  // Custom string accepted on allow_custom single_select
  assert.deepEqual(
    form.resolve('submit', { mode: '完全自定义', tags: ['后端'], notes: 'ok' }),
    {
      kind: 'result',
      value: {
        answers: [
          { id: 'mode', selected: [], custom: '完全自定义' },
          { id: 'tags', selected: ['后端'] },
          { id: 'notes', selected: [], custom: 'ok' },
        ],
      },
    },
  )

  // Missing required field throws invalid_argument
  assert.throws(
    () => form.resolve('submit', { mode: '标准', tags: ['前端'] }),
    (err: unknown) => err instanceof AapError && err.code === 'invalid_argument',
  )

  // Decline maps to DSH QUESTION_DECLINED
  assert.deepEqual(form.resolve('decline', undefined), QUESTION_DECLINED)

  // 2. Plan review intent maps to plan_review buttons
  const review = questionToInteraction({
    eventId: 'ev-plan-1',
    questions: [{
      id: 'review',
      question: '检查计划步骤',
      options: [{ label: 'Approve' }, { label: 'Keep planning' }],
      intent: { kind: 'plan-review', approve: 'Approve' },
    }],
  })
  InteractionSchema.parse(review.interaction)
  assert.equal(review.interaction.role, 'plan_review')
  assert.equal(review.interaction.actions[0]?.kind, 'button')
  assert.equal(review.interaction.actions[0]?.label, '批准计划')
  assert.equal(review.interaction.actions[1]?.label, '继续规划')
  assert.deepEqual(review.resolve('option:0', undefined), {
    kind: 'result',
    value: { answers: [{ id: 'review', selected: ['Approve'] }] },
  })

  // 3. Approval intent maps to permission buttons
  const approvalQ = questionToInteraction({
    eventId: 'ev-q-approve-1',
    questions: [{
      id: 'confirm',
      question: 'Run command?',
      options: [{ label: 'Allow' }, { label: 'Reject' }],
      intent: { kind: 'approval', once: 'Allow', reject: 'Reject' },
    }],
  })
  InteractionSchema.parse(approvalQ.interaction)
  assert.equal(approvalQ.interaction.role, 'permission')
  assert.deepEqual(approvalQ.resolve('option:1', undefined), {
    kind: 'result',
    value: { answers: [{ id: 'confirm', selected: ['Reject'] }] },
  })
})

test('Invariant #5: optimistic UserItem merges with DSH user/message echo without duplicating or mutating seq', () => {
  const projector = new DshTimelineProjector('sess-echo')
  const engine = new AapSessionEngine()
  const now = new Date().toISOString()
  engine.registerSession({
    id: 'sess-echo',
    agent: { id: 'dsh' },
    title: 'Echo Test',
    status: 'idle',
    created_at: now,
    updated_at: now,
    capabilities: buildSessionCapabilities({
      status: 'idle', canRename: true, hasAttachments: true, modelAcceptsImage: true, hasFileUpload: true,
    }),
    selections: [],
    commands: [],
    actions: [],
  }, { epoch: 'epoch_1', load: { state: 'ready' } })

  // 1. Optimistic UserItem on turn 1 before DSH emits turn/start and user/message
  const opt = projector.registerOptimisticUserItem(
    1,
    'cmsg-100',
    [{ type: 'text', text: '你好' }],
    { id: 'review', name: 'review', args: 'src/' },
    now,
    false,
  )
  assert.equal(opt.turnId, 'turn:1')
  assert.equal(opt.itemId, userItemIdOf('cmsg-100'))
  for (const t of opt.mutation.turnsUpserted) engine.upsertTurn('sess-echo', t)
  for (const it of opt.mutation.itemsUpserted) engine.upsertItem('sess-echo', it.turnId, it.item)

  // 2. DSH emits turn/start (seq=1) and user/message (seq=2) with same rpcId
  const ev = (seq: number, type: string, data: Record<string, unknown>): SessionWireEvent => ({
    seq, type, time: Date.now(), data,
  } as unknown as SessionWireEvent)

  const mStart = projector.applyEvent(ev(1, 'turn/start', { turn: 1 }))
  for (const t of mStart.turnsUpserted) engine.upsertTurn('sess-echo', t)

  const mUser = projector.applyEvent(ev(2, 'user/message', {
    id: 'dsh-user-uuid-1',
    turn: 1,
    source: { kind: 'user', rpcId: 'cmsg-100' },
    content: [{ type: 'text', text: '/review src/\n你好' }],
  }))
  for (const t of mUser.turnsUpserted) engine.upsertTurn('sess-echo', t)
  for (const it of mUser.itemsUpserted) engine.upsertItem('sess-echo', it.turnId, it.item)

  // 3. Steered mid-turn optimistic message + DSH echo
  const steer = projector.registerOptimisticUserItem(
    1,
    'cmsg-steer-1',
    [{ type: 'text', text: '补充条件' }],
    undefined,
    now,
    true,
  )
  for (const it of steer.mutation.itemsUpserted) engine.upsertItem('sess-echo', it.turnId, it.item)

  const mSteer = projector.applyEvent(ev(4, 'user/message', {
    id: 'dsh-steer-uuid-2',
    turn: 1,
    source: { kind: 'user', rpcId: 'cmsg-steer-1' },
    content: [{ type: 'text', text: '补充条件' }],
  }))
  for (const it of mSteer.itemsUpserted) engine.upsertItem('sess-echo', it.turnId, it.item)

  const snap = engine.getSnapshot('sess-echo', 10)
  assert.equal(snap.turns.length, 1)
  assert.equal(snap.turns[0]!.items.length, 2, 'each client_msg_id must produce exactly one UserItem')

  const [first, second] = snap.turns[0]!.items
  assert.equal(first?.id, userItemIdOf('cmsg-100'))
  assert.equal(first?.stable_id, 'dsh-user-uuid-1')
  assert.equal(first?.type, 'user')
  if (first?.type === 'user') {
    assert.equal(first.client_msg_id, 'cmsg-100')
    assert.deepEqual(first.command, { id: 'review', name: 'review', args: 'src/' })
  }
  assert.equal(second?.id, userItemIdOf('cmsg-steer-1'))
  assert.equal(second?.stable_id, 'dsh-steer-uuid-2')
  assert.ok(first!.seq < second!.seq, 'steered message must sort after opening user message')
})

test('attachment media type inference and outbound bytes/host-path projection', () => {
  assert.equal(inferMediaType('/tmp/photo.PNG'), 'image/png')
  assert.equal(inferMediaType('/tmp/doc.pdf'), 'application/pdf')
  assert.equal(inferMediaType('/tmp/blob.bin', 'application/x-custom'), 'application/x-custom')

  const parts = dshBlocksToAapParts('sess-att', [
    { type: 'image', attachment: { attachmentId: 'sha256:abc', mediaType: 'image/png', name: 'shot.png', bytes: 1234 } },
    { type: 'file', attachment: { attachmentId: 'sha256:def', name: 'notes.txt', bytes: 56 } },
  ], (kind, att) => kind === 'image'
    ? `/host/objects/${String(att.attachmentId)}`
    : `/host/files/${String(att.name)}`)

  assert.deepEqual(parts, [
    { type: 'attachment', path: '/host/objects/sha256:abc', media_type: 'image/png', name: 'shot.png', size_bytes: 1234 },
    { type: 'attachment', path: '/host/files/notes.txt', name: 'notes.txt', size_bytes: 56 },
  ])
})

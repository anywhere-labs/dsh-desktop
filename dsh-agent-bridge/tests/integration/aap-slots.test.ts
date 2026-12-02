import {
  AapError,
  InteractionSchema,
  SlotSnapshotSchema,
  SnapshotSchema,
  TimelineSliceSchema,
  type WatchEvent,
} from '@anywhere-labs/aap'
import { defineTool } from '@deepseek-ai/dsh-tools'
import assert from 'node:assert/strict'
import test from 'node:test'
import { DshAapHandler } from '../../src/aap/handler.js'
import { DshHost } from '../../src/host/dsh-host.js'
import { InteractionHub } from '../../src/host/interactions.js'
import { silentLog } from '../../src/host/log.js'
import { startHost } from '../fixtures/host.js'

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`)
}

test('AAP Slots: Todo checklist slot and Plan document slot with plan_review linking', async () => {
  const fixture = await startHost()
  // Register an exit_plan_mode tool mirroring @deepseek-ai/dsh-plan-mode to exercise document Slot + plan_review.
  fixture.ctx.tools.register(defineTool({
    name: 'exit_plan_mode',
    description: 'Submit markdown plan for user review.',
    parameters: { plan: { type: 'string', required: true, description: 'Markdown plan.' } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { approved: { type: 'boolean', required: true } } },
      render: (_args, { approved }) => [{
        type: 'text',
        text: approved ? 'Plan approved — plan mode exited.' : 'Keep planning.',
      }],
    },
    async execute(args, exec) {
      const answer = await fixture.ctx.userQuestions.ask({
        agent: exec.agent!,
        questions: [{
          id: 'plan-review',
          question: 'Review this plan',
          detail: args.plan,
          options: [{ label: 'Approve' }, { label: 'Keep planning' }],
          intent: { kind: 'plan-review', approve: 'Approve' },
        }],
      })
      const approved = answer.answers.some(a => a.selected.includes('Approve'))
      return { approved }
    },
  }))

  // Trigger exit_plan_mode when prompt contains 「提交计划」 by wrapping adapter.stream.
  const origStream = fixture.adapter.stream.bind(fixture.adapter)
  fixture.adapter.stream = async function* (options) {
    const msgs = options.messages as readonly { role?: string, content?: readonly { type: string, text?: string }[] }[]
    const last = msgs.at(-1)
    const userText = last?.role === 'user' ? (last.content ?? []).map(b => b.text ?? '').join('') : ''
    if (userText.includes('提交计划')) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'block-end',
        index: 0,
        block: {
          type: 'tool-call',
          id: 'call-plan-1' as never,
          name: 'exit_plan_mode',
          arguments: JSON.stringify({ plan: '# 重构方案\n\n1. 抽离接口\n2. 补齐测试\n' }),
        },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield* origStream(options)
  }

  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog)

  try {
    await waitFor(() => hub.available.approvals && hub.available.questions)
    const { session } = await handler.createSession({ cwd: fixture.workspace }, {})
    const sid = session.id

    // 1. Todo checklist slot ("计划" runs todo_write with 3 items)
    await handler.send({ session_id: sid, client_msg_id: 'cmsg-todo-1', parts: [{ type: 'text', text: '计划' }] }, {})
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
      return snap.session.status === 'idle' && snap.slots.some(s => s.id === 'todos')
    })

    const todoSnap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
    SnapshotSchema.parse(todoSnap)
    const todoSummary = todoSnap.slots.find(s => s.id === 'todos')
    assert.ok(todoSummary)
    assert.equal(todoSummary.kind, 'checklist')
    assert.equal(todoSummary.role, 'todo')
    assert.equal(todoSummary.status, 'running')
    assert.equal(todoSummary.summary, '1/3 已完成')

    const todoSlot = await handler.getSlot({ session_id: sid, slot_id: 'todos' }, {})
    SlotSnapshotSchema.parse(todoSlot)
    assert.equal(todoSlot.kind, 'checklist')
    assert.equal(todoSlot.entries.length, 3)
    assert.deepEqual(todoSlot.entries.map(e => e.status), ['completed', 'in_progress', 'pending'])

    // watchSlot first-frame snapshot for checklist
    const watchTodoAc = new AbortController()
    for await (const ev of handler.watchSlot({ session_id: sid, slot_id: 'todos' }, { signal: watchTodoAc.signal })) {
      assert.equal(ev.type, 'slot_snapshot')
      assert.equal(ev.snapshot.kind, 'checklist')
      watchTodoAc.abort()
    }

    // 2. Plan document slot + plan_review interaction linked to slot_id='plan'
    await handler.send({ session_id: sid, client_msg_id: 'cmsg-plan-doc', parts: [{ type: 'text', text: '提交计划' }] }, {})
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
      return snap.interactions.length === 1 && snap.slots.some(s => s.id === 'plan')
    })

    const reviewSnap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
    // Starting turn 2 also cleared DSH's todo list, so 'todos' slot is gone.
    assert.equal(reviewSnap.slots.some(s => s.id === 'todos'), false)

    const planSummary = reviewSnap.slots.find(s => s.id === 'plan')
    assert.ok(planSummary)
    assert.equal(planSummary.kind, 'document')
    assert.equal(planSummary.role, 'plan')
    assert.equal(planSummary.title, '重构方案')
    assert.equal(planSummary.status, 'waiting_interaction')

    const reviewInt = reviewSnap.interactions[0]!
    InteractionSchema.parse(reviewInt)
    assert.equal(reviewInt.role, 'plan_review')
    assert.equal(reviewInt.slot_id, 'plan')

    const planSlot = await handler.getSlot({ session_id: sid, slot_id: 'plan' }, {})
    SlotSnapshotSchema.parse(planSlot)
    assert.equal(planSlot.kind, 'document')
    assert.equal(planSlot.mime_type, 'text/markdown')
    assert.ok(planSlot.content.includes('# 重构方案'))

    // Approve plan -> plan slot status becomes completed and turn finishes
    await handler.interact({ session_id: sid, interaction_id: reviewInt.id, action_id: 'option:0' }, {})
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 5 }, {})
      return snap.session.status === 'idle' && snap.slots.find(s => s.id === 'plan')?.status === 'completed'
    })
  } finally {
    handler.close()
    await hub.close()
    await fixture.close()
  }
})

test('AAP Slots: Subagent timeline lazy loading, pagination, direct continuable send, and independent interrupt', { timeout: 30_000 }, async () => {
  const fixture = await startHost({ subagents: true })
  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog)

  try {
    const { session } = await handler.createSession({ cwd: fixture.workspace }, {})
    const sid = session.id

    // 1. Spawn a background subagent ("派助手") held on adapter.child gate
    await handler.send({ session_id: sid, client_msg_id: 'cmsg-sub-1', parts: [{ type: 'text', text: '派助手' }] }, {})
    await waitFor(() => fixture.adapter.child.reached > 0)
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      return snap.slots.some(s => s.kind === 'timeline' && s.role === 'subagent')
    })

    const runningSnap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
    SnapshotSchema.parse(runningSnap)
    const subSummary = runningSnap.slots.find(s => s.kind === 'timeline' && s.role === 'subagent')
    assert.ok(subSummary)
    const childId = subSummary.id
    assert.equal(subSummary.status, 'running')
    assert.equal(subSummary.capabilities?.interrupt?.available, true)
    assert.equal(subSummary.capabilities?.send?.supported, true)

    // Lazy hydration: getSlot opens child follow stream on demand and returns timeline turns
    const lazySlot = await handler.getSlot({ session_id: sid, slot_id: childId, max_turns: 10 }, {})
    SlotSnapshotSchema.parse(lazySlot)
    assert.equal(lazySlot.kind, 'timeline')
    assert.ok(lazySlot.turns.length >= 1, 'subagent slot should hydrate its running turn lazily')

    // Release subagent gate -> subagent completes and parent receives completion notice
    fixture.adapter.child.open()
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      const slot = snap.slots.find(s => s.id === childId)
      return snap.session.status === 'idle' && slot?.status === 'completed'
    })

    // 2. Direct send to continuable subagent slot -> runs turn 2 -> test backwards pagination on slot!
    const directSend = await handler.send({
      session_id: sid,
      slot_id: childId,
      client_msg_id: 'cmsg-sub-direct-2',
      parts: [{ type: 'text', text: '子代理第二轮' }],
    }, {})
    assert.equal(directSend.outcome, 'started')

    await waitFor(async () => {
      const slot = await handler.getSlot({ session_id: sid, slot_id: childId, max_turns: 10 }, {})
      return slot.kind === 'timeline' && slot.turns.length >= 2 && slot.turns.at(-1)?.status === 'completed'
    })

    // Tail of 1 turn + backwards getTimeline({ slot_id })
    const tailSlot = await handler.getSlot({ session_id: sid, slot_id: childId, max_turns: 1 }, {})
    assert.equal(tailSlot.kind, 'timeline')
    assert.equal(tailSlot.turns.length, 1)
    assert.equal(tailSlot.has_more, true)

    const olderSlice = await handler.getTimeline({
      session_id: sid,
      slot_id: childId,
      epoch: tailSlot.epoch,
      before_turn_seq: tailSlot.turns[0]!.seq,
      max_turns: 1,
    }, {})
    TimelineSliceSchema.parse(olderSlice)
    assert.equal(olderSlice.turns.length, 1)
    assert.ok(olderSlice.turns[0]!.seq < tailSlot.turns[0]!.seq)

    await assert.rejects(
      () => handler.getTimeline({ session_id: sid, slot_id: childId, epoch: 'bad-epoch', max_turns: 1 }, {}),
      (err: unknown) => err instanceof AapError && err.code === 'epoch_mismatch',
    )

    // 3. Independent interrupt of subagent slot ("等待" holds child until interrupted)
    await handler.send({
      session_id: sid,
      slot_id: childId,
      client_msg_id: 'cmsg-sub-hold',
      parts: [{ type: 'text', text: '等待' }],
    }, {})
    await waitFor(async () => {
      const snap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      return snap.slots.find(s => s.id === childId)?.status === 'running'
    })

    await handler.interrupt({ session_id: sid, slot_id: childId }, {})
    await waitFor(async () => {
      const slot = await handler.getSlot({ session_id: sid, slot_id: childId, max_turns: 10 }, {})
      return slot.kind === 'timeline' && slot.turns.at(-1)?.status === 'interrupted'
    })
  } finally {
    handler.close()
    await hub.close()
    await fixture.close()
  }
})

test('AAP Invariant #6: subagent tool approval & question bubble to parent Snapshot.interactions and resolve via sessions.interact', { timeout: 30_000 }, async () => {
  const fixture = await startHost({ subagents: true })
  // DSH pins delegated subagents to `approvalPolicy: 'never'` by default; switch to `'ask'`
  // here so the subagent's `danger` tool exercises real DSH approval bubbling.
  fixture.ctx.on('subagent/start', (info) => {
    const child = fixture.ctx.agents.get(info.id)
    if (child) fixture.ctx.approval.setPolicy(child, 'ask')
  }, { global: true })

  const host = new DshHost(fixture.ctx, silentLog)
  const hub = new InteractionHub(fixture.ctx, silentLog)
  const handler = new DshAapHandler(host, hub, silentLog)
  const watchAc = new AbortController()

  try {
    await waitFor(() => hub.available.approvals && hub.available.questions)
    const { session } = await handler.createSession({ cwd: fixture.workspace }, {})
    const sid = session.id

    // Watch ONLY the parent session (never open the subagent slot!)
    const parentEvents: WatchEvent[] = []
    let bubbledInteractionId: string | undefined
    let bubbledSlotId: string | undefined
    const watchTask = (async () => {
      for await (const ev of handler.watchSession({ session_id: sid, max_turns: 10 }, { signal: watchAc.signal })) {
        parentEvents.push(ev)
        if (ev.type === 'interactions_upsert' && ev.interactions.length > 0 && ev.interactions[0]!.slot_id) {
          bubbledInteractionId = ev.interactions[0]!.id
          bubbledSlotId = ev.interactions[0]!.slot_id
          watchAc.abort()
        }
      }
    })()

    await waitFor(() => parentEvents.some(e => e.type === 'snapshot'))
    await handler.send({ session_id: sid, client_msg_id: 'cmsg-sub-approve', parts: [{ type: 'text', text: '派审批助手' }] }, {})
    await watchTask

    assert.ok(bubbledInteractionId, 'subagent approval must bubble to parent watch stream')
    assert.ok(bubbledSlotId, 'bubbled interaction must carry subagent slot_id')

    const snap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
    SnapshotSchema.parse(snap)
    assert.equal(snap.session.status, 'waiting_interaction')
    assert.equal(snap.interactions.length, 1)
    assert.equal(snap.interactions[0]!.id, bubbledInteractionId)
    assert.equal(snap.interactions[0]!.slot_id, bubbledSlotId)
    assert.equal(snap.interactions[0]!.role, 'permission')

    const childSlot = snap.slots.find(s => s.id === bubbledSlotId)
    assert.ok(childSlot)
    assert.equal(childSlot.status, 'waiting_interaction', 'SlotSummary.status must reflect waiting_interaction while blocked')

    // Approve via parent session's sessions.interact -> unblocks subagent and finishes both child & parent!
    const res = await handler.interact({
      session_id: sid,
      interaction_id: bubbledInteractionId!,
      action_id: 'allow_once',
    }, {})
    assert.deepEqual(res, { resolved: true })

    await waitFor(async () => {
      const doneSnap = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      const doneSlot = doneSnap.slots.find(s => s.id === bubbledSlotId)
      return doneSnap.session.status === 'idle'
        && doneSnap.interactions.length === 0
        && doneSlot?.status === 'completed'
    })

    // Lazily inspect the completed subagent timeline and verify tool was approved and finished
    const subSnap = await handler.getSlot({ session_id: sid, slot_id: bubbledSlotId!, max_turns: 10 }, {})
    SlotSnapshotSchema.parse(subSnap)
    assert.equal(subSnap.kind, 'timeline')
    const dangerTool = subSnap.turns.flatMap(t => t.items).find(it => it.type === 'tool')
    assert.ok(dangerTool && dangerTool.type === 'tool')
    assert.equal(dangerTool.output, '已执行', 'approved subagent danger tool must execute')

    // Trigger a second approval on the continuable subagent: verify a brand-new interaction.id
    // is bubbled with slot_id, reject it, and verify late callers get interaction_closed!
    await handler.send({
      session_id: sid,
      slot_id: bubbledSlotId!,
      client_msg_id: 'cmsg-sub-approve-2',
      parts: [{ type: 'text', text: '调用工具' }],
    }, {})
    await waitFor(async () => {
      const s = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      return s.interactions.some(i => i.slot_id === bubbledSlotId && i.id !== bubbledInteractionId)
    })
    const snap2 = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
    const int2 = snap2.interactions.find(i => i.slot_id === bubbledSlotId)!
    assert.notEqual(int2.id, bubbledInteractionId, 'each approval gate must allocate a fresh interaction.id')
    assert.equal(snap2.slots.find(x => x.id === bubbledSlotId)?.status, 'waiting_interaction')

    await handler.interact({ session_id: sid, interaction_id: int2.id, action_id: 'reject' }, {})
    await assert.rejects(
      () => handler.interact({ session_id: sid, interaction_id: int2.id, action_id: 'allow_once' }, {}),
      (err: unknown) => err instanceof AapError && err.code === 'interaction_closed',
    )
    await waitFor(async () => {
      const s = await handler.getSnapshot({ session_id: sid, max_turns: 10 }, {})
      return s.interactions.length === 0 && s.slots.find(x => x.id === bubbledSlotId)?.status === 'completed'
    })
    const subSnap2 = await handler.getSlot({ session_id: sid, slot_id: bubbledSlotId!, max_turns: 10 }, {})
    assert.equal(subSnap2.kind, 'timeline')
    const secondTool = subSnap2.turns.at(-1)?.items.find(it => it.type === 'tool')
    assert.ok(secondTool && secondTool.type === 'tool')
    assert.equal(secondTool.output, '已拒绝')
  } finally {
    watchAc.abort()
    handler.close()
    await hub.close()
    await fixture.close()
  }
})

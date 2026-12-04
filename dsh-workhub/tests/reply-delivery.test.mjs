import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSendArgs, composeReplyBody, deliver, isDuplicateSendFailure, looksLikeJsonEnvelope, planReplyParts, shouldAtSender,
} from '../lib/dingtalk-bridge/reply/delivery.js'

function makeService(record, { result = { code: 0, stdout: '{"ok":true}', stderr: '' }, mayAutoSend = true } = {}) {
  const calls = []
  return {
    calls,
    config: { replyPrefix: '[AI] ', groupReplyAt: true, multiSend: true, multiSendMax: 5,
      multiSendDelayMs: 100, dryRun: false },
    state: { currentProfile: 'p1', selfName: '本人' },
    pendingSourceRefusals: new Map(),
    sendingReplies: new Set(),
    archivePending: new Set(),
    archivedIds: new Set(),
    sourceWorkBlocked: () => false,
    shouldAtSender: () => true,
    canSendAutomatically: () => mayAutoSend,
    autoReplyBlocker: () => 'group-all-manual-only',
    knownProfile: value => value || 'p1',
    runReplyCommand: async args => { calls.push(args); return result },
    remember: (_record, entry) => { calls.push(['remember', entry]) },
    broadcast() {},
    saveState: async () => {},
  }
}

const record = () => ({ id: 'm1', kind: 'group', conversationId: 'conv-1', senderId: 'sender-1',
  profile: 'p1', status: 'suggested', suggestion: { ok: true }, sendAttempts: 0 })

test('reply composition, idempotency keys, AI tag and part planning stay deterministic', () => {
  assert.equal(composeReplyBody({ record: record(), text: '收到', replyPrefix: '[AI] ', atSender: true }), '<@sender-1> [AI] 收到')
  assert.equal(shouldAtSender({ groupReplyAt: true }, record()), true)
  assert.equal(shouldAtSender({ groupReplyAt: false }, record()), false)
  assert.ok(buildSendArgs({ record: record(), body: '收到', atSender: true }).includes('--ai-tag'))
  assert.ok(buildSendArgs({ record: record(), body: '收到', atSender: true }).includes('--at-open-dingtalk-ids'))
  assert.deepEqual(planReplyParts({ text: '甲\n乙', multiSend: false }), ['甲\n乙'])
  assert.deepEqual(planReplyParts({ text: '甲\n乙', replies: ['一', '二'] }), ['一', '二'])
  assert.equal(looksLikeJsonEnvelope('{"reply":"误发 JSON"}'), true)
  assert.equal(isDuplicateSendFailure('Request is repeated with uuid abc'), true)
})

test('manual delivery uses the shared formatter and preserves successful history', async () => {
  const message = record()
  const service = makeService(message)
  assert.equal(await deliver(service, message, '收到', { auto: false }), true)
  assert.equal(service.calls.length, 2)
  assert.deepEqual(service.calls[0].slice(0, 3), ['chat', '+messages-send', '--as'])
  assert.ok(service.calls[0].includes('--ai-tag'))
  assert.equal(message.reply.ok, true)
  assert.equal(message.status, 'replied')
  assert.equal(service.calls[1][0], 'remember')
})

test('automatic delivery rechecks authorization before invoking DWS', async () => {
  const message = record()
  const service = makeService(message, { mayAutoSend: false })
  assert.equal(await deliver(service, message, '收到', { auto: true }), false)
  assert.equal(service.calls.length, 0)
  assert.equal(message.autoCancelled, true)
  assert.equal(message.status, 'suggested')
  assert.equal(message.reply, null)
})

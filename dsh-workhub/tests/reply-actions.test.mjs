import test from 'node:test'
import assert from 'node:assert/strict'
import { handleReplyAction } from '../lib/dingtalk-bridge/reply/actions.js'

function makeService(record) {
  const service = {
    calls: [],
    config: { minConfidence: 0.95, windowMessages: 5, contextMessages: 5 },
    state: { autoReply: true, messages: [record] },
    windows: new Map([['source', Array.from({ length: 10 }, (_, i) => i)]]),
    pendingPopups: new WeakSet(),
    sendingReplies: new Set(),
    suggestionRuns: new Map(),
    suggestQueue: [],
    senderReplyPolicies: new Map(),
    findMessage: id => id === record.id ? record : null,
    cancelPendingAutoReplies() { this.calls.push('cancel-pending') },
    cancelAutomaticReply(item) { this.calls.push(['cancel', item.id]) },
    markPopupShown: () => true,
    sourceWorkBlocked: () => false,
    async deliver(...args) { this.calls.push(['deliver', ...args.slice(1)]); return true },
    broadcast() { this.calls.push('broadcast') },
    async saveState() { this.calls.push('save') },
  }
  return service
}

const asNumber = (value, fallback, min, max) => {
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback
}

test('reply controls disable auto-send and update confidence/context settings', async () => {
  const record = { id: 'm1' }
  const service = makeService(record)
  assert.deepEqual(await handleReplyAction(service, 'set-auto-reply', { enabled: false }, asNumber), { ok: true })
  assert.equal(service.state.autoReply, false)
  assert.ok(service.calls.includes('cancel-pending'))

  await handleReplyAction(service, 'set-min-confidence', { value: 0.878 }, asNumber)
  assert.equal(service.config.minConfidence, 0.88)

  await handleReplyAction(service, 'set-window-messages', { value: 3 }, asNumber)
  assert.equal(service.config.windowMessages, 3)
  assert.equal(service.config.contextMessages, 3)
  assert.deepEqual(service.windows.get('source'), [7, 8, 9])
})

test('manual intervention aborts generation and removes queued automatic reply', async () => {
  const record = { id: 'm2', status: 'suggesting', suggestion: null }
  const service = makeService(record)
  service.pendingPopups.add(record)
  const controller = new AbortController()
  service.suggestionRuns.set(record, { controller })
  service.suggestQueue.push(record.id)

  assert.deepEqual(await handleReplyAction(service, 'manual-intervention', { id: record.id }, asNumber), { ok: true })
  assert.equal(record.manualIntervention, true)
  assert.equal(record.autoCancelled, true)
  assert.equal(record.needsHuman, true)
  assert.equal(controller.signal.aborted, true)
  assert.deepEqual(service.suggestQueue, [])
  assert.equal(record.status, 'received')
})

test('manual popup send uses the model split and closes only after success', async () => {
  const record = { id: 'm3', status: 'suggested', suggestion: { text: '候选', replies: ['第一段', '第二段'] } }
  const service = makeService(record)
  service.pendingPopups.add(record)

  assert.deepEqual(await handleReplyAction(service, 'send-popup-reply', { id: record.id, text: '' }, asNumber), { ok: true })
  assert.equal(record.autoCancelled, true)
  assert.equal(record.autoReplyDecision.code, 'manual')
  assert.equal(service.calls[0][0], 'cancel')
  assert.deepEqual(service.calls[1], ['deliver', '候选', { auto: false, replies: ['第一段', '第二段'] }])
  assert.equal(service.pendingPopups.has(record), false)
})

test('unknown action is left to the host service', async () => {
  assert.equal(await handleReplyAction(makeService({ id: 'm4' }), 'login-start', {}, asNumber), undefined)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  POPUP_AUTO_REPLY_DELAY_MS, cancelAutomaticReply, markPopupShown, scheduleAutomaticReply,
} from '../lib/dingtalk-bridge/reply/scheduler.js'

function makeService(record, blocker = '') {
  return {
    config: { minConfidence: 0.95 },
    state: { messages: [record] },
    popupAutoReplyReady: new WeakMap(),
    pendingAutomaticReplies: new WeakSet(),
    popupShownAt: new WeakMap(),
    popupEligible: new WeakSet(),
    automaticReplyTimers: new WeakMap(),
    automaticReplyTimerSet: new Set(),
    autoAckSuggestions: new WeakSet(),
    findMessage: id => id === record.id ? record : null,
    autoReplyBlocker: () => blocker,
    deliver: async () => { throw new Error('blocked test must not deliver') },
    broadcast() {},
    saveState: async () => {},
  }
}

test('popup timer waits for explicit popup visibility and can be cancelled', () => {
  const record = { id: 'popup-delay', status: 'suggested', autoCancelled: false }
  const service = makeService(record)
  service.popupEligible.add(record)
  const payload = { text: '候选回复' }

  assert.equal(scheduleAutomaticReply(service, record, payload), true)
  assert.equal(record.autoReplyDecision.code, 'popup-delay')
  assert.equal(service.pendingAutomaticReplies.has(record), true)
  assert.equal(service.automaticReplyTimerSet.size, 0, 'timer starts only after popup-shown')

  assert.equal(markPopupShown(service, record), true)
  assert.equal(service.automaticReplyTimers.has(record), true)
  assert.equal(service.automaticReplyTimerSet.size, 1)
  assert.equal(POPUP_AUTO_REPLY_DELAY_MS, 2000)

  cancelAutomaticReply(service, record)
  assert.equal(service.automaticReplyTimers.has(record), false)
  assert.equal(service.automaticReplyTimerSet.size, 0)
  assert.equal(service.pendingAutomaticReplies.has(record), false)
})

test('automatic send rechecks policy at dispatch time', async () => {
  const record = { id: 'blocked-before-send', status: 'suggested', autoCancelled: false }
  const service = makeService(record, 'group-all-manual-only')
  assert.equal(await scheduleAutomaticReply(service, record, { text: '自动回复' }), false)
  assert.equal(record.autoReplyDecision.code, 'group-all-manual-only')
  assert.equal(record.status, 'suggested')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { enqueueSuggestion, pumpSuggestQueue, SUGGEST_CONCURRENCY } from '../lib/dingtalk-bridge/reply/queue.js'

function makeService(records, autoSuggest = true) {
  const started = []
  const waiters = new Map()
  return {
    started,
    waiters,
    config: { autoSuggest },
    state: { messages: records },
    suggestQueue: [],
    suggestBusy: 0,
    findMessage: id => records.find(record => record.id === id),
    refreshSuggestion(id) {
      started.push(id)
      return new Promise(resolve => waiters.set(id, resolve))
    },
  }
}

test('suggestion queue respects autoSuggest and the concurrency cap', async () => {
  const records = Array.from({ length: 4 }, (_, i) => ({ id: `m${i}`, suggestion: null, status: 'received' }))
  const service = makeService(records)
  for (const record of records) enqueueSuggestion(service, record)
  assert.equal(SUGGEST_CONCURRENCY, 2)
  assert.equal(service.suggestBusy, 2)
  assert.deepEqual(service.started, ['m0', 'm1'])
  const completed = new Set(['m0'])
  service.waiters.get('m0')()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(service.suggestBusy, 2)
  assert.deepEqual(service.started, ['m0', 'm1', 'm2'])
  while (completed.size < records.length) {
    for (const id of service.started) {
      if (completed.has(id)) continue
      completed.add(id)
      service.waiters.get(id)?.()
    }
    await new Promise(resolve => setImmediate(resolve))
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(service.suggestBusy, 0)
  assert.deepEqual(service.suggestQueue, [])
})

test('disabled auto suggestions leave messages received and skip the queue', () => {
  const record = { id: 'm-disabled', suggestion: null, status: 'received' }
  const service = makeService([record], false)
  enqueueSuggestion(service, record)
  assert.equal(record.status, 'received')
  assert.deepEqual(service.suggestQueue, [])
  pumpSuggestQueue(service)
  assert.deepEqual(service.started, [])
})

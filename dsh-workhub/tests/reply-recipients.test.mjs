import test from 'node:test'
import assert from 'node:assert/strict'
import {
  knowledgeAutoReplyAllowed, knowledgeOrganizationCandidate, verifyKnowledgeRecipient,
} from '../lib/dingtalk-bridge/reply/recipients.js'

const record = () => ({ kind: 'dm', profile: 'corp-a:profile', senderId: 'sender-a', conversationId: 'dm-a',
  suggestion: { text: '候选回复' } })

function makeService(item) {
  const service = {
    config: { knowledgeAutoReplyCorpId: 'corp-a' },
    state: { profiles: [{ profile: item.profile, corpId: 'corp-a', status: 'active' }] },
    verifiedKnowledgeRecipients: new WeakMap(),
    lookupKnowledgeEmployee: async () => true,
  }
  service.knowledgeOrganizationCandidate = candidate => knowledgeOrganizationCandidate(service, candidate)
  return service
}

test('recipient candidate and proof are scoped to active organization and identity', () => {
  const item = record()
  const service = makeService(item)
  assert.equal(knowledgeOrganizationCandidate(service, item), true)
  assert.equal(knowledgeOrganizationCandidate(service, { ...item, groupMention: false, kind: 'group' }), false)
  assert.equal(knowledgeAutoReplyAllowed(service, item), false)
})

test('verified DM recipient is bound to the exact suggestion and destination', async () => {
  const item = record()
  const service = makeService(item)
  await verifyKnowledgeRecipient(service, item)
  assert.equal(knowledgeAutoReplyAllowed(service, item), true)

  item.suggestion = { text: 'new draft' }
  assert.equal(knowledgeAutoReplyAllowed(service, item), false)
})

test('recipient verification fails closed if the suggestion changes during lookup', async () => {
  const item = record()
  const service = makeService(item)
  service.lookupKnowledgeEmployee = async () => {
    item.suggestion = { text: 'changed during lookup' }
    return true
  }
  await verifyKnowledgeRecipient(service, item)
  assert.equal(knowledgeAutoReplyAllowed(service, item), false)
})

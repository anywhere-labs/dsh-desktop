import test from 'node:test'
import assert from 'node:assert/strict'
import { canAutoReply, evaluateAutoReplyBlocker, evaluateAutoReplyPolicy } from '../lib/dingtalk-bridge/reply/policy.js'

const baseRecord = {
  id: 'm1', kind: 'group', groupMention: true, senderId: 'sender-1', conversationId: 'group-1',
  profile: 'corp-a:user-1', at: 100, receivedAt: 100, autoCancelled: false,
  suggestion: { ok: true, text: '有依据的回复', confidence: 0.96, needsHuman: false },
}
const baseConfig = { autoAckCompletion: true, allowUnverifiedAutoReply: false, knowledgeEnabled: false, minConfidence: 0.95 }

test('base policy has stable blockers for source, global toggle, identity and sender state', () => {
  assert.equal(evaluateAutoReplyPolicy({ record: baseRecord, sourceBlocked: true, autoReplyEnabled: true }), 'source-rejected')
  assert.equal(evaluateAutoReplyPolicy({ record: baseRecord, autoReplyEnabled: false }), 'global-off')
  assert.equal(evaluateAutoReplyPolicy({ record: { ...baseRecord, senderId: '' }, autoReplyEnabled: true }), 'missing-identity')
  assert.equal(evaluateAutoReplyPolicy({ record: baseRecord, autoReplyEnabled: true,
    senderPolicies: new Map([[JSON.stringify(['corp-a:user-1', 'sender-1']), { blocked: true }]]) }), 'sender-blocked')
  assert.equal(evaluateAutoReplyPolicy({ record: { ...baseRecord, autoCancelled: true }, autoReplyEnabled: true }), 'cancelled')
  assert.equal(evaluateAutoReplyPolicy({ record: baseRecord, autoReplyEnabled: true, autoReplyAt: 101 }), 'stale')
  assert.equal(evaluateAutoReplyPolicy({ record: baseRecord, autoReplyEnabled: true, autoReplyAt: 100 }), '')
})

test('@all manual-only rule wins over fixed acknowledgement and high-confidence suggestions', () => {
  const allRecord = { ...baseRecord, groupAll: true, text: '@all 替换好了' }
  assert.equal(evaluateAutoReplyBlocker({ record: allRecord, autoAck: true, config: baseConfig,
    knowledgeOrganizationCandidate: true, knowledgeAutoReplyAllowed: true }), 'group-all-manual-only')
  assert.equal(evaluateAutoReplyBlocker({ record: allRecord, autoAck: false, config: baseConfig,
    knowledgeOrganizationCandidate: true, knowledgeAutoReplyAllowed: true }), 'group-all-manual-only')
})

test('fixed completion acknowledgement keeps recipient authorization gates', () => {
  const completion = { ...baseRecord, text: '@同事 替换好了' }
  assert.equal(evaluateAutoReplyBlocker({ record: completion, autoAck: true, config: baseConfig,
    knowledgeOrganizationCandidate: false, knowledgeAutoReplyAllowed: false }), 'conversation-not-approved')
  assert.equal(evaluateAutoReplyBlocker({ record: completion, autoAck: true, config: baseConfig,
    knowledgeOrganizationCandidate: true, knowledgeAutoReplyAllowed: false }), 'organization-member-unverified')
  assert.equal(evaluateAutoReplyBlocker({ record: completion, autoAck: true, config: baseConfig,
    knowledgeOrganizationCandidate: true, knowledgeAutoReplyAllowed: true }), '')
})

test('knowledge and confidence blockers remain distinct', () => {
  const knowledgeConfig = { ...baseConfig, knowledgeEnabled: true, knowledgeApprovedModel: 'github-copilot/gpt-6-luna' }
  const ungrounded = { ...baseRecord, suggestion: { ...baseRecord.suggestion, knowledgeStatus: 'no-evidence' } }
  assert.equal(evaluateAutoReplyBlocker({ record: ungrounded, config: knowledgeConfig }), 'no-evidence')
  const lowConfidence = { ...baseRecord, suggestion: { ...baseRecord.suggestion, confidence: 0.94 } }
  assert.equal(evaluateAutoReplyBlocker({ record: lowConfidence, config: baseConfig }), 'below-threshold')
  assert.equal(canAutoReply({ policy: '', knowledgeEnabled: false, destinationAllowed: false }), true)
  assert.equal(canAutoReply({ policy: 'group-all-manual-only', knowledgeEnabled: false, destinationAllowed: true }), false)
})

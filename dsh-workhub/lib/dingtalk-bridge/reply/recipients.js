import { parseLooseJson, runDws } from '../dws.js'
import { knowledgeConversationKey, senderPolicyKey } from '../auto-reply-policy.js'
import { internalGroupAudience, verifyGroupEmployees } from '../group-audience.js'

export function knowledgeOrganizationCandidate(service, record) {
  return Boolean(service.config.knowledgeAutoReplyCorpId && knowledgeConversationKey(record) && senderPolicyKey(record) &&
    (record.kind === 'dm' || record.groupMention === true) &&
    service.state.profiles.some(profile => profile.profile === record.profile &&
      profile.corpId === service.config.knowledgeAutoReplyCorpId && profile.status === 'active'))
}

export function knowledgeAutoReplyAllowed(service, record) {
  if (!service.config.knowledgeAutoReplyCorpId) {
    return service.config.knowledgeAutoReplyConversations.has(knowledgeConversationKey(record))
  }
  const proof = service.verifiedKnowledgeRecipients.get(record)
  return knowledgeOrganizationCandidate(service, record) && proof?.corpId === service.config.knowledgeAutoReplyCorpId &&
    proof.senderKey === senderPolicyKey(record) && proof.destination === knowledgeConversationKey(record) &&
    proof.suggestion === record.suggestion && proof.expiresAt > Date.now()
}

export async function lookupKnowledgeEmployee(service, profile, senderId) {
  const result = await runDws(service.config.dwsPath, [
    'contact', 'user', 'get-by-open-dingtalk-id', '--profile', profile, '--id', senderId,
    '--timeout', '8', '-f', 'json',
  ], { timeoutMs: 10000 })
  if (result.code !== 0) return false
  const payload = parseLooseJson(result.stdout)
  return payload?.success === true && typeof payload.user_id === 'string' && payload.user_id.trim() !== ''
}

export async function readKnowledgeGroupAudience(service, profile, identity) {
  const read = async args => {
    const result = await runDws(service.config.dwsPath, [...args, '--profile', profile, '--timeout', '8', '-f', 'json'], { timeoutMs: 10000 })
    return result.code === 0 ? parseLooseJson(result.stdout) : null
  }
  const [info, roster] = await Promise.all([
    read(['im', '+conversation-info', '--group', identity.conversationId]),
    read(['im', '+chat-members-list', '--conversation-id', identity.conversationId, '--page-limit', '4']),
  ])
  return internalGroupAudience(info, roster, identity)
}

export async function verifyKnowledgeGroup(service, profile, identity) {
  if (service.verifyingKnowledgeGroup) return false
  service.verifyingKnowledgeGroup = true
  const deadline = Date.now() + 25000
  try {
    const ids = await service.readKnowledgeGroupAudience(profile, identity)
    if (!ids || !await verifyGroupEmployees(ids, id => service.lookupKnowledgeEmployee(profile, id), deadline)) return false
    const current = await service.readKnowledgeGroupAudience(profile, identity)
    return Date.now() < deadline && current?.length === ids.length && ids.every((id, index) => current[index] === id)
  } finally {
    service.verifyingKnowledgeGroup = false
  }
}

export async function verifyKnowledgeRecipient(service, record) {
  if (!service.knowledgeOrganizationCandidate(record)) return
  const { profile, senderId, suggestion, kind, conversationId } = record
  const corpId = service.config.knowledgeAutoReplyCorpId
  const senderKey = senderPolicyKey(record)
  const destination = knowledgeConversationKey(record)
  try {
    const verified = kind === 'group'
      ? await service.verifyKnowledgeGroup(profile, { corpId, conversationId, senderId })
      : await service.lookupKnowledgeEmployee(profile, senderId)
    if (verified && record.suggestion === suggestion && knowledgeConversationKey(record) === destination &&
        senderPolicyKey(record) === senderKey && service.config.knowledgeAutoReplyCorpId === corpId && service.knowledgeOrganizationCandidate(record)) {
      service.verifiedKnowledgeRecipients.set(record, { corpId, senderKey, destination, suggestion, expiresAt: Date.now() + (kind === 'group' ? 5000 : 15000) })
    }
  } catch {
    // Lookup failure never authorizes sending.
  }
}

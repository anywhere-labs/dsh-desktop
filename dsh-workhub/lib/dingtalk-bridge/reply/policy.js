import { senderPolicyKey } from '../auto-reply-policy.js'
import { isFixedAutoAckCandidate } from '../auto-ack.js'

/** Deterministic base policy shared by suggestion and send paths. */
export function evaluateAutoReplyPolicy({
  record,
  allowAutoAck = false,
  sourceBlocked = false,
  autoReplyEnabled = false,
  senderPolicies,
  autoReplyAt = 0,
} = {}) {
  if (sourceBlocked) return 'source-rejected'
  if (!autoReplyEnabled && !allowAutoAck) return 'global-off'
  const key = senderPolicyKey(record)
  if (!key) return 'missing-identity'
  const policy = senderPolicies?.get?.(key)
  if (policy?.blocked) return 'sender-blocked'
  if (record?.autoCancelled || record?.reply?.ok) return 'cancelled'
  if (policy && !(Number(record?.at) > policy.changedAt && Number(record?.receivedAt ?? record?.at) > policy.changedAt)) return 'stale'
  const enabledAt = Number(autoReplyAt) || 0
  return !allowAutoAck && enabledAt > 0 && !(Number(record?.at) >= enabledAt) ? 'stale' : ''
}

/**
 * Return the first stable blocker for automatic delivery. Inputs that require
 * host state (recipient verification and base policy) are supplied by caller.
 */
export function evaluateAutoReplyBlocker({
  record,
  autoAck = false,
  policy = '',
  config = {},
  skipDestination = false,
  knowledgeOrganizationCandidate = false,
  knowledgeAutoReplyAllowed = false,
} = {}) {
  if (policy) return policy
  if (record?.groupAll === true) return 'group-all-manual-only'
  if (autoAck) {
    if (!config.autoAckCompletion || !isFixedAutoAckCandidate(record)) return 'auto-ack-rule-no-longer-matches'
    if (!knowledgeOrganizationCandidate) return 'conversation-not-approved'
    if (config.allowUnverifiedAutoReply) return ''
    return knowledgeAutoReplyAllowed ? '' : 'organization-member-unverified'
  }

  const suggestion = record?.suggestion
  const status = suggestion?.knowledgeStatus
  if (suggestion?.replyKind === 'acknowledgement' && !suggestion.contextEvidence) return 'no-context-evidence'
  if (config.knowledgeEnabled && suggestion?.replyKind === 'acknowledgement') {
    if (!skipDestination) {
      if (config.allowUnverifiedAutoReply) {
        if (!knowledgeOrganizationCandidate) return 'conversation-not-approved'
      } else if (!knowledgeAutoReplyAllowed) {
        if (!knowledgeOrganizationCandidate) return 'conversation-not-approved'
        return record.kind === 'group' ? 'organization-group-unverified' : 'organization-member-unverified'
      }
    }
    if (!suggestion.provider || !suggestion.model || !config.knowledgeApprovedModel ||
        `${suggestion.provider}/${suggestion.model}` !== config.knowledgeApprovedModel) return 'model-not-approved'
  } else if (config.knowledgeEnabled) {
    if (['no-directories', 'model-not-approved', 'no-evidence', 'no-grounded-reply', 'model-error',
      'knowledge-incomplete', 'partial-evidence', 'conflicting-evidence', 'invalid-model-output',
      'qa-project-uncertain', 'qa-save-failed', 'qa-scoped-evidence'].includes(status)) return status
    if (!skipDestination) {
      if (config.allowUnverifiedAutoReply) {
        if (!knowledgeOrganizationCandidate) return 'conversation-not-approved'
      } else if (!knowledgeAutoReplyAllowed) {
        if (!knowledgeOrganizationCandidate) return 'conversation-not-approved'
        return record.kind === 'group' ? 'organization-group-unverified' : 'organization-member-unverified'
      }
    }
    if (status !== 'draft' || !suggestion.citations?.length) return 'no-grounded-reply'
    if (suggestion.citations.some(source => source.sourceType === 'dingtalk-history') && suggestion.historySearchComplete !== true) return 'chat-history-incomplete'
    if (`${suggestion.provider}/${suggestion.model}` !== config.knowledgeApprovedModel) return 'model-not-approved'
  } else if (status) return 'no-suggestion'

  if (!suggestion?.ok || !suggestion.text?.trim()) return 'no-suggestion'
  if (suggestion.needsHuman !== false) return 'needs-human'
  if (!Number.isFinite(suggestion.confidence) || suggestion.confidence < config.minConfidence) return 'below-threshold'
  return ''
}

export function canAutoReply({ policy = '', knowledgeEnabled = false, destinationAllowed = false } = {}) {
  return !policy && (!knowledgeEnabled || destinationAllowed)
}

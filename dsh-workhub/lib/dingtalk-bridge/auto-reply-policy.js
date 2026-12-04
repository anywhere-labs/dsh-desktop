import { createHash } from 'node:crypto'

function identity(value) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 512 ? value.trim() : ''
}

export function senderPolicyKey(record) {
  const profile = identity(record?.profile)
  const sender = identity(record?.senderId)
  return profile && sender ? JSON.stringify([profile, sender]) : ''
}

export function knowledgeConversationKey(record) {
  const profile = identity(record?.profile)
  const kind = record?.kind
  const id = identity(kind === 'group' ? record?.conversationId : record?.senderId)
  return profile && id && (kind === 'group' || kind === 'dm') ? JSON.stringify([profile, kind, id]) : ''
}

export function normalizeKnowledgeConversations(entries) {
  const keys = new Set()
  for (const entry of entries) {
    try {
      const parts = JSON.parse(entry)
      if (!Array.isArray(parts) || parts.length !== 3) continue
      const [profile, kind, id] = parts
      const key = knowledgeConversationKey({ profile, kind, senderId: id, conversationId: id })
      if (key) keys.add(key)
    } catch {
      // Invalid keys never authorize a destination.
    }
  }
  return keys
}

// Refusal keys use a stable destination scope, never display labels or profile aliases.
export function rejectionKeyOf(record) {
  const scope = knowledgeConversationKey(record)
  return scope ? createHash('sha256').update(scope).digest('hex') : ''
}

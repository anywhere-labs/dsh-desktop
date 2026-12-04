const MAX_MEMBERS = 100
const LOOKUP_CONCURRENCY = 4

export function internalGroupAudience(info, roster, { corpId, conversationId, senderId }) {
  const group = info?.result?.conversationInfo
  if (info?.success !== true || group?.singleChat !== false || group.corpId !== corpId ||
      group.openConversationId !== conversationId || roster?.conversationId !== conversationId) return null
  const { users, bots, buckets, counts } = roster
  if (roster.complete !== true || roster.partial !== false || roster.hasMore !== false ||
      roster.failedCount !== 0 || !Array.isArray(roster.failures) || roster.failures.length !== 0 ||
      buckets?.users?.complete !== true || buckets.users.hasMore !== false || buckets.users.partial !== false ||
      buckets.bots?.complete !== true || buckets.bots.count !== 0 || !Array.isArray(bots) || bots.length !== 0 ||
      !Array.isArray(users) || users.length === 0 || users.length > MAX_MEMBERS ||
      counts?.users !== users.length || counts.total !== users.length || counts.bots !== 0 ||
      buckets.users.count !== users.length || group.memberCount !== users.length) return null
  const ids = users.map(member => member?.openDingtalkId)
  if (ids.some(id => typeof id !== 'string' || id.length > 512 || id.trim() !== id || id === '') ||
      new Set(ids).size !== ids.length || !ids.includes(senderId)) return null
  return ids.sort()
}

export async function verifyGroupEmployees(ids, lookup, deadline) {
  for (let index = 0; index < ids.length; index += LOOKUP_CONCURRENCY) {
    if (Date.now() >= deadline) return false
    const results = await Promise.all(ids.slice(index, index + LOOKUP_CONCURRENCY).map(lookup))
    if (results.some(result => result !== true)) return false
  }
  return Date.now() < deadline
}

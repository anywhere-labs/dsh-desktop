const PAGE_SIZE = 50
const PAGE_LIMIT = 500 // Bound the entire read, not just one thread.
const MAX_TIME = Date.parse('9999-12-31T23:59:59.999Z')
const PROFILE_ID = /^[A-Za-z0-9_][\w.-]{0,249}:[A-Za-z0-9_][\w.-]{0,249}$/u
const GROUP_ID = /^cid[A-Za-z0-9_+\-/=]{9,509}$/iu
const OPAQUE_ID = /^[A-Za-z0-9_+][A-Za-z0-9_+./=-]{0,511}$/u
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isId = (value, pattern) => typeof value === 'string' && pattern.test(value) && value === value.trim()
const isTime = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIME

function replyTime(value) {
  // As with conversation history, the CLI's timezone-less display is UTC+08:00.
  const text = typeof value === 'string' ? value.trim() : ''
  let at
  if (typeof value === 'number' || /^\d+(?:\.\d+)?$/u.test(text)) {
    const number = Number(value)
    at = Math.round(number < 1e11 ? number * 1000 : number)
  } else {
    const match = /^(\d{4}-\d{2}-\d{2})[T ]((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/u.exec(text)
    if (!match) return null
    const date = new Date(`${match[1]}T00:00:00Z`)
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== match[1]) return null
    at = Date.parse(`${match[1]}T${match[2]}${match[3] ?? ''}${match[4] ?? '+08:00'}`)
  }
  return isTime(at) && at > 0 ? at : null
}

function replyId(value) {
  if (isId(value, OPAQUE_ID)) return value
  return Number.isSafeInteger(value) && value > 0 ? String(value) : null
}

function replyText(row) {
  const type = typeof row.messageType === 'string' ? row.messageType.toLowerCase() : row.messageType
  if (type != null && type !== 'text' && type !== '1' && type !== 1) return ''
  if ((row.contentDecrypted != null && row.contentDecrypted !== true) || ['forwarded', 'resourceRefs'].some(key =>
    row[key] != null && (!Array.isArray(row[key]) || row[key].length))) return ''
  const text = typeof row.text === 'string' ? row.text.trim() : ''
  return /^\[(?:加密消息[^\]]*|图片|语音|视频|文件|合并转发|卡片)\]/u.test(text) ? '' : text
}

function unwrapResult(result) {
  const isProcess = isRecord(result) && 'stdout' in result
  if (isProcess && (result.code !== 0 || result.error)) return { reason: 'read-failure' }
  let root = isProcess ? result.stdout : result
  if (typeof root === 'string') {
    try { root = JSON.parse(root) } catch { return { reason: 'invalid-response' } }
  }
  if (!isRecord(root)) return { reason: 'invalid-response' }
  const page = Array.isArray(root.replies) ? root : root.data
  for (const layer of [root, page]) {
    if (layer?.error || (layer?.ok !== undefined && layer.ok !== true) ||
      (layer?.outcome !== undefined && layer.outcome !== 'success') || layer?.dry_run === true) return { reason: 'read-failure' }
  }
  return isRecord(page) && Array.isArray(page.replies) ? { page } : { reason: 'invalid-response' }
}

function paging(page, cursor) {
  if (['partial', 'truncated', 'truncatedByPageLimit', 'truncatedByResultLimit'].some(key =>
    page[key] !== undefined && page[key] !== false) ||
    ['failedCount', 'decryptFailedCount'].some(key => page[key] !== undefined && page[key] !== 0) ||
    ['failures', 'decryptFailures'].some(key => page[key] !== undefined && (!Array.isArray(page[key]) || page[key].length))) {
    return { reason: 'partial-result' }
  }
  if (page.paginationKnown !== true || typeof page.hasMore !== 'boolean') return { reason: 'pagination-unknown' }
  if (page.order != null && page.order !== 'desc') return { reason: 'inconsistent-pagination' }
  if (!page.hasMore) {
    if (page.nextPage != null || page.nextPageToken != null) return { reason: 'inconsistent-pagination' }
    if (page.complete !== true || (page.stopReason != null && page.stopReason !== 'source_complete')) return { reason: 'incomplete-result' }
    return { exhausted: true }
  }
  if (page.complete !== false || (page.stopReason != null && page.stopReason !== 'single_page') || !page.replies.length) {
    return { reason: 'inconsistent-pagination' }
  }
  const raw = page.nextPage?.nextCursor
  const token = typeof raw === 'number' && Number.isSafeInteger(raw) ? String(raw) : raw
  if (typeof token !== 'string' || !/^\d+$/u.test(token) || token !== token.trim() ||
    !isTime(Number(token)) || Number(token) === 0 || token.length > 32) return { reason: 'invalid-page-token' }
  if (page.nextPage.direction !== 'older') return { reason: 'inconsistent-pagination' }
  const nextAt = Number(token)
  if (nextAt >= cursor) return { reason: nextAt === cursor ? 'repeated-page-token' : 'out-of-order' }
  return { token, nextAt }
}

/**
 * Read the supplied group threads within the fixed [after, end) epoch-ms window.
 * `run` is a bound runDws (or a decoded fixture); `onPage` is awaited with only
 * { messageId, at, text } in ascending time order within that page. Threads and
 * pages within threads are not delivered in global chronological order.
 * Coverage is for these thread IDs only; it does not prove discovery of every
 * thread in a group. `seen` counts unique in-window replies, including unsupported.
 */
export async function readConversationThreads({ profile, conversationId, threadIds, after = 0, end, run, onPage } = {}) {
  const coverage = {
    complete: false, reason: 'invalid-scope', seen: 0, textCount: 0, unsupportedCount: 0,
    threadCount: 0, completedThreadCount: 0, duplicateCount: 0, malformedCount: 0,
    oldest: null, newest: null, end: null, pages: 0, pageSize: PAGE_SIZE, pageLimit: PAGE_LIMIT,
  }
  const stop = reason => ({ ...coverage, complete: reason === 'complete', reason })
  if (!isId(profile, PROFILE_ID) || !isId(conversationId, GROUP_ID) || !Array.isArray(threadIds)) return coverage
  const threads = [...new Set(threadIds)]
  if (!threads.every(id => isId(id, OPAQUE_ID))) return coverage
  coverage.threadCount = threads.length
  if (typeof run !== 'function' || typeof onPage !== 'function') return stop('invalid-callback')
  const start = after ?? 0
  if (!isTime(start) || !isTime(end) || start > end) return stop('invalid-checkpoint')
  coverage.end = end
  if (start === end) {
    coverage.completedThreadCount = threads.length
    return stop('complete')
  }

  const ids = new Map()
  for (const threadId of threads) {
    const args = ['--profile', profile, 'chat', '+thread-replies', '--group', conversationId,
      '--thread-id', threadId, '--limit', String(PAGE_SIZE), '--order', 'desc', '--no-reactions', '-f', 'json']
    // In v1.0.70 thread_replies.go, forward=false and --time and --page-token
    // both set startTime. Start at the upper edge; only the raw nextCursor has
    // the precision needed for later requests. Never derive it from a reply.
    let boundary = ['--time', new Date(end).toISOString()]
    let cursor = end
    let oldestPageTime = Infinity
    while (true) {
      if (coverage.pages >= PAGE_LIMIT) return stop('page-limit')
      let result
      try {
        result = await run([...args, ...boundary], { timeoutMs: 30_000 })
      } catch {
        return stop('read-failure')
      }
      if (result?.timedOut) return stop('timeout')
      const { page, reason } = unwrapResult(result)
      if (reason) return stop(reason)
      if (page.conversationId !== conversationId || page.threadId !== threadId || page.replies.some(row =>
        (row?.conversationId != null && row.conversationId !== conversationId) ||
        (row?.threadId != null && row.threadId !== threadId))) return stop('scope-mismatch')
      if (page.replies.length > PAGE_SIZE) return stop('page-size-limit')
      if ((page.count != null && page.count !== page.replies.length) || (page.pagesFetched != null && page.pagesFetched !== 1)) {
        return stop('invalid-response')
      }
      const next = paging(page, cursor)
      if (next.reason) return stop(next.reason)

      const normalized = []
      let duplicateCount = 0
      let pageOldest = oldestPageTime
      for (const row of page.replies) {
        const messageId = isRecord(row) ? replyId(row.messageId) : null
        const at = isRecord(row) ? replyTime(row.createTime) : null
        if (!messageId || at == null) {
          coverage.malformedCount += 1
          continue
        }
        if (at >= start && at < end && ids.has(messageId)) {
          if (ids.get(messageId) !== at) return stop('inconsistent-reply')
          duplicateCount += 1
          continue
        }
        if (at > oldestPageTime) return stop('out-of-order')
        pageOldest = Math.min(pageOldest, at)
        if (at < start || at >= end) continue
        ids.set(messageId, at)
        normalized.push({ messageId, at, text: replyText(row) })
      }
      if (coverage.malformedCount > 0) return stop('malformed-replies')
      normalized.sort((a, b) => a.at - b.at)
      const entries = normalized.filter(entry => entry.text !== '')
      const textCount = entries.length
      const first = normalized[0]?.at
      const last = normalized.at(-1)?.at
      try {
        await onPage(entries)
      } catch {
        return stop('page-consumer-failure')
      }
      coverage.pages += 1
      coverage.seen += normalized.length
      coverage.textCount += textCount
      coverage.unsupportedCount += normalized.length - textCount
      coverage.duplicateCount += duplicateCount
      if (first != null) {
        coverage.oldest = Math.min(coverage.oldest ?? first, first)
        coverage.newest = Math.max(coverage.newest ?? last, last)
      }
      // A cursor at `start` may split inclusive ties. Stop only strictly below
      // it, or when the source explicitly confirms that no more replies exist.
      if (next.exhausted || next.nextAt < start) {
        coverage.completedThreadCount += 1
        break
      }
      cursor = next.nextAt
      oldestPageTime = pageOldest
      boundary = ['--page-token', next.token]
    }
  }
  return stop('complete')
}

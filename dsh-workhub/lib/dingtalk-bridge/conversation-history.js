const PAGE_SIZE = 50
const PAGE_LIMIT = 200
const DIRECT_START = '1999-01-01T00:00:00Z' // Before DingTalk existed; DM asc requires a start.
const RUN_OPTIONS = { timeoutMs: 30_000 }

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isExactId = (value) => typeof value === 'string' && /^[^\s,\x00-\x1f\x7f]+$/u.test(value) && !value.startsWith('-')

function messageTime(value) {
  // The CLI's timezone-less display timestamps are in UTC+08:00, not host local time.
  const text = typeof value === 'string' ? value.trim() : ''
  let at
  if (typeof value === 'number' || /^\d+(?:\.\d+)?$/.test(text)) {
    const number = Number(value)
    at = Math.round(number < 1e11 ? number * 1000 : number)
  } else {
    const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.exec(text)
    if (!match) return null
    at = Date.parse(`${match[1]}T${match[2]}${match[3] ?? ''}${match[4] ?? '+08:00'}`)
  }
  return Number.isSafeInteger(at) && at > 0 && at <= 8.64e15 ? at : null
}

function stableMessageId(row) {
  const id = row.messageId ?? row.openMessageId ?? row.message_id ?? row.msgId
  if (typeof id === 'string' && id.trim() && id === id.trim()) return id
  if (Number.isSafeInteger(id) && id > 0) return String(id)
  return null
}

function plainText(row) {
  const type = row.messageType ?? row.msgType ?? row.message_type
  if (type != null && !['text', '1'].includes(String(type).toLowerCase())) return ''
  if (row.contentDecrypted === false || row.forwarded?.length || row.resourceRefs?.length) return ''
  const text = typeof row.text === 'string' ? row.text.trim() : ''
  if (/^\[(?:加密消息[^\]]*|图片|语音|视频|文件|合并转发|卡片)\](?:\s|$)/u.test(text)) return ''
  return text
}

function unwrapResult(result) {
  const commandResult = isRecord(result) && 'stdout' in result
  let root = commandResult ? result.stdout : result
  const failed = commandResult && result.code !== 0
  if (typeof root === 'string') {
    try { root = JSON.parse(root) } catch { root = null }
  }
  if (!isRecord(root)) return { failed, page: null }
  const partialResult = root.error?.details?.partialResult
  const page = [root, root.data, partialResult].find((item) => isRecord(item) && Array.isArray(item.messages))
  return {
    failed: failed || Boolean(root.error) || ['failure', 'partial_failure'].includes(root.outcome),
    page: page ?? null,
  }
}

/**
 * Read one exact CLI profile and one conversation. `after` is an inclusive epoch-ms
 * checkpoint (0/null/undefined = initial read); replay that millisecond and persist
 * idempotently by messageId because several messages can have the same timestamp.
 * `run(args, options)` is a bound runDws, or a fixture returning the JSON ledger.
 * `onPage(entries)` is awaited before fetching the next page, including empty pages;
 * entries are in nondecreasing time order and contain only { messageId, at, text }.
 * `complete` means the CLI confirmed exhaustion of the requested API range and every
 * page was delivered; it says nothing about client UI visibility, retention or late
 * arrivals. On a committed complete result `end` can be used as the next `after`
 * without replaying the prior window. Do not advance it on an incomplete result.
 */
export async function readConversationHistory({ profile, kind, conversationId, senderId, after, run, onPage,
  continuation, onYield, pagesPerRun = PAGE_LIMIT } = {}) {
  const coverage = {
    complete: false,
    reason: 'invalid-scope',
    seen: 0,
    textCount: 0,
    unsupportedCount: 0,
    threadRootCount: 0,
    unresolvedThreadMarkerCount: 0,
    duplicateCount: 0,
    malformedCount: 0,
    oldest: null,
    newest: null,
    end: null,
    pages: 0,
    pageSize: PAGE_SIZE,
    pageLimit: PAGE_LIMIT,
  }
  const stop = (reason) => ({ ...coverage, complete: reason === 'complete', reason })
  const parts = typeof profile === 'string' ? profile.split(':') : []
  if (parts.length !== 2 || !parts.every(isExactId)) return coverage
  const group = kind === 'group'
  if (group) {
    // Match the CLI's direct-ID classifier; --group would otherwise resolve a name.
    if (typeof conversationId !== 'string' || !/^cid[A-Za-z0-9_+\-=/]{9,}$/i.test(conversationId)) return coverage
  } else if (kind !== 'dm' || !isExactId(senderId)) {
    return coverage
  }
  if (typeof run !== 'function' || typeof onPage !== 'function') return stop('invalid-callback')

  // dws's display projection may omit fractions; close the scan before the
  // current second so that the next incremental window can start at exactly end.
  const identity = JSON.stringify([profile, kind, group ? conversationId : senderId, after ?? null])
  if (continuation && continuation.identity !== identity) return stop('invalid-checkpoint')
  const end = continuation?.coverage.end ?? Math.floor(Date.now() / 1000) * 1000
  if (continuation) Object.assign(coverage, continuation.coverage)
  if (after != null && (!Number.isSafeInteger(after) || after < 0 || after > end)) return stop('invalid-checkpoint')
  coverage.end = end
  if (after === end) return stop('complete') // An empty window needs no CLI call.
  const start = after || (group ? null : Date.parse(DIRECT_START))
  const args = [
    '--profile', profile, 'chat', '+chat-messages',
    group ? '--group' : '--open-dingtalk-id', group ? conversationId : senderId,
    '--order', 'asc', '--end', new Date(end).toISOString(), '--limit', String(PAGE_SIZE), '--no-reactions', '-f', 'json',
  ]
  if (start != null) args.push('--start', after ? new Date(after).toISOString() : DIRECT_START)

  const ids = new Set(continuation?.ids)
  const tokens = new Set(continuation?.tokens)
  let token = continuation?.token
  for (let index = 0; index < Math.min(PAGE_LIMIT, pagesPerRun); index += 1) {
    let result
    try {
      result = await run(token ? [...args, '--page-token', token] : [...args], { ...RUN_OPTIONS })
    } catch {
      return stop('read-failure')
    }
    if (result?.timedOut) return stop('timeout')
    const { failed, page } = unwrapResult(result)
    if (!page) return stop(failed ? 'read-failure' : 'invalid-response')
    const rows = page.messages
    if (rows.length > PAGE_SIZE) return stop('page-size-limit')
    if (group && rows.some((row) => row?.conversationId != null && row.conversationId !== conversationId)) {
      return stop('scope-mismatch')
    }
    // A selected peer/room is not a request to filter by the triggering sender.
    if (page.senderFilter?.requested === true || page.senderFilter?.applied === true) return stop('scope-mismatch')

    const normalized = []
    let malformed = 0
    for (const row of rows) {
      const messageId = isRecord(row) ? stableMessageId(row) : null
      const at = isRecord(row) ? messageTime(row.createTime ?? row.create_time ?? row.timestamp) : null
      if (!messageId || at == null) {
        malformed += 1
        continue
      }
      if ((start != null && at < start) || at >= end) continue
      if (ids.has(messageId)) {
        coverage.duplicateCount += 1
        continue
      }
      ids.add(messageId)
      normalized.push({ messageId, at, text: plainText(row),
        thread: group ? row.threadId ?? row.openConvThreadId ?? row.topicId : undefined })
    }
    coverage.malformedCount += malformed
    normalized.sort((a, b) => a.at - b.at)
    if (coverage.newest != null && normalized.length > 0 && normalized[0].at < coverage.newest) {
      return stop('out-of-order')
    }
    const entries = normalized.filter((entry) => entry.text !== '').map(({ messageId, at, text }) => ({ messageId, at, text }))
    const textCount = entries.length
    try {
      await onPage(entries, { threadIds: [...new Set(normalized.map(entry => entry.thread).filter(value => typeof value === 'string' && value))] })
    } catch {
      return stop('page-consumer-failure')
    }
    coverage.pages += 1
    coverage.seen += normalized.length
    coverage.textCount += textCount
    coverage.unsupportedCount += normalized.length - textCount
    coverage.threadRootCount += normalized.filter(entry => entry.thread).length
    coverage.unresolvedThreadMarkerCount += normalized.filter(entry => entry.thread && typeof entry.thread !== 'string').length
    if (normalized.length > 0) {
      coverage.oldest ??= normalized[0].at
      coverage.newest = normalized[normalized.length - 1].at
    }

    if (malformed > 0) return stop('malformed-messages')
    if (page.partial === true || page.truncated === true || page.truncatedByPageLimit === true ||
      page.truncatedByResultLimit === true || page.failedCount > 0 || page.failures?.length > 0 ||
      page.decryptFailedCount > 0 || page.decryptFailures?.length > 0) return stop('partial-result')
    if (failed) return stop('read-failure')
    if (page.count != null && page.count !== rows.length) return stop('invalid-response')
    if (page.paginationKnown === false || typeof page.hasMore !== 'boolean') return stop('pagination-unknown')
    if (!page.hasMore) {
      if (page.nextPageToken || page.nextPage) return stop('inconsistent-pagination')
      return stop(page.complete === true ? 'complete' : 'incomplete-result')
    }
    if (page.complete !== false) return stop('inconsistent-pagination')
    const next = page.nextPageToken
    if (typeof next !== 'string' || next.trim() !== next || next === '' || next.length > 8192) return stop('missing-page-token')
    if (tokens.has(next)) return stop('repeated-page-token')
    tokens.add(next)
    token = next
  }
  if (token && typeof onYield === 'function') {
    onYield({ identity, coverage: { ...coverage }, ids, tokens, token })
    return stop('continuation-available')
  }
  return stop('page-limit')
}

import { describeFailure, parseLooseJson } from '../dws.js'
import { rejectionKeyOf } from '../auto-reply-policy.js'

/** Reject raw model JSON that would be interpreted as an empty structured DWS message. */
export function looksLikeJsonEnvelope(text) {
  const raw = String(text ?? '').trim()
  if (!raw.startsWith('{') || !raw.endsWith('}')) return false
  try {
    const payload = JSON.parse(raw)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
    return ['reply', 'replies', 'needsHuman', 'needs_human', 'confidence', 'reason'].some(key => key in payload)
  } catch {
    return false
  }
}

/** Detect a retry that reuses a consumed DingTalk idempotency key. */
export function isDuplicateSendFailure(text) {
  const value = String(text ?? '')
  return /Request is repeated with uuid/i.test(value) || /is repeated with uuid/i.test(value) || /幂等/.test(value)
}

/** Return whether a group reply has enough identity to mention its sender. */
export function shouldAtSender(config, record) {
  if (!config.groupReplyAt) return false
  if (!record || record.kind !== 'group') return false
  return String(record.senderId ?? '') !== '' && String(record.conversationId ?? '') !== ''
}

/** Compose plain reply text, optional configured prefix, and a group mention. */
export function composeReplyBody({ record, text, replyPrefix = '', atSender = false }) {
  const plain = String(text ?? '')
  const prefix = String(replyPrefix ?? '')
  const mention = atSender && record?.kind === 'group' && record.senderId ? `<@${String(record.senderId)}> ` : ''
  return `${mention}${prefix}${plain}`.trim()
}

/** Split one draft into the messages that are sent sequentially. */
export function planReplyParts({ text = '', replies = [], multiSend = true, max = 5 }) {
  const raw = String(text ?? '')
  if (!multiSend) return [raw.trim()].filter(item => item !== '')
  const limit = Math.max(1, Math.min(10, Math.round(Number(max) || 5)))
  const fromModel = Array.isArray(replies) ? replies.map(item => String(item ?? '').trim()).filter(item => item !== '') : []
  const candidates = fromModel.length > 1
    ? fromModel
    : raw.split(/\r?\n+/).map(item => item.trim()).filter(item => item !== '')
  const parts = []
  for (const item of candidates.length > 0 ? candidates : [raw.trim()]) {
    if (item === '') continue
    if (parts.length > 0 && parts[parts.length - 1] === item) continue
    parts.push(item)
    if (parts.length >= limit) break
  }
  return parts
}

/** Build DWS send arguments, including the required AI tag and idempotency key. */
export function buildSendArgs({ record, body, auto = false, dryRun = false, attempt = 0, atSender = false, partIndex = 1 }) {
  const args = ['chat', '+messages-send', '--as', 'user']
  if (record.kind === 'group') args.push('--group', String(record.conversationId ?? ''))
  else args.push('--open-dingtalk-id', String(record.senderId ?? ''))
  args.push('--text', String(body))
  if (atSender && record.kind === 'group' && record.senderId) args.push('--at-open-dingtalk-ids', String(record.senderId))
  const baseKey = `dsh-dingtalk-${String(record.id ?? '')}`
  const tries = Math.max(0, Number(attempt) || 0)
  const part = Math.max(1, Number(partIndex) || 1)
  const key = `${baseKey}${part > 1 ? `-p${part}` : ''}${tries === 0 ? '' : `-r${tries + 1}`}`
  args.push('--idempotency-key', key)
  args.push('--ai-tag')
  if (record.profile) args.push('--profile', String(record.profile))
  if (dryRun) args.push('--dry-run')
  else args.push('--yes')
  return args
}

/** Serialize and send one reply, preventing duplicate concurrent sends for a record. */
export async function deliver(service, record, text, options) {
  if (service.sourceWorkBlocked(record) || service.sendingReplies.has(record) || service.archivePending.has(record) || service.archivedIds.has(record.id)) return false
  service.sendingReplies.add(record)
  try {
    return await deliverReply(service, record, text, options)
  } finally {
    service.sendingReplies.delete(record)
  }
}

/** Perform all final recipient, policy, formatting, retry, and persistence checks. */
export async function deliverReply(service, record, text, { auto = false, autoAck = false, imageCount = 0, replies = [] } = {}) {
  if (service.sourceWorkBlocked(record)) return false
  const key = rejectionKeyOf(record)
  const waitForRefusal = () => service.pendingSourceRefusals.get(key)?.catch(() => {})
  const destinationBlocked = profile => service.sourceWorkBlocked(record) ||
    (profile !== record.profile && service.sourceWorkBlocked({ ...record, profile }))
  const replyPrefix = autoAck ? '' : service.config.replyPrefix
  const atSender = !autoAck && service.shouldAtSender(record)
  const body = composeReplyBody({ record, text, replyPrefix, atSender })
  if (body === '') return false

  if (looksLikeJsonEnvelope(body)) {
    record.reply = {
      text: body.slice(0, 400), at: Date.now(), atSender, ok: false,
      error: '回复内容看起来是模型的原始 JSON，不是能直接发送的文本。请点「换一条建议」，或手动输入回复后再发送。',
      auto,
    }
    record.status = 'failed'
    service.broadcast()
    await service.saveState().catch(() => {})
    return false
  }

  if (auto && !service.canSendAutomatically(record)) {
    record.autoReplyDecision = { code: service.autoReplyBlocker(record) }
    record.status = 'suggested'
    record.autoCancelled = true
    record.needsHuman = false
    record.reply = null
    service.broadcast()
    service.saveState().catch(() => {})
    return false
  }

  const imagesUsed = Math.max(
    imageCount,
    Array.isArray(record.images) ? record.images.filter(item => item.state === 'ready').length : 0,
  )

  if (record.kind === 'group' && record.conversationId === '') {
    record.reply = { text: String(text ?? ''), at: Date.now(), atSender, ok: false, error: '缺少群会话 ID，无法发送', auto }
    record.status = 'failed'
    service.broadcast()
    return false
  }
  if (record.kind !== 'group' && record.senderId === '') {
    record.reply = { text: String(text ?? ''), at: Date.now(), atSender, ok: false, error: '缺少对方 openDingTalkId，无法发送', auto }
    record.status = 'failed'
    service.broadcast()
    return false
  }

  const burnedKey = Boolean(
    (record.reply && record.reply.duplicate) || isDuplicateSendFailure(record.error) ||
      isDuplicateSendFailure(record.reply && record.reply.error),
  )
  const attempt = Math.max(0, Number(record.sendAttempts) || 0, burnedKey ? 1 : 0)
  record.sendAttempts = attempt + 1
  const parts = planReplyParts({ text, replies, multiSend: service.config.multiSend, max: service.config.multiSendMax })
  if (parts.length === 0) return false

  const sent = []
  const authorizedSuggestion = record.suggestion
  const analysisSource = auto ? {
    kind: authorizedSuggestion.knowledgeStatus ? 'knowledge' : 'conversation',
    contextCount: authorizedSuggestion.contextCount ?? 0,
    imageCount: authorizedSuggestion.imageCount ?? 0,
    citations: (authorizedSuggestion.citations ?? []).map(({ title, section }) => ({ title, section })),
  } : undefined
  let failureText = ''
  let duplicateAny = false
  let cancelled = false
  if (auto) record.status = 'sending'
  for (let index = 0; index < parts.length; index += 1) {
    let pending = waitForRefusal()
    if (pending) await pending
    const profile = auto ? record.profile : service.knownProfile(record.profile)
    if (destinationBlocked(profile || service.state.currentProfile)) return false
    if (auto && (record.suggestion !== authorizedSuggestion || !service.canSendAutomatically(record))) {
      record.autoReplyDecision = { code: service.autoReplyBlocker(record) || 'cancelled' }
      cancelled = true
      break
    }
    const part = parts[index]
    const partIndex = index + 1
    const partAt = atSender && partIndex === 1
    const partBody = composeReplyBody({ record, text: part, replyPrefix, atSender: partAt })
    if (partBody === '') continue
    const args = buildSendArgs({
      record: { ...record, profile }, body: partBody, auto, dryRun: service.config.dryRun,
      attempt, atSender: partAt, partIndex,
    })
    let result = await service.runReplyCommand(args)
    pending = waitForRefusal()
    if (pending) await pending
    if (service.sourceWorkBlocked(record)) return false
    let payload = parseLooseJson(result.stdout)
    if (!auto && result.code !== 0 && /profile\b.*not found/i.test(`${result.stderr}${result.stdout}`) && args.includes('--profile')) {
      if (destinationBlocked(service.state.currentProfile)) return false
      const retryArgs = buildSendArgs({
        record: { ...record, profile: '' }, body: partBody, auto, dryRun: service.config.dryRun,
        attempt, atSender: partAt, partIndex,
      })
      result = await service.runReplyCommand(retryArgs)
      pending = waitForRefusal()
      if (pending) await pending
      if (service.sourceWorkBlocked(record)) return false
      payload = parseLooseJson(result.stdout)
    }
    const failed = result.code !== 0 || (payload && (
      payload.ok === false || typeof payload?.error === 'string' || (payload?.error && typeof payload.error === 'object')
    ))
    const duplicate = failed && isDuplicateSendFailure(`${result.stderr}\n${result.stdout}\n${describeFailure(result)}`)
    if (duplicate) duplicateAny = true
    sent.push({ text: part, ok: !failed, error: failed ? (duplicate ? '幂等键重复（已提交过）' : describeFailure(result)) : '' })
    if (failed) {
      failureText = duplicate
        ? '钉钉提示这条回复已经用同一个幂等键提交过（Request is repeated）。如果对方没收到，再点「发送」会自动换新的幂等键重发。'
        : describeFailure(result)
      break
    }
    if (partIndex < parts.length) await new Promise(resolve => setTimeout(resolve, Math.max(100, service.config.multiSendDelayMs)))
  }

  if (cancelled) {
    record.autoCancelled = true
    if (sent.length === 0) {
      record.status = 'suggested'
      service.broadcast()
      service.saveState().catch(() => {})
      return false
    }
    failureText = '自动回复已停止，仅前面的消息已提交 / Auto-reply stopped after partial delivery'
  }
  const failed = failureText !== ''
  record.reply = {
    text: sent.map(item => item.text).join('\n'),
    parts: sent,
    partCount: parts.length,
    at: Date.now(),
    atSender,
    ok: !failed,
    error: failureText,
    auto,
    dryRun: service.config.dryRun === true,
    duplicate: duplicateAny,
    attempt: record.sendAttempts,
    ...(analysisSource && sent.some(item => item.ok) ? { analysisSource } : {}),
    matchBy: imagesUsed > 0 ? 'images' : 'text',
    imageCount: imagesUsed,
  }
  if (auto && failed && !record.autoReplyDecision) record.autoReplyDecision = { code: 'send-failed' }
  record.status = failed ? 'failed' : auto ? 'auto-replied' : 'replied'
  if (failed) record.error = record.reply.error
  else {
    record.error = ''
    record.needsHuman = false
    if (service.config.dryRun === true) record.error = '演练模式：仅预览发送内容，未真实发送'
    service.remember(record, {
      direction: 'out', sender: service.state.selfName || '我', text: record.reply.text,
      at: record.reply.at, key: `${record.id}:reply`,
    })
  }
  service.broadcast()
  service.saveState().catch(() => {})
  return !failed
}

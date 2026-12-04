import { acknowledgementReply, buildAcknowledgementInput, hasHighRiskAcknowledgementContext } from './auto-ack.js'
import { loadPrompt, loadPromptSection, renderPrompt } from './prompt-loader.js'

/**
 * 建议回复层：把一条钉钉消息 + 同来源上下文交给 DSH 的模型，产出可直接发送的回复草稿。
 *
 * 模型被要求输出结构化 JSON：
 *   {"reply":"…","confidence":0.0~1.0,"needsHuman":false,"reason":"…"}
 * confidence 表示「无需本人复核即可直接发送」的把握；
 * needsHuman 为 true、confidence 低于阈值、或输出无法解析时，一律交给人工确认。
 */

export const SUGGEST_SYSTEM_PROMPT = loadPrompt('generalReplySystem')

const CONFIDENCE_FALLBACK = 0.4

/** 时间格式化为 YYYY-MM-DD HH:mm。 */
export function formatClock(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 把 free-form 模型输出里的第一个 JSON 对象取出来。 */
export function extractJsonObject(text) {
  const source = String(text || '')
  const stripped = source.replace(/```(?:json)?/gi, '')
  const start = stripped.indexOf('{')
  if (start < 0) return null
  const end = stripped.lastIndexOf('}')
  if (end <= start) return null
  try {
    return JSON.parse(stripped.slice(start, end + 1))
  } catch {
    return null
  }
}

function clampConfidence(value) {
  const number = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''))
  if (!Number.isFinite(number)) return CONFIDENCE_FALLBACK
  return Math.min(1, Math.max(0, number))
}

/** 去掉模型可能加的「回复：」之类前缀与包裹引号。 */
export function cleanReply(text) {
  let value = String(text || '').trim()
  value = value.replace(/^```[a-z]*\s*/i, '').replace(/```$/i, '').trim()
  value = value.replace(/^(回复|答复|reply|answer)\s*[:：]\s*/i, '').trim()
  if (value.length > 1 && /^".*"$/.test(value) && !value.includes('\n')) {
    value = value.slice(1, -1).trim()
  }
  if (value.length > 1 && /^“.*”$/.test(value) && !value.includes('\n')) {
    value = value.slice(1, -1).trim()
  }
  return value
}

/**
 * 把模型给的 replies 数组清洗成「可以依次发送的多条消息」。
 * 只保留非空、去重（相邻重复）的条目，并按 max 截断。
 */
export function cleanReplies(list, max = 5) {
  const out = []
  for (const item of Array.isArray(list) ? list : []) {
    const text = cleanReply(item)
    if (text === '') continue
    if (out.length > 0 && out[out.length - 1] === text) continue
    out.push(text)
    if (out.length >= Math.max(1, max)) break
  }
  return out
}

/**
 * 解析模型输出。
 * @returns {{ok:boolean, reply:string, replies:string[], confidence:number, needsHuman:boolean, reason:string, format:'json'|'text'|'empty'}}
 */
export function parseSuggestion(text) {
  const raw = String(text || '').trim()
  if (raw === '') {
    return { ok: false, reply: '', replies: [], confidence: 0, needsHuman: true, reason: '模型未返回内容', format: 'empty' }
  }

  const payload = extractJsonObject(raw)
  if (payload && typeof payload === 'object') {
    const replies = cleanReplies(payload.replies ?? payload.messages ?? payload.parts, 10)
    const reply = cleanReply(payload.reply ?? payload.content ?? payload.text ?? '')
    const primary = reply !== '' ? reply : replies[0] || ''
    if (primary !== '') {
      return {
        ok: true,
        reply: primary,
        replies: replies.length > 0 ? replies : [primary],
        confidence: clampConfidence(payload.confidence ?? payload.score),
        needsHuman: Boolean(payload.needsHuman ?? payload.needs_human ?? false),
        reason: String(payload.reason ?? payload.note ?? '').slice(0, 240),
        format: 'json',
      }
    }

    // 模型按约定返回了 JSON，但 reply 是空串（典型：只有图片、它看不见图）。
    // 这时绝不能把整段 JSON 当成草稿塞进输入框——那串东西既不是人话，
    // 发到钉钉还会被当成结构化消息体，报「请求参数不能为空」。
    return {
      ok: false,
      reply: '',
      replies: [],
      confidence: clampConfidence(payload.confidence ?? payload.score),
      needsHuman: true,
      reason: String(payload.reason ?? payload.note ?? '模型没有给出可发送的回复内容，需要你手动回复').slice(0, 240),
      format: 'json-empty',
    }
  }

  const fallback = cleanReply(raw)
  if (fallback === '') {
    return { ok: false, reply: '', replies: [], confidence: 0, needsHuman: true, reason: '模型未返回可用内容', format: 'empty' }
  }
  return {
    ok: true,
    reply: fallback,
    replies: [fallback],
    confidence: CONFIDENCE_FALLBACK,
    needsHuman: true,
    reason: '模型未按约定格式返回，已作为草稿待你确认',
    format: 'text',
  }
}

/** 组装发给模型的 user 消息（纯文本，便于单测）。 */
export function buildSuggestPrompt({ record, history = [], selfName = '我', imageNote = '', imageCount = 0, maxReplies = 5 }) {
  const source = record?.kind === 'group'
    ? `群聊「${record.conversationTitle || record.conversationId || '未知群'}」里 @我 的消息`
    : '私信（单聊）'
  const context = (Array.isArray(history) ? history : []).filter(
    item => item && typeof item.text === 'string' && item.text.trim() !== '',
  )
  const contextLines = context.map(item => {
    const who = item.direction === 'out' ? selfName : item.sender || '对方'
    const text = item.text.replace(/\s*\n\s*/g, ' ').slice(0, 400)
    return `- ${who}：${text}`
  }).join('\n')
  const normalizedImageCount = Number(imageCount) || 0
  const repliesLimit = String(Math.max(1, Math.min(10, Math.round(Number(maxReplies) || 5))))

  return {
    system: renderPrompt('generalReplySystem', { values: { SELF_NAME: selfName || '我', MAX_REPLIES: repliesLimit } }),
    user: renderPrompt('generalReplyUser', {
      values: {
        SOURCE: source,
        SENDER: record?.sender || '未知',
        TIME: formatClock(record?.at),
        CONTEXT_LINES: contextLines,
        MESSAGE: String(record?.text || '').slice(0, 2000),
        IMAGE_COUNT: String(normalizedImageCount),
        IMAGE_NOTE: imageNote,
      },
      conditions: {
        HAS_CONTEXT: context.length > 0,
        HAS_IMAGES: normalizedImageCount > 0,
        HAS_IMAGE_NOTE: normalizedImageCount === 0 && imageNote !== '',
      },
    }),
  }
}

/** 给 llm.stream 组装统一的 options。 */
export function buildStreamOptions({ selection, system, user, timeoutMs, sessionId, images = [] }) {
  const content = [{ type: 'text', text: user }]
  for (const block of Array.isArray(images) ? images : []) {
    if (block && block.type === 'image' && block.attachment) content.push(block)
  }
  const options = {
    provider: selection.provider,
    model: selection.model,
    system,
    messages: [
      {
        id: `dingtalk-suggest-${Date.now()}`,
        role: 'user',
        content,
        source: { kind: 'user' },
      },
    ],
    maxTokens: 900,
  }
  if (selection.reasoningEffort) options.reasoningEffort = selection.reasoningEffort
  if (sessionId) options.sessionId = sessionId
  if (Number.isFinite(timeoutMs)) options.deadlineMs = timeoutMs
  return options
}

/** AbortController 版本的超时包装。 */
export function withDeadline(timeoutMs, parentSignal) {
  const controller = new AbortController()
  const timer = Number.isFinite(timeoutMs) && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null
  const onParentAbort = () => controller.abort()
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort()
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }
  return {
    signal: controller.signal,
    dispose() {
      if (timer) clearTimeout(timer)
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort)
    },
  }
}

const invalidKnowledge = diagnostic => ({ status: 'invalid-model-output', diagnostic })

export function validateDocumentCoverage(payload, questions) {
  const rows = payload?.coverage
  if (!Array.isArray(rows)) return invalidKnowledge('coverage-not-array')
  if (rows.length !== questions.length) return invalidKnowledge('coverage-row-count')
  const seen = new Set()
  const ids = new Set()
  let supported = 0
  let conflict = false
  for (const row of rows) {
    const question = questions.find(q => q.id === row?.id)
    if (!question) return invalidKnowledge('coverage-question-id')
    if (seen.has(question.id)) return invalidKnowledge('coverage-duplicate-question')
    if (!['supported', 'missing', 'conflict'].includes(row.status)) return invalidKnowledge('coverage-status')
    if (!Array.isArray(row.citationIds)) return invalidKnowledge('citation-not-array')
    if (row.citationIds.some(id => !question.candidates.includes(id))) return invalidKnowledge('citation-outside-candidates')
    seen.add(question.id)
    if (row.status === 'conflict') {
      if (new Set(row.citationIds).size < 2) return invalidKnowledge('citation-conflict-count')
      conflict = true
    }
    if (row.status === 'supported') {
      if (row.citationIds.length === 0) return invalidKnowledge('citation-supported-empty')
      supported++
      for (const id of row.citationIds) ids.add(id)
    } else if (row.status === 'missing' && row.citationIds.length > 0) {
      return invalidKnowledge('citation-missing-nonempty')
    }
  }
  if (typeof payload.reply !== 'string') return invalidKnowledge('reply-not-string')
  if (typeof payload.needsHuman !== 'boolean') return invalidKnowledge('needs-human-not-boolean')
  if (typeof payload.complete !== 'boolean') return invalidKnowledge('complete-not-boolean')
  if (conflict) return { status: 'conflicting-evidence', diagnostic: 'coverage-conflict' }
  if (!supported) return { status: 'no-evidence', diagnostic: 'coverage-all-missing' }
  if (supported !== questions.length) return { status: 'partial-evidence', diagnostic: 'coverage-partially-supported' }
  if (!payload.complete) return { status: 'partial-evidence', diagnostic: 'answer-incomplete' }
  return { status: 'draft', ids: [...ids] }
}

function parseWholeLibraryResponse(raw, finish) {
  if (finish?.kind === 'max-tokens') return invalidKnowledge('output-truncated')
  if (finish?.kind !== 'stop') return invalidKnowledge('output-not-stopped')
  const text = raw.trim()
  if (!text) return invalidKnowledge('output-empty')
  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(text)
  if (!fence && text.includes('```') && !text.startsWith('{')) return invalidKnowledge('output-fence')
  let payload
  try {
    payload = JSON.parse(fence?.[1] ?? text)
  } catch {
    return invalidKnowledge('output-json')
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return invalidKnowledge('output-not-object')
  return { payload }
}

function commonSourcePath(coverage, sourcesById) {
  let common
  for (const row of coverage) {
    const paths = new Set(row.citationIds.map(id => sourcesById.get(id)?.path).filter(Boolean))
    if (!common) common = paths
    else for (const path of common) if (!paths.has(path)) common.delete(path)
    if (common.size === 0) return false
  }
  return Boolean(common?.size)
}

function knowledgeDraft(payload, reply, citations, document) {
  const confidence = typeof payload.confidence === 'number' && Number.isFinite(payload.confidence) &&
    payload.confidence >= 0 && payload.confidence <= 1 ? payload.confidence : null
  return { ok: true, reply, replies: [reply], confidence: confidence ?? 0,
    needsHuman: payload.needsHuman !== false || confidence === null, reason: '',
    ...(document ? { document } : {}), citations: citations.map(source => ({ title: source.title, section: source.section,
      ...(source.sourceType ? { sourceType: source.sourceType, at: source.at, conversationTitle: source.conversationTitle,
        snippet: String(source.text ?? '').slice(0, 240) } : {}) })) }
}

function validateWholeLibrary(raw, finish, questions, sourcesById, synthesize, directOnly) {
  const output = parseWholeLibraryResponse(raw, finish)
  if (!output.payload) return output
  const { payload } = output
  const coverage = validateDocumentCoverage(payload, questions)
  if (coverage.status !== 'draft') return coverage

  const citations = coverage.ids.map(id => sourcesById.get(id))
  if (citations.length === 0 || citations.some(item => !item)) return invalidKnowledge('citation-unknown-source')
  const reply = cleanReply(payload.reply)
  if (!reply) return invalidKnowledge('reply-empty')
  let document
  if (synthesize || directOnly) {
    const spec = payload.document
    const localPath = /(?:\bfile:\/\/|(?:^|[\s`(])(?:\/(?:home|tmp|mnt|opt|usr|Users|var|etc|root)\/|[A-Za-z]:\\|~\/)|钉钉QA[\\/])/i
    if (!directOnly && !['existing', 'synthesis'].includes(spec?.kind)) return invalidKnowledge('document-kind')
    if (localPath.test(reply)) return invalidKnowledge('reply-local-path')
    if (reply.length > 700) return invalidKnowledge('reply-too-long')
    if (directOnly || spec.kind === 'existing') {
      // Do not turn an unsupported existing-document claim into a synthesis by relabeling it.
      if (!commonSourcePath(payload.coverage, sourcesById)) return invalidKnowledge('existing-no-common-source')
    } else {
      if (typeof spec.question !== 'string' || !spec.question.trim()) return invalidKnowledge('synthesis-question')
      if (typeof spec.answer !== 'string' || !spec.answer.trim()) return invalidKnowledge('synthesis-answer')
      if (localPath.test(spec.question) || localPath.test(spec.answer)) return invalidKnowledge('synthesis-local-path')
      document = { question: spec.question, answer: spec.answer, sources: citations }
    }
  }
  return { draft: knowledgeDraft(payload, reply, citations, document) }
}

function knowledgeRepairHint(diagnostic, questions, sourcesById) {
  // Only host-generated IDs and prompt-file guidance; never include rejected output, paths, or error strings.
  const candidates = questions.filter(q => typeof q.id === 'string' && /^Q[1-9]\d*$/u.test(q.id)).map(q => ({
    id: q.id,
    candidates: q.candidates.filter(id => typeof id === 'string' && /^[DC][1-9]\d*$/u.test(id) && sourcesById.has(id)),
  }))
  const diagnosticHint = loadPromptSection('knowledgeRepairHints', diagnostic) ||
    loadPromptSection('knowledgeRepairHints', 'fallback')
  return `\n${renderPrompt('knowledgeRepair', { values: {
    DIAGNOSTIC_HINT: diagnosticHint, CANDIDATES_JSON: JSON.stringify(candidates),
  } })}`
}

async function readSuggestionStream(llm, options, signal, { redactFailure = false } = {}) {
  const parts = []
  let finish = null
  let failure = ''
  let failed = false
  try {
    for await (const chunk of llm.stream({ ...options, signal })) {
      if (!chunk) continue
      if (chunk.type === 'text-delta') {
        parts.push(String(chunk.text ?? ''))
      } else if (chunk.type === 'finish') {
        finish = chunk.reason ?? null
        if (finish?.kind === 'error' || finish?.kind === 'aborted' || finish?.kind === 'failure') {
          failed = true
          if (!redactFailure) {
            const fallback = finish.kind === 'aborted' ? '模型调用已取消' : '模型调用失败'
            failure = String(finish.failure?.message || finish.message || fallback)
          }
        }
      }
    }
  } catch (error) {
    failed = true
    if (!redactFailure) failure = String(error?.message || error)
  }
  return { raw: parts.join(''), finish, failed, failure }
}

const ACKNOWLEDGEMENT_SYSTEM_PROMPT = loadPrompt('acknowledgementSystem')
const ACKNOWLEDGEMENT_INTENTS = new Set([
  'accept-task', 'check-task', 'acknowledge-update', 'acknowledge-receipt',
  'acknowledge-completion', 'acknowledge-understanding', 'none', 'uncertain',
])

/** Fixed, context-grounded acknowledgement generation; no document retrieval or free-form text. */
export async function generateAcknowledgementSuggestion({ llm, selection, record, history = [], selfName = '', timeoutMs, signal }) {
  if (!llm || typeof llm.stream !== 'function' || !selection?.provider || !selection?.model) return null
  const context = buildAcknowledgementInput(record, history, selfName)
  const options = buildStreamOptions({
    selection,
    system: ACKNOWLEDGEMENT_SYSTEM_PROMPT,
    user: renderPrompt('acknowledgementUser', { values: { CONTEXT_JSON: JSON.stringify(context) } }),
    timeoutMs,
  })
  const deadline = withDeadline(timeoutMs, signal)
  try {
    const { raw, finish, failed } = await readSuggestionStream(llm, options, deadline.signal, { redactFailure: true })
    if (failed || finish?.kind !== 'stop') return null
    const payload = extractJsonObject(raw)
    if (!payload || !ACKNOWLEDGEMENT_INTENTS.has(payload.intent) || payload.intent === 'none' || payload.intent === 'uncertain') return null
    const risky = hasHighRiskAcknowledgementContext(record, history)
    const intent = risky ? 'acknowledge-risky' : payload.intent
    const reply = acknowledgementReply(intent, context.current.text)
    if (!reply) return null
    const confidence = risky ? Math.min(clampConfidence(payload.confidence), 0.94) : clampConfidence(payload.confidence)
    return {
      ok: true,
      reply,
      replies: [reply],
      confidence,
      needsHuman: risky || payload.needsHuman !== false,
      reason: risky ? '高风险事项仅确认收悉，需人工核实' : '基于当前消息及同一会话上下文的确认类回复',
      model: selection.model,
      provider: selection.provider,
      replyKind: 'acknowledgement',
      acknowledgementIntent: intent,
      contextEvidence: Boolean(String(record?.text ?? '').trim()),
      contextCount: context.history.length,
      format: 'acknowledgement-json',
    }
  } finally {
    deadline.dispose()
  }
}

async function generateWholeLibrarySuggestion({ llm, selection, prompt, timeoutMs, sessionId, images, knowledgeSources, knowledgeQuestions, knowledgeSynthesis, knowledgeDirectOnly, signal }) {
  const modelInfo = { model: selection.model, provider: selection.provider }
  const rejected = (knowledgeStatus, knowledgeDiagnostic) => ({
    ok: false, reply: '', replies: [], confidence: 0, needsHuman: true, reason: '', knowledgeStatus, knowledgeDiagnostic, ...modelInfo,
  })
  const sourcesById = new Map(knowledgeSources.map(source => [source.id, source]))
  const system = prompt.system
  // Both attempts share the original timeout budget; a repair has no model conversation history.
  const deadline = withDeadline(timeoutMs, signal)
  const expiresAt = Number.isFinite(timeoutMs) && timeoutMs > 0 ? performance.now() + timeoutMs : Infinity
  const timedOut = () => deadline.signal.aborted || performance.now() >= expiresAt
  async function attempt(hint = '') {
    if (timedOut()) return { status: 'model-error', diagnostic: 'model-timeout' }
    const options = buildStreamOptions({ selection, system: system + hint, user: prompt.user, images,
      timeoutMs: expiresAt === Infinity ? timeoutMs : Math.max(1, Math.ceil(expiresAt - performance.now())),
      sessionId: sessionId && hint ? `${sessionId}-repair` : sessionId })
    const { raw, finish, failed } = await readSuggestionStream(llm, options, deadline.signal, { redactFailure: true })
    if (timedOut()) return { status: 'model-error', diagnostic: 'model-timeout' }
    if (failed) return { status: 'model-error', diagnostic: finish?.kind === 'aborted' ? 'model-aborted' : 'model-transport-error' }
    return validateWholeLibrary(raw, finish, knowledgeQuestions, sourcesById, knowledgeSynthesis, knowledgeDirectOnly)
  }
  try {
    const first = await attempt()
    if (first.draft) return { ...first.draft, ...modelInfo }
    if (first.status !== 'invalid-model-output') return rejected(first.status, first.diagnostic)
    const second = await attempt(knowledgeRepairHint(first.diagnostic, knowledgeQuestions, sourcesById))
    if (second.draft) return { ...second.draft, ...modelInfo, knowledgeDiagnostic: first.diagnostic }
    return rejected(second.status, second.diagnostic)
  } finally {
    deadline.dispose()
  }
}

/** 调用模型生成建议回复；只有全库模式可针对无效模型输出修复一次。 */
export async function generateSuggestion({ llm, selection, prompt, timeoutMs, images = [], knowledgeSources = null, knowledgeQuestions = null, knowledgeSynthesis = false, knowledgeDirectOnly = false, signal }) {
  if (!llm || typeof llm.stream !== 'function') {
    return {
      ok: false,
      reply: '',
      confidence: 0,
      needsHuman: true,
      reason: '当前 DSH 未提供 llm 服务，无法生成建议回复',
      model: '',
      provider: '',
    }
  }
  if (!selection || !selection.provider || !selection.model) {
    return {
      ok: false,
      reply: '',
      confidence: 0,
      needsHuman: true,
      reason: '未找到可用的默认模型，请先在 DSH 设置里选择模型',
      model: '',
      provider: '',
    }
  }

  const sessionId = String(selection.provider).includes('opencode')
    ? `dingtalk-${Date.now().toString(36)}`
    : undefined

  if (knowledgeSources !== null && knowledgeQuestions !== null) {
    return generateWholeLibrarySuggestion({ llm, selection, prompt, timeoutMs, sessionId, images, knowledgeSources, knowledgeQuestions, knowledgeSynthesis, knowledgeDirectOnly, signal })
  }

  const options = buildStreamOptions({ selection, system: prompt.system, user: prompt.user, timeoutMs, sessionId, images })
  const deadline = withDeadline(timeoutMs, signal)
  const { raw, finish, failure } = await readSuggestionStream(llm, options, deadline.signal).finally(deadline.dispose)

  if (failure !== '') {
    const parsed = parseSuggestion(raw)
    return {
      ok: false,
      reply: parsed.reply,
      confidence: parsed.confidence,
      needsHuman: true,
      reason: failure,
      model: selection.model,
      provider: selection.provider,
    }
  }

  const parsed = parseSuggestion(raw)
  if (finish?.kind === 'max-tokens' && parsed.reply === '') {
    return {
      ok: false,
      reply: '',
      confidence: 0,
      needsHuman: true,
      reason: '模型输出被截断，未拿到完整回复',
      model: selection.model,
      provider: selection.provider,
    }
  }

  if (knowledgeSources !== null) {
    let payload
    try {
      payload = JSON.parse(raw)
    } catch {
      // Non-JSON model output is not eligible for a document reply.
    }
    const ids = Array.isArray(payload?.citationIds) ? [...new Set(payload.citationIds)] : []
    const citations = ids.map(id => knowledgeSources.find(source => source.id === id))
    const reply = cleanReply(typeof payload?.reply === 'string' ? payload.reply : '')
    if (finish?.kind !== 'stop' || parsed.format !== 'json' || reply === '' || citations.length === 0 || citations.some(item => !item)) {
      return { ok: false, reply: '', replies: [], confidence: 0, needsHuman: true, reason: '', knowledgeStatus: 'no-grounded-reply', model: selection.model, provider: selection.provider }
    }
    return { ...knowledgeDraft(payload, reply, citations), model: selection.model, provider: selection.provider }
  }
  return { ...parsed, model: selection.model, provider: selection.provider }
}

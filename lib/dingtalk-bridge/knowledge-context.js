const MAX_EXCERPTS = 20
const MAX_EXCERPT_LENGTH = 240
const DEFAULT_WINDOW = 5

function truncate(text, limit) {
  // Stay within the UTF-16 limit without leaving half an emoji at the end.
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '').trimEnd()
}

function excerpt(value) {
  if (typeof value !== 'string') return ''
  const text = value
    .replace(/!?\[(?:图片消息|图片|文件消息|附件)\](?:\([^\r\n)]*\))?/gu, ' ')
    .replace(/<@[^>\r\n]+>/gu, ' ')
    .replace(/\[([^\[\]\r\n]+)\]\(https?:\/\/[^\s)]+\)/giu, '$1')
    .replace(/https?:\/\/[^\s<>，。；！？]+/giu, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, char => /\s/u.test(char) ? ' ' : '')
    .replace(/\s+/gu, ' ')
    .trim()
  return /[\p{L}\p{N}]/u.test(text) ? truncate(text, MAX_EXCERPT_LENGTH) : ''
}

function quotedExcerpt(value) {
  // The host currently persists quotes as `displayName：text` or just `text`,
  // without a separate author field. Strip a plausible display-name prefix.
  return excerpt(typeof value === 'string'
    ? value.replace(/^\s*[\p{L}\p{M}\p{N}_.·()（） -]{1,48}：/u, '')
    : '')
}

const scopeFields = ['profile', 'conversationId', 'senderId']
const nonblank = value => typeof value === 'string' && value.trim() !== ''
const timestamp = value => Number.isFinite(value) && value > 0
const inactive = record => record.archived || record.archivedAt || record.deleted || record.deletedAt ||
  record.recalled || record.recalledAt || /^(?:archived|deleted|recalled)$/u.test(record.status)

/** Pass the local inbound inbox, not a joined conversation window or remote history. */
export function knowledgeContext(record, messages, windowMessages = DEFAULT_WINDOW) {
  if (!record || inactive(record)) return []
  const limit = Number.isFinite(windowMessages) ? Math.min(MAX_EXCERPTS, Math.max(0, Math.floor(windowMessages))) : DEFAULT_WINDOW
  if (limit === 0) return []
  const context = []
  const quote = quotedExcerpt(record.quoted)
  if (quote) context.push(quote)
  if (!Array.isArray(messages) || !timestamp(record.at) || !scopeFields.every(key => nonblank(record[key]))) return context

  const prior = messages.filter(item => item && item !== record && !inactive(item) &&
    (!item.direction || item.direction === 'in') && item.kind === record.kind &&
    scopeFields.every(key => item[key] === record[key]) &&
    !(nonblank(record.id) && item.id === record.id) &&
    !(nonblank(record.messageId) && item.messageId === record.messageId) &&
    timestamp(item.at) && item.at < record.at &&
    // Delayed deliveries timestamped before the question are not prior local context.
    !(timestamp(record.receivedAt) && timestamp(item.receivedAt) && item.receivedAt > record.receivedAt))
  prior.sort((a, b) => b.at - a.at || (b.receivedAt ?? 0) - (a.receivedAt ?? 0))
  for (const item of prior) {
    const text = excerpt(item.text)
    if (context.length >= limit) break
    if (text && !context.includes(text)) context.push(text)
  }
  return context
}

const ZH_CUE = /[?？]|这[些个种]|那[些个种]|上述|前面|刚才|之前|上次|有没有|有无|是否|哪里|哪儿|能否|能不能|可不可以|能提供|可以提供|怎么|如何|吗|呢/u
const ZH_TARGET = /基础|基本|常用|常见|通用|操作|接口|文档|说明|资料|实现|方案|API|这[些个种]|那[些个种]|上述|前面|刚才|之前|上次/iu
// An allowlist of generic phrasing, not subject keywords: any residual topic keeps the question standalone.
const ZH_GENERIC = /[\s\p{P}]|您好|你好|哈喽|请问|麻烦|想问下?|请|那么|有现成|已经有|现在|目前|现有|已有|现成|相关|对应|具体|上述|前面|刚才|之前|上次|这[些个种]|那[些个种]|那几个|那|其中|所说|讲过|讲|提到|这里|基础|基本|常用|常见|通用|功能|操作|接口|API|技术|对接|调用|文档|说明|资料|手册|地址|链接|示例|定义|实现|方案|支持|有没有|有无|是否|哪里|哪儿|可不可以|可以|能不能|能否|提供|发|给|查看|查到|参考|看看|怎么|如何|用|做|找|接入|查|分享|告诉|存在|一份|一下|之类|关于|我们|你们|我|以及|或者|或|和|及|不是|也|是|有|的|了|吗|呢|呀|啊|么|等/giu
const ZH_BARE_FOLLOW_UP = /^(?:那(?:么)?[\s,，]*)?(?:有吗|有没有|可以吗|能做吗|怎么做|怎么用|如何用)[\s?？]*$/u
const EN_FOLLOW_UP = /^(?:(?:and |so )?(?:what about (?:that|this|those|them)|how (?:does it work|(?:do (?:i|we)|can (?:i|we)) (?:do|use|implement) (?:it|that|this|those|them))|(?:is|are) there (?:any )?(?:existing )?(?:(?:basic |standard )?(?:operation |interface |api )?)(?:docs?|documentation|references?|examples?)(?: for (?:it|that|this|those|them|these(?: operations)?))?|(?:any|where(?: is| are) the) (?:existing )?(?:api |interface )?(?:docs?|documentation)(?: for (?:it|that|this|those|them))?))[?!.\s]*$/iu

function followUp(text) {
  const value = text.normalize('NFKC').trim()
  return ZH_BARE_FOLLOW_UP.test(value) || EN_FOLLOW_UP.test(value) ||
    (ZH_CUE.test(value) && ZH_TARGET.test(value) && !value.replace(ZH_GENERIC, ''))
}

const FILLER = /^(?:谢谢(?:你|您|啦)?|好的?|收到|明白了?|了解了?|嗯+|行|可以|您好|你好|哈喽|thanks|thank you|ok(?:ay)?|got it|hi|hello)[\s\p{P}]*$/iu

/** Enrich only topic-less follow-ups. This is a search query, not evidence. */
export function knowledgeContextQuery(question, context) {
  if (typeof question !== 'string') return ''
  // Don't classify from a truncated or sanitized question that could obscure its own topic.
  if (question.length > MAX_EXCERPT_LENGTH || !followUp(question) || !Array.isArray(context)) return question
  for (const value of context.slice(0, MAX_EXCERPTS)) {
    const topic = excerpt(value)
    if (topic && !followUp(topic) && !FILLER.test(topic)) return `${question.trim()}\n${topic}`
  }
  return question
}

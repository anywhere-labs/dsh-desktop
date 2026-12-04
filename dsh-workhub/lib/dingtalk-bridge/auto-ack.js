export const COMPLETION_AUTO_ACK_TEXT = '收到'

const COMPLETION = /(?:替换好了|替换完成(?:了)?|已经替换好|更换好了|更换完成(?:了)?|改好了|修改完成(?:了)?|处理好了|处理完了|完成了|已完成|已经完成|搞定了|已搞定|修好了|已修复|修复好了|验证通过|已上传|上传好了|已更新|更新好了|已发出|发布完成|已授权|已经授权|授权完成(?:了)?|授权好了|已批准|已经批准|批准完成)/u
const DOCUMENT_REVIEW = /(?:架构文档|设计文档|文档|方案|材料|文件).{0,60}(?:评审|提前看看|先看看|看看|看一下|审阅|预览)/u
const NEGATIVE = /[?？]|(?:还没|尚未|未完成|没完成|未处理|没处理|未替换|没替换|替换失败|未生效|不生效|无法|不行|失败)/u
const REQUEST = /(?:需要|请|麻烦|帮忙|怎么|能否|是否|还要|还需)/u

/** Recognize short plain-text group @ receipts for completed/approved work or shared review documents. */
export function isFixedAutoAckCandidate(record) {
  if (record?.kind !== 'group' || record.groupMention !== true || !record.senderId || !record.conversationId) return false
  if (Array.isArray(record.images) && record.images.length) return false
  const text = typeof record.text === 'string' ? record.text.normalize('NFKC').replace(/\s+/gu, ' ').trim() : ''
  if (!text || text.length > 300 || NEGATIVE.test(text)) return false
  const documentReview = DOCUMENT_REVIEW.test(text)
  if (REQUEST.test(text) && !documentReview) return false
  return documentReview || COMPLETION.test(text)
}

const REQUEST_CUE = /帮忙|麻烦|请(?:你|您)?|辛苦|能否|能不能|可不可以|看一下|看下|试试|检查|推送|替换|确认|处理|联网|发一下|查一下|看看|follow up|please|could you|can you|check|try|push|replace/iu
const UPDATE_CUE = /好了|完成|已(?:经)?|处理完|改完|替换好|推送好|发了|我来|我去|晚点|稍后|正在|连上|联网|去看看|看一下|已处理|done|finished|sent|updated|i'll|i will|later/iu
const QUESTION_CUE = /[?？]|(?:吗|呢|什么|哪里|怎么|如何|是否|能不能|可以吗|有没有)[\s，。！？、]*$/u
const RECEIPT_CHECK_CUE = /明白(?:了吗|吗)|懂(?:了吗|吗)|清楚(?:了吗|吗)|收到(?:消息)?了吗|收到吗|看(?:到|见)了?吗|确认收到了吗|do you understand|did you get (?:it|this)|did you see (?:it|this)/iu
const HIGH_RISK_CUE = /删除|撤销|授权|密码|支付|付款|转账|打款|发布|上线|停服|关机|重启|审批|批准|生产环境|delete|revoke|authorize|password|payment|transfer|deploy|release|shutdown|reboot|production/iu
const ACK_TOKEN = /^(?:知道了|明白(?:了)?|收到(?:了)?|了解(?:了)?|好(?:的|呀|哒|呢)?|没问题|可以|行|嗯+|谢谢(?:你|您|啦)?|gotit|thankyou|okay|ok|understood|thanks)/iu

const ACKNOWLEDGEMENT_REPLIES = Object.freeze({
  zh: {
    'accept-task': '好的，我来跟进。',
    'check-task': '好的，我看一下。',
    'acknowledge-update': '好的。',
    'acknowledge-receipt': '收到。',
    'acknowledge-completion': '收到，谢谢。',
    'acknowledge-understanding': '明白。',
    'acknowledge-risky': '收到，我先核实后回复。',
  },
  en: {
    'accept-task': "Okay, I'll follow up.",
    'check-task': "Sure, I'll take a look.",
    'acknowledge-update': 'Okay.',
    'acknowledge-receipt': 'Got it.',
    'acknowledge-completion': 'Received, thanks.',
    'acknowledge-understanding': 'Understood.',
    'acknowledge-risky': "Received. I'll verify and get back to you.",
  },
})

function cleanAcknowledgementText(value) {
  return String(value ?? '').normalize('NFKC')
    .replace(/<@[^>]*>/gu, ' ')
    .replace(/@all\b/giu, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/gu, ' ').trim()
}

export function isAcknowledgementOnly(value) {
  let text = cleanAcknowledgementText(value)
    .replace(/^@[^()\n]*\([^\)\n]*\)\s*/u, '')
    .replace(/^@\S+\s+/u, '')
    .replace(/[\s，。！!、～~,.?？:：;；]+/gu, '')
  let count = 0
  while (text && count < 4) {
    const match = text.match(ACK_TOKEN)
    if (!match) return false
    text = text.slice(match[0].length)
    count += 1
  }
  return text === '' && count > 0
}

function directedToSelf(record) {
  return record?.kind === 'dm' || record?.groupMention === true || record?.groupAll === true
}

export function mayNeedAcknowledgementHistory(record) {
  const text = cleanAcknowledgementText(record?.text)
  return Boolean(record && directedToSelf(record) && text && !isAcknowledgementOnly(text) && UPDATE_CUE.test(text))
}

/** Only classify a directed request or a clear reply to a quoted/recent outbound request. */
export function shouldClassifyAcknowledgement(record, history = []) {
  if (!record || !directedToSelf(record)) return false
  const text = cleanAcknowledgementText(record.text)
  if (!text || isAcknowledgementOnly(text)) return false
  if (RECEIPT_CHECK_CUE.test(text) || REQUEST_CUE.test(text)) return true
  const quote = cleanAcknowledgementText(record.quoted).replace(/^\s*[\p{L}\p{M}\p{N}_.·()（） -]{1,48}：/u, '')
  const priorOutboundRequest = Array.isArray(history) && history.some(item => item?.direction === 'out' && REQUEST_CUE.test(cleanAcknowledgementText(item.text)))
  return (REQUEST_CUE.test(quote) || priorOutboundRequest) && UPDATE_CUE.test(text) && !QUESTION_CUE.test(text)
}

export function buildAcknowledgementInput(record, history = [], selfName = '') {
  return {
    current: {
      kind: String(record?.kind ?? ''),
      sender: cleanAcknowledgementText(record?.sender).slice(0, 100),
      selfName: cleanAcknowledgementText(selfName).slice(0, 100),
      groupMention: record?.groupMention === true,
      text: cleanAcknowledgementText(record?.text).slice(0, 1000),
      quoted: cleanAcknowledgementText(record?.quoted).slice(0, 1000),
    },
    history: (Array.isArray(history) ? history : []).slice(-10).map(item => ({
      direction: item?.direction === 'out' ? 'out' : 'in',
      sender: cleanAcknowledgementText(item?.sender).slice(0, 100),
      text: cleanAcknowledgementText(item?.text).slice(0, 1000),
    })),
  }
}

export function hasHighRiskAcknowledgementContext(record, history = []) {
  const latestOutbound = Array.isArray(history) ? [...history].reverse().find(item => item?.direction === 'out')?.text : ''
  return HIGH_RISK_CUE.test([record?.text, record?.quoted, latestOutbound].map(cleanAcknowledgementText).join('\n'))
}

export function acknowledgementReply(intent, sourceText = '') {
  const language = /[\p{Script=Han}]/u.test(String(sourceText)) ? 'zh' : 'en'
  return ACKNOWLEDGEMENT_REPLIES[language][intent] ?? ''
}

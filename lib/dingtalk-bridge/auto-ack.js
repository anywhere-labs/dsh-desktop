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

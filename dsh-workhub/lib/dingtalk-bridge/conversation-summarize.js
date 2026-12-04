import { buildStreamOptions, withDeadline } from './suggest.js'
import { renderPrompt } from './prompt-loader.js'

const MAX_BATCH_CHARS = 14000
const MAX_NOTE_CHARS = 12000
const PRIVATE = /-----BEGIN [^-]+ PRIVATE KEY-----|\b(?:github_pat_[\w]+|gh[pousr]_[\w]+|sk-[\w-]{16,}|AKIA[A-Z\d]{16})\b|\b(?:authorization\s*[:=]\s*bearer\s+|(?:api[-_ ]?key|access[-_ ]?token|client[-_ ]?secret|password)\s*[:=]\s*["']?)[\w/.+=-]{8,}/iu
const LINKS = /\b(?:https?|dingtalk|file):\/\/[^\s<>，。；！？]+/giu
const CONTACT = /\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b|(?<!\d)(?:\+?86[ -]?)?1[3-9]\d{9}(?!\d)/giu

export function prepareConversationText(text) {
  const clean = typeof text === 'string' ? text.normalize('NFKC').replace(/\r\n?/gu, '\n') : ''
  if (!clean.trim() || PRIVATE.test(clean)) return ''
  return clean.replace(LINKS, '[链接已省略]').replace(CONTACT, '[联系方式已省略]')
    .replace(/[\p{Cc}\p{Cf}]/gu, char => /\s/u.test(char) ? char : '').trim()
}

// A message exceeding one request is split, never silently truncated.
export function* conversationBatches(entries) {
  let batch = []
  let size = 0
  for (const [index, item] of entries.entries()) {
    const text = prepareConversationText(item.text)
    if (!text) continue
    for (let cursor = 0; cursor < text.length;) {
      let end = Math.min(text.length, cursor + MAX_BATCH_CHARS)
      if (/[\uD800-\uDBFF]$/u.test(text.slice(cursor, end))) end--
      const part = text.slice(cursor, end)
      if (batch.length && size + part.length > MAX_BATCH_CHARS) { yield batch; batch = []; size = 0 }
      batch.push({ source: `M${index + 1}`, at: item.at, text: part })
      size += part.length
      cursor = end
    }
  }
  if (batch.length) yield batch
}

const SYSTEM = renderPrompt('conversationSummary', { values: { MAX_NOTE_CHARS: String(MAX_NOTE_CHARS) } })

export async function summarizeConversationBatch({ llm, selection, prior = '', entries, timeoutMs = 30000 }) {
  if (!llm || typeof llm.stream !== 'function') throw new Error('conversation-model-unavailable')
  const user = JSON.stringify({ prior, messages: entries })
  const options = buildStreamOptions({ selection, system: SYSTEM, user, timeoutMs })
  const deadline = withDeadline(timeoutMs)
  let raw = ''
  let stopped = false
  try {
    for await (const event of llm.stream({ ...options, signal: deadline.signal })) {
      if (event?.type === 'text-delta') raw += String(event.text ?? '')
      if (event?.type === 'finish') stopped = event.reason?.kind === 'stop'
      if (raw.length > MAX_NOTE_CHARS * 4) throw new Error('conversation-summary-too-long')
    }
    if (!stopped || deadline.signal.aborted) throw new Error('conversation-model-incomplete')
    const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/iu.exec(raw.trim())
    const data = JSON.parse(fence?.[1] ?? raw)
    const markdown = typeof data?.markdown === 'string' ? data.markdown.trim() : null
    if (markdown === null || markdown.length > MAX_NOTE_CHARS || (prior && !markdown) || markdown !== prepareConversationText(markdown)) {
      throw new Error('conversation-summary-invalid')
    }
    return markdown
  } finally { deadline.dispose() }
}

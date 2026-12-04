import { readFileSync } from 'node:fs'

const PROMPT_FILES = Object.freeze({
  generalReplySystem: 'general-reply-system.md',
  generalReplyUser: 'general-reply-user.md',
  acknowledgementSystem: 'acknowledgement-classifier-system.md',
  acknowledgementUser: 'acknowledgement-classifier-user.md',
  knowledgeWholeLibrary: 'knowledge-whole-library.md',
  knowledgeScoped: 'knowledge-scoped.md',
  knowledgeRepair: 'knowledge-repair.md',
  knowledgeRepairHints: 'knowledge-repair-hints.md',
  conversationSummary: 'conversation-summary.md',
})

const cache = new Map()
const PROMPT_DIR = new URL('./prompts/', import.meta.url)

/** Load one allowlisted, package-local Markdown prompt. */
export function loadPrompt(id) {
  const file = PROMPT_FILES[id]
  if (!file) throw new Error(`Unknown WorkHub prompt: ${String(id)}`)
  if (!cache.has(id)) {
    const text = readFileSync(new URL(file, PROMPT_DIR), 'utf8').trim()
    if (!text) throw new Error(`WorkHub prompt is empty: ${id}`)
    cache.set(id, text)
  }
  return cache.get(id)
}

/** Render trusted prompt templates without rescanning inserted user/context data. */
export function renderPrompt(id, { values = {}, conditions = {} } = {}) {
  let text = loadPrompt(id)
  text = text.replace(/\{\{#if ([A-Z][A-Z0-9_]*)\}\}([\s\S]*?)\{\{\/if\}\}/gu,
    (_match, key, body) => conditions[key] === true ? body : '')
  const insertedValues = []
  text = text.replace(/\{\{([A-Z][A-Z0-9_]*)\}\}/gu, (_match, key) => {
    if (!Object.hasOwn(values, key)) throw new Error(`Missing value for WorkHub prompt placeholder: ${id}:${key}`)
    const index = insertedValues.push(String(values[key] ?? '')) - 1
    return `\u0000WORKHUB_PROMPT_VALUE_${index}\u0000`
  })
  if (/\{\{[^}]+\}\}/u.test(text)) throw new Error(`Unresolved WorkHub prompt placeholder: ${id}`)
  return text.replace(/\u0000WORKHUB_PROMPT_VALUE_(\d+)\u0000/gu, (_match, index) => insertedValues[Number(index)]).trim()
}

/** Read one named rule section from a Markdown prompt companion. */
export function loadPromptSection(id, section) {
  const normalized = String(section ?? '')
  if (!/^[a-z0-9-]+$/u.test(normalized)) throw new Error(`Invalid WorkHub prompt section: ${normalized}`)
  const lines = loadPrompt(id).split(/\r?\n/u)
  const header = `## ${normalized}`
  const start = lines.indexOf(header)
  if (start < 0) return ''
  const body = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^## [a-z0-9-]+$/u.test(lines[index])) break
    body.push(lines[index])
  }
  return body.join('\n').trim()
}

export const WORKHUB_PROMPT_IDS = Object.freeze(Object.keys(PROMPT_FILES))

/**
 * Pure conversion between DSH pending interactions (`approval/request` and
 * `user-questions/request`) and stateful AAP v0.1 `Interaction` cards + response
 * validation (Invariants #1 and #3).
 */

import { AapError, type FormField, type Interaction, type InteractionAction, type Tone } from '@anywhere-labs/aap'
import type { InteractionOutcome } from '../host/interaction-stream.js'
import { QUESTION_DECLINED, type ApprovalRequest, type QuestionRequest } from '../host/interactions.js'
import { record, type QuestionAnswer } from '../host/types.js'

export interface MappedInteraction {
  readonly interaction: Interaction
  /** Validate and convert an AAP `sessions.interact` call into a DSH InteractionOutcome. */
  resolve(actionId: string, input: unknown): InteractionOutcome
}

export interface InteractionMeta {
  slotId?: string | undefined
  turnId?: string | undefined
  createdAt?: string | undefined
}

const PLAN_REVIEW_TITLE = '批准这个计划并退出计划模式？'
const KEEP_PLANNING = 'Keep planning'

function localized(text: unknown): string | undefined {
  const value = record(text)
  for (const key of ['zh-CN', 'zh', 'en']) {
    if (typeof value[key] === 'string' && value[key]) return value[key] as string
  }
  return undefined
}

/** Map a DSH `approval/request` into a blocking AAP `permission` Interaction. */
export function approvalToInteraction(req: ApprovalRequest, meta: InteractionMeta = {}): MappedInteraction {
  const interaction: Interaction = {
    id: req.eventId,
    role: 'permission',
    blocking: true,
    title: `允许执行工具「${req.toolName}」？`,
    ...(req.reason ? { summary: req.reason } : {}),
    badge: { label: '需要审批', tone: 'warning' },
    ...(meta.slotId ? { slot_id: meta.slotId } : {}),
    ...(meta.turnId ? { turn_id: meta.turnId } : {}),
    ...(req.callId ? { item_id: `tool:${req.callId}` } : {}),
    actions: [
      { id: 'allow_once', kind: 'button', label: '允许一次', tone: 'accent' },
      { id: 'reject', kind: 'button', label: '拒绝', tone: 'danger' },
    ],
    created_at: meta.createdAt ?? new Date().toISOString(),
    ext: {
      'dsh/kind': 'approval',
      'dsh/tool_name': req.toolName,
      ...(req.callId ? { 'dsh/call_id': req.callId } : {}),
    },
  }

  return {
    interaction,
    resolve(actionId: string): InteractionOutcome {
      if (actionId === 'allow_once') return { kind: 'result', value: 'allowed-once' }
      if (actionId === 'reject') return { kind: 'result', value: 'rejected' }
      throw new AapError('invalid_argument', `Unknown approval action '${actionId}'`)
    },
  }
}

interface ParsedQuestionOption {
  label: string
  description?: string
}

interface ParsedQuestion {
  id: string
  question: string
  header?: string
  detail?: string
  options: ParsedQuestionOption[]
  multiSelect: boolean
  intentKind?: string
  intent: Record<string, unknown>
}

function parseQuestions(raw: unknown): ParsedQuestion[] {
  if (!Array.isArray(raw)) return []
  const list: ParsedQuestion[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const value = record(item)
    if (typeof value.id !== 'string' || !value.id || seen.has(value.id) || typeof value.question !== 'string') continue
    seen.add(value.id)
    const options: ParsedQuestionOption[] = []
    for (const opt of Array.isArray(value.options) ? value.options : []) {
      const entry = record(opt)
      if (typeof entry.label !== 'string' || !entry.label) continue
      options.push({
        label: entry.label,
        ...(typeof entry.description === 'string' && entry.description ? { description: entry.description } : {}),
      })
    }
    const intent = record(value.intent)
    const intentKind = typeof intent.kind === 'string' ? intent.kind : undefined
    list.push({
      id: value.id,
      question: value.question,
      ...(typeof value.header === 'string' && value.header ? { header: value.header } : {}),
      ...(typeof value.detail === 'string' && value.detail ? { detail: value.detail } : {}),
      options,
      multiSelect: value.multiSelect === true,
      ...(intentKind ? { intentKind } : {}),
      intent,
    })
  }
  return list
}

function parseQuestionFieldAnswer(q: ParsedQuestion, rawValue: unknown): QuestionAnswer['answers'][number] {
  const fixed = q.intentKind === 'approval'
  if (q.options.length === 0) {
    const text = typeof rawValue === 'string' ? rawValue.trim() : ''
    if (!text) throw new AapError('invalid_argument', `Question '${q.id}' requires a non-empty text answer`)
    return { id: q.id, selected: [], custom: text }
  }

  const labels = new Set(q.options.map(o => o.label))

  // Accept structured `{ selected, custom }` as well as plain string / string[] values.
  if (rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue)) {
    const obj = record(rawValue)
    const rawSelected = Array.isArray(obj.selected)
      ? obj.selected
      : typeof obj.selected === 'string' && obj.selected
        ? [obj.selected]
        : []
    const selected: string[] = []
    for (const s of rawSelected) {
      if (typeof s !== 'string' || !labels.has(s)) {
        throw new AapError('invalid_argument', `Invalid option '${String(s)}' for question '${q.id}'`)
      }
      if (!selected.includes(s)) selected.push(s)
    }
    const custom = typeof obj.custom === 'string' ? obj.custom.trim() : ''
    if (custom && fixed) {
      throw new AapError('invalid_argument', `Question '${q.id}' does not accept custom answers`)
    }
    if (!selected.length && !custom) {
      throw new AapError('invalid_argument', `Question '${q.id}' requires a selection or answer`)
    }
    if (!q.multiSelect) {
      if (custom) return { id: q.id, selected: [], custom }
      return { id: q.id, selected: selected.slice(0, 1) }
    }
    return { id: q.id, selected, ...(custom ? { custom } : {}) }
  }

  if (!q.multiSelect) {
    if (typeof rawValue !== 'string' || !rawValue.trim()) {
      throw new AapError('invalid_argument', `Question '${q.id}' requires a string value`)
    }
    const trimmed = rawValue.trim()
    if (labels.has(rawValue)) return { id: q.id, selected: [rawValue] }
    if (labels.has(trimmed)) return { id: q.id, selected: [trimmed] }
    if (fixed) {
      throw new AapError('invalid_argument', `Invalid option '${rawValue}' for question '${q.id}'`)
    }
    return { id: q.id, selected: [], custom: trimmed }
  }

  // multi_select: accept string[] (or single string coerced)
  const items = Array.isArray(rawValue) ? rawValue : typeof rawValue === 'string' && rawValue.trim() ? [rawValue] : undefined
  if (!items || items.length === 0) {
    throw new AapError('invalid_argument', `Question '${q.id}' requires at least one selection`)
  }
  const selected: string[] = []
  const customParts: string[] = []
  for (const item of items) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new AapError('invalid_argument', `Question '${q.id}' received an invalid option`)
    }
    if (labels.has(item)) {
      if (!selected.includes(item)) selected.push(item)
    } else if (!fixed) {
      customParts.push(item.trim())
    } else {
      throw new AapError('invalid_argument', `Invalid option '${item}' for question '${q.id}'`)
    }
  }
  const custom = customParts.join(', ')
  if (!selected.length && !custom) {
    throw new AapError('invalid_argument', `Question '${q.id}' requires at least one selection`)
  }
  return { id: q.id, selected, ...(custom ? { custom } : {}) }
}

/** Map a DSH `user-questions/request` into a blocking AAP `question` / `plan_review` / `permission` Interaction. */
export function questionToInteraction(req: QuestionRequest, meta: InteractionMeta = {}): MappedInteraction {
  const questions = parseQuestions(req.questions)
  const createdAt = meta.createdAt ?? new Date().toISOString()

  // Single button-driven plan review or approval question
  if (questions.length === 1) {
    const q = questions[0]!
    if ((q.intentKind === 'plan-review' || q.intentKind === 'approval') && !q.multiSelect && q.options.length > 0) {
      const isReview = q.intentKind === 'plan-review'
      const title = isReview
        ? PLAN_REVIEW_TITLE
        : localized(record(q.intent.display).question) ?? (q.header ? `${q.header}：${q.question}` : q.question)
      const summaryParts = [isReview ? q.question : undefined, q.detail].filter((s): s is string => Boolean(s))
      const summary = summaryParts.length > 0 ? summaryParts.join('\n\n') : undefined
      const optionByAction = new Map<string, string>()
      const actions: InteractionAction[] = q.options.map((opt, index) => {
        const actionId = `option:${index}`
        optionByAction.set(actionId, opt.label)
        let tone: Tone | undefined
        if (isReview) {
          tone = opt.label === q.intent.approve ? 'accent' : 'default'
        } else if (opt.label === q.intent.reject) {
          tone = 'danger'
        } else if (opt.label === q.intent.always || opt.label === q.intent.once || index === 0) {
          tone = 'accent'
        }
        const label = isReview
          ? opt.label === q.intent.approve
            ? '批准计划'
            : opt.label === KEEP_PLANNING
              ? '继续规划'
              : opt.label
          : opt.description
            ? `${opt.label}（${opt.description}）`
            : opt.label
        return {
          id: actionId,
          kind: 'button',
          label,
          ...(tone ? { tone } : {}),
        }
      })
      actions.push({ id: 'decline', kind: 'button', label: '取消', tone: 'default' })

      const interaction: Interaction = {
        id: req.eventId,
        role: isReview ? 'plan_review' : 'permission',
        blocking: true,
        title,
        ...(summary ? { summary } : {}),
        badge: { label: isReview ? '计划审阅' : '需要确认', tone: 'warning' },
        ...(meta.slotId ? { slot_id: meta.slotId } : {}),
        ...(meta.turnId ? { turn_id: meta.turnId } : {}),
        actions,
        created_at: createdAt,
        ext: {
          'dsh/kind': 'question',
          'dsh/intent': q.intentKind,
          'dsh/question_id': q.id,
        },
      }
      return {
        interaction,
        resolve(actionId: string): InteractionOutcome {
          if (actionId === 'decline') return QUESTION_DECLINED
          const label = optionByAction.get(actionId)
          if (label !== undefined) {
            return { kind: 'result', value: { answers: [{ id: q.id, selected: [label] }] } satisfies QuestionAnswer }
          }
          throw new AapError('invalid_argument', `Unknown interaction action '${actionId}'`)
        },
      }
    }
  }

  // Fallback for malformed empty question payloads
  if (questions.length === 0) {
    const interaction: Interaction = {
      id: req.eventId,
      role: 'question',
      blocking: true,
      title: '需要用户输入',
      ...(meta.slotId ? { slot_id: meta.slotId } : {}),
      ...(meta.turnId ? { turn_id: meta.turnId } : {}),
      actions: [{ id: 'decline', kind: 'button', label: '取消' }],
      created_at: createdAt,
      ext: { 'dsh/kind': 'question' },
    }
    return {
      interaction,
      resolve(actionId: string): InteractionOutcome {
        if (actionId === 'decline') return QUESTION_DECLINED
        throw new AapError('invalid_argument', `Unknown interaction action '${actionId}'`)
      },
    }
  }

  // General form-based `ask_user_question`
  const fields: FormField[] = questions.map((q) => {
    const label = q.header ? `${q.header}：${q.question}` : q.question
    if (q.options.length === 0) {
      return {
        id: q.id,
        label,
        ...(q.detail ? { description: q.detail } : {}),
        required: true,
        input: { type: 'text', placeholder: '请输入回答' },
      }
    }
    const options = q.options.map(o => ({
      value: o.label,
      label: o.label,
      ...(o.description ? { description: o.description } : {}),
    }))
    const allowCustom = q.intentKind !== 'approval'
    return {
      id: q.id,
      label,
      ...(q.detail ? { description: q.detail } : {}),
      required: true,
      input: q.multiSelect
        ? { type: 'multi_select', options, allow_custom: allowCustom }
        : { type: 'single_select', options, allow_custom: allowCustom },
    }
  })

  const first = questions[0]!
  const title = questions.length === 1
    ? (first.header ? `${first.header}：${first.question}` : first.question)
    : `请回答以下 ${questions.length} 个问题`
  const summary = questions
    .map(q => [q.header, q.question, q.detail].filter(Boolean).join('：'))
    .join('\n')

  const interaction: Interaction = {
    id: req.eventId,
    role: 'question',
    blocking: true,
    title,
    ...(summary ? { summary } : {}),
    badge: { label: '需要回答', tone: 'accent' },
    ...(meta.slotId ? { slot_id: meta.slotId } : {}),
    ...(meta.turnId ? { turn_id: meta.turnId } : {}),
    actions: [
      { id: 'submit', kind: 'form', label: '提交回答', submit_label: '提交', fields },
      { id: 'decline', kind: 'button', label: '取消', tone: 'default' },
    ],
    created_at: createdAt,
    ext: {
      'dsh/kind': 'question',
      'dsh/question_count': questions.length,
    },
  }

  return {
    interaction,
    resolve(actionId: string, input: unknown): InteractionOutcome {
      if (actionId === 'decline') return QUESTION_DECLINED
      if (actionId !== 'submit') {
        throw new AapError('invalid_argument', `Unknown interaction action '${actionId}'`)
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new AapError('invalid_argument', 'Form interaction requires an object input map keyed by field id')
      }
      const values = record(input)
      const answers: QuestionAnswer['answers'] = questions.map(q => parseQuestionFieldAnswer(q, values[q.id]))
      return { kind: 'result', value: { answers } satisfies QuestionAnswer }
    },
  }
}

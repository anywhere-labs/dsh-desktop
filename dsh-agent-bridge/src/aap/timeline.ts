/**
 * Pure projection from DSH session wire events and assistant stream frames
 * into AAP v0.1 Turns, TimelineItems, QueuedMessages and UsageSummary.
 */

import type {
  ChecklistEntry, CommandInvocation, ContentPart, DomainError, QueuedMessage, TimelineItem, ToolItem, ToolKind, Turn,
  UsageSummary,
} from '@anywhere-labs/aap'
import type { SessionAssistantStreamFrame, SessionHistoryRecord, SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools'
import { blockText, clip, expandStreamRecords, parseArguments, planEntries } from '../acp/convert.js'
import { record, type Fields } from '../host/types.js'

const ITEM_SEQ_STRIDE = 1000

export type ResolveAttachmentPath = (kind: 'image' | 'file', attachment: Fields) => string | undefined

export function userItemIdOf(clientMsgId: string): string {
  return `user:cmsg:${clientMsgId}`
}

export function isoInstant(ms: unknown, fallback = new Date().toISOString()): string {
  if (typeof ms === 'number' && Number.isFinite(ms)) return new Date(ms).toISOString()
  if (typeof ms === 'string' && ms && !Number.isNaN(Date.parse(ms))) return new Date(ms).toISOString()
  return fallback
}

export function turnIdOf(turnNumber: number): string {
  return `turn:${turnNumber}`
}

export function parseTurnId(turnId: string): number | undefined {
  const match = /^turn:(\d+)$/u.exec(turnId)
  if (!match) return undefined
  const num = Number(match[1])
  return Number.isSafeInteger(num) && num >= 0 ? num : undefined
}

export interface TimelineProjectorHooks {
  presentCall?: (name: string, args: unknown) => ToolCallView | undefined
  presentResult?: (name: string, args: unknown, result: { content: unknown, isError: boolean, meta?: unknown }) => ToolResultView | undefined
  /** Resolve a DSH attachment block into a host filesystem path (never inline base64). */
  resolveAttachmentPath?: ResolveAttachmentPath
  /** Include parent-authored `agent-message` inputs (used when projecting subagent timelines). */
  includeAgentMessages?: boolean
}

function replaced(event: SessionWireEvent): boolean {
  return record(event.surfaceOp).op === 'replace'
}

export function mapToolKind(name: string, view: ToolCallView | undefined): ToolKind {
  const lower = name.toLowerCase()
  if (lower.startsWith('mcp__')) return 'mcp'
  if (view) {
    if (view.card === 'diff') return 'edit'
    if (view.card === 'terminal') return 'execute'
    const kind = record(view).kind
    switch (kind) {
      case 'read': return 'read'
      case 'edit': return 'edit'
      case 'delete': return 'delete'
      case 'execute': return 'execute'
      case 'search': return 'search'
      case 'fetch': return 'fetch'
      default: break
    }
  }
  if (/read|view|cat|list|ls/u.test(lower)) return 'read'
  if (/write|create/u.test(lower)) return 'write'
  if (/edit|patch|replace/u.test(lower)) return 'edit'
  if (/delete|remove|rm/u.test(lower)) return 'delete'
  if (/bash|shell|exec|run|terminal/u.test(lower)) return 'execute'
  if (/search|grep|find|glob/u.test(lower)) return 'search'
  if (/fetch|http|web/u.test(lower)) return 'fetch'
  return 'other'
}

function toolLocations(view: ToolCallView | undefined): ToolItem['locations'] {
  const raw = record(view).locations
  if (!Array.isArray(raw)) return undefined
  const locations: NonNullable<ToolItem['locations']> = []
  for (const entry of raw) {
    const item = record(entry)
    if (typeof item.path !== 'string' || !item.path) continue
    const line = typeof item.line === 'number' && Number.isInteger(item.line) && item.line > 0 ? item.line : undefined
    locations.push({ path: item.path, ...(line ? { start_line: line } : {}) })
  }
  return locations.length > 0 ? locations : undefined
}

function toolDiffs(view: ToolResultView | undefined): ToolItem['diffs'] {
  const raw = record(view).diffs
  if (!Array.isArray(raw)) return undefined
  const diffs: NonNullable<ToolItem['diffs']> = []
  for (const entry of raw) {
    const item = record(entry)
    if (typeof item.path !== 'string' || !item.path || typeof item.newText !== 'string') continue
    diffs.push({
      path: item.path,
      ...(typeof item.oldText === 'string' ? { old_text: item.oldText } : {}),
      new_text: item.newText,
    })
  }
  return diffs.length > 0 ? diffs : undefined
}

function dshDomainError(reason: unknown): DomainError | undefined {
  const value = record(reason)
  const kind = typeof value.kind === 'string' ? value.kind : undefined
  if (!kind || kind === 'completed' || kind === 'max-tokens' || kind === 'aborted') return undefined
  const message = typeof value.message === 'string' && value.message ? value.message : `Turn ended with ${kind}`
  const lower = `${kind} ${message}`.toLowerCase()
  let code = 'provider_error'
  let retryable = false
  if (lower.includes('rate') || lower.includes('429')) { code = 'rate_limited'; retryable = true }
  else if (lower.includes('quota') || lower.includes('insufficient')) { code = 'quota_exceeded'; retryable = false }
  else if (lower.includes('context') || lower.includes('too long')) { code = 'context_overflow'; retryable = false }
  else if (lower.includes('auth') || lower.includes('401') || lower.includes('credential')) { code = 'auth_required'; retryable = false }
  else if (lower.includes('model')) { code = 'model_unavailable'; retryable = false }
  return { code, message, retryable }
}

export function dshBlocksToAapParts(
  sessionId: string,
  blocks: readonly unknown[],
  resolveAttachmentPath?: ResolveAttachmentPath,
): ContentPart[] {
  const parts: ContentPart[] = []
  let text = ''
  const flush = () => {
    if (text) {
      parts.push({ type: 'text', text })
      text = ''
    }
  }
  for (const raw of blocks) {
    const block = record(raw)
    if (block.type === 'text' && typeof block.text === 'string') {
      text += block.text
    } else if (block.type === 'image' || block.type === 'file') {
      flush()
      const attachment = record(block.attachment)
      const resolved = resolveAttachmentPath?.(block.type, attachment)
      const directPath = typeof attachment.path === 'string' && attachment.path
        ? attachment.path
        : typeof attachment.filePath === 'string' && attachment.filePath
          ? attachment.filePath
          : undefined
      const id = typeof attachment.attachmentId === 'string' && attachment.attachmentId
        ? attachment.attachmentId
        : typeof attachment.id === 'string' && attachment.id
          ? attachment.id
          : 'unknown'
      const path = resolved ?? directPath ?? `dsh://attachments/${sessionId}/${id}`
      const mediaType = typeof attachment.mediaType === 'string' && attachment.mediaType
        ? attachment.mediaType
        : typeof attachment.mimeType === 'string' && attachment.mimeType
          ? attachment.mimeType
          : undefined
      const name = typeof attachment.name === 'string' && attachment.name ? attachment.name : undefined
      const sizeBytes = typeof attachment.bytes === 'number' && Number.isInteger(attachment.bytes) && attachment.bytes >= 0
        ? attachment.bytes
        : typeof attachment.size === 'number' && Number.isInteger(attachment.size) && attachment.size >= 0
          ? attachment.size
          : typeof attachment.byteLength === 'number' && Number.isInteger(attachment.byteLength) && attachment.byteLength >= 0
            ? attachment.byteLength
            : undefined
      parts.push({
        type: 'attachment',
        path,
        ...(mediaType ? { media_type: mediaType } : {}),
        ...(name ? { name } : {}),
        ...(sizeBytes !== undefined ? { size_bytes: sizeBytes } : {}),
      })
    }
  }
  flush()
  return parts
}

export function dshInboxToQueued(
  sessionId: string,
  inbox: unknown,
  resolveAttachmentPath?: ResolveAttachmentPath,
): QueuedMessage[] {
  const value = record(inbox)
  const list = [...(Array.isArray(value['next-step']) ? value['next-step'] : []), ...(Array.isArray(value['next-turn']) ? value['next-turn'] : [])]
  const queued: QueuedMessage[] = []
  for (const raw of list) {
    const entry = record(raw)
    const id = typeof entry.id === 'string' && entry.id ? entry.id : undefined
    if (!id) continue
    const source = record(entry.source)
    const clientMsgId = typeof source.rpcId === 'string' && source.rpcId ? source.rpcId : undefined
    const blocks = Array.isArray(entry.content) ? entry.content : []
    queued.push({
      id,
      ...(clientMsgId ? { client_msg_id: clientMsgId } : {}),
      parts: dshBlocksToAapParts(sessionId, blocks, resolveAttachmentPath),
      created_at: isoInstant(entry.time ?? entry.createdAt),
    })
  }
  return queued
}

export function dshTodosToChecklist(todos: unknown): ChecklistEntry[] {
  return planEntries(todos).map((entry, index) => ({
    id: `todo:${index + 1}`,
    text: entry.content,
    status: entry.status === 'completed'
      ? 'completed'
      : entry.status === 'in_progress'
        ? 'in_progress'
        : 'pending',
  }))
}

interface ActiveAttemptState {
  attemptId: string
  turnNumber: number
  step: number
  baseSeq: number
  blocks: Map<number, { kind: 'thought' | 'text' | 'other', text: string }>
}

interface ToolCallMemo {
  turnNumber: number
  name: string
  args: unknown
  item: ToolItem
}

export type SubagentMode = 'one-shot' | 'continuable' | 'external' | 'unknown'

export interface SubagentCatalogItem {
  id: string
  mode: SubagentMode
  label?: string
  name?: string
  createdAt: string
}

export interface PlanDocumentUpdate {
  title: string
  content: string
  status: 'ready' | 'completed'
  turnId?: string
  itemId?: string
}

export function firstMarkdownHeading(markdown: string): string | undefined {
  for (const line of markdown.split('\n')) {
    const match = /^#{1,6}\s+(.+?)\s*$/u.exec(line)
    if (match?.[1]) return match[1]
  }
  return undefined
}

function normalizeSubagentMode(raw: unknown): SubagentMode {
  if (raw === 'one-shot' || raw === 'continuable' || raw === 'external' || raw === 'unknown') return raw
  return 'unknown'
}

export function parseSubagentCatalogProjection(raw: unknown): SubagentCatalogItem[] {
  if (!Array.isArray(raw)) return []
  const items: SubagentCatalogItem[] = []
  for (const entry of raw) {
    const obj = record(entry)
    const id = typeof obj.id === 'string' && obj.id ? obj.id : undefined
    if (!id) continue
    items.push({
      id,
      mode: normalizeSubagentMode(obj.mode),
      ...(typeof obj.label === 'string' && obj.label ? { label: obj.label } : {}),
      ...(typeof obj.name === 'string' && obj.name ? { name: obj.name } : {}),
      createdAt: isoInstant(obj.createdAt),
    })
  }
  return items
}

export interface TimelineMutation {
  turnsUpserted: Turn[]
  itemsUpserted: { turnId: string, item: TimelineItem }[]
  titleChanged?: string
  todosChanged?: ChecklistEntry[]
  planChanged?: PlanDocumentUpdate
  subagentCatalogAdded?: SubagentCatalogItem
  inboxChanged?: boolean
  configChanged?: boolean
  usageDelta?: UsageSummary
}

const CONFIG_EVENT_RE = /^(?:model\/selection|permission\/preset|agent-preset\/selected|plan\/|team\/mode)/u

/**
 * Stateful incremental projector for one DSH session (or direct subagent) timeline.
 * Accepts historical pages (for backwards pagination) and live follow frames while
 * keeping `turn.id`, `turn.seq`, `item.id`, and `item.seq` stable within the epoch.
 */
export class DshTimelineProjector {
  private readonly turns = new Map<number, Turn>()
  private readonly turnSeqRange = new Map<number, { startSeq: number, endSeq?: number }>()
  private readonly itemsByTurn = new Map<number, Map<string, TimelineItem>>()
  private readonly toolCalls = new Map<string, ToolCallMemo>()
  private readonly userItemsByClientMsgId = new Map<string, { turnNum: number, item: Extract<TimelineItem, { type: 'user' }> }>()
  private readonly pendingCommands = new Map<string, CommandInvocation>()
  private activeTurnNumber: number | undefined
  private activeAttempt: ActiveAttemptState | undefined
  private latestPlan: PlanDocumentUpdate | undefined
  private lastEventSeq = 0
  private totalInputTokens = 0
  private totalOutputTokens = 0

  constructor(
    readonly sessionId: string,
    private readonly hooks: TimelineProjectorHooks = {},
  ) {}

  getTurnCount(): number {
    return this.turns.size
  }

  getLatestPlan(): PlanDocumentUpdate | undefined {
    return this.latestPlan
  }

  getLastTurnNumber(): number {
    let max = 0
    for (const num of this.turns.keys()) {
      if (num > max) max = num
    }
    return max
  }

  getActiveTurnNumber(): number | undefined {
    return this.activeTurnNumber
  }

  findUserItemByClientMsgId(clientMsgId: string): { turnId: string, itemId: string } | undefined {
    const found = this.userItemsByClientMsgId.get(clientMsgId)
    if (!found) return undefined
    return { turnId: turnIdOf(found.turnNum), itemId: found.item.id }
  }

  /** Remember a command invocation for a queued message so it survives until DSH dequeues it. */
  rememberPendingCommand(clientMsgId: string, command: CommandInvocation): void {
    this.pendingCommands.set(clientMsgId, command)
  }

  /**
   * Optimistically project a user message entering execution (Invariant #5).
   * Preserves deterministic `user:cmsg:${clientMsgId}` id and stable `seq` so DSH's
   * subsequent `user/message` echo merges into the exact same item without duplicating
   * or violating monotonic `item.seq`.
   */
  registerOptimisticUserItem(
    turnNum: number,
    clientMsgId: string,
    parts: ContentPart[],
    command: CommandInvocation | undefined,
    time: string,
    isSteer: boolean,
  ): { turnId: string, itemId: string, mutation: TimelineMutation } {
    const existing = this.userItemsByClientMsgId.get(clientMsgId)
    if (existing) {
      return {
        turnId: turnIdOf(existing.turnNum),
        itemId: existing.item.id,
        mutation: this.emptyMutation(),
      }
    }
    const mutation = this.emptyMutation()
    this.activeTurnNumber = turnNum
    this.ensureTurn(turnNum, this.lastEventSeq + 1, time, mutation, true)
    const existingItems = this.itemsByTurn.get(turnNum)
    let itemSeq = 0
    if (isSteer) {
      let maxSeq = -1
      for (const it of existingItems?.values() ?? []) {
        if (it.seq > maxSeq) maxSeq = it.seq
      }
      itemSeq = Math.max(maxSeq + 1, this.lastEventSeq * ITEM_SEQ_STRIDE + 900)
    }
    const item: Extract<TimelineItem, { type: 'user' }> = {
      id: userItemIdOf(clientMsgId),
      seq: itemSeq,
      type: 'user',
      client_msg_id: clientMsgId,
      ...(command ? { command } : {}),
      parts,
    }
    this.userItemsByClientMsgId.set(clientMsgId, { turnNum, item })
    this.putItem(turnNum, item, mutation, true)
    return { turnId: turnIdOf(turnNum), itemId: item.id, mutation }
  }

  getTurnsSorted(): Turn[] {
    return [...this.turns.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([turnNum, turn]) => this.materializeTurn(turnNum, turn))
  }

  getTurnEndSeq(turnId: string): number | undefined {
    const num = parseTurnId(turnId)
    if (num === undefined) return undefined
    return this.turnSeqRange.get(num)?.endSeq
  }

  hasTurn(turnId: string): boolean {
    const num = parseTurnId(turnId)
    return num !== undefined && this.turns.has(num)
  }

  getUsageTotals(): Pick<UsageSummary, 'input_tokens' | 'output_tokens'> | undefined {
    if (this.totalInputTokens === 0 && this.totalOutputTokens === 0) return undefined
    return { input_tokens: this.totalInputTokens, output_tokens: this.totalOutputTokens }
  }

  /** Apply a historical page (either initial snapshot records or an older `controller.events` slice). */
  applyRecords(records: readonly SessionHistoryRecord[]): void {
    for (const entry of records) {
      if (entry.type === 'event') this.applyEvent(entry.event, false)
    }
  }

  /** Apply compact detached stream from `snapshot.assistantStream.activeAttempt`. */
  applyActiveAttemptSnapshot(active: {
    attemptId: string
    startedAfterSeq: number
    turn: number
    step: number
    stream: readonly unknown[]
  }): TimelineMutation {
    const mutation = this.emptyMutation()
    const chunks = expandStreamRecords(active.stream)
    if (!chunks) return mutation
    this.activeAttempt = {
      attemptId: active.attemptId,
      turnNumber: active.turn,
      step: active.step,
      baseSeq: (Number(active.startedAfterSeq) + 1) * ITEM_SEQ_STRIDE,
      blocks: new Map(),
    }
    this.ensureTurn(active.turn, Number(active.startedAfterSeq), undefined, mutation)
    for (const chunk of chunks) {
      this.applyStreamChunk(this.activeAttempt, chunk, mutation)
    }
    return mutation
  }

  /** Apply one live assistant stream frame. */
  applyAssistantStream(frame: SessionAssistantStreamFrame): TimelineMutation {
    const mutation = this.emptyMutation()
    if (frame.type === 'start') {
      this.activeAttempt = {
        attemptId: frame.attemptId,
        turnNumber: frame.turn,
        step: frame.step,
        baseSeq: (Number(frame.startedAfterSeq) + 1) * ITEM_SEQ_STRIDE,
        blocks: new Map(),
      }
      this.ensureTurn(frame.turn, Number(frame.startedAfterSeq), undefined, mutation)
      return mutation
    }
    const attempt = this.activeAttempt
    if (!attempt || attempt.attemptId !== frame.attemptId) return mutation
    if (frame.type === 'chunk') {
      this.applyStreamChunk(attempt, record(frame.chunk), mutation)
      return mutation
    }
    this.activeAttempt = undefined
    return mutation
  }

  /** Apply one committed DSH wire event. */
  applyEvent(event: SessionWireEvent, trackMutations = true): TimelineMutation {
    const mutation = this.emptyMutation()
    const data = record(event.data)
    const seq = Number(event.seq)
    if (Number.isFinite(seq) && seq > this.lastEventSeq) this.lastEventSeq = seq
    const time = isoInstant(event.time)

    switch (event.type) {
      case 'turn/start': {
        const turnNum = typeof data.turn === 'number' && Number.isInteger(data.turn) ? data.turn : (this.activeTurnNumber ?? 0) + 1
        this.activeTurnNumber = turnNum
        const turn = this.ensureTurn(turnNum, seq, time, mutation, trackMutations)
        if (turn.status !== 'running' && !turn.ended_at) {
          turn.status = 'running'
          if (trackMutations) mutation.turnsUpserted.push(this.materializeTurn(turnNum, turn))
        }
        mutation.todosChanged = []
        break
      }

      case 'turn/end': {
        const turnNum = typeof data.turn === 'number' && Number.isInteger(data.turn) ? data.turn : this.activeTurnNumber
        if (turnNum !== undefined) {
          const turn = this.ensureTurn(turnNum, seq, time, mutation, trackMutations)
          const range = this.turnSeqRange.get(turnNum)
          if (range) range.endSeq = seq
          const reason = record(data.reason)
          const kind = typeof reason.kind === 'string' ? reason.kind : 'completed'
          turn.status = kind === 'completed' || kind === 'max-tokens'
            ? 'completed'
            : kind === 'aborted'
              ? 'interrupted'
              : 'error'
          turn.ended_at = time
          const err = dshDomainError(reason)
          if (err) turn.error = err
          else delete turn.error
          if (trackMutations) mutation.turnsUpserted.push(this.materializeTurn(turnNum, turn))
        }
        break
      }

      case 'user/message': {
        const source = record(data.source)
        const allowedSource = source.kind === 'user' || (this.hooks.includeAgentMessages === true && source.kind === 'agent-message')
        if (!allowedSource || replaced(event)) break
        const turnNum = this.resolveTurnNumber(data.turn, seq, time, mutation, trackMutations)
        const blocks = Array.isArray(data.content) ? data.content : []
        const clientMsgId = typeof source.rpcId === 'string' && source.rpcId ? source.rpcId : undefined
        const stableId = typeof data.id === 'string' && data.id ? data.id : undefined
        const projectedParts = dshBlocksToAapParts(this.sessionId, blocks, this.hooks.resolveAttachmentPath)
        const prior = clientMsgId ? this.userItemsByClientMsgId.get(clientMsgId) : undefined
        const rememberedCommand = clientMsgId ? this.pendingCommands.get(clientMsgId) : undefined
        if (clientMsgId) this.pendingCommands.delete(clientMsgId)

        if (prior && prior.turnNum === turnNum) {
          const merged: Extract<TimelineItem, { type: 'user' }> = {
            ...prior.item,
            ...(stableId ? { stable_id: stableId } : {}),
            ...(rememberedCommand && !prior.item.command ? { command: rememberedCommand } : {}),
            parts: projectedParts.length > 0 ? projectedParts : prior.item.parts,
          }
          this.userItemsByClientMsgId.set(clientMsgId!, { turnNum, item: merged })
          this.putItem(turnNum, merged, mutation, trackMutations)
          break
        }

        const itemId = clientMsgId && !prior ? userItemIdOf(clientMsgId) : `user:${seq}`
        const existingInTurn = this.itemsByTurn.get(turnNum)?.get(itemId)
        const item: Extract<TimelineItem, { type: 'user' }> = {
          id: itemId,
          ...(stableId ? { stable_id: stableId } : {}),
          seq: existingInTurn ? existingInTurn.seq : seq * ITEM_SEQ_STRIDE,
          type: 'user',
          ...(clientMsgId ? { client_msg_id: clientMsgId } : {}),
          ...(rememberedCommand ? { command: rememberedCommand } : {}),
          parts: projectedParts,
        }
        if (clientMsgId && !prior) {
          this.userItemsByClientMsgId.set(clientMsgId, { turnNum, item })
        }
        this.putItem(turnNum, item, mutation, trackMutations)
        break
      }

      case 'assistant/message': {
        if (replaced(event)) break
        const turnNum = this.resolveTurnNumber(data.turn, seq, time, mutation, trackMutations)
        const step = typeof data.step === 'number' && Number.isInteger(data.step) ? data.step : seq
        const message = record(data.message)
        const stableId = typeof message.id === 'string' && message.id ? message.id : `dsh-msg:${seq}`
        const blocks = Array.isArray(message.content) ? message.content : []

        const usage = record(data.usage)
        if (typeof usage.inputTokens === 'number') this.totalInputTokens += usage.inputTokens
        if (typeof usage.outputTokens === 'number') this.totalOutputTokens += usage.outputTokens
        if (typeof usage.inputTokens === 'number' || typeof usage.outputTokens === 'number') {
          mutation.usageDelta = { input_tokens: this.totalInputTokens, output_tokens: this.totalOutputTokens }
        }

        const baseSeq = this.existingAttemptBaseSeq(turnNum, step) ?? seq * ITEM_SEQ_STRIDE
        const messageBlocks: unknown[] = []
        let thoughtIndex = 0
        for (let i = 0; i < blocks.length; i++) {
          const block = record(blocks[i])
          if (block.type === 'reasoning' && typeof block.text === 'string' && block.text) {
            const item: TimelineItem = {
              id: `asst:${turnNum}:${step}:thought:${thoughtIndex}`,
              stable_id: `${stableId}:thought:${thoughtIndex}`,
              seq: baseSeq + thoughtIndex,
              type: 'thinking',
              text: clip(block.text),
            }
            thoughtIndex++
            this.putItem(turnNum, item, mutation, trackMutations)
          } else if (block.type === 'text' || block.type === 'image' || block.type === 'file') {
            messageBlocks.push(block)
          }
        }
        const parts = dshBlocksToAapParts(this.sessionId, messageBlocks, this.hooks.resolveAttachmentPath)
        if (parts.length > 0) {
          const item: TimelineItem = {
            id: `asst:${turnNum}:${step}:message`,
            stable_id: stableId,
            seq: baseSeq + 500,
            type: 'message',
            parts,
          }
          this.putItem(turnNum, item, mutation, trackMutations)
        }
        break
      }

      case 'tool/call': {
        if (typeof data.callId !== 'string' || !data.callId) break
        const turnNum = this.resolveTurnNumber(data.turn, seq, time, mutation, trackMutations)
        const name = typeof data.name === 'string' && data.name ? data.name : 'tool'
        const args = parseArguments(data.arguments)
        const view = this.hooks.presentCall?.(name, args)
        const locations = toolLocations(view)
        const item: ToolItem = {
          id: `tool:${data.callId}`,
          stable_id: data.callId,
          seq: seq * ITEM_SEQ_STRIDE,
          type: 'tool',
          title: view?.title || name,
          kind: mapToolKind(name, view),
          status: 'in_progress',
          input: args,
          ...(locations ? { locations } : {}),
        }
        this.toolCalls.set(data.callId, { turnNumber: turnNum, name, args, item })
        this.putItem(turnNum, item, mutation, trackMutations)
        if (name === 'exit_plan_mode') {
          const planText = record(args).plan
          if (typeof planText === 'string' && planText.trim()) {
            const planUpdate: PlanDocumentUpdate = {
              title: firstMarkdownHeading(planText) ?? '执行计划',
              content: planText,
              status: 'ready',
              turnId: turnIdOf(turnNum),
              itemId: item.id,
            }
            this.latestPlan = planUpdate
            if (trackMutations) mutation.planChanged = planUpdate
          }
        }
        break
      }

      case 'tool/result': {
        const message = record(data.message)
        const callId = typeof message.toolCallId === 'string' && message.toolCallId ? message.toolCallId : undefined
        if (!callId) break
        const memo = this.toolCalls.get(callId)
        const turnNum = memo?.turnNumber ?? this.resolveTurnNumber(data.turn, seq, time, mutation, trackMutations)
        const failed = message.isError === true || data.error !== undefined
        const content = Array.isArray(message.content) ? message.content : []
        const view = memo && !failed
          ? this.hooks.presentResult?.(memo.name, memo.args, { content, isError: false, ...(data.meta !== undefined ? { meta: data.meta } : {}) })
          : undefined
        const rawText = blockText(content)
        const viewOutput = view && view.card === 'terminal' && typeof view.output === 'string' && view.output
          ? view.output
          : typeof record(view).summary === 'string' && record(view).summary
            ? String(record(view).summary)
            : undefined
        const output = viewOutput
          ? clip(viewOutput)
          : rawText
            ? clip(rawText)
            : undefined
        const diffs = toolDiffs(view)
        const prev = memo?.item
        const item: ToolItem = {
          id: prev?.id ?? `tool:${callId}`,
          stable_id: callId,
          seq: prev?.seq ?? seq * ITEM_SEQ_STRIDE,
          type: 'tool',
          title: prev?.title ?? '工具调用',
          kind: prev?.kind ?? 'other',
          status: failed ? 'failed' : 'completed',
          ...(prev?.input !== undefined ? { input: prev.input } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(prev?.locations ? { locations: prev.locations } : {}),
          ...(diffs ? { diffs } : {}),
        }
        this.toolCalls.delete(callId)
        this.putItem(turnNum, item, mutation, trackMutations)
        if (memo?.name === 'exit_plan_mode' && this.latestPlan) {
          const approved = !failed && (record(data.meta).approved === true || rawText.includes('Plan approved'))
          const planUpdate: PlanDocumentUpdate = {
            ...this.latestPlan,
            status: approved ? 'completed' : 'ready',
          }
          this.latestPlan = planUpdate
          if (trackMutations) mutation.planChanged = planUpdate
        }
        break
      }

      case 'subagent/catalog': {
        const childId = typeof data.childId === 'string' && data.childId ? data.childId : undefined
        if (childId && trackMutations) {
          mutation.subagentCatalogAdded = {
            id: childId,
            mode: normalizeSubagentMode(data.mode),
            ...(typeof data.label === 'string' && data.label ? { label: data.label } : {}),
            ...(typeof data.name === 'string' && data.name ? { name: data.name } : {}),
            createdAt: isoInstant(data.childCreatedAt, time),
          }
        }
        break
      }

      case 'todo/write': {
        mutation.todosChanged = dshTodosToChecklist(data.todos)
        break
      }

      case 'session/title': {
        if (typeof data.title === 'string' && data.title) mutation.titleChanged = data.title
        break
      }

      case 'agent/inbox/spliced': {
        mutation.inboxChanged = true
        break
      }

      default:
        break
    }

    if (CONFIG_EVENT_RE.test(event.type)) mutation.configChanged = true
    return mutation
  }

  private applyStreamChunk(attempt: ActiveAttemptState, chunk: Fields, mutation: TimelineMutation): void {
    const index = typeof chunk.index === 'number' ? chunk.index : 0
    if (chunk.type === 'block-start') {
      const kind = chunk.blockType === 'reasoning' ? 'thought' : chunk.blockType === 'text' ? 'text' : 'other'
      attempt.blocks.set(index, { kind, text: '' })
      return
    }
    if ((chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') || typeof chunk.text !== 'string' || !chunk.text) return
    const existing = attempt.blocks.get(index)
    const kind = existing?.kind ?? (chunk.type === 'reasoning-delta' ? 'thought' : 'text')
    if (kind === 'other') return
    const entry = existing ?? { kind, text: '' }
    entry.text += chunk.text
    attempt.blocks.set(index, entry)

    if (kind === 'thought') {
      let thoughtIndex = 0
      for (const [k, v] of attempt.blocks.entries()) {
        if (k < index && v.kind === 'thought') thoughtIndex++
      }
      const item: TimelineItem = {
        id: `asst:${attempt.turnNumber}:${attempt.step}:thought:${thoughtIndex}`,
        seq: attempt.baseSeq + thoughtIndex,
        type: 'thinking',
        text: clip(entry.text),
      }
      this.putItem(attempt.turnNumber, item, mutation, true)
    } else {
      const combined = [...attempt.blocks.entries()]
        .filter(([, v]) => v.kind === 'text' && v.text.length > 0)
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => v.text)
        .join('')
      if (combined) {
        const item: TimelineItem = {
          id: `asst:${attempt.turnNumber}:${attempt.step}:message`,
          seq: attempt.baseSeq + 500,
          type: 'message',
          parts: [{ type: 'text', text: clip(combined) }],
        }
        this.putItem(attempt.turnNumber, item, mutation, true)
      }
    }
  }

  private existingAttemptBaseSeq(turnNum: number, step: number): number | undefined {
    const map = this.itemsByTurn.get(turnNum)
    if (!map) return undefined
    const msg = map.get(`asst:${turnNum}:${step}:message`)
    if (msg) return msg.seq - 500
    const thought = map.get(`asst:${turnNum}:${step}:thought:0`)
    if (thought) return thought.seq
    return undefined
  }

  private resolveTurnNumber(
    rawTurn: unknown,
    eventSeq: number,
    time: string,
    mutation: TimelineMutation,
    trackMutations: boolean,
  ): number {
    const turnNum = typeof rawTurn === 'number' && Number.isInteger(rawTurn)
      ? rawTurn
      : this.activeTurnNumber ?? 0
    this.activeTurnNumber = turnNum
    this.ensureTurn(turnNum, eventSeq, time, mutation, trackMutations)
    return turnNum
  }

  private ensureTurn(
    turnNum: number,
    eventSeq: number,
    time: string | undefined,
    mutation: TimelineMutation,
    trackMutations = true,
  ): Turn {
    const existing = this.turns.get(turnNum)
    if (existing) {
      const range = this.turnSeqRange.get(turnNum)
      if (range && eventSeq < range.startSeq) range.startSeq = eventSeq
      return existing
    }
    const turn: Turn = {
      id: turnIdOf(turnNum),
      stable_id: `dsh-turn:${turnNum}`,
      seq: turnNum,
      status: 'running',
      started_at: time ?? new Date().toISOString(),
      items: [],
    }
    this.turns.set(turnNum, turn)
    this.turnSeqRange.set(turnNum, { startSeq: eventSeq })
    if (!this.itemsByTurn.has(turnNum)) this.itemsByTurn.set(turnNum, new Map())
    if (trackMutations) mutation.turnsUpserted.push(this.materializeTurn(turnNum, turn))
    return turn
  }

  private putItem(turnNum: number, item: TimelineItem, mutation: TimelineMutation, trackMutations: boolean): void {
    let map = this.itemsByTurn.get(turnNum)
    if (!map) {
      map = new Map()
      this.itemsByTurn.set(turnNum, map)
    }
    map.set(item.id, item)
    if (trackMutations) {
      mutation.itemsUpserted.push({ turnId: turnIdOf(turnNum), item })
    }
  }

  private materializeTurn(turnNum: number, turn: Turn): Turn {
    const items = [...(this.itemsByTurn.get(turnNum)?.values() ?? [])].sort((a, b) => a.seq - b.seq)
    return { ...turn, items }
  }

  private emptyMutation(): TimelineMutation {
    return { turnsUpserted: [], itemsUpserted: [] }
  }
}

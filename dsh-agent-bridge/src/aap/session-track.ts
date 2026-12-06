/**
 * Manages one attached DSH session's live follow stream, lazy backwards pagination,
 * stream throttling, queue mirror and synchronization into AapSessionEngine.
 */

import {
  AapError, type AapSessionEngine, type CommandInvocation, type ContentPart, type Session, type TimelineItem,
} from '@anywhere-labs/aap'
import type { SessionFollowFrame, SessionHistoryRecord, SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { DshHost } from '../host/dsh-host.js'
import type { Log } from '../host/log.js'
import { record, type Fields } from '../host/types.js'
import {
  DshTimelineProjector, dshInboxToQueued, dshTodosToChecklist, isoInstant, parseSubagentCatalogProjection, turnIdOf,
  type PlanDocumentUpdate, type SubagentCatalogItem, type TimelineMutation,
} from './timeline.js'

const STREAM_FLUSH_MS = 32
const INITIAL_TURNS_MIN = 50

type InboxMirror = Record<'next-turn' | 'next-step', Fields[]>

function parseInbox(value: unknown): InboxMirror {
  const obj = record(value)
  return {
    'next-turn': Array.isArray(obj['next-turn']) ? obj['next-turn'].map(record) : [],
    'next-step': Array.isArray(obj['next-step']) ? obj['next-step'].map(record) : [],
  }
}

function oldestSeqOf(records: readonly SessionHistoryRecord[]): number | undefined {
  let min: number | undefined
  for (const entry of records) {
    if (entry.type !== 'event') continue
    const seq = Number(entry.event.seq)
    if (min === undefined || seq < min) min = seq
  }
  return min
}

export interface SessionTrackCallbacks {
  refreshSessionMeta(sessionId: string): Promise<void>
  onTodosUpdated?(sessionId: string, entries: ReturnType<typeof dshTodosToChecklist>): void
  onPlanUpdated?(sessionId: string, plan: PlanDocumentUpdate): void
  onSubagentsDiscovered?(sessionId: string, entries: readonly SubagentCatalogItem[]): void
  onSessionDeleted?(sessionId: string): void
}

export class DshSessionTrack {
  readonly projector: DshTimelineProjector
  readonly epoch: string
  hasMoreHistory = false
  private oldestEventSeq: number | undefined
  private followAbort: AbortController | undefined
  private readyPromise: Promise<void> | undefined
  private inbox: InboxMirror = { 'next-turn': [], 'next-step': [] }
  private pendingStreamItems = new Map<string, { turnId: string, item: TimelineItem }>()
  private streamFlushTimer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private paging: Promise<void> = Promise.resolve()

  constructor(
    readonly sessionId: string,
    private readonly host: DshHost,
    private readonly engine: AapSessionEngine,
    private readonly log: Log,
    private readonly callbacks: SessionTrackCallbacks,
    initialEpoch = 'epoch_1',
  ) {
    this.epoch = initialEpoch
    this.projector = new DshTimelineProjector(sessionId, {
      presentCall: (name, args) => this.host.presentCall(this.host.live(this.sessionId), name, args),
      presentResult: (name, args, result) => this.host.presentResult(this.host.live(this.sessionId), name, args, result),
      resolveAttachmentPath: (kind, att) => this.host.resolveAttachmentPath(kind, att),
    })
  }

  /** Ensure the follow stream is open and the initial tail snapshot is hydrated in the engine. */
  ensureReady(minTurns = INITIAL_TURNS_MIN): Promise<void> {
    if (this.readyPromise) return this.readyPromise
    const task = this.attach(Math.max(minTurns, INITIAL_TURNS_MIN))
    this.readyPromise = task
    task.catch(() => {
      if (this.readyPromise === task) this.readyPromise = undefined
    })
    return task
  }

  getTurnEndSeq(turnId: string): number | undefined {
    return this.projector.getTurnEndSeq(turnId)
  }

  hasTurn(turnId: string): boolean {
    return this.projector.hasTurn(turnId)
  }

  activeTurnId(): string | undefined {
    const active = this.projector.getActiveTurnNumber()
    if (active !== undefined) return turnIdOf(active)
    const last = this.projector.getLastTurnNumber()
    return last > 0 ? turnIdOf(last) : undefined
  }

  /** Project a user message entering execution immediately so SendResult and UserItem share one identity. */
  recordOptimisticUserMessage(
    clientMsgId: string,
    parts: ContentPart[],
    command: CommandInvocation | undefined,
    isSteer: boolean,
  ): { turnId: string, itemId: string } {
    const found = this.projector.findUserItemByClientMsgId(clientMsgId)
    if (found) return found
    const turnNum = isSteer
      ? (this.projector.getActiveTurnNumber() ?? Math.max(this.projector.getLastTurnNumber(), 1))
      : this.projector.getLastTurnNumber() + 1
    const res = this.projector.registerOptimisticUserItem(
      turnNum,
      clientMsgId,
      parts,
      command,
      new Date().toISOString(),
      isSteer,
    )
    for (const turn of res.mutation.turnsUpserted) {
      this.engine.upsertTurn(this.sessionId, turn)
    }
    for (const entry of res.mutation.itemsUpserted) {
      this.engine.upsertItem(this.sessionId, entry.turnId, entry.item)
    }
    return { turnId: res.turnId, itemId: res.itemId }
  }

  /** Lazily paginate backwards through DSH's durable log until we have enough older turns or history ends. */
  async ensureHistoryBefore(beforeTurnSeq: number | undefined, maxTurns: number): Promise<void> {
    await this.ensureReady()
    const task = this.paging.then(async () => {
      while (this.hasMoreHistory && this.oldestEventSeq !== undefined && this.oldestEventSeq > 0) {
        const turns = this.engine.getTurns(this.sessionId)
        const matching = beforeTurnSeq === undefined
          ? turns.length
          : turns.filter(t => t.seq < beforeTurnSeq).length
        if (matching >= maxTurns) break

        const need = Math.max(maxTurns - matching, 1)
        const page = await this.host.controller.events({
          address: { kind: 'session', sessionId: this.sessionId as SessionId },
          beforeSeq: this.oldestEventSeq,
          maxMessages: Math.max(need * 16, 64),
          turnWindow: { minMessages: Math.max(need * 2, 8), minTurns: need + 1 },
        }, this.followAbort?.signal ?? new AbortController().signal)
        const prevOldest = this.oldestEventSeq
        const nextOldest = oldestSeqOf(page.records)
        this.hasMoreHistory = page.hasMore && nextOldest !== undefined && nextOldest < prevOldest
        if (nextOldest !== undefined && nextOldest < prevOldest) {
          this.oldestEventSeq = nextOldest
        }
        if (page.records.length === 0) {
          this.hasMoreHistory = false
          break
        }
        this.projector.applyRecords(page.records)
        for (const turn of this.projector.getTurnsSorted()) {
          this.engine.upsertTurn(this.sessionId, turn, { silent: true, preserveUpdatedAt: true })
        }
        if (!this.hasMoreHistory) break
      }
    })
    this.paging = task.catch(() => undefined)
    await task
  }

  /** Apply an optimistic/immediate session status transition when local state changes. */
  syncTurnCount(): void {
    if (!this.engine.hasSession(this.sessionId)) return
    const count = this.projector.getTurnCount()
    const usageTotals = this.projector.getUsageTotals()
    this.engine.updateSession(this.sessionId, current => ({
      ...current,
      turn_count: count,
      ...(usageTotals ? { usage: { ...current.usage, ...usageTotals } } : {}),
    }))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.streamFlushTimer) {
      clearTimeout(this.streamFlushTimer)
      this.streamFlushTimer = undefined
    }
    this.pendingStreamItems.clear()
    this.followAbort?.abort()
    this.followAbort = undefined
  }

  private async attach(minTurns: number): Promise<void> {
    if (this.closed) throw new AapError('cancelled', 'Session track closed')
    const abort = new AbortController()
    this.followAbort = abort
    const frames = this.host.controller.follow({
      address: { kind: 'session', sessionId: this.sessionId as SessionId },
      activate: false,
      assistantStream: true,
      maxMessages: Math.max(minTurns * 16, 120),
      turnWindow: { minMessages: Math.max(minTurns * 2, 20), minTurns: minTurns + 1 },
    }, abort.signal)

    const iterator = frames[Symbol.asyncIterator]()
    let first: IteratorResult<SessionFollowFrame>
    try {
      first = await iterator.next()
    } catch (error) {
      abort.abort()
      const code = record(error).code
      if (code === 'session/not-found' || code === 'gateway/not-found') {
        throw new AapError('not_found', `Session '${this.sessionId}' not found`)
      }
      throw new AapError('internal', `Failed to open DSH session '${this.sessionId}': ${String(record(error).message ?? error)}`)
    }

    if (first.done || first.value.type !== 'snapshot') {
      abort.abort()
      throw new AapError('not_found', `Session '${this.sessionId}' did not return a snapshot`)
    }

    const snapshot = first.value
    if (snapshot.header.origin === 'subagent') {
      abort.abort()
      throw new AapError('invalid_argument', 'Subagent sessions must be accessed via parent session slots')
    }

    this.hasMoreHistory = snapshot.hasMore
    this.oldestEventSeq = oldestSeqOf(snapshot.records)
    this.projector.applyRecords(snapshot.records)
    if (snapshot.assistantStream?.activeAttempt) {
      this.projector.applyActiveAttemptSnapshot(snapshot.assistantStream.activeAttempt)
    }

    const preservedUpdatedAt = this.engine.getSession(this.sessionId).updated_at
    const projectedTurns = this.projector.getTurnsSorted()
    for (const turn of projectedTurns) {
      this.engine.upsertTurn(this.sessionId, turn, { silent: true, preserveUpdatedAt: true })
    }

    this.inbox = parseInbox(record(snapshot.projections.values).inbox)
    this.engine.setQueued(
      this.sessionId,
      dshInboxToQueued(this.sessionId, this.inbox, (kind, att) => this.host.resolveAttachmentPath(kind, att)),
    )

    const todos = dshTodosToChecklist(snapshot.projections.values.todos)
    if (todos.length > 0) this.callbacks.onTodosUpdated?.(this.sessionId, todos)

    const latestPlan = this.projector.getLatestPlan()
    if (latestPlan) this.callbacks.onPlanUpdated?.(this.sessionId, latestPlan)

    const catalogSubagents = parseSubagentCatalogProjection(record(snapshot.projections.values).subagentCatalog)
    if (catalogSubagents.length > 0) this.callbacks.onSubagentsDiscovered?.(this.sessionId, catalogSubagents)

    const title = typeof snapshot.projections.values.title === 'string' && snapshot.projections.values.title
      ? snapshot.projections.values.title
      : undefined
    const liveAgent = this.host.live(this.sessionId)
    const lastTurn = projectedTurns.at(-1)
    const status: Session['status'] = liveAgent?.status === 'running' || lastTurn?.status === 'running'
      ? 'running'
      : lastTurn?.status === 'error'
        ? 'error'
        : 'idle'

    const createdAt = isoInstant(snapshot.header.createdAt)
    this.engine.updateSession(this.sessionId, current => ({
      ...current,
      ...(title ? { title } : {}),
      ...(snapshot.header.cwd ? { cwd: snapshot.header.cwd } : {}),
      created_at: createdAt,
      turn_count: projectedTurns.length,
    }))
    this.engine.setSessionStatus(this.sessionId, status, preservedUpdatedAt)
    this.engine.setLoadState(this.sessionId, { state: 'ready' })

    void this.runLoop(iterator, abort)
  }

  private async runLoop(iterator: AsyncIterator<SessionFollowFrame>, abort: AbortController): Promise<void> {
    try {
      for (;;) {
        const next = await iterator.next()
        if (next.done || abort.signal.aborted) break
        this.handleLiveFrame(next.value)
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        this.log.debug(`agent-bridge/aap: follow stream ended for session ${this.sessionId}`, error)
      }
    } finally {
      this.flushStreamItems()
      if (!this.closed && !abort.signal.aborted) {
        // Session archived or stopped by DSH
        const archived = this.host.workspaces.archivedSessionIds.includes(this.sessionId as SessionId)
        if (archived) {
          this.callbacks.onSessionDeleted?.(this.sessionId)
        } else {
          this.readyPromise = undefined
        }
      }
    }
  }

  private handleLiveFrame(frame: SessionFollowFrame): void {
    if (frame.type === 'assistant-stream') {
      const mutation = this.projector.applyAssistantStream(frame.frame)
      for (const turn of mutation.turnsUpserted) {
        this.engine.upsertTurn(this.sessionId, turn)
      }
      for (const entry of mutation.itemsUpserted) {
        this.scheduleStreamItem(entry.turnId, entry.item)
      }
      if (frame.frame.type === 'end') this.flushStreamItems()
      return
    }
    if (frame.type !== 'event') return
    this.flushStreamItems()
    this.handleLiveEvent(frame.event)
  }

  private handleLiveEvent(event: SessionWireEvent): void {
    const mutation = this.projector.applyEvent(event, true)
    this.applyMutation(event, mutation)
  }

  private applyMutation(event: SessionWireEvent, mutation: TimelineMutation): void {
    for (const turn of mutation.turnsUpserted) {
      this.engine.upsertTurn(this.sessionId, turn)
    }
    for (const entry of mutation.itemsUpserted) {
      this.engine.upsertItem(this.sessionId, entry.turnId, entry.item)
    }

    if (event.type === 'turn/start') {
      this.engine.setSessionStatus(this.sessionId, 'running', isoInstant(event.time))
      void this.callbacks.refreshSessionMeta(this.sessionId)
    } else if (event.type === 'turn/end') {
      const liveRunning = this.host.live(this.sessionId)?.status === 'running'
      const lastTurn = this.projector.getTurnsSorted().at(-1)
      const nextStatus: 'idle' | 'running' | 'error' = liveRunning
        ? 'running'
        : lastTurn?.status === 'error'
          ? 'error'
          : 'idle'
      this.engine.setSessionStatus(this.sessionId, nextStatus, isoInstant(event.time))
      this.syncTurnCount()
      void this.callbacks.refreshSessionMeta(this.sessionId)
    }

    if (mutation.titleChanged) {
      const title = mutation.titleChanged
      this.engine.updateSession(this.sessionId, current => ({
        ...current,
        title,
        updated_at: isoInstant(event.time),
      }))
    }

    if (mutation.todosChanged !== undefined) {
      this.callbacks.onTodosUpdated?.(this.sessionId, mutation.todosChanged)
    }

    if (mutation.planChanged !== undefined) {
      this.callbacks.onPlanUpdated?.(this.sessionId, mutation.planChanged)
    }

    if (mutation.subagentCatalogAdded !== undefined) {
      this.callbacks.onSubagentsDiscovered?.(this.sessionId, [mutation.subagentCatalogAdded])
    }

    if (mutation.inboxChanged) {
      this.applyInboxSplice(record(event.data))
    }

    if (mutation.usageDelta) {
      const contextUsage = this.host.usage(this.sessionId, record(event.data).usage)
      this.engine.updateSession(this.sessionId, current => ({
        ...current,
        usage: {
          ...current.usage,
          ...mutation.usageDelta,
          ...(contextUsage ? { context_used_tokens: contextUsage.used, context_limit_tokens: contextUsage.size } : {}),
        },
      }))
    }

    if (mutation.configChanged) {
      void this.callbacks.refreshSessionMeta(this.sessionId)
    }
  }

  private applyInboxSplice(data: Fields): void {
    const target = data.target === 'next-step' ? 'next-step' : 'next-turn'
    const inserted = Array.isArray(data.inserted) ? data.inserted.map(record) : []
    const start = typeof data.start === 'number' ? data.start : 0
    const count = typeof data.removedCount === 'number' ? data.removedCount : 0
    this.inbox[target].splice(start, count, ...inserted)
    this.engine.setQueued(
      this.sessionId,
      dshInboxToQueued(this.sessionId, this.inbox, (kind, att) => this.host.resolveAttachmentPath(kind, att)),
    )
  }

  private scheduleStreamItem(turnId: string, item: TimelineItem): void {
    this.pendingStreamItems.set(`${turnId}:${item.id}`, { turnId, item })
    if (this.streamFlushTimer) return
    this.streamFlushTimer = setTimeout(() => {
      this.streamFlushTimer = undefined
      this.flushStreamItems()
    }, STREAM_FLUSH_MS)
  }

  private flushStreamItems(): void {
    if (this.streamFlushTimer) {
      clearTimeout(this.streamFlushTimer)
      this.streamFlushTimer = undefined
    }
    if (this.pendingStreamItems.size === 0) return
    const batch = [...this.pendingStreamItems.values()]
    this.pendingStreamItems.clear()
    for (const { turnId, item } of batch) {
      if (this.engine.hasSession(this.sessionId)) {
        this.engine.upsertItem(this.sessionId, turnId, item)
      }
    }
  }
}

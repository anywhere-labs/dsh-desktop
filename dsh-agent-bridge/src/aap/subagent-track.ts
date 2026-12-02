/**
 * Lazily-hydrated live follow stream and native backwards pagination for one
 * DSH direct-subagent Slot (`kind: 'timeline'`). Only attaches to DSH's
 * Session Controller when a client calls `get_slot`, `watch_slot`, or
 * `get_timeline({ slot_id })`, keeping parent session snapshots lightweight.
 */

import {
  AapError, type AapSessionEngine, type CommandInvocation, type ContentPart, type SlotSummary, type TimelineItem,
} from '@anywhere-labs/aap'
import type { SessionFollowFrame, SessionHistoryRecord, SessionWireEvent } from '@deepseek-ai/dsh-api-session-controller'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { DshHost } from '../host/dsh-host.js'
import type { Log } from '../host/log.js'
import { record } from '../host/types.js'
import { DshTimelineProjector, turnIdOf } from './timeline.js'

const STREAM_FLUSH_MS = 32
const INITIAL_TURNS_MIN = 30

function oldestSeqOf(records: readonly SessionHistoryRecord[]): number | undefined {
  let min: number | undefined
  for (const entry of records) {
    if (entry.type !== 'event') continue
    const seq = Number(entry.event.seq)
    if (min === undefined || seq < min) min = seq
  }
  return min
}

export type LocalSubagentMode = 'one-shot' | 'continuable' | 'unknown'

export interface SubagentTrackCallbacks {
  onStatusChanged(childSessionId: string, status: SlotSummary['status']): void
}

export class DshSubagentTrack {
  readonly projector: DshTimelineProjector
  hasMoreHistory = false
  private oldestEventSeq: number | undefined
  private followAbort: AbortController | undefined
  private readyPromise: Promise<void> | undefined
  private pendingStreamItems = new Map<string, { turnId: string, item: TimelineItem }>()
  private streamFlushTimer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private paging: Promise<void> = Promise.resolve()

  constructor(
    readonly parentSessionId: string,
    readonly childSessionId: string,
    readonly mode: LocalSubagentMode,
    private readonly host: DshHost,
    private readonly engine: AapSessionEngine,
    private readonly log: Log,
    private readonly callbacks: SubagentTrackCallbacks,
  ) {
    this.projector = new DshTimelineProjector(childSessionId, {
      presentCall: (name, args) => this.host.presentCall(this.host.live(this.childSessionId), name, args),
      presentResult: (name, args, result) => this.host.presentResult(this.host.live(this.childSessionId), name, args, result),
      resolveAttachmentPath: (kind, att) => this.host.resolveAttachmentPath(kind, att),
      includeAgentMessages: true,
    })
  }

  private address() {
    return {
      kind: 'subagent' as const,
      parentSessionId: this.parentSessionId as SessionId,
      childSessionId: this.childSessionId as SessionId,
      mode: this.mode,
    }
  }

  /** Lazily open DSH's subagent follow stream and hydrate initial tail turns into the engine slot. */
  ensureReady(minTurns = INITIAL_TURNS_MIN): Promise<void> {
    if (this.readyPromise) return this.readyPromise
    const task = this.attach(Math.max(minTurns, INITIAL_TURNS_MIN))
    this.readyPromise = task
    task.catch(() => {
      if (this.readyPromise === task) this.readyPromise = undefined
    })
    return task
  }

  activeTurnId(): string | undefined {
    const active = this.projector.getActiveTurnNumber()
    if (active !== undefined) return turnIdOf(active)
    const last = this.projector.getLastTurnNumber()
    return last > 0 ? turnIdOf(last) : undefined
  }

  /** Optimistically project a direct user message sent to a continuable subagent slot. */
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
      this.engine.upsertTurn(this.parentSessionId, turn, { slotId: this.childSessionId })
    }
    for (const entry of res.mutation.itemsUpserted) {
      this.engine.upsertItem(this.parentSessionId, entry.turnId, entry.item, { slotId: this.childSessionId })
    }
    return { turnId: res.turnId, itemId: res.itemId }
  }

  /** Lazily paginate backwards through the subagent's durable log. */
  async ensureHistoryBefore(beforeTurnSeq: number | undefined, maxTurns: number): Promise<void> {
    await this.ensureReady()
    const task = this.paging.then(async () => {
      while (this.hasMoreHistory && this.oldestEventSeq !== undefined && this.oldestEventSeq > 0) {
        const turns = this.engine.getTurns(this.parentSessionId, this.childSessionId)
        const matching = beforeTurnSeq === undefined
          ? turns.length
          : turns.filter(t => t.seq < beforeTurnSeq).length
        if (matching >= maxTurns) break

        const need = Math.max(maxTurns - matching, 1)
        const page = await this.host.controller.events({
          address: this.address(),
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
          this.engine.upsertTurn(this.parentSessionId, turn, { slotId: this.childSessionId, silent: true })
        }
        if (!this.hasMoreHistory) break
      }
    })
    this.paging = task.catch(() => undefined)
    await task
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
    if (this.closed) throw new AapError('cancelled', 'Subagent track closed')
    const abort = new AbortController()
    this.followAbort = abort
    const frames = this.host.controller.follow({
      address: this.address(),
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
      if (code === 'subagent/not-found' || code === 'session/not-found' || code === 'gateway/not-found') {
        throw new AapError('not_found', `Subagent slot '${this.childSessionId}' not found`)
      }
      throw new AapError('internal', `Failed to open DSH subagent slot '${this.childSessionId}': ${String(record(error).message ?? error)}`)
    }

    if (first.done || first.value.type !== 'snapshot') {
      abort.abort()
      throw new AapError('not_found', `Subagent slot '${this.childSessionId}' did not return a snapshot`)
    }

    const snapshot = first.value
    this.hasMoreHistory = snapshot.hasMore
    this.oldestEventSeq = oldestSeqOf(snapshot.records)
    this.projector.applyRecords(snapshot.records)
    if (snapshot.assistantStream?.activeAttempt) {
      this.projector.applyActiveAttemptSnapshot(snapshot.assistantStream.activeAttempt)
    }

    const projectedTurns = this.projector.getTurnsSorted()
    for (const turn of projectedTurns) {
      this.engine.upsertTurn(this.parentSessionId, turn, { slotId: this.childSessionId, silent: true })
    }

    const liveAgent = this.host.live(this.childSessionId)
    const lastTurn = projectedTurns.at(-1)
    if (liveAgent?.status === 'running' || lastTurn?.status === 'running') {
      this.callbacks.onStatusChanged(this.childSessionId, 'running')
    } else if (lastTurn?.status === 'completed') {
      this.callbacks.onStatusChanged(this.childSessionId, 'completed')
    } else if (lastTurn?.status === 'interrupted') {
      this.callbacks.onStatusChanged(this.childSessionId, 'cancelled')
    } else if (lastTurn?.status === 'error') {
      this.callbacks.onStatusChanged(this.childSessionId, 'failed')
    }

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
        this.log.debug(`agent-bridge/aap: subagent follow stream ended for ${this.childSessionId}`, error)
      }
    } finally {
      this.flushStreamItems()
      if (!this.closed && !abort.signal.aborted) {
        this.readyPromise = undefined
      }
    }
  }

  private handleLiveFrame(frame: SessionFollowFrame): void {
    if (frame.type === 'assistant-stream') {
      const mutation = this.projector.applyAssistantStream(frame.frame)
      for (const turn of mutation.turnsUpserted) {
        this.engine.upsertTurn(this.parentSessionId, turn, { slotId: this.childSessionId })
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
    for (const turn of mutation.turnsUpserted) {
      this.engine.upsertTurn(this.parentSessionId, turn, { slotId: this.childSessionId })
    }
    for (const entry of mutation.itemsUpserted) {
      this.engine.upsertItem(this.parentSessionId, entry.turnId, entry.item, { slotId: this.childSessionId })
    }
    if (event.type === 'turn/start') {
      this.callbacks.onStatusChanged(this.childSessionId, 'running')
    } else if (event.type === 'turn/end') {
      const lastTurn = this.projector.getTurnsSorted().at(-1)
      const nextStatus: SlotSummary['status'] = this.host.live(this.childSessionId)?.status === 'running'
        ? 'running'
        : lastTurn?.status === 'interrupted'
          ? 'cancelled'
          : lastTurn?.status === 'error'
            ? 'failed'
            : 'completed'
      this.callbacks.onStatusChanged(this.childSessionId, nextStatus)
    }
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
      if (this.engine.hasSession(this.parentSessionId)) {
        this.engine.upsertItem(this.parentSessionId, turnId, item, { slotId: this.childSessionId })
      }
    }
  }
}

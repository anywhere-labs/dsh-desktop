/**
 * Routes DSH approvals and questions to both callback-style ACP sessions and
 * stateful AAP observers. DSH delivers each request to every owner client
 * (Desktop, Web, the AA plugin and this bridge); the first answer settles it
 * and all other waiters are cancelled, so AAP clients, ACP clients and DSH
 * Desktop can all answer concurrently.
 */

import type { Context } from '@deepseek-ai/cordis'
import { record, type QuestionAnswer } from './types.js'
import { InteractionStream, type InteractionOutcome } from './interaction-stream.js'
import type { Log } from './log.js'

export type ApprovalDecision = 'allowed-once' | 'rejected'
export type QuestionDecision = { kind: 'answered', value: QuestionAnswer } | { kind: 'declined' }

export interface ApprovalRequest { eventId: string, toolName: string, reason?: string, callId?: string }
export interface QuestionRequest { eventId: string, questions: unknown }

/** One attached ACP session; `undefined` means it cannot answer and leaves the request to others. */
export interface InteractionTarget {
  readonly dshId: string
  approve(request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalDecision | undefined>
  answer(request: QuestionRequest, signal: AbortSignal): Promise<QuestionDecision | undefined>
}

/** One active DSH interaction delivered to stateful observers (AAP). */
export interface PendingInteractionEvent {
  readonly eventId: string
  readonly agentId: string
  readonly kind: 'approval' | 'question'
  readonly approval?: ApprovalRequest
  readonly question?: QuestionRequest
  /** Settle this DSH interaction from an observer; returns false if already settled elsewhere. */
  settle(outcome: InteractionOutcome): Promise<boolean>
}

/** Stateful observer (e.g. AAP handler) that projects pending DSH interactions into snapshots. */
export interface InteractionObserver {
  accepts(agentId: string): boolean
  onOpened(event: PendingInteractionEvent): void
  onClosed(eventId: string, reason: 'settled_elsewhere' | 'settled_here'): void
}

export const QUESTION_DECLINED: InteractionOutcome = {
  kind: 'rejected', error: { name: 'UserQuestionError', code: 'ASK_CANCELLED', message: '用户取消了问答。' },
}

/** The first defined answer, or undefined when every target passes. */
async function first<T>(answers: readonly Promise<T | undefined>[]): Promise<T | undefined> {
  return new Promise(resolve => {
    let pending = answers.length
    if (!pending) { resolve(undefined); return }
    for (const answer of answers) {
      answer.then(value => {
        if (value !== undefined) resolve(value)
        else if (--pending === 0) resolve(undefined)
      }, () => { if (--pending === 0) resolve(undefined) })
    }
  })
}

const KINDS: Readonly<Record<string, 'approval' | 'question'>> = { 'approval/request': 'approval', 'user-questions/request': 'question' }

interface PendingEntry {
  readonly eventId: string
  readonly agentId: string
  readonly event: PendingInteractionEvent
  readonly abort: AbortController
  readonly observers: Set<InteractionObserver>
  settled: boolean
  settledElsewhere: boolean
}

export class InteractionHub {
  private readonly targets = new Set<InteractionTarget>()
  private readonly observers = new Set<InteractionObserver>()
  private readonly pending = new Map<string, PendingEntry>()
  private reconnecting = false
  /** One stream for both kinds: DSH delivers every waterfall to every stream, and each delivery needs exactly one reply. */
  private readonly stream: InteractionStream

  constructor(private readonly ctx: Context, private readonly log: Log) {
    this.stream = new InteractionStream(ctx, frame => this.receive(frame), log)
  }

  /** Whether DSH is delivering approvals and questions to this bridge yet. */
  get available(): { approvals: boolean, questions: boolean } {
    const connected = this.stream.available
    return { approvals: connected && Boolean(this.ctx.get('approval')), questions: connected && Boolean(this.ctx.get('userQuestions')) }
  }

  /** Sessions currently following, across every connection. */
  get size(): number { return this.targets.size }

  /**
   * A session a client opens may have requests DSH sent while nobody here
   * could answer them; this bridge passed those on, and they now wait in DSH
   * Desktop. A new stream receives every waiting request again, so the client
   * that just opened the session is asked too.
   */
  add(target: InteractionTarget): void {
    this.targets.add(target)
    this.redeliverIfWaiting(target.dshId)
  }

  remove(target: InteractionTarget): void { this.targets.delete(target) }

  addObserver(observer: InteractionObserver): void {
    this.observers.add(observer)
  }

  removeObserver(observer: InteractionObserver): void {
    this.observers.delete(observer)
  }

  /**
   * Deliver any already-tracked pending interaction for `agentId` to matching observers,
   * and request stream redelivery if DSH is holding interactions not yet tracked locally.
   */
  redeliverIfWaiting(agentId: string): boolean {
    let deliveredLocally = false
    for (const entry of this.pending.values()) {
      if (entry.settled || entry.agentId !== agentId) continue
      for (const observer of this.observers) {
        if (entry.observers.has(observer) || !observer.accepts(agentId)) continue
        entry.observers.add(observer)
        deliveredLocally = true
        try { observer.onOpened(entry.event) } catch (error) {
          this.log.warn('agent-bridge: interaction observer open failed', error)
        }
      }
    }
    if (this.reconnecting || !this.stream.waiting(agentId, Object.keys(KINDS))) return deliveredLocally
    // Only reconnect when DSH has a waiting request not already tracked in `this.pending`;
    // reconnecting while we are the sole stream holding an entry would abort it on DSH Gateway.
    const hasTracked = [...this.pending.values()].some(entry => !entry.settled && entry.agentId === agentId)
    if (hasTracked) return true
    this.reconnecting = true
    queueMicrotask(() => {
      this.reconnecting = false
      this.stream.reconnect()
    })
    return true
  }

  /** Whether DSH's gateway currently reports any pending approval/question for `agentId`. */
  hasWaiting(agentId: string): boolean {
    if ([...this.pending.values()].some(entry => !entry.settled && entry.agentId === agentId)) return true
    return this.stream.waiting(agentId, Object.keys(KINDS))
  }

  private async receive(frame: Record<string, unknown>): Promise<void> {
    const eventId = frame.eventId
    if (typeof eventId !== 'string') return
    if (frame.type === 'cancel') {
      const entry = this.pending.get(eventId)
      if (entry && !entry.settled) {
        entry.settled = true
        entry.settledElsewhere = true
        entry.abort.abort()
        this.pending.delete(eventId)
        for (const observer of entry.observers) {
          try { observer.onClosed(eventId, 'settled_elsewhere') } catch (error) { this.log.debug('agent-bridge: interaction observer close failed', error) }
        }
      }
      return
    }
    if (frame.type !== 'waterfall') return
    // A reconnect delivers a pending request again under the same id; attach any
    // newly-registered observers to the existing pending entry and skip duplicate work.
    const existing = this.pending.get(eventId)
    if (existing) {
      if (!existing.settled) {
        for (const observer of this.observers) {
          if (existing.observers.has(observer) || !observer.accepts(existing.agentId)) continue
          existing.observers.add(observer)
          try { observer.onOpened(existing.event) } catch (error) {
            this.log.warn('agent-bridge: interaction observer open failed', error)
          }
        }
      }
      return
    }
    const kind = typeof frame.event === 'string' ? KINDS[frame.event] : undefined
    const agentId = typeof frame.agentId === 'string' ? frame.agentId : undefined
    const targets = kind && agentId ? [...this.targets].filter(target => target.dshId === agentId) : []
    const observers = kind && agentId ? [...this.observers].filter(observer => observer.accepts(agentId)) : []
    if (!kind || !agentId || (!targets.length && !observers.length)) {
      await this.reply(eventId, { kind: 'next' })
      return
    }

    const request = record(frame.request)
    const approval: ApprovalRequest | undefined = kind === 'approval'
      ? {
          eventId,
          toolName: typeof request.toolName === 'string' ? request.toolName : '工具',
          ...(typeof request.reason === 'string' ? { reason: request.reason } : {}),
          ...(typeof request.callId === 'string' ? { callId: request.callId } : {}),
        }
      : undefined
    const question: QuestionRequest | undefined = kind === 'question'
      ? { eventId, questions: request.questions }
      : undefined

    const entry: PendingEntry = {
      eventId,
      agentId,
      event: undefined as unknown as PendingInteractionEvent,
      abort: new AbortController(),
      observers: new Set(observers),
      settled: false,
      settledElsewhere: false,
    }

    const settleFromObserver = async (outcome: InteractionOutcome): Promise<boolean> => {
      if (entry.settled) return false
      entry.settled = true
      this.pending.delete(eventId)
      entry.abort.abort()
      for (const observer of entry.observers) {
        try { observer.onClosed(eventId, 'settled_here') } catch (error) { this.log.debug('agent-bridge: interaction observer close failed', error) }
      }
      await this.reply(eventId, outcome)
      return true
    }

    const eventPayload: PendingInteractionEvent = {
      eventId,
      agentId,
      kind,
      ...(approval ? { approval } : {}),
      ...(question ? { question } : {}),
      settle: settleFromObserver,
    }
    ;(entry as { event: PendingInteractionEvent }).event = eventPayload
    this.pending.set(eventId, entry)

    for (const observer of observers) {
      try {
        observer.onOpened(eventPayload)
      } catch (error) {
        this.log.warn('agent-bridge: interaction observer open failed', error)
      }
    }

    // Never block the stream: its next frame may be this request's cancellation.
    if (targets.length > 0) {
      void this.decideTargets(kind, entry, approval, question, targets)
        .catch(error => this.log.warn('agent-bridge: interaction failed', error))
    }
  }

  private async decideTargets(
    kind: 'approval' | 'question',
    entry: PendingEntry,
    approval: ApprovalRequest | undefined,
    question: QuestionRequest | undefined,
    targets: readonly InteractionTarget[],
  ): Promise<void> {
    let outcome: InteractionOutcome | undefined
    if (kind === 'approval' && approval) {
      const decision = await first(targets.map(target => target.approve(approval, entry.abort.signal)))
      outcome = decision === undefined ? undefined : { kind: 'result', value: decision }
    } else if (kind === 'question' && question) {
      const decision = await first(targets.map(target => target.answer(question, entry.abort.signal)))
      outcome = decision === undefined ? undefined : decision.kind === 'answered' ? { kind: 'result', value: decision.value } : QUESTION_DECLINED
    }
    if (entry.settled || entry.settledElsewhere) return
    if (outcome === undefined) {
      // All ACP targets passed. If stateful AAP observers are still holding it, keep waiting.
      if (entry.observers.size > 0) return
      entry.settled = true
      this.pending.delete(entry.eventId)
      await this.reply(entry.eventId, { kind: 'next' })
      return
    }
    entry.settled = true
    this.pending.delete(entry.eventId)
    entry.abort.abort()
    for (const observer of entry.observers) {
      try { observer.onClosed(entry.eventId, 'settled_elsewhere') } catch (error) { this.log.debug('agent-bridge: interaction observer close failed', error) }
    }
    await this.reply(entry.eventId, outcome)
  }

  private async reply(eventId: string, outcome: InteractionOutcome): Promise<void> {
    try { await this.stream.reply(eventId, outcome) }
    catch (error) { this.log.debug('agent-bridge: interaction reply not accepted', error) }
  }

  async close(): Promise<void> {
    for (const entry of this.pending.values()) {
      entry.settled = true
      entry.abort.abort()
      for (const observer of entry.observers) {
        try { observer.onClosed(entry.eventId, 'settled_elsewhere') } catch { /* closing */ }
      }
    }
    this.pending.clear()
    await this.stream.close()
  }
}

/**
 * Native Anywhere Agent Protocol (AAP v0.1) handler backed directly by DSH's
 * Session Controller, projection streams, catalogs and registries.
 */

import {
  AAP_PROTOCOL_VERSION,
  AapError,
  AapSessionEngine,
  cap,
  type AapHandler,
  type AgentDescriptor,
  type AgentsWatchEvent,
  type AuthenticateResult,
  type CallOptions,
  type ChecklistEntry,
  type CommandInvocation,
  type ContentPart,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type ID,
  type InspectContextRequest,
  type InspectContextResponse,
  type RunSessionActionResponse,
  type Selection,
  type SelectionValue,
  type SendResult,
  type Session,
  type SessionsWatchEvent,
  type SlotSnapshot,
  type SlotSummary,
  type SlotWatchEvent,
  type Snapshot,
  type TimelineSlice,
  type WatchEvent,
} from '@anywhere-labs/aap'
import type { ModelSelection, SessionSummary } from '@deepseek-ai/dsh-api-session-controller'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentRunEndInfo, SubagentRunInfo } from '@deepseek-ai/dsh-subagent'
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { hostMessage, type DshHost } from '../host/dsh-host.js'
import type { InteractionOutcome } from '../host/interaction-stream.js'
import type { InteractionHub, InteractionObserver, PendingInteractionEvent } from '../host/interactions.js'
import type { Log } from '../host/log.js'
import { carriedEffort, catalogEntry, DEFAULT_EFFORT, findModel, OPTION, switchValue } from '../host/options.js'
import { record } from '../host/types.js'
import { convertPartsToDsh } from './attachments.js'
import { buildAgentCapabilities, buildSessionCapabilities, DSH_AGENT_ID, DSH_AGENT_TITLE } from './capabilities.js'
import { approvalToInteraction, questionToInteraction } from './interactions.js'
import { buildCommands, buildSelections, resolveDraftState, type AapSelectionState } from './selections.js'
import { DshSessionTrack } from './session-track.js'
import { DshSubagentTrack, type LocalSubagentMode } from './subagent-track.js'
import {
  firstMarkdownHeading, isoInstant, type PlanDocumentUpdate, type SubagentCatalogItem, type SubagentMode,
} from './timeline.js'

const DEFAULT_MAX_TURNS = 50
const NEVER_ABORTED = new AbortController().signal

function callSignal(signal?: AbortSignal): AbortSignal {
  return signal ?? NEVER_ABORTED
}

async function canonicalPath(path: string): Promise<string> {
  try { return await realpath(path) } catch { return resolve(path) }
}

function listableSession(summary: SessionSummary, archived: readonly string[]): boolean {
  return summary.origin !== 'subagent'
    && summary.parentSessionId === undefined
    && !summary.blank
    && !archived.includes(summary.sessionId)
}

export interface DshAapHandlerOptions {
  runtimeVersion?: string
  bridgeVersion?: string
  onActivityChanged?: () => void
}

interface PendingInteractionEntry {
  readonly sessionId: string
  readonly event: PendingInteractionEvent
  resolve(actionId: string, input: unknown): InteractionOutcome
}

interface SubagentSlotMeta {
  readonly parentSessionId: string
  readonly childSessionId: string
  mode: SubagentMode
  title: string
  status: SlotSummary['status']
  track?: DshSubagentTrack
}

const TODO_SLOT_ID = 'todos'
const PLAN_SLOT_ID = 'plan'

function subagentStopReasonToStatus(stopReason: string): SlotSummary['status'] {
  if (stopReason === 'completed' || stopReason === 'max-tokens') return 'completed'
  if (stopReason === 'aborted') return 'cancelled'
  return 'failed'
}

const KNOWN_SELECTION_IDS = new Set<string>(Object.values(OPTION))

function mapDshPromptError(error: unknown): AapError {
  if (error instanceof AapError) return error
  const code = record(error).code
  const msg = hostMessage(error)
  if (code === 'gateway/bad-request' || code === 'session/attachment-invalid') {
    if (record(error).reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES') {
      return new AapError('unsupported_capability', msg)
    }
    return new AapError('invalid_argument', msg)
  }
  if (code === 'session/model-unavailable') {
    return new AapError('unsupported_capability', msg)
  }
  if (code === 'session/not-found' || code === 'gateway/not-found') {
    return new AapError('not_found', msg)
  }
  if (code === 'session/agent-busy') {
    return new AapError('busy', msg, { retryable: true })
  }
  return new AapError('internal', msg)
}

function mapDshQueueError(error: unknown, queueId: string): AapError {
  if (error instanceof AapError) return error
  const code = record(error).code
  const msg = hostMessage(error)
  if (code === 'session/queue-item-not-found') {
    return new AapError('not_found', `Queued message '${queueId}' not found`)
  }
  if (code === 'session/steer-unavailable') {
    return new AapError('unsupported_capability', msg)
  }
  if (code === 'gateway/bad-request') {
    return new AapError('invalid_argument', msg)
  }
  return new AapError('internal', msg)
}

export class DshAapHandler implements AapHandler {
  readonly engine = new AapSessionEngine()
  private readonly tracks = new Map<string, DshSessionTrack>()
  private readonly subagentSlots = new Map<string, SubagentSlotMeta>()
  private readonly sessionSubagentIds = new Map<string, Set<string>>()
  private readonly createDedup = new Map<string, Promise<CreateSessionResponse>>()
  private readonly sendInFlight = new Map<string, Promise<SendResult>>()
  private readonly pendingInteractions = new Map<string, PendingInteractionEntry>()
  private readonly interactionObserver: InteractionObserver
  private readonly disposers: (() => void)[] = []
  private readonly controlAbort = new AbortController()
  private controlStarted = false
  private closed = false
  private activeWatchers = 0

  /** Live counts for diagnostics and the management panel. */
  stats(): { activeWatchers: number, trackedSessions: number } {
    return { activeWatchers: this.activeWatchers, trackedSessions: this.tracks.size }
  }

  private trackWatcher<T>(source: AsyncIterable<T>): AsyncIterable<T> {
    const self = this
    return {
      async *[Symbol.asyncIterator](): AsyncGenerator<T> {
        self.activeWatchers++
        self.options.onActivityChanged?.()
        try {
          yield* source
        } finally {
          self.activeWatchers = Math.max(0, self.activeWatchers - 1)
          self.options.onActivityChanged?.()
        }
      },
    }
  }

  constructor(
    private readonly host: DshHost,
    private readonly hub: InteractionHub,
    private readonly log: Log,
    private readonly options: DshAapHandlerOptions = {},
  ) {
    this.interactionObserver = {
      accepts: (agentId) => this.resolveInteractionTarget(agentId) !== undefined,
      onOpened: (event) => this.handleInteractionOpened(event),
      onClosed: (eventId) => this.handleInteractionClosed(eventId),
    }
    this.hub.addObserver(this.interactionObserver)
    this.syncAgentDescriptor()
    this.disposers.push(
      this.host.ctx.on('llm/adapters-updated', () => {
        if (!this.closed) void this.refreshAgentDescriptor()
      }, { global: true }),
      this.host.ctx.on('subagent/start', (info: SubagentRunInfo) => {
        if (!this.closed) this.handleSubagentStart(info)
      }, { global: true }),
      this.host.ctx.on('subagent/end', (info: SubagentRunEndInfo) => {
        if (!this.closed) this.handleSubagentEnd(info)
      }, { global: true }),
    )
  }

  /** Close all background session tracks and control watchers when the plugin unloads. */
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const dispose of this.disposers.splice(0)) dispose()
    this.hub.removeObserver(this.interactionObserver)
    this.pendingInteractions.clear()
    this.controlAbort.abort()
    for (const meta of this.subagentSlots.values()) meta.track?.close()
    this.subagentSlots.clear()
    this.sessionSubagentIds.clear()
    for (const track of this.tracks.values()) track.close()
    this.tracks.clear()
    this.createDedup.clear()
    this.sendInFlight.clear()
  }

  // ── Agents ──────────────────────────────────────────────────────────────

  async getAgents(_params: Record<string, never>, _ctx: CallOptions): Promise<{ agents: AgentDescriptor[] }> {
    await this.refreshAgentDescriptor()
    return { agents: this.engine.getAgents() }
  }

  watchAgents(_params: Record<string, never>, ctx: CallOptions): AsyncIterable<AgentsWatchEvent> {
    this.syncAgentDescriptor()
    return this.trackWatcher(this.engine.watchAgents(ctx.signal))
  }

  async authenticate(
    params: { agent?: string, method_id: string, input?: Record<string, string> },
    _ctx: CallOptions,
  ): Promise<AuthenticateResult> {
    this.assertAgent(params.agent)
    if (params.method_id === 'dsh-settings') {
      return {
        status: 'pending_external',
        instructions: '请在 DeepSeek Harness 设置 → 模型中配置或登录模型提供商凭据。',
      }
    }
    throw new AapError('not_found', `Unknown authentication method '${params.method_id}'`)
  }

  async inspectContext(params: InspectContextRequest, ctx: CallOptions): Promise<InspectContextResponse> {
    this.assertAgent(params.agent)
    const cwd = params.cwd ? resolve(params.cwd) : undefined
    const [catalog, presetChoices, defaultPreset, hostCommands] = await Promise.all([
      this.host.catalog(),
      this.host.presetChoices(),
      this.host.initialPreset(),
      this.host.commands(undefined, cwd ?? process.cwd()),
    ])
    const permissionChoices = this.host.permissionChoices()
    const defaultPermission = this.host.defaultPermission() ?? permissionChoices[0]?.id

    const baseState: AapSelectionState = {
      catalog,
      model: this.host.defaultModel() ?? catalog?.default,
      ...(permissionChoices.length && defaultPermission
        ? { permission: { choices: permissionChoices, current: defaultPermission } }
        : {}),
      ...(presetChoices.length && defaultPreset
        ? { preset: { choices: presetChoices, current: defaultPreset, locked: false } }
        : {}),
      ...(this.host.agentTeams() ? { team: { active: false } } : {}),
    }

    const resolved = resolveDraftState(baseState, params.draft_selections)
    const modelAcceptsImage = await this.modelAcceptsImage(resolved.model ?? catalog?.default, ctx.signal)
    const capabilities = buildSessionCapabilities({
      status: 'idle',
      canRename: this.host.canRename,
      hasAttachments: this.hasImageAttachments(),
      modelAcceptsImage,
      hasFileUpload: Boolean(this.host.ctx.get('fileUploads')),
    })

    return {
      agent: this.agentRef(),
      ...(cwd ? { cwd } : {}),
      capabilities,
      selections: buildSelections(resolved),
      commands: buildCommands(hostCommands),
    }
  }

  // ── Sessions lifecycle & list ───────────────────────────────────────────

  async getSessions(
    params: { agent?: string, cwd?: string, cursor?: string, limit?: number },
    ctx: CallOptions,
  ): Promise<{ sessions: Session[], next_cursor?: string }> {
    if (params.agent && params.agent !== DSH_AGENT_ID) return { sessions: [] }
    const filterCwd = params.cwd ? await canonicalPath(params.cwd) : undefined
    const offset = params.cursor ? Number.parseInt(params.cursor, 10) : 0
    if (params.cursor && (!Number.isInteger(offset) || offset < 0)) {
      throw new AapError('invalid_argument', `Invalid cursor '${params.cursor}'`)
    }
    const limit = params.limit ?? 50
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new AapError('invalid_argument', `limit must be a positive integer`)
    }

    await this.syncSessionListFromDsh(ctx.signal)
    const all = this.engine.listSessions({ agent: DSH_AGENT_ID })
    const filtered: Session[] = []
    for (const session of all) {
      if (filterCwd) {
        if (!session.cwd) continue
        if (await canonicalPath(session.cwd) !== filterCwd) continue
      }
      filtered.push(session)
    }

    const slice = filtered.slice(offset, offset + limit)
    const nextCursor = offset + limit < filtered.length ? String(offset + limit) : undefined
    return {
      sessions: slice,
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
    }
  }

  watchSessions(params: { agent?: string, cwd?: string }, ctx: CallOptions): AsyncIterable<SessionsWatchEvent> {
    this.ensureControlLoop()
    const self = this
    return this.trackWatcher({
      async *[Symbol.asyncIterator](): AsyncGenerator<SessionsWatchEvent> {
        if (params.agent && params.agent !== DSH_AGENT_ID) {
          yield { type: 'sessions_snapshot', sessions: [] }
          return
        }
        await self.syncSessionListFromDsh(ctx.signal)
        const filterCwd = params.cwd ? await canonicalPath(params.cwd) : undefined
        for await (const event of self.engine.watchSessions({ agent: DSH_AGENT_ID }, ctx.signal)) {
          if (!filterCwd) {
            yield event
            continue
          }
          if (event.type === 'sessions_snapshot') {
            const matched: Session[] = []
            for (const s of event.sessions) {
              if (s.cwd && await canonicalPath(s.cwd) === filterCwd) matched.push(s)
            }
            yield { type: 'sessions_snapshot', sessions: matched }
          } else if (event.type === 'session_upsert') {
            if (event.session.cwd && await canonicalPath(event.session.cwd) === filterCwd) {
              yield event
            }
          } else {
            yield event
          }
        }
      },
    })
  }

  async getSession(params: { session_id: ID }, ctx: CallOptions): Promise<{ session: Session }> {
    await this.ensureSessionRegistered(params.session_id, ctx.signal)
    return { session: this.engine.getSession(params.session_id) }
  }

  async createSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    this.assertAgent(params.agent)
    const requestId = params.client_request_id
    if (requestId) {
      const existing = this.createDedup.get(requestId)
      if (existing) return existing
    }
    const task = this.doCreateSession(params, ctx)
    if (requestId) {
      this.createDedup.set(requestId, task)
      task.catch(() => {
        if (this.createDedup.get(requestId) === task) this.createDedup.delete(requestId)
      })
    }
    return task
  }

  async renameSession(params: { session_id: ID, title: string }, ctx: CallOptions): Promise<{ session: Session }> {
    const title = params.title.trim()
    if (!title) throw new AapError('invalid_argument', 'Session title must not be empty')
    if (!this.host.canRename) {
      throw new AapError('unsupported_capability', 'DSH session title service is unavailable')
    }
    await this.ensureSessionRegistered(params.session_id, ctx.signal)
    const accepted = await this.host.rename(params.session_id, title)
    const updated = this.engine.updateSession(params.session_id, current => ({
      ...current,
      title: accepted,
      updated_at: new Date().toISOString(),
    }))
    return { session: updated }
  }

  async deleteSession(params: { session_id: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    await this.ensureSessionRegistered(params.session_id, ctx.signal)
    const live = this.host.live(params.session_id)
    if (live?.status === 'running') {
      throw new AapError('busy', 'Cannot delete a session while a turn is running', { retryable: true })
    }
    if (!this.host.workspaces.archivedSessionIds.includes(params.session_id as SessionId)) {
      try {
        await this.host.workspaces.archiveSession(params.session_id as SessionId)
      } catch (error) {
        const message = String(record(error).message ?? error)
        if (message.includes('running')) {
          throw new AapError('busy', message, { retryable: true })
        }
        throw new AapError('internal', `Failed to archive DSH session: ${message}`)
      }
    }
    this.removeSession(params.session_id)
    return { ok: true }
  }

  async forkSession(
    params: { session_id: ID, upto_turn_id?: ID, title?: string },
    ctx: CallOptions,
  ): Promise<{ session: Session }> {
    const track = await this.ensureTrackReady(params.session_id, ctx.signal)
    let atSeq: number | undefined
    if (params.upto_turn_id) {
      atSeq = track.getTurnEndSeq(params.upto_turn_id)
      if (atSeq === undefined) {
        // Attempt loading older history if the turn hasn't been hydrated yet.
        await track.ensureHistoryBefore(undefined, 1000)
        atSeq = track.getTurnEndSeq(params.upto_turn_id)
      }
      if (atSeq === undefined) {
        throw new AapError('not_found', `Turn '${params.upto_turn_id}' not found or not yet completed`)
      }
    }
    let forkedId: string
    try {
      const forked = await this.host.controller.fork({
        sessionId: params.session_id as SessionId,
        ...(atSeq !== undefined ? { atSeq } : {}),
      })
      forkedId = forked.sessionId
    } catch (error) {
      const code = record(error).code
      if (code === 'session/not-found' || code === 'gateway/not-found') {
        throw new AapError('not_found', `Session '${params.session_id}' not found`)
      }
      throw new AapError('internal', `Failed to fork DSH session: ${String(record(error).message ?? error)}`)
    }

    if (params.title?.trim() && this.host.canRename) {
      await this.host.rename(forkedId, params.title.trim()).catch(() => undefined)
    }

    await this.ensureTrackReady(forkedId, ctx.signal)
    const updated = this.engine.updateSession(forkedId, current => ({
      ...current,
      forked_from: {
        session_id: params.session_id,
        ...(params.upto_turn_id ? { turn_id: params.upto_turn_id } : {}),
      },
    }))
    return { session: updated }
  }

  async rewindSession(
    _params: { session_id: ID, after_turn_id: ID | null, mode?: 'conversation' | 'files' | 'both' },
    _ctx: CallOptions,
  ): Promise<{ epoch: string }> {
    throw new AapError('unsupported_capability', 'DSH does not support session rewind')
  }

  async runSessionAction(
    params: { session_id: ID, action_id: string, input?: string },
    ctx: CallOptions,
  ): Promise<RunSessionActionResponse> {
    await this.ensureSessionRegistered(params.session_id, ctx.signal)
    throw new AapError('not_found', `Unknown session action '${params.action_id}'`)
  }

  // ── Snapshot, Timeline & Live Watch ─────────────────────────────────────

  async getSnapshot(params: { session_id: ID, max_turns?: number }, ctx: CallOptions): Promise<Snapshot> {
    const maxTurns = params.max_turns ?? DEFAULT_MAX_TURNS
    if (!Number.isInteger(maxTurns) || maxTurns <= 0) {
      throw new AapError('invalid_argument', 'max_turns must be a positive integer')
    }
    const track = await this.ensureTrackReady(params.session_id, ctx.signal, maxTurns)
    if (this.engine.getTurns(params.session_id).length < maxTurns && track.hasMoreHistory) {
      await track.ensureHistoryBefore(undefined, maxTurns)
    }
    const snap = this.engine.getSnapshot(params.session_id, maxTurns)
    return {
      ...snap,
      has_more: snap.has_more || track.hasMoreHistory,
    }
  }

  async getTimeline(
    params: { session_id: ID, slot_id?: ID, epoch?: string, before_turn_seq?: number, max_turns: number },
    ctx: CallOptions,
  ): Promise<TimelineSlice> {
    if (!Number.isInteger(params.max_turns) || params.max_turns <= 0) {
      throw new AapError('invalid_argument', 'max_turns must be a positive integer')
    }
    const track = await this.ensureTrackReady(params.session_id, ctx.signal)
    if (params.slot_id) {
      const subTrack = await this.ensureSubagentTrackReady(params.session_id, params.slot_id, params.max_turns)
      if (subTrack) {
        const currentSlice = this.engine.getTimeline({
          session_id: params.session_id,
          slot_id: params.slot_id,
          ...(params.epoch !== undefined ? { epoch: params.epoch } : {}),
          max_turns: 1,
        })
        void currentSlice
        await subTrack.ensureHistoryBefore(params.before_turn_seq, params.max_turns)
        const slice = this.engine.getTimeline(params)
        return {
          ...slice,
          has_more: slice.has_more || subTrack.hasMoreHistory,
        }
      }
      return this.engine.getTimeline(params)
    }
    const currentEpoch = this.engine.getEpoch(params.session_id)
    if (params.epoch !== undefined && params.epoch !== currentEpoch) {
      throw new AapError('epoch_mismatch', `Expected epoch '${currentEpoch}', got '${params.epoch}'`)
    }
    await track.ensureHistoryBefore(params.before_turn_seq, params.max_turns)
    const slice = this.engine.getTimeline(params)
    return {
      ...slice,
      has_more: slice.has_more || track.hasMoreHistory,
    }
  }

  watchSession(params: { session_id: ID, max_turns?: number }, ctx: CallOptions): AsyncIterable<WatchEvent> {
    const self = this
    const maxTurns = params.max_turns ?? DEFAULT_MAX_TURNS
    return this.trackWatcher({
      async *[Symbol.asyncIterator](): AsyncGenerator<WatchEvent> {
        const track = await self.ensureTrackReady(params.session_id, ctx.signal, maxTurns)
        if (self.engine.getTurns(params.session_id).length < maxTurns && track.hasMoreHistory) {
          await track.ensureHistoryBefore(undefined, maxTurns)
        }
        // Per AAP Invariant #7, aborting watchSession only releases the observer and never cancels the running DSH turn.
        for await (const event of self.engine.watchSession(params.session_id, maxTurns, ctx.signal)) {
          if (event.type === 'snapshot') {
            yield {
              type: 'snapshot',
              snapshot: {
                ...event.snapshot,
                has_more: event.snapshot.has_more || track.hasMoreHistory,
              },
            }
          } else {
            yield event
          }
        }
      },
    })
  }

  // ── Turn Input, Controls, Selections, Commands, Interactions ────────────

  async send(
    params: {
      session_id: ID
      slot_id?: ID
      client_msg_id: string
      parts: ContentPart[]
      command?: CommandInvocation
      delivery?: 'auto' | 'steer' | 'queue'
    },
    ctx: CallOptions,
  ): Promise<SendResult> {
    if (!params.client_msg_id) {
      throw new AapError('invalid_argument', 'client_msg_id is required')
    }
    const delivery = params.delivery ?? 'auto'
    if (delivery !== 'auto' && delivery !== 'steer' && delivery !== 'queue') {
      throw new AapError('invalid_argument', `Invalid delivery mode '${String(delivery)}'`)
    }
    if (params.slot_id) {
      return this.sendToSlot({ ...params, slot_id: params.slot_id, delivery }, ctx)
    }

    const track = await this.ensureTrackReady(params.session_id, ctx.signal)
    const inflightKey = `${params.session_id}\0${params.client_msg_id}`
    const existingInFlight = this.sendInFlight.get(inflightKey)
    if (existingInFlight) return existingInFlight

    const task = this.engine.deduplicateSend(params.session_id, params.client_msg_id, async () => {
      const catalog = await this.host.catalog()
      const currentModel = await this.currentSessionModel(params.session_id, catalog)
      const signal = callSignal(ctx.signal)
      const content = await convertPartsToDsh(params.parts, params.command, {
        host: this.host,
        sessionId: params.session_id,
        model: currentModel,
        signal,
      })

      const live = this.host.live(params.session_id)
      const sessionStatus = this.engine.getSession(params.session_id).status
      const running = live?.status === 'running' || sessionStatus === 'running' || sessionStatus === 'waiting_interaction'
      if (delivery === 'steer' && !running) {
        throw new AapError('unsupported_capability', 'Cannot steer when no turn is running')
      }

      const mode: 'queue' | 'steer' = delivery === 'steer' ? 'steer' : 'queue'
      if (params.command && running && mode === 'queue') {
        track.projector.rememberPendingCommand(params.client_msg_id, params.command)
      }

      try {
        await this.host.controller.prompt({
          requestId: params.client_msg_id as never,
          sessionId: params.session_id as SessionId,
          mode,
          content,
        }, signal)
      } catch (error) {
        throw mapDshPromptError(error)
      }

      if (mode === 'steer') {
        const { turnId, itemId } = track.recordOptimisticUserMessage(
          params.client_msg_id,
          params.parts,
          params.command,
          true,
        )
        return { outcome: 'steered', turn_id: turnId, item_id: itemId }
      }

      if (running) {
        const queueId = this.findDshQueueId(params.session_id, params.client_msg_id)
        if (queueId) {
          return { outcome: 'queued', queue_id: queueId }
        }
        // If the previous turn finished right during prompt admission, DSH immediately started a new turn.
      }

      const { turnId, itemId } = track.recordOptimisticUserMessage(
        params.client_msg_id,
        params.parts,
        params.command,
        false,
      )
      this.engine.setSessionStatus(params.session_id, 'running')
      await this.refreshSessionMeta(params.session_id)
      return { outcome: 'started', turn_id: turnId, item_id: itemId }
    })

    this.sendInFlight.set(inflightKey, task)
    try {
      return await task
    } finally {
      if (this.sendInFlight.get(inflightKey) === task) {
        this.sendInFlight.delete(inflightKey)
      }
    }
  }

  async cancelQueued(params: { session_id: ID, queue_id: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    await this.ensureTrackReady(params.session_id, ctx.signal)
    try {
      await this.host.controller.updateQueue({
        sessionId: params.session_id as SessionId,
        itemId: params.queue_id as never,
        action: { kind: 'remove' },
      })
    } catch (error) {
      throw mapDshQueueError(error, params.queue_id)
    }
    return { ok: true }
  }

  async promoteQueued(
    params: { session_id: ID, queue_id: ID, mode: 'steer' | 'interrupt_and_send' },
    ctx: CallOptions,
  ): Promise<SendResult> {
    if (params.mode !== 'steer' && params.mode !== 'interrupt_and_send') {
      throw new AapError('invalid_argument', `Invalid promote mode '${String(params.mode)}'`)
    }
    const track = await this.ensureTrackReady(params.session_id, ctx.signal)
    const queued = this.findQueuedMessage(params.session_id, params.queue_id)
    if (!queued) {
      throw new AapError('not_found', `Queued message '${params.queue_id}' not found`)
    }

    if (params.mode === 'steer') {
      try {
        await this.host.controller.updateQueue({
          sessionId: params.session_id as SessionId,
          itemId: params.queue_id as never,
          action: { kind: 'steer' },
        })
      } catch (error) {
        throw mapDshQueueError(error, params.queue_id)
      }
      const cmsg = queued.client_msg_id ?? queued.id
      const { turnId, itemId } = track.recordOptimisticUserMessage(cmsg, queued.parts, queued.command, true)
      return { outcome: 'steered', turn_id: turnId, item_id: itemId }
    }

    try {
      await this.host.controller.updateQueue({
        sessionId: params.session_id as SessionId,
        itemId: params.queue_id as never,
        action: { kind: 'remove' },
      })
    } catch (error) {
      throw mapDshQueueError(error, params.queue_id)
    }
    try {
      await this.host.controller.cancel({ sessionId: params.session_id as SessionId })
    } catch { /* session may already be idle */ }
    await this.host.idle(params.session_id, 5_000)
    const promotedClientMsgId = `${queued.client_msg_id ?? queued.id}:promoted:${randomUUID().slice(0, 8)}`
    return this.send({
      session_id: params.session_id,
      client_msg_id: promotedClientMsgId,
      parts: queued.parts,
      ...(queued.command ? { command: queued.command } : {}),
      delivery: 'auto',
    }, ctx)
  }

  async interrupt(params: { session_id: ID, slot_id?: ID }, ctx: CallOptions): Promise<{ ok: true }> {
    await this.ensureTrackReady(params.session_id, ctx.signal)
    if (params.slot_id) {
      const meta = this.subagentSlots.get(params.slot_id)
      if (!meta || meta.parentSessionId !== params.session_id) {
        if (params.slot_id === TODO_SLOT_ID || params.slot_id === PLAN_SLOT_ID) {
          throw new AapError('unsupported_capability', `Slot '${params.slot_id}' does not support interrupt`)
        }
        throw new AapError('not_found', `Slot '${params.slot_id}' not found in session '${params.session_id}'`)
      }
      const subagents = this.host.ctx.get('subagents')
      if (!subagents) {
        throw new AapError('unsupported_capability', 'DSH subagent runtime is unavailable')
      }
      try {
        subagents.interruptByUser(params.slot_id as SessionId)
      } catch (error) {
        throw new AapError('internal', hostMessage(error))
      }
      return { ok: true }
    }
    try {
      await this.host.controller.cancel({ sessionId: params.session_id as SessionId })
    } catch (error) {
      const code = record(error).code
      if (code === 'session/not-found') return { ok: true }
      throw new AapError('internal', hostMessage(error))
    }
    return { ok: true }
  }

  async setSelections(
    params: { session_id: ID, values: Record<string, SelectionValue> },
    ctx: CallOptions,
  ): Promise<{ selections: Selection[] }> {
    await this.ensureTrackReady(params.session_id, ctx.signal)
    for (const key of Object.keys(params.values)) {
      if (!KNOWN_SELECTION_IDS.has(key)) {
        throw new AapError('invalid_argument', `Unknown selection '${key}'`)
      }
    }
    const agent = await this.host.agent(params.session_id)
    const catalog = await this.host.catalog()
    let currentModel: ModelSelection | undefined = await this.currentSessionModel(params.session_id, catalog)

    if (OPTION.preset in params.values) {
      const raw = params.values[OPTION.preset]
      const presets = this.host.ctx.get('agentPresets')
      if (typeof raw !== 'string' || !presets) {
        throw new AapError('invalid_argument', 'Agent preset selection is unavailable or invalid')
      }
      const hasTurns = this.engine.getTurns(params.session_id).length > 0
      if (hasTurns) {
        throw new AapError('invalid_argument', 'Agent 模式只能在发送第一条消息前选择。')
      }
      try {
        await presets.select(agent, raw)
      } catch (error) {
        const code = record(error).code
        if (code === 'agent-preset/locked') {
          throw new AapError('invalid_argument', 'Agent 模式只能在发送第一条消息前选择。')
        }
        throw new AapError('invalid_argument', hostMessage(error))
      }
    }

    if (OPTION.model in params.values) {
      const raw = params.values[OPTION.model]
      const found = typeof raw === 'string' ? findModel(catalog, raw) : undefined
      if (!found) throw new AapError('invalid_argument', 'Unknown model selection')
      const effort = carriedEffort(found.entry, currentModel?.reasoningEffort, found.provider)
      currentModel = { provider: found.provider, model: found.entry.id, ...(effort ? { reasoningEffort: effort } : {}) }
      try {
        await this.host.controller.selectModel({ sessionId: params.session_id as SessionId, ...currentModel })
      } catch (error) {
        throw new AapError('invalid_argument', hostMessage(error))
      }
    }

    if (OPTION.effort in params.values) {
      const raw = params.values[OPTION.effort]
      const efforts = catalogEntry(catalog, currentModel)?.reasoning?.efforts ?? []
      if (!currentModel || typeof raw !== 'string' || (raw !== DEFAULT_EFFORT && !efforts.some(e => e.id === raw))) {
        throw new AapError('invalid_argument', 'Unsupported reasoning effort for current model')
      }
      currentModel = {
        provider: currentModel.provider,
        model: currentModel.model,
        ...(raw === DEFAULT_EFFORT ? {} : { reasoningEffort: raw }),
      }
      try {
        await this.host.controller.selectModel({ sessionId: params.session_id as SessionId, ...currentModel })
      } catch (error) {
        throw new AapError('invalid_argument', hostMessage(error))
      }
    }

    if (OPTION.permission in params.values) {
      const raw = params.values[OPTION.permission]
      const permissions = this.host.ctx.get('permissionPresets')
      if (typeof raw !== 'string' || !permissions || !this.host.permissionChoices().some(c => c.id === raw)) {
        throw new AapError('invalid_argument', 'Unknown permission preset')
      }
      if (this.host.currentPermission(agent) !== raw) {
        const commands = this.host.ctx.get('commands')
        if (commands?.find(agent, 'permission')) {
          const execution = await commands.execute(agent, `/permission ${raw}`, [], callSignal(ctx.signal))
          if (execution?.result.kind !== 'success') {
            throw new AapError('internal', execution?.result.text ?? 'Failed to apply permission preset')
          }
        } else {
          permissions.set(agent.session, raw)
        }
      }
    }

    if (OPTION.plan in params.values) {
      const active = switchValue(params.values[OPTION.plan])
      const plan = this.host.planMode(agent)
      if (active === undefined || !plan) {
        throw new AapError('invalid_argument', 'Plan mode is unavailable or invalid value')
      }
      plan.set(agent, active)
      await this.host.ctx.get('sessions')?.flush(agent.session)
    }

    if (OPTION.team in params.values) {
      const active = switchValue(params.values[OPTION.team])
      const team = this.host.agentTeams()
      if (active === undefined || !team) {
        throw new AapError('invalid_argument', 'Agent team mode is unavailable or invalid value')
      }
      await team.setEnabled(agent, active, ctx.signal)
    }

    await this.refreshSessionMeta(params.session_id)
    return { selections: this.engine.getSession(params.session_id).selections }
  }

  async runCommand(
    params: { session_id: ID, command_id: string, args?: string },
    ctx: CallOptions,
  ): Promise<{ notice?: string }> {
    await this.ensureTrackReady(params.session_id, ctx.signal)
    const agent = await this.host.agent(params.session_id)
    const registry = this.host.ctx.get('commands')
    const found = registry?.find(agent, params.command_id)
    if (!found) {
      const session = this.engine.getSession(params.session_id)
      const turnCmd = session.commands.find(c => (c.id === params.command_id || c.name === params.command_id) && c.execution === 'turn')
      if (turnCmd) {
        throw new AapError(
          'invalid_argument',
          `Command '${params.command_id}' has execution='turn' and must be sent via sessions.send`,
        )
      }
      throw new AapError('not_found', `Command '${params.command_id}' not found`)
    }
    const line = params.args?.trim() ? `/${found.name} ${params.args.trim()}` : `/${found.name}`
    const signal = callSignal(ctx.signal)
    let execution: Awaited<ReturnType<NonNullable<typeof registry>['execute']>>
    try {
      execution = await registry!.execute(agent, line, [], signal)
    } catch (error) {
      if (signal.aborted) throw new AapError('cancelled', 'Command cancelled')
      throw new AapError('internal', hostMessage(error))
    }
    if (signal.aborted) {
      throw new AapError('cancelled', execution?.result.text ?? 'Command cancelled')
    }
    if (execution?.result.kind === 'error') {
      throw new AapError('invalid_argument', execution.result.text)
    }
    const notice = execution?.result.kind === 'success' ? execution.result.text : undefined
    return notice ? { notice } : {}
  }

  async interact(
    params: { session_id: ID, interaction_id: ID, action_id: string, input?: unknown },
    ctx: CallOptions,
  ): Promise<{ resolved: boolean }> {
    await this.ensureTrackReady(params.session_id, ctx.signal)
    const entry = this.pendingInteractions.get(params.interaction_id)
    if (!entry || entry.sessionId !== params.session_id) {
      // Delegate to engine.closeInteraction so previously closed IDs reliably throw `interaction_closed`
      // and unknown IDs throw `not_found`.
      this.engine.closeInteraction(params.session_id, params.interaction_id)
      return { resolved: true }
    }

    // Validate and convert input before closing, so invalid inputs leave the interaction open.
    const outcome = entry.resolve(params.action_id, params.input)

    // Atomically close in the engine first (synchronous): first responder wins; concurrent
    // callers immediately receive `interaction_closed` (Invariant #3).
    this.engine.closeInteraction(params.session_id, params.interaction_id)
    this.pendingInteractions.delete(params.interaction_id)

    const settled = await entry.event.settle(outcome)
    void this.refreshSessionMeta(params.session_id)
    if (!settled) {
      throw new AapError('interaction_closed', `Interaction '${params.interaction_id}' was already settled elsewhere`)
    }
    return { resolved: true }
  }

  // ── Slots (Subagent timeline, Todo checklist, Plan document) ───────────

  async getSlot(params: { session_id: ID, slot_id: ID, max_turns?: number }, ctx: CallOptions): Promise<SlotSnapshot> {
    const maxTurns = params.max_turns ?? DEFAULT_MAX_TURNS
    if (!Number.isInteger(maxTurns) || maxTurns <= 0) {
      throw new AapError('invalid_argument', 'max_turns must be a positive integer')
    }
    await this.ensureTrackReady(params.session_id, ctx.signal)
    const subTrack = await this.ensureSubagentTrackReady(params.session_id, params.slot_id, maxTurns)
    if (subTrack && this.engine.getTurns(params.session_id, params.slot_id).length < maxTurns && subTrack.hasMoreHistory) {
      await subTrack.ensureHistoryBefore(undefined, maxTurns)
    }
    const snap = this.engine.getSlotSnapshot(params.session_id, params.slot_id, maxTurns)
    if (snap.kind === 'timeline' && subTrack) {
      return { ...snap, has_more: snap.has_more || subTrack.hasMoreHistory }
    }
    return snap
  }

  watchSlot(params: { session_id: ID, slot_id: ID, max_turns?: number }, ctx: CallOptions): AsyncIterable<SlotWatchEvent> {
    const self = this
    const maxTurns = params.max_turns ?? DEFAULT_MAX_TURNS
    return this.trackWatcher({
      async *[Symbol.asyncIterator](): AsyncGenerator<SlotWatchEvent> {
        await self.ensureTrackReady(params.session_id, ctx.signal)
        const subTrack = await self.ensureSubagentTrackReady(params.session_id, params.slot_id, maxTurns)
        if (subTrack && self.engine.getTurns(params.session_id, params.slot_id).length < maxTurns && subTrack.hasMoreHistory) {
          await subTrack.ensureHistoryBefore(undefined, maxTurns)
        }
        for await (const ev of self.engine.watchSlot(params.session_id, params.slot_id, maxTurns, ctx.signal)) {
          if (ev.type === 'slot_snapshot' && ev.snapshot.kind === 'timeline' && subTrack) {
            yield {
              type: 'slot_snapshot',
              snapshot: {
                ...ev.snapshot,
                has_more: ev.snapshot.has_more || subTrack.hasMoreHistory,
              },
            }
          } else {
            yield ev
          }
        }
      },
    })
  }

  // ── Internals ───────────────────────────────────────────────────────────

  private assertAgent(agent: string | undefined): void {
    if (agent !== undefined && agent !== DSH_AGENT_ID) {
      throw new AapError('not_found', `Agent '${agent}' not found`)
    }
  }

  private agentRef() {
    return {
      id: DSH_AGENT_ID,
      title: DSH_AGENT_TITLE,
      ...(this.options.runtimeVersion ? { version: this.options.runtimeVersion } : {}),
    }
  }

  private syncAgentDescriptor(hasModel = true): void {
    const descriptor: AgentDescriptor = {
      id: DSH_AGENT_ID,
      title: DSH_AGENT_TITLE,
      ...(this.options.runtimeVersion ? { version: this.options.runtimeVersion } : {}),
      protocol_version: AAP_PROTOCOL_VERSION,
      status: hasModel ? 'ready' : 'unauthenticated',
      auth: {
        status: hasModel ? 'authenticated' : 'unauthenticated',
        methods: hasModel ? [] : [{
          id: 'dsh-settings',
          kind: 'external_cli',
          label: '在 DeepSeek Harness 中配置模型凭据',
          command_hint: '打开 DeepSeek Harness → 设置 → 模型 配置提供商凭据',
        }],
      },
      capabilities: buildAgentCapabilities(hasModel),
      ext: {
        ...(this.options.bridgeVersion ? { 'dsh/bridge_version': this.options.bridgeVersion } : {}),
        'dsh/interactions_approvals': this.hub.available.approvals,
        'dsh/interactions_questions': this.hub.available.questions,
      },
    }
    this.engine.upsertAgent(descriptor)
  }

  private async refreshAgentDescriptor(): Promise<void> {
    const catalog = await this.host.catalog()
    const hasModel = Boolean(this.host.defaultModel() || catalog?.groups.some(g => g.models.length > 0))
    this.syncAgentDescriptor(hasModel)
  }

  private hasImageAttachments(): boolean {
    const types = this.host.ctx.get('attachments')?.imageLimits?.mediaTypes ?? []
    return types.length > 0
  }

  private async modelAcceptsImage(route: { provider: string, model: string } | undefined, signal?: AbortSignal): Promise<boolean> {
    if (!route || !this.hasImageAttachments()) return false
    const info = await this.host.imageInput(route, signal ?? AbortSignal.timeout(5_000))
    return info?.accepted === true
  }

  private async doCreateSession(params: CreateSessionRequest, ctx: CallOptions): Promise<CreateSessionResponse> {
    const cwd = params.cwd ? resolve(params.cwd) : process.cwd()
    if (!isAbsolute(cwd)) {
      throw new AapError('invalid_argument', 'cwd must be an absolute path')
    }
    const workspace = await this.host.workspaces.create(cwd)
    const presetDraft = typeof params.selections?.[OPTION.preset] === 'string'
      ? params.selections[OPTION.preset] as string
      : undefined
    const preset = presetDraft ?? await this.host.initialPreset()
    const created = await this.host.controller.create({
      workspaceId: workspace.id,
      ...(preset ? { agentPreset: preset } : {}),
    })
    const sessionId = created.sessionId

    if (params.title?.trim() && this.host.canRename) {
      await this.host.rename(sessionId, params.title.trim()).catch(() => undefined)
    }

    await this.ensureTrackReady(sessionId, ctx.signal)

    if (params.selections) {
      const rest: Record<string, SelectionValue> = {}
      for (const [k, v] of Object.entries(params.selections)) {
        if (k !== OPTION.preset) rest[k] = v
      }
      if (Object.keys(rest).length > 0) {
        await this.setSelections({ session_id: sessionId, values: rest }, ctx)
      }
    }

    let sendResult: SendResult | undefined
    if (params.initial_send) {
      sendResult = await this.send({
        session_id: sessionId,
        client_msg_id: params.initial_send.client_msg_id,
        parts: params.initial_send.parts,
        ...(params.initial_send.command ? { command: params.initial_send.command } : {}),
        delivery: 'auto',
      }, ctx)
    }

    return {
      session: this.engine.getSession(sessionId),
      ...(sendResult ? { send_result: sendResult } : {}),
    }
  }

  private async syncSessionListFromDsh(signal?: AbortSignal): Promise<void> {
    const [{ items }, catalog] = await Promise.all([
      this.host.controller.list({}, callSignal(signal)),
      this.host.catalog(),
    ])
    const archived = this.host.workspaces.archivedSessionIds
    const liveIds = new Set<string>()
    for (const item of items) {
      if (!listableSession(item, archived)) continue
      liveIds.add(item.sessionId)
      await this.upsertSessionFromSummary(item, catalog, signal)
    }
    for (const existing of this.engine.listSessions({ agent: DSH_AGENT_ID })) {
      if (!liveIds.has(existing.id) && archived.includes(existing.id as SessionId)) {
        this.removeSession(existing.id)
      }
    }
  }

  private async upsertSessionFromSummary(
    summary: SessionSummary,
    catalog: ModelCatalog | undefined,
    signal?: AbortSignal,
  ): Promise<Session> {
    const id = summary.sessionId
    const now = isoInstant(summary.updatedAt)
    const hints = record(summary.projections)
    const title = typeof hints.title === 'string' && hints.title ? hints.title : '新对话'
    const status: Session['status'] = summary.running ? 'running' : 'idle'

    if (this.engine.hasSession(id)) {
      return this.engine.updateSession(id, current => ({
        ...current,
        title: title !== '新对话' ? title : current.title,
        ...(summary.cwd ? { cwd: summary.cwd } : {}),
        status: current.pending_interaction_count && current.pending_interaction_count > 0 ? 'waiting_interaction' : status,
        updated_at: now,
      }))
    }

    const model = this.host.defaultModel() ?? catalog?.default
    const modelAcceptsImage = await this.modelAcceptsImage(model, signal)
    const permissionChoices = this.host.permissionChoices()
    const defaultPermission = this.host.defaultPermission() ?? permissionChoices[0]?.id
    const selections = buildSelections({
      catalog,
      model,
      ...(permissionChoices.length && defaultPermission
        ? { permission: { choices: permissionChoices, current: defaultPermission } }
        : {}),
    })

    const session: Session = {
      id,
      agent: this.agentRef(),
      native_session_id: id,
      title,
      ...(summary.cwd ? { cwd: summary.cwd } : {}),
      status,
      turn_count: 0,
      pending_interaction_count: 0,
      created_at: now,
      updated_at: now,
      capabilities: buildSessionCapabilities({
        status,
        canRename: this.host.canRename,
        hasAttachments: this.hasImageAttachments(),
        modelAcceptsImage,
        hasFileUpload: Boolean(this.host.ctx.get('fileUploads')),
      }),
      selections,
      commands: [],
      actions: [],
    }
    return this.engine.registerSession(session, { epoch: 'epoch_1', load: { state: 'loading' } })
  }

  private async ensureSessionRegistered(sessionId: string, signal?: AbortSignal): Promise<void> {
    if (this.engine.hasSession(sessionId)) return
    const { items } = await this.host.controller.list({}, callSignal(signal))
    const archived = this.host.workspaces.archivedSessionIds
    const found = items.find(item => item.sessionId === sessionId && listableSession(item, archived))
    if (!found) throw new AapError('not_found', `Session '${sessionId}' not found`)
    const catalog = await this.host.catalog()
    await this.upsertSessionFromSummary(found, catalog, signal)
  }

  private async ensureTrackReady(sessionId: string, signal?: AbortSignal, minTurns?: number): Promise<DshSessionTrack> {
    if (!this.engine.hasSession(sessionId)) {
      // Allow opening a freshly created session even if it is still marked blank in DSH's list.
      const { items } = await this.host.controller.list({}, callSignal(signal))
      const archived = this.host.workspaces.archivedSessionIds
      const found = items.find(item => item.sessionId === sessionId && item.origin !== 'subagent' && !archived.includes(item.sessionId))
      if (!found) {
        throw new AapError('not_found', `Session '${sessionId}' not found`)
      }
      const catalog = await this.host.catalog()
      await this.upsertSessionFromSummary(found, catalog, signal)
    }

    let track = this.tracks.get(sessionId)
    if (!track) {
      track = new DshSessionTrack(sessionId, this.host, this.engine, this.log, {
        refreshSessionMeta: id => this.refreshSessionMeta(id),
        onTodosUpdated: (id, entries) => this.handleTodosUpdated(id, entries),
        onPlanUpdated: (id, plan) => this.handlePlanUpdated(id, plan),
        onSubagentsDiscovered: (id, entries) => this.handleSubagentsDiscovered(id, entries),
        onSessionDeleted: id => this.removeSession(id),
      })
      this.tracks.set(sessionId, track)
      this.options.onActivityChanged?.()
    }
    await track.ensureReady(minTurns)
    const hadWaiting = this.hub.redeliverIfWaiting(sessionId)
    if (hadWaiting && this.engine.getInteractions(sessionId).length === 0) {
      const deadline = Date.now() + 400
      while (Date.now() < deadline && this.engine.getInteractions(sessionId).length === 0 && this.hub.hasWaiting(sessionId)) {
        await new Promise(resolve => setTimeout(resolve, 15))
      }
    }
    await this.refreshSessionMeta(sessionId)
    return track
  }

  private async currentSessionModel(sessionId: string, catalog: ModelCatalog | undefined): Promise<ModelSelection | undefined> {
    try {
      const proj = await this.host.controller.projections(
        { sessionId: sessionId as SessionId },
        NEVER_ABORTED,
      )
      const next = record(record(proj?.values.modelSelection).next)
      if (typeof next.provider === 'string' && typeof next.model === 'string') {
        return {
          provider: next.provider,
          model: next.model,
          ...(typeof next.reasoningEffort === 'string' ? { reasoningEffort: next.reasoningEffort } : {}),
        }
      }
    } catch (error) {
      this.log.debug('agent-bridge/aap: session projections unavailable for model lookup', error)
    }
    return this.host.defaultModel() ?? catalog?.default
  }

  private async refreshSessionMeta(sessionId: string): Promise<void> {
    if (!this.engine.hasSession(sessionId)) return
    const current = this.engine.getSession(sessionId)
    const live = this.host.live(sessionId)
    const [catalog, presetChoices, hostCommands] = await Promise.all([
      this.host.catalog(),
      this.host.presetChoices(),
      this.host.commands(live, current.cwd ?? process.cwd()),
    ])
    const model = await this.currentSessionModel(sessionId, catalog)
    const permissionChoices = this.host.permissionChoices()
    const currentPermission = this.host.currentPermission(live) ?? this.host.defaultPermission() ?? permissionChoices[0]?.id
    const planService = live ? this.host.planMode(live) : undefined
    const teamService = this.host.agentTeams()
    const sessionPreset = live ? this.host.ctx.get('agentPresets')?.presetForSession(live.session) ?? undefined : undefined
    const currentPreset = sessionPreset ?? this.host.defaultPreset() ?? presetChoices[0]?.id
    const hasTurns = this.engine.getTurns(sessionId).length > 0

    const selectionState: AapSelectionState = {
      catalog,
      model,
      ...(permissionChoices.length && currentPermission
        ? { permission: { choices: permissionChoices, current: currentPermission } }
        : {}),
      ...(presetChoices.length && currentPreset
        ? { preset: { choices: presetChoices, current: currentPreset, locked: hasTurns } }
        : {}),
      ...(planService && live ? { plan: { active: planService.get(live).active } } : {}),
      ...(teamService && live ? { team: { active: teamService.isEnabled(live) } } : {}),
    }

    const modelAcceptsImage = await this.modelAcceptsImage(model)
    const capabilities = buildSessionCapabilities({
      status: current.status,
      canRename: this.host.canRename,
      hasAttachments: this.hasImageAttachments(),
      modelAcceptsImage,
      hasFileUpload: Boolean(this.host.ctx.get('fileUploads')),
    })

    this.engine.updateSession(sessionId, latest => ({
      ...latest,
      capabilities,
      selections: buildSelections(selectionState),
      commands: buildCommands(hostCommands),
    }))
  }

  private async sendToSlot(
    params: {
      session_id: ID
      slot_id: ID
      client_msg_id: string
      parts: ContentPart[]
      command?: CommandInvocation
      delivery: 'auto' | 'steer' | 'queue'
    },
    ctx: CallOptions,
  ): Promise<SendResult> {
    await this.ensureTrackReady(params.session_id, ctx.signal)
    const meta = this.subagentSlots.get(params.slot_id)
    if (!meta || meta.parentSessionId !== params.session_id) {
      if (params.slot_id === TODO_SLOT_ID || params.slot_id === PLAN_SLOT_ID) {
        throw new AapError('unsupported_capability', `Slot '${params.slot_id}' does not accept messages`)
      }
      throw new AapError('not_found', `Slot '${params.slot_id}' not found in session '${params.session_id}'`)
    }
    if (meta.mode !== 'continuable') {
      throw new AapError('unsupported_capability', `Subagent slot '${params.slot_id}' (${meta.mode}) does not accept direct messages`)
    }
    const subagents = this.host.ctx.get('subagents')
    if (!subagents) {
      throw new AapError('unsupported_capability', 'DSH subagent runtime is unavailable')
    }

    const dedupKey = `slot:${params.slot_id}:${params.client_msg_id}`
    const inflightKey = `${params.session_id}\0${dedupKey}`
    const existingInFlight = this.sendInFlight.get(inflightKey)
    if (existingInFlight) return existingInFlight

    const task = this.engine.deduplicateSend(params.session_id, dedupKey, async () => {
      const catalog = await this.host.catalog()
      const currentModel = await this.currentSessionModel(params.slot_id, catalog)
      const signal = callSignal(ctx.signal)
      const dshParts = await convertPartsToDsh(params.parts, params.command, {
        host: this.host,
        sessionId: params.slot_id,
        model: currentModel,
        signal,
      })
      const content = dshParts.filter((p): p is Exclude<typeof p, { type: 'file' }> => p.type !== 'file')
      if (content.length !== dshParts.length) {
        throw new AapError('unsupported_capability', 'DSH subagent direct prompts do not accept uploaded file receipts')
      }

      const live = this.host.live(params.slot_id)
      const running = live?.status === 'running' || meta.status === 'running' || meta.status === 'waiting_interaction'
      if (params.delivery === 'steer' && !running) {
        throw new AapError('unsupported_capability', 'Cannot steer a subagent slot when no turn is running')
      }
      const mode: 'queue' | 'steer' = params.delivery === 'steer' ? 'steer' : 'queue'

      let receipt: { messageId: string }
      try {
        receipt = await subagents.prompt({
          requestId: params.client_msg_id as never,
          childSessionId: params.slot_id as SessionId,
          delivery: mode,
          content,
        }, signal)
      } catch (error) {
        const code = record(error).code
        const msg = hostMessage(error)
        if (code === 'subagent/not-resumable' || code === 'subagent/delivery-unavailable') {
          throw new AapError('unsupported_capability', msg)
        }
        if (code === 'subagent/attachment-invalid' || code === 'gateway/bad-request') {
          throw new AapError('invalid_argument', msg)
        }
        throw new AapError('internal', msg)
      }

      if (mode === 'steer') {
        const projected = meta.track?.recordOptimisticUserMessage(params.client_msg_id, params.parts, params.command, true)
        return {
          outcome: 'steered',
          turn_id: projected?.turnId ?? meta.track?.activeTurnId() ?? 'turn:1',
          item_id: projected?.itemId ?? `user:cmsg:${params.client_msg_id}`,
        }
      }
      if (running) {
        return { outcome: 'queued', queue_id: receipt.messageId }
      }
      meta.status = 'running'
      this.upsertSubagentSlotSummary(meta)
      const projected = meta.track?.recordOptimisticUserMessage(params.client_msg_id, params.parts, params.command, false)
      return {
        outcome: 'started',
        turn_id: projected?.turnId ?? 'turn:1',
        item_id: projected?.itemId ?? `user:cmsg:${params.client_msg_id}`,
      }
    })

    this.sendInFlight.set(inflightKey, task)
    try {
      return await task
    } finally {
      if (this.sendInFlight.get(inflightKey) === task) {
        this.sendInFlight.delete(inflightKey)
      }
    }
  }

  private handleTodosUpdated(sessionId: string, entries: ChecklistEntry[]): void {
    if (!this.engine.hasSession(sessionId)) return
    if (entries.length === 0) {
      this.engine.deleteSlot(sessionId, TODO_SLOT_ID)
      return
    }
    const completed = entries.filter(e => e.status === 'completed').length
    const inProgress = entries.some(e => e.status === 'in_progress')
    const status: SlotSummary['status'] = completed === entries.length
      ? 'completed'
      : inProgress
        ? 'running'
        : 'ready'
    this.engine.upsertChecklistSlot(sessionId, {
      id: TODO_SLOT_ID,
      kind: 'checklist',
      role: 'todo',
      title: '任务清单',
      status,
      summary: `${completed}/${entries.length} 已完成`,
      updated_at: new Date().toISOString(),
    }, entries)
  }

  private handlePlanUpdated(sessionId: string, plan: PlanDocumentUpdate): void {
    if (!this.engine.hasSession(sessionId)) return
    this.engine.upsertDocumentSlot(sessionId, {
      id: PLAN_SLOT_ID,
      kind: 'document',
      role: 'plan',
      title: plan.title,
      status: plan.status,
      ...(plan.turnId ? { parent_turn_id: plan.turnId } : {}),
      ...(plan.itemId ? { parent_item_id: plan.itemId } : {}),
      updated_at: new Date().toISOString(),
    }, 'text/markdown', plan.content)
  }

  private handleSubagentsDiscovered(parentSessionId: string, entries: readonly SubagentCatalogItem[]): void {
    if (!this.engine.hasSession(parentSessionId)) return
    for (const entry of entries) {
      const live = this.host.live(entry.id)
      const existing = this.subagentSlots.get(entry.id)
      const title = entry.label ?? entry.name ?? existing?.title ?? '子代理'
      const status: SlotSummary['status'] = existing?.status
        ?? (live?.status === 'running' ? 'running' : 'completed')
      const meta: SubagentSlotMeta = existing ?? {
        parentSessionId,
        childSessionId: entry.id,
        mode: entry.mode,
        title,
        status,
      }
      meta.mode = entry.mode
      meta.title = title
      this.registerSubagentMeta(meta)
      if (live?.status === 'running') {
        this.hub.redeliverIfWaiting(entry.id)
      }
    }
  }

  private handleSubagentStart(info: SubagentRunInfo): void {
    const parentSessionId = info.parentSessionId
    if (!this.tracks.has(parentSessionId) || !this.engine.hasSession(parentSessionId)) return
    const existing = this.subagentSlots.get(info.id)
    const live = this.host.live(info.id)
    const mode: SubagentMode = existing?.mode && existing.mode !== 'unknown'
      ? existing.mode
      : info.local
        ? 'continuable'
        : 'external'
    const meta: SubagentSlotMeta = existing ?? {
      parentSessionId,
      childSessionId: info.id,
      mode,
      title: '子代理',
      status: 'running',
    }
    if (meta.mode === 'unknown' && info.local) meta.mode = 'continuable'
    meta.status = 'running'
    this.registerSubagentMeta(meta)
    if (live) this.hub.redeliverIfWaiting(info.id)
  }

  private handleSubagentEnd(info: SubagentRunEndInfo): void {
    const meta = this.subagentSlots.get(info.id)
    if (!meta || !this.engine.hasSession(meta.parentSessionId)) return
    meta.status = subagentStopReasonToStatus(info.stopReason)
    this.upsertSubagentSlotSummary(meta)
  }

  private registerSubagentMeta(meta: SubagentSlotMeta): void {
    this.subagentSlots.set(meta.childSessionId, meta)
    let set = this.sessionSubagentIds.get(meta.parentSessionId)
    if (!set) {
      set = new Set()
      this.sessionSubagentIds.set(meta.parentSessionId, set)
    }
    set.add(meta.childSessionId)
    this.upsertSubagentSlotSummary(meta)
  }

  private upsertSubagentSlotSummary(meta: SubagentSlotMeta): void {
    if (!this.engine.hasSession(meta.parentSessionId)) return
    const running = meta.status === 'running' || meta.status === 'waiting_interaction'
    const continuable = meta.mode === 'continuable'
    const summary: SlotSummary & { kind: 'timeline' } = {
      id: meta.childSessionId,
      kind: 'timeline',
      role: 'subagent',
      title: meta.title,
      status: meta.status,
      capabilities: {
        interrupt: cap(true, running, running ? undefined : 'slot_not_running'),
        send: continuable ? cap(true, !running, running ? 'turn_running' : undefined) : cap(false),
        steer: continuable ? cap(true, running, running ? undefined : 'no_active_turn') : cap(false),
      },
      updated_at: new Date().toISOString(),
      ext: {
        'dsh/subagent_mode': meta.mode,
      },
    }
    this.engine.upsertTimelineSlot(meta.parentSessionId, summary, { epoch: 'epoch_1' })
  }

  private async ensureSubagentTrackReady(
    parentSessionId: string,
    slotId: string,
    minTurns?: number,
  ): Promise<DshSubagentTrack | undefined> {
    const meta = this.subagentSlots.get(slotId)
    if (!meta || meta.parentSessionId !== parentSessionId) return undefined
    if (meta.mode === 'external') return undefined
    if (!meta.track) {
      const localMode: LocalSubagentMode = meta.mode === 'one-shot' || meta.mode === 'continuable'
        ? meta.mode
        : 'unknown'
      meta.track = new DshSubagentTrack(
        parentSessionId,
        slotId,
        localMode,
        this.host,
        this.engine,
        this.log,
        {
          onStatusChanged: (childId, nextStatus) => {
            const current = this.subagentSlots.get(childId)
            if (!current) return
            current.status = nextStatus
            this.upsertSubagentSlotSummary(current)
          },
        },
      )
    }
    await meta.track.ensureReady(minTurns)
    return meta.track
  }

  private resolveInteractionTarget(agentId: string): { sessionId: string, slotId?: string } | undefined {
    if (this.tracks.has(agentId) && this.engine.hasSession(agentId)) {
      return { sessionId: agentId }
    }
    const existingSub = this.subagentSlots.get(agentId)
    if (existingSub && this.tracks.has(existingSub.parentSessionId) && this.engine.hasSession(existingSub.parentSessionId)) {
      return { sessionId: existingSub.parentSessionId, slotId: agentId }
    }
    // Race guard: if a subagent emits an approval/question before `subagent/start` or
    // `subagent/catalog` arrives, resolve its durable parent from the live agent header.
    const live = this.host.live(agentId)
    const parentId = live?.session.header.origin === 'subagent' ? live.session.header.parentSession : undefined
    if (parentId && this.tracks.has(parentId) && this.engine.hasSession(parentId)) {
      const meta: SubagentSlotMeta = {
        parentSessionId: parentId,
        childSessionId: agentId,
        mode: 'unknown',
        title: '子代理',
        status: 'running',
      }
      this.registerSubagentMeta(meta)
      return { sessionId: parentId, slotId: agentId }
    }
    return undefined
  }

  private handleInteractionOpened(event: PendingInteractionEvent): void {
    const target = this.resolveInteractionTarget(event.agentId)
    if (!target) return
    if (this.pendingInteractions.has(event.eventId)) return
    const subMeta = target.slotId ? this.subagentSlots.get(target.slotId) : undefined
    const track = this.tracks.get(target.sessionId)
    const meta = {
      ...(target.slotId ? { slotId: target.slotId } : {}),
      turnId: subMeta?.track?.activeTurnId() ?? track?.activeTurnId(),
    }
    const mapped = event.kind === 'approval' && event.approval
      ? approvalToInteraction(event.approval, meta)
      : event.kind === 'question' && event.question
        ? questionToInteraction(event.question, meta)
        : undefined
    if (!mapped) return

    let interaction = mapped.interaction
    // Link plan-review interactions to the `plan` document slot so the plan slot status reflects waiting_interaction.
    if (!interaction.slot_id && interaction.role === 'plan_review') {
      const rawQuestions = event.question?.questions
      const firstDetail = Array.isArray(rawQuestions) ? record(rawQuestions[0]).detail : undefined
      if (typeof firstDetail === 'string' && firstDetail.trim()) {
        this.handlePlanUpdated(target.sessionId, {
          title: firstMarkdownHeading(firstDetail) ?? '执行计划',
          content: firstDetail,
          status: 'ready',
          ...(meta.turnId ? { turnId: meta.turnId } : {}),
        })
      }
      const hasPlanSlot = this.engine.getSnapshot(target.sessionId, 1).slots.some(s => s.id === PLAN_SLOT_ID)
      if (hasPlanSlot) {
        interaction = { ...interaction, slot_id: PLAN_SLOT_ID }
      }
    }

    this.pendingInteractions.set(event.eventId, {
      sessionId: target.sessionId,
      event,
      resolve: mapped.resolve,
    })
    try {
      this.engine.putInteraction(target.sessionId, interaction)
      void this.refreshSessionMeta(target.sessionId)
    } catch (error) {
      this.pendingInteractions.delete(event.eventId)
      this.log.debug('agent-bridge/aap: failed to project pending interaction', error)
    }
  }

  private handleInteractionClosed(eventId: string): void {
    const entry = this.pendingInteractions.get(eventId)
    if (!entry) return
    this.pendingInteractions.delete(eventId)
    if (!this.engine.hasSession(entry.sessionId)) return
    if (this.engine.getInteraction(entry.sessionId, eventId)) {
      try {
        this.engine.closeInteraction(entry.sessionId, eventId)
        void this.refreshSessionMeta(entry.sessionId)
      } catch (error) {
        this.log.debug('agent-bridge/aap: failed to close interaction', error)
      }
    }
  }

  private findDshQueueId(sessionId: string, clientMsgId: string): string | undefined {
    const live = this.host.live(sessionId)
    if (live) {
      for (const list of [live.inbox.nextTurn, live.inbox.nextStep]) {
        for (const msg of list) {
          const source = record(msg.source)
          if (source.rpcId === clientMsgId && typeof msg.id === 'string' && msg.id) {
            return msg.id
          }
        }
      }
    }
    return this.engine.getQueued(sessionId).find(q => q.client_msg_id === clientMsgId)?.id
  }

  private findQueuedMessage(sessionId: string, queueId: string) {
    const inEngine = this.engine.getQueued(sessionId).find(q => q.id === queueId)
    if (inEngine) return inEngine
    const live = this.host.live(sessionId)
    if (!live) return undefined
    for (const list of [live.inbox.nextTurn, live.inbox.nextStep]) {
      const msg = list.find(m => m.id === queueId)
      if (msg) {
        const source = record(msg.source)
        const cmsg = typeof source.rpcId === 'string' && source.rpcId ? source.rpcId : undefined
        return {
          id: msg.id,
          ...(cmsg ? { client_msg_id: cmsg } : {}),
          parts: msg.content
            .filter(b => b.type === 'text')
            .map(b => ({ type: 'text' as const, text: (b as { text: string }).text })),
          created_at: new Date().toISOString(),
        }
      }
    }
    return undefined
  }

  private removeSession(sessionId: string): void {
    for (const [id, entry] of this.pendingInteractions.entries()) {
      if (entry.sessionId === sessionId) this.pendingInteractions.delete(id)
    }
    const childIds = this.sessionSubagentIds.get(sessionId)
    if (childIds) {
      for (const childId of childIds) {
        this.subagentSlots.get(childId)?.track?.close()
        this.subagentSlots.delete(childId)
      }
      this.sessionSubagentIds.delete(sessionId)
    }
    const track = this.tracks.get(sessionId)
    if (track) {
      track.close()
      this.tracks.delete(sessionId)
      this.options.onActivityChanged?.()
    }
    if (this.engine.hasSession(sessionId)) {
      this.engine.deleteSession(sessionId)
    }
  }

  private ensureControlLoop(): void {
    if (this.controlStarted || this.closed) return
    this.controlStarted = true
    void (async () => {
      try {
        const stream = this.host.controller.control(this.controlAbort.signal)
        for await (const frame of stream) {
          if (this.controlAbort.signal.aborted) break
          if (frame.type === 'projection') {
            const sessionId = frame.sessionId
            if (!this.engine.hasSession(sessionId)) {
              await this.syncSessionListFromDsh(this.controlAbort.signal).catch(() => undefined)
              continue
            }
            for (const change of frame.changes) {
              if (change.key === 'title' && typeof change.val === 'string' && change.val) {
                const title = change.val
                this.engine.updateSession(sessionId, current => ({
                  ...current,
                  title,
                  updated_at: new Date().toISOString(),
                }))
              }
            }
          }
        }
      } catch (error) {
        if (!this.controlAbort.signal.aborted) {
          this.log.debug('agent-bridge/aap: session control stream ended', error)
          this.controlStarted = false
        }
      }
    })()
  }
}

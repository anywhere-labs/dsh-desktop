/** Observe official logging and event seams without changing their results or stream lifetime. */
import { recordOfficialInspector, recordOfficialPluginInventory } from './official-diagnostics.ts'
import { TurnDiagnostics, observeMcp } from './default-diagnostics.ts'
import { installDeveloperDiagnostics, type DeveloperDiagnostics } from './developer-diagnostics.ts'
import { HostHealth } from './health.ts'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { Logger, type Context, type Exporter, type Fiber, type Message } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { HOST_LOG_PREFIX, LOG_LEVELS, sanitize, type LogInput } from '../log-record.ts'
import type { DesktopPreferences } from '../desktop-contract.ts'

let preferences: Pick<DesktopPreferences, 'developerLogging' | 'logLevel'> = { developerLogging: false, logLevel: 'info' }
let loggingContext: Context | undefined
/** Developer-tier collectors, installed only while developer logging is on. */
let developer: DeveloperDiagnostics | undefined
/** Whether the Host announced readiness; the boot summary is written once per process. */
let ready = false
/** Cordis's `FiberState.LOADING`, a const enum this module cannot read at run time. */
const LOADING = 1
/** Plugin loads one boot summary names. */
const BOOT_SUMMARY_LOADS = 10
/** When each loading fiber started. */
const loadStarted = new WeakMap<Fiber, number>()
/** Load time of each Loader entry's own fiber until the Host is ready, for the boot summary. */
const bootLoads = new Map<string, number>()
/** When the logging plugin began observing plugin loads. */
let observedSince: number | undefined
/** The Host's stall sampler: the logging plugin starts it, the 30-second memory push reads it. */
export const hostHealth = new HostHealth(hostLog)
let blocked = false
let dropped = 0
export function configureHostLogging(value: Pick<DesktopPreferences, 'developerLogging' | 'logLevel'>): void {
  const enabled = value.developerLogging && !preferences.developerLogging
  preferences = value
  hostHealth.setDeveloper(value.developerLogging)
  if (!value.developerLogging) { stopDeveloper(); return }
  if (!enabled || loggingContext === undefined) return
  startDeveloper(loggingContext)
  // Before readiness, hostReady writes the snapshot once the graph has settled.
  if (ready) auditHostPlugins(loggingContext)
}
function startDeveloper(ctx: Context): void {
  developer ??= installDeveloperDiagnostics(ctx, hostLog, { ready })
}
function stopDeveloper(): void {
  developer?.dispose()
  developer = undefined
}
export function hostLog(input: LogInput): void {
  if (input.developer && !preferences.developerLogging) return
  if (input.developer && LOG_LEVELS.indexOf(input.level ?? 'info') < LOG_LEVELS.indexOf(preferences.logLevel)) return
  try {
    if (blocked) { dropped++; return }
    const line = HOST_LOG_PREFIX + JSON.stringify(sanitize({ ...input, pid: process.pid })) + '\n'
    if (!process.stdout.write(line)) {
      blocked = true
      process.stdout.once('drain', () => {
        blocked = false
        const count = dropped; dropped = 0
        if (count) hostLog({ source: 'host.logging', event: 'records.dropped', level: 'warn', fields: { count } })
      })
    }
  } catch { /* Diagnostics must never change the observed application. */ }
}

/**
 * Record the start and end of one operation.
 * @param developer - Record the start and a successful end only with developer logging.
 * @param failureDeveloper - Record a failure only with developer logging too, when a summary in the standard log counts it.
 * @returns Ends the operation, with the error it failed with.
 */
export function hostOperation(source: string, event: string, fields?: LogInput['fields'], developer = false, failureDeveloper = false) {
  const operationId = randomUUID()
  const started = Date.now()
  hostLog({ source, event: `${event}.start`, fields, operationId, developer })
  let finished = false
  return (error?: unknown, result?: LogInput['fields']) => {
    if (finished) return
    finished = true
    hostLog({ source, event: `${event}.${error === undefined ? 'complete' : 'failed'}`, operationId,
      fields: { ...fields, ...result, durationMs: Date.now() - started },
      level: error === undefined ? 'info' : 'error', developer: (error === undefined || failureDeveloper) && developer, error })
  }
}

class KernelExporter implements Exporter {
  colors = false as const
  maxLength = 16384
  levels = { default: 3 }
  formatters = {}
  export(message: Message): void {
    try {
      if (LOG_LEVELS.indexOf(message.type) < LOG_LEVELS.indexOf(preferences.logLevel) && message.type !== 'error') return
      hostLog({ source: `host.kernel.${message.name}`, event: 'log', level: message.type,
        message: Logger.format(this, message), developer: message.type === 'debug',
        fields: { hostTime: message.ts, hostSequence: message.sn, pluginId: message.fiber?.deref()?.entry?.id } })
    } catch { /* A malformed plugin log is not an application failure. */ }
  }
}

function auditHostPlugins(ctx: Context): void {
  if (!preferences.developerLogging) return
  void recordOfficialPluginInventory(ctx, hostLog)
  void recordOfficialInspector(ctx, hostLog)
}

/**
 * The Host announced readiness. Whatever the logging setting, one record names the slowest plugin loads of the
 * startup; with developer logging it also carries what the developer collectors counted, and the plugin graph's
 * snapshot follows.
 * @param ctx - The profile's root context.
 */
export function hostReady(ctx: Context): void {
  if (ready) return
  ready = true
  const facts = developer?.ready()
  const slowest = [...bootLoads].sort((left, right) => right[1] - left[1]).slice(0, BOOT_SUMMARY_LOADS)
  hostLog({ source: 'host.plugins', event: 'boot.summary',
    message: slowest.length === 0 ? 'No plugin loads observed'
      : `Slowest plugin loads: ${slowest.map(([id, ms]) => `${id} (${String(Math.round(ms))} ms)`).join(', ')}`,
    fields: { pluginsLoaded: bootLoads.size, slowestLoadMs: slowest.length === 0 ? null : Math.round(slowest[0]![1]),
      observedMs: observedSince === undefined ? null : Math.round(performance.now() - observedSince), ...facts } })
  bootLoads.clear()
  auditHostPlugins(ctx)
}

/** Resources follow the capabilities fiber across reload and shutdown. */
export function installHostLogging(ctx: Context): void {
  hostHealth.start()
  const turns = new TurnDiagnostics(hostLog, hostHealth)
  observeMcp(ctx, hostLog)
  ctx.effect(() => () => { turns.clear(); hostHealth.stop() }, 'Next Host health')
  loggingContext = ctx
  observedSince ??= performance.now()
  if (preferences.developerLogging) startDeveloper(ctx)
  ctx.effect(() => () => {
    if (loggingContext !== ctx) return
    stopDeveloper()
    loggingContext = undefined
  }, 'Next logging context')
  ctx.inject(['inspector'], child => {
    if (preferences.developerLogging) void recordOfficialInspector(child, hostLog)
  })
  const exporter = new KernelExporter()
  ctx.logger.exporter(exporter)
  // The runner has no pre-mount hook. Replay its bounded buffer and audit the settled graph.
  for (const message of ctx.logger.buffer) exporter.export(message)
  ctx.on('internal/status', (fiber, previous) => {
    if (ready && !preferences.developerLogging) return
    const entry = fiber.entry
    if (!entry) return
    // A plugin's load runs from LOADING to its next state: its own apply and what it awaits, not the wait for services.
    let elapsedMs: number | undefined
    try {
      if (fiber.state === LOADING) loadStarted.set(fiber, performance.now())
      else if (previous === LOADING) {
        const started = loadStarted.get(fiber)
        loadStarted.delete(fiber)
        if (started !== undefined) elapsedMs = performance.now() - started
        // Use the Loader's ownership check. The entry's fiber handle can differ from the status event's fiber.
        if (elapsedMs !== undefined && !ready && fiber.parent.fiber?.entry !== entry && !entry.options.group && entry.subtree === undefined) {
          bootLoads.set(entry.id, (bootLoads.get(entry.id) ?? 0) + elapsedMs)
        }
      }
    } catch { /* Timing never changes how the Loader's state machine proceeds. */ }
    if (!preferences.developerLogging) return
    hostLog({ source: 'host.plugins', event: 'plugin.state', developer: true,
      fields: { pluginId: entry.id, module: entry.options.name, previous, state: fiber.state,
        ...(elapsedMs === undefined ? {} : { elapsedMs: Math.round(elapsedMs) }) } })
  })
  // Once per failure that ends a step or turn, with the error itself; `host.health turn.summary` adds the failed requests.
  ctx.on('agent/error', ({ agent, turn, step, error }) => hostLog({ source: 'host.agent', event: 'agent.failed',
    level: 'error', fields: { sessionId: String(agent.id), turn, step }, error }))
  ctx.on('agent/request-finish', async ({ agent, turn, step, config, reason }, next) => {
    if (reason.kind !== 'error') return next()
    const { failure } = reason
    turns.failure(String(agent.id), turn, failure.code)
    const request = { sessionId: String(agent.id), turn, step, provider: config.provider }
    hostLog({ source: 'host.llm', event: 'request.attempt-failed', level: 'warn', developer: true, fields: { ...request,
      failureCode: failure.code, failureStatus: failure.status ?? null, retryAfterMs: failure.providerRetryAfterMs ?? null,
      requestId: failure.requestId === undefined ? null : String(failure.requestId) } })
    const started = performance.now()
    const action = await next()
    // The decision includes the retry policy's backoff wait.
    hostLog({ source: 'host.llm', event: 'request.retry-decision', developer: true,
      fields: { ...request, retry: action?.kind === 'retry', decisionMs: Math.round(performance.now() - started) } })
    return action
  })
  ctx.on('llm/stream', async function* (options, next) {
    // A running turn's own requests are counted in its summary; auxiliary ones (titles, compaction, review) are not.
    const summarized = options.purpose === undefined && options.sessionId !== undefined && turns.active(String(options.sessionId))
    const end = hostOperation('host.llm', 'request', { provider: options.provider, model: options.model,
      sessionId: options.sessionId ? String(options.sessionId) : null, purpose: options.purpose ?? null,
      messageCount: options.messages.length, toolCount: options.tools?.length ?? 0 }, true, summarized)
    const started = performance.now()
    let outcome = 'consumer-closed'
    let chunks = 0
    /** Time to the first chunk: the provider's queueing and prompt processing, before any output streams. */
    let firstChunkMs: number | null = null
    let failed = false
    try {
      for await (const chunk of next()) {
        if (chunks++ === 0) firstChunkMs = Math.round(performance.now() - started)
        yield chunk
      }
      outcome = options.signal?.aborted ? 'cancelled' : 'completed'
    } catch (error) {
      failed = true
      // A cancelled request ends like a completed one: stopping a turn is not a failure.
      if (options.signal?.aborted) end(undefined, { outcome: 'cancelled', chunks, firstChunkMs })
      else end(error, { outcome: 'failed', chunks, firstChunkMs })
      throw error
    }
    finally { if (!failed) end(undefined, { outcome, chunks, firstChunkMs }) }
  })
  ctx.on('tools/execute', async (exec, next) => {
    const call = { callId: String(exec.callId), rootCallId: String(exec.rootCallId), tool: exec.name, sessionId: exec.agent ? String(exec.agent.id) : null }
    const end = hostOperation('host.tools', 'execute', call, true)
    try {
      const result = await next()
      if (result.isError && !exec.signal.aborted) {
        // The model received an error result: one warning for the call, not an application failure.
        hostLog({ source: 'host.tools', event: 'execute.error-result', level: 'warn', fields: { ...call, failureCode: result.error.info?.code ?? null } })
      }
      end(undefined, { cancelled: exec.signal.aborted, isError: result.isError === true, contentBlocks: result.content.length })
      return result
    } catch (error) {
      // Only a tool that throws, rather than one that was cancelled, is a failure of the tool or its plugin.
      if (exec.signal.aborted) end(undefined, { cancelled: true }); else end(error)
      throw error
    }
  })
  ctx.inject(['sessions'], child => {
    child.on('session/disposed', session => turns.remove(String(session.header.id)))
    child.on('session/event', (session, event) => {
      if (event.type === 'turn/start') turns.start(String(session.header.id), event.data.turn)
      if (event.type === 'turn/end') turns.end(String(session.header.id), event.data.turn, event.data.reason.kind,
        event.data.reason.kind === 'error' ? { code: event.data.reason.error.code, status: event.data.reason.error.status } : undefined)
      // Everything below is developer-only; skip building it.
      if (!preferences.developerLogging) return
      const coordinates = { sessionId: String(session.header.id), sessionEventType: event.type,
        sessionSequence: event.seq, sessionTime: event.time }
      if (event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'step/start' || event.type === 'step/end') {
        hostLog({ source: 'host.session', event: event.type, fields: { ...coordinates, turn: event.data.turn,
          ...('step' in event.data ? { step: event.data.step } : {}),
          ...('reason' in event.data ? { outcome: event.data.reason.kind } : {}) }, developer: true })
      }
      if (event.type === 'assistant/attempt' || event.type === 'assistant/message') {
        hostLog({ source: 'host.session', event: event.type, fields: { ...coordinates,
          turn: event.data.turn, step: event.data.step, streamRecords: event.data.stream.length }, developer: true })
      }
      if (event.type === 'tool/call') hostLog({ source: 'host.session', event: event.type,
        fields: { ...coordinates, turn: event.data.turn, step: event.data.step,
          callId: String(event.data.callId), tool: event.data.name }, developer: true })
      // Session coordinates only; a failed result is already recorded once as `host.tools execute.error-result`.
      if (event.type === 'tool/result') hostLog({ source: 'host.session', event: event.type, developer: true,
        fields: { ...coordinates, turn: event.data.turn, step: event.data.step,
          callId: String(event.data.message.toolCallId), isError: event.data.message.isError ?? false,
          failureCode: event.data.error?.code ?? null } })
    })
  })
}

/**
 * Developer-tier Host collectors. They are installed only while developer logging is on and removed when it is
 * switched off, so the standard tier pays nothing for them:
 * - event dispatch counts by event name, one record per 30-second window with traffic;
 * - service registration and removal, with the Loader entry that provides the service;
 * - configuration changes reaching running plugins (`loader/patch-context`) with their duration, entry removals, and
 *   HMR changes and reloads;
 * - the tool pipeline, from the permission check (`tools/pre-execute`) to the final result;
 * - subagent and workflow lifecycles;
 * - child processes, from Node's `child_process.spawn` tracing channel.
 * Until the Host is ready, configuration changes and entry removals are only counted, for the boot summary.
 *
 * Every handler does constant work: it reads the event's own arguments and keeps bounded state. None reads the plugin
 * inventory, walks the Loader's entries, queries the Inspector or touches the file system. One inventory read per
 * Loader event is what kept a developer-logging Host from starting for seconds (#1463).
 */
import diagnosticsChannel from 'node:diagnostics_channel'
import type { ChildProcess } from 'node:child_process'
import { basename } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-hmr'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-workflow'
import type { LogFields, LogInput } from '../log-record.ts'

type RecordDiagnostic = (input: LogInput) => void

/** Dispatch counts are written once per window that saw any. */
export const DISPATCH_WINDOW_MS = 30_000
/** Event names one dispatch record lists; the rest are only counted. */
const LISTED_EVENTS = 15
const MAX_TRACKED_EVENTS = 512
/** Files one HMR reload record lists. */
const LISTED_FILES = 20
/** Tool calls tracked at once; a call whose result never comes is forgotten first. */
const MAX_TRACKED_CALLS = 512
/** Service names whose last announcement is kept, so a repeated one is recognized. */
const MAX_TRACKED_SERVICES = 1024
/** Subagent and workflow runs tracked at once. */
const MAX_TRACKED_RUNS = 256
/** Longest name or identifier one field carries. */
const MAX_NAME_CHARS = 200

const clip = (value: unknown): string => String(value).slice(0, MAX_NAME_CHARS)
const rounded = (value: number | undefined): number | null => value === undefined ? null : Math.round(value)

/** Keep a value under its key in a map bounded by forgetting its oldest key. */
function remember<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > limit) map.delete(map.keys().next().value!)
}

/**
 * The Loader entry whose fiber provides a service, from the registry of the context the `internal/service` event was
 * dispatched with: one lookup, no walk. The registry lookup is not public API, so any failure only loses the field.
 * @param context - The event's dispatch context.
 * @param name - The service name.
 * @returns The providing entry's id, or null when it cannot be read.
 */
function providerOf(context: unknown, name: string): string | null {
  try {
    type Registry = { _getImpl?(name: string, strict: boolean): { ctx?: { fiber?: { entry?: { id?: unknown } } } } | undefined }
    const id = (context as { reflect?: Registry } | undefined)?.reflect?._getImpl?.(name, false)?.ctx?.fiber?.entry?.id
    return typeof id === 'string' && id !== '' ? clip(id) : null
  } catch {
    return null
  }
}

/** What the collectors counted between their installation and the Host's readiness, for the boot summary. */
export interface DeveloperBootFacts extends LogFields {
  /** Event dispatches. */
  readonly dispatches: number
  /** Services registered or removed. */
  readonly serviceChanges: number
  /** Configuration changes that reached running plugins. */
  readonly configChanges: number
  /** Loader entries removed. */
  readonly entriesRemoved: number
}

export interface DeveloperDiagnostics {
  /**
   * The Host is ready: from now on configuration changes and entry removals are recorded one by one.
   * @returns What was counted until now.
   */
  ready(): DeveloperBootFacts
  /** Remove every hook and timer. */
  dispose(): void
}

/**
 * Install the developer-tier collectors.
 * @param ctx - The Desktop logging plugin's context; the hooks also end with it.
 * @param record - Where the records go.
 * @param options - `ready`: the Host already announced readiness, as when developer logging is switched on later.
 * @returns Ends the collection.
 */
export function installDeveloperDiagnostics(ctx: Context, record: RecordDiagnostic, options: { ready: boolean; now?: () => number }): DeveloperDiagnostics {
  const now = options.now ?? (() => performance.now())
  let ready = options.ready
  const disposers: (() => unknown)[] = []

  // Dispatch counts: Cordis emits `internal/dispatch` only while it has a listener, before every non-internal event.
  const counts = new Map<string, number>()
  let windowDispatches = 0
  let untrackedDispatches = 0
  let windowStarted = now()
  let bootDispatches = 0
  disposers.push(ctx.on('internal/dispatch', (mode, name) => {
    const key = `${mode} ${clip(name)}`
    const previous = counts.get(key)
    if (previous !== undefined || counts.size < MAX_TRACKED_EVENTS) counts.set(key, (previous ?? 0) + 1)
    else untrackedDispatches++
    windowDispatches++
    if (!ready) bootDispatches++
  }))
  const writeDispatches = (): void => {
    const at = now()
    if (windowDispatches > 0) {
      const listed = [...counts].sort((left, right) => right[1] - left[1]).slice(0, LISTED_EVENTS)
      record({ source: 'host.dispatch', event: 'dispatch.summary', developer: true,
        message: listed.map(([key, count]) => `${key} ×${String(count)}`).join(', '),
        fields: { windowMs: Math.round(at - windowStarted), dispatches: windowDispatches, events: counts.size, ...(untrackedDispatches ? { untrackedDispatches } : {}) } })
    }
    counts.clear()
    untrackedDispatches = 0
    windowDispatches = 0
    windowStarted = at
  }
  const dispatchTimer = setInterval(writeDispatches, DISPATCH_WINDOW_MS)
  dispatchTimer.unref()
  disposers.push(() => { clearInterval(dispatchTimer) })

  // Service registration and removal, with the providing entry. Cordis announces a service again when its provider's
  // fiber refreshes; an announcement that changes neither availability nor provider is not recorded again.
  let serviceChanges = 0
  const services = new Map<string, string>()
  disposers.push(ctx.on('internal/service', function (this: Context, name: string, value: unknown) {
    const available = value !== undefined
    const provider = available ? providerOf(this, name) : null
    const state = `${String(available)} ${provider ?? ''}`
    if (services.get(name) === state) return
    remember(services, name, state, MAX_TRACKED_SERVICES)
    if (!ready) serviceChanges++
    record({ source: 'host.plugins', event: 'service.changed', developer: true, fields: { name: clip(name), available, provider } })
  }))

  // A running entry's configuration change: the outermost listener times the whole reconciliation, plugin restart
  // included. An entry's first initialization passes through the same waterfall before it has a fiber; its
  // `plugin.state` records already cover it.
  let configChanges = 0
  let entriesRemoved = 0
  const timePatch = async (id: string, next: () => unknown): Promise<void> => {
    const started = now()
    let failed = false
    try {
      await next()
    } catch (error) {
      failed = true
      throw error
    } finally {
      record({ source: 'host.loader', event: 'entry.patched', developer: true, level: failed ? 'warn' : 'info',
        fields: { pluginId: id, durationMs: Math.round(now() - started), failed } })
    }
  }
  // Initializations and changes before readiness pass straight through, without an extra await per entry.
  disposers.push(ctx.on('loader/patch-context', (entry, next) => {
    if (entry.fiber === undefined) return next()
    if (!ready) { configChanges++; return next() }
    return timePatch(clip(entry.id), next)
  }, { prepend: true }))
  disposers.push(ctx.on('loader/partial-dispose', (entry, _legacy, active) => {
    // An active disposal is the first half of a configuration change, which `entry.patched` records.
    if (active) return
    if (!ready) { entriesRemoved++; return }
    record({ source: 'host.loader', event: 'entry.removed', developer: true, fields: { pluginId: clip(entry.id) } })
  }))
  disposers.push(ctx.on('hmr/change', (url) => {
    record({ source: 'host.hmr', event: 'change', developer: true, fields: { file: clip(basename(url)) } })
  }))
  disposers.push(ctx.on('hmr/reload', (reloads) => {
    const files: string[] = []
    for (const reload of reloads.values()) {
      if (files.length === LISTED_FILES) break
      files.push(clip(basename(reload.filename)))
    }
    record({ source: 'host.hmr', event: 'reload', developer: true, message: files.join(', '), fields: { plugins: reloads.size } })
  }))

  // The tool pipeline: permission check (approval included), dispatch (timed by the `tools/execute` wrapper in
  // logging.ts), result review, final result.
  const calls = new Map<string, { started: number; waitMs?: number; decision?: string; postMs?: number }>()
  disposers.push(ctx.on('tools/pre-execute', async (exec, next) => {
    const call: { started: number; waitMs?: number; decision?: string } = { started: now() }
    remember(calls, String(exec.callId), call, MAX_TRACKED_CALLS)
    const decision = await next()
    call.waitMs = now() - call.started
    call.decision = decision.kind
    return decision
  }, { prepend: true }))
  disposers.push(ctx.on('tools/post-execute', async (exec, _result, next) => {
    const started = now()
    const decision = await next()
    const call = calls.get(String(exec.callId))
    if (call !== undefined) call.postMs = now() - started
    return decision
  }, { prepend: true }))
  disposers.push(ctx.on('tools/result', (exec, result) => {
    const id = String(exec.callId)
    const call = calls.get(id)
    calls.delete(id)
    record({ source: 'host.tools', event: 'call.result', developer: true, fields: {
      callId: id, tool: clip(exec.name), sessionId: exec.agent ? String(exec.agent.id) : null, decision: call?.decision ?? null,
      waitMs: rounded(call?.waitMs), postMs: rounded(call?.postMs), totalMs: call === undefined ? null : Math.round(now() - call.started),
      isError: result.isError === true, failureCode: result.isError === true ? result.error.info?.code ?? null : null } })
    return undefined
  }))

  // Subagent and workflow lifecycles: identities and outcomes. Workflow names, agent labels, phase titles and
  // workflow narration are content and stay out.
  const runs = new Map<string, number>()
  const runEnded = (key: string): number | null => {
    const started = runs.get(key)
    runs.delete(key)
    return started === undefined ? null : Math.round(now() - started)
  }
  disposers.push(ctx.on('subagent/start', (info) => {
    remember(runs, `subagent ${String(info.runId)}`, now(), MAX_TRACKED_RUNS)
    record({ source: 'host.subagent', event: 'start', developer: true, fields: { runId: String(info.runId), provider: clip(info.provider),
      parentSessionId: String(info.parentSessionId), sessionId: String(info.id), local: info.local } })
  }))
  disposers.push(ctx.on('subagent/end', (info) => {
    record({ source: 'host.subagent', event: 'end', developer: true, fields: { runId: String(info.runId), sessionId: String(info.id),
      stopReason: clip(info.stopReason), durationMs: runEnded(`subagent ${String(info.runId)}`) } })
  }))
  disposers.push(ctx.on('workflow/start', (info) => {
    remember(runs, `workflow ${String(info.id)}`, now(), MAX_TRACKED_RUNS)
    record({ source: 'host.workflow', event: 'start', developer: true, fields: { runId: String(info.id) } })
  }))
  disposers.push(ctx.on('workflow/phase', (info) => {
    record({ source: 'host.workflow', event: 'phase', developer: true, fields: { runId: String(info.id) } })
  }))
  disposers.push(ctx.on('workflow/agent-start', (info, agent) => {
    remember(runs, `workflow ${String(info.id)} agent ${String(agent.seq)}`, now(), MAX_TRACKED_RUNS)
    record({ source: 'host.workflow', event: 'agent.start', developer: true,
      fields: { runId: String(info.id), seq: agent.seq, sessionId: String(agent.childId) } })
  }))
  disposers.push(ctx.on('workflow/agent-end', (info, agent) => {
    record({ source: 'host.workflow', event: 'agent.end', developer: true, level: agent.outcome === 'failed' ? 'warn' : 'info',
      fields: { runId: String(info.id), seq: agent.seq, sessionId: String(agent.childId), outcome: agent.outcome,
        durationMs: runEnded(`workflow ${String(info.id)} agent ${String(agent.seq)}`) } })
  }))
  disposers.push(ctx.on('workflow/end', (info, result) => {
    record({ source: 'host.workflow', event: 'end', developer: true, level: result.stopReason === 'error' ? 'warn' : 'info',
      fields: { runId: String(info.id), stopReason: result.stopReason, errorCode: result.errorCode ?? null,
        agentsStarted: result.agentsStarted, durationMs: runEnded(`workflow ${String(info.id)}`) } })
  }))

  // Child processes: the executable's name and pid, never its arguments. The tracing channel announces each spawn and
  // reports a failed one without an `error` listener on the child, which would change whether the spawning code's own
  // error handling ever runs. The pid exists once the child emits `spawn`.
  let disposed = false
  const exits = new Map<ChildProcess, (code: number | null, signal: NodeJS.Signals | null) => void>()
  type SpawnContext = { process: ChildProcess }
  const spawning = diagnosticsChannel.tracingChannel<unknown, SpawnContext>('child_process.spawn')
  const subscribers: Partial<diagnosticsChannel.TracingChannelSubscribers<SpawnContext>> = {
    end({ process: child }) {
      try {
        child.once('spawn', () => {
          if (disposed) return
          const started = now()
          const command = clip(basename(child.spawnfile))
          const pid = child.pid ?? null
          record({ source: 'host.subprocess', event: 'spawn', developer: true, fields: { command, pid } })
          const onExit = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
            exits.delete(child)
            record({ source: 'host.subprocess', event: 'exit', developer: true,
              fields: { command, pid, exitCode, signal, durationMs: Math.round(now() - started) } })
          }
          exits.set(child, onExit)
          child.once('exit', onExit)
        })
      } catch { /* A child the collector cannot read is still the spawning code's to handle. */ }
    },
    error({ process: child, error }) {
      try {
        const code = (error as { code?: unknown } | undefined)?.code
        record({ source: 'host.subprocess', event: 'spawn.failed', developer: true, level: 'warn',
          fields: { command: clip(basename(String(child.spawnfile))), code: typeof code === 'string' ? clip(code) : null } })
      } catch { /* As above. */ }
    },
  }
  // Node subscribes only the handlers present; the typings ask for all five.
  spawning.subscribe(subscribers as diagnosticsChannel.TracingChannelSubscribers<SpawnContext>)
  disposers.push(() => { spawning.unsubscribe(subscribers as diagnosticsChannel.TracingChannelSubscribers<SpawnContext>) })

  return {
    ready() {
      ready = true
      return { dispatches: bootDispatches, serviceChanges, configChanges, entriesRemoved }
    },
    dispose() {
      disposed = true
      for (const [child, onExit] of exits) child.off('exit', onExit)
      exits.clear()
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* Each hook is removed on its own. */ }
      }
      calls.clear()
      runs.clear()
      counts.clear()
      services.clear()
    },
  }
}

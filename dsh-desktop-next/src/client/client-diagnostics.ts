/**
 * Client failures, reported to the Desktop log: slot entries and Factory occurrences that crashed, with the plugin
 * that registered them; client logger warnings and errors, which the official client writes nowhere, with the Loader
 * entry whose fiber logged them, including those logged before this plugin started; and errors and rejections that
 * nothing caught, with their stacks. At most {@link MAX_CLIENT_REPORTS_PER_SECOND} reports a second leave the page;
 * the rest are counted.
 *
 * At the developer level the client also reports its info and debug logs and, every 30 seconds with any, a summary
 * of its long animation frames. These have their own budget of {@link MAX_CLIENT_DEVELOPER_REPORTS_PER_SECOND}, so
 * they never crowd out a failure. The frame observer exists only at that level; the browser hands it each frame
 * over 50 ms, so the page does no sampling of its own.
 */
import type { Context, Exporter, Message } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { MAX_CLIENT_NAME_CHARS, MAX_CLIENT_STACK_CHARS, MAX_CLIENT_TEXT_CHARS, type ClientDiagnostic, type ClientError, type LongFrameScript } from '../client-diagnostic.ts'
import type { DiagnosticLevel } from '../desktop-contract.ts'

/** Reports a second that leave the page. */
export const MAX_CLIENT_REPORTS_PER_SECOND = 50
/** Developer-level reports a second that leave the page, besides the failures. */
export const MAX_CLIENT_DEVELOPER_REPORTS_PER_SECOND = 100
/** A long-frame summary covers this window. */
export const LONG_FRAME_WINDOW_MS = 30_000

/** The Desktop's diagnostic level as the preload exposes it. */
export interface DiagnosticLevelSource {
  current(): DiagnosticLevel
  subscribe(listener: (level: DiagnosticLevel) => void): () => void
}

/** The Long Animation Frames API's entries, which TypeScript's DOM library does not describe yet. */
interface LongFrameTiming extends PerformanceEntry {
  readonly blockingDuration: number
  readonly scripts: readonly { readonly duration: number; readonly invoker: string; readonly sourceURL: string; readonly sourceFunctionName: string }[]
}

const cut = (value: string, limit: number): string => value.length <= limit ? value : `${value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '')}…`

function describe(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`
  try { return JSON.stringify(value) ?? String(value) } catch { return String(value) }
}

/**
 * Bound whatever the page threw, including a value that is not an Error.
 * @param value - The thrown value or rejection reason.
 * @returns Its name, message and stack within the report limits.
 */
export function clientError(value: unknown): ClientError {
  if (typeof value === 'object' && value !== null && 'message' in value) {
    const error = value as { name?: unknown; message?: unknown; stack?: unknown }
    return { name: cut(String(error.name ?? 'Error'), MAX_CLIENT_NAME_CHARS), message: cut(String(error.message), MAX_CLIENT_TEXT_CHARS),
      stack: cut(typeof error.stack === 'string' ? error.stack : '', MAX_CLIENT_STACK_CHARS) }
  }
  return { name: 'Error', message: cut(describe(value), MAX_CLIENT_TEXT_CHARS), stack: '' }
}

/**
 * Render a logger message as one line: printf-style placeholders in a leading string take the next arguments.
 * @param args - The logger call's arguments.
 * @returns The line within the report limit.
 */
export function formatLogMessage(args: readonly unknown[]): string {
  const rest = [...args]
  const first = rest.shift()
  let text = typeof first === 'string'
    ? first.replace(/%([sdiojOcC%])/gu, (placeholder, kind: string) => kind === '%' ? '%' : rest.length === 0 ? placeholder : describe(rest.shift()))
    : describe(first)
  for (const arg of rest) text += ` ${describe(arg)}`
  return cut(text, MAX_CLIENT_TEXT_CHARS)
}

/** The Loader entry whose fiber logged a message: its module name, else its id. */
function entryOf(message: Message): string | null {
  const options = (message.fiber?.deref() as { entry?: { options?: { name?: unknown; id?: unknown } } } | undefined)?.entry?.options
  const name = typeof options?.name === 'string' ? options.name : typeof options?.id === 'string' ? options.id : undefined
  return name === undefined ? null : cut(name, MAX_CLIENT_NAME_CHARS)
}

/**
 * A per-second budget of reports.
 * @param limit - Reports a second.
 * @param deliver - Sends one report.
 * @param dropped - The report that counts what one second dropped; it is sent first in the next second with a report.
 * @param now - The clock the seconds read.
 */
function budget(limit: number, deliver: (report: ClientDiagnostic) => void, dropped: (count: number) => ClientDiagnostic, now: () => number) {
  let second = Number.NEGATIVE_INFINITY
  let sent = 0
  let overflow = 0
  return (diagnostic: ClientDiagnostic | (() => ClientDiagnostic)): void => {
    const time = now()
    if (time - second >= 1000) {
      second = time
      sent = 0
      if (overflow > 0) { deliver(dropped(overflow)); overflow = 0; sent = 1 }
    }
    if (sent >= limit) { overflow++; return }
    sent++
    deliver(typeof diagnostic === 'function' ? diagnostic() : diagnostic)
  }
}

const scriptSource = (url: string): string => cut(url.replace(/[?#].*$/su, ''), MAX_CLIENT_NAME_CHARS)

/**
 * Summarize the page's long animation frames once per window, until the returned function is called.
 * @param report - Receives one summary per window that had any.
 * @param now - The clock the windows read.
 * @returns Stops observing; a page without the API observes nothing.
 */
function observeLongFrames(report: (diagnostic: ClientDiagnostic) => void, now: () => number): () => void {
  if (typeof PerformanceObserver === 'undefined' || !PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) return () => {}
  let started = now()
  let count = 0
  let totalMs = 0
  let maxMs = 0
  let blockingMs = 0
  let worst: LongFrameScript | null = null
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries() as LongFrameTiming[]) {
      count++
      totalMs += entry.duration
      blockingMs += entry.blockingDuration
      if (entry.duration < maxMs) continue
      maxMs = entry.duration
      // The longest frame's longest script names what held the page.
      let longest: LongFrameTiming['scripts'][number] | undefined
      for (const script of entry.scripts) if (longest === undefined || script.duration > longest.duration) longest = script
      worst = longest === undefined ? null : { invoker: cut(longest.invoker, MAX_CLIENT_NAME_CHARS), source: scriptSource(longest.sourceURL),
        function: cut(longest.sourceFunctionName, MAX_CLIENT_NAME_CHARS), durationMs: Math.round(longest.duration) }
    }
  })
  observer.observe({ type: 'long-animation-frame', buffered: false })
  const timer = setInterval(() => {
    const at = now()
    if (count > 0) {
      report({ kind: 'long-frames', windowMs: Math.max(0, Math.round(at - started)), count, totalMs: Math.round(totalMs), maxMs: Math.round(maxMs),
        blockingMs: Math.round(blockingMs), worst })
    }
    started = at
    count = 0; totalMs = 0; maxMs = 0; blockingMs = 0; worst = null
  }, LONG_FRAME_WINDOW_MS)
  return () => { observer.disconnect(); clearInterval(timer) }
}

/**
 * Report this page's client failures until the returned function is called, and its developer-level evidence while
 * the Desktop records that level.
 * @param ctx - The Next client plugin's context, which also owns the logger exporter.
 * @param send - Delivers one report to the main process; its failures are ignored.
 * @param now - The clock the rate limits and frame windows read.
 * @param level - The Desktop's diagnostic level; without it the page reports failures only.
 * @returns Stops reporting.
 */
export function installClientDiagnostics(ctx: Context, send: (report: ClientDiagnostic) => void, now: () => number = Date.now, level?: DiagnosticLevelSource): () => void {
  const deliver = (report: ClientDiagnostic): void => {
    try { send(report) } catch { /* The page goes on whether or not the Desktop received the report. */ }
  }
  const report = budget(MAX_CLIENT_REPORTS_PER_SECOND, deliver, count => ({ kind: 'dropped', count }), now)
  const developerReport = budget(MAX_CLIENT_DEVELOPER_REPORTS_PER_SECOND, deliver, count => ({ kind: 'dropped', count, developer: true }), now)
  let developer = false
  let stopFrames: (() => void) | undefined
  const setLevel = (value: DiagnosticLevel): void => {
    developer = value === 'developer'
    if (developer) stopFrames ??= observeLongFrames(developerReport, now)
    else { stopFrames?.(); stopFrames = undefined }
  }
  deliver({ kind: 'ready' })
  const unsubscribe = ctx.slots.onEntryError((slot, registration, error, { abdicated }) => {
    report({ kind: 'slot-crash', slot: cut(slot, MAX_CLIENT_NAME_CHARS), plugin: registration.registrant === undefined ? null : cut(registration.registrant, MAX_CLIENT_NAME_CHARS),
      abdicated, error: clientError(error) })
  })
  const exporter: Exporter = {
    colors: false,
    levels: { default: 3 },
    export(message) {
      const failure = message.type === 'error' || message.type === 'warn'
      if (!failure && !developer) return
      const sendLog = failure ? report : developerReport
      sendLog(() => ({ kind: 'log', level: message.type, logger: cut(message.name, MAX_CLIENT_NAME_CHARS), entry: entryOf(message),
        message: formatLogMessage(message.args), sn: message.sn }))
    },
  }
  try { setLevel(level?.current() ?? 'standard') } catch { setLevel('standard') }
  // What was logged before this plugin started, such as an entry that failed to load, waits in the logger's buffer.
  // A later switch to the developer level does not replay it: the Desktop records each message of a document once.
  for (const message of ctx.logger.buffer) exporter.export(message)
  const removeExporter = ctx.logger.exporter(exporter)
  const onError = (event: ErrorEvent): void => { report({ kind: 'uncaught', rejection: false, error: clientError(event.error ?? event.message) }) }
  const onRejection = (event: PromiseRejectionEvent): void => { report({ kind: 'uncaught', rejection: true, error: clientError(event.reason) }) }
  window.addEventListener('error', onError)
  window.addEventListener('unhandledrejection', onRejection)
  let unfollow: (() => void) | undefined
  try { unfollow = level?.subscribe(setLevel) } catch { /* The page keeps the level it read. */ }
  return () => {
    window.removeEventListener('error', onError)
    window.removeEventListener('unhandledrejection', onRejection)
    try { unfollow?.() } catch { /* As above. */ }
    stopFrames?.()
    stopFrames = undefined
    removeExporter()
    unsubscribe()
  }
}

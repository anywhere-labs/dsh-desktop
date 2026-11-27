/**
 * Client failures the main window reports to the Desktop log over its diagnostic channel, and their
 * validation in the main process. The client sends plain data that it has already bounded; the main process
 * accepts only these kinds, with every string within its limit, from the main window's current document.
 * At the developer level the client also reports its info and debug logs and its long animation frames, which
 * the Desktop records as developer records under their own rate limit.
 */
import type { LogInput } from './log-record.ts'

/** Longest message or error message one report carries. */
export const MAX_CLIENT_TEXT_CHARS = 8192
/** Longest stack one report carries. */
export const MAX_CLIENT_STACK_CHARS = 16384
/** Longest slot, plugin or logger name one report carries. */
export const MAX_CLIENT_NAME_CHARS = 512

/** The script that ran longest in a window's longest animation frame. */
export interface LongFrameScript {
  /** How the script was entered, such as `DOMWindow.onclick` or `Response.json.then`. */
  readonly invoker: string
  /** The script's URL without its query. */
  readonly source: string
  readonly function: string
  readonly durationMs: number
}

/** An error from the page, as plain bounded text. */
export interface ClientError {
  readonly name: string
  readonly message: string
  readonly stack: string
}

/** One report from the Next client in the main window. */
export type ClientDiagnostic =
  /** The client's reports are live for this document, so its console no longer needs to be read for them. */
  | { readonly kind: 'ready' }
  /** A slot entry or Factory occurrence crashed; `plugin` is the registrant the slot registry names. */
  | { readonly kind: 'slot-crash'; readonly slot: string; readonly plugin: string | null; readonly abdicated: boolean; readonly error: ClientError }
  /**
   * A client logger warning or error, which the official client writes nowhere. `entry` is the Loader entry whose
   * fiber logged it: the plugin for its own messages, the enclosing group for the Loader's import failures.
   * `sn` orders the logger's messages.
   */
  | { readonly kind: 'log'; readonly level: 'error' | 'warn' | 'info' | 'debug'; readonly logger: string; readonly entry: string | null; readonly message: string; readonly sn: number }
  /** An error or rejection that nothing caught. */
  | { readonly kind: 'uncaught'; readonly rejection: boolean; readonly error: ClientError }
  /** Reports the client dropped over its rate; `developer` for its developer-level reports, which have their own. */
  | { readonly kind: 'dropped'; readonly count: number; readonly developer?: boolean }
  /** Developer level: the animation frames of one window that took over 50 ms, as the page's Long Animation Frames API saw them. */
  | { readonly kind: 'long-frames'; readonly windowMs: number; readonly count: number; readonly totalMs: number; readonly maxMs: number
    readonly blockingMs: number; readonly worst: LongFrameScript | null }

const bounded = (value: unknown, limit: number): value is string => typeof value === 'string' && value.length <= limit
const nameOrNull = (value: unknown): value is string | null => value === null || bounded(value, MAX_CLIENT_NAME_CHARS)
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const LOG_LEVELS = new Set<unknown>(['error', 'warn', 'info', 'debug'])

function isLongFrameScript(value: unknown): value is LongFrameScript {
  if (typeof value !== 'object' || value === null) return false
  const script = value as Record<string, unknown>
  return bounded(script.invoker, MAX_CLIENT_NAME_CHARS) && bounded(script.source, MAX_CLIENT_NAME_CHARS)
    && bounded(script.function, MAX_CLIENT_NAME_CHARS) && count(script.durationMs)
}

function isClientError(value: unknown): value is ClientError {
  if (typeof value !== 'object' || value === null) return false
  const error = value as Record<string, unknown>
  return bounded(error.name, MAX_CLIENT_NAME_CHARS) && bounded(error.message, MAX_CLIENT_TEXT_CHARS) && bounded(error.stack, MAX_CLIENT_STACK_CHARS)
}

/**
 * Accept one report from the page.
 * @param value - What the page sent.
 * @returns The report, or `undefined` for anything that is not one.
 */
export function parseClientDiagnostic(value: unknown): ClientDiagnostic | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const report = value as Record<string, unknown>
  switch (report.kind) {
    case 'ready':
      return { kind: 'ready' }
    case 'slot-crash':
      return bounded(report.slot, MAX_CLIENT_NAME_CHARS) && nameOrNull(report.plugin) && typeof report.abdicated === 'boolean' && isClientError(report.error)
        ? { kind: 'slot-crash', slot: report.slot, plugin: report.plugin, abdicated: report.abdicated, error: report.error } : undefined
    case 'log':
      return LOG_LEVELS.has(report.level) && bounded(report.logger, MAX_CLIENT_NAME_CHARS) && nameOrNull(report.entry)
        && bounded(report.message, MAX_CLIENT_TEXT_CHARS) && count(report.sn)
        ? { kind: 'log', level: report.level as 'error' | 'warn' | 'info' | 'debug', logger: report.logger, entry: report.entry, message: report.message, sn: report.sn } : undefined
    case 'uncaught':
      return typeof report.rejection === 'boolean' && isClientError(report.error) ? { kind: 'uncaught', rejection: report.rejection, error: report.error } : undefined
    case 'dropped':
      return count(report.count) && (report.developer === undefined || typeof report.developer === 'boolean')
        ? { kind: 'dropped', count: report.count, ...(report.developer === true ? { developer: true } : {}) } : undefined
    case 'long-frames':
      return count(report.windowMs) && count(report.count) && count(report.totalMs) && count(report.maxMs) && count(report.blockingMs)
        && (report.worst === null || isLongFrameScript(report.worst))
        ? { kind: 'long-frames', windowMs: report.windowMs, count: report.count, totalMs: report.totalMs, maxMs: report.maxMs,
          blockingMs: report.blockingMs, worst: report.worst === null ? null : { invoker: report.worst.invoker, source: report.worst.source,
            function: report.worst.function, durationMs: report.worst.durationMs } } : undefined
    default:
      return undefined
  }
}

/**
 * The Desktop log record of one report.
 * @param diagnostic - A report {@link parseClientDiagnostic} accepted.
 * @returns The record, or `undefined` for `ready`, which only opens the channel.
 */
/** The developer-level client logs' own rate-limited source. */
export const DEVELOPER_SOURCE = 'renderer.client.log'

export function clientDiagnosticRecord(diagnostic: ClientDiagnostic): LogInput | undefined {
  const source = 'renderer.client'
  switch (diagnostic.kind) {
    case 'ready':
      return undefined
    case 'slot-crash':
      return { source, event: 'slot.crashed', level: 'error', message: `${diagnostic.error.name}: ${diagnostic.error.message}`,
        fields: { slot: diagnostic.slot, plugin: diagnostic.plugin, abdicated: diagnostic.abdicated }, error: diagnostic.error }
    case 'log':
      // Info and debug reach the page's channel only at the developer level, and must not use up the failures' rate.
      return diagnostic.level === 'error' || diagnostic.level === 'warn'
        ? { source, event: 'log', level: diagnostic.level, message: diagnostic.message, fields: { logger: diagnostic.logger, entry: diagnostic.entry } }
        : { source: DEVELOPER_SOURCE, event: 'log', level: diagnostic.level, developer: true, message: diagnostic.message,
          fields: { logger: diagnostic.logger, entry: diagnostic.entry } }
    case 'uncaught':
      return { source, event: diagnostic.rejection ? 'unhandled-rejection' : 'uncaught-error', level: 'error',
        message: `${diagnostic.error.name}: ${diagnostic.error.message}`, error: diagnostic.error }
    case 'dropped':
      return diagnostic.developer === true
        ? { source: DEVELOPER_SOURCE, event: 'reports.dropped', level: 'warn', developer: true, fields: { count: diagnostic.count } }
        : { source, event: 'reports.dropped', level: 'warn', fields: { count: diagnostic.count } }
    case 'long-frames': {
      const { worst } = diagnostic
      return { source: 'renderer.frames', event: 'long-frames', developer: true,
        message: worst === null ? '' : `Longest script: ${worst.invoker || worst.function || 'unknown'} (${String(worst.durationMs)} ms)`,
        fields: { windowMs: diagnostic.windowMs, frames: diagnostic.count, totalMs: diagnostic.totalMs, maxMs: diagnostic.maxMs,
          blockingMs: diagnostic.blockingMs, ...(worst === null ? {} : { scriptSource: worst.source, scriptFunction: worst.function, scriptMs: worst.durationMs }) } }
    }
  }
}

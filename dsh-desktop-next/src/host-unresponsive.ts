/** Evidence and formatting for an unresponsive Plugin Host reported by the recovery assistant. */
import type { LogInput } from './log-record.ts'

export type DesktopHostControlOperation =
  | 'logging-config'
  | 'browser-access'
  | 'injections'
  | 'startup-entries'
  | 'update-tasks'
  | 'hot-reload'
  | 'quit-inspection'

export interface HostControlTimeoutRecord {
  readonly operation: DesktopHostControlOperation
  readonly timeoutMs: number
  readonly at: number
  readonly consecutiveCount: number
}

export interface HostProblemPlugin {
  readonly id: string
  readonly module?: string | undefined
  readonly kind: 'failed' | 'not-loaded'
  readonly diagnostic?: string | undefined
}

export interface DesktopHostUnresponsiveEvidence {
  readonly heartbeatSilenceMs?: number | undefined
  readonly pid?: number | undefined
  readonly controlTimeout?: HostControlTimeoutRecord | undefined
  readonly downstreamSymptom?: string | undefined
  readonly problemPlugins: readonly HostProblemPlugin[]
}

const MAX_TRACKED_PROBLEM_PLUGINS = 50
const MAX_LISTED_SUMMARY_PLUGINS = 6

function formatSeconds(ms: number): string {
  return `${String(Math.max(1, Math.round(ms / 1000)))}s`
}

function singleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/gu, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/u, '')}…`
}

/** Raised when a Host control IPC request misses its deadline. */
export class DesktopHostControlTimeoutError extends Error {
  constructor(
    readonly operation: DesktopHostControlOperation,
    readonly timeoutMs: number,
    message: string,
  ) {
    super(message)
    this.name = 'DesktopHostControlTimeoutError'
  }
}

/**
 * Format the two-line summary shown by the recovery assistant for an unresponsive Host.
 * Line 1 names the primary Host-level cause; line 2 names unhealthy plugins reported by
 * the Host or, when none were reported, the downstream symptom.
 */
export function formatHostUnresponsiveMessage(evidence: DesktopHostUnresponsiveEvidence): string {
  const parts: string[] = []
  if (evidence.heartbeatSilenceMs !== undefined) {
    parts.push(`no heartbeat for ${formatSeconds(evidence.heartbeatSilenceMs)}`)
  }
  if (evidence.controlTimeout !== undefined) {
    parts.push(`control IPC "${evidence.controlTimeout.operation}" timed out after ${formatSeconds(evidence.controlTimeout.timeoutMs)}`)
  }
  if (evidence.heartbeatSilenceMs === undefined && evidence.controlTimeout !== undefined && evidence.controlTimeout.consecutiveCount >= 2) {
    parts.push(`${String(evidence.controlTimeout.consecutiveCount)} consecutive IPC timeouts`)
  }
  const line1 = parts.length > 0
    ? `Plugin Host stopped responding (${parts.join('; ')}).`
    : 'Plugin Host stopped responding.'

  let line2: string | undefined
  if (evidence.problemPlugins.length > 0) {
    const shown = evidence.problemPlugins.slice(0, MAX_LISTED_SUMMARY_PLUGINS).map(plugin => `${plugin.id} (${plugin.kind})`)
    const remaining = evidence.problemPlugins.length - shown.length
    const listed = remaining > 0 ? `${shown.join(', ')} and ${String(remaining)} more` : shown.join(', ')
    line2 = `Unhealthy plugins reported by Host: ${listed}.`
  } else if (evidence.downstreamSymptom !== undefined && evidence.downstreamSymptom.trim() !== '') {
    line2 = `Downstream symptom: ${singleLine(evidence.downstreamSymptom, 240)}`
  }
  return line2 === undefined ? line1 : `${line1}\n${line2}`
}

/** A failure raised when the Host stops answering heartbeats or control IPC requests. */
export class DesktopHostUnresponsiveError extends Error {
  readonly #stderr: string | undefined

  constructor(
    readonly evidence: DesktopHostUnresponsiveEvidence,
    stderr?: string,
    cause?: unknown,
  ) {
    super(formatHostUnresponsiveMessage(evidence), cause === undefined ? undefined : { cause })
    this.name = 'DesktopHostUnresponsiveError'
    this.#stderr = stderr
  }

  /** Retained Host stderr when unresponsiveness was detected; kept off `util.inspect`. */
  get stderr(): string | undefined { return this.#stderr }
}

/** Render the plain-text failure-report section describing Host unresponsiveness. */
export function hostUnresponsiveSection(evidence: DesktopHostUnresponsiveEvidence): string[] {
  const lines = ['--- Host unresponsiveness ---']
  if (evidence.pid !== undefined) lines.push(`host pid: ${String(evidence.pid)}`)
  if (evidence.heartbeatSilenceMs !== undefined) {
    lines.push(`heartbeat silence: ${String(Math.max(1, Math.round(evidence.heartbeatSilenceMs / 1000)))} s`)
  }
  if (evidence.controlTimeout !== undefined) {
    const consecutive = evidence.controlTimeout.consecutiveCount > 1
      ? `; consecutive timeouts: ${String(evidence.controlTimeout.consecutiveCount)}`
      : ''
    lines.push(`timed-out control IPC: ${evidence.controlTimeout.operation} (${formatSeconds(evidence.controlTimeout.timeoutMs)})${consecutive}`)
  }
  if (evidence.downstreamSymptom !== undefined && evidence.downstreamSymptom.trim() !== '') {
    lines.push(`downstream symptom: ${singleLine(evidence.downstreamSymptom, 1024)}`)
  }
  for (const [kind, label] of [['failed', 'failed plugins'], ['not-loaded', 'not-loaded plugins']] as const) {
    const items = evidence.problemPlugins.filter(plugin => plugin.kind === kind)
    if (items.length === 0) continue
    lines.push(`${label} (${String(items.length)}):`)
    for (const item of items) {
      const modulePart = item.module === undefined ? '' : ` (${item.module})`
      const diagnosticPart = item.diagnostic === undefined ? '' : `: ${singleLine(item.diagnostic, 512)}`
      lines.push(`  ${item.id}${modulePart}${diagnosticPart}`)
    }
  }
  return lines
}

/** Tracks the latest failed and not-loaded plugin entries reported by the running Host. */
export class HostPluginProblemTracker {
  private readonly problems = new Map<string, HostProblemPlugin>()

  reset(): void {
    this.problems.clear()
  }

  observe(input: LogInput): void {
    if (input.source !== 'host.plugins') return
    if (input.event === 'plugin.failed' || input.event === 'plugin.not-loaded') {
      const pluginId = typeof input.fields?.pluginId === 'string' ? input.fields.pluginId : undefined
      if (pluginId === undefined || pluginId === '') return
      if (!this.problems.has(pluginId) && this.problems.size >= MAX_TRACKED_PROBLEM_PLUGINS) return
      const module = typeof input.fields?.module === 'string' && input.fields.module !== '' ? input.fields.module : undefined
      const diagnostic = typeof input.message === 'string' && input.message.trim() !== '' ? input.message.trim().slice(0, 512) : undefined
      this.problems.set(pluginId, {
        id: pluginId,
        kind: input.event === 'plugin.failed' ? 'failed' : 'not-loaded',
        ...(module === undefined ? {} : { module }),
        ...(diagnostic === undefined ? {} : { diagnostic }),
      })
      return
    }
    if (input.event === 'plugin.recovered' || input.event === 'plugin.cleared') {
      if (typeof input.fields?.pluginId === 'string') this.problems.delete(input.fields.pluginId)
      return
    }
    if (input.event === 'plugins.summary') {
      if (input.fields?.failed === 0) {
        for (const [id, plugin] of this.problems) {
          if (plugin.kind === 'failed') this.problems.delete(id)
        }
      }
      if (input.fields?.notLoaded === 0) {
        for (const [id, plugin] of this.problems) {
          if (plugin.kind === 'not-loaded') this.problems.delete(id)
        }
      }
    }
  }

  snapshot(): readonly HostProblemPlugin[] {
    return [...this.problems.values()].sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'failed' ? -1 : 1
      return left.id.localeCompare(right.id)
    })
  }
}

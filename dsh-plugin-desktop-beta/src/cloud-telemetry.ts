/**
 * Allowlisted, memory-buffered anonymous telemetry client gated strictly by the
 * User Experience Improvement Program (`experienceProgram`). Never collects prompts,
 * code, local paths, workspace names, or credentials.
 */
import { randomUUID } from 'node:crypto'
import { getOrCreateDesktopInstallationId } from '../../dsh-plugin-desktop/src/desktop-installation-id.ts'
import type { CloudTelemetryEventInput } from './desktop-contract.ts'
import { resolveCloudApiBaseUrl, type CloudFetch } from './cloud-experiments.ts'

const ALLOWED_EVENTS = new Set([
  'dsh_ta_entry_expose',
  'dsh_ta_picker_open',
  'dsh_ta_modal_close',
  'dsh_ta_site_click',
  'dsh_ta_bind_result',
  'dsh_exp_expose',
  'dsh_exp_click',
  'dsh_exp_dismiss',
  'dsh_plugin_update_result',
])

const ALLOWED_PROP_KEYS = new Set([
  'entryType',
  'bonusEnabled',
  'bonusAmount',
  'bonusCurrency',
  'targetSite',
  'initialSite',
  'finalSite',
  'isCustomOrigin',
  'autoEnabledPlugin',
  'status',
  'errorCode',
  'reason',
  'triggerSource',
  'triggerId',
  'oauthMethod',
  'switched',
  'pluginId',
  'releaseId',
  'fromVersion',
  'toVersion',
  'stage',
  'forceVersion',
])

const SAFE_STRING_VALUE = /^[A-Za-z0-9_.:-]{1,64}$/u
const FLUSH_INTERVAL_MS = 5_000
const MAX_BATCH_SIZE = 20
const MAX_QUEUE_SIZE = 100
const REQUEST_TIMEOUT_MS = 3_000
const SHUTDOWN_TIMEOUT_MS = 1_500

export interface CloudTelemetryOptions {
  readonly version: string
  readonly channel: 'stable' | 'beta' | 'next'
  readonly packaged: boolean
  readonly userData: string
  readonly initialEnabled: boolean
  readonly locked?: boolean
  readonly baseUrl?: string
  readonly request?: CloudFetch
  readonly now?: () => number
}

interface QueuedTelemetryEvent {
  readonly eventId: string
  readonly eventName: string
  readonly occurredAt: string
  readonly attemptId?: string
  readonly experimentKey?: string
  readonly batchId?: string
  readonly groupId?: string
  readonly site?: string
  readonly initialSite?: string
  readonly props: Readonly<Record<string, string | number | boolean>>
}

function sanitizeProps(
  raw: Readonly<Record<string, string | number | boolean>> | undefined,
): Record<string, string | number | boolean> {
  if (!raw || typeof raw !== 'object') return {}
  const cleaned: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_PROP_KEYS.has(key)) continue
    if (typeof value === 'boolean') cleaned[key] = value
    else if (typeof value === 'number' && Number.isFinite(value)) cleaned[key] = value
    else if (typeof value === 'string') {
      const trimmed = value.trim()
      if (SAFE_STRING_VALUE.test(trimmed)) cleaned[key] = trimmed
    }
  }
  return cleaned
}

function originToSite(origin: string): 'global' | 'cn' | 'custom' {
  if (origin === 'https://tokens-anywhere.com') return 'global'
  if (origin === 'https://tokens-anywhere.cn') return 'cn'
  return 'custom'
}

export class CloudTelemetryClient {
  readonly baseUrl: string
  private readonly request: CloudFetch
  private readonly now: () => number
  private readonly locked: boolean
  private enabled: boolean
  private queue: QueuedTelemetryEvent[] = []
  private timer?: ReturnType<typeof setTimeout>
  private flushing?: Promise<void>
  private disposed = false

  constructor(private readonly options: CloudTelemetryOptions) {
    this.locked = options.locked === true
    this.enabled = !this.locked && options.initialEnabled
    this.baseUrl = (options.baseUrl ?? resolveCloudApiBaseUrl(options.packaged)).replace(/\/+$/u, '')
    this.request = options.request ?? ((url, init) => fetch(url, init))
    this.now = options.now ?? (() => Date.now())
  }

  /** Toggle telemetry on/off immediately; disabling empties any buffered events at once. */
  setEnabled(nextEnabled: boolean): void {
    const effective = !this.locked && nextEnabled
    this.enabled = effective
    if (!effective) {
      this.queue = []
      this.clearTimer()
    }
  }

  track(input: CloudTelemetryEventInput): boolean {
    if (this.disposed || !this.enabled) return false
    if (!ALLOWED_EVENTS.has(input.eventName)) return false
    if (this.queue.length >= MAX_QUEUE_SIZE) this.queue.shift()

    const trimField = (value: string | undefined, maxLen = 64): string | undefined => {
      if (typeof value !== 'string') return undefined
      const trimmed = value.trim()
      return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : undefined
    }

    this.queue.push({
      eventId: randomUUID(),
      eventName: input.eventName,
      occurredAt: new Date(this.now()).toISOString(),
      ...(trimField(input.attemptId) ? { attemptId: trimField(input.attemptId) } : {}),
      ...(trimField(input.experimentKey) ? { experimentKey: trimField(input.experimentKey) } : {}),
      ...(trimField(input.batchId) ? { batchId: trimField(input.batchId) } : {}),
      ...(trimField(input.groupId) ? { groupId: trimField(input.groupId) } : {}),
      ...(trimField(input.site, 16) ? { site: trimField(input.site, 16) } : {}),
      ...(trimField(input.initialSite, 16) ? { initialSite: trimField(input.initialSite, 16) } : {}),
      props: sanitizeProps(input.props),
    })

    if (this.queue.length >= MAX_BATCH_SIZE) {
      void this.flush()
    } else if (this.timer === undefined) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        void this.flush()
      }, FLUSH_INTERVAL_MS)
      this.timer.unref?.()
    }
    return true
  }

  trackSignInOutcome(
    outcome: {
      readonly attemptId: string
      readonly initialOrigin: string
      readonly finalOrigin: string
      readonly status: 'succeeded' | 'failed' | 'cancelled' | 'expired'
      readonly errorCode?: string
    },
    experiment?: { readonly experimentKey?: string; readonly batchId?: string; readonly groupId?: string },
  ): boolean {
    const initialSite = originToSite(outcome.initialOrigin)
    const finalSite = originToSite(outcome.finalOrigin)
    return this.track({
      eventName: 'dsh_ta_bind_result',
      attemptId: outcome.attemptId,
      experimentKey: experiment?.experimentKey,
      batchId: experiment?.batchId,
      groupId: experiment?.groupId,
      initialSite,
      site: finalSite,
      props: {
        status: outcome.status,
        switched: initialSite !== finalSite,
        ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
      },
    })
  }

  async flush(timeoutMs = REQUEST_TIMEOUT_MS): Promise<void> {
    if (!this.enabled || this.queue.length === 0) return
    if (this.flushing) return this.flushing

    const batch = this.queue.splice(0, MAX_BATCH_SIZE)
    const run = (async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => { controller.abort() }, timeoutMs)
      timer.unref?.()
      try {
        const installationId = await getOrCreateDesktopInstallationId(this.options.userData)
        if (!this.enabled) return
        await this.request(`${this.baseUrl}/telemetry/events`, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'X-DSH-Desktop-Installation-Id': installationId,
            'X-DSH-Desktop-Version': this.options.version,
            'X-DSH-Desktop-Channel': this.options.channel,
          },
          body: JSON.stringify({ schemaVersion: 1, events: batch }),
          signal: controller.signal,
        })
      } catch {
        // Silent drop: telemetry must never disrupt user workflows or spam logs.
      } finally {
        clearTimeout(timer)
      }
    })().finally(() => {
      if (this.flushing === run) this.flushing = undefined
    })

    this.flushing = run
    return run
  }

  async flushAndDispose(): Promise<void> {
    this.clearTimer()
    if (this.enabled && this.queue.length > 0) {
      await this.flush(SHUTDOWN_TIMEOUT_MS)
    }
    this.disposed = true
    this.queue = []
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }
}

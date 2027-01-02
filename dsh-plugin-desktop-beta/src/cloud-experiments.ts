/**
 * Main-process cloud experiment client powering the User Experience Improvement Program
 * ("用户体验改进计划"). Pure-data only, gated immediately by `experienceProgram`, with private
 * disk caching, bounded polling, and zero remote code execution.
 */
import { join } from 'node:path'
import { getOrCreateDesktopInstallationId } from '../../dsh-plugin-desktop/src/desktop-installation-id.ts'
import { isAllowedCloudLinkUrl, isSafeCloudModalHtml } from './cloud-link-policy.ts'
import type {
  CloudBonusAcceptResult,
  CloudClientContext,
  CloudExperimentDecision,
  CloudExperimentsSnapshot,
} from './desktop-contract.ts'
import { atomicJson, privateDirectory, readPrivateFile } from './private-files.ts'

export { isAllowedCloudLinkUrl, isSafeCloudModalHtml } from './cloud-link-policy.ts'

export const DEFAULT_CLOUD_API_BASE_URL = 'https://www.dshdesktop.cn/api/v1'
export const CLOUD_CONFIG_URL_ENV = 'DSH_CLOUD_CONFIG_URL'
export const EXPERIENCE_PROGRAM_DISABLED_ENV = 'DSH_EXPERIENCE_PROGRAM_DISABLED'

const INITIAL_DELAY_MS = 5_000
const DEFAULT_POLL_SECONDS = 6 * 60 * 60
const MIN_POLL_SECONDS = 15
const MAX_POLL_SECONDS = 24 * 60 * 60
const SCHEDULE_TRIGGER_BUFFER_MS = 1_000
const FOCUS_REFRESH_COOLDOWN_MS = 15_000
const FAILED_REFRESH_RETRY_MS = 30_000
const REQUEST_TIMEOUT_MS = 5_000
const MAX_RESPONSE_BYTES = 128 * 1024
const DSH_REDEEM_CODE_PATTERN = /^dsh_r_\S{6,122}$/u
const FORBIDDEN_SNIPPETS = ['<script', 'javascript:', 'data:text/html', 'onerror=', 'onload=', 'onclick=']

export type CloudFetch = (url: string, init: RequestInit) => Promise<Response>

export interface CloudExperimentServiceOptions {
  readonly version: string
  readonly channel: 'stable' | 'beta' | 'next'
  readonly platform: string
  readonly arch: string
  readonly packaged: boolean
  readonly userData: string
  readonly initialEnabled: boolean
  readonly locked?: boolean
  readonly baseUrl?: string
  readonly locale?: () => string
  readonly request?: CloudFetch
  readonly now?: () => number
  readonly onChange?: (snapshot: CloudExperimentsSnapshot) => void
  readonly log?: (message: unknown) => void
}

interface PersistedState {
  readonly version: 1
  readonly fetchedAt: string | null
  readonly expiresAt: string | null
  readonly killSwitch: boolean
  readonly pollIntervalSeconds: number
  readonly experiments: Readonly<Record<string, CloudExperimentDecision>>
  readonly dismissed: Readonly<Record<string, string>>
}

/** True when environment policy forcefully disables the User Experience Improvement Program. */
export function isExperienceProgramEnvDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[EXPERIENCE_PROGRAM_DISABLED_ENV]?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

function normalizeDevCloudBaseUrl(parsed: URL, raw: string): string {
  if (parsed.pathname === '' || parsed.pathname === '/') {
    return `${parsed.origin}/v1`
  }
  return raw.replace(/\/+$/u, '')
}

/**
 * Resolve the cloud API base URL. Packaged builds always lock to the fixed official endpoint so
 * external environment variables cannot redirect the Desktop installation UUID to a third-party host;
 * unpackaged dev/test builds may override via `DSH_CLOUD_CONFIG_URL` (HTTPS or loopback HTTP),
 * normalizing bare origins like `http://127.0.0.1:8090` to `/v1`.
 */
export function resolveCloudApiBaseUrl(
  packaged: boolean,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (packaged) return DEFAULT_CLOUD_API_BASE_URL
  const override = env[CLOUD_CONFIG_URL_ENV]?.trim()
  if (!override) return DEFAULT_CLOUD_API_BASE_URL
  try {
    const parsed = new URL(override)
    if (parsed.username || parsed.password) return DEFAULT_CLOUD_API_BASE_URL
    if (parsed.protocol === 'https:') return normalizeDevCloudBaseUrl(parsed, override)
    const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
    if (parsed.protocol === 'http:' && isLoopback) {
      return normalizeDevCloudBaseUrl(parsed, override)
    }
  } catch {
    // Fall back to default official endpoint.
  }
  return DEFAULT_CLOUD_API_BASE_URL
}

function isSafeModalBlock(raw: unknown, allowLoopback: boolean): boolean {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false
  const modal = raw as Record<string, unknown>
  if ('html' in modal && !isSafeCloudModalHtml(modal.html)) return false
  if ('title' in modal && modal.title !== undefined && !isSafeGenericValue(modal.title, 1)) return false
  if ('height' in modal && modal.height !== undefined && (typeof modal.height !== 'number' || !Number.isFinite(modal.height))) return false
  if ('width' in modal && modal.width !== undefined && (typeof modal.width !== 'number' || !Number.isFinite(modal.width))) return false
  if ('buttonLayout' in modal && modal.buttonLayout !== undefined && modal.buttonLayout !== 'row' && modal.buttonLayout !== 'stack') return false
  if ('buttons' in modal && modal.buttons !== undefined) {
    if (!Array.isArray(modal.buttons) || modal.buttons.length > 4) return false
    for (const item of modal.buttons) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return false
      const btn = item as Record<string, unknown>
      for (const [k, v] of Object.entries(btn)) {
        if (k === 'href') {
          if (typeof v !== 'string' || !isAllowedCloudLinkUrl(v, allowLoopback)) return false
        } else if (!isSafeGenericValue(v, 2)) {
          return false
        }
      }
    }
  }
  if ('footer' in modal && modal.footer !== undefined) {
    if (typeof modal.footer !== 'object' || modal.footer === null || Array.isArray(modal.footer)) return false
    const footer = modal.footer as Record<string, unknown>
    for (const [k, v] of Object.entries(footer)) {
      if (k === 'href') {
        if (typeof v !== 'string' || !isAllowedCloudLinkUrl(v, allowLoopback)) return false
      } else if (!isSafeGenericValue(v, 2)) {
        return false
      }
    }
  }
  return true
}

function isSafeGenericValue(value: unknown, depth: number): boolean {
  if (depth > 6) return false
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return true
  if (typeof value === 'string') {
    if (value.length > 512) return false
    const lower = value.toLowerCase()
    if (FORBIDDEN_SNIPPETS.some(pattern => lower.includes(pattern))) return false
    if (lower.includes('http://') || lower.includes('https://')) return false
    return true
  }
  if (Array.isArray(value)) {
    if (value.length > 32) return false
    return value.every(item => isSafeGenericValue(item, depth + 1))
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length > 32) return false
    return entries.every(([key, child]) => key.length <= 64 && isSafeGenericValue(child, depth + 1))
  }
  return false
}

/** Validate that a cloud payload tree contains only safe pure data + allowlisted sandboxed modal config. */
export function isSafeCloudPayload(value: unknown, depth = 0, allowLoopback = false): boolean {
  if (depth === 0 && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length > 32) return false
    return entries.every(([key, child]) => {
      if (key.length > 64) return false
      if (key === 'modal') return child === undefined || isSafeModalBlock(child, allowLoopback)
      return isSafeGenericValue(child, 1)
    })
  }
  return isSafeGenericValue(value, depth)
}

function clampPollSeconds(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_POLL_SECONDS
  return Math.max(MIN_POLL_SECONDS, Math.min(MAX_POLL_SECONDS, Math.round(raw)))
}

function parseExperimentsMap(raw: unknown, allowLoopback = false): Record<string, CloudExperimentDecision> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const result: Record<string, CloudExperimentDecision> = {}
  for (const [key, item] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[a-z][a-z0-9_]{1,63}$/u.test(key)) continue
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const enabled = record.enabled === true
    const payload = typeof record.payload === 'object' && record.payload !== null && !Array.isArray(record.payload)
      ? record.payload as Record<string, unknown>
      : {}
    if (!isSafeCloudPayload(payload, 0, allowLoopback)) continue
    result[key] = {
      enabled,
      ...(typeof record.batchId === 'string' ? { batchId: record.batchId } : {}),
      ...(typeof record.batchName === 'string' ? { batchName: record.batchName } : {}),
      ...(typeof record.groupId === 'string' ? { groupId: record.groupId } : {}),
      payload,
    }
  }
  return result
}

function parseDismissedMap(raw: unknown): Record<string, string> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key.length <= 140 && typeof value === 'string' && Number.isFinite(Date.parse(value))) {
      result[key] = value
    }
  }
  return result
}

/** Compute the next cloud refresh delay, waking promptly right after an upcoming scheduled trigger. */
export function computeNextCloudRefreshDelayMs(
  pollIntervalSeconds: number,
  experiments: Readonly<Record<string, CloudExperimentDecision>>,
  nowMs = Date.now(),
): number {
  let delayMs = clampPollSeconds(pollIntervalSeconds) * 1_000
  for (const decision of Object.values(experiments)) {
    if (!decision.enabled) continue
    const rawSchedule = decision.payload.schedule
    if (typeof rawSchedule !== 'object' || rawSchedule === null || Array.isArray(rawSchedule)) continue
    const schedule = rawSchedule as Record<string, unknown>
    if (schedule.enabled !== true || typeof schedule.nextTriggerAt !== 'string') continue
    const nextMs = Date.parse(schedule.nextTriggerAt)
    if (!Number.isFinite(nextMs)) continue
    const untilTriggerMs = Math.max(SCHEDULE_TRIGGER_BUFFER_MS, nextMs - nowMs + SCHEDULE_TRIGGER_BUFFER_MS)
    if (untilTriggerMs < delayMs) delayMs = untilTriggerMs
  }
  return delayMs
}

/**
 * Check whether an experiment batch has been dismissed by the user.
 * When `cooldownHours <= 0` (the default), a dismissal suppresses the modal for
 * the entire active batch (`batchId`) so it will not reappear until a new batch starts.
 * When `cooldownHours > 0`, it suppresses until the configured cooldown window elapses.
 */
export function isExperimentDismissed(
  dismissed: Readonly<Record<string, string>>,
  experimentKey: string,
  batchId: string | undefined,
  cooldownHours = 0,
  nowMs = Date.now(),
): boolean {
  if (!batchId) return false
  const stamp = dismissed[`${experimentKey}:${batchId}`]
  if (!stamp) return false
  const dismissedAt = Date.parse(stamp)
  if (!Number.isFinite(dismissedAt)) return false
  const effectiveHours = typeof cooldownHours === 'number' && Number.isFinite(cooldownHours)
    ? Math.max(0, cooldownHours)
    : 0
  if (effectiveHours <= 0) return true
  const cooldownMs = effectiveHours * 60 * 60 * 1000
  return nowMs - dismissedAt < cooldownMs
}

export class CloudExperimentService {
  readonly baseUrl: string
  private readonly cacheDir: string
  private readonly stateFile: string
  private readonly request: CloudFetch
  private readonly now: () => number
  private readonly locked: boolean
  private enabled: boolean
  private killSwitch = false
  private fetchedAt: string | null = null
  private pollIntervalSeconds = DEFAULT_POLL_SECONDS
  private experiments: Record<string, CloudExperimentDecision> = {}
  private dismissed: Record<string, string> = {}
  private clientContext: CloudClientContext = { tokensAnywhereBundled: true }
  private timer?: ReturnType<typeof setTimeout>
  private controller?: AbortController
  private inflight?: Promise<CloudExperimentsSnapshot>
  private disposed = false

  constructor(private readonly options: CloudExperimentServiceOptions) {
    this.locked = options.locked === true
    this.enabled = !this.locked && options.initialEnabled
    this.baseUrl = (options.baseUrl ?? resolveCloudApiBaseUrl(options.packaged)).replace(/\/+$/u, '')
    this.cacheDir = join(options.userData, 'cloud-experiments')
    this.stateFile = join(this.cacheDir, 'state.json')
    this.request = options.request ?? ((url, init) => fetch(url, init))
    this.now = options.now ?? (() => Date.now())
    if (this.enabled) this.loadCache()
  }

  snapshot(): CloudExperimentsSnapshot {
    return {
      enabled: this.enabled,
      locked: this.locked,
      killSwitch: this.enabled ? this.killSwitch : false,
      fetchedAt: this.enabled ? this.fetchedAt : null,
      experiments: this.enabled && !this.killSwitch ? { ...this.experiments } : {},
      dismissed: { ...this.dismissed },
    }
  }

  start(): void {
    if (this.disposed || !this.enabled) return
    this.scheduleNext(INITIAL_DELAY_MS)
  }

  /** Immediately enable or disable cloud fetching; disabling aborts requests and wipes active config. */
  setEnabled(nextEnabled: boolean): CloudExperimentsSnapshot {
    const effective = !this.locked && nextEnabled
    if (effective === this.enabled) return this.snapshot()
    this.enabled = effective
    if (!effective) {
      this.clearTimer()
      this.controller?.abort()
      this.controller = undefined
      this.killSwitch = false
      this.fetchedAt = null
      this.experiments = {}
      this.saveCache(null)
      this.emit()
      return this.snapshot()
    }
    this.loadCache()
    this.emit()
    void this.refresh()
    return this.snapshot()
  }

  onWindowFocus(): void {
    if (this.disposed || !this.enabled) return
    if (this.fetchedAt !== null) {
      const elapsed = this.now() - Date.parse(this.fetchedAt)
      if (Number.isFinite(elapsed) && elapsed < FOCUS_REFRESH_COOLDOWN_MS) return
    }
    void this.refresh()
  }

  async dismiss(experimentKey: string, batchId: string): Promise<CloudExperimentsSnapshot> {
    if (!experimentKey || !batchId) return this.snapshot()
    this.dismissed = {
      ...this.dismissed,
      [`${experimentKey}:${batchId}`]: new Date(this.now()).toISOString(),
    }
    this.saveCache(this.enabled ? this.computeExpiresAt() : null)
    this.emit()
    return this.snapshot()
  }

  async refresh(context?: CloudClientContext): Promise<CloudExperimentsSnapshot> {
    if (context) {
      this.clientContext = { ...this.clientContext, ...context }
    }
    if (this.disposed || !this.enabled) return this.snapshot()
    if (this.inflight) return this.inflight

    const run = this.fetchNow().finally(() => {
      if (this.inflight === run) this.inflight = undefined
    })
    this.inflight = run
    return run
  }

  /**
   * Exchange a signed cloud reward ticket for a one-time `dsh_r_...` redemption code via the existing
   * `GET /experiments/accept` endpoint without following its browser redirect. Always targets `this.baseUrl`.
   */
  async acceptBonus(ticket: string, site: 'global' | 'cn'): Promise<CloudBonusAcceptResult> {
    if (this.disposed || !this.enabled) return { redeemCode: null, status: 'disabled' }
    const trimmedTicket = ticket.trim()
    if (trimmedTicket.length === 0 || trimmedTicket.length > 512 || /\s/u.test(trimmedTicket)) {
      return { redeemCode: null, status: 'invalid_request' }
    }
    if (site !== 'global' && site !== 'cn') {
      return { redeemCode: null, status: 'invalid_request' }
    }
    const controller = new AbortController()
    const timeout = setTimeout(() => { controller.abort() }, REQUEST_TIMEOUT_MS)
    timeout.unref?.()
    try {
      const installationId = await getOrCreateDesktopInstallationId(this.options.userData)
      if (controller.signal.aborted || !this.enabled || this.disposed) {
        return { redeemCode: null, status: 'disabled' }
      }
      const url = `${this.baseUrl}/experiments/accept?ticket=${encodeURIComponent(trimmedTicket)}&site=${site}`
      const response = await this.request(url, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'application/json',
          'X-DSH-Desktop-Installation-Id': installationId,
          'X-DSH-Desktop-Version': this.options.version,
          'X-DSH-Desktop-Channel': this.options.channel,
        },
        signal: controller.signal,
      })
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')?.trim() ?? ''
        if (location && isAllowedCloudLinkUrl(location, !this.options.packaged)) {
          const parsed = new URL(location)
          const rawCode = parsed.searchParams.get('redeem_code')?.trim() ?? ''
          const status = parsed.searchParams.get('bonus_status')?.trim() || (rawCode ? 'issued' : 'no_bonus')
          if (DSH_REDEEM_CODE_PATTERN.test(rawCode)) {
            return { redeemCode: rawCode, status }
          }
          return { redeemCode: null, status }
        }
      }
      return { redeemCode: null, status: `http_${response.status}` }
    } catch (error) {
      if (!controller.signal.aborted) {
        this.options.log?.(`cloud bonus accept skipped: ${String(error)}`)
      }
      return { redeemCode: null, status: 'error' }
    } finally {
      clearTimeout(timeout)
    }
  }

  dispose(): void {
    this.disposed = true
    this.clearTimer()
    this.controller?.abort()
    this.controller = undefined
  }

  private async fetchNow(): Promise<CloudExperimentsSnapshot> {
    const controller = new AbortController()
    this.controller = controller
    const timeout = setTimeout(() => { controller.abort() }, REQUEST_TIMEOUT_MS)
    timeout.unref?.()
    let succeeded = false
    try {
      const installationId = await getOrCreateDesktopInstallationId(this.options.userData)
      if (controller.signal.aborted || !this.enabled || this.disposed) return this.snapshot()

      const platform = ['win32', 'darwin', 'linux'].includes(this.options.platform)
        ? this.options.platform
        : 'linux'
      const body = JSON.stringify({
        schemaVersion: 1,
        platform,
        arch: this.options.arch,
        locale: this.clientContext.locale ?? this.options.locale?.() ?? 'zh-CN',
        capabilities: ['tokens-anywhere-v1', 'modal-plugin-signin-v1'],
        context: {
          tokensAnywhereBundled: this.clientContext.tokensAnywhereBundled ?? true,
          tokensAnywhereEnabled: this.clientContext.tokensAnywhereEnabled ?? false,
          tokensAnywhereSignedIn: this.clientContext.tokensAnywhereSignedIn ?? false,
        },
      })

      const response = await this.request(`${this.baseUrl}/experiments/assign`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-DSH-Desktop-Installation-Id': installationId,
          'X-DSH-Desktop-Version': this.options.version,
          'X-DSH-Desktop-Channel': this.options.channel,
        },
        body,
        signal: controller.signal,
      })
      if (!response.ok) return this.snapshot()

      const text = await response.text()
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) return this.snapshot()
      const parsed = JSON.parse(text) as Record<string, unknown>
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return this.snapshot()
      if (!this.enabled || this.disposed) return this.snapshot()

      this.pollIntervalSeconds = clampPollSeconds(parsed.pollIntervalSeconds)
      this.killSwitch = parsed.killSwitch === true
      this.experiments = this.killSwitch ? {} : parseExperimentsMap(parsed.experiments, !this.options.packaged)
      this.fetchedAt = new Date(this.now()).toISOString()
      succeeded = true
      this.saveCache(this.computeExpiresAt())
      this.emit()
    } catch (error) {
      if (!controller.signal.aborted) {
        this.options.log?.(`cloud experiments refresh skipped: ${String(error)}`)
      }
    } finally {
      clearTimeout(timeout)
      if (this.controller === controller) this.controller = undefined
      if (!this.disposed && this.enabled) {
        const nextDelayMs = computeNextCloudRefreshDelayMs(this.pollIntervalSeconds, this.experiments, this.now())
        this.scheduleNext(succeeded ? nextDelayMs : Math.min(nextDelayMs, FAILED_REFRESH_RETRY_MS))
      }
    }
    return this.snapshot()
  }

  private scheduleNext(delayMs: number): void {
    this.clearTimer()
    this.timer = setTimeout(() => {
      if (!this.disposed && this.enabled) void this.refresh()
    }, delayMs)
    this.timer.unref?.()
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private computeExpiresAt(): string {
    return new Date(this.now() + this.pollIntervalSeconds * 1000).toISOString()
  }

  private loadCache(): void {
    try {
      const text = readPrivateFile(this.stateFile, MAX_RESPONSE_BYTES)
      if (!text) return
      const parsed = JSON.parse(text) as Partial<PersistedState>
      this.dismissed = parseDismissedMap(parsed.dismissed)
      if (typeof parsed.expiresAt === 'string' && Date.parse(parsed.expiresAt) > this.now()) {
        this.fetchedAt = typeof parsed.fetchedAt === 'string' ? parsed.fetchedAt : null
        this.killSwitch = parsed.killSwitch === true
        this.pollIntervalSeconds = clampPollSeconds(parsed.pollIntervalSeconds)
        this.experiments = this.killSwitch ? {} : parseExperimentsMap(parsed.experiments, !this.options.packaged)
      }
    } catch (error) {
      this.options.log?.(`ignored cloud experiment cache: ${String(error)}`)
    }
  }

  private saveCache(expiresAt: string | null): void {
    try {
      privateDirectory(this.cacheDir)
      const persisted: PersistedState = {
        version: 1,
        fetchedAt: this.enabled ? this.fetchedAt : null,
        expiresAt,
        killSwitch: this.enabled ? this.killSwitch : false,
        pollIntervalSeconds: this.pollIntervalSeconds,
        experiments: this.enabled ? this.experiments : {},
        dismissed: this.dismissed,
      }
      atomicJson(this.stateFile, persisted)
    } catch (error) {
      this.options.log?.(`could not save cloud experiment cache: ${String(error)}`)
    }
  }

  private emit(): void {
    this.options.onChange?.(this.snapshot())
  }
}

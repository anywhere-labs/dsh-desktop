/** Browser HTTP client and DesktopSettingsSection adapter for Service settings. */
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { DesktopSettingsApi, DesktopSettingsView } from '../../../dsh-plugin-desktop/src/client/desktop-settings-api.ts'
import type { DesktopState } from '../desktop-contract.ts'
import {
  resolveServiceSettingsUrl,
  SERVICE_SETTINGS_CA_ROUTE,
  SERVICE_SETTINGS_COMMAND_ROUTE,
  SERVICE_SETTINGS_DIAGNOSTICS_ROUTE,
  SERVICE_SETTINGS_STATE_ROUTE,
  type ServiceSettingsCommand,
  type ServiceSettingsCommandResult,
  type ServiceSettingsPreferencePatch,
  type ServiceSettingsSnapshot,
  type ServiceSettingsStateResponse,
} from '../service-settings-contract.ts'
import type { DesktopNotificationSettings, DesktopShellSettings } from './DesktopSettingsSection.tsx'
import { projectSettings } from './settings-adapter.ts'

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
type DesktopConfigForm<T> = Pick<ConfigForm<T>, 'getSnapshot' | 'subscribe' | 'set'>

function parseContentDispositionFilename(header: string | null): string {
  if (!header) return 'dsh-diagnostics.json'
  const match = /filename\*=UTF-8''([^;]+)|filename="([^"]+)"|filename=([^;\s]+)/iu.exec(header)
  if (!match) return 'dsh-diagnostics.json'
  const raw = match[1] ?? match[2] ?? match[3] ?? ''
  if (!raw) return 'dsh-diagnostics.json'
  try {
    return match[1] ? decodeURIComponent(raw) : raw
  } catch {
    return raw
  }
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: unknown }
    if (typeof body?.error === 'string' && body.error.trim().length > 0) return body.error
  } catch {
    // Non-JSON error body falls back to HTTP status.
  }
  return `Service settings request failed (${String(response.status)})`
}

/** Same-origin authenticated HTTP client for the Host's Service settings routes. */
export class ServiceSettingsClient {
  constructor(
    private readonly fetchImpl: FetchLike = globalThis.fetch.bind(globalThis),
    private readonly baseURI?: string,
  ) {}

  url(route: string): string {
    return resolveServiceSettingsUrl(route, this.baseURI)
  }

  async fetchState(): Promise<ServiceSettingsStateResponse> {
    const response = await this.fetchImpl(this.url(SERVICE_SETTINGS_STATE_ROUTE), {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    })
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return { available: false }
    }
    if (!response.ok) throw new Error(await readErrorMessage(response))
    const body = await response.json() as Partial<ServiceSettingsStateResponse> | null
    if (!body || body.available !== true) return { available: false }
    return body as ServiceSettingsSnapshot
  }

  async runCommand(command: ServiceSettingsCommand): Promise<ServiceSettingsCommandResult> {
    const response = await this.fetchImpl(this.url(SERVICE_SETTINGS_COMMAND_ROUTE), {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(command),
    })
    if (!response.ok) throw new Error(await readErrorMessage(response))
    const body = await response.json() as Partial<ServiceSettingsCommandResult> | null
    return {
      ok: true,
      ...(body?.restartRequired ? { restartRequired: true } : {}),
    }
  }

  async downloadDiagnostics(): Promise<{ blob: Blob; filename: string }> {
    const response = await this.fetchImpl(this.url(SERVICE_SETTINGS_DIAGNOSTICS_ROUTE), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) throw new Error(await readErrorMessage(response))
    const filename = parseContentDispositionFilename(response.headers.get('content-disposition'))
    return { blob: await response.blob(), filename }
  }

  caDownloadUrl(): string {
    return this.url(SERVICE_SETTINGS_CA_ROUTE)
  }
}

/** Copy text in a browser, falling back to `execCommand('copy')` on plain-HTTP origins where `navigator.clipboard` is absent. */
export async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      // Fall through to textarea copy for insecure origins or restricted clipboard permissions.
    }
  }
  if (typeof document === 'undefined' || !document.body) {
    throw new Error('Clipboard is unavailable')
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.readOnly = true
  textarea.setAttribute('aria-hidden', 'true')
  textarea.style.position = 'fixed'
  textarea.style.top = '-9999px'
  textarea.style.left = '-9999px'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  try {
    textarea.focus()
    textarea.select()
    textarea.setSelectionRange(0, text.length)
    const copied = document.execCommand('copy')
    if (!copied) throw new Error('Clipboard copy failed')
  } finally {
    textarea.remove()
  }
}

/** Trigger a browser file download from an in-memory Blob. */
export function triggerBrowserDownload(blob: Blob, filename: string): void {
  if (typeof document === 'undefined' || !document.body || typeof URL.createObjectURL !== 'function') return
  const objectUrl = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = objectUrl
  link.download = filename
  link.style.display = 'none'
  document.body.appendChild(link)
  try {
    link.click()
  } finally {
    link.remove()
    setTimeout(() => { URL.revokeObjectURL(objectUrl) }, 1000)
  }
}

const DEFAULT_NOTIFICATIONS: DesktopNotificationSettings = {
  enabled: false,
  notifyOnTurnCompletion: false,
  notifyOnTurnFailure: false,
  notifyOnJobCompletion: false,
  notifyOnJobFailure: false,
  notifyOnScheduleCompletion: false,
  notifyOnScheduleFailure: false,
}

/**
 * Adapts the browser-safe HTTP `ServiceSettingsClient` to the shared `DesktopSettingsSection`
 * and `useDesktopState` interfaces while enforcing the narrow browser preference allowlist.
 */
export class ServiceSettingsAdapter {
  private current: ServiceSettingsSnapshot | undefined
  private listeners = new Set<() => void>()
  private tail: Promise<unknown> = Promise.resolve()
  private reading: Promise<ServiceSettingsSnapshot> | undefined
  private shellSnapshot: ConfigFormSnapshot<DesktopShellSettings> = this.formSnapshot()
  private notificationSnapshot: ConfigFormSnapshot<DesktopNotificationSettings> = this.formSnapshot(DEFAULT_NOTIFICATIONS, false)

  constructor(readonly client: ServiceSettingsClient, initialSnapshot?: ServiceSettingsSnapshot) {
    if (initialSnapshot) this.applySnapshot(initialSnapshot)
  }

  getSnapshot = (): DesktopState | undefined => this.current?.state
  getServiceSnapshot = (): ServiceSettingsSnapshot | undefined => this.current
  getViewSnapshot = (): DesktopSettingsView | undefined =>
    this.current ? projectSettings(this.current.state, this.current.browserLinks) : undefined

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  readonly desktopSettings: DesktopConfigForm<DesktopShellSettings> = {
    getSnapshot: () => this.shellSnapshot,
    subscribe: this.subscribe,
    set: (field: string, value: unknown) => this.setShellField(field, value),
  }

  readonly notificationSettings: DesktopConfigForm<DesktopNotificationSettings> = {
    getSnapshot: () => this.notificationSnapshot,
    subscribe: this.subscribe,
    set: () => Promise.reject(new Error('Desktop notifications are unavailable in the browser')),
  }

  private formSnapshot<T>(value?: T, writable = false): ConfigFormSnapshot<T> {
    return { status: value ? 'ready' : 'loading', value, base: undefined, user: undefined, revision: undefined, writable }
  }

  private applySnapshot(snapshot: ServiceSettingsSnapshot): void {
    if (JSON.stringify(snapshot) === JSON.stringify(this.current)) return
    const previous = this.current
    this.current = snapshot
    const state = snapshot.state
    const p = state.preferences
    const shellWritable = !state.safeMode && !state.busy
    const nextShell: DesktopShellSettings = {
      mode: 'compatibility',
      macosMaterial: p.macosMaterial,
      windowsMaterial: p.windowsMaterial,
      linuxMaterial: p.linuxMaterial,
      linuxHideTitlebar: p.linuxHideTitlebar === true,
      port: p.port,
      openBrowser: true,
      networkExposure: p.networkExposure,
      developerLogging: p.developerLogging,
      logLevel: p.logLevel,
      sidebarFooterCompat: p.sidebarFooterCompat ?? true,
      sidebarFooterBalanced: p.sidebarFooterBalanced ?? true,
    }
    if (!previous || this.shellSnapshot.writable !== shellWritable || JSON.stringify(this.shellSnapshot.value) !== JSON.stringify(nextShell)) {
      this.shellSnapshot = this.formSnapshot(nextShell, shellWritable)
    }
    for (const listener of this.listeners) listener()
  }

  refreshSnapshot = (): Promise<ServiceSettingsSnapshot> => this.reading ??= this.client.fetchState().then(result => {
    if (!result.available) throw new Error('Service settings are unavailable')
    this.applySnapshot(result)
    return result
  }).finally(() => { this.reading = undefined })

  refresh = (): Promise<DesktopState> => this.refreshSnapshot().then(snapshot => snapshot.state)

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation)
    this.tail = next.catch(() => {})
    return next
  }

  private async settle(): Promise<ServiceSettingsSnapshot> {
    await this.reading?.catch(() => {})
    return this.refreshSnapshot()
  }

  command = (command: ServiceSettingsCommand, settleAfter = command.type !== 'switch' && command.type !== 'restart' && command.type !== 'restart-app'): Promise<ServiceSettingsCommandResult> =>
    this.enqueue(async () => {
      try {
        return await this.client.runCommand(command)
      } finally {
        if (settleAfter) await this.settle().catch(() => {})
      }
    })

  savePreferences = (patch: ServiceSettingsPreferencePatch): Promise<void> =>
    this.command({ type: 'preferences', preferences: patch }, true).then(() => {})

  downloadDiagnostics = (): Promise<{ blob: Blob; filename: string }> =>
    this.client.downloadDiagnostics()

  caDownloadUrl = (): string => this.client.caDownloadUrl()

  private setShellField(field: string, value: unknown): Promise<boolean> {
    if (field === 'networkExposure' && (value === 'loopback' || value === 'lan')) {
      return this.savePreferences({ networkExposure: value }).then(() => true)
    }
    if (field === 'developerLogging' && typeof value === 'boolean') {
      return this.savePreferences({ developerLogging: value, logLevel: value ? 'debug' : 'info' }).then(() => true)
    }
    if (field === 'logLevel' && (value === 'debug' || value === 'info' || value === 'warn' || value === 'error')) {
      return this.savePreferences({ logLevel: value }).then(() => true)
    }
    return Promise.reject(new Error('Unsupported browser service preference'))
  }

  private async readSettings(): Promise<DesktopSettingsView> {
    const snapshot = await this.refreshSnapshot()
    return projectSettings(snapshot.state, snapshot.browserLinks)
  }

  readonly api: DesktopSettingsApi = {
    read: () => this.readSettings(),
    createProfile: async name => {
      await this.command({ type: 'create', name }, true)
      return this.readSettings()
    },
    deleteProfile: async name => {
      await this.command({ type: 'delete', name }, true)
      return this.readSettings()
    },
    selectProfile: async name => {
      const result = await this.command({ type: 'switch', name }, false)
      return { accepted: true, restartRequired: result.restartRequired ?? true }
    },
    selectMarket: async () => { throw new Error('Manage markets in the Plugins page') },
    copyBrowser: url => copyTextToClipboard(url),
    openTerminal: async () => { throw new Error('Terminal is unavailable in the browser') },
    restart: async () => { await this.command({ type: 'restart-app' }, false) },
    restartToRecovery: async () => { throw new Error('Recovery window is unavailable in the browser') },
    reloadRenderer: async () => { if (typeof window !== 'undefined') window.location.reload() },
    toggleDeveloperTools: async () => { throw new Error('Developer Tools are unavailable in the browser') },
    checkForUpdates: async () => { await this.command({ type: 'check-updates' }, true) },
    exportDiagnostics: async () => {
      const { blob, filename } = await this.downloadDiagnostics()
      triggerBrowserDownload(blob, filename)
    },
  }
}

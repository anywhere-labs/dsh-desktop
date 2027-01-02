/**
 * Browser-safe service settings contract shared by the Electron shell, the Host HTTP bridge, and the browser client.
 * Keeps Electron-only controls (native windows, tray, file dialogs, DevTools, recovery window) out of browser scope.
 */
import type { DesktopBrowserLinks, DesktopPreferences, DesktopState } from './desktop-contract.ts'
import { isHostStartupTimeout, type HostStartupTimeout } from './host-startup-limit.ts'

export const SERVICE_SETTINGS_BASE_ROUTE = '/api/desktop-next/service-settings'
export const SERVICE_SETTINGS_STATE_ROUTE = `${SERVICE_SETTINGS_BASE_ROUTE}/state`
export const SERVICE_SETTINGS_COMMAND_ROUTE = `${SERVICE_SETTINGS_BASE_ROUTE}/command`
export const SERVICE_SETTINGS_DIAGNOSTICS_ROUTE = `${SERVICE_SETTINGS_BASE_ROUTE}/diagnostics`
export const SERVICE_SETTINGS_CA_ROUTE = `${SERVICE_SETTINGS_BASE_ROUTE}/ca`

/** Resolve a Host logical API path against the document base so subpath reverse proxies (e.g. `/dsh-beta/`) work. */
export function resolveServiceSettingsUrl(route: string, baseURI?: string): string {
  const base = baseURI ?? (typeof document === 'undefined' ? undefined : document.baseURI)
  if (typeof base === 'string' && /^(?:https?|dsh-app):/iu.test(base)) {
    return new URL(route.replace(/^\/+/u, ''), base).href
  }
  return route
}

/** Narrow preference subset editable from an ordinary browser without risking native-only or lockout settings. */
export interface ServiceSettingsPreferencePatch {
  readonly networkExposure?: DesktopPreferences['networkExposure']
  readonly developerLogging?: boolean
  readonly logLevel?: DesktopPreferences['logLevel']
  readonly hostStartupTimeout?: HostStartupTimeout
}

/** Browser-safe operations executed by the Electron shell without native modal dialogs or OS file managers. */
export type ServiceSettingsCommand =
  | { readonly type: 'preferences'; readonly preferences: ServiceSettingsPreferencePatch }
  | { readonly type: 'create'; readonly name: string }
  | { readonly type: 'delete'; readonly name: string }
  | { readonly type: 'switch'; readonly name: string }
  | { readonly type: 'restart' }
  | { readonly type: 'restart-app' }
  | { readonly type: 'check-updates' }

export interface ServiceSettingsCommandResult {
  readonly ok: true
  readonly restartRequired?: boolean
}

export interface ServiceSettingsSnapshot {
  readonly available: true
  readonly displayless: boolean
  readonly state: DesktopState
  readonly browserLinks: DesktopBrowserLinks
  readonly canExportCa: boolean
}

export type ServiceSettingsStateResponse =
  | { readonly available: false }
  | ServiceSettingsSnapshot

export interface ServiceSettingsDiagnosticsExport {
  readonly file: string
  readonly filename: string
}

export interface ServiceSettingsCaExport {
  readonly certificate: string | null
  readonly filename: string
}

export type ServiceSettingsHostAction =
  | { readonly action: 'state' }
  | { readonly action: 'command'; readonly command: ServiceSettingsCommand }
  | { readonly action: 'diagnostics' }
  | { readonly action: 'ca' }

const ALLOWED_PREFERENCE_KEYS = new Set(['networkExposure', 'developerLogging', 'logLevel', 'hostStartupTimeout'])
const ALLOWED_LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error'])
const PROFILE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const RESERVED_PROFILE_NAME = /^(?:node_modules|con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePreferencePatch(value: unknown): ServiceSettingsPreferencePatch {
  if (!isPlainObject(value)) throw new Error('Invalid service settings preferences')
  const keys = Object.keys(value)
  if (keys.length === 0 || keys.some(key => !ALLOWED_PREFERENCE_KEYS.has(key))) {
    throw new Error('Unsupported service settings preference')
  }
  const patch: {
    networkExposure?: DesktopPreferences['networkExposure']
    developerLogging?: boolean
    logLevel?: DesktopPreferences['logLevel']
    hostStartupTimeout?: HostStartupTimeout
  } = {}
  if ('networkExposure' in value) {
    if (value.networkExposure !== 'loopback' && value.networkExposure !== 'lan') {
      throw new Error('Invalid network exposure')
    }
    patch.networkExposure = value.networkExposure
  }
  if ('developerLogging' in value) {
    if (typeof value.developerLogging !== 'boolean') throw new Error('Invalid developerLogging value')
    patch.developerLogging = value.developerLogging
  }
  if ('logLevel' in value) {
    if (typeof value.logLevel !== 'string' || !ALLOWED_LOG_LEVELS.has(value.logLevel)) {
      throw new Error('Invalid logLevel value')
    }
    patch.logLevel = value.logLevel as DesktopPreferences['logLevel']
  }
  if ('hostStartupTimeout' in value) {
    if (!isHostStartupTimeout(value.hostStartupTimeout)) throw new Error('Invalid hostStartupTimeout value')
    patch.hostStartupTimeout = value.hostStartupTimeout
  }
  return patch
}

function parseProfileTarget(value: unknown): string {
  if (typeof value !== 'string' || !PROFILE_NAME_PATTERN.test(value) || RESERVED_PROFILE_NAME.test(value)) {
    throw new Error('Invalid profile name')
  }
  return value
}

/** Validate a browser-originated service settings command against the explicit allowlist. */
export function parseServiceSettingsCommand(value: unknown): ServiceSettingsCommand {
  if (!isPlainObject(value) || typeof value.type !== 'string') {
    throw new Error('Invalid service settings command')
  }
  switch (value.type) {
    case 'preferences':
      return { type: 'preferences', preferences: parsePreferencePatch(value.preferences) }
    case 'create':
    case 'delete':
    case 'switch':
      return { type: value.type, name: parseProfileTarget(value.name) }
    case 'restart':
    case 'restart-app':
    case 'check-updates':
      return { type: value.type }
    default:
      throw new Error('Unsupported service settings command')
  }
}

/** Validate the action payload carried over Host ↔ Main IPC. */
export function isServiceSettingsHostAction(value: unknown): value is ServiceSettingsHostAction {
  if (!isPlainObject(value) || typeof value.action !== 'string') return false
  if (value.action === 'state' || value.action === 'diagnostics' || value.action === 'ca') return true
  if (value.action !== 'command') return false
  try {
    parseServiceSettingsCommand(value.command)
    return true
  } catch {
    return false
  }
}

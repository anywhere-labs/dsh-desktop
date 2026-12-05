/** Startup theme resolution before the Host boots; mirrors NativeLocaleStore without loading plugins. */
import { join } from 'node:path'
import { parseDocument } from 'yaml'
import { atomicJson, readPrivateFile } from './private-files.ts'

export type ThemeSource = 'light' | 'dark' | 'system'

export function isThemeSource(value: unknown): value is ThemeSource {
  return value === 'light' || value === 'dark' || value === 'system'
}

export interface NativeThemeReader {
  readonly shouldUseDarkColors?: unknown
}

/**
 * Safely query whether the native theme currently resolves to dark.
 * Detection failures or non-boolean readings fall back to light (`false`).
 */
export function safeNativeThemeDark(theme: NativeThemeReader): boolean {
  try {
    return theme.shouldUseDarkColors === true
  } catch {
    return false
  }
}

/**
 * Resolve whether the active theme source displays as dark in native chrome.
 * Explicit `'light'`/`'dark'` choices take precedence; `'system'` follows the OS
 * and defaults to light (`false`) when system detection fails.
 */
export function isEffectiveDark(source: ThemeSource, theme: NativeThemeReader): boolean {
  if (source === 'dark') return true
  if (source === 'light') return false
  return safeNativeThemeDark(theme)
}

/**
 * Choose the theme directive embedded into the pre-Host loading document.
 * Explicit `'light'`/`'dark'` choices lock the loading screen to white/black;
 * `'system'` follows the OS color scheme when native detection is available,
 * and falls back to `'light'` when system theme detection fails.
 */
export function resolveLoadingTheme(
  source: ThemeSource,
  theme: NativeThemeReader,
  synced = true,
): ThemeSource {
  if (source === 'light' || source === 'dark') return source
  if (!synced) return 'light'
  try {
    return typeof theme.shouldUseDarkColors === 'boolean' ? 'system' : 'light'
  } catch {
    return 'light'
  }
}

type PatchLookup =
  | { readonly state: 'found'; readonly preference: ThemeSource }
  | { readonly state: 'custom' }
  | { readonly state: 'absent' }
  | { readonly state: 'broken' }

function readPatchPreference(path: string): PatchLookup {
  let text: string | undefined
  try {
    text = readPrivateFile(path)
  } catch {
    return { state: 'broken' }
  }
  if (text === undefined) return { state: 'absent' }
  try {
    const document = parseDocument(text, { logLevel: 'silent' })
    if (document.errors.length > 0) return { state: 'broken' }
    const rows: unknown = document.toJS({ maxAliasCount: 100 })
    if (!Array.isArray(rows)) return { state: 'broken' }
    let state: 'absent' | 'found' | 'custom' = 'absent'
    let preference: ThemeSource | undefined
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue
      const entry = row as Record<string, unknown>
      if (entry.id !== 'ui-theme') continue
      if (entry.disabled === true) {
        state = 'absent'
        preference = undefined
        continue
      }
      if (!Object.hasOwn(entry, 'config')) continue
      const config = entry.config
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        state = 'absent'
        preference = undefined
        continue
      }
      if (!Object.hasOwn(config, 'preference')) {
        state = 'found'
        preference = 'system'
        continue
      }
      const raw = (config as Record<string, unknown>).preference
      if (isThemeSource(raw)) {
        state = 'found'
        preference = raw
      } else if (typeof raw === 'string' && raw.trim() !== '') {
        state = 'custom'
        preference = undefined
      } else {
        state = 'found'
        preference = 'system'
      }
    }
    if (state === 'found' && preference !== undefined) return { state: 'found', preference }
    if (state === 'custom') return { state: 'custom' }
    return { state: 'absent' }
  } catch {
    return { state: 'broken' }
  }
}

function readLegacySettingsPreference(home: string): ThemeSource | undefined {
  let text: string | undefined
  try {
    text = readPrivateFile(join(home, 'settings.yaml'))
  } catch {
    return undefined
  }
  if (text === undefined) return undefined
  try {
    const document = parseDocument(text, { logLevel: 'silent' })
    if (document.errors.length > 0) return undefined
    const parsed: unknown = document.toJS({ maxAliasCount: 100 })
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const section = (parsed as Record<string, unknown>)['ui-theme']
    if (!section || typeof section !== 'object' || Array.isArray(section)) return undefined
    const preference = (section as Record<string, unknown>).preference
    return isThemeSource(preference) ? preference : undefined
  } catch {
    return undefined
  }
}

export class NativeThemeStore {
  constructor(private readonly home: string) {}
  private get file(): string { return join(this.home, 'desktop-theme.json') }
  private read(): Record<string, ThemeSource> {
    try {
      const value: unknown = JSON.parse(readPrivateFile(this.file, 64 * 1024) ?? '{}')
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
      return Object.fromEntries(Object.entries(value).filter(([, source]) => isThemeSource(source))) as Record<string, ThemeSource>
    } catch { return {} }
  }
  /**
   * Resolve the startup theme source for a profile without booting plugins or evaluating YAML expressions.
   * First-time installs and profiles without an explicit theme override default to `'system'`.
   */
  resolve(profile: string): ThemeSource {
    const homePatch = readPatchPreference(join(this.home, 'cordis.patch.yml'))
    if (homePatch.state === 'found') return homePatch.preference
    if (homePatch.state === 'custom' || homePatch.state === 'broken') {
      return this.read()[profile] ?? 'system'
    }
    const profilePatch = readPatchPreference(join(this.home, 'profiles', profile, 'cordis.patch.yml'))
    if (profilePatch.state === 'found') return profilePatch.preference
    if (profilePatch.state === 'custom' || profilePatch.state === 'broken') {
      return this.read()[profile] ?? 'system'
    }
    return readLegacySettingsPreference(this.home) ?? 'system'
  }
  remember(profile: string, source: unknown): void {
    if (!isThemeSource(source)) return
    const saved = this.read()
    if (saved[profile] === source) return
    atomicJson(this.file, { ...saved, [profile]: source })
  }
}

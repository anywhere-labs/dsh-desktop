import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
  NativeThemeStore,
  isEffectiveDark,
  isThemeSource,
  resolveLoadingTheme,
  safeNativeThemeDark,
} from '../src/native-theme.ts'

const homes: string[] = []
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'next-theme-'))
  homes.push(home)
  const profile = join(home, 'profiles', 'work')
  mkdirSync(profile, { recursive: true })
  return {
    home,
    homePatch: join(home, 'cordis.patch.yml'),
    patch: join(profile, 'cordis.patch.yml'),
    store: new NativeThemeStore(home),
  }
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

it('defaults to system on first install when no theme preference exists', () => {
  const { store } = fixture()
  expect(store.resolve('work')).toBe('system')
  expect(store.resolve('desktop')).toBe('system')
})

it('reads explicit light, dark, and system preferences from profile patches without evaluating YAML expressions', () => {
  const { patch, store } = fixture()
  writeFileSync(patch, '- id: ui-theme\n  config: { preference: dark }\n- id: other\n  disabled: !!js "throw new Error(\'never execute\')"\n')
  expect(store.resolve('work')).toBe('dark')
  writeFileSync(patch, '- id: ui-theme\n  config: { preference: light }\n')
  expect(store.resolve('work')).toBe('light')
  writeFileSync(patch, '- id: ui-theme\n  config: { preference: system }\n')
  expect(store.resolve('work')).toBe('system')
})

it('applies home patch overrides over profile patches and resets to system when a later patch replaces config without preference', () => {
  const { homePatch, patch, store } = fixture()
  writeFileSync(patch, '- id: ui-theme\n  config: { preference: dark }\n')
  writeFileSync(homePatch, '- id: ui-theme\n  config: { preference: light }\n')
  expect(store.resolve('work')).toBe('light')
  writeFileSync(homePatch, '- id: ui-theme\n  config: { fontSize: 16 }\n')
  expect(store.resolve('work')).toBe('system')
})

it('returns to system when a valid profile patch removes ui-theme even if an older theme was remembered', () => {
  const { patch, store } = fixture()
  store.remember('work', 'dark')
  writeFileSync(patch, '[]\n')
  expect(store.resolve('work')).toBe('system')
})

it('uses the remembered scheme for custom themes and damaged patch YAML while tolerating damaged cache files', () => {
  const { home, patch, store } = fixture()
  store.remember('work', 'dark')
  writeFileSync(patch, '- id: ui-theme\n  config: { preference: midnight-custom }\n')
  expect(store.resolve('work')).toBe('dark')
  writeFileSync(patch, '[]\nbroken: [\n')
  expect(new NativeThemeStore(home).resolve('work')).toBe('dark')
  expect(readFileSync(patch, 'utf8')).toBe('[]\nbroken: [\n')
  expect(new NativeThemeStore(home).resolve('other')).toBe('system')

  writeFileSync(join(home, 'desktop-theme.json'), '{bad json')
  expect(store.resolve('work')).toBe('system')
  store.remember('work', 'invalid-theme')
  expect(store.resolve('work')).toBe('system')
})

it('reads legacy settings.yaml before the Host imports it', () => {
  const { home, store } = fixture()
  writeFileSync(join(home, 'settings.yaml'), 'ui-theme:\n  preference: dark\n')
  expect(store.resolve('work')).toBe('dark')
})

it('validates theme sources and falls back to light when system theme detection fails', () => {
  expect(isThemeSource('light')).toBe(true)
  expect(isThemeSource('dark')).toBe(true)
  expect(isThemeSource('system')).toBe(true)
  expect(isThemeSource('auto')).toBe(false)

  const brokenTheme = { get shouldUseDarkColors(): boolean { throw new Error('portal unavailable') } }
  const missingTheme = { shouldUseDarkColors: undefined }
  expect(safeNativeThemeDark({ shouldUseDarkColors: true })).toBe(true)
  expect(safeNativeThemeDark({ shouldUseDarkColors: false })).toBe(false)
  expect(safeNativeThemeDark(brokenTheme)).toBe(false)
  expect(safeNativeThemeDark(missingTheme)).toBe(false)

  expect(isEffectiveDark('light', { shouldUseDarkColors: true })).toBe(false)
  expect(isEffectiveDark('dark', { shouldUseDarkColors: false })).toBe(true)
  expect(isEffectiveDark('system', { shouldUseDarkColors: true })).toBe(true)
  expect(isEffectiveDark('system', { shouldUseDarkColors: false })).toBe(false)
  expect(isEffectiveDark('system', brokenTheme)).toBe(false)

  expect(resolveLoadingTheme('light', { shouldUseDarkColors: true })).toBe('light')
  expect(resolveLoadingTheme('dark', { shouldUseDarkColors: false })).toBe('dark')
  expect(resolveLoadingTheme('system', { shouldUseDarkColors: true })).toBe('system')
  expect(resolveLoadingTheme('system', { shouldUseDarkColors: false })).toBe('system')
  expect(resolveLoadingTheme('system', brokenTheme)).toBe('light')
  expect(resolveLoadingTheme('system', missingTheme)).toBe('light')
  expect(resolveLoadingTheme('system', { shouldUseDarkColors: true }, false)).toBe('light')
})

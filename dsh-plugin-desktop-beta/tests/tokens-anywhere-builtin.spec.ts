import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { composeEntries } from '@deepseek-ai/dsh-app-boot'
import { PluginManager } from '@deepseek-ai/dsh-plugin-manager'
import { afterEach, describe, expect, it } from 'vitest'
import { NextProfiles, TOKENS_ANYWHERE_PACKAGE, loadNextProfile } from '../src/profiles.ts'

const PACKAGE_JSON = resolve(import.meta.dirname, '..', 'package.json')

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function createProfile(bundles: string[] = []): string {
  const dir = tempDir('dsh-tokens-builtin-profile-')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-test',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles } },
  }, null, 2))
  return dir
}

function createManager(profileDir: string, installAnchor: string): PluginManager {
  const ctx = new Context()
  ;(ctx as any).loader = { entries: () => [] }
  ;(ctx as any).profileContext = {
    name: 'test',
    dir: profileDir,
    installAnchor,
    patchPath: join(profileDir, 'cordis.patch.yml'),
    startedBundles: [],
  }
  return new PluginManager(ctx, PluginManager.Config({}))
}

describe('Desktop built-in Tokens Anywhere bundle', () => {
  it('ships Tokens Anywhere as an installation optional bundle with localized metadata and detail docs', async () => {
    const profileDir = createProfile()
    const manager = createManager(profileDir, PACKAGE_JSON)
    const bundles = await manager.listBundles()
    const entry = bundles.find(item => item.name === TOKENS_ANYWHERE_PACKAGE)
    expect(entry).toBeDefined()
    expect(entry?.official).toBe(true)
    expect(entry?.optional).toBe(true)
    expect(entry?.installed).toBe(false)
    expect(entry?.enabled).toBe(false)
    expect(entry?.removable).toBe(false)
    expect(entry?.availability).toBe('installation')
    expect(entry?.installTarget).toBeUndefined()
    expect(entry?.error).toBeUndefined()
    expect(entry?.meta?.title).toEqual({ zh: 'Tokens Anywhere', en: 'Tokens Anywhere' })
    expect(entry?.rows.length).toBeGreaterThan(0)

    const zhDetail = await manager.readBundleDetail(TOKENS_ANYWHERE_PACKAGE, 'zh-CN')
    expect(zhDetail.status).toBe('found')
    if (zhDetail.status === 'found') expect(zhDetail.path).toBe('docs/DETAIL.zh.md')

    const enDetail = await manager.readBundleDetail(TOKENS_ANYWHERE_PACKAGE, 'en-US')
    expect(enDetail.status).toBe('found')
    if (enDetail.status === 'found') expect(enDetail.path).toBe('docs/DETAIL.md')
  })

  it('selects and composes Tokens Anywhere directly through onboarding, setFeatures, and recovery', async () => {
    const home = tempDir('dsh-tokens-builtin-onboarding-')
    const profiles = new NextProfiles(home)
    const dir = profiles.ensure('desktop')
    expect(profiles.features('desktop')).toEqual({ remoteControl: false, market: false })

    profiles.finishOnboarding('desktop', {
      features: { market: false, remoteControl: false, tokensAnywhere: true },
      computerUse: false,
    })
    expect(profiles.features('desktop')).toEqual({ remoteControl: false, market: false, tokensAnywhere: true })
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      dsh: { profile: { bundles: string[] }; desktopNextOnboarding?: Record<string, unknown> }
    }
    expect(manifest.dsh.profile.bundles).toContain(TOKENS_ANYWHERE_PACKAGE)
    expect(manifest.dsh.desktopNextOnboarding?.tokensAnywherePending).toBeUndefined()

    const profile = loadNextProfile(dir, home)
    const rows = composeEntries(profile.layers.map(layer => layer.patches))
    expect(rows.some(row => row.name === TOKENS_ANYWHERE_PACKAGE && !row.disabled)).toBe(true)

    profiles.setFeatures('desktop', { market: false, remoteControl: false })
    expect(profiles.features('desktop')).toEqual({ remoteControl: false, market: false })
    expect(composeEntries(loadNextProfile(dir, home).layers.map(layer => layer.patches))
      .some(row => row.name === TOKENS_ANYWHERE_PACKAGE && !row.disabled)).toBe(false)

    profiles.setFeatures('desktop', { market: false, remoteControl: false, tokensAnywhere: true })
    await profiles.recover('desktop')
    expect(profiles.features('desktop')).toEqual({ remoteControl: false, market: false })
  })
})

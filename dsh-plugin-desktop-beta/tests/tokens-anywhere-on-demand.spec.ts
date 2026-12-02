import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { PluginManager } from '@deepseek-ai/dsh-plugin-manager'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installTokensAnywhereOnboardingAutoInstall } from '../src/host/tokens-anywhere-shell.ts'
import { NextProfiles, consumePendingTokensAnywhereInstall } from '../src/profiles.ts'

const TOKENS_ANYWHERE = '@agents-anywhere/dsh-tokens-anywhere'
const PACKAGE_JSON = resolve(import.meta.dirname, '..', 'package.json')
const TOKENS_DIR = resolve(import.meta.dirname, '..', '..', 'dsh-tokens-anywhere')

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function createProfile(dependencies: Record<string, string> = {}, bundles: string[] = []): string {
  const dir = tempDir('dsh-on-demand-profile-')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-test',
    private: true,
    dependencies,
    dsh: { profile: { bundles } },
  }, null, 2))
  return dir
}

function createManager(profileDir: string, installAnchor: string): PluginManager {
  const ctx = new Context()
  ;(ctx as any).profileContext = {
    name: 'test',
    dir: profileDir,
    installAnchor,
    patchPath: join(profileDir, 'cordis.patch.yml'),
    startedBundles: [],
  }
  return new PluginManager(ctx, PluginManager.Config({}))
}

describe('Desktop on-demand Tokens Anywhere bundle', () => {
  it('offers link:<workspace> in a dev checkout and reads local detail before install', async () => {
    const profileDir = createProfile()
    const manager = createManager(profileDir, PACKAGE_JSON)
    const bundles = await manager.listBundles()
    const entry = bundles.find(item => item.name === TOKENS_ANYWHERE)
    expect(entry).toBeDefined()
    expect(entry?.official).toBe(false)
    expect(entry?.installed).toBe(false)
    expect(entry?.enabled).toBe(false)
    expect(entry?.availability).toBe('missing')
    expect(entry?.error).toBeUndefined()
    expect(entry?.meta?.title).toEqual({ zh: 'Tokens Anywhere', en: 'Tokens Anywhere' })
    expect(entry?.meta?.icon).toMatch(/^data:image\/svg\+xml;base64,/)
    expect(entry?.installTarget?.spec).toBe(`link:${realpathSync(TOKENS_DIR)}`)

    const detail = await manager.readBundleDetail(TOKENS_ANYWHERE, 'zh-CN')
    expect(detail.status).toBe('found')
    if (detail.status === 'found') expect(detail.path).toBe('docs/DETAIL.zh.md')
  })

  it('offers the npm latest spec in a packaged installAnchor without workspaceDir', async () => {
    const packagedDir = tempDir('dsh-on-demand-packaged-')
    const desktopManifest = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as {
      dsh: { onDemandBundles: unknown[]; profileOnlyBundles: string[] }
    }
    const installAnchor = join(packagedDir, 'package.json')
    writeFileSync(installAnchor, JSON.stringify({
      name: 'dsh-plugin-desktop-beta',
      private: true,
      dependencies: {},
      dsh: {
        profileOnlyBundles: desktopManifest.dsh.profileOnlyBundles,
        onDemandBundles: desktopManifest.dsh.onDemandBundles,
      },
    }, null, 2))
    const profileDir = createProfile()
    const manager = createManager(profileDir, installAnchor)
    const entry = (await manager.listBundles()).find(item => item.name === TOKENS_ANYWHERE)
    expect(entry).toBeDefined()
    expect(entry?.official).toBe(false)
    expect(entry?.installed).toBe(false)
    expect(entry?.availability).toBe('missing')
    expect(entry?.installTarget).toEqual({
      spec: `${TOKENS_ANYWHERE}@latest`,
      version: 'latest',
    })
  })

  it('drops installTarget and enables registry updates once installed in the profile, then returns to missing when removed', async () => {
    const packagedDir = tempDir('dsh-on-demand-installed-')
    const desktopManifest = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as {
      dsh: { onDemandBundles: unknown[]; profileOnlyBundles: string[] }
    }
    const installAnchor = join(packagedDir, 'package.json')
    writeFileSync(installAnchor, JSON.stringify({
      name: 'dsh-plugin-desktop-beta',
      private: true,
      dependencies: {},
      dsh: {
        profileOnlyBundles: desktopManifest.dsh.profileOnlyBundles,
        onDemandBundles: desktopManifest.dsh.onDemandBundles,
      },
    }, null, 2))

    const profileDir = createProfile({ [TOKENS_ANYWHERE]: '0.1.0' }, [TOKENS_ANYWHERE])
    const installedDir = join(profileDir, 'node_modules', TOKENS_ANYWHERE)
    mkdirSync(installedDir, { recursive: true })
    writeFileSync(join(installedDir, 'package.json'), JSON.stringify({
      name: TOKENS_ANYWHERE,
      version: '0.1.0',
      description: 'Tokens Anywhere',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }, null, 2))
    writeFileSync(join(installedDir, 'cordis.patch.yml'), '[]\n')

    const manager = createManager(profileDir, installAnchor)
    const installedEntry = (await manager.listBundles()).find(item => item.name === TOKENS_ANYWHERE)
    expect(installedEntry).toBeDefined()
    expect(installedEntry?.official).toBe(false)
    expect(installedEntry?.installed).toBe(true)
    expect(installedEntry?.enabled).toBe(true)
    expect(installedEntry?.availability).toBe('profile')
    expect(installedEntry?.removable).toBe(true)
    expect(installedEntry?.installTarget).toBeUndefined()
    expect(installedEntry?.update).toBe('registry')

    // Simulate uninstalling from the profile manifest: the bundle stays listed as missing with installTarget restored.
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-test',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: [] } },
    }, null, 2))
    const uninstalledEntry = (await manager.listBundles()).find(item => item.name === TOKENS_ANYWHERE)
    expect(uninstalledEntry).toBeDefined()
    expect(uninstalledEntry?.installed).toBe(false)
    expect(uninstalledEntry?.enabled).toBe(false)
    expect(uninstalledEntry?.availability).toBe('missing')
    expect(uninstalledEntry?.installTarget).toEqual({
      spec: `${TOKENS_ANYWHERE}@latest`,
      version: 'latest',
    })
  })

  it('queues one-shot on-demand install when enabled during onboarding before installation, and toggles directly once installed', async () => {
    const home = tempDir('dsh-on-demand-onboarding-')
    const profiles = new NextProfiles(home)
    const dir = profiles.ensure('desktop')
    expect(profiles.tokensAnywhereEnabled('desktop')).toBe(false)

    profiles.finishOnboarding('desktop', {
      features: { market: false, remoteControl: false },
      computerUse: false,
      tokensAnywhere: true,
    })
    const afterOnboarding = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      dsh: { profile: { bundles: string[] }; desktopNextOnboarding?: { tokensAnywherePending?: boolean } }
    }
    expect(afterOnboarding.dsh.profile.bundles).not.toContain(TOKENS_ANYWHERE)
    expect(afterOnboarding.dsh.desktopNextOnboarding?.tokensAnywherePending).toBe(true)

    const installBundle = vi.fn(async () => ({ application: 'applied' }))
    const setBundleEnabled = vi.fn(async () => ({ application: 'applied' }))
    const fakeCtx: any = {
      profileContext: { dir },
      pluginManager: {
        listBundles: vi.fn(async () => [{
          name: TOKENS_ANYWHERE,
          installed: false,
          enabled: false,
          installTarget: { spec: `${TOKENS_ANYWHERE}@latest`, version: 'latest' },
        }]),
        installBundle,
        setBundleEnabled,
      },
      inject: (_deps: string[], cb: (inner: any) => void) => { cb(fakeCtx) },
      effect: () => {},
    }
    installTokensAnywhereOnboardingAutoInstall(fakeCtx as Context)
    await vi.waitFor(() => { expect(installBundle).toHaveBeenCalledTimes(1) })
    expect(installBundle).toHaveBeenCalledWith(`${TOKENS_ANYWHERE}@latest`, { enabled: true, saveExact: true })
    expect(setBundleEnabled).not.toHaveBeenCalled()
    expect(consumePendingTokensAnywhereInstall(dir)).toBe(false)

    // Once installed in the Profile, onboarding toggles bundle selection directly without queuing another install.
    const installedManifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, any>
    installedManifest.dependencies = { ...(installedManifest.dependencies ?? {}), [TOKENS_ANYWHERE]: '0.1.0' }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(installedManifest, null, 2))
    profiles.finishOnboarding('desktop', {
      features: { market: false, remoteControl: false },
      computerUse: false,
      tokensAnywhere: true,
    })
    expect(profiles.tokensAnywhereEnabled('desktop')).toBe(true)
    expect(consumePendingTokensAnywhereInstall(dir)).toBe(false)

    profiles.finishOnboarding('desktop', {
      features: { market: false, remoteControl: false },
      computerUse: false,
      tokensAnywhere: false,
    })
    expect(profiles.tokensAnywhereEnabled('desktop')).toBe(false)
  })
})

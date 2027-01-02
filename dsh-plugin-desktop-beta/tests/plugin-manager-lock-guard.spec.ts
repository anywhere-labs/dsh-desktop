import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BundleInfo, ChangeResult, PluginUpdateResult } from '@deepseek-ai/dsh-plugin-manager'
import {
  installPluginManagerLockGuard,
  installProfileNativeAddonTracker,
  type GuardedPluginManager,
  type ProfileNativeAddonTracker,
} from '../src/host/plugin-manager-lock-guard.ts'
import { readPendingPluginOps } from '../src/pending-plugin-ops.ts'

const roots: string[] = []
function tempProfile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lock-guard-'))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeManifest(profileDir: string, manifest: Record<string, unknown>): void {
  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

function readManifest(profileDir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as Record<string, unknown>
}

function bundleEntry(overrides: Partial<BundleInfo> & { name: string }): BundleInfo {
  return {
    official: false,
    availability: 'profile',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    version: '0.3.17',
    update: 'registry',
    source: overrides.name,
    rows: [],
    overrides: [],
    ...overrides,
  }
}

function addonTracker(loadedFiles: readonly string[]): ProfileNativeAddonTracker {
  return {
    hasLoaded: () => loadedFiles.length > 0,
    loaded: () => loadedFiles,
    dispose: () => {},
  }
}

function epermResult(stage: ChangeResult['stage'], target: string): ChangeResult {
  return {
    changed: false,
    application: 'failed',
    stage,
    target,
    packageResult: {
      exitCode: 1,
      output: "[ERR_PNPM_EPERM] EPERM, Permission denied: 'lightningcss.win32-x64-msvc.node'",
      truncated: false,
      logPath: '/tmp/pnpm.log',
      kind: 'permission',
    },
    error: {
      code: 'operation-error',
      diagnostic: "[ERR_PNPM_EPERM] EPERM, Permission denied: 'lightningcss.win32-x64-msvc.node'",
    },
  }
}

describe('installProfileNativeAddonTracker', () => {
  it('tracks Windows .node loads inside profile node_modules, ignores outside and thrown calls, and restores dlopen', () => {
    const original = vi.fn((_mod: unknown, filename: string) => {
      if (filename.includes('broken.node')) throw new Error('load failed')
      return undefined
    })
    const target = { dlopen: original as (...args: unknown[]) => unknown }
    const tracker = installProfileNativeAddonTracker('C:\\Users\\Alice\\.dsh\\profiles\\desktop', {
      platform: 'win32',
      dlopenTarget: target,
    })

    // Outside profile node_modules
    target.dlopen({}, 'C:\\Program Files\\DSH\\resources\\native.node')
    expect(tracker.hasLoaded()).toBe(false)

    // Failed load inside profile node_modules
    expect(() => target.dlopen({}, 'c:\\users\\alice\\.dsh\\profiles\\desktop\\node_modules\\broken.node')).toThrow('load failed')
    expect(tracker.hasLoaded()).toBe(false)

    // Successful load inside profile node_modules (mixed case)
    const addon = 'c:\\users\\alice\\.dsh\\profiles\\desktop\\node_modules\\lightningcss-win32-x64-msvc\\lightningcss.win32-x64-msvc.node'
    target.dlopen({}, addon)
    expect(tracker.hasLoaded()).toBe(true)
    expect(tracker.loaded()).toEqual([addon])

    tracker.dispose()
    expect(target.dlopen).toBe(original)
  })
})

describe('installPluginManagerLockGuard', () => {
  it('always restores deleted bundles and cleans staging dirs on non-Windows removeBundle failure', async () => {
    const profileDir = tempProfile()
    const originalManifest = {
      name: 'test-profile',
      private: true,
      dependencies: { 'dsh-pet': '0.4.9' },
      dsh: { profile: { bundles: ['dsh-pet'] } },
    }
    writeManifest(profileDir, originalManifest)
    writeFileSync(join(profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')

    const manager: GuardedPluginManager = {
      listing: () => [bundleEntry({ name: 'dsh-pet', version: '0.4.9' })],
      removeBundle: vi.fn(async (): Promise<ChangeResult> => {
        writeManifest(profileDir, { ...originalManifest, dsh: { profile: { bundles: [] } } })
        writeFileSync(join(profileDir, 'pnpm-lock.yaml'), 'dirty\n')
        mkdirSync(join(profileDir, 'node_modules', 'dsh-pet_tmp_100_1'), { recursive: true })
        return {
          changed: true,
          application: 'failed',
          stage: 'remove',
          target: 'dsh-pet',
          error: { code: 'operation-error', diagnostic: 'pnpm crashed' },
        }
      }),
    }

    installPluginManagerLockGuard({
      pluginManager: manager,
      profileDir,
      nativeAddons: addonTracker([]),
      platform: 'darwin',
    })

    const result = await manager.removeBundle!('dsh-pet')
    expect(result.application).toBe('failed')
    expect(result.changed).toBe(false)
    expect(readManifest(profileDir)).toEqual(originalManifest)
    expect(readFileSync(join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe('lockfileVersion: 9.0\n')
    expect(existsSync(join(profileDir, 'node_modules', 'dsh-pet_tmp_100_1'))).toBe(false)
    expect(readPendingPluginOps(profileDir)).toBeUndefined()
  })

  it('defers removeBundle on Windows when a profile native addon is loaded', async () => {
    const profileDir = tempProfile()
    const originalManifest = {
      name: 'test-profile',
      private: true,
      dependencies: { 'dsh-pet': '0.4.9' },
      dsh: { profile: { bundles: ['dsh-pet'] } },
    }
    writeManifest(profileDir, originalManifest)

    const originalRemove = vi.fn(async (): Promise<ChangeResult> => ({
      changed: true,
      application: 'applied',
      stage: 'remove',
      target: 'dsh-pet',
    }))
    const log = vi.fn()
    const manager: GuardedPluginManager = {
      listing: () => [bundleEntry({ name: 'dsh-pet', version: '0.4.9' })],
      installedFrom: new Map([['dsh-pet', 'https://registry.npmmirror.com/']]),
      removeBundle: originalRemove,
    }

    installPluginManagerLockGuard({
      pluginManager: manager,
      profileDir,
      nativeAddons: addonTracker(['C:\\profile\\node_modules\\lightningcss.win32-x64-msvc.node']),
      platform: 'win32',
      now: () => new Date('2026-12-24T00:00:00.000Z'),
      log,
    })

    const result = await manager.removeBundle!('dsh-pet')
    expect(originalRemove).not.toHaveBeenCalled()
    expect(result).toEqual({
      changed: false,
      application: 'restart-required',
      restartReason: 'host-module',
      stage: 'remove',
      target: 'dsh-pet',
    })
    expect(readManifest(profileDir)).toEqual(originalManifest)
    expect(readPendingPluginOps(profileDir)?.operations).toEqual([
      {
        kind: 'remove',
        name: 'dsh-pet',
        registry: 'https://registry.npmmirror.com/',
        queuedAt: '2026-12-24T00:00:00.000Z',
        reason: 'native-addon-lock',
      },
    ])
    expect(log).toHaveBeenCalled()
  })

  it('delegates non-removable or non-installed removeBundle calls even with loaded addons', async () => {
    const profileDir = tempProfile()
    const originalRemove = vi.fn(async (name: string): Promise<ChangeResult> => ({
      changed: true,
      application: 'applied',
      stage: 'remove',
      target: name,
    }))
    const manager: GuardedPluginManager = {
      listing: only => [
        ...(only?.has('non-removable') ? [bundleEntry({ name: 'non-removable', removable: false })] : []),
        ...(only?.has('deselect-only') ? [bundleEntry({ name: 'deselect-only', installed: false, removable: true })] : []),
      ],
      removeBundle: originalRemove,
    }

    installPluginManagerLockGuard({
      pluginManager: manager,
      profileDir,
      nativeAddons: addonTracker(['C:\\profile\\node_modules\\lightningcss.win32-x64-msvc.node']),
      platform: 'win32',
    })

    await manager.removeBundle!('non-removable')
    await manager.removeBundle!('deselect-only')
    expect(originalRemove).toHaveBeenCalledTimes(2)
    expect(readPendingPluginOps(profileDir)).toBeUndefined()
  })

  it('preflights and defers valid updateBundle on Windows with loaded addon, rejecting invalid targets at check step', async () => {
    const profileDir = tempProfile()
    const originalUpdate = vi.fn()
    const checkRegistryUpdate = vi.fn(async (_name: string, version: string) => {
      if (version === '9.9.9') return { code: 'incompatible-version' as const }
      return { spec: `dsh-whale-widget@${version}`, registry: 'https://registry.npmjs.org/', saveExact: true }
    })
    const manager: GuardedPluginManager = {
      listing: () => [bundleEntry({ name: 'dsh-whale-widget', version: '0.3.17', update: 'registry', enabled: true })],
      checkRegistryUpdate,
      updateBundle: originalUpdate,
    }

    installPluginManagerLockGuard({
      pluginManager: manager,
      profileDir,
      nativeAddons: addonTracker(['C:\\profile\\node_modules\\lightningcss.win32-x64-msvc.node']),
      platform: 'win32',
      now: () => new Date('2026-12-24T00:00:00.000Z'),
    })

    const refused = await manager.updateBundle!('dsh-whale-widget', '9.9.9')
    expect(refused).toEqual({
      from: '0.3.17',
      to: '9.9.9',
      step: 'check',
      result: {
        changed: false,
        application: 'failed',
        stage: 'install',
        target: 'dsh-whale-widget',
        error: { code: 'incompatible-version' },
      },
    })
    expect(readPendingPluginOps(profileDir)).toBeUndefined()

    const deferred = await manager.updateBundle!('dsh-whale-widget', '0.4.2', { approvedBuilds: ['esbuild'] })
    expect(originalUpdate).not.toHaveBeenCalled()
    expect(deferred).toEqual({
      from: '0.3.17',
      to: '0.4.2',
      step: 'install',
      result: {
        changed: false,
        application: 'restart-required',
        restartReason: 'host-module',
        stage: 'install',
        target: 'dsh-whale-widget@0.4.2',
        bundle: 'dsh-whale-widget',
        version: '0.4.2',
      },
    })
    expect(readPendingPluginOps(profileDir)?.operations).toEqual([
      {
        kind: 'update',
        name: 'dsh-whale-widget',
        fromVersion: '0.3.17',
        toVersion: '0.4.2',
        spec: 'dsh-whale-widget@0.4.2',
        registry: 'https://registry.npmjs.org/',
        saveExact: true,
        enabled: true,
        approvedBuilds: ['esbuild'],
        queuedAt: '2026-12-24T00:00:00.000Z',
        reason: 'native-addon-lock',
      },
    ])
  })

  it('defers follow-up installBundle when the same package has a queued remove', async () => {
    const profileDir = tempProfile()
    const originalRemove = vi.fn()
    const originalInstall = vi.fn()
    const manager: GuardedPluginManager = {
      listing: () => [bundleEntry({ name: 'dsh-official', version: '1.0.0' })],
      removeBundle: originalRemove,
      installBundle: originalInstall,
    }

    installPluginManagerLockGuard({
      pluginManager: manager,
      profileDir,
      nativeAddons: addonTracker(['C:\\profile\\node_modules\\lightningcss.win32-x64-msvc.node']),
      platform: 'win32',
      now: () => new Date('2026-12-24T00:00:00.000Z'),
    })

    await manager.removeBundle!('dsh-official')
    const installResult = await manager.installBundle!('dsh-official@1.1.0', {
      expected: { name: 'dsh-official', version: '1.1.0' },
      saveExact: true,
      enabled: true,
    })

    expect(originalInstall).not.toHaveBeenCalled()
    expect(installResult).toEqual({
      changed: false,
      application: 'restart-required',
      restartReason: 'host-module',
      stage: 'install',
      target: 'dsh-official@1.1.0',
      bundle: 'dsh-official',
      version: '1.1.0',
      enabled: true,
    })
    expect(readPendingPluginOps(profileDir)?.operations.map(op => op.kind)).toEqual(['remove', 'install'])
  })

  it('catches online Windows ERR_PNPM_EPERM without loaded addon, rolls back, and queues remove/update/install', async () => {
    const profileDir = tempProfile()
    const originalManifest = {
      name: 'test-profile',
      private: true,
      dependencies: { 'dsh-pet': '0.4.9', '@tt-a1i/archify-dsh': '1.1.0' },
      dsh: { profile: { bundles: ['dsh-pet', '@tt-a1i/archify-dsh'] } },
    }
    writeManifest(profileDir, originalManifest)
    writeFileSync(join(profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')

    const manager: GuardedPluginManager = {
      listing: only => [
        ...(only?.has('dsh-pet') ? [bundleEntry({ name: 'dsh-pet', version: '0.4.9' })] : []),
        ...(only?.has('@tt-a1i/archify-dsh') ? [bundleEntry({ name: '@tt-a1i/archify-dsh', version: '1.1.0' })] : []),
      ],
      removeBundle: vi.fn(async (name: string) => {
        writeManifest(profileDir, { ...originalManifest, dsh: { profile: { bundles: [] } } })
        mkdirSync(join(profileDir, 'node_modules', 'lightningcss-win32-x64-msvc_tmp_10_2'), { recursive: true })
        return epermResult('remove', name)
      }),
      async updateBundle(name: string, version: string): Promise<PluginUpdateResult> {
        // Calls wrapped removeBundle internally while updateDepth > 0!
        const removal = await this.removeBundle!(name)
        return { from: '1.1.0', to: version, step: 'remove', result: removal }
      },
      installBundle: vi.fn(async (spec: string) => {
        mkdirSync(join(profileDir, 'node_modules', 'new-pkg_tmp_11_3'), { recursive: true })
        return epermResult('install', spec)
      }),
    }

    installPluginManagerLockGuard({
      pluginManager: manager,
      profileDir,
      nativeAddons: addonTracker([]),
      platform: 'win32',
      now: () => new Date('2026-12-24T00:00:00.000Z'),
    })

    // 1. Standalone remove hitting EPERM
    const rmResult = await manager.removeBundle!('dsh-pet')
    expect(rmResult.application).toBe('restart-required')
    expect(rmResult.restartReason).toBe('host-module')
    expect(readManifest(profileDir)).toEqual(originalManifest)
    expect(existsSync(join(profileDir, 'node_modules', 'lightningcss-win32-x64-msvc_tmp_10_2'))).toBe(false)

    // 2. Update calling inner removeBundle hitting EPERM -> queues UPDATE (not remove!)
    const upResult = await manager.updateBundle!('@tt-a1i/archify-dsh', '1.2.0')
    expect(upResult.step).toBe('install')
    expect(upResult.result.application).toBe('restart-required')
    expect(upResult.result.restartReason).toBe('host-module')
    expect(readManifest(profileDir)).toEqual(originalManifest)

    // 3. Install hitting EPERM
    const inResult = await manager.installBundle!('new-pkg@1.0.0', { saveExact: true })
    expect(inResult.application).toBe('restart-required')
    expect(inResult.restartReason).toBe('host-module')
    expect(existsSync(join(profileDir, 'node_modules', 'new-pkg_tmp_11_3'))).toBe(false)

    const queued = readPendingPluginOps(profileDir)
    expect(queued?.cleanupTmpDirs).toBe(true)
    expect(queued?.needsRepairInstall).toBe(true)
    expect(queued?.operations.map(op => [op.kind, 'name' in op ? op.name : op.spec])).toEqual([
      ['remove', 'dsh-pet'],
      ['update', '@tt-a1i/archify-dsh'],
      ['install', 'new-pkg'],
    ])
  })

  it('is idempotent when called twice on the same pluginManager instance', async () => {
    const profileDir = tempProfile()
    const removeFn = vi.fn(async (name: string): Promise<ChangeResult> => ({
      changed: true,
      application: 'applied',
      stage: 'remove',
      target: name,
    }))
    const manager: GuardedPluginManager = {
      listing: () => [bundleEntry({ name: 'dsh-pet' })],
      removeBundle: removeFn,
    }

    installPluginManagerLockGuard({
      pluginManager: manager,
      profileDir,
      nativeAddons: addonTracker([]),
      platform: 'win32',
    })
    const firstWrapped = manager.removeBundle

    installPluginManagerLockGuard({
      pluginManager: manager,
      profileDir,
      nativeAddons: addonTracker([]),
      platform: 'win32',
    })
    expect(manager.removeBundle).toBe(firstWrapped)

    await manager.removeBundle!('dsh-pet')
    expect(removeFn).toHaveBeenCalledTimes(1)
  })
})

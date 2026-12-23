import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProfilePnpmInvocation } from '@deepseek-ai/dsh-app-boot'
import {
  applyPendingPluginOpsOnStartup,
  cleanupPnpmTempDirs,
  enqueuePendingPluginOp,
  PENDING_PLUGIN_OPS_FILENAME,
  pendingPluginOpsPath,
  readPendingPluginOps,
} from '../src/pending-plugin-ops.ts'

const roots: string[] = []
function tempProfile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pending-ops-'))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const fakePnpm: ProfilePnpmInvocation = {
  command: 'node',
  args: ['pnpm.mjs', '--config.minimumReleaseAge=0'],
  env: {},
}

function writeManifest(profileDir: string, manifest: Record<string, unknown>): void {
  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

function readManifest(profileDir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as Record<string, unknown>
}

function writeInstalledPackage(profileDir: string, name: string, manifest: Record<string, unknown>): void {
  const dir = join(profileDir, 'node_modules', ...name.split('/'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

function spawnResult(status: number, stdout = '', stderr = '', error?: Error): SpawnSyncReturns<string> {
  return {
    pid: 1234,
    output: [null, stdout, stderr],
    stdout,
    stderr,
    status,
    signal: null,
    error,
  }
}

describe('pending-plugin-ops', () => {
  it('takes a zero-work fast path when no queue file exists', () => {
    const profileDir = tempProfile()
    const spawn = vi.fn()
    const result = applyPendingPluginOpsOnStartup({
      profileDir,
      pnpm: fakePnpm,
      spawn: spawn as unknown as typeof spawnSync,
    })
    expect(result).toEqual({ applied: 0, failed: 0, cleanedTmpDirs: 0, details: [] })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('cleans unscoped and scoped pnpm staging dirs without touching real packages or symlinks', () => {
    const profileDir = tempProfile()
    const modules = join(profileDir, 'node_modules')
    const realPkg = join(modules, 'lightningcss-win32-x64-msvc')
    const tmpUnscoped = join(modules, 'lightningcss-win32-x64-msvc_tmp_23148_4')
    const scopeDir = join(modules, '@tt-a1i')
    const realScoped = join(scopeDir, 'archify-dsh')
    const tmpScoped = join(scopeDir, 'archify-dsh_tmp_8068_8')
    const nonMatching = join(modules, 'keep_tmp_dir')
    const linkTarget = join(profileDir, 'external_target')
    const tmpSymlink = join(modules, 'linked_tmp_123_1')

    mkdirSync(realPkg, { recursive: true })
    mkdirSync(tmpUnscoped, { recursive: true })
    mkdirSync(realScoped, { recursive: true })
    mkdirSync(tmpScoped, { recursive: true })
    mkdirSync(nonMatching, { recursive: true })
    mkdirSync(linkTarget, { recursive: true })
    symlinkSync(linkTarget, tmpSymlink, 'dir')

    const removed = cleanupPnpmTempDirs(profileDir)
    expect(removed.sort()).toEqual(['@tt-a1i/archify-dsh_tmp_8068_8', 'lightningcss-win32-x64-msvc_tmp_23148_4'])
    expect(existsSync(tmpUnscoped)).toBe(false)
    expect(existsSync(tmpScoped)).toBe(false)
    expect(existsSync(realPkg)).toBe(true)
    expect(existsSync(realScoped)).toBe(true)
    expect(existsSync(nonMatching)).toBe(true)
    expect(existsSync(tmpSymlink)).toBe(true)
    expect(existsSync(linkTarget)).toBe(true)
  })

  it('coalesces queued operations accurately', () => {
    const profileDir = tempProfile()
    enqueuePendingPluginOp(profileDir, {
      kind: 'update',
      name: 'dsh-whale-widget',
      fromVersion: '0.3.17',
      toVersion: '0.4.0',
      spec: 'dsh-whale-widget@0.4.0',
      saveExact: true,
      enabled: true,
      queuedAt: '2026-12-24T00:00:00.000Z',
      reason: 'native-addon-lock',
    })
    enqueuePendingPluginOp(profileDir, {
      kind: 'update',
      name: 'dsh-whale-widget',
      fromVersion: '0.3.17',
      toVersion: '0.4.2',
      spec: 'dsh-whale-widget@0.4.2',
      saveExact: true,
      enabled: true,
      queuedAt: '2026-12-24T00:01:00.000Z',
      reason: 'native-addon-lock',
    })
    enqueuePendingPluginOp(profileDir, {
      kind: 'remove',
      name: 'dsh-pet',
      queuedAt: '2026-12-24T00:02:00.000Z',
      reason: 'native-addon-lock',
    })
    enqueuePendingPluginOp(profileDir, {
      kind: 'remove',
      name: 'dsh-pet',
      queuedAt: '2026-12-24T00:03:00.000Z',
      reason: 'windows-file-lock',
    })
    // Keep remove -> install for the same package
    enqueuePendingPluginOp(profileDir, {
      kind: 'install',
      name: 'dsh-pet',
      spec: 'dsh-pet@0.4.14',
      saveExact: true,
      enabled: true,
      queuedAt: '2026-12-24T00:04:00.000Z',
      reason: 'native-addon-lock',
    })
    // Replacing update with remove drops the update
    enqueuePendingPluginOp(profileDir, {
      kind: 'remove',
      name: 'dsh-whale-widget',
      queuedAt: '2026-12-24T00:05:00.000Z',
      reason: 'native-addon-lock',
    })

    const state = readPendingPluginOps(profileDir)
    expect(state?.operations.map(op => [op.kind, 'name' in op ? op.name : op.spec])).toEqual([
      ['remove', 'dsh-pet'],
      ['install', 'dsh-pet'],
      ['remove', 'dsh-whale-widget'],
    ])
  })

  it('applies a queued offline remove, updates bundles, and removes the queue file', () => {
    const profileDir = tempProfile()
    writeManifest(profileDir, {
      name: 'test-profile',
      private: true,
      dependencies: { 'dsh-pet': '0.4.9', 'dsh-other': '1.0.0' },
      dsh: { profile: { bundles: ['dsh-pet', 'dsh-other'] } },
    })
    enqueuePendingPluginOp(profileDir, {
      kind: 'remove',
      name: 'dsh-pet',
      queuedAt: '2026-12-24T00:00:00.000Z',
      reason: 'native-addon-lock',
    })

    const spawn = vi.fn((command: string, args: readonly string[]) => {
      expect(command).toBe('node')
      expect(args).toContain('--config.offline=true')
      expect(args).toContain('remove')
      expect(args).toContain('dsh-pet')
      writeManifest(profileDir, {
        name: 'test-profile',
        private: true,
        dependencies: { 'dsh-other': '1.0.0' },
        dsh: { profile: { bundles: ['dsh-pet', 'dsh-other'] } },
      })
      return spawnResult(0)
    })

    const result = applyPendingPluginOpsOnStartup({
      profileDir,
      pnpm: fakePnpm,
      spawn: spawn as unknown as typeof spawnSync,
    })

    expect(result.applied).toBe(1)
    expect(result.failed).toBe(0)
    expect(existsSync(pendingPluginOpsPath(profileDir))).toBe(false)
    expect(readManifest(profileDir)).toMatchObject({
      dependencies: { 'dsh-other': '1.0.0' },
      dsh: { profile: { bundles: ['dsh-other'] } },
    })
  })

  it('rolls back package.json and pnpm-lock.yaml and cleans staging dirs when deferred remove fails', () => {
    const profileDir = tempProfile()
    const originalManifest = {
      name: 'test-profile',
      private: true,
      dependencies: { 'dsh-pet': '0.4.9' },
      dsh: { profile: { bundles: ['dsh-pet'] } },
    }
    writeManifest(profileDir, originalManifest)
    writeFileSync(join(profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    enqueuePendingPluginOp(profileDir, {
      kind: 'remove',
      name: 'dsh-pet',
      queuedAt: '2026-12-24T00:00:00.000Z',
      reason: 'windows-file-lock',
    })

    const spawn = vi.fn(() => {
      writeManifest(profileDir, {
        name: 'test-profile',
        private: true,
        dependencies: { 'dsh-pet': '0.4.9' },
        dsh: { profile: { bundles: [] } },
      })
      writeFileSync(join(profileDir, 'pnpm-lock.yaml'), 'corrupted\n')
      mkdirSync(join(profileDir, 'node_modules', 'dsh-pet_tmp_99_1'), { recursive: true })
      return spawnResult(1, '', 'ERR_PNPM_EPERM')
    })

    const result = applyPendingPluginOpsOnStartup({
      profileDir,
      pnpm: fakePnpm,
      spawn: spawn as unknown as typeof spawnSync,
    })

    expect(result.applied).toBe(0)
    expect(result.failed).toBe(1)
    expect(result.cleanedTmpDirs).toBe(1)
    expect(existsSync(pendingPluginOpsPath(profileDir))).toBe(false)
    expect(readManifest(profileDir)).toEqual(originalManifest)
    expect(readFileSync(join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe('lockfileVersion: 9.0\n')
    expect(existsSync(join(profileDir, 'node_modules', 'dsh-pet_tmp_99_1'))).toBe(false)
  })

  it('applies approvedBuilds and completes a queued update with bundle validation', () => {
    const profileDir = tempProfile()
    writeManifest(profileDir, {
      name: 'test-profile',
      private: true,
      dependencies: { 'dsh-whale-widget': '0.3.17' },
      dsh: { profile: { bundles: ['dsh-whale-widget'] } },
    })
    writeFileSync(join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\n')
    enqueuePendingPluginOp(profileDir, {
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
    })

    const spawn = vi.fn((_cmd: string, args: readonly string[]) => {
      expect(args).toContain('add')
      expect(args).toContain('dsh-whale-widget@0.4.2')
      expect(args).toContain('--save-exact')
      expect(args).toContain('--registry=https://registry.npmjs.org/')
      const workspace = readFileSync(join(profileDir, 'pnpm-workspace.yaml'), 'utf8')
      expect(workspace).toContain('allowBuilds:')
      expect(workspace).toContain('esbuild: true')
      writeManifest(profileDir, {
        name: 'test-profile',
        private: true,
        dependencies: { 'dsh-whale-widget': '0.4.2' },
        dsh: { profile: { bundles: [] } },
      })
      writeInstalledPackage(profileDir, 'dsh-whale-widget', {
        name: 'dsh-whale-widget',
        version: '0.4.2',
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      })
      return spawnResult(0)
    })

    const result = applyPendingPluginOpsOnStartup({
      profileDir,
      pnpm: fakePnpm,
      spawn: spawn as unknown as typeof spawnSync,
    })

    expect(result.applied).toBe(1)
    expect(result.failed).toBe(0)
    expect(readManifest(profileDir)).toMatchObject({
      dependencies: { 'dsh-whale-widget': '0.4.2' },
      dsh: { profile: { bundles: ['dsh-whale-widget'] } },
    })
  })

  it('repairs missing package.json offline after a failed deferred update', () => {
    const profileDir = tempProfile()
    const originalManifest = {
      name: 'test-profile',
      private: true,
      dependencies: { '@tt-a1i/archify-dsh': '1.1.0' },
      dsh: { profile: { bundles: ['@tt-a1i/archify-dsh'] } },
    }
    writeManifest(profileDir, originalManifest)
    writeFileSync(join(profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    enqueuePendingPluginOp(profileDir, {
      kind: 'update',
      name: '@tt-a1i/archify-dsh',
      fromVersion: '1.1.0',
      toVersion: '1.2.0',
      spec: '@tt-a1i/archify-dsh@1.2.0',
      saveExact: true,
      enabled: true,
      queuedAt: '2026-12-24T00:00:00.000Z',
      reason: 'windows-file-lock',
    })

    const calls: string[][] = []
    const spawn = vi.fn((_cmd: string, args: readonly string[]) => {
      calls.push([...args])
      if (args.includes('add')) {
        writeManifest(profileDir, { ...originalManifest, dsh: { profile: { bundles: [] } } })
        return spawnResult(1, '', 'network error')
      }
      return spawnResult(0)
    })

    const result = applyPendingPluginOpsOnStartup({
      profileDir,
      pnpm: fakePnpm,
      spawn: spawn as unknown as typeof spawnSync,
    })

    expect(result.applied).toBe(0)
    expect(result.failed).toBe(1)
    expect(calls).toHaveLength(2)
    expect(calls[1]).toContain('--frozen-lockfile')
    expect(calls[1]).toContain('--config.offline=true')
    expect(readManifest(profileDir)).toEqual(originalManifest)
  })

  it('rejects and rolls back a deferred install that declares no dsh.bundle', () => {
    const profileDir = tempProfile()
    const originalManifest = {
      name: 'test-profile',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: [] } },
    }
    writeManifest(profileDir, originalManifest)
    enqueuePendingPluginOp(profileDir, {
      kind: 'install',
      spec: 'plain-lib@1.0.0',
      saveExact: true,
      enabled: true,
      queuedAt: '2026-12-24T00:00:00.000Z',
      reason: 'windows-file-lock',
    })

    const spawn = vi.fn(() => {
      writeManifest(profileDir, {
        name: 'test-profile',
        private: true,
        dependencies: { 'plain-lib': '1.0.0' },
        dsh: { profile: { bundles: [] } },
      })
      writeInstalledPackage(profileDir, 'plain-lib', { name: 'plain-lib', version: '1.0.0' })
      return spawnResult(0)
    })

    const result = applyPendingPluginOpsOnStartup({
      profileDir,
      pnpm: fakePnpm,
      spawn: spawn as unknown as typeof spawnSync,
    })

    expect(result.applied).toBe(0)
    expect(result.failed).toBe(1)
    expect(readManifest(profileDir)).toEqual(originalManifest)
  })

  it('runs offline frozen-lockfile repair when needsRepairInstall is flagged with no operations', () => {
    const profileDir = tempProfile()
    writeFileSync(join(profileDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    writeFileSync(pendingPluginOpsPath(profileDir), JSON.stringify({
      version: 1,
      operations: [],
      needsRepairInstall: true,
    }))

    const calls: string[][] = []
    const spawn = vi.fn((_cmd: string, args: readonly string[]) => {
      calls.push([...args])
      return spawnResult(0)
    })

    const result = applyPendingPluginOpsOnStartup({
      profileDir,
      pnpm: fakePnpm,
      spawn: spawn as unknown as typeof spawnSync,
    })

    expect(result.failed).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('install')
    expect(calls[0]).toContain('--frozen-lockfile')
    expect(existsSync(pendingPluginOpsPath(profileDir))).toBe(false)
  })

  it('removes a corrupt queue file cleanly without throwing', () => {
    const profileDir = tempProfile()
    writeFileSync(join(profileDir, PENDING_PLUGIN_OPS_FILENAME), '{ not valid json')
    const spawn = vi.fn()

    const result = applyPendingPluginOpsOnStartup({
      profileDir,
      pnpm: fakePnpm,
      spawn: spawn as unknown as typeof spawnSync,
    })
    expect(result).toEqual({ applied: 0, failed: 0, cleanedTmpDirs: 0, details: [] })
    expect(existsSync(pendingPluginOpsPath(profileDir))).toBe(false)
    expect(spawn).not.toHaveBeenCalled()
  })
})

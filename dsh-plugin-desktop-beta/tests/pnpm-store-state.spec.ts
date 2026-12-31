import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProfilePnpmInvocation } from '@deepseek-ai/dsh-app-boot'
import { bundledPnpmInvocation } from '../src/bundled-pnpm.ts'
import { runDesktopPluginCli } from '../src/plugin-cli.ts'
import {
  clearEmptyProfilePnpmMetadata,
  inspectProfileModulesStore,
  isOnlineMutatingPluginCommand,
  migrateProfilePnpmStoreSafely,
  reconcileProfilePnpmStoreOnStartup,
  recoverInterruptedStoreMigration,
  STORE_MIGRATION_BACKUP_PREFIX,
} from '../src/pnpm-store-state.ts'
import { loadNextProfile, NEXT_PACKAGE, NextProfiles } from '../src/profiles.ts'

const roots: string[] = []
function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeModulesYaml(profileDir: string, fields: { storeDir?: string; virtualStoreDir?: string; layoutVersion?: number; packageManager?: string }): void {
  const modulesDir = join(profileDir, 'node_modules')
  mkdirSync(modulesDir, { recursive: true })
  const lines: string[] = []
  if (fields.layoutVersion !== undefined) lines.push(`layoutVersion: ${String(fields.layoutVersion)}`)
  if (fields.packageManager !== undefined) lines.push(`packageManager: ${fields.packageManager}`)
  if (fields.storeDir !== undefined) lines.push(`storeDir: ${JSON.stringify(fields.storeDir)}`)
  if (fields.virtualStoreDir !== undefined) lines.push(`virtualStoreDir: ${JSON.stringify(fields.virtualStoreDir)}`)
  writeFileSync(join(modulesDir, '.modules.yaml'), `${lines.join('\n')}\n`)
}

describe('pnpm store drift detection and non-destructive recovery (#1797)', () => {
  it('classifies absent, compatible, v10 store drift, layout drift, virtualStoreDir drift, and custom storeDir drift', () => {
    const dir = tempRoot('dsh-store-inspect-')
    expect(inspectProfileModulesStore(dir).status).toBe('absent')

    const vStore = join(dir, 'node_modules', '.pnpm')
    writeModulesYaml(dir, { layoutVersion: 5, storeDir: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\store\\v11', virtualStoreDir: vStore })
    expect(inspectProfileModulesStore(dir, { platform: 'win32' }).status).toBe('compatible')

    // pnpm 11 also accepts ../v3 beside its store.
    writeModulesYaml(dir, { layoutVersion: 5, storeDir: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\store\\v3', virtualStoreDir: vStore })
    expect(inspectProfileModulesStore(dir, { platform: 'win32' }).status).toBe('compatible')

    // Legacy pnpm 10 store/v10 drift (the exact #1797 failure condition).
    writeModulesYaml(dir, { layoutVersion: 5, storeDir: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\store\\v10', virtualStoreDir: vStore, packageManager: 'pnpm@10.20.0' })
    expect(inspectProfileModulesStore(dir, { platform: 'win32' })).toMatchObject({ status: 'mismatched', reason: 'store-version' })

    // Layout breaking change.
    writeModulesYaml(dir, { layoutVersion: 4, storeDir: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\store\\v11', virtualStoreDir: vStore })
    expect(inspectProfileModulesStore(dir, { platform: 'win32' })).toMatchObject({ status: 'mismatched', reason: 'layout-version' })

    // Moved data directory -> virtualStoreDir mismatch.
    writeModulesYaml(dir, { layoutVersion: 5, storeDir: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\store\\v11', virtualStoreDir: 'D:\\moved\\node_modules\\.pnpm' })
    expect(inspectProfileModulesStore(dir, { platform: 'win32' })).toMatchObject({ status: 'mismatched', reason: 'virtual-store-dir' })

    // Subtle same-major custom store-dir drift (e.g. store/v10/v11 vs store/v11).
    writeModulesYaml(dir, { layoutVersion: 5, storeDir: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\store\\v10\\v11', virtualStoreDir: vStore })
    expect(inspectProfileModulesStore(dir, { platform: 'win32' }).status).toBe('compatible')
    expect(inspectProfileModulesStore(dir, {
      platform: 'win32',
      expectedStoreDir: 'C:\\Users\\alice\\AppData\\Local\\pnpm\\store\\v11',
    })).toMatchObject({ status: 'mismatched', reason: 'store-dir' })

    // On macOS and Linux, pnpm writes `virtualStoreDir: ".pnpm"` relative to `node_modules`.
    writeModulesYaml(dir, { layoutVersion: 5, storeDir: '/home/alice/.local/share/pnpm/store/v11', virtualStoreDir: '.pnpm' })
    expect(inspectProfileModulesStore(dir, { platform: 'linux' }).status).toBe('compatible')
    expect(inspectProfileModulesStore(dir, { platform: 'darwin' }).status).toBe('compatible')
    writeModulesYaml(dir, { layoutVersion: 5, storeDir: '/home/alice/.local/share/pnpm/store/v11', virtualStoreDir: '../other/.pnpm' })
    expect(inspectProfileModulesStore(dir, { platform: 'linux' })).toMatchObject({ status: 'mismatched', reason: 'virtual-store-dir' })
  })

  it('clears stale v10 pnpm metadata from an empty Profile at startup while preserving unmanaged dirs, unblocking real bundled pnpm 11 add', () => {
    const home = tempRoot('dsh-store-empty-home-')
    const manager = new NextProfiles(home)
    const dir = manager.ensure('desktop')
    // Seed legacy pnpm 10 metadata plus an unmanaged directory inside node_modules.
    mkdirSync(join(dir, 'node_modules', '.pnpm'), { recursive: true })
    mkdirSync(join(dir, 'node_modules', '@unmanaged-dir'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', '@unmanaged-dir', 'keep.txt'), 'preserve-me')
    writeFileSync(join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\nimporters:\n  .: {}\n")
    writeModulesYaml(dir, {
      layoutVersion: 5,
      packageManager: 'pnpm@10.20.0',
      storeDir: join(home, 'legacy-pnpm', 'store', 'v10'),
      virtualStoreDir: join(dir, 'node_modules', '.pnpm'),
    })

    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      loadNextProfile(dir, home, NEXT_PACKAGE)
      expect(existsSync(join(dir, 'node_modules', '.modules.yaml'))).toBe(false)
      expect(existsSync(join(dir, 'node_modules', '.pnpm'))).toBe(false)
      expect(readFileSync(join(dir, 'node_modules', '@unmanaged-dir', 'keep.txt'), 'utf8')).toBe('preserve-me')
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('cleared stale pnpm store metadata'))
    } finally { stderr.mockRestore() }

    // Now run the real bundled pnpm 11 `add` of a local fixture package — it must succeed cleanly without ERR_PNPM_UNEXPECTED_STORE.
    const fixturePkg = join(home, 'local-market-fixture')
    mkdirSync(fixturePkg, { recursive: true })
    writeFileSync(join(fixturePkg, 'package.json'), JSON.stringify({ name: 'fixture-market-pkg', version: '1.0.0' }))
    const pnpm = bundledPnpmInvocation(dirname(NEXT_PACKAGE))
    const run = spawnSync(pnpm.command, [...pnpm.args, 'add', `file:${fixturePkg}`], {
      cwd: dir,
      env: { ...process.env, ...pnpm.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    })
    expect(run.error).toBeUndefined()
    expect(run.status, `${run.stdout}${run.stderr}`).toBe(0)
    expect(existsSync(join(dir, 'node_modules', 'fixture-market-pkg', 'package.json'))).toBe(true)
    expect(readFileSync(join(dir, 'node_modules', '@unmanaged-dir', 'keep.txt'), 'utf8')).toBe('preserve-me')
    expect(inspectProfileModulesStore(dir).status).toBe('compatible')
  })

  it('never deletes node_modules of a populated Profile on startup, and recovers or prunes migration backups safely', () => {
    const home = tempRoot('dsh-store-populated-home-')
    const manager = new NextProfiles(home)
    const dir = manager.ensure('desktop')
    const manifestPath = join(dir, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dependencies = { 'my-plugin': '1.0.0' }
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
    mkdirSync(join(dir, 'node_modules', 'my-plugin'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'my-plugin', 'package.json'), JSON.stringify({ name: 'my-plugin', version: '1.0.0' }))
    writeModulesYaml(dir, {
      layoutVersion: 5,
      storeDir: join(home, 'legacy-pnpm', 'store', 'v10'),
      virtualStoreDir: join(dir, 'node_modules', '.pnpm'),
    })

    const result = reconcileProfilePnpmStoreOnStartup(dir)
    expect(result.action).toBe('deferred-populated-profile')
    expect(existsSync(join(dir, 'node_modules', 'my-plugin', 'package.json'))).toBe(true)
    expect(clearEmptyProfilePnpmMetadata(dir)).toBe(false)

    // Simulate an interrupted migration where node_modules disappeared while a backup sibling remained.
    const backupName = `${STORE_MIGRATION_BACKUP_PREFIX}1234-1`
    rmSync(join(dir, 'node_modules'), { recursive: true, force: true })
    mkdirSync(join(dir, backupName, 'my-plugin'), { recursive: true })
    writeFileSync(join(dir, backupName, 'my-plugin', 'package.json'), JSON.stringify({ name: 'my-plugin', version: '1.0.0' }))
    writeFileSync(join(dir, backupName, '.modules.yaml'), 'layoutVersion: 5\nstoreDir: "/tmp/store/v10"\n')

    const recovered = recoverInterruptedStoreMigration(dir)
    expect(recovered.restoredBackup).toBe(backupName)
    expect(existsSync(join(dir, 'node_modules', 'my-plugin', 'package.json'))).toBe(true)
    expect(existsSync(join(dir, backupName))).toBe(false)

    // When node_modules is already healthy, leftover backup siblings are pruned cleanly.
    const staleBackup = `${STORE_MIGRATION_BACKUP_PREFIX}5678-2`
    mkdirSync(join(dir, staleBackup), { recursive: true })
    const pruned = recoverInterruptedStoreMigration(dir)
    expect(pruned.restoredBackup).toBeUndefined()
    expect(pruned.prunedBackups).toEqual([staleBackup])
    expect(existsSync(join(dir, staleBackup))).toBe(false)
  })

  it('restores the newest migration backup by timestamp even when its PID prefix sorts first lexicographically', () => {
    const root = tempRoot('dsh-store-newest-backup-')
    const profileDir = join(root, 'profile')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'desktop', private: true }))
    const olderBackup = `${STORE_MIGRATION_BACKUP_PREFIX}999-1766000000000`
    const newerBackup = `${STORE_MIGRATION_BACKUP_PREFIX}1000-1766000000001`
    mkdirSync(join(profileDir, olderBackup, 'plugin'), { recursive: true })
    mkdirSync(join(profileDir, newerBackup, 'plugin'), { recursive: true })
    writeFileSync(join(profileDir, olderBackup, 'plugin', 'marker.txt'), 'older')
    writeFileSync(join(profileDir, newerBackup, 'plugin', 'marker.txt'), 'newer')

    const recovered = recoverInterruptedStoreMigration(profileDir)
    expect(recovered.restoredBackup).toBe(newerBackup)
    expect(readFileSync(join(profileDir, 'node_modules', 'plugin', 'marker.txt'), 'utf8')).toBe('newer')
    expect(recovered.prunedBackups).toEqual([olderBackup])
    expect(existsSync(join(profileDir, olderBackup))).toBe(false)
  })

  it('migrates a populated Profile atomically when reinstall succeeds and restores original node_modules when reinstall fails', () => {
    const root = tempRoot('dsh-store-migrate-')
    const profileDir = join(root, 'profile')
    mkdirSync(join(profileDir, 'node_modules', 'kept-plugin'), { recursive: true })
    const initialManifest = JSON.stringify({ name: 'desktop', private: true, dependencies: { 'kept-plugin': '1.0.0' } }, null, 2)
    const initialLock = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      kept-plugin:\n        specifier: 1.0.0\n        version: 1.0.0\n"
    writeFileSync(join(profileDir, 'package.json'), initialManifest)
    writeFileSync(join(profileDir, 'pnpm-lock.yaml'), initialLock)
    writeFileSync(join(profileDir, 'node_modules', 'kept-plugin', 'marker.txt'), 'original-v10-copy')
    writeModulesYaml(profileDir, {
      layoutVersion: 5,
      storeDir: join(root, 'store', 'v10'),
      virtualStoreDir: join(profileDir, 'node_modules', '.pnpm'),
    })

    // Case 1: Failing install (e.g. offline) restores the exact original node_modules, package.json, and pnpm-lock.yaml.
    const failingScript = join(root, 'fail-pnpm.mjs')
    writeFileSync(failingScript, [
      "import { mkdirSync, writeFileSync } from 'node:fs'",
      "mkdirSync('node_modules/partial', { recursive: true })",
      "writeFileSync('node_modules/partial/junk.txt', 'partial')",
      "process.stderr.write('ERR_PNPM_OFFLINE network unreachable')",
      'process.exit(1)',
    ].join('\n'))
    const failingPnpm: ProfilePnpmInvocation = { command: process.execPath, args: [failingScript], env: {} }
    const failed = migrateProfilePnpmStoreSafely(profileDir, failingPnpm)
    expect(failed.ok).toBe(false)
    expect(failed.reason).toBe('reinstall-failed')
    expect(readFileSync(join(profileDir, 'node_modules', 'kept-plugin', 'marker.txt'), 'utf8')).toBe('original-v10-copy')
    expect(existsSync(join(profileDir, 'node_modules', 'partial'))).toBe(false)
    expect(readFileSync(join(profileDir, 'package.json'), 'utf8')).toBe(initialManifest)
    expect(readFileSync(join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(initialLock)

    // Case 2: Successful install writes fresh v11 node_modules and deletes backup.
    const okScript = join(root, 'ok-pnpm.mjs')
    const newStore = join(root, 'store', 'v11')
    writeFileSync(okScript, [
      "import { mkdirSync, writeFileSync } from 'node:fs'",
      "import { join } from 'node:path'",
      "mkdirSync('node_modules/kept-plugin', { recursive: true })",
      "writeFileSync('node_modules/kept-plugin/marker.txt', 'migrated-v11-copy')",
      `writeFileSync('node_modules/.modules.yaml', 'layoutVersion: 5\\nstoreDir: ' + ${JSON.stringify(JSON.stringify(newStore))} + '\\nvirtualStoreDir: ' + JSON.stringify(join(process.cwd(), 'node_modules', '.pnpm')) + '\\n')`,
    ].join('\n'))
    const okPnpm: ProfilePnpmInvocation = { command: process.execPath, args: [okScript], env: {} }
    const succeeded = migrateProfilePnpmStoreSafely(profileDir, okPnpm)
    expect(succeeded).toEqual({ ok: true, migrated: true, reason: 'migrated' })
    expect(readFileSync(join(profileDir, 'node_modules', 'kept-plugin', 'marker.txt'), 'utf8')).toBe('migrated-v11-copy')
    expect(inspectProfileModulesStore(profileDir, { expectedStoreDir: newStore }).status).toBe('compatible')
  })

  it('recovers subtle same-major store-dir drift reactively in runDesktopPluginCli and retries once', async () => {
    const home = tempRoot('dsh-plugin-cli-store-')
    const manager = new NextProfiles(home)
    const dir = manager.ensure('desktop')
    const driftedStore = join(home, 'pnpm', 'store', 'v10', 'v11')
    const expectedStore = join(home, 'pnpm', 'store', 'v11')
    writeModulesYaml(dir, {
      layoutVersion: 5,
      storeDir: driftedStore,
      virtualStoreDir: join(dir, 'node_modules', '.pnpm'),
    })

    // Fake pnpm that answers `store path` with `expectedStore`.
    const fakeStoreScript = join(home, 'fake-store-pnpm.mjs')
    writeFileSync(fakeStoreScript, [
      'const args = process.argv.slice(2)',
      `if (args.includes('store') && args.includes('path')) { process.stdout.write(${JSON.stringify(expectedStore)} + '\\n'); process.exit(0) }`,
      'process.exit(0)',
    ].join('\n'))
    const fakePnpm: ProfilePnpmInvocation = { command: process.execPath, args: [fakeStoreScript], env: {} }

    let attempts = 0
    const runCommand = vi.fn(async () => {
      attempts += 1
      if (attempts === 1) {
        expect(existsSync(join(dir, 'node_modules', '.modules.yaml'))).toBe(true)
        return { exitCode: 1, output: 'ERR_PNPM_UNEXPECTED_STORE', truncated: false, logPath: '' }
      }
      // Before retry, the stale empty-profile .modules.yaml has been cleared.
      expect(existsSync(join(dir, 'node_modules', '.modules.yaml'))).toBe(false)
      return { exitCode: 0, output: '', truncated: false, logPath: '' }
    })

    const logs: string[] = []
    const exitCode = await runDesktopPluginCli({
      profile: 'desktop',
      home,
      argv: ['add', 'dshmarket@1.88.5'],
      pnpm: fakePnpm,
      runCommand: runCommand as unknown as Parameters<typeof runDesktopPluginCli>[0]['runCommand'],
      onOutput: text => logs.push(text),
    })

    expect(exitCode).toBe(0)
    expect(runCommand).toHaveBeenCalledTimes(2)
    expect(logs.join('')).toContain('cleared stale pnpm store metadata')
  })

  it('recognizes online mutating plugin commands and skips offline or read-only ones', () => {
    expect(isOnlineMutatingPluginCommand(['add', 'dshmarket'])).toBe(true)
    expect(isOnlineMutatingPluginCommand(['--config.minimumReleaseAge=0', 'remove', 'foo'])).toBe(true)
    expect(isOnlineMutatingPluginCommand(['update', 'dshmarket'])).toBe(true)
    expect(isOnlineMutatingPluginCommand(['install'])).toBe(true)
    expect(isOnlineMutatingPluginCommand(['--config.offline=true', 'remove', 'foo'])).toBe(false)
    expect(isOnlineMutatingPluginCommand(['add', 'foo', '--offline'])).toBe(false)
    expect(isOnlineMutatingPluginCommand(['list'])).toBe(false)
    expect(isOnlineMutatingPluginCommand(['store', 'path'])).toBe(false)
  })
})

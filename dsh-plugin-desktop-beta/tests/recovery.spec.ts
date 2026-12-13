import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { afterEach, expect, it, vi } from 'vitest'
import { NextProfiles } from '../src/profiles.ts'
import { MAX_HEALTHY_CHECKPOINTS, NextRecovery, RETAIN_OPERATIONAL_BACKUPS, dependenciesChanged } from '../src/recovery.ts'

const homes: string[] = []
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'next-recovery-'))
  homes.push(home)
  const profiles = new NextProfiles(home)
  const directory = profiles.ensure('desktop')
  return { home, directory, profiles, recovery: new NextRecovery(profiles) }
}
afterEach(() => { vi.restoreAllMocks(); homes.splice(0).forEach(home => rmSync(home, { recursive: true, force: true })) })

it('shows three healthy checkpoints and restores the selected older snapshot, preserving current configuration first', async () => {
  const { directory, recovery } = fixture()
  const clock = vi.spyOn(Date, 'now')
  for (let index = 1; index <= 4; index++) {
    clock.mockReturnValue(1000 + index)
    writeFileSync(join(directory, 'cordis.patch.yml'), `# version ${index}\n[]\n`)
    recovery.checkpoint('desktop')
  }
  clock.mockRestore()
  const checkpoints = recovery.checkpoints('desktop')
  expect(checkpoints).toHaveLength(MAX_HEALTHY_CHECKPOINTS)
  expect(checkpoints.map(item => item.id.split('-')[0])).toEqual(['1004', '1003', '1002'])
  // Healthy checkpoint retention prunes 1001 once the fourth healthy snapshot is captured.
  expect(readdirSync(recovery.directory).filter(entry => entry.startsWith('1001-'))).toEqual([])
  await recovery.restore('desktop', checkpoints[2]!.id)
  expect(readFileSync(join(directory, 'cordis.patch.yml'), 'utf8')).toContain('version 2')
  expect(readdirSync(recovery.directory).sort()).toHaveLength(4 + 1) // 3 healthy + 1 before-rollback + state dir
  await expect(recovery.restore('desktop', '../outside')).rejects.toThrow('No successful-start')
})

it('rejects a tampered backup before changing any live configuration', async () => {
  const { directory, recovery } = fixture()
  recovery.checkpoint('desktop')
  const checkpoint = recovery.checkpoints('desktop')[0]!
  writeFileSync(join(checkpoint.directory, 'package.json'), '{}')
  const before = readFileSync(join(directory, 'package.json'), 'utf8')
  await expect(recovery.restore('desktop', checkpoint.id)).rejects.toThrow('checksum')
  expect(readFileSync(join(directory, 'package.json'), 'utf8')).toBe(before)
})

it('protects core bundles and backs up all user data on reset without moving Electron or existing backups', () => {
  const { home, directory, recovery } = fixture()
  const path = join(directory, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.dsh.profile.bundles.push('my-plugin')
  writeFileSync(path, JSON.stringify(manifest))
  expect(recovery.bundles('desktop').find(item => item.packageName === 'dsh-plugin-desktop-beta')).toBeUndefined()
  expect(recovery.bundles('desktop').find(item => item.packageName === 'my-plugin')?.action).toBe('uninstall')
  recovery.checkpoint('desktop')
  mkdirSync(join(home, 'electron-user-data'))
  writeFileSync(join(home, 'settings.yaml'), 'original settings')
  writeFileSync(join(home, 'desktop-next-location.json'), '{}')
  const backup = recovery.factoryReset()
  expect(readFileSync(join(backup, 'settings.yaml'), 'utf8')).toBe('original settings')
  expect(readFileSync(join(backup, 'profiles/desktop/package.json'), 'utf8')).toBe(JSON.stringify(manifest))
  expect(readdirSync(home).sort()).toEqual(['desktop-next-location.json', 'electron-user-data', 'recovery'])
  expect(recovery.checkpoints('desktop')).toHaveLength(1)
})


it('omits shipped optional and official bundles from recovery while retaining third-party plugins', () => {
  const { directory, recovery } = fixture()
  const path = join(directory, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.dsh.profile.bundles.push(
    '@agents-anywhere/dsh-bridge-next', 'dsh-community-market', 'dshmarket',
    '@deepseek-ai/dsh-experimental-agent-team-profile',
    '@deepseek-ai/future-official-plugin',
    'third-party-plugin', '@community/example', 'third-party-plugin',
  )
  writeFileSync(path, JSON.stringify(manifest))
  expect(recovery.bundles('desktop').map(item => item.packageName)).toEqual(['third-party-plugin', '@community/example'])
  expect(recovery.bundles('desktop').every(item => item.action === 'uninstall')).toBe(true)
})

it('disables and re-enables a bundle without deleting its dependency, taking a backup each time', async () => {
  const { directory, recovery } = fixture()
  const path = join(directory, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.dsh.profile.bundles.push('my-plugin')
  manifest.dependencies = { ...manifest.dependencies, 'my-plugin': '1.0.0' }
  writeFileSync(path, JSON.stringify(manifest))
  expect(recovery.bundles('desktop').find(item => item.packageName === 'my-plugin')?.toggle).toBe('disable')

  await recovery.setBundleSelected('desktop', 'my-plugin', false)
  const disabled = JSON.parse(readFileSync(path, 'utf8'))
  expect(disabled.dsh.profile.bundles).not.toContain('my-plugin')
  expect(disabled.dependencies['my-plugin']).toBe('1.0.0')
  expect(recovery.bundles('desktop').find(item => item.packageName === 'my-plugin'))
    .toMatchObject({ status: 'disabled', action: 'uninstall', toggle: 'enable' })
  expect(readdirSync(recovery.directory)).toHaveLength(1)

  await recovery.setBundleSelected('desktop', 'my-plugin', true)
  const enabled = JSON.parse(readFileSync(path, 'utf8'))
  expect(enabled.dsh.profile.bundles).toContain('my-plugin')
  expect(recovery.bundles('desktop').find(item => item.packageName === 'my-plugin')?.toggle).toBe('disable')
  expect(readdirSync(recovery.directory)).toHaveLength(2)
})

it('refuses a protected, unknown, or already-applied selection change', async () => {
  const { directory, recovery } = fixture()
  const path = join(directory, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.dsh.profile.bundles.push('my-plugin', 'dsh-community-market')
  manifest.dependencies = { ...manifest.dependencies, 'my-plugin': '1.0.0' }
  writeFileSync(path, JSON.stringify(manifest))
  const before = readFileSync(path, 'utf8')

  for (const [name, selected] of [
    ['dsh-community-market', false],
    ['dsh-plugin-desktop-beta', false],
    ['never-installed', false],
    ['my-plugin', true],
  ] as const) {
    await expect(recovery.setBundleSelected('desktop', name, selected))
      .rejects.toThrow('cannot be changed')
  }
  expect(readFileSync(path, 'utf8')).toBe(before)
})

it('derives disabled bundles directly from dependencies outside profile.bundles', () => {
  const { directory, recovery } = fixture()
  const path = join(directory, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.dependencies = { ...manifest.dependencies, 'my-plugin': '1.0.0' }
  writeFileSync(path, JSON.stringify(manifest))
  expect(recovery.bundles('desktop').filter(item => item.packageName === 'my-plugin'))
    .toEqual([expect.objectContaining({ status: 'disabled', action: 'uninstall', toggle: 'enable' })])

  const reselected = JSON.parse(readFileSync(path, 'utf8'))
  reselected.dsh.profile.bundles.push('my-plugin')
  writeFileSync(path, JSON.stringify(reselected))
  expect(recovery.bundles('desktop').filter(item => item.packageName === 'my-plugin'))
    .toEqual([expect.objectContaining({ status: 'active', toggle: 'disable' })])

  const removed = JSON.parse(readFileSync(path, 'utf8'))
  removed.dsh.profile.bundles = removed.dsh.profile.bundles.filter((name: string) => name !== 'my-plugin')
  delete removed.dependencies['my-plugin']
  writeFileSync(path, JSON.stringify(removed))
  expect(recovery.bundles('desktop').some(item => item.packageName === 'my-plugin')).toBe(false)
})
it('restores a backup that hashed the BOM it kept before reads dropped one', async () => {
  const { directory, recovery } = fixture()
  const path = join(directory, 'package.json')
  const original = readFileSync(path, 'utf8')
  recovery.checkpoint('desktop')
  const checkpoint = recovery.checkpoints('desktop')[0]!
  const snapshotPath = join(checkpoint.directory, 'snapshot.json')
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'))
  writeFileSync(join(checkpoint.directory, 'package.json'), `\uFEFF${original}`)
  snapshot.files['package.json'].sha256 = createHash('sha256').update(`\uFEFF${original}`).digest('hex')
  writeFileSync(snapshotPath, JSON.stringify(snapshot))
  writeFileSync(path, '{}')
  await recovery.restore('desktop', checkpoint.id)
  expect(readFileSync(path, 'utf8')).toBe(original)
})

it('captures v2 snapshots with lockfile, compatibility exemptions, computer-use, metadata, and v1 compatibility', async () => {
  const { home, directory, recovery } = fixture()
  writeFileSync(join(directory, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  writeFileSync(join(directory, 'pnpm-workspace.yaml'), 'packages: []\n')
  writeFileSync(join(directory, 'profile-compatibility.json'), '{"exemptions":[]}\n')
  writeFileSync(join(directory, 'desktop-next.computer-use.json'), '{"enabled":true}\n')
  const manifestPath = join(directory, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.dsh.profile.bundles.push('plugin-a', 'plugin-b')
  writeFileSync(manifestPath, JSON.stringify(manifest))

  expect(recovery.checkpoint('desktop', { appVersion: '2.0.99-beta.1', dshVersion: '0.3.0-test' })).toBe('captured')
  expect(recovery.checkpoint('desktop', { appVersion: '2.0.99-beta.1', dshVersion: '0.3.0-test' })).toBe('unchanged')

  const cp = recovery.latest('desktop')!
  expect(cp.appVersion).toBe('2.0.99-beta.1')
  expect(cp.dshVersion).toBe('0.3.0-test')
  expect(cp.pluginCount).toBe(manifest.dsh.profile.bundles.length)

  // Mutate extra v2 files and also add a v1 snapshot folder to confirm forward compatibility.
  rmSync(join(directory, 'pnpm-lock.yaml'))
  writeFileSync(join(directory, 'profile-compatibility.json'), '{"exemptions":["broken"]}\n')
  writeFileSync(join(directory, 'desktop-next.computer-use.json'), '{"enabled":false}\n')
  await recovery.restore('desktop', cp.id)
  expect(readFileSync(join(directory, 'pnpm-lock.yaml'), 'utf8')).toBe('lockfileVersion: 9.0\n')
  expect(readFileSync(join(directory, 'profile-compatibility.json'), 'utf8')).toBe('{"exemptions":[]}\n')
  expect(readFileSync(join(directory, 'desktop-next.computer-use.json'), 'utf8')).toBe('{"enabled":true}\n')

  // Restoring a legacy v1 snapshot leaves v2-only files untouched.
  const v1Dir = join(recovery.directory, `${Date.now() + 50}-v1-legacy`)
  mkdirSync(v1Dir, { recursive: true })
  const v1Pkg = JSON.stringify({ ...manifest, dsh: { ...manifest.dsh, profile: { bundles: [] } } })
  const v1Patch = '# v1\n[]\n'
  writeFileSync(join(v1Dir, 'package.json'), v1Pkg)
  writeFileSync(join(v1Dir, 'cordis.patch.yml'), v1Patch)
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  writeFileSync(join(v1Dir, 'snapshot.json'), JSON.stringify({
    version: 1,
    profile: 'desktop',
    created: new Date(Date.now() + 50).toISOString(),
    reason: 'successful-start',
    healthy: true,
    files: {
      'package.json': { sha256: sha(v1Pkg) },
      'cordis.patch.yml': { sha256: sha(v1Patch) },
      'desktop-next.features.json': null,
    },
  }))
  const latestAfterV1 = recovery.latest('desktop')!
  expect(latestAfterV1.id).toBe(basename(v1Dir))
  await recovery.restore('desktop', latestAfterV1.id)
  expect(readFileSync(join(directory, 'cordis.patch.yml'), 'utf8')).toBe(v1Patch)
  expect(readFileSync(join(directory, 'pnpm-lock.yaml'), 'utf8')).toBe('lockfileVersion: 9.0\n')
  expect(existsSync(home)).toBe(true)
})

it('skips one healthy capture after restore, tracks dependency materialization retries, and supports rollback undo', async () => {
  const { directory, recovery } = fixture()
  const pkgPath = join(directory, 'package.json')
  const patchPath = join(directory, 'cordis.patch.yml')
  const basePkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  basePkg.dsh.profile.bundles.push('plugin-keep')
  basePkg.dependencies['plugin-keep'] = '1.0.0'
  writeFileSync(pkgPath, JSON.stringify(basePkg))
  writeFileSync(patchPath, '# initial\n[]\n')
  const clock = vi.spyOn(Date, 'now')
  clock.mockReturnValue(2000)
  expect(recovery.checkpoint('desktop')).toBe('captured')
  const savedId = recovery.latest('desktop')!.id

  // Dependency-free edit: only cordis.patch.yml changes -> dependenciesChanged false.
  writeFileSync(patchPath, '# modified patch\n[]\n')
  const patchInspect = recovery.inspectRestore('desktop', savedId)
  expect(patchInspect.changedFiles).toEqual(['cordis.patch.yml'])
  expect(patchInspect.dependencyFilesChanged).toBe(false)

  // Dependency change: package.json dependencies mutated -> dependenciesChanged true.
  const modifiedPkg = JSON.parse(JSON.stringify(basePkg))
  modifiedPkg.dsh.profile.bundles.push('plugin-added')
  modifiedPkg.dependencies['plugin-added'] = '2.0.0'
  writeFileSync(pkgPath, JSON.stringify(modifiedPkg))
  const depInspect = recovery.inspectRestore('desktop', savedId)
  expect(depInspect.dependencyFilesChanged).toBe(true)
  expect(depInspect.removedPlugins).toEqual(['plugin-added'])

  clock.mockReturnValue(2005)
  const restored = await recovery.restore('desktop', savedId)
  expect(restored.dependencyMaterializationRequired).toBe(true)
  expect(recovery.hasPendingDependencyMaterialization('desktop')).toBe(true)
  const undoId = recovery.rollbackBackup('desktop')?.id
  expect(undoId).toBeDefined()
  expect(recovery.find('desktop', undoId!)).toBeDefined()
  expect(recovery.repairBackup('desktop')).toBeNull()

  // Retrying restore while dependencyMaterializationPending is true preserves pending and does not overwrite before-rollback.
  clock.mockReturnValue(2010)
  const retried = await recovery.restore('desktop', savedId)
  expect(retried.dependencyMaterializationRequired).toBe(true)
  expect(recovery.rollbackBackup('desktop')?.id).toBe(undoId)
  recovery.completeDependencyMaterialization('desktop')
  expect(recovery.hasPendingDependencyMaterialization('desktop')).toBe(false)

  // First healthy capture after restore is skipped instead of overwriting with a duplicate slot.
  expect(recovery.checkpoint('desktop')).toBe('skipped-after-restore')
  expect(recovery.checkpoint('desktop')).toBe('unchanged')

  // Dependencies equal regardless of key ordering.
  expect(dependenciesChanged(
    JSON.stringify({ dependencies: { a: '1', b: '2' } }),
    JSON.stringify({ dependencies: { b: '2', a: '1' } }),
    ['package.json'],
  )).toBe(false)
})

it('prunes excess operational backups per profile, shares package.json.lock, and invalidates summary cache cleanly', async () => {
  const { directory, profiles, recovery } = fixture()
  profiles.ensure('other')
  const clock = vi.spyOn(Date, 'now')
  clock.mockReturnValue(3000)
  recovery.backup('other', 'before-rollback')
  for (let i = 1; i <= RETAIN_OPERATIONAL_BACKUPS + 5; i += 1) {
    clock.mockReturnValue(4000 + i)
    recovery.backup('desktop', 'before-plugin-disable')
  }
  const desktopOperational = readdirSync(recovery.directory)
    .filter(entry => {
      try {
        return JSON.parse(readFileSync(join(recovery.directory, entry, 'snapshot.json'), 'utf8')).profile === 'desktop'
      } catch {
        return false
      }
    })
  expect(desktopOperational).toHaveLength(RETAIN_OPERATIONAL_BACKUPS)
  // Other profile operational backup is untouched.
  expect(readdirSync(recovery.directory).some(entry => entry.startsWith('3000-'))).toBe(true)

  // Summary cache hit returns same data; lock contention on package.json blocks restore until released.
  const summaryA = recovery.summary('desktop')
  const summaryB = recovery.summary('desktop')
  expect(summaryA).toBe(summaryB)

  // Restore Date.now before withFileLock, which relies on real wall clock for its deadline.
  clock.mockRestore()
  recovery.checkpoint('desktop')
  let lockedInside = false
  await withFileLock(join(directory, 'package.json'), async () => {
    lockedInside = true
    await expect(recovery.restore('desktop')).rejects.toThrow(/timed out waiting for the writer lock/u)
  }, { waitMs: 50 })
  expect(lockedInside).toBe(true)
})

import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { DEFAULT_PREFERENCES, type DesktopState } from '../src/desktop-contract.ts'
import { DesktopPreferenceStore, portsChanged, parsePreferences } from '../src/desktop-preferences.ts'
import { DesktopDiagnostics } from '../src/diagnostics.ts'
import { NextProfiles, WEB_BUNDLES } from '../src/profiles.ts'
import { NextRecovery, REPAIR_UNDO_WINDOW } from '../src/recovery.ts'

const homes: string[] = []
const logs: DesktopDiagnostics[] = []
function environment() { const home = mkdtempSync(join(tmpdir(), 'next-state-')); homes.push(home); const profiles = new NextProfiles(home); profiles.ensure('desktop'); return { home, profiles, recovery: new NextRecovery(profiles) } }
afterEach(() => { for (const log of logs.splice(0)) log.flush(); for (const home of homes.splice(0)) rmSync(home, { force: true, recursive: true }) })

it('keeps desktop preferences separate from the Host and validates all IPC-controlled fields', () => {
  const { home } = environment()
  const store = new DesktopPreferenceStore(home)
  expect(store.read()).toEqual(DEFAULT_PREFERENCES)
  expect(parsePreferences({ developerLogging: true })).toMatchObject({ developerLogging: true, logLevel: 'debug' })
  expect(parsePreferences({ developerLogging: false, logLevel: 'error' })).toMatchObject({ developerLogging: false, logLevel: 'info' })
  expect(() => parsePreferences({ developerLogging: 'true' })).toThrow()
  expect(parsePreferences({ sidebarFooterCompat: false }).sidebarFooterCompat).toBe(false)
  expect(() => parsePreferences({ sidebarFooterCompat: 'false' })).toThrow()
  expect(parsePreferences({ sidebarFooterBalanced: false }).sidebarFooterBalanced).toBe(false)
  expect(() => parsePreferences({ sidebarFooterBalanced: 'false' })).toThrow()
  expect(parsePreferences({ notifications: true, turnCompleted: true, turnFailed: true })).toMatchObject({ scheduleCompleted: true, scheduleFailed: true })
  expect(parsePreferences({ jobCompleted: true, jobFailed: true })).toMatchObject({ jobCompleted: false, jobFailed: false })
  store.write({ ...DEFAULT_PREFERENCES, browserAccess: true, port: 3123, closeToTray: false })
  expect(new DesktopPreferenceStore(home).read()).toMatchObject({ browserAccess: true, port: 3123, closeToTray: false })
  for (const value of [{ port: -1 }, { port: '3000' }, { port: 1.1 }, { lanPort: 65536 }, { browserAccess: 'true' }, { windowsMaterial: 'invalid' }, { filename: '/tmp/escape' }]) expect(() => parsePreferences(value)).toThrow()
  expect(portsChanged({ ...DEFAULT_PREFERENCES }, { ...DEFAULT_PREFERENCES, notifications: false })).toBe(false)
  expect(portsChanged({ ...DEFAULT_PREFERENCES }, { ...DEFAULT_PREFERENCES, networkExposure: 'lan' })).toBe(false)
  expect(portsChanged({ ...DEFAULT_PREFERENCES }, { ...DEFAULT_PREFERENCES, port: 3210 })).toBe(true)
})

it('keeps the Host startup limit out of the file released builds validate, and reads its own file leniently', () => {
  const { home } = environment()
  const warnings: string[] = []
  const store = new DesktopPreferenceStore(home, message => { warnings.push(message) })
  expect(parsePreferences({ hostStartupTimeout: 180 }).hostStartupTimeout).toBe(180)
  expect(parsePreferences({ hostStartupTimeout: 'none' }).hostStartupTimeout).toBe('none')
  for (const hostStartupTimeout of [59, 601, 90.5, '180', null, 'unlimited']) expect(() => parsePreferences({ hostStartupTimeout })).toThrow('hostStartupTimeout')
  store.write({ ...DEFAULT_PREFERENCES, closeToTray: false, hostStartupTimeout: 300 })
  // 2.0.22 and earlier reject any unknown key in desktop-preferences.json, so a downgrade must find none there.
  const main = JSON.parse(readFileSync(store.file, 'utf8')) as Record<string, unknown>
  expect(Object.keys(main).sort()).toEqual(Object.keys(DEFAULT_PREFERENCES).filter(key => !['hostStartupTimeout', 'appIcon', 'topbarRestart', 'linuxHideTitlebar', 'experienceProgram'].includes(key)).sort())
  expect(JSON.parse(readFileSync(store.extraFile, 'utf8'))).toEqual({ hostStartupTimeout: 300, appIcon: 'default', topbarRestart: true, linuxHideTitlebar: false, experienceProgram: true })
  expect(new DesktopPreferenceStore(home).read()).toMatchObject({ closeToTray: false, hostStartupTimeout: 300, topbarRestart: true, experienceProgram: true })
  // A later release's keys survive, and an invalid value falls back to the default instead of opening recovery.
  writeFileSync(store.extraFile, JSON.stringify({ hostStartupTimeout: 5, laterPreference: 'kept' }))
  expect(store.read().hostStartupTimeout).toBe(120)
  expect(warnings).toEqual([`Ignored an invalid hostStartupTimeout in ${store.extraFile}`])
  store.writeExtra({ hostStartupTimeout: 'none' })
  expect(JSON.parse(readFileSync(store.extraFile, 'utf8'))).toEqual({ hostStartupTimeout: 'none', laterPreference: 'kept' })
  expect(() => store.writeExtra({ hostStartupTimeout: 30 })).toThrow('hostStartupTimeout')
  for (const text of ['{broken', '[]', 'null']) {
    writeFileSync(store.extraFile, text)
    expect(store.readExtra()).toEqual({ hostStartupTimeout: 120, appIcon: 'default', topbarRestart: true, linuxHideTitlebar: false, experienceProgram: true })
  }
  // Only the extra file changes: an unreadable main file is never replaced by defaults.
  writeFileSync(store.file, '{broken preferences')
  store.writeExtra({ hostStartupTimeout: 180 })
  expect(readFileSync(store.file, 'utf8')).toBe('{broken preferences')
  expect(store.readExtra()).toEqual({ hostStartupTimeout: 180, appIcon: 'default', topbarRestart: true, linuxHideTitlebar: false, experienceProgram: true })
  expect(() => store.read()).toThrow()
})

it('keeps the app icon and topbar restart toggle beside the startup limit, out of the file released builds validate', () => {
  const { home } = environment()
  const warnings: string[] = []
  const store = new DesktopPreferenceStore(home, message => { warnings.push(message) })
  expect(parsePreferences({ appIcon: 'classic' }).appIcon).toBe('classic')
  for (const appIcon of ['whale-tail', '', null, 1]) expect(() => parsePreferences({ appIcon })).toThrow('appIcon')
  expect(parsePreferences({ topbarRestart: false }).topbarRestart).toBe(false)
  for (const topbarRestart of ['false', 0, null]) expect(() => parsePreferences({ topbarRestart })).toThrow('topbarRestart')
  expect(parsePreferences({ linuxHideTitlebar: true }).linuxHideTitlebar).toBe(true)
  for (const linuxHideTitlebar of ['true', 1, null]) expect(() => parsePreferences({ linuxHideTitlebar })).toThrow('linuxHideTitlebar')
  store.write({ ...DEFAULT_PREFERENCES, appIcon: 'classic', topbarRestart: false, linuxHideTitlebar: true })
  expect(JSON.parse(readFileSync(store.file, 'utf8'))).not.toHaveProperty('appIcon')
  expect(JSON.parse(readFileSync(store.file, 'utf8'))).not.toHaveProperty('topbarRestart')
  expect(JSON.parse(readFileSync(store.file, 'utf8'))).not.toHaveProperty('linuxHideTitlebar')
  expect(JSON.parse(readFileSync(store.file, 'utf8'))).not.toHaveProperty('experienceProgram')
  expect(JSON.parse(readFileSync(store.extraFile, 'utf8'))).toEqual({ hostStartupTimeout: 120, appIcon: 'classic', topbarRestart: false, linuxHideTitlebar: true, experienceProgram: true })
  expect(new DesktopPreferenceStore(home).read()).toMatchObject({ appIcon: 'classic', topbarRestart: false, experienceProgram: true })
  // Setup saves the icon alone; an earlier extra file without appIcon, topbarRestart or experienceProgram reads as the defaults.
  writeFileSync(store.extraFile, JSON.stringify({ hostStartupTimeout: 300 }))
  expect(store.readExtra()).toEqual({ hostStartupTimeout: 300, appIcon: 'default', topbarRestart: true, linuxHideTitlebar: false, experienceProgram: true })
  store.writeExtra({ appIcon: 'classic' })
  expect(JSON.parse(readFileSync(store.extraFile, 'utf8'))).toEqual({ hostStartupTimeout: 300, appIcon: 'classic' })
  expect(() => store.writeExtra({ appIcon: 'neon' as 'classic' })).toThrow('appIcon')
  writeFileSync(store.extraFile, JSON.stringify({ appIcon: 'neon', topbarRestart: 'yes' }))
  expect(store.read()).toMatchObject({ appIcon: 'default', topbarRestart: true })
  expect(warnings).toEqual([
    `Ignored an invalid appIcon in ${store.extraFile}`,
    `Ignored an invalid topbarRestart in ${store.extraFile}`,
  ])
})

it('backs up a malformed manifest, repairs without deleting data, and restores the last working config', async () => {
  const { profiles, recovery, home } = environment()
  const dir = profiles.directory('desktop')
  writeFileSync(join(dir, 'cordis.patch.yml'), '# working\n[]\n')
  profiles.setFeatures('desktop', { market: true, remoteControl: true })
  const original = readFileSync(join(dir, 'package.json'), 'utf8')
  recovery.checkpoint('desktop')
  const checkpoint = recovery.latest('desktop')!
  recovery.checkpoint('desktop')
  expect(recovery.latest('desktop')).toEqual(checkpoint)
  writeFileSync(join(dir, 'package.json'), '{ broken JSON')
  writeFileSync(join(dir, 'cordis.patch.yml'), '[broken: yaml')
  writeFileSync(join(home, 'credentials.json'), 'do not change')
  writeFileSync(join(home, 'cordis.patch.yml'), 'global broken')
  const backup = await profiles.recover('desktop')
  expect(readFileSync(join(backup, 'package.json'), 'utf8')).toBe('{ broken JSON')
  expect(readFileSync(join(backup, 'cordis.patch.yml'), 'utf8')).toBe('[broken: yaml')
  expect(recovery.repairBackup('desktop')?.directory).toBe(backup)
  expect(readFileSync(join(checkpoint.directory, 'package.json'), 'utf8')).toBe(original)
  expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dsh.profile.bundles).toEqual(WEB_BUNDLES)
  expect(profiles.features('desktop')).toEqual({ market: false, remoteControl: false })
  expect(readFileSync(join(home, 'credentials.json'), 'utf8')).toBe('do not change')
  expect(readFileSync(join(home, 'cordis.patch.yml'), 'utf8')).toBe('global broken')
  await recovery.restore('desktop')
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(original)
  expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe('# working\n[]\n')
  expect(profiles.features('desktop')).toEqual({ market: true, remoteControl: true })
  recovery.repairGlobalPatch()
  expect(readFileSync(join(home, 'cordis.patch.yml'), 'utf8')).toBe('[]\n')
})

it('offers the latest repair backup as a restore target until a restore replaces the repaired configuration', async () => {
  const { profiles, recovery } = environment()
  const dir = profiles.directory('desktop')
  // Backups sort by their millisecond names, so each step starts in a later millisecond.
  const later = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5))
  profiles.setFeatures('desktop', { market: true, remoteControl: true })
  profiles.finishOnboarding('desktop')
  const original = readFileSync(join(dir, 'package.json'), 'utf8')
  recovery.checkpoint('desktop')
  expect(recovery.repairBackup('desktop')).toBeNull()
  await later()
  const backup = await profiles.recover('desktop')
  await later()
  // The repaired Profile starts successfully before the user undoes the repair.
  recovery.checkpoint('desktop')
  const repair = recovery.repairBackup('desktop')!
  expect(repair).toMatchObject({ directory: backup })
  expect(recovery.checkpoints('desktop').map(item => item.id)).not.toContain(repair.id)
  expect(recovery.find('desktop', repair.id)).toEqual(repair)
  expect(recovery.find('desktop', 'missing')).toBeUndefined()
  expect(profiles.onboardingRequired('desktop')).toBe(true)
  await later()
  await recovery.restore('desktop', repair.id)
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(original)
  expect(profiles.features('desktop')).toEqual({ market: true, remoteControl: true })
  expect(profiles.onboardingRequired('desktop')).toBe(false)
  expect(recovery.repairBackup('desktop')).toBeNull()
})

it('stops offering to undo a repair once the Profile has more recent backups than it reads', async () => {
  const { profiles, recovery } = environment()
  await profiles.recover('desktop')
  // Backups sort by their millisecond names; the later ones must not share the repair's millisecond.
  await new Promise(resolve => setTimeout(resolve, 5))
  for (let index = 1; index < REPAIR_UNDO_WINDOW; index++) recovery.backup('desktop', 'before-plugin-disable')
  expect(recovery.repairBackup('desktop')).not.toBeNull()
  recovery.backup('desktop', 'before-plugin-enable')
  expect(recovery.repairBackup('desktop')).toBeNull()
})

it('refuses corrupt backups and linked configuration before modifying original files', async () => {
  const { profiles, recovery } = environment()
  recovery.checkpoint('desktop')
  const checkpoint = recovery.latest('desktop')!
  const dir = profiles.directory('desktop')
  const original = readFileSync(join(dir, 'package.json'), 'utf8')
  writeFileSync(join(checkpoint.directory, 'package.json'), 'tampered')
  await expect(recovery.restore('desktop')).rejects.toThrow('checksum')
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(original)
  const outside = environment()
  rmSync(join(dir, 'cordis.patch.yml'))
  // Directory junctions exercise link rejection on Windows without symlink privileges.
  symlinkSync(
    process.platform === 'win32' ? outside.profiles.directory('desktop') : join(outside.profiles.directory('desktop'), 'cordis.patch.yml'),
    join(dir, 'cordis.patch.yml'),
    process.platform === 'win32' ? 'junction' : 'file',
  )
  await expect(profiles.recover('desktop')).rejects.toThrow('regular file')
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(original)
})

it('archives inactive Profiles and refuses active/default removal', () => {
  const { profiles, recovery } = environment()
  profiles.create('work')
  expect(() => recovery.removeProfile('desktop', 'work')).toThrow()
  expect(() => recovery.removeProfile('work', 'work')).toThrow()
  recovery.removeProfile('work', 'desktop')
  expect(profiles.list()).toEqual(['desktop'])
  expect(lstatSync(join(recovery.directory, 'removed-profiles')).isDirectory()).toBe(true)
})

it('exports only bounded redacted diagnostics, including secrets split across chunks', () => {
  const { home } = environment()
  const log = new DesktopDiagnostics(home); logs.push(log)
  log.hostChunk('Authorization: Bear')
  log.hostChunk('er private-token\nCookie: secret-cookie\n')
  log.append('debug information', 'debug')
  const data = log.export({ version: 'next-dev', platform: 'test', selected: 'desktop', profiles: [], unavailableProfiles: [], phase: 'error',
    safeMode: false, failure: 'token=private-token', features: { market: false, remoteControl: false }, preferences: { ...DEFAULT_PREFERENCES },
    trayAvailable: true, browserUrl: null, lan: null, busy: false, home, notificationsAvailable: true, checkpoint: null, logs: '' } satisfies DesktopState)
  expect(data).not.toContain('private-token')
  expect(data).not.toContain('secret-cookie')
  expect(data).not.toContain('debug information')
  expect(JSON.parse(data).runtime).not.toHaveProperty('home')
  log.hostChunk('x'.repeat(200_000))
  expect(log.snapshot().length).toBeLessThanOrEqual(128 * 1024)
})

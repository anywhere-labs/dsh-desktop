import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { composeEntries, createRuntimeResolution, getDshRuntimeVersion, loadOverlayPatches, loadProfileDirectory, resolveBundleDir, setProfileVersionExemption, type ProfilePnpmInvocation } from '@deepseek-ai/dsh-app-boot'
import { OFFICIAL_ON_DEMAND_CATALOG, ON_DEMAND_BUNDLES } from '@deepseek-ai/dsh-official-bundles'
import { OPTIONAL_BUNDLES } from '../src/upstream-family.ts'
import { AA_PACKAGE, AGENT_BRIDGE_PACKAGE, COMMUNITY_MARKET_PACKAGE, DSH_MARKET_PACKAGE, LEGACY_AA_V2_PACKAGE, loadNextProfile, NEXT_PACKAGE, NextProfiles, OFFICIAL_MARKET_PACKAGE, OFFLINE_CLEANUP_PNPM_ARGS, ON_DEMAND_REMOVAL_BACKOFF_MS, profileName, readActiveSelfUpdatedBundleVersion, readNextProfilePatches, TOKENS_ANYWHERE_PACKAGE, WEB_BUNDLES } from '../src/profiles.ts'
import { DEFAULT_OFFICIAL_MARKET_INDEX_URL } from '../src/profile-plugin-market.ts'
import * as privateFiles from '../src/private-files.ts'
import * as linkProjections from '../../dsh-plugin-desktop/src/link-projections.ts'

const roots: string[] = []
function profiles() { const home = mkdtempSync(join(tmpdir(), 'dsh-next-profiles-')); roots.push(home); return new NextProfiles(home) }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it.each(['../outside', 'a/b', 'a\\b', 'node_modules', 'CON', '', 'a'.repeat(65)])('rejects invalid profile name %s', name => {
  expect(() => profileName(name)).toThrow()
})
it('ships optional Office and IM and resolves on-demand sidechat from the active Profile', async () => {
  const manager = profiles()
  const profileDir = manager.create('work')
  const runtime = await createRuntimeResolution({ installAnchor: NEXT_PACKAGE, home: manager.home })
  const office = '@deepseek-ai/dsh-office-frame-forwarding-bundle'
  const im = '@deepseek-ai/dsh-im-bundle'
  expect(OPTIONAL_BUNDLES).toContain(office)
  expect(ON_DEMAND_BUNDLES).not.toContain(office)
  expect(ON_DEMAND_BUNDLES).not.toContain(im)
  expect(runtime.entries.find(entry => entry.name === office)?.scope).toBe('installation')
  expect(runtime.entries.find(entry => entry.name === im)?.scope).toBe('installation')
  expect(OFFICIAL_ON_DEMAND_CATALOG.some(entry => entry.packageName === im)).toBe(false)
  const sidechat = '@deepseek-ai/dsh-client-ui-sidechat'
  expect(ON_DEMAND_BUNDLES).toContain(sidechat)
  expect(runtime.entries.some(entry => entry.name === sidechat)).toBe(false)
  expect(() => resolveBundleDir('dsh', sidechat, NEXT_PACKAGE, profileDir)).toThrow()
  const dir = join(profileDir, 'node_modules', sidechat)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: sidechat }))
  expect(resolveBundleDir('dsh', sidechat, NEXT_PACKAGE, profileDir)).toBe(dir)
  const sidechatEntry = OFFICIAL_ON_DEMAND_CATALOG.find(entry => entry.packageName === sidechat)
  expect(sidechatEntry?.meta.title.zh).toBeTruthy()
})
it('starts fresh homes with desktop and preserves an explicitly selected legacy Profile', () => {
  const manager = profiles()
  expect(manager.active).toBe('desktop')
  const legacy = manager.ensure('default')
  const original = readFileSync(join(legacy, 'package.json'), 'utf8')
  manager.ensure(manager.active)
  expect(manager.features('desktop')).toEqual({ remoteControl: false, market: false })
  expect(JSON.parse(readFileSync(join(manager.directory('desktop'), 'package.json'), 'utf8')).dsh.profile.bundles)
    .not.toContain(COMMUNITY_MARKET_PACKAGE)
  expect(manager.list()).toEqual(['default', 'desktop'])
  expect(readFileSync(join(legacy, 'package.json'), 'utf8')).toBe(original)
  manager.select('default')
  expect(new NextProfiles(manager.home).active).toBe('default')
  expect(manager.selectable('desktop')).toBe(true)
})
it('opens an existing Web Profile without recording a Next bundle for other launchers', () => {
  const manager = profiles()
  const dir = manager.create('work')
  const path = join(dir, 'package.json')
  const original = JSON.parse(readFileSync(path, 'utf8'))
  original.dsh.profile.bundles = original.dsh.profile.bundles.filter((name: string) =>
    name !== 'dsh-plugin-desktop-beta' && name !== COMMUNITY_MARKET_PACKAGE)
  delete original.dsh.desktopNextPlugins
  delete original.dsh.desktopNextScheduleBundle
  original.custom = 'stable-setting'
  const bytes = JSON.stringify(original)
  writeFileSync(path, bytes)
  expect(manager.selectable('work')).toBe(true)
  expect(manager.features('work')).toEqual({ remoteControl: false, market: false })
  manager.select('work')
  expect(readFileSync(path, 'utf8')).toBe(bytes)

  const profile = loadNextProfile(dir, manager.home)
  expect(profile.layers.map(layer => layer.packageName)).toContain('dsh-plugin-desktop-beta')
  expect(loadProfileDirectory('stable', dir, NEXT_PACKAGE).layers.map(layer => layer.packageName))
    .not.toContain('dsh-plugin-desktop-beta')
  const adopted = JSON.parse(readFileSync(path, 'utf8'))
  expect(adopted.custom).toBe('stable-setting')
  expect(adopted.dsh.profile.bundles).toEqual(original.dsh.profile.bundles)
  expect(manager.features('work')).toEqual({ remoteControl: false, market: false })
  expect(readdirSync(manager.home)).not.toContain('recovery')
  // The only Next write is its one-time Scheduled Tasks migration marker.
  const { desktopNextScheduleBundle, ...shared } = adopted.dsh
  expect(desktopNextScheduleBundle).toBe(2)
  expect(shared).toEqual(original.dsh)
  const marked = readFileSync(path, 'utf8')
  manager.ensure('work')
  expect(readFileSync(path, 'utf8')).toBe(marked)
})
it('isolates profile configuration and preserves existing files on ensure', () => {
  const manager = profiles()
  const first = manager.ensure('desktop')
  manager.create('work')
  expect(manager.features('work')).toEqual({ remoteControl: false, market: false })
  writeFileSync(join(first, 'cordis.patch.yml'), '# user patch\n[]\n')
  manager.ensure('desktop')
  manager.setFeatures('work', { remoteControl: true, market: false })
  manager.select('work')
  expect(new NextProfiles(manager.home).active).toBe('work')
  expect(manager.features('desktop')).toEqual({ remoteControl: false, market: false })
  expect(manager.features('work')).toEqual({ remoteControl: true, market: false })
  expect(readFileSync(join(first, 'cordis.patch.yml'), 'utf8')).toBe('# user patch\n[]\n')
  expect(() => manager.create('work')).toThrow()
})

it('records onboarding per Profile together with its plugin choices and retains unrelated configuration', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  manager.create('work')
  const file = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  manifest.dsh.profile.bundles.push('my-plugin')
  manifest.dependencies = { 'my-plugin': '1.0.0' }
  manifest.custom = 'keep'
  writeFileSync(file, JSON.stringify(manifest))
  expect(manager.onboardingRequired('desktop')).toBe(true)
  manager.finishOnboarding('desktop', { features: { market: false, dshMarket: true, remoteControl: true }, computerUse: true })
  const reread = new NextProfiles(manager.home)
  reread.ensure('desktop')
  expect(reread.onboardingRequired('desktop')).toBe(false)
  expect(reread.accountSetupPending('desktop')).toBe(true)
  expect(reread.accountSetupPending('work')).toBe(false)
  reread.dismissAccountSetup('desktop')
  expect(new NextProfiles(manager.home).accountSetupPending('desktop')).toBe(false)
  expect(reread.onboardingRequired('work')).toBe(true)
  expect(reread.features('desktop')).toEqual({ market: false, dshMarket: true, remoteControl: true })
  expect(reread.computerUseEnabled('desktop')).toBe(true)
  expect(reread.computerUseEnabled('work')).toBe(false)
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
    custom: 'keep', dependencies: manifest.dependencies,
    dsh: { desktopNextOnboarding: { version: 1, outcome: 'completed' }, profile: { bundles: expect.arrayContaining(['my-plugin']) } },
  })
  manager.select('work'); manager.select('desktop')
  expect(manager.onboardingRequired('desktop')).toBe(false)
})

it('enables the official custom plugin market bundle and preconfigures the built-in dsh-market index source on onboarding', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const patchPath = join(dir, 'cordis.patch.yml')
  writeFileSync(patchPath, `# keep comment\n- id: plugin-market\n  name: '@deepseek-ai/dsh-plugin-market'\n  config:\n    indexes:\n      - https://example.com/custom-index.json\n`)
  manager.finishOnboarding('desktop', { features: { market: false, officialMarket: true, remoteControl: false }, computerUse: false })
  expect(manager.features('desktop')).toEqual({ market: false, officialMarket: true, remoteControl: false })
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  expect(manifest.dsh.profile.bundles).toContain(OFFICIAL_MARKET_PACKAGE)
  expect(manifest.dsh.profile.bundles).not.toContain(COMMUNITY_MARKET_PACKAGE)
  expect(manifest.dsh.profile.bundles).not.toContain(DSH_MARKET_PACKAGE)
  const saved = readFileSync(patchPath, 'utf8')
  expect(saved).toContain('# keep comment')
  const profile = loadNextProfile(dir, manager.home)
  const rows = composeEntries([...profile.layers.map(layer => layer.patches), profile.patches])
  expect(rows.find(row => row.id === 'plugin-market')?.config).toEqual({
    indexes: [DEFAULT_OFFICIAL_MARKET_INDEX_URL, 'https://example.com/custom-index.json'],
  })
  manager.finishOnboarding('desktop', { features: { market: false, dshMarket: true, officialMarket: true, remoteControl: false }, computerUse: false })
  expect(manager.features('desktop')).toEqual({ market: false, dshMarket: true, officialMarket: true, remoteControl: false })
})

it('skips onboarding without changing current choices, while a recreated Profile starts fresh', () => {
  const manager = profiles()
  const dir = manager.create('work')
  manager.setFeatures('work', { market: false, dshMarket: true, remoteControl: true })
  const patch = '# existing choice\n- id: computer-use-cua-driver-native\n  disabled: false\n'
  writeFileSync(join(dir, 'cordis.patch.yml'), patch)
  manager.finishOnboarding('work')
  expect(manager.accountSetupPending('work')).toBe(false)
  expect(manager.onboardingRequired('work')).toBe(false)
  expect(manager.features('work')).toEqual({ market: false, dshMarket: true, remoteControl: true })
  expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe(patch)
  expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dsh.desktopNextOnboarding.outcome).toBe('skipped')
  rmSync(dir, { recursive: true })
  manager.create('work')
  expect(manager.onboardingRequired('work')).toBe(true)
  expect(manager.computerUseEnabled('work')).toBe(false)
})

it.each([
  { market: true, dshMarket: true, remoteControl: false },
  { market: true, remoteControl: 'yes' },
  { market: false, remoteControl: false, extra: true },
])('leaves onboarding incomplete and configuration untouched on invalid choices %j', value => {
  const manager = profiles()
  const file = join(manager.ensure('desktop'), 'package.json')
  const original = readFileSync(file, 'utf8')
  expect(() => manager.finishOnboarding('desktop', { features: value, computerUse: false })).toThrow()
  expect(readFileSync(file, 'utf8')).toBe(original)
  expect(manager.onboardingRequired('desktop')).toBe(true)
})

it.each([true, false])('saves Computer Use=%s in the official row without losing comments, expressions or other overrides', enabled => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const patchPath = join(dir, 'cordis.patch.yml')
  writeFileSync(patchPath, `# My Profile\n- id: agent\n  config:\n    label: !!js "'keep'"\n- id: computer-use-cua-driver-native\n  disabled: false # first override\n- id: computer-use-cua-driver-native\n  name: '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native'\n  disabled: true # final override\n`)
  expect(manager.computerUseEnabled('desktop')).toBe(false)
  manager.finishOnboarding('desktop', { features: { market: false, remoteControl: false }, computerUse: enabled })
  const saved = readFileSync(patchPath, 'utf8')
  expect(saved).toContain('# My Profile')
  expect(saved).toContain('!!js')
  expect(saved).toContain('# first override')
  expect(saved).toContain('# final override')
  const profile = loadNextProfile(dir, manager.home)
  const rows = composeEntries([...profile.layers.map(layer => layer.patches), profile.patches])
  expect(rows.find(row => row.id === 'computer-use-cua-driver-native')?.disabled).toBe(!enabled)
  expect(manager.computerUseEnabled('desktop')).toBe(enabled)
  // Subsequent official manager edits own the row; completion never forces it back on.
  writeFileSync(patchPath, '- id: computer-use-cua-driver-native\n  disabled: true\n')
  manager.ensure('desktop')
  expect(manager.computerUseEnabled('desktop')).toBe(false)
  expect(manager.onboardingRequired('desktop')).toBe(false)
})

it.each([undefined, 'yes', 1, null])('rejects an invalid Computer Use choice %j before writing either file', computerUse => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const manifest = readFileSync(join(dir, 'package.json'), 'utf8')
  const patch = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')
  expect(() => manager.finishOnboarding('desktop', { features: { market: false, remoteControl: false }, computerUse })).toThrow('Computer Use')
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(manifest)
  expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe(patch)
})

it('reads the saved enablement through later configuration-only and name-mismatched overrides', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  writeFileSync(join(dir, 'cordis.patch.yml'), '- id: computer-use-cua-driver-native\n  disabled: false\n- id: computer-use-cua-driver-native\n  config: {}\n- id: computer-use-cua-driver-native\n  name: another-plugin\n  disabled: true\n')
  expect(manager.computerUseEnabled('desktop')).toBe(true)
})

it.each([': broken: [yaml', 'disabled: false\n'])('does not overwrite an invalid patch while completing onboarding: %s', patch => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const manifest = readFileSync(join(dir, 'package.json'), 'utf8')
  writeFileSync(join(dir, 'cordis.patch.yml'), patch)
  expect(() => manager.finishOnboarding('desktop', { features: { market: false, remoteControl: false }, computerUse: true })).toThrow()
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(manifest)
  expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe(patch)
  expect(manager.onboardingRequired('desktop')).toBe(true)
})

it('restores the original patch and leaves onboarding pending when completion cannot be saved', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const patch = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')
  const write = vi.spyOn(privateFiles, 'atomicJson').mockImplementationOnce(() => { throw new Error('Cannot save manifest') })
  try {
    expect(() => manager.finishOnboarding('desktop', { features: { market: false, remoteControl: true }, computerUse: true })).toThrow('Cannot save manifest')
    expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe(patch)
    expect(manager.onboardingRequired('desktop')).toBe(true)
    expect(manager.features('desktop')).toEqual({ market: false, remoteControl: false })
  } finally { write.mockRestore() }
})
it('refuses a symlinked profile before writing outside Next home', () => {
  const manager = profiles()
  const outside = profiles()
  mkdirSync(join(manager.home, 'profiles'))
  symlinkSync(outside.home, join(manager.home, 'profiles', 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  expect(() => manager.ensure('escape')).toThrow('real directory')
})
it('recovers like upstream without parsing broken patches or deleting plugin packages and home patches, then runs Desktop setup again', async () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  manifest.dsh.profile.bundles.push('missing-third-party-plugin')
  manifest.dependencies = { 'missing-third-party-plugin': '1.0.0' }
  manifest.dsh.desktopNextPlugins = 1
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  const broken = ': invalid: [yaml'
  writeFileSync(join(dir, 'cordis.patch.yml'), broken)
  writeFileSync(join(manager.home, 'cordis.patch.yml'), '# keep home patch\n[]\n')
  mkdirSync(join(dir, 'node_modules', 'missing-third-party-plugin'), { recursive: true })
  writeFileSync(join(dir, 'node_modules', 'missing-third-party-plugin', 'keep'), 'plugin')
  manager.setFeatures('desktop', { remoteControl: true, market: true })
  manager.finishOnboarding('desktop')
  const original = readFileSync(join(dir, 'package.json'), 'utf8')
  const backup = await manager.recover('desktop')
  expect(readFileSync(join(backup, 'package.json'), 'utf8')).toBe(original)
  expect(readFileSync(join(backup, 'cordis.patch.yml'), 'utf8')).toBe(broken)
  // Upstream's repair moves the patch beside itself; the Profile continues from an empty one.
  expect(readdirSync(dir).filter(name => name.startsWith('cordis.patch.yml.bak-')).map(name => readFileSync(join(dir, name), 'utf8'))).toEqual([broken])
  expect(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')).toBe('[]\n')
  const repaired = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  expect(repaired.dsh.profile.bundles).toEqual(WEB_BUNDLES)
  expect(repaired.dependencies).toEqual({ 'missing-third-party-plugin': '1.0.0' })
  expect(repaired.dsh.desktopNextPlugins).toBe(1)
  expect(manager.features('desktop')).toEqual({ remoteControl: false, market: false })
  expect(manager.onboardingRequired('desktop')).toBe(true)
  expect(readFileSync(join(dir, 'node_modules', 'missing-third-party-plugin', 'keep'), 'utf8')).toBe('plugin')
  expect(readFileSync(join(manager.home, 'cordis.patch.yml'), 'utf8')).toContain('keep home patch')
})
it.each([
  ['an unreadable manifest', '{ broken JSON', {}],
  ['a manifest whose dsh section is not an object', JSON.stringify({ name: 'desktop', dependencies: { kept: '1.0.0' }, dsh: 'broken' }), { dependencies: { kept: '1.0.0' } }],
  ['a missing manifest', undefined, {}],
])('replaces %s before the upstream repair', async (_case, text, kept) => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  if (text === undefined) rmSync(join(dir, 'package.json'))
  else writeFileSync(join(dir, 'package.json'), text)
  const backup = await manager.recover('desktop')
  expect(existsSync(join(backup, 'package.json'))).toBe(text !== undefined)
  expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))).toMatchObject({ ...kept, dsh: { profile: { bundles: WEB_BUNDLES } } })
  expect(manager.selectable('desktop')).toBe(true)
  expect(manager.onboardingRequired('desktop')).toBe(true)
})
it('drops one leading BOM from a configuration read', () => {
  const path = join(profiles().home, 'configuration.json')
  writeFileSync(path, '\uFEFF\uFEFF{"value":"a\uFEFFb"}')
  expect(privateFiles.readPrivateFile(path)).toBe('\uFEFF{"value":"a\uFEFFb"}')
})
it('removes a BOM from an opened Profile manifest because the upstream Host read rejects one', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const path = join(dir, 'package.json')
  const original = readFileSync(path, 'utf8')
  writeFileSync(path, `\uFEFF${original}`)
  manager.ensure('desktop')
  expect(readFileSync(path, 'utf8')).toBe(original)
  const removed = lstatSync(path).mtimeMs
  manager.ensure('desktop')
  expect(lstatSync(path).mtimeMs).toBe(removed)
  writeFileSync(path, `\uFEFF${original}`)
  expect(() => loadNextProfile(dir, manager.home)).not.toThrow()
  expect(readFileSync(path, 'utf8')).toBe(original)
})
it('reads a Profile with a BOM for the selector without rewriting it', () => {
  const manager = profiles()
  const path = join(manager.ensure('work'), 'package.json')
  writeFileSync(path, `\uFEFF${readFileSync(path, 'utf8')}`)
  expect(manager.selectable('work')).toBe(true)
  expect(manager.features('work')).toEqual({ remoteControl: false, market: false })
  expect(readFileSync(path, 'utf8').startsWith('\uFEFF')).toBe(true)
})
it('reads a Profile selection with a BOM', () => {
  const manager = profiles()
  manager.ensure('work')
  manager.select('work')
  const path = join(manager.home, 'desktop-next.json')
  writeFileSync(path, `\uFEFF${readFileSync(path, 'utf8')}`)
  expect(new NextProfiles(manager.home).active).toBe('work')
})
it('keeps a manifest with a BOM through the upstream repair', async () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const path = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, `\uFEFF${JSON.stringify({ ...manifest, dependencies: { kept: '1.0.0' } })}`)
  const backup = await manager.recover('desktop')
  expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ name: manifest.name, dependencies: { kept: '1.0.0' }, dsh: { profile: { bundles: WEB_BUNDLES } } })
  expect(JSON.parse(readFileSync(join(backup, 'package.json'), 'utf8')).dependencies).toEqual({ kept: '1.0.0' })
})
it.each(['desktop', 'work', 'default'])('offers the Browser in %s without enabling optional bundles or overriding user choices', name => {
  const manager = profiles()
  const dir = manager.ensure(name)
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  for (const bundle of OPTIONAL_BUNDLES) expect(manifest.dsh.profile.bundles).not.toContain(bundle)
  const profile = loadNextProfile(dir, manager.home)
  const layers = profile.layers.map(layer => layer.patches)
  const browser = (patches = loadOverlayPatches('next', profile.patchPath)) =>
    composeEntries([...layers, patches]).find(row => row.id === 'ui-sidebar-browser')
  expect(browser()).toMatchObject({ name: '@deepseek-ai/dsh-client-ui-sidebar-browser', disabled: false })
  for (const disabled of [true, false]) {
    writeFileSync(profile.patchPath, `- id: ui-sidebar-browser\n  disabled: ${disabled}\n`)
    expect(browser()?.disabled).toBe(disabled)
  }
})

it('composes optional AA and Market while retaining the official Web layout', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  manager.setFeatures('desktop', { remoteControl: true, market: true, dshMarket: true })
  const profile = loadNextProfile(dir, manager.home)
  const rows = composeEntries([...profile.layers.map(layer => layer.patches), loadOverlayPatches('next', join(dir, 'desktop-next.cordis.patch.json'))])
  expect(rows.some(row => row.name === AA_PACKAGE && !row.disabled)).toBe(true)
  expect(rows.some(row => row.name === COMMUNITY_MARKET_PACKAGE && !row.disabled)).toBe(true)
  expect(rows.some(row => row.name === DSH_MARKET_PACKAGE && !row.disabled)).toBe(true)
  expect(rows.some(row => row.id === 'ui-layout' && !row.disabled)).toBe(true)
  expect(rows.some(row => row.name === '@deepseek-ai/dsh-computer-use' && !row.disabled)).toBe(true)
  expect(rows.some(row => row.name === '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native' && row.disabled)).toBe(true)
  // Client module discovery requires a package root, not the previous /extensions subpath.
  expect(rows.find(row => row.id === 'desktop-next-capabilities')?.name).toBe('dsh-plugin-desktop-beta')
  const overlayPath = join(dir, 'desktop-next.cordis.patch.json')
  const overlays = [fileURLToPath(new URL('../host.cordis.patch.yml', import.meta.url)), overlayPath]
  const reread = readNextProfilePatches(dir, manager.home, overlays)
  const reconciled = composeEntries([reread])
  expect(reconciled.some(row => row.name === 'dsh-community-market' && !row.disabled)).toBe(true)
  expect(reconciled.find(row => row.id === 'webserver')?.disabled).toBe(true)
  expect(reconciled.some(row => row.name === 'dsh-plugin-desktop-beta/webserver' && !row.disabled)).toBe(true)
  writeFileSync(profile.patchPath, '- id: ui-sidebar-browser\n  disabled: true\n- id: computer-use-cua-driver-native\n  disabled: false\n')
  const updated = composeEntries([readNextProfilePatches(dir, manager.home, overlays)])
  expect(updated.find(row => row.id === 'ui-sidebar-browser')?.disabled).toBe(true)
  expect(updated.find(row => row.id === 'computer-use-cua-driver-native')?.disabled).toBe(false)
  const pending = composeEntries([readNextProfilePatches(dir, manager.home, overlays,
    [{ id: 'ui-sidebar-browser', disabled: false }])])
  expect(pending.find(row => row.id === 'ui-sidebar-browser')?.disabled).toBe(false)
  manager.setFeatures('desktop', { remoteControl: false, market: false })
  const disabled = composeEntries([readNextProfilePatches(dir, manager.home, overlays)])
  expect(disabled.some(row => !row.disabled && (row.name === AA_PACKAGE || row.name === 'dsh-community-market'))).toBe(false)
  expect(loadOverlayPatches('next', overlayPath)).toEqual([])
  manager.setFeatures('desktop', { remoteControl: true, market: false })
  const reenabled = composeEntries([readNextProfilePatches(dir, manager.home, overlays)])
  expect(reenabled.some(row => row.name === AGENT_BRIDGE_PACKAGE && !row.disabled)).toBe(true)
  expect(loadOverlayPatches('next', overlayPath)).toEqual([])
})

it('clears legacy v2 generated overlay overrides across Profiles without touching legacy files on disk', () => {
  const manager = profiles()
  for (const name of ['desktop', 'work']) {
    const dir = manager.ensure(name)
    manager.setFeatures(name, { remoteControl: true, market: false })
    const legacyRoot = join(manager.home, 'agents-anywhere', name)
    mkdirSync(legacyRoot, { recursive: true })
    const legacyState = join(legacyRoot, 'settings.json')
    writeFileSync(legacyState, '{"fixture":"preserve"}')
    const overlayPath = join(dir, 'desktop-next.cordis.patch.json')
    writeFileSync(overlayPath, JSON.stringify([{ id: 'agents-anywhere-bridge-next', config: {
      dshHome: manager.home, stateRoot: legacyRoot,
    } }]))
    loadNextProfile(dir, manager.home)
    const rows = composeEntries([readNextProfilePatches(dir, manager.home, [overlayPath])])
    const bridgeRow = rows.find(row => row.name === AGENT_BRIDGE_PACKAGE)
    expect(bridgeRow?.disabled).not.toBe(true)
    expect(JSON.parse(readFileSync(overlayPath, 'utf8'))).toEqual([])
    expect(readFileSync(legacyState, 'utf8')).toBe('{"fixture":"preserve"}')
  }
})

it('refuses to overwrite an unmanaged bundle fallback', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  mkdirSync(join(manager.home, 'profiles', 'node_modules', 'dsh-plugin-desktop-beta'), { recursive: true })
  expect(() => loadNextProfile(dir, manager.home)).toThrow('unmanaged package')
})

it('marks broken or non-Next Profiles unavailable without modifying or loading them', () => {
  const manager = profiles()
  manager.ensure('desktop')
  const broken = manager.create('broken')
  writeFileSync(join(broken, 'package.json'), '{broken')
  const foreign = manager.create('foreign')
  writeFileSync(join(foreign, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['third-party'] } } }))
  expect(manager.list()).toEqual(['broken', 'desktop', 'foreign'])
  expect(manager.selectable('desktop')).toBe(true)
  expect(manager.selectable('broken')).toBe(false)
  expect(manager.selectable('foreign')).toBe(false)
  expect(() => manager.select('broken')).toThrow('unavailable')
  expect(manager.active).toBe('desktop')
  expect(readFileSync(join(broken, 'package.json'), 'utf8')).toBe('{broken')
})


it('migrates legacy switches once and preserves later official plugin selections across restarts', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const file = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  delete manifest.dsh.desktopNextPlugins
  manifest.dsh.profile.bundles = [...WEB_BUNDLES, 'dsh-plugin-desktop-beta', DSH_MARKET_PACKAGE]
  manifest.dependencies = { 'my-plugin': '1.0.0' }
  manifest.custom = 'keep'
  writeFileSync(file, JSON.stringify(manifest))
  writeFileSync(join(dir, 'desktop-next.features.json'), JSON.stringify({ market: false, remoteControl: true }))
  manager.ensure('desktop')
  expect(manager.features('desktop')).toEqual({ market: false, remoteControl: true, dshMarket: true })
  const migrated = JSON.parse(readFileSync(file, 'utf8'))
  expect(migrated).toMatchObject({ dependencies: manifest.dependencies, custom: 'keep' })
  expect(migrated.dsh.profile.bundles).not.toContain('dsh-plugin-desktop-beta')
  expect(loadProfileDirectory('stable', dir, NEXT_PACKAGE).layers.map(layer => layer.packageName))
    .not.toContain('dsh-plugin-desktop-beta')
  expect(readdirSync(join(manager.home, 'recovery'))).toHaveLength(1)
  // The official manager writes the bundle list, with no shell feature flag write.
  loadNextProfile(dir, manager.home)
  migrated.dsh.profile.bundles = [...WEB_BUNDLES, COMMUNITY_MARKET_PACKAGE, DSH_MARKET_PACKAGE]
  writeFileSync(file, JSON.stringify(migrated))
  manager.ensure('desktop')
  loadNextProfile(dir, manager.home)
  expect(manager.features('desktop')).toEqual({ market: true, remoteControl: false, dshMarket: true })
  const overlay = JSON.parse(readFileSync(join(dir, 'desktop-next.cordis.patch.json'), 'utf8'))
  expect(overlay).toEqual([])
  manager.create('work')
  expect(manager.features('work')).toEqual({ market: false, remoteControl: false })
})

it('never reselects a disabled dependency across a feature change', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const file = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  manifest.dependencies = { 'my-plugin': '1.0.0' }
  writeFileSync(file, JSON.stringify(manifest))

  manager.finishOnboarding('desktop', { features: { market: false, dshMarket: true, remoteControl: true }, computerUse: false })

  const after = JSON.parse(readFileSync(file, 'utf8'))
  expect(after.dsh.profile.bundles).not.toContain('my-plugin')
  expect(after.dependencies['my-plugin']).toBe('1.0.0')
  expect(after.dsh.profile.bundles).toContain(DSH_MARKET_PACKAGE)
  expect(after.dsh.profile.bundles).toContain(AA_PACKAGE)
  expect(after.dsh.profile.bundles).not.toContain(COMMUNITY_MARKET_PACKAGE)
})

/** A Profile an earlier Next left behind: marker 1 after rc.2 selected the bundle, none before. */
function earlierProfile(patch: string, { marker, bundle = false }: { marker?: number, bundle?: boolean } = {}) {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const file = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  if (marker === undefined) delete manifest.dsh.desktopNextScheduleBundle
  else manifest.dsh.desktopNextScheduleBundle = marker
  if (bundle) manifest.dsh.profile.bundles.push(SCHEDULE_BUNDLE)
  writeFileSync(file, JSON.stringify(manifest))
  writeFileSync(join(dir, 'cordis.patch.yml'), patch)
  const read = () => ({
    manifest: JSON.parse(readFileSync(file, 'utf8')) as { dsh: { desktopNextScheduleBundle?: number, profile: { bundles: string[] } } },
    patch: readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'),
  })
  return { manager, dir, file, read }
}
const SCHEDULE_BUNDLE = '@deepseek-ai/dsh-experimental-schedule-bundle'
const SCHEDULE_MODULES = ['@deepseek-ai/dsh-schedule', '@deepseek-ai/dsh-client-ui-schedule']

it('retires the Scheduled Tasks bundle and stale clock overrides while Schedule overrides keep applying', () => {
  const { manager, dir, file, read } = earlierProfile([
    '# keep me',
    '- id: ui-sidebar-browser',
    '  disabled: true',
    '- id: time-context',
    '  disabled: true',
    '- id: schedule',
    '  disabled: false',
    '- id: ui-schedule',
    '  disabled: false',
    '',
  ].join('\n'), { marker: 1, bundle: true })
  const profile = loadNextProfile(dir, manager.home)
  const after = read()
  expect(after.manifest.dsh.profile.bundles).not.toContain(SCHEDULE_BUNDLE)
  expect(after.manifest.dsh.desktopNextScheduleBundle).toBe(2)
  expect(after.patch).toBe('# keep me\n- id: ui-sidebar-browser\n  disabled: true\n- id: schedule\n  disabled: false\n- id: ui-schedule\n  disabled: false\n')
  expect(readdirSync(join(manager.home, 'recovery'))).toHaveLength(1)
  // The Web composition mounts Schedule itself now.
  const rows = composeEntries([...profile.layers.map(layer => layer.patches), profile.patches])
  for (const name of SCHEDULE_MODULES) {
    const row = rows.find(item => item.name === name)
    expect(row, name).toBeDefined()
    expect(row?.disabled, name).toBeFalsy()
  }

  // Once retired, later switches are the user's own and stay untouched.
  writeFileSync(join(dir, 'cordis.patch.yml'), '- id: schedule\n  disabled: true\n- id: time-context\n  disabled: true\n')
  const before = readFileSync(file, 'utf8')
  manager.ensure('desktop')
  expect(readFileSync(file, 'utf8')).toBe(before)
  expect(read().patch).toBe('- id: schedule\n  disabled: true\n- id: time-context\n  disabled: true\n')
})

it('keeps a Schedule switch an earlier release left off and rows that address other modules', () => {
  const { manager, dir, read } = earlierProfile([
    '- id: schedule',
    '  disabled: true',
    '- id: time-context',
    '  name: "@deepseek-ai/dsh-time-context"',
    '  disabled: false',
    '- id: time-context',
    '  name: some-other-clock',
    '  disabled: false',
    '- id: ui-schedule',
    '  config:',
    '    pageSize: 5',
    '',
  ].join('\n'))
  const profile = loadNextProfile(dir, manager.home)
  expect(read().patch).toBe('- id: schedule\n  disabled: true\n- id: time-context\n  name: some-other-clock\n  disabled: false\n- id: ui-schedule\n  config:\n    pageSize: 5\n')
  const rows = composeEntries([...profile.layers.map(layer => layer.patches), profile.patches])
  expect(rows.find(item => item.name === '@deepseek-ai/dsh-schedule')?.disabled).toBe(true)
  expect(rows.find(item => item.name === '@deepseek-ai/dsh-client-ui-schedule')?.disabled).toBeFalsy()
})

it('leaves a malformed patch for recovery and retires the Scheduled Tasks bundle later', () => {
  const { manager, dir, read } = earlierProfile('- id: time-context\n  disabled: [\n', { marker: 1, bundle: true })
  manager.ensure('desktop')
  expect(read().manifest.dsh.desktopNextScheduleBundle).toBe(1)
  expect(read().manifest.dsh.profile.bundles).toContain(SCHEDULE_BUNDLE)
  expect(read().patch).toBe('- id: time-context\n  disabled: [\n')
  writeFileSync(join(dir, 'cordis.patch.yml'), '- id: time-context\n  disabled: true\n')
  manager.ensure('desktop')
  expect(read().manifest.dsh.desktopNextScheduleBundle).toBe(2)
  expect(read().manifest.dsh.profile.bundles).not.toContain(SCHEDULE_BUNDLE)
  expect(read().patch).toBe('[]\n')
})

/** Lay out what a dsh 0.1.5 launcher left in the shared Profile: profile link -> owned link -> its installation. */
function projectLegacyPackages(home: string, dir: string) {
  const directoryLink = process.platform === 'win32' ? 'junction' : 'dir'
  const files: string[] = []
  const links: string[] = []
  for (const packageName of ['@deepseek-ai/dsh-scope', '@deepseek-ai/dsh-persona']) {
    const target = join(home, 'old-desktop', 'node_modules', packageName)
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'index.js'), 'old installation')
    files.push(join(target, 'index.js'))
    const owned = join(dir, '.dsh-module-fallback', 'node_modules', packageName)
    mkdirSync(dirname(owned), { recursive: true })
    symlinkSync(target, owned, directoryLink)
    const link = join(dir, 'node_modules', packageName)
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(owned, link, directoryLink)
    links.push(link)
  }
  return { files, links }
}

it('retires dsh 0.1.5 link projections before composing the Profile', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const { files, links } = projectLegacyPackages(manager.home, dir)
  loadNextProfile(dir, manager.home)
  for (const link of links) expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
  expect(existsSync(join(dir, '.dsh-module-fallback'))).toBe(false)
  for (const file of files) expect(readFileSync(file, 'utf8')).toBe('old installation')
})

it('still loads the Profile when the projection sweep fails', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const sweep = vi.spyOn(linkProjections, 'removeLinkProjectionsSafely').mockImplementation(() => {
    throw Object.assign(new Error('EBUSY: junction is locked'), { code: 'EBUSY' })
  })
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    expect(loadNextProfile(dir, manager.home).layers.map(layer => layer.packageName)).toContain('dsh-plugin-desktop-beta')
    expect(sweep).toHaveBeenCalledWith(dir)
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('could not remove dsh 0.1.5 link projections'))
  } finally { sweep.mockRestore(); stderr.mockRestore() }
})

/**
 * A pnpm stand-in that records its arguments and, like pnpm's own `remove`, drops the named dependencies.
 * @param root - directory for the script and its record.
 * @param failure - pnpm's error output, to fail with instead.
 * @returns the invocation and the calls it recorded.
 */
function fakePnpm(root: string, failure?: string): { invocation: ProfilePnpmInvocation; calls(): { args: string[]; cwd: string }[] } {
  const script = join(root, 'fake-pnpm.mjs')
  const record = join(root, 'fake-pnpm.jsonl')
  writeFileSync(script, [
    "import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    "appendFileSync(process.env.FAKE_PNPM_RECORD, JSON.stringify({ args, cwd: process.cwd() }) + '\\n')",
    'if (process.env.FAKE_PNPM_FAILURE) { process.stderr.write(process.env.FAKE_PNPM_FAILURE); process.exit(1) }',
    "const manifest = JSON.parse(readFileSync('package.json', 'utf8'))",
    "for (const name of args.slice(args.indexOf('remove') + 1)) { delete manifest.dependencies[name]; rmSync('node_modules/' + name, { recursive: true, force: true }) }",
    "writeFileSync('package.json', JSON.stringify(manifest, null, 2) + '\\n')",
  ].join('\n'))
  return {
    invocation: { command: process.execPath, args: [script], env: { FAKE_PNPM_RECORD: record, ...failure === undefined ? {} : { FAKE_PNPM_FAILURE: failure } } },
    calls: () => existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; cwd: string }) : [],
  }
}

/**
 * Save and select on-demand bundles in a Profile, placing the installed ones as pnpm's hoisted layout does.
 * @param dir - the Profile directory.
 * @param saved - the exact version each dependency was saved with.
 * @param installed - the version of each copy pnpm placed, where it differs from the saved one or the copy is absent.
 */
function saveOnDemand(dir: string, saved: Record<string, string>, installed: Record<string, string | undefined> = {}): void {
  const path = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.dependencies = { ...manifest.dependencies, ...saved }
  manifest.dsh.profile.bundles.push(...Object.keys(saved))
  writeFileSync(path, JSON.stringify(manifest, null, 2))
  for (const [name, version] of Object.entries(saved)) {
    const copy = Object.hasOwn(installed, name) ? installed[name] : version
    if (copy === undefined) continue
    mkdirSync(join(dir, 'node_modules', name), { recursive: true })
    writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: copy, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
    writeFileSync(join(dir, 'node_modules', name, 'cordis.patch.yml'), '[]\n')
  }
}

it('removes official on-demand bundles installed for another DSH release before resolving the Profile', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const release = getDshRuntimeVersion()
  const [claude, codex] = ON_DEMAND_BUNDLES as [string, string]
  // A connector from the old Beta list also needs cleaning when the runtime changes.
  const connector = '@deepseek-ai/dsh-linear'
  saveOnDemand(dir, { [claude]: release, [codex]: '0.2.2-rc.1', [connector]: '0.2.3-alpha.2' }, { [codex]: undefined })
  const pnpm = fakePnpm(manager.home)
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    const profile = loadNextProfile(dir, manager.home, NEXT_PACKAGE, pnpm.invocation)
    expect(pnpm.calls()).toEqual([{ args: [...OFFLINE_CLEANUP_PNPM_ARGS, 'remove', codex, connector], cwd: realpathSync(dir) }])
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    expect(manifest.dependencies).toEqual({ [claude]: release })
    expect(manifest.dsh.profile.bundles).toContain(claude)
    expect(manifest.dsh.profile.bundles).not.toContain(codex)
    expect(existsSync(join(dir, 'node_modules', codex))).toBe(false)
    expect(profile.layers.map(layer => layer.packageName)).toContain(claude)
    expect(profile.layers.map(layer => layer.packageName)).not.toContain(codex)
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`removed ${codex}, ${connector} from Profile desktop`))
  } finally { stderr.mockRestore() }
})

it('leaves on-demand bundles of this DSH release alone and runs no pnpm', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const release = getDshRuntimeVersion()
  const [claude, codex] = ON_DEMAND_BUNDLES as [string, string]
  // The installed copy decides, whatever version the manifest saved.
  saveOnDemand(dir, { [claude]: release, [codex]: '0.2.1-rc.5' }, { [codex]: release })
  const before = readFileSync(join(dir, 'package.json'), 'utf8')
  const pnpm = fakePnpm(manager.home)
  loadNextProfile(dir, manager.home, NEXT_PACKAGE, pnpm.invocation)
  expect(pnpm.calls()).toEqual([])
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
})

it('migrates a Profile-installed IM bundle to Desktop’s bundled copy while preserving enablement', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const release = getDshRuntimeVersion()
  const im = '@deepseek-ai/dsh-im-bundle'
  saveOnDemand(dir, { [im]: release })
  const pnpm = fakePnpm(manager.home)
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    const profile = loadNextProfile(dir, manager.home, NEXT_PACKAGE, pnpm.invocation)
    expect(pnpm.calls()).toEqual([{ args: [...OFFLINE_CLEANUP_PNPM_ARGS, 'remove', im], cwd: realpathSync(dir) }])
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    expect(manifest.dependencies).toEqual({})
    expect(manifest.dsh.profile.bundles).toContain(im)
    expect(existsSync(join(dir, 'node_modules', im))).toBe(false)
    expect(profile.layers.map(layer => layer.packageName)).toContain(im)
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`removed ${im} from Profile desktop`))
  } finally { stderr.mockRestore() }
})

it('migrates Profile-installed bundled optional plugins like Agent Bridge and Plugin Organize to Desktop’s copies while preserving enablement', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const agentBridge = '@agents-anywhere/dsh-agent-bridge'
  const organize = '@agents-anywhere/dsh-organize'
  saveOnDemand(dir, { [agentBridge]: '1.0.0', [organize]: '0.1.0' })
  const pnpm = fakePnpm(manager.home)
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    const profile = loadNextProfile(dir, manager.home, NEXT_PACKAGE, pnpm.invocation)
    expect(pnpm.calls()).toEqual([{ args: [...OFFLINE_CLEANUP_PNPM_ARGS, 'remove', organize, agentBridge], cwd: realpathSync(dir) }])
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    expect(manifest.dependencies).toEqual({})
    expect(manifest.dsh.profile.bundles).toContain(agentBridge)
    expect(manifest.dsh.profile.bundles).toContain(organize)
    expect(existsSync(join(dir, 'node_modules', agentBridge))).toBe(false)
    expect(existsSync(join(dir, 'node_modules', organize))).toBe(false)
    expect(profile.layers.map(layer => layer.packageName)).toContain(agentBridge)
    expect(profile.layers.map(layer => layer.packageName)).toContain(organize)
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`removed ${organize}, ${agentBridge} from Profile desktop`))
  } finally { stderr.mockRestore() }
})

it('prunes orphaned local link symlinks for bundled optional plugins without touching the linked workspace', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const agentBridge = '@agents-anywhere/dsh-agent-bridge'
  const linkedWorkspace = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-agent-bridge-local-')))
  roots.push(linkedWorkspace)
  mkdirSync(join(linkedWorkspace, 'lib'), { recursive: true })
  writeFileSync(join(linkedWorkspace, 'package.json'), JSON.stringify({ name: agentBridge, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(linkedWorkspace, 'cordis.patch.yml'), '[]\n')
  writeFileSync(join(linkedWorkspace, 'lib', 'stdio.js'), 'export {}\n')

  const linkNodeModules = (profileDir: string) => {
    const scopeDir = join(profileDir, 'node_modules', '@agents-anywhere')
    const binDir = join(profileDir, 'node_modules', '.bin')
    mkdirSync(scopeDir, { recursive: true })
    mkdirSync(binDir, { recursive: true })
    symlinkSync(linkedWorkspace, join(scopeDir, 'dsh-agent-bridge'), 'junction')
    symlinkSync(`../${agentBridge}/lib/stdio.js`, join(binDir, 'dsh-agent-bridge'))
  }

  // Case 1: pnpm remove drops the dependency from package.json but leaves hoisted link symlinks behind.
  const manifestPath = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.dependencies = { [agentBridge]: `link:${linkedWorkspace}` }
  manifest.dsh.profile.bundles.push(agentBridge)
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  linkNodeModules(dir)

  const keepSymlinkPnpmScript = join(manager.home, 'pnpm-keep-link.mjs')
  const keepSymlinkRecord = join(manager.home, 'pnpm-keep-link.jsonl')
  writeFileSync(keepSymlinkPnpmScript, [
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    "appendFileSync(process.env.FAKE_PNPM_RECORD, JSON.stringify({ args, cwd: process.cwd() }) + '\\n')",
    "const manifest = JSON.parse(readFileSync('package.json', 'utf8'))",
    "for (const name of args.slice(args.indexOf('remove') + 1)) delete manifest.dependencies[name]",
    "writeFileSync('package.json', JSON.stringify(manifest, null, 2) + '\\n')",
  ].join('\n'))
  const keepSymlinkPnpm = { command: process.execPath, args: [keepSymlinkPnpmScript], env: { FAKE_PNPM_RECORD: keepSymlinkRecord } }
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    const profile = loadNextProfile(dir, manager.home, NEXT_PACKAGE, keepSymlinkPnpm)
    expect(lstatSync(join(dir, 'node_modules', agentBridge), { throwIfNoEntry: false })).toBeUndefined()
    expect(lstatSync(join(dir, 'node_modules', '@agents-anywhere'), { throwIfNoEntry: false })).toBeUndefined()
    expect(lstatSync(join(dir, 'node_modules', '.bin', 'dsh-agent-bridge'), { throwIfNoEntry: false })).toBeUndefined()
    expect(existsSync(join(linkedWorkspace, 'lib', 'stdio.js'))).toBe(true)
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.profile.bundles).toContain(agentBridge)
    expect(profile.layers.map(layer => layer.packageName)).toContain(agentBridge)
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`removed ${agentBridge} from Profile desktop`))

    // Case 2: package.json already lacks the dependency, while an orphaned symlink remains in node_modules.
    const orphanDir = manager.create('orphan')
    const orphanManifestPath = join(orphanDir, 'package.json')
    const orphanManifest = JSON.parse(readFileSync(orphanManifestPath, 'utf8'))
    orphanManifest.dsh.profile.bundles.push(agentBridge)
    writeFileSync(orphanManifestPath, JSON.stringify(orphanManifest, null, 2))
    linkNodeModules(orphanDir)
    const cleanPnpm = fakePnpm(manager.home)

    const orphanProfile = loadNextProfile(orphanDir, manager.home, NEXT_PACKAGE, cleanPnpm.invocation)
    expect(cleanPnpm.calls()).toEqual([])
    expect(lstatSync(join(orphanDir, 'node_modules', agentBridge), { throwIfNoEntry: false })).toBeUndefined()
    expect(lstatSync(join(orphanDir, 'node_modules', '.bin', 'dsh-agent-bridge'), { throwIfNoEntry: false })).toBeUndefined()
    expect(existsSync(join(linkedWorkspace, 'lib', 'stdio.js'))).toBe(true)
    expect(orphanProfile.layers.map(layer => layer.packageName)).toContain(agentBridge)
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`removed ${agentBridge} from Profile orphan`))
  } finally { stderr.mockRestore() }
})

it('still loads the Profile when pnpm cannot remove on-demand bundles of another DSH release', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const [, codex] = ON_DEMAND_BUNDLES as [string, string]
  saveOnDemand(dir, { [codex]: '0.2.1-rc.5' })
  const before = readFileSync(join(dir, 'package.json'), 'utf8')
  const pnpm = fakePnpm(manager.home, 'ERR_PNPM_FAKE no offline metadata')
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    expect(loadNextProfile(dir, manager.home, NEXT_PACKAGE, pnpm.invocation).layers.map(layer => layer.packageName)).toContain('dsh-plugin-desktop-beta')
    expect(pnpm.calls()).toHaveLength(1)
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
    expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/could not remove on-demand bundles of another DSH release from Profile desktop: .*ERR_PNPM_FAKE/u))
    // Non-timeout failures do not create a timeout backoff file, so the next launch retries.
    expect(existsSync(join(manager.home, 'dsh-plugin-desktop-beta-cleanup-backoff.json'))).toBe(false)
    loadNextProfile(dir, manager.home, NEXT_PACKAGE, pnpm.invocation)
    expect(pnpm.calls()).toHaveLength(2)
  } finally { stderr.mockRestore() }
})

it('backs off repeated ETIMEDOUT bundle cleanups without storing paths, retries on input change or TTL, and clears on recover (#1901)', async () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const [, codex] = ON_DEMAND_BUNDLES as [string, string]
  saveOnDemand(dir, { [codex]: '0.2.1-rc.5' })
  const before = readFileSync(join(dir, 'package.json'), 'utf8')

  const script = join(manager.home, 'slow-pnpm.mjs')
  const record = join(manager.home, 'slow-pnpm.jsonl')
  writeFileSync(script, [
    "import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs'",
    'const args = process.argv.slice(2)',
    "appendFileSync(process.env.FAKE_PNPM_RECORD, JSON.stringify({ args, cwd: process.cwd() }) + '\\n')",
    'const delay = Number(process.env.FAKE_PNPM_DELAY_MS ?? 0)',
    'if (delay > 0) { setTimeout(() => process.exit(0), delay) } else {',
    "  const manifest = JSON.parse(readFileSync('package.json', 'utf8'))",
    "  for (const name of args.slice(args.indexOf('remove') + 1)) { delete manifest.dependencies[name]; rmSync('node_modules/' + name, { recursive: true, force: true }) }",
    "  writeFileSync('package.json', JSON.stringify(manifest, null, 2) + '\\n')",
    '}',
  ].join('\n'))
  const calls = () => existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; cwd: string }) : []
  const slowPnpm: ProfilePnpmInvocation = { command: process.execPath, args: [script], env: { FAKE_PNPM_RECORD: record, FAKE_PNPM_DELAY_MS: '3000' } }
  const workingPnpm: ProfilePnpmInvocation = { command: process.execPath, args: [script], env: { FAKE_PNPM_RECORD: record } }
  const backoffFile = join(manager.home, 'dsh-plugin-desktop-beta-cleanup-backoff.json')
  const t0 = 1_700_000_000_000

  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    // 1. First timeout records channel-scoped backoff without mutating package.json or writing paths.
    const firstProfile = loadNextProfile(dir, manager.home, NEXT_PACKAGE, slowPnpm, { timeoutMs: 400, now: t0 })
    expect(firstProfile.layers.map(layer => layer.packageName)).toContain('dsh-plugin-desktop-beta')
    expect(calls()).toHaveLength(1)
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
    expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/could not remove on-demand bundles of another DSH release from Profile desktop: .*ETIMEDOUT/u))
    const backoffText = readFileSync(backoffFile, 'utf8')
    expect(backoffText).not.toContain(manager.home)
    expect(backoffText).not.toContain(dir)

    // 2. Subsequent launch within backoff window skips spawnSync immediately and logs deferral.
    loadNextProfile(dir, manager.home, NEXT_PACKAGE, slowPnpm, { timeoutMs: 400, now: t0 + 60_000 })
    expect(calls()).toHaveLength(1)
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`deferred removal of ${codex} from Profile desktop`))

    // 3. Changing dependency version invalidates fingerprint and retries immediately.
    saveOnDemand(dir, { [codex]: '0.2.1-rc.6' })
    loadNextProfile(dir, manager.home, NEXT_PACKAGE, slowPnpm, { timeoutMs: 400, now: t0 + 120_000 })
    expect(calls()).toHaveLength(2)
    expect(existsSync(backoffFile)).toBe(true)

    // 4. Profile recovery clears backoff state.
    await manager.recover('desktop')
    expect(existsSync(backoffFile)).toBe(false)

    // 5. Re-recording timeout and then retrying after TTL expires succeeds and clears backoff.
    loadNextProfile(dir, manager.home, NEXT_PACKAGE, slowPnpm, { timeoutMs: 400, now: t0 + 180_000 })
    expect(calls()).toHaveLength(3)
    expect(existsSync(backoffFile)).toBe(true)
    loadNextProfile(dir, manager.home, NEXT_PACKAGE, workingPnpm, { timeoutMs: 5_000, now: t0 + 180_000 + ON_DEMAND_REMOVAL_BACKOFF_MS + 1 })
    expect(calls()).toHaveLength(4)
    expect(existsSync(backoffFile)).toBe(false)
    expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dependencies).toEqual({})
  } finally { stderr.mockRestore() }
})

it('preserves a verified self-updated Profile copy of dshmarket and redirects its bundle layer and active version (#1902)', async () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  saveOnDemand(dir, { [DSH_MARKET_PACKAGE]: '9999.0.0' })
  const overrideDir = join(dir, 'node_modules', DSH_MARKET_PACKAGE)
  writeFileSync(join(overrideDir, 'cordis.patch.yml'), '- insert:\n    - id: dsh-market\n      name: dshmarket\n      config:\n        fromSelfUpdate: true\n')
  const pnpm = fakePnpm(manager.home)
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    const profile = loadNextProfile(dir, manager.home, NEXT_PACKAGE, pnpm.invocation)
    expect(pnpm.calls()).toEqual([])
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    expect(manifest.dependencies).toEqual({ [DSH_MARKET_PACKAGE]: '9999.0.0' })
    expect(manifest.dsh.profile.bundles).toContain(DSH_MARKET_PACKAGE)
    expect(existsSync(overrideDir)).toBe(true)
    const layer = profile.layers.find(entry => entry.packageName === DSH_MARKET_PACKAGE)
    expect(layer?.packageDir).toBe(overrideDir)
    const rows = composeEntries([...profile.layers.map(entry => entry.patches), profile.patches])
    expect(rows.find(row => row.id === 'dsh-market')?.config).toEqual({ fromSelfUpdate: true })
    const rereadRows = composeEntries([readNextProfilePatches(dir, manager.home, [])])
    expect(rereadRows.find(row => row.id === 'dsh-market')?.config).toEqual({ fromSelfUpdate: true })
    expect(readActiveSelfUpdatedBundleVersion(dir, DSH_MARKET_PACKAGE, NEXT_PACKAGE)).toBe('9999.0.0')
    const runtime = await createRuntimeResolution({ installAnchor: NEXT_PACKAGE, profile, home: manager.home })
    expect(runtime.localPackageNames).toContain(DSH_MARKET_PACKAGE)
    expect(stderr).not.toHaveBeenCalled()
  } finally { stderr.mockRestore() }
})

it('retires older, equal, missing, broken, or incompatible Profile copies of dshmarket back to Desktop’s bundled copy (#1902)', async () => {
  const bundledVersion = (JSON.parse(readFileSync(createRequire(NEXT_PACKAGE).resolve(`${DSH_MARKET_PACKAGE}/package.json`), 'utf8')) as { version: string }).version
  const bundledDir = dirname(createRequire(NEXT_PACKAGE).resolve(`${DSH_MARKET_PACKAGE}/package.json`))
  for (const [label, setup] of [
    ['older', (dir: string) => saveOnDemand(dir, { [DSH_MARKET_PACKAGE]: '1.0.0' })],
    ['equal', (dir: string) => saveOnDemand(dir, { [DSH_MARKET_PACKAGE]: bundledVersion })],
    ['missing', (dir: string) => saveOnDemand(dir, { [DSH_MARKET_PACKAGE]: '9999.0.0' }, { [DSH_MARKET_PACKAGE]: undefined })],
    ['broken-patch', (dir: string) => {
      saveOnDemand(dir, { [DSH_MARKET_PACKAGE]: '9999.0.0' })
      writeFileSync(join(dir, 'node_modules', DSH_MARKET_PACKAGE, 'cordis.patch.yml'), ': invalid: [yaml\n')
    }],
    ['wrong-name', (dir: string) => {
      saveOnDemand(dir, { [DSH_MARKET_PACKAGE]: '9999.0.0' })
      writeFileSync(join(dir, 'node_modules', DSH_MARKET_PACKAGE, 'package.json'), JSON.stringify({
        name: 'spoofed-market', version: '9999.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
      }))
    }],
    ['incompatible-dsh', (dir: string) => {
      saveOnDemand(dir, { [DSH_MARKET_PACKAGE]: '9999.0.0' })
      writeFileSync(join(dir, 'node_modules', DSH_MARKET_PACKAGE, 'package.json'), JSON.stringify({
        name: DSH_MARKET_PACKAGE, version: '9999.0.0',
        peerDependencies: { '@deepseek-ai/dsh-settings': '^0.0.1' },
        dsh: { bundle: { patch: './cordis.patch.yml' } },
      }))
    }],
  ] as const) {
    const manager = profiles()
    const dir = manager.create(label)
    setup(dir)
    const pnpm = fakePnpm(manager.home)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const profile = loadNextProfile(dir, manager.home, NEXT_PACKAGE, pnpm.invocation)
      expect(pnpm.calls()).toEqual([{ args: [...OFFLINE_CLEANUP_PNPM_ARGS, 'remove', DSH_MARKET_PACKAGE], cwd: realpathSync(dir) }])
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      expect(manifest.dependencies).toEqual({})
      expect(manifest.dsh.profile.bundles).toContain(DSH_MARKET_PACKAGE)
      const layer = profile.layers.find(entry => entry.packageName === DSH_MARKET_PACKAGE)
      expect(layer?.packageDir).toBe(bundledDir)
      expect(readActiveSelfUpdatedBundleVersion(dir, DSH_MARKET_PACKAGE, NEXT_PACKAGE)).toBeUndefined()
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`removed ${DSH_MARKET_PACKAGE} from Profile ${label}: superseded by Desktop's bundled copy`))
      expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining('installed for another DSH release'))
    } finally { stderr.mockRestore() }
  }

  // Respect an explicit saved version exemption for a newer self-updated copy.
  const manager = profiles()
  const exemptedDir = manager.create('exempted')
  saveOnDemand(exemptedDir, { [DSH_MARKET_PACKAGE]: '9999.0.0' })
  writeFileSync(join(exemptedDir, 'node_modules', DSH_MARKET_PACKAGE, 'package.json'), JSON.stringify({
    name: DSH_MARKET_PACKAGE, version: '9999.0.0',
    peerDependencies: { '@deepseek-ai/dsh-settings': '^0.0.1' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  await setProfileVersionExemption(exemptedDir, `${DSH_MARKET_PACKAGE}@9999.0.0`, getDshRuntimeVersion(), true, true)
  const pnpm = fakePnpm(manager.home)
  const exemptedProfile = loadNextProfile(exemptedDir, manager.home, NEXT_PACKAGE, pnpm.invocation)
  expect(pnpm.calls()).toEqual([])
  expect(exemptedProfile.layers.find(entry => entry.packageName === DSH_MARKET_PACKAGE)?.packageDir)
    .toBe(join(exemptedDir, 'node_modules', DSH_MARKET_PACKAGE))
  expect(readActiveSelfUpdatedBundleVersion(exemptedDir, DSH_MARKET_PACKAGE, NEXT_PACKAGE)).toBe('9999.0.0')
})

it('leaves no Profile link into an archived installation while keeping v3 Agent Bridge resolvable', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  manager.setFeatures('desktop', { remoteControl: true, market: false })
  const resources = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-next-resources-')))
  roots.push(resources)
  const archive = join(resources, 'app.asar')
  const bridge = join(archive, 'node_modules', '@agents-anywhere', 'dsh-agent-bridge')
  mkdirSync(bridge, { recursive: true })
  writeFileSync(join(archive, 'package.json'), readFileSync(NEXT_PACKAGE))
  writeFileSync(join(bridge, 'package.json'), JSON.stringify({
    name: AGENT_BRIDGE_PACKAGE, version: '0.0.0', exports: { '.': './index.js', './package.json': './package.json' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFileSync(join(bridge, 'cordis.patch.yml'), `- insert:\n    - id: agents-anywhere-agent-bridge\n      name: "${AGENT_BRIDGE_PACKAGE}"\n`)
  writeFileSync(join(bridge, 'index.js'), 'export {}\n')
  // A development launch left its link behind; the archived application removes it.
  const modules = join(manager.home, 'profiles', 'node_modules')
  mkdirSync(modules, { recursive: true })
  const link = join(modules, 'dsh-plugin-desktop-beta')
  symlinkSync(dirname(NEXT_PACKAGE), link, 'junction')
  const profile = loadNextProfile(dir, manager.home, join(archive, 'package.json'))
  expect(profile.layers.map(layer => layer.packageName), JSON.stringify(profile.skippedBundles)).toContain(AGENT_BRIDGE_PACKAGE)
  expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
  expect(profile.layers.map(layer => layer.packageName)).toContain('dsh-plugin-desktop-beta')
  expect(JSON.parse(readFileSync(join(dir, 'desktop-next.cordis.patch.json'), 'utf8'))).toEqual([])
  // A physical installation keeps the managed link.
  loadNextProfile(dir, manager.home)
  expect(lstatSync(link).isSymbolicLink()).toBe(true)
  expect(JSON.parse(readFileSync(join(dir, 'desktop-next.cordis.patch.json'), 'utf8'))).toEqual([])
})

it('bundles Tokens Anywhere as an opt-in built-in plugin, preserves selections across feature changes, and migrates Profile-installed copies to Desktop’s copy', () => {
  const pkg = JSON.parse(readFileSync(NEXT_PACKAGE, 'utf8')) as {
    dependencies?: Record<string, string>
    dsh?: { optionalBundles?: string[] }
  }
  expect(pkg.dependencies?.[TOKENS_ANYWHERE_PACKAGE]).toMatch(/^file:\.\.\/vendor\/dsh-tokens-anywhere\//)
  expect(pkg.dsh?.optionalBundles ?? []).toContain(TOKENS_ANYWHERE_PACKAGE)

  const manager = profiles()
  const builtInDir = manager.ensure('desktop')
  const builtInManifestPath = join(builtInDir, 'package.json')
  const builtInManifest = JSON.parse(readFileSync(builtInManifestPath, 'utf8'))
  builtInManifest.dsh.profile.bundles.push(TOKENS_ANYWHERE_PACKAGE)
  writeFileSync(builtInManifestPath, JSON.stringify(builtInManifest))
  const loadedBuiltIn = loadNextProfile(builtInDir, manager.home)
  expect(loadedBuiltIn.skippedBundles).toEqual([])
  expect(loadedBuiltIn.layers.map(layer => layer.packageName)).toContain(TOKENS_ANYWHERE_PACKAGE)
  expect(JSON.parse(readFileSync(builtInManifestPath, 'utf8')).dsh.profile.bundles).toContain(TOKENS_ANYWHERE_PACKAGE)
  manager.setFeatures('desktop', { remoteControl: true, market: false })
  expect(JSON.parse(readFileSync(builtInManifestPath, 'utf8')).dsh.profile.bundles).toContain(TOKENS_ANYWHERE_PACKAGE)
  manager.finishOnboarding('desktop', { features: { remoteControl: false, market: false, dshMarket: true }, computerUse: false })
  expect(JSON.parse(readFileSync(builtInManifestPath, 'utf8')).dsh.profile.bundles).toContain(TOKENS_ANYWHERE_PACKAGE)

  const installedDir = manager.create('installed')
  saveOnDemand(installedDir, { [TOKENS_ANYWHERE_PACKAGE]: '1.0.0' })
  const pnpm = fakePnpm(manager.home)
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    const migrated = loadNextProfile(installedDir, manager.home, NEXT_PACKAGE, pnpm.invocation)
    expect(pnpm.calls()).toEqual([{ args: [...OFFLINE_CLEANUP_PNPM_ARGS, 'remove', TOKENS_ANYWHERE_PACKAGE], cwd: realpathSync(installedDir) }])
    const migratedManifest = JSON.parse(readFileSync(join(installedDir, 'package.json'), 'utf8'))
    expect(migratedManifest.dependencies).toEqual({})
    expect(migratedManifest.dsh.profile.bundles).toContain(TOKENS_ANYWHERE_PACKAGE)
    expect(migrated.layers.map(layer => layer.packageName)).toContain(TOKENS_ANYWHERE_PACKAGE)
  } finally { stderr.mockRestore() }
})

it('enables Tokens Anywhere once by default without setting sidebar: true while respecting manual disable and profile repair', async () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const manifestPath = join(dir, 'package.json')
  const patchPath = join(dir, 'cordis.patch.yml')
  const initialPatch = readFileSync(patchPath, 'utf8')
  expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.profile.bundles).not.toContain(TOKENS_ANYWHERE_PACKAGE)
  expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.profile.bundles).not.toContain('@agents-anywhere/dsh-agent-bridge')

  expect(manager.ensureTokensAnywhereDefault('desktop')).toBe(true)
  const enabledManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  expect(enabledManifest.dsh.profile.bundles).toContain(TOKENS_ANYWHERE_PACKAGE)
  expect(enabledManifest.dsh.profile.bundles).not.toContain('@agents-anywhere/dsh-agent-bridge')
  expect(enabledManifest.dsh.desktopNextTokensAnywhereDefault).toBe(1)
  // Brand-new / newly-enabled profiles must NOT write sidebar: true so sidebar starts off (Settings-only).
  expect(readFileSync(patchPath, 'utf8')).toBe(initialPatch)

  // Calling again is a no-op, and a later manual disable in Plugins stays respected.
  expect(manager.ensureTokensAnywhereDefault('desktop')).toBe(false)
  enabledManifest.dsh.profile.bundles = enabledManifest.dsh.profile.bundles.filter((name: string) => name !== TOKENS_ANYWHERE_PACKAGE)
  writeFileSync(manifestPath, JSON.stringify(enabledManifest))
  expect(manager.ensureTokensAnywhereDefault('desktop')).toBe(false)
  expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.profile.bundles).not.toContain(TOKENS_ANYWHERE_PACKAGE)

  // Repairing the Profile clears the one-time marker so a fresh start re-enables the bundle without writing sidebar: true.
  await manager.recover('desktop')
  expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.desktopNextTokensAnywhereDefault).toBeUndefined()
  expect(manager.ensureTokensAnywhereDefault('desktop')).toBe(true)
  expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.profile.bundles).toContain(TOKENS_ANYWHERE_PACKAGE)
  expect(readFileSync(patchPath, 'utf8')).toBe('[]\n')
})

it('does not write sidebar: true into cordis.patch.yml for legacy unsigned-in Profiles while preserving explicit sidebar settings and manual disables', () => {
  const manager = profiles()

  // Case 1: Legacy Profile that already had step-1 marker without explicit sidebar stays clean (sidebar remains auto/unset for unsigned-in users; signed-in users are preserved by the plugin on startup).
  const legacyDir = manager.create('legacy')
  const legacyManifestPath = join(legacyDir, 'package.json')
  const legacyPatchPath = join(legacyDir, 'cordis.patch.yml')
  const legacyInitialPatch = readFileSync(legacyPatchPath, 'utf8')
  const legacyManifest = JSON.parse(readFileSync(legacyManifestPath, 'utf8'))
  legacyManifest.dsh.profile.bundles.push(TOKENS_ANYWHERE_PACKAGE)
  legacyManifest.dsh.desktopNextTokensAnywhereDefault = 1
  writeFileSync(legacyManifestPath, JSON.stringify(legacyManifest))

  expect(manager.ensureTokensAnywhereDefault('legacy')).toBe(false)
  expect(readFileSync(legacyPatchPath, 'utf8')).toBe(legacyInitialPatch)

  // Case 2: Profile with explicit sidebar: true or sidebar: false in cordis.patch.yml stays completely untouched.
  for (const [profileId, patchBody] of [
    ['explicit-shown', '# keep shown\n- id: tokens-anywhere\n  config:\n    sidebar: true\n'],
    ['explicit-hidden', '# keep hidden\n- id: tokens-anywhere\n  config:\n    sidebar: false\n'],
  ] as const) {
    const dir = manager.create(profileId)
    const manifestPath = join(dir, 'package.json')
    const patchPath = join(dir, 'cordis.patch.yml')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.dsh.profile.bundles.push(TOKENS_ANYWHERE_PACKAGE)
    writeFileSync(manifestPath, JSON.stringify(manifest))
    writeFileSync(patchPath, patchBody)

    expect(manager.ensureTokensAnywhereDefault(profileId)).toBe(true)
    expect(readFileSync(patchPath, 'utf8')).toBe(patchBody)
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.desktopNextTokensAnywhereDefault).toBe(1)
  }

  // Case 3: Legacy step-1 Profile where the user manually disabled the bundle keeps it disabled.
  const optedOutDir = manager.create('opted-out')
  const optedOutManifestPath = join(optedOutDir, 'package.json')
  const optedOutPatchPath = join(optedOutDir, 'cordis.patch.yml')
  const optedOutInitialPatch = readFileSync(optedOutPatchPath, 'utf8')
  const optedOutManifest = JSON.parse(readFileSync(optedOutManifestPath, 'utf8'))
  optedOutManifest.dsh.desktopNextTokensAnywhereDefault = 1
  writeFileSync(optedOutManifestPath, JSON.stringify(optedOutManifest))

  expect(manager.ensureTokensAnywhereDefault('opted-out')).toBe(false)
  expect(JSON.parse(readFileSync(optedOutManifestPath, 'utf8')).dsh.profile.bundles).not.toContain(TOKENS_ANYWHERE_PACKAGE)
  expect(readFileSync(optedOutPatchPath, 'utf8')).toBe(optedOutInitialPatch)
})

it('enables Agent Bridge once by default on desktop startup while respecting manual disable and profile repair', async () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const manifestPath = join(dir, 'package.json')
  expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.profile.bundles).not.toContain(AGENT_BRIDGE_PACKAGE)

  expect(manager.ensureAgentBridgeDefault('desktop')).toBe(true)
  const enabledManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  expect(enabledManifest.dsh.profile.bundles).toContain(AGENT_BRIDGE_PACKAGE)
  expect(enabledManifest.dsh.desktopNextAgentBridgeDefault).toBe(1)

  // Calling again is a no-op, and a later manual disable in Plugins stays respected.
  expect(manager.ensureAgentBridgeDefault('desktop')).toBe(false)
  enabledManifest.dsh.profile.bundles = enabledManifest.dsh.profile.bundles.filter((name: string) => name !== AGENT_BRIDGE_PACKAGE)
  writeFileSync(manifestPath, JSON.stringify(enabledManifest))
  expect(manager.ensureAgentBridgeDefault('desktop')).toBe(false)
  expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.profile.bundles).not.toContain(AGENT_BRIDGE_PACKAGE)

  // Repairing the Profile clears the one-time marker so a fresh start can re-apply it.
  await manager.recover('desktop')
  expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.desktopNextAgentBridgeDefault).toBeUndefined()
  expect(manager.ensureAgentBridgeDefault('desktop')).toBe(true)
  expect(JSON.parse(readFileSync(manifestPath, 'utf8')).dsh.profile.bundles).toContain(AGENT_BRIDGE_PACKAGE)
})

it('retires legacy v2 remote control on upgrade, enables v3 Agent Bridge, and flags a one-time re-login notice', () => {
  const manager = profiles()
  const dir = manager.ensure('desktop')
  const manifestPath = join(dir, 'package.json')
  // Simulate a pre-upgrade Profile that had v2 remote control enabled and no migration marker yet.
  const preUpgrade = JSON.parse(readFileSync(manifestPath, 'utf8'))
  delete preUpgrade.dsh.desktopNextRemoteV3Migration
  delete preUpgrade.dsh.desktopNextAgentBridgeDefault
  preUpgrade.dsh.profile.bundles = [
    ...preUpgrade.dsh.profile.bundles.filter((name: string) => name !== AGENT_BRIDGE_PACKAGE),
    LEGACY_AA_V2_PACKAGE,
  ]
  writeFileSync(manifestPath, JSON.stringify(preUpgrade))

  manager.ensure('desktop')
  const migrated = JSON.parse(readFileSync(manifestPath, 'utf8'))
  expect(migrated.dsh.profile.bundles).not.toContain(LEGACY_AA_V2_PACKAGE)
  expect(migrated.dsh.profile.bundles).toContain(AGENT_BRIDGE_PACKAGE)
  expect(manager.features('desktop').remoteControl).toBe(true)
  expect(manager.remoteV3MigrationPending('desktop')).toBe(true)

  // Dismissing clears the pending prompt and does not re-trigger on subsequent starts.
  manager.dismissRemoteV3Migration('desktop')
  expect(manager.remoteV3MigrationPending('desktop')).toBe(false)
  manager.ensure('desktop')
  expect(manager.remoteV3MigrationPending('desktop')).toBe(false)
})

it('detects legacy v2 remote credentials on disk for an existing Profile and flags a one-time v3 re-login notice', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-next-profiles-v2state-'))
  const v2StateDir = mkdtempSync(join(tmpdir(), 'dsh-v2-state-'))
  roots.push(home, v2StateDir)
  writeFileSync(join(v2StateDir, 'account.json'), JSON.stringify({ userId: 'u_legacy' }))

  // First create an existing profile without the migration marker (pre-upgrade shape).
  const initial = new NextProfiles(home, { legacyV2StateRoots: [] })
  const dir = initial.ensure('desktop')
  const manifestPath = join(dir, 'package.json')
  const preUpgrade = JSON.parse(readFileSync(manifestPath, 'utf8'))
  delete preUpgrade.dsh.desktopNextRemoteV3Migration
  writeFileSync(manifestPath, JSON.stringify(preUpgrade))

  // Upgrading with legacy v2 state present on disk enables v3 and triggers the one-time notice.
  const upgraded = new NextProfiles(home, { legacyV2StateRoots: [v2StateDir] })
  upgraded.ensure('desktop')
  expect(upgraded.remoteV3MigrationPending('desktop')).toBe(true)
  expect(upgraded.features('desktop').remoteControl).toBe(true)

  upgraded.dismissRemoteV3Migration('desktop')
  expect(upgraded.remoteV3MigrationPending('desktop')).toBe(false)
})

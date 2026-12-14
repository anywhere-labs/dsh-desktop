import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, parse } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { dataDirectoryChange, dataDirectoryLocationFile, dataDirectoryLocationRoot, defaultDataDirectory, directoryContains, normalizeDataDirectoryInput, readDataDirectory, rememberDataDirectory, runtimePatchDirectory, sameDirectory, validateDataDirectory } from '../src/data-directory.ts'
import { NextProfiles } from '../src/profiles.ts'

const homes: string[] = []
function home() { const path = mkdtempSync(join(tmpdir(), 'next-data-directory-')); homes.push(path); return path }
afterEach(() => {
  for (const path of homes.splice(0)) {
    try { chmodSync(path, 0o700) } catch { /* Best-effort restore for cleanup. */ }
    rmSync(path, { recursive: true, force: true })
  }
})

it('prefers the in-app choice over DSH_DESKTOP_NEXT_HOME, which applies only without one, over the shared default', () => {
  const user = home(), locationRoot = home(), variable = home(), selected = home()
  const shared = join(user, '.dsh-beta')
  expect(defaultDataDirectory(user)).toBe(shared)
  expect(readDataDirectory(locationRoot, undefined, user)).toEqual({ home: shared, source: 'default', fallback: shared })
  expect(readDataDirectory(locationRoot, variable, user)).toEqual({ home: variable, source: 'environment', fallback: variable })
  writeFileSync(dataDirectoryLocationFile(locationRoot), JSON.stringify({ home: selected }))
  expect(readDataDirectory(locationRoot, variable, user)).toEqual({ home: selected, source: 'desktop', fallback: variable })
  expect(readDataDirectory(locationRoot, undefined, user)).toEqual({ home: selected, source: 'desktop', fallback: shared })
})

it('keeps the choice in one fixed place: a choice file inside the variable directory is no longer read', () => {
  const locationRoot = home(), variable = home(), selected = home()
  expect(dataDirectoryLocationRoot(true, () => join(locationRoot, 'appData'), variable)).toBe(join(locationRoot, 'appData', 'DSH Desktop Beta', 'home'))
  expect(dataDirectoryLocationRoot(false, () => { throw new Error('Development keeps its anchor beside the package') }, variable)).toBe(join(variable, '.desktop-next', 'home'))
  writeFileSync(join(variable, 'desktop-next-location.json'), JSON.stringify({ home: selected }))
  expect(readDataDirectory(locationRoot, variable)).toEqual({ home: variable, source: 'environment', fallback: variable })
})

it('reports a malformed choice for recovery and falls back without losing how the fallback was chosen', () => {
  const locationRoot = home(), variable = home()
  writeFileSync(dataDirectoryLocationFile(locationRoot), '{broken')
  expect(readDataDirectory(locationRoot, variable)).toMatchObject({ home: variable, source: 'environment', fallback: variable, error: expect.any(String) })
  writeFileSync(dataDirectoryLocationFile(locationRoot), JSON.stringify({ home: 'relative' }))
  expect(readDataDirectory(locationRoot, variable)).toMatchObject({ home: variable, error: expect.stringContaining('Invalid') })
})

it('flags a launch that leaves the last directory while it still holds Next data or is unreachable', () => {
  const locationRoot = home(), previous = home(), current = home()
  rememberDataDirectory(locationRoot, previous)
  // An empty last directory holds nothing to lose, so there is nothing to ask.
  expect(dataDirectoryChange(locationRoot, current)).toBeUndefined()
  new NextProfiles(previous).ensure('desktop')
  expect(dataDirectoryChange(locationRoot, current)).toEqual({ previous, reachable: true })
  expect(dataDirectoryChange(locationRoot, previous)).toBeUndefined()
  // A recorded directory that is gone now, such as one on a disconnected drive, is still worth asking about.
  rmSync(previous, { recursive: true })
  expect(dataDirectoryChange(locationRoot, current)).toEqual({ previous, reachable: false })
  rememberDataDirectory(locationRoot, current)
  expect(dataDirectoryChange(locationRoot, current)).toBeUndefined()
})

it('answers with the former rule until a launch is recorded, so an upgrade cannot switch directories silently', () => {
  const locationRoot = home(), variable = home(), chosen = home(), former = home()
  // The variable used to move the choice into its own directory.
  writeFileSync(join(variable, 'desktop-next-location.json'), JSON.stringify({ home: former }))
  new NextProfiles(former).ensure('desktop')
  writeFileSync(dataDirectoryLocationFile(locationRoot), JSON.stringify({ home: chosen }))
  const { home: resolved } = readDataDirectory(locationRoot, variable)
  expect(resolved).toBe(chosen)
  expect(dataDirectoryChange(locationRoot, resolved, variable)).toEqual({ previous: former, reachable: true })
  // An unrecorded former directory that cannot be reached is not reported.
  rmSync(former, { recursive: true })
  expect(dataDirectoryChange(locationRoot, resolved, variable)).toBeUndefined()
  // Without the variable, the former rule read the same fixed choice.
  expect(dataDirectoryChange(locationRoot, chosen)).toBeUndefined()
})

it('compares directories through links', () => {
  const directory = home(), other = home()
  expect(sameDirectory(directory, join(directory, '.'))).toBe(true)
  expect(sameDirectory(directory, other)).toBe(false)
  symlinkSync(directory, join(other, 'link'), 'junction')
  expect(sameDirectory(join(other, 'link'), directory)).toBe(true)
})

it('accepts empty or Next directories, rejecting unrelated and nested data directories', () => {
  const original = home(), target = home()
  expect(validateDataDirectory(target, original, original)).toBe(target)
  writeFileSync(join(target, 'unrelated.txt'), 'keep')
  expect(() => validateDataDirectory(target, original, original)).toThrow('empty directory')
  expect(() => validateDataDirectory(join(original, 'nested'), original, original)).toThrow('outside')
  new NextProfiles(target).ensure('desktop')
  expect(validateDataDirectory(target, original, original)).toBe(target)
  expect(validateDataDirectory(original, target, original)).toBe(original)
})

it('normalizes manual data-directory input and checks roots, symlinks, and deferred creation', () => {
  const user = home(), original = home()
  expect(normalizeDataDirectoryInput('  ~  ', user)).toBe(user)
  expect(normalizeDataDirectoryInput('  ~/custom-dsh  ', user)).toBe(join(user, 'custom-dsh'))
  expect(normalizeDataDirectoryInput(`  ${original}  `, user)).toBe(original)
  for (const invalid of ['', '   ', 'relative/path', '~/a\0b']) {
    expect(() => normalizeDataDirectoryInput(invalid, user)).toThrow()
  }

  expect(() => validateDataDirectory(parse(original).root, original, original, { create: false })).toThrow('filesystem root')

  const missing = join(home(), 'sub', 'brand-new')
  expect(validateDataDirectory(missing, original, original, { create: false })).toBe(missing)
  expect(existsSync(missing)).toBe(false)

  const realTarget = home(), linkParent = home()
  const linked = join(linkParent, 'linked')
  symlinkSync(realTarget, linked, 'junction')
  expect(() => validateDataDirectory(linked, original, original, { create: false })).toThrow('Expected a real directory')
  expect(() => validateDataDirectory(join(linked, 'deep'), original, original, { create: false })).toThrow('Expected a real directory')
})

it('does not recreate a missing configured data directory and retains configuredHome on read errors', () => {
  const locationRoot = home(), variable = home()
  const missingConfigured = join(home(), 'unmounted-drive', 'dsh-data')
  writeFileSync(dataDirectoryLocationFile(locationRoot), JSON.stringify({ home: missingConfigured }))
  const resolved = readDataDirectory(locationRoot, variable)
  expect(resolved).toMatchObject({
    home: variable,
    source: 'environment',
    fallback: variable,
    configuredHome: missingConfigured,
    error: expect.stringContaining('unavailable'),
  })
  expect(existsSync(missingConfigured)).toBe(false)
})

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports an unwritable configured data directory without overwriting it', () => {
  const locationRoot = home(), variable = home(), locked = home()
  chmodSync(locked, 0o500)
  writeFileSync(dataDirectoryLocationFile(locationRoot), JSON.stringify({ home: locked }))
  expect(readDataDirectory(locationRoot, variable)).toMatchObject({
    home: variable,
    source: 'environment',
    fallback: variable,
    configuredHome: locked,
    error: expect.stringContaining('not accessible'),
  })
})

it('enforces bidirectional nesting, userHome and locationRoot exclusions, normalized equivalence, and DSH markers', () => {
  const user = home(), locationRoot = home(), parent = home()
  const current = join(parent, 'current-data')
  mkdirSync(current, { recursive: true })

  // Ancestor containing current is rejected just like a subdirectory inside current.
  expect(() => validateDataDirectory(parent, current, current, { create: false, userHome: user, locationRoot })).toThrow('outside')

  // User home directory itself is rejected, while a subdirectory inside user home is accepted.
  expect(() => validateDataDirectory(user, current, current, { create: false, userHome: user, locationRoot })).toThrow('user home directory')
  expect(validateDataDirectory(join(user, 'custom-dsh'), current, current, { create: false, userHome: user, locationRoot })).toBe(join(user, 'custom-dsh'))

  // State locationRoot and anything inside or enclosing it is rejected.
  expect(() => validateDataDirectory(locationRoot, current, current, { create: false, userHome: user, locationRoot })).toThrow('state directory')
  expect(() => validateDataDirectory(join(locationRoot, 'sub'), current, current, { create: false, userHome: user, locationRoot })).toThrow('state directory')
  expect(() => validateDataDirectory(dirname(locationRoot), current, current, { create: false, userHome: user, locationRoot })).toThrow('state directory')

  // Equivalent paths via symlink or `.` are accepted even when non-empty.
  const aliasParent = home(), linkedFallback = join(aliasParent, 'fallback-link')
  const fallback = home()
  writeFileSync(join(fallback, 'unrelated.txt'), 'keep')
  symlinkSync(fallback, linkedFallback, 'junction')
  expect(validateDataDirectory(join(fallback, '.'), current, fallback, { create: false, userHome: user, locationRoot })).toBe(fallback)
  expect(() => validateDataDirectory(linkedFallback, current, fallback, { create: false, userHome: user, locationRoot })).toThrow('Expected a real directory')

  // Enhanced holdsNextData detection: settings.yaml, cordis.patch.yml, or any named profile manifest.
  for (const [label, setup] of [
    ['settings', (d: string) => writeFileSync(join(d, 'settings.yaml'), 'ok: true\n')],
    ['global-patch', (d: string) => writeFileSync(join(d, 'cordis.patch.yml'), '[]\n')],
    ['named-profile', (d: string) => {
      mkdirSync(join(d, 'profiles', 'work'), { recursive: true })
      writeFileSync(join(d, 'profiles', 'work', 'package.json'), '{}')
    }],
  ] as const) {
    const existingHome = join(home(), label)
    mkdirSync(existingHome, { recursive: true })
    setup(existingHome)
    expect(validateDataDirectory(existingHome, current, current, { create: false, userHome: user, locationRoot })).toBe(existingHome)
  }

  expect(directoryContains(parent, current)).toBe(true)
  expect(directoryContains(current, parent)).toBe(false)
  expect(basename(dirname(runtimePatchDirectory(locationRoot, current, 'desktop')))).toMatch(/^[a-f0-9]{64}$/u)
})

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('rejects read-only targets and read-only creation ancestors', () => {
  const user = home(), current = home(), locked = home(), lockedParent = home()
  chmodSync(locked, 0o500)
  expect(() => validateDataDirectory(locked, current, current, { create: false, userHome: user })).toThrow('writable directory')
  chmodSync(lockedParent, 0o500)
  expect(() => validateDataDirectory(join(lockedParent, 'new-home'), current, current, { create: false, userHome: user })).toThrow('not writable')
})

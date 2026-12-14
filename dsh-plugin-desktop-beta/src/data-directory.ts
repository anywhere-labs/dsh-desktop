/**
 * Resolve the Next data directory: a directory chosen in the app wins, `DSH_DESKTOP_NEXT_HOME`
 * applies only without one, and `~/.dsh` is the default. The choice and the record of the last
 * launch live in one fixed directory, outside every data directory and independent of the
 * environment, so neither moves when the variable is added, changed or lost.
 */
import { createHash } from 'node:crypto'
import { accessSync, constants, lstatSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { atomicJson, privateDirectory, readPrivateFile } from './private-files.ts'

export const DATA_DIRECTORY_VARIABLE = 'DSH_DESKTOP_NEXT_HOME'
export const RUNTIME_PATCH_ROOT_ENV = 'DSH_DESKTOP_RUNTIME_PATCH_ROOT'
const LOCATION_FILE = 'desktop-next-location.json'
const LAST_HOME_FILE = 'desktop-next-last-home.json'

export type DataDirectorySource = 'desktop' | 'environment' | 'default'

export interface DataDirectoryLocation {
  home: string
  source: DataDirectorySource
  /** The directory used without an in-app choice: the variable when set, otherwise the default. */
  fallback: string
  /** Invalid or unreachable in-app configured directory retained for diagnostics/recovery. */
  configuredHome?: string
  error?: string
}

/**
 * Machine-local directory holding Desktop-generated runtime overlay patches
 * (`<locationRoot>/runtime-patches/<homeHash>/<profile>`), keeping absolute paths out of `<home>`.
 */
export function runtimePatchDirectory(locationRoot: string, home: string, profile: string): string {
  const homeHash = createHash('sha256').update(resolve(home), 'utf8').digest('hex')
  return join(locationRoot, 'runtime-patches', homeHash, profile)
}

export function defaultDataDirectory(userHome = homedir()): string { return join(userHome, '.dsh-beta') }

export function dataDirectoryLocationRoot(packaged: boolean, appData: () => string, packageRoot: string): string {
  return packaged ? join(appData(), 'DSH Desktop Beta', 'home') : join(packageRoot, '.desktop-next', 'home')
}

export function dataDirectoryLocationFile(locationRoot: string): string { return join(locationRoot, LOCATION_FILE) }

function readHome(path: string): string | undefined {
  const value = JSON.parse(readPrivateFile(path) ?? 'null') as unknown
  if (value === null) return undefined
  if (typeof value !== 'object' || !('home' in value) || typeof value.home !== 'string' || !isAbsolute(value.home)) throw new Error('Invalid Next data directory')
  return resolve(value.home)
}

function fallbackDirectory(environmentHome: string | undefined, userHome?: string): string {
  return environmentHome ? resolve(environmentHome) : defaultDataDirectory(userHome)
}

function probeExistingDataDirectory(dir: string): void {
  let info: ReturnType<typeof lstatSync>
  try {
    info = lstatSync(dir, { throwIfNoEntry: false })
  } catch (error) {
    throw new Error(`Configured data directory cannot be inspected (${dir}): ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!info) throw new Error(`Configured data directory is unavailable: ${dir}`)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Expected a real directory: ${dir}`)
  try {
    accessSync(dir, constants.R_OK | constants.W_OK)
  } catch (error) {
    throw new Error(`Configured data directory is not accessible (${dir}): ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function readDataDirectory(locationRoot: string, environmentHome?: string, userHome?: string): DataDirectoryLocation {
  const fallback = fallbackDirectory(environmentHome, userHome)
  const source = environmentHome ? 'environment' : 'default'
  let configuredHome: string | undefined
  try {
    configuredHome = readHome(dataDirectoryLocationFile(locationRoot))
    if (configuredHome === undefined) return { home: fallback, source, fallback }
    probeExistingDataDirectory(configuredHome)
    return { home: configuredHome, source: 'desktop', fallback }
  } catch (error) {
    return {
      home: fallback,
      source,
      fallback,
      ...(configuredHome === undefined ? {} : { configuredHome }),
      error: String(error),
    }
  }
}

/**
 * The data directory of the last launch. Until one is recorded, the former rule answers: the
 * variable used to move the choice into its own directory, so an upgrade cannot switch silently.
 */
function previousDataDirectory(locationRoot: string, environmentHome?: string, userHome?: string): { home: string; recorded: boolean } {
  try {
    const recorded = readHome(join(locationRoot, LAST_HOME_FILE))
    if (recorded !== undefined) return { home: recorded, recorded: true }
  } catch { /* An unreadable record falls back to the former rule. */ }
  const fallback = fallbackDirectory(environmentHome, userHome)
  let home = fallback
  try { home = readHome(dataDirectoryLocationFile(environmentHome ? fallback : locationRoot)) ?? fallback } catch { /* The fallback stands. */ }
  return { home, recorded: false }
}

/**
 * The last launch's directory when this launch would leave it for another one: it still holds
 * Next data, or it was recorded and cannot be reached now, such as on a disconnected drive.
 */
export function dataDirectoryChange(locationRoot: string, home: string, environmentHome?: string, userHome?: string): { previous: string; reachable: boolean } | undefined {
  const previous = previousDataDirectory(locationRoot, environmentHome, userHome)
  if (sameDirectory(previous.home, home)) return undefined
  let reachable = false
  try { reachable = lstatSync(previous.home, { throwIfNoEntry: false })?.isDirectory() === true } catch { /* Unreachable. */ }
  if (reachable ? !holdsNextData(previous.home) : !previous.recorded) return undefined
  return { previous: previous.home, reachable }
}

export function rememberDataDirectory(locationRoot: string, home: string): void {
  const path = join(locationRoot, LAST_HOME_FILE)
  try { if (readHome(path) === resolve(home)) return } catch { /* Replace an unreadable record. */ }
  atomicJson(path, { home: resolve(home) })
}

function canonicalPath(path: string): string {
  const resolved = resolve(path)
  let cursor = resolved
  const tail: string[] = []
  while (true) {
    try {
      const base = realpathSync.native(cursor)
      const joined = tail.length === 0 ? base : join(base, ...tail.reverse())
      return process.platform === 'win32' ? joined.toLowerCase() : joined
    } catch {
      const parent = dirname(cursor)
      if (parent === cursor) {
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved
      }
      tail.push(basename(cursor))
      cursor = parent
    }
  }
}

/** Compare as the file system resolves both paths, ignoring case on Windows. */
export function sameDirectory(left: string, right: string): boolean {
  return canonicalPath(left) === canonicalPath(right)
}

/** Return true when `parent` equals or contains `child` after canonical resolution. */
export function directoryContains(parent: string, child: string): boolean {
  const rel = relative(canonicalPath(parent), canonicalPath(child))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** A directory that a Next launch has already set up. */
function holdsNextData(home: string): boolean {
  const isFile = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true
  try {
    if (isFile(join(home, 'desktop-next.json')) || isFile(join(home, 'settings.yaml')) || isFile(join(home, 'cordis.patch.yml'))) {
      return true
    }
    const profilesDir = join(home, 'profiles')
    if (lstatSync(profilesDir, { throwIfNoEntry: false })?.isDirectory() !== true) return false
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name === 'node_modules') continue
      if (isFile(join(profilesDir, entry.name, 'package.json'))) return true
    }
    return false
  } catch { return false }
}

const MAX_INPUT_PATH_BYTES = 32 * 1024

/** Normalize user-entered path text for the data directory, expanding leading `~`. */
export function normalizeDataDirectoryInput(input: string, userHome = homedir()): string {
  const trimmed = input.trim()
  if (trimmed.length === 0) throw new Error('Enter a data directory path')
  if (trimmed.includes('\0') || Buffer.byteLength(trimmed, 'utf8') > MAX_INPUT_PATH_BYTES) {
    throw new Error('Data directory must be an absolute path')
  }
  const expanded = trimmed === '~'
    ? userHome
    : (trimmed.startsWith('~/') || trimmed.startsWith('~\\'))
        ? join(userHome, trimmed.slice(2))
        : trimmed
  if (!isAbsolute(expanded)) throw new Error('Data directory must be an absolute path')
  return resolve(expanded)
}

/** The fallback directory may already hold data shared with Stable or the CLI. */
export function validateDataDirectory(
  target: string,
  current: string,
  fallback: string,
  options: { create?: boolean; userHome?: string; locationRoot?: string } = {},
): string {
  if (!isAbsolute(target) || target.includes('\0')) throw new Error('Data directory must be an absolute path')
  const destination = resolve(target)
  if (parse(destination).root === destination) throw new Error('Choose a directory other than the filesystem root')
  const userHome = options.userHome ?? homedir()
  if (sameDirectory(destination, userHome)) throw new Error('Choose a directory other than your user home directory')
  if (options.locationRoot !== undefined
    && (directoryContains(options.locationRoot, destination) || directoryContains(destination, options.locationRoot))) {
    throw new Error('Choose a directory that does not overlap the Desktop state directory')
  }
  if (!sameDirectory(destination, current)) {
    if (directoryContains(current, destination)) throw new Error('Choose a directory outside the current data directory')
    if (directoryContains(destination, current)) {
      throw new Error('Choose a directory outside the current data directory (it cannot contain the current data directory)')
    }
  }
  const existing = lstatSync(destination, { throwIfNoEntry: false })
  if (existing) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error(`Expected a real directory: ${destination}`)
    try {
      accessSync(destination, constants.R_OK | constants.W_OK)
    } catch {
      throw new Error(`Choose a writable directory: ${destination}`)
    }
    const entries = readdirSync(destination)
    if (!sameDirectory(destination, fallback) && !sameDirectory(destination, current) && entries.length > 0 && !holdsNextData(destination)) {
      throw new Error('Choose an empty directory or an existing Next data directory')
    }
  } else {
    // Match privateDirectory(): inspect the first existing ancestor where creation anchors, allowing OS links above it (e.g. /var -> /private/var).
    for (let cursor = dirname(destination); ;) {
      const info = lstatSync(cursor, { throwIfNoEntry: false })
      if (info) {
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Expected a real directory: ${cursor}`)
        try {
          accessSync(cursor, process.platform === 'win32' ? constants.W_OK : constants.W_OK | constants.X_OK)
        } catch {
          throw new Error(`Parent directory is not writable: ${cursor}`)
        }
        break
      }
      const parent = dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
  }
  if (options.create !== false) privateDirectory(destination)
  return destination
}

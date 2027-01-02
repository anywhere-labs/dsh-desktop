/** Isolated, fallback-capable Safe Mode directories and Host environment sanitization. */
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { cleanupDisposableTree } from '../../dsh-plugin-desktop/src/disposable-tree.ts'
import { privateDirectory } from './private-files.ts'

const SAFE_ELECTRON_PREFIX = 'dsh-safe-electron-'
const SAFE_RUNTIME_PREFIX = 'dsh-safe-runtime-'
const SAFE_RUNTIME_FALLBACK_PREFIX = 'safe-runtime-'
const SAFE_MODE_OWNER_FILE = '.dsh-safe-owner.json'

const SAFE_MODE_STRIPPED_ENV = [
  /^DSH_/iu,
  /^(?:NODE_OPTIONS|NODE_PATH|NODE_REPL_EXTERNAL_MODULE|NODE_EXTRA_CA_CERTS|NODE_REDIRECT_WARNINGS|NODE_PENDING_DEPRECATION|NODE_V8_COVERAGE|NODE_DISABLE_COLORS|NODE_ICU_DATA|NODE_TLS_REJECT_UNAUTHORIZED)$/iu,
  /^(?:TS_NODE_|VITEST)/iu,
  /^(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/iu,
]

export interface SafeElectronDataResult {
  readonly directory: string
  readonly fallback: boolean
  readonly warning?: string
}

export interface SafeRuntimeHomeResult {
  readonly directory: string
  readonly warning?: string
}

export interface SweepSafeModeDirectoriesResult {
  readonly removed: readonly string[]
  readonly warnings: readonly string[]
}

function normalizeSafeModeOwner(owner: string): string {
  let current = resolve(owner)
  const tail: string[] = []
  for (;;) {
    try {
      const resolved = realpathSync(current)
      const normalized = tail.length === 0 ? resolved : join(resolved, ...tail.reverse())
      return process.platform === 'win32' ? normalized.toLowerCase() : normalized
    } catch {
      const parent = dirname(current)
      if (parent === current) {
        const fallback = tail.length === 0 ? current : join(current, ...tail.reverse())
        return process.platform === 'win32' ? fallback.toLowerCase() : fallback
      }
      tail.push(basename(current))
      current = parent
    }
  }
}

function writeSafeModeOwner(directory: string, owner: string, pid: number): void {
  try {
    writeFileSync(
      join(directory, SAFE_MODE_OWNER_FILE),
      JSON.stringify({ owner: normalizeSafeModeOwner(owner), pid, createdAt: Date.now() }),
      { mode: 0o600 },
    )
  } catch {
    // Marker persistence must never block Safe Mode startup.
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    return true
  }
}

function readSafeModeOwner(directory: string): { owner: string; pid: number } | 'missing' | 'invalid' {
  const markerPath = join(directory, SAFE_MODE_OWNER_FILE)
  let stat
  try {
    stat = lstatSync(markerPath)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid'
  }
  if (!stat.isFile()) return 'invalid'
  try {
    const parsed = JSON.parse(readFileSync(markerPath, 'utf8')) as { owner?: unknown; pid?: unknown }
    if (typeof parsed.owner !== 'string' || typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return 'invalid'
    }
    return { owner: parsed.owner, pid: parsed.pid }
  } catch {
    return 'invalid'
  }
}

function createPrivateTempDirectory(prefix: string, tempRoot: () => string): string {
  const base = realpathSync(tempRoot())
  const directory = mkdtempSync(join(base, prefix))
  if (process.platform !== 'win32') chmodSync(directory, 0o700)
  return directory
}

/**
 * Prepare Safe Mode's disposable Electron userData/sessionData directory.
 * Falls back to a fresh private temporary directory when the default location
 * under `normalElectronData` is locked (e.g. Windows EBUSY/EPERM) or unwritable.
 */
export function prepareSafeElectronData(
  normalElectronData: string,
  options: {
    preferFallback?: boolean
    cleanup?: (path: string) => boolean
    mkdirPrivate?: (path: string) => void
    tempRoot?: () => string
    owner?: string
    pid?: number
  } = {},
): SafeElectronDataResult {
  const primary = join(normalElectronData, 'safe-mode')
  const cleanup = options.cleanup ?? cleanupDisposableTree
  const mkdirPrivate = options.mkdirPrivate ?? privateDirectory
  const tempRoot = options.tempRoot ?? tmpdir

  if (options.preferFallback) {
    const directory = createPrivateTempDirectory(SAFE_ELECTRON_PREFIX, tempRoot)
    if (options.owner !== undefined) writeSafeModeOwner(directory, options.owner, options.pid ?? process.pid)
    return {
      directory,
      fallback: true,
    }
  }

  try {
    cleanup(primary)
    mkdirPrivate(primary)
    return { directory: primary, fallback: false }
  } catch (error) {
    const directory = createPrivateTempDirectory(SAFE_ELECTRON_PREFIX, tempRoot)
    if (options.owner !== undefined) writeSafeModeOwner(directory, options.owner, options.pid ?? process.pid)
    return {
      directory,
      fallback: true,
      warning: `Safe Mode desktop state fell back to ${directory}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Create Safe Mode's disposable DSH runtime home outside the user's data directory
 * so broken user directories, permissions, or ancestor manifests cannot prevent startup.
 * Falls back to `recoveryDir` only if the system temporary directory is unavailable.
 */
export function createSafeRuntimeHome(
  recoveryDir: string,
  options: {
    tempRoot?: () => string
    mkdirPrivate?: (path: string) => void
    owner?: string
    pid?: number
  } = {},
): SafeRuntimeHomeResult {
  const tempRoot = options.tempRoot ?? tmpdir
  const mkdirPrivate = options.mkdirPrivate ?? privateDirectory

  try {
    const directory = createPrivateTempDirectory(SAFE_RUNTIME_PREFIX, tempRoot)
    if (options.owner !== undefined) writeSafeModeOwner(directory, options.owner, options.pid ?? process.pid)
    return { directory }
  } catch (error) {
    mkdirPrivate(recoveryDir)
    const directory = mkdtempSync(join(recoveryDir, SAFE_RUNTIME_FALLBACK_PREFIX))
    if (options.owner !== undefined) writeSafeModeOwner(directory, options.owner, options.pid ?? process.pid)
    return {
      directory,
      warning: `Safe Mode runtime home fell back to ${recoveryDir}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Sweep leftover Safe Mode temporary directories left behind by installer handoffs,
 * Windows file locks (`EBUSY`/`EPERM`), or crashes once their owning process has exited.
 */
export function sweepStaleSafeModeDirectories(options: {
  owner: string
  recoveryDir?: string
  exclude?: readonly string[]
  tempRoot?: () => string
  cleanup?: (path: string) => boolean
  isAlive?: (pid: number) => boolean
}): SweepSafeModeDirectoriesResult {
  const tempRoot = options.tempRoot ?? tmpdir
  const cleanup = options.cleanup ?? cleanupDisposableTree
  const isAlive = options.isAlive ?? isProcessAlive
  const expectedOwner = normalizeSafeModeOwner(options.owner)
  const excluded = new Set((options.exclude ?? []).map(normalizeSafeModeOwner))
  const removed: string[] = []
  const warnings: string[] = []

  const sweepRoot = (rootDir: string, prefixes: readonly string[], allowMissingMarker: boolean): void => {
    let entries: string[]
    try {
      entries = readdirSync(rootDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      warnings.push(`Safe Mode temporary directory scan failed (${rootDir}): ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    for (const name of entries) {
      if (!prefixes.some(prefix => name.startsWith(prefix))) continue
      const candidate = join(rootDir, name)
      try {
        const stat = lstatSync(candidate)
        if (stat.isSymbolicLink() || !stat.isDirectory()) continue
        if (excluded.has(normalizeSafeModeOwner(candidate))) continue
        const marker = readSafeModeOwner(candidate)
        if (marker === 'invalid') continue
        if (marker === 'missing') {
          if (!allowMissingMarker) continue
        } else if (normalizeSafeModeOwner(marker.owner) !== expectedOwner || isAlive(marker.pid)) {
          continue
        }
        if (cleanup(candidate) !== false) removed.push(candidate)
      } catch (error) {
        warnings.push(`Safe Mode temporary directory cleanup failed (${candidate}): ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  try {
    const resolvedTemp = realpathSync(tempRoot())
    const tempStat = lstatSync(resolvedTemp)
    if (!tempStat.isSymbolicLink() && tempStat.isDirectory()) {
      sweepRoot(resolvedTemp, [SAFE_ELECTRON_PREFIX, SAFE_RUNTIME_PREFIX], false)
    }
  } catch (error) {
    warnings.push(`Safe Mode temporary directory scan failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (options.recoveryDir !== undefined) {
    try {
      const recoveryStat = lstatSync(options.recoveryDir)
      if (!recoveryStat.isSymbolicLink() && recoveryStat.isDirectory()) {
        sweepRoot(options.recoveryDir, [SAFE_RUNTIME_FALLBACK_PREFIX], true)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        warnings.push(`Safe Mode recovery runtime scan failed (${options.recoveryDir}): ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  return { removed, warnings }
}

/**
 * Strip user-supplied environment variables that can hijack, crash, or route
 * the Safe Mode Host through broken proxies or Node preload hooks.
 */
export function safeModeHostEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) continue
    if (SAFE_MODE_STRIPPED_ENV.some(pattern => pattern.test(key))) continue
    filtered[key] = value
  }
  return filtered
}

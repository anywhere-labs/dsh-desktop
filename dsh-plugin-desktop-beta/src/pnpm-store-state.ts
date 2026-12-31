/**
 * Detection and non-destructive recovery for drifted pnpm store metadata (`node_modules/.modules.yaml`).
 *
 * Profiles created or touched by an older pnpm major version (e.g. pnpm 10 `store/v10`), a moved
 * data directory (`virtualStoreDir` mismatch), or a drifted custom `store-dir` fail bundled pnpm 11
 * mutations (`add`/`remove`/`update`) in `checkCompatibility` with `ERR_PNPM_UNEXPECTED_STORE`,
 * `ERR_PNPM_UNEXPECTED_VIRTUAL_STORE_DIR`, or `ERR_PNPM_MODULES_BREAKING_CHANGE`.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync } from 'node:fs'
import { join, posix as posixPath, win32 as win32Path } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { ProfilePnpmInvocation } from '@deepseek-ai/dsh-app-boot'
import { mergeSpawnEnv } from './bundled-pnpm.ts'
import { atomicText, readPrivateFile } from './private-files.ts'

/** Layout and store generation enforced by Desktop's bundled pnpm 11 distribution. */
export const EXPECTED_PNPM_LAYOUT_VERSION = 5
export const EXPECTED_PNPM_STORE_VERSION = 'v11'
/** pnpm 11's `checkCompatibility` also accepts `../v3` beside its store directory. */
const COMPATIBLE_FALLBACK_STORE_VERSION = 'v3'

export const STORE_MIGRATION_BACKUP_PREFIX = 'node_modules.dsh-store-migration-'
const STORE_PATH_TIMEOUT_MS = 10_000
const STORE_MIGRATION_INSTALL_TIMEOUT_MS = 120_000

const MUTATING_PLUGIN_VERBS = new Set(['add', 'install', 'i', 'remove', 'rm', 'uninstall', 'un', 'update', 'up'])

export type ModulesStoreMismatchReason = 'layout-version' | 'virtual-store-dir' | 'store-version' | 'store-dir'

export interface ModulesStoreInspection {
  readonly status: 'absent' | 'compatible' | 'mismatched' | 'unreadable'
  readonly reason?: ModulesStoreMismatchReason
  readonly recordedStoreDir?: string
  readonly recordedVirtualStoreDir?: string
  readonly recordedLayoutVersion?: number
  readonly recordedPackageManager?: string
  readonly detail?: string
}

export interface StartupStoreReconciliation {
  readonly action: 'none' | 'cleared-empty-profile' | 'deferred-populated-profile'
  readonly inspection: ModulesStoreInspection
  readonly restoredBackup?: string
  readonly prunedBackups: readonly string[]
}

export interface StoreMigrationResult {
  readonly ok: boolean
  readonly migrated: boolean
  readonly reason?: 'not-needed' | 'cleared-empty-profile' | 'migrated' | 'locked' | 'reinstall-failed'
  readonly detail?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeFsPath(value: string, platform: NodeJS.Platform = process.platform): string {
  const unified = value.trim().replaceAll('\\', '/')
  const trimmed = /^[a-zA-Z]:\/$/u.test(unified) || unified === '/'
    ? unified
    : unified.replace(/\/+$/u, '')
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

function resolveModulesRelativePath(modulesDir: string, candidate: string, platform: NodeJS.Platform): string {
  const pathApi = platform === 'win32' ? win32Path : posixPath
  const normalizedBase = platform === 'win32' ? modulesDir : modulesDir.replaceAll('\\', '/')
  const normalizedCandidate = platform === 'win32' ? candidate : candidate.replaceAll('\\', '/')
  return pathApi.isAbsolute(normalizedCandidate)
    ? pathApi.normalize(normalizedCandidate)
    : pathApi.join(normalizedBase, normalizedCandidate)
}

function sameRealPath(left: string, right: string, platform: NodeJS.Platform): boolean {
  try {
    return normalizeFsPath(realpathSync(left), platform) === normalizeFsPath(realpathSync(right), platform)
  } catch {
    return false
  }
}

function finalPathSegment(value: string): string {
  const normalized = value.trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  const index = normalized.lastIndexOf('/')
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

function parentPath(value: string): string {
  const normalized = value.trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  const index = normalized.lastIndexOf('/')
  return index > 0 ? normalized.slice(0, index) : ''
}

/**
 * Inspect `<profileDir>/node_modules/.modules.yaml` without spawning pnpm.
 * When `expectedStoreDir` is omitted, checks layout version, virtualStoreDir, and pnpm 11's `v11`
 * store generation segment (`v3` fallback accepted per pnpm 11 `checkCompatibility`).
 */
export function inspectProfileModulesStore(
  profileDir: string,
  options: { readonly expectedStoreDir?: string; readonly platform?: NodeJS.Platform } = {},
): ModulesStoreInspection {
  const platform = options.platform ?? process.platform
  const modulesYamlPath = join(profileDir, 'node_modules', '.modules.yaml')
  const stat = lstatSync(modulesYamlPath, { throwIfNoEntry: false })
  if (stat === undefined) return { status: 'absent' }
  if (!stat.isFile()) return { status: 'unreadable', detail: '.modules.yaml is not a regular file' }

  let parsed: unknown
  try {
    parsed = parseYaml(readFileSync(modulesYamlPath, 'utf8'))
  } catch (error) {
    return { status: 'unreadable', detail: error instanceof Error ? error.message : String(error) }
  }
  if (!isRecord(parsed)) return { status: 'unreadable', detail: '.modules.yaml did not parse to an object' }

  const recordedStoreDir = typeof parsed.storeDir === 'string' && parsed.storeDir.trim().length > 0
    ? parsed.storeDir.trim()
    : undefined
  const recordedVirtualStoreDir = typeof parsed.virtualStoreDir === 'string' && parsed.virtualStoreDir.trim().length > 0
    ? parsed.virtualStoreDir.trim()
    : undefined
  const recordedLayoutVersion = typeof parsed.layoutVersion === 'number' ? parsed.layoutVersion : undefined
  const recordedPackageManager = typeof parsed.packageManager === 'string' ? parsed.packageManager : undefined

  const meta = {
    ...(recordedStoreDir === undefined ? {} : { recordedStoreDir }),
    ...(recordedVirtualStoreDir === undefined ? {} : { recordedVirtualStoreDir }),
    ...(recordedLayoutVersion === undefined ? {} : { recordedLayoutVersion }),
    ...(recordedPackageManager === undefined ? {} : { recordedPackageManager }),
  }

  if (recordedLayoutVersion === undefined || recordedLayoutVersion !== EXPECTED_PNPM_LAYOUT_VERSION) {
    return {
      status: 'mismatched',
      reason: 'layout-version',
      ...meta,
      detail: `layoutVersion=${String(recordedLayoutVersion)} (expected ${String(EXPECTED_PNPM_LAYOUT_VERSION)})`,
    }
  }

  const modulesDir = join(profileDir, 'node_modules')

  if (recordedVirtualStoreDir !== undefined) {
    // On macOS and Linux, pnpm writes `virtualStoreDir` relative to `node_modules` (typically `.pnpm`)
    // and resolves non-absolute entries against `modulesDir` in `readModulesManifest()`.
    const resolvedRecorded = resolveModulesRelativePath(modulesDir, recordedVirtualStoreDir, platform)
    const expectedVirtual = resolveModulesRelativePath(modulesDir, '.pnpm', platform)
    const matchesVirtual = normalizeFsPath(resolvedRecorded, platform) === normalizeFsPath(expectedVirtual, platform)
      || (options.platform === undefined && sameRealPath(resolvedRecorded, expectedVirtual, platform))
    if (!matchesVirtual) {
      return {
        status: 'mismatched',
        reason: 'virtual-store-dir',
        ...meta,
        detail: `virtualStoreDir=${recordedVirtualStoreDir} (expected ${expectedVirtual})`,
      }
    }
  }

  if (recordedStoreDir === undefined) {
    return { status: 'mismatched', reason: 'store-dir', ...meta, detail: 'storeDir is missing in .modules.yaml' }
  }

  if (options.expectedStoreDir !== undefined) {
    const expectedNorm = normalizeFsPath(options.expectedStoreDir, platform)
    const fallbackParent = parentPath(options.expectedStoreDir)
    const fallbackPath = fallbackParent.length > 0 ? `${fallbackParent}/${COMPATIBLE_FALLBACK_STORE_VERSION}` : ''
    const fallbackNorm = fallbackPath.length > 0 ? normalizeFsPath(fallbackPath, platform) : ''
    const recordedNorm = normalizeFsPath(recordedStoreDir, platform)
    const matchesStore = recordedNorm === expectedNorm
      || (fallbackNorm.length > 0 && recordedNorm === fallbackNorm)
      || (options.platform === undefined && (
        sameRealPath(recordedStoreDir, options.expectedStoreDir, platform)
        || (fallbackPath.length > 0 && sameRealPath(recordedStoreDir, fallbackPath, platform))
      ))
    if (!matchesStore) {
      return {
        status: 'mismatched',
        reason: 'store-dir',
        ...meta,
        detail: `storeDir=${recordedStoreDir} (expected ${options.expectedStoreDir})`,
      }
    }
  } else {
    const segment = finalPathSegment(recordedStoreDir).toLowerCase()
    if (segment !== EXPECTED_PNPM_STORE_VERSION && segment !== COMPATIBLE_FALLBACK_STORE_VERSION) {
      return {
        status: 'mismatched',
        reason: 'store-version',
        ...meta,
        detail: `storeDir=${recordedStoreDir} (expected ${EXPECTED_PNPM_STORE_VERSION})`,
      }
    }
  }

  return { status: 'compatible', ...meta }
}

/** Return true if the Profile manifest declares any direct dependency across dependency sections. */
export function hasDeclaredProfileDependencies(profileDir: string): boolean {
  try {
    const raw = readPrivateFile(join(profileDir, 'package.json'))
    const manifest = JSON.parse(raw ?? 'null') as Record<string, unknown> | null
    if (!isRecord(manifest)) return true
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
      const section = manifest[field]
      if (isRecord(section) && Object.keys(section).length > 0) return true
    }
    return false
  } catch {
    // Fail closed: treat unreadable manifest as populated so we never delete files blindly.
    return true
  }
}

/**
 * Remove only pnpm's stale metadata (`.modules.yaml` and `.pnpm`) from an empty-dependency Profile,
 * preserving any unmanaged user directories that may exist under `node_modules`, and removing
 * `node_modules` itself only if it ends up completely empty.
 */
export function clearEmptyProfilePnpmMetadata(profileDir: string): boolean {
  if (hasDeclaredProfileDependencies(profileDir)) return false
  const nodeModulesDir = join(profileDir, 'node_modules')
  const stat = lstatSync(nodeModulesDir, { throwIfNoEntry: false })
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return false

  const modulesYamlPath = join(nodeModulesDir, '.modules.yaml')
  const virtualStorePath = join(nodeModulesDir, '.pnpm')
  let touched = false
  if (lstatSync(modulesYamlPath, { throwIfNoEntry: false }) !== undefined) {
    rmSync(modulesYamlPath, { force: true })
    touched = true
  }
  if (lstatSync(virtualStorePath, { throwIfNoEntry: false }) !== undefined) {
    rmSync(virtualStorePath, { recursive: true, force: true })
    touched = true
  }
  try {
    if (readdirSync(nodeModulesDir).length === 0) rmdirSync(nodeModulesDir)
  } catch { /* leave directory if non-empty or busy */ }
  return touched
}

/**
 * Crash recovery for interrupted non-destructive store migrations:
 * - If `node_modules` is missing (or incomplete without `.modules.yaml`) and a migration backup exists,
 *   restore the newest backup back to `node_modules` so user plugins are never lost.
 * - If `node_modules` is already healthy, prune any leftover backup directories best-effort.
 */
export function recoverInterruptedStoreMigration(profileDir: string): { restoredBackup?: string; prunedBackups: string[] } {
  const backups = listMigrationBackups(profileDir)
  if (backups.length === 0) return { prunedBackups: [] }

  const nodeModulesDir = join(profileDir, 'node_modules')
  const modulesStat = lstatSync(nodeModulesDir, { throwIfNoEntry: false })
  const hasHealthyModules = modulesStat?.isDirectory() === true
    && !modulesStat.isSymbolicLink()
    && existsSync(join(nodeModulesDir, '.modules.yaml'))

  let restoredBackup: string | undefined
  if (!hasHealthyModules) {
    const newest = backups[backups.length - 1]!
    const newestPath = join(profileDir, newest)
    try {
      if (modulesStat !== undefined) rmSync(nodeModulesDir, { recursive: true, force: true })
      renameSync(newestPath, nodeModulesDir)
      restoredBackup = newest
    } catch {
      // Leave backup in place if rename fails (e.g. locked file) so nothing is lost.
      return { prunedBackups: [] }
    }
  }

  const prunedBackups: string[] = []
  for (const name of backups) {
    if (name === restoredBackup) continue
    try {
      rmSync(join(profileDir, name), { recursive: true, force: true })
      prunedBackups.push(name)
    } catch { /* best-effort cleanup */ }
  }
  return { ...(restoredBackup === undefined ? {} : { restoredBackup }), prunedBackups }
}

function compareMigrationBackups(left: string, right: string): number {
  const timestamp = (name: string): number => {
    const match = /-(\d+)$/u.exec(name.slice(STORE_MIGRATION_BACKUP_PREFIX.length))
    return match ? Number(match[1]) : Number.NaN
  }
  const leftAt = timestamp(left)
  const rightAt = timestamp(right)
  if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && leftAt !== rightAt) return leftAt - rightAt
  return left < right ? -1 : left > right ? 1 : 0
}

function listMigrationBackups(profileDir: string): string[] {
  try {
    return readdirSync(profileDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith(STORE_MIGRATION_BACKUP_PREFIX))
      .map(entry => entry.name)
      // Backup names are `prefix<pid>-<epochMs>`; sort by the trailing epoch rather than the PID text.
      .sort(compareMigrationBackups)
  } catch {
    return []
  }
}

/**
 * Fast, offline-safe startup check:
 * 1. Recovers any interrupted migration backup.
 * 2. Detects drifted `.modules.yaml` store metadata.
 * 3. Clears stale pnpm metadata for empty-dependency Profiles automatically; leaves populated Profiles
 *    untouched at startup so offline launches never lose user plugins.
 */
export function reconcileProfilePnpmStoreOnStartup(profileDir: string): StartupStoreReconciliation {
  const recovery = recoverInterruptedStoreMigration(profileDir)
  const inspection = inspectProfileModulesStore(profileDir)
  if (inspection.status !== 'mismatched') {
    return { action: 'none', inspection, ...recovery }
  }
  if (!hasDeclaredProfileDependencies(profileDir)) {
    const cleared = clearEmptyProfilePnpmMetadata(profileDir)
    return {
      action: cleared ? 'cleared-empty-profile' : 'none',
      inspection,
      ...recovery,
    }
  }
  return { action: 'deferred-populated-profile', inspection, ...recovery }
}

/** Whether a `dsh plugin` / pnpm argv mutates `node_modules` online (and is therefore eligible for migration). */
export function isOnlineMutatingPluginCommand(argv: readonly string[]): boolean {
  let verb: string | undefined
  for (const arg of argv) {
    if (arg === '--offline' || arg === '--config.offline=true' || arg === '--config.offline=1') return false
    if (verb === undefined && !arg.startsWith('-')) verb = arg
  }
  return verb !== undefined && MUTATING_PLUGIN_VERBS.has(verb)
}

/** Query the store directory Desktop's bundled pnpm expects for `profileDir`. */
export function queryBundledPnpmStorePath(
  profileDir: string,
  pnpm: ProfilePnpmInvocation,
  timeoutMs = STORE_PATH_TIMEOUT_MS,
): string | undefined {
  const run = spawnSync(pnpm.command, [...pnpm.args, '--config.manage-package-manager-versions=false', 'store', 'path'], {
    cwd: profileDir,
    env: mergeSpawnEnv(process.env, pnpm.env),
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  })
  if (run.error !== undefined || run.status !== 0) return undefined
  const lines = (run.stdout ?? '').split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
  return lines.at(-1)
}

/**
 * Non-destructively migrate a Profile's `node_modules` to the current bundled pnpm store:
 * - Empty dependencies: remove only `.modules.yaml` and `.pnpm`.
 * - Populated dependencies: atomically rename `node_modules` to a backup sibling, run fresh
 *   `pnpm install` into a clean `node_modules`, and atomically restore the backup on any failure.
 */
export function migrateProfilePnpmStoreSafely(
  profileDir: string,
  pnpm: ProfilePnpmInvocation,
  options: { readonly expectedStoreDir?: string; readonly timeoutMs?: number; readonly log?: (message: string) => void } = {},
): StoreMigrationResult {
  const log = options.log ?? (() => {})
  const inspection = inspectProfileModulesStore(profileDir, {
    ...(options.expectedStoreDir === undefined ? {} : { expectedStoreDir: options.expectedStoreDir }),
  })
  if (inspection.status !== 'mismatched') {
    return { ok: true, migrated: false, reason: 'not-needed' }
  }

  if (!hasDeclaredProfileDependencies(profileDir)) {
    const cleared = clearEmptyProfilePnpmMetadata(profileDir)
    if (cleared) log(`cleared stale pnpm store metadata (${inspection.detail ?? inspection.reason}) from empty profile`)
    return { ok: true, migrated: cleared, reason: 'cleared-empty-profile' }
  }

  const nodeModulesDir = join(profileDir, 'node_modules')
  const modulesStat = lstatSync(nodeModulesDir, { throwIfNoEntry: false })
  if (!modulesStat?.isDirectory() || modulesStat.isSymbolicLink()) {
    return { ok: false, migrated: false, reason: 'locked', detail: 'node_modules is not a real directory' }
  }

  const manifestPath = join(profileDir, 'package.json')
  const lockfilePath = join(profileDir, 'pnpm-lock.yaml')
  const savedManifest = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : undefined
  const savedLockfile = existsSync(lockfilePath) ? readFileSync(lockfilePath, 'utf8') : undefined
  const backupName = `${STORE_MIGRATION_BACKUP_PREFIX}${String(process.pid)}-${String(Date.now())}`
  const backupPath = join(profileDir, backupName)

  try {
    renameSync(nodeModulesDir, backupPath)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      migrated: false,
      reason: 'locked',
      detail: `cannot rename node_modules for safe pnpm store migration (${detail}); existing plugins were left untouched`,
    }
  }

  const runInstall = (extraArgs: readonly string[]) => spawnSync(
    pnpm.command,
    [
      ...pnpm.args,
      '--config.confirm-modules-purge=false',
      '--config.manage-package-manager-versions=false',
      'install',
      ...extraArgs,
    ],
    {
      cwd: profileDir,
      env: mergeSpawnEnv(process.env, pnpm.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: options.timeoutMs ?? STORE_MIGRATION_INSTALL_TIMEOUT_MS,
      windowsHide: true,
    },
  )

  const restoreFiles = (): void => {
    try {
      if (savedManifest !== undefined) atomicText(manifestPath, savedManifest)
      if (savedLockfile !== undefined) atomicText(lockfilePath, savedLockfile)
      else rmSync(lockfilePath, { force: true })
    } catch { /* best-effort manifest/lockfile restore */ }
  }

  const restoreBackup = (): void => {
    try {
      rmSync(nodeModulesDir, { recursive: true, force: true })
    } catch { /* continue to rename attempt */ }
    try {
      renameSync(backupPath, nodeModulesDir)
    } catch {
      // Backup stays on disk under STORE_MIGRATION_BACKUP_PREFIX for startup crash recovery.
    }
    restoreFiles()
  }

  log(`migrating profile node_modules from incompatible pnpm store (${inspection.detail ?? inspection.reason})`)
  let run = savedLockfile !== undefined ? runInstall(['--frozen-lockfile']) : runInstall([])
  if (savedLockfile !== undefined && (run.error !== undefined || run.status !== 0)) {
    // If lockfile was out of sync with package.json, retry non-frozen install before rolling back.
    if (run.error === undefined && `${run.stdout ?? ''}${run.stderr ?? ''}`.includes('ERR_PNPM_OUTDATED_LOCKFILE')) {
      restoreFiles()
      rmSync(nodeModulesDir, { recursive: true, force: true })
      run = runInstall([])
    }
  }

  if (run.error !== undefined || run.status !== 0) {
    const detail = run.error !== undefined
      ? run.error.message
      : `pnpm install exited with ${String(run.status)}: ${`${run.stdout ?? ''}${run.stderr ?? ''}`.trim().slice(-1_000)}`
    restoreBackup()
    return { ok: false, migrated: false, reason: 'reinstall-failed', detail }
  }

  try {
    rmSync(backupPath, { recursive: true, force: true })
  } catch { /* leftover backup will be pruned on next startup */ }
  return { ok: true, migrated: true, reason: 'migrated' }
}

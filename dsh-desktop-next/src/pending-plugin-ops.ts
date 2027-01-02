/**
 * Deferred plugin operations queue, pnpm staging-directory cleanup, and pre-Host
 * offline/lock-free startup applier for Windows file-lock resilience (#1925).
 *
 * On Windows, a running Host process cannot unload native `.node` addons (DLL images)
 * loaded from a Profile's `node_modules`, and directory watchers can pin plugin folders.
 * Operations that would hit `ERR_PNPM_EPERM` / `ERR_PNPM_EBUSY` are queued here and
 * executed before the Host spawns (zero file locks), with manifest rollback and
 * bounded timeouts so a failed run never leaves a Profile half-damaged or traps startup.
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { Document, isMap, parseDocument } from 'yaml'
import type { ProfilePnpmInvocation } from '@deepseek-ai/dsh-app-boot'
import { mergeSpawnEnv } from './bundled-pnpm.ts'
import {
  migrateProfilePnpmStoreSafely,
  recoverInterruptedStoreMigration,
} from './pnpm-store-state.ts'
import { atomicJson, atomicText, readPrivateFile } from './private-files.ts'

export const PENDING_PLUGIN_OPS_FILENAME = '.dsh-desktop-pending-ops.json'

const DEFAULT_REMOVE_TIMEOUT_MS = 45_000
const DEFAULT_INSTALL_TIMEOUT_MS = 120_000
const DEFAULT_REPAIR_TIMEOUT_MS = 45_000

/** Matches pnpm `fastPathTemp` staging directories such as `lightningcss-win32-x64-msvc_tmp_23148_4`. */
const PNPM_TEMP_DIR_RE = /^.+_tmp_\d+_\d+$/u

/** Matches Windows file-lock failures emitted by pnpm or Node fs operations. */
const WINDOWS_FILE_LOCK_RE = /ERR_PNPM_(?:EPERM|EBUSY)|\b(?:EPERM|EBUSY)\b|operation not permitted|resource busy or locked/iu

const OFFLINE_REMOVE_PNPM_ARGS = [
  '--config.offline=true',
  '--config.trust-lockfile=true',
  '--config.confirm-modules-purge=false',
  '--config.manage-package-manager-versions=false',
] as const

const ONLINE_ADD_PNPM_ARGS = [
  '--config.confirm-modules-purge=false',
  '--config.manage-package-manager-versions=false',
] as const

const OFFLINE_REPAIR_PNPM_ARGS = [
  'install',
  '--frozen-lockfile',
  '--config.offline=true',
  '--config.confirm-modules-purge=false',
  '--config.manage-package-manager-versions=false',
] as const

const DEPENDENCY_SECTIONS = ['dependencies', 'optionalDependencies', 'devDependencies'] as const
const SNAPSHOT_FILES = ['package.json', 'pnpm-lock.yaml'] as const

export type PendingPluginLockReason = 'native-addon-lock' | 'windows-file-lock'

export type PendingPluginOp =
  | {
    readonly kind: 'remove'
    readonly name: string
    readonly registry?: string | null
    readonly queuedAt: string
    readonly reason: PendingPluginLockReason
  }
  | {
    readonly kind: 'update'
    readonly name: string
    readonly fromVersion: string
    readonly toVersion: string
    readonly spec: string
    readonly registry?: string | null
    readonly saveExact: boolean
    readonly enabled: boolean
    readonly approvedBuilds?: readonly string[]
    readonly queuedAt: string
    readonly reason: PendingPluginLockReason
  }
  | {
    readonly kind: 'install'
    readonly spec: string
    readonly name?: string
    readonly registry?: string | null
    readonly saveExact: boolean
    readonly enabled: boolean
    readonly approvedBuilds?: readonly string[]
    readonly queuedAt: string
    readonly reason: PendingPluginLockReason
  }

export interface PendingPluginOpsFile {
  readonly version: 1
  readonly operations: readonly PendingPluginOp[]
  readonly cleanupTmpDirs?: boolean
  readonly needsRepairInstall?: boolean
}

export interface ApplyPendingPluginOpsOptions {
  readonly profileDir: string
  readonly pnpm: ProfilePnpmInvocation
  readonly log?: (message: string, level?: 'info' | 'warn') => void
  readonly spawn?: typeof spawnSync
  readonly removeTimeoutMs?: number
  readonly installTimeoutMs?: number
  readonly repairTimeoutMs?: number
}

export interface ApplyPendingPluginOpsResult {
  readonly applied: number
  readonly failed: number
  readonly cleanedTmpDirs: number
  readonly details: readonly string[]
}

interface ProfileManifestLike {
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  dsh?: {
    bundle?: unknown
    profile?: {
      bundles?: string[]
      [key: string]: unknown
    }
    [key: string]: unknown
  }
  [key: string]: unknown
}

type FileSnapshot = Map<string, string | undefined>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidPendingOp(value: unknown): value is PendingPluginOp {
  if (!isRecord(value)) return false
  const reason = value.reason
  if (reason !== 'native-addon-lock' && reason !== 'windows-file-lock') return false
  if (typeof value.queuedAt !== 'string' || value.queuedAt.length === 0) return false
  if (value.registry !== undefined && value.registry !== null && typeof value.registry !== 'string') return false

  if (value.kind === 'remove') {
    return typeof value.name === 'string' && value.name.length > 0
  }
  if (value.approvedBuilds !== undefined && (!Array.isArray(value.approvedBuilds) || value.approvedBuilds.some(item => typeof item !== 'string'))) {
    return false
  }
  if (value.kind === 'update') {
    return typeof value.name === 'string' && value.name.length > 0
      && typeof value.fromVersion === 'string'
      && typeof value.toVersion === 'string'
      && typeof value.spec === 'string' && value.spec.length > 0
      && typeof value.saveExact === 'boolean'
      && typeof value.enabled === 'boolean'
  }
  if (value.kind === 'install') {
    return typeof value.spec === 'string' && value.spec.length > 0
      && (value.name === undefined || typeof value.name === 'string')
      && typeof value.saveExact === 'boolean'
      && typeof value.enabled === 'boolean'
  }
  return false
}

export function pendingPluginOpsPath(profileDir: string): string {
  return join(profileDir, PENDING_PLUGIN_OPS_FILENAME)
}

export function isWindowsFileLockMessage(text: string): boolean {
  return text.length > 0 && WINDOWS_FILE_LOCK_RE.test(text)
}

/**
 * Remove leftover pnpm staging directories (`<pkg>_tmp_<pid>_<tid>`) directly under
 * `<profileDir>/node_modules` and `<profileDir>/node_modules/@scope`.
 * Never touches symlinks, regular files, or non-matching package directories.
 */
export function cleanupPnpmTempDirs(profileDir: string): string[] {
  const modulesDir = join(profileDir, 'node_modules')
  const modulesStat = lstatSync(modulesDir, { throwIfNoEntry: false })
  if (!modulesStat || !modulesStat.isDirectory() || modulesStat.isSymbolicLink()) return []

  const removed: string[] = []
  const sweepDir = (dir: string, prefix: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (!PNPM_TEMP_DIR_RE.test(entry)) continue
      const fullPath = join(dir, entry)
      const stat = lstatSync(fullPath, { throwIfNoEntry: false })
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue
      try {
        rmSync(fullPath, { recursive: true, force: true })
        removed.push(prefix.length > 0 ? `${prefix}/${entry}` : entry)
      } catch {
        // File may still be held by another process; leave for the next lock-free pass.
      }
    }
  }

  sweepDir(modulesDir, '')
  let topEntries: string[]
  try {
    topEntries = readdirSync(modulesDir)
  } catch {
    return removed
  }
  for (const entry of topEntries) {
    if (!entry.startsWith('@')) continue
    const scopePath = join(modulesDir, entry)
    const stat = lstatSync(scopePath, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue
    sweepDir(scopePath, entry)
  }

  return removed
}

export function readPendingPluginOps(profileDir: string): PendingPluginOpsFile | undefined {
  let raw: string | undefined
  try {
    raw = readPrivateFile(pendingPluginOpsPath(profileDir))
  } catch {
    return undefined
  }
  if (raw === undefined) return undefined

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.operations)) return undefined

  const operations = parsed.operations.filter(isValidPendingOp)
  const result: {
    version: 1
    operations: PendingPluginOp[]
    cleanupTmpDirs?: boolean
    needsRepairInstall?: boolean
  } = { version: 1, operations }
  if (parsed.cleanupTmpDirs === true) result.cleanupTmpDirs = true
  if (parsed.needsRepairInstall === true) result.needsRepairInstall = true
  return result
}

export function enqueuePendingPluginOp(
  profileDir: string,
  op: PendingPluginOp,
  flags?: { readonly cleanupTmpDirs?: boolean; readonly needsRepairInstall?: boolean },
): PendingPluginOpsFile {
  const existing = readPendingPluginOps(profileDir) ?? { version: 1 as const, operations: [] }
  const filtered = existing.operations.filter((prev) => {
    if (op.kind === 'remove' || op.kind === 'update') {
      return !('name' in prev && prev.name === op.name)
    }
    if (op.name !== undefined) {
      if ((prev.kind === 'install' || prev.kind === 'update') && prev.name === op.name) return false
      return true
    }
    return !(prev.kind === 'install' && prev.name === undefined && prev.spec === op.spec)
  })
  const cleanupTmpDirs = existing.cleanupTmpDirs === true || flags?.cleanupTmpDirs === true
  const needsRepairInstall = existing.needsRepairInstall === true || flags?.needsRepairInstall === true
  const next: PendingPluginOpsFile = {
    version: 1,
    operations: [...filtered, op],
    ...(cleanupTmpDirs ? { cleanupTmpDirs: true } : {}),
    ...(needsRepairInstall ? { needsRepairInstall: true } : {}),
  }
  atomicJson(pendingPluginOpsPath(profileDir), next)
  return next
}

export function applyApprovedBuilds(profileDir: string, approvedBuilds: readonly string[]): void {
  if (approvedBuilds.length === 0) return
  const workspacePath = join(profileDir, 'pnpm-workspace.yaml')
  const existing = readPrivateFile(workspacePath)
  const doc = existing === undefined ? new Document({}) : parseDocument(existing)
  if (doc.contents === null) {
    doc.contents = doc.createNode({})
  }
  if (!isMap(doc.contents)) {
    throw new Error('pnpm-workspace.yaml must be a YAML mapping')
  }
  const currentAllowBuilds = doc.get('allowBuilds', true)
  if (currentAllowBuilds === undefined) {
    doc.set('allowBuilds', doc.createNode({}))
  } else if (!isMap(currentAllowBuilds)) {
    throw new Error('allowBuilds in pnpm-workspace.yaml must be a YAML mapping')
  }
  for (const name of approvedBuilds) {
    doc.setIn(['allowBuilds', name], true)
  }
  atomicText(workspacePath, String(doc))
}

function readOptionalText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function snapshotProfileFiles(profileDir: string): FileSnapshot {
  const snapshot: FileSnapshot = new Map()
  for (const file of SNAPSHOT_FILES) {
    snapshot.set(file, readOptionalText(join(profileDir, file)))
  }
  return snapshot
}

function restoreProfileFiles(profileDir: string, snapshot: FileSnapshot): void {
  for (const [file, content] of snapshot) {
    const target = join(profileDir, file)
    if (content === undefined) {
      rmSync(target, { force: true })
    } else if (readOptionalText(target) !== content) {
      atomicText(target, content)
    }
  }
}

function readManifest(profileDir: string): ProfileManifestLike | undefined {
  const raw = readOptionalText(join(profileDir, 'package.json'))
  if (raw === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/u, ''))
    return isRecord(parsed) ? parsed as ProfileManifestLike : undefined
  } catch {
    return undefined
  }
}

function hasDependency(manifest: ProfileManifestLike | undefined, name: string): boolean {
  if (!manifest) return false
  for (const section of DEPENDENCY_SECTIONS) {
    const map = manifest[section]
    if (isRecord(map) && Object.hasOwn(map, name)) return true
  }
  return false
}

function directDepsMap(manifest: ProfileManifestLike | undefined): Record<string, string> {
  if (!manifest) return {}
  return {
    ...(isRecord(manifest.devDependencies) ? manifest.devDependencies : {}),
    ...(isRecord(manifest.dependencies) ? manifest.dependencies : {}),
    ...(isRecord(manifest.optionalDependencies) ? manifest.optionalDependencies : {}),
  }
}

function updateBundleSelection(profileDir: string, name: string, enabled: boolean): void {
  const manifest = readManifest(profileDir)
  if (!manifest) return
  const dsh = isRecord(manifest.dsh) ? manifest.dsh : {}
  const profile = isRecord(dsh.profile) ? dsh.profile : {}
  const previous = Array.isArray(profile.bundles)
    ? profile.bundles.filter((item): item is string => typeof item === 'string')
    : []
  const bundles = enabled
    ? (previous.includes(name) ? previous : [...previous, name])
    : previous.filter(item => item !== name)
  if (JSON.stringify(previous) === JSON.stringify(bundles)) return
  manifest.dsh = {
    ...dsh,
    profile: {
      ...profile,
      bundles,
    },
  }
  atomicJson(join(profileDir, 'package.json'), manifest)
}

function readInstalledBundleManifest(profileDir: string, name: string): { version?: string; isBundle: boolean } | undefined {
  const manifestPath = join(profileDir, 'node_modules', ...name.split('/'), 'package.json')
  const raw = readOptionalText(manifestPath)
  if (raw === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/u, ''))
    if (!isRecord(parsed)) return undefined
    const dsh = isRecord(parsed.dsh) ? parsed.dsh : undefined
    const isBundle = dsh !== undefined && isRecord(dsh.bundle)
    return {
      ...(typeof parsed.version === 'string' ? { version: parsed.version } : {}),
      isBundle,
    }
  } catch {
    return undefined
  }
}

export function pruneRemovedPackageSymlink(profileDir: string, name: string): void {
  const manifest = readManifest(profileDir)
  if (hasDependency(manifest, name)) return
  const entryPath = join(profileDir, 'node_modules', ...name.split('/'))
  if (!lstatSync(entryPath, { throwIfNoEntry: false })?.isSymbolicLink()) return
  try {
    unlinkSync(entryPath)
  } catch {
    return
  }
  if (name.includes('/')) {
    try {
      rmdirSync(dirname(entryPath))
    } catch { /* keep non-empty scope directory */ }
  }
  const binDir = join(profileDir, 'node_modules', '.bin')
  try {
    for (const binName of readdirSync(binDir)) {
      const binPath = join(binDir, binName)
      if (!lstatSync(binPath, { throwIfNoEntry: false })?.isSymbolicLink()) continue
      const target = readlinkSync(binPath).replaceAll('\\', '/')
      if (target.startsWith(`../${name}/`)) unlinkSync(binPath)
    }
  } catch { /* no .bin directory */ }
}

function runOutputSnippet(stdout: unknown, stderr: unknown, error: unknown): string {
  const combined = `${typeof stdout === 'string' ? stdout : ''}${typeof stderr === 'string' ? stderr : ''}`.trim()
  if (combined.length > 0) return combined.slice(-1_000)
  if (error instanceof Error) return error.message
  return error === undefined ? '' : String(error)
}

/**
 * Consume any queued plugin operations before the Host process spawns (zero file locks).
 * Fast path: returns immediately with zero pnpm/filesystem scans when the queue file is absent.
 */
export function applyPendingPluginOpsOnStartup(options: ApplyPendingPluginOpsOptions): ApplyPendingPluginOpsResult {
  const filePath = pendingPluginOpsPath(options.profileDir)
  if (!existsSync(filePath)) {
    return { applied: 0, failed: 0, cleanedTmpDirs: 0, details: [] }
  }

  const state = readPendingPluginOps(options.profileDir)
  if (
    state === undefined
    || (state.operations.length === 0 && state.cleanupTmpDirs !== true && state.needsRepairInstall !== true)
  ) {
    rmSync(filePath, { force: true })
    return { applied: 0, failed: 0, cleanedTmpDirs: 0, details: [] }
  }

  const { profileDir, pnpm, log } = options
  const spawnFn = options.spawn ?? spawnSync
  const removeTimeoutMs = options.removeTimeoutMs ?? DEFAULT_REMOVE_TIMEOUT_MS
  const installTimeoutMs = options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS
  const repairTimeoutMs = options.repairTimeoutMs ?? DEFAULT_REPAIR_TIMEOUT_MS

  let applied = 0
  let failed = 0
  let cleanedTmpDirs = 0
  const details: string[] = []

  const runPnpm = (args: readonly string[], timeoutMs: number) => spawnFn(
    pnpm.command,
    [...pnpm.args, ...args],
    {
      cwd: profileDir,
      env: mergeSpawnEnv(process.env, pnpm.env),
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )

  const runOfflineRepair = (context: string): void => {
    if (!existsSync(join(profileDir, 'pnpm-lock.yaml'))) return
    const repair = runPnpm(OFFLINE_REPAIR_PNPM_ARGS, repairTimeoutMs)
    if (repair.error !== undefined || repair.status !== 0) {
      const detail = `Offline pnpm repair failed (${context}): ${runOutputSnippet(repair.stdout, repair.stderr, repair.error)}`
      details.push(detail)
      log?.(detail, 'warn')
    } else {
      const detail = `Offline pnpm repair completed (${context})`
      details.push(detail)
      log?.(detail, 'info')
    }
  }

  try {
    cleanedTmpDirs += cleanupPnpmTempDirs(profileDir).length

    if (options.spawn === undefined) {
      try {
        const recovered = recoverInterruptedStoreMigration(profileDir)
        if (recovered.restoredBackup !== undefined) {
          log?.(`Restored interrupted pnpm store migration backup (${recovered.restoredBackup})`, 'info')
        }
        const migrated = migrateProfilePnpmStoreSafely(profileDir, pnpm, {
          log: message => log?.(message, 'info'),
        })
        if (!migrated.ok && migrated.detail !== undefined) {
          log?.(migrated.detail, 'warn')
        }
      } catch (error) {
        log?.(`Pre-apply pnpm store reconciliation skipped: ${String(error)}`, 'warn')
      }
    }

    for (const op of state.operations) {
      const snapshot = snapshotProfileFiles(profileDir)
      try {
        if (op.kind === 'remove') {
          const manifest = readManifest(profileDir)
          if (hasDependency(manifest, op.name)) {
            const run = runPnpm([...OFFLINE_REMOVE_PNPM_ARGS, 'remove', op.name], removeTimeoutMs)
            if (run.error !== undefined || run.status !== 0) {
              restoreProfileFiles(profileDir, snapshot)
              cleanedTmpDirs += cleanupPnpmTempDirs(profileDir).length
              failed += 1
              const detail = `Deferred remove failed for ${op.name}: ${runOutputSnippet(run.stdout, run.stderr, run.error)}`
              details.push(detail)
              log?.(detail, 'warn')
              continue
            }
          }
          updateBundleSelection(profileDir, op.name, false)
          pruneRemovedPackageSymlink(profileDir, op.name)
          applied += 1
          const detail = `Applied deferred remove for ${op.name}`
          details.push(detail)
          log?.(detail, 'info')
          continue
        }

        if (op.kind === 'update') {
          if (op.approvedBuilds !== undefined && op.approvedBuilds.length > 0) {
            applyApprovedBuilds(profileDir, op.approvedBuilds)
          }
          const addArgs = [
            'add',
            op.spec,
            ...(op.saveExact ? ['--save-exact'] : []),
            ...(typeof op.registry === 'string' ? [`--registry=${op.registry}`] : []),
            ...ONLINE_ADD_PNPM_ARGS,
          ]
          const run = runPnpm(addArgs, installTimeoutMs)
          const installed = run.error === undefined && run.status === 0
            ? readInstalledBundleManifest(profileDir, op.name)
            : undefined
          const versionOk = op.toVersion.length === 0 || installed?.version === op.toVersion
          if (run.error !== undefined || run.status !== 0 || installed?.isBundle !== true || !versionOk) {
            restoreProfileFiles(profileDir, snapshot)
            cleanedTmpDirs += cleanupPnpmTempDirs(profileDir).length
            failed += 1
            const reason = run.error !== undefined || run.status !== 0
              ? runOutputSnippet(run.stdout, run.stderr, run.error)
              : installed === undefined
                ? `missing installed package.json for ${op.name}`
                : !installed.isBundle
                  ? `${op.name} declares no dsh.bundle`
                  : `installed version ${String(installed.version)} does not match expected ${op.toVersion}`
            const detail = `Deferred update failed for ${op.name} (${op.toVersion}): ${reason}`
            details.push(detail)
            log?.(detail, 'warn')
            const restoredManifest = readManifest(profileDir)
            if (hasDependency(restoredManifest, op.name) && readInstalledBundleManifest(profileDir, op.name) === undefined) {
              runOfflineRepair(`restore ${op.name}`)
            }
            continue
          }
          updateBundleSelection(profileDir, op.name, op.enabled)
          applied += 1
          const detail = `Applied deferred update for ${op.name} to ${op.toVersion}`
          details.push(detail)
          log?.(detail, 'info')
          continue
        }

        // kind === 'install'
        const beforeDeps = directDepsMap(readManifest(profileDir))
        if (op.approvedBuilds !== undefined && op.approvedBuilds.length > 0) {
          applyApprovedBuilds(profileDir, op.approvedBuilds)
        }
        const addArgs = [
          'add',
          op.spec,
          ...(op.saveExact ? ['--save-exact'] : []),
          ...(typeof op.registry === 'string' ? [`--registry=${op.registry}`] : []),
          ...ONLINE_ADD_PNPM_ARGS,
        ]
        const run = runPnpm(addArgs, installTimeoutMs)
        if (run.error !== undefined || run.status !== 0) {
          restoreProfileFiles(profileDir, snapshot)
          cleanedTmpDirs += cleanupPnpmTempDirs(profileDir).length
          failed += 1
          const detail = `Deferred install failed for ${op.spec}: ${runOutputSnippet(run.stdout, run.stderr, run.error)}`
          details.push(detail)
          log?.(detail, 'warn')
          continue
        }
        const afterDeps = directDepsMap(readManifest(profileDir))
        let pkgName = op.name !== undefined && Object.hasOwn(afterDeps, op.name) ? op.name : undefined
        if (pkgName === undefined) {
          const changed = Object.keys(afterDeps).filter(key => beforeDeps[key] !== afterDeps[key])
          if (changed.length === 1) pkgName = changed[0]
        }
        const installed = pkgName !== undefined ? readInstalledBundleManifest(profileDir, pkgName) : undefined
        if (pkgName === undefined || installed?.isBundle !== true) {
          restoreProfileFiles(profileDir, snapshot)
          cleanedTmpDirs += cleanupPnpmTempDirs(profileDir).length
          failed += 1
          const detail = `Deferred install rejected for ${op.spec}: ${pkgName === undefined ? 'could not identify installed package' : `${pkgName} declares no dsh.bundle`}`
          details.push(detail)
          log?.(detail, 'warn')
          continue
        }
        if (op.enabled) updateBundleSelection(profileDir, pkgName, true)
        applied += 1
        const detail = `Applied deferred install for ${pkgName}`
        details.push(detail)
        log?.(detail, 'info')
      } catch (error) {
        restoreProfileFiles(profileDir, snapshot)
        cleanedTmpDirs += cleanupPnpmTempDirs(profileDir).length
        failed += 1
        const detail = `Deferred plugin operation threw unexpectedly: ${String(error)}`
        details.push(detail)
        log?.(detail, 'warn')
      }
    }

    if (state.needsRepairInstall === true && applied === 0 && existsSync(join(profileDir, 'pnpm-lock.yaml'))) {
      runOfflineRepair('pending repair')
    }

    cleanedTmpDirs += cleanupPnpmTempDirs(profileDir).length
  } finally {
    rmSync(filePath, { force: true })
  }

  return { applied, failed, cleanedTmpDirs, details }
}

/** Back up configuration without importing user packages or touching conversations. */
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { atomicJson, atomicText, privateDirectory, readPrivateFile } from './private-files.ts'
import { NextProfiles, profileName, WEB_BUNDLES, NEXT_PACKAGE } from './profiles.ts'
import { DEFAULT_PROFILE } from './desktop-contract.ts'

const V1_FILES = ['package.json', 'cordis.patch.yml', 'desktop-next.features.json'] as const
export const SNAPSHOT_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'cordis.patch.yml',
  'profile-compatibility.json',
  'desktop-next.features.json',
  'desktop-next.computer-use.json',
] as const

export type SnapshotFile = typeof SNAPSHOT_FILES[number]
type V1File = typeof V1_FILES[number]

export const FILE_LIMITS: Record<SnapshotFile, number> = {
  'package.json': 1024 * 1024,
  'pnpm-lock.yaml': 32 * 1024 * 1024,
  'pnpm-workspace.yaml': 1024 * 1024,
  'cordis.patch.yml': 1024 * 1024,
  'profile-compatibility.json': 1024 * 1024,
  'desktop-next.features.json': 1024 * 1024,
  'desktop-next.computer-use.json': 1024 * 1024,
}

const DEPENDENCY_MANIFEST_KEYS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'overrides',
  'pnpm',
] as const

export const MAX_HEALTHY_CHECKPOINTS = 3
/** Backups of one Profile read when looking for the latest repair/rollback to undo. */
export const REPAIR_UNDO_WINDOW = 50
export const RETAIN_OPERATIONAL_BACKUPS = REPAIR_UNDO_WINDOW
const GLOBAL_PATCH_RETENTION = 20

interface SnapshotFileEntry {
  sha256: string
  size?: number
}

interface SnapshotV1 {
  version: 1
  profile: string
  created: string
  reason: string
  healthy: boolean
  files: Record<V1File, { sha256: string } | null>
}

interface SnapshotV2 {
  version: 2
  profile: string
  created: string
  reason: string
  healthy: boolean
  appVersion?: string
  dshVersion?: string
  pluginCount?: number
  files: Record<SnapshotFile, SnapshotFileEntry | null>
}

type Snapshot = SnapshotV1 | SnapshotV2

export interface CheckpointMetadata {
  appVersion?: string
  dshVersion?: string
}

/** A backup the recovery assistant can open or restore. */
export interface RestorableBackup {
  directory: string
  created: string
  id: string
  reason: string
  fileCount: number
  totalBytes: number
  appVersion?: string
  dshVersion?: string
  pluginCount?: number
}

export interface RestoreInspection {
  backup: RestorableBackup
  changedFiles: readonly SnapshotFile[]
  addedPlugins: readonly string[]
  removedPlugins: readonly string[]
  dependencyFilesChanged: boolean
}

export interface RestoreResult {
  id: string
  directory: string
  changedFiles: readonly SnapshotFile[]
  dependencyMaterializationRequired: boolean
  hasLockfile: boolean
}

export interface RecoverySummary {
  checkpoints: RestorableBackup[]
  repairBackup: RestorableBackup | null
  rollbackBackup: RestorableBackup | null
  dependencyMaterializationPending: boolean
}

interface ProfileRecoveryState {
  version: 1
  skipNextHealthy: boolean
  restoredId?: string
  restoredAt?: string
  dependencyMaterializationPending: boolean
}

interface CachedSummary {
  dirMtimeMs: number | undefined
  dirCtimeMs: number | undefined
  dirEntries: string
  stateMtimeMs: number | undefined
  stateSize: number | undefined
  capturedAtMs: number
  summary: RecoverySummary
}

const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
/** A backup made before reads dropped a BOM hashed the BOM it kept. */
const matchesBackup = (text: string, sha256: string): boolean => digest(text) === sha256 || digest(`\uFEFF${text}`) === sha256

let cachedAppVersion: string | undefined
let appVersionLoaded = false

function defaultAppVersion(): string | undefined {
  if (!appVersionLoaded) {
    appVersionLoaded = true
    try {
      const parsed = JSON.parse(readFileSync(NEXT_PACKAGE, 'utf8')) as { version?: unknown }
      if (typeof parsed.version === 'string' && parsed.version.length > 0) cachedAppVersion = parsed.version
    } catch { /* Best-effort package metadata read. */ }
  }
  return cachedAppVersion
}

function defaultDshVersion(): string | undefined {
  try {
    const version = getDshRuntimeVersion()
    return typeof version === 'string' && version.length > 0 ? version : undefined
  } catch {
    return undefined
  }
}

function snapshotFiles(snapshot: Snapshot): readonly SnapshotFile[] {
  return snapshot.version === 1 ? V1_FILES : SNAPSHOT_FILES
}

function snapshotFileEntry(snapshot: Snapshot, file: SnapshotFile): SnapshotFileEntry | null {
  return (snapshot.files as Record<string, SnapshotFileEntry | null>)[file] ?? null
}

function parseProfileBundles(manifestText: string | undefined): string[] | undefined {
  if (manifestText === undefined) return undefined
  try {
    const parsed = JSON.parse(manifestText) as { dsh?: { profile?: { bundles?: unknown } } }
    const bundles = parsed?.dsh?.profile?.bundles
    if (!Array.isArray(bundles) || bundles.some(item => typeof item !== 'string')) return undefined
    return [...new Set(bundles as string[])]
  } catch {
    return undefined
  }
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key]
      if (child !== undefined) sorted[key] = canonicalValue(child)
    }
    return sorted
  }
  return value
}

/** True when restoring the backup changes package dependencies or workspace/lockfile resolution. */
export function dependenciesChanged(
  currentPkgText: string | undefined,
  backupPkgText: string | undefined,
  changedFiles: readonly SnapshotFile[],
): boolean {
  if (changedFiles.includes('pnpm-lock.yaml') || changedFiles.includes('pnpm-workspace.yaml')) return true
  if (!changedFiles.includes('package.json')) return false
  if (currentPkgText === undefined || backupPkgText === undefined) return true
  try {
    const current = JSON.parse(currentPkgText) as Record<string, unknown>
    const backup = JSON.parse(backupPkgText) as Record<string, unknown>
    if (!current || typeof current !== 'object' || Array.isArray(current)) return true
    if (!backup || typeof backup !== 'object' || Array.isArray(backup)) return true
    return DEPENDENCY_MANIFEST_KEYS.some(key =>
      JSON.stringify(canonicalValue(current[key] ?? null)) !== JSON.stringify(canonicalValue(backup[key] ?? null)))
  } catch {
    return true
  }
}

export class NextRecovery {
  readonly directory: string
  private readonly summaryCache = new Map<string, CachedSummary>()

  constructor(readonly profiles: NextProfiles) { this.directory = join(profiles.home, 'recovery') }

  backup(name: string, reason: string, healthy = false, metadata?: CheckpointMetadata): string {
    const dir = this.profiles.directory(name)
    const contents = Object.fromEntries(
      SNAPSHOT_FILES.map(file => [file, readPrivateFile(join(dir, file), FILE_LIMITS[file])]),
    ) as Record<SnapshotFile, string | undefined>
    privateDirectory(this.directory)
    const target = join(this.directory, `${Date.now()}-${randomUUID()}`)
    privateDirectory(target)
    const files = Object.fromEntries(SNAPSHOT_FILES.map(file => {
      const text = contents[file]
      if (text !== undefined) atomicText(join(target, file), text)
      return [file, text === undefined ? null : { sha256: digest(text), size: Buffer.byteLength(text) }]
    })) as SnapshotV2['files']
    const appVersion = metadata?.appVersion ?? defaultAppVersion()
    const dshVersion = metadata?.dshVersion ?? defaultDshVersion()
    const pluginCount = parseProfileBundles(contents['package.json'])?.length
    const snapshot: SnapshotV2 = {
      version: 2,
      profile: name,
      created: new Date().toISOString(),
      reason,
      healthy,
      ...(appVersion === undefined ? {} : { appVersion }),
      ...(dshVersion === undefined ? {} : { dshVersion }),
      ...(pluginCount === undefined ? {} : { pluginCount }),
      files,
    }
    atomicJson(join(target, 'snapshot.json'), snapshot)
    this.summaryCache.clear()
    this.prune(name)
    return target
  }

  latest(name: string): RestorableBackup | null { return this.checkpoints(name)[0] ?? null }

  checkpoints(name: string): RestorableBackup[] {
    return this.summary(name).checkpoints
  }

  /**
   * The backup the latest Profile repair made, unless a restore has replaced the repaired configuration since.
   * Mutually exclusive with {@link rollbackBackup}.
   */
  repairBackup(name: string): RestorableBackup | null {
    return this.summary(name).repairBackup
  }

  /**
   * The backup created immediately before the latest rollback, unless a Profile repair occurred more recently.
   * Mutually exclusive with {@link repairBackup}.
   */
  rollbackBackup(name: string): RestorableBackup | null {
    return this.summary(name).rollbackBackup
  }

  hasPendingDependencyMaterialization(name: string): boolean {
    return this.summary(name).dependencyMaterializationPending
  }

  completeDependencyMaterialization(name: string): void {
    profileName(name)
    const state = this.readState(name)
    if (state === undefined || !state.dependencyMaterializationPending) return
    atomicJson(this.statePath(name), {
      ...state,
      dependencyMaterializationPending: false,
    } satisfies ProfileRecoveryState)
    this.summaryCache.clear()
  }

  /** Single-pass summary cached against directory/state mtime to avoid polling storms. */
  summary(name: string): RecoverySummary {
    profileName(name)
    const stateFile = this.statePath(name)
    const dirStat = lstatSync(this.directory, { throwIfNoEntry: false })
    const stateStat = lstatSync(stateFile, { throwIfNoEntry: false })
    const cached = this.summaryCache.get(name)
    if (cached && cached.dirMtimeMs === dirStat?.mtimeMs && cached.dirCtimeMs === dirStat?.ctimeMs
      && cached.stateMtimeMs === stateStat?.mtimeMs && cached.stateSize === stateStat?.size) {
      if (dirStat === undefined || Date.now() - cached.capturedAtMs > 1000
        || this.directoryEntriesKey() === cached.dirEntries) {
        return cached.summary
      }
    }

    const checkpoints: RestorableBackup[] = []
    let repairBackup: RestorableBackup | null = null
    let rollbackBackup: RestorableBackup | null = null
    let repairStopped = false
    let rollbackStopped = false
    let examined = 0

    for (const { directory, id, snapshot } of this.snapshots(name)) {
      if (snapshot.healthy) {
        if (checkpoints.length < MAX_HEALTHY_CHECKPOINTS) {
          const entry = this.restorable(directory, id, snapshot)
          if (entry) checkpoints.push(entry)
        }
      }
      examined += 1
      if (examined <= REPAIR_UNDO_WINDOW) {
        if (!repairStopped) {
          if (snapshot.reason === 'before-rollback') repairStopped = true
          else if (snapshot.reason === 'before-profile-repair') {
            repairBackup = this.restorable(directory, id, snapshot) ?? null
            repairStopped = true
          }
        }
        if (!rollbackStopped) {
          if (snapshot.reason === 'before-profile-repair') rollbackStopped = true
          else if (snapshot.reason === 'before-rollback') {
            rollbackBackup = this.restorable(directory, id, snapshot) ?? null
            rollbackStopped = true
          }
        }
      }
      if (checkpoints.length === MAX_HEALTHY_CHECKPOINTS && (examined >= REPAIR_UNDO_WINDOW || (repairStopped && rollbackStopped))) {
        break
      }
    }

    const state = this.readState(name)
    const result: RecoverySummary = {
      checkpoints,
      repairBackup,
      rollbackBackup,
      dependencyMaterializationPending: state?.dependencyMaterializationPending === true,
    }
    this.summaryCache.set(name, {
      dirMtimeMs: dirStat?.mtimeMs,
      dirCtimeMs: dirStat?.ctimeMs,
      dirEntries: this.directoryEntriesKey(),
      stateMtimeMs: stateStat?.mtimeMs,
      stateSize: stateStat?.size,
      capturedAtMs: Date.now(),
      summary: result,
    })
    return result
  }

  /**
   * @param name - The Profile.
   * @param id - A backup directory name.
   * @returns The successful-start checkpoint, latest repair backup, or latest rollback backup with that name.
   */
  find(name: string, id: string): RestorableBackup | undefined {
    const info = this.summary(name)
    return info.checkpoints.find(item => item.id === id)
      ?? (info.repairBackup?.id === id ? info.repairBackup : undefined)
      ?? (info.rollbackBackup?.id === id ? info.rollbackBackup : undefined)
  }

  private statePath(name: string): string {
    return join(this.directory, 'state', `${profileName(name)}.json`)
  }

  private directoryEntriesKey(): string {
    if (!lstatSync(this.directory, { throwIfNoEntry: false })?.isDirectory()) return ''
    try {
      return readdirSync(this.directory).sort().join('\n')
    } catch {
      return ''
    }
  }

  private readState(name: string): ProfileRecoveryState | undefined {
    try {
      const text = readPrivateFile(this.statePath(name), 16_384)
      if (text === undefined) return undefined
      const parsed = JSON.parse(text) as Partial<ProfileRecoveryState> | null
      if (!parsed || parsed.version !== 1 || typeof parsed.skipNextHealthy !== 'boolean'
        || typeof parsed.dependencyMaterializationPending !== 'boolean') {
        return undefined
      }
      return parsed as ProfileRecoveryState
    } catch {
      return undefined
    }
  }

  /** @returns This Profile's readable snapshots, newest first. */
  private *snapshots(name: string): Generator<{ directory: string; id: string; snapshot: Snapshot }> {
    profileName(name)
    if (!lstatSync(this.directory, { throwIfNoEntry: false })) return
    privateDirectory(this.directory)
    const entries = readdirSync(this.directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort().reverse()
    for (const entry of entries) {
      const directory = join(this.directory, entry)
      let snapshot: Snapshot
      try { snapshot = this.readSnapshot(directory, name) } catch { continue /* Another Profile's backup, or a partial one. */ }
      yield { directory, id: entry, snapshot }
    }
  }

  private restorable(directory: string, id: string, snapshot: Snapshot): RestorableBackup | undefined {
    try {
      const files = snapshotFiles(snapshot)
      let fileCount = 0
      let totalBytes = 0
      for (const file of files) {
        const saved = snapshotFileEntry(snapshot, file)
        const target = join(directory, file)
        const info = lstatSync(target, { throwIfNoEntry: false })
        if (saved === null) {
          if (info) return undefined
          continue
        }
        if (!info || !info.isFile() || info.isSymbolicLink() || info.size > FILE_LIMITS[file]) return undefined
        fileCount += 1
        totalBytes += saved.size ?? info.size
      }
      const pluginCount = snapshot.version === 2
        ? snapshot.pluginCount
        : parseProfileBundles(readPrivateFile(join(directory, 'package.json'), FILE_LIMITS['package.json']))?.length
      return {
        directory,
        id,
        created: snapshot.created,
        reason: snapshot.reason,
        fileCount,
        totalBytes,
        ...(snapshot.version === 2 && snapshot.appVersion !== undefined ? { appVersion: snapshot.appVersion } : {}),
        ...(snapshot.version === 2 && snapshot.dshVersion !== undefined ? { dshVersion: snapshot.dshVersion } : {}),
        ...(pluginCount === undefined ? {} : { pluginCount }),
      }
    } catch { return undefined /* A partial or corrupt backup cannot become a restore target. */ }
  }

  private prune(name: string): void {
    let healthyCount = 0
    let operationalCount = 0
    for (const { directory, id, snapshot } of this.snapshots(name)) {
      if (snapshot.healthy) {
        const valid = this.restorable(directory, id, snapshot) !== undefined
        if (valid && healthyCount < MAX_HEALTHY_CHECKPOINTS) {
          healthyCount += 1
          continue
        }
      } else if (operationalCount < RETAIN_OPERATIONAL_BACKUPS) {
        operationalCount += 1
        continue
      }
      try { rmSync(directory, { recursive: true, force: true }) } catch { /* Best-effort retention cleanup. */ }
    }
    this.summaryCache.clear()
  }

  checkpoint(name: string, metadata?: CheckpointMetadata): 'captured' | 'unchanged' | 'skipped-after-restore' {
    const state = this.readState(name)
    if (state?.skipNextHealthy) {
      rmSync(this.statePath(name), { force: true })
      this.summaryCache.clear()
      return 'skipped-after-restore'
    }
    const latest = this.latest(name)
    if (latest) {
      const previous = this.readSnapshot(latest.directory, name)
      if (previous.version === 2 && SNAPSHOT_FILES.every(file => {
        const text = readPrivateFile(join(this.profiles.directory(name), file), FILE_LIMITS[file])
        const saved = snapshotFileEntry(previous, file)
        return text === undefined ? saved === null : saved?.sha256 === digest(text)
      })) return 'unchanged'
    }
    this.backup(name, 'successful-start', true, metadata)
    return 'captured'
  }

  private diffLiveFiles(dir: string, snapshot: Snapshot): { changedFiles: SnapshotFile[]; currentPkg: string | undefined } {
    const changedFiles: SnapshotFile[] = []
    let currentPkg: string | undefined
    for (const file of snapshotFiles(snapshot)) {
      const current = readPrivateFile(join(dir, file), FILE_LIMITS[file])
      if (file === 'package.json') currentPkg = current
      const saved = snapshotFileEntry(snapshot, file)
      const same = saved === null
        ? current === undefined
        : current !== undefined && matchesBackup(current, saved.sha256)
      if (!same) changedFiles.push(file)
    }
    return { changedFiles, currentPkg }
  }

  inspectRestore(name: string, id?: string): RestoreInspection {
    const target = id === undefined ? this.latest(name) : this.find(name, id)
    if (!target) throw new Error('No successful-start configuration is available')
    const snapshot = this.readSnapshot(target.directory, name)
    const dir = this.profiles.directory(name)
    const { changedFiles, currentPkg } = this.diffLiveFiles(dir, snapshot)
    const backupPkg = readPrivateFile(join(target.directory, 'package.json'), FILE_LIMITS['package.json'])

    const liveBundles = parseProfileBundles(currentPkg) ?? []
    const backupBundles = parseProfileBundles(backupPkg) ?? []
    const liveSet = new Set(liveBundles)
    const backupSet = new Set(backupBundles)

    return {
      backup: target,
      changedFiles,
      addedPlugins: backupBundles.filter(bundle => !liveSet.has(bundle)),
      removedPlugins: liveBundles.filter(bundle => !backupSet.has(bundle)),
      dependencyFilesChanged: dependenciesChanged(currentPkg, backupPkg, changedFiles),
    }
  }

  async restore(name: string, id?: string): Promise<RestoreResult> {
    const latest = id === undefined ? this.latest(name) : this.find(name, id)
    if (!latest) throw new Error('No successful-start configuration is available')
    const dir = this.profiles.directory(name)
    return withFileLock(join(dir, 'package.json'), async () => {
      const snapshot = this.readSnapshot(latest.directory, name)
      const files = snapshotFiles(snapshot)
      // Verify the complete snapshot before making any change.
      const contents = files.map(file => {
        const text = readPrivateFile(join(latest.directory, file), FILE_LIMITS[file])
        const saved = snapshotFileEntry(snapshot, file)
        if (saved === null ? text !== undefined : text === undefined || !matchesBackup(text, saved.sha256)) {
          throw new Error('Recovery backup checksum mismatch')
        }
        return [file, text] as const
      })

      const { changedFiles, currentPkg } = this.diffLiveFiles(dir, snapshot)
      const backupPkg = contents.find(([file]) => file === 'package.json')?.[1]
      const dependencyFilesChanged = dependenciesChanged(currentPkg, backupPkg, changedFiles)
      const previousState = this.readState(name)
      const dependencyMaterializationRequired = previousState?.dependencyMaterializationPending === true || dependencyFilesChanged

      if (changedFiles.length > 0 || previousState?.dependencyMaterializationPending !== true) {
        this.backup(name, 'before-rollback')
      }

      privateDirectory(this.directory)
      atomicJson(this.statePath(name), {
        version: 1,
        skipNextHealthy: true,
        restoredId: latest.id,
        restoredAt: new Date().toISOString(),
        dependencyMaterializationPending: dependencyMaterializationRequired,
      } satisfies ProfileRecoveryState)

      for (const [file, text] of contents) {
        const path = join(dir, file)
        if (text !== undefined) atomicText(path, text)
        else if (readPrivateFile(path, FILE_LIMITS[file]) !== undefined) unlinkSync(path)
      }
      this.summaryCache.clear()
      return {
        id: latest.id,
        directory: latest.directory,
        changedFiles,
        dependencyMaterializationRequired,
        hasLockfile: readPrivateFile(join(dir, 'pnpm-lock.yaml'), FILE_LIMITS['pnpm-lock.yaml']) !== undefined,
      }
    })
  }

  bundles(name: string) {
    const manifest = JSON.parse(readPrivateFile(join(this.profiles.directory(name), 'package.json')) ?? '{}')
    const bundles: unknown = manifest.dsh?.profile?.bundles
    const dependencies: unknown = manifest.dependencies ?? {}
    if (!Array.isArray(bundles) || bundles.some(item => typeof item !== 'string')
      || typeof dependencies !== 'object' || dependencies === null || Array.isArray(dependencies)) {
      throw new Error('Invalid Next Profile manifest')
    }
    // Default web layers are only part of the product: optional shipped bundles
    // and official extensions must never become recovery uninstall targets.
    const shipped = JSON.parse(readPrivateFile(NEXT_PACKAGE)!) as {
      name: string; dependencies?: Record<string, string>; dsh?: { optionalBundles?: string[] }
    }
    const protectedNames = new Set([shipped.name, ...WEB_BUNDLES,
      ...Object.keys(shipped.dependencies ?? {}), ...shipped.dsh?.optionalBundles ?? []])
    const eligible = (packageName: string): boolean =>
      !protectedNames.has(packageName) && !packageName.startsWith('@deepseek-ai/')
    const selected = [...new Set(bundles as string[])].filter(eligible)
    // Installed dependencies outside `dsh.profile.bundles` are disabled bundles,
    // matching the official plugin manager's single source of truth.
    const disabled = Object.keys(dependencies).filter(packageName =>
      eligible(packageName) && !selected.includes(packageName))
    return [
      ...selected.map(packageName => ({ bundleId: packageName, packageName,
        status: 'active' as const, owner: 'profile' as const, action: 'uninstall' as const, toggle: 'disable' as const })),
      ...disabled.map(packageName => ({ bundleId: packageName, packageName,
        status: 'disabled' as const, owner: 'profile' as const, action: 'uninstall' as const, toggle: 'enable' as const })),
    ]
  }

  /**
   * Select or deselect one eligible bundle in `dsh.profile.bundles`. Nothing is
   * deleted: the dependency entry and the installed package both stay, so the
   * change is reversible and needs no package manager run.
   */
  async setBundleSelected(name: string, packageName: string, selected: boolean): Promise<void> {
    const target = this.bundles(name).find(item => item.packageName === packageName)
    if (!target || target.toggle !== (selected ? 'enable' : 'disable')) throw new Error('This plugin cannot be changed')
    const dir = this.profiles.directory(name)
    await withFileLock(join(dir, 'package.json'), async () => {
      this.backup(name, selected ? 'before-plugin-enable' : 'before-plugin-disable')
      const manifest = JSON.parse(readPrivateFile(join(dir, 'package.json')) ?? '{}')
      const bundles: unknown = manifest.dsh?.profile?.bundles
      if (!Array.isArray(bundles) || bundles.some(item => typeof item !== 'string')) throw new Error('Invalid Next Profile manifest')
      manifest.dsh.profile.bundles = selected
        ? [...(bundles as string[]).filter(item => item !== packageName), packageName]
        : (bundles as string[]).filter(item => item !== packageName)
      atomicJson(join(dir, 'package.json'), manifest)
      this.summaryCache.clear()
    })
  }

  /** The original environment is stopped by the shell before resetting its data. */
  factoryReset(): string {
    privateDirectory(this.directory)
    const backup = join(this.directory, `factory-reset-${Date.now()}-${randomUUID()}`)
    privateDirectory(backup)
    for (const entry of readdirSync(this.profiles.home)) {
      if (['recovery', 'electron-user-data', 'desktop-next-location.json'].includes(entry)) continue
      renameSync(join(this.profiles.home, entry), join(backup, entry))
    }
    try { rmSync(join(this.directory, 'state'), { recursive: true, force: true }) } catch { /* Best-effort state cleanup. */ }
    this.summaryCache.clear()
    return backup
  }

  repairGlobalPatch(): void {
    const path = join(this.profiles.home, 'cordis.patch.yml')
    const text = readPrivateFile(path)
    if (text === undefined) return
    privateDirectory(this.directory)
    const backup = join(this.directory, `global-patch-${Date.now()}-${randomUUID()}.yml`)
    atomicText(backup, text)
    atomicText(path, '[]\n')
    try {
      const backups = readdirSync(this.directory).filter(entry => /^global-patch-.*\.yml$/u.test(entry)).sort().reverse()
      for (const stale of backups.slice(GLOBAL_PATCH_RETENTION)) {
        rmSync(join(this.directory, stale), { force: true })
      }
    } catch { /* Best-effort retention cleanup. */ }
    this.summaryCache.clear()
  }

  removeProfile(name: string, active: string): void {
    if (name === active || name === DEFAULT_PROFILE) throw new Error('The active and default Profiles cannot be removed')
    const source = this.profiles.directory(name)
    if (!this.profiles.list().includes(name)) throw new Error('Profile does not exist')
    privateDirectory(this.directory)
    const removed = join(this.directory, 'removed-profiles')
    privateDirectory(removed)
    renameSync(source, join(removed, `${name}-${Date.now()}-${randomUUID()}`))
    try { rmSync(this.statePath(name), { force: true }) } catch { /* Best-effort state cleanup. */ }
    this.summaryCache.clear()
  }

  private readSnapshot(directory: string, name: string): Snapshot {
    const value = JSON.parse(readPrivateFile(join(directory, 'snapshot.json'), 65_536) ?? 'null') as Record<string, unknown> | null
    if (!value || (value.version !== 1 && value.version !== 2) || value.profile !== name
      || typeof value.reason !== 'string' || typeof value.healthy !== 'boolean'
      || typeof value.created !== 'string' || !Number.isFinite(Date.parse(value.created))
      || typeof value.files !== 'object' || value.files === null || Array.isArray(value.files)) {
      throw new Error('Invalid recovery backup')
    }
    if (value.version === 2) {
      if ((value.appVersion !== undefined && typeof value.appVersion !== 'string')
        || (value.dshVersion !== undefined && typeof value.dshVersion !== 'string')
        || (value.pluginCount !== undefined && (!Number.isInteger(value.pluginCount) || (value.pluginCount as number) < 0))) {
        throw new Error('Invalid recovery backup')
      }
    }
    const files = value.files as Record<string, unknown>
    const expected = value.version === 1 ? V1_FILES : SNAPSHOT_FILES
    if (Object.keys(files).length !== expected.length) throw new Error('Invalid recovery backup')
    for (const file of expected) {
      const entry = files[file]
      if (entry === null) continue
      if (typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid recovery backup')
      const record = entry as Record<string, unknown>
      if (typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(record.sha256)) {
        throw new Error('Invalid recovery backup')
      }
      if (record.size !== undefined && (!Number.isSafeInteger(record.size) || (record.size as number) < 0 || (record.size as number) > FILE_LIMITS[file])) {
        throw new Error('Invalid recovery backup')
      }
    }
    return value as unknown as Snapshot
  }
}

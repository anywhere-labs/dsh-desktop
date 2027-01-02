/**
 * Silent background pre-download, pre-Host next-boot apply, and crash self-healing rollback
 * for the managed `@agents-anywhere/dsh-tokens-anywhere` plugin.
 *
 * Security & reliability invariants:
 * - Package allowlist is locked to `@agents-anywhere/dsh-tokens-anywhere`.
 * - Any valid `http(s)://` tarball URL is allowed; authenticity and safety are enforced by
 *   SHA-256 verification plus in-memory `package/package.json` preflight checks.
 * - Every tarball is SHA-256 verified and its inner `package/package.json` is preflight-checked
 *   against `evaluatePluginCompatibility` (with zero runtime dependencies and zero install scripts)
 *   before staging AND again before applying on the next startup.
 * - Background polling NEVER mutates the running Profile; all `pnpm` changes happen offline before
 *   the Host process spawns.
 * - If a newly applied version fails to reach Host `ready` with an active plugin entry, the very
 *   next launch automatically rolls back to the last-known-good tarball (or the immutable bundled
 *   copy) and permanently blocks the bad SHA-256 on this device.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { evaluatePluginCompatibility, getDshRuntimeVersion, type ProfilePnpmInvocation } from '@deepseek-ai/dsh-app-boot'
import { getOrCreateDesktopInstallationId } from '../../dsh-plugin-desktop/src/desktop-installation-id.ts'
import type { UpdateArtifactRequest } from '../../dsh-plugin-desktop/src/update-download.ts'
import { resolveCloudApiBaseUrl, type CloudFetch } from './cloud-experiments.ts'
import type { CloudTelemetryEventInput } from './desktop-contract.ts'
import { atomicJson, privateDirectory, readPrivateFile } from './private-files.ts'

export const MANAGED_TOKENS_ANYWHERE_PACKAGE = '@agents-anywhere/dsh-tokens-anywhere'
export const MANAGED_TOKENS_ANYWHERE_PLUGIN_ID = 'tokens_anywhere'
export const MANAGED_TOKENS_ANYWHERE_MANIFEST_KEY = 'desktopNextTokensAnywhereManagedOverride'

export const MAX_PLUGIN_TARBALL_BYTES = 16 * 1024 * 1024
const MAX_MANIFEST_BYTES = 64 * 1024
const MAX_GUNZIP_BYTES = 64 * 1024 * 1024
const MANIFEST_TIMEOUT_MS = 8_000
const DOWNLOAD_TIMEOUT_MS = 60_000
const PNPM_TIMEOUT_MS = 30_000
const INITIAL_CHECK_DELAY_MS = 60_000
const DEFAULT_POLL_INTERVAL_SECONDS = 6 * 60 * 60
const MIN_POLL_INTERVAL_SECONDS = 60
const MAX_POLL_INTERVAL_SECONDS = 24 * 60 * 60
const MAX_BLOCKED_SHAS = 20
const MAX_PENDING_TELEMETRY = 20

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u
const SEMVER_RE = /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/u
const FORBIDDEN_INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare'] as const

export interface ManagedTokensAnywhereOverrideMeta {
  readonly version: string
  readonly sha256: string
  readonly releaseId: string
  readonly forceVersion: boolean
}

export interface PluginManifestItem {
  readonly releaseId: string
  readonly packageName: string
  readonly version: string
  readonly tarballUrl: string
  readonly sha256: string
  readonly sizeBytes?: number | null
  readonly forceVersion: boolean
  readonly minDesktopVersion?: string | null
  readonly minDshVersion?: string | null
  readonly maxDshVersion?: string | null
}

interface ActivePluginOverrideState {
  readonly releaseId: string
  readonly version: string
  readonly previousVersion?: string
  readonly sha256: string
  readonly tarballPath: string
  readonly forceVersion: boolean
  readonly profileName: string
  readonly appliedAt: string
  readonly bootConfirmed: boolean
  readonly bootAttempts: number
}

interface LastKnownGoodPluginState {
  readonly releaseId: string
  readonly version: string
  readonly sha256: string
  readonly tarballPath: string
}

interface QueuedPluginUpdateTelemetry {
  readonly stage: 'staged' | 'applied' | 'rolled_back' | 'failed' | 'superseded'
  readonly status: 'succeeded' | 'failed' | 'rolled_back'
  readonly releaseId?: string
  readonly fromVersion?: string
  readonly toVersion?: string
  readonly forceVersion?: boolean
  readonly errorCode?: string
}

interface PersistedPluginUpdateState {
  readonly version: 1
  readonly activeOverride?: ActivePluginOverrideState
  readonly lastKnownGood?: LastKnownGoodPluginState
  readonly blockedSha256s: readonly string[]
  readonly pendingTelemetry: readonly QueuedPluginUpdateTelemetry[]
}

interface PendingPluginUpdateRecord {
  readonly version: 1
  readonly releaseId: string
  readonly packageName: typeof MANAGED_TOKENS_ANYWHERE_PACKAGE
  readonly targetVersion: string
  readonly sha256: string
  readonly tarballPath?: string
  readonly action: 'install' | 'rollback-bundled'
  readonly forceVersion: boolean
  readonly stagedAt: string
}

export interface PluginUpdateServiceOptions {
  readonly version: string
  readonly channel: 'stable' | 'beta' | 'next'
  readonly platform: string
  readonly packaged: boolean
  readonly home: string
  readonly userData: string
  readonly profileName: () => string
  readonly installAnchor: string
  readonly dshVersion?: string
  readonly initialEnabled: boolean
  readonly locked?: boolean
  readonly baseUrl?: string
  readonly initialDelayMs?: number
  readonly request?: CloudFetch
  readonly artifactRequest?: UpdateArtifactRequest
  readonly now?: () => number
  readonly onTelemetry?: (event: CloudTelemetryEventInput) => void
  readonly log?: (message: string) => void
}

export interface StartupPluginUpdateOptions {
  readonly home: string
  readonly profileName: string
  readonly installAnchor: string
  readonly pnpm: ProfilePnpmInvocation
  readonly runtimeVersion?: string
  readonly now?: () => number
  readonly log?: (message: string) => void
}

export interface StartupPluginUpdateOutcome {
  readonly action: 'none' | 'applied' | 'rolled_back' | 'superseded' | 'rollback_bundled' | 'failed'
  readonly fromVersion?: string
  readonly toVersion?: string
  readonly errorCode?: string
}

export function pluginUpdateRoot(home: string): string {
  return join(home, 'plugin-updates', 'tokens-anywhere')
}

function pluginUpdateStatePath(home: string): string {
  return join(pluginUpdateRoot(home), 'state.json')
}

function pluginUpdatePendingPath(home: string): string {
  return join(pluginUpdateRoot(home), 'pending.json')
}

function pluginUpdateTarballsDir(home: string): string {
  return join(pluginUpdateRoot(home), 'tarballs')
}

export function isAllowedPluginTarballUrl(rawUrl: string, _allowLoopback = false): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 1024) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  return parsed.hostname.trim().length > 0
}

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
}

export function parseSemver(raw: string): ParsedSemver | undefined {
  const match = SEMVER_RE.exec(raw.trim())
  if (!match) return undefined
  const prerelease = match[4] ? match[4].split('.') : []
  for (const part of prerelease) {
    if (part.length === 0) return undefined
    if (/^[0-9]+$/u.test(part) && part.length > 1 && part.startsWith('0')) return undefined
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  }
}

/** Canonical SemVer 2.0.0 comparison returning -1, 0, 1, or undefined when invalid. */
export function compareSemver(left: string, right: string): -1 | 0 | 1 | undefined {
  const a = parseSemver(left)
  const b = parseSemver(right)
  if (!a || !b) return undefined
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const len = Math.min(a.prerelease.length, b.prerelease.length)
  for (let idx = 0; idx < len; idx += 1) {
    const idA = a.prerelease[idx]!
    const idB = b.prerelease[idx]!
    if (idA === idB) continue
    const numA = /^[0-9]+$/u.test(idA)
    const numB = /^[0-9]+$/u.test(idB)
    if (numA && numB) {
      const diff = BigInt(idA) - BigInt(idB)
      if (diff !== 0n) return diff < 0n ? -1 : 1
      continue
    }
    if (numA !== numB) return numA ? -1 : 1
    return idA < idB ? -1 : 1
  }
  if (a.prerelease.length === b.prerelease.length) return 0
  return a.prerelease.length < b.prerelease.length ? -1 : 1
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readTarString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length)
  const zero = slice.indexOf(0)
  return (zero === -1 ? slice : slice.subarray(0, zero)).toString('utf8')
}

function parseTarSize(buf: Buffer, start: number, length: number): number {
  const raw = readTarString(buf, start, length).trim()
  if (!raw) return 0
  // GNU base-256 encoding when high bit is set; standard npm packs use octal ASCII.
  if ((buf[start]! & 0x80) !== 0) {
    let val = 0
    for (let i = start + 1; i < start + length; i += 1) val = val * 256 + buf[i]!
    return val
  }
  const parsed = Number.parseInt(raw, 8)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

/**
 * Extract `package/package.json` from a gzipped npm `.tgz` archive entirely in memory.
 * Rejects malformed archives or oversized decompression outputs.
 */
export function extractPackageJsonFromTgz(tgzBytes: Buffer): Record<string, unknown> {
  const tar = gunzipSync(tgzBytes, { maxOutputLength: MAX_GUNZIP_BYTES })
  let offset = 0
  let longNameOverride: string | undefined

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    let allZero = true
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) { allZero = false; break }
    }
    if (allZero) break

    const rawName = readTarString(header, 0, 100)
    const prefix = readTarString(header, 345, 155)
    const typeFlag = String.fromCharCode(header[156] || 0)
    const size = parseTarSize(header, 124, 12)
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > tar.length) throw new Error('Truncated tar entry in plugin tarball')

    const fullName = (longNameOverride ?? (prefix ? `${prefix}/${rawName}` : rawName)).replace(/^\.\//u, '')
    longNameOverride = undefined

    if (typeFlag === 'L') {
      longNameOverride = tar.subarray(dataStart, dataEnd).toString('utf8').replace(/\0+$/u, '')
    } else if (typeFlag === 'x') {
      const pax = tar.subarray(dataStart, dataEnd).toString('utf8')
      const pathMatch = /\bpath=([^\n]+)/u.exec(pax)
      if (pathMatch) longNameOverride = pathMatch[1]
    } else if (
      (typeFlag === '0' || typeFlag === '\0')
      && (fullName === 'package/package.json' || /^[^/]+\/package\.json$/u.test(fullName))
    ) {
      const parsed: unknown = JSON.parse(tar.subarray(dataStart, dataEnd).toString('utf8'))
      if (!isRecord(parsed)) throw new Error('Plugin tarball package.json is not a JSON object')
      return parsed
    }

    const padded = Math.ceil(size / 512) * 512
    offset = dataStart + padded
  }

  throw new Error('Plugin tarball does not contain package/package.json')
}

export interface TarballValidationResult {
  readonly ok: boolean
  readonly errorCode?: string
  readonly manifest?: Record<string, unknown>
}

/**
 * Validate a downloaded `.tgz` buffer before staging or applying:
 * 1. Exact SHA-256 digest match.
 * 2. Valid `package/package.json` with locked package name and matching target version.
 * 3. Zero runtime `dependencies` and zero install lifecycle scripts.
 * 4. Valid `dsh.bundle.patch` declaration and full `evaluatePluginCompatibility` pass.
 */
export function validatePluginTarballBytes(
  tgzBytes: Buffer,
  expected: {
    readonly sha256: string
    readonly version: string
    readonly runtimeVersion?: string
  },
): TarballValidationResult {
  if (tgzBytes.length === 0 || tgzBytes.length > MAX_PLUGIN_TARBALL_BYTES) {
    return { ok: false, errorCode: 'tarball_size_invalid' }
  }
  const actualSha = sha256Hex(tgzBytes)
  if (actualSha !== expected.sha256.toLowerCase()) {
    return { ok: false, errorCode: 'sha256_mismatch' }
  }
  let pkg: Record<string, unknown>
  try {
    pkg = extractPackageJsonFromTgz(tgzBytes)
  } catch {
    return { ok: false, errorCode: 'tarball_manifest_invalid' }
  }
  if (pkg.name !== MANAGED_TOKENS_ANYWHERE_PACKAGE) {
    return { ok: false, errorCode: 'package_name_mismatch' }
  }
  if (typeof pkg.version !== 'string' || pkg.version.trim() !== expected.version.trim()) {
    return { ok: false, errorCode: 'package_version_mismatch' }
  }
  if (isRecord(pkg.dependencies) && Object.keys(pkg.dependencies).length > 0) {
    return { ok: false, errorCode: 'unexpected_runtime_deps' }
  }
  if (isRecord(pkg.scripts)) {
    for (const hook of FORBIDDEN_INSTALL_SCRIPTS) {
      if (typeof pkg.scripts[hook] === 'string' && pkg.scripts[hook].trim().length > 0) {
        return { ok: false, errorCode: 'forbidden_install_script' }
      }
    }
  }
  const dshField = isRecord(pkg.dsh) ? pkg.dsh : undefined
  const bundleField = dshField && isRecord(dshField.bundle) ? dshField.bundle : undefined
  const patchDecl = bundleField?.patch
  const validPatch = (typeof patchDecl === 'string' && patchDecl.trim().length > 0)
    || (Array.isArray(patchDecl) && patchDecl.length > 0 && patchDecl.every(p => typeof p === 'string' && p.trim().length > 0))
  if (!validPatch) {
    return { ok: false, errorCode: 'missing_bundle_patch' }
  }
  const runtime = expected.runtimeVersion ?? safeGetDshRuntimeVersion()
  if (runtime) {
    try {
      const issue = evaluatePluginCompatibility(pkg, undefined, runtime)
      if (issue !== undefined) return { ok: false, errorCode: 'dsh_incompatible' }
    } catch {
      return { ok: false, errorCode: 'dsh_compat_invalid' }
    }
  }
  return { ok: true, manifest: pkg }
}

function safeGetDshRuntimeVersion(): string | undefined {
  try {
    return getDshRuntimeVersion()
  } catch {
    return undefined
  }
}

export function readBundledTokensAnywhereVersion(installAnchor: string): string | undefined {
  try {
    const req = createRequire(installAnchor)
    const pkgPath = req.resolve(`${MANAGED_TOKENS_ANYWHERE_PACKAGE}/package.json`)
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : undefined
  } catch {
    return undefined
  }
}

export function readManagedTokensAnywhereOverride(profileDir: string): ManagedTokensAnywhereOverrideMeta | undefined {
  try {
    const raw = readPrivateFile(join(profileDir, 'package.json'))
    if (!raw) return undefined
    const manifest = JSON.parse(raw) as {
      dependencies?: Record<string, unknown>
      dsh?: Record<string, unknown>
    }
    if (!isRecord(manifest.dependencies) || !Object.hasOwn(manifest.dependencies, MANAGED_TOKENS_ANYWHERE_PACKAGE)) {
      return undefined
    }
    const meta = isRecord(manifest.dsh) ? manifest.dsh[MANAGED_TOKENS_ANYWHERE_MANIFEST_KEY] : undefined
    if (!isRecord(meta)) return undefined
    if (
      typeof meta.version !== 'string'
      || typeof meta.sha256 !== 'string'
      || typeof meta.releaseId !== 'string'
      || typeof meta.forceVersion !== 'boolean'
    ) return undefined
    return {
      version: meta.version,
      sha256: meta.sha256,
      releaseId: meta.releaseId,
      forceVersion: meta.forceVersion,
    }
  } catch {
    return undefined
  }
}

export function readActiveTokensAnywhereVersion(profileDir: string, installAnchor: string): string | undefined {
  const override = readManagedTokensAnywhereOverride(profileDir)
  if (override) {
    try {
      const overridePkgPath = join(profileDir, 'node_modules', ...MANAGED_TOKENS_ANYWHERE_PACKAGE.split('/'), 'package.json')
      const parsed = JSON.parse(readFileSync(overridePkgPath, 'utf8')) as { version?: unknown }
      if (typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim()
    } catch {
      // Fall back to bundled version below.
    }
  }
  return readBundledTokensAnywhereVersion(installAnchor)
}

function defaultState(): PersistedPluginUpdateState {
  return {
    version: 1,
    blockedSha256s: [],
    pendingTelemetry: [],
  }
}

function readUpdateState(home: string): PersistedPluginUpdateState {
  try {
    const raw = readPrivateFile(pluginUpdateStatePath(home))
    if (!raw) return defaultState()
    const parsed = JSON.parse(raw) as Partial<PersistedPluginUpdateState>
    if (parsed.version !== 1) return defaultState()
    return {
      version: 1,
      ...(parsed.activeOverride && isRecord(parsed.activeOverride) ? { activeOverride: parsed.activeOverride } : {}),
      ...(parsed.lastKnownGood && isRecord(parsed.lastKnownGood) ? { lastKnownGood: parsed.lastKnownGood } : {}),
      blockedSha256s: Array.isArray(parsed.blockedSha256s)
        ? parsed.blockedSha256s.filter((s): s is string => typeof s === 'string' && SHA256_HEX_RE.test(s)).slice(-MAX_BLOCKED_SHAS)
        : [],
      pendingTelemetry: Array.isArray(parsed.pendingTelemetry)
        ? parsed.pendingTelemetry.filter(isRecord).slice(-MAX_PENDING_TELEMETRY) as unknown as QueuedPluginUpdateTelemetry[]
        : [],
    }
  } catch {
    return defaultState()
  }
}

function writeUpdateState(home: string, state: PersistedPluginUpdateState): void {
  privateDirectory(pluginUpdateRoot(home))
  atomicJson(pluginUpdateStatePath(home), state)
}

function readPendingUpdate(home: string): PendingPluginUpdateRecord | undefined {
  try {
    const raw = readPrivateFile(pluginUpdatePendingPath(home))
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as Partial<PendingPluginUpdateRecord>
    if (
      parsed.version !== 1
      || parsed.packageName !== MANAGED_TOKENS_ANYWHERE_PACKAGE
      || typeof parsed.releaseId !== 'string'
      || typeof parsed.targetVersion !== 'string'
      || typeof parsed.sha256 !== 'string'
      || (parsed.action !== 'install' && parsed.action !== 'rollback-bundled')
      || typeof parsed.forceVersion !== 'boolean'
    ) return undefined
    return parsed as PendingPluginUpdateRecord
  } catch {
    return undefined
  }
}

function writePendingUpdate(home: string, pending: PendingPluginUpdateRecord): void {
  privateDirectory(pluginUpdateRoot(home))
  atomicJson(pluginUpdatePendingPath(home), pending)
}

function clearPendingUpdate(home: string): void {
  try {
    rmSync(pluginUpdatePendingPath(home), { force: true })
  } catch {
    // Best-effort cleanup.
  }
}

function appendBlockedSha(list: readonly string[], sha: string): readonly string[] {
  const normalized = sha.toLowerCase()
  const filtered = list.filter(item => item !== normalized)
  filtered.push(normalized)
  return filtered.slice(-MAX_BLOCKED_SHAS)
}

function appendQueuedTelemetry(
  list: readonly QueuedPluginUpdateTelemetry[],
  entry: QueuedPluginUpdateTelemetry,
): readonly QueuedPluginUpdateTelemetry[] {
  return [...list, entry].slice(-MAX_PENDING_TELEMETRY)
}

function toTelemetryEventInput(entry: QueuedPluginUpdateTelemetry): CloudTelemetryEventInput {
  return {
    eventName: 'dsh_plugin_update_result',
    props: {
      pluginId: MANAGED_TOKENS_ANYWHERE_PLUGIN_ID,
      stage: entry.stage,
      status: entry.status,
      ...(entry.releaseId ? { releaseId: entry.releaseId } : {}),
      ...(entry.fromVersion ? { fromVersion: entry.fromVersion } : {}),
      ...(entry.toVersion ? { toVersion: entry.toVersion } : {}),
      ...(entry.forceVersion !== undefined ? { forceVersion: entry.forceVersion } : {}),
      ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
    },
  }
}

function writeProfileManagedMarker(
  profileDir: string,
  marker: ManagedTokensAnywhereOverrideMeta | undefined,
): void {
  const manifestPath = join(profileDir, 'package.json')
  const raw = readPrivateFile(manifestPath)
  if (!raw) return
  const parsed = JSON.parse(raw) as Record<string, unknown>
  const dsh = isRecord(parsed.dsh) ? { ...parsed.dsh } : {}
  if (marker === undefined) {
    if (!Object.hasOwn(dsh, MANAGED_TOKENS_ANYWHERE_MANIFEST_KEY)) return
    delete dsh[MANAGED_TOKENS_ANYWHERE_MANIFEST_KEY]
  } else {
    dsh[MANAGED_TOKENS_ANYWHERE_MANIFEST_KEY] = marker
  }
  atomicJson(manifestPath, { ...parsed, dsh })
}

function profileHasTokensAnywhereDependency(profileDir: string): boolean {
  try {
    const raw = readPrivateFile(join(profileDir, 'package.json'))
    if (!raw) return false
    const parsed = JSON.parse(raw) as { dependencies?: unknown }
    return isRecord(parsed.dependencies) && Object.hasOwn(parsed.dependencies, MANAGED_TOKENS_ANYWHERE_PACKAGE)
  } catch {
    return false
  }
}

function runOfflinePnpm(
  profileDir: string,
  pnpm: ProfilePnpmInvocation,
  subcommandArgs: readonly string[],
): void {
  const run = spawnSync(
    pnpm.command,
    [
      ...pnpm.args,
      '--config.offline=true',
      '--config.auto-install-peers=false',
      '--config.ignore-scripts=true',
      ...subcommandArgs,
    ],
    {
      cwd: profileDir,
      env: { ...process.env, ...pnpm.env },
      encoding: 'utf8',
      timeout: PNPM_TIMEOUT_MS,
      windowsHide: true,
    },
  )
  if (run.error !== undefined) throw run.error
  if (run.status !== 0) {
    throw new Error(
      `pnpm ${subcommandArgs[0] ?? ''} exited with ${String(run.status)}: ${`${run.stdout}${run.stderr}`.trim().slice(-1_200)}`,
    )
  }
}

function removeProfileOverride(profileDir: string, pnpm: ProfilePnpmInvocation): void {
  if (profileHasTokensAnywhereDependency(profileDir)) {
    runOfflinePnpm(profileDir, pnpm, ['remove', MANAGED_TOKENS_ANYWHERE_PACKAGE])
  }
  writeProfileManagedMarker(profileDir, undefined)
}

function installProfileOverride(
  profileDir: string,
  pnpm: ProfilePnpmInvocation,
  tarballPath: string,
  marker: ManagedTokensAnywhereOverrideMeta,
): void {
  runOfflinePnpm(profileDir, pnpm, ['add', '--save-exact', tarballPath])
  writeProfileManagedMarker(profileDir, marker)
}

function pruneUnusedTarballs(home: string, state: PersistedPluginUpdateState, pending?: PendingPluginUpdateRecord): void {
  const dir = pluginUpdateTarballsDir(home)
  if (!existsSync(dir)) return
  const keep = new Set<string>()
  if (state.activeOverride?.tarballPath) keep.add(state.activeOverride.tarballPath)
  if (state.lastKnownGood?.tarballPath) keep.add(state.lastKnownGood.tarballPath)
  if (pending?.tarballPath) keep.add(pending.tarballPath)
  try {
    for (const entry of readdirSync(dir)) {
      const fullPath = join(dir, entry)
      if (!keep.has(fullPath)) {
        try { rmSync(fullPath, { force: true }) } catch { /* best-effort */ }
      }
    }
  } catch {
    // Ignore cleanup errors.
  }
}

/**
 * Run before the Host process spawns on a normal (non-Safe-Mode) launch:
 * 1. Self-heals an unconfirmed previous plugin override by rolling back to `lastKnownGood`
 *    or the immutable bundled copy and blocking the faulty SHA-256.
 * 2. Lets a newer bundled Desktop release supersede an older non-forced override.
 * 3. Applies any SHA-256-verified staged update (`pending.json`) offline via bundled pnpm.
 *
 * Never throws: any error is logged so Desktop startup is never blocked.
 */
export function prepareTokensAnywhereOnStartup(options: StartupPluginUpdateOptions): StartupPluginUpdateOutcome {
  const { home, profileName, installAnchor, pnpm, log } = options
  const nowIso = new Date((options.now ?? (() => Date.now()))()).toISOString()
  const profileDir = join(home, 'profiles', profileName)
  const runtimeVersion = options.runtimeVersion ?? safeGetDshRuntimeVersion()
  const bundledVersion = readBundledTokensAnywhereVersion(installAnchor)
  let state = readUpdateState(home)
  let outcome: StartupPluginUpdateOutcome = { action: 'none' }

  // Step A: Crash / failed-load self-healing when the previous boot never confirmed healthy load.
  if (
    state.activeOverride
    && state.activeOverride.profileName === profileName
    && !state.activeOverride.bootConfirmed
    && state.activeOverride.bootAttempts >= 1
  ) {
    const failed = state.activeOverride
    const blockedSha256s = appendBlockedSha(state.blockedSha256s, failed.sha256)
    let restoredVersion = bundledVersion ?? 'bundled'
    let nextActive: ActivePluginOverrideState | undefined
    let rolledBack = false

    const lkg = state.lastKnownGood
    if (lkg && existsSync(lkg.tarballPath) && !blockedSha256s.includes(lkg.sha256)) {
      try {
        const bytes = readFileSync(lkg.tarballPath)
        const check = validatePluginTarballBytes(bytes, {
          sha256: lkg.sha256,
          version: lkg.version,
          runtimeVersion,
        })
        if (check.ok) {
          installProfileOverride(profileDir, pnpm, lkg.tarballPath, {
            version: lkg.version,
            sha256: lkg.sha256,
            releaseId: lkg.releaseId,
            forceVersion: false,
          })
          restoredVersion = lkg.version
          nextActive = {
            releaseId: lkg.releaseId,
            version: lkg.version,
            sha256: lkg.sha256,
            tarballPath: lkg.tarballPath,
            forceVersion: false,
            profileName,
            appliedAt: nowIso,
            bootConfirmed: true,
            bootAttempts: 0,
          }
          rolledBack = true
        }
      } catch (error) {
        log?.(`Tokens Anywhere rollback to last-known-good failed, falling back to bundled copy: ${String(error)}`)
      }
    }

    if (!rolledBack) {
      try {
        removeProfileOverride(profileDir, pnpm)
        rolledBack = true
      } catch (error) {
        log?.(`Tokens Anywhere rollback to bundled copy failed: ${String(error)}`)
      }
    }

    state = {
      version: 1,
      ...(nextActive ? { activeOverride: nextActive } : {}),
      ...(state.lastKnownGood ? { lastKnownGood: state.lastKnownGood } : {}),
      blockedSha256s,
      pendingTelemetry: appendQueuedTelemetry(state.pendingTelemetry, {
        stage: 'rolled_back',
        status: 'rolled_back',
        releaseId: failed.releaseId,
        fromVersion: failed.version,
        toVersion: restoredVersion,
        errorCode: 'startup_unconfirmed',
      }),
    }
    writeUpdateState(home, state)
    log?.(`Tokens Anywhere auto-rolled back unconfirmed v${failed.version} -> v${restoredVersion}`)
    outcome = { action: 'rolled_back', fromVersion: failed.version, toVersion: restoredVersion, errorCode: 'startup_unconfirmed' }
  }

  // Step B: If a Desktop app upgrade brought an even newer bundled copy, drop older non-forced override.
  if (
    state.activeOverride
    && state.activeOverride.profileName === profileName
    && state.activeOverride.bootConfirmed
    && !state.activeOverride.forceVersion
    && bundledVersion !== undefined
    && compareSemver(bundledVersion, state.activeOverride.version) === 1
  ) {
    const old = state.activeOverride
    try {
      removeProfileOverride(profileDir, pnpm)
      state = {
        version: 1,
        ...(state.lastKnownGood ? { lastKnownGood: state.lastKnownGood } : {}),
        blockedSha256s: state.blockedSha256s,
        pendingTelemetry: appendQueuedTelemetry(state.pendingTelemetry, {
          stage: 'superseded',
          status: 'succeeded',
          releaseId: old.releaseId,
          fromVersion: old.version,
          toVersion: bundledVersion,
        }),
      }
      writeUpdateState(home, state)
      log?.(`Tokens Anywhere override v${old.version} superseded by bundled v${bundledVersion}`)
      outcome = { action: 'superseded', fromVersion: old.version, toVersion: bundledVersion }
    } catch (error) {
      log?.(`Tokens Anywhere bundled supersede cleanup failed: ${String(error)}`)
    }
  }

  // Step C: Apply staged `pending.json` (only if we did not just recover from a broken override).
  const pending = readPendingUpdate(home)
  if (pending && outcome.action !== 'rolled_back') {
    const previousVersion = readActiveTokensAnywhereVersion(profileDir, installAnchor) ?? bundledVersion ?? 'unknown'
    if (pending.action === 'rollback-bundled') {
      try {
        removeProfileOverride(profileDir, pnpm)
        clearPendingUpdate(home)
        state = {
          version: 1,
          ...(state.lastKnownGood ? { lastKnownGood: state.lastKnownGood } : {}),
          blockedSha256s: state.blockedSha256s,
          pendingTelemetry: appendQueuedTelemetry(state.pendingTelemetry, {
            stage: 'applied',
            status: 'succeeded',
            releaseId: pending.releaseId,
            fromVersion: previousVersion,
            toVersion: bundledVersion ?? pending.targetVersion,
            forceVersion: true,
          }),
        }
        writeUpdateState(home, state)
        log?.(`Tokens Anywhere rolled back to bundled v${bundledVersion ?? pending.targetVersion}`)
        outcome = { action: 'rollback_bundled', fromVersion: previousVersion, toVersion: bundledVersion ?? pending.targetVersion }
      } catch (error) {
        clearPendingUpdate(home)
        log?.(`Tokens Anywhere bundled rollback apply failed: ${String(error)}`)
        outcome = { action: 'failed', fromVersion: previousVersion, toVersion: pending.targetVersion, errorCode: 'rollback_bundled_failed' }
      }
    } else if (state.blockedSha256s.includes(pending.sha256.toLowerCase())) {
      clearPendingUpdate(home)
      log?.(`Tokens Anywhere skipped blocked staged release v${pending.targetVersion}`)
    } else if (!pending.forceVersion && bundledVersion !== undefined && (compareSemver(pending.targetVersion, bundledVersion) ?? 0) <= 0) {
      clearPendingUpdate(home)
      log?.(`Tokens Anywhere discarded staged v${pending.targetVersion} (bundled v${bundledVersion} is newer or equal)`)
    } else if (!pending.tarballPath || !existsSync(pending.tarballPath)) {
      clearPendingUpdate(home)
      log?.(`Tokens Anywhere staged tarball missing for v${pending.targetVersion}`)
    } else {
      try {
        const bytes = readFileSync(pending.tarballPath)
        const validation = validatePluginTarballBytes(bytes, {
          sha256: pending.sha256,
          version: pending.targetVersion,
          runtimeVersion,
        })
        if (!validation.ok) {
          clearPendingUpdate(home)
          state = {
            ...state,
            pendingTelemetry: appendQueuedTelemetry(state.pendingTelemetry, {
              stage: 'applied',
              status: 'failed',
              releaseId: pending.releaseId,
              fromVersion: previousVersion,
              toVersion: pending.targetVersion,
              forceVersion: pending.forceVersion,
              errorCode: validation.errorCode ?? 'validation_failed',
            }),
          }
          writeUpdateState(home, state)
          log?.(`Tokens Anywhere rejected staged v${pending.targetVersion}: ${validation.errorCode ?? 'validation_failed'}`)
          outcome = { action: 'failed', fromVersion: previousVersion, toVersion: pending.targetVersion, errorCode: validation.errorCode }
        } else {
          const nextLkg: LastKnownGoodPluginState | undefined = (
            state.activeOverride
            && state.activeOverride.bootConfirmed
            && state.activeOverride.sha256 !== pending.sha256
            && existsSync(state.activeOverride.tarballPath)
          )
            ? {
                releaseId: state.activeOverride.releaseId,
                version: state.activeOverride.version,
                sha256: state.activeOverride.sha256,
                tarballPath: state.activeOverride.tarballPath,
              }
            : state.lastKnownGood

          installProfileOverride(profileDir, pnpm, pending.tarballPath, {
            version: pending.targetVersion,
            sha256: pending.sha256,
            releaseId: pending.releaseId,
            forceVersion: pending.forceVersion,
          })
          clearPendingUpdate(home)
          state = {
            version: 1,
            activeOverride: {
              releaseId: pending.releaseId,
              version: pending.targetVersion,
              previousVersion,
              sha256: pending.sha256,
              tarballPath: pending.tarballPath,
              forceVersion: pending.forceVersion,
              profileName,
              appliedAt: nowIso,
              bootConfirmed: false,
              bootAttempts: 1,
            },
            ...(nextLkg ? { lastKnownGood: nextLkg } : {}),
            blockedSha256s: state.blockedSha256s,
            pendingTelemetry: state.pendingTelemetry,
          }
          writeUpdateState(home, state)
          log?.(`Tokens Anywhere applied staged v${pending.targetVersion} (awaiting Host ready confirmation)`)
          outcome = { action: 'applied', fromVersion: previousVersion, toVersion: pending.targetVersion }
        }
      } catch (error) {
        clearPendingUpdate(home)
        state = {
          ...state,
          pendingTelemetry: appendQueuedTelemetry(state.pendingTelemetry, {
            stage: 'applied',
            status: 'failed',
            releaseId: pending.releaseId,
            fromVersion: previousVersion,
            toVersion: pending.targetVersion,
            forceVersion: pending.forceVersion,
            errorCode: 'pnpm_apply_failed',
          }),
        }
        writeUpdateState(home, state)
        log?.(`Tokens Anywhere offline apply failed for v${pending.targetVersion}: ${String(error)}`)
        outcome = { action: 'failed', fromVersion: previousVersion, toVersion: pending.targetVersion, errorCode: 'pnpm_apply_failed' }
      }
    }
  }

  pruneUnusedTarballs(home, state, readPendingUpdate(home))
  return outcome
}

/**
 * Called from the Host once `application` settles AND `@agents-anywhere/dsh-tokens-anywhere`
 * loaded cleanly (not skipped and not failed in the Loader inventory).
 */
export function confirmTokensAnywhereBoot(options: { readonly home: string; readonly profileName: string }): boolean {
  try {
    const state = readUpdateState(options.home)
    const active = state.activeOverride
    if (!active || active.profileName !== options.profileName || active.bootConfirmed) return false
    const confirmed: PersistedPluginUpdateState = {
      ...state,
      activeOverride: {
        ...active,
        bootConfirmed: true,
      },
      pendingTelemetry: appendQueuedTelemetry(state.pendingTelemetry, {
        stage: 'applied',
        status: 'succeeded',
        releaseId: active.releaseId,
        fromVersion: active.previousVersion,
        toVersion: active.version,
        forceVersion: active.forceVersion,
      }),
    }
    writeUpdateState(options.home, confirmed)
    return true
  } catch {
    return false
  }
}

/** Drain queued startup/rollback telemetry outcomes so main-process `CloudTelemetryClient` can send them. */
export function drainPluginUpdateTelemetry(home: string): CloudTelemetryEventInput[] {
  try {
    const state = readUpdateState(home)
    if (state.pendingTelemetry.length === 0) return []
    const events = state.pendingTelemetry.map(toTelemetryEventInput)
    writeUpdateState(home, { ...state, pendingTelemetry: [] })
    return events
  } catch {
    return []
  }
}

function parseManifestItem(raw: unknown, allowLoopback: boolean): PluginManifestItem | undefined {
  if (!isRecord(raw)) return undefined
  if (
    typeof raw.releaseId !== 'string'
    || raw.packageName !== MANAGED_TOKENS_ANYWHERE_PACKAGE
    || typeof raw.version !== 'string'
    || typeof raw.tarballUrl !== 'string'
    || typeof raw.sha256 !== 'string'
  ) return undefined
  const version = raw.version.trim()
  const sha256 = raw.sha256.trim().toLowerCase()
  const tarballUrl = raw.tarballUrl.trim()
  if (!parseSemver(version) || !SHA256_HEX_RE.test(sha256)) return undefined
  if (!isAllowedPluginTarballUrl(tarballUrl, allowLoopback)) return undefined
  const sizeBytes = typeof raw.sizeBytes === 'number' && Number.isFinite(raw.sizeBytes) ? raw.sizeBytes : undefined
  if (sizeBytes !== undefined && (sizeBytes <= 0 || sizeBytes > MAX_PLUGIN_TARBALL_BYTES)) return undefined
  return {
    releaseId: raw.releaseId.trim(),
    packageName: MANAGED_TOKENS_ANYWHERE_PACKAGE,
    version,
    tarballUrl,
    sha256,
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
    forceVersion: raw.forceVersion === true,
    minDesktopVersion: typeof raw.minDesktopVersion === 'string' ? raw.minDesktopVersion : null,
    minDshVersion: typeof raw.minDshVersion === 'string' ? raw.minDshVersion : null,
    maxDshVersion: typeof raw.maxDshVersion === 'string' ? raw.maxDshVersion : null,
  }
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error('Response exceeded maximum allowed byte size')
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error('Response stream exceeded maximum allowed byte size')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

export class PluginUpdateService {
  readonly baseUrl: string
  private readonly request: CloudFetch
  private readonly artifactRequest?: UpdateArtifactRequest
  private readonly now: () => number
  private readonly locked: boolean
  private readonly allowLoopback: boolean
  private enabled: boolean
  private started = false
  private disposed = false
  private pollIntervalSeconds = DEFAULT_POLL_INTERVAL_SECONDS
  private timer?: ReturnType<typeof setTimeout>
  private inFlight?: Promise<void>
  private activeAbort?: AbortController

  constructor(private readonly options: PluginUpdateServiceOptions) {
    this.locked = options.locked === true
    this.enabled = !this.locked && options.initialEnabled
    this.allowLoopback = !options.packaged
    this.baseUrl = (options.baseUrl ?? resolveCloudApiBaseUrl(options.packaged)).replace(/\/+$/u, '')
    this.request = options.request ?? ((url, init) => fetch(url, init))
    this.artifactRequest = options.artifactRequest
    this.now = options.now ?? (() => Date.now())
  }

  start(): void {
    if (this.disposed || this.started) return
    this.started = true
    this.flushPendingTelemetry()
    if (this.enabled) {
      this.scheduleNext(this.options.initialDelayMs ?? INITIAL_CHECK_DELAY_MS)
    }
  }

  setEnabled(nextEnabled: boolean): void {
    const effective = !this.locked && nextEnabled
    this.enabled = effective
    if (!effective) {
      this.clearTimer()
      this.activeAbort?.abort()
      this.activeAbort = undefined
      return
    }
    this.flushPendingTelemetry()
    if (this.started && !this.disposed && this.timer === undefined) {
      this.scheduleNext(this.options.initialDelayMs ?? INITIAL_CHECK_DELAY_MS)
    }
  }

  flushPendingTelemetry(): void {
    if (!this.enabled || !this.options.onTelemetry) return
    const events = drainPluginUpdateTelemetry(this.options.home)
    for (const event of events) {
      this.options.onTelemetry(event)
    }
  }

  async checkNow(): Promise<void> {
    if (this.disposed || !this.enabled) return
    if (this.inFlight) return this.inFlight
    const run = this.performCheck().finally(() => {
      if (this.inFlight === run) this.inFlight = undefined
      if (this.started && this.enabled && !this.disposed) {
        this.scheduleNext(this.pollIntervalSeconds * 1000)
      }
    })
    this.inFlight = run
    return run
  }

  dispose(): void {
    this.disposed = true
    this.enabled = false
    this.clearTimer()
    this.activeAbort?.abort()
    this.activeAbort = undefined
  }

  private scheduleNext(delayMs: number): void {
    this.clearTimer()
    if (this.disposed || !this.enabled) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.checkNow()
    }, Math.max(100, delayMs))
    this.timer.unref?.()
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private emitTelemetry(entry: QueuedPluginUpdateTelemetry): void {
    this.options.onTelemetry?.(toTelemetryEventInput(entry))
  }

  private async performCheck(): Promise<void> {
    const controller = new AbortController()
    this.activeAbort = controller
    const manifestTimer = setTimeout(() => { controller.abort() }, MANIFEST_TIMEOUT_MS)
    manifestTimer.unref?.()

    try {
      const profileDir = join(this.options.home, 'profiles', this.options.profileName())
      const currentVersion = readActiveTokensAnywhereVersion(profileDir, this.options.installAnchor)
      const bundledVersion = readBundledTokensAnywhereVersion(this.options.installAnchor)
      const runtimeVersion = this.options.dshVersion ?? safeGetDshRuntimeVersion()
      const installationId = await getOrCreateDesktopInstallationId(this.options.userData)
      if (!this.enabled || this.disposed) return

      const query = new URLSearchParams()
      if (runtimeVersion) query.set('dsh_version', runtimeVersion)
      if (this.options.platform) query.set('platform', this.options.platform)
      if (currentVersion) query.set('current_version', currentVersion)

      const response = await this.request(`${this.baseUrl}/plugins/manifest?${query.toString()}`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-DSH-Desktop-Installation-Id': installationId,
          'X-DSH-Desktop-Version': this.options.version,
          'X-DSH-Desktop-Channel': this.options.channel,
        },
        signal: controller.signal,
      })
      clearTimeout(manifestTimer)
      if (!response.ok) return

      const rawBytes = await readBoundedBytes(response, MAX_MANIFEST_BYTES)
      const parsed = JSON.parse(rawBytes.toString('utf8')) as {
        schemaVersion?: unknown
        pollIntervalSeconds?: unknown
        plugins?: unknown
      }
      if (parsed.schemaVersion !== 1 || !isRecord(parsed.plugins)) return

      if (typeof parsed.pollIntervalSeconds === 'number' && Number.isFinite(parsed.pollIntervalSeconds)) {
        this.pollIntervalSeconds = Math.max(
          MIN_POLL_INTERVAL_SECONDS,
          Math.min(MAX_POLL_INTERVAL_SECONDS, Math.round(parsed.pollIntervalSeconds)),
        )
      }

      const rawItem = parsed.plugins[MANAGED_TOKENS_ANYWHERE_PACKAGE]
      if (rawItem === undefined || rawItem === null) {
        // Cloud paused or kill-switched the release: immediately revoke any unapplied pending stage.
        if (readPendingUpdate(this.options.home) !== undefined) {
          clearPendingUpdate(this.options.home)
          this.options.log?.('Tokens Anywhere cleared staged update after cloud manifest withdrawal')
        }
        return
      }

      const item = parseManifestItem(rawItem, this.allowLoopback)
      if (!item) return

      const state = readUpdateState(this.options.home)
      if (state.blockedSha256s.includes(item.sha256)) {
        return
      }

      const needsUpdate = item.forceVersion
        ? (item.version !== currentVersion || (state.activeOverride !== undefined && state.activeOverride.sha256 !== item.sha256))
        : (currentVersion === undefined || compareSemver(item.version, currentVersion) === 1)

      if (!needsUpdate) {
        const existingPending = readPendingUpdate(this.options.home)
        if (existingPending && existingPending.sha256 !== item.sha256) {
          clearPendingUpdate(this.options.home)
        }
        return
      }

      const existingPending = readPendingUpdate(this.options.home)
      if (
        existingPending
        && existingPending.sha256 === item.sha256
        && existingPending.targetVersion === item.version
      ) {
        if (existingPending.action === 'rollback-bundled') return
        if (existingPending.tarballPath && existsSync(existingPending.tarballPath)) {
          const existingBytes = readFileSync(existingPending.tarballPath)
          if (sha256Hex(existingBytes) === item.sha256) return
        }
      }

      // Fast path: forced rollback back to the exact immutable bundled version.
      if (item.forceVersion && bundledVersion !== undefined && item.version === bundledVersion) {
        writePendingUpdate(this.options.home, {
          version: 1,
          releaseId: item.releaseId,
          packageName: MANAGED_TOKENS_ANYWHERE_PACKAGE,
          targetVersion: item.version,
          sha256: item.sha256,
          action: 'rollback-bundled',
          forceVersion: true,
          stagedAt: new Date(this.now()).toISOString(),
        })
        this.emitTelemetry({
          stage: 'staged',
          status: 'succeeded',
          releaseId: item.releaseId,
          fromVersion: currentVersion,
          toVersion: item.version,
          forceVersion: true,
        })
        this.options.log?.(`Tokens Anywhere staged rollback to bundled v${item.version} for next launch`)
        return
      }

      await this.downloadAndStage(item, currentVersion, runtimeVersion, controller.signal)
    } catch (error) {
      if (!controller.signal.aborted) {
        this.options.log?.(`Tokens Anywhere background update check skipped: ${error instanceof Error ? error.message : String(error)}`)
      }
    } finally {
      clearTimeout(manifestTimer)
      if (this.activeAbort === controller) this.activeAbort = undefined
    }
  }

  private async downloadAndStage(
    item: PluginManifestItem,
    currentVersion: string | undefined,
    runtimeVersion: string | undefined,
    parentSignal: AbortSignal,
  ): Promise<void> {
    const dlController = new AbortController()
    const onParentAbort = (): void => { dlController.abort() }
    if (parentSignal.aborted) return
    parentSignal.addEventListener('abort', onParentAbort, { once: true })
    const timer = setTimeout(() => { dlController.abort() }, DOWNLOAD_TIMEOUT_MS)
    timer.unref?.()

    try {
      let response: Response
      let finalUrl = item.tarballUrl
      if (this.artifactRequest) {
        const result = await this.artifactRequest(item.tarballUrl, {
          headers: { Accept: 'application/octet-stream' },
          signal: dlController.signal,
        })
        response = result.response
        finalUrl = result.finalUrl
      } else {
        response = await this.request(item.tarballUrl, {
          method: 'GET',
          headers: { Accept: 'application/octet-stream' },
          signal: dlController.signal,
        })
        if (response.url) finalUrl = response.url
      }
      if (!this.enabled || this.disposed) return
      if (!isAllowedPluginTarballUrl(finalUrl, this.allowLoopback)) {
        this.emitTelemetry({
          stage: 'staged',
          status: 'failed',
          releaseId: item.releaseId,
          fromVersion: currentVersion,
          toVersion: item.version,
          forceVersion: item.forceVersion,
          errorCode: 'redirect_host_denied',
        })
        return
      }
      if (!response.ok) {
        this.emitTelemetry({
          stage: 'staged',
          status: 'failed',
          releaseId: item.releaseId,
          fromVersion: currentVersion,
          toVersion: item.version,
          forceVersion: item.forceVersion,
          errorCode: `http_${String(response.status)}`,
        })
        return
      }

      const bytes = await readBoundedBytes(response, MAX_PLUGIN_TARBALL_BYTES)
      if (!this.enabled || this.disposed) return

      const validation = validatePluginTarballBytes(bytes, {
        sha256: item.sha256,
        version: item.version,
        runtimeVersion,
      })
      if (!validation.ok) {
        this.emitTelemetry({
          stage: 'staged',
          status: 'failed',
          releaseId: item.releaseId,
          fromVersion: currentVersion,
          toVersion: item.version,
          forceVersion: item.forceVersion,
          errorCode: validation.errorCode ?? 'validation_failed',
        })
        this.options.log?.(`Tokens Anywhere rejected downloaded v${item.version}: ${validation.errorCode ?? 'validation_failed'}`)
        return
      }

      const tarballsDir = pluginUpdateTarballsDir(this.options.home)
      privateDirectory(tarballsDir)
      const finalPath = join(tarballsDir, `${item.sha256}.tgz`)
      const tempPath = `${finalPath}.${String(process.pid)}.${String(this.now())}.tmp`
      writeFileSync(tempPath, bytes, { mode: 0o600 })
      try {
        renameSync(tempPath, finalPath)
      } catch (error) {
        rmSync(tempPath, { force: true })
        throw error
      }

      writePendingUpdate(this.options.home, {
        version: 1,
        releaseId: item.releaseId,
        packageName: MANAGED_TOKENS_ANYWHERE_PACKAGE,
        targetVersion: item.version,
        sha256: item.sha256,
        tarballPath: finalPath,
        action: 'install',
        forceVersion: item.forceVersion,
        stagedAt: new Date(this.now()).toISOString(),
      })
      this.emitTelemetry({
        stage: 'staged',
        status: 'succeeded',
        releaseId: item.releaseId,
        fromVersion: currentVersion,
        toVersion: item.version,
        forceVersion: item.forceVersion,
      })
      this.options.log?.(`Tokens Anywhere silently staged v${item.version} for next launch`)
    } finally {
      clearTimeout(timer)
      parentSignal.removeEventListener('abort', onParentAbort)
    }
  }
}

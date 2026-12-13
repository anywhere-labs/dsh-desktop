/** Next-owned profile state. Recovery works without importing any user plugin. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDshRuntimeVersion, initProfile, loadOverlayPatches, loadProfileDirectory, readProfilePatches, sanitizeProfile, type Profile, type ProfileContext, type ProfilePnpmInvocation } from '@deepseek-ai/dsh-app-boot'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { atomicJson, atomicText, readPrivateFile, removePrivateFileBom } from './private-files.ts'
import { NextRecovery } from './recovery.ts'
import { DEFAULT_PROFILE } from './desktop-contract.ts'
import { computerUsePatch } from './profile-computer-use.ts'
import { pluginMarketPatch } from './profile-plugin-market.ts'
import { RETIRED_SCHEDULE_BUNDLE, retiredSchedulePatch } from './profile-schedule.ts'
import { removeLinkProjectionsSafely } from '../../dsh-plugin-desktop/src/link-projections.ts'
import { insideArchive, unpackedPath } from './asar-archive-policy.ts'
import { PROFILE_VERSIONED_BUNDLES, PROFILE_TEMPLATES, RENAMED_PROFILE_BUNDLES, RETIRED_PROFILE_BUNDLES, profileOverlays } from './upstream-family.ts'
import { OFFICIAL_IM_BUNDLE } from './upstream-family-labels.ts'

export const NEXT_PACKAGE = fileURLToPath(new URL('../package.json', import.meta.url))
export const WEB_BUNDLES = [...PROFILE_TEMPLATES.web!.bundles]
const NEXT_BUNDLE_PATCH = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))
/** How long removing on-demand bundles of another DSH release may hold up a Host start; pnpm runs offline. */
const ON_DEMAND_REMOVAL_TIMEOUT_MS = 30_000
/** How long an `ETIMEDOUT` bundle cleanup backs off before retrying automatically when inputs stay identical. */
export const ON_DEMAND_REMOVAL_BACKOFF_MS = 24 * 60 * 60 * 1000
const CLEANUP_BACKOFF_FILE = 'desktop-next-cleanup-backoff.json'
export const AA_PACKAGE = '@agents-anywhere/dsh-bridge-next'
export const TOKENS_ANYWHERE_PACKAGE = '@agents-anywhere/dsh-tokens-anywhere'
export const AGENT_BRIDGE_PACKAGE = '@agents-anywhere/dsh-agent-bridge'
export const COMMUNITY_MARKET_PACKAGE = 'dsh-community-market'
export const DSH_MARKET_PACKAGE = 'dshmarket'
export const OFFICIAL_MARKET_PACKAGE = '@deepseek-ai/dsh-experimental-plugin-market-bundle'
/** Bundled optional packages that support user-initiated self-updates into a Profile (e.g. via Market). */
const SELF_UPDATABLE_BUNDLED_OPTIONAL = new Set<string>([DSH_MARKET_PACKAGE])

export interface OnDemandRemovalOptions {
  readonly timeoutMs?: number
  readonly now?: number
}

export interface OnDemandRemovalResult {
  readonly removed: string[]
  readonly staleRemoved: string[]
  readonly bundledRemoved: string[]
  readonly deferredByTimeout: string[]
}
/** Legacy shell shape, now projected from the standard Profile bundle selection. */
export interface Features { remoteControl: boolean; market: boolean; dshMarket?: boolean; officialMarket?: boolean }
export interface OnboardingChoices { features: Features; computerUse: boolean }
export const DEFAULT_FEATURES: Readonly<Features> = { remoteControl: false, market: false }

interface ProfileManifest {
  dsh: {
    desktopNextPlugins?: number
    /**
     * Scheduled Tasks migration step: 1 carried 0.1.7 Web-row choices onto the
     * rc.2 optional bundle, 2 retired that bundle once upstream removed it.
     */
    desktopNextScheduleBundle?: number
    /** One-time marker recording that Tokens Anywhere was enabled by default on desktop startup. */
    desktopNextTokensAnywhereDefault?: number
    /** One-time marker recording that Agent Bridge was enabled by default on desktop startup. */
    desktopNextAgentBridgeDefault?: number
    desktopNextOnboarding?: { version: number; outcome: 'completed' | 'skipped'; accountPending?: boolean }
    profile: { bundles: string[] }
  }
  [key: string]: unknown
}

function applyFeatures(manifest: ProfileManifest, features: Features): void {
  const optional = [AA_PACKAGE, COMMUNITY_MARKET_PACKAGE, DSH_MARKET_PACKAGE, OFFICIAL_MARKET_PACKAGE]
  manifest.dsh.profile.bundles = [...manifest.dsh.profile.bundles.filter(name => !optional.includes(name)),
    ...(features.market ? [COMMUNITY_MARKET_PACKAGE] : []), ...(features.dshMarket ? [DSH_MARKET_PACKAGE] : []),
    ...(features.officialMarket ? [OFFICIAL_MARKET_PACKAGE] : []), ...(features.remoteControl ? [AA_PACKAGE] : [])]
  manifest.dsh.desktopNextPlugins = 1
}

export function profileName(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(value)
    || /^(?:node_modules|con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(value)) {
    throw new Error('Profile 名称需为 1–64 个英文字母、数字、下划线或连字符，且不能是系统保留名称。')
  }
  return value
}

export function parseFeatures(value: unknown): Features {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid Next features')
  const features = value as Record<string, unknown>
  if (typeof features.remoteControl !== 'boolean' || typeof features.market !== 'boolean'
    || (features.dshMarket !== undefined && typeof features.dshMarket !== 'boolean')
    || (features.officialMarket !== undefined && typeof features.officialMarket !== 'boolean')
    || Object.keys(features).some(key => !['remoteControl', 'market', 'dshMarket', 'officialMarket'].includes(key))) throw new Error('Invalid Next features')
  return {
    remoteControl: features.remoteControl,
    market: features.market,
    ...(features.dshMarket ? { dshMarket: true } : {}),
    ...(features.officialMarket ? { officialMarket: true } : {}),
  }
}

export class NextProfiles {
  constructor(readonly home: string) {
    if (!isAbsolute(home)) throw new Error('Next home must be absolute')
  }
  directory(name: string): string {
    const root = join(this.home, 'profiles')
    const dir = join(root, profileName(name))
    for (const path of [this.home, root, dir]) {
      if (existsSync(path) && (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink())) {
        throw new Error(`Next profile path must be a real directory: ${path}`)
      }
    }
    return dir
  }
  get active(): string {
    const file = join(this.home, 'desktop-next.json')
    const text = readPrivateFile(file)
    if (text === undefined) return DEFAULT_PROFILE
    return profileName((JSON.parse(text) as { active?: unknown }).active)
  }
  select(name: string): void {
    if (!this.selectable(name)) throw new Error('Profile is unavailable for Desktop Next')
    atomicJson(join(this.home, 'desktop-next.json'), { version: 1, active: name })
  }
  /** Read configuration only; never load plugins just to render the native selector. */
  selectable(name: string): boolean {
    try {
      const value = JSON.parse(readPrivateFile(join(this.directory(name), 'package.json')) ?? 'null') as { dsh?: { profile?: { bundles?: unknown } } } | null
      const bundles = value?.dsh?.profile?.bundles
      this.features(name)
      return Array.isArray(bundles) && bundles.every(item => typeof item === 'string')
        && PROFILE_TEMPLATES.web!.bundles.every(bundle => bundles.includes(bundle))
    } catch { return false }
  }
  list(): string[] {
    const root = join(this.home, 'profiles')
    if (!existsSync(root)) return []
    return readdirSync(root, { withFileTypes: true }).filter(entry => {
      if (!entry.isDirectory()) return false
      try { return existsSync(join(this.directory(entry.name), 'package.json')) } catch { return false }
    }).map(entry => entry.name).sort()
  }
  ensure(name: string): string {
    const dir = this.directory(name)
    const existing = existsSync(join(dir, 'package.json'))
    if (!existing) initProfile(dir, WEB_BUNDLES)
    if (existing) {
      removePrivateFileBom(join(dir, 'package.json'))
      const manifest = this.manifest(name)
      if (manifest.dsh.profile.bundles.includes('dsh-plugin-desktop-beta')) {
        // Retire the former Next-specific selection from the shared manifest.
        // Other launchers must not inherit this application's capability.
        new NextRecovery(this).backup(name, 'before-next-bundle-removal')
        this.migrateFeatures(name)
        const migrated = this.manifest(name)
        migrated.dsh.profile.bundles = migrated.dsh.profile.bundles.filter(bundle => bundle !== 'dsh-plugin-desktop-beta')
        atomicJson(join(dir, 'package.json'), migrated)
      }
    } else this.setFeatures(name, DEFAULT_FEATURES)
    this.migrateSchedule(name)
    this.retireUpstreamBundles(name)
    return dir
  }
  create(name: string): string {
    const dir = this.directory(name)
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 })
    mkdirSync(dir, { mode: 0o700 })
    initProfile(dir, WEB_BUNDLES)
    this.setFeatures(name, DEFAULT_FEATURES)
    this.migrateSchedule(name)
    this.retireUpstreamBundles(name)
    return dir
  }
  /** Remove obsolete or rename migrated upstream bundle selections after a recovery backup; keep all user patches. */
  private retireUpstreamBundles(name: string): void {
    const hasRenames = Object.keys(RENAMED_PROFILE_BUNDLES).length > 0
    if (RETIRED_PROFILE_BUNDLES.length === 0 && !hasRenames) return
    const manifest = this.manifest(name)
    const seen = new Set<string>()
    const bundles: string[] = []
    for (const bundle of manifest.dsh.profile.bundles) {
      if (RETIRED_PROFILE_BUNDLES.includes(bundle)) continue
      const mapped = Object.hasOwn(RENAMED_PROFILE_BUNDLES, bundle) ? RENAMED_PROFILE_BUNDLES[bundle]! : bundle
      if (seen.has(mapped)) continue
      seen.add(mapped)
      bundles.push(mapped)
    }
    if (bundles.length === manifest.dsh.profile.bundles.length
      && bundles.every((bundle, index) => bundle === manifest.dsh.profile.bundles[index])) return
    new NextRecovery(this).backup(name, 'before-upstream-bundle-retirement')
    manifest.dsh.profile.bundles = bundles
    atomicJson(join(this.directory(name), 'package.json'), manifest)
  }
  features(name: string): Features {
    const manifest = this.manifest(name)
    if (manifest.dsh.desktopNextPlugins === 1 || !manifest.dsh.profile.bundles.includes('dsh-plugin-desktop-beta')) {
      const bundles = manifest.dsh.profile.bundles
      return { remoteControl: bundles.includes(AA_PACKAGE), market: bundles.includes(COMMUNITY_MARKET_PACKAGE),
        ...(bundles.includes(DSH_MARKET_PACKAGE) ? { dshMarket: true } : {}),
        ...(bundles.includes(OFFICIAL_MARKET_PACKAGE) ? { officialMarket: true } : {}) }
    }
    const file = join(this.directory(name), 'desktop-next.features.json')
    const text = readPrivateFile(file)
    return text === undefined ? { ...DEFAULT_FEATURES } : parseFeatures(JSON.parse(text))
  }
  setFeatures(name: string, value: unknown): void {
    const features = parseFeatures(value)
    const manifest = this.manifest(name)
    applyFeatures(manifest, features)
    atomicJson(join(this.directory(name), 'package.json'), manifest)
  }
  onboardingRequired(name: string): boolean {
    const saved = this.manifest(name).dsh.desktopNextOnboarding
    return saved?.version !== 1 || !['completed', 'skipped'].includes(saved.outcome)
  }
  accountSetupPending(name: string): boolean {
    return !this.onboardingRequired(name) && this.manifest(name).dsh.desktopNextOnboarding?.accountPending === true
  }
  dismissAccountSetup(name: string): void {
    const manifest = this.manifest(name)
    if (manifest.dsh.desktopNextOnboarding?.accountPending !== true) return
    delete manifest.dsh.desktopNextOnboarding.accountPending
    atomicJson(join(this.directory(name), 'package.json'), manifest)
  }
  /** Read the saved native-provider choice without importing any user plugin. */
  computerUseEnabled(name: string): boolean {
    return computerUsePatch(readPrivateFile(join(this.directory(name), 'cordis.patch.yml')) ?? '[]\n').enabled
  }
  /** Save choices before completion. Skip preserves both bundles and the user's patch verbatim. */
  finishOnboarding(name: string, value?: unknown): void {
    const manifest = this.manifest(name)
    const patchPath = join(this.directory(name), 'cordis.patch.yml')
    let originalPatch: string | undefined
    let nextPatch: string | undefined
    if (value !== undefined) {
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !['features', 'computerUse'].includes(key))) throw new Error('Invalid onboarding choices')
      const choices = value as Record<string, unknown>
      const features = parseFeatures(choices.features)
      if (features.market && features.dshMarket) throw new Error('Select only one plugin market')
      if (typeof choices.computerUse !== 'boolean') throw new Error('Invalid Computer Use choice')
      originalPatch = readPrivateFile(patchPath)
      nextPatch = computerUsePatch(originalPatch ?? '[]\n', choices.computerUse).text
      if (features.officialMarket) nextPatch = pluginMarketPatch(nextPatch, true).text
      applyFeatures(manifest, features)
    }
    manifest.dsh.desktopNextOnboarding = { version: 1, outcome: value === undefined ? 'skipped' : 'completed',
      ...(value === undefined ? {} : { accountPending: true }) }
    const patchChanged = nextPatch !== undefined && nextPatch !== originalPatch
    if (patchChanged && nextPatch !== undefined) atomicText(patchPath, nextPatch)
    try {
      // Completion is the final write: a failed/interrupted save must never start the Host.
      atomicJson(join(this.directory(name), 'package.json'), manifest)
    } catch (error) {
      if (patchChanged) {
        if (originalPatch === undefined) unlinkSync(patchPath)
        else atomicText(patchPath, originalPatch)
      }
      throw error
    }
  }
  /**
   * Once per Profile, enable the bundled Tokens Anywhere plugin by default on normal desktop
   * startup without writing `cordis.patch.yml`. Its left-sidebar entry stays hidden by default
   * until cloud-driven in-memory activation, explicit Settings toggle, or sign-in (and already
   * signed-in legacy Profiles keep their sidebar via the plugin's startup auto-enable). A later
   * manual toggle in Plugins keeps ownership of the bundle entry and is never overridden again
   * unless the Profile is repaired.
   */
  ensureTokensAnywhereDefault(name: string): boolean {
    const manifest = this.manifest(name)
    if (manifest.dsh.desktopNextTokensAnywhereDefault === 1) return false
    if (!manifest.dsh.profile.bundles.includes(TOKENS_ANYWHERE_PACKAGE)) {
      manifest.dsh.profile.bundles = [...manifest.dsh.profile.bundles, TOKENS_ANYWHERE_PACKAGE]
    }
    manifest.dsh.desktopNextTokensAnywhereDefault = 1
    atomicJson(join(this.directory(name), 'package.json'), manifest)
    return true
  }
  /**
   * Once per Profile, enable the bundled Agent Bridge plugin by default on normal desktop startup.
   * A later manual toggle in Plugins keeps ownership of the bundle entry and is never overridden
   * again unless the Profile is repaired.
   */
  ensureAgentBridgeDefault(name: string): boolean {
    const manifest = this.manifest(name)
    if (manifest.dsh.desktopNextAgentBridgeDefault === 1) return false
    if (!manifest.dsh.profile.bundles.includes(AGENT_BRIDGE_PACKAGE)) {
      manifest.dsh.profile.bundles = [...manifest.dsh.profile.bundles, AGENT_BRIDGE_PACKAGE]
    }
    manifest.dsh.desktopNextAgentBridgeDefault = 1
    atomicJson(join(this.directory(name), 'package.json'), manifest)
    return true
  }
  /** Once per Profile, preserve the old choices without overriding future plugin-manager edits. */
  migrateFeatures(name: string): void {
    const manifest = this.manifest(name)
    if (manifest.dsh.desktopNextPlugins === 1) return
    this.setFeatures(name, {
      ...this.features(name),
      dshMarket: manifest.dsh.profile.bundles.includes(DSH_MARKET_PACKAGE),
      officialMarket: manifest.dsh.profile.bundles.includes(OFFICIAL_MARKET_PACKAGE),
    })
  }
  /**
   * Once per Profile: upstream retired the Scheduled Tasks bundle and the Web
   * composition now mounts Schedule. Drop the bundle (app-boot would on load,
   * but Next reads the list first) and the `time-context` overrides that no
   * longer match a row; overrides on `schedule` and `ui-schedule` keep applying.
   */
  private migrateSchedule(name: string): void {
    const manifest = this.manifest(name)
    if (manifest.dsh.desktopNextScheduleBundle === 2) return
    const patchPath = join(this.directory(name), 'cordis.patch.yml')
    let patch: string | undefined
    // A malformed patch is left for recovery to handle; retry on the next start.
    try { patch = retiredSchedulePatch(readPrivateFile(patchPath) ?? '[]\n') } catch { return }
    const bundles = manifest.dsh.profile.bundles.filter(bundle => bundle !== RETIRED_SCHEDULE_BUNDLE)
    if (patch !== undefined || bundles.length !== manifest.dsh.profile.bundles.length) {
      new NextRecovery(this).backup(name, 'before-schedule-bundle-retirement')
    }
    // Patch first: both steps are idempotent, so an interrupted run simply repeats.
    if (patch !== undefined) atomicText(patchPath, patch)
    manifest.dsh.profile.bundles = bundles
    manifest.dsh.desktopNextScheduleBundle = 2
    atomicJson(join(this.directory(name), 'package.json'), manifest)
  }
  private manifest(name: string): ProfileManifest {
    const value = JSON.parse(readPrivateFile(join(this.directory(name), 'package.json')) ?? 'null')
    if (!value || !Array.isArray(value.dsh?.profile?.bundles) || value.dsh.profile.bundles.some((item: unknown) => typeof item !== 'string')) throw new Error('Invalid Next Profile manifest')
    return value
  }
  /**
   * Remove the official on-demand bundles (subagents and connectors) that this Profile
   * installed for another DSH release, as removing them in Plugins does. Their release pins every DSH package they
   * depend on, and the Profile's hoisted pnpm layout puts those packages at its top level, where the runtime resolver
   * prefers them to the installation's own: once this application runs another release, core rows load the old
   * packages or are denied, so the subagent tools disappear, or the Host stops at storage-domain. The bundles
   * themselves no longer match the release either. pnpm removes them offline, which prunes the pinned packages, and
   * they leave the selection; they can then be installed at the current release from the appropriate plugin page.
   * @param name - Profile name.
   * @param pnpm - The bundled pnpm.
   * @param runtimeVersion - The DSH release this installation runs.
   * @returns The bundles removed; empty when none was installed for another release.
   */
  removeStaleOnDemandBundles(
    name: string,
    pnpm: ProfilePnpmInvocation,
    runtimeVersion = getDshRuntimeVersion(),
    installAnchor = NEXT_PACKAGE,
    options?: OnDemandRemovalOptions,
  ): string[] {
    return this.retireOnDemandBundles(name, pnpm, runtimeVersion, installAnchor, options).removed
  }
  /**
   * Perform stale/superseded bundle retirement with categorized results and `ETIMEDOUT` backoff state.
   */
  retireOnDemandBundles(
    name: string,
    pnpm: ProfilePnpmInvocation,
    runtimeVersion = getDshRuntimeVersion(),
    installAnchor = NEXT_PACKAGE,
    options: OnDemandRemovalOptions = {},
  ): OnDemandRemovalResult {
    const dir = this.directory(name)
    const declared = this.manifest(name).dependencies
    const dependencies = isRecord(declared) ? declared : {}
    // Bundles that Desktop now ships as installation optionalBundles must leave the Profile's own
    // dependencies so the Host loads the single bundled copy (avoiding duplicate instances),
    // while preserving the user's bundle enablement in `dsh.profile.bundles`.
    // Self-updatable bundled optional packages (such as `dshmarket`) stay when the Profile copy
    // is strictly newer than Desktop's bundled version.
    const bundled = new Set([
      ...OFFICIAL_IM_BUNDLE === undefined ? [] : [OFFICIAL_IM_BUNDLE],
      ...bundledOptionalBundles(installAnchor),
    ])
    const movedToBundled = [...bundled].filter(bundle =>
      Object.hasOwn(dependencies, bundle) && !shouldKeepSelfUpdatableBundle(dir, bundle, installAnchor))
    const stale = PROFILE_VERSIONED_BUNDLES.filter((bundle) => {
      if (movedToBundled.includes(bundle) || !Object.hasOwn(dependencies, bundle)) return false
      // The installed copy decides; a dependency pnpm never placed keeps the exact version it was saved with.
      let version = dependencies[bundle]
      try { version = (JSON.parse(readFileSync(join(dir, 'node_modules', bundle, 'package.json'), 'utf8')) as { version?: unknown }).version }
      catch { /* not installed */ }
      return version !== runtimeVersion
    })
    const toRemove = [...movedToBundled, ...stale]
    const now = options.now ?? Date.now()
    const timeoutMs = options.timeoutMs ?? ON_DEMAND_REMOVAL_TIMEOUT_MS
    let deferredByTimeout: string[] = []
    let executedRemoval = false
    if (toRemove.length === 0) {
      clearCleanupBackoff(this.home, name)
    } else {
      const fingerprint = cleanupFingerprint(dir, runtimeVersion, installAnchor, toRemove, dependencies)
      if (isCleanupBackedOff(this.home, name, fingerprint, now)) {
        deferredByTimeout = toRemove
      } else {
        const run = spawnSync(pnpm.command, [...pnpm.args, '--config.offline=true', 'remove', ...toRemove], {
          cwd: dir,
          env: mergeSpawnEnv(process.env, pnpm.env),
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
          timeout: timeoutMs,
          windowsHide: true,
        })
        if (run.error !== undefined) {
          if ((run.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
            recordCleanupBackoff(this.home, name, fingerprint, now)
          }
          throw run.error
        }
        if (run.status !== 0) {
          throw new Error(`pnpm remove exited with ${String(run.status)}: ${`${run.stdout}${run.stderr}`.trim().slice(-2_000)}`)
        }
        executedRemoval = true
        clearCleanupBackoff(this.home, name)
        if (stale.length > 0) {
          const manifest = this.manifest(name)
          manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(bundle => !stale.includes(bundle))
          atomicJson(join(dir, 'package.json'), manifest)
        }
      }
    }
    const currentDeps = this.manifest(name).dependencies
    const orphaned = pruneOrphanedBundledLinks(dir, isRecord(currentDeps) ? currentDeps : {}, bundled)
    const staleRemoved = executedRemoval ? stale : []
    const bundledRemoved = [
      ...(executedRemoval ? movedToBundled : []),
      ...orphaned.filter(bundle => !(executedRemoval && movedToBundled.includes(bundle)) && !staleRemoved.includes(bundle)),
    ]
    const removed = [
      ...(executedRemoval ? toRemove : []),
      ...orphaned.filter(bundle => !(executedRemoval && toRemove.includes(bundle))),
    ]
    return { removed, staleRemoved, bundledRemoved, deferredByTimeout }
  }
  /**
   * Repair a Profile as upstream Desktop's plugin recovery does, after a complete backup: the Profile
   * patch moves beside itself as `cordis.patch.yml.bak-<time>` and only the Web template's bundles stay
   * enabled; other manifest fields and installed packages remain. Remote control and Market are turned
   * off, and Desktop setup runs again because the repair reset the choices it made.
   * The shell must stop this profile's Host before calling recovery.
   * @returns The backup of the manifest, Profile patch and feature switches, which can restore all three.
   */
  async recover(name: string): Promise<string> {
    const dir = this.directory(name)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return withFileLock(join(dir, 'lock'), async () => {
      const backup = new NextRecovery(this).backup(name, 'before-profile-repair')
      removePrivateFileBom(join(dir, 'package.json'))
      // Upstream repairs only a manifest it can update; the original bytes of a replaced one are in the backup.
      const replacement = manifestForRepair(name, readPrivateFile(join(dir, 'package.json')))
      if (replacement !== undefined) atomicJson(join(dir, 'package.json'), replacement)
      sanitizeProfile('dsh-plugin-desktop-beta', dir, WEB_BUNDLES)
      const repaired = this.manifest(name)
      delete repaired.dsh.desktopNextOnboarding
      delete repaired.dsh.desktopNextTokensAnywhereDefault
      delete repaired.dsh.desktopNextAgentBridgeDefault
      atomicJson(join(dir, 'package.json'), repaired)
      atomicText(join(dir, 'cordis.patch.yml'), '[]\n')
      this.setFeatures(name, { remoteControl: false, market: false })
      return backup
    })
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u
const NUMERIC_IDENTIFIER = /^(0|[1-9]\d*)$/u
const VALID_IDENTIFIER = /^[0-9A-Za-z-]+$/u

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
}

function parseSemver(version: string): ParsedSemver | undefined {
  const match = SEMVER_PATTERN.exec(version.trim())
  if (!match) return undefined
  const prerelease = match[4] === undefined ? [] : match[4].split('.')
  for (const part of prerelease) {
    if (part.length === 0 || !VALID_IDENTIFIER.test(part)) return undefined
    if (/^\d+$/u.test(part) && !NUMERIC_IDENTIFIER.test(part)) return undefined
  }
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease }
}

/**
 * Compare two SemVer 2.0.0 strings.
 * @returns `-1`, `0`, or `1`, or `undefined` when either value is not valid SemVer.
 */
export function compareSemver(left: string, right: string): number | undefined {
  const a = parseSemver(left)
  const b = parseSemver(right)
  if (!a || !b) return undefined
  for (const [x, y] of [[a.major, b.major], [a.minor, b.minor], [a.patch, b.patch]] as const) {
    if (x !== y) return x < y ? -1 : 1
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const common = Math.min(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < common; index += 1) {
    const pa = a.prerelease[index]!
    const pb = b.prerelease[index]!
    if (pa === pb) continue
    const na = /^\d+$/u.test(pa)
    const nb = /^\d+$/u.test(pb)
    if (na !== nb) return na ? -1 : 1
    if (na && nb) {
      const diff = BigInt(pa) - BigInt(pb)
      if (diff !== 0n) return diff < 0n ? -1 : 1
      continue
    }
    return pa < pb ? -1 : 1
  }
  if (a.prerelease.length === b.prerelease.length) return 0
  return a.prerelease.length < b.prerelease.length ? -1 : 1
}

function readPackageVersion(packageJsonPath: string): string | undefined {
  try {
    const version = (JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { version?: unknown }).version
    return typeof version === 'string' && version.length > 0 ? version : undefined
  } catch {
    return undefined
  }
}

function resolveBundledPackageVersion(packageName: string, installAnchor: string): string | undefined {
  try {
    const resolved = createRequire(installAnchor).resolve(`${packageName}/package.json`)
    const version = readPackageVersion(resolved)
    if (version !== undefined) return version
  } catch { /* fall back to dependency version when running against a fixture manifest */ }
  try {
    const manifest = JSON.parse(readFileSync(installAnchor, 'utf8')) as { dependencies?: Record<string, unknown> }
    const spec = isRecord(manifest.dependencies) ? manifest.dependencies[packageName] : undefined
    if (typeof spec === 'string' && compareSemver(spec, spec) === 0) return spec
  } catch { /* unreadable manifest */ }
  return undefined
}

function shouldKeepSelfUpdatableBundle(dir: string, packageName: string, installAnchor: string): boolean {
  if (!SELF_UPDATABLE_BUNDLED_OPTIONAL.has(packageName)) return false
  const installed = readPackageVersion(join(dir, 'node_modules', packageName, 'package.json'))
  if (installed === undefined || compareSemver(installed, installed) === undefined) return false
  const bundledVersion = resolveBundledPackageVersion(packageName, installAnchor)
  if (bundledVersion === undefined) return true
  const comparison = compareSemver(installed, bundledVersion)
  return comparison !== undefined && comparison > 0
}

function mergeSpawnEnv(base: NodeJS.ProcessEnv, overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...base }
  for (const [key, value] of Object.entries(overrides)) {
    if (process.platform === 'win32') {
      const target = key.toLowerCase()
      for (const existing of Object.keys(merged)) {
        if (existing.toLowerCase() === target && existing !== key) delete merged[existing]
      }
    }
    if (value === undefined) delete merged[key]
    else merged[key] = value
  }
  return merged
}

interface CleanupBackoffEntry {
  fingerprint: string
  timedOutAt: string
}

interface CleanupBackoffRecord {
  version: 1
  profiles: Record<string, CleanupBackoffEntry>
}

function cleanupBackoffPath(home: string): string {
  return join(home, CLEANUP_BACKOFF_FILE)
}

function readCleanupBackoff(home: string): CleanupBackoffRecord {
  try {
    const raw = JSON.parse(readPrivateFile(cleanupBackoffPath(home)) ?? 'null') as unknown
    if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.profiles)) return { version: 1, profiles: {} }
    const profiles: Record<string, CleanupBackoffEntry> = {}
    for (const [profile, entry] of Object.entries(raw.profiles)) {
      if (!isRecord(entry)) continue
      if (typeof entry.fingerprint === 'string' && typeof entry.timedOutAt === 'string') {
        profiles[profile] = { fingerprint: entry.fingerprint, timedOutAt: entry.timedOutAt }
      }
    }
    return { version: 1, profiles }
  } catch {
    return { version: 1, profiles: {} }
  }
}

function writeCleanupBackoff(home: string, record: CleanupBackoffRecord): void {
  const path = cleanupBackoffPath(home)
  try {
    if (Object.keys(record.profiles).length === 0) {
      rmSync(path, { force: true })
      return
    }
    atomicJson(path, record)
  } catch { /* Best-effort cache; never block startup or mask the primary cleanup error. */ }
}

function clearCleanupBackoff(home: string, name: string): void {
  if (!existsSync(cleanupBackoffPath(home))) return
  const record = readCleanupBackoff(home)
  if (!Object.hasOwn(record.profiles, name)) return
  delete record.profiles[name]
  writeCleanupBackoff(home, record)
}

function recordCleanupBackoff(home: string, name: string, fingerprint: string, now: number): void {
  const record = readCleanupBackoff(home)
  record.profiles[name] = { fingerprint, timedOutAt: new Date(now).toISOString() }
  writeCleanupBackoff(home, record)
}

function cleanupFingerprint(
  dir: string,
  runtimeVersion: string,
  installAnchor: string,
  toRemove: readonly string[],
  dependencies: Record<string, unknown>,
): string {
  const targets = [...toRemove].sort().map(bundle => [
    bundle,
    dependencies[bundle] ?? null,
    readPackageVersion(join(dir, 'node_modules', bundle, 'package.json')) ?? null,
    resolveBundledPackageVersion(bundle, installAnchor) ?? null,
  ])
  return createHash('sha256').update(JSON.stringify({ runtimeVersion, targets })).digest('hex')
}

function isCleanupBackedOff(home: string, name: string, fingerprint: string, now: number): boolean {
  const { profiles } = readCleanupBackoff(home)
  const entry = Object.hasOwn(profiles, name) ? profiles[name] : undefined
  if (!entry || entry.fingerprint !== fingerprint) return false
  const elapsed = now - Date.parse(entry.timedOutAt)
  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed < ON_DEMAND_REMOVAL_BACKOFF_MS
}

function bundledOptionalBundles(installAnchor: string): string[] {
  try {
    const manifest = JSON.parse(readFileSync(installAnchor, 'utf8')) as {
      dependencies?: Record<string, unknown>
      dsh?: { optionalBundles?: unknown }
    }
    const deps = isRecord(manifest.dependencies) ? manifest.dependencies : {}
    const optional = Array.isArray(manifest.dsh?.optionalBundles) ? manifest.dsh.optionalBundles : []
    return optional.filter((bundle): bundle is string => typeof bundle === 'string' && Object.hasOwn(deps, bundle))
  } catch {
    return []
  }
}

/**
 * Remove stale symlinks that `pnpm remove` leaves behind in a hoisted `node_modules` tree when a bundled
 * optional plugin had been linked from a local checkout (`link:...`), so it no longer shadows the built-in copy.
 */
function pruneOrphanedBundledLinks(dir: string, dependencies: Record<string, unknown>, bundled: ReadonlySet<string>): string[] {
  const pruned: string[] = []
  const binDir = join(dir, 'node_modules', '.bin')
  for (const bundle of bundled) {
    if (Object.hasOwn(dependencies, bundle)) continue
    const entryPath = join(dir, 'node_modules', ...bundle.split('/'))
    if (!lstatSync(entryPath, { throwIfNoEntry: false })?.isSymbolicLink()) continue
    unlinkSync(entryPath)
    if (bundle.includes('/')) {
      try { rmdirSync(dirname(entryPath)) } catch { /* keep non-empty scope directory */ }
    }
    try {
      for (const binName of readdirSync(binDir)) {
        const binPath = join(binDir, binName)
        if (!lstatSync(binPath, { throwIfNoEntry: false })?.isSymbolicLink()) continue
        const target = readlinkSync(binPath).replaceAll('\\', '/')
        if (target.startsWith(`../${bundle}/`)) unlinkSync(binPath)
      }
    } catch { /* no .bin directory */ }
    pruned.push(bundle)
  }
  return pruned
}

/**
 * Decide whether upstream's repair can update a manifest as it is.
 * @param name - The Profile, named in a replacement manifest.
 * @param text - The manifest bytes, when the file exists.
 * @returns undefined for a manifest whose `dsh` and `dsh.profile` are objects where present; otherwise the
 *   manifest to write first: its other fields when it is a JSON object, or only the Profile name.
 */
function manifestForRepair(name: string, text: string | undefined): Record<string, unknown> | undefined {
  let value: unknown
  try { value = JSON.parse(text ?? 'null') } catch { value = undefined }
  if (!isRecord(value)) return { name, private: true }
  const { dsh } = value
  if (dsh === undefined || (isRecord(dsh) && (dsh.profile === undefined || isRecord(dsh.profile)))) return undefined
  return { ...value, dsh: {} }
}

/**
 * Remove the package links a dsh 0.1.5 launcher (Stable before 2.0.14, the 0.1.5 CLI)
 * projected into this shared Profile. They point at that launcher's installation, so the
 * Host would load a second copy of every Harness package through them: a second
 * `dsh-scope` loses preset scope tags and new sessions fail with `agent-preset/invalid`.
 * Upstream sweeps them in `loadProfile`, which Next bypasses. A locked link must not keep
 * the Host from starting; the next launch retries.
 */
function retireLinkProjections(projectDir: string): void {
  try {
    removeLinkProjectionsSafely(projectDir)
  } catch (cause) {
    process.stderr.write(`dsh-plugin-desktop-beta: could not remove dsh 0.1.5 link projections from ${projectDir}: ${String(cause)}\n`)
  }
}

/**
 * Remove the official on-demand bundles a Profile installed for another DSH release before the Host resolves its
 * packages (see {@link NextProfiles.removeStaleOnDemandBundles}). A failed removal must not keep the Host from
 * starting; the next launch retries.
 */
function retireStaleOnDemandBundles(
  manager: NextProfiles,
  name: string,
  pnpm: ProfilePnpmInvocation,
  installAnchor = NEXT_PACKAGE,
  options?: OnDemandRemovalOptions,
): void {
  try {
    const result = manager.retireOnDemandBundles(name, pnpm, undefined, installAnchor, options)
    if (result.staleRemoved.length > 0) {
      process.stderr.write(`dsh-plugin-desktop-beta: removed ${result.staleRemoved.join(', ')} from Profile ${name}: installed for another DSH release than ${getDshRuntimeVersion()}; reinstall from its plugin page for this release\n`)
    }
    if (result.bundledRemoved.length > 0) {
      process.stderr.write(`dsh-plugin-desktop-beta: removed ${result.bundledRemoved.join(', ')} from Profile ${name}: superseded by Desktop's bundled copy; selection preserved\n`)
    }
    if (result.deferredByTimeout.length > 0) {
      process.stderr.write(`dsh-plugin-desktop-beta: deferred removal of ${result.deferredByTimeout.join(', ')} from Profile ${name} after a previous startup timeout; will retry when dependencies or DSH release change\n`)
    }
  } catch (cause) {
    process.stderr.write(`dsh-plugin-desktop-beta: could not remove on-demand bundles of another DSH release from Profile ${name}: ${String(cause)}\n`)
  }
}

/**
 * Add product capabilities without replacing the upstream Web presentation.
 * @param pnpm - The bundled pnpm; the Host passes it so that on-demand bundles of another DSH release leave the Profile first.
 */
export function loadNextProfile(
  projectDir: string,
  home: string,
  installAnchor = NEXT_PACKAGE,
  pnpm?: ProfilePnpmInvocation,
  cleanupOptions?: OnDemandRemovalOptions,
): Profile {
  const manager = new NextProfiles(home)
  if (manager.directory(basename(projectDir)) !== resolve(projectDir)) throw new Error('Profile must belong to Next home')
  manager.ensure(basename(projectDir))
  retireLinkProjections(projectDir)
  if (pnpm !== undefined) retireStaleOnDemandBundles(manager, basename(projectDir), pnpm, installAnchor, cleanupOptions)
  // Upstream bundle discovery walks physical node_modules before installing its
  // runtime resolver. Project only this application's bundle, not its dependency
  // tree; the runtime resolver owns all other package fallbacks. No
  // filesystem link can enter app.asar: a packaged application leaves the resolver
  // to supply its own package and removes a link a development launch left behind.
  const modules = join(home, 'profiles', 'node_modules')
  const existingModules = lstatSync(modules, { throwIfNoEntry: false })
  if (existingModules && !existingModules.isDirectory()) throw new Error('Next bundle fallback must be a real directory')
  mkdirSync(modules, { recursive: true, mode: 0o700 })
  const link = join(modules, 'dsh-plugin-desktop-beta')
  const target = realpathSync(dirname(installAnchor))
  const linkTarget = insideArchive(installAnchor) ? undefined : target
  const existingLink = lstatSync(link, { throwIfNoEntry: false })
  if (existingLink && !existingLink.isSymbolicLink()) throw new Error('Next bundle fallback is occupied by an unmanaged package')
  if (existingLink && (linkTarget === undefined || resolve(modules, readlinkSync(link)) !== linkTarget)) unlinkSync(link)
  if (linkTarget !== undefined && !lstatSync(link, { throwIfNoEntry: false })) symlinkSync(linkTarget, link, 'junction')
  const profile = loadProfileDirectory('dsh-plugin-desktop-beta', projectDir, installAnchor)
  profile.layers.push({ packageName: 'dsh-plugin-desktop-beta', packageDir: target,
    patchPaths: [NEXT_BUNDLE_PATCH], patches: loadOverlayPatches('dsh-plugin-desktop-beta', NEXT_BUNDLE_PATCH) })
  syncAgentsAnywhereOverlay(profile, home, installAnchor)
  return profile
}

function syncAgentsAnywhereOverlay(profile: Profile, home: string, installAnchor: string): void {
  const overlay = profile.layers.some(layer => layer.packageName === AA_PACKAGE) ? [
    { id: 'agents-anywhere-bridge-next', config: {
      dshHome: home,
      ...archivedAgentsAnywhereConfig(installAnchor),
    } },
  ] : []
  // Leave AA stateRoot unset to share its default credentials and device binding with Stable/Beta.
  // Keep an empty patch when AA is absent because the Host always passes this file to DSH.
  // HMR watches the file, so only write when the generated configuration changes.
  const path = join(profile.dir, 'desktop-next.cordis.patch.json')
  const text = `${JSON.stringify(overlay, null, 2)}\n`
  if (readPrivateFile(path) !== text) atomicText(path, text)
}

/**
 * Paths the AA bridge cannot derive once it runs from app.asar: it copies its bundled Connector
 * project with `fs.cp` and spawns uv, and both need the copies unpacked beside the archive.
 * @param installAnchor - Next's package.json.
 * @returns Overrides for an archived installation; empty for a physical one.
 */
function archivedAgentsAnywhereConfig(installAnchor: string): { connectorSourceDir?: string; uvPath?: string } {
  if (!insideArchive(installAnchor)) return {}
  let packageDir: string
  try { packageDir = dirname(createRequire(installAnchor).resolve(`${AA_PACKAGE}/package.json`)) }
  catch { return {} /* The bridge is optional; without it there is nothing to redirect. */ }
  const config: { connectorSourceDir: string; uvPath?: string } = { connectorSourceDir: unpackedPath(join(packageDir, 'lib', 'bundled-connector')) }
  try {
    const uv = dirname(createRequire(join(packageDir, 'package.json')).resolve(`@dataiku/uv-${process.platform}-${process.arch}/package.json`))
    config.uvPath = unpackedPath(join(uv, 'bin', process.platform === 'win32' ? 'uv.exe' : 'uv'))
  } catch { /* No bundled uv for this platform; the bridge searches PATH as before. */ }
  return config
}

/** Recompose Next's own layer before user/global patches on every manager or HMR read. */
export function readNextProfilePatches(projectDir: string, home: string, overlays: readonly string[], profilePatches?: readonly Profile['patches'][number][]) {
  const profile = loadProfileDirectory('dsh-plugin-desktop-beta', projectDir, NEXT_PACKAGE, { userLayer: false })
  profile.layers.push({ packageName: 'dsh-plugin-desktop-beta', packageDir: dirname(NEXT_PACKAGE),
    patchPaths: [NEXT_BUNDLE_PATCH], patches: loadOverlayPatches('dsh-plugin-desktop-beta', NEXT_BUNDLE_PATCH) })
  profile.patches = profilePatches === undefined
    ? existsSync(profile.patchPath) ? loadOverlayPatches('dsh-plugin-desktop-beta', profile.patchPath) : []
    : [...profilePatches]
  syncAgentsAnywhereOverlay(profile, home, NEXT_PACKAGE)
  const context: ProfileContext = { name: basename(projectDir), dir: projectDir, patchPath: profile.patchPath,
    installAnchor: NEXT_PACKAGE, cwd: process.cwd(), home, startedBundles: profile.layers.map(layer => layer.packageName),
    ...profileOverlays('dsh-plugin-desktop-beta', overlays),
    telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED }
  return readProfilePatches('dsh-plugin-desktop-beta', context, profile)
}

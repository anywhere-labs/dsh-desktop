/** Next-owned profile state. Recovery works without importing any user plugin. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundlePatchPaths, evaluatePluginCompatibility, getDshRuntimeVersion, initProfile, loadOverlayPatches, loadProfileDirectory, readProfilePatches, readProfileVersionExemptions, sanitizeProfile, type Profile, type ProfileContext, type ProfilePnpmInvocation } from '@deepseek-ai/dsh-app-boot'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { mergeSpawnEnv } from './bundled-pnpm.ts'
import { reconcileProfilePnpmStoreOnStartup } from './pnpm-store-state.ts'
import { atomicJson, atomicText, readPrivateFile, removePrivateFileBom } from './private-files.ts'
import { NextRecovery } from './recovery.ts'
import { DEFAULT_PROFILE } from './desktop-contract.ts'
import { computerUsePatch } from './profile-computer-use.ts'
import { pluginMarketPatch } from './profile-plugin-market.ts'
import { RETIRED_SCHEDULE_BUNDLE, retiredSchedulePatch } from './profile-schedule.ts'
import { compareSemver, readBundledTokensAnywhereVersion, readManagedTokensAnywhereOverride, type ManagedTokensAnywhereOverrideMeta } from './plugin-updates.ts'
import { removeLinkProjectionsSafely } from '../../dsh-plugin-desktop/src/link-projections.ts'
import { insideArchive } from './asar-archive-policy.ts'
import { PROFILE_VERSIONED_BUNDLES, PROFILE_TEMPLATES, RENAMED_PROFILE_BUNDLES, RETIRED_PROFILE_BUNDLES, profileOverlays } from './upstream-family.ts'
import { OFFICIAL_IM_BUNDLE } from './upstream-family-labels.ts'

export const NEXT_PACKAGE = fileURLToPath(new URL('../package.json', import.meta.url))
export const WEB_BUNDLES = [...PROFILE_TEMPLATES.web!.bundles]
const NEXT_BUNDLE_PATCH = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))
/** How long removing on-demand bundles of another DSH release may hold up a Host start; pnpm runs offline. */
const ON_DEMAND_REMOVAL_TIMEOUT_MS = 30_000
/** How long an `ETIMEDOUT` bundle cleanup backs off before retrying automatically when inputs stay identical. */
export const ON_DEMAND_REMOVAL_BACKOFF_MS = 24 * 60 * 60 * 1000
const CLEANUP_BACKOFF_FILE = 'dsh-plugin-desktop-beta-cleanup-backoff.json'
/**
 * pnpm flags for offline startup bundle retirement:
 * - `offline=true`: never contact registries before the Host configures proxy policy.
 * - `trust-lockfile=true`: skip lockfile supply-chain verification (which fails with `ERR_PNPM_NO_OFFLINE_META`
 *   or stalls on uncached registries during offline removals).
 * - `confirm-modules-purge=false`: never wait on interactive stdin prompts.
 * - `manage-package-manager-versions=false`: never try to fetch another pnpm version from `packageManager`.
 */
export const OFFLINE_CLEANUP_PNPM_ARGS = [
  '--config.offline=true',
  '--config.trust-lockfile=true',
  '--config.confirm-modules-purge=false',
  '--config.manage-package-manager-versions=false',
] as const
/** Retired v2 Agents Anywhere bridge package; removed from Profiles on upgrade in favor of v3 Agent Bridge. */
export const LEGACY_AA_V2_PACKAGE = '@agents-anywhere/dsh-bridge-next'
export const TOKENS_ANYWHERE_PACKAGE = '@agents-anywhere/dsh-tokens-anywhere'
export const AGENT_BRIDGE_PACKAGE = '@agents-anywhere/dsh-agent-bridge'
/** Active remote-control package (v3). Exported under the legacy symbol name for existing callers. */
export const AA_PACKAGE = AGENT_BRIDGE_PACKAGE
export const COMMUNITY_MARKET_PACKAGE = 'dsh-community-market'
export const DSH_MARKET_PACKAGE = 'dshmarket'
export const OFFICIAL_MARKET_PACKAGE = '@deepseek-ai/dsh-experimental-plugin-market-bundle'
/** Bundled optional packages that users can self-update into a Profile (e.g. via the Market UI). */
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
    /** Managed silent-update metadata when Tokens Anywhere runs from a verified Profile override. */
    desktopNextTokensAnywhereManagedOverride?: ManagedTokensAnywhereOverrideMeta
    /** One-time marker recording that Agent Bridge was enabled by default on desktop startup. */
    desktopNextAgentBridgeDefault?: number
    /** One-time v2 -> v3 remote connection migration state; triggers a re-login prompt when v2 was previously enabled. */
    desktopNextRemoteV3Migration?: {
      version: 1
      pending: boolean
      source?: 'profile' | 'state'
      detectedAt?: string
    }
    desktopNextOnboarding?: { version: number; outcome: 'completed' | 'skipped'; accountPending?: boolean }
    profile: { bundles: string[] }
  }
  [key: string]: unknown
}

function defaultLegacyV2RemoteStateRoots(): readonly string[] {
  const override = process.env.DSH_NEXT_V2_REMOTE_STATE_DIRS
  if (override !== undefined) {
    return override.split(process.platform === 'win32' ? ';' : ':').map(value => value.trim()).filter(Boolean)
  }
  if (process.env.VITEST) return []
  const home = homedir()
  return [
    join(home, '.agents-anywhere', 'dsh-bridge-next'),
    join(home, '.agentsanywhere', 'dsh-bridge-next'),
  ]
}

function hasLegacyV2RemoteState(roots: readonly string[]): boolean {
  for (const root of roots) {
    if (!root || !existsSync(root)) continue
    if (existsSync(join(root, 'account.json'))) return true
    const bindingsDir = join(root, 'bindings')
    if (existsSync(bindingsDir)) {
      try {
        if (readdirSync(bindingsDir).some(file => file.endsWith('.json'))) return true
      } catch { /* ignore unreadable directory */ }
    }
  }
  return false
}

function applyFeatures(manifest: ProfileManifest, features: Features): void {
  const optional = [LEGACY_AA_V2_PACKAGE, AGENT_BRIDGE_PACKAGE, COMMUNITY_MARKET_PACKAGE, DSH_MARKET_PACKAGE, OFFICIAL_MARKET_PACKAGE]
  manifest.dsh.profile.bundles = [...manifest.dsh.profile.bundles.filter(name => !optional.includes(name)),
    ...(features.market ? [COMMUNITY_MARKET_PACKAGE] : []), ...(features.dshMarket ? [DSH_MARKET_PACKAGE] : []),
    ...(features.officialMarket ? [OFFICIAL_MARKET_PACKAGE] : []), ...(features.remoteControl ? [AGENT_BRIDGE_PACKAGE] : [])]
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
  private readonly legacyV2StateRoots: readonly string[]
  constructor(readonly home: string, options?: { readonly legacyV2StateRoots?: readonly string[] }) {
    if (!isAbsolute(home)) throw new Error('Next home must be absolute')
    this.legacyV2StateRoots = options?.legacyV2StateRoots ?? defaultLegacyV2RemoteStateRoots()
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
    this.migrateRemoteControlV2(name, existing)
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
    this.migrateRemoteControlV2(name, false)
    this.migrateSchedule(name)
    this.retireUpstreamBundles(name)
    return dir
  }
  /**
   * Retire legacy v2 remote control (`@agents-anywhere/dsh-bridge-next`) from Profile manifests.
   * When an existing Profile had v2 enabled (or v2 credentials/bindings exist on disk), enable
   * v3 (`@agents-anywhere/dsh-agent-bridge`) and record a one-time re-login prompt flag.
   */
  private migrateRemoteControlV2(name: string, existingProfile: boolean): void {
    const manifest = this.manifest(name)
    const hadV2Bundle = manifest.dsh.profile.bundles.includes(LEGACY_AA_V2_PACKAGE)
    const alreadyEvaluated = manifest.dsh.desktopNextRemoteV3Migration?.version === 1
    if (!hadV2Bundle && alreadyEvaluated) return

    let changed = false
    if (hadV2Bundle) {
      new NextRecovery(this).backup(name, 'before-remote-v2-retirement')
      manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(bundle => bundle !== LEGACY_AA_V2_PACKAGE)
      changed = true
    }

    if (!alreadyEvaluated) {
      const hadV2State = !hadV2Bundle && existingProfile && hasLegacyV2RemoteState(this.legacyV2StateRoots)
      if (hadV2Bundle || hadV2State) {
        if (!manifest.dsh.profile.bundles.includes(AGENT_BRIDGE_PACKAGE)) {
          manifest.dsh.profile.bundles = [...manifest.dsh.profile.bundles, AGENT_BRIDGE_PACKAGE]
        }
        manifest.dsh.desktopNextAgentBridgeDefault = 1
        manifest.dsh.desktopNextRemoteV3Migration = {
          version: 1,
          pending: true,
          source: hadV2Bundle ? 'profile' : 'state',
          detectedAt: new Date().toISOString(),
        }
      } else {
        manifest.dsh.desktopNextRemoteV3Migration = { version: 1, pending: false }
      }
      changed = true
    } else if (hadV2Bundle && !manifest.dsh.profile.bundles.includes(AGENT_BRIDGE_PACKAGE)) {
      manifest.dsh.profile.bundles = [...manifest.dsh.profile.bundles, AGENT_BRIDGE_PACKAGE]
      manifest.dsh.desktopNextAgentBridgeDefault = 1
      manifest.dsh.desktopNextRemoteV3Migration = {
        version: 1,
        pending: true,
        source: 'profile',
        detectedAt: new Date().toISOString(),
      }
    }

    if (changed) atomicJson(join(this.directory(name), 'package.json'), manifest)
  }
  remoteV3MigrationPending(name: string): boolean {
    try {
      return this.manifest(name).dsh.desktopNextRemoteV3Migration?.pending === true
    } catch { return false }
  }
  dismissRemoteV3Migration(name: string): void {
    const manifest = this.manifest(name)
    if (manifest.dsh.desktopNextRemoteV3Migration?.pending !== true) return
    manifest.dsh.desktopNextRemoteV3Migration = {
      ...manifest.dsh.desktopNextRemoteV3Migration,
      version: 1,
      pending: false,
    }
    atomicJson(join(this.directory(name), 'package.json'), manifest)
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
      // Respect the user's explicit onboarding choice for Remote Desktop & Connect.
      manifest.dsh.desktopNextAgentBridgeDefault = 1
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
   * Categorized retirement of stale release-pinned bundles and superseded bundled-optional overrides,
   * with fingerprint-keyed `ETIMEDOUT` deferral so a stuck cleanup never blocks every subsequent startup.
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
    // Managed overrides and strictly newer, compatible self-updated bundles (e.g. `dshmarket`)
    // stay in the Profile until Desktop's bundled version catches up or runtime compatibility breaks.
    const bundled = new Set([
      ...OFFICIAL_IM_BUNDLE === undefined ? [] : [OFFICIAL_IM_BUNDLE],
      ...bundledOptionalBundles(installAnchor),
    ])
    const managedOverride = readManagedTokensAnywhereOverride(dir)
    const bundledTaVersion = managedOverride ? readBundledTokensAnywhereVersion(installAnchor) : undefined
    const keepManagedTokensAnywhere = managedOverride !== undefined
      && (managedOverride.forceVersion
        || bundledTaVersion === undefined
        || (compareSemver(managedOverride.version, bundledTaVersion) ?? -1) >= 0)
    const movedToBundled = [...bundled].filter(bundle =>
      Object.hasOwn(dependencies, bundle)
      && !(bundle === TOKENS_ANYWHERE_PACKAGE && keepManagedTokensAnywhere)
      && readVerifiedSelfUpdatableBundle(dir, bundle, installAnchor, runtimeVersion, dependencies) === undefined)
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
      const fingerprint = cleanupFingerprint(dir, runtimeVersion, installAnchor, pnpm.command, toRemove, dependencies)
      if (isCleanupBackedOff(this.home, name, fingerprint, now)) {
        deferredByTimeout = toRemove
      } else {
        const run = spawnSync(pnpm.command, [...pnpm.args, ...OFFLINE_CLEANUP_PNPM_ARGS, 'remove', ...toRemove], {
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
        const manifest = this.manifest(name)
        let manifestChanged = false
        if (stale.length > 0) {
          manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(bundle => !stale.includes(bundle))
          manifestChanged = true
        }
        if (movedToBundled.includes(TOKENS_ANYWHERE_PACKAGE) && manifest.dsh.desktopNextTokensAnywhereManagedOverride !== undefined) {
          delete manifest.dsh.desktopNextTokensAnywhereManagedOverride
          manifestChanged = true
        }
        if (manifestChanged) atomicJson(join(dir, 'package.json'), manifest)
      }
    }
    const currentDeps = this.manifest(name).dependencies
    const orphaned = pruneOrphanedBundledLinks(dir, isRecord(currentDeps) ? currentDeps : {}, bundled)
    const staleRemoved = executedRemoval ? [...stale] : []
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
      delete repaired.dsh.desktopNextTokensAnywhereManagedOverride
      delete repaired.dsh.desktopNextAgentBridgeDefault
      repaired.dsh.desktopNextRemoteV3Migration = { version: 1, pending: false }
      atomicJson(join(dir, 'package.json'), repaired)
      atomicText(join(dir, 'cordis.patch.yml'), '[]\n')
      this.setFeatures(name, { remoteControl: false, market: false })
      clearCleanupBackoff(this.home, name)
      return backup
    })
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStrictSemver(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.length > 0 && !trimmed.startsWith('v') && !trimmed.startsWith('V') && compareSemver(trimmed, trimmed) === 0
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
    if (version !== undefined && isStrictSemver(version)) return version
  } catch { /* fall back to dependency version when running against a fixture manifest */ }
  try {
    const manifest = JSON.parse(readFileSync(installAnchor, 'utf8')) as { dependencies?: Record<string, unknown> }
    const spec = isRecord(manifest.dependencies) ? manifest.dependencies[packageName] : undefined
    if (typeof spec === 'string' && isStrictSemver(spec)) return spec
  } catch { /* unreadable manifest */ }
  return undefined
}

interface VerifiedSelfUpdatableBundle {
  readonly version: string
  readonly packageDir: string
  readonly patchPaths: string[]
  readonly patches: Profile['layers'][number]['patches']
}

function readProfileDependencies(projectDir: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readPrivateFile(join(projectDir, 'package.json')) ?? 'null') as { dependencies?: unknown } | null
    return isRecord(parsed?.dependencies) ? parsed.dependencies : {}
  } catch {
    return {}
  }
}

/**
 * Validate a self-updated Profile copy of an allowlisted bundled-optional plugin (e.g. `dshmarket`).
 * Keeps it only when: declared in Profile `dependencies`, manifest name matches, valid SemVer 2.0.0
 * strictly newer than Desktop's bundled version, compatible with the running DSH release (respecting
 * saved Profile exemptions), and its bundle patch files resolve and parse cleanly.
 */
function readVerifiedSelfUpdatableBundle(
  projectDir: string,
  packageName: string,
  installAnchor: string,
  runtimeVersion = getDshRuntimeVersion(),
  dependencies: Record<string, unknown> = readProfileDependencies(projectDir),
): VerifiedSelfUpdatableBundle | undefined {
  if (!SELF_UPDATABLE_BUNDLED_OPTIONAL.has(packageName)) return undefined
  if (!Object.hasOwn(dependencies, packageName)) return undefined
  const overrideDir = join(projectDir, 'node_modules', ...packageName.split('/'))
  const pkgPath = join(overrideDir, 'package.json')
  if (!existsSync(pkgPath)) return undefined
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      name?: unknown
      version?: unknown
      dsh?: { bundle?: { patch?: unknown } }
    }
    if (pkg.name !== packageName) return undefined
    if (typeof pkg.version !== 'string' || !isStrictSemver(pkg.version)) return undefined
    const bundledVersion = resolveBundledPackageVersion(packageName, installAnchor)
    if (bundledVersion !== undefined) {
      const cmp = compareSemver(pkg.version, bundledVersion)
      if (cmp === undefined || cmp <= 0) return undefined
    }
    const exemptions = readProfileVersionExemptions(projectDir)
    const issue = evaluatePluginCompatibility(pkg, exemptions, runtimeVersion)
    if (issue !== undefined && !issue.exempted) return undefined
    const bundle = pkg.dsh?.bundle
    if (!bundle || typeof bundle !== 'object' || bundle.patch === undefined) return undefined
    const patchPaths = bundlePatchPaths(overrideDir, bundle as Parameters<typeof bundlePatchPaths>[1])
    const patches = patchPaths.flatMap(path => loadOverlayPatches('dsh-plugin-desktop-beta', path))
    return { version: pkg.version, packageDir: overrideDir, patchPaths, patches }
  } catch {
    return undefined
  }
}

/** Active version for a self-updatable bundled optional plugin, preferring a verified Profile override. */
export function readActiveSelfUpdatedBundleVersion(
  projectDir: string,
  packageName: string,
  installAnchor = NEXT_PACKAGE,
  runtimeVersion = getDshRuntimeVersion(),
): string | undefined {
  return readVerifiedSelfUpdatableBundle(projectDir, packageName, installAnchor, runtimeVersion)?.version
}

interface CleanupBackoffEntry {
  readonly fingerprint: string
  readonly timedOutAt: string
}

interface CleanupBackoffRecord {
  readonly version: 1
  readonly profiles: Record<string, CleanupBackoffEntry>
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
  pnpmCommand: string,
  toRemove: readonly string[],
  dependencies: Record<string, unknown>,
): string {
  const targets = [...toRemove].sort().map(bundle => [
    bundle,
    dependencies[bundle] ?? null,
    readPackageVersion(join(dir, 'node_modules', ...bundle.split('/'), 'package.json')) ?? null,
    resolveBundledPackageVersion(bundle, installAnchor) ?? null,
  ])
  return createHash('sha256')
    .update(JSON.stringify({ runtimeVersion, commandName: basename(pnpmCommand), targets }))
    .digest('hex')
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
 * Recover any interrupted pnpm store migration backup and reconcile stale `.modules.yaml` store
 * metadata before startup bundle retirement or Host plugin resolution runs. Empty Profiles clear
 * only pnpm's stale metadata (`.modules.yaml` / `.pnpm`); populated Profiles stay untouched so
 * offline startups never lose installed plugins.
 */
function reconcileProfileStore(projectDir: string, name: string): void {
  try {
    const result = reconcileProfilePnpmStoreOnStartup(projectDir)
    if (result.restoredBackup !== undefined) {
      process.stderr.write(`dsh-plugin-desktop-beta: restored interrupted pnpm store migration backup (${result.restoredBackup}) for Profile ${name}\n`)
    }
    if (result.action === 'cleared-empty-profile') {
      const detail = result.inspection.detail ?? result.inspection.reason ?? 'incompatible store'
      process.stderr.write(`dsh-plugin-desktop-beta: cleared stale pnpm store metadata (${detail}) from empty Profile ${name} so bundled pnpm can manage plugins cleanly\n`)
    } else if (result.action === 'deferred-populated-profile') {
      const detail = result.inspection.detail ?? result.inspection.reason ?? 'incompatible store'
      process.stderr.write(`dsh-plugin-desktop-beta: Profile ${name} node_modules uses an incompatible pnpm store (${detail}); keeping installed plugins intact until the next online plugin operation migrates the store\n`)
    }
  } catch (cause) {
    process.stderr.write(`dsh-plugin-desktop-beta: could not inspect pnpm store state for Profile ${name}: ${String(cause)}\n`)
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
  reconcileProfileStore(projectDir, basename(projectDir))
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
  applyManagedTokensAnywhereLayer(profile, projectDir)
  applySelfUpdatedBundleLayers(profile, projectDir, installAnchor)
  profile.layers.push({ packageName: 'dsh-plugin-desktop-beta', packageDir: target,
    patchPaths: [NEXT_BUNDLE_PATCH], patches: loadOverlayPatches('dsh-plugin-desktop-beta', NEXT_BUNDLE_PATCH) })
  syncAgentsAnywhereOverlay(profile, home, installAnchor)
  return profile
}

/**
 * When Tokens Anywhere has an active managed silent-update override installed in the Profile's
 * `node_modules`, point its bundle layer at the Profile copy so `cordis.patch.yml` stays aligned
 * with the Node ESM/CJS and client-module resolution from `profile/node_modules`.
 */
function applyManagedTokensAnywhereLayer(profile: Profile, projectDir: string, runtimeVersion = getDshRuntimeVersion()): void {
  const layerIndex = profile.layers.findIndex(layer => layer.packageName === TOKENS_ANYWHERE_PACKAGE)
  if (layerIndex < 0) return
  const override = readManagedTokensAnywhereOverride(projectDir)
  if (override === undefined) return
  const overrideDir = join(projectDir, 'node_modules', ...TOKENS_ANYWHERE_PACKAGE.split('/'))
  const pkgPath = join(overrideDir, 'package.json')
  if (!existsSync(pkgPath)) return
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      name?: unknown
      dsh?: { bundle?: { patch?: unknown } }
    }
    if (pkg.name !== TOKENS_ANYWHERE_PACKAGE) return
    if (evaluatePluginCompatibility(pkg, undefined, runtimeVersion) !== undefined) return
    const bundle = pkg.dsh?.bundle
    if (!bundle || typeof bundle !== 'object' || bundle.patch === undefined) return
    const patchPaths = bundlePatchPaths(overrideDir, bundle as Parameters<typeof bundlePatchPaths>[1])
    const patches = patchPaths.flatMap(path => loadOverlayPatches('dsh-plugin-desktop-beta', path))
    profile.layers[layerIndex] = {
      packageName: TOKENS_ANYWHERE_PACKAGE,
      packageDir: overrideDir,
      patchPaths,
      patches,
    }
  } catch {
    // Keep the bundled fallback layer intact if the Profile override cannot be read.
  }
}

/**
 * When a self-updatable bundled optional plugin (such as `dshmarket`) has a verified newer copy
 * installed in the Profile's `node_modules`, point its bundle layer at the Profile copy so its
 * `cordis.patch.yml` stays aligned with the Host and Client modules resolved from `profile/node_modules`.
 */
function applySelfUpdatedBundleLayers(
  profile: Profile,
  projectDir: string,
  installAnchor: string,
  runtimeVersion = getDshRuntimeVersion(),
): void {
  const dependencies = readProfileDependencies(projectDir)
  for (const packageName of SELF_UPDATABLE_BUNDLED_OPTIONAL) {
    const layerIndex = profile.layers.findIndex(layer => layer.packageName === packageName)
    if (layerIndex < 0) continue
    const verified = readVerifiedSelfUpdatableBundle(projectDir, packageName, installAnchor, runtimeVersion, dependencies)
    if (verified === undefined) continue
    profile.layers[layerIndex] = {
      packageName,
      packageDir: verified.packageDir,
      patchPaths: verified.patchPaths,
      patches: verified.patches,
    }
  }
}

function syncAgentsAnywhereOverlay(profile: Profile, _home: string, _installAnchor: string): void {
  // Legacy v2 bridge has been retired; keep an empty patch file because the Host passes this path to DSH.
  const path = join(profile.dir, 'desktop-next.cordis.patch.json')
  const text = '[]\n'
  if (readPrivateFile(path) !== text) atomicText(path, text)
}

/** Recompose Next's own layer before user/global patches on every manager or HMR read. */
export function readNextProfilePatches(projectDir: string, home: string, overlays: readonly string[], profilePatches?: readonly Profile['patches'][number][]) {
  const profile = loadProfileDirectory('dsh-plugin-desktop-beta', projectDir, NEXT_PACKAGE, { userLayer: false })
  applyManagedTokensAnywhereLayer(profile, projectDir)
  applySelfUpdatedBundleLayers(profile, projectDir, NEXT_PACKAGE)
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

/**
 * Host-side runtime guard for `pluginManager` against Windows file locks (#1925).
 *
 * 1. Tracks whether the running Host process loaded any native `.node` addon from the
 *    active Profile's `node_modules` via `process.dlopen`.
 * 2. On Windows, when a Profile native addon is loaded, defers `removeBundle`,
 *    `updateBundle`, and follow-up `installBundle` calls into `.dsh-desktop-pending-ops.json`
 *    so pnpm runs before the next Host boot instead of destroying files in place.
 * 3. Always snapshots and restores `package.json` / `pnpm-lock.yaml` (and sweeps leftover
 *    `*_tmp_*` staging directories) whenever `removeBundle` fails on any platform, preventing
 *    the half-damaged state where `dsh.profile.bundles` is removed while `dependencies` stays.
 */
import { readFileSync, realpathSync, rmSync } from 'node:fs'
import { basename, join, posix as posixPath, win32 as win32Path } from 'node:path'
import { parseInstallSpec, pinnedGitOrigin } from '@deepseek-ai/dsh-plugin-manager'
import type {
  BundleInfo,
  ChangeResult,
  InstallBundleOptions,
  ManagementError,
  PluginUpdateResult,
  UpdateBundleOptions,
} from '@deepseek-ai/dsh-plugin-manager'
import type { LogInput } from '../log-record.ts'
import {
  cleanupPnpmTempDirs,
  enqueuePendingPluginOp,
  isWindowsFileLockMessage,
  readPendingPluginOps,
} from '../pending-plugin-ops.ts'
import { compareSemver } from '../plugin-updates.ts'
import { atomicText } from '../private-files.ts'

const SNAPSHOT_FILES = ['package.json', 'pnpm-lock.yaml'] as const

const wrappedManagers = new WeakSet<object>()

export interface ProfileNativeAddonTracker {
  hasLoaded(): boolean
  loaded(): readonly string[]
  dispose(): void
}

export interface DlopenTarget {
  dlopen: (...args: unknown[]) => unknown
}

export interface NativeAddonTrackerOptions {
  readonly platform?: NodeJS.Platform
  readonly dlopenTarget?: DlopenTarget
}

export interface GuardedPluginManager {
  listing?: (only?: ReadonlySet<string>) => BundleInfo[]
  removeBundle?: (name: string) => Promise<ChangeResult>
  updateBundle?: (name: string, version: string, options?: UpdateBundleOptions) => Promise<PluginUpdateResult>
  installBundle?: (spec: string, options?: InstallBundleOptions) => Promise<ChangeResult>
  checkRegistryUpdate?: (name: string, version: string, options?: UpdateBundleOptions) => Promise<{
    spec: string
    registry: string | null | undefined
    saveExact: boolean
  } | ManagementError>
  planGitUpdate?: (name: string, origin: string, options?: UpdateBundleOptions) => {
    spec: string
    registry: string | null | undefined
    saveExact: boolean
  } | ManagementError
  installedFrom?: Map<string, string | null>
  configuredRegistries?: { readonly registry: string | null }
}

export interface PluginManagerLockGuardOptions {
  readonly pluginManager: GuardedPluginManager
  readonly profileDir: string
  readonly nativeAddons: ProfileNativeAddonTracker
  readonly platform?: NodeJS.Platform
  readonly now?: () => Date
  readonly log?: (input: LogInput) => void
}

type FileSnapshot = Map<string, string | undefined>

function normalizePath(value: string, platform: NodeJS.Platform): string {
  const pathApi = platform === 'win32' ? win32Path : posixPath
  const resolved = pathApi.resolve(value).replaceAll('\\', '/')
  const trimmed = (/^[a-zA-Z]:\/$/u.test(resolved) || resolved === '/')
    ? resolved
    : resolved.replace(/\/+$/u, '')
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

function tryRealpath(value: string): string | undefined {
  try {
    return realpathSync(value)
  } catch {
    return undefined
  }
}

/**
 * Wrap `process.dlopen` to observe native `.node` addons loaded from `<profileDir>/node_modules`.
 * Only successful loads are recorded so failed probes do not spuriously defer operations.
 */
export function installProfileNativeAddonTracker(
  profileDir: string,
  options: NativeAddonTrackerOptions = {},
): ProfileNativeAddonTracker {
  const platform = options.platform ?? process.platform
  const dlopenTarget = options.dlopenTarget ?? (process as unknown as DlopenTarget)
  const modulesDir = platform === 'win32'
    ? win32Path.join(profileDir, 'node_modules')
    : posixPath.join(profileDir, 'node_modules')

  const prefixes = new Set<string>([normalizePath(modulesDir, platform)])
  let resolvedRealModules = false
  const refreshRealModules = (): void => {
    if (resolvedRealModules) return
    const real = tryRealpath(modulesDir)
    if (real !== undefined) {
      prefixes.add(normalizePath(real, platform))
      resolvedRealModules = true
    }
  }
  if (platform === process.platform) refreshRealModules()

  const loadedSet = new Set<string>()
  const originalDlopen = dlopenTarget.dlopen

  const isInsideProfileModules = (candidate: string): boolean => {
    if (platform === process.platform) refreshRealModules()
    const normalized = normalizePath(candidate, platform)
    for (const prefix of prefixes) {
      if (normalized.startsWith(`${prefix}/`)) return true
    }
    if (platform === process.platform) {
      const real = tryRealpath(candidate)
      if (real !== undefined) {
        const normalizedReal = normalizePath(real, platform)
        for (const prefix of prefixes) {
          if (normalizedReal.startsWith(`${prefix}/`)) return true
        }
      }
    }
    return false
  }

  const wrappedDlopen = function (this: unknown, ...args: unknown[]): unknown {
    const result = originalDlopen.apply(this, args)
    const filename = args[1]
    if (typeof filename === 'string' && filename.length > 0 && isInsideProfileModules(filename)) {
      loadedSet.add(filename)
    }
    return result
  }

  dlopenTarget.dlopen = wrappedDlopen

  return {
    hasLoaded: () => loadedSet.size > 0,
    loaded: () => [...loadedSet],
    dispose: () => {
      if (dlopenTarget.dlopen === wrappedDlopen) {
        dlopenTarget.dlopen = originalDlopen
      }
    },
  }
}

export function isWindowsFileLockChangeResult(result: ChangeResult | undefined): boolean {
  if (!result) return false
  const output = result.packageResult?.output ?? ''
  const diagnostic = result.error?.diagnostic ?? ''
  return isWindowsFileLockMessage(output) || isWindowsFileLockMessage(diagnostic)
}

function readOptionalText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export function snapshotProfileFiles(profileDir: string): FileSnapshot {
  const snapshot: FileSnapshot = new Map()
  for (const file of SNAPSHOT_FILES) {
    snapshot.set(file, readOptionalText(join(profileDir, file)))
  }
  return snapshot
}

export function restoreProfileFilesIfChanged(profileDir: string, snapshot: FileSnapshot): boolean {
  let restored = false
  for (const [file, content] of snapshot) {
    const target = join(profileDir, file)
    if (content === undefined) {
      if (readOptionalText(target) !== undefined) {
        rmSync(target, { force: true })
        restored = true
      }
    } else if (readOptionalText(target) !== content) {
      atomicText(target, content)
      restored = true
    }
  }
  return restored
}

function inferBundleName(spec: string, options?: InstallBundleOptions): string | undefined {
  if (typeof options?.expected?.name === 'string' && options.expected.name.length > 0) {
    return options.expected.name
  }
  try {
    const parsed = parseInstallSpec(spec)
    return parsed.kind === 'registry' ? parsed.name : undefined
  } catch {
    return undefined
  }
}

function deferRestartChangeResult(
  stage: ChangeResult['stage'],
  target: string,
  extras?: Partial<Pick<ChangeResult, 'bundle' | 'version' | 'enabled'>>,
): ChangeResult {
  return {
    changed: false,
    application: 'restart-required',
    restartReason: 'host-module',
    stage,
    target,
    ...extras,
  }
}

export function installPluginManagerLockGuard(options: PluginManagerLockGuardOptions): void {
  const { pluginManager, profileDir, nativeAddons } = options
  if (wrappedManagers.has(pluginManager)) return
  wrappedManagers.add(pluginManager)

  const platform = options.platform ?? process.platform
  const now = options.now ?? (() => new Date())
  const log = options.log

  let updateDepth = 0

  const preferredRegistryFor = (name: string): string | null => {
    if (pluginManager.installedFrom?.has(name)) {
      return pluginManager.installedFrom.get(name) ?? null
    }
    return pluginManager.configuredRegistries?.registry ?? null
  }

  const addonNames = (): string => nativeAddons.loaded().map(path => basename(path)).slice(0, 8).join(', ')

  const findListedBundle = (name: string): BundleInfo | undefined => {
    try {
      return pluginManager.listing?.(new Set([name])).find(item => item.name === name)
    } catch {
      return undefined
    }
  }

  const originalRemoveBundle = typeof pluginManager.removeBundle === 'function'
    ? pluginManager.removeBundle.bind(pluginManager)
    : undefined
  const originalUpdateBundle = typeof pluginManager.updateBundle === 'function'
    ? pluginManager.updateBundle.bind(pluginManager)
    : undefined
  const originalInstallBundle = typeof pluginManager.installBundle === 'function'
    ? pluginManager.installBundle.bind(pluginManager)
    : undefined

  if (originalRemoveBundle) {
    pluginManager.removeBundle = async (name: string): Promise<ChangeResult> => {
      if (platform === 'win32' && updateDepth === 0 && nativeAddons.hasLoaded()) {
        const bundle = findListedBundle(name)
        if (bundle !== undefined && bundle.removable === true && bundle.installed === true) {
          enqueuePendingPluginOp(profileDir, {
            kind: 'remove',
            name,
            registry: preferredRegistryFor(name),
            queuedAt: now().toISOString(),
            reason: 'native-addon-lock',
          })
          log?.({
            source: 'host.plugins',
            event: 'operation.deferred',
            level: 'info',
            message: `Deferred plugin remove ${name} until restart (native addon loaded in Host)`,
            fields: {
              stage: 'remove',
              target: name,
              reason: 'native-addon-lock',
              addons: addonNames(),
            },
          })
          return deferRestartChangeResult('remove', name)
        }
        return originalRemoveBundle(name)
      }

      const snapshot = snapshotProfileFiles(profileDir)
      const result = await originalRemoveBundle(name)
      if (result.application === 'failed') {
        restoreProfileFilesIfChanged(profileDir, snapshot)
        cleanupPnpmTempDirs(profileDir)
        if (platform === 'win32' && updateDepth === 0 && isWindowsFileLockChangeResult(result)) {
          enqueuePendingPluginOp(
            profileDir,
            {
              kind: 'remove',
              name,
              registry: preferredRegistryFor(name),
              queuedAt: now().toISOString(),
              reason: 'windows-file-lock',
            },
            { cleanupTmpDirs: true, needsRepairInstall: true },
          )
          log?.({
            source: 'host.plugins',
            event: 'operation.deferred',
            level: 'warn',
            message: `Plugin remove ${name} hit a Windows file lock; restored manifest and deferred until restart`,
            fields: {
              stage: 'remove',
              target: name,
              reason: 'windows-file-lock',
            },
          })
          return deferRestartChangeResult('remove', name)
        }
        return { ...result, changed: false }
      }
      return result
    }
  }

  if (originalUpdateBundle) {
    pluginManager.updateBundle = async (
      name: string,
      version: string,
      updateOptions?: UpdateBundleOptions,
    ): Promise<PluginUpdateResult> => {
      const snapshot = snapshotProfileFiles(profileDir)
      const bundle = findListedBundle(name)

      if (platform === 'win32' && nativeAddons.hasLoaded()) {
        const eligible = bundle !== undefined
          && bundle.installed === true
          && bundle.availability === 'profile'
          && bundle.official !== true
          && typeof bundle.version === 'string'
          && bundle.readOnlyReason === undefined
          && (bundle.update === 'registry' || bundle.update === 'git')
          && compareSemver(version, bundle.version) === 1

        if (!eligible) {
          return originalUpdateBundle(name, version, updateOptions)
        }

        let planned: { spec: string; registry: string | null | undefined; saveExact: boolean } | ManagementError | undefined
        if (bundle.update === 'registry' && typeof pluginManager.checkRegistryUpdate === 'function') {
          planned = await pluginManager.checkRegistryUpdate(name, version, updateOptions)
        } else if (
          bundle.update === 'git'
          && typeof bundle.source === 'string'
          && typeof pluginManager.planGitUpdate === 'function'
        ) {
          const origin = pinnedGitOrigin(bundle.source)
          if (origin !== undefined) {
            planned = pluginManager.planGitUpdate(name, origin, updateOptions)
          }
        }

        if (planned !== undefined && 'code' in planned) {
          return {
            from: bundle.version!,
            to: version,
            step: 'check',
            result: {
              changed: false,
              application: 'failed',
              stage: 'install',
              target: name,
              error: planned,
            },
          }
        }

        const fallbackSpec = bundle.update === 'git' ? updateOptions?.spec : `${name}@${version}`
        const spec = planned?.spec ?? fallbackSpec
        if (spec === undefined || spec.length === 0) {
          return originalUpdateBundle(name, version, updateOptions)
        }
        const registry = planned !== undefined
          ? (planned.registry ?? null)
          : (updateOptions?.registry !== undefined ? updateOptions.registry : preferredRegistryFor(name))
        const saveExact = planned?.saveExact ?? (bundle.update !== 'git')

        enqueuePendingPluginOp(profileDir, {
          kind: 'update',
          name,
          fromVersion: bundle.version!,
          toVersion: version,
          spec,
          registry,
          saveExact,
          enabled: bundle.enabled === true,
          ...(updateOptions?.approvedBuilds ? { approvedBuilds: [...updateOptions.approvedBuilds] } : {}),
          queuedAt: now().toISOString(),
          reason: 'native-addon-lock',
        })
        log?.({
          source: 'host.plugins',
          event: 'operation.deferred',
          level: 'info',
          message: `Deferred plugin update ${name} (${bundle.version!} -> ${version}) until restart (native addon loaded in Host)`,
          fields: {
            stage: 'install',
            target: name,
            fromVersion: bundle.version!,
            toVersion: version,
            reason: 'native-addon-lock',
            addons: addonNames(),
          },
        })
        return {
          from: bundle.version!,
          to: version,
          step: 'install',
          result: deferRestartChangeResult('install', spec, { bundle: name, version }),
        }
      }

      updateDepth += 1
      let outcome: PluginUpdateResult
      try {
        outcome = await originalUpdateBundle(name, version, updateOptions)
      } finally {
        updateDepth -= 1
      }

      if (outcome.step === 'remove' && outcome.result.application === 'failed') {
        restoreProfileFilesIfChanged(profileDir, snapshot)
        cleanupPnpmTempDirs(profileDir)
      }

      const locked = platform === 'win32'
        && outcome.step !== 'check'
        && (
          isWindowsFileLockChangeResult(outcome.result)
          || (outcome.restore !== undefined && isWindowsFileLockChangeResult(outcome.restore))
        )
      if (locked) {
        restoreProfileFilesIfChanged(profileDir, snapshot)
        cleanupPnpmTempDirs(profileDir)
        const spec = bundle?.update === 'git' && typeof updateOptions?.spec === 'string'
          ? updateOptions.spec
          : `${name}@${version}`
        const saveExact = bundle?.update !== 'git'
        const registry = updateOptions?.registry !== undefined ? updateOptions.registry : preferredRegistryFor(name)
        const enabled = bundle?.enabled !== false
        const fromVersion = outcome.from || bundle?.version || ''
        enqueuePendingPluginOp(
          profileDir,
          {
            kind: 'update',
            name,
            fromVersion,
            toVersion: version,
            spec,
            registry,
            saveExact,
            enabled,
            ...(updateOptions?.approvedBuilds ? { approvedBuilds: [...updateOptions.approvedBuilds] } : {}),
            queuedAt: now().toISOString(),
            reason: 'windows-file-lock',
          },
          { cleanupTmpDirs: true, needsRepairInstall: true },
        )
        log?.({
          source: 'host.plugins',
          event: 'operation.deferred',
          level: 'warn',
          message: `Plugin update ${name} (${fromVersion} -> ${version}) hit a Windows file lock; restored manifest and deferred until restart`,
          fields: {
            stage: 'install',
            target: name,
            fromVersion,
            toVersion: version,
            reason: 'windows-file-lock',
          },
        })
        return {
          from: fromVersion,
          to: version,
          step: 'install',
          result: deferRestartChangeResult('install', spec, { bundle: name, version }),
        }
      }

      return outcome.step === 'remove' && outcome.result.application === 'failed'
        ? { ...outcome, result: { ...outcome.result, changed: false } }
        : outcome
    }
  }

  if (originalInstallBundle) {
    pluginManager.installBundle = async (
      spec: string,
      installOptions?: InstallBundleOptions,
    ): Promise<ChangeResult> => {
      if (updateDepth > 0) {
        return originalInstallBundle(spec, installOptions)
      }

      const inferredName = inferBundleName(spec, installOptions)
      if (platform === 'win32' && nativeAddons.hasLoaded() && inferredName !== undefined) {
        const queued = readPendingPluginOps(profileDir)
        const hasQueuedRemove = queued?.operations.some(
          op => op.kind === 'remove' && op.name === inferredName,
        ) === true
        if (hasQueuedRemove) {
          enqueuePendingPluginOp(profileDir, {
            kind: 'install',
            spec,
            name: inferredName,
            registry: installOptions?.registry ?? null,
            saveExact: installOptions?.saveExact === true,
            enabled: installOptions?.enabled !== false,
            ...(installOptions?.approvedBuilds ? { approvedBuilds: [...installOptions.approvedBuilds] } : {}),
            queuedAt: now().toISOString(),
            reason: 'native-addon-lock',
          })
          log?.({
            source: 'host.plugins',
            event: 'operation.deferred',
            level: 'info',
            message: `Deferred plugin install ${inferredName} until restart (queued after deferred remove)`,
            fields: {
              stage: 'install',
              target: inferredName,
              reason: 'native-addon-lock',
              addons: addonNames(),
            },
          })
          return deferRestartChangeResult('install', spec, {
            bundle: inferredName,
            ...(installOptions?.expected?.version ? { version: installOptions.expected.version } : {}),
            enabled: installOptions?.enabled !== false,
          })
        }
      }

      const snapshot = snapshotProfileFiles(profileDir)
      const result = await originalInstallBundle(spec, installOptions)
      if (result.application === 'failed' && platform === 'win32' && isWindowsFileLockChangeResult(result)) {
        restoreProfileFilesIfChanged(profileDir, snapshot)
        cleanupPnpmTempDirs(profileDir)
        enqueuePendingPluginOp(
          profileDir,
          {
            kind: 'install',
            spec,
            ...(inferredName ? { name: inferredName } : {}),
            registry: installOptions?.registry ?? null,
            saveExact: installOptions?.saveExact === true,
            enabled: installOptions?.enabled !== false,
            ...(installOptions?.approvedBuilds ? { approvedBuilds: [...installOptions.approvedBuilds] } : {}),
            queuedAt: now().toISOString(),
            reason: 'windows-file-lock',
          },
          { cleanupTmpDirs: true, needsRepairInstall: true },
        )
        log?.({
          source: 'host.plugins',
          event: 'operation.deferred',
          level: 'warn',
          message: `Plugin install ${inferredName ?? spec} hit a Windows file lock; restored manifest and deferred until restart`,
          fields: {
            stage: 'install',
            target: inferredName ?? spec,
            reason: 'windows-file-lock',
          },
        })
        return deferRestartChangeResult('install', spec, {
          ...(inferredName ? { bundle: inferredName } : {}),
          ...(installOptions?.expected?.version ? { version: installOptions.expected.version } : {}),
          enabled: installOptions?.enabled !== false,
        })
      }

      return result
    }
  }
}

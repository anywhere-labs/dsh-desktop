/** Shared Web profile runner, hosted by an Electron Node-mode child. */
import { configureHostLogging, hostHealth, hostLog, hostOperation, hostReady } from './logging.ts'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadLayeredEnv } from '@deepseek-ai/dsh-app-boot'
import * as textureHost from '#desktop-textures/host'
import type {} from '@deepseek-ai/dsh-shared-texture'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-hmr'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { installOfficeSkillResolution, installOfficialCuaResolution, hostLaunchUrl, hostOperationDiagnostics, installHostFileDragResources, webIndexInjections } from '../upstream-family.ts'
import { DSH_MARKET_PACKAGE, loadNextProfile, NEXT_PACKAGE, readActiveSelfUpdatedBundleVersion, readNextProfilePatches, TOKENS_ANYWHERE_PACKAGE } from '../profiles.ts'
import { confirmTokensAnywhereBoot, readActiveTokensAnywhereVersion } from '../plugin-updates.ts'
import { bundledPnpmInvocation } from '../bundled-pnpm.ts'
import { configureNextBrowserAccess } from '../desktop-browser-access.ts'
import { parsePreferences } from '../desktop-preferences.ts'
import { atomicJson } from '../private-files.ts'
import type NextWebServer from '../webserver.ts'
import { disableAsarArchiveView } from '../asar-archive-policy.ts'
import { maskSecrets } from '../mask-secrets.ts'
import { MEMORY_SAMPLE_INTERVAL_MS, hostMemoryUsage } from '../memory-monitor.ts'
import { parseSystemProxyProbe, SYSTEM_PROXY_ENV, withSystemProxy } from '../system-proxy.ts'
import { watchPlatformLogin, type PlatformLoginAccount } from './platform-login.ts'
import { installPlatformSessionPublisher } from './platform-session.ts'
import { installAgentPresetResolution } from './agent-preset.ts'
import { installCuaDriverResolution } from './cua-driver.ts'
import { installOfficeEngineResolution } from './office-engine.ts'
import { installMeshcallRouterResolution } from './meshcall-router.ts'
import { installSharpWasmResolution } from './sharp-wasm.ts'
import { installSkillBadgeResolution } from './skill-badge.ts'
import { formatFatalDiagnostic } from './fatal-diagnostic.ts'
import { resolveOfficeConfig } from './office.ts'
import { PluginSummary, recordSkippedBundles } from './plugin-summary.ts'
import { readLoaderInventory } from './official-diagnostics.ts'
import { installDesktopQuitInspection } from './quit-inspection.ts'
import { installPluginManagerLockGuard, installProfileNativeAddonTracker } from './plugin-manager-lock-guard.ts'
import { readStartupEntries } from './startup-entries.ts'

export async function main(): Promise<void> {
  // The Host lists and reads user workspaces; see asar-archive-policy.ts.
  disableAsarArchiveView(import.meta.url)
  const runtimeDir = process.argv[2]
  const projectDir = process.argv[3]
  const primaryRuntime = process.argv[4]
  const home = process.env.DSH_HOME
  if (!runtimeDir || !projectDir || !home || !process.send) throw new Error('Next Host requires runtime, profile, home and IPC')
  const safeMode = process.env.DSH_SAFE_MODE === '1'
  delete process.env.DSH_SAFE_MODE
  // The Office engine runs as a native child process, so an archived payload resolves it to its unpacked copy.
  installOfficeEngineResolution(runtimeDir)
  installOfficeSkillResolution(runtimeDir)
  // The Creator preset reads its skills through the Host's filesystem service, which cannot stat inside the archive.
  installAgentPresetResolution(runtimeDir)
  // The computer-use driver hands its library path to the system loader, which reads no archive.
  installCuaDriverResolution(runtimeDir)
  installOfficialCuaResolution(runtimeDir)
  // The badge skill tells the model to take its PNG from the directory it announces, which shells and the Host's filesystem service cannot read inside the archive.
  installSkillBadgeResolution(runtimeDir)
  // Linux sharp must not load its native backends beside the GLib Electron links; it runs its WebAssembly build instead.
  installSharpWasmResolution(runtimeDir)
  // Resolve packaged meshcall-router packages from app.asar.unpacked via module hooks rather than
  // mutating global MESHCALL_ROUTER_BINARY, so detached child apps never lock DSH's installation folder.
  installMeshcallRouterResolution(runtimeDir)
  const preferences = parsePreferences(JSON.parse(process.env.DSH_NEXT_PREFERENCES ?? '{}'))
  configureHostLogging(preferences)
  hostLog({ source: 'host', event: 'process.start', fields: { profile: basename(projectDir), node: process.version } })
  const trustedHosts = JSON.parse(process.env.DSH_NEXT_TRUSTED_HOSTS ?? '[]') as unknown
  if (!Array.isArray(trustedHosts) || trustedHosts.some(host => typeof host !== 'string')) throw new Error('Invalid Next trusted hosts')
  const systemProxy = parseSystemProxyProbe(process.env[SYSTEM_PROXY_ENV])
  configureNextBrowserAccess(process.env.DSH_NEXT_NATIVE_TOKEN, preferences.browserAccess)
  delete process.env.DSH_NEXT_NATIVE_TOKEN
  delete process.env.DSH_NEXT_PREFERENCES
  delete process.env.DSH_NEXT_TRUSTED_HOSTS
  delete process.env[SYSTEM_PROXY_ENV]
  const packageManager = safeMode ? undefined : bundledPnpmInvocation(runtimeDir)
  const profile = loadNextProfile(projectDir, home, NEXT_PACKAGE, packageManager)
  recordSkippedBundles(profile.skippedBundles, hostLog)
  const office = safeMode ? undefined : resolveOfficeConfig(runtimeDir, primaryRuntime, home)
  const runtimePatch = join(projectDir, 'desktop-next.runtime.patch.json')
  atomicJson(runtimePatch, [
    { id: 'desktop-next-webserver', config: { host: '127.0.0.1', port: preferences.port } },
    { id: 'connection', config: { trustedHosts } },
    ...(office ? [
      { id: 'workspace-dependencies', disabled: false, config: office },
      { id: 'skill-office', config: { pythonEnvironment: 'workspace-dependencies' } },
    ] : []),
  ])
  // runProfile installs the outbound proxy policy from this environment before any plugin mounts.
  const { environment, resolution: proxy } = withSystemProxy(loadLayeredEnv('dsh-plugin-desktop-beta'), systemProxy, trustedHosts as string[])
  // One line on every start, direct included: a connectivity report cannot be answered without it.
  for (const line of [proxy.summary, ...proxy.diagnostics]) process.stderr.write(`dsh-plugin-desktop-beta: ${maskSecrets(line)}\n`)
  const send = (value: object): Promise<void> => new Promise((resolveSend, reject) => {
    if (!process.connected || !process.send) return resolveSend()
    process.send(value, error => error ? reject(error) : resolveSend())
  })
  // Announced before the profile starts, so a startup failure and this run's plugin operations share one run identity.
  const operations = hostOperationDiagnostics?.(send, (key, active) => { hostHealth.activity(key, active) })
  const nativeAddons = safeMode ? undefined : installProfileNativeAddonTracker(projectDir)
  const application = runProfile({
    environment, profile: basename(projectDir),
    resolvedProfile: { profile, installAnchor: NEXT_PACKAGE,
      readPatches: profilePatches => readNextProfilePatches(projectDir, home,
        [join(runtimeDir, 'host.cordis.patch.yml'), join(projectDir, 'desktop-next.cordis.patch.json'), runtimePatch], profilePatches) },
    patchFiles: [join(runtimeDir, 'host.cordis.patch.yml'), join(projectDir, 'desktop-next.cordis.patch.json'), runtimePatch], args: ['--no-open', '--port', String(preferences.port)],
    packageManager,
  })
  // Native file drags borrow only the workspace files this Host authorizes, where the followed DSH release drags
  // files natively; the requests may arrive while the profile still starts.
  const dragResources = installHostFileDragResources?.(application, send)
  // Memory evidence for the Desktop's incident snapshots. Pushed rather than requested, so a Host too
  // busy or too short of memory to answer still leaves its last reading behind (#1511).
  const memory = setInterval(() => {
    try { void send({ type: 'memory', ...hostMemoryUsage(process.memoryUsage()), eventLoopUtilization: hostHealth.sample() }).catch(() => {}) }
    catch { /* A failed reading drops only this sample. */ }
  }, MEMORY_SAMPLE_INTERVAL_MS)
  memory.unref()
  let stopping: Promise<void> | undefined
  const accountWatch = new AbortController()
  const stop = (): Promise<void> => stopping ??= (async () => {
    const end = hostOperation('host', 'shutdown')
    clearInterval(memory)
    hostHealth.stop()
    accountWatch.abort()
    nativeAddons?.dispose()
    await dragResources?.stop()
    const running = await application.catch(() => undefined)
    try { await running?.shutdown.shutdown(0); end() } catch (error) { end(error); throw error }
    await send({ type: 'shutdown-complete' })
    if (process.connected) process.disconnect()
    // A handle a disposed plugin left open would otherwise keep the Host alive past the shell's graceful deadline.
    // A Host whose startup failed keeps the exit code fatal() set, as upstream Desktop's Host does.
    if (running !== undefined) process.exit(0)
  })()
  /** Answers the shell's quit confirmation once the profile has booted. */
  let quitInspection: ReturnType<typeof installDesktopQuitInspection> | undefined
  process.on('message', (value: unknown) => {
    if (dragResources?.receive(value) === true) return
    if (typeof value === 'object' && value !== null && 'type' in value && value.type === 'logging-config') {
      const request = value as { requestId?: unknown; developerLogging?: unknown; logLevel?: unknown }
      if (!Number.isSafeInteger(request.requestId) || typeof request.developerLogging !== 'boolean' || !['debug', 'info', 'warn', 'error'].includes(String(request.logLevel))) return
      configureHostLogging({ developerLogging: request.developerLogging, logLevel: request.logLevel as typeof preferences.logLevel })
      void send({ type: 'logging-config', requestId: request.requestId }).catch(fatal)
      return
    }
    if (typeof value === 'object' && value !== null && 'type' in value && value.type === 'shutdown') void stop().catch(fatal)
    if (typeof value === 'object' && value !== null && 'type' in value && value.type === 'startup-entries') {
      // The shell asks while the profile still starts; the answer names what holds `loader.await()`.
      const query = value as { requestId?: unknown }
      if (!Number.isSafeInteger(query.requestId)) return
      let answer: object
      try {
        const entries = readStartupEntries()
        answer = entries === undefined ? { error: 'The Host has not started loading plugins yet' } : { entries }
      } catch (error) { answer = { error: `Could not read the Loader: ${String(error)}` } }
      void send({ type: 'startup-entries', requestId: query.requestId, ...answer }).catch(fatal)
      return
    }
    if (typeof value === 'object' && value !== null && 'type' in value && value.type === 'quit-inspection') {
      const query = value as { requestId?: unknown }
      if (!Number.isSafeInteger(query.requestId)) return
      void (async () => {
        try {
          if (stopping !== undefined || quitInspection === undefined) throw new Error('desktop quit: Host is unavailable')
          await send({ type: 'quit-inspection', requestId: query.requestId, ...await quitInspection() })
        } catch (error) {
          // The shell treats an unknown state as interruptible work and asks before quitting.
          await send({ type: 'quit-inspection', requestId: query.requestId, activeTasks: true, scheduledTasks: false,
            error: error instanceof Error ? error.message : String(error) })
        }
      })().catch(fatal)
      return
    }
    if (typeof value === 'object' && value !== null && 'type' in value && value.type === 'hot-reload') {
      const query = value as { requestId?: unknown }
      if (!Number.isSafeInteger(query.requestId)) return
      void application.then(async ({ ctx }) => {
        if (stopping) throw new Error('Next Host is stopping')
        const hmr = ctx.get('hmr')
        if (hmr === undefined) {
          await send({ type: 'hot-reload', requestId: query.requestId, applied: false, warnings: [], pendingCount: 0 })
          return
        }
        const end = hostOperation('host', 'hot-reload')
        try {
          const reconciliation = await hmr.runExclusive(() => hmr.reconcileProfile())
          const warnings = reconciliation.warnings.map(warning => maskSecrets(String(warning)))
          const pendingCount = reconciliation.pending.length
          const restartReason = reconciliation.restartReason
          end(undefined, { warnings: warnings.length, pendingCount, restartReason: restartReason ?? null })
          await send({
            type: 'hot-reload',
            requestId: query.requestId,
            applied: true,
            warnings,
            pendingCount,
            ...(restartReason === undefined ? {} : { restartReason }),
          })
        } catch (error) {
          end(error)
          throw error
        }
      }).catch(async error => {
        const message = maskSecrets(error instanceof Error ? error.message : String(error))
        await send({ type: 'hot-reload', requestId: query.requestId, applied: false, warnings: [], pendingCount: 0, error: message })
      }).catch(fatal)
      return
    }
    if (typeof value === 'object' && value !== null && 'type' in value && value.type === 'injections') {
      // dsh 0.1.7 serves the boot graph as revision-addressed combo bundles, and registering a
      // plugin rebuilds that table. A document reloading against the table captured at startup
      // would request bundles the Web server no longer publishes, so the answer is collected now.
      const query = value as { requestId?: unknown }
      if (!Number.isSafeInteger(query.requestId)) return
      void application.then(async ({ ctx }) => {
        if (stopping) throw new Error('Next Host is stopping')
        await send({ type: 'injections', requestId: query.requestId, injections: webIndexInjections(ctx) })
      }).catch(async () => { await send({ type: 'injections', requestId: query.requestId, error: 'Could not collect Web boot injections' }) }).catch(fatal)
      return
    }
    if (typeof value !== 'object' || value === null || !('type' in value) || value.type !== 'browser-access') return
    const request = value as { requestId?: unknown; enabled?: unknown }
    if (!Number.isSafeInteger(request.requestId) || typeof request.enabled !== 'boolean') return
    const enabled = request.enabled
    void application.then(async ({ ctx }) => {
      if (stopping) throw new Error('Next Host is stopping')
      ;(ctx.webServer as NextWebServer).setBrowserAccess(enabled)
      await send({ type: 'browser-access', requestId: request.requestId })
    }).catch(async () => { await send({ type: 'browser-access', requestId: request.requestId, error: 'Could not update browser access' }) }).catch(fatal)
  })
  process.once('disconnect', () => { void stop().catch(fatal) })
  const { ctx } = await application
  const frameReceiver = process.argv.indexOf('--frame-receiver-path')
  if (!stopping && frameReceiver >= 0) {
    ctx.provide('desktopFrameReceiver', { path: process.argv[frameReceiver + 1]! })
    await ctx.plugin(textureHost)
  }
  operations?.observe(ctx)
  if (!stopping) quitInspection = installDesktopQuitInspection(ctx)
  // The shell signs the official account plugin's embedded Platform pages (top-up, usage) in with this grant.
  if (!stopping) installPlatformSessionPublisher(ctx, (session) => { void send({ type: 'platform-session', session }).catch(() => {}) })
  // The runtime patch above mounts Office from the bundled payload; a development tree without a prepared payload runs without it.
  if (!safeMode && office === undefined) hostLog({ source: 'host', event: 'office.unavailable', level: 'warn', fields: { source: primaryRuntime } })
  const missingCore = ['storageDomain', 'workspaceRegistry', 'sessionController'].filter(name => ctx.get(name) === undefined)
  if (missingCore.length > 0) {
    throw new Error(`Desktop core services unavailable: ${missingCore.join(', ')}. Check plugin compatibility and startup errors in the recovery report.`)
  }
  if (!safeMode) {
    let tokensAnywhereHealthy = !profile.skippedBundles.some(bundle => bundle.packageName === TOKENS_ANYWHERE_PACKAGE)
    if (tokensAnywhereHealthy && ctx.get('loader')) {
      try {
        const entries = await readLoaderInventory(ctx)
        const taEntries = entries.filter(entry => entry.enabled && entry.moduleName === TOKENS_ANYWHERE_PACKAGE)
        if (taEntries.some(entry => entry.fiberPhase === 'failed' || entry.fiberPhase === null)) {
          tokensAnywhereHealthy = false
        }
      } catch {
        // If inventory cannot be read, rely on skippedBundles check above.
      }
    }
    if (tokensAnywhereHealthy) {
      confirmTokensAnywhereBoot({ home, profileName: basename(projectDir) })
    } else {
      hostLog({ source: 'host.plugins', event: 'tokens-anywhere.override-unconfirmed', level: 'warn',
        message: 'Tokens Anywhere failed to activate cleanly; managed override remains unconfirmed for rollback on next start' })
    }
    const pluginManager = ctx.get('pluginManager') as {
      listing?: (only?: Set<string>) => Array<Record<string, unknown>>
    } | undefined
    if (pluginManager && typeof pluginManager.listing === 'function') {
      const originalListing = pluginManager.listing.bind(pluginManager)
      pluginManager.listing = (only?: Set<string>) => originalListing(only).map((bundle) => {
        if (bundle.name === TOKENS_ANYWHERE_PACKAGE) {
          const activeVersion = readActiveTokensAnywhereVersion(projectDir, NEXT_PACKAGE)
          return activeVersion ? { ...bundle, version: activeVersion } : bundle
        }
        if (bundle.name === DSH_MARKET_PACKAGE) {
          const activeVersion = readActiveSelfUpdatedBundleVersion(projectDir, DSH_MARKET_PACKAGE, NEXT_PACKAGE)
          return activeVersion ? { ...bundle, version: activeVersion } : bundle
        }
        return bundle
      })
    }
    const installLockGuard = (manager: unknown): void => {
      if (!manager || typeof manager !== 'object' || nativeAddons === undefined) return
      installPluginManagerLockGuard({
        pluginManager: manager as Parameters<typeof installPluginManagerLockGuard>[0]['pluginManager'],
        profileDir: projectDir,
        nativeAddons,
        log: hostLog,
      })
    }
    installLockGuard(ctx.get('pluginManager'))
    ctx.inject(['pluginManager'], (scope) => {
      installLockGuard(scope.get('pluginManager'))
    })
  }
  hostLog({ source: 'host', event: 'process.ready' })
  await send({ type: 'ready', url: hostLaunchUrl(ctx, `http://127.0.0.1:${ctx.webServer.port}`),
    injections: webIndexInjections(ctx) })
  hostReady(ctx)
  // Whatever the logging setting: which enabled plugins failed, never loaded or still wait, now and after each change.
  const plugins = new PluginSummary(hostLog)
  plugins.observe(ctx)
  void plugins.summarize(ctx, 'ready')
  const account = ctx.get('deepseekAccount') as PlatformLoginAccount | undefined
  if (account !== undefined && !stopping) {
    // A broken watcher only loses the automatic browser hand-off; the dialog still offers the link.
    void watchPlatformLogin(account, (request) => { void send({ type: 'platform-login', ...request }).catch(() => {}) }, accountWatch.signal)
      .catch((error: unknown) => { if (!accountWatch.signal.aborted) console.error('[dsh-plugin-desktop-beta] platform login watcher stopped', error) })
  }
}

function fatal(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  // The shell receives the complete inspected error here, not through stderr:
  // stderr bytes and this IPC message race, and the shell reports the first
  // failure it sees.
  const diagnostic = formatFatalDiagnostic(error)
  if (process.connected) process.send?.({ type: 'fatal', message, diagnostic }, () => { if (process.connected) process.disconnect() })
  console.error(error)
  process.exitCode = 1
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) void main().catch(fatal)

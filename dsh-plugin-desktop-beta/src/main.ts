/** Official Desktop transport with a Host-independent native shell. */
import { installDesktopShortcuts } from './keyboard.ts'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { access, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { freemem, totalmem } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { app, BrowserWindow, clipboard, crashReporter, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, Notification, powerMonitor, protocol, safeStorage, screen, session, shell, type IpcMainInvokeEvent, type MenuItemConstructorOptions, type OpenDialogOptions } from 'electron'
import { forwardWebRequest, serveWebDocument, type LoadingTheme } from './web-document.ts'
import { installWindowNavigationGuards } from './frame-navigation.ts'
import { installDesktopFileDrag, installFileActions, resolveDesktopPlatformAccountOs } from './upstream-family.ts'
import { claimDesktopSingleInstance, desktopNonGuiRequest, handleDesktopNonGuiRequest } from './single-instance.ts'
import { NEXT_PACKAGE, NextProfiles, parseFeatures, profileName } from './profiles.ts'
import { APP_URL, IPC, SHELL_PARTITION, SHELL_URL } from './ipc.ts'
import { clientDiagnosticRecord, parseClientDiagnostic } from './client-diagnostic.ts'
import { WINDOWS_TITLEBAR_HEIGHT } from './windows-layout.ts'
import { preferredDesktopLocale, resolveDesktopLocale, roleApplicationMenuTemplate } from './menu-locale.ts'
import { NativeLocaleStore } from './native-locale.ts'
import { NativeThemeStore, isEffectiveDark, isThemeSource, resolveLoadingTheme, safeNativeThemeDark, type ThemeSource } from './native-theme.ts'
import { createDesktopSharedTextures } from '#desktop-textures/main'
import { unpackedPath } from './asar-archive-policy.ts'
import { NextDesktopRuntime } from './desktop-runtime.ts'
import type { DesktopHotReloadResult } from './host-process.ts'
import { DesktopHostControlTimeoutError, DesktopHostUnresponsiveError } from './host-unresponsive.ts'
import { probeSystemProxy, type DesktopSystemProxyProbe } from './system-proxy.ts'
import { readSystemProxyConfiguration } from './system-proxy-configuration.ts'
import { resolveDesktopShellEnvironment, type DesktopShellEnvironmentResolution } from './shell-environment.ts'
import { ensureUtf8Locale } from './shell-locale.ts'
import type { DesktopAppIcon } from './app-icon.ts'
import { DEFAULT_PROFILE, NATIVE_ACCESS_HEADER, type DesktopCommand, type DesktopPreferences, type DesktopState, type DesktopSettingsPage, type DiagnosticLevel } from './desktop-contract.ts'
import {
  parseServiceSettingsCommand,
  type ServiceSettingsCaExport,
  type ServiceSettingsCommandResult,
  type ServiceSettingsDiagnosticsExport,
  type ServiceSettingsHostAction,
  type ServiceSettingsSnapshot,
} from './service-settings-contract.ts'
import { portsChanged, parsePreferences } from './desktop-preferences.ts'
import { hostStartupLimitTitle, hostStartupTimeoutFromId, hostStartupTimeoutLabel } from './host-startup-limit.ts'
import { NativeDesktop, appWindowIcon, applyWindowMaterial } from './native-desktop.ts'
import { syncLinuxDesktopEntry, syncWindowsShortcuts, windowsShortcutDirectories } from './installed-app-icon.ts'
import { desktopLanAddresses } from './lan-addresses.ts'
import { createLanHttpsCertificate, lanHttpsCertificateDiagnostic } from './lan-https-certificate.ts'
import { desktopTerminalStateDirectory, openDesktopTerminal } from './desktop-terminal.ts'
import { dshCommandArguments, dshCommandInvocation } from './dsh-command.ts'
import { displaylessLaunch, displaylessRestartArguments } from './displayless.ts'
import { createPackageRunner } from './extensions.ts'
import { bundledPnpmEntry } from './bundled-pnpm.ts'
import { applyDesktopPackageManagerPolicy } from './pnpm-policy.ts'
import { auxiliaryWindowChromeOptions, auxiliaryWindowHasCustomFrame } from '../../dsh-plugin-desktop/src/auxiliary-window-options.ts'
import { cleanupDisposableTree } from '../../dsh-plugin-desktop/src/disposable-tree.ts'
import { installEditingContextMenu } from '../../dsh-plugin-desktop/src/context-menu.ts'
import { atomicJson, privateDirectory } from './private-files.ts'
import { windowMaterial } from './window-material.ts'
import { syncWindowFullscreenState, WindowHideController } from './window-fullscreen.ts'
import { captureMainWindowState, FileMainWindowStateStore, fitMainWindowBounds, sameMainWindowState, type MainWindowState } from './main-window-state.ts'
import { BACKGROUND_ARGUMENT, DE_ELEVATED_ARGUMENT, ONBOARDING_ARGUMENT, RECOVERY_ARGUMENT, SAFE_ARGUMENT, relaunchApp, relaunchArguments } from './relaunch.ts'
import { prepareSafeElectronData, sweepStaleSafeModeDirectories } from './safe-mode.ts'
import { DESKTOP_RUNTIME_FILE, readInstalledPackageVersion, verifyPackagedRuntimeIdentity } from './runtime-tree.ts'
import { createNativePermissions, installMediaPermissions } from './electron-permissions.ts'
import { DATA_DIRECTORY_VARIABLE, dataDirectoryChange, dataDirectoryLocationFile, dataDirectoryLocationRoot, normalizeDataDirectoryInput, readDataDirectory, rememberDataDirectory, sameDirectory, validateDataDirectory } from './data-directory.ts'
import { assertBackupLocation, backupDirectoryName, copyDataDirectory } from './data-backup.ts'
import { maskSecrets } from './mask-secrets.ts'
import { DesktopBrowserGuests } from './browser-guests.ts'
import { PlatformLoginWindow } from './platform-login-window.ts'
import { DesktopPlatformView, platformBounds } from './platform-view.ts'
import { PLATFORM_IPC } from './platform-ipc.ts'
import { DSH_URL_SCHEME, isAnywhereLoginLink } from './anywhere-login.ts'
import { CloudExperimentService, isExperienceProgramEnvDisabled } from './cloud-experiments.ts'
import { appendCloudAttributionToAuthorizeUrl, buildSidebarSignInClickEvent } from './cloud-growth-helpers.ts'
import { CloudTelemetryClient } from './cloud-telemetry.ts'
import { PluginUpdateService } from './plugin-updates.ts'
import { NextUpdates } from './updates.ts'
import { updateDownloadDirectory } from './update-downloads.ts'
import { isWindowsPortableCopy } from './update-portable.ts'
import { createArtifactRequest } from './update-transport.ts'
import { NextUpdateInstaller } from './update-installer.ts'
import { detectLegacyAaV2DesktopInstalled } from './legacy-aa-v2-desktop.ts'
import { macUpdateArch } from './update-arch.ts'
import { manualUpdate, manualUpdateHint, releaseNotesUrl, updateLabel } from './update-state.ts'
import { DESKTOP_SHUTDOWN_TIMEOUT_MS } from '../../dsh-plugin-desktop/src/shutdown.ts'
import { DesktopQuitConfirmation } from './quit-confirmation.ts'
import { hasLinuxTrayHost, hasLinuxTrayItem } from './linux-tray.ts'
import { adoptMovedAppImage, appImageDataHome, installLinuxAppImageEntry } from './linux-appimage-entry.ts'
import { DesktopCommandManager } from './command-management.ts'
import { isDesktopRendererStatus, NextRendererRecovery, type DesktopNavigationCause } from './renderer-recovery.ts'
import { collectRendererDiagnostics, rendererDiagnosticsFields } from './renderer-diagnostics.ts'
import { RollingRendererEvidence } from './renderer-evidence.ts'
import { deElevateAtStartup, lowIntegrityAtStartup, windowsElevation } from './windows-elevation.ts'
import { createSandboxLaunchReporter, gpuLaunchFailure, lowIntegrityLaunchDialog, rendererLaunchFailure } from './sandbox-launch.ts'
import { electronUserDataDialog } from './startup-storage-error.ts'
import { pickOutsideProgramDirectory, programDirectory, programDirectoryRefusal, refusedProgramDirectoryOverlap, type ProgramDirectoryOverlap, type ProgramDirectoryPurpose } from './program-directory.ts'
import { startCrashReporting } from './crash-reporting.ts'

const manifest = JSON.parse(readFileSync(NEXT_PACKAGE, 'utf8')) as { version: string; desktopName?: string }
const version = manifest.version
// Non-GUI probes (`--version`, `--help`) and accidentally re-entered Node commands must exit before elevation checks,
// data-directory creation, or single-instance IPC so they never boot the app or steal focus from a minimized window (#1914).
const nonGuiRequest = desktopNonGuiRequest(process.argv, process.platform, { packaged: app.isPackaged === true, defaultApp: process.defaultApp === true })
if (nonGuiRequest !== undefined) {
  handleDesktopNonGuiRequest(nonGuiRequest, {
    productName: 'DSH Desktop Beta',
    version,
    exit: code => app.exit(code),
  })
}
// Below Medium integrity Chromium cannot start its GPU process and ends the launch without a word (#1564).
const lowIntegrity = nonGuiRequest === undefined ? lowIntegrityAtStartup({ platform: process.platform, argv: process.argv, executable: process.execPath }) : undefined
if (lowIntegrity) {
  const text = lowIntegrityLaunchDialog(lowIntegrity, preferredDesktopLocale(app.getPreferredSystemLanguages()))
  dialog.showErrorBox(text.title, `${text.message}\n\n${text.detail}`)
  app.exit(1)
}
// An elevated Windows launch restarts with the user's normal token before Chromium starts any child (#1487).
const startupElevation = nonGuiRequest === undefined
  ? deElevateAtStartup({ platform: process.platform, packaged: app.isPackaged, argv: process.argv, executable: process.execPath })
  : { relaunched: false as const, state: {} }
if (startupElevation.relaunched) app.exit(0)
const startupElevationState = startupElevation.relaunched ? {} : startupElevation.state

// Inherit the package policy across the Host and every runtime child process.
applyDesktopPackageManagerPolicy(process.env)

const root = dirname(NEXT_PACKAGE)
// Workspace and data directory choices stay out of the installation (#1564).
const program = programDirectory(process.platform, process.execPath)
// Read once: an in-app relaunch inherits this process's environment, not later user variables.
const environmentHome = process.env[DATA_DIRECTORY_VARIABLE] || undefined
// The in-app choice keeps its former Next-owned anchor, whatever the variable says.
const locationRoot = dataDirectoryLocationRoot(app.isPackaged, () => app.getPath('appData'), root)
const locationFile = dataDirectoryLocationFile(locationRoot)
const dataLocation = readDataDirectory(locationRoot, environmentHome)
const home = dataLocation.home
let dataSource = dataLocation.source
// Linux has no tray terminal; `<app> dsh …` is its `dsh` command and never opens the desktop (#1568).
const dshArguments = dshCommandArguments(process.argv, process.platform, process.defaultApp === true)
if (dshArguments !== undefined) execDshCommand(dshArguments)
// Linux without a display server: Chromium has already picked its platform, so restart on the headless one
// before it sets up the interface. That launch has no tray or window and serves the user through browser access.
const displaylessArguments = nonGuiRequest === undefined ? displaylessRestartArguments(process.platform, process.env, process.argv) : undefined
if (displaylessArguments !== undefined) process.execve!(process.execPath, [process.execPath, ...displaylessArguments], process.env)
const displayless = displaylessLaunch(process.platform, process.argv)
if (displayless) app.disableHardwareAcceleration()
const safeModeRequested = process.argv.includes(SAFE_ARGUMENT)
const normalElectronData = join(home, 'electron-user-data')
const safeStartupWarnings: string[] = []
let normalElectronDataReady = false
let electronDataStartupFailed = false
if (nonGuiRequest === undefined) {
  try {
    privateDirectory(normalElectronData)
    normalElectronDataReady = true
  } catch (error) {
    if (!safeModeRequested) {
      electronDataStartupFailed = true
      const text = electronUserDataDialog({
        home,
        directory: normalElectronData,
        dataSource,
        error,
        language: preferredDesktopLocale(app.getPreferredSystemLanguages()),
      })
      if (displayless) process.stderr.write(`${text.title}: ${text.message}\n\n${text.detail}\n`)
      else dialog.showErrorBox(text.title, `${text.message}\n\n${text.detail}`)
      app.exit(1)
    } else {
      safeStartupWarnings.push(`Safe Mode normal state directory unavailable (${normalElectronData}): ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
let safeElectronData = join(normalElectronData, 'safe-mode')
let lockUserData = normalElectronData
if (!normalElectronDataReady && safeModeRequested) {
  const prepared = prepareSafeElectronData(normalElectronData, { preferFallback: true, owner: home })
  safeElectronData = prepared.directory
  lockUserData = prepared.directory
  if (prepared.warning !== undefined) safeStartupWarnings.push(prepared.warning)
}
app.setName('DSH Desktop Beta')
// Keep one application owner across normal and safe launches, before switching
// Chromium storage to the disposable environment.
app.setPath('userData', lockUserData)
// app.exit() before the message loop exits at once; never let the replaced launch own the instance regardless.
// Without a display, another launch can only ask for the browser link again.
let appImageWork: Promise<void> = Promise.resolve()
const pendingLinuxCloses = new WeakMap<BrowserWindow, symbol>()
const ownsInstance = nonGuiRequest === undefined
  && !electronDataStartupFailed
  && !startupElevation.relaunched
  && claimDesktopSingleInstance(app, (argv, additionalData) => {
    if (displayless) announceWithoutDisplay(true)
    else {
      if (process.platform === 'linux' && app.isPackaged && process.env.APPIMAGE && !quitting && !installingUpdate) {
        appImageWork = appImageWork
          .then(() => adoptMovedAppImage(appImageDataHome(app.getPath('home'), process.env), version, additionalData, process.env))
          .then(() => undefined, error => { runtime.diagnostics.append(`AppImage adoption: ${String(error)}`, 'warn') })
      }
      openMain(true)
      if (argv.some(isAnywhereLoginLink)) openAnywhereLink()
    }
  }, {
    platform: process.platform,
    argv: process.argv,
    packaged: app.isPackaged === true,
    defaultApp: process.defaultApp === true,
    ...(process.platform === 'linux' && process.env.APPIMAGE ? { launch: { appVersion: version, appImagePath: process.env.APPIMAGE } } : {}),
  })
if (ownsInstance) {
  if (safeModeRequested) {
    if (normalElectronDataReady) {
      const prepared = prepareSafeElectronData(normalElectronData, { owner: home })
      safeElectronData = prepared.directory
      if (prepared.warning !== undefined) safeStartupWarnings.push(prepared.warning)
    }
  } else {
    try { cleanupDisposableTree(safeElectronData) }
    catch (error) { console.error('Next Safe Mode state cleanup failed', error) }
  }
  const swept = sweepStaleSafeModeDirectories({
    owner: home,
    recoveryDir: join(home, 'recovery'),
    exclude: safeModeRequested ? [safeElectronData] : [],
  })
  safeStartupWarnings.push(...swept.warnings)
}
const electronData = ownsInstance && safeModeRequested ? safeElectronData : lockUserData
const nativeLocale = new NativeLocaleStore(safeModeRequested ? electronData : home)
const nativeThemeStore = new NativeThemeStore(safeModeRequested ? electronData : home)
const mainWindowState = new FileMainWindowStateStore(safeModeRequested ? electronData : home)
app.setPath('userData', electronData)
app.setPath('sessionData', electronData)
protocol.registerSchemesAsPrivileged([{ scheme: 'dsh-app', privileges: {
  // As upstream Desktop registers it: `codeCache` lets V8 reuse compiled application scripts across launches.
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true,
} }])

let mainWindow: BrowserWindow | undefined
let rendererRecovery: NextRendererRecovery | undefined
let rendererDocumentId = ''
/** The main-window load the Desktop started, until its navigation begins or the load settles; any other main-frame navigation came from the page. */
let pendingNavigation: { readonly owner: BrowserWindow; readonly cause: Exclude<DesktopNavigationCause, 'page'> } | undefined
/** The main window's interface has mounted at least once, so a later renderer failure stops a running Desktop. */
let rendererHealthy = false
/** The main-window document whose Next client reports its own failures, and the newest client logger message recorded from it. */
let clientReports: { readonly document: string; sn: number } | undefined
/** The diagnostic level the main window's client last learned, so a preference write announces only a change. */
let announcedDiagnosticLevel: DiagnosticLevel | undefined
/** Console copies of what the Next client reports itself: slot crashes, and errors and rejections nothing caught. */
const CLIENT_REPORTED = /^(?:slot entry crashed in '|slot factory occurrence crashed in '|Uncaught )/u
// Storage partitions outlive individual windows, so the guest owner is process-scoped.
let desktopShortcuts: ReturnType<typeof installDesktopShortcuts> | undefined
/** Removes the native file drag's temporary exports, where the followed DSH release drags files natively. */
let disposeFileDrag: (() => Promise<void>) | undefined
const browserGuests = new DesktopBrowserGuests(() => runtime.auth ? [new URL(runtime.auth.url).origin] : [])
let shellWindow: BrowserWindow | undefined
let recoveryRunner: ReturnType<typeof createPackageRunner> | undefined
let replacingWindow = false
let diagnosticsFile: string | undefined
let recoveryNotice: NonNullable<DesktopState['recovery']>['notice']
let recoveryStopping: Promise<void> | undefined
let recoveryRequest: Promise<boolean | void> | undefined
let pickingDataDirectory: Promise<string | null> | undefined
/** Short delay so browser-initiated restarts reply over IPC/HTTP before the Host stops. */
let deferredServiceRestart: ReturnType<typeof setTimeout> | undefined
let pendingSettings: DesktopSettingsPage | undefined
let quitting = false
let onboarding = false
/** A launch without a display that failed ends with a nonzero status instead of opening recovery. */
let displaylessFailed = false
/** The browser access link a launch without a display last printed. */
let announcedBrowserLink: string | undefined
let onboardingSurfaceActive = false
let onboardingComputerUse = false
let relaunch: string[] | undefined
let installingUpdate = false
/** Set by quits that must not ask: their own dialog already asked, or the official confirmation already approved them. */
let skipQuitConfirmation = false
/**
 * The operating system is ending the session: the quit skips its confirmation. Windows sets it on the definitive
 * session-end message. macOS and Linux set it on the power-off notification, which another application can still
 * cancel on macOS, so the next focus or show of a Desktop window clears it.
 */
let sessionEnding = false
/** A later launch must not open a window on the data directory the startup prompt may reject. */
let confirmingDataDirectory = false
let systemProxy: DesktopSystemProxyProbe = {}
let hostEnvironmentReady: Promise<void> | undefined
let windowsLanguage = 'en'
let liveThemeSource: { readonly profile: string; readonly source: ThemeSource } | undefined
let nativeThemeSynced = true
const require = createRequire(NEXT_PACKAGE)
const webRoot = dirname(require.resolve('@deepseek-ai/dsh-web-frontend/dist/index.html'))
/** The dsh runtime beside this shell; a development tree may hoist it elsewhere, and the packaged check then reports it. */
let dshVersion: string | undefined
try { dshVersion = readInstalledPackageVersion(root, '@deepseek-ai/dsh') } catch { /* Not installed beside the shell; only diagnostics lose the field. */ }
// Local-only Crashpad, started before any child process exists, so renderers, the GPU process and the
// Node-mode Host inherit its handler. Dumps stay beside the normal launch, never in Safe Mode's
// disposable state.
const crashDumps = join(normalElectronData, 'Crashpad')
if (ownsInstance) {
  try {
    app.setPath('crashDumps', crashDumps)
    startCrashReporting(crashReporter, { productName: 'DSH Desktop Beta', version, dsh: dshVersion })
  } catch (error) { console.error('Local crash reporting is unavailable', error) }
}
// Finder and Dock launches carry no login-shell exports. Reading them takes one login shell's startup
// and no Electron API, so it overlaps Electron's own startup; the Host still waits for the result.
const shellEnvironment = ownsInstance && !safeModeRequested ? readShellEnvironment() : undefined
const language = (): 'zh' | 'en' => windowsLanguage.toLowerCase().startsWith('zh') ? 'zh' : 'en'
const t = (zh: string, en: string): string => language() === 'zh' ? zh : en
if (!ownsInstance && !electronDataStartupFailed && nonGuiRequest === undefined && displayless) {
  windowsLanguage = preferredDesktopLocale(app.getPreferredSystemLanguages())
  // This launch cannot tell how the running one started; each kind shows the link in its own place.
  process.stderr.write(`${t(
    'DSH Desktop Beta 已在运行。如果它是在无桌面环境中启动的，会在自己的终端或服务日志里再打印一次浏览器访问链接；如果它运行在桌面上，请在它的设置里查看浏览器访问链接。',
    'DSH Desktop Beta is already running. Started without a desktop, it prints the browser access link again in its own terminal or service log; running on a desktop, it shows the link in its settings.')}\n`)
}
/** The official account plugin's embedded Platform page; the Host supplies its grant and the application renderer asks for pages. */
const platformView = new DesktopPlatformView(join(root, 'lib', 'preload-platform-account.cjs'),
  () => language() === 'zh' ? 'zh_CN' : 'en_US', resolveDesktopPlatformAccountOs(process.platform), dshVersion)
/** The bundled interpreter payload of this CPU: beside the archive when packaged, prepared by `prepare:runtime` in development. */
const primaryRuntime = join(app.isPackaged ? join(process.resourcesPath, 'runtime') : join(root, '.desktop-build', 'runtime'), process.arch, 'primary-runtime')
/**
 * The last sample of a page that still answered. A failure report written after a renderer crash or
 * a hang has nothing to ask, so it falls back to this instead of saying only "unavailable".
 */
const rendererEvidence = new RollingRendererEvidence(() => mainWindow?.webContents)
const nativeRoot = unpackedPath(root)
const textures = safeModeRequested ? undefined : createDesktopSharedTextures(nativeRoot, () =>
  mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.getURL().startsWith(APP_URL) ? mainWindow : undefined)
const runtime = new NextDesktopRuntime({
  ...(textures === undefined ? {} : { textures: { service: textures, receiver: join(nativeRoot, 'lib/native', `${process.platform}-${process.arch}`, 'frame-forwarding.node') } }),
  home, root, primaryRuntime, executable: process.execPath, addresses: () => [...desktopLanAddresses()], systemProxy: () => systemProxy,
  prepareEnvironment: () => prepareHostEnvironment(),
  memoryProbe: {
    appMetrics: () => app.getAppMetrics(),
    system: () => {
      // On Windows, Chromium reports GlobalMemoryStatusEx's page-file figures as swap: the commit
      // limit and the commit still available, which run out before physical memory does (#1511).
      const memory = process.platform === 'win32' ? process.getSystemMemoryInfo() : undefined
      return { total: totalmem(), free: freemem(),
        ...(memory === undefined ? {} : { commitLimit: memory.swapTotal * 1024, commitFree: memory.swapFree * 1024 }) }
    },
  },
  // Read lazily: the window exists only after the runtime starts.
  renderer: () => mainWindow?.webContents,
  rendererEvidence: () => rendererEvidence.last(),
  ...(safeModeRequested ? { stateHome: electronData } : {}),
  certificate: async addresses => {
    try {
      return await createLanHttpsCertificate(electronData, addresses, {
        available: () => safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
        seal: bytes => safeStorage.encryptString(Buffer.from(bytes).toString('utf8')),
        open: bytes => Buffer.from(safeStorage.decryptString(Buffer.from(bytes)), 'utf8'),
      })
    } catch (error) {
      runtime.diagnostics.append(lanHttpsCertificateDiagnostic(error), 'warn')
      throw error
    }
  },
  onFailure: () => {
    if (!app.isReady()) return
    if (displayless) stopWithoutDisplay()
    else openControls('recovery')
  },
  onChange: () => {
    if (!app.isReady()) return
    announceDiagnosticLevel()
    if (runtime.backend.state.phase === 'ready') {
      rendererRecovery?.booted()
      pluginUpdates.flushPendingTelemetry()
    }
    native.refresh()
    announceWithoutDisplay()
    deliverAnywhereLink()
  },
  onRestart: () => run({ type: 'restart' }),
  onTerminal: () => run({ type: 'terminal' }),
  onNotification: notification => { if (!displayless) native.notify(notification) },
  onStartupSlow: notice => quitting || !app.isReady() || displayless ? () => {} : native.notifyStartupSlow(notice),
  onPlatformSession: session => platformView.setSession(session),
  onPlatformLogin: (request) => {
    if (quitting || !app.isReady()) return
    if (request.action === 'close') {
      platformLogin.close()
      if (request.focus && !displayless) openMain()
      return
    }
    const url = platformLoginUrl(request.url)
    // Without a display only the user's own browser can open the sign-in page.
    if (displayless) {
      process.stdout.write(`${t('在浏览器中打开以登录', 'Open in a browser to sign in')}: ${url}\n`)
      return
    }
    // A system browser reaches the Host's loopback callback only while browser access is on;
    // otherwise the built-in window replays the callback with the native credentials.
    if (runtime.state().browserUrl !== null) {
      void shell.openExternal(url).catch(error => handleOpenExternalFailure(url, error, 'platform-login'))
    } else platformLogin.open(url)
  },
  anywhere: {
    login: (request) => {
      if (quitting || !app.isReady()) return
      if (request.action === 'close') {
        if (request.focus && !displayless) openMain()
        return
      }
      const growth = cloudExperiments.snapshot().experiments.tokens_anywhere_growth
      const allowLoopback = !app.isPackaged
      let existingAttemptId: string | undefined
      try {
        const parsed = new URL(request.url)
        existingAttemptId = parsed.searchParams.get('ta_attempt')?.trim()
          || parsed.searchParams.get('ta_attempt_id')?.trim()
          || undefined
      } catch { /* ignore malformed URL */ }
      const sidebarAttemptId = growth?.enabled && growth.payload?.entryType === 'sidebar' && existingAttemptId === undefined
        ? `ta_sb_${randomUUID().replace(/-/g, '').slice(0, 16)}`
        : undefined
      const clickAttemptId = existingAttemptId ?? sidebarAttemptId
      const clickEvent = buildSidebarSignInClickEvent({
        decision: growth,
        authorizeUrl: request.url,
        lastRendererSiteClickAt,
        nowMs: Date.now(),
        allowLoopback,
        ...(clickAttemptId !== undefined ? { attemptId: clickAttemptId } : {}),
      })
      if (clickEvent !== undefined) cloudTelemetry.track(clickEvent)
      const targetUrl = appendCloudAttributionToAuthorizeUrl(request.url, growth, {
        allowLoopback,
        ...(sidebarAttemptId !== undefined ? { attemptId: sidebarAttemptId } : {}),
      })
      if (displayless) {
        process.stdout.write(`${t('在浏览器中打开以登录', 'Open in a browser to sign in')}: ${targetUrl}\n`)
        return
      }
      void shell.openExternal(targetUrl).catch(error => handleOpenExternalFailure(targetUrl, error, 'anywhere-login'))
    },
    // Shown in the file manager, not opened: the credentials document holds every provider's key.
    reveal: (file) => {
      if (quitting || !app.isReady() || displayless) return
      const path = file === 'credentials' ? join(home, '.credentials.yaml') : join(runtime.profiles.directory(runtime.selected), 'cordis.patch.yml')
      void access(path).then(() => { shell.showItemInFolder(path) }, () => openPath(dirname(path)))
        .catch((error: unknown) => { runtime.diagnostics.append(String(error), 'warn') })
    },
    outcome: (outcome) => {
      if (quitting) return
      const growth = cloudExperiments.snapshot().experiments.tokens_anywhere_growth
      cloudTelemetry.trackSignInOutcome(outcome, {
        experimentKey: 'tokens_anywhere_growth',
        batchId: growth?.batchId,
        groupId: growth?.groupId,
      })
      if (outcome.status === 'succeeded') {
        void cloudExperiments.refresh({ tokensAnywhereEnabled: true, tokensAnywhereSignedIn: true })
      }
    },
  },
  onPermission: async (action, permission) => {
    if (quitting) throw new Error('Desktop is shutting down')
    const snapshot = permissions.query(permission)
    // Host calls reveal the permission dialog on every platform; only a user click there may prompt
    // the OS. Platforms without an OS request or settings shortcut still receive the dialog, which
    // reports the current status, because silence would leave the request without any visible answer.
    if (action === 'open-settings' || action === 'request' && snapshot.status !== 'granted') {
      openSettings('permissions')
    }
    return snapshot
  },
  onServiceSettings: request => handleServiceSettings(request),
})
if (ownsInstance) runtime.diagnostics.crashDumps = crashDumps
const platformLogin = new PlatformLoginWindow({
  BrowserWindow, session: partition => session.fromPartition(partition), host: () => runtime.auth,
  parent: () => mainWindow, title: () => t('登录 DeepSeek', 'Sign in to DeepSeek'), dark: () => currentThemeDark(),
  warn: error => runtime.diagnostics.append(String(error), 'warn'),
})
/** Whether Tokens Anywhere's link opened DSH and the Host has not heard yet: it may still be starting. */
let anywhereLinkPending = process.argv.some(isAnywhereLoginLink)
function deliverAnywhereLink(): void {
  if (!anywhereLinkPending || quitting || displayless || !app.isReady() || runtime.backend.state.phase !== 'ready') return
  anywhereLinkPending = false
  openMain()
  runtime.anywhereLoginRequested()
}
function openAnywhereLink(): void {
  anywhereLinkPending = true
  deliverAnywhereLink()
}
function registerLinuxAppImageEntry(iconSource: string): Promise<void> {
  if (process.platform !== 'linux' || !app.isPackaged || displayless || !process.env.APPIMAGE || !manifest.desktopName) {
    return Promise.resolve()
  }
  const desktopId = manifest.desktopName
  const templatePath = join(process.resourcesPath, '..', desktopId)
  appImageWork = appImageWork.then(async () => {
    const image = process.env.APPIMAGE
    if (!image) return
    await installLinuxAppImageEntry({
      dataHome: appImageDataHome(app.getPath('home'), process.env),
      image,
      desktopId,
      iconSource,
      templatePath,
    })
  }).catch((error: unknown) => {
    runtime.diagnostics.append(`Could not register the Linux AppImage desktop entry: ${String(error)}`, 'warn')
  })
  return appImageWork
}
if (ownsInstance) {
  // macOS declares the scheme in the bundle (build.protocols) and delivers links here, also the one it launched for.
  app.on('open-url', (event, url) => {
    event.preventDefault()
    if (isAnywhereLoginLink(url)) openAnywhereLink()
  })
  // A development Electron must not claim the scheme for itself; Linux AppImage registers via the persistent symlink in whenReady.
  if (app.isPackaged && process.platform !== 'darwin' && !(process.platform === 'linux' && process.env.APPIMAGE)) {
    app.setAsDefaultProtocolClient(DSH_URL_SCHEME)
  }
}
function applicationMenuTemplate(): MenuItemConstructorOptions[] | null {
  if (process.platform === 'win32') return null
  // Electron only honors `visible: false` on submenu items, so hidden top-level accelerator
  // entries still render on Linux as soon as the auto-hidden menu bar shows (Alt). The
  // frameless Linux window draws its own application menu in the renderer, so leave the
  // native menu unset and handle F12 / Ctrl+Q in the product window's input listener below.
  if (process.platform === 'linux') return null
  return roleApplicationMenuTemplate(native.items(), windowsLanguage)
}
const native = new NativeDesktop({ root, language: () => windowsLanguage, state, window: () => mainWindow,
  show: () => openMain(), run, warn: error => runtime.diagnostics.append(String(error), 'warn'),
  appIcon: (): DesktopAppIcon => runtime.preferences.appIcon, dark: systemDark, packaged: app.isPackaged,
  windows: () => BrowserWindow.getAllWindows(), dock: () => app.dock, installed: applyInstalledAppIcon,
  applicationMenu: applicationMenuTemplate })
function linuxDialogIcon(): Electron.NativeImage | undefined {
  const icon = appWindowIcon(root, process.platform, runtime.preferences.appIcon, systemDark())
  if (icon === undefined) return undefined
  const image = nativeImage.createFromPath(icon)
  if (image.isEmpty()) return undefined
  if (process.platform === 'linux' && typeof image.resize === 'function') {
    return image.resize({ width: 48, height: 48 })
  }
  return image
}
function visibleLinuxDialogOwner(): BrowserWindow | undefined {
  if (process.platform !== 'linux') return undefined
  return [shellWindow, mainWindow].find(window => window !== undefined && !window.isDestroyed() && window.isVisible() && !window.isMinimized())
}
/** Upstream Desktop's quit confirmation: it asks only when the running Host reports work that quitting would interrupt. */
const quitConfirmation = new DesktopQuitConfirmation({
  locale: () => resolveDesktopLocale(windowsLanguage),
  inspect: () => runtime.inspectQuit(),
  // No owner on macOS/Windows: a hidden window stays hidden and the native box is its own top-level window.
  // On Linux, attach to the visible unminimized window when one exists so the prompt stays above it.
  show: (options) => {
    if (process.platform === 'darwin') app.focus({ steal: true })
    const owner = visibleLinuxDialogOwner()
    return owner === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(owner, options)
  },
  // macOS raises the open alert with the application; Electron exposes no handle to the Windows task
  // dialog, so a repeated request there only joins the open decision.
  focus: () => { if (process.platform === 'darwin') app.focus({ steal: true }) },
  // Windows draws its task dialog icon from the multi-size ICO; Linux resizes the PNG to GTK's 48 px size.
  icon: linuxDialogIcon,
})
const commandManager = new DesktopCommandManager({
  home: () => app.getPath('home'),
  execPath: () => process.execPath,
  appImage: () => process.env.APPIMAGE || undefined,
  dataHome: () => process.env.XDG_DATA_HOME || undefined,
  waitForRegistration: () => appImageWork,
  isPackaged: app.isPackaged,
  isInstalling: () => installingUpdate,
  isQuitting: () => quitting,
  messages: () => resolveDesktopLocale(windowsLanguage).messages,
  show: (options) => {
    const owner = visibleLinuxDialogOwner()
    const icon = linuxDialogIcon()
    const box = icon === undefined ? options : { ...options, icon }
    return owner === undefined ? dialog.showMessageBox(box) : dialog.showMessageBox(owner, box)
  },
  warn: message => runtime.diagnostics.append(message, 'warn'),
})
/** Quit without the task confirmation: the caller's own dialog asked, or the official confirmation approved the quit. */
function quitWithoutConfirmation(): void {
  skipQuitConfirmation = true
  app.quit()
}
const permissions = createNativePermissions()
const updateInstaller = new NextUpdateInstaller({ platform: process.platform, executable: process.execPath,
  language: () => windowsLanguage,
  log: error => runtime.diagnostics.append(String(error), 'warn') })
const experienceProgramLocked = isExperienceProgramEnvDisabled()
const effectiveExperienceProgram = (preferences: DesktopPreferences = runtime.preferences): boolean =>
  !displayless && !onboarding && !runtime.safeMode && !runtime.recoveryMode && !experienceProgramLocked && preferences.experienceProgram !== false
const cloudRequest = (url: string, init: RequestInit): Promise<Response> => {
  if (init.redirect !== 'manual') {
    return net.fetch(url, { ...init, credentials: 'omit' })
  }
  // Electron's net.fetch rejects manual redirects with "Error: Redirect was cancelled";
  // use net.request so system proxy & certs still apply while capturing 3xx Location headers.
  return new Promise<Response>((resolve, reject) => {
    const req = net.request({
      url,
      method: init.method ?? 'GET',
      redirect: 'manual',
      credentials: 'omit',
    })
    if (init.headers) {
      for (const [key, value] of new Headers(init.headers).entries()) {
        req.setHeader(key, value)
      }
    }
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      req.abort()
      reject(new DOMException('The operation was aborted.', 'AbortError'))
    }
    if (init.signal?.aborted) {
      onAbort()
      return
    }
    init.signal?.addEventListener('abort', onAbort, { once: true })
    const cleanup = (): void => {
      init.signal?.removeEventListener('abort', onAbort)
    }
    req.on('redirect', (statusCode, _method, redirectUrl) => {
      if (settled) return
      settled = true
      cleanup()
      req.abort()
      resolve(new Response(null, { status: statusCode, headers: { location: redirectUrl } }))
    })
    req.on('response', (response) => {
      if (settled) return
      settled = true
      cleanup()
      const headers = new Headers()
      const rawLocation = response.headers.location
      if (typeof rawLocation === 'string' && rawLocation !== '') headers.set('location', rawLocation)
      else if (Array.isArray(rawLocation) && typeof rawLocation[0] === 'string') headers.set('location', rawLocation[0])
      req.abort()
      resolve(new Response(null, { status: response.statusCode, headers }))
    })
    req.on('error', (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    })
    req.end()
  })
}
const cloudExperiments = new CloudExperimentService({
  version,
  channel: 'beta',
  platform: process.platform,
  arch: process.arch,
  packaged: app.isPackaged,
  userData: electronData,
  initialEnabled: false,
  locked: experienceProgramLocked,
  locale: () => windowsLanguage,
  request: cloudRequest,
  onChange: snapshot => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(IPC.cloudChanged, snapshot)
  },
  log: error => runtime.diagnostics.append(String(error), 'warn'),
})
const cloudTelemetry = new CloudTelemetryClient({
  version,
  channel: 'beta',
  packaged: app.isPackaged,
  userData: electronData,
  initialEnabled: false,
  locked: experienceProgramLocked,
  request: cloudRequest,
})
let lastRendererSiteClickAt = 0

function isMainWindowForeground(win: BrowserWindow | undefined = mainWindow): boolean {
  return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused())
}
const pluginUpdates = new PluginUpdateService({
  version,
  channel: 'beta',
  platform: process.platform,
  packaged: app.isPackaged,
  home,
  userData: electronData,
  profileName: () => runtime.selected,
  installAnchor: NEXT_PACKAGE,
  ...(dshVersion === undefined ? {} : { dshVersion }),
  initialEnabled: false,
  locked: experienceProgramLocked,
  request: cloudRequest,
  onTelemetry: event => { cloudTelemetry.track(event) },
  log: message => runtime.diagnostics.append(message),
})
function syncExperienceProgram(preferences: DesktopPreferences): void {
  const enabled = effectiveExperienceProgram(preferences)
  cloudExperiments.setEnabled(enabled)
  cloudTelemetry.setEnabled(enabled)
  pluginUpdates.setEnabled(enabled)
}
const updates = new NextUpdates({ version, platform: process.platform, packaged: app.isPackaged, userData: electronData,
  portable: isWindowsPortableCopy(process.platform, app.isPackaged, process.execPath),
  downloads: updateDownloadDirectory(process.platform),
  arch: process.platform === 'darwin' ? macUpdateArch(process.arch, app.runningUnderARM64Translation)
    : process.platform === 'win32' && (process.arch === 'arm64' || process.arch === 'x64') ? process.arch : undefined,
  request: (url, init) => net.fetch(url, { ...init, credentials: 'omit' }),
  artifactRequest: createArtifactRequest(),
  changed: () => { if (app.isReady() && !quitting) native.refresh() },
  available: nextVersion => {
    if (app.isReady() && !quitting) {
      native.notifyUpdate(nextVersion, () => {
        void promptAvailableUpdate().catch(error => runtime.diagnostics.append(String(error), 'warn'))
      })
    }
  },
  log: error => runtime.diagnostics.append(String(error), 'warn'),
  prepare: (path, nextVersion, directory, signal) => updateInstaller.prepare(path, nextVersion, directory, signal),
  install: async () => {
    runtime.busy = true; native.refresh()
    try {
      await updateInstaller.stage()
      if (!quitting) { installingUpdate = true; app.quit() }
    } finally { runtime.busy = false; if (!quitting) native.refresh() }
  },
})

/**
 * Whether Windows and Linux show the Dark rendition of the app icon, as macOS does with the bundle's layered icon:
 * on Windows while the taskbar and Start menu are dark, whatever theme apps use; on Linux while the theme the app
 * follows is dark, which is the system's unless the app has a theme of its own. macOS needs no help.
 */
function systemDark(): boolean {
  try {
    if (process.platform === 'win32') return nativeTheme.shouldUseDarkColorsForSystemIntegratedUI === true
    return process.platform === 'linux' && safeNativeThemeDark(nativeTheme)
  } catch {
    return false
  }
}

function currentThemeSource(): ThemeSource {
  if (liveThemeSource?.profile === runtime.selected) return liveThemeSource.source
  if (runtime.safeMode) return 'system'
  return nativeThemeStore.resolve(runtime.selected)
}

function applyNativeThemeSource(source: ThemeSource): boolean {
  try {
    nativeTheme.themeSource = source
    nativeThemeSynced = true
    return true
  } catch (error) {
    nativeThemeSynced = false
    runtime.diagnostics.append(`failed to apply native theme ${source}: ${error instanceof Error ? error.message : String(error)}`, 'warn')
    return false
  }
}

function syncStartupTheme(): ThemeSource {
  const source = currentThemeSource()
  applyNativeThemeSource(source)
  return source
}

function currentLoadingTheme(): LoadingTheme {
  return resolveLoadingTheme(currentThemeSource(), nativeTheme, nativeThemeSynced)
}

function currentThemeDark(): boolean {
  return isEffectiveDark(currentThemeSource(), nativeTheme)
}

/**
 * Show the app icon in what the installed package shows outside the running app: the Windows shortcuts and the Linux
 * desktop entry, which no signature covers. The default whale tail in a light theme is what the package installed,
 * the program's own icon and the package's desktop entry. Development runs leave the installed app alone, and Safe
 * Mode leaves the saved choice in place. It runs after the current event, so reading shortcuts never holds up a window.
 * @param icon - The saved choice.
 * @param dark - Whether the system theme is dark.
 */
function applyInstalledAppIcon(icon: DesktopAppIcon, dark: boolean): void {
  if (!app.isPackaged || runtime.safeMode || displayless || (process.platform !== 'win32' && process.platform !== 'linux')) return
  const platform = process.platform
  const packaged = icon === 'default' && !dark
  const label = icon === 'classic' ? 'classic' : dark ? 'dark' : 'default'
  setImmediate(() => {
    if (quitting) return
    if (platform === 'linux' && process.env.APPIMAGE) {
      const image = appWindowIcon(root, platform, icon, dark)
      if (image !== undefined) void registerLinuxAppImageEntry(image)
      return
    }
    try {
      const result = platform === 'win32'
        ? syncWindowsShortcuts({ icon: packaged ? process.execPath : appWindowIcon(root, platform, icon, dark)!,
          ours: [appWindowIcon(root, platform, 'default', true)!, appWindowIcon(root, platform, 'classic')!], execPath: process.execPath, name: 'DSH Desktop Beta',
          directories: windowsShortcutDirectories({ desktop: app.getPath('desktop'), appData: app.getPath('appData') }, process.env), shell })
        : manifest.desktopName === undefined ? { changed: [], failed: [] }
          : syncLinuxDesktopEntry({ image: packaged ? undefined : appWindowIcon(root, platform, icon, dark), label, execPath: process.execPath,
            desktopId: manifest.desktopName, home: app.getPath('home'), env: process.env })
      for (const path of result.changed) runtime.diagnostics.append(`App icon ${label}: updated ${path}`)
      for (const path of result.failed) runtime.diagnostics.append(`App icon ${label}: could not update ${path}`, 'warn')
    } catch (error) { runtime.diagnostics.append(`App icon ${label}: ${String(error)}`, 'warn') }
  })
}

function diagnosticLevel(): DiagnosticLevel {
  return runtime.preferences.developerLogging ? 'developer' : 'standard'
}

/** Tell the main window's client a new diagnostic level; a document that boots later reads it from its boot answer. */
function announceDiagnosticLevel(): void {
  const level = diagnosticLevel()
  if (level === announcedDiagnosticLevel) return
  announcedDiagnosticLevel = level
  const contents = mainWindow?.webContents
  if (contents !== undefined && !contents.isDestroyed()) contents.send(IPC.diagnosticLevel, level)
}

/**
 * The complete Desktop state.
 * @param withLogs - Include the masked recent log, which only the recovery assistant in the shell window shows;
 *   the main window's settings poll this state every two seconds and would otherwise pay for a 128 KiB snapshot.
 */
function state(withLogs = false): DesktopState {
  // A broken in-app choice is still a choice that "Restore default" can remove.
  const usingDefaultDirectory = dataSource !== 'desktop' && !dataLocation.error
  let recovery: DesktopState['recovery']
  try {
    const repair = runtime.recovery.repairBackup(runtime.selected)
    recovery = { bundles: [], checkpoints: runtime.recovery.checkpoints(runtime.selected),
      ...(repair === null ? {} : { repairBackup: { id: repair.id, created: repair.created, fileCount: repair.fileCount, totalBytes: repair.totalBytes } }),
      profileDirectory: runtime.profiles.directory(runtime.selected), usingDefaultDirectory, diagnosticsFile, notice: recoveryNotice }
    try { recovery.bundles = runtime.recovery.bundles(runtime.selected) } catch (error) { recovery.error = String(error) }
  } catch (error) {
    recovery = { bundles: [], checkpoints: [], profileDirectory: join(home, 'profiles', runtime.selected),
      usingDefaultDirectory, error: String(error), diagnosticsFile, notice: recoveryNotice }
  }
  const remoteV3MigrationPending = !onboarding && !runtime.safeMode && !runtime.recoveryMode
    && runtime.profiles.remoteV3MigrationPending(runtime.selected)
  const remoteV3MigrationLegacyDesktop = remoteV3MigrationPending && detectLegacyAaV2DesktopInstalled()
  return { ...runtime.state(), logs: withLogs ? runtime.diagnostics.snapshot() : '', recovery, dataDirectory: { source: dataSource, environmentHome: environmentHome === undefined ? null : resolve(environmentHome) },
    onboarding, ...(onboarding ? { onboardingComputerUse } : {}), ...(remoteV3MigrationPending ? { remoteV3MigrationPending: true } : {}), ...(remoteV3MigrationLegacyDesktop ? { remoteV3MigrationLegacyDesktop: true } : {}), ...(experienceProgramLocked ? { experienceProgramLocked: true } : {}), platform: process.platform, version,
    ...(['darwin', 'win32', 'linux'].includes(process.platform) ? { updates: updates.snapshot() } : {}),
    ...(process.platform === 'linux' && app.isPackaged && !displayless && process.getuid?.() !== 0 ? { cliCommandAvailable: true } : {}),
    trayAvailable: native.available, notificationsAvailable: Notification.isSupported() }
}
let showingActionError = false

/** Show a non-fatal warning dialog for an action that failed without an in-page error handler. */
function showActionErrorDialog(options: {
  owner?: BrowserWindow | undefined
  message: string
  detail: string
  copyUrl?: string | undefined
}): void {
  if (quitting || displayless || showingActionError) return
  showingActionError = true
  const owner = options.owner && !options.owner.isDestroyed() ? options.owner : raiseDialogOwner()
  const buttons = options.copyUrl === undefined
    ? [t('关闭', 'Close')]
    : [t('复制链接', 'Copy link'), t('关闭', 'Close')]
  const box = {
    type: 'warning' as const,
    title: 'DSH Desktop Beta',
    message: options.message,
    detail: options.detail,
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
    noLink: true,
  }
  void (owner === undefined ? dialog.showMessageBox(box) : dialog.showMessageBox(owner, box))
    .then(result => {
      if (options.copyUrl !== undefined && result.response === 0) clipboard.writeText(options.copyUrl)
    })
    .catch(dialogError => runtime.diagnostics.append(String(dialogError), 'warn'))
    .finally(() => { showingActionError = false })
}

function handleOpenExternalFailure(url: string, error: unknown, action = 'open-external', owner?: BrowserWindow): void {
  const message = runtime.reportActionFailure(action, error)
  let protocol = ''
  try { protocol = new URL(url).protocol } catch { /* Ignore malformed URLs. */ }
  const displayUrl = url.length > 512 ? `${url.slice(0, 512)}…` : url
  const heading = protocol === 'mailto:'
    ? t('无法打开邮件链接', 'Could not open mail link')
    : t('无法在默认浏览器中打开链接', 'Could not open link in default browser')
  const hint = protocol === 'mailto:'
    ? t('系统未配置默认邮件应用，或外部应用启动失败。可复制链接后手动打开。', 'No default mail application is configured, or the external application failed to launch. You can copy the link and open it manually.')
    : t('系统未配置默认浏览器，或浏览器启动失败。可复制链接后在浏览器中手动打开。', 'No default browser is configured, or the browser failed to launch. You can copy the link and open it manually in a browser.')
  showActionErrorDialog({
    owner,
    message: heading,
    detail: `${hint}\n\n${displayUrl}\n\n${message}`,
    copyUrl: url,
  })
}

function run(value: DesktopCommand): void {
  void command(value, 'native').catch(error => {
    if (runtime.recoveryMode || runtime.failure !== '' || runtime.backend.state.phase === 'error') return
    const message = maskSecrets(error instanceof Error ? error.message : String(error))
    showActionErrorDialog({
      message: t('操作未完成', 'Action failed'),
      detail: message,
    })
  })
}

function assertSender(event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>, owner: BrowserWindow | undefined, origin: string): void {
  if (!owner || owner.isDestroyed() || event.sender !== owner.webContents
    || event.senderFrame !== owner.webContents.mainFrame || !event.senderFrame.url.startsWith(origin)) throw new Error('Rejected Next IPC sender')
}
function assertDesktopSender(event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>): void {
  if (event.sender === mainWindow?.webContents) assertSender(event, mainWindow, APP_URL)
  else assertSender(event, shellWindow, 'dsh-app://shell/')
}
/**
 * Carry the effective palette into the Platform login page, as upstream Desktop does.
 * `system` resolves through `nativeTheme.shouldUseDarkColors`, which follows the theme
 * source preload-theme.ts publishes.
 * @param authorizeUrl - authorization URL already validated by host-process.ts.
 * @returns the URL carrying `theme=light` or `theme=dark`.
 */
function platformLoginUrl(authorizeUrl: string): string {
  const url = new URL(authorizeUrl)
  url.searchParams.set('theme', currentThemeDark() ? 'dark' : 'light')
  return url.href
}
const windowHide = new WindowHideController()
function show(window: BrowserWindow, secondLaunch = false): void {
  if (quitting || window.isDestroyed()) return
  windowHide.cancel(window)
  pendingLinuxCloses.delete(window)
  if (window.isMinimized()) window.restore()
  else if (secondLaunch && process.platform === 'linux'
    && app.commandLine?.getSwitchValue?.('ozone-platform') === 'wayland'
    && window.isVisible() && !window.isFocused()) {
    // On Ubuntu Wayland a compositor-minimized surface can still report isMinimized() === false.
    window.hide()
  }
  window.show(); window.focus()
}
function dismissLinuxWindow(window: BrowserWindow): void {
  if (quitting || displayless || window.isDestroyed()) return
  persistMainWindowState(window)
  if (!runtime.preferences.closeToTray) { window.minimize(); return }
  if (pendingLinuxCloses.has(window)) return
  const request = Symbol()
  pendingLinuxCloses.set(window, request)
  void (async () => {
    if (!native.available && await hasLinuxTrayHost()) {
      if (pendingLinuxCloses.get(window) !== request) return
      if (!quitting && !window.isDestroyed() && runtime.preferences.closeToTray) native.createTray()
    }
    const registered = native.available && await hasLinuxTrayItem()
    if (pendingLinuxCloses.get(window) !== request) return
    pendingLinuxCloses.delete(window)
    if (quitting || window.isDestroyed()) return
    if (registered) windowHide.hide(window)
    else window.minimize()
  })()
}

function updateWindowMaterials(preferences: DesktopPreferences): void {
  const dark = currentThemeDark()
  for (const window of [mainWindow, shellWindow]) {
    if (window && !window.isDestroyed()) applyWindowMaterial(window, preferences, dark)
  }
  // Only the application preload listens for material changes. It reads the current value on load.
  const contents = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : undefined
  if (contents && !contents.isDestroyed() && !contents.isCrashed() && contents.getURL().startsWith(APP_URL)) {
    contents.send(IPC.material, windowMaterial(preferences))
  }
}
/**
 * Windows caption buttons never paint a fill of their own. Upstream fills them with the sidebar
 * color, which matches only the official caption band: full-window surfaces such as the official
 * onboarding and Platform sign-in pages paint that strip in the base background, leaving the
 * buttons a different shade. Transparent buttons show whatever the page paints beneath them, and
 * Electron derives their hover and press tint from the native theme rather than from this fill.
 */
const WINDOWS_CAPTION_FILL = '#00000000'

const MAIN_WINDOW_WIDTH = 1280
const MAIN_WINDOW_HEIGHT = 840
const MAIN_WINDOW_MIN_WIDTH = 800
const MAIN_WINDOW_MIN_HEIGHT = 580
/** Moves, resizes and zoom animations settle for this long before the main window is captured. */
const MAIN_WINDOW_STATE_DELAY_MS = 250
let settledMainWindowState: MainWindowState | undefined
let storedMainWindowState: MainWindowState | undefined
let mainWindowStateTimer: ReturnType<typeof setTimeout> | undefined

function restoreMainWindowState(): MainWindowState | undefined {
  try {
    storedMainWindowState = mainWindowState.read()
    if (storedMainWindowState === undefined) return undefined
    const { bounds, maximized } = storedMainWindowState
    const workArea = screen.getDisplayMatching(bounds).workArea
    return { bounds: fitMainWindowBounds(bounds, workArea, { width: MAIN_WINDOW_MIN_WIDTH, height: MAIN_WINDOW_MIN_HEIGHT }), maximized }
  } catch (error) {
    runtime.diagnostics.append(`failed to restore main-window state: ${error instanceof Error ? error.message : String(error)}`, 'warn')
    return undefined
  }
}

function persistMainWindowState(window: BrowserWindow): void {
  if (mainWindowStateTimer !== undefined) { clearTimeout(mainWindowStateTimer); mainWindowStateTimer = undefined }
  const state = captureMainWindowState(window, settledMainWindowState, process.platform)
  settledMainWindowState = state
  if (state === undefined || (storedMainWindowState !== undefined && sameMainWindowState(state, storedMainWindowState))) return
  try {
    mainWindowState.write(state)
    storedMainWindowState = state
  } catch (error) {
    runtime.diagnostics.append(`failed to save main-window state: ${error instanceof Error ? error.message : String(error)}`, 'warn')
  }
}

function scheduleMainWindowState(window: BrowserWindow): void {
  if (mainWindowStateTimer !== undefined) clearTimeout(mainWindowStateTimer)
  mainWindowStateTimer = setTimeout(() => persistMainWindowState(window), MAIN_WINDOW_STATE_DELAY_MS)
  mainWindowStateTimer.unref()
}

function createWindow(preload: string, primary = false): BrowserWindow {
  const restored = primary ? restoreMainWindowState() : undefined
  if (primary) settledMainWindowState = restored
  const dark = currentThemeDark()
  const window = new BrowserWindow({ width: MAIN_WINDOW_WIDTH, height: MAIN_WINDOW_HEIGHT, minWidth: MAIN_WINDOW_MIN_WIDTH, minHeight: MAIN_WINDOW_MIN_HEIGHT,
    ...(restored?.bounds ?? {}),
    show: false, title: 'DSH Desktop Beta',
    ...(process.platform !== 'darwin' ? { icon: appWindowIcon(root, process.platform, runtime.preferences.appIcon, systemDark()) } : {}),
    ...(!primary ? auxiliaryWindowChromeOptions() : {}),
    ...(process.platform === 'linux' && primary ? {
      backgroundColor: dark ? '#1b1b1c' : '#f9fafb',
      frame: false,
      autoHideMenuBar: true,
    } : {}),
    ...(process.platform === 'win32' && primary ? {
      // Match the official initial canvas before the renderer paints its theme.
      backgroundColor: dark ? '#1b1b1c' : '#f9fafb',
      titleBarStyle: 'hidden' as const,
      titleBarOverlay: { height: WINDOWS_TITLEBAR_HEIGHT, color: WINDOWS_CAPTION_FILL,
        symbolColor: dark ? '#f9fafb' : '#0f1115' },
    } : {}),
    ...(process.platform === 'darwin' ? {
      ...(primary ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 18 } } : {}),
      vibrancy: runtime.preferences.macosMaterial === 'transparent' ? 'sidebar' as const : undefined,
      visualEffectState: 'active' as const, backgroundColor: '#00000000',
      // A click on an inactive window also reaches the page, so one click both activates and acts.
      acceptFirstMouse: true,
    } : {}),
    // `webviewTag` only on the application document: every attachment is still refused unless
    // `DesktopBrowserGuests` issued the lease, and the guest itself never gets the tag.
    // Auxiliary shell windows run in their own partition so only the main application window shares defaultSession.
    webPreferences: {
      preload: join(root, 'lib', preload),
      ...(!primary ? { partition: SHELL_PARTITION } : {}),
      contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: primary,
    },
  })
  // Keep the primitive ID: late console events can arrive after the native window is destroyed.
  const consoleWebContentsId = window.webContents.id
  let intervalStart = Date.now()
  let count = 0
  let failureCount = 0
  // The Host log otherwise misses client slot failures: the renderer can retire
  // an entry (and its portalled dialog) without crashing the Electron process.
  window.webContents.on('console-message', (event) => {
    // Electron puts the message, its level and its source on the event; never assume the text exists.
    const { message, level, sourceId, lineNumber } = event
    if (typeof message !== 'string') return
    // The Next client reports slot crashes and uncaught errors with their plugin and stack; the main frame's
    // console copies would only repeat those records.
    if (window === mainWindow && clientReports?.document === rendererDocumentId && event.frame?.parent === null && CLIENT_REPORTED.test(message)) return
    const failure = level === 'error'
    const bootWarning = message.startsWith('web boot: warning')
    const important = failure || bootWarning
    if (!important && !runtime.preferences.developerLogging) return
    if (Date.now() - intervalStart >= 1000) { intervalStart = Date.now(); count = 0; failureCount = 0 }
    const currentCount = important ? ++failureCount : ++count
    if (currentCount > 100) {
      if (currentCount === 101) runtime.diagnostics.record({ source: 'renderer', event: 'console.rate-limited', level: 'warn' })
      return
    }
    runtime.diagnostics.record({ source: 'renderer', event: 'console', level: failure ? 'error' : bootWarning || level === 'warning' ? 'warn' : 'info',
      message: message.slice(0, 8192), developer: !important, fields: { webContentsId: consoleWebContentsId,
        ...(typeof sourceId === 'string' ? { sourceId: sourceId.slice(0, 2048) } : {}),
        ...(Number.isFinite(lineNumber) ? { lineNumber } : {}) } })
  })
  window.once('ready-to-show', () => {
    const maximize = restored?.maximized === true && !quitting && !window.isDestroyed()
    // Windows and Linux show a hidden window maximized at once. A macOS zoom of a hidden window
    // leaves it beside the Stage Manager strip instead, so macOS zooms after the first show.
    if (maximize && process.platform !== 'darwin') window.maximize()
    show(window)
    if (maximize && process.platform === 'darwin') window.maximize()
  })
  applyWindowMaterial(window, runtime.preferences, dark)
  // Shutdown, restart and log-off must not wait on a quit confirmation. query-session-end is only a question
  // that another application can veto without any follow-up message, so it does not count.
  if (process.platform === 'win32') window.on('session-end', () => { sessionEnding = true })
  // A cancelled macOS shutdown leaves the process running, and user attention on a window shows the session continues.
  else window.on('focus', () => { sessionEnding = false }).on('show', () => { sessionEnding = false })
  if (primary) {
    window.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === ',' && (input.control || input.meta) && !input.alt) { event.preventDefault(); openControls() }
      // Linux no longer has a native menu carrying the F12 and Ctrl+Q accelerators.
      if (process.platform !== 'linux' || input.type !== 'keyDown') return
      if (input.key === 'F12' && !input.control && !input.meta && !input.alt && !input.shift) { event.preventDefault(); window.webContents.toggleDevTools() }
      else if (input.key.toLowerCase() === 'q' && (input.control || input.meta) && !input.alt && !input.shift) { event.preventDefault(); run({ type: 'quit' }) }
    })
    if (process.platform === 'linux') {
      window.on('close', event => {
        persistMainWindowState(window)
        if (!quitting) { event.preventDefault(); app.quit() }
      })
      const sendMaximized = (): void => {
        if (!window.isDestroyed()) window.webContents.send(IPC.linuxMaximized, window.isMaximized())
      }
      window.on('maximize', sendMaximized)
      window.on('unmaximize', sendMaximized)
      window.webContents.on('did-finish-load', sendMaximized)
      const onLinuxCaption = (event: Electron.IpcMainEvent, action: unknown): void => {
        if (quitting || displayless || window.isDestroyed() || event.sender !== window.webContents
          || event.senderFrame !== window.webContents.mainFrame) return
        if (action === 'maximize') {
          if (window.isMaximized()) window.unmaximize()
          else window.maximize()
        } else if (action === 'minimize') {
          window.minimize()
        } else if (action === 'dismiss') {
          dismissLinuxWindow(window)
        }
      }
      ipcMain.on(IPC.linuxCaption, onLinuxCaption)
      window.once('closed', () => { ipcMain.removeListener?.(IPC.linuxCaption, onLinuxCaption) })
    } else {
      window.on('close', event => {
        persistMainWindowState(window)
        if (!quitting && runtime.preferences.closeToTray && native.available) { event.preventDefault(); windowHide.hide(window) }
        else if (!quitting) { event.preventDefault(); app.quit() }
      })
    }
    const schedule = (): void => scheduleMainWindowState(window)
    window.on('move', schedule).on('resize', schedule).on('maximize', schedule).on('unmaximize', schedule)
    window.on('focus', () => { cloudExperiments.onWindowFocus() })
    let lastWindowVisible: boolean | undefined
    const syncWindowVisibility = (): void => {
      const visible = isMainWindowForeground(window)
      if (visible === lastWindowVisible) return
      lastWindowVisible = visible
      if (!window.isDestroyed()) window.webContents.send(IPC.windowVisibility, visible)
    }
    window
      .on('show', syncWindowVisibility)
      .on('hide', syncWindowVisibility)
      .on('minimize', syncWindowVisibility)
      .on('restore', syncWindowVisibility)
      .on('focus', syncWindowVisibility)
      .on('blur', syncWindowVisibility)
    window.webContents.on('did-finish-load', () => {
      lastWindowVisible = undefined
      syncWindowVisibility()
    })
    // Only the application document marks its platform, which the official fullscreen rules are scoped to.
    syncWindowFullscreenState(window, process.platform)
  }
  const openExternal = (url: string): void => {
    try {
      if (['https:', 'http:', 'mailto:'].includes(new URL(url).protocol)) {
        void shell.openExternal(url).catch(error => handleOpenExternalFailure(url, error, 'open-external', window))
      }
    } catch { /* Ignore malformed external links. */ }
  }
  installWindowNavigationGuards(window.webContents, { primary, openExternal })
  // The official Desktop pops the same editing menu: native roles without shortcut
  // labels, availability from Chromium, and Windows labels in the application language.
  installEditingContextMenu(window.webContents, window, {
    platform: process.platform,
    labels: () => resolveDesktopLocale(windowsLanguage).messages,
    menu: () => Menu,
  })
  return window
}

function openSettings(page: DesktopSettingsPage = 'general'): void {
  // Without a display there is no window to open; browser access is the only way in.
  if (quitting || displayless) return
  if (onboarding) { openControls('onboarding'); return }
  if (runtime.recoveryMode || runtime.state().phase === 'error') { openControls('recovery'); return }
  pendingSettings = page
  openMain()
  mainWindow?.webContents.send(IPC.settingsOpen)
}

function openControls(page: 'general' | 'profiles' | 'create-profile' | 'tools' | 'recovery' | 'permissions' | 'onboarding' = 'general'): void {
  if (quitting || displayless) return
  if (page === 'general' || page === 'tools' || page === 'permissions') { openSettings(page === 'permissions' ? 'permissions' : 'general'); return }
  if (page === 'recovery' && !runtime.safeMode && !runtime.recoveryMode) {
    rendererRecovery?.stop()
    runtime.recoveryMode = true
    onboarding = false
    // Destroy bypasses the normal close-to-tray/app-quit handler.
    const previousMain = mainWindow
    mainWindow = undefined
    replacingWindow = true
    try { previousMain?.destroy() } finally { replacingWindow = false }
    const stopping = runtime.backend.stop().finally(() => {
      if (recoveryStopping === stopping) recoveryStopping = undefined
    })
    recoveryStopping = stopping
    void stopping.catch(error => runtime.diagnostics.append(String(error), 'error'))
    native.refresh()
  }
  const locale = nativeLocale.resolve(runtime.selected, windowsLanguage)
  windowsLanguage = locale
  const url = `${SHELL_URL}?locale=${locale}&platform=${process.platform}&frame=${auxiliaryWindowHasCustomFrame()}#${page}`
  const resize = (window: BrowserWindow): void => {
    const creating = page === 'create-profile'
    window.setResizable(!creating)
    window.setMinimumSize(creating ? 420 : 680, creating ? 330 : 560)
    window.setSize(creating ? 480 : page === 'onboarding' ? 1040 : 850, creating ? 360 : page === 'onboarding' ? 720 : 800)
    if (process.platform === 'darwin') window.setWindowButtonPosition?.({ x: 16, y: page === 'onboarding' ? 18 : 12 })
  }
  let existing = shellWindow && !shellWindow.isDestroyed() ? shellWindow : undefined
  if (existing?.webContents.isCrashed()) {
    replacingWindow = true
    try { existing.destroy() } finally { replacingWindow = false }
    existing = undefined
  }
  if (existing && page === 'onboarding' && existing.webContents.getURL() === url) { show(existing); return }
  const owner = existing ?? createWindow('preload-shell.cjs')
  if (!existing) {
    shellWindow = owner
    owner.once('closed', () => { if (shellWindow === owner) shellWindow = undefined })
    owner.webContents.on('render-process-gone', (_event, details) => {
      if (quitting || shellWindow !== owner || owner.isDestroyed() || details.reason === 'clean-exit') return
      runtime.diagnostics.record({ source: 'renderer', event: 'process-gone', level: 'error',
        fields: { window: 'shell', reason: details.reason, exitCode: details.exitCode } })
    })
  }
  resize(owner)
  void owner.loadURL(url).catch(error => {
    if (!quitting && shellWindow === owner && !owner.isDestroyed()) runtime.diagnostics.append(String(error), 'error')
  })
  if (existing) show(owner)
}
function openMain(secondLaunch = false): void {
  if (quitting || confirmingDataDirectory || displayless) return
  if (runtime.recoveryMode || runtime.state().phase === 'error') { openControls('recovery'); return }
  if (onboarding) { openControls('onboarding'); return }
  if (mainWindow && !mainWindow.isDestroyed()) { show(mainWindow, secondLaunch); return }
  mainWindow = createWindow('preload-app.cjs', true)
  const owner = mainWindow
  const resetTextures = () => { void textures?.reset().catch(error => runtime.diagnostics.append(`Shared texture reset failed: ${String(error)}`, 'warn')) }
  owner.webContents.on('did-navigate', resetTextures)
  owner.webContents.on('render-process-gone', resetTextures)
  owner.once('closed', resetTextures)
  rendererHealthy = false
  // The guest owner installs its own navigation, crash and destruction release paths.
  browserGuests.bind(owner, (guest, name) => desktopShortcuts!.attachGuest(owner, guest, name))
  desktopShortcuts!.attach(owner)
  resetRendererRecovery(owner)
  mainWindow.on('closed', () => {
    if (mainWindow !== owner) return
    rendererRecovery?.stop()
    mainWindow = undefined; onboardingSurfaceActive = false
  })
  mainWindow.webContents.on('did-start-navigation', (details, _url, inPlace, isMain) => {
    if (!isMain || inPlace || mainWindow !== owner) return
    const pending = pendingNavigation?.owner === owner ? pendingNavigation : undefined
    if (pending) pendingNavigation = undefined
    const cause = pending?.cause ?? 'page'
    rendererDocumentId = randomUUID()
    // Every document records who started it, so a reload without recovery records is still attributable.
    runtime.diagnostics.record({ source: 'renderer', event: 'renderer.navigation', fields: { cause, initiator: details.initiator ? 'frame' : 'none' } })
    rendererRecovery?.navigating(cause)
  })
  mainWindow.webContents.on('did-finish-load', () => {
    if (mainWindow !== owner) return
    rendererRecovery?.loaded()
    if (runtime.backend.state.phase === 'ready') rendererRecovery?.booted()
  })
  // Chromium reports a main window that stopped answering input, and again once it answers.
  let unresponsiveAt: number | undefined
  owner.on('unresponsive', () => {
    if (quitting || mainWindow !== owner || unresponsiveAt !== undefined) return
    unresponsiveAt = Date.now()
    runtime.diagnostics.record({ source: 'renderer', event: 'window.unresponsive', level: 'warn' })
  })
  owner.on('responsive', () => {
    if (quitting || mainWindow !== owner || unresponsiveAt === undefined) return
    runtime.diagnostics.record({ source: 'renderer', event: 'window.responsive', fields: { durationMs: Date.now() - unresponsiveAt } })
    unresponsiveAt = undefined
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (quitting || mainWindow !== owner || owner.isDestroyed() || runtime.recoveryMode) return
    // Preserve the native exit code even when automatic recovery succeeds.
    runtime.diagnostics.record({ source: 'renderer', event: 'process-gone', level: 'error', fields: { reason: details.reason, exitCode: details.exitCode } })
    if (details.reason === 'clean-exit') return
    runtime.memory.incident({ process: 'renderer', reason: details.reason, exitCode: details.exitCode })
    failRenderer(owner, new Error(`Renderer: ${details.reason}`))
  })
  mainWindow.webContents.on('preload-error', (_event, _path, error) => failRenderer(owner, error))
  mainWindow.webContents.on('did-fail-load', (_event, code, message, _url, isMain) => {
    if (isMain && code !== -3) failRenderer(owner, new Error(message))
  })
  void loadMainDocument(owner, 'open').catch(error => failRenderer(owner, error))
}

function resetRendererRecovery(owner: BrowserWindow): void {
  rendererRecovery?.stop()
  rendererDocumentId = randomUUID()
  rendererRecovery = new NextRendererRecovery({
    available: () => !quitting && !runtime.recoveryMode && mainWindow === owner && !owner.isDestroyed() && runtime.backend.state.phase !== 'error',
    reload: () => loadMainDocument(owner, 'recovery'),
    exhausted: detail => {
      const unresponsive = runtime.hostUnresponsiveError?.({ requireConfirmed: false, downstreamSymptom: detail })
      if (unresponsive !== undefined) runtime.report(unresponsive, 'host-runtime')
      else runtime.report(new Error(`Renderer recovery exhausted: ${detail}`), rendererHealthy ? 'renderer-runtime' : 'renderer-startup')
    },
    healthy: () => { rendererHealthy = true },
    record: (event, fields) => {
      // A scheduled or exhausted recovery means the page failed; the report it leads to records the failure itself.
      const level = event === 'renderer.recovery.scheduled' || event === 'renderer.recovery.exhausted' ? 'warn' : 'info'
      runtime.diagnostics.record({ source: 'renderer', event, level, fields })
      // A freshly mounted interface is the sample worth keeping until the next periodic one.
      if (event === 'renderer.ready') void rendererEvidence.refresh()
    },
  })
}

function failRenderer(owner: BrowserWindow, error: unknown): void {
  if (quitting || runtime.recoveryMode || mainWindow !== owner || owner.isDestroyed()) return
  rendererRecovery?.fail(error instanceof Error ? error.message : String(error))
}
/** Cancelled or retired window navigations are not Host failures. */
async function loadMainDocument(owner: BrowserWindow, cause: Exclude<DesktopNavigationCause, 'page'>): Promise<void> {
  const pending = { owner, cause }
  pendingNavigation = pending
  try { await owner.loadURL(APP_URL) } catch (error) {
    if (quitting || owner.isDestroyed() || mainWindow !== owner) return
    const failure = error as { code?: string; errno?: number }
    if (failure?.code === 'ERR_ABORTED' || failure?.errno === -3) return
    throw error
  } finally {
    // A load that settles before its navigation starts must not claim the page's next navigation.
    if (pendingNavigation === pending) pendingNavigation = undefined
  }
}

async function reloadMain(): Promise<void> {
  onboardingSurfaceActive = false
  const existing = mainWindow
  openMain()
  // A newly created window already started its first navigation in openMain().
  if (existing && existing === mainWindow && !existing.isDestroyed()) {
    resetRendererRecovery(existing)
    await loadMainDocument(existing, 'reload').catch(error => failRenderer(existing, error))
  }
}

/**
 * Raise the window a modal dialog must belong to, and return it as its owner.
 *
 * Electron's `dialog.*` overloads that take no `BrowserWindow` open an unowned
 * top-level window. On Windows that window disables nothing and is ordered
 * against every other top-level window, so one click on the app sends the
 * prompt behind it leaving no taskbar hint and no visual trace. Every recovery
 * action waits on `confirmed()` before it touches a single file, so an occluded
 * prompt is indistinguishable from an action that hung forever: no file change,
 * no diagnostic line, no error, and no timeout to end it. Owning the dialog
 * makes it window-modal, which is what the recovery UI's own busy state already
 * promises the user.
 *
 * Recovery, safe mode and onboarding all run in `shellWindow` while
 * `mainWindow` is destroyed, and `shellWindow` is only open while the user is
 * looking at it, so preferring it puts the prompt on the surface that raised it.
 *
 * @returns the owning window, or `undefined` when no window is alive and an
 *   unowned dialog is the only thing left.
 */
function raiseDialogOwner(): BrowserWindow | undefined {
  for (const window of [shellWindow, mainWindow]) {
    if (window === undefined || window.isDestroyed()) continue
    show(window)
    return window
  }
  return undefined
}

async function confirmed(message: string, detail = t('将停止当前 Host，正在运行的任务会被中断。', 'This stops the current Host and interrupts running tasks.')): Promise<boolean> {
  const owner = raiseDialogOwner()
  const options = { type: 'question' as const, title: 'DSH Desktop Beta', message, detail,
    buttons: [t('继续', 'Continue'), t('取消', 'Cancel')], defaultId: 1, cancelId: 1 }
  const result = await (owner === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(owner, options))
  return result.response === 0 && !quitting
}
/** Explain a folder choice that overlaps the installation; true opens the folder dialog again. */
async function chooseAgain(purpose: ProgramDirectoryPurpose, overlap: ProgramDirectoryOverlap, owner: BrowserWindow | undefined): Promise<boolean> {
  const text = programDirectoryRefusal(purpose, overlap, program, language())
  const options = { type: 'warning' as const, title: text.title, message: text.message, detail: text.detail,
    buttons: [...text.buttons], defaultId: 0, cancelId: 1, noLink: true }
  const result = await (owner === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(owner, options))
  return result.response === 0 && !quitting
}
/** Say where Profile repair saved the previous configuration before the relaunch opens Desktop setup. */
async function announceRepair(backup: string): Promise<void> {
  const owner = raiseDialogOwner()
  const options = { type: 'info' as const, title: 'DSH Desktop Beta', message: t('Profile 已修复', 'Profile repaired'),
    detail: t(`修复前的配置已备份到：\n${backup}\n\n应用将重启并打开设置向导，请重新选择插件市场、远程控制等功能。如需撤销修复，可在恢复助手的“快速恢复”页恢复修复前的配置。`,
      `The previous configuration was backed up to:\n${backup}\n\nThe app will restart and open the setup wizard, where you can choose Market, remote control and other features again. To undo the repair, restore the previous configuration from Quick recovery in the recovery assistant.`),
    buttons: [t('重启', 'Restart'), t('在文件夹中显示', 'Show in Folder')], defaultId: 0, cancelId: 0 }
  const result = await (owner === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(owner, options))
  if (result.response === 1) shell.showItemInFolder(backup)
}
function confirmLanAccess(): Promise<boolean> {
  return confirmed(
    t('允许局域网 HTTPS 访问？', 'Allow LAN access over HTTPS?'),
    t('同一网络中的设备可以连接。请仅向可信设备分享登录链接，并在设备上核对和信任 CA 证书。', 'Devices on your local network can connect. Share login links only with trusted devices, and verify and trust the CA certificate on each device.'),
  )
}
/** Linux packages and portable Windows copies are not installed in the app: open the release page, which carries every package format. */
function openUpdateDownload(version: string | undefined): void {
  const url = releaseNotesUrl(version)
  void shell.openExternal(url).catch(error => handleOpenExternalFailure(url, error, 'update-download'))
}
async function promptAvailableUpdate(): Promise<void> {
  if (quitting || runtime.busy) return
  const snapshot = updates.snapshot()
  const manual = manualUpdate(snapshot, process.platform)
  if (snapshot.phase !== 'available' || !snapshot.installable && !manual) return
  const owner = raiseDialogOwner()
  const options = {
    type: 'info' as const,
    title: 'DSH Desktop Beta',
    message: updateLabel(snapshot, windowsLanguage),
    buttons: [manual ? t('前往下载', 'Open download page') : t('下载更新', 'Download update'), t('稍后', 'Later')],
    defaultId: 0,
    cancelId: 1,
    detail: manual ? manualUpdateHint(windowsLanguage, snapshot.portable) : t('下载完成后可一键安装并重启。', 'When the download finishes, choose Install and restart.'),
  }
  const choice = await (owner === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(owner, options))
  if (choice.response !== 0 || quitting) return
  if (manual) openUpdateDownload(snapshot.version)
  else if (!runtime.busy) void updates.download()
}
async function openPath(path: string): Promise<void> { const error = await shell.openPath(path); if (error) throw new Error(error) }

type CommandSource = 'app' | 'shell' | 'native' | 'web'

async function command(value: unknown, source: CommandSource = 'app'): Promise<boolean | string | null | void> {
  if (!value || typeof value !== 'object' || !('type' in value)) throw new Error('Invalid Next command')
  const input = value as Record<string, unknown>
  const type = input.type
  if (typeof type !== 'string') throw new Error('Invalid Next command')
  // Match Stable's restartRequest lifetime: share an in-flight request and
  // release it after success, cancellation or failure so recovery can retry.
  if (['safe-mode', 'normal-mode', 'recover', 'restart', 'rollback', 'repair-global', 'restart-app', 'restart-recovery'].includes(type)) {
    if (recoveryRequest !== undefined) return recoveryRequest
    const request = loggedCommand(input, type, source).finally(() => {
      if (recoveryRequest === request) recoveryRequest = undefined
    }) as Promise<boolean | void>
    recoveryRequest = request
    return request
  }
  return loggedCommand(input, type, source)
}

async function loggedCommand(input: Record<string, unknown>, type: string, source: CommandSource): Promise<boolean | string | null | void> {
  // Each action replaces the previous action's failure notice; the failure recovery shows stays.
  runtime.actionFailure = ''
  const end = runtime.diagnostics.operation('electron.commands', type, { caller: source }, true)
  const wasRecovery = runtime.recoveryMode
  const wasFailure = runtime.failure
  let hostDisrupted = false
  try {
    const result = await performCommand(input, type, source, () => { hostDisrupted = true })
    end()
    return result
  } catch (error) {
    end(error)
    if ((!wasRecovery && runtime.recoveryMode) || (runtime.failure !== '' && runtime.failure !== wasFailure) || runtime.backend.state.phase === 'error') {
      // A Host/startup failure or rollback emergency stop already entered recovery with its own stage.
    } else if (hostDisrupted && !runtime.recoveryMode && runtime.backend.state.phase !== 'ready') {
      runtime.report(error, 'desktop-runtime')
    } else {
      runtime.reportActionFailure(type, error)
    }
    throw error
  }
}

async function performCommand(input: Record<string, unknown>, type: string, source: CommandSource, markHostDisrupted: () => void): Promise<boolean | string | null | void> {
  const web = source === 'web'
  if (type === 'confirm-lan') return confirmLanAccess()
  if (type === 'pick-data-directory') {
    if (web) throw new Error('Invalid Next command')
    if (source === 'app' && (runtime.safeMode || runtime.recoveryMode)) throw new Error(t('安全模式和恢复模式下请使用恢复助手。', 'In Safe Mode or recovery mode, use the recovery assistant.'))
    pickingDataDirectory ??= pickDataDirectory().finally(() => { pickingDataDirectory = undefined })
    return pickingDataDirectory
  }
  // Setup offers the choice before the Host starts; the change notification shows the icon at once.
  if (type === 'app-icon') { runtime.saveAppIcon(input.appIcon); return }
  if (type === 'controls') {
    if (input.page !== undefined && (typeof input.page !== 'string' || !['general', 'profiles', 'create-profile', 'tools', 'recovery', 'permissions'].includes(input.page))) throw new Error('Invalid controls page')
    openControls(input.page as Parameters<typeof openControls>[0]); return
  }
  if (type === 'close-controls') { shellWindow?.close(); return }
  if (type === 'manage-dsh-command') {
    if (web || displayless || process.platform !== 'linux') return
    await appImageWork
    await commandManager.show()
    return
  }
  if (type === 'quit') { app.quit(); return }
  if (['check-updates', 'download-update', 'install-update'].includes(type)) {
    if (!['darwin', 'win32', 'linux'].includes(process.platform) || quitting || runtime.busy) return
    if (type === 'check-updates') {
      if (web) {
        await updates.check().catch(error => runtime.diagnostics.append(String(error), 'warn'))
        return
      }
      void updates.check().then(async () => {
        if (source !== 'native' || quitting) return
        const snapshot = updates.snapshot()
        if (snapshot.phase === 'available' && (snapshot.installable || manualUpdate(snapshot, process.platform))) await promptAvailableUpdate()
        else {
          const owner = raiseDialogOwner()
          const options = { type: 'info' as const, title: 'DSH Desktop Beta', message: updateLabel(snapshot, windowsLanguage) }
          await (owner === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(owner, options))
        }
      }).catch(error => runtime.diagnostics.append(String(error), 'warn'))
    } else if (type === 'download-update') {
      const snapshot = updates.snapshot()
      if (manualUpdate(snapshot, process.platform)) openUpdateDownload(snapshot.version)
      else void updates.download()
    } else {
      if (updates.snapshot().phase !== 'ready') return
      // Installing quits the app: it asks once, before the installer is staged, as any quit asks.
      if (!await quitConfirmation.confirm('update') || quitting || runtime.busy || updates.snapshot().phase !== 'ready') return
      void updates.install()
    }
    return
  }
  if (runtime.busy || deferredServiceRestart !== undefined || quitting) throw new Error(t('另一项操作正在进行，请稍候。', 'Another operation is in progress.'))
  runtime.busy = true; native.refresh()
  try {
    if (type === 'dismiss-remote-v3-migration') {
      if (!runtime.safeMode && !runtime.recoveryMode) {
        runtime.profiles.dismissRemoteV3Migration(runtime.selected)
      }
      return
    }
    if (type === 'onboarding-complete' || type === 'onboarding-skip') {
      if (!onboarding || runtime.safeMode || runtime.recoveryMode || input.profile !== runtime.selected) throw new Error('Onboarding is unavailable for this Profile')
      if (type === 'onboarding-complete' && ((input.browserAccess !== undefined && typeof input.browserAccess !== 'boolean')
        || (input.networkExposure !== undefined && input.networkExposure !== 'loopback' && input.networkExposure !== 'lan')
        || (input.experienceProgram !== undefined && typeof input.experienceProgram !== 'boolean'))) throw new Error('Invalid setup choices')
      // The Host has not loaded this Profile yet. Commit choices before starting it.
      runtime.profiles.finishOnboarding(runtime.selected, type === 'onboarding-complete'
        ? { features: input.features, computerUse: input.computerUse } : undefined)
      if (type === 'onboarding-complete' && (typeof input.browserAccess === 'boolean' || typeof input.experienceProgram === 'boolean')) {
        const nextBrowserAccess = typeof input.browserAccess === 'boolean' ? input.browserAccess : runtime.preferences.browserAccess
        const nextExperienceProgram = typeof input.experienceProgram === 'boolean' ? input.experienceProgram : runtime.preferences.experienceProgram
        runtime.writePreferences({
          ...runtime.preferences,
          browserAccess: nextBrowserAccess,
          networkExposure: nextBrowserAccess ? (input.networkExposure ?? runtime.preferences.networkExposure) : 'loopback',
          experienceProgram: nextExperienceProgram,
        })
      }
      onboarding = false
      syncExperienceProgram(runtime.preferences)
      try { runtime.profiles.ensureAgentBridgeDefault(runtime.selected) }
      catch (error) { runtime.diagnostics.append(String(error), 'warn') }
      try { runtime.profiles.ensureTokensAnywhereDefault(runtime.selected) }
      catch (error) { runtime.diagnostics.append(String(error), 'warn') }
      if (effectiveExperienceProgram()) {
        cloudExperiments.start()
        pluginUpdates.start()
      }
      if (shellWindow) windowHide.hide(shellWindow)
      void runtime.start().catch(() => {})
      openMain()
      shellWindow?.close()
      return
    }
    if (type === 'restart-onboarding') {
      if (runtime.safeMode || runtime.recoveryMode) throw new Error('Onboarding is unavailable in safe or recovery mode')
      if (onboarding) { openControls('onboarding'); return }
      if (!await confirmed(t('重新打开设置向导？', 'Reopen the setup wizard?'),
        t('应用将重启，并带入当前 Profile 的设置。正在运行的任务会中断。', 'The app will restart with your current Profile settings selected. Running tasks will be interrupted.'))) return
      relaunch = relaunchArguments(process.argv.slice(1), false, false, true)
      quitWithoutConfirmation()
      return
    }
    if (type === 'restart-app' || type === 'restart-recovery') {
      if (web) {
        if (type !== 'restart-app') throw new Error('Invalid Next command')
        scheduleDeferredServiceRestart(() => {
          relaunch = relaunchArguments(process.argv.slice(1), false, runtime.safeMode)
          quitWithoutConfirmation()
        })
        return
      }
      // Quit and Restart asks as quitting does; the recovery restart explains itself in its own dialog.
      if (!await (type === 'restart-recovery'
        ? confirmed(t('重启应用并进入恢复模式？', 'Restart the application in recovery mode?'),
          t('应用将先打开恢复助手，暂不加载当前 Profile 和插件。正在运行的任务会中断。', 'The recovery assistant will open before loading the current Profile and plugins. Running tasks will be interrupted.'))
        : quitConfirmation.confirm('restart')) || quitting) return
      relaunch = relaunchArguments(process.argv.slice(1), type === 'restart-recovery', runtime.safeMode)
      quitWithoutConfirmation()
      return
    }
    if (type === 'create') { runtime.profiles.create(profileName(input.name)); return }
    if (type === 'delete') {
      const name = profileName(input.name)
      if (name === runtime.selected || name === DEFAULT_PROFILE) throw new Error(t('不能移除当前或默认 Profile。', 'Cannot remove the active or default Profile.'))
      if (web || await confirmed(t(`移除 Profile「${name}」？`, `Remove Profile “${name}”?`), t('其文件将移入恢复备份目录。共享的会话和设置会保留。', 'Its files move to recovery backups. Shared sessions and settings are retained.'))) runtime.recovery.removeProfile(name, runtime.selected)
      return
    }
    if (type === 'reload') {
      if (runtime.recoveryMode || onboarding) { openMain(); return }
      let hotReload: DesktopHotReloadResult | undefined
      let hotReloadError: unknown
      try {
        hotReload = await runtime.hotReload()
      } catch (error) {
        hotReloadError = error
        runtime.diagnostics.record({ source: 'desktop', event: 'hot-reload.failed', level: 'warn', error })
      }
      if (quitting) return
      if (hotReloadError instanceof DesktopHostControlTimeoutError) {
        const unresponsive = runtime.hostUnresponsiveError?.({ requireConfirmed: true, cause: hotReloadError })
        if (unresponsive !== undefined) {
          runtime.report(unresponsive, 'host-runtime')
          return
        }
      }
      if (hotReload !== undefined) {
        runtime.diagnostics.record({
          source: 'desktop',
          event: 'hot-reload.complete',
          fields: {
            applied: hotReload.applied,
            warnings: hotReload.warnings.length,
            pendingCount: hotReload.pendingCount,
            restartReason: hotReload.restartReason ?? null,
          },
          ...(hotReload.warnings.length > 0 ? { data: { warnings: hotReload.warnings } } : {}),
        })
      }
      await reloadMain()
      if (quitting || displayless || runtime.recoveryMode || runtime.failure !== '') return
      if (hotReloadError !== undefined) {
        const message = maskSecrets(hotReloadError instanceof Error ? hotReloadError.message : String(hotReloadError))
        const owner = raiseDialogOwner()
        const options = {
          type: 'warning' as const,
          title: 'DSH Desktop Beta',
          message: t('热重载未能完成', 'Hot reload did not complete'),
          detail: t(
            `界面已重新加载，但插件服务热重载失败：\n${message}\n\n如果问题仍存在，可以重启应用。`,
            `The interface reloaded, but plugin service hot reload failed:\n${message}\n\nIf the problem persists, restart the application.`,
          ),
          buttons: [t('确定', 'OK'), t('重启应用', 'Restart app')],
          defaultId: 0,
          cancelId: 0,
        }
        const choice = await (owner === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(owner, options))
        if (choice.response === 1 && !quitting && await quitConfirmation.confirm('restart') && !quitting) {
          relaunch = relaunchArguments(process.argv.slice(1), false, runtime.safeMode)
          quitWithoutConfirmation()
        }
        return
      }
      if (hotReload !== undefined && (hotReload.restartReason !== undefined || hotReload.pendingCount > 0)) {
        const owner = raiseDialogOwner()
        const detail = hotReload.restartReason === 'package-moved'
          ? t('界面已热重载，但部分插件包路径已变更，重启应用后才能加载最新版本。',
            'The interface hot-reloaded, but a plugin package moved on disk and requires a restart to load the new version.')
          : hotReload.pendingCount > 0
            ? t(`界面已热重载，但有 ${hotReload.pendingCount} 个已更改的模块无法热替换，重启应用后才会生效。`,
              `The interface hot-reloaded, but ${hotReload.pendingCount} changed module(s) cannot be hot-replaced and will take effect after a restart.`)
            : t('界面已热重载，但部分已加载模块无法与磁盘比较，建议重启应用以确保所有插件为最新。',
              'The interface hot-reloaded, but some loaded modules could not be compared with disk. Restart the application to ensure all plugins are up to date.')
        const options = {
          type: 'info' as const,
          title: 'DSH Desktop Beta',
          message: t('部分更改需要重启应用才能生效', 'Some changes require restarting the application'),
          detail,
          buttons: [t('立即重启', 'Restart now'), t('稍后', 'Later')],
          defaultId: 0,
          cancelId: 1,
        }
        const choice = await (owner === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(owner, options))
        if (choice.response === 0 && !quitting && await quitConfirmation.confirm('restart') && !quitting) {
          relaunch = relaunchArguments(process.argv.slice(1), false, runtime.safeMode)
          quitWithoutConfirmation()
        }
      }
      return
    }
    if (type === 'devtools') { openMain(); (runtime.recoveryMode || onboarding ? shellWindow : mainWindow)!.webContents.toggleDevTools(); return }
    if (type === 'recovery-action') {
      await recoveryAction(input)
      return
    }
    if (type === 'terminal') {
      await prepareHostEnvironment()
      const target = runtime.terminalTarget(source === 'shell')
      openDesktopTerminal({ platform: process.platform, appExecutable: process.execPath, dshBootstrapPath: join(root, 'lib', 'desktop-cli.js'),
        pnpmBinPath: bundledPnpmEntry(NEXT_PACKAGE), electronVersion: process.versions.electron, ...target,
        productVersion: version, stateDir: desktopTerminalStateDirectory(join(target.homeDir, 'electron-user-data'), target.profileName),
        spawn, onLaunchError: error => {
          const message = runtime.reportActionFailure('terminal', error)
          if (!runtime.recoveryMode) {
            showActionErrorDialog({
              message: t('无法打开 DSH 终端', 'Could not open DSH Terminal'),
              detail: message,
            })
          }
        } })
      return
    }
    if (type === 'open-home') { await openPath(home); return }
    if (type === 'open-profile') { await openPath(runtime.profiles.directory(runtime.selected)); return }
    if (type === 'open-logs') { runtime.diagnostics.flush(true); await openPath(dirname(runtime.diagnostics.file)); return }
    if (type === 'open-backups') { privateDirectory(runtime.recovery.directory); await openPath(runtime.recovery.directory); return }
    if (type === 'change-data-directory' || type === 'backup-data-directory') {
      if (runtime.safeMode || runtime.recoveryMode) throw new Error(t('安全模式和恢复模式下请使用恢复助手。', 'In Safe Mode or recovery mode, use the recovery assistant.'))
      if (type === 'change-data-directory') {
        if (input.path !== undefined && typeof input.path !== 'string') throw new Error('Invalid data directory path')
        return changeDataDirectory(false, input.path as string | undefined)
      }
      await backupDataDirectory(markHostDisrupted)
      return
    }
    if (type === 'open-browser' || type === 'open-lan') {
      const url = runtime.browserLink(type === 'open-lan')
      try { await shell.openExternal(url) } catch (error) {
        handleOpenExternalFailure(url, error, type, source === 'app' ? mainWindow : undefined)
      }
      return
    }
    if (type === 'copy-browser' || type === 'copy-lan') { clipboard.writeText(runtime.browserLink(type === 'copy-lan')); return }
    if (type === 'open-browser-url' || type === 'copy-browser-url') {
      const url = runtime.resolveBrowserLink(input.url)
      if (type === 'copy-browser-url') clipboard.writeText(url)
      else {
        try { await shell.openExternal(url) } catch (error) {
          handleOpenExternalFailure(url, error, type, source === 'app' ? mainWindow : undefined)
        }
      }
      return
    }
    if (type === 'export-ca' || type === 'diagnostics') {
      const certificate = runtime.lan?.caCertificate
      if (type === 'export-ca' && !certificate) throw new Error('LAN certificate is unavailable')
      // Sample the page while the save dialog is open: the renderer is the only part of the
      // export that has to be asked, and the dialog covers its sampling second.
      const sampling = type === 'diagnostics' ? collectRendererDiagnostics(mainWindow?.webContents) : undefined
      const owner = raiseDialogOwner()
      const options = { title: type === 'export-ca' ? t('导出局域网 CA 证书', 'Export LAN CA certificate') : t('导出诊断（分享前请检查内容）', 'Export diagnostics (review before sharing)'),
        defaultPath: type === 'export-ca' ? 'dsh-plugin-desktop-beta-ca.crt' : `dsh-plugin-desktop-beta-diagnostics-${Date.now()}.json`,
        filters: [{ name: type === 'export-ca' ? 'CA certificate' : 'Diagnostics', extensions: [type === 'export-ca' ? 'crt' : 'json'] }] }
      const result = await (owner === undefined ? dialog.showSaveDialog(options) : dialog.showSaveDialog(owner, options))
      if (result.canceled || !result.filePath || quitting) {
        // A cancelled export drops the sample; observe it so a future failure cannot surface
        // as an unhandled rejection in the fail-loud main process.
        void sampling?.catch(() => {})
        return
      }
      if (type === 'export-ca') await writeFile(result.filePath, certificate!, { mode: 0o600 })
      else {
        // Sampling never fails the export; an unsampled renderer is itself diagnostic.
        const renderer = await sampling!
        runtime.diagnostics.record({ source: 'renderer', event: 'export.snapshot', fields: rendererDiagnosticsFields(renderer) })
        await runtime.diagnostics.exportTo(result.filePath, state(), renderer)
      }
      if (type === 'diagnostics') diagnosticsFile = result.filePath
      return
    }
    if (type === 'preferences') {
      if (runtime.safeMode) throw new Error(t('安全模式使用固定的桌面设置。', 'Safe Mode uses fixed desktop settings.'))
      const preferences = parsePreferences(input.preferences)
      if (portsChanged(runtime.preferences, preferences)) {
        if (!await confirmed(t('应用访问设置并重启 Host？', 'Apply access settings and restart the Host?'), preferences.browserAccess && preferences.networkExposure === 'lan'
          ? t('开启后，同一网络中的设备可通过 HTTPS 访问。登录链接可授予访问权限，请仅与可信设备共享。正在运行的任务会被中断。', 'Devices on your network can connect over HTTPS. Login links grant access; share only with trusted devices. Running tasks will be interrupted.')
          : undefined)) return
        rendererRecovery?.stop()
        markHostDisrupted()
        await runtime.restart(() => runtime.writePreferences(preferences))
        if (mainWindow) await reloadMain()
      } else {
        if (!web && preferences.browserAccess && preferences.networkExposure === 'lan'
          && (!runtime.preferences.browserAccess || runtime.preferences.networkExposure !== 'lan')
          && !await confirmLanAccess()) return
        await runtime.applyPreferences(preferences)
      }
      updateWindowMaterials(preferences)
      syncExperienceProgram(preferences)
      if (process.platform === 'linux' && !displayless && preferences.closeToTray && !native.available) {
        void hasLinuxTrayHost().then(hasHost => {
          if (hasHost && !quitting && !displayless && runtime.preferences.closeToTray && !native.available) native.createTray()
        })
      }
      return
    }
    if (!['switch', 'features', 'restart', 'recover', 'safe-mode', 'normal-mode', 'rollback', 'repair-global'].includes(String(type))) throw new Error('Invalid Next command')
    const next = type === 'switch' ? profileName(input.name) : runtime.selected
    if (type === 'switch' && next === runtime.selected && !runtime.safeMode && !runtime.recoveryMode && runtime.backend.state.phase === 'ready') return
    if (type === 'switch' && !runtime.profiles.selectable(next)) throw new Error('Profile is unavailable for Desktop Next')
    const features = type === 'features' ? parseFeatures(input.features) : undefined
    if (type === 'rollback' && !runtime.recovery.latest(next)) throw new Error(t('尚无成功启动的配置备份。', 'No successful-start configuration is available.'))
    const messages: Record<string, string> = {
      switch: t(`切换到 Profile「${next}」并重启应用？`, `Switch to Profile “${next}” and restart the application?`),
      recover: t('备份并修复当前 Profile？只保留内置插件，其他插件（包括官方可选插件）、远控和市场都会停用，Profile 补丁中的设置会恢复默认。完成后应用将重启并打开设置向导。', 'Back up and repair this Profile? Only built-in plugins stay enabled: other plugins, official optional ones included, remote control and Market are turned off, and settings in the Profile patch return to their defaults. The app then restarts and opens the setup wizard.'),
      'repair-global': t('备份并停用全局补丁？这会影响所有 Next Profile。', 'Back up and disable the global patch? This affects every Next Profile.'),
      rollback: t('恢复最近成功启动的 Profile 配置？当前配置会先备份。', 'Restore the last successful-start Profile configuration? The current configuration will be backed up first.'),
      'safe-mode': t('在独立的临时环境中进入安全模式？原有数据和配置会保留。', 'Enter safe mode in a separate temporary environment? Existing data and configuration are preserved.'),
      'normal-mode': t('退出安全模式并重启原 Profile？', 'Exit Safe Mode and restart the original Profile?'),
    }
    // Without a display only a Host plugin can ask for a restart, on behalf of the user in the browser, and no
    // native dialog could answer it; browser service settings already confirmed in-page.
    const unattended = web || (displayless && type === 'restart')
    if (!unattended && !await confirmed(messages[String(type)] ?? t('重启工作环境以应用更改？', 'Restart the environment to apply this change?'))) return
    if (type === 'switch') {
      runtime.profiles.select(next)
      if (web) {
        scheduleDeferredServiceRestart(() => {
          relaunch = relaunchArguments(process.argv.slice(1), false, false)
          quitWithoutConfirmation()
        })
        return
      }
      relaunch = relaunchArguments(process.argv.slice(1), false, false)
      quitWithoutConfirmation()
      return
    }
    if (type === 'safe-mode' || type === 'normal-mode') {
      // Like Beta, mode changes cross an application relaunch boundary. The
      // existing quit owner hides windows and confirms Host exit before relaunch.
      if (type === 'safe-mode' && runtime.safeMode) return
      rendererRecovery?.stop()
      await recoveryStopping
      markHostDisrupted()
      await runtime.backend.stop()
      relaunch = relaunchArguments(process.argv.slice(1), false, type === 'safe-mode')
      quitWithoutConfirmation()
      return
    }
    // Recovery actions can always bypass first-run setup to repair or inspect a Profile.
    rendererRecovery?.stop()
    onboarding = false
    await recoveryStopping
    if (type === 'recover') {
      // Repair resets what Desktop setup chose, so the relaunched app runs setup before its Host starts;
      // the official onboarding follows, as its saved progress was in the Profile patch.
      markHostDisrupted()
      await runtime.backend.stop()
      const backup = await runtime.profiles.recover(next)
      runtime.diagnostics.append(`Repaired Profile ${next}; its previous configuration is in ${backup}`)
      await announceRepair(backup)
      relaunch = relaunchArguments(process.argv.slice(1), false, false)
      quitWithoutConfirmation()
      return
    }
    const change = async (): Promise<void> => {
      if (type === 'rollback') await restoreCheckpoint()
      if (type === 'repair-global') runtime.recovery.repairGlobalPatch()
      if (features) runtime.profiles.setFeatures(next, features)
    }
    if (runtime.safeMode) {
      markHostDisrupted()
      await runtime.backend.stop()
      await change()
      relaunch = relaunchArguments(process.argv.slice(1), false, type === 'restart')
      quitWithoutConfirmation()
      return
    }
    if (web && type === 'restart') {
      scheduleDeferredServiceRestart(() => {
        void (async () => {
          if (quitting || runtime.busy) return
          runtime.busy = true; native.refresh()
          const wasRecovery = runtime.recoveryMode
          const wasFailure = runtime.failure
          try {
            rendererRecovery?.stop()
            onboarding = false
            await recoveryStopping
            await runtime.restart()
            liveThemeSource = undefined
            syncStartupTheme()
            if (mainWindow && !mainWindow.isDestroyed()) await reloadMain()
          } catch (error) {
            if ((!wasRecovery && runtime.recoveryMode) || (runtime.failure !== '' && runtime.failure !== wasFailure) || runtime.backend.state.phase === 'error') {
              // Backend already reported the failure with its own stage.
            } else if (!runtime.recoveryMode && runtime.backend.state.phase !== 'ready') {
              runtime.report(error, 'desktop-runtime')
            } else {
              runtime.reportActionFailure('restart', error)
            }
          } finally {
            runtime.busy = false; native.refresh()
          }
        })()
      })
      return
    }
    markHostDisrupted()
    await runtime.restart(change)
    if (type === 'rollback' || type === 'repair-global' || type === 'restart') {
      liveThemeSource = undefined
      syncStartupTheme()
    }
    await reloadMain()
    if (!runtime.safeMode && mainWindow) shellWindow?.close()
  } finally { runtime.busy = false; native.refresh() }
}

const SERVICE_RESTART_DELAY_MS = 150

function scheduleDeferredServiceRestart(action: () => void): void {
  if (deferredServiceRestart !== undefined) return
  deferredServiceRestart = setTimeout(() => {
    deferredServiceRestart = undefined
    if (!quitting) action()
  }, SERVICE_RESTART_DELAY_MS)
  deferredServiceRestart.unref()
}

/** Answer browser-originated service settings queries and allowlisted commands through the shared command path. */
async function handleServiceSettings(request: ServiceSettingsHostAction): Promise<unknown> {
  if (request.action === 'state') {
    const snapshot: ServiceSettingsSnapshot = {
      available: true,
      displayless,
      state: state(false),
      browserLinks: runtime.browserLinks(),
      canExportCa: runtime.lan?.caCertificate !== undefined,
    }
    return snapshot
  }
  if (request.action === 'ca') {
    const exported: ServiceSettingsCaExport = {
      certificate: runtime.lan?.caCertificate ?? null,
      filename: 'dsh-plugin-desktop-beta-ca.crt',
    }
    return exported
  }
  if (request.action === 'diagnostics') {
    if (quitting) throw new Error('Desktop is shutting down')
    const renderer = mainWindow && !mainWindow.isDestroyed() ? await collectRendererDiagnostics(mainWindow.webContents) : undefined
    if (renderer !== undefined) {
      runtime.diagnostics.record({ source: 'renderer', event: 'export.snapshot', fields: rendererDiagnosticsFields(renderer) })
    }
    const tempFile = join(dirname(runtime.diagnostics.file), `web-diagnostics-${randomUUID()}.json`)
    try {
      await runtime.diagnostics.exportTo(tempFile, state(), renderer)
    } catch (error) {
      await unlink(tempFile).catch(() => {})
      throw error
    }
    if (quitting) {
      await unlink(tempFile).catch(() => {})
      throw new Error('Desktop is shutting down')
    }
    const exported: ServiceSettingsDiagnosticsExport = {
      file: tempFile,
      filename: `dsh-plugin-desktop-beta-diagnostics-${Date.now()}.json`,
    }
    return exported
  }
  const parsed = parseServiceSettingsCommand(request.command)
  if (quitting) throw new Error('Desktop is shutting down')
  if (parsed.type === 'preferences') {
    // Browser clients can never disable browser access, which would lock out headless launches and cut off their own session.
    await command({ type: 'preferences', preferences: { ...runtime.preferences, ...parsed.preferences, browserAccess: true } }, 'web')
    return { ok: true } satisfies ServiceSettingsCommandResult
  }
  const switchingSame = parsed.type === 'switch' && parsed.name === runtime.selected && !runtime.safeMode && !runtime.recoveryMode && runtime.backend.state.phase === 'ready'
  await command(parsed, 'web')
  const restartRequired = parsed.type === 'restart' || parsed.type === 'restart-app' || (parsed.type === 'switch' && !switchingSame)
  return { ok: true, ...(restartRequired ? { restartRequired: true } : {}) } satisfies ServiceSettingsCommandResult
}

async function restoreCheckpoint(id?: string): Promise<void> {
  await runtime.recovery.restore(runtime.selected, id)
  // A checkpoint holds configuration only, so the restored manifest deliberately disagrees with the
  // lockfile until this install reconciles them. pnpm refuses that reconciliation whenever it treats
  // the environment as CI, which would make recovery fail exactly where it is needed.
  try { await runRecoveryPlugin(['install', '--no-frozen-lockfile']) } catch (error) {
    throw new Error(t('配置已恢复，但插件依赖安装失败。请检查以下错误并重试恢复：', 'Configuration was restored, but plugin dependencies could not be installed. Check the error and retry recovery:') + '\n' + String(error))
  }
  recoveryNotice = { tone: 'success', title: t('检查点已恢复', 'Checkpoint restored'),
    body: runtime.safeMode
      ? t('配置和所需插件依赖已恢复。请点击“退出安全模式并重启”使恢复生效。', 'Configuration and required plugin dependencies have been restored. Choose “Exit Safe Mode and Restart” to apply them.')
      : t('配置和所需插件依赖已恢复。请点击“退出并重启”使恢复生效。', 'Configuration and required plugin dependencies have been restored. Choose “Quit and restart” to apply them.') }
  runtime.diagnostics.append(`Recovered checkpoint ${id} for ${runtime.selected}`)
}

/** Reconcile dependencies through the same official CLI for recovery install and removal. */
async function runRecoveryPlugin(args: readonly string[]): Promise<void> {
  await prepareHostEnvironment()
  const directory = runtime.profiles.directory(runtime.selected)
  const runner = recoveryRunner = createPackageRunner({ command: process.execPath, args: [], env: { ELECTRON_RUN_AS_NODE: '1' } }, directory)
  let output = ''
  try {
    const operation = runner.runPlugin(args, directory, AbortSignal.timeout(120_000))
    const append = (chunk: unknown): void => {
      output = (output + String(chunk)).slice(-16_384)
      runtime.diagnostics.hostChunk(String(chunk))
    }
    operation.stdout.on('data', append)
    operation.stderr.on('data', append)
    const result = await operation.done
    if (result.exitCode !== 0) throw new Error(maskSecrets(`Plugin ${args[0]} failed (exit ${result.exitCode}): ${output}`))
  } finally { await runner.dispose(); if (recoveryRunner === runner) recoveryRunner = undefined }
}

async function recoveryAction(input: Record<string, unknown>): Promise<void> {
  if (!runtime.recoveryMode && !runtime.safeMode) throw new Error('Open recovery before changing its configuration')
  const action = input.action
  recoveryNotice = undefined
  if (action === 'restart') {
    if (!await confirmed(runtime.safeMode ? t('退出安全模式并重启？', 'Exit Safe Mode and restart?') : t('现在重启 DSH Desktop Beta？', 'Restart DSH Desktop Beta now?'),
      runtime.safeMode
        ? t('应用将返回原 Profile，并移除临时环境。临时数据不会保留，正在运行的任务会中断。', 'The app will return to the original Profile and remove the temporary environment. Temporary data will not be kept, and running tasks will be interrupted.')
        : t('应用将退出恢复助手，重新启动原 Profile。', 'The app will leave the recovery assistant and restart the original Profile.'))) return
    relaunch = relaunchArguments(process.argv.slice(1), false, false)
    quitWithoutConfirmation()
    return
  }
  if (action === 'host-startup-timeout') {
    // The original environment's limit; Safe Mode keeps its own fixed one.
    const limit = hostStartupTimeoutFromId(input.id)
    runtime.saveStartupTimeout(limit)
    runtime.diagnostics.record({ source: 'desktop', event: 'host.start-limit.saved', fields: { limit, safeMode: runtime.safeMode } })
    const zh = language() === 'zh'
    const restart = runtime.safeMode ? t('退出安全模式并重启', 'Exit Safe Mode and Restart') : t('退出并重启', 'Quit and restart')
    recoveryNotice = { tone: 'success', title: hostStartupLimitTitle(zh),
      body: t(`已改为${limit === 'none' ? '' : ' '}${hostStartupTimeoutLabel(limit, zh)}。请点击“${restart}”使其生效。`,
        `${limit === 'none' ? 'The startup limit is removed' : `The startup limit is now ${String(limit)} seconds`}. Choose “${restart}” to apply it.`) }
    return
  }
  if (action === 'automatic-port') {
    // Safe Mode's settings are fixed and always let the Host choose its port.
    runtime.writePreferences({ ...runtime.preferences, port: 0 })
    runtime.diagnostics.record({ source: 'desktop', event: 'host.port.automatic' })
    recoveryNotice = { tone: 'success', title: t('已改用自动端口', 'Automatic port set'),
      body: t('插件服务下次启动时会选一个空闲端口。请点击“退出并重启”使其生效。', 'The plugin service picks a free port the next time it starts. Choose “Quit and restart” to apply it.') }
    return
  }
  const directory = runtime.profiles.directory(runtime.selected)
  const files: Record<string, string> = {
    'open-settings-document': join(home, 'settings.yaml'),
    'open-profile-patch': join(directory, 'cordis.patch.yml'),
    'open-profile-manifest': join(directory, 'package.json'),
  }
  if (typeof action !== 'string') throw new Error('Invalid recovery action')
  if (Object.hasOwn(files, action)) { await openPath(files[action]!); return }
  if (action === 'show-diagnostics') {
    if (!diagnosticsFile) throw new Error('No exported diagnostics')
    shell.showItemInFolder(diagnosticsFile); return
  }
  if (action === 'show-failure-report') {
    const file = await runtime.failureReportFile()
    if (file === undefined) throw new Error(t('诊断报告未能保存，请改为导出诊断信息。', 'The diagnostic report could not be saved. Export diagnostics instead.'))
    try { await access(file) } catch { throw new Error(t(`找不到诊断报告：${file}`, `The diagnostic report is no longer available: ${file}`)) }
    shell.showItemInFolder(file); return
  }
  if (action === 'open-checkpoint' || action === 'preview-checkpoint') {
    const checkpoint = typeof input.id === 'string' ? runtime.recovery.find(runtime.selected, input.id) : undefined
    if (!checkpoint) throw new Error('Recovery checkpoint is no longer available')
    if (action === 'open-checkpoint') { await openPath(checkpoint.directory); return }
    const undo = runtime.recovery.repairBackup(runtime.selected)?.id === checkpoint.id
    if (!await confirmed(undo ? t('撤销修复，恢复修复前的配置？', 'Undo the repair and restore the previous configuration?') : t('还原所选配置备份？', 'Restore the selected configuration backup?'),
      undo ? t(`修复时间：${checkpoint.created}。当前配置会先备份，然后恢复修复前的配置并安装所需插件依赖；导致故障的插件可能随之恢复。共享数据不会回滚。`, `Repaired: ${checkpoint.created}. Current configuration will be backed up, then the configuration from before the repair and its required plugin dependencies will be restored; a plugin that caused the failure may return with it. Shared data is not rolled back.`)
        : t(`备份时间：${checkpoint.created}。当前配置会先备份，然后恢复配置并安装所需插件依赖。共享数据不会回滚。`, `Saved: ${checkpoint.created}. Current configuration will be backed up, then the saved configuration and required plugin dependencies will be restored. Shared data is not rolled back.`))) return
    await recoveryStopping
    if (!runtime.safeMode) await runtime.backend.stop()
    await restoreCheckpoint(checkpoint.id)
    return
  }
  if (action === 'preview-disable' || action === 'preview-enable') {
    const enable = action === 'preview-enable'
    const bundle = runtime.recovery.bundles(runtime.selected).find(item => item.bundleId === input.id)
    if (!bundle || bundle.toggle !== (enable ? 'enable' : 'disable')
      || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(bundle.packageName)) throw new Error('This plugin cannot be changed')
    await recoveryStopping
    if (!runtime.safeMode) await runtime.backend.stop()
    await runtime.recovery.setBundleSelected(runtime.selected, bundle.packageName, enable)
    recoveryNotice = { tone: 'success', title: bundle.packageName, body: enable
      ? t('插件已重新启用。请点击“退出并重启”使其生效。', 'The plugin is enabled again. Choose “Quit and restart” to apply it.')
      : t('插件已禁用，安装内容仍然保留。请点击“退出并重启”使其生效。', 'The plugin is disabled and still installed. Choose “Quit and restart” to apply it.') }
    runtime.diagnostics.append(`${enable ? 'Enabled' : 'Disabled'} bundle for ${runtime.selected}`)
    return
  }
  if (action === 'preview-uninstall') {
    const bundle = runtime.recovery.bundles(runtime.selected).find(item => item.bundleId === input.id)
    if (!bundle || bundle.action !== 'uninstall' || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(bundle.packageName)) throw new Error('This bundle cannot be uninstalled')
    if (!await confirmed(t(`卸载插件「${bundle.packageName}」？`, `Uninstall “${bundle.packageName}”?`),
      t('先备份当前 Profile 配置，然后卸载所选插件。', 'Back up the Profile configuration, then uninstall the selected plugin.'))) return
    await recoveryStopping
    if (!runtime.safeMode) await runtime.backend.stop()
    runtime.recovery.backup(runtime.selected, 'before-plugin-uninstall')
    await runRecoveryPlugin(['remove', bundle.packageName])
    return
  }
  if (action === 'begin-change-data-directory' || action === 'restore-default-data-directory') {
    await changeDataDirectory(action === 'restore-default-data-directory')
    return
  }
  if (action === 'apply-data-directory') {
    if (typeof input.path !== 'string') throw new Error('Invalid data directory path')
    await changeDataDirectory(false, input.path)
    return
  }
  if (action === 'factory-reset') {
    if (!await confirmed(t('重置当前数据目录并重启？', 'Reset the current data directory and restart?'),
      t('Profile、会话、设置和凭据将移入 recovery 备份目录，应用将重新初始化。', 'Profiles, sessions, settings and credentials will move to a recovery backup. The app will initialize again.'))) return
    await recoveryStopping
    await runtime.backend.stop()
    runtime.diagnostics.flush()
    runtime.recovery.factoryReset()
    relaunch = relaunchArguments(process.argv.slice(1), false, false)
    quitWithoutConfirmation(); return
  }
  throw new Error('Unknown recovery action')
}

/**
 * Replace this process with the packaged CLI on this launch's data directory and selected Profile.
 * An unreadable data directory choice sends the desktop into recovery, so no command runs on the fallback.
 */
function execDshCommand(args: readonly string[]): never {
  if (dataLocation.error) {
    console.error(`dsh-plugin-desktop-beta: the data directory choice cannot be read; open DSH Desktop Beta to repair it: ${dataLocation.error}`)
    return process.exit(1)
  }
  let profile: string | undefined
  try { profile = new NextProfiles(home).active } catch (error) {
    console.error(`dsh-plugin-desktop-beta: the selected Profile cannot be read; name one with --profile: ${String(error)}`)
  }
  const command = dshCommandInvocation({ executable: process.execPath, root, args, home, profile, environment: process.env })
  return process.execve!(command.file, command.args, command.env)
}

function rememberLaunchDirectory(directory: string): void {
  try { rememberDataDirectory(locationRoot, directory) } catch (error) { runtime.diagnostics.append(`Data directory record: ${String(error)}`, 'warn') }
}

/**
 * Ask before a launch sets up another data directory than the last one used. An in-app relaunch
 * inherits the environment of the process that started it, and a removed choice falls back to the
 * variable or the default, so either could otherwise start over in a new directory silently.
 * @returns false when this process ends to reopen the last directory or to quit.
 */
async function confirmDataDirectory(): Promise<boolean> {
  if (safeModeRequested || dataLocation.error) return true
  const change = dataDirectoryChange(locationRoot, home, environmentHome)
  if (change === undefined) { rememberLaunchDirectory(home); return true }
  const { previous, reachable } = change
  const source = { desktop: t('应用内选择', 'chosen in the app'), environment: DATA_DIRECTORY_VARIABLE, default: t('默认目录', 'default') }[dataSource]
  // No dialog can ask without a display: keep this launch's directory, as the dialog's second button does.
  if (displayless) {
    process.stderr.write(`${t(`数据目录与上次不同，继续使用本次目录：${home}（${source}）；上次：${previous}`,
      `The data directory differs from the last launch; continuing with ${home} (${source}); last launch: ${previous}`)}\n`)
    rememberLaunchDirectory(home)
    return true
  }
  // No window exists yet; a relaunched macOS app is not activated on its own.
  if (process.platform === 'darwin') app.focus({ steal: true })
  confirmingDataDirectory = true
  const { response } = await dialog.showMessageBox({ type: 'warning', title: 'DSH Desktop Beta', noLink: true,
    message: t('数据目录与上次不同', 'The data directory differs from the last launch'),
    detail: [
      t(`本次：${home}（${source}）`, `This launch: ${home} (${source})`),
      t(`上次：${previous}${reachable ? '' : '（当前无法访问）'}`, `Last launch: ${previous}${reachable ? '' : ' (unavailable now)'}`),
      '',
      t('继续使用本次目录不会移动或删除上次目录中的数据。', 'Continuing does not move or delete data in the last directory.'),
      ...reachable ? [] : [t('上次的目录如在移动硬盘或网络位置上，请先连接，再选择“改用上次的目录”。', 'If the last directory is on a removable or network drive, connect it before choosing “Use the last directory”.')],
      t(`如果刚修改了 ${DATA_DIRECTORY_VARIABLE}：应用内重启会沿用修改前的环境变量，请完全退出后再重新打开。`,
        `If you just changed ${DATA_DIRECTORY_VARIABLE}: an in-app restart keeps the previous environment, so quit completely and open the app again.`),
    ].join('\n'),
    buttons: [t('改用上次的目录', 'Use the last directory'), t('继续使用本次目录', 'Continue with this directory'), t('退出', 'Quit')], defaultId: 0, cancelId: 2 })
    .finally(() => { confirmingDataDirectory = false })
  if (response === 1) { rememberLaunchDirectory(home); return true }
  if (response === 0) {
    // An in-app choice no longer depends on the inherited environment.
    atomicJson(locationFile, { home: previous })
    rememberLaunchDirectory(previous)
    relaunchApp(app, process.argv.slice(1))
  }
  runtime.diagnostics.end(true)
  app.exit(0)
  return false
}

async function pickDataDirectory(): Promise<string | null> {
  const owner = raiseDialogOwner()
  const options: OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'] }
  const selected = await pickOutsideProgramDirectory(async () => {
    const choice = await (owner === undefined ? dialog.showOpenDialog(options) : dialog.showOpenDialog(owner, options))
    return choice.canceled ? undefined : choice.filePaths[0]
  }, choice => refusedProgramDirectoryOverlap('data', choice, program), overlap => chooseAgain('data', overlap, owner))
  return selected && isAbsolute(selected) ? selected : null
}

/** Choose another data directory, or forget the in-app choice, for the next launch. No data moves. */
async function changeDataDirectory(restoreDefault: boolean, manualPath?: string): Promise<boolean> {
  let target = dataLocation.fallback
  if (!restoreDefault) {
    if (manualPath !== undefined) {
      target = normalizeDataDirectoryInput(manualPath)
      const overlap = refusedProgramDirectoryOverlap('data', target, program)
      if (overlap !== undefined) {
        const refusal = programDirectoryRefusal('data', overlap, program, language())
        throw new Error(`${refusal.message}：${refusal.detail.split('\n\n')[0]}`)
      }
    } else {
      const selected = await pickDataDirectory()
      if (!selected) return false
      target = selected
    }
  }
  const destination = validateDataDirectory(target, home, dataLocation.fallback, { create: false })
  // A broken choice is replaced through a restart, which also leaves recovery.
  if (sameDirectory(destination, home) && !dataLocation.error) {
    // The directory stays; restoring the default only forgets how it was chosen.
    if (restoreDefault && dataSource === 'desktop') { rmSync(locationFile, { force: true }); dataSource = environmentHome ? 'environment' : 'default' }
    return false
  }
  if (!await confirmed(t('切换数据目录并重启？', 'Change data directory and restart?'),
    t(`新目录：${destination}。原目录的数据会保留，不会自动迁移。`, `New directory: ${destination}. Existing data remains in its original directory and is not moved.`))) return false
  privateDirectory(destination)
  // Forgetting the choice lets DSH_DESKTOP_NEXT_HOME or the default apply again.
  if (restoreDefault) rmSync(locationFile, { force: true })
  else atomicJson(locationFile, { home: destination })
  rememberLaunchDirectory(destination)
  relaunch = relaunchArguments(process.argv.slice(1), false, false)
  quitWithoutConfirmation()
  return true
}

/** Copy the data directory while the Host is stopped; the Host starts again even when copying fails. */
async function backupDataDirectory(markHostDisrupted?: () => void): Promise<void> {
  const owner = raiseDialogOwner()
  const options: OpenDialogOptions = { title: t('选择备份保存位置', 'Choose where to save the backup'), properties: ['openDirectory', 'createDirectory'] }
  const choice = await (owner === undefined ? dialog.showOpenDialog(options) : dialog.showOpenDialog(owner, options))
  const parent = choice.canceled ? undefined : choice.filePaths[0]
  if (!parent || !isAbsolute(parent)) return
  const destination = join(parent, backupDirectoryName(home))
  try { assertBackupLocation(home, destination) } catch { throw new Error(t('请选择当前数据目录以外的位置。', 'Choose a location outside the current data directory.')) }
  if (!await confirmed(t('备份当前数据目录？', 'Back up the current data directory?'),
    t(`备份位置：${destination}\n复制期间工作环境会暂停，正在运行的任务会中断，完成后自动恢复。electron-user-data 中的窗口和浏览器缓存不会备份。`,
      `Backup location: ${destination}\nThe environment pauses while copying, interrupting running tasks, and resumes afterwards. Window and browser caches in electron-user-data are not included.`))) return
  rendererRecovery?.stop()
  await recoveryStopping
  let failure: Error | undefined
  // The taskbar or Dock shows the copy is running while the Host, and with it the window content, is down.
  const progress = (value: number): void => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setProgressBar(value) }
  progress(2)
  markHostDisrupted?.()
  try {
    await runtime.restart(async () => {
      try { await copyDataDirectory(home, destination) } catch (error) { failure = error instanceof Error ? error : new Error(String(error)) }
    })
  } finally { progress(-1) }
  await reloadMain()
  if (failure) throw new Error(t('备份未完成：', 'Backup failed: ') + failure.message)
  runtime.diagnostics.append(`Backed up the data directory to ${destination}`)
  const done = raiseDialogOwner()
  const notice = { type: 'info' as const, title: 'DSH Desktop Beta', message: t('数据目录已备份', 'Data directory backed up'), detail: destination,
    buttons: [t('在文件夹中显示', 'Show in folder'), t('完成', 'Done')], defaultId: 1, cancelId: 1, noLink: true }
  void (done === undefined ? dialog.showMessageBox(notice) : dialog.showMessageBox(done, notice))
    .then(result => { if (result.response === 0) shell.showItemInFolder(destination) })
    .catch(error => runtime.diagnostics.append(String(error), 'warn'))
}

/**
 * Finder and Dock launches carry no login-shell exports, so the Host, its terminals and tool subprocesses
 * would run with the minimal system PATH and no locale. Recover the exports the Desktop variants
 * recover, then make sure a UTF-8 locale is set, as Terminal.app does for the shells it opens.
 * Probe the system proxy in parallel: a proxy client's "system proxy" switch sets no environment
 * variable, and only Chromium can evaluate it (PAC/WPAD included). The Host starts only after both,
 * so the startup record carries how long each took.
 */
function prepareHostEnvironment(): Promise<void> {
  return hostEnvironmentReady ??= (async () => {
    if (runtime.safeMode) {
      const fallbackLocale = ensureUtf8Locale(process.env, process.platform, app.getPreferredSystemLanguages())
      systemProxy = {}
      runtime.diagnostics.record({ source: 'desktop', event: 'shell-environment.resolved', fields: { source: 'safe-mode',
        fallbackReason: 'safe-mode', shell: null, shellFailures: null, recovered: null, fallbackLocale: fallbackLocale ?? null,
        shellMs: 0, systemProxyMs: 0, systemProxyConfiguration: 'none' } })
      return
    }
    const configuration = readSystemProxyConfiguration(process.platform)
    const [shell, proxy, proxyConfiguration] = await Promise.all([
      shellEnvironment ?? readShellEnvironment(),
      timed(probeSystemProxy(session.defaultSession, undefined, configuration)),
      configuration,
    ])
    for (const [name, value] of Object.entries(shell.value.updates)) process.env[name] = value
    const fallbackLocale = ensureUtf8Locale(process.env, process.platform, app.getPreferredSystemLanguages())
    systemProxy = proxy.value
    runtime.diagnostics.record({ source: 'desktop', event: 'shell-environment.resolved', fields: { source: shell.value.source,
      fallbackReason: shell.value.fallbackReason ?? null, shell: shell.value.shell ?? null,
      shellFailures: shell.value.failures?.map(failure => `${failure.shell}: ${failure.reason}`).join(', ') ?? null,
      recovered: Object.keys(shell.value.updates).join(' ') || null, fallbackLocale: fallbackLocale ?? null,
      shellMs: shell.ms, systemProxyMs: proxy.ms, systemProxyConfiguration: proxyConfiguration } })
  })()
}

function readShellEnvironment(): Promise<Timed<DesktopShellEnvironmentResolution>> {
  return timed(resolveDesktopShellEnvironment({ environment: process.env, home: app.getPath('home'), isPackaged: app.isPackaged, platform: process.platform }))
}

interface Timed<T> { readonly value: T; readonly ms: number }
function timed<T>(operation: Promise<T>): Promise<Timed<T>> {
  const started = performance.now()
  return operation.then(value => ({ value, ms: Math.round(performance.now() - started) }))
}

async function main(): Promise<void> {
  await app.whenReady()
  if (quitting) return
  // The macOS and Linux power-off notification arrives before the terminate request.
  if (process.platform !== 'win32') powerMonitor.on('shutdown', () => { sessionEnding = true })
  rendererEvidence.start()
  let inputRevision = 0
  let inputBlocked = false
  desktopShortcuts = installDesktopShortcuts(() => mainWindow, app.getPath('userData'),
    process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux', () => {}, () => {
      const blocked = runtime.recoveryMode || onboarding || onboardingSurfaceActive
      if (blocked !== inputBlocked) { inputBlocked = blocked; inputRevision++ }
      return { revision: inputRevision, blocked }
    }, process.platform === 'linux' ? (window) => { dismissLinuxWindow(window) } : undefined)
  app.once('will-quit', () => { desktopShortcuts?.dispose() })
  if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(join(root, 'build', 'app-icon-mac.png'))
  // The sign-in window and page popups take the chosen frame icon too.
  app.on('browser-window-created', (_event, window) => native.decorateWindow(window))
  // Recovery can open without a Host; Chromium's app locale may differ from the OS language.
  windowsLanguage = preferredDesktopLocale([...app.getPreferredSystemLanguages(), app.getLocale()])
  // Before any Profile is read or set up in a directory this launch may give up.
  if (!await confirmDataDirectory()) return
  // Isolate shell UI documents into their own partition so defaultSession serves only dsh-app://app.
  const shellSession = session.fromPartition(SHELL_PARTITION)
  shellSession.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false) })
  shellSession.setPermissionCheckHandler(() => false)
  shellSession.on('will-download', (event) => { event.preventDefault() })
  shellSession.protocol.handle('dsh-app', async request => {
    const url = new URL(request.url)
    if (url.hostname !== 'shell') return new Response(null, { status: 403 })
    const response = await serveWebDocument(request, join(root, 'lib/native-ui'), false)
    response.headers.set('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-src 'none'; base-uri 'none'")
    return response
  })
  protocol.handle('dsh-app', async request => {
    const url = new URL(request.url)
    if (url.hostname !== 'app') return new Response(null, { status: 404 })
    if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname.startsWith('/assets/')
      || ['/favicon.svg', '/manifest.webmanifest'].includes(url.pathname)) return serveWebDocument(request, webRoot, true, currentLoadingTheme())
    const auth = runtime.auth
    if (!runtime.backend.host || !auth) return new Response(null, { status: 503 })
    return forwardWebRequest(request, auth.url, auth.cookie, auth.token)
  })
  ipcMain.handle(IPC.boot, async event => {
    assertSender(event, mainWindow, APP_URL)
    const documentId = rendererDocumentId
    await runtime.startup
    if (!runtime.backend.host || !runtime.auth) throw new Error('Next Host is unavailable')
    let injections: readonly unknown[]
    try {
      injections = await runtime.injections()
    } catch (error) {
      if (error instanceof DesktopHostUnresponsiveError && !quitting && !runtime.recoveryMode) {
        runtime.report(error, 'host-runtime')
      }
      throw error
    }
    assertSender(event, mainWindow, APP_URL)
    if (documentId !== rendererDocumentId || quitting || runtime.recoveryMode) throw new Error('Next document was superseded')
    rendererRecovery?.booted()
    return { injections, streamBaseUrl: new URL(runtime.auth.url).origin, documentId, profile: runtime.selected,
      diagnosticLevel: diagnosticLevel() }
  })
  ipcMain.handle(IPC.rendererStatus, (event, documentId: unknown, status: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    if (!isDesktopRendererStatus(status)) throw new Error('Invalid renderer status')
    if (documentId !== rendererDocumentId || !documentId) return
    rendererRecovery?.report(status)
  })
  // Sent without an answer, so a rejected sender or report is dropped here rather than thrown.
  ipcMain.on('dsh-desktop:shared-texture-imported', (event, id: unknown, result: unknown) => {
    try { assertSender(event, mainWindow, APP_URL) } catch { return }
    if (typeof id === 'number') textures?.rendererImported(id, result)
  })
  ipcMain.on('dsh-desktop:shared-texture-released', (event, id: unknown) => {
    try { assertSender(event, mainWindow, APP_URL) } catch { return }
    if (typeof id === 'number') textures?.rendererReleased(id)
  })
  ipcMain.on(IPC.rendererDiagnostic, (event, documentId: unknown, value: unknown) => {
    try { assertSender(event, mainWindow, APP_URL) } catch { return }
    if (!documentId || documentId !== rendererDocumentId) return
    const report = parseClientDiagnostic(value)
    if (report === undefined) return
    if (report.kind === 'ready') {
      // A client plugin reloaded in place announces itself again; what this document recorded stays recorded.
      if (clientReports?.document !== rendererDocumentId) clientReports = { document: rendererDocumentId, sn: -1 }
      return
    }
    if (report.kind === 'log') {
      // The reloaded plugin replays the logger's buffer; this document's messages are recorded once.
      if (clientReports?.document !== rendererDocumentId || report.sn <= clientReports.sn) return
      clientReports.sn = report.sn
    }
    const record = clientDiagnosticRecord(report)
    if (record !== undefined) runtime.diagnostics.record(record)
  })
  ipcMain.handle(IPC.failed, (event, message: unknown, documentId: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    if (typeof message !== 'string') throw new Error('Invalid boot error')
    if (documentId !== undefined && documentId !== rendererDocumentId) return
    failRenderer(mainWindow!, new Error(message.slice(0, 4096)))
  })
  ipcMain.handle(IPC.state, event => { assertDesktopSender(event); return state(event.sender !== mainWindow?.webContents) })
  ipcMain.handle(IPC.cloudSnapshot, event => {
    assertSender(event, mainWindow, APP_URL)
    return cloudExperiments.snapshot()
  })
  ipcMain.handle(IPC.cloudRefresh, (event, context: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    const parsed = typeof context === 'object' && context !== null && !Array.isArray(context)
      ? context as Record<string, unknown>
      : undefined
    return cloudExperiments.refresh(parsed === undefined ? undefined : {
      ...(typeof parsed.locale === 'string' ? { locale: parsed.locale.slice(0, 32) } : {}),
      ...(typeof parsed.tokensAnywhereBundled === 'boolean' ? { tokensAnywhereBundled: parsed.tokensAnywhereBundled } : {}),
      ...(typeof parsed.tokensAnywhereEnabled === 'boolean' ? { tokensAnywhereEnabled: parsed.tokensAnywhereEnabled } : {}),
      ...(typeof parsed.tokensAnywhereSignedIn === 'boolean' ? { tokensAnywhereSignedIn: parsed.tokensAnywhereSignedIn } : {}),
    })
  })
  ipcMain.handle(IPC.cloudDismiss, (event, experimentKey: unknown, batchId: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    if (typeof experimentKey !== 'string' || typeof batchId !== 'string') return cloudExperiments.snapshot()
    return cloudExperiments.dismiss(experimentKey.slice(0, 64), batchId.slice(0, 128))
  })
  ipcMain.handle(IPC.cloudAcceptBonus, (event, ticket: unknown, site: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    if (typeof ticket !== 'string' || (site !== 'global' && site !== 'cn')) {
      return { redeemCode: null, status: 'invalid_request' }
    }
    return cloudExperiments.acceptBonus(ticket.slice(0, 512), site)
  })
  ipcMain.handle(IPC.windowVisibilityRead, event => {
    assertSender(event, mainWindow, APP_URL)
    return isMainWindowForeground(mainWindow)
  })
  ipcMain.on(IPC.cloudTrack, (event, raw: unknown) => {
    try { assertSender(event, mainWindow, APP_URL) } catch { return }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
    const item = raw as Record<string, unknown>
    if (typeof item.eventName !== 'string') return
    if (item.eventName === 'dsh_ta_site_click') lastRendererSiteClickAt = Date.now()
    cloudTelemetry.track({
      eventName: item.eventName,
      ...(typeof item.attemptId === 'string' ? { attemptId: item.attemptId } : {}),
      ...(typeof item.experimentKey === 'string' ? { experimentKey: item.experimentKey } : {}),
      ...(typeof item.batchId === 'string' ? { batchId: item.batchId } : {}),
      ...(typeof item.groupId === 'string' ? { groupId: item.groupId } : {}),
      ...(typeof item.site === 'string' ? { site: item.site } : {}),
      ...(typeof item.initialSite === 'string' ? { initialSite: item.initialSite } : {}),
      ...(typeof item.props === 'object' && item.props !== null && !Array.isArray(item.props)
        ? { props: item.props as Record<string, string | number | boolean> } : {}),
    })
  })
  ipcMain.handle('dsh-desktop:setup-onboarding', async (event, request: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Invalid setup request')
    const value = request as { action?: unknown; profile?: unknown; selection?: unknown; active?: unknown }
    if (value.action === 'active') {
      if (typeof value.active !== 'boolean') throw new Error('Invalid onboarding state')
      onboardingSurfaceActive = value.active
      return
    }
    if (value.action === 'read') {
      if (runtime.safeMode || runtime.recoveryMode) return null
      const features = runtime.profiles.features(runtime.selected)
      return { required: onboarding, edition: 'next', profile: runtime.selected,
        accountPending: !onboarding && runtime.profiles.accountSetupPending(runtime.selected),
        computerUse: runtime.profiles.computerUseEnabled(runtime.selected),
        ...(features.officialMarket ? { officialMarket: true } : {}),
        input: { appVersion: version, profileName: runtime.selected, platform: process.platform,
          mode: 'compatibility', macosMaterial: 'off', windowsMaterial: 'off',
          openBrowser: runtime.preferences.browserAccess,
          networkExposure: runtime.preferences.browserAccess ? runtime.preferences.networkExposure : 'loopback',
          market: features.market ? 'community-market' : features.dshMarket ? 'dsh-market' : features.officialMarket ? 'official-market' : 'disabled', aaEnabled: features.remoteControl,
          notifications: { enabled: true, notifyOnTurnCompletion: true, notifyOnTurnFailure: true, notifyOnJobCompletion: false, notifyOnJobFailure: false, notifyOnScheduleCompletion: true, notifyOnScheduleFailure: true } } }
    }
    if (value.action === 'dismiss-account') {
      if (onboarding || value.profile !== runtime.selected || runtime.safeMode || runtime.recoveryMode) throw new Error('Account setup is unavailable')
      runtime.profiles.dismissAccountSetup(runtime.selected)
      return
    }
    throw new Error('Setup is unavailable')
  })
  ipcMain.handle(IPC.settingsTake, event => {
    assertSender(event, mainWindow, APP_URL)
    const page = pendingSettings
    pendingSettings = undefined
    return page
  })
  ipcMain.handle(IPC.browserLinks, event => { assertDesktopSender(event); return runtime.browserLinks() })
  ipcMain.handle(IPC.browserAcquire, (event, workspace: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    if (quitting) throw new Error('Desktop browser is unavailable')
    return browserGuests.acquire(event.sender, workspace)
  })
  ipcMain.handle(IPC.browserRelease, (event, lease: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    return browserGuests.release(event.sender, lease)
  })
  // The Platform page's own preload asks for its credentials synchronously; bootstrap answers only that view's main frame.
  ipcMain.on(PLATFORM_IPC.bootstrap, (event) => {
    try { event.returnValue = platformView.bootstrap(event) } catch { event.returnValue = null }
  })
  ipcMain.handle(PLATFORM_IPC.open, (event, page: unknown, bounds: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    if (page !== 'usage' && page !== 'top-up') throw new Error('Invalid Platform page')
    return platformView.open(mainWindow!, page, platformBounds(bounds))
  })
  ipcMain.handle(PLATFORM_IPC.bounds, (event, bounds: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    platformView.setBounds(platformBounds(bounds))
  })
  ipcMain.handle(PLATFORM_IPC.close, (event) => { assertSender(event, mainWindow, APP_URL); platformView.close() })
  ipcMain.handle(IPC.permissionQuery, (event, permission: unknown) => { assertDesktopSender(event); return permissions.query(permission) })
  const permissionGesture = async (event: IpcMainInvokeEvent): Promise<void> => {
    assertDesktopSender(event)
    if (!event.sender.isFocused() || !await event.sender.executeJavaScript('navigator.userActivation.isActive')) {
      throw new Error('Desktop permission requests require a focused window and user gesture')
    }
    assertDesktopSender(event)
  }
  ipcMain.handle(IPC.permissionRequest, async (event, permission: unknown) => {
    await permissionGesture(event); return permissions.request(permission)
  })
  ipcMain.handle(IPC.permissionSettings, async (event, permission: unknown) => {
    await permissionGesture(event); await permissions.openSettings(permission)
  })
  installMediaPermissions(session.defaultSession, {
    window: () => mainWindow, language: () => windowsLanguage, warn: error => runtime.diagnostics.append(String(error), 'warn'),
  })
  installFileActions?.({ app, ipcMain, net, session }, (event) => {
    assertSender(event, mainWindow, APP_URL)
    return mainWindow!
  }, () => runtime.auth?.url)
  disposeFileDrag = installDesktopFileDrag?.({ app, ipcMain }, (event) => {
    assertSender(event, mainWindow, APP_URL)
    return mainWindow!
  }, (address, signal) => runtime.dragResource(address, signal))
  ipcMain.handle(IPC.material, event => { assertSender(event, mainWindow, APP_URL); return windowMaterial(runtime.preferences) })
  ipcMain.handle(IPC.command, (event, value: unknown) => { assertDesktopSender(event); return command(value, event.sender === shellWindow?.webContents ? 'shell' : 'app') })
  let picking: Promise<string | null> | undefined
  ipcMain.handle(IPC.directory, event => {
    assertSender(event, mainWindow, APP_URL)
    const window = mainWindow!
    show(window)
    picking ??= pickOutsideProgramDirectory(
      () => dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] }).then(result => result.canceled ? undefined : result.filePaths[0]),
      choice => refusedProgramDirectoryOverlap('workspace', choice, program), overlap => chooseAgain('workspace', overlap, window))
      .then(path => path ?? null).finally(() => { picking = undefined })
    return picking
  })
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['ws://127.0.0.1/*', 'wss://127.0.0.1/*'] }, (details, callback) => {
    const auth = runtime.auth
    const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : undefined
    if (!auth || details.webContentsId !== owner?.id) return callback({})
    const target = new URL(details.url)
    const host = new URL(auth.url)
    if (target.host !== host.host || target.protocol !== (host.protocol === 'https:' ? 'wss:' : 'ws:')) return callback({})
    const headers = Object.fromEntries(Object.entries(details.requestHeaders).map(([key, value]) => [key.toLowerCase(), value]))
    if (headers.origin !== 'dsh-app://app') return callback({ cancel: true })
    callback({ requestHeaders: { ...headers, origin: host.origin, cookie: auth.cookie, [NATIVE_ACCESS_HEADER]: auth.token, 'sec-fetch-site': 'same-origin' } })
  })
  ipcMain.on(IPC.nativeThemeSet, (event, source: unknown) => {
    try { assertSender(event, mainWindow, APP_URL) } catch { return }
    if (!isThemeSource(source)) return
    liveThemeSource = { profile: runtime.selected, source }
    if (!runtime.safeMode) {
      try { nativeThemeStore.remember(runtime.selected, source) } catch (error) { runtime.diagnostics.append(String(error), 'warn') }
    }
    applyNativeThemeSource(source)
  })
  ipcMain.on(IPC.locale, (event, language: unknown) => {
    try { assertSender(event, mainWindow, APP_URL) } catch { return }
    if (typeof language !== 'string' || !/^[a-zA-Z]+(?:-[a-zA-Z0-9]+)*$/u.test(language)) return
    if (!runtime.safeMode) {
      try { nativeLocale.remember(runtime.selected, language) } catch (error) { runtime.diagnostics.append(String(error), 'warn') }
    }
    if (language === windowsLanguage) return
    windowsLanguage = language
    platformView.notifyLocaleChanged()
    native.refresh()
  })
  ipcMain.handle(IPC.localeRead, event => {
    assertSender(event, mainWindow, APP_URL)
    return { languages: [...app.getPreferredSystemLanguages(), app.getLocale()], preference: null }
  })
  nativeTheme.on('updated', () => {
    updateWindowMaterials(runtime.preferences)
    native.appearanceChanged()
  })
  runtime.safeMode = safeModeRequested
  runtime.recoveryMode = process.argv.includes(RECOVERY_ARGUMENT)
  runtime.initialize()
  syncStartupTheme()
  runtime.memory.start()
  void prepareHostEnvironment()
  if (dataLocation.error && !runtime.safeMode) { runtime.recoveryMode = true; runtime.report(dataLocation.error, 'runtime-bootstrap') }
  if (app.isPackaged) {
    // Packaging sealed the payload with the shell, dsh, platform and architectures it was released for.
    try { verifyPackagedRuntimeIdentity(join(root, DESKTOP_RUNTIME_FILE), { version, dshVersion: readInstalledPackageVersion(root, '@deepseek-ai/dsh'), platform: process.platform, arch: process.arch }) }
    catch (error) { runtime.recoveryMode = true; runtime.report(error, 'runtime-bootstrap') }
  }
  if (!runtime.safeMode && !runtime.recoveryMode) {
    try {
      runtime.profiles.ensure(runtime.selected)
      onboarding = process.argv.includes(ONBOARDING_ARGUMENT) || runtime.profiles.onboardingRequired(runtime.selected)
      if (onboarding) onboardingComputerUse = runtime.profiles.computerUseEnabled(runtime.selected)
    } catch (error) {
      onboarding = false
      runtime.recoveryMode = true
      runtime.report(error, 'profile-composition')
    }
  }
  // Without a display the tray's GTK fallback ends the process, and nothing could show an update either.
  if (!displayless) {
    if (process.platform === 'linux') {
      if (runtime.preferences.closeToTray && await hasLinuxTrayHost()) native.createTray()
      else native.appearanceChanged()
    } else {
      native.createTray()
    }
    if (process.platform === 'linux' && app.isPackaged && process.env.APPIMAGE) {
      const icon = appWindowIcon(root, 'linux', runtime.preferences.appIcon, systemDark())
      if (icon !== undefined) await registerLinuxAppImageEntry(icon)
    }
    updates.start()
    syncExperienceProgram(runtime.preferences)
    pluginUpdates.start()
    if (!onboarding && !runtime.safeMode && !runtime.recoveryMode) {
      try { runtime.profiles.ensureAgentBridgeDefault(runtime.selected) }
      catch (error) { runtime.diagnostics.append(String(error), 'warn') }
      try { runtime.profiles.ensureTokensAnywhereDefault(runtime.selected) }
      catch (error) { runtime.diagnostics.append(String(error), 'warn') }
    }
    if (effectiveExperienceProgram()) {
      cloudExperiments.start()
    }
  }
  const initialMenu = applicationMenuTemplate()
  Menu.setApplicationMenu(initialMenu === null ? null : Menu.buildFromTemplate(initialMenu))
  if (process.platform === 'win32' || process.platform === 'linux') {
    ipcMain.handle(IPC.windowsMenu, (event, name: unknown, x: unknown, y: unknown) => {
      assertSender(event, mainWindow, APP_URL)
      if ((name !== 'application' && name !== 'edit' && !(name === 'terminal' && process.platform === 'linux'))
        || typeof x !== 'number' || typeof y !== 'number'
        || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 100_000 || y > 100_000) throw new Error('Invalid native menu request')
      const window = mainWindow!
      const messages = resolveDesktopLocale(windowsLanguage).messages
      const editItem = (label: string, keyCode: string, modifiers: Array<'control'>, accelerator?: string): MenuItemConstructorOptions => ({
        label, accelerator, click: () => {
          window.webContents.focus()
          desktopShortcuts!.sendEditingKey(keyCode, modifiers)
        },
      })
      const items: MenuItemConstructorOptions[] = name === 'application'
        ? native.items()
        : name === 'terminal'
          ? [
            { role: 'copy', label: messages.copy },
            { role: 'paste', label: messages.paste },
            { label: messages.selectAll, click: () => { window.webContents.send(IPC.terminalSelectAll) } },
          ]
          : [
            editItem(messages.undo, 'Z', ['control'], 'Ctrl+Z'), editItem(messages.redo, 'Y', ['control'], 'Ctrl+Y'),
            { type: 'separator' }, editItem(messages.cut, 'X', ['control'], 'Ctrl+X'),
            process.platform === 'linux'
              ? { role: 'copy', label: messages.copy, accelerator: 'Ctrl+C' }
              : editItem(messages.copy, 'C', ['control'], 'Ctrl+C'),
            editItem(messages.paste, 'V', ['control'], 'Ctrl+V'), editItem(messages.delete, 'Delete', []),
            { type: 'separator' }, editItem(messages.selectAll, 'A', ['control'], 'Ctrl+A'),
          ]
      const zoom = window.webContents.getZoomFactor()
      return new Promise<void>(resolvePopup => { Menu.buildFromTemplate(items).popup({ window, x: Math.round(x * zoom), y: Math.round(y * zoom), callback: resolvePopup }) })
    })
  }
  if (process.platform === 'win32') {
    ipcMain.on(IPC.windowsAppearance, (event, language: unknown, sidebarFill: unknown, symbolColor: unknown) => {
      try { assertSender(event, mainWindow, APP_URL) } catch { return }
      // Caption paint can run before the official locale service initializes;
      // IPC.locale is the only renderer authority for the application language.
      // The recorded upstream preload still reports its sidebar fill; see WINDOWS_CAPTION_FILL.
      const validColor = (value: unknown): value is string => typeof value === 'string' && /^(?:#[\da-f]{3,8}|rgba?\([\d.,%\s]+\))$/iu.test(value)
      if (validColor(symbolColor)) mainWindow!.setTitleBarOverlay({ color: WINDOWS_CAPTION_FILL, symbolColor })
    })
  }
  if (displayless) startWithoutDisplay()
  else if (runtime.recoveryMode) openControls('recovery')
  else if (onboarding) openControls('onboarding')
  else {
    void runtime.start().catch(() => {})
    // A background start keeps to the tray; without one, the window is the only way to reach the app.
    if (!process.argv.includes(BACKGROUND_ARGUMENT) || !native.available) openMain()
  }
  app.on('activate', () => openMain())
  app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !native.available && !replacingWindow && !displayless) app.quit() })
}

/**
 * Linux without a display server: no setup page, tray or window. Setup is skipped as its Skip button does, which
 * leaves the optional plugins and Computer Use off, and browser access turns on, limited to this computer unless
 * the user already widened it. The Host then serves the selected Profile at the link `announceWithoutDisplay` prints.
 */
function startWithoutDisplay(): void {
  if (runtime.recoveryMode) { stopWithoutDisplay(); return }
  if (runtime.safeMode) {
    process.stderr.write(`${t('安全模式没有浏览器访问，请在桌面环境中使用。', 'Safe Mode has no browser access; use it in a desktop environment.')}\n`)
    displaylessFailed = true
    quitWithoutConfirmation()
    return
  }
  try {
    if (onboarding && runtime.profiles.onboardingRequired(runtime.selected)) runtime.profiles.finishOnboarding(runtime.selected)
    onboarding = false
    if (!runtime.preferences.browserAccess) runtime.writePreferences({ ...runtime.preferences, browserAccess: true, networkExposure: 'loopback' })
  } catch (error) {
    runtime.recoveryMode = true
    runtime.report(error, 'runtime-bootstrap')
    stopWithoutDisplay()
    return
  }
  void runtime.start().catch(() => {})
}

/** Without the recovery assistant, a failure ends the process with its reason, so a terminal or a service manager sees it. */
function stopWithoutDisplay(): void {
  if (displaylessFailed || quitting) return
  displaylessFailed = true
  const failure = runtime.state().failure
  const lines = [
    t(`DSH Desktop Beta 已停止：${failure || '需要在桌面环境中修复'}`, `DSH Desktop Beta stopped: ${failure || 'it needs a desktop environment to recover'}`),
    `${t('日志', 'Log')}: ${runtime.diagnostics.file}`,
  ]
  void runtime.failureReportFile().catch(() => undefined).then(file => {
    process.stderr.write(`${[...lines, ...file === undefined ? [] : [`${t('故障报告', 'Failure report')}: ${file}`]].join('\n')}\n`)
    quitWithoutConfirmation()
  })
}

/**
 * Print the browser access link whenever a Host serving it becomes ready: each Host start has its own login token,
 * and a browser that signed in before stays signed in. `force` repeats it when another launch asks.
 */
function announceWithoutDisplay(force = false): void {
  if (!displayless || quitting || runtime.backend.state.phase !== 'ready') return
  const { localUrl, lanUrls } = runtime.browserLinks()
  if (localUrl === null || (!force && localUrl === announcedBrowserLink)) return
  announcedBrowserLink = localUrl
  const port = new URL(localUrl).port
  process.stdout.write(`${[
    t(`DSH Desktop Beta 正在无桌面环境中运行（Profile：${runtime.selected}）。`,
      `DSH Desktop Beta is running without a desktop environment (Profile: ${runtime.selected}).`),
    `${t('在浏览器中打开', 'Open in a browser')}: ${localUrl}`,
    ...lanUrls.map(url => `${t('局域网内打开', 'Open on the local network')}: ${url}`),
    t(`在其他电脑上访问时，先转发端口：ssh -L ${port}:127.0.0.1:${port} <用户>@<本机地址>`,
      `From another computer, forward the port first: ssh -L ${port}:127.0.0.1:${port} <user>@<this machine>`),
    t('拿到此链接的人都能登录，请勿分享。', 'Anyone with this link can sign in; keep it private.'),
  ].join('\n')}\n`)
}

app.on('before-quit', event => {
  if (quitting || !ownsInstance) return
  event.preventDefault()
  // An approved quit, the update installer's handoff and the end of the OS session do not ask; without a
  // ready Host nothing can be running, so the quit proceeds at once. Without a display nobody could answer:
  // the quit is a terminal's Ctrl+C or a service manager's stop.
  if (skipQuitConfirmation || installingUpdate || sessionEnding || displayless || runtime.backend.host === undefined) { shutDown(); return }
  void quitConfirmation.confirm().then((approved) => {
    if (quitting) return
    if (approved) shutDown()
    else keepRunning()
  }, (error: unknown) => {
    // The box itself failed: the user asked to quit, so the quit proceeds.
    runtime.diagnostics.record({ source: 'electron', event: 'quit.confirmation-failed', level: 'error', error })
    if (!quitting) shutDown()
  })
})

/** The user kept the app running; a quit that began when the last window closed leaves a window to come back to. */
function keepRunning(): void {
  runtime.diagnostics.record({ source: 'electron', event: 'quit.cancelled' })
  if (process.platform !== 'darwin' && !native.available && !BrowserWindow.getAllWindows().some(window => window.isVisible())) openMain()
}

/** Hide the windows and stop the Host within the shutdown bound, then exit, relaunch or hand over to the update installer. */
function shutDown(): void {
  quitting = true
  clearTimeout(deferredServiceRestart)
  deferredServiceRestart = undefined
  quitConfirmation.dispose()
  rendererRecovery?.stop()
  rendererEvidence.stop()
  // Pending evidence lands now; a Host that dies of OOM while stopping is written at once.
  runtime.memory.stop()
  runtime.diagnostics.record({ source: 'electron', event: 'shutdown.start' })
  runtime.diagnostics.flush()
  // Bound the whole shutdown, including cleanup before Host termination starts.
  let finished = false
  const timeout = setTimeout(() => {
    if (finish()) {
      runtime.diagnostics.record({ source: 'electron', event: 'shutdown.timeout', level: 'error', message: 'Shutdown exceeded five seconds', fields: { pending: JSON.stringify(runtime.diagnostics.pendingOperations()) } })
      void completeShutdown(false)
    }
  }, DESKTOP_SHUTDOWN_TIMEOUT_MS)
  timeout.unref()
  function finish(): boolean {
    if (finished) return false
    finished = true
    clearTimeout(timeout)
    return true
  }
  async function completeShutdown(clean: boolean): Promise<void> {
    if (installingUpdate) {
      const installerDone = runtime.diagnostics.operation('electron', 'installer.launch')
      try { await updateInstaller.launch(); installerDone() }
      catch (error) {
        installerDone(error)
        runtime.diagnostics.record({ source: 'electron', event: 'installer.failed', level: 'error', error })
        runtime.diagnostics.end(clean)
        dialog.showErrorBox(t('更新未能安装', 'Update could not be installed'), t('应用将重新打开，请在设置中重试更新。', 'The application will reopen. Retry the update in Settings.'))
        relaunchApp(app, relaunchArguments(process.argv.slice(1), false, false))
        if (clean) app.quit()
        else app.exit(1)
        return
      }
    }
    runtime.diagnostics.end(clean)
    if (!clean || displaylessFailed) { app.exit(1); return }
    if (relaunch) relaunchApp(app, relaunch)
    app.quit()
  }
  // Capture the main window while it is still visible: hidden windows keep their last state.
  if (mainWindow && !mainWindow.isDestroyed()) persistMainWindowState(mainWindow)
  // Keep disconnection/reconnection chrome out of the quit/relaunch transition.
  for (const window of [mainWindow, shellWindow]) {
    if (window && !window.isDestroyed()) windowHide.hide(window)
  }
  native.close()
  platformLogin.close()
  cloudExperiments.dispose()
  pluginUpdates.dispose()
  const updatesDone = runtime.diagnostics.operation('electron', 'updates.dispose')
  const recoveryDone = runtime.diagnostics.operation('electron', 'recovery.dispose')
  // Clears the Platform page's sign-in before exit or an installer handoff; a failed cleanup is recorded,
  // not a failed shutdown, and the next page open clears that storage again.
  const platformDone = runtime.diagnostics.operation('electron', 'platform.dispose')
  void Promise.all([updates.dispose(installingUpdate).then(() => updatesDone(), error => { updatesDone(error); throw error }),
    cloudTelemetry.flushAndDispose().catch(() => {}),
    (async () => { try { await recoveryRunner?.dispose(); recoveryDone() } catch (error) { recoveryDone(error); throw error }; await runtime.close() })(),
    platformView.dispose().then(() => platformDone(), error => platformDone(error)),
    // A temporary drag export that cannot be removed is recorded, not a failed shutdown.
    disposeFileDrag?.().catch(error => runtime.diagnostics.append(`File drag cleanup: ${String(error)}`, 'warn'))]).then(async () => {
    if (!finish()) return
    // A staged installer must survive until handoff; the next boot removes it.
    if (safeModeRequested && !installingUpdate) {
      // Windows may still hold Chromium files until process exit; a normal boot
      // retries the same bounded, junction-safe cleanup when those locks are gone.
      try { cleanupDisposableTree(safeElectronData) }
      catch (error) { runtime.diagnostics.append(`Safe Mode desktop state cleanup failed: ${String(error)}`, 'warn'); runtime.diagnostics.flush() }
    }
    await completeShutdown(true)
  }).catch(error => { if (finish()) { runtime.diagnostics.record({ source: 'electron', event: 'shutdown.failed', level: 'error', error }); void completeShutdown(false) } })
}
if (ownsInstance) {
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    runtime.diagnostics.record({ source: 'electron', event: 'uncaught-exception', level: 'error', error, fields: { origin } })
    runtime.memory.settle()
    runtime.diagnostics.end(false)
  })
  // Chromium ends the process once no GPU process can launch, leaving nothing on screen; explain it natively first.
  const reportSandboxLaunchFailure = createSandboxLaunchReporter({
    elevation: windowsElevation,
    context: () => ({ startup: startupElevationState, argv: process.argv, executable: process.execPath,
      language: preferredDesktopLocale([...app.getPreferredSystemLanguages(), app.getLocale()]) }),
    record: (failure, elevation) => runtime.diagnostics.record({ source: 'electron', event: 'sandbox.launch-failed', level: 'error',
      fields: { process: failure.process, code: failure.code, elevated: elevation?.elevated ?? null, elevationType: elevation?.type ?? null } }),
    show: text => {
      if (displayless) { process.stderr.write(`${text.title}: ${text.message}\n${text.detail}\n`); return }
      dialog.showMessageBoxSync({ type: 'error', title: text.title, message: text.message, detail: text.detail, buttons: [text.button], defaultId: 0, noLink: true })
    },
    exit: () => { runtime.memory.stop(); runtime.diagnostics.end(false); app.exit(1) },
  })
  app.on('child-process-gone', (_event, details) => {
    if (details.type === 'GPU') void textures?.reset({ gpuProcessGone: true }).catch(error => runtime.diagnostics.append(`Shared texture GPU reset failed: ${String(error)}`, 'warn'))
    runtime.diagnostics.record({ source: 'electron', event: 'child-process-gone', level: 'error',
      fields: { type: details.type, reason: details.reason, exitCode: details.exitCode, service: details.serviceName ?? null } })
    // A utility process may end normally, and quitting ends every child; only a crash, kill or failed
    // launch while running is memory evidence.
    if (details.reason !== 'clean-exit' && !quitting) runtime.memory.incident({ process: 'child', type: details.type, reason: details.reason, exitCode: details.exitCode })
    const failure = gpuLaunchFailure(process.platform, details)
    if (failure && !quitting) reportSandboxLaunchFailure(failure)
  })
  app.on('render-process-gone', (_event, contents, details) => {
    const failure = rendererLaunchFailure(process.platform, details)
    if (failure && !quitting && [mainWindow, shellWindow].some(window => window !== undefined && !window.isDestroyed() && window.webContents === contents)) {
      reportSandboxLaunchFailure(failure)
    }
  })
  // Every way out leaves a current readable copy, not one up to five seconds old.
  app.once('will-quit', () => runtime.diagnostics.flush(true))
  const { elevation, kept, error, win32Code } = startupElevationState
  runtime.diagnostics.begin({ version, platform: process.platform, electron: process.versions.electron ?? '', node: process.version, safeMode: safeModeRequested,
    ...(dshVersion === undefined ? {} : { dsh: dshVersion }),
    ...(elevation === undefined ? {} : { elevated: elevation.elevated, elevationType: elevation.type }),
    ...(process.argv.includes(DE_ELEVATED_ARGUMENT) ? { deElevated: true } : {}) })
  for (const warning of safeStartupWarnings) runtime.diagnostics.append(warning, 'warn')
  if (kept !== undefined || error !== undefined) {
    runtime.diagnostics.record({ source: 'electron', event: elevation === undefined ? 'elevation.unknown' : 'elevation.kept', level: 'warn',
      ...(error === undefined ? {} : { message: error }), fields: { reason: kept ?? null, win32Code: win32Code ?? null } })
  }
  void main().catch(error => runtime.report(error, 'electron-ready'))
}

/** General renderer state omits credentials; browser login links use a separate native operation. */
import type { DesktopFailureStage } from '../../dsh-plugin-desktop/src/recovery-copy.ts'
import type { DesktopAppIcon } from './app-icon.ts'
import type { DesktopHostExit } from './exit-code.ts'
import { DEFAULT_HOST_STARTUP_TIMEOUT, SAFE_MODE_HOST_STARTUP_TIMEOUT, type DesktopStartupTimeoutFailure, type HostStartupTimeout } from './host-startup-limit.ts'
import type { Features, OnboardingChoices } from './profiles.ts'
import type { DesktopLanHttpsRuntimeSnapshot } from './lan-https-runtime.ts'
import type { DesktopPermissions } from './permissions.ts'

export const NATIVE_ACCESS_HEADER = 'x-dsh-desktop-renderer'
export const DEFAULT_PROFILE = 'desktop'
export type DesktopNotification =
  | { outcome: 'turn-completed'; userMessage: string; assistantMessage: string }
  | { outcome: 'turn-failed' }
  | { outcome: 'job-completed' | 'job-failed' }
  | { outcome: 'schedule-completed' | 'schedule-failed' }
export type NotificationOutcome = DesktopNotification['outcome']
export type DesktopSettingsPage = 'general' | 'permissions'

export interface DesktopPreferences {
  closeToTray: boolean
  macosMaterial: 'off' | 'transparent'
  /** Legacy key kept for the shared settings surface; Windows has no selectable material. */
  windowsMaterial: 'off'
  /** Accepted for the shared settings surface; Linux still renders an opaque frame. */
  linuxMaterial: 'off' | 'transparent'
  browserAccess: boolean
  networkExposure: 'loopback' | 'lan'
  port: number
  lanPort: number
  logLevel: 'debug' | 'info' | 'warn' | 'error'
  developerLogging: boolean
  sidebarFooterCompat: boolean
  sidebarFooterBalanced: boolean
  notifications: boolean
  turnCompleted: boolean
  turnFailed: boolean
  /** Notify when a background job finishes or fails; off by default. */
  jobCompleted: boolean
  jobFailed: boolean
  scheduleCompleted: boolean
  scheduleFailed: boolean
  /** How long a Host start may take before recovery opens; stored apart, see desktop-preferences.ts. */
  hostStartupTimeout: HostStartupTimeout
  /** The artwork in the Dock, window frames and tray; stored apart, see desktop-preferences.ts. */
  appIcon: DesktopAppIcon
  /** Show the hot-reload and restart button in the top bar; stored apart, see desktop-preferences.ts. */
  topbarRestart: boolean
  /** Join the User Experience Improvement Program (cloud feature previews & anonymous metrics); stored apart. */
  experienceProgram: boolean
}

export const DEFAULT_PREFERENCES: Readonly<DesktopPreferences> = Object.freeze({
  closeToTray: true, macosMaterial: 'transparent', windowsMaterial: 'off', linuxMaterial: 'off',
  browserAccess: false, networkExposure: 'loopback', port: 0, lanPort: 0, logLevel: 'info', developerLogging: false,
  sidebarFooterCompat: true, sidebarFooterBalanced: true, notifications: true, turnCompleted: true, turnFailed: true, jobCompleted: false, jobFailed: false,
  scheduleCompleted: true, scheduleFailed: true, hostStartupTimeout: DEFAULT_HOST_STARTUP_TIMEOUT, appIcon: 'default', topbarRestart: true,
  experienceProgram: true,
})

/** Fixed startup defaults matching Beta's disposable Safe Mode settings. */
export const SAFE_MODE_PREFERENCES: Readonly<DesktopPreferences> = Object.freeze({
  ...DEFAULT_PREFERENCES, macosMaterial: 'off', windowsMaterial: 'off', linuxMaterial: 'off',
  browserAccess: false, networkExposure: 'loopback', port: 0, lanPort: 0, logLevel: 'info', developerLogging: false,
  sidebarFooterCompat: true, sidebarFooterBalanced: true, notifications: false, turnCompleted: false, turnFailed: false, jobCompleted: false, jobFailed: false,
  scheduleCompleted: false, scheduleFailed: false, hostStartupTimeout: SAFE_MODE_HOST_STARTUP_TIMEOUT, experienceProgram: false,
})

/** A failure report being written, saved to `file`, or not written. */
export type DesktopFailureReport =
  | { status: 'pending' }
  | { status: 'saved'; file: string }
  | { status: 'failed'; permissionDenied?: boolean; code?: string }

export interface DesktopState {
  selected: string
  profiles: string[]
  unavailableProfiles: string[]
  features: Features
  preferences: DesktopPreferences
  phase: 'starting' | 'ready' | 'error' | 'recovery'
  busy: boolean
  failure: string
  /** Where `failure` stopped the Desktop: a startup stage, or the part that failed while running. */
  failureStage?: DesktopFailureStage
  /** How the Host ended, when its exit is the failure. */
  failureExit?: DesktopHostExit
  /** The limit a Host start exceeded and what it was still loading, when that is the failure. */
  failureTimeout?: DesktopStartupTimeoutFailure
  /** The port another program holds, when the Host could not listen on it. */
  portConflict?: import('./port-conflict.ts').DesktopPortConflict
  /** The report saved in the logs directory when `failure` opened recovery. */
  failureReport?: DesktopFailureReport
  /** Frozen, masked failure context, including the original error and this run’s log. */
  failureContext?: string
  /** A Desktop action that failed after `failure`; shown beside it, never replacing it. */
  actionFailure?: string
  safeMode: boolean
  /** True when `DSH_EXPERIENCE_PROGRAM_DISABLED` forces the User Experience Improvement Program off. */
  experienceProgramLocked?: boolean
  /** The Host startup limit saved for the original environment, which Safe Mode does not apply. */
  hostStartupTimeout?: HostStartupTimeout
  /** The selected Profile needs Desktop setup in the running official client. */
  onboarding?: boolean
  /** Initial saved choice for setup; live state belongs to pluginManager. */
  onboardingComputerUse?: boolean
  /** True once after upgrading from a Profile that previously enabled legacy v2 remote control. */
  remoteV3MigrationPending?: boolean
  /** True when a legacy Agents Anywhere v2 Desktop client is detected locally while v3 Desktop is not installed. */
  remoteV3MigrationLegacyDesktop?: boolean
  home: string
  /** How `home` was chosen: in the app (wins), by `DSH_DESKTOP_NEXT_HOME`, or by default. */
  dataDirectory?: { source: 'desktop' | 'environment' | 'default'; environmentHome: string | null }
  platform: string
  version: string
  updates?: import('./update-state.ts').NextUpdateState
  trayAvailable: boolean
  notificationsAvailable: boolean
  /** True on packaged non-root Linux desktop sessions that offer `~/.local/bin/dsh` command management. */
  cliCommandAvailable?: boolean
  browserUrl: string | null
  lan: DesktopLanHttpsRuntimeSnapshot | null
  recovery?: {
    bundles: { bundleId: string; packageName: string; status: 'active' | 'disabled'; owner: 'core' | 'profile'; action: 'uninstall' | null; toggle: 'disable' | 'enable' | null }[]
    checkpoints: { id: string; created: string; fileCount: number; totalBytes: number }[]
    /** The backup made by the latest Profile repair, while a restore can still undo that repair. */
    repairBackup?: { id: string; created: string; fileCount: number; totalBytes: number }
    error?: string
    profileDirectory: string
    usingDefaultDirectory: boolean
    notice?: { tone: 'success'; title: string; body: string }
    diagnosticsFile?: string
  }
  checkpoint: { created: string } | null
  logs: string
}

/** Login links fetched explicitly by the native settings page, outside general state/diagnostics. */
export interface DesktopBrowserLinks {
  localUrl: string | null
  lanUrls: string[]
}

export type DesktopCommand =
  | { type: 'check-updates' | 'download-update' | 'install-update' }
  | { type: 'recovery-action'; action: string; id?: string; path?: string }
  | ({ type: 'onboarding-complete'; profile: string; browserAccess?: boolean; networkExposure?: 'loopback' | 'lan'; experienceProgram?: boolean } & OnboardingChoices)
  | { type: 'onboarding-skip'; profile: string }
  | { type: 'dismiss-remote-v3-migration' }
  | { type: 'confirm-lan' }
  /** Save and show an app icon at once; Safe Mode keeps the default. */
  | { type: 'app-icon'; appIcon: DesktopAppIcon }
  | { type: 'open-browser-url' | 'copy-browser-url'; url: string }
  | { type: 'create' | 'switch' | 'delete'; name: string }
  | { type: 'features'; features: Features }
  | { type: 'preferences'; preferences: DesktopPreferences }
  | { type: 'controls'; page?: 'general' | 'profiles' | 'create-profile' | 'tools' | 'recovery' | 'permissions' }
  | { type: 'restart-app' | 'restart-recovery' | 'restart-onboarding' | 'close-controls' }
  | { type: 'change-data-directory'; path?: string }
  | { type: 'pick-data-directory' | 'backup-data-directory' }
  | { type: 'restart' | 'recover' | 'safe-mode' | 'normal-mode' | 'rollback' | 'repair-global'
    | 'reload' | 'devtools' | 'terminal' | 'manage-dsh-command' | 'open-home' | 'open-profile' | 'open-logs' | 'open-backups'
    | 'diagnostics' | 'open-browser' | 'open-lan' | 'copy-browser' | 'copy-lan' | 'export-ca' | 'quit' }

/** Localized copy pair delivered by cloud experiment payloads. */
export interface CloudLocalizedCopy {
  readonly zh: string
  readonly en: string
}

/** Bonus metadata attached to an active cloud experiment decision. */
export interface CloudBonusDecision {
  readonly enabled: boolean
  readonly amount?: string
  readonly currency?: string
  readonly exhausted: boolean
  readonly onExhausted: 'fallback_no_bonus' | 'pause_experiment'
  readonly badge?: CloudLocalizedCopy
  readonly headline?: CloudLocalizedCopy
  readonly bonusSig?: string
}

/** Cloud-scheduled popup trigger state delivered by the control plane. */
export interface CloudPopupScheduleDecision {
  readonly enabled: boolean
  readonly scheduleId?: string
  readonly triggerId?: string | null
  readonly triggeredAt?: string | null
  readonly expiresAt?: string | null
  readonly nextTriggerAt?: string | null
}

/** One native capsule action button rendered below the sandboxed modal iframe. */
export interface CloudModalButton {
  readonly label: CloudLocalizedCopy
  readonly caption?: CloudLocalizedCopy
  readonly variant: 'primary' | 'outline' | 'secondary'
  readonly action: 'redirect' | 'dismiss'
  readonly site?: 'global' | 'cn'
  readonly href?: string
}

/** Optional footer row rendered beneath the modal action buttons. */
export interface CloudModalFooter {
  readonly note?: CloudLocalizedCopy
  readonly prefix?: CloudLocalizedCopy
  readonly linkText?: CloudLocalizedCopy
  readonly suffix?: CloudLocalizedCopy
  readonly href?: string
}

/** Cloud-defined modal layout: display-only zero-JS iframe canvas + outer native redirect/dismiss buttons. */
export interface CloudModalSurface {
  readonly title?: CloudLocalizedCopy
  readonly html: string
  readonly height: number
  readonly width: number
  readonly buttonLayout: 'row' | 'stack'
  readonly buttons: readonly CloudModalButton[]
  readonly footer?: CloudModalFooter
}

/** Reward ticket metadata attached to an active cloud experiment decision. */
export interface CloudRewardDecision {
  readonly type?: string
  readonly enabled: boolean
  readonly ticket?: string
}

/** Result of exchanging a cloud reward ticket for a one-time redemption code. */
export interface CloudBonusAcceptResult {
  readonly redeemCode: string | null
  readonly status: string
}

/** Pure-data payload for the `tokens_anywhere_growth` cloud experiment. */
export interface CloudTokensGrowthPayload {
  readonly entryType?: 'modal' | 'sidebar' | 'none'
  readonly dismissCooldownHours?: number
  readonly popupDelaySeconds?: number
  readonly sidebarLabel?: CloudLocalizedCopy
  readonly bonus?: CloudBonusDecision
  readonly reward?: CloudRewardDecision
  readonly schedule?: CloudPopupScheduleDecision
  readonly modal?: CloudModalSurface
}

/** One active or disabled cloud experiment decision. */
export interface CloudExperimentDecision {
  readonly enabled: boolean
  readonly batchId?: string
  readonly batchName?: string
  readonly groupId?: string
  readonly payload: Readonly<Record<string, unknown>>
}

/** Live renderer snapshot of the User Experience Improvement Program cloud state. */
export interface CloudExperimentsSnapshot {
  readonly enabled: boolean
  readonly locked: boolean
  readonly killSwitch: boolean
  readonly fetchedAt: string | null
  readonly experiments: Readonly<Record<string, CloudExperimentDecision>>
  readonly dismissed: Readonly<Record<string, string>>
}

/** Client context hints sent when refreshing cloud experiments. */
export interface CloudClientContext {
  readonly locale?: string
  readonly tokensAnywhereBundled?: boolean
  readonly tokensAnywhereEnabled?: boolean
  readonly tokensAnywhereSignedIn?: boolean
}

/** Allowlisted anonymous interaction event sent by the renderer when experienceProgram is enabled. */
export interface CloudTelemetryEventInput {
  readonly eventName: string
  readonly attemptId?: string
  readonly experimentKey?: string
  readonly batchId?: string
  readonly groupId?: string
  readonly site?: string
  readonly initialSite?: string
  readonly props?: Readonly<Record<string, string | number | boolean>>
}

/** Renderer bridge for cloud experiments and anonymous interaction telemetry. */
export interface DesktopCloudBridge {
  snapshot(): Promise<CloudExperimentsSnapshot>
  subscribe(listener: (snapshot: CloudExperimentsSnapshot) => void): () => void
  refresh(context?: CloudClientContext): Promise<CloudExperimentsSnapshot>
  dismiss(experimentKey: string, batchId: string): Promise<CloudExperimentsSnapshot>
  acceptBonus?(ticket: string, site: 'global' | 'cn'): Promise<CloudBonusAcceptResult>
  track(event: CloudTelemetryEventInput): void
  /** Read whether the main Electron window is currently visible, unminimized, and focused. */
  isWindowVisible?(): Promise<boolean>
  /** Subscribe to main-process BrowserWindow foreground visibility transitions. */
  onWindowVisibility?(listener: (visible: boolean) => void): () => void
}

export interface DesktopBridge {
  readonly renderer?: DesktopRendererBridge
  readonly permissions?: DesktopPermissions
  readonly cloud?: DesktopCloudBridge
  /** Native menu/Host requests, delivered only to the main app. */
  onOpenSettings?(listener: (page: DesktopSettingsPage) => void): () => void
  state(): Promise<DesktopState>
  browserLinks(): Promise<DesktopBrowserLinks>
  command(command: DesktopCommand): Promise<boolean | string | null | void>
}

/** Metadata-only health reports from the mounted Next client. */
export interface DesktopRendererBridge {
  profile(): string
  report(status: import('./renderer-recovery.ts').DesktopRendererStatus): Promise<void>
  /** A client failure for the Desktop log; delivered without an answer, and dropped for an earlier document. */
  diagnostic?(report: import('./client-diagnostic.ts').ClientDiagnostic): void
  /** The Desktop's diagnostic level; at `developer` the client also reports info and debug logs and long frames. */
  diagnosticLevel?(): DiagnosticLevel
  /** Follow changes of {@link diagnosticLevel}. @returns Stops following. */
  onDiagnosticLevel?(listener: (level: DiagnosticLevel) => void): () => void
}

/** What the Desktop log records: the standard tier always, the developer tier while developer logging is on. */
export type DiagnosticLevel = 'standard' | 'developer'

declare global { interface Window { desktopNext?: DesktopBridge } }

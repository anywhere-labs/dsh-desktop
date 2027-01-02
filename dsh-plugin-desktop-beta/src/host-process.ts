/** Electron Node-mode child lifecycle for the shared Web application. */

import type { LogInput } from './log-record.ts'
import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { MAX_HEADER_BYTES } from './browser-sessions.ts'
import { desktopNodeEnvironment } from './node-environment.ts'
import type { DesktopNotification } from './desktop-contract.ts'
import { exitSummary } from './exit-code.ts'
import { FAIL_LOUD_LINE, hostCrash, outsidePackage, stackPackages, type HostCrash } from './host-crash.ts'
import { isDesktopStartupEntry, MAX_STARTUP_ENTRIES, type DesktopStartupEntry } from './host-startup-limit.ts'
import { DesktopHostControlTimeoutError, type DesktopHostControlOperation, type HostControlTimeoutRecord } from './host-unresponsive.ts'
import { isHostMemoryUsage, type HostMemoryUsage, type MemoryHostExit } from './memory-monitor.ts'

export { DesktopHostControlTimeoutError }
import { isDesktopNotification } from './notifications.ts'
import type { DesktopPermission, DesktopPermissionAction, DesktopPermissionSnapshot } from './permissions.ts'
import type { DesktopQuitInspection } from './host/quit-inspection.ts'
import { isServiceSettingsHostAction, type ServiceSettingsHostAction } from './service-settings-contract.ts'
import { createFileDragAuthorization, isOperationEvidence } from './upstream-family.ts'

interface ReadyEvent {
  readonly type: 'ready'
  readonly url: string
  readonly injections?: readonly unknown[] | undefined
}

interface FatalEvent {
  readonly type: 'fatal'
  readonly message: string
  /** The Host's inspected error (stack, enumerable properties, cause chain) and startup metadata, at most 64 Ki characters. */
  readonly diagnostic?: string
}

/**
 * Host-only credentials for the embedded Platform page (src/platform-view.ts), published by
 * src/host/platform-session.ts; isDesktopHostEvent validates every field of this child IPC payload.
 */
interface PlatformSessionEvent {
  readonly type: 'platform-session'
  readonly session: PlatformSession | null
}

/** Platform sign-in hand-off from the Host's account watcher (src/host/platform-login.ts). */
export type DesktopPlatformLoginRequest = { readonly action: 'open'; readonly url: string } | { readonly action: 'close'; readonly focus: boolean }

type PlatformLoginEvent = { readonly type: 'platform-login' } & DesktopPlatformLoginRequest

/** Tokens Anywhere sign-in hand-off from the Tokens Anywhere plugin, through src/host/tokens-anywhere-shell.ts. */
export type DesktopAnywhereLoginRequest =
  | { readonly action: 'open'; readonly url: string; readonly callback: string }
  | { readonly action: 'close'; readonly focus: boolean }

/** Local files the Anywhere account writes: the active Profile's configuration, and the credentials document. */
export type DesktopAnywhereFile = 'profile-config' | 'credentials'

/** Terminal sign-in outcome reported by the Tokens Anywhere plugin to the Electron shell. */
export interface DesktopAnywhereSignInOutcome {
  readonly attemptId: string
  readonly initialOrigin: string
  readonly finalOrigin: string
  readonly status: 'succeeded' | 'failed' | 'cancelled' | 'expired'
  readonly errorCode?: string
}

/** What the Anywhere account asks of the Electron shell. */
export interface DesktopAnywhereBridge {
  /** Show an attempt's authorize page in the built-in window, or settle the attempt once it ended. */
  login(request: DesktopAnywhereLoginRequest): void
  /** Show one of the files the account writes in the system file manager. */
  reveal(file: DesktopAnywhereFile): void
  /** Optional hook receiving terminal sign-in outcomes for host-level telemetry. */
  outcome?(outcome: DesktopAnywhereSignInOutcome): void
}

type AnywhereLoginEvent = { readonly type: 'anywhere-login' } & DesktopAnywhereLoginRequest

interface AnywhereRevealEvent {
  readonly type: 'anywhere-reveal'
  readonly file: DesktopAnywhereFile
}

type AnywhereOutcomeEvent = { readonly type: 'anywhere-outcome' } & DesktopAnywhereSignInOutcome

/** The loopback redirect URI Tokens Anywhere accepts from DSH (anywhere-tokenhub docs/oauth-provider-design.md §3). */
function isAnywhereCallback(value: unknown): boolean {
  return typeof value === 'string' && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}\/oauth\/callback$/u.test(value)
}

/** Same destination rule as upstream Desktop's account backend: HTTPS, or loopback HTTP for development. */
function isPlatformLoginDestination(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return !url.username && !url.password
      && (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  } catch { return false }
}

interface InjectionsEvent {
  readonly type: 'injections'
  readonly requestId: number
  readonly injections?: readonly unknown[] | undefined
  readonly error?: string
}

/** The Loader entries a starting Host still waits on (src/host/startup-entries.ts). */
interface StartupEntriesEvent {
  readonly type: 'startup-entries'
  readonly requestId: number
  readonly entries?: readonly DesktopStartupEntry[] | undefined
  readonly error?: string
}

/** What quitting now would interrupt (src/host/quit-inspection.ts); a Host that could not tell answers with an error. */
type QuitInspectionEvent = { readonly type: 'quit-inspection'; readonly requestId: number; readonly error?: string } & DesktopQuitInspection

export type { DesktopQuitInspection }

/** Profile-wide reason an HMR reconciliation still requires a full restart. */
export type DesktopHotReloadRestartReason = 'module-comparison' | 'package-moved'

/** Summary of one Host HMR profile reconciliation (`ctx.hmr.reconcileProfile`). */
export interface DesktopHotReloadResult {
  readonly applied: boolean
  readonly warnings: readonly string[]
  readonly pendingCount: number
  readonly restartReason?: DesktopHotReloadRestartReason
}

interface HotReloadEvent extends DesktopHotReloadResult {
  readonly type: 'hot-reload'
  readonly requestId: number
  readonly error?: string
}

/** Quit inspection deadline; a slower Host counts as unknown work and the shell asks before quitting. */
export const QUIT_INSPECTION_DEADLINE_MS = 2_000

/** Hot-reload deadline; reconciling changed plugins and profile patches should complete within this budget. */
export const HOT_RELOAD_DEADLINE_MS = 30_000

/** Handles browser-safe service settings queries and commands forwarded from the Host over IPC. */
export type DesktopServiceSettingsHandler = (request: ServiceSettingsHostAction) => Promise<unknown>

type DesktopHostEvent = ReadyEvent | FatalEvent | PlatformSessionEvent | PlatformLoginEvent | AnywhereLoginEvent | AnywhereRevealEvent | AnywhereOutcomeEvent | InjectionsEvent | StartupEntriesEvent | QuitInspectionEvent | HotReloadEvent | ({ readonly type: 'memory' } & HostMemoryUsage) | { type: 'permission'; requestId: number; action: DesktopPermissionAction; permission: DesktopPermission } | ({ readonly type: 'service-settings'; readonly requestId: number } & ServiceSettingsHostAction) | { type: 'logging-config'; requestId: number; error?: string } | { type: 'browser-access'; requestId: number; error?: string } | { type: 'notification'; notification: DesktopNotification } | { readonly type: 'shutdown-complete' } | { readonly type: 'desktop-action'; readonly action: 'restart' | 'terminal' } | {
  readonly type: 'update-tasks'
  readonly requestId: number
  readonly active: boolean
  readonly error?: string
}

const MAX_HOST_DIAGNOSTIC_CHARS = 64 * 1024
/** The stderr tail an exit failure carries; the complete lines remain in the Host output log. */
const MAX_EXIT_OUTPUT_CHARS = 4 * 1024
/** Longest fatal line an exit failure carries; the error's name and message come first. */
const MAX_FATAL_LINE_CHARS = 1024

function isDesktopHostEvent(message: unknown): message is DesktopHostEvent {
  if (typeof message !== 'object' || message === null || !('type' in message)) return false
  const candidate = message as Record<string, unknown>
  switch (candidate.type) {
    case 'shutdown-complete':
      return true
    case 'memory':
      return isHostMemoryUsage(candidate)
    case 'ready':
      return typeof candidate.url === 'string'
    case 'platform-session': {
      const session = candidate.session
      if (session === null) return true
      if (typeof session !== 'object' || !('origin' in session) || !('token' in session)
        || typeof session.origin !== 'string' || typeof session.token !== 'string' || session.token.length === 0) return false
      // The shell keys the page's persistent storage by this ID; null selects disposable storage.
      if (!('userId' in session) || (session.userId !== null
        && (typeof session.userId !== 'string' || session.userId.length === 0))) return false
      if ('embeddedPageDist' in session && typeof session.embeddedPageDist !== 'string') return false
      if ('requestHeaders' in session && (typeof session.requestHeaders !== 'object' || session.requestHeaders === null
        || Array.isArray(session.requestHeaders)
        || Object.entries(session.requestHeaders).some(([name, value]) => typeof value !== 'string'
          || name !== name.toLowerCase() || /[\r\n]/.test(value)
          || ['authorization', 'x-dsh-auth-token', 'host', 'content-length', 'transfer-encoding', 'connection', 'content-type'].includes(name)))) return false
      try {
        const url = new URL(session.origin)
        return url.origin === session.origin && !url.username && !url.password
          && (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
      } catch { return false }
    }
    case 'platform-login':
      return (candidate.action === 'close' && typeof candidate.focus === 'boolean') || (candidate.action === 'open' && isPlatformLoginDestination(candidate.url))
    case 'anywhere-login':
      return (candidate.action === 'close' && typeof candidate.focus === 'boolean')
        || (candidate.action === 'open' && isPlatformLoginDestination(candidate.url) && isAnywhereCallback(candidate.callback))
    case 'anywhere-reveal':
      return candidate.file === 'profile-config' || candidate.file === 'credentials'
    case 'anywhere-outcome':
      return typeof candidate.attemptId === 'string' && candidate.attemptId.length > 0 && candidate.attemptId.length <= 64
        && typeof candidate.initialOrigin === 'string' && candidate.initialOrigin.length <= 256
        && typeof candidate.finalOrigin === 'string' && candidate.finalOrigin.length <= 256
        && typeof candidate.status === 'string' && ['succeeded', 'failed', 'cancelled', 'expired'].includes(candidate.status)
        && (candidate.errorCode === undefined || (typeof candidate.errorCode === 'string' && candidate.errorCode.length <= 64))
    case 'fatal':
      return typeof candidate.message === 'string' && (candidate.diagnostic === undefined || typeof candidate.diagnostic === 'string')
    case 'notification':
      return isDesktopNotification(candidate.notification)
    case 'permission':
      return Number.isSafeInteger(candidate.requestId) && (candidate.requestId as number) > 0
        && typeof candidate.action === 'string' && ['query', 'request', 'open-settings'].includes(candidate.action)
        && typeof candidate.permission === 'string' && ['microphone', 'screen', 'accessibility'].includes(candidate.permission)
    case 'service-settings':
      return Number.isSafeInteger(candidate.requestId) && (candidate.requestId as number) > 0
        && isServiceSettingsHostAction(candidate)
    case 'desktop-action':
      return candidate.action === 'restart' || candidate.action === 'terminal'
    case 'update-tasks':
      return Number.isSafeInteger(candidate.requestId) && typeof candidate.active === 'boolean'
        && (candidate.error === undefined || typeof candidate.error === 'string')
    case 'logging-config':
    case 'browser-access':
      return Number.isSafeInteger(candidate.requestId) && (candidate.error === undefined || typeof candidate.error === 'string')
    case 'injections':
      return Number.isSafeInteger(candidate.requestId) && (candidate.error === undefined || typeof candidate.error === 'string')
        && (candidate.injections === undefined || Array.isArray(candidate.injections))
    case 'startup-entries':
      return Number.isSafeInteger(candidate.requestId) && (candidate.error === undefined || typeof candidate.error === 'string')
        && (candidate.entries === undefined || (Array.isArray(candidate.entries) && candidate.entries.length <= MAX_STARTUP_ENTRIES
          && candidate.entries.every(isDesktopStartupEntry)))
    case 'quit-inspection':
      return Number.isSafeInteger(candidate.requestId) && typeof candidate.activeTasks === 'boolean'
        && typeof candidate.scheduledTasks === 'boolean' && (candidate.error === undefined || typeof candidate.error === 'string')
    case 'hot-reload':
      return Number.isSafeInteger(candidate.requestId) && typeof candidate.applied === 'boolean'
        && Array.isArray(candidate.warnings) && candidate.warnings.every(item => typeof item === 'string')
        && Number.isSafeInteger(candidate.pendingCount) && (candidate.pendingCount as number) >= 0
        && (candidate.restartReason === undefined || candidate.restartReason === 'module-comparison' || candidate.restartReason === 'package-moved')
        && (candidate.error === undefined || typeof candidate.error === 'string')
    default:
      return false
  }
}

async function exitsWithin(exit: Promise<void>, milliseconds: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => { resolve(false) }, milliseconds)
    timer.unref()
  })
  try {
    return await Promise.race([exit.then(() => true), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Browser authentication URL reported by the running Web application. */
export interface DesktopHostReady {
  readonly url: string
  readonly injections?: readonly unknown[] | undefined
}

/** The child has exited, but task teardown did not finish successfully. */
export class DesktopHostUncleanExitError extends Error {}

/**
 * A Host failure reported over IPC before the process exited. `message` is what
 * the Host chose to show; `diagnostic` is its complete inspected error, kept
 * separately so a crash report can print it verbatim instead of a string escaped
 * inside another error's properties.
 */
export class DesktopHostFatalError extends Error {
  readonly #diagnostic: string | undefined
  readonly #stderr: string | undefined

  /**
   * @param message - The Host's failure message.
   * @param diagnostic - The Host's inspected error, when the Host supplied one.
   * @param stderr - The Host's stderr retained when the report arrived, at most 64 KiB.
   */
  constructor(message: string, diagnostic: string | undefined, stderr?: string) {
    super(message)
    this.#diagnostic = diagnostic
    this.#stderr = stderr
  }

  /** The Host's inspected error; a getter so `util.inspect` of this error does not repeat it as an escaped property. */
  get diagnostic(): string | undefined { return this.#diagnostic }
  /** The Host's stderr when the report arrived; the lines after it can still be on their way. */
  get stderr(): string | undefined { return this.#stderr }
}

/** What a Host left behind besides its exit status. */
export interface DesktopHostExitEvidence {
  /** The Host's retained stderr, at most 64 KiB. */
  readonly stderr: string
  /** The fail-loud block the Host printed before it exited, if it printed one. */
  readonly crash?: HostCrash | undefined
}

/**
 * The Host process ended. `output` is its last stderr text, which is labelled as possibly unrelated:
 * plugins print freely, so the final lines rarely name the cause of a native crash.
 */
export class DesktopHostExitError extends Error {
  readonly #fatal: string | undefined
  readonly #evidence: DesktopHostExitEvidence | undefined

  /**
   * @param exitCode - The process exit code; Windows exception codes arrive as unsigned values.
   * @param signal - The signal that terminated the process, if any.
   * @param output - The last stderr text, at most a few kilobytes and starting at a line boundary when possible.
   * @param fatal - The first line of the fatal error the Host reported before it exited, if it reported one.
   * @param evidence - The retained stderr and the fail-loud block, for the failure report.
   */
  constructor(readonly exitCode: number | null, readonly signal: NodeJS.Signals | null, readonly output: string, fatal?: string, evidence?: DesktopHostExitEvidence) {
    super(`dsh desktop host ${exitSummary({ code: exitCode, signal })}${fatal === undefined ? '' : `\nHost fatal error: ${fatal}`}${output === '' ? '' : `\nLast Host stderr (may be unrelated to the exit):\n${output}`}`)
    this.#fatal = fatal
    this.#evidence = evidence
  }

  /** The Host's fatal line; a getter so `util.inspect` of this error does not repeat it after the message. */
  get fatal(): string | undefined { return this.#fatal }
  /** The Host's retained stderr, at most 64 KiB. */
  get stderr(): string | undefined { return this.#evidence?.stderr }
  /** The fail-loud block the Host printed before it exited, with the packages its stack runs through. */
  get crash(): HostCrash | undefined { return this.#evidence?.crash }
}

/** Main-process observers of Host facts that are not failures. Observers must not throw. */
export interface DesktopHostObserver {
  /** A periodic memory reading the Host pushed over IPC. */
  memory?(usage: HostMemoryUsage, pid: number | undefined): void
  /** The process ended; reported before any failure it causes. */
  exited?(exit: MemoryHostExit, pid: number | undefined): void
  /**
   * Plugin operation evidence the Host pushed over IPC: its run announcement and its records. Without
   * this observer, a Desktop whose DSH release reports plugin operations drops the evidence.
   * @returns Whether the message was such evidence; other messages go on to the Host's own events.
   */
  operation?(message: unknown): boolean
}

function exitOutput(stderr: string): string {
  const text = stderr.trim()
  if (text.length <= MAX_EXIT_OUTPUT_CHARS) return text
  const tail = text.slice(-MAX_EXIT_OUTPUT_CHARS)
  const line = tail.indexOf('\n')
  return line === -1 ? tail : tail.slice(line + 1)
}

/**
 * @param stderr - The Host's retained stderr.
 * @returns The first line of the fatal error the Host reported, or `undefined` when it reported none.
 */
export function exitFatalLine(stderr: string): string | undefined {
  const line = FAIL_LOUD_LINE.exec(stderr)?.[0].trimEnd()
  if (line === undefined || line.length <= MAX_FATAL_LINE_CHARS) return line
  return `${line.slice(0, MAX_FATAL_LINE_CHARS - 1).replace(/[\uD800-\uDBFF]$/u, '')}…`
}

/** One Web backend running under the Electron executable in Node mode. */
export class DesktopHostProcess {
  private child: ChildProcess | undefined
  private readyResolve!: (ready: DesktopHostReady) => void
  private readyReject!: (error: Error) => void
  private readonly readyPromise = new Promise<DesktopHostReady>((resolve, reject) => {
    this.readyResolve = resolve
    this.readyReject = reject
  })
  private exitPromise: Promise<void> | undefined
  private stderr = ''
  private failureReported = false
  private stopping = false
  private shutdownCompleted = false
  private nextControlId = 1
  private lastControlTimeout: HostControlTimeoutRecord | undefined
  private readonly taskQueries = new Map<number, { resolve: (active: boolean) => void; reject: (error: Error) => void }>()
  private readonly accessRequests = new Map<number, { resolve: () => void; reject: (error: Error) => void }>()
  private readonly loggingRequests = new Map<number, { resolve: () => void; reject: (error: Error) => void }>()
  private readonly injectionRequests = new Map<number, { resolve: (injections: readonly unknown[]) => void; reject: (error: Error) => void }>()
  private readonly startupQueries = new Map<number, { resolve: (entries: readonly DesktopStartupEntry[]) => void; reject: (error: Error) => void }>()
  private readonly quitQueries = new Map<number, { resolve: (inspection: DesktopQuitInspection) => void; reject: (error: Error) => void }>()
  private readonly hotReloadRequests = new Map<number, { resolve: (result: DesktopHotReloadResult) => void; reject: (error: Error) => void }>()
  /** Authorizes the workspace files native file drags borrow, where the followed DSH release drags files natively. */
  readonly dragResources = createFileDragAuthorization?.(message => new Promise<void>((resolve, reject) => {
    const child = this.child
    if (!child?.connected || this.stopping || this.failureReported) { reject(new Error('Next Host is unavailable')); return }
    child.send(message, (error) => { if (error === null) resolve(); else reject(error) })
  }))

  /**
   * @param node - Absolute Electron executable in Node mode.
   * @param runtimeDir - Immutable packages carried by the current application.
   * @param projectDir - Desktop plugin profile and child working directory.
   * @param inspectPort - Optional loopback inspector port for workspace development.
   * @param environment - Environment inherited by the Host and its plugin subprocesses.
   * @param onFailure - Receives the first unexpected child failure, including after readiness.
   * @param primaryRuntime - Optional bundled dependency payload; when supplied, missing sibling
   *   `office-skills` resources fail Host startup.
   * @param packageManager - Bundled pnpm entry and Node launcher directory, scoped to package operations.
   * @param onPlatformSession - Private credential updates for embedded Platform views.
   * @param onPlatformLogin - Opens a sign-in attempt's authorization page, or settles an ended attempt.
   * @param observer - Memory pushes and process exits for the Desktop's memory evidence.
   */
  constructor(
    private readonly node: string,
    private readonly runtimeDir: string,
    private readonly projectDir: string,
    private readonly inspectPort?: number,
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly onFailure?: (error: Error) => void,
    private readonly primaryRuntime?: string,
    private readonly packageManager?: { readonly pnpm: string; readonly nodeBin: string },
    private readonly hostEntry?: string,
    private readonly onRestart?: () => void,
    private readonly onNotification?: (notification: DesktopNotification) => void,
    private readonly onLog?: (chunk: string, stream?: string, pid?: number) => void,
    private readonly onTerminal?: () => void,
    private readonly onPermission?: (action: DesktopPermissionAction, permission: DesktopPermission) => Promise<DesktopPermissionSnapshot>,
    private readonly onPlatformSession?: (session: PlatformSession | null) => void,
    private readonly onPlatformLogin?: (request: DesktopPlatformLoginRequest) => void,
    private readonly onDiagnostic?: (input: LogInput) => void,
    private readonly observer?: DesktopHostObserver,
    private readonly textures?: { channel: import('#desktop-textures/main').DesktopSharedTextures['channel']; receiver: string },
    private readonly onAnywhere?: DesktopAnywhereBridge,
    private readonly onServiceSettings?: DesktopServiceSettingsHandler,
  ) {}

  /**
   * Start this child once and await its Web application URL.
   * @returns Ready facts supplied by the child after application startup.
   */
  async start(): Promise<DesktopHostReady> {
    if (this.child !== undefined) return this.readyPromise
    const entry = this.hostEntry ?? join(this.runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')
    const child = spawn(this.node, [
      '--expose-internals',
      `--max-http-header-size=${String(MAX_HEADER_BYTES)}`,
      ...(this.inspectPort === undefined ? [] : [`--inspect=127.0.0.1:${String(this.inspectPort)}`]),
      entry,
      this.runtimeDir,
      this.projectDir,
      this.primaryRuntime ?? join(this.runtimeDir, '..', 'runtime', 'primary-runtime'),
      ...this.packageManager === undefined ? [] : [this.packageManager.pnpm, this.packageManager.nodeBin],
      ...this.textures ? ['--frame-receiver-path', this.textures.receiver] : [],
    ], {
      cwd: this.projectDir,
      env: desktopNodeEnvironment(this.node, undefined, this.environment),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    this.child = child
    this.lastControlTimeout = undefined
    this.diagnostic({ source: 'host.process', event: 'spawn', pid: child.pid })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-MAX_HOST_DIAGNOSTIC_CHARS); this.onLog?.(chunk, 'stderr', child.pid) })
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => { this.onLog?.(chunk, 'stdout', child.pid) })
    child.stdout?.pipe(process.stdout)
    const textureMessage = this.textures?.channel.attach(child, {
      fail: error => this.fail(error), stopping: () => this.stopping || this.failureReported,
    })
    child.on('message', (message: unknown) => {
      if (textureMessage?.(message)) { this.lastControlTimeout = undefined; return }
      // Like memory readings, operation evidence is observational and never reaches control handling.
      try { if ((this.observer?.operation ?? isOperationEvidence)?.(message) === true) { this.lastControlTimeout = undefined; return } } catch { /* A failing observer leaves the message to the events below. */ }
      // An authorization answer settles its own request; a malformed one fails below as invalid IPC.
      if (this.dragResources?.receive(message) === true) { this.lastControlTimeout = undefined; return }
      if (!isDesktopHostEvent(message)) {
        this.fail(new Error('dsh desktop host sent an invalid IPC event'))
        child.kill('SIGTERM')
        return
      }
      this.lastControlTimeout = undefined
      if (message.type === 'memory') {
        // Periodic evidence, not control traffic: it neither appears in the IPC log nor touches readiness.
        try { this.observer?.memory?.(message, child.pid) } catch { /* Observational only. */ }
        return
      }
      this.diagnostic({ source: 'host.ipc', event: 'received', developer: true, pid: child.pid, fields: { type: message.type, ...('requestId' in message ? { requestId: message.requestId } : {}) } })
      if (message.type === 'ready') this.readyResolve({ url: message.url, injections: message.injections })
      else if (message.type === 'platform-session') {
        // A stopping or failed Host may only withdraw its grant; stop() and fail() already did.
        if (message.session === null || (!this.stopping && !this.failureReported)) this.onPlatformSession?.(message.session)
      }
      else if (message.type === 'platform-login') {
        if (!this.stopping && !this.failureReported) {
          this.onPlatformLogin?.(message.action === 'open' ? { action: 'open', url: message.url } : { action: 'close', focus: message.focus })
        }
      }
      else if (message.type === 'anywhere-login') {
        if (!this.stopping && !this.failureReported) {
          this.onAnywhere?.login(message.action === 'open'
            ? { action: 'open', url: message.url, callback: message.callback }
            : { action: 'close', focus: message.focus })
        }
      }
      else if (message.type === 'anywhere-reveal') {
        if (!this.stopping && !this.failureReported) this.onAnywhere?.reveal(message.file)
      }
      else if (message.type === 'anywhere-outcome') {
        if (!this.stopping && !this.failureReported) {
          this.onAnywhere?.outcome?.({
            attemptId: message.attemptId,
            initialOrigin: message.initialOrigin,
            finalOrigin: message.finalOrigin,
            status: message.status,
            ...(message.errorCode === undefined ? {} : { errorCode: message.errorCode }),
          })
        }
      }
      else if (message.type === 'shutdown-complete') {
        if (this.stopping) this.shutdownCompleted = true
        else this.fail(new Error('dsh desktop host acknowledged an unrequested shutdown'))
      }
      else if (message.type === 'fatal') {
        // The packages its stack names reach the timeline at once; the complete diagnostic goes to the failure report.
        const packages = message.diagnostic === undefined ? [] : stackPackages(message.diagnostic)
        this.diagnostic({ source: 'host.process', event: 'fatal', level: 'error', pid: child.pid, message: message.message.slice(0, MAX_FATAL_LINE_CHARS),
          fields: { label: 'reported', packages: packages.join(', ') || null, outsidePackage: outsidePackage(packages) ?? null } })
        this.fail(new DesktopHostFatalError(message.message, message.diagnostic, this.stderr))
      }
      else if (message.type === 'notification') {
        if (!this.stopping && !this.failureReported) this.onNotification?.(message.notification)
      }
      else if (message.type === 'permission') {
        const reply = (result: object): void => {
          if (child.connected && !this.stopping && !this.failureReported) child.send({ type: 'permission-result', requestId: message.requestId, ...result }, () => {})
        }
        void Promise.resolve().then(() => {
          if (this.stopping || this.failureReported || !this.onPermission) throw new Error('Desktop permissions are unavailable')
          return this.onPermission(message.action, message.permission)
        }).then(snapshot => reply({ snapshot }), () => reply({ error: 'Desktop permissions are unavailable' }))
      }
      else if (message.type === 'service-settings') {
        const reply = (result: object): void => {
          if (child.connected && !this.stopping && !this.failureReported) child.send({ type: 'service-settings-result', requestId: message.requestId, ...result }, () => {})
        }
        void Promise.resolve().then(() => {
          if (this.stopping || this.failureReported) throw new Error('Desktop service settings are unavailable')
          if (!this.onServiceSettings) {
            if (message.action === 'state') return { available: false }
            throw new Error('Desktop service settings are unavailable')
          }
          const request: ServiceSettingsHostAction = message.action === 'command'
            ? { action: 'command', command: message.command }
            : { action: message.action }
          return this.onServiceSettings(request)
        }).then(
          value => reply({ ok: true, value }),
          error => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
        )
      }
      else if (message.type === 'desktop-action') {
        if (!this.stopping && !this.failureReported) {
          if (message.action === 'restart') this.onRestart?.()
          else this.onTerminal?.()
        }
      }
      else if (message.type === 'logging-config') {
        const request = this.loggingRequests.get(message.requestId)
        if (message.error === undefined) request?.resolve()
        else request?.reject(new Error(message.error))
      }
      else if (message.type === 'browser-access') {
        const request = this.accessRequests.get(message.requestId)
        if (message.error === undefined) request?.resolve()
        else request?.reject(new Error(message.error))
      }
      else if (message.type === 'injections') {
        const request = this.injectionRequests.get(message.requestId)
        if (message.error === undefined && message.injections !== undefined) request?.resolve(message.injections)
        else request?.reject(new Error(message.error ?? 'Next Host omitted Web boot injections'))
      }
      else if (message.type === 'startup-entries') {
        const query = this.startupQueries.get(message.requestId)
        if (message.error === undefined && message.entries !== undefined) query?.resolve(message.entries)
        else query?.reject(new Error(message.error ?? 'Next Host omitted its startup entries'))
      }
      else if (message.type === 'quit-inspection') {
        const query = this.quitQueries.get(message.requestId)
        if (message.error === undefined) query?.resolve({ activeTasks: message.activeTasks, scheduledTasks: message.scheduledTasks })
        else query?.reject(new Error(message.error))
      }
      else if (message.type === 'hot-reload') {
        const request = this.hotReloadRequests.get(message.requestId)
        if (message.error === undefined) {
          request?.resolve({
            applied: message.applied,
            warnings: message.warnings,
            pendingCount: message.pendingCount,
            ...(message.restartReason === undefined ? {} : { restartReason: message.restartReason }),
          })
        } else request?.reject(new Error(message.error))
      }
      else {
        const query = this.taskQueries.get(message.requestId)
        if (message.error === undefined) query?.resolve(message.active)
        else query?.reject(new Error(message.error))
      }
    })
    child.once('error', (error) => { this.fail(error) })
    this.exitPromise = new Promise<void>((resolve) => {
      child.once('close', (code, signal) => {
        // A fail-loud block in the retained stderr is the Host's own account of why it is exiting.
        const crash = hostCrash(this.stderr)
        if (crash !== undefined) {
          this.diagnostic({ source: 'host.process', event: 'fatal', level: 'error', pid: child.pid, message: exitFatalLine(this.stderr),
            fields: { label: crash.label, packages: crash.packages.join(', ') || null, outsidePackage: outsidePackage(crash.packages) ?? null } })
        }
        this.diagnostic({ source: 'host.process', event: 'exit', pid: child.pid, level: this.stopping && code === 0 ? 'info' : 'error', fields: { exitCode: code, signal, expected: this.stopping, acknowledged: this.shutdownCompleted } })
        try { this.observer?.exited?.({ code, signal, expected: this.stopping }, child.pid) } catch { /* Observational only. */ }
        this.fail(new DesktopHostExitError(code, signal, exitOutput(this.stderr), exitFatalLine(this.stderr), { stderr: this.stderr, crash }))
        resolve()
      })
    })
    return this.readyPromise
  }

  /** The spawned Host process id, when present. */
  get pid(): number | undefined { return this.child?.pid }

  /** Latest unanswered control IPC timeout since the last IPC message from this Host. */
  controlTimeoutState(): HostControlTimeoutRecord | undefined { return this.lastControlTimeout }

  /** Retained Host stderr, capped at {@link MAX_HOST_DIAGNOSTIC_CHARS}. */
  retainedStderr(): string { return this.stderr }

  private controlTimeout(operation: DesktopHostControlOperation, timeoutMs: number, message: string): DesktopHostControlTimeoutError {
    const consecutiveCount = (this.lastControlTimeout?.consecutiveCount ?? 0) + 1
    this.lastControlTimeout = { operation, timeoutMs, at: Date.now(), consecutiveCount }
    return new DesktopHostControlTimeoutError(operation, timeoutMs, message)
  }

  private diagnostic(input: LogInput): void { try { this.onDiagnostic?.(input) } catch { /* Observational only. */ } }

  private controlOperation(type: string, requestId: number): (error?: unknown) => void {
    const started = Date.now()
    const pid = this.child?.pid
    const operationId = `host-${pid ?? 0}-control-${requestId}`
    this.diagnostic({ source: 'host.ipc', event: 'control.start', operationId, pid, developer: true, fields: { type, requestId } })
    let finished = false
    return error => {
      if (finished) return
      finished = true
      this.diagnostic({ source: 'host.ipc', event: error === undefined ? 'control.complete' : 'control.failed', operationId, pid,
        developer: error === undefined, level: error === undefined ? 'info' : 'error', error, fields: { type, requestId, durationMs: Date.now() - started } })
    }
  }

  async setLogging(value: { developerLogging: boolean; logLevel: string }): Promise<void> {
    const child = this.child
    if (!child?.connected || this.stopping || this.failureReported) throw new Error('Next Host is unavailable')
    const requestId = this.nextControlId++
    const end = this.controlOperation('logging-config', requestId)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        this.loggingRequests.set(requestId, { resolve, reject })
        timer = setTimeout(() => reject(this.controlTimeout('logging-config', 10_000, 'Host logging configuration timed out')), 10_000)
        child.send({ type: 'logging-config', requestId, ...value }, error => { if (error) reject(error) })
      }).catch(error => { end(error); throw error })
    } finally { end(); clearTimeout(timer); this.loggingRequests.delete(requestId) }
  }

  /** Acknowledge the live request gate before publishing browser access as enabled. */
  async setBrowserAccess(enabled: boolean): Promise<void> {
    const child = this.child
    if (!child?.connected || this.stopping || this.failureReported) throw new Error('Next Host is unavailable')
    const requestId = this.nextControlId++
    const end = this.controlOperation('browser-access', requestId)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        this.accessRequests.set(requestId, { resolve, reject })
        timer = setTimeout(() => reject(this.controlTimeout('browser-access', 5_000, 'Browser access change timed out')), 5_000)
        child.send({ type: 'browser-access', requestId, enabled }, error => { if (error) reject(error) })
      }).catch(error => { end(error); throw error })
    } finally { end(); clearTimeout(timer); this.accessRequests.delete(requestId) }
  }

  /** Tell the Host's Anywhere account that the user closed the built-in sign-in window. */
  anywhereLoginClosed(): void {
    const child = this.child
    if (child?.connected && !this.stopping && !this.failureReported) child.send({ type: 'anywhere-login-closed' }, () => {})
  }

  /** Tell the Host's Anywhere account that Tokens Anywhere's link opened DSH. */
  anywhereLoginRequested(): void {
    const child = this.child
    if (child?.connected && !this.stopping && !this.failureReported) child.send({ type: 'anywhere-login-requested' }, () => {})
  }

  /**
   * Re-read the Web boot table from the running application.
   * @returns The injection rows the Web server publishes right now. dsh 0.1.7 addresses the boot
   * graph by bundle revision, and registering a plugin republishes it, so a document that reloads
   * has to boot from the current table rather than the one captured at startup.
   */
  async collectInjections(): Promise<readonly unknown[]> {
    const child = this.child
    if (!child?.connected || this.stopping || this.failureReported) throw new Error('Next Host is unavailable')
    const requestId = this.nextControlId++
    const end = this.controlOperation('injections', requestId)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise<readonly unknown[]>((resolve, reject) => {
        this.injectionRequests.set(requestId, { resolve, reject })
        timer = setTimeout(() => { reject(this.controlTimeout('injections', 10_000, 'Web boot injection collection timed out')) }, 10_000)
        child.send({ type: 'injections', requestId }, error => { if (error !== null) reject(error) })
      }).catch(error => { end(error); throw error })
    } finally { end(); clearTimeout(timer); this.injectionRequests.delete(requestId) }
  }

  /**
   * Ask a starting Host which Loader entries still hold its startup.
   * @returns Those entries, the longest-waiting first; rejects when the Host cannot say within three seconds.
   */
  async startupEntries(): Promise<readonly DesktopStartupEntry[]> {
    const child = this.child
    if (!child?.connected || this.stopping || this.failureReported) throw new Error('Next Host is unavailable')
    const requestId = this.nextControlId++
    const end = this.controlOperation('startup-entries', requestId)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise<readonly DesktopStartupEntry[]>((resolve, reject) => {
        this.startupQueries.set(requestId, { resolve, reject })
        timer = setTimeout(() => { reject(this.controlTimeout('startup-entries', 3_000, 'Startup entry query timed out')) }, 3_000)
        child.send({ type: 'startup-entries', requestId }, error => { if (error !== null) reject(error) })
      }).catch(error => { end(error); throw error })
    } finally { end(); clearTimeout(timer); this.startupQueries.delete(requestId) }
  }

  /**
   * Inspect active work or lock request admission for update handoff.
   * @param action - Read-only inspection, admission lock, or recovery unlock.
   * @returns Whether live tasks would be affected. Locking drains admitted API requests before inspecting tasks;
   * an unanswered drain fails at the control-request deadline without authorizing installation.
   */
  async updateTasks(action: 'inspect' | 'lock' | 'unlock'): Promise<boolean> {
    const child = this.child
    if (child === undefined || !child.connected || this.failureReported || this.stopping) {
      throw new Error('desktop update: Host is unavailable')
    }
    const requestId = this.nextControlId++
    const end = this.controlOperation('update-tasks', requestId)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise<boolean>((resolve, reject) => {
        this.taskQueries.set(requestId, { resolve, reject })
        timer = setTimeout(() => { reject(this.controlTimeout('update-tasks', 10_000, 'desktop update: task inspection timed out')) }, 10_000)
        child.send({ type: 'update-tasks', requestId, action }, (error) => { if (error !== null) reject(error) })
      }).catch(error => { end(error); throw error })
    } finally { end();
      clearTimeout(timer)
      this.taskQueries.delete(requestId)
    }
  }

  /**
   * Reconcile profile patches and changed plugin modules on disk through the Host's official HMR service.
   * @param timeoutMs - Maximum milliseconds to wait for reconciliation before failing.
   * @returns Whether HMR ran, any inactive-entry warnings, and whether pending modules require a full restart.
   */
  async hotReload(timeoutMs = HOT_RELOAD_DEADLINE_MS): Promise<DesktopHotReloadResult> {
    const child = this.child
    if (child === undefined || !child.connected || this.failureReported || this.stopping) {
      throw new Error('Next Host is unavailable')
    }
    const requestId = this.nextControlId++
    const end = this.controlOperation('hot-reload', requestId)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise<DesktopHotReloadResult>((resolve, reject) => {
        this.hotReloadRequests.set(requestId, { resolve, reject })
        timer = setTimeout(() => { reject(this.controlTimeout('hot-reload', timeoutMs, 'Host hot reload timed out')) }, timeoutMs)
        child.send({ type: 'hot-reload', requestId }, (error) => { if (error !== null) reject(error) })
      }).catch(error => { end(error); throw error })
    } finally { end(); clearTimeout(timer); this.hotReloadRequests.delete(requestId) }
  }

  /**
   * Ask the Host what quitting now would interrupt.
   * @returns Active tasks and armed scheduled reminders; rejects when the Host is unavailable or misses
   * {@link QUIT_INSPECTION_DEADLINE_MS}, and the shell then asks before quitting.
   */
  async inspectQuit(): Promise<DesktopQuitInspection> {
    const child = this.child
    if (child === undefined || !child.connected || this.failureReported || this.stopping) {
      throw new Error('desktop quit: Host is unavailable')
    }
    const requestId = this.nextControlId++
    const end = this.controlOperation('quit-inspection', requestId)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await new Promise<DesktopQuitInspection>((resolve, reject) => {
        this.quitQueries.set(requestId, { resolve, reject })
        timer = setTimeout(() => { reject(this.controlTimeout('quit-inspection', QUIT_INSPECTION_DEADLINE_MS, 'desktop quit: inspection timed out')) }, QUIT_INSPECTION_DEADLINE_MS)
        child.send({ type: 'quit-inspection', requestId }, (error) => { if (error !== null) reject(error) })
      }).catch(error => { end(error); throw error })
    } finally { end(); clearTimeout(timer); this.quitQueries.delete(requestId) }
  }

  /**
   * Request teardown and await child exit, escalating termination when needed.
   * @param requireGraceful - Reject update handoff after forced termination or unsuccessful child exit.
   * @returns Completion of owned process teardown. DesktopHostUncleanExitError confirms exit but refuses installation;
   * other failures do not confirm exit.
   */
  async stop(requireGraceful = false): Promise<void> {
    const child = this.child
    if (child === undefined) return
    this.stopping = true
    this.diagnostic({ source: 'host.process', event: 'shutdown.request', pid: child.pid })
    this.onPlatformSession?.(null)
    if (child.connected) child.send({ type: 'shutdown' }, (error) => { if (error !== null) this.fail(error) })
    const exited = this.exitPromise ?? Promise.resolve()
    const graceful = await exitsWithin(exited, requireGraceful ? 10_000 : 3_000)
    const signalTimeoutMs = requireGraceful ? 5_000 : 750
    if (!graceful) { this.diagnostic({ source: 'host.process', event: 'shutdown.escalate', level: 'warn', pid: child.pid, fields: { signal: 'SIGTERM' } }); child.kill('SIGTERM') }
    if (!await exitsWithin(exited, signalTimeoutMs)) {
      this.diagnostic({ source: 'host.process', event: 'shutdown.escalate', level: 'warn', pid: child.pid, fields: { signal: 'SIGKILL' } })
      child.kill('SIGKILL')
      if (!await exitsWithin(exited, signalTimeoutMs)) {
        throw new Error('dsh desktop host did not exit after SIGKILL')
      }
    }
    this.child = undefined
    if (requireGraceful && (!graceful || child.exitCode !== 0 || !this.shutdownCompleted)) {
      // This diagnostic reaches expandable UI; arbitrary plugin stderr can contain credentials.
      throw new DesktopHostUncleanExitError(`desktop update: Host did not complete graceful task teardown (exit ${String(child.exitCode)}, signal ${String(child.signalCode)}, shutdown acknowledged ${String(this.shutdownCompleted)}, graceful deadline exceeded ${String(!graceful)})`)
    }
  }

  private fail(error: Error): void {
    this.onPlatformSession?.(null)
    this.readyReject(error)
    for (const query of this.taskQueries.values()) query.reject(error)
    this.taskQueries.clear()
    for (const request of this.accessRequests.values()) request.reject(error)
    this.accessRequests.clear()
    for (const request of this.loggingRequests.values()) request.reject(error)
    this.loggingRequests.clear()
    for (const request of this.injectionRequests.values()) request.reject(error)
    this.injectionRequests.clear()
    for (const query of this.startupQueries.values()) query.reject(error)
    this.startupQueries.clear()
    for (const query of this.quitQueries.values()) query.reject(error)
    this.quitQueries.clear()
    for (const request of this.hotReloadRequests.values()) request.reject(error)
    this.hotReloadRequests.clear()
    this.dragResources?.fail(error)
    if (!this.failureReported && !this.stopping) {
      this.failureReported = true
      try { this.onFailure?.(error) } catch (listenerError) {
        console.error('desktop host failure listener failed', listenerError)
      }
    }
  }
}

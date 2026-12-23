/** Electron single-instance ownership and non-GUI invocation handling before any Desktop profile lifecycle begins. */
import { writeSync } from 'node:fs'
import { isDesktopBackgroundNodeRequest, isDesktopInstallerQuitRequest } from '../../dsh-plugin-desktop/src/desktop-installer-quit.ts'
import { dshCommandArguments } from './dsh-command.ts'
import { BACKGROUND_ARGUMENT } from './relaunch.ts'

/**
 * Non-GUI launch requests that must never boot the Desktop UI or focus an existing window.
 * - `version` / `help`: explicit CLI probe queries (e.g. Agents Anywhere `probeVersion()` calling `--version`).
 * - `background-node`: an Electron executable accidentally re-entered as GUI when a Node-mode child lost `ELECTRON_RUN_AS_NODE`.
 */
export type DesktopNonGuiRequest = 'version' | 'help' | 'background-node'

const VERSION_ARGUMENTS = new Set(['--version', '-v', '-V'])
const HELP_ARGUMENTS = new Set(['--help', '-h'])

/** Return user arguments after the executable (and after the app or script entry when unpackaged). */
function userArguments(argv: readonly string[], packaged: boolean): string[] {
  const rest = argv.slice(1)
  if (packaged) return rest
  const entryIndex = rest.findIndex(argument => !argument.startsWith('-'))
  return entryIndex < 0 ? [] : rest.slice(entryIndex + 1)
}

/** Options controlling how {@link desktopNonGuiRequest} interprets runtime entry arguments. */
export interface DesktopNonGuiRequestOptions {
  /** Whether this process is a packaged Desktop binary (`app.isPackaged`). Unpackaged runs skip the leading script/app entry. */
  readonly packaged?: boolean
  /** Whether Electron started with `process.defaultApp === true` (used by Linux `<app> dsh …` parsing). */
  readonly defaultApp?: boolean
}

/**
 * Classify invocations that should exit immediately without acquiring the single-instance lock or focusing the window.
 * Linux `<app> dsh …` invocations (including `<app> dsh --version`) and Windows `--dsh-installer-quit` handoffs return
 * `undefined` so their dedicated paths continue unchanged.
 */
export function desktopNonGuiRequest(
  argv: readonly string[],
  platform: NodeJS.Platform = process.platform,
  options: DesktopNonGuiRequestOptions = {},
): DesktopNonGuiRequest | undefined {
  const packaged = options.packaged ?? (options.defaultApp !== true)
  const defaultApp = options.defaultApp ?? !packaged
  if (isDesktopInstallerQuitRequest(argv, platform)) return undefined
  if (dshCommandArguments(argv, platform, defaultApp) !== undefined) return undefined
  const args = userArguments(argv, packaged)
  const end = args.indexOf('--')
  const flags = end < 0 ? args : args.slice(0, end)
  // Explicit protocol links (e.g. `dsh://v1/tokens/login`) are always user-intended GUI activations.
  if (flags.some(argument => /^dsh:\/\//iu.test(argument))) return undefined
  // Check background Node re-entry before `--version`/`--help` so a script like
  // `DSH Desktop Beta.exe .../stdio.js --version` that lost ELECTRON_RUN_AS_NODE is never mistaken for a shell version query.
  if (isDesktopBackgroundNodeRequest(['', ...flags])) return 'background-node'
  if (flags.some(argument => VERSION_ARGUMENTS.has(argument))) return 'version'
  if (flags.some(argument => HELP_ARGUMENTS.has(argument))) return 'help'
  return undefined
}

/** Handle a non-GUI launch before elevation checks, data-directory setup, or single-instance IPC. */
export function handleDesktopNonGuiRequest(
  request: DesktopNonGuiRequest,
  options: {
    readonly productName: string
    readonly version: string
    readonly writeStdout?: (text: string) => void
    readonly writeStderr?: (text: string) => void
    readonly exit: (code: number) => void
  },
): void {
  const writeStdout = options.writeStdout ?? (text => { try { writeSync(1, text) } catch { /* Detached GUI subsystem may have no stdout handle. */ } })
  const writeStderr = options.writeStderr ?? (text => { try { writeSync(2, text) } catch { /* Detached GUI subsystem may have no stderr handle. */ } })
  if (request === 'version') {
    writeStdout(`${options.productName} ${options.version}\n`)
    options.exit(0)
    return
  }
  if (request === 'help') {
    writeStdout(
      `${options.productName} ${options.version}\n`
      + `Usage: ${options.productName} [--version | -v | -V] [--help | -h] [--next-background] [--next-safe-mode] [--next-recovery]\n`,
    )
    options.exit(0)
    return
  }
  writeStderr(`${options.productName}: refusing to launch desktop UI for a Node script invocation without ELECTRON_RUN_AS_NODE=1.\n`)
  options.exit(1)
}

/** Minimal Electron application operations needed for instance ownership. */
export interface DesktopSingleInstanceApplication {
  requestSingleInstanceLock(additionalData?: Record<string, unknown>): boolean
  quit(): void
  on(event: 'second-instance', listener: (event?: unknown, argv?: string[], workingDirectory?: string, additionalData?: unknown) => void): unknown
}

/** Invocation facts checked when claiming or handling single-instance ownership. */
export interface DesktopSingleInstanceInvocation {
  readonly platform: NodeJS.Platform
  readonly argv: readonly string[]
  readonly packaged?: boolean
  readonly defaultApp?: boolean
  readonly launch?: Record<string, unknown>
}

/**
 * Claim the process-lifetime Desktop lock and route later launches to the owner.
 * @param application - Electron application singleton.
 * @param focusOwner - focus or recreate the primary window after a later launch, given that launch's arguments and optional metadata.
 * @returns true only in the process that may access the Desktop profile.
 */
export function claimDesktopSingleInstance(
  application: DesktopSingleInstanceApplication,
  focusOwner: (argv: readonly string[], additionalData?: unknown) => void,
  invocation: DesktopSingleInstanceInvocation = { platform: process.platform, argv: process.argv, packaged: process.defaultApp !== true, defaultApp: process.defaultApp === true },
): boolean {
  const requestOptions: DesktopNonGuiRequestOptions = {
    ...(invocation.packaged === undefined ? {} : { packaged: invocation.packaged }),
    ...(invocation.defaultApp === undefined ? {} : { defaultApp: invocation.defaultApp }),
  }
  // Never claim the single-instance lock or notify a running owner for a non-GUI probe or background Node re-entry.
  if (desktopNonGuiRequest(invocation.argv, invocation.platform, requestOptions) !== undefined) {
    application.quit()
    return false
  }
  const acquired = invocation.launch === undefined
    ? application.requestSingleInstanceLock()
    : application.requestSingleInstanceLock(invocation.launch)
  if (!acquired) {
    application.quit()
    return false
  }
  if (isDesktopInstallerQuitRequest(invocation.argv, invocation.platform)) { application.quit(); return false }
  application.on('second-instance', (_event, argv = [], _workingDirectory, additionalData) => {
    if (isDesktopInstallerQuitRequest(argv, invocation.platform)) application.quit()
    // A background launcher (`--next-background`), version/help probe (`--version`), or re-entered Node command
    // leaves an existing instance's windows alone (#1914).
    else if (!argv.includes(BACKGROUND_ARGUMENT) && desktopNonGuiRequest(argv, invocation.platform, requestOptions) === undefined) {
      if (additionalData === undefined) focusOwner(argv)
      else focusOwner(argv, additionalData)
    }
  })
  return true
}

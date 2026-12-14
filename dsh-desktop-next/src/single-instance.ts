/** Electron single-instance ownership before any Desktop profile lifecycle begins. */
import { isDesktopInstallerQuitRequest } from '../../dsh-plugin-desktop/src/desktop-installer-quit.ts'
import { BACKGROUND_ARGUMENT } from './relaunch.ts'

/** A version probe, such as the Agents Anywhere connector's, is not a request to open the app. */
const VERSION_ARGUMENT = '--version'

/** Minimal Electron application operations needed for instance ownership. */
export interface DesktopSingleInstanceApplication {
  requestSingleInstanceLock(): boolean
  quit(): void
  on(event: 'second-instance', listener: (event?: unknown, argv?: string[]) => void): unknown
}

/**
 * Claim the process-lifetime Desktop lock and route later launches to the owner.
 * @param application - Electron application singleton.
 * @param focusOwner - focus or recreate the primary window after a later launch, given that launch's arguments.
 * @returns true only in the process that may access the Desktop profile.
 */
export function claimDesktopSingleInstance(
  application: DesktopSingleInstanceApplication,
  focusOwner: (argv: readonly string[]) => void,
  invocation = { platform: process.platform, argv: process.argv },
): boolean {
  if (!application.requestSingleInstanceLock()) {
    application.quit()
    return false
  }
  if (isDesktopInstallerQuitRequest(invocation.argv, invocation.platform)) { application.quit(); return false }
  application.on('second-instance', (_event, argv = []) => {
    if (isDesktopInstallerQuitRequest(argv, invocation.platform)) application.quit()
    // A launcher that only needs DSH running (the ACP bridge's, for an editor) leaves the windows alone,
    // and so does a tool that only asks the executable for its version (#1914).
    else if (!argv.includes(BACKGROUND_ARGUMENT) && !argv.includes(VERSION_ARGUMENT)) focusOwner(argv)
  })
  return true
}

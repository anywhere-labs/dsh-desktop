/**
 * Keeps macOS from App-Napping the application while the DSH Host is live.
 *
 * Locking the screen lets macOS suspend GUI applications it considers idle.
 * That suspension reaches Electron's `utilityProcess` children too — and the
 * DSH Host child is where agent tasks and their SSE streams actually run,
 * which is why CLI/TUI agents survive a lock screen while Desktop agents
 * stalled. `powerSaveBlocker('prevent-app-suspension')` answers exactly that
 * signal, so no `NSAppSleepDisabled` switch or Info.plist change is needed.
 */

import { powerSaveBlocker } from 'electron'

/** Lifecycle of one prevent-app-suspension blocker. */
export interface AppSuspensionGuard {
  /** True between start() and stop(). */
  readonly active: boolean
  /** Idempotently acquire the blocker; repeated starts do not stack blockers. */
  start(): void
  /** Idempotently release the blocker; safe to call again after release or exit. */
  stop(): void
}

/** The slice of Electron's powerSaveBlocker the guard needs; tests inject a fake. */
export type PowerSaveBlockerLike = Pick<typeof powerSaveBlocker, 'start' | 'stop'>

export function createAppSuspensionGuard(blocker: PowerSaveBlockerLike = powerSaveBlocker): AppSuspensionGuard {
  let id: number | undefined
  return {
    get active(): boolean { return id !== undefined },
    start(): void {
      if (id !== undefined) return
      id = blocker.start('prevent-app-suspension')
    },
    stop(): void {
      if (id === undefined) return
      blocker.stop(id)
      id = undefined
    },
  }
}

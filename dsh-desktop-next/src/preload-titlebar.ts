/** Marks the opt-in Linux in-app title bar and publishes its geometry to the shared Web UI. */
import { WINDOWS_TITLEBAR_HEIGHT } from './windows-layout.ts'

/** Renderer argument of a primary Linux window whose native title bar is hidden. */
export const LINUX_TITLEBAR_ARGUMENT = '--dsh-linux-titlebar'

/**
 * Marks a primary Linux window that uses the window-controls overlay. The shared Web UI scopes its
 * drag rows and caption clearance to this marker, so a native Linux window is not affected.
 */
export function syncLinuxTitlebar(): void {
  if (process.platform !== 'linux' || !process.argv.includes(LINUX_TITLEBAR_ARGUMENT)) return
  const mark = (): void => {
    const root = document.documentElement as HTMLElement | null
    if (root === null) return
    root.dataset.linuxTitlebar = ''
    root.style.setProperty('--dsh-linux-titlebar-height', `${WINDOWS_TITLEBAR_HEIGHT}px`)
  }
  // The root can be absent before the HTML parser creates it.
  if ((document.documentElement as HTMLElement | null) === null) window.addEventListener('DOMContentLoaded', mark, { once: true })
  else mark()
}

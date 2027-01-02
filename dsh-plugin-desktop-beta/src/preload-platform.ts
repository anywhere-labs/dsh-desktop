/** Marks the document root with the host platform so shared Web UI CSS can scope desktop-only rules. */

import { ipcRenderer } from 'electron'
import { IPC } from './ipc.ts'

/**
 * Sets `data-platform` (e.g. `darwin`) on `<html>`, deferring to DOMContentLoaded
 * when the preload runs before the document root exists.
 */
export function markDocumentPlatform(): void {
  const mark = (): void => { document.documentElement.dataset.platform = process.platform }
  // lib.dom types documentElement non-null, but a preload runs before the
  // document root exists.
  const root = document.documentElement as HTMLElement | null
  if (root === null) window.addEventListener('DOMContentLoaded', mark)
  else mark()
}

/**
 * Mirrors the window's macOS, Windows, and Linux fullscreen state onto `<html data-fullscreen>`, as the official
 * Desktop does, so the official layout drops the clearance for the hidden window controls. The main
 * process sends the state on every transition and after each load.
 */
export function syncWindowFullscreen(): void {
  // The main process sends this IPC on macOS, Windows, and Linux; other platforms need no listener.
  if (process.platform !== 'darwin' && process.platform !== 'win32' && process.platform !== 'linux') return
  ipcRenderer.on(IPC.windowFullscreen, (_event, fullscreen: unknown) => {
    const root = document.documentElement as HTMLElement | null
    if (root === null) return
    if (fullscreen === true) root.dataset.fullscreen = 'true'
    else delete root.dataset.fullscreen
  })
}

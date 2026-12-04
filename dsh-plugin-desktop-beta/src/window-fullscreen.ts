/** Fullscreen state and macOS fullscreen-exit hiding for Desktop windows. */
import type { BrowserWindow } from 'electron'
import { IPC } from './ipc.ts'

export interface FullscreenHideWindow {
  isDestroyed(): boolean
  isFullScreen(): boolean
  setFullScreen(flag: boolean): void
  hide(): void
  once(event: 'leave-full-screen', listener: () => void): unknown
  once(event: 'closed', listener: () => void): unknown
  off(event: 'leave-full-screen', listener: () => void): unknown
  off(event: 'closed', listener: () => void): unknown
}

interface PendingFullscreenHide {
  shouldHide: boolean
}

/**
 * Coordinates hiding windows that may be in macOS native fullscreen.
 *
 * Hiding a macOS fullscreen `BrowserWindow` directly leaves behind an empty black Space, so
 * fullscreen windows exit fullscreen first and hide once `leave-full-screen` completes. Repeated
 * hide requests join the in-flight transition; showing the window mid-transition cancels the
 * pending hide so the window stays open in windowed mode.
 */
export class WindowHideController {
  private readonly pending = new WeakMap<FullscreenHideWindow, PendingFullscreenHide>()

  constructor(private readonly platform?: NodeJS.Platform) {}

  hide(window: FullscreenHideWindow): void {
    if (window.isDestroyed()) return
    if ((this.platform ?? process.platform) !== 'darwin') {
      window.hide()
      return
    }
    const existing = this.pending.get(window)
    if (existing !== undefined) {
      existing.shouldHide = true
      return
    }
    if (!window.isFullScreen()) {
      window.hide()
      return
    }
    const state: PendingFullscreenHide = { shouldHide: true }
    const cleanup = (): void => {
      if (this.pending.get(window) === state) this.pending.delete(window)
      window.off('leave-full-screen', finish)
      window.off('closed', cleanup)
    }
    const finish = (): void => {
      const shouldHide = state.shouldHide
      cleanup()
      if (shouldHide && !window.isDestroyed()) window.hide()
    }
    this.pending.set(window, state)
    window.once('leave-full-screen', finish)
    window.once('closed', cleanup)
    try {
      window.setFullScreen(false)
    } catch (error) {
      cleanup()
      throw error
    }
  }

  cancel(window: FullscreenHideWindow): void {
    const existing = this.pending.get(window)
    if (existing !== undefined) existing.shouldHide = false
  }
}

/**
 * Send a window's fullscreen state to its document on every transition and after each load, as the official
 * Desktop does. Fullscreen hides the macOS traffic lights and the Windows caption buttons, so the official layout
 * drops their clearance while `<html data-fullscreen>` is set. Linux draws no window controls over the page.
 * @param window - Window whose preload mirrors the state.
 * @param platform - Platform the window runs on.
 */
export function syncWindowFullscreenState(
  window: Pick<BrowserWindow, 'isDestroyed' | 'isFullScreen' | 'on' | 'webContents'>,
  platform: NodeJS.Platform,
): void {
  if (platform !== 'darwin' && platform !== 'win32') return
  const send = (): void => {
    if (!window.isDestroyed()) window.webContents.send(IPC.windowFullscreen, window.isFullScreen())
  }
  window.on('enter-full-screen', send)
  window.on('leave-full-screen', send)
  // Reloads and navigations register the preload listener again; resend the state so a fullscreen reload
  // does not fall back to the windowed layout.
  window.webContents.on('did-finish-load', send)
}

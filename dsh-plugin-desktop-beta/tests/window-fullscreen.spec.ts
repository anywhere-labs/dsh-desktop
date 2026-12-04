import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { IPC } from '../src/ipc.ts'
import { syncWindowFullscreenState, WindowHideController } from '../src/window-fullscreen.ts'

function fakeWindow() {
  return Object.assign(new EventEmitter(), {
    fullscreen: false,
    destroyed: false,
    visible: true,
    isDestroyed() { return this.destroyed },
    isFullScreen() { return this.fullscreen },
    setFullScreen: vi.fn(function (this: { fullscreen: boolean }, flag: boolean) { this.fullscreen = flag }),
    hide: vi.fn(function (this: { visible: boolean }) { this.visible = false }),
    webContents: Object.assign(new EventEmitter(), { send: vi.fn() }),
  })
}

it.each(['darwin', 'win32'] as const)('sends the %s fullscreen state on every transition and after each load', (platform) => {
  const window = fakeWindow()
  syncWindowFullscreenState(window as never, platform)

  window.fullscreen = true
  window.emit('enter-full-screen')
  window.fullscreen = false
  window.emit('leave-full-screen')
  // A reload in fullscreen gets the state again, because the new document starts windowed.
  window.fullscreen = true
  window.webContents.emit('did-finish-load')
  expect(window.webContents.send.mock.calls).toEqual([
    [IPC.windowFullscreen, true],
    [IPC.windowFullscreen, false],
    [IPC.windowFullscreen, true],
  ])

  window.destroyed = true
  window.emit('leave-full-screen')
  expect(window.webContents.send).toHaveBeenCalledTimes(3)
})

it('sends nothing on Linux, where no window control covers the page', () => {
  const window = fakeWindow()
  syncWindowFullscreenState(window as never, 'linux')
  window.fullscreen = true
  window.emit('enter-full-screen')
  window.webContents.emit('did-finish-load')
  expect(window.webContents.send).not.toHaveBeenCalled()
})

it('leaves macOS fullscreen before hiding, deduplicates repeated hides, and cleans up listeners', () => {
  const window = fakeWindow()
  const controller = new WindowHideController('darwin')
  window.fullscreen = true

  controller.hide(window)
  controller.hide(window)
  expect(window.setFullScreen.mock.calls).toEqual([[false]])
  expect(window.hide).not.toHaveBeenCalled()
  expect(window.listenerCount('leave-full-screen')).toBe(1)
  expect(window.listenerCount('closed')).toBe(1)

  window.emit('leave-full-screen')
  expect(window.hide).toHaveBeenCalledOnce()
  expect(window.visible).toBe(false)
  expect(window.listenerCount('leave-full-screen')).toBe(0)
  expect(window.listenerCount('closed')).toBe(0)
  expect(window.setFullScreen.mock.calls).toEqual([[false]])
})

it('cancels a pending macOS fullscreen hide when shown mid-transition, and re-arms if hidden again before exit finishes', () => {
  const window = fakeWindow()
  const controller = new WindowHideController('darwin')
  window.fullscreen = true

  controller.hide(window)
  controller.cancel(window)
  window.emit('leave-full-screen')
  expect(window.hide).not.toHaveBeenCalled()
  expect(window.visible).toBe(true)
  expect(window.listenerCount('leave-full-screen')).toBe(0)
  expect(window.listenerCount('closed')).toBe(0)

  // Re-entering fullscreen, cancelling mid-transition, then hiding again joins the in-flight exit
  // instead of hiding prematurely while macOS is still animating out of the fullscreen Space.
  window.fullscreen = true
  controller.hide(window)
  controller.cancel(window)
  controller.hide(window)
  expect(window.setFullScreen.mock.calls).toEqual([[false], [false]])
  expect(window.hide).not.toHaveBeenCalled()
  window.emit('leave-full-screen')
  expect(window.hide).toHaveBeenCalledOnce()
  expect(window.listenerCount('leave-full-screen')).toBe(0)
  expect(window.listenerCount('closed')).toBe(0)
})

it('cleans up pending macOS fullscreen listeners on closed, synchronous exit, and setFullScreen errors', () => {
  const closedWindow = fakeWindow()
  const controller = new WindowHideController('darwin')
  closedWindow.fullscreen = true
  controller.hide(closedWindow)
  closedWindow.destroyed = true
  closedWindow.emit('closed')
  expect(closedWindow.listenerCount('leave-full-screen')).toBe(0)
  expect(closedWindow.listenerCount('closed')).toBe(0)
  closedWindow.emit('leave-full-screen')
  expect(closedWindow.hide).not.toHaveBeenCalled()

  const syncWindow = fakeWindow()
  syncWindow.fullscreen = true
  syncWindow.setFullScreen.mockImplementation((flag: boolean) => {
    syncWindow.fullscreen = flag
    if (!flag) syncWindow.emit('leave-full-screen')
  })
  controller.hide(syncWindow)
  expect(syncWindow.hide).toHaveBeenCalledOnce()
  expect(syncWindow.listenerCount('leave-full-screen')).toBe(0)
  expect(syncWindow.listenerCount('closed')).toBe(0)

  const throwingWindow = fakeWindow()
  throwingWindow.fullscreen = true
  throwingWindow.setFullScreen.mockImplementation(() => { throw new Error('native failure') })
  expect(() => controller.hide(throwingWindow)).toThrow('native failure')
  expect(throwingWindow.listenerCount('leave-full-screen')).toBe(0)
  expect(throwingWindow.listenerCount('closed')).toBe(0)
})

it('hides immediately for non-fullscreen macOS windows, non-macOS platforms, and ignores destroyed windows', () => {
  const macWindowed = fakeWindow()
  new WindowHideController('darwin').hide(macWindowed)
  expect(macWindowed.setFullScreen).not.toHaveBeenCalled()
  expect(macWindowed.hide).toHaveBeenCalledOnce()

  for (const platform of ['win32', 'linux'] as const) {
    const window = fakeWindow()
    window.fullscreen = true
    new WindowHideController(platform).hide(window)
    expect(window.setFullScreen).not.toHaveBeenCalled()
    expect(window.hide).toHaveBeenCalledOnce()
  }

  const destroyed = fakeWindow()
  destroyed.destroyed = true
  destroyed.fullscreen = true
  new WindowHideController('darwin').hide(destroyed)
  expect(destroyed.setFullScreen).not.toHaveBeenCalled()
  expect(destroyed.hide).not.toHaveBeenCalled()
})

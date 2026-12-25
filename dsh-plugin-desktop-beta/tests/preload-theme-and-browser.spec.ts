/** Theme forwarding and lease-scoped browser link callbacks in preload. */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ipc = vi.hoisted(() => ({
  send: vi.fn<(channel: string, value: string) => void>(),
  invoke: vi.fn<(channel: string, ...args: unknown[]) => unknown>(),
  on: vi.fn<(channel: string, listener: (...args: unknown[]) => void) => void>(),
}))
vi.mock('electron', () => ({ ipcRenderer: ipc }))

import { IPC } from '../src/ipc.ts'
import { syncNativeTheme } from '../src/preload-theme.ts'
import { createDesktopBrowserBridge } from '../src/preload-browser.ts'

beforeEach(() => { vi.resetAllMocks() })

describe('syncNativeTheme', () => {
  it('sends the initial theme source once and forwards later changes only', () => {
    let value: string | null = 'dark'
    const root = { getAttribute: vi.fn(() => value) }
    const callbacks: (() => void)[] = []
    class MutationObserverStub {
      constructor(callback: () => void) { callbacks.push(callback) }
      observe(): void {}
    }
    vi.stubGlobal('document', { readyState: 'complete', documentElement: root })
    vi.stubGlobal('MutationObserver', MutationObserverStub)
    syncNativeTheme()
    expect(ipc.send).toHaveBeenCalledExactlyOnceWith(IPC.nativeThemeSet, 'dark')
    value = 'light'
    callbacks[0]!()
    expect(ipc.send).toHaveBeenCalledTimes(2)
    expect(ipc.send).toHaveBeenLastCalledWith(IPC.nativeThemeSet, 'light')
    callbacks[0]!()
    expect(ipc.send).toHaveBeenCalledTimes(2)
  })

  it('waits for DOMContentLoaded while the document is loading', () => {
    const addEventListener = vi.fn()
    vi.stubGlobal('document', { readyState: 'loading', documentElement: { getAttribute: vi.fn(() => 'system') } })
    vi.stubGlobal('window', { addEventListener })
    vi.stubGlobal('MutationObserver', vi.fn())
    syncNativeTheme()
    expect(addEventListener).toHaveBeenCalledWith('DOMContentLoaded', expect.any(Function), { once: true })
    expect(ipc.send).not.toHaveBeenCalled()
  })
})

describe('createDesktopBrowserBridge', () => {
  function fixture() {
    const bridge = createDesktopBrowserBridge()
    const receive = ipc.on.mock.calls[0]![1]!
    return { bridge, receive }
  }

  it('routes open requests only to listeners of the named lease', () => {
    const { bridge, receive } = fixture()
    const first = vi.fn()
    const second = vi.fn()
    const dispose = bridge.onOpenRequested('lease-a' as never, first)
    bridge.onOpenRequested('lease-b' as never, second)
    receive({}, { lease: 'lease-a', url: 'https://example.com' })
    expect(first).toHaveBeenCalledWith('https://example.com')
    expect(second).not.toHaveBeenCalled()
    dispose()
    receive({}, { lease: 'lease-a', url: 'https://example.org' })
    expect(first).toHaveBeenCalledTimes(1)
  })

  it('ignores malformed open requests and isolates listener failures', () => {
    const { bridge, receive } = fixture()
    const failing = vi.fn(() => { throw new Error('handler failed') })
    const working = vi.fn()
    bridge.onOpenRequested('lease-a' as never, failing)
    bridge.onOpenRequested('lease-a' as never, working)
    for (const request of [null, {}, { lease: 1, url: 'https://x.test' }, { lease: 'lease-a', url: 2 }, { lease: 'other', url: 'https://x.test' }]) {
      receive({}, request)
    }
    receive({}, { lease: 'lease-a', url: 'https://ok.test' })
    expect(working).toHaveBeenCalledOnce()
    expect(working).toHaveBeenCalledWith('https://ok.test')
  })

  it('keeps the acquire and release channels opaque', async () => {
    const { bridge } = fixture()
    ipc.invoke.mockImplementation((channel, ...args) => Promise.resolve(channel === IPC.browserAcquire ? args[0] : undefined))
    await expect(bridge.acquire('workspace' as never)).resolves.toBe('workspace')
    await expect(bridge.release('lease' as never)).resolves.toBeUndefined()
    expect(ipc.invoke).toHaveBeenCalledWith(IPC.browserAcquire, 'workspace')
    expect(ipc.invoke).toHaveBeenCalledWith(IPC.browserRelease, 'lease')
  })
})

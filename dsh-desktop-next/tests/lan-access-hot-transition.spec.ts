import { describe, expect, it, vi } from 'vitest'
import {
  desktopBrowserUrlsShouldRender,
  isAbortError,
  persistDesktopBrowserAccessHot,
  persistDesktopNetworkExposureHot,
  readDesktopSettingsUntilLanSettled,
  resolveDesktopLanConfirmation,
} from '../src/client/desktop-settings/lan-access.ts'

type SettingsView = Parameters<Parameters<typeof readDesktopSettingsUntilLanSettled>[1]>[0]
type Exposure = Parameters<typeof persistDesktopBrowserAccessHot>[2]

interface FakeView extends SettingsView {
  readonly web: SettingsView['web'] & { readonly networkExposure: Exposure }
}

function view(
  lanState: SettingsView['web']['lanState'],
  networkExposure: Exposure = 'loopback',
): FakeView {
  return { web: { lanState, networkExposure } } as unknown as FakeView
}

function platformError(name: string): Error {
  const error = new Error(name)
  error.name = name
  return error
}

describe('readDesktopSettingsUntilLanSettled', () => {
  it('publishes one read and returns immediately when LAN is not starting', async () => {
    const settings = view('ready', 'lan')
    const read = vi.fn(async () => settings)
    const publish = vi.fn()
    const wait = vi.fn(async () => {})

    const result = await readDesktopSettingsUntilLanSettled({ read }, publish, new AbortController().signal, wait)

    expect(result).toBe(settings)
    expect(read).toHaveBeenCalledTimes(1)
    expect(publish).toHaveBeenCalledWith(settings)
    expect(wait).not.toHaveBeenCalled()
  })

  it('keeps polling an in-flight hot LAN transition until it settles, publishing every read', async () => {
    const starting = view('starting')
    const settled = view('ready', 'lan')
    const read = vi.fn().mockResolvedValueOnce(starting).mockResolvedValueOnce(starting).mockResolvedValueOnce(settled)
    const publish = vi.fn()
    const wait = vi.fn(async () => {})

    const result = await readDesktopSettingsUntilLanSettled({ read }, publish, new AbortController().signal, wait)

    expect(result).toBe(settled)
    expect(read).toHaveBeenCalledTimes(3)
    expect(wait).toHaveBeenCalledTimes(2)
    expect(publish.mock.calls.map(call => call[0])).toEqual([starting, starting, settled])
  })

  it('returns the latest view after the bounded poll budget while LAN stays starting', async () => {
    let reads = 0
    const read = vi.fn(async () => {
      reads += 1
      return view('starting')
    })
    const publish = vi.fn()
    const wait = vi.fn(async () => {})

    const result = await readDesktopSettingsUntilLanSettled({ read }, publish, new AbortController().signal, wait)

    expect(reads).toBe(21)
    expect(wait).toHaveBeenCalledTimes(20)
    expect(result).toBe(publish.mock.calls.at(-1)?.[0])
  })

  it('rejects without publishing when aborted before a read settles', async () => {
    const controller = new AbortController()
    const read = vi.fn(async () => {
      controller.abort(platformError('AbortError'))
      return view('starting')
    })
    const publish = vi.fn()
    const wait = vi.fn(async () => {})

    await expect(readDesktopSettingsUntilLanSettled({ read }, publish, controller.signal, wait))
      .rejects.toThrow('AbortError')
    expect(publish).not.toHaveBeenCalled()
    expect(wait).not.toHaveBeenCalled()
  })

  it('propagates abort reasons raised while waiting between polls', async () => {
    const controller = new AbortController()
    const read = vi.fn(async () => view('starting'))
    const publish = vi.fn()
    const wait = vi.fn(async (signal: AbortSignal) => {
      controller.abort(signal.reason ?? platformError('AbortError'))
      throw signal.reason
    })

    await expect(readDesktopSettingsUntilLanSettled({ read }, publish, controller.signal, wait))
      .rejects.toThrow('AbortError')
    expect(read).toHaveBeenCalledTimes(1)
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it('rejects up front for an already-aborted signal', async () => {
    const controller = new AbortController()
    controller.abort(platformError('AbortError'))
    const read = vi.fn(async () => view('ready'))
    const publish = vi.fn()
    const wait = vi.fn(async () => {})

    await expect(readDesktopSettingsUntilLanSettled({ read }, publish, controller.signal, wait))
      .rejects.toThrow('AbortError')
    expect(read).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
  })
})

describe('isAbortError', () => {
  it('recognizes only Error instances named AbortError', () => {
    expect(isAbortError(platformError('AbortError'))).toBe(true)
    expect(isAbortError({ name: 'AbortError' })).toBe(false)
    expect(isAbortError(new Error('aborted'))).toBe(false)
    expect(isAbortError(undefined)).toBe(false)
  })
})

describe('persistDesktopBrowserAccessHot', () => {
  it('turns LAN exposure down to loopback before disabling browser access', async () => {
    const calls: Array<[string, unknown]> = []
    const set = vi.fn(async (key: string, value: unknown) => { calls.push([key, value]) })
    const refreshed = view('inactive', 'loopback')
    const refresh = vi.fn(async () => refreshed)

    const result = await persistDesktopBrowserAccessHot({ set }, false, 'lan', refresh)

    expect(calls).toEqual([['networkExposure', 'loopback'], ['openBrowser', false]])
    expect(result).toBe(refreshed)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('enables browser access without altering network exposure', async () => {
    const set = vi.fn(async () => {})
    const refresh = vi.fn(async () => view('ready', 'loopback'))

    await persistDesktopBrowserAccessHot({ set }, true, 'loopback', refresh)

    expect(set).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledWith('openBrowser', true)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('leaves non-LAN exposure alone when browser access is disabled', async () => {
    const set = vi.fn(async () => {})
    const refresh = vi.fn(async () => view('inactive', 'loopback'))

    await persistDesktopBrowserAccessHot({ set }, false, 'loopback', refresh)

    expect(set).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledWith('openBrowser', false)
  })
})

describe('network exposure helpers', () => {
  it('persists the selected exposure and refreshes the running edge', async () => {
    const set = vi.fn(async () => {})
    const refreshed = view('starting', 'lan')
    const refresh = vi.fn(async () => refreshed)

    const result = await persistDesktopNetworkExposureHot({ set }, 'lan', refresh)

    expect(set).toHaveBeenCalledWith('networkExposure', 'lan')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(result).toBe(refreshed)
  })

  it('gates browser URL rendering on explicit browser access only', () => {
    expect(desktopBrowserUrlsShouldRender(true, 'loopback')).toBe(true)
    expect(desktopBrowserUrlsShouldRender(true, 'lan')).toBe(true)
    expect(desktopBrowserUrlsShouldRender(false, 'loopback')).toBe(false)
    expect(desktopBrowserUrlsShouldRender(false, 'lan')).toBe(false)
  })

  it('always dismisses the confirmation prompt and enables LAN only when confirmed', () => {
    const order: string[] = []
    resolveDesktopLanConfirmation(true, () => order.push('dismiss'), () => order.push('enable'))
    expect(order).toEqual(['dismiss', 'enable'])

    order.length = 0
    resolveDesktopLanConfirmation(false, () => order.push('dismiss'), () => order.push('enable'))
    expect(order).toEqual(['dismiss'])
  })
})

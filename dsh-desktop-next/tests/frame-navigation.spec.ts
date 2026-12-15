import { describe, expect, it, vi } from 'vitest'
import { APP_URL, SHELL_URL } from '../src/ipc.ts'
import {
  installWindowNavigationGuards,
  isAllowedMainFrameNavigation,
  isAllowedSubFrameNavigation,
  type NavigationGuardWebContents,
} from '../src/frame-navigation.ts'

interface MockNavigationEvent {
  readonly url: string
  readonly isMainFrame: boolean
  readonly prevented: boolean
  preventDefault(): void
}

function createMockWebContents() {
  type Handler = (...args: never[]) => void
  const listeners = new Map<string, Handler[]>()
  let windowOpenHandler: ((details: { url: string }) => { action: 'deny' }) | undefined

  const webContents: NavigationGuardWebContents = {
    setWindowOpenHandler(handler) {
      windowOpenHandler = handler
    },
    on(event: string, listener: Handler) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return webContents
    },
  }

  const emit = (eventName: 'will-navigate' | 'will-frame-navigate' | 'will-redirect', url: string, isMainFrame: boolean): MockNavigationEvent => {
    let prevented = false
    const event: MockNavigationEvent = {
      url,
      isMainFrame,
      get prevented() { return prevented },
      preventDefault() { prevented = true },
    }
    for (const listener of listeners.get(eventName) ?? []) {
      ;(listener as (e: MockNavigationEvent) => void)(event)
    }
    return event
  }

  return {
    webContents,
    emit,
    openWindow(url: string) {
      if (!windowOpenHandler) throw new Error('windowOpenHandler not installed')
      return windowOpenHandler({ url })
    },
  }
}

describe('frame navigation policy', () => {
  it('allows same-origin app, blank, srcdoc, and blob sub-frame navigations in the primary window', () => {
    for (const url of [
      `${APP_URL}studio/`,
      `${APP_URL}plugins/panel?id=1`,
      'about:blank',
      'about:srcdoc',
      'blob:dsh-app://app/1234-5678',
    ]) {
      expect(isAllowedSubFrameNavigation(url, true), url).toBe(true)
    }
  })

  it('allows cross-origin loopback HTTP(S) sub-frame navigations in the primary window (#1908)', () => {
    for (const url of [
      'http://127.0.0.1:18788/__bili/?embed=1&lang=zh#/session/abc',
      'http://127.0.0.1/',
      'https://127.0.0.1:8443/panel',
      'http://localhost:3000/embed',
      'https://localhost:8443/embed',
      'http://LOCALHOST:18788/__bili/',
      'http://[::1]:18788/__bili/?embed=1',
      'https://[::1]:8443/panel',
    ]) {
      expect(isAllowedSubFrameNavigation(url, true), url).toBe(true)
    }
  })

  it('rejects external, LAN, wildcard, spoofing, credential-bearing, and non-HTTP(S) sub-frame URLs in the primary window', () => {
    for (const url of [
      'https://example.com/',
      'http://evil.example/panel',
      'http://127.0.0.1.evil.example/',
      'http://localhost.evil.example/',
      'http://evil.localhost/',
      'http://127.0.0.1@evil.example/',
      'http://user:pass@127.0.0.1:18788/__bili/',
      'http://user@localhost:18788/',
      'http://:pass@[::1]:18788/',
      'http://0.0.0.0:18788/',
      'http://[::]:18788/',
      'http://[::ffff:127.0.0.1]:18788/',
      'http://169.254.169.254/latest/meta-data/',
      'http://192.168.1.1/',
      'http://10.0.0.1/',
      'file:///C:/Windows/win.ini',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'ws://127.0.0.1:18788/',
      'ftp://127.0.0.1/',
      SHELL_URL,
      '',
      'not a valid url',
    ]) {
      expect(isAllowedSubFrameNavigation(url, true), url).toBe(false)
    }
  })

  it('keeps auxiliary shell windows strictly off loopback and app origins', () => {
    expect(isAllowedSubFrameNavigation(`${SHELL_URL}?locale=en#profiles`, false)).toBe(true)
    expect(isAllowedSubFrameNavigation('about:blank', false)).toBe(true)
    expect(isAllowedSubFrameNavigation('about:srcdoc', false)).toBe(true)
    expect(isAllowedSubFrameNavigation('blob:dsh-app://shell/1', false)).toBe(true)
    expect(isAllowedSubFrameNavigation('http://127.0.0.1:18788/__bili/', false)).toBe(false)
    expect(isAllowedSubFrameNavigation('http://localhost:3000/', false)).toBe(false)
    expect(isAllowedSubFrameNavigation('http://[::1]:18788/', false)).toBe(false)
    expect(isAllowedSubFrameNavigation(`${APP_URL}studio/`, false)).toBe(false)
  })

  it('keeps main-frame navigations restricted to the window origin even for loopback targets', () => {
    expect(isAllowedMainFrameNavigation(`${APP_URL}session/1`, true)).toBe(true)
    expect(isAllowedMainFrameNavigation('http://127.0.0.1:18788/__bili/', true)).toBe(false)
    expect(isAllowedMainFrameNavigation('http://localhost:3000/', true)).toBe(false)
    expect(isAllowedMainFrameNavigation(`${SHELL_URL}#onboarding`, false)).toBe(true)
    expect(isAllowedMainFrameNavigation('http://127.0.0.1:18788/__bili/', false)).toBe(false)
    expect(isAllowedMainFrameNavigation(`${APP_URL}`, false)).toBe(false)
  })
})

describe('installWindowNavigationGuards', () => {
  it('allows loopback sub-frame initial navigations and loopback sub-frame redirects in the primary window while blocking external targets', () => {
    const mock = createMockWebContents()
    const openExternal = vi.fn()
    installWindowNavigationGuards(mock.webContents, { primary: true, openExternal })

    expect(mock.emit('will-frame-navigate', 'http://127.0.0.1:18788/__bili/?embed=1&lang=zh#/session/s1', false).prevented).toBe(false)
    expect(mock.emit('will-redirect', 'http://127.0.0.1:18788/__bili/?embed=1', false).prevented).toBe(false)
    expect(mock.emit('will-redirect', 'http://localhost:18788/__bili/', false).prevented).toBe(false)

    // External sites remain blocked on both initial sub-frame navigation and sub-frame redirects.
    expect(mock.emit('will-frame-navigate', 'https://example.com/', false).prevented).toBe(true)
    expect(mock.emit('will-redirect', 'https://example.com/', false).prevented).toBe(true)
    expect(mock.emit('will-frame-navigate', 'http://user:pass@127.0.0.1:18788/', false).prevented).toBe(true)
    expect(mock.emit('will-redirect', 'http://169.254.169.254/latest/meta-data/', false).prevented).toBe(true)

    // Main-frame navigation or redirect to loopback is still blocked and does not hijack the app window.
    const topNav = mock.emit('will-navigate', 'http://127.0.0.1:18788/__bili/', true)
    expect(topNav.prevented).toBe(true)
    expect(openExternal).toHaveBeenCalledWith('http://127.0.0.1:18788/__bili/')
    expect(mock.emit('will-redirect', 'http://127.0.0.1:18788/__bili/', true).prevented).toBe(true)

    // Window open requests continue to deny native popups and route to openExternal.
    expect(mock.openWindow('https://example.com/docs')).toEqual({ action: 'deny' })
    expect(openExternal).toHaveBeenCalledWith('https://example.com/docs')
  })

  it('blocks loopback sub-frame navigations and redirects in auxiliary shell windows', () => {
    const mock = createMockWebContents()
    const openExternal = vi.fn()
    installWindowNavigationGuards(mock.webContents, { primary: false, openExternal })

    expect(mock.emit('will-frame-navigate', 'http://127.0.0.1:18788/__bili/', false).prevented).toBe(true)
    expect(mock.emit('will-redirect', 'http://127.0.0.1:18788/__bili/', false).prevented).toBe(true)
    expect(mock.emit('will-frame-navigate', `${SHELL_URL}?locale=zh#recovery`, false).prevented).toBe(false)
    expect(mock.emit('will-redirect', `${SHELL_URL}?locale=zh#recovery`, true).prevented).toBe(false)
  })

  it('supports positional (event, url) listeners and fails closed when will-redirect omits isMainFrame', () => {
    const handlers = new Map<string, (...args: unknown[]) => void>()
    const webContents: NavigationGuardWebContents = {
      setWindowOpenHandler() {},
      on(event: string, listener: (...args: never[]) => void) {
        handlers.set(event, listener as (...args: unknown[]) => void)
        return webContents
      },
    }
    const openExternal = vi.fn()
    installWindowNavigationGuards(webContents, { primary: true, openExternal })

    const navEvent = { preventDefault: vi.fn() }
    handlers.get('will-navigate')!(navEvent, 'mailto:help@example.com')
    expect(navEvent.preventDefault).toHaveBeenCalledOnce()
    expect(openExternal).toHaveBeenCalledWith('mailto:help@example.com')

    const unknownRedirect = { preventDefault: vi.fn() }
    handlers.get('will-redirect')!(unknownRedirect, 'http://127.0.0.1:18788/__bili/')
    expect(unknownRedirect.preventDefault).toHaveBeenCalledOnce()

    const positionalSubFrameRedirect = { preventDefault: vi.fn() }
    handlers.get('will-redirect')!(positionalSubFrameRedirect, 'http://127.0.0.1:18788/__bili/', false, false)
    expect(positionalSubFrameRedirect.preventDefault).not.toHaveBeenCalled()
  })
})

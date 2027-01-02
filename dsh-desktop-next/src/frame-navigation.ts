/** Main-process frame navigation and redirect guards for application and shell windows. */
import { APP_URL, SHELL_URL } from './ipc.ts'

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]'])

export interface NavigationGuardWebContents {
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void
  on(event: 'will-navigate', listener: (event: { preventDefault(): void; url?: string }, url?: string) => void): unknown
  on(event: 'will-frame-navigate', listener: (event: { preventDefault(): void; isMainFrame: boolean; url: string }) => void): unknown
  on(event: 'will-redirect', listener: (event: { preventDefault(): void; isMainFrame?: boolean; url?: string }, url?: string, isInPlace?: boolean, isMainFrame?: boolean) => void): unknown
}

export interface WindowNavigationGuardOptions {
  readonly primary: boolean
  openExternal(url: string): void
}

/**
 * Check whether a URL targets a local loopback HTTP(S) service without embedded credentials.
 * @param value - Candidate navigation or redirect target URL.
 * @returns `true` only for credential-free `http:` / `https:` loopback URLs.
 */
export function isLoopbackSubFrameUrl(value: string): boolean {
  if (!URL.canParse(value)) return false
  const url = new URL(value)
  return (url.protocol === 'http:' || url.protocol === 'https:')
    && url.username === '' && url.password === ''
    && LOOPBACK_HOSTS.has(url.hostname)
}

/**
 * Check whether a main-frame navigation or redirect stays within the window's own origin document.
 * @param value - Candidate main-frame URL.
 * @param primary - `true` for the primary application window (`APP_URL`), `false` for auxiliary shell windows (`SHELL_URL`).
 */
export function isAllowedMainFrameNavigation(value: string, primary: boolean): boolean {
  return value.startsWith(primary ? APP_URL : SHELL_URL)
}

/**
 * Check whether a sub-frame navigation or redirect is allowed inside a Desktop window.
 * Auxiliary shell windows stay strictly on `SHELL_URL` and inline/blank documents; only the
 * primary application window permits cross-origin loopback HTTP(S) sub-frames for local plugin panels.
 * @param value - Candidate sub-frame URL.
 * @param primary - `true` for the primary application window, `false` for auxiliary shell windows.
 */
export function isAllowedSubFrameNavigation(value: string, primary: boolean): boolean {
  if (value === 'about:srcdoc' || value === 'about:blank' || value.startsWith('blob:')) return true
  if (value.startsWith(primary ? APP_URL : SHELL_URL)) return true
  return primary && isLoopbackSubFrameUrl(value)
}

/**
 * Attach window-open, main-frame navigation, sub-frame navigation, and redirect guards.
 * @param webContents - Window WebContents to guard.
 * @param options - Window role and external-link dispatcher.
 */
export function installWindowNavigationGuards(
  webContents: NavigationGuardWebContents,
  options: WindowNavigationGuardOptions,
): void {
  const { primary, openExternal } = options
  // Pages open their windows in the system browser, the LiveShare owner's Relay sign-in among them.
  webContents.setWindowOpenHandler((details) => {
    openExternal(details.url)
    return { action: 'deny' }
  })
  webContents.on('will-navigate', (event, url) => {
    const target = typeof url === 'string' ? url : (event.url ?? '')
    if (!isAllowedMainFrameNavigation(target, primary)) {
      event.preventDefault()
      openExternal(target)
    }
  })
  webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !isAllowedSubFrameNavigation(event.url, primary)) {
      event.preventDefault()
    }
  })
  webContents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
    const target = typeof url === 'string' ? url : (event.url ?? '')
    // Fail closed to the stricter main-frame policy if frame classification is absent.
    const mainFrame = typeof isMainFrame === 'boolean'
      ? isMainFrame
      : typeof event.isMainFrame === 'boolean'
        ? event.isMainFrame
        : true
    const allowed = mainFrame
      ? isAllowedMainFrameNavigation(target, primary)
      : isAllowedSubFrameNavigation(target, primary)
    if (!allowed) event.preventDefault()
  })
}

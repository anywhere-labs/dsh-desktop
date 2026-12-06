/**
 * The Desktop's half of the Anywhere account, where DSH Desktop serves it as `desktopTokensAnywhere` (dsh-desktop-next
 * src/host/tokens-anywhere-shell.ts): opening sign-in in the system browser (or a built-in window on earlier Desktop
 * shells), focusing the app when sign-in finishes, and sealing the refresh token with the OS credential store where
 * available. Without it (an ordinary `dsh web`, tests) the page opens the authorize page in the browser itself.
 */
import type { AnywhereLocalFile } from '../account.ts'

/** What DSH Desktop's shell does for the sign-in. */
export interface TokensAnywhereDesktop {
  /** Open an attempt's authorize page (in the system browser, or a built-in window on earlier Desktop shells). */
  openLogin(url: string, callback: string): void
  /** True when `openLogin` opens the system browser rather than a built-in sign-in window. */
  readonly opensLoginInBrowser?: boolean
  /** Finish a sign-in attempt (closing any built-in window); `focus` brings the application forward. */
  closeLogin(focus: boolean): void
  /** Optional OS credential store sealing (for shells that provide one). */
  seal?(value: string): Promise<string | undefined>
  /** Optional OS credential store unsealing (for shells that provide one). */
  open?(sealed: string): Promise<string | undefined>
  /** The user closed the sign-in window before the attempt ended. */
  onLoginClosed(listener: () => void): () => void
  /** Tokens Anywhere's link opened DSH; one that came before anybody listened goes to the first listener. */
  onLinkOpened(listener: () => void): () => void
  /** Show one of the account's local files in the file manager. */
  revealFile?(file: AnywhereLocalFile): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    desktopTokensAnywhere: TokensAnywhereDesktop
  }
}

/** How long a stored sealed token waits at startup for the Desktop, which may load after this plugin. */
const DESKTOP_WAIT_MS = 5_000

export class AnywhereShell {
  private desktop: TokensAnywhereDesktop | undefined
  private readonly waiting = new Set<() => void>()
  private disposed = false

  /**
   * @param closed - the user closed the sign-in window before the attempt ended.
   * @param requested - Tokens Anywhere's link opened DSH.
   */
  constructor(private readonly closed: () => void, private readonly requested: () => void) {}

  /**
   * Use the Desktop's service while it lasts.
   * @returns its release, for the effect that holds it.
   */
  attach(desktop: TokensAnywhereDesktop): () => void {
    this.desktop = desktop
    const stop = [desktop.onLoginClosed(() => { this.closed() }), desktop.onLinkOpened(() => { this.requested() })]
    this.wake()
    return () => {
      for (const off of stop) off()
      if (this.desktop === desktop) this.desktop = undefined
    }
  }

  /** Open an attempt's authorize page through the Desktop shell; returns false without one, so the page opens the browser. */
  openLogin(url: string, callback: string): boolean {
    if (this.disposed || this.desktop === undefined) return false
    this.desktop.openLogin(url, callback)
    return true
  }

  /** Whether `openLogin` opens a built-in sign-in window rather than the system browser. */
  get opensLoginInWindow(): boolean {
    return !this.disposed && this.desktop !== undefined && this.desktop.opensLoginInBrowser !== true
  }

  closeLogin(focus: boolean): void {
    if (!this.disposed) this.desktop?.closeLogin(focus)
  }

  /** Whether the Desktop can show the account's local files. */
  get revealsFiles(): boolean {
    return !this.disposed && this.desktop?.revealFile !== undefined
  }

  revealFile(file: AnywhereLocalFile): void {
    if (!this.disposed) this.desktop?.revealFile?.(file)
  }

  /** Seal a secret, or undefined where nothing can. */
  async seal(value: string): Promise<string | undefined> {
    const desktop = this.disposed ? undefined : this.desktop
    return desktop?.seal === undefined ? undefined : await desktop.seal(value).catch(() => undefined)
  }

  /** Open a sealed secret, giving a Desktop that is still loading a moment to arrive. */
  async open(sealed: string): Promise<string | undefined> {
    const desktop = this.disposed ? undefined : this.desktop ?? await this.arrival()
    return desktop?.open === undefined ? undefined : await desktop.open(sealed).catch(() => undefined)
  }

  private arrival(): Promise<TokensAnywhereDesktop | undefined> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.waiting.delete(done)
        resolve(this.disposed ? undefined : this.desktop)
      }
      const timer = setTimeout(done, DESKTOP_WAIT_MS)
      timer.unref()
      this.waiting.add(done)
    })
  }

  private wake(): void {
    for (const done of [...this.waiting]) done()
  }

  dispose(): void {
    this.disposed = true
    this.wake()
  }
}

/** Linux window controls in the isolated preload world. */
import { ipcRenderer } from 'electron'
import { IPC } from './ipc.ts'
import { resolveDesktopLocale } from './menu-locale.ts'

/**
 * Mount Linux custom window controls over the shared workspace caption.
 * Uses a `<style>` element inside Shadow DOM to stay compatible with minimal DOM stubs.
 */
export function installLinuxCaption(): void {
  const mount = (): void => {
    const root = document.documentElement
    const host = document.createElement('div')
    host.dataset.windowControls = ''
    const shadow = host.attachShadow({ mode: 'open' })
    const style = document.createElement('style')
    style.textContent = `
      :host { position: fixed; top: 0; right: 0; z-index: 1100; display: flex;
        height: var(--dsh-windows-titlebar-height, 40px); }
      :host-context(html[data-fullscreen]) { display: none; }
      :host-context(body[data-ds-dark-theme])::after {
        content: ''; position: fixed; inset: 0; pointer-events: none;
        border-radius: 8px;
        box-shadow: inset 0 0 0 1px rgb(255 255 255 / 7%);
      }
      :host([data-maximized])::after { display: none; }
      button { -webkit-app-region: no-drag; border: 0; background: transparent; color: var(--dsw-alias-label-primary);
        font: 16px system-ui; width: 44px; padding: 0; }
      button:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-border-l2)); }
      button:last-child:hover { color: white; background: #c42b1c; }
    `
    shadow.append(style)
    const button = (glyph: string, click: () => void): HTMLButtonElement => {
      const control = document.createElement('button')
      control.type = 'button'
      control.textContent = glyph
      control.onmousedown = (event) => { event.preventDefault() }
      control.onclick = click
      shadow.append(control)
      return control
    }
    const minimize = button('−', () => { ipcRenderer.send(IPC.linuxCaption, 'minimize') })
    const maximize = button('□', () => { ipcRenderer.send(IPC.linuxCaption, 'maximize') })
    const close = button('×', () => { ipcRenderer.send(IPC.linuxCaption, 'dismiss') })
    const label = (): void => {
      const { messages } = resolveDesktopLocale(root.lang)
      minimize.title = messages.minimizeWindow
      maximize.title = messages.toggleMaximize
      close.title = messages.closeWindow
      for (const control of shadow.querySelectorAll('button')) control.setAttribute('aria-label', control.title)
    }
    label()
    const observer = new MutationObserver(label)
    observer.observe(root, { attributes: true, attributeFilter: ['lang'] })
    // dsh 0.2.3-alpha.4 PlatformOverlay marks every body child inert without exempting caption controls.
    const inertGuard = new MutationObserver(() => {
      if (host.inert) host.inert = false
    })
    inertGuard.observe(host, { attributes: true, attributeFilter: ['inert'] })
    const onMaximized = (_event: Electron.IpcRendererEvent, maximized: boolean): void => {
      host.toggleAttribute('data-maximized', maximized === true)
    }
    ipcRenderer.on(IPC.linuxMaximized, onMaximized)
    document.body.append(host)
    window.addEventListener('pagehide', () => {
      ipcRenderer.off(IPC.linuxMaximized, onMaximized)
      observer.disconnect()
      inertGuard.disconnect()
      host.remove()
    }, { once: true })
  }
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', mount, { once: true })
  else mount()
}

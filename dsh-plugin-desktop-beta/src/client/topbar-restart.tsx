/** Top-bar restart action reusing the Desktop settings restart menu options. */
import { LifeBuoy, RefreshCw, RotateCw } from 'lucide-react'
import { useLayoutEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { Menu, Toast, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { DesktopSettingsApi } from '../../../dsh-plugin-desktop/src/client/desktop-settings-api.ts'
import type { DesktopSettingsLocaleKey } from '../../../dsh-plugin-desktop/src/client/desktop-settings-locales.ts'
import { desktopTranslate } from './settings.tsx'
import { useDesktopState } from './desktop-state.ts'
import type { NextSettingsAdapter } from './settings-adapter.ts'

export type DesktopTopbarRestartApi = Pick<DesktopSettingsApi, 'reloadRenderer' | 'restart' | 'restartToRecovery'>
export type DesktopTopbarRestartPlacement = 'overlay' | 'sidebar'

export interface DesktopTopbarRestartActionProps {
  readonly api: DesktopTopbarRestartApi
  readonly t: (key: DesktopSettingsLocaleKey) => string
  readonly align?: 'start' | 'end'
  readonly placement?: DesktopTopbarRestartPlacement
}

export type DesktopRestartMenuActionId = 'reload' | 'restart' | 'recovery'

/** Same restart-menu order and copy as the Settings header's `DesktopRestartMenuItems`. */
export function desktopRestartMenuItems(t: (key: DesktopSettingsLocaleKey) => string, disabled: boolean) {
  return [
    { id: 'reload' as const, label: t('reloadRenderer'), icon: <RefreshCw size={14} aria-hidden="true" />, disabled },
    { id: 'restart' as const, label: t('restartDesktop'), icon: <RotateCw size={14} aria-hidden="true" />, disabled },
    { id: 'recovery' as const, label: t('restartToRecovery'), icon: <LifeBuoy size={14} aria-hidden="true" />, disabled },
  ] as const
}

/** Dispatch one restart-menu item through the shared Desktop settings API. */
export function runDesktopRestartAction(api: DesktopTopbarRestartApi, id: DesktopRestartMenuActionId): Promise<void> {
  if (id === 'reload') return api.reloadRenderer()
  if (id === 'recovery') return api.restartToRecovery()
  return api.restart()
}

/**
 * Resolve the macOS sidebar `.topStrip` container when the left sidebar is expanded
 * (or open as a drawer), so the topbar restart button can dock next to `[data-sidebar-toggle]`.
 */
export function resolveMacosSidebarTopStrip(doc: Document): HTMLElement | null {
  const root = doc.documentElement
  if (root?.dataset?.platform !== 'darwin' || root.hasAttribute('data-windows-titlebar')) return null
  const frame = doc.querySelector('[data-shell-overlay]')?.parentElement
  if (!frame || frame.hasAttribute('data-sidebar-collapsed')) return null
  const toggle = frame.querySelector('[data-sidebar-toggle]')
  const topStrip = toggle?.parentElement
  return topStrip && topStrip.hasAttribute('data-window-drag') ? (topStrip as HTMLElement) : null
}

/** Choose dropdown menu horizontal alignment so the menu stays clear of adjacent controls and window edges. */
export function resolveTopbarRestartAlign(
  platform: string,
  placement: DesktopTopbarRestartPlacement,
  fullscreen: boolean,
): 'start' | 'end' {
  return platform === 'darwin' && (placement === 'overlay' || fullscreen) ? 'start' : 'end'
}

/**
 * Compact top-bar menu trigger exposing the same reload, restart, and recovery
 * actions as the Settings header's restart menu.
 */
export function DesktopTopbarRestartAction({ api, t, align, placement = 'overlay' }: DesktopTopbarRestartActionProps) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<'reload' | 'restart'>()
  const [failure, setFailure] = useState<'reload' | 'restart'>()
  const docRoot = typeof document !== 'undefined' ? document.documentElement : undefined
  const resolvedPlatform = docRoot?.dataset?.platform ?? ''
  const resolvedFullscreen = docRoot?.hasAttribute('data-fullscreen') === true
  const resolvedAlign = align ?? resolveTopbarRestartAlign(resolvedPlatform, placement, resolvedFullscreen)

  const runAction = (id: DesktopRestartMenuActionId): void => {
    if (busy !== undefined) return
    const kind = id === 'reload' ? 'reload' : 'restart'
    setOpen(false)
    setBusy(kind)
    setFailure(undefined)
    void runDesktopRestartAction(api, id)
      .catch(() => { setFailure(kind) })
      .finally(() => { setBusy(undefined) })
  }

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (open || busy !== undefined) return
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    setOpen(true)
  }

  const label = t('restartOptions')
  const items = desktopRestartMenuItems(t, busy !== undefined)

  return (
    <div
      className="dshDesktopTopbarRestart"
      data-desktop-topbar-restart=""
      data-placement={placement === 'sidebar' ? 'sidebar' : undefined}
    >
      <Menu
        open={open}
        onClose={() => { setOpen(false) }}
        align={resolvedAlign}
        side="bottom"
        portal
        autoFocus
        listClassName="dshDesktopTopbarRestartMenu"
        items={items}
        onSelect={id => { runAction(id as DesktopRestartMenuActionId) }}
        anchor={(
          <Tooltip label={label} side="bottom" align={resolvedAlign === 'end' ? 'end' : 'center'} delayMs={500} portal disabled={open || busy !== undefined}>
            <button
              type="button"
              className="dshDesktopTopbarRestartButton"
              aria-label={label}
              aria-haspopup="menu"
              aria-expanded={open}
              disabled={busy !== undefined}
              data-busy={busy !== undefined || undefined}
              onClick={() => { setOpen(value => !value) }}
              onKeyDown={onTriggerKeyDown}
            >
              <RotateCw size={15} aria-hidden="true" />
            </button>
          </Tooltip>
        )}
      />
      {failure !== undefined && (
        <Toast
          text={t(failure === 'reload' ? 'reloadRendererError' : 'restartDesktopError')}
          onDone={() => { setFailure(undefined) }}
        />
      )}
    </div>
  )
}

interface TopbarRestartPlacementState {
  readonly platform: string
  readonly fullscreen: boolean
  readonly sidebarTopStrip: HTMLElement | null
}

function readTopbarRestartPlacement(fallbackPlatform: string): {
  readonly state: TopbarRestartPlacementState
  readonly frame: HTMLElement | null
  readonly windowsTitlebar: boolean
} {
  if (typeof document === 'undefined') {
    return {
      state: { platform: fallbackPlatform, fullscreen: false, sidebarTopStrip: null },
      frame: null,
      windowsTitlebar: false,
    }
  }
  const root = document.documentElement
  const platform = root?.dataset?.platform || fallbackPlatform
  const fullscreen = root?.hasAttribute('data-fullscreen') === true
  const windowsTitlebar = root?.hasAttribute('data-windows-titlebar') === true
  const frame = (document.querySelector('[data-shell-overlay]')?.parentElement as HTMLElement | null | undefined) ?? null
  return {
    state: {
      platform,
      fullscreen,
      sidebarTopStrip: resolveMacosSidebarTopStrip(document),
    },
    frame,
    windowsTitlebar,
  }
}

function useTopbarRestartPlacement(fallbackPlatform: string): TopbarRestartPlacementState {
  const [placement, setPlacement] = useState<TopbarRestartPlacementState>(() => readTopbarRestartPlacement(fallbackPlatform).state)

  useLayoutEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    let activeFrame: HTMLElement | null = null
    let activeSidebarRoot: HTMLElement | null = null
    let activeSidebarCol: HTMLElement | null = null
    let discoveryTarget: HTMLElement | null = null
    let frameObserver: MutationObserver | undefined
    let discoveryObserver: MutationObserver | undefined

    const syncAndWire = (): void => {
      const snapshot = readTopbarRestartPlacement(fallbackPlatform)
      setPlacement(current => (
        current.platform === snapshot.state.platform
        && current.fullscreen === snapshot.state.fullscreen
        && current.sidebarTopStrip === snapshot.state.sidebarTopStrip
      ) ? current : snapshot.state)

      const topStrip = snapshot.state.sidebarTopStrip
      const nextSidebarRoot = topStrip?.parentElement ?? null
      const candidateCol = nextSidebarRoot?.parentElement ?? null
      const nextSidebarCol = candidateCol !== null && candidateCol !== snapshot.frame ? candidateCol : null

      if (snapshot.frame !== activeFrame || nextSidebarRoot !== activeSidebarRoot || nextSidebarCol !== activeSidebarCol) {
        frameObserver?.disconnect()
        frameObserver = undefined
        activeFrame = snapshot.frame
        activeSidebarRoot = nextSidebarRoot
        activeSidebarCol = nextSidebarCol
        if (activeFrame !== null || activeSidebarRoot !== null || activeSidebarCol !== null) {
          frameObserver = new MutationObserver(syncAndWire)
          if (activeFrame !== null) {
            frameObserver.observe(activeFrame, {
              attributes: true,
              attributeFilter: ['data-sidebar-collapsed', 'data-sidebar-drawer'],
              childList: true,
            })
          }
          if (activeSidebarRoot !== null) frameObserver.observe(activeSidebarRoot, { childList: true })
          if (activeSidebarCol !== null) frameObserver.observe(activeSidebarCol, { childList: true })
        }
      }

      const needsDiscovery = snapshot.state.platform === 'darwin'
        && !snapshot.windowsTitlebar
        && (snapshot.frame === null || !snapshot.frame.hasAttribute('data-sidebar-collapsed'))
        && topStrip === null
      const nextDiscoveryTarget = needsDiscovery ? (snapshot.frame ?? document.body) : null
      if (nextDiscoveryTarget !== discoveryTarget) {
        discoveryObserver?.disconnect()
        discoveryObserver = undefined
        discoveryTarget = nextDiscoveryTarget
        if (discoveryTarget !== null) {
          discoveryObserver = new MutationObserver(syncAndWire)
          discoveryObserver.observe(discoveryTarget, { childList: true, subtree: true })
        }
      }
    }

    const rootObserver = new MutationObserver(syncAndWire)
    if (document.documentElement !== null) {
      rootObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-platform', 'data-fullscreen', 'data-windows-titlebar'],
      })
    }
    syncAndWire()

    return () => {
      rootObserver.disconnect()
      frameObserver?.disconnect()
      discoveryObserver?.disconnect()
    }
  }, [fallbackPlatform])

  return placement
}

function MountedTopbarRestart({ adapter, language, fallbackPlatform }: {
  adapter: NextSettingsAdapter
  language: string
  fallbackPlatform: string
}) {
  const { platform, fullscreen, sidebarTopStrip } = useTopbarRestartPlacement(fallbackPlatform)
  const placement: DesktopTopbarRestartPlacement = sidebarTopStrip !== null ? 'sidebar' : 'overlay'
  const align = resolveTopbarRestartAlign(platform, placement, fullscreen)
  const action = (
    <DesktopTopbarRestartAction
      api={adapter.api}
      t={desktopTranslate(language)}
      align={align}
      placement={placement}
    />
  )
  return sidebarTopStrip !== null ? createPortal(action, sidebarTopStrip) : action
}

export function NextDesktopTopbarRestart({ adapter, language }: { adapter: NextSettingsAdapter; language: string }) {
  const state = useDesktopState(adapter)
  if (state === undefined || state.preferences.topbarRestart === false) return null
  return <MountedTopbarRestart adapter={adapter} language={language} fallbackPlatform={state.platform} />
}

/** Top-bar restart action reusing the Desktop settings restart menu options. */
import { LifeBuoy, RefreshCw, RotateCw } from 'lucide-react'
import { useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Menu, Toast, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { DesktopSettingsApi } from '../../../dsh-plugin-desktop/src/client/desktop-settings-api.ts'
import type { DesktopSettingsLocaleKey } from '../../../dsh-plugin-desktop/src/client/desktop-settings-locales.ts'
import { desktopTranslate } from './settings.tsx'
import { useDesktopState } from './desktop-state.ts'
import type { NextSettingsAdapter } from './settings-adapter.ts'

export type DesktopTopbarRestartApi = Pick<DesktopSettingsApi, 'reloadRenderer' | 'restart' | 'restartToRecovery'>

export interface DesktopTopbarRestartActionProps {
  readonly api: DesktopTopbarRestartApi
  readonly t: (key: DesktopSettingsLocaleKey) => string
  readonly align?: 'start' | 'end'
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
 * Compact top-bar menu trigger exposing the same reload, restart, and recovery
 * actions as the Settings header's restart menu.
 */
export function DesktopTopbarRestartAction({ api, t, align }: DesktopTopbarRestartActionProps) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<'reload' | 'restart'>()
  const [failure, setFailure] = useState<'reload' | 'restart'>()
  const resolvedAlign = align ?? (typeof document !== 'undefined' && document.documentElement?.dataset?.platform === 'darwin' ? 'start' : 'end')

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
    <div className="dshDesktopTopbarRestart" data-desktop-topbar-restart="">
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

export function NextDesktopTopbarRestart({ adapter, language }: { adapter: NextSettingsAdapter; language: string }) {
  const state = useDesktopState(adapter)
  if (state === undefined || state.preferences.topbarRestart === false) return null
  const platform = (typeof document !== 'undefined' && document.documentElement?.dataset?.platform) || state.platform
  return <DesktopTopbarRestartAction api={adapter.api} t={desktopTranslate(language)} align={platform === 'darwin' ? 'start' : 'end'} />
}

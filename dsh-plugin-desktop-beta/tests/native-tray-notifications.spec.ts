/** Windows tray balloons keep an all-users installation's notification shortcut from being duplicated per user. */
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { DEFAULT_PREFERENCES, type DesktopState } from '../src/desktop-contract.ts'
import { NativeDesktop } from '../src/native-desktop.ts'

const fixture = vi.hoisted(() => ({
  balloons: [] as { title: string; content: string }[],
  trays: [] as { emit(name: string): boolean }[],
  supported: 0,
  shown: 0,
}))

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    Notification: class {
      static isSupported(): boolean { fixture.supported++; return true }
      once(): void {}
      show(): void { fixture.shown++ }
      close(): void {}
    },
    Tray: class extends EventEmitter {
      constructor() { super(); fixture.trays.push(this) }
      displayBalloon(options: { title: string; content: string }): void { fixture.balloons.push(options) }
      isDestroyed(): boolean { return false }
      setImage(): void {}
      setToolTip(): void {}
      setTitle(): void {}
      setContextMenu(): void {}
      destroy(): void {}
    },
    Menu: { buildFromTemplate: (items: unknown) => items, setApplicationMenu(): void {} },
    nativeTheme: { shouldUseDarkColors: false },
    nativeImage: { createFromPath: (path: string) => ({ path, isEmpty: () => false, setTemplateImage(): void {} }) },
  }
})

const root = fileURLToPath(new URL('..', import.meta.url))

function desktopState(): DesktopState {
  return {
    selected: 'desktop', profiles: ['desktop'], unavailableProfiles: [],
    preferences: { ...DEFAULT_PREFERENCES }, features: { market: false, remoteControl: false },
    phase: 'ready', busy: false, failure: '', safeMode: false, home: '/fixture', platform: 'win32',
    version: '0.1.0-dev.0', trayAvailable: true, notificationsAvailable: true,
    browserUrl: null, lan: null, checkpoint: null, logs: '',
  }
}

function nativeDesktop(show: () => void, trayBalloons: boolean): NativeDesktop {
  return new NativeDesktop({
    root, language: () => 'en', state: desktopState, window: () => undefined, show, run() {}, warn() {},
    appIcon: () => 'default', dark: () => false, packaged: true, windows: () => [], dock: () => undefined, trayBalloons,
  })
}

it('shows notification and update balloons through the tray without starting Electron notifications', () => {
  fixture.balloons.length = 0; fixture.trays.length = 0; fixture.supported = 0; fixture.shown = 0
  const show = vi.fn()
  const native = nativeDesktop(show, true)
  native.createTray()
  expect(fixture.trays).toHaveLength(1)

  native.notify({ outcome: 'turn-completed', userMessage: 'Prompt', assistantMessage: 'Reply' })
  expect(fixture.balloons).toEqual([{ title: 'Prompt', content: 'Reply' }])
  expect(fixture.supported).toBe(0)
  expect(fixture.shown).toBe(0)
  fixture.trays[0]!.emit('balloon-click')
  expect(show).toHaveBeenCalledTimes(1)

  // Clicking an update offer shows the window and runs the offer's action.
  const selected = vi.fn()
  native.notifyUpdate('2.0.30', selected)
  expect(fixture.balloons.at(-1)).toEqual({ title: 'DSH Desktop Beta', content: 'DSH Desktop Beta v2.0.30 is available. Click to download the update.' })
  fixture.trays[0]!.emit('balloon-click')
  expect(show).toHaveBeenCalledTimes(2)
  expect(selected).toHaveBeenCalledTimes(1)

  // The next turn notification replaces a pending update action instead of keeping it for the balloon click.
  native.notify({ outcome: 'turn-failed' })
  fixture.trays[0]!.emit('balloon-click')
  expect(show).toHaveBeenCalledTimes(3)
  expect(selected).toHaveBeenCalledTimes(1)
  expect(fixture.supported).toBe(0)
  expect(fixture.shown).toBe(0)
  native.close()
})

it('falls back to the update action when there is no tray for a balloon', () => {
  fixture.balloons.length = 0; fixture.supported = 0; fixture.shown = 0
  const show = vi.fn()
  const native = nativeDesktop(show, true)
  native.notify({ outcome: 'turn-completed', userMessage: 'Prompt', assistantMessage: 'Reply' })
  const selected = vi.fn()
  native.notifyUpdate('2.0.30', selected)
  expect(fixture.balloons).toEqual([])
  expect(selected).toHaveBeenCalledTimes(1)
  expect(fixture.supported).toBe(0)
  expect(show).not.toHaveBeenCalled()
  native.close()
})

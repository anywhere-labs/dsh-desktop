/** Origin-scoped keyboard and shortcut IPC: only approved active frames may deliver input. */
import { afterEach, expect, it, vi } from 'vitest'

const ipc = vi.hoisted(() => ({
  invoke: vi.fn<(channel: string, ...args: unknown[]) => unknown>(),
  on: vi.fn<(channel: string, listener: (...args: unknown[]) => void) => void>(),
  off: vi.fn<(channel: string, listener: (...args: unknown[]) => void) => void>(),
}))
vi.mock('electron', () => ({ ipcRenderer: ipc }))

import { IPC } from '../src/ipc.ts'
import { createDesktopKeyboardBridge } from '../src/preload-keyboard.ts'

class Frame {
  readonly isConnected = true
  constructor(readonly attributes: Record<string, string>, readonly matchesValue: string) {}
  matches(selector: string): boolean { return selector.includes(this.matchesValue) }
  getAttribute(name: string): string | undefined { return this.attributes[name] }
  get name(): string | undefined { return this.attributes.name }
}
class Iframe extends Frame {}
class Webview extends Frame {}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

function fixture(active: unknown): { deliver: (kind: string, frameName?: string) => void; bridge: ReturnType<typeof createDesktopKeyboardBridge> } {
  vi.stubGlobal('document', { activeElement: active })
  vi.stubGlobal('HTMLIFrameElement', Iframe)
  const bridge = createDesktopKeyboardBridge()
  const deliver = (kind: string, frameName = ''): void => {
    const listener = ipc.on.mock.calls.filter(([channel]) => channel === IPC.shortcutsInput).at(-1)?.[1]!
    listener({}, { kind, frameName })
  }
  return { bridge, deliver }
}

it('delivers ordinary keyboard input without inspecting an active frame', () => {
  const { bridge, deliver } = fixture(undefined)
  const listener = vi.fn()
  const dispose = bridge.keyboard.subscribe(listener)
  deliver('global')
  expect(listener).toHaveBeenCalledWith({ kind: 'global', frameName: '' })
  dispose()
  expect(ipc.off).toHaveBeenCalledWith(IPC.shortcutsInput, expect.any(Function))
})

it('accepts iframe input only from an approved connected frame with a matching name', () => {
  const approved = new Iframe({ name: 'browser-1' }, 'iframe[data-sidebar-browser-frame]')
  const { bridge, deliver } = fixture(approved)
  const listener = vi.fn()
  bridge.keyboard.subscribe(listener)
  deliver('iframe', 'browser-1')
  deliver('iframe', 'other')
  expect(listener).toHaveBeenCalledTimes(1)

  const unapproved = new Iframe({ name: 'browser-1' }, 'iframe[other]')
  const other = fixture(unapproved)
  const otherListener = vi.fn()
  other.bridge.keyboard.subscribe(otherListener)
  other.deliver('iframe', 'browser-1')
  expect(otherListener).not.toHaveBeenCalled()
})

it('accepts webview input only from an approved named guest', () => {
  const guest = new Webview({ name: 'guest-1' }, 'webview[data-sidebar-browser-frame]')
  const { bridge, deliver } = fixture(guest)
  const listener = vi.fn()
  bridge.keyboard.subscribe(listener)
  deliver('webview', '')
  deliver('webview', 'guest-1')
  expect(listener).toHaveBeenCalledTimes(1)
})

it('forwards shortcut configuration and recording through their own channels', async () => {
  ipc.invoke.mockImplementation((channel, ...args) => Promise.resolve(args[0]))
  const bridge = createDesktopKeyboardBridge()
  await expect(bridge.shortcuts.get(['definition'] as never)).resolves.toEqual(['definition'] as never)
  await expect(bridge.shortcuts.edit('edit' as never, '7' as never)).resolves.toBe('edit')
  await expect(bridge.shortcuts.recording(true)).resolves.toBe(true)
  expect(ipc.invoke).toHaveBeenCalledWith(IPC.shortcutsGet, ['definition'])
  expect(ipc.invoke).toHaveBeenCalledWith(IPC.shortcutsEdit, 'edit', '7')
  expect(ipc.invoke).toHaveBeenCalledWith(IPC.shortcutsRecording, true)
})

it('unsubscribes shortcut configuration changes independently', () => {
  const bridge = createDesktopKeyboardBridge()
  const listener = vi.fn()
  const dispose = bridge.shortcuts.subscribe(listener)
  const receive = ipc.on.mock.calls.find(([channel]) => channel === IPC.shortcutsChanged)?.[1]!
  receive({}, { snapshot: true })
  expect(listener).toHaveBeenCalledWith({ snapshot: true })
  dispose()
  expect(ipc.off).toHaveBeenCalledWith(IPC.shortcutsChanged, receive)
})

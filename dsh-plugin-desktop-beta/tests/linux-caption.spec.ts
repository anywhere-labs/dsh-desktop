import { afterEach, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  ipcRenderer: {
    send: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    invoke: vi.fn(async () => {}),
  },
}))
vi.mock('electron', () => electron)

import { IPC } from '../src/ipc.ts'
import { installLinuxCaption } from '../src/linux-caption.ts'

afterEach(() => {
  electron.ipcRenderer.send.mockReset()
  electron.ipcRenderer.on.mockReset()
  electron.ipcRenderer.off.mockReset()
  vi.unstubAllGlobals()
})

function createCaptionDom(lang = 'zh-CN') {
  const listeners = new Map<string, Array<() => void>>()
  const observers: Array<{ target: unknown; callback: () => void; disconnected: boolean }> = []
  const buttons: Array<{
    type: string
    textContent: string
    title: string
    attrs: Map<string, string>
    onmousedown: ((event: { preventDefault(): void }) => void) | null
    onclick: (() => void) | null
    setAttribute(name: string, value: string): void
  }> = []
  const host = {
    dataset: {} as Record<string, string>,
    attrs: new Map<string, string>(),
    inert: false,
    removed: false,
    toggleAttribute(name: string, force?: boolean) {
      if (force) this.attrs.set(name, '')
      else this.attrs.delete(name)
    },
    attachShadow() {
      return {
        append(child: any) {
          if (child.tag === 'button') buttons.push(child)
        },
        querySelectorAll(selector: string) {
          return selector === 'button' ? buttons : []
        },
      }
    },
    remove() {
      this.removed = true
    },
  }
  const appended: unknown[] = []
  const root = { lang }
  const doc = {
    readyState: 'complete',
    documentElement: root,
    body: {
      append(node: unknown) { appended.push(node) },
    },
    createElement(tag: string) {
      if (tag === 'div') return host
      if (tag === 'style') return { tag, textContent: '' }
      const attrs = new Map<string, string>()
      return {
        tag,
        type: '',
        textContent: '',
        title: '',
        attrs,
        onmousedown: null,
        onclick: null,
        setAttribute(name: string, value: string) { attrs.set(name, value) },
      }
    },
  }
  const win = {
    addEventListener(event: string, listener: () => void) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
    },
  }
  class MockMutationObserver {
    entry: { target: unknown; callback: () => void; disconnected: boolean }
    constructor(callback: () => void) {
      this.entry = { target: undefined, callback, disconnected: false }
      observers.push(this.entry)
    }
    observe(target: unknown) { this.entry.target = target }
    disconnect() { this.entry.disconnected = true }
  }
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', win)
  vi.stubGlobal('MutationObserver', MockMutationObserver)
  return { root, host, buttons, appended, observers, listeners }
}

it('mounts three localized caption controls, tracks maximize/inert/lang, and cleans up on pagehide', () => {
  const dom = createCaptionDom('zh-CN')
  installLinuxCaption()

  expect(dom.appended).toEqual([dom.host])
  expect(dom.host.dataset.windowControls).toBe('')
  expect(dom.buttons.map(button => button.textContent)).toEqual(['−', '□', '×'])
  expect(dom.buttons.map(button => button.title)).toEqual(['最小化', '最大化或还原', '关闭'])
  expect(dom.buttons.map(button => button.attrs.get('aria-label'))).toEqual(['最小化', '最大化或还原', '关闭'])

  // Clicking each button sends the matching linuxCaption IPC action.
  const preventDefault = vi.fn()
  dom.buttons[0]!.onmousedown?.({ preventDefault })
  expect(preventDefault).toHaveBeenCalledOnce()
  dom.buttons[0]!.onclick?.()
  dom.buttons[1]!.onclick?.()
  dom.buttons[2]!.onclick?.()
  expect(electron.ipcRenderer.send.mock.calls).toEqual([
    [IPC.linuxCaption, 'minimize'],
    [IPC.linuxCaption, 'maximize'],
    [IPC.linuxCaption, 'dismiss'],
  ])

  // Maximized IPC toggles data-maximized.
  const [channel, onMaximized] = electron.ipcRenderer.on.mock.calls[0]!
  expect(channel).toBe(IPC.linuxMaximized)
  onMaximized({}, true)
  expect(dom.host.attrs.has('data-maximized')).toBe(true)
  onMaximized({}, false)
  expect(dom.host.attrs.has('data-maximized')).toBe(false)

  // Language mutations refresh titles and aria-labels.
  dom.root.lang = 'en-US'
  dom.observers.find(observer => observer.target === dom.root)!.callback()
  expect(dom.buttons.map(button => button.title)).toEqual(['Minimize', 'Maximize or restore', 'Close'])

  // Overlay inert guard immediately un-inerts the caption controls.
  dom.host.inert = true
  dom.observers.find(observer => observer.target === dom.host)!.callback()
  expect(dom.host.inert).toBe(false)

  // pagehide disconnects observers, removes listener, and unmounts the host.
  for (const listener of dom.listeners.get('pagehide') ?? []) listener()
  expect(electron.ipcRenderer.off).toHaveBeenCalledWith(IPC.linuxMaximized, onMaximized)
  expect(dom.observers.every(observer => observer.disconnected)).toBe(true)
  expect(dom.host.removed).toBe(true)
})

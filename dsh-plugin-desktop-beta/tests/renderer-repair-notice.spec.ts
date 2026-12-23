/** A blank interface during automatic repair must produce one visible, deduplicated notice (#1288). */
import { beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_PREFERENCES, type DesktopState } from '../src/desktop-contract.ts'
import { NativeDesktop } from '../src/native-desktop.ts'

const mock = vi.hoisted(() => {
  const instances: { title: string; body: string; closed: number; shown: number }[] = []
  return {
    instances,
    Notification: class {
      static isSupported(): boolean { return true }
      readonly entry = { title: '', body: '', closed: 0, shown: 0 }
      constructor(options: { title: string; body: string }) {
        Object.assign(this.entry, options)
        instances.push(this.entry)
      }
      once(): void {}
      show(): void { this.entry.shown += 1 }
      close(): void { this.entry.closed += 1 }
    },
  }
})

vi.mock('electron', () => ({ Notification: mock.Notification }))

beforeEach(() => { mock.instances.length = 0 })

function native(): NativeDesktop {
  const state = { preferences: { ...DEFAULT_PREFERENCES }, busy: false, notificationsAvailable: true } as DesktopState
  return new NativeDesktop({
    root: '/fixture', language: () => 'en', state: () => state, window: () => undefined,
    show() {}, run() {}, warn() {}, appIcon: () => 'default', dark: () => false, packaged: true, windows: () => [], dock: () => undefined,
  })
}

it('shows a retry notice with the attempt number and replaces the previous one', () => {
  const desktop = native()
  try {
    desktop.notifyRendererRepair(1)
    desktop.notifyRendererRepair(2)
    expect(mock.instances).toHaveLength(2)
    expect(mock.instances[0]!.body).toContain('retry 1')
    expect(mock.instances[1]!.body).toContain('retry 2')
    expect(mock.instances[0]!.closed).toBe(1)
    expect(mock.instances[1]!.shown).toBe(1)
  } finally { desktop.close() }
  expect(mock.instances[1]!.closed).toBe(1)
})

it('does not resurface repair notices that were already dismissed', () => {
  const desktop = native()
  try {
    desktop.notifyRendererRepair(1)
    desktop.close()
    desktop.notifyRendererRepair(2)
  } finally { desktop.close() }
  expect(mock.instances).toHaveLength(2)
  expect(mock.instances[1]!.closed).toBe(1)
})

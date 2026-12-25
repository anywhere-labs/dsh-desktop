/** Preload-only bridges: pending settings requests, gesture-gated permissions and material sync. */
import { afterEach, describe, expect, it, vi } from 'vitest'

const ipc = vi.hoisted(() => ({
  invoke: vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>(),
  on: vi.fn<(channel: string, listener: (...args: unknown[]) => void) => void>(),
  removeListener: vi.fn<(channel: string, listener: (...args: unknown[]) => void) => void>(),
}))
vi.mock('electron', () => ({ ipcRenderer: ipc }))

import { IPC } from '../src/ipc.ts'
import { onOpenSettings } from '../src/preload-settings.ts'
import { permissionBridge } from '../src/preload-permissions.ts'
import { syncWindowMaterial } from '../src/preload-material.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

describe('onOpenSettings', () => {
  it('delivers a pending settings page and later requests, ignoring unknown pages', async () => {
    ipc.invoke.mockResolvedValueOnce('permissions').mockResolvedValueOnce('bogus').mockResolvedValueOnce('general')
    const listener = vi.fn()
    const dispose = onOpenSettings(listener)
    await Promise.resolve()
    expect(ipc.on).toHaveBeenCalledWith(IPC.settingsOpen, expect.any(Function))
    expect(listener).toHaveBeenCalledWith('permissions')
    const receive = ipc.on.mock.calls[0]![1]!
    receive()
    await Promise.resolve()
    receive()
    await Promise.resolve()
    expect(listener).toHaveBeenCalledTimes(2)
    expect(listener).toHaveBeenLastCalledWith('general')
    dispose()
    expect(ipc.removeListener).toHaveBeenCalledWith(IPC.settingsOpen, receive)
  })

  it('does not deliver a pending page after disposal', async () => {
    let resolve!: (value: unknown) => void
    ipc.invoke.mockImplementationOnce(() => new Promise(res => { resolve = res }))
    const listener = vi.fn()
    const dispose = onOpenSettings(listener)
    dispose()
    resolve('general')
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()
  })
})

describe('permissionBridge', () => {
  it('requires a user gesture for requests and settings, not for queries', async () => {
    const gesture = { isActive: false }
    vi.stubGlobal('navigator', { userActivation: gesture })
    ipc.invoke.mockResolvedValue(undefined)
    const bridge = permissionBridge()
    await expect(bridge.query('microphone')).resolves.toBeUndefined()
    expect(ipc.invoke).toHaveBeenCalledWith(IPC.permissionQuery, 'microphone')
    await expect(bridge.request('microphone')).rejects.toThrow('user gesture')
    await expect(bridge.openSettings('microphone')).rejects.toThrow('user gesture')
    gesture.isActive = true
    await expect(bridge.request('microphone')).resolves.toBeUndefined()
    await expect(bridge.openSettings('microphone')).resolves.toBeUndefined()
    expect(ipc.invoke).toHaveBeenCalledWith(IPC.permissionRequest, 'microphone')
    expect(ipc.invoke).toHaveBeenCalledWith(IPC.permissionSettings, 'microphone')
  })
})

describe('syncWindowMaterial', () => {
  it('applies the current material and ignores unsupported values', async () => {
    const dataset: Record<string, string> = {}
    vi.stubGlobal('document', { readyState: 'complete', documentElement: { dataset } })
    vi.stubGlobal('window', { addEventListener: vi.fn() })
    ipc.invoke.mockResolvedValue('transparent')
    syncWindowMaterial()
    await Promise.resolve()
    expect(ipc.on).toHaveBeenCalledWith(IPC.material, expect.any(Function))
    expect(dataset.nextMaterial).toBe('transparent')
    const receive = ipc.on.mock.calls[0]![1]!
    receive({}, 'bogus')
    expect(dataset.nextMaterial).toBe('transparent')
    receive({}, 'off')
    expect(dataset.nextMaterial).toBe('off')
  })

  it('waits for DOMContentLoaded when the document is still loading', () => {
    const addEventListener = vi.fn()
    vi.stubGlobal('document', { readyState: 'loading', documentElement: { dataset: {} } })
    vi.stubGlobal('window', { addEventListener })
    ipc.invoke.mockResolvedValue('off')
    syncWindowMaterial()
    expect(addEventListener).toHaveBeenCalledWith('DOMContentLoaded', expect.any(Function), { once: true })
    expect(ipc.on).not.toHaveBeenCalled()
  })
})

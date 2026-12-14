import { describe, expect, it, vi } from 'vitest'
import { claimDesktopSingleInstance, type DesktopSingleInstanceApplication } from '../src/single-instance.ts'

describe('desktop single-instance ownership', () => {
  it('hands a later launch its arguments, so the owner can act on a link', () => {
    let listener: ((event?: unknown, argv?: string[]) => void) | undefined
    const app = { requestSingleInstanceLock: () => true, quit: vi.fn(), on: (_event: 'second-instance', handler: typeof listener) => { listener = handler } }
    const focus = vi.fn()
    expect(claimDesktopSingleInstance(app, focus, { platform: 'win32', argv: ['DSH Desktop Beta.exe'] })).toBe(true)
    listener?.({}, ['DSH Desktop Beta.exe', 'dsh://v1/tokens/login'])
    expect(focus).toHaveBeenCalledWith(['DSH Desktop Beta.exe', 'dsh://v1/tokens/login'])
  })

  it('honors the existing NSIS quit handoff without focusing or booting the Host', () => {
    let listener: ((event?: unknown, argv?: string[]) => void) | undefined
    const app = { requestSingleInstanceLock: () => true, quit: vi.fn(), on: (_event: 'second-instance', handler: typeof listener) => { listener = handler } }
    const focus = vi.fn()
    expect(claimDesktopSingleInstance(app, focus, { platform: 'win32', argv: ['DSH Desktop Beta.exe'] })).toBe(true)
    listener?.({}, ['DSH Desktop Beta.exe', '--dsh-installer-quit'])
    expect(app.quit).toHaveBeenCalledOnce(); expect(focus).not.toHaveBeenCalled()
    expect(claimDesktopSingleInstance(app, focus, { platform: 'win32', argv: ['DSH Desktop Beta.exe', '--dsh-installer-quit'] })).toBe(false)
    expect(app.quit).toHaveBeenCalledTimes(2)
  })
  it('quits a second process without registering lifecycle work', () => {
    const quit = vi.fn()
    const on = vi.fn()
    const application = {
      requestSingleInstanceLock: () => false,
      quit,
      on,
    } satisfies DesktopSingleInstanceApplication

    expect(claimDesktopSingleInstance(application, vi.fn())).toBe(false)
    expect(quit).toHaveBeenCalledOnce()
    expect(on).not.toHaveBeenCalled()
  })

  it('routes a later launch to the primary process', () => {
    let secondInstance: (() => void) | undefined
    const focus = vi.fn()
    const application = {
      requestSingleInstanceLock: () => true,
      quit: vi.fn(),
      on: vi.fn((_event: 'second-instance', listener: () => void) => { secondInstance = listener }),
    } satisfies DesktopSingleInstanceApplication

    expect(claimDesktopSingleInstance(application, focus)).toBe(true)
    secondInstance?.()
    expect(focus).toHaveBeenCalledOnce()
  })

  it('leaves the windows alone when a launcher only needs the instance running', () => {
    let secondInstance: ((event?: unknown, argv?: string[]) => void) | undefined
    const focus = vi.fn()
    const application = {
      requestSingleInstanceLock: () => true,
      quit: vi.fn(),
      on: vi.fn((_event: 'second-instance', listener: (event?: unknown, argv?: string[]) => void) => { secondInstance = listener }),
    } satisfies DesktopSingleInstanceApplication

    expect(claimDesktopSingleInstance(application, focus)).toBe(true)
    secondInstance?.({}, ['/Applications/DSH Desktop Beta.app/Contents/MacOS/DSH Desktop Beta', '--next-background'])
    expect(focus).not.toHaveBeenCalled()
    expect(application.quit).not.toHaveBeenCalled()
  })

  it('leaves the windows alone when another process only probes the version', () => {
    let listener: ((event?: unknown, argv?: string[]) => void) | undefined
    const app = { requestSingleInstanceLock: () => true, quit: vi.fn(), on: (_event: 'second-instance', handler: typeof listener) => { listener = handler } }
    const focus = vi.fn()
    expect(claimDesktopSingleInstance(app, focus, { platform: 'win32', argv: ['DSH Desktop Beta.exe'] })).toBe(true)
    listener?.({}, ['DSH Desktop Beta.exe', '--version'])
    expect(focus).not.toHaveBeenCalled()
    expect(app.quit).not.toHaveBeenCalled()
  })
})

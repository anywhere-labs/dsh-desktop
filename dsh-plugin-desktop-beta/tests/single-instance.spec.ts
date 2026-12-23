import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  claimDesktopSingleInstance,
  desktopNonGuiRequest,
  handleDesktopNonGuiRequest,
  type DesktopSingleInstanceApplication,
} from '../src/single-instance.ts'

describe('desktop non-GUI request classification', () => {
  it('recognizes version and help probes without stealing Linux dsh CLI or installer handoffs', () => {
    for (const flag of ['--version', '-v', '-V']) {
      expect(desktopNonGuiRequest(['DSH Desktop Beta.exe', flag], 'win32', { packaged: true })).toBe('version')
      expect(desktopNonGuiRequest(['/opt/dsh-plugin-desktop-beta', '--no-sandbox', flag], 'linux', { packaged: true })).toBe('version')
    }
    for (const flag of ['--help', '-h']) {
      expect(desktopNonGuiRequest(['DSH Desktop Beta.exe', flag], 'win32', { packaged: true })).toBe('help')
    }
    // Chromium switches (like --v=1) and arguments after `--` are never version/help probes.
    expect(desktopNonGuiRequest(['DSH Desktop Beta.exe', '--v=1'], 'win32', { packaged: true })).toBeUndefined()
    expect(desktopNonGuiRequest(['DSH Desktop Beta.exe', '--', '--version'], 'win32', { packaged: true })).toBeUndefined()
    expect(desktopNonGuiRequest(['DSH Desktop Beta.exe', 'dsh://v1/tokens/login'], 'win32', { packaged: true })).toBeUndefined()
    expect(desktopNonGuiRequest(['DSH Desktop Beta.exe', 'dsh://v1/open/example.js'], 'win32', { packaged: true })).toBeUndefined()
    expect(desktopNonGuiRequest(['DSH Desktop Beta.exe', '--next-background'], 'win32', { packaged: true })).toBeUndefined()
    expect(desktopNonGuiRequest(['DSH Desktop Beta.exe', '--dsh-installer-quit'], 'win32', { packaged: true })).toBeUndefined()
    // Linux `<app> dsh --version` must still reach `execDshCommand`.
    expect(desktopNonGuiRequest(['/opt/dsh-plugin-desktop-beta', 'dsh', '--version'], 'linux', { packaged: true })).toBeUndefined()
    expect(desktopNonGuiRequest(['/opt/dsh-plugin-desktop-beta', '--no-sandbox', 'dsh', '--help'], 'linux', { packaged: true })).toBeUndefined()
  })

  it('detects accidental background Node re-entry ahead of `--version` while preserving unpackaged entry paths', () => {
    expect(desktopNonGuiRequest(['DSH Desktop Beta.exe', 'C:\\app\\stdio.js', '--version'], 'win32', { packaged: true })).toBe('background-node')
    expect(desktopNonGuiRequest(['DSH Desktop Beta.exe', 'C:\\app\\pnpm.mjs', 'install'], 'win32', { packaged: true })).toBe('background-node')
    expect(desktopNonGuiRequest(['DSH Desktop Beta.exe', '--require', 'C:\\runtime\\preload.cjs'], 'win32', { packaged: true })).toBe('background-node')
    expect(desktopNonGuiRequest(['DSH Desktop Beta.exe', '--import=file:///runtime/preload.mjs'], 'win32', { packaged: true })).toBe('background-node')
    expect(desktopNonGuiRequest(['DSH Desktop Beta.exe', '--expose-internals', 'desktop-cli.js'], 'win32', { packaged: true })).toBe('background-node')
    // Unpackaged Electron and Node/Vitest worker runs pass their entry directory or `.js` worker script first.
    expect(desktopNonGuiRequest(['electron.exe', 'D:\\repo\\dsh-plugin-desktop-beta\\lib\\main.js'], 'win32', { packaged: false, defaultApp: true })).toBeUndefined()
    expect(desktopNonGuiRequest(['electron.exe', '--allow-file-access-from-files', 'D:\\repo\\dsh-plugin-desktop-beta\\lib\\main.js'], 'win32', { packaged: false, defaultApp: true })).toBeUndefined()
    expect(desktopNonGuiRequest(['node', '/repo/node_modules/vitest/dist/workers/forks.js'], 'linux', { packaged: false, defaultApp: false })).toBeUndefined()
    expect(desktopNonGuiRequest(['node', '--import=file:///vitest/loader.mjs', '/repo/node_modules/vitest/dist/workers/forks.js'], 'linux', { packaged: false, defaultApp: false })).toBeUndefined()
    expect(desktopNonGuiRequest(['electron.exe', 'D:\\repo\\dsh-plugin-desktop-beta', '--version'], 'win32', { packaged: false, defaultApp: true })).toBe('version')
    expect(desktopNonGuiRequest(['electron.exe', 'D:\\repo\\dsh-plugin-desktop-beta', 'C:\\fake\\stdio.js', '--version'], 'win32', { packaged: false, defaultApp: true })).toBe('background-node')
  })

  it('answers version/help with exit 0 and refuses background Node re-entry with exit 1', () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const exit = vi.fn()
    handleDesktopNonGuiRequest('version', { productName: 'DSH Desktop Beta', version: '2.0.28-beta.1', writeStdout: text => stdout.push(text), writeStderr: text => stderr.push(text), exit })
    expect(stdout).toEqual(['DSH Desktop Beta 2.0.28-beta.1\n'])
    expect(stderr).toEqual([])
    expect(exit).toHaveBeenCalledWith(0)

    stdout.length = 0; exit.mockClear()
    handleDesktopNonGuiRequest('help', { productName: 'DSH Desktop Beta', version: '2.0.28-beta.1', writeStdout: text => stdout.push(text), writeStderr: text => stderr.push(text), exit })
    expect(stdout.join('')).toContain('DSH Desktop Beta 2.0.28-beta.1')
    expect(stdout.join('')).toContain('--version')
    expect(exit).toHaveBeenCalledWith(0)

    stdout.length = 0; stderr.length = 0; exit.mockClear()
    handleDesktopNonGuiRequest('background-node', { productName: 'DSH Desktop Beta', version: '2.0.28-beta.1', writeStdout: text => stdout.push(text), writeStderr: text => stderr.push(text), exit })
    expect(stdout).toEqual([])
    expect(stderr.join('')).toContain('ELECTRON_RUN_AS_NODE=1')
    expect(exit).toHaveBeenCalledWith(1)
  })
})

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

    expect(claimDesktopSingleInstance(application, vi.fn(), { platform: 'win32', argv: ['DSH Desktop Beta.exe'] })).toBe(false)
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

    expect(claimDesktopSingleInstance(application, focus, { platform: 'win32', argv: ['DSH Desktop Beta.exe'] })).toBe(true)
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

    expect(claimDesktopSingleInstance(application, focus, { platform: 'darwin', argv: ['/Applications/DSH Desktop Beta.app/Contents/MacOS/DSH Desktop Beta'] })).toBe(true)
    secondInstance?.({}, ['/Applications/DSH Desktop Beta.app/Contents/MacOS/DSH Desktop Beta', '--next-background'])
    expect(focus).not.toHaveBeenCalled()
    expect(application.quit).not.toHaveBeenCalled()
  })

  it('ignores non-GUI probes and background Node re-entry on both cold launch and second-instance (#1914)', () => {
    let listener: ((event?: unknown, argv?: string[]) => void) | undefined
    const requestSingleInstanceLock = vi.fn(() => true)
    const app = {
      requestSingleInstanceLock,
      quit: vi.fn(),
      on: (_event: 'second-instance', handler: typeof listener) => { listener = handler },
    }
    const focus = vi.fn()

    // Cold-launch probe must never even claim the single-instance lock or boot the app.
    for (const argv of [
      ['DSH Desktop Beta.exe', '--version'],
      ['DSH Desktop Beta.exe', '-v'],
      ['DSH Desktop Beta.exe', '--help'],
      ['DSH Desktop Beta.exe', 'C:\\app\\stdio.js', '--version'],
    ]) {
      expect(claimDesktopSingleInstance(app, focus, { platform: 'win32', argv })).toBe(false)
    }
    expect(requestSingleInstanceLock).not.toHaveBeenCalled()
    expect(app.quit).toHaveBeenCalledTimes(4)
    app.quit.mockClear()

    // Running owner must leave windows alone if an older binary or external probe sends second-instance.
    expect(claimDesktopSingleInstance(app, focus, { platform: 'win32', argv: ['DSH Desktop Beta.exe'] })).toBe(true)
    for (const argv of [
      ['DSH Desktop Beta.exe', '--version'],
      ['DSH Desktop Beta.exe', '--allow-file-access-from-files', '--version'],
      ['DSH Desktop Beta.exe', '-v'],
      ['DSH Desktop Beta.exe', '-V'],
      ['DSH Desktop Beta.exe', '--help'],
      ['DSH Desktop Beta.exe', '-h'],
      ['DSH Desktop Beta.exe', 'C:\\app\\stdio.js', '--version'],
      ['DSH Desktop Beta.exe', '--require', 'C:\\runtime\\preload.cjs'],
    ]) {
      listener?.({}, argv)
    }
    expect(focus).not.toHaveBeenCalled()
    expect(app.quit).not.toHaveBeenCalled()
  })

  it('handles non-GUI requests in main.ts before elevation checks, data-directory setup, and single-instance lock', () => {
    const main = readFileSync(resolve(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8')
    const nonGui = main.indexOf('const nonGuiRequest = desktopNonGuiRequest(')
    const lowIntegrity = main.indexOf('lowIntegrityAtStartup(')
    const deElevate = main.indexOf('deElevateAtStartup(')
    const privateDir = main.indexOf('privateDirectory(normalElectronData)')
    const singleInstance = main.indexOf('claimDesktopSingleInstance(')

    expect(nonGui).toBeGreaterThan(0)
    expect(nonGui).toBeLessThan(lowIntegrity)
    expect(nonGui).toBeLessThan(deElevate)
    expect(nonGui).toBeLessThan(privateDir)
    expect(nonGui).toBeLessThan(singleInstance)
  })

  it('forwards launch metadata and second-instance additionalData for Linux AppImage adoption', () => {
    let listener: ((event?: unknown, argv?: string[], workingDirectory?: string, additionalData?: unknown) => void) | undefined
    const requestSingleInstanceLock = vi.fn(() => true)
    const app = {
      requestSingleInstanceLock,
      quit: vi.fn(),
      on: (_event: 'second-instance', handler: typeof listener) => { listener = handler },
    }
    const focus = vi.fn()
    const launch = { appVersion: '2.0.25-beta.1', appImagePath: '/home/u/Apps/DSH.AppImage' }
    expect(claimDesktopSingleInstance(app, focus, { platform: 'linux', argv: ['/home/u/Apps/DSH.AppImage'], launch })).toBe(true)
    expect(requestSingleInstanceLock).toHaveBeenCalledWith(launch)
    const moved = { appVersion: '2.0.25-beta.1', appImagePath: '/home/u/Moved/DSH.AppImage' }
    listener?.({}, ['/home/u/Moved/DSH.AppImage'], '/home/u', moved)
    expect(focus).toHaveBeenCalledWith(['/home/u/Moved/DSH.AppImage'], moved)
    // Background and version probes still do not forward to focusOwner.
    focus.mockClear()
    listener?.({}, ['/home/u/Moved/DSH.AppImage', '--next-background'], '/home/u', moved)
    listener?.({}, ['/home/u/Moved/DSH.AppImage', '--version'], '/home/u', moved)
    expect(focus).not.toHaveBeenCalled()
  })
})

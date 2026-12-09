import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createSafeRuntimeHome, prepareSafeElectronData, safeModeHostEnvironment } from '../src/safe-mode.ts'

const cleanup: string[] = []
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true })
})

it('prepares Safe Mode Electron state under normalElectronData when healthy and falls back on error or preference', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'safe-mode-electron-')))
  cleanup.push(root)
  const normalElectronData = join(root, 'electron-user-data')
  mkdirSync(normalElectronData, { recursive: true })

  const primary = prepareSafeElectronData(normalElectronData)
  expect(primary).toEqual({ directory: join(normalElectronData, 'safe-mode'), fallback: false })
  expect(existsSync(primary.directory)).toBe(true)

  const tempBase = join(root, 'temp')
  mkdirSync(tempBase, { recursive: true })
  const locked = prepareSafeElectronData(normalElectronData, {
    cleanup: () => { throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }) },
    tempRoot: () => tempBase,
  })
  expect(locked.fallback).toBe(true)
  expect(locked.directory.startsWith(tempBase + sep)).toBe(true)
  expect(basename(locked.directory).startsWith('dsh-safe-electron-')).toBe(true)
  expect(locked.warning).toContain('EBUSY: resource busy or locked')
  expect(existsSync(locked.directory)).toBe(true)

  const mkdirError = prepareSafeElectronData(normalElectronData, {
    cleanup: () => false,
    mkdirPrivate: () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }) },
    tempRoot: () => tempBase,
  })
  expect(mkdirError.fallback).toBe(true)
  expect(mkdirError.warning).toContain('EACCES: permission denied')

  const preferred = prepareSafeElectronData(normalElectronData, {
    preferFallback: true,
    tempRoot: () => tempBase,
  })
  expect(preferred.fallback).toBe(true)
  expect(preferred.warning).toBeUndefined()
  expect(preferred.directory.startsWith(tempBase + sep)).toBe(true)
})

it('creates Safe Mode runtime home outside recoveryDir and falls back only when tmpdir fails', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'safe-mode-runtime-')))
  cleanup.push(root)
  const recoveryDir = join(root, 'home', 'recovery')

  const primary = createSafeRuntimeHome(recoveryDir)
  cleanup.push(primary.directory)
  expect(primary.warning).toBeUndefined()
  expect(primary.directory.startsWith(realpathSync(tmpdir()) + sep)).toBe(true)
  expect(basename(primary.directory).startsWith('dsh-safe-runtime-')).toBe(true)
  expect(primary.directory.startsWith(join(root, 'home') + sep)).toBe(false)
  expect(existsSync(primary.directory)).toBe(true)

  const fallback = createSafeRuntimeHome(recoveryDir, {
    tempRoot: () => { throw new Error('TMPDIR unavailable') },
  })
  expect(fallback.warning).toContain('TMPDIR unavailable')
  expect(fallback.directory.startsWith(recoveryDir + sep)).toBe(true)
  expect(basename(fallback.directory).startsWith('safe-runtime-')).toBe(true)
  expect(existsSync(fallback.directory)).toBe(true)
})

it('strips toxic Node, DSH, test runner, and proxy environment variables for Safe Mode Host', () => {
  const filtered = safeModeHostEnvironment({
    PATH: '/usr/bin',
    Path: 'C:\\Windows\\System32',
    HOME: '/Users/test',
    USERPROFILE: 'C:\\Users\\test',
    SYSTEMROOT: 'C:\\Windows',
    LANG: 'zh_CN.UTF-8',
    NODE_OPTIONS: '--require /evil/preload.js',
    node_path: '/bad/modules',
    NODE_EXTRA_CA_CERTS: '/bad/ca.pem',
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
    DSH_HOME: '/bad/dsh',
    dsh_api_key: 'secret',
    HTTP_PROXY: 'http://127.0.0.1:9999',
    https_proxy: 'http://127.0.0.1:9999',
    ALL_PROXY: 'socks5://127.0.0.1:1080',
    no_proxy: '*',
    TS_NODE_PROJECT: '/bad/tsconfig.json',
    VITEST: 'true',
    VITEST_POOL_ID: '1',
  })

  expect(filtered).toEqual({
    PATH: '/usr/bin',
    Path: 'C:\\Windows\\System32',
    HOME: '/Users/test',
    USERPROFILE: 'C:\\Users\\test',
    SYSTEMROOT: 'C:\\Windows',
    LANG: 'zh_CN.UTF-8',
  })
})

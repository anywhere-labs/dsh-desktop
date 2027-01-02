import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createSafeRuntimeHome, prepareSafeElectronData, safeModeHostEnvironment, sweepStaleSafeModeDirectories } from '../src/safe-mode.ts'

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

it('sweeps only stale Safe Mode directories owned by this home whose processes have exited', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'safe-mode-sweep-')))
  cleanup.push(root)
  const tempBase = join(root, 'temp')
  const owner = join(root, 'owner-home')
  const otherOwner = join(root, 'other-home')
  const recoveryDir = join(owner, 'recovery')
  mkdirSync(tempBase, { recursive: true })
  mkdirSync(recoveryDir, { recursive: true })

  const deadPid = 999_001
  const livePid = process.pid

  const staleElectron = prepareSafeElectronData(join(owner, 'electron-user-data'), {
    preferFallback: true,
    tempRoot: () => tempBase,
    owner,
    pid: deadPid,
  }).directory
  const excludedElectron = prepareSafeElectronData(join(owner, 'electron-user-data'), {
    preferFallback: true,
    tempRoot: () => tempBase,
    owner,
    pid: deadPid,
  }).directory
  const liveElectron = prepareSafeElectronData(join(owner, 'electron-user-data'), {
    preferFallback: true,
    tempRoot: () => tempBase,
    owner,
    pid: livePid,
  }).directory
  const otherElectron = prepareSafeElectronData(join(otherOwner, 'electron-user-data'), {
    preferFallback: true,
    tempRoot: () => tempBase,
    owner: otherOwner,
    pid: deadPid,
  }).directory
  const staleRuntime = createSafeRuntimeHome(recoveryDir, {
    tempRoot: () => tempBase,
    owner,
    pid: deadPid,
  }).directory
  const fallbackRuntime = createSafeRuntimeHome(recoveryDir, {
    tempRoot: () => { throw new Error('tmpdir unavailable') },
    owner,
    pid: deadPid,
  }).directory
  const legacyFallbackRuntime = join(recoveryDir, 'safe-runtime-legacy')
  mkdirSync(legacyFallbackRuntime, { recursive: true })

  const unmarkedTemp = join(tempBase, 'dsh-safe-electron-unmarked')
  mkdirSync(unmarkedTemp, { recursive: true })
  const symlinkTarget = join(root, 'outside-target')
  mkdirSync(symlinkTarget, { recursive: true })
  const linkedTemp = join(tempBase, 'dsh-safe-electron-symlink')
  symlinkSync(symlinkTarget, linkedTemp, process.platform === 'win32' ? 'junction' : 'dir')

  const swept = sweepStaleSafeModeDirectories({
    owner,
    recoveryDir,
    exclude: [excludedElectron],
    tempRoot: () => tempBase,
    isAlive: pid => pid === livePid,
  })

  expect(swept.warnings).toEqual([])
  expect(new Set(swept.removed)).toEqual(new Set([staleElectron, staleRuntime, fallbackRuntime, legacyFallbackRuntime]))
  expect(existsSync(staleElectron)).toBe(false)
  expect(existsSync(staleRuntime)).toBe(false)
  expect(existsSync(fallbackRuntime)).toBe(false)
  expect(existsSync(legacyFallbackRuntime)).toBe(false)

  expect(existsSync(excludedElectron)).toBe(true)
  expect(existsSync(liveElectron)).toBe(true)
  expect(existsSync(otherElectron)).toBe(true)
  expect(existsSync(unmarkedTemp)).toBe(true)
  expect(existsSync(linkedTemp)).toBe(true)
  expect(existsSync(symlinkTarget)).toBe(true)
})

it('collects warnings without failing when a stale Safe Mode directory stays locked', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'safe-mode-sweep-locked-')))
  cleanup.push(root)
  const tempBase = join(root, 'temp')
  const owner = join(root, 'owner-home')
  mkdirSync(tempBase, { recursive: true })

  const lockedDir = prepareSafeElectronData(join(owner, 'electron-user-data'), {
    preferFallback: true,
    tempRoot: () => tempBase,
    owner,
    pid: 999_001,
  }).directory
  const removableDir = createSafeRuntimeHome(join(owner, 'recovery'), {
    tempRoot: () => tempBase,
    owner,
    pid: 999_001,
  }).directory

  const removed: string[] = []
  const swept = sweepStaleSafeModeDirectories({
    owner,
    tempRoot: () => tempBase,
    isAlive: () => false,
    cleanup: path => {
      if (path === lockedDir) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      rmSync(path, { recursive: true, force: true })
      removed.push(path)
      return true
    },
  })

  expect(removed).toEqual([removableDir])
  expect(swept.removed).toEqual([removableDir])
  expect(swept.warnings).toHaveLength(1)
  expect(swept.warnings[0]).toContain('EBUSY: resource busy or locked')
  expect(existsSync(lockedDir)).toBe(true)
  expect(existsSync(removableDir)).toBe(false)
})

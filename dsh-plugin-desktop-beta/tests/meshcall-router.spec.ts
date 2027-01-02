import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
  MESHCALL_ROUTER_ENV,
  archivedMeshcallRouterBinary,
  configureArchivedMeshcallRouter,
  installMeshcallRouterResolution,
} from '../src/host/meshcall-router.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function writePackage(base: string, name: string): string {
  const dir = join(base, 'node_modules', ...name.split('/'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0' }))
  return dir
}

it('resolves archived meshcall-router platform packages to app.asar.unpacked without setting MESHCALL_ROUTER_BINARY', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-meshcall-hook-')))
  roots.push(root)
  const runtimeDir = join(root, 'app.asar')
  const unpackedDir = join(root, 'app.asar.unpacked')
  mkdirSync(runtimeDir, { recursive: true })
  writeFileSync(join(runtimeDir, 'package.json'), JSON.stringify({ name: 'desktop-test', version: '0.0.0' }))
  const archivedMeshcall = writePackage(runtimeDir, 'meshcall')
  const platformPkg = `meshcall-router-${process.platform}-${process.arch}`
  writePackage(runtimeDir, platformPkg)
  const unpackedPlatform = writePackage(unpackedDir, platformPkg)
  const nestedBridge = writePackage(runtimeDir, '@agents-anywhere/dsh-agent-bridge')
  const nestedMeshcall = writePackage(nestedBridge, 'meshcall')
  writePackage(nestedMeshcall, platformPkg)
  const unpackedNestedPlatform = writePackage(join(unpackedDir, 'node_modules', '@agents-anywhere', 'dsh-agent-bridge', 'node_modules', 'meshcall'), platformPkg)

  const prevEnv = process.env[MESHCALL_ROUTER_ENV]
  delete process.env[MESHCALL_ROUTER_ENV]
  const hooks = installMeshcallRouterResolution(runtimeDir)
  try {
    expect(hooks).toBeDefined()
    expect(process.env[MESHCALL_ROUTER_ENV]).toBeUndefined()
    expect(createRequire(join(archivedMeshcall, 'package.json')).resolve(`${platformPkg}/package.json`))
      .toBe(join(unpackedPlatform, 'package.json'))
    expect(createRequire(join(nestedMeshcall, 'package.json')).resolve(`${platformPkg}/package.json`))
      .toBe(join(unpackedNestedPlatform, 'package.json'))
    // Non-router packages remain inside app.asar.
    expect(createRequire(join(runtimeDir, 'package.json')).resolve('meshcall/package.json'))
      .toBe(join(archivedMeshcall, 'package.json'))
  } finally {
    hooks?.deregister()
    if (prevEnv === undefined) delete process.env[MESHCALL_ROUTER_ENV]
    else process.env[MESHCALL_ROUTER_ENV] = prevEnv
  }
})

it('skips hook installation for physical runtimes', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-meshcall-physical-')))
  roots.push(root)
  expect(installMeshcallRouterResolution(root)).toBeUndefined()
})

it('points MESHCALL_ROUTER_BINARY at the unpacked platform package inside an archived runtime', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-meshcall-router-')))
  roots.push(root)
  const runtimeDir = join(root, 'app.asar')
  mkdirSync(runtimeDir, { recursive: true })
  writeFileSync(join(runtimeDir, 'package.json'), JSON.stringify({ name: 'desktop-test', version: '0.0.0' }))
  writePackage(runtimeDir, 'meshcall')
  writePackage(runtimeDir, 'meshcall-router-darwin-arm64')
  writePackage(runtimeDir, 'meshcall-router-win32-x64')

  const env: NodeJS.ProcessEnv = {}
  const configured = configureArchivedMeshcallRouter(runtimeDir, env, 'darwin', 'arm64')
  const expectedDarwin = join(root, 'app.asar.unpacked', 'node_modules', 'meshcall-router-darwin-arm64', 'bin', 'meshcall-router')
  expect(configured).toBe(expectedDarwin)
  expect(env[MESHCALL_ROUTER_ENV]).toBe(expectedDarwin)

  const expectedWin32 = join(root, 'app.asar.unpacked', 'node_modules', 'meshcall-router-win32-x64', 'bin', 'meshcall-router.exe')
  expect(archivedMeshcallRouterBinary(join(runtimeDir, 'package.json'), 'win32', 'x64')).toBe(expectedWin32)
})

it('resolves meshcall-router nested under @agents-anywhere/dsh-agent-bridge and meshcall', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-meshcall-nested-')))
  roots.push(root)
  const runtimeDir = join(root, 'app.asar')
  mkdirSync(runtimeDir, { recursive: true })
  writeFileSync(join(runtimeDir, 'package.json'), JSON.stringify({ name: 'desktop-test', version: '0.0.0' }))
  const bridge = writePackage(runtimeDir, '@agents-anywhere/dsh-agent-bridge')
  const meshcall = writePackage(bridge, 'meshcall')
  writePackage(meshcall, 'meshcall-router-linux-x64')

  const expected = join(
    root,
    'app.asar.unpacked',
    'node_modules',
    '@agents-anywhere',
    'dsh-agent-bridge',
    'node_modules',
    'meshcall',
    'node_modules',
    'meshcall-router-linux-x64',
    'bin',
    'meshcall-router',
  )
  expect(archivedMeshcallRouterBinary(join(runtimeDir, 'package.json'), 'linux', 'x64')).toBe(expected)
})

it('leaves physical runtimes, existing overrides, and missing platform packages untouched', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-meshcall-skip-')))
  roots.push(root)

  const physicalDir = join(root, 'physical')
  mkdirSync(physicalDir, { recursive: true })
  writeFileSync(join(physicalDir, 'package.json'), JSON.stringify({ name: 'desktop-test', version: '0.0.0' }))
  writePackage(physicalDir, 'meshcall')
  writePackage(physicalDir, 'meshcall-router-darwin-arm64')

  const physicalEnv: NodeJS.ProcessEnv = {}
  expect(configureArchivedMeshcallRouter(physicalDir, physicalEnv, 'darwin', 'arm64')).toBeUndefined()
  expect(physicalEnv[MESHCALL_ROUTER_ENV]).toBeUndefined()

  const archivedDir = join(root, 'app.asar')
  mkdirSync(archivedDir, { recursive: true })
  writeFileSync(join(archivedDir, 'package.json'), JSON.stringify({ name: 'desktop-test', version: '0.0.0' }))
  writePackage(archivedDir, 'meshcall')

  const missingEnv: NodeJS.ProcessEnv = {}
  expect(configureArchivedMeshcallRouter(archivedDir, missingEnv, 'darwin', 'arm64')).toBeUndefined()
  expect(missingEnv[MESHCALL_ROUTER_ENV]).toBeUndefined()

  writePackage(archivedDir, 'meshcall-router-darwin-arm64')
  const presetEnv: NodeJS.ProcessEnv = { [MESHCALL_ROUTER_ENV]: '/custom/meshcall-router' }
  expect(configureArchivedMeshcallRouter(archivedDir, presetEnv, 'darwin', 'arm64')).toBeUndefined()
  expect(presetEnv[MESHCALL_ROUTER_ENV]).toBe('/custom/meshcall-router')
})

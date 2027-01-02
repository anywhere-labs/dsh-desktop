/** Build and verify the Windows application capture helper of `@deepseek-ai/dsh-app-cast`. */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { nextRuntimeFileExclusion } from '../../scripts/runtime-file-policy.ts'
import { OFFICIAL_CUA_UNPACKED } from '../../scripts/upstream-family.ts'
import {
  appCastNativeExclusion, appCastWindowsHelperRoot, parseDeveloperEnvironment, prepareAppCastWindowsNative, vcvarsallTarget,
  verifyAppCastWindowsHelper, withAppCastMsvcFlags, type RunAppCastBuild,
} from '../../scripts/upstream-family/app-cast-windows-native.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const BUNDLE = '@deepseek-ai/dsh-web-app'
const APP_CAST = '@deepseek-ai/dsh-app-cast'
const LIBREOFFICE_KIT = '@deepseek-ai/libreoffice-kit'

function temporary(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(root)
  return root
}

function write(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function pe(machine: number): Buffer {
  const data = Buffer.alloc(0x200)
  data.write('MZ', 0, 'ascii')
  data.writeUInt32LE(0x80, 0x3c)
  data.write('PE\0\0', 0x80, 'ascii')
  data.writeUInt16LE(machine, 0x84)
  data.writeUInt16LE(0xf0, 0x94)
  data.writeUInt16LE(0x20b, 0x98)
  return data
}

function desktop(options: { bundle?: boolean; appCast?: boolean; kitVersion?: string } = {}): { root: string; sdkRoot: string } {
  const root = temporary('desktop-app-cast-win-')
  const bundle = options.bundle ?? true
  const kitVersion = options.kitVersion ?? '0.2.5'
  write(join(root, 'package.json'), JSON.stringify({ name: 'dsh-desktop-next', dependencies: bundle ? { [BUNDLE]: '0.3.0-rc.4' } : {} }))
  if (bundle) write(join(root, 'node_modules', BUNDLE, 'package.json'), JSON.stringify({ name: BUNDLE, version: '0.3.0-rc.4' }))
  if (bundle && (options.appCast ?? true)) {
    write(join(root, 'node_modules', APP_CAST, 'package.json'), JSON.stringify({ name: APP_CAST, version: '0.3.0-rc.4' }))
    write(join(root, 'node_modules', APP_CAST, 'native', 'build.mjs'), '// build.mjs\n')
    write(join(root, 'node_modules', APP_CAST, 'native', 'windows', 'Main.cpp'), 'int main() { return 0; }\n')
  }
  const sdkRoot = join(root, 'node_modules', LIBREOFFICE_KIT, 'frame-forwarding')
  write(join(root, 'node_modules', LIBREOFFICE_KIT, 'package.json'), JSON.stringify({
    name: LIBREOFFICE_KIT, version: kitVersion,
    exports: { './package.json': './package.json', './frame-forwarding/sdk': './frame-forwarding/sdk.json' },
  }))
  write(join(sdkRoot, 'sdk.json'), JSON.stringify({
    version: kitVersion,
    header: 'include/dsh_frame_forwarding.h',
    sources: ['src/transport.cc', 'src/producer.cc'],
    buildSources: ['include/dsh_frame_forwarding.h', 'src/transport.h', 'src/transport.cc', 'src/producer.cc'],
    staticLibraries: {
      'win32-x64': 'prebuilds/win32-x64/dsh_frame_forwarding_sdk.lib',
      'win32-arm64': 'prebuilds/win32-arm64/dsh_frame_forwarding_sdk.lib',
    },
  }))
  write(join(sdkRoot, 'LICENSE'), 'MIT\n')
  write(join(sdkRoot, 'include', 'dsh_frame_forwarding.h'), '// header\n')
  write(join(sdkRoot, 'src', 'transport.h'), '// transport header\n')
  write(join(sdkRoot, 'src', 'transport.cc'), '// transport source\n')
  write(join(sdkRoot, 'src', 'producer.cc'), '// producer source\n')
  write(join(sdkRoot, 'prebuilds', 'win32-x64', 'dsh_frame_forwarding_sdk.lib'), 'x64-lib')
  write(join(sdkRoot, 'prebuilds', 'win32-arm64', 'dsh_frame_forwarding_sdk.lib'), 'arm64-lib')
  return { root, sdkRoot }
}

function writeHelperBundle(directory: string, arch: 'x64' | 'arm64', bytes: Buffer, sdkVersion: string, options: { license?: boolean; record?: Record<string, unknown> } = {}): string {
  const exe = join(directory, 'dsh-app-cast-helper.exe')
  write(exe, bytes)
  if (options.license ?? true) write(join(directory, 'dsh-app-cast-helper.LICENSE'), 'MIT\n')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  write(join(directory, 'dsh-app-cast-helper.json'), `${JSON.stringify(options.record ?? { platform: `win32-${arch}`, sha256, sdk: sdkVersion })}\n`)
  return exe
}

function builder(product: (arch: 'x64' | 'arm64') => Buffer = arch => pe(arch === 'arm64' ? 0xaa64 : 0x8664), sdkVersion = '0.2.5') {
  return vi.fn<RunAppCastBuild>((_script, args, arch) => {
    const out = args[args.indexOf('--output-directory') + 1]!
    writeHelperBundle(out, arch, product(arch), sdkVersion)
  })
}

it('selects vcvarsall target architecture and parses environment output after the marker', () => {
  expect(vcvarsallTarget('x64', 'x64')).toBe('x64')
  expect(vcvarsallTarget('x64', 'arm64')).toBe('x64_arm64')
  expect(vcvarsallTarget('arm64', 'x64')).toBe('arm64_x64')
  expect(parseDeveloperEnvironment('banner\r\n--- dsh app-cast native build environment --- \r\nVSCMD_ARG_TGT_ARCH=x64\r\nPATH=C:\\bin;C:\\cl\r\n'))
    .toEqual({ VSCMD_ARG_TGT_ARCH: 'x64', PATH: 'C:\\bin;C:\\cl' })
  expect(() => parseDeveloperEnvironment('no marker here')).toThrow(/printed no environment/u)
})

it('appends the MSVC coroutine deprecation silence flag to CL without clobbering existing flags', () => {
  expect(withAppCastMsvcFlags({ PATH: 'C:\\cl' }))
    .toEqual({ PATH: 'C:\\cl', CL: '/D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS' })
  expect(withAppCastMsvcFlags({ cl: '/WX' }))
    .toEqual({ cl: '/WX /D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS' })
  const already = { CL: '/O2 /D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS' }
  expect(withAppCastMsvcFlags(already)).toBe(already)
})

it('builds, caches, invalidates on source or LibreOffice Kit SDK change, and installs into native/bin/win32-<arch>', () => {
  const { root, sdkRoot } = desktop()
  let marker = 1
  const run = builder(() => Buffer.concat([pe(0x8664), Buffer.from(`v${String(marker)}`)]))
  // Omit options.sdkRoot on the first call to exercise strict package "exports" resolution of @deepseek-ai/libreoffice-kit.
  const [helper] = prepareAppCastWindowsNative(root, ['x64'], run, { toolchainId: 'msvc-1' })
  expect(run).toHaveBeenCalledTimes(1)
  expect(helper).toBe(join(root, 'node_modules', APP_CAST, 'native', 'bin', 'win32-x64', 'dsh-app-cast-helper.exe'))
  expect(existsSync(join(dirname(helper!), 'dsh-app-cast-helper.json'))).toBe(true)
  expect(existsSync(join(dirname(helper!), 'dsh-app-cast-helper.LICENSE'))).toBe(true)

  // Unchanged inputs reuse the cache even if installed native/bin was wiped.
  marker = 2
  rmSync(join(root, 'node_modules', APP_CAST, 'native', 'bin'), { recursive: true, force: true })
  expect(prepareAppCastWindowsNative(root, ['x64'], run, { sdkRoot, toolchainId: 'msvc-1' })).toEqual([helper])
  expect(run).toHaveBeenCalledTimes(1)
  expect(readFileSync(helper!).subarray(-2).toString('utf8')).toBe('v1')

  // Modifying Windows C++ source invalidates the cache.
  write(join(root, 'node_modules', APP_CAST, 'native', 'windows', 'Main.cpp'), 'int main() { return 1; }\n')
  prepareAppCastWindowsNative(root, ['x64'], run, { sdkRoot, toolchainId: 'msvc-1' })
  expect(run).toHaveBeenCalledTimes(2)
  expect(readFileSync(helper!).subarray(-2).toString('utf8')).toBe('v2')

  // Updating the LibreOffice Kit static library invalidates the cache.
  marker = 3
  write(join(sdkRoot, 'prebuilds', 'win32-x64', 'dsh_frame_forwarding_sdk.lib'), 'x64-lib-v2')
  prepareAppCastWindowsNative(root, ['x64'], run, { sdkRoot, toolchainId: 'msvc-1' })
  expect(run).toHaveBeenCalledTimes(3)
  expect(readFileSync(helper!).subarray(-2).toString('utf8')).toBe('v3')

  // Changing toolchain identity invalidates the cache.
  marker = 4
  prepareAppCastWindowsNative(root, ['x64'], run, { sdkRoot, toolchainId: 'msvc-2' })
  expect(run).toHaveBeenCalledTimes(4)
  expect(readFileSync(helper!).subarray(-2).toString('utf8')).toBe('v4')
})

it('invalidates the win32-arm64 cache when LibreOffice Kit sdk.sources or source headers change', () => {
  const { root, sdkRoot } = desktop()
  let marker = 1
  const run = builder(() => Buffer.concat([pe(0xaa64), Buffer.from(`a${String(marker)}`)]))
  const [helper] = prepareAppCastWindowsNative(root, ['arm64'], run, { sdkRoot, toolchainId: 'msvc-arm64-1' })
  expect(run).toHaveBeenCalledTimes(1)
  expect(readFileSync(helper!).subarray(-2).toString('utf8')).toBe('a1')

  // Unchanged inputs reuse the cache even if installed native/bin was wiped.
  marker = 2
  rmSync(join(root, 'node_modules', APP_CAST, 'native', 'bin'), { recursive: true, force: true })
  prepareAppCastWindowsNative(root, ['arm64'], run, { sdkRoot, toolchainId: 'msvc-arm64-1' })
  expect(run).toHaveBeenCalledTimes(1)
  expect(readFileSync(helper!).subarray(-2).toString('utf8')).toBe('a1')

  // Editing an SDK source file invalidates the win32-arm64 cache.
  write(join(sdkRoot, 'src', 'producer.cc'), '// producer source v2\n')
  prepareAppCastWindowsNative(root, ['arm64'], run, { sdkRoot, toolchainId: 'msvc-arm64-1' })
  expect(run).toHaveBeenCalledTimes(2)
  expect(readFileSync(helper!).subarray(-2).toString('utf8')).toBe('a2')

  // Editing an SDK header listed in buildSources also invalidates the win32-arm64 cache.
  marker = 3
  write(join(sdkRoot, 'src', 'transport.h'), '// transport header v2\n')
  prepareAppCastWindowsNative(root, ['arm64'], run, { sdkRoot, toolchainId: 'msvc-arm64-1' })
  expect(run).toHaveBeenCalledTimes(3)
  expect(readFileSync(helper!).subarray(-2).toString('utf8')).toBe('a3')
})

it('skips build when official bundle is absent and rejects incomplete or mismatched build output', () => {
  const { root: noBundle, sdkRoot } = desktop({ bundle: false })
  const run = builder()
  expect(prepareAppCastWindowsNative(noBundle, ['x64'], run, { sdkRoot })).toEqual([])
  expect(run).not.toHaveBeenCalled()

  const { root: badSdk, sdkRoot: badSdkRoot } = desktop({ kitVersion: '0.2.5' })
  expect(() => prepareAppCastWindowsNative(badSdk, ['x64'], builder(undefined, '0.2.4'), { sdkRoot: badSdkRoot }))
    .toThrow(/links LibreOffice Kit SDK 0\.2\.4, but the runtime installs 0\.2\.5/u)
})

it('excludes app-cast native/bin for non-target platforms and CPUs and requires unpacking on Windows', () => {
  const win64 = { platform: 'win32' as const, archs: ['x64'] }
  const macUniversal = { platform: 'darwin' as const, archs: ['arm64', 'x64'] }
  const linux64 = { platform: 'linux' as const, archs: ['x64'] }
  expect(appCastNativeExclusion(APP_CAST, 'native/bin/win32-x64/dsh-app-cast-helper.exe', win64)).toBeUndefined()
  expect(appCastNativeExclusion(APP_CAST, 'native/bin/win32-arm64/dsh-app-cast-helper.exe', win64)).toBe('Application capture helper other platform or architecture')
  expect(appCastNativeExclusion(APP_CAST, 'native/bin/darwin-arm64/dsh-app-cast-helper', win64)).toBe('Application capture helper other platform or architecture')
  // macOS bundles the helper inside DSH Computer Use.app/Contents/Helpers, never under dsh-app-cast/native/bin.
  expect(appCastNativeExclusion(APP_CAST, 'native/bin/darwin-arm64/dsh-app-cast-helper', macUniversal)).toBe('Application capture helper other platform or architecture')
  expect(appCastNativeExclusion(APP_CAST, 'native/bin/win32-x64/dsh-app-cast-helper.exe', linux64)).toBe('Application capture helper other platform or architecture')
  expect(appCastNativeExclusion(APP_CAST, 'lib/index.js', win64)).toBeUndefined()
  expect(nextRuntimeFileExclusion(`${APP_CAST}/native/bin/win32-arm64/dsh-app-cast-helper.exe`, win64)).toBe('Application capture helper other platform or architecture')
  expect(nextRuntimeFileExclusion(`${APP_CAST}/native/bin/win32-x64/dsh-app-cast-helper.exe`, win64)).toBeUndefined()
  expect(OFFICIAL_CUA_UNPACKED?.test(`node_modules/${APP_CAST}/native/bin/win32-x64/dsh-app-cast-helper.json`)).toBe(true)
})

it('verifies the packaged Windows application capture helper and rejects tampering, wrong SDK, wrong arch or extra CPU dirs', () => {
  const { root } = desktop({ kitVersion: '0.2.5' })
  const makeUnpacked = (arch: 'x64' | 'arm64', bytes = pe(arch === 'arm64' ? 0xaa64 : 0x8664), sdk = '0.2.5', opts?: { license?: boolean; record?: Record<string, unknown> }) => {
    const unpackedRoot = temporary('unpacked-app-cast-')
    writeHelperBundle(join(appCastWindowsHelperRoot(unpackedRoot), `win32-${arch}`), arch, bytes, sdk, opts)
    write(join(unpackedRoot, 'node_modules', LIBREOFFICE_KIT, 'package.json'), JSON.stringify({ name: LIBREOFFICE_KIT, version: '0.2.5' }))
    return unpackedRoot
  }

  expect(verifyAppCastWindowsHelper(makeUnpacked('x64'), 'x64', root)).toContain('dsh-app-cast-helper.exe')
  expect(verifyAppCastWindowsHelper(makeUnpacked('arm64'), 'arm64', root)).toContain('dsh-app-cast-helper.exe')

  // Missing helper directory.
  expect(() => verifyAppCastWindowsHelper(temporary('empty-unpacked-'), 'x64', root)).toThrow(/found none/u)

  // Extra CPU directory.
  const extra = makeUnpacked('x64')
  writeHelperBundle(join(appCastWindowsHelperRoot(extra), 'win32-arm64'), 'arm64', pe(0xaa64), '0.2.5')
  expect(() => verifyAppCastWindowsHelper(extra, 'x64', root)).toThrow(/found win32-arm64, win32-x64/u)

  // Missing LICENSE.
  expect(() => verifyAppCastWindowsHelper(makeUnpacked('x64', pe(0x8664), '0.2.5', { license: false }), 'x64', root)).toThrow(/lacks dsh-app-cast-helper\.LICENSE/u)

  // Tampered binary / mismatched SHA-256.
  const tampered = makeUnpacked('x64')
  write(join(appCastWindowsHelperRoot(tampered), 'win32-x64', 'dsh-app-cast-helper.exe'), Buffer.concat([pe(0x8664), Buffer.from('tamper')]))
  expect(() => verifyAppCastWindowsHelper(tampered, 'x64', root)).toThrow(/differs from its build record/u)

  // Mismatched LibreOffice Kit SDK version.
  expect(() => verifyAppCastWindowsHelper(makeUnpacked('x64', pe(0x8664), '0.2.4'), 'x64', root)).toThrow(/links LibreOffice Kit SDK 0\.2\.4, but the runtime installs 0\.2\.5/u)

  // Wrong PE architecture (arm64 PE in win32-x64 directory).
  expect(() => verifyAppCastWindowsHelper(makeUnpacked('x64', pe(0xaa64), '0.2.5'), 'x64', root)).toThrow(/architecture mismatch/u)

  // Skips verification when bundle is not declared.
  expect(verifyAppCastWindowsHelper(temporary('no-bundle-unpacked-'), 'x64', desktop({ bundle: false }).root)).toBeUndefined()
})

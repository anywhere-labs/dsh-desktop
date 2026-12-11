/** Build and verify the native Computer Use animator of `@deepseek-ai/dsh-cua-animations` on macOS and Windows. */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { verifyWindowsNativeTree } from '../../../dsh-plugin-desktop/scripts/windows-architecture.ts'
import { nextRuntimeFileExclusion } from '../../scripts/runtime-file-policy.ts'
import { cuaWindowsNativeExemptRoots, OFFICIAL_CUA_UNPACKED } from '../../scripts/upstream-family.ts'
import {
  cuaAnimationsHelperRoot, cuaAnimationsNativeExclusion, prepareCuaAnimationsNative, verifyCuaAnimationsMacHelper,
  verifyCuaAnimationsWindowsHelper, type RunCuaAnimationsBuild,
} from '../../scripts/upstream-family/cua-animations-native.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const BUNDLE = '@deepseek-ai/dsh-cua-bundle'
const ANIMATIONS = '@deepseek-ai/dsh-cua-animations'

function temporary(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  roots.push(root)
  return root
}

function write(path: string, content: string | Buffer, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, mode === undefined ? undefined : { mode })
}

function pe(machine: number, options: { pe32Plus?: boolean; clrFlags?: number } = {}): Buffer {
  const data = Buffer.alloc(0x600)
  data.write('MZ', 0, 'ascii')
  data.writeUInt32LE(0x80, 0x3c)
  data.write('PE\0\0', 0x80, 'ascii')
  data.writeUInt16LE(machine, 0x84)
  data.writeUInt16LE(1, 0x86)
  const optionalSize = options.pe32Plus === true ? 0xf0 : 0xe0
  data.writeUInt16LE(optionalSize, 0x94)
  data.writeUInt16LE(options.pe32Plus === true ? 0x20b : 0x10b, 0x98)
  const directories = 0x98 + (options.pe32Plus === true ? 112 : 96)
  data.writeUInt32LE(16, directories - 4)
  const section = 0x98 + optionalSize
  data.writeUInt32LE(0x1000, section + 8)
  data.writeUInt32LE(0x2000, section + 12)
  data.writeUInt32LE(0x200, section + 16)
  data.writeUInt32LE(0x400, section + 20)
  if (options.clrFlags !== undefined) {
    data.writeUInt32LE(0x2000, directories + 14 * 8)
    data.writeUInt32LE(72, directories + 14 * 8 + 4)
    data.writeUInt32LE(72, 0x400)
    data.writeUInt32LE(options.clrFlags, 0x410)
  }
  return data
}

function machO(arch: 'arm64' | 'x64'): Buffer {
  const data = Buffer.alloc(32)
  data.writeUInt32LE(0xfeedfacf, 0)
  data.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4)
  return data
}

function desktop(options: { bundle?: boolean; animations?: boolean } = {}): string {
  const root = temporary('desktop-cua-animations-')
  const bundle = options.bundle ?? true
  write(join(root, 'package.json'), JSON.stringify({ name: 'dsh-plugin-desktop-beta', dependencies: bundle ? { [BUNDLE]: '0.3.0-alpha.1' } : {} }))
  if (bundle) write(join(root, 'node_modules', BUNDLE, 'package.json'), JSON.stringify({ name: BUNDLE, version: '0.3.0-alpha.1' }))
  if (bundle && (options.animations ?? true)) {
    const pkg = join(root, 'node_modules', ANIMATIONS)
    write(join(pkg, 'package.json'), JSON.stringify({ name: ANIMATIONS, version: '0.3.0-alpha.1' }))
    write(join(pkg, 'native', 'build.mjs'), '// build animator\n')
    write(join(pkg, 'native', 'Package.swift'), '// swift\n')
    write(join(pkg, 'native', 'macos', 'Animator.swift'), 'print("mac-v1")\n')
    write(join(pkg, 'native', 'window-border', 'Border.metal'), '// metal\n')
    write(join(pkg, 'native', 'window-border', 'Border.hlsl'), '// hlsl\n')
    write(join(pkg, 'native', 'windows', 'Directory.Build.props'), '<Project />\n')
    write(join(pkg, 'native', 'windows', 'WindowBorder.targets'), '<Project />\n')
    write(join(pkg, 'native', 'windows', 'animator', 'Animator.cs'), '// win-v1\n')
  }
  return root
}

function writeAnimatorBundle(
  directory: string,
  platform: 'darwin' | 'win32',
  arch: 'arm64' | 'x64',
  bytes: Buffer,
  options: { shader?: boolean; extraFiles?: Record<string, Buffer | string> } = {},
): string {
  const exe = join(directory, platform === 'win32' ? 'dsh-cua-animator.exe' : 'dsh-cua-animator')
  write(exe, bytes, platform === 'darwin' ? 0o755 : undefined)
  if (platform === 'darwin' && (options.shader ?? true)) write(join(directory, 'WindowBorder.metal'), '// shader\n')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  write(join(directory, 'dsh-cua-animator.json'), `${JSON.stringify({ platform: `${platform}-${arch}`, sha256 })}\n`)
  for (const [rel, content] of Object.entries(options.extraFiles ?? {})) write(join(directory, rel), content)
  return exe
}

function builder(product: (platform: 'darwin' | 'win32', arch: 'arm64' | 'x64') => Buffer) {
  return vi.fn<RunCuaAnimationsBuild>((_script, args, platform) => {
    const arch = args[args.indexOf('--arch') + 1] as 'arm64' | 'x64'
    const out = args[args.indexOf('--output-directory') + 1]!
    writeAnimatorBundle(out, platform, arch, product(platform, arch), {
      extraFiles: platform === 'win32' ? { 'System.Text.Json.dll': pe(0x14c, { clrFlags: 0x1 }) } : undefined,
    })
  })
}

it('builds, caches and invalidates the animator on macOS and Windows', () => {
  const root = desktop()
  let version = 1
  const run = builder((platform, arch) => Buffer.concat([
    platform === 'darwin' ? machO(arch) : pe(arch === 'arm64' ? 0xaa64 : 0x8664, { pe32Plus: true }),
    Buffer.from(`v${String(version)}`),
  ]))

  // Windows build + cache reuse + invalidation on C# source edit and shared border shader edit.
  const [winExe] = prepareCuaAnimationsNative(root, 'win32', ['x64'], run, { toolchainId: 'dotnet-10' })
  expect(run).toHaveBeenCalledTimes(1)
  expect(winExe).toBe(join(root, 'node_modules', ANIMATIONS, 'native', 'bin', 'win32-x64', 'dsh-cua-animator.exe'))
  expect(existsSync(join(dirname(winExe!), 'dsh-cua-animator.json'))).toBe(true)
  expect(existsSync(join(dirname(winExe!), 'System.Text.Json.dll'))).toBe(true)

  version = 2
  rmSync(join(root, 'node_modules', ANIMATIONS, 'native', 'bin'), { recursive: true, force: true })
  expect(prepareCuaAnimationsNative(root, 'win32', ['x64'], run, { toolchainId: 'dotnet-10' })).toEqual([winExe])
  expect(run).toHaveBeenCalledTimes(1)
  expect(readFileSync(winExe!).subarray(-2).toString('utf8')).toBe('v1')

  // Ignored build dirs under animator/ do not invalidate the cache.
  write(join(root, 'node_modules', ANIMATIONS, 'native', 'windows', 'animator', 'obj', 'cache.json'), '{}')
  prepareCuaAnimationsNative(root, 'win32', ['x64'], run, { toolchainId: 'dotnet-10' })
  expect(run).toHaveBeenCalledTimes(1)

  write(join(root, 'node_modules', ANIMATIONS, 'native', 'windows', 'animator', 'Animator.cs'), '// win-v2\n')
  prepareCuaAnimationsNative(root, 'win32', ['x64'], run, { toolchainId: 'dotnet-10' })
  expect(run).toHaveBeenCalledTimes(2)
  expect(readFileSync(winExe!).subarray(-2).toString('utf8')).toBe('v2')

  // macOS universal build + shader invalidation.
  version = 3
  const macExes = prepareCuaAnimationsNative(root, 'darwin', ['arm64', 'x64'], run, { toolchainId: 'swift-1' })
  expect(macExes).toHaveLength(2)
  expect(run).toHaveBeenCalledTimes(4)
  expect(existsSync(join(dirname(macExes[0]!), 'WindowBorder.metal'))).toBe(true)

  version = 4
  write(join(root, 'node_modules', ANIMATIONS, 'native', 'window-border', 'Border.metal'), '// metal-v2\n')
  prepareCuaAnimationsNative(root, 'darwin', ['arm64'], run, { toolchainId: 'swift-1' })
  expect(run).toHaveBeenCalledTimes(5)
  expect(readFileSync(macExes[0]!).subarray(-2).toString('utf8')).toBe('v4')
})

it('skips build when official bundle is absent and excludes non-target platforms/CPUs in file policy', () => {
  const run = builder(() => pe(0x8664, { pe32Plus: true }))
  expect(prepareCuaAnimationsNative(desktop({ bundle: false }), 'win32', ['x64'], run)).toEqual([])
  expect(run).not.toHaveBeenCalled()

  const win64 = { platform: 'win32' as const, archs: ['x64'] }
  const macArm = { platform: 'darwin' as const, archs: ['arm64'] }
  const macUniversal = { platform: 'darwin' as const, archs: ['arm64', 'x64'] }
  const linux64 = { platform: 'linux' as const, archs: ['x64'] }

  expect(cuaAnimationsNativeExclusion(ANIMATIONS, 'native/bin/win32-x64/dsh-cua-animator.exe', win64)).toBeUndefined()
  expect(cuaAnimationsNativeExclusion(ANIMATIONS, 'native/bin/win32-arm64/dsh-cua-animator.exe', win64)).toBe('Computer Use animator other platform or architecture')
  expect(cuaAnimationsNativeExclusion(ANIMATIONS, 'native/bin/darwin-arm64/dsh-cua-animator', win64)).toBe('Computer Use animator other platform or architecture')
  expect(cuaAnimationsNativeExclusion(ANIMATIONS, 'native/bin/darwin-x64/dsh-cua-animator', macArm)).toBe('Computer Use animator other platform or architecture')
  expect(cuaAnimationsNativeExclusion(ANIMATIONS, 'native/bin/darwin-arm64/dsh-cua-animator', macArm)).toBeUndefined()
  expect(cuaAnimationsNativeExclusion(ANIMATIONS, 'native/bin/darwin-x64/dsh-cua-animator', macUniversal)).toBeUndefined()
  expect(cuaAnimationsNativeExclusion(ANIMATIONS, 'native/bin/win32-x64/dsh-cua-animator.exe', linux64)).toBe('Computer Use animator other platform or architecture')
  expect(nextRuntimeFileExclusion(`${ANIMATIONS}/native/bin/win32-arm64/dsh-cua-animator.exe`, win64)).toBe('Computer Use animator other platform or architecture')
  expect(nextRuntimeFileExclusion(`${ANIMATIONS}/native/bin/darwin-arm64/WindowBorder.metal`, macUniversal)).toBeUndefined()
  expect(OFFICIAL_CUA_UNPACKED?.test(`node_modules/${ANIMATIONS}/native/bin/darwin-arm64/WindowBorder.metal`)).toBe(true)
})

it('verifies the Windows animator with architecture-neutral .NET IL libraries and exempts its root from verifyWindowsNativeTree', () => {
  const root = desktop()
  const unpackedRoot = temporary('unpacked-animator-win-')
  writeAnimatorBundle(join(cuaAnimationsHelperRoot(unpackedRoot), 'win32-x64'), 'win32', 'x64', pe(0x8664, { pe32Plus: true, clrFlags: 0x1 }), {
    extraFiles: {
      'System.Text.Json.dll': pe(0x14c, { clrFlags: 0x9 }),
      'Vortice.Direct3D12.dll': pe(0x14c, { clrFlags: 0x1 }),
    },
  })
  expect(verifyCuaAnimationsWindowsHelper(unpackedRoot, 'x64', root)).toBe(3)

  // verifyWindowsNativeTree rejects IL DLLs unless cuaWindowsNativeExemptRoots exempts the animator root.
  write(join(unpackedRoot, 'node_modules', 'addon', 'addon.node'), pe(0x8664, { pe32Plus: true }))
  expect(() => verifyWindowsNativeTree(unpackedRoot, 'x64')).toThrow('architecture mismatch')
  const exempt = new Set(cuaWindowsNativeExemptRoots(unpackedRoot))
  expect(verifyWindowsNativeTree(unpackedRoot, 'x64', path => exempt.has(path))).toBe(1)

  // Rejects wrong-CPU native DLL, 32-bit-required IL, extra CPU dir, and tampered exe.
  const wrongCpu = temporary('unpacked-animator-wrong-cpu-')
  writeAnimatorBundle(join(cuaAnimationsHelperRoot(wrongCpu), 'win32-x64'), 'win32', 'x64', pe(0x8664, { pe32Plus: true }), {
    extraFiles: { 'bad.dll': pe(0xaa64, { pe32Plus: true }) },
  })
  expect(() => verifyCuaAnimationsWindowsHelper(wrongCpu, 'x64', root)).toThrow('architecture mismatch')

  const il32 = temporary('unpacked-animator-il32-')
  writeAnimatorBundle(join(cuaAnimationsHelperRoot(il32), 'win32-x64'), 'win32', 'x64', pe(0x8664, { pe32Plus: true }), {
    extraFiles: { 'x86only.dll': pe(0x14c, { clrFlags: 0x3 }) },
  })
  expect(() => verifyCuaAnimationsWindowsHelper(il32, 'x64', root)).toThrow('architecture mismatch')

  write(join(cuaAnimationsHelperRoot(unpackedRoot), 'win32-x64', 'dsh-cua-animator.exe'), Buffer.concat([pe(0x8664, { pe32Plus: true }), Buffer.from('bad')]))
  expect(() => verifyCuaAnimationsWindowsHelper(unpackedRoot, 'x64', root)).toThrow(/differs from its build record/u)
})

it('verifies thin macOS animator Mach-O slices and WindowBorder.metal for single-CPU and universal packages', () => {
  const root = desktop()
  const unpackedUniversal = temporary('unpacked-animator-mac-')
  writeAnimatorBundle(join(cuaAnimationsHelperRoot(unpackedUniversal), 'darwin-arm64'), 'darwin', 'arm64', machO('arm64'))
  writeAnimatorBundle(join(cuaAnimationsHelperRoot(unpackedUniversal), 'darwin-x64'), 'darwin', 'x64', machO('x64'))
  expect(verifyCuaAnimationsMacHelper(unpackedUniversal, ['arm64', 'x64'], root)).toBe(2)

  // Single-CPU package rejects carrying the other CPU's directory.
  expect(() => verifyCuaAnimationsMacHelper(unpackedUniversal, ['arm64'], root)).toThrow(/darwin-arm64 alone/u)

  // Wrong Mach-O CPU slice is rejected.
  const wrongSlice = temporary('unpacked-animator-mac-wrong-')
  writeAnimatorBundle(join(cuaAnimationsHelperRoot(wrongSlice), 'darwin-arm64'), 'darwin', 'arm64', machO('x64'))
  expect(() => verifyCuaAnimationsMacHelper(wrongSlice, ['arm64'], root)).toThrow(/not a thin darwin-arm64 Mach-O/u)

  // Missing WindowBorder.metal is rejected.
  const noShader = temporary('unpacked-animator-mac-noshader-')
  writeAnimatorBundle(join(cuaAnimationsHelperRoot(noShader), 'darwin-arm64'), 'darwin', 'arm64', machO('arm64'), { shader: false })
  expect(() => verifyCuaAnimationsMacHelper(noShader, ['arm64'], root)).toThrow(/lacks WindowBorder\.metal/u)

  // Skips verification when bundle is absent.
  expect(verifyCuaAnimationsMacHelper(temporary('no-bundle-mac-'), ['arm64'], desktop({ bundle: false }))).toBeUndefined()
})

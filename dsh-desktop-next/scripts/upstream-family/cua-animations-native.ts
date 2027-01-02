/**
 * Build and verify the native Computer Use animator of `@deepseek-ai/dsh-cua-animations` for macOS and Windows packages
 * that ship the official Computer Use bundle. The published package carries its Swift/Metal and .NET 4.8 sources plus
 * `native/build.mjs`; this module runs `build.mjs`, caches outputs under `.desktop-build/cua-animations/<platform>-<cpu>/`
 * until those sources change, copies them into `native/bin/<platform>-<cpu>/`, and checks the unpacked binaries in `afterPack`.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, chmodSync, closeSync, constants, cpSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import { assertWindowsArchitecture, type WindowsArchitecture } from '../../../dsh-plugin-desktop/scripts/windows-architecture.ts'
import { OFFICIAL_CUA_ANIMATIONS_PACKAGE } from '../../src/upstream-family/official-cua.ts'
import { OFFICIAL_COMPUTER_USE_BUNDLE, officialProviderPackageDir, type CuaNativeArch } from './cua-native.ts'
import { architectureNeutralLibrary } from './cua-windows-native.ts'

/** Platforms on which `@deepseek-ai/dsh-cua-animations` builds a native animator. */
export type CuaAnimationsPlatform = 'darwin' | 'win32'

/** Runs `cua-animations/native/build.mjs` and throws when compilation fails. */
export type RunCuaAnimationsBuild = (buildScript: string, args: readonly string[], platform: CuaAnimationsPlatform, cwd: string) => void

const BUILD_FORMAT = 'dsh-desktop-cua-animations-1'
const IGNORED_BUILD_DIRS = new Set(['.build', 'bin', 'obj', '.vs'])

function expectedFiles(platform: CuaAnimationsPlatform): readonly string[] {
  return platform === 'win32'
    ? ['dsh-cua-animator.exe', 'dsh-cua-animator.json']
    : ['dsh-cua-animator', 'WindowBorder.metal', 'dsh-cua-animator.json']
}

function executableName(platform: CuaAnimationsPlatform): string {
  return platform === 'win32' ? 'dsh-cua-animator.exe' : 'dsh-cua-animator'
}

const runCuaAnimationsBuild: RunCuaAnimationsBuild = (buildScript, args, platform, cwd) => {
  const result = spawnSync(process.execPath, [buildScript, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30 * 60_000,
    windowsHide: true,
    env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1', DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1' },
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    const output = `${result.stdout}${result.stderr}`.trim()
    if (platform === 'win32' && (/ENOENT|not recognized|\bCS1617\b|langversion.*14\.0|14\.0.*langversion/iu.test(output))) {
      throw new Error(`The Windows Computer Use animator needs the .NET 10 SDK (https://dotnet.microsoft.com/download/dotnet/10.0): ${output.slice(-2000)}`)
    }
    throw new Error(`cua-animations native build (${platform}) ${result.signal ?? `exited with ${String(result.status)}`}: ${output.slice(-8000)}`)
  }
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function defaultToolchainIdentity(platform: CuaAnimationsPlatform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'darwin' && process.platform === 'darwin') {
    const result = spawnSync('/usr/bin/xcrun', ['--find', 'swift'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env })
    if (result.status === 0) {
      const swiftPath = result.stdout.trim()
      if (swiftPath !== '' && existsSync(swiftPath)) {
        const stat = statSync(swiftPath)
        return `${swiftPath}\0${String(stat.size)}\0${String(stat.mtimeMs)}\0${env.DEVELOPER_DIR ?? ''}\0${env.SDKROOT ?? ''}`
      }
    }
    return `darwin\0${env.DEVELOPER_DIR ?? ''}\0${env.SDKROOT ?? ''}`
  }
  return platform
}

function hashTree(hash: ReturnType<typeof createHash>, root: string, label: string): void {
  if (!existsSync(root)) return
  const stat = statSync(root)
  if (stat.isFile()) {
    hash.update(`${label}\0`).update(readFileSync(root)).update('\0')
    return
  }
  if (!stat.isDirectory()) return
  const files: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue
      if (entry.isDirectory()) {
        if (!IGNORED_BUILD_DIRS.has(entry.name)) walk(join(directory, entry.name))
      } else if (entry.isFile()) {
        files.push(join(directory, entry.name))
      }
    }
  }
  walk(root)
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const file of files) {
    const rel = relative(root, file).split(sep).join('/')
    hash.update(`${label}/${rel}\0`).update(readFileSync(file)).update('\0')
  }
}

/**
 * Digest all inputs that affect the compiled animator for one platform and CPU.
 * @param packageDir - Installed `@deepseek-ai/dsh-cua-animations` package directory.
 * @param platform - Target platform (`darwin` or `win32`).
 * @param arch - Target CPU (`arm64` or `x64`).
 * @param toolchainId - Optional toolchain fingerprint override.
 * @returns Hexadecimal SHA-256 digest.
 */
export function cuaAnimationsInputDigest(
  packageDir: string,
  platform: CuaAnimationsPlatform,
  arch: CuaNativeArch,
  toolchainId: string = defaultToolchainIdentity(platform),
): string {
  const hash = createHash('sha256').update(`${BUILD_FORMAT}\0${platform}\0${arch}\0${toolchainId}\0`)
  const entries = platform === 'darwin'
    ? ['package.json', 'native/build.mjs', 'native/Package.swift', 'native/window-border', 'native/macos']
    : ['package.json', 'native/build.mjs', 'native/window-border', 'native/windows/Directory.Build.props', 'native/windows/WindowBorder.targets', 'native/windows/animator']
  for (const entry of entries) hashTree(hash, join(packageDir, ...entry.split('/')), entry)
  return hash.digest('hex')
}

function assertValidAnimatorRecord(directory: string, platform: CuaAnimationsPlatform, arch: CuaNativeArch): string {
  const target = `${platform}-${arch}`
  for (const file of expectedFiles(platform)) {
    const path = join(directory, file)
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Computer Use animator lacks ${file} in ${directory}`)
    }
  }
  const executable = join(directory, executableName(platform))
  const bytes = readFileSync(executable)
  const record = JSON.parse(readFileSync(join(directory, 'dsh-cua-animator.json'), 'utf8')) as {
    platform?: unknown
    sha256?: unknown
  }
  if (record.platform !== target || record.sha256 !== sha256(bytes)) {
    throw new Error(`Computer Use animator differs from its build record for ${target}: ${executable}`)
  }
  return executable
}

/**
 * Build the native Computer Use animator for every CPU of the target platform, reusing cached output until inputs
 * change, and copy it to `native/bin/<platform>-<cpu>/` below `@deepseek-ai/dsh-cua-animations`.
 * @param desktopRoot - Desktop package root.
 * @param platform - Target platform (`darwin` or `win32`).
 * @param archs - Target CPUs.
 * @param run - Optional build runner override.
 * @param options - Optional toolchain fingerprint override.
 * @returns Installed animator executables; empty when the package does not ship the official bundle.
 */
export function prepareCuaAnimationsNative(
  desktopRoot: string,
  platform: CuaAnimationsPlatform,
  archs: readonly CuaNativeArch[],
  run: RunCuaAnimationsBuild = runCuaAnimationsBuild,
  options?: { readonly toolchainId?: string },
): string[] {
  const packageDir = officialProviderPackageDir(desktopRoot, OFFICIAL_CUA_ANIMATIONS_PACKAGE)
  if (packageDir === undefined) return []
  return archs.map((arch) => {
    const target = `${platform}-${arch}`
    const scratch = join(desktopRoot, '.desktop-build', 'cua-animations', target)
    const output = join(scratch, 'bin')
    const recordFile = join(scratch, 'inputs.sha256')
    const digest = cuaAnimationsInputDigest(packageDir, platform, arch, options?.toolchainId)
    let reusable = false
    if (process.env.DSH_CUA_ANIMATIONS_NO_CACHE !== '1' && existsSync(recordFile) && readFileSync(recordFile, 'utf8') === digest) {
      try {
        assertValidAnimatorRecord(output, platform, arch)
        reusable = true
      } catch {
        reusable = false
      }
    }
    if (!reusable) {
      rmSync(output, { recursive: true, force: true })
      mkdirSync(output, { recursive: true })
      run(join(packageDir, 'native', 'build.mjs'), ['--arch', arch, '--output-directory', output], platform, packageDir)
      assertValidAnimatorRecord(output, platform, arch)
      mkdirSync(scratch, { recursive: true })
      writeFileSync(recordFile, digest)
    }
    const installed = join(packageDir, 'native', 'bin', target)
    rmSync(installed, { recursive: true, force: true })
    cpSync(output, installed, { recursive: true })
    const executable = join(installed, executableName(platform))
    if (platform === 'darwin' && process.platform !== 'win32') chmodSync(executable, statSync(executable).mode | 0o111)
    return executable
  })
}

/**
 * Exclude built Computer Use animators for other platforms or CPUs from the payload.
 * @param name - Package name.
 * @param entry - Slash-separated path below the package directory.
 * @param target - Release platform and CPUs.
 * @returns Omission reason, or undefined to keep the entry.
 */
export function cuaAnimationsNativeExclusion(
  name: string,
  entry: string,
  target: { readonly platform: NodeJS.Platform; readonly archs: readonly string[] },
): string | undefined {
  if (name !== OFFICIAL_CUA_ANIMATIONS_PACKAGE) return undefined
  const match = /^native\/bin\/(darwin|win32|linux)-([^/]+)(?:\/|$)/u.exec(entry)
  if (match === null) return undefined
  if ((target.platform !== 'darwin' && target.platform !== 'win32') || match[1] !== target.platform || !target.archs.includes(match[2]!)) {
    return 'Computer Use animator other platform or architecture'
  }
  return undefined
}

/**
 * Where a package keeps the Computer Use animator binaries unpacked beside `app.asar`.
 * @param unpackedRoot - The package's `app.asar.unpacked`.
 * @returns The package's `native/bin` directory there.
 */
export function cuaAnimationsHelperRoot(unpackedRoot: string): string {
  return join(unpackedRoot, 'node_modules', ...OFFICIAL_CUA_ANIMATIONS_PACKAGE.split('/'), 'native', 'bin')
}

/**
 * Verify the Windows Computer Use animator unpacked beside `app.asar`: exact CPU directory alone, build record digest,
 * and every executable/DLL verified as either target-CPU native PE or architecture-neutral .NET IL.
 * @param unpackedRoot - The package's `app.asar.unpacked`.
 * @param arch - CPU of the package.
 * @param desktopRoot - Desktop package root, whose manifest declares whether the package ships the official bundle.
 * @returns Number of executables and libraries checked, or undefined when the package does not ship the official bundle.
 */
export function verifyCuaAnimationsWindowsHelper(unpackedRoot: string, arch: WindowsArchitecture, desktopRoot: string): number | undefined {
  const manifest = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
  if (manifest.dependencies?.[OFFICIAL_COMPUTER_USE_BUNDLE] === undefined) return undefined
  const root = cuaAnimationsHelperRoot(unpackedRoot)
  const carried = existsSync(root) ? readdirSync(root).sort() : []
  if (carried.join(',') !== `win32-${arch}`) {
    throw new Error(`A Windows ${arch} package must carry the Computer Use animator for win32-${arch} alone beside its archive; found ${carried.length === 0 ? 'none' : carried.join(', ')}`)
  }
  const directory = join(root, `win32-${arch}`)
  assertValidAnimatorRecord(directory, 'win32', arch)
  let checked = 0
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !['.dll', '.exe'].includes(extname(entry.name).toLowerCase())) continue
    const path = join(entry.parentPath, entry.name)
    if (!architectureNeutralLibrary(path)) assertWindowsArchitecture(path, arch)
    checked++
  }
  return checked
}

function assertThinMachO(path: string, arch: CuaNativeArch): void {
  const fd = openSync(path, 'r')
  let head: Buffer
  try {
    head = Buffer.alloc(8)
    if (readSync(fd, head, 0, 8, 0) !== 8) throw new Error(`Computer Use animator is not a Mach-O executable for darwin-${arch}: ${path}`)
  } finally {
    closeSync(fd)
  }
  const magic = head.readUInt32LE(0)
  const cpu = head.readUInt32LE(4)
  const expectedCpu = arch === 'arm64' ? 0x0100000c : 0x01000007
  if (magic !== 0xfeedfacf || cpu !== expectedCpu) {
    throw new Error(`Computer Use animator is not a thin darwin-${arch} Mach-O executable: ${path}`)
  }
}

/**
 * Verify the macOS Computer Use animator unpacked beside `app.asar` for every CPU the package carries: exact CPU
 * directories alone, executable permission, Metal shader, build record digest, and thin Mach-O slice matching each CPU.
 * @param unpackedRoot - The package's `app.asar.unpacked`.
 * @param archs - CPUs of the macOS package.
 * @param desktopRoot - Desktop package root, whose manifest declares whether the package ships the official bundle.
 * @returns Number of verified animator binaries, or undefined when the package does not ship the official bundle.
 */
export function verifyCuaAnimationsMacHelper(unpackedRoot: string, archs: readonly CuaNativeArch[], desktopRoot: string): number | undefined {
  const manifest = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
  if (manifest.dependencies?.[OFFICIAL_COMPUTER_USE_BUNDLE] === undefined) return undefined
  const root = cuaAnimationsHelperRoot(unpackedRoot)
  const carried = existsSync(root) ? readdirSync(root).sort() : []
  const expected = [...archs].map(arch => `darwin-${arch}`).sort()
  if (carried.join(',') !== expected.join(',')) {
    throw new Error(`A macOS package carrying ${archs.join('/')} must carry the Computer Use animator for ${expected.join(', ')} alone beside its archive; found ${carried.length === 0 ? 'none' : carried.join(', ')}`)
  }
  for (const arch of archs) {
    const directory = join(root, `darwin-${arch}`)
    const executable = assertValidAnimatorRecord(directory, 'darwin', arch)
    if (process.platform !== 'win32') accessSync(executable, constants.X_OK)
    assertThinMachO(executable, arch)
  }
  return archs.length
}

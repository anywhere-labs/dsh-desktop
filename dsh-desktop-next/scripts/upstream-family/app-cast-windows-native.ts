/**
 * Build and verify the Windows application capture helper of `@deepseek-ai/dsh-app-cast` for Desktop packages that ship
 * the official Computer Use bundle. Unlike `@deepseek-ai/dsh-cua-windows`, `@deepseek-ai/dsh-app-cast` ships its native
 * C++ sources and `native/build.mjs` inside the published package; this module runs `build.mjs` under the target MSVC
 * developer environment, caches outputs under `.desktop-build/app-cast-windows/<cpu>/` until its sources or the
 * installed LibreOffice Kit frame-forwarding SDK change, and copies the helper, build record and SDK license into
 * `native/bin/win32-<cpu>/` below the installed package.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, sep } from 'node:path'
import { assertWindowsArchitecture, type WindowsArchitecture } from '../../../dsh-plugin-desktop/scripts/windows-architecture.ts'
import { OFFICIAL_APP_CAST_PACKAGE, OFFICIAL_APP_CAST_WINDOWS_EXECUTABLE } from '../../src/upstream-family/official-cua.ts'
import { OFFICIAL_COMPUTER_USE_BUNDLE, officialProviderPackageDir } from './cua-native.ts'

/** Build artifacts `app-cast/native/build.mjs` writes for one Windows architecture. */
export const APP_CAST_WINDOWS_FILES = [
  OFFICIAL_APP_CAST_WINDOWS_EXECUTABLE,
  'dsh-app-cast-helper.json',
  'dsh-app-cast-helper.LICENSE',
] as const

const BUILD_FORMAT = 'dsh-desktop-app-cast-windows-2'
const ENVIRONMENT_MARKER = '--- dsh app-cast native build environment ---'
/** Visual Studio 18 / MSVC 14.52+ raises STL1011 on C++/WinRT's C++17 <experimental/coroutine> include unless silenced. */
const MSVC_COROUTINE_FLAG = '/D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS'

interface LibreOfficeKitSdkManifest {
  readonly version?: unknown
  readonly header?: unknown
  readonly staticLibraries?: Readonly<Record<string, unknown>>
  readonly sources?: readonly unknown[]
  readonly buildSources?: readonly unknown[]
}

/** Runs `app-cast/native/build.mjs` for one Windows architecture and throws when compilation fails. */
export type RunAppCastBuild = (buildScript: string, args: readonly string[], arch: WindowsArchitecture, cwd: string) => void

/**
 * The `vcvarsall.bat` argument that targets `arch` from this build host.
 * @param host - Build host architecture.
 * @param arch - Target architecture.
 * @returns The target itself on a matching host, otherwise `<host>_<target>`.
 */
export function vcvarsallTarget(host: string, arch: WindowsArchitecture): string {
  return host === arch ? arch : `${host}_${arch}`
}

/**
 * Read the environment `set` printed after {@link ENVIRONMENT_MARKER}.
 * @param output - Combined stdout of `vcvarsall.bat`, the marker and `set`.
 * @returns Parsed environment variables; throws when the marker is missing.
 */
export function parseDeveloperEnvironment(output: string): Record<string, string> {
  const lines = output.split(/\r?\n/u)
  const marker = lines.findIndex(line => line.trim() === ENVIRONMENT_MARKER)
  if (marker < 0) throw new Error('app-cast native build: vcvarsall.bat printed no environment')
  const environment: Record<string, string> = {}
  for (const line of lines.slice(marker + 1)) {
    const separator = line.indexOf('=', 1)
    if (separator > 0) environment[line.slice(0, separator)] = line.slice(separator + 1)
  }
  return environment
}

/**
 * Resolve the MSVC developer environment for `arch`, invoking `vswhere.exe` and `vcvarsall.bat` when this process is not
 * already running inside one for `arch`.
 * @param arch - Target Windows CPU.
 * @param environment - Base process environment.
 * @returns Environment variables with `VSCMD_ARG_TGT_ARCH === arch` and MSVC tools on `PATH`.
 */
export function msvcBuildEnvironment(arch: WindowsArchitecture, environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (process.platform !== 'win32' || environment.VSCMD_ARG_TGT_ARCH === arch) return environment
  const component = arch === 'arm64' ? 'Microsoft.VisualStudio.Component.VC.Tools.ARM64' : 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64'
  const programFiles = Object.entries(environment).find(([name]) => name.toLowerCase() === 'programfiles(x86)')?.[1]
  const located = programFiles === undefined
    ? undefined
    : spawnSync(join(programFiles, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe'),
      ['-latest', '-products', '*', '-requires', component, '-property', 'installationPath'],
      { encoding: 'utf8', env: environment, windowsHide: true })
  const installation = located?.status === 0 ? located.stdout.trim() : ''
  if (installation === '') {
    throw new Error(`The Windows application capture helper (win32-${arch}) requires Visual Studio C++ Build Tools with "Desktop development with C++" (Microsoft.VisualStudio.Workload.VCTools and ${component})`)
  }
  const vcvarsall = join(installation, 'VC', 'Auxiliary', 'Build', 'vcvarsall.bat')
  const target = vcvarsallTarget(process.arch, arch)
  const result = spawnSync('cmd.exe', ['/d', '/s', '/c', `"call "${vcvarsall}" ${target} && echo ${ENVIRONMENT_MARKER} && set"`], {
    encoding: 'utf8', env: environment, windowsHide: true, windowsVerbatimArguments: true, maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`app-cast native build: vcvarsall.bat ${target} failed (${String(result.status)}): ${result.stdout}`)
  }
  return parseDeveloperEnvironment(result.stdout)
}

/**
 * Ensure MSVC `CL` includes {@link MSVC_COROUTINE_FLAG} so `@deepseek-ai/dsh-app-cast`'s `/std:c++17` build succeeds on
 * Visual Studio 18 / MSVC 14.52+ while preserving any caller-supplied flags.
 * @param environment - MSVC developer environment returned by {@link msvcBuildEnvironment}.
 * @returns Environment carrying {@link MSVC_COROUTINE_FLAG} in `CL`.
 */
export function withAppCastMsvcFlags(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const existingKey = Object.keys(environment).find(name => name.toLowerCase() === 'cl')
  const existing = (existingKey === undefined ? undefined : environment[existingKey])?.trim() ?? ''
  if (existing.includes('_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS')) return environment
  const key = existingKey ?? 'CL'
  return {
    ...environment,
    [key]: existing === '' ? MSVC_COROUTINE_FLAG : `${existing} ${MSVC_COROUTINE_FLAG}`,
  }
}

const runAppCastBuild: RunAppCastBuild = (buildScript, args, arch, cwd) => {
  const env = withAppCastMsvcFlags(msvcBuildEnvironment(arch))
  const result = spawnSync(process.execPath, [buildScript, ...args], {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024, timeout: 10 * 60_000, windowsHide: true,
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`app-cast native build (${arch}) ${result.signal ?? `exited with ${String(result.status)}`}: ${`${result.stdout}${result.stderr}`.trim().slice(-8000)}`)
  }
}

function resolveLibreOfficeKitSdkRoot(desktopRoot: string): string {
  try {
    const manifest = createRequire(join(desktopRoot, 'package.json')).resolve('@deepseek-ai/libreoffice-kit/package.json')
    const sdkRoot = join(dirname(manifest), 'frame-forwarding')
    if (!existsSync(join(sdkRoot, 'sdk.json'))) throw new Error(`Missing sdk.json in ${sdkRoot}`)
    return sdkRoot
  } catch (cause) {
    throw new Error('The Windows application capture helper requires @deepseek-ai/libreoffice-kit/frame-forwarding/sdk to be installed', { cause })
  }
}

function readSdkManifest(sdkRoot: string): {
  readonly version: string
  readonly header?: string
  readonly staticLibraries?: Readonly<Record<string, unknown>>
  readonly sources?: readonly string[]
  readonly buildSources?: readonly string[]
} {
  const manifestPath = join(sdkRoot, 'sdk.json')
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as LibreOfficeKitSdkManifest
  if (typeof parsed.version !== 'string' || parsed.version === '') {
    throw new Error(`Invalid LibreOffice Kit frame-forwarding SDK manifest: ${manifestPath}`)
  }
  return {
    version: parsed.version,
    header: typeof parsed.header === 'string' ? parsed.header : undefined,
    staticLibraries: parsed.staticLibraries,
    sources: Array.isArray(parsed.sources) ? parsed.sources.filter((item): item is string => typeof item === 'string') : undefined,
    buildSources: Array.isArray(parsed.buildSources) ? parsed.buildSources.filter((item): item is string => typeof item === 'string') : undefined,
  }
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function readWindowsToolchainIdentity(env: NodeJS.ProcessEnv = process.env): string {
  return `${env.VSCMD_ARG_TGT_ARCH ?? ''}\0${env.VCToolsVersion ?? ''}\0${env.WindowsSDKVersion ?? ''}`
}

/**
 * Digest all inputs that affect the Windows application capture helper for one CPU: the package manifest, build script,
 * Windows C++ sources, and the installed LibreOffice Kit frame-forwarding SDK (manifest, header, license and library).
 * @param packageDir - Installed `@deepseek-ai/dsh-app-cast` package directory.
 * @param arch - Target Windows CPU.
 * @param sdkRoot - Directory containing `@deepseek-ai/libreoffice-kit/frame-forwarding/sdk.json`.
 * @param toolchainId - Optional toolchain fingerprint override.
 * @returns Hexadecimal SHA-256 digest.
 */
export function appCastWindowsInputDigest(
  packageDir: string,
  arch: WindowsArchitecture,
  sdkRoot: string,
  toolchainId: string = readWindowsToolchainIdentity(),
): string {
  const hash = createHash('sha256').update(`${BUILD_FORMAT}\0${arch}\0${toolchainId}\0`)
  for (const rel of ['package.json', 'native/build.mjs']) {
    const file = join(packageDir, ...rel.split('/'))
    if (existsSync(file)) hash.update(`app-cast/${rel}\0`).update(readFileSync(file)).update('\0')
  }
  const windowsDir = join(packageDir, 'native', 'windows')
  if (existsSync(windowsDir)) {
    const files: string[] = []
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.name === '.DS_Store') continue
        const full = join(directory, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile()) files.push(full)
      }
    }
    walk(windowsDir)
    files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    for (const file of files) {
      const rel = relative(windowsDir, file).split(sep).join('/')
      hash.update(`app-cast/native/windows/${rel}\0`).update(readFileSync(file)).update('\0')
    }
  }
  const sdk = readSdkManifest(sdkRoot)
  const staticLibrary = sdk.staticLibraries?.[`win32-${arch}`]
  const sdkFiles = new Set<string>(['sdk.json', 'LICENSE'])
  if (sdk.header !== undefined) sdkFiles.add(sdk.header)
  if (typeof staticLibrary === 'string') sdkFiles.add(staticLibrary)
  // On win32-arm64, app-cast/native/build.mjs compiles sdk.sources directly instead of linking staticLibraries.
  if (arch === 'arm64') {
    for (const rel of sdk.sources ?? []) sdkFiles.add(rel)
    for (const rel of sdk.buildSources ?? []) {
      if (/\.(?:h|hh|hpp|hxx|inc|c|cc|cpp)$/iu.test(rel)) sdkFiles.add(rel)
    }
  }
  for (const rel of [...sdkFiles].sort()) {
    const file = join(sdkRoot, ...rel.split('/'))
    if (existsSync(file)) hash.update(`libreoffice-kit/${rel}\0`).update(readFileSync(file)).update('\0')
  }
  return hash.digest('hex')
}

function assertValidAppCastRecord(directory: string, arch: WindowsArchitecture, expectedSdkVersion: string): string {
  const platform = `win32-${arch}`
  for (const file of APP_CAST_WINDOWS_FILES) {
    const path = join(directory, file)
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Windows application capture helper lacks ${file} in ${directory}`)
    }
  }
  const helper = join(directory, OFFICIAL_APP_CAST_WINDOWS_EXECUTABLE)
  const bytes = readFileSync(helper)
  const record = JSON.parse(readFileSync(join(directory, 'dsh-app-cast-helper.json'), 'utf8')) as {
    platform?: unknown
    sha256?: unknown
    sdk?: unknown
  }
  if (record.platform !== platform || record.sha256 !== sha256(bytes)) {
    throw new Error(`Windows application capture helper differs from its build record: ${helper}`)
  }
  if (record.sdk !== expectedSdkVersion) {
    throw new Error(`Windows application capture helper links LibreOffice Kit SDK ${String(record.sdk)}, but the runtime installs ${expectedSdkVersion}`)
  }
  return helper
}

/**
 * Compile the Windows application capture helper for each CPU of the package, or reuse the cached build until its
 * sources or the installed LibreOffice Kit SDK change, and install it under `native/bin/win32-<cpu>/`.
 * @param desktopRoot - Desktop package root.
 * @param archs - Windows CPUs of the package.
 * @param run - Optional build runner override.
 * @param options - Optional SDK root and toolchain fingerprint overrides.
 * @returns Installed helper executables; empty when the package does not ship the official bundle.
 */
export function prepareAppCastWindowsNative(
  desktopRoot: string,
  archs: readonly WindowsArchitecture[],
  run: RunAppCastBuild = runAppCastBuild,
  options?: { readonly sdkRoot?: string; readonly toolchainId?: string },
): string[] {
  const packageDir = officialProviderPackageDir(desktopRoot, OFFICIAL_APP_CAST_PACKAGE)
  if (packageDir === undefined) return []
  const sdkRoot = options?.sdkRoot ?? resolveLibreOfficeKitSdkRoot(desktopRoot)
  const sdkVersion = readSdkManifest(sdkRoot).version
  return archs.map((arch) => {
    const scratch = join(desktopRoot, '.desktop-build', 'app-cast-windows', arch)
    const output = join(scratch, 'bin')
    const recordFile = join(scratch, 'inputs.sha256')
    const digest = appCastWindowsInputDigest(packageDir, arch, sdkRoot, options?.toolchainId)
    let reusable = false
    if (process.env.DSH_APP_CAST_NATIVE_NO_CACHE !== '1' && existsSync(recordFile) && readFileSync(recordFile, 'utf8') === digest) {
      try {
        assertValidAppCastRecord(output, arch, sdkVersion)
        reusable = true
      } catch {
        reusable = false
      }
    }
    if (!reusable) {
      rmSync(output, { recursive: true, force: true })
      mkdirSync(output, { recursive: true })
      run(join(packageDir, 'native', 'build.mjs'), ['--arch', arch, '--output-directory', output], arch, packageDir)
      assertValidAppCastRecord(output, arch, sdkVersion)
      mkdirSync(scratch, { recursive: true })
      writeFileSync(recordFile, digest)
    }
    const installed = join(packageDir, 'native', 'bin', `win32-${arch}`)
    rmSync(installed, { recursive: true, force: true })
    cpSync(output, installed, { recursive: true })
    return join(installed, OFFICIAL_APP_CAST_WINDOWS_EXECUTABLE)
  })
}

/**
 * Exclude built application-capture helpers for other platforms or CPUs from the payload. On macOS the helper rides
 * inside `DSH Computer Use.app/Contents/Helpers/dsh-app-cast-helper`, so `dsh-app-cast/native/bin/` only carries a
 * binary in Windows packages.
 * @param name - Package name.
 * @param entry - Slash-separated path below the package directory.
 * @param target - Release platform and CPUs.
 * @returns Omission reason, or undefined to keep the entry.
 */
export function appCastNativeExclusion(
  name: string,
  entry: string,
  target: { readonly platform: NodeJS.Platform; readonly archs: readonly string[] },
): string | undefined {
  if (name !== OFFICIAL_APP_CAST_PACKAGE) return undefined
  const match = /^native\/bin\/(darwin|win32|linux)-([^/]+)(?:\/|$)/u.exec(entry)
  if (match === null) return undefined
  if (target.platform !== 'win32' || match[1] !== 'win32' || !target.archs.includes(match[2]!)) {
    return 'Application capture helper other platform or architecture'
  }
  return undefined
}

/**
 * Where a Windows package keeps the application capture helpers among the files unpacked beside its archive.
 * @param unpackedRoot - The package's `app.asar.unpacked`.
 * @returns The package's `native/bin` there.
 */
export function appCastWindowsHelperRoot(unpackedRoot: string): string {
  return join(unpackedRoot, 'node_modules', ...OFFICIAL_APP_CAST_PACKAGE.split('/'), 'native', 'bin')
}

function readPackagedLibreOfficeKitVersion(unpackedRoot: string, desktopRoot: string): string {
  const unpackedManifest = join(unpackedRoot, 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'package.json')
  const manifestPath = existsSync(unpackedManifest)
    ? unpackedManifest
    : createRequire(join(desktopRoot, 'package.json')).resolve('@deepseek-ai/libreoffice-kit/package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown }
  if (typeof manifest.version !== 'string' || manifest.version === '') {
    throw new Error(`Windows application capture helper verification: @deepseek-ai/libreoffice-kit has no version at ${manifestPath}`)
  }
  return manifest.version
}

/**
 * Verify the Windows application capture helper unpacked beside `app.asar`: exact CPU directory alone, required files,
 * build record digest, matching LibreOffice Kit SDK version, and native PE architecture.
 * @param unpackedRoot - The package's `app.asar.unpacked`.
 * @param arch - CPU of the package.
 * @param desktopRoot - Desktop package root, whose manifest declares whether the package ships the official bundle.
 * @param options - Optional LibreOffice Kit version override for isolated tests.
 * @returns Path of the verified helper executable, or undefined when the package does not ship the official bundle.
 */
export function verifyAppCastWindowsHelper(
  unpackedRoot: string,
  arch: WindowsArchitecture,
  desktopRoot: string,
  options?: { readonly kitVersion?: string },
): string | undefined {
  const manifest = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
  if (manifest.dependencies?.[OFFICIAL_COMPUTER_USE_BUNDLE] === undefined) return undefined
  const root = appCastWindowsHelperRoot(unpackedRoot)
  const carried = existsSync(root) ? readdirSync(root).sort() : []
  if (carried.join(',') !== `win32-${arch}`) {
    throw new Error(`A Windows ${arch} package must carry the application capture helper for win32-${arch} alone beside its archive; found ${carried.length === 0 ? 'none' : carried.join(', ')}`)
  }
  const kitVersion = options?.kitVersion ?? readPackagedLibreOfficeKitVersion(unpackedRoot, desktopRoot)
  const helper = assertValidAppCastRecord(join(root, `win32-${arch}`), arch, kitVersion)
  assertWindowsArchitecture(helper, arch)
  return helper
}

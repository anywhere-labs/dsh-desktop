/** Provide the macOS helper of the official Computer Use bundle where its provider starts it, compiling it when the release ships none. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative, sep } from 'node:path'
import { OFFICIAL_APP_CAST_PACKAGE, OFFICIAL_CUA_PROVIDER_PACKAGE } from '../../src/upstream-family/official-cua.ts'

/** The official Web bundle carrying Computer Use; a Desktop package that depends on it ships the native providers. */
export const OFFICIAL_COMPUTER_USE_BUNDLE = '@deepseek-ai/dsh-web-app'

/** CPUs as the provider names its helper directories. */
export type CuaNativeArch = 'arm64' | 'x64'

/** Runs `/usr/bin/xcrun` with these arguments and throws when it fails. */
export type RunXcrun = (args: readonly string[]) => void

const runXcrun: RunXcrun = (args) => {
  const nodeDir = dirname(process.execPath)
  const currentPath = process.env.PATH ?? ''
  const pathParts = currentPath.split(':').filter(Boolean)
  const env = pathParts.includes(nodeDir) ? process.env : { ...process.env, PATH: `${nodeDir}${currentPath === '' ? '' : `:${currentPath}`}` }
  const result = spawnSync('/usr/bin/xcrun', args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 600_000 })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`xcrun ${args.join(' ')} ${result.signal ?? `exited with ${String(result.status)}`}: ${`${result.stdout}${result.stderr}`.trim()}`)
  }
}

/**
 * Locate the installed macOS provider when this Desktop package ships the official bundle.
 * @param desktopRoot - Desktop package root.
 * @returns The provider's package directory, or undefined when the package does not depend on the bundle.
 * @throws When the bundle is a dependency but its provider is not installed, as on other platforms.
 */
export function cuaNativePackageDir(desktopRoot: string): string | undefined {
  return officialProviderPackageDir(desktopRoot, OFFICIAL_CUA_PROVIDER_PACKAGE)
}

/**
 * Locate one of the official bundle's platform providers as the bundle resolves it, when this Desktop package ships the bundle.
 * @param desktopRoot - Desktop package root.
 * @param provider - Package name of the platform provider.
 * @returns The provider's package directory, or undefined when the package does not depend on the bundle.
 * @throws When the bundle is a dependency but the provider is not installed, as on a platform its manifest excludes.
 */
export function officialProviderPackageDir(desktopRoot: string, provider: string): string | undefined {
  const manifest = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
  if (manifest.dependencies?.[OFFICIAL_COMPUTER_USE_BUNDLE] === undefined) return undefined
  const bundle = createRequire(join(desktopRoot, 'package.json')).resolve(`${OFFICIAL_COMPUTER_USE_BUNDLE}/package.json`)
  return dirname(createRequire(bundle).resolve(`${provider}/package.json`))
}

/**
 * The helper of one CPU, where the provider looks it up for a Host process of that CPU.
 * Also requires the bundled `dsh-app-cast-helper` companion that `build_app.py` packages inside `Contents/Helpers/`.
 * @param arch - Helper CPU.
 * @param packageDir - Installed macOS provider package directory.
 * @returns Slash-separated path below the provider's package directory.
 */
export function cuaNativeExecutable(arch: CuaNativeArch, packageDir: string): string {
  const directory = `native/bin/darwin-${arch}`
  const receipt = JSON.parse(readFileSync(join(packageDir, directory, 'current.json'), 'utf8')) as { bundle?: unknown }
  if (typeof receipt.bundle !== 'string' || !/^[a-f0-9]{64}$/u.test(receipt.bundle)) throw new Error('Invalid official CUA application receipt')
  const app = `${directory}/${receipt.bundle}/DSH Computer Use.app`
  const path = `${app}/Contents/MacOS/dsh-cua-native`
  const companion = `${app}/Contents/Helpers/dsh-app-cast-helper`
  accessSync(join(packageDir, path), constants.X_OK)
  accessSync(join(packageDir, companion), constants.X_OK)
  return path
}

/**
 * Leave the helper of a CPU a package does not carry out of its payload. The provider keeps one helper application
 * per CPU below `native/bin/darwin-<cpu>/`, and the package for one CPU ships only that CPU's.
 * @param name - Package name.
 * @param entry - Slash-separated path below the package directory.
 * @param archs - CPUs the package carries.
 * @returns Omission reason, or undefined to keep the entry.
 */
export function cuaNativeExclusion(name: string, entry: string, archs: readonly string[]): string | undefined {
  if (name !== OFFICIAL_CUA_PROVIDER_PACKAGE) return undefined
  const arch = /^native\/bin\/darwin-([^/]+)(?:\/|$)/u.exec(entry)?.[1]
  return arch !== undefined && !archs.includes(arch) ? 'Computer Use helper other architecture' : undefined
}

const BUILD_FORMAT = 'dsh-desktop-cua-macos-2'
const EXCLUDED_NATIVE_DIRS = new Set(['bin', '.build', 'tests'])
const EXCLUDED_STAGED_DIRS = new Set(['bin', '.build'])

function swiftToolchainIdentity(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform !== 'darwin') return process.platform
  const result = spawnSync('/usr/bin/xcrun', ['--find', 'swift'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env })
  if (result.status === 0) {
    const swiftPath = result.stdout.trim()
    if (swiftPath !== '' && existsSync(swiftPath)) {
      const stat = statSync(swiftPath)
      return `${swiftPath}\0${String(stat.size)}\0${String(stat.mtimeMs)}\0${env.DEVELOPER_DIR ?? ''}\0${env.SDKROOT ?? ''}`
    }
  }
  return `unknown\0${env.DEVELOPER_DIR ?? ''}\0${env.SDKROOT ?? ''}`
}

function hashNativePackage(hash: ReturnType<typeof createHash>, label: string, packageDir: string): void {
  const manifestPath = join(packageDir, 'package.json')
  if (existsSync(manifestPath)) hash.update(`${label}/package.json\0`).update(readFileSync(manifestPath)).update('\0')
  const nativeDir = join(packageDir, 'native')
  if (!existsSync(nativeDir)) return
  const files: string[] = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue
      if (entry.isDirectory()) {
        if (!EXCLUDED_NATIVE_DIRS.has(entry.name)) walk(join(directory, entry.name))
      } else if (entry.isFile()) {
        files.push(join(directory, entry.name))
      }
    }
  }
  walk(nativeDir)
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const file of files) {
    const rel = relative(nativeDir, file).split(sep).join('/')
    hash.update(`${label}/native/${rel}\0`).update(readFileSync(file)).update('\0')
  }
}

function resolveLibreOfficeKitSdkRoot(desktopRoot: string): string | undefined {
  try {
    const manifest = createRequire(join(desktopRoot, 'package.json')).resolve('@deepseek-ai/libreoffice-kit/package.json')
    const sdkRoot = join(dirname(manifest), 'frame-forwarding')
    return existsSync(join(sdkRoot, 'sdk.json')) ? sdkRoot : undefined
  } catch {
    return undefined
  }
}

/**
 * Digest all inputs that affect the compiled macOS Computer Use helper and its bundled app-cast companion for one CPU.
 * @param packageDir - Installed macOS provider package directory.
 * @param arch - Helper CPU.
 * @param toolchainId - Optional toolchain fingerprint override.
 * @param options - Optional app-cast package directory and LibreOffice Kit frame-forwarding SDK directory.
 * @returns Hexadecimal SHA-256 digest.
 */
export function cuaNativeInputDigest(
  packageDir: string,
  arch: CuaNativeArch,
  toolchainId: string = swiftToolchainIdentity(),
  options?: { readonly appCastDir?: string; readonly libreOfficeKitSdkRoot?: string },
): string {
  const hash = createHash('sha256').update(`${BUILD_FORMAT}\0${arch}\0${toolchainId}\0`)
  hashNativePackage(hash, 'cua-macos', packageDir)
  if (options?.appCastDir !== undefined) hashNativePackage(hash, 'app-cast', options.appCastDir)
  const sdkRoot = options?.libreOfficeKitSdkRoot
  if (sdkRoot !== undefined) {
    const sdkManifest = join(sdkRoot, 'sdk.json')
    if (existsSync(sdkManifest)) {
      const sdkBytes = readFileSync(sdkManifest)
      hash.update('libreoffice-kit/sdk.json\0').update(sdkBytes).update('\0')
      const parsed = JSON.parse(sdkBytes.toString('utf8')) as {
        header?: string
        staticLibraries?: Readonly<Record<string, string>>
      }
      const extraFiles = [
        'LICENSE',
        parsed.header,
        parsed.staticLibraries?.[`darwin-${arch}`],
      ].filter((file): file is string => typeof file === 'string')
      for (const file of extraFiles) {
        const fullPath = join(sdkRoot, file)
        if (existsSync(fullPath)) hash.update(`libreoffice-kit/${file}\0`).update(readFileSync(fullPath)).update('\0')
      }
    }
  }
  return hash.digest('hex')
}

/**
 * Use a published signed application unchanged, or invoke the official application builder.
 * Each immutable application is selected by current.json; locally built applications are
 * tracked outside the package so subsequent builds can refresh their sources.
 *
 * In dsh 0.3.0, `build_app.py` builds the companion capture helper via `../app-cast/native/build.mjs`
 * (the upstream monorepo layout). Because installed packages live under `@deepseek-ai/dsh-cua-macos`
 * and `@deepseek-ai/dsh-app-cast`, local fallback builds stage both `native/` directories side by side
 * inside `desktopRoot/.desktop-build/cua-native/<arch>/sources/{cua-macos,app-cast}` so `build_app.py`
 * finds `app-cast/native/build.mjs` and Node resolves `@deepseek-ai/libreoffice-kit/frame-forwarding/sdk`
 * from `desktopRoot/node_modules`.
 */
export function prepareCuaNative(
  desktopRoot: string,
  archs: readonly CuaNativeArch[],
  run: RunXcrun = runXcrun,
  options?: { readonly toolchainId?: string },
): string[] {
  const packageDir = cuaNativePackageDir(desktopRoot)
  if (packageDir === undefined) return []
  const appCastDir = officialProviderPackageDir(desktopRoot, OFFICIAL_APP_CAST_PACKAGE)
  const libreOfficeKitSdkRoot = resolveLibreOfficeKitSdkRoot(desktopRoot)
  return archs.map((arch) => {
    const scratch = join(desktopRoot, '.desktop-build', 'cua-native', arch)
    const record = join(scratch, 'written-helper.sha256')
    const inputsRecord = join(scratch, 'inputs.sha256')
    const digest = cuaNativeInputDigest(packageDir, arch, options?.toolchainId, { appCastDir, libreOfficeKitSdkRoot })
    const directory = join(packageDir, 'native', 'bin', `darwin-${arch}`)
    if (existsSync(join(directory, 'current.json'))) {
      const existing = join(packageDir, cuaNativeExecutable(arch, packageDir))
      // Published signed bundles are authoritative. Only rebuild a helper this workspace produced when inputs changed.
      const written = existsSync(record) ? readFileSync(record, 'utf8') : undefined
      if (written === undefined || sha256(readFileSync(existing)) !== written) return existing
      if (process.env.DSH_CUA_NATIVE_NO_CACHE !== '1' && existsSync(inputsRecord) && readFileSync(inputsRecord, 'utf8') === digest) {
        return existing
      }
    }
    const stage = join(scratch, 'sources')
    rmSync(stage, { recursive: true, force: true })
    const cuaStage = join(stage, 'cua-macos', 'native')
    const appCastStage = join(stage, 'app-cast', 'native')
    mkdirSync(cuaStage, { recursive: true })
    mkdirSync(appCastStage, { recursive: true })
    const copyFilter = (sourcePath: string): boolean => !EXCLUDED_STAGED_DIRS.has(basename(sourcePath))
    const cuaNativeDir = join(packageDir, 'native')
    if (existsSync(cuaNativeDir)) cpSync(cuaNativeDir, cuaStage, { recursive: true, filter: copyFilter })
    const appCastNativeDir = appCastDir === undefined ? undefined : join(appCastDir, 'native')
    if (appCastNativeDir !== undefined && existsSync(appCastNativeDir)) cpSync(appCastNativeDir, appCastStage, { recursive: true, filter: copyFilter })
    try {
      run(['python3', join(cuaStage, 'build_app.py'), '--scratch-path', scratch,
        '--output-directory', directory, '--arch', arch === 'x64' ? 'x86_64' : 'arm64', '--variant', 'release', '--identity', '-'])
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
    const executable = join(packageDir, cuaNativeExecutable(arch, packageDir))
    mkdirSync(scratch, { recursive: true })
    writeFileSync(record, sha256(readFileSync(executable)))
    writeFileSync(inputsRecord, digest)
    return executable
  })
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

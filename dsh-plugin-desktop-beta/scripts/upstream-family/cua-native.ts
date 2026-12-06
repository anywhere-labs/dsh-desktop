/** Provide the macOS helper of the official Computer Use bundle where its provider starts it, compiling it when the release ships none. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, sep } from 'node:path'
import { OFFICIAL_CUA_PROVIDER_PACKAGE } from '../../src/upstream-family/official-cua.ts'

/** The official Computer Use bundle; a Desktop package that depends on it ships the bundle's macOS provider. */
export const OFFICIAL_COMPUTER_USE_BUNDLE = '@deepseek-ai/dsh-cua-bundle'

/** CPUs as the provider names its helper directories. */
export type CuaNativeArch = 'arm64' | 'x64'

/** Runs `/usr/bin/xcrun` with these arguments and throws when it fails. */
export type RunXcrun = (args: readonly string[]) => void

const runXcrun: RunXcrun = (args) => {
  const result = spawnSync('/usr/bin/xcrun', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 600_000 })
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
 * @param arch - Helper CPU.
 * @returns Slash-separated path below the provider's package directory.
 */
export function cuaNativeExecutable(arch: CuaNativeArch, packageDir: string): string {
  const directory = `native/bin/darwin-${arch}`
  const receipt = JSON.parse(readFileSync(join(packageDir, directory, 'current.json'), 'utf8')) as { bundle?: unknown }
  if (typeof receipt.bundle !== 'string' || !/^[a-f0-9]{64}$/u.test(receipt.bundle)) throw new Error('Invalid official CUA application receipt')
  const path = `${directory}/${receipt.bundle}/DSH Computer Use.app/Contents/MacOS/dsh-cua-native`
  accessSync(join(packageDir, path), constants.X_OK)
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

const BUILD_FORMAT = 'dsh-desktop-cua-macos-1'
const EXCLUDED_NATIVE_DIRS = new Set(['bin', '.build', 'tests'])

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

/**
 * Digest all inputs that affect the compiled macOS Computer Use helper for one CPU architecture.
 * @param packageDir - Installed macOS provider package directory.
 * @param arch - Helper CPU.
 * @param toolchainId - Optional toolchain fingerprint override.
 * @returns Hexadecimal SHA-256 digest.
 */
export function cuaNativeInputDigest(packageDir: string, arch: CuaNativeArch, toolchainId: string = swiftToolchainIdentity()): string {
  const hash = createHash('sha256').update(`${BUILD_FORMAT}\0${arch}\0${toolchainId}\0`)
  const manifestPath = join(packageDir, 'package.json')
  if (existsSync(manifestPath)) hash.update('package.json\0').update(readFileSync(manifestPath)).update('\0')
  const nativeDir = join(packageDir, 'native')
  if (existsSync(nativeDir)) {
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
      hash.update(`native/${rel}\0`).update(readFileSync(file)).update('\0')
    }
  }
  return hash.digest('hex')
}

/**
 * Use a published signed application unchanged, or invoke the official application builder.
 * Each immutable application is selected by current.json; locally built applications are
 * tracked outside the package so subsequent builds can refresh their sources.
 */
export function prepareCuaNative(
  desktopRoot: string,
  archs: readonly CuaNativeArch[],
  run: RunXcrun = runXcrun,
  options?: { readonly toolchainId?: string },
): string[] {
  const packageDir = cuaNativePackageDir(desktopRoot)
  if (packageDir === undefined) return []
  return archs.map((arch) => {
    const scratch = join(desktopRoot, '.desktop-build', 'cua-native', arch)
    const record = join(scratch, 'written-helper.sha256')
    const inputsRecord = join(scratch, 'inputs.sha256')
    const digest = cuaNativeInputDigest(packageDir, arch, options?.toolchainId)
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
    run(['python3', join(packageDir, 'native', 'build_app.py'), '--scratch-path', scratch,
      '--output-directory', directory, '--arch', arch === 'x64' ? 'x86_64' : 'arm64', '--variant', 'release', '--identity', '-'])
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

/** Build the official Computer Use helpers for the Desktop packages that ship the official bundle, and only for them. */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { cuaNativeExclusion, prepareCuaNative, type RunXcrun } from '../../scripts/upstream-family/cua-native.ts'
import { nextRuntimeFileExclusion } from '../../scripts/runtime-file-policy.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const BUNDLE = '@deepseek-ai/dsh-cua-bundle'
const PROVIDER = '@deepseek-ai/dsh-cua-macos'
const APP_CAST = '@deepseek-ai/dsh-app-cast'
const LIBREOFFICE_KIT = '@deepseek-ai/libreoffice-kit'

function write(path: string, content: string | Buffer, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, mode === undefined ? undefined : { mode })
}

/** A Desktop package root, with the official bundle as a dependency and its providers installed unless omitted. */
function desktop(options: { bundle?: boolean; provider?: boolean; appCast?: boolean; libreOfficeKit?: boolean } = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-cua-native-')))
  roots.push(root)
  const bundle = options.bundle ?? true
  write(join(root, 'package.json'), JSON.stringify({ name: 'dsh-plugin-desktop-beta', dependencies: bundle ? { [BUNDLE]: '0.3.0-alpha.1' } : {} }))
  if (bundle) write(join(root, 'node_modules', BUNDLE, 'package.json'), JSON.stringify({ name: BUNDLE, version: '0.3.0-alpha.1' }))
  if (bundle && (options.provider ?? true)) {
    write(join(root, 'node_modules', PROVIDER, 'package.json'), JSON.stringify({ name: PROVIDER, version: '0.3.0-alpha.1' }))
    write(join(root, 'node_modules', PROVIDER, 'native', 'build_app.py'), '# build_app\n')
    write(join(root, 'node_modules', PROVIDER, 'native', 'Package.swift'), '// swift\n')
    write(join(root, 'node_modules', PROVIDER, 'native', 'Sources', 'main.swift'), 'print("v1")\n')
    write(join(root, 'node_modules', PROVIDER, 'native', 'tests', 'swift', 'Tests.swift'), '// test\n')
  }
  if (bundle && (options.appCast ?? true)) {
    write(join(root, 'node_modules', APP_CAST, 'package.json'), JSON.stringify({ name: APP_CAST, version: '0.3.0-alpha.1' }))
    write(join(root, 'node_modules', APP_CAST, 'native', 'build.mjs'), '// build app-cast\n')
    write(join(root, 'node_modules', APP_CAST, 'native', 'macos', 'Main.swift'), 'print("cast-v1")\n')
  }
  if (options.libreOfficeKit ?? true) {
    write(join(root, 'node_modules', LIBREOFFICE_KIT, 'package.json'), JSON.stringify({
      name: LIBREOFFICE_KIT, version: '0.2.5',
      exports: { './package.json': './package.json', './frame-forwarding/sdk': './frame-forwarding/sdk.json' },
    }))
    write(join(root, 'node_modules', LIBREOFFICE_KIT, 'frame-forwarding', 'sdk.json'), JSON.stringify({
      version: '0.2.5',
      header: 'include/dsh_frame_forwarding.h',
      staticLibraries: {
        'darwin-arm64': 'prebuilds/darwin-arm64/libdsh_frame_forwarding_sdk.a',
        'darwin-x64': 'prebuilds/darwin-x64/libdsh_frame_forwarding_sdk.a',
      },
    }))
    write(join(root, 'node_modules', LIBREOFFICE_KIT, 'frame-forwarding', 'LICENSE'), 'MIT\n')
    write(join(root, 'node_modules', LIBREOFFICE_KIT, 'frame-forwarding', 'include', 'dsh_frame_forwarding.h'), '// header\n')
    write(join(root, 'node_modules', LIBREOFFICE_KIT, 'frame-forwarding', 'prebuilds', 'darwin-arm64', 'libdsh_frame_forwarding_sdk.a'), 'arm64-a')
    write(join(root, 'node_modules', LIBREOFFICE_KIT, 'frame-forwarding', 'prebuilds', 'darwin-x64', 'libdsh_frame_forwarding_sdk.a'), 'x64-a')
  }
  return root
}

/** Model the official builder's immutable application (including bundled app-cast companion) and receipt. */
function application(directory: string, bytes: string, options: { companion?: boolean } = {}): string {
  const bundle = createHash('sha256').update(bytes).digest('hex')
  const app = join(directory, bundle, 'DSH Computer Use.app')
  const executable = join(app, 'Contents', 'MacOS', 'dsh-cua-native')
  write(executable, bytes, 0o755)
  if (options.companion ?? true) {
    write(join(app, 'Contents', 'Helpers', 'dsh-app-cast-helper'), `companion:${bytes}`, 0o755)
  }
  write(join(directory, 'current.json'), JSON.stringify({ bundle }))
  return executable
}

function applicationBuilder(product: (arch: string) => string, options: { companion?: boolean; inspect?: (args: readonly string[]) => void } = {}) {
  return vi.fn<RunXcrun>((args) => {
    options.inspect?.(args)
    application(args[args.indexOf('--output-directory') + 1]!, product(args[args.indexOf('--arch') + 1]!), { companion: options.companion })
  })
}

it('stages cua-macos and app-cast side by side so build_app.py resolves ../app-cast/native/build.mjs, and cleans the staging tree', () => {
  const root = desktop()
  const stagedChecks: { script: string; companionScriptExists: boolean; testsStaged: boolean }[] = []
  const run = applicationBuilder(arch => `helper ${arch}`, {
    inspect: (args) => {
      const script = args[1]!
      const nativeRoot = dirname(script)
      const siblingCompanion = join(nativeRoot, '..', '..', 'app-cast', 'native', 'build.mjs')
      stagedChecks.push({
        script,
        companionScriptExists: existsSync(siblingCompanion),
        testsStaged: existsSync(join(nativeRoot, 'tests', 'swift', 'Tests.swift')),
      })
    },
  })
  const helpers = prepareCuaNative(root, ['arm64', 'x64'], run)
  expect(helpers.map(path => readFileSync(path, 'utf8'))).toEqual(['helper arm64', 'helper x86_64'])
  expect(stagedChecks).toHaveLength(2)
  for (const [index, [args]] of run.mock.calls.entries()) {
    const arch = index === 0 ? 'arm64' : 'x64'
    expect(args[0]).toBe('python3')
    expect(args[1]).toBe(join(root, '.desktop-build', 'cua-native', arch, 'sources', 'cua-macos', 'native', 'build_app.py'))
    expect(args.slice(-4)).toEqual(['--variant', 'release', '--identity', '-'])
    expect(stagedChecks[index]!.companionScriptExists).toBe(true)
    expect(stagedChecks[index]!.testsStaged).toBe(true)
    expect(existsSync(join(root, '.desktop-build', 'cua-native', arch, 'sources'))).toBe(false)
  }
})

it('reuses cached helpers until cua-macos, app-cast, LibreOffice Kit SDK or toolchain inputs change, and preserves an official replacement', () => {
  const root = desktop()
  const providerNative = join(root, 'node_modules', PROVIDER, 'native')
  const appCastNative = join(root, 'node_modules', APP_CAST, 'native')
  const kitPrebuild = join(root, 'node_modules', LIBREOFFICE_KIT, 'frame-forwarding', 'prebuilds', 'darwin-arm64', 'libdsh_frame_forwarding_sdk.a')
  let bytes = 'first'
  const run = applicationBuilder(() => bytes)
  const [first] = prepareCuaNative(root, ['arm64'], run, { toolchainId: 'swift-1' })
  expect(run).toHaveBeenCalledTimes(1)

  // Unchanged inputs reuse the built helper without calling Swift again.
  bytes = 'second'
  expect(prepareCuaNative(root, ['arm64'], run, { toolchainId: 'swift-1' })).toEqual([first])
  expect(run).toHaveBeenCalledTimes(1)

  // Ignored native build/test directories do not invalidate the helper cache.
  write(join(providerNative, '.build', 'state.json'), '{}')
  write(join(providerNative, 'tests', 'swift', 'Tests.swift'), '// edited test\n')
  expect(prepareCuaNative(root, ['arm64'], run, { toolchainId: 'swift-1' })).toEqual([first])
  expect(run).toHaveBeenCalledTimes(1)

  // Modifying cua-macos Swift source invalidates the cache.
  write(join(providerNative, 'Sources', 'main.swift'), 'print("v2")\n')
  const [second] = prepareCuaNative(root, ['arm64'], run, { toolchainId: 'swift-1' })
  expect(second).not.toBe(first)
  expect(readFileSync(second!, 'utf8')).toBe('second')
  expect(run).toHaveBeenCalledTimes(2)

  // Modifying app-cast companion Swift source invalidates the cache too.
  bytes = 'third'
  write(join(appCastNative, 'macos', 'Main.swift'), 'print("cast-v2")\n')
  const [third] = prepareCuaNative(root, ['arm64'], run, { toolchainId: 'swift-1' })
  expect(readFileSync(third!, 'utf8')).toBe('third')
  expect(run).toHaveBeenCalledTimes(3)

  // Updating the linked LibreOffice Kit SDK static archive invalidates the cache.
  bytes = 'fourth'
  write(kitPrebuild, 'arm64-a-v2')
  const [fourth] = prepareCuaNative(root, ['arm64'], run, { toolchainId: 'swift-1' })
  expect(readFileSync(fourth!, 'utf8')).toBe('fourth')
  expect(run).toHaveBeenCalledTimes(4)

  // Changing toolchain fingerprint invalidates the cache as well.
  bytes = 'fifth'
  const [fifth] = prepareCuaNative(root, ['arm64'], run, { toolchainId: 'swift-2' })
  expect(readFileSync(fifth!, 'utf8')).toBe('fifth')
  expect(run).toHaveBeenCalledTimes(5)

  // Official published replacements are preserved without rebuilding.
  const official = application(join(providerNative, 'bin', 'darwin-arm64'), 'official')
  expect(prepareCuaNative(root, ['arm64'], run, { toolchainId: 'swift-2' })).toEqual([official])
  expect(run).toHaveBeenCalledTimes(5)
})

it('uses a published application without invoking the builder and rejects a bundle missing dsh-app-cast-helper', () => {
  const root = desktop()
  const directory = join(root, 'node_modules', PROVIDER, 'native', 'bin', 'darwin-arm64')
  const official = application(directory, 'official')
  const run = applicationBuilder(() => 'unexpected')
  expect(prepareCuaNative(root, ['arm64'], run)).toEqual([official])
  expect(run).not.toHaveBeenCalled()

  // A bundle lacking Contents/Helpers/dsh-app-cast-helper fails verification.
  const missingCompanionRoot = desktop()
  const incompleteRun = applicationBuilder(() => 'no-companion', { companion: false })
  expect(() => prepareCuaNative(missingCompanionRoot, ['arm64'], incompleteRun)).toThrow(/dsh-app-cast-helper/u)
})

it.each(['../escape', '', 'not-a-digest'])('rejects an invalid application receipt (%j) without rebuilding', (bundle) => {
  const root = desktop()
  const directory = join(root, 'node_modules', PROVIDER, 'native', 'bin', 'darwin-arm64')
  write(join(directory, 'current.json'), JSON.stringify({ bundle }))
  const run = applicationBuilder(() => 'unexpected')
  expect(() => prepareCuaNative(root, ['arm64'], run)).toThrow('Invalid official CUA application receipt')
  expect(run).not.toHaveBeenCalled()
})

it('builds nothing for a package that does not ship the official bundle', () => {
  const root = desktop({ bundle: false })
  const run = applicationBuilder(() => 'unused')
  expect(prepareCuaNative(root, ['arm64', 'x64'], run)).toEqual([])
  expect(run).not.toHaveBeenCalled()
})

it('fails when the package ships the bundle but its macOS provider or app-cast companion package is not installed', () => {
  const run = applicationBuilder(() => 'unused')
  expect(() => prepareCuaNative(desktop({ provider: false }), ['arm64'], run)).toThrow(PROVIDER)
  expect(() => prepareCuaNative(desktop({ appCast: false }), ['arm64'], run)).toThrow(APP_CAST)
  expect(run).not.toHaveBeenCalled()
})

it('leaves the helper of a CPU a package does not carry out of its payload', () => {
  expect(cuaNativeExclusion(PROVIDER, 'native/bin/darwin-x64/dsh-cua-native', ['arm64'])).toBe('Computer Use helper other architecture')
  expect(cuaNativeExclusion(PROVIDER, 'native/bin/darwin-arm64', ['x64'])).toBe('Computer Use helper other architecture')
  expect(cuaNativeExclusion(PROVIDER, 'native/bin/darwin-arm64/dsh-cua-native', ['arm64'])).toBeUndefined()
  expect(cuaNativeExclusion(PROVIDER, 'native/bin/darwin-x64/dsh-cua-native', ['arm64', 'x64'])).toBeUndefined()
  expect(cuaNativeExclusion(PROVIDER, 'native/Sources/main.swift', ['arm64'])).toBeUndefined()
  expect(cuaNativeExclusion('@trycua/cua-driver-darwin-x64', 'native/bin/darwin-x64/driver', ['arm64'])).toBeUndefined()
  const path = `${PROVIDER}/native/bin/darwin-x64/dsh-cua-native`
  expect(nextRuntimeFileExclusion(path, { platform: 'darwin', archs: ['arm64'] })).toBe('Computer Use helper other architecture')
  expect(nextRuntimeFileExclusion(path, { platform: 'darwin', archs: ['arm64', 'x64'] })).toBeUndefined()
})

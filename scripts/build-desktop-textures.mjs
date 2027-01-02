// Build the pinned Desktop receiver, Host hop and Main ingress using upstream's target toolchain and build records.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifySharedTextureAddons } from '../deepseek-harness/apps/desktop/scripts/verify-shared-texture.mjs'

export const CACHE_FORMAT = 'dsh-desktop-textures-1'

const defaultClangVersion = new Map()

function readClangVersion(env) {
  if (env === process.env && defaultClangVersion.has('darwin')) {
    return defaultClangVersion.get('darwin')
  }
  const result = spawnSync('clang++', ['--version'], {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const version = result.status === 0 ? (result.stdout ?? '').trim() : 'unknown'
  if (env === process.env) {
    defaultClangVersion.set('darwin', version)
  }
  return version
}

function hashEntry(hash, baseRoot, targetPath, prefix) {
  if (!existsSync(targetPath)) return
  const stats = statSync(targetPath)
  if (stats.isFile()) {
    const label = prefix ?? relative(baseRoot, targetPath).split(sep).join('/')
    hash.update(`${label}\0`).update(readFileSync(targetPath)).update('\0')
    return
  }
  if (!stats.isDirectory()) return
  const files = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) walk(fullPath)
      else if (entry.isFile()) files.push(fullPath)
    }
  }
  walk(targetPath)
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const file of files) {
    const rel = relative(baseRoot, file).split(sep).join('/')
    const label = prefix ? `${prefix}/${rel}` : rel
    hash.update(`${label}\0`).update(readFileSync(file)).update('\0')
  }
}

function resolveNodeApiHeadersRoot(desktopRoot) {
  try {
    return dirname(createRequire(join(desktopRoot, 'package.json')).resolve('node-api-headers/package.json'))
  } catch {
    return dirname(createRequire(import.meta.url).resolve('node-api-headers/package.json'))
  }
}

function frameForwardingNativeEntry(upstream) {
  const promoted = 'packages/shared-texture/frame-forwarding/native'
  return existsSync(join(upstream, promoted)) ? promoted : 'packages/experimental/frame-forwarding/native'
}

export function textureInputsDigest({
  upstream,
  desktopRoot,
  platform,
  arch,
  toolchainId,
  env = process.env,
  scriptPath = fileURLToPath(import.meta.url),
}) {
  const hash = createHash('sha256')
  hash.update(`${CACHE_FORMAT}\0${platform}\0${arch}\0`)

  if (toolchainId !== undefined) {
    hash.update(`toolchain:${toolchainId}\0`)
  } else if (platform === 'darwin') {
    hash.update(`clang:${readClangVersion(env)}\0${env.DEVELOPER_DIR ?? ''}\0${env.SDKROOT ?? ''}\0`)
  } else if (platform === 'win32') {
    hash.update(
      `msvc:${env.VSCMD_ARG_TGT_ARCH ?? ''}\0${env.VCToolsVersion ?? ''}\0${env.WindowsSDKVersion ?? ''}\0${env.DSH_NODE_INCLUDE ?? ''}\0`,
    )
  }

  if (env.DSH_NODE_INCLUDE && existsSync(env.DSH_NODE_INCLUDE)) {
    hashEntry(hash, env.DSH_NODE_INCLUDE, env.DSH_NODE_INCLUDE, 'DSH_NODE_INCLUDE')
  } else {
    const headersRoot = resolveNodeApiHeadersRoot(desktopRoot)
    hashEntry(hash, headersRoot, join(headersRoot, 'package.json'), 'node-api-headers/package.json')
    hashEntry(hash, headersRoot, join(headersRoot, 'include'), 'node-api-headers')
    hashEntry(hash, headersRoot, join(headersRoot, 'def'), 'node-api-headers')
  }

  for (const entry of [
    'apps/desktop/native/shared-texture',
    'apps/desktop/scripts/native-package-builds.mjs',
    'apps/desktop/scripts/verify-shared-texture.mjs',
    frameForwardingNativeEntry(upstream),
  ]) {
    hashEntry(hash, upstream, join(upstream, entry))
  }
  hashEntry(hash, dirname(scriptPath), scriptPath, 'build-desktop-textures.mjs')

  return hash.digest('hex')
}

/**
 * Parse CLI arguments for `build-desktop-textures.mjs`.
 * @param {readonly string[]} argv - Arguments after the script path.
 * @param {string} [defaultArch] - Default architecture when none are passed.
 * @returns {{ archs: string[], optional: boolean }} Parsed target architectures and optional flag.
 */
export function parseBuildDesktopTexturesArgs(argv, defaultArch = process.arch) {
  let optional = false
  const archs = []
  for (const arg of argv) {
    if (arg === '--optional') {
      optional = true
      continue
    }
    if (arg.startsWith('--')) {
      throw new Error(`Usage: node scripts/build-desktop-textures.mjs [--optional] [arch...] (unknown flag: ${arg})`)
    }
    archs.push(arg)
  }
  return {
    archs: archs.length > 0 ? archs : [defaultArch],
    optional,
  }
}

/**
 * Visual Studio component id required for a Windows target architecture.
 * @param {string} arch - Target architecture (`x64` or `arm64`).
 * @returns {string} Visual Studio component identifier.
 */
export function windowsVcToolsComponent(arch) {
  return arch === 'arm64' ? 'Microsoft.VisualStudio.Component.VC.Tools.ARM64' : 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64'
}

function collectErrorText(error) {
  const parts = []
  const visited = new Set()
  const visit = (value) => {
    if (value == null || visited.has(value)) return
    if (typeof value === 'string') {
      if (value) parts.push(value)
      return
    }
    if (typeof value !== 'object') return
    visited.add(value)
    if (typeof value.code === 'string' && value.code) parts.push(value.code)
    if (typeof value.message === 'string' && value.message) parts.push(value.message)
    if (typeof value.stdout === 'string' && value.stdout) parts.push(value.stdout)
    else if (Buffer.isBuffer(value.stdout)) parts.push(value.stdout.toString('utf8'))
    if (typeof value.stderr === 'string' && value.stderr) parts.push(value.stderr)
    else if (Buffer.isBuffer(value.stderr)) parts.push(value.stderr.toString('utf8'))
    if (Array.isArray(value.output)) {
      for (const item of value.output) visit(item)
    }
    if (value.cause !== undefined) visit(value.cause)
  }
  visit(error)
  return parts.join('\n')
}

/**
 * Whether a native build failure is caused by a missing C++ toolchain or OS SDK.
 * @param {unknown} error - Thrown build error.
 * @param {NodeJS.Platform} [platform] - Target platform.
 * @returns {boolean} True when the host lacks the platform C++ toolchain or SDK.
 */
export function isMissingToolchainError(error, platform = process.platform) {
  const text = collectErrorText(error)
  if (platform === 'win32') {
    return /needs Visual Studio C\+\+ build tools/i.test(text)
      || /vcvarsall\.bat/i.test(text)
      || /(?:cl|lib)\.exe\b.*(?:ENOENT|not recognized|cannot find)/i.test(text)
      || /ENOENT.*\b(?:cl|lib)\.exe\b/i.test(text)
      || /Cannot open include file:\s*'(?:windows|d3d11|dxgi|bcrypt)\.h'/i.test(text)
      || /cannot open file\s*'(?:bcrypt|dxgi|d3d11|advapi32|delayimp)\.lib'/i.test(text)
  }
  if (platform === 'darwin') {
    return /No developer tools were found|invalid active developer path/i.test(text)
      || /clang\+\+.*ENOENT|ENOENT.*clang\+\+/i.test(text)
  }
  return false
}

function defaultCompile(app, arch, env) {
  const result = spawnSync(process.execPath, [join(app, 'native/shared-texture/scripts/build.ts'), '--arch', arch], {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (!result.error && result.status === 0) {
    if (result.stdout) process.stdout.write(result.stdout)
    if (result.stderr) process.stderr.write(result.stderr)
    return
  }
  const detail = [result.stderr, result.stdout, result.error?.message]
    .filter(value => typeof value === 'string' && value.trim().length > 0)
    .join('\n')
    .trim()
  const error = new Error(
    detail || `shared-texture: native build exited with ${String(result.status ?? result.signal ?? 'error')}`,
    result.error ? { cause: result.error } : undefined,
  )
  error.stdout = result.stdout ?? ''
  error.stderr = result.stderr ?? ''
  error.output = [null, error.stdout, error.stderr]
  if (result.error && typeof result.error === 'object' && 'code' in result.error) {
    error.code = result.error.code
  }
  throw error
}

function flushCapturedOutput(error, stderrOnly = false) {
  if (error == null || typeof error !== 'object') return
  const out = typeof error.stdout === 'string' ? error.stdout : Buffer.isBuffer(error.stdout) ? error.stdout.toString('utf8') : ''
  const err = typeof error.stderr === 'string' ? error.stderr : Buffer.isBuffer(error.stderr) ? error.stderr.toString('utf8') : ''
  if (out) (stderrOnly ? process.stderr : process.stdout).write(out)
  if (err) process.stderr.write(err)
}

function missingToolchainError(platform, arch, cause, strictForced) {
  if (platform === 'win32') {
    const component = windowsVcToolsComponent(arch)
    const lines = [
      `shared-texture: building native Office preview addons for win32-${arch} requires Visual Studio C++ Build Tools (MSVC) and a Windows 10/11 SDK.`,
      `Required workload & component: "Desktop development with C++" (Microsoft.VisualStudio.Workload.VCTools, ${component}, and Windows SDK).`,
      `Install via Visual Studio Installer or run: winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --add ${component} --includeRecommended"`,
    ]
    if (!strictForced) {
      lines.push('For local UI development without MSVC, run `corepack yarn dev` or `corepack yarn fast:dev` (or set DSH_DESKTOP_TEXTURES_OPTIONAL=1); Office preview will fall back to PDF/spreadsheet preview.')
    }
    return new Error(lines.join('\n'), { cause })
  }
  const lines = [
    `shared-texture: building native Office preview addons for darwin-${arch} requires Xcode Command Line Tools (clang++).`,
    'Install them by running: xcode-select --install',
  ]
  if (!strictForced) {
    lines.push('For local UI development without Xcode Command Line Tools, run `corepack yarn dev` or `corepack yarn fast:dev` (or set DSH_DESKTOP_TEXTURES_OPTIONAL=1); Office preview will fall back to PDF/spreadsheet preview.')
  }
  return new Error(lines.join('\n'), { cause })
}

export async function buildDesktopTextures(desktopRoot, archs, options = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin' && platform !== 'win32') return
  const env = options.env ?? process.env
  const upstream = options.upstream ?? resolve(import.meta.dirname, '../deepseek-harness')
  const optional = options.optional ?? (env.DSH_DESKTOP_TEXTURES_OPTIONAL === '1')
  const strictForced = options.optional === false
  const warn = options.warn ?? console.warn

  const nativeDir = join(upstream, 'apps/desktop/native/shared-texture')
  const buildScript = join(nativeDir, 'scripts/build.ts')
  if (!existsSync(nativeDir) || (options.compile === undefined && !existsSync(buildScript))) {
    throw new Error(
      `shared-texture: upstream sources are missing under ${nativeDir}. Run \`git submodule update --init --recursive\` first.`,
    )
  }

  const cacheRoot = options.cacheDir ?? join(desktopRoot, '.desktop-build', 'textures-cache')
  const noCache = options.useCache === false || env.DSH_DESKTOP_TEXTURES_NO_CACHE === '1'
  const verify = options.verify ?? verifySharedTextureAddons
  const compile = options.compile ?? ((app, arch) => defaultCompile(app, arch, env))

  const digests = new Map()
  const missed = []

  for (const arch of archs) {
    const digest = textureInputsDigest({
      upstream,
      desktopRoot,
      platform,
      arch,
      toolchainId: options.toolchainId,
      env,
    })
    digests.set(arch, digest)
    if (noCache) {
      missed.push(arch)
      continue
    }
    const cacheEntry = join(cacheRoot, `${platform}-${arch}`)
    const stampFile = join(cacheEntry, 'inputs.sha256')
    const targetDir = join(desktopRoot, 'lib', 'native', `${platform}-${arch}`)
    if (!existsSync(stampFile) || readFileSync(stampFile, 'utf8') !== digest) {
      missed.push(arch)
      continue
    }
    try {
      rmSync(targetDir, { recursive: true, force: true })
      mkdirSync(targetDir, { recursive: true })
      for (const item of readdirSync(cacheEntry, { withFileTypes: true })) {
        if (item.name === 'inputs.sha256') continue
        cpSync(join(cacheEntry, item.name), join(targetDir, item.name), { recursive: true })
      }
      await verify(desktopRoot, { platform, arch })
      if (!existsSync(join(targetDir, 'frame-forwarding.LICENSE')) || !existsSync(join(targetDir, 'win-delay-load.LICENSE'))) {
        throw new Error('Missing cached license files')
      }
      console.log(`shared-texture: reused cached ${platform}-${arch} addons`)
    } catch {
      rmSync(targetDir, { recursive: true, force: true })
      rmSync(cacheEntry, { recursive: true, force: true })
      missed.push(arch)
    }
  }

  if (missed.length === 0) return

  const work = join(desktopRoot, '.desktop-build')
  mkdirSync(work, { recursive: true })
  // The upstream builder resolves its sources and output relative to itself. Isolate each invocation so parallel
  // variant builds have their own output, and resolve node-api-headers from the desktop workspace's devDependencies.
  const scratch = mkdtempSync(join(work, 'textures-'))
  try {
    for (const entry of [
      'apps/desktop/native/shared-texture',
      'apps/desktop/scripts/native-package-builds.mjs',
      'apps/desktop/scripts/verify-shared-texture.mjs',
      frameForwardingNativeEntry(upstream),
    ]) {
      const target = join(scratch, entry)
      mkdirSync(dirname(target), { recursive: true })
      cpSync(join(upstream, entry), target, { recursive: true })
    }
    const app = join(scratch, 'apps/desktop')
    for (const arch of missed) {
      const relativeNative = join('lib/native', `${platform}-${arch}`)
      const targetDir = join(desktopRoot, relativeNative)
      try {
        compile(app, arch)
        await verify(app, { platform, arch })
        cpSync(join(app, relativeNative), targetDir, { recursive: true })
        cpSync(join(app, 'native/shared-texture/win-delay-load.LICENSE'), join(targetDir, 'win-delay-load.LICENSE'))

        if (!noCache) {
          mkdirSync(cacheRoot, { recursive: true })
          const cacheEntry = join(cacheRoot, `${platform}-${arch}`)
          const stage = mkdtempSync(join(cacheRoot, `.stage-${platform}-${arch}-`))
          try {
            cpSync(targetDir, stage, { recursive: true })
            writeFileSync(join(stage, 'inputs.sha256'), digests.get(arch))
            rmSync(cacheEntry, { recursive: true, force: true })
            renameSync(stage, cacheEntry)
          } catch {
            rmSync(stage, { recursive: true, force: true })
          }
        }
      } catch (error) {
        rmSync(targetDir, { recursive: true, force: true })
        const missingToolchain = isMissingToolchainError(error, platform)
        if (optional) {
          if (missingToolchain && platform === 'win32') {
            const component = windowsVcToolsComponent(arch)
            warn(
              `shared-texture: skipping native Office preview addons for win32-${arch} in dev mode (Visual Studio C++ Build Tools / MSVC or Windows SDK not found: ${component}).`,
            )
            warn(
              `shared-texture: Office preview will fall back to PDF/spreadsheet preview. To enable native Office preview or build Windows installers, install Visual Studio 2022 Build Tools with "Desktop development with C++" (Microsoft.VisualStudio.Workload.VCTools, ${component}, and Windows SDK).`,
            )
          } else if (missingToolchain && platform === 'darwin') {
            warn(`shared-texture: skipping native Office preview addons for darwin-${arch} in dev mode (Xcode Command Line Tools / clang++ not found).`)
            warn('shared-texture: Office preview will fall back to PDF/spreadsheet preview. Run `xcode-select --install` to enable native Office preview.')
          } else {
            flushCapturedOutput(error, true)
            const reason = error instanceof Error ? error.message : String(error)
            warn(`shared-texture: continuing dev build without native Office preview addons for ${platform}-${arch}: ${reason}`)
          }
          continue
        }
        flushCapturedOutput(error, false)
        if (missingToolchain) {
          throw missingToolchainError(platform, arch, error, strictForced)
        }
        throw error
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { archs, optional } = parseBuildDesktopTexturesArgs(process.argv.slice(2))
  await buildDesktopTextures(process.cwd(), archs, optional ? { optional: true } : {})
}

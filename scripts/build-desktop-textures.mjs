// Build the pinned Desktop receiver, Host hop and Main ingress using upstream's target toolchain and build records.
import { execFileSync, spawnSync } from 'node:child_process'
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
    'packages/experimental/frame-forwarding/native',
  ]) {
    hashEntry(hash, upstream, join(upstream, entry))
  }
  hashEntry(hash, dirname(scriptPath), scriptPath, 'build-desktop-textures.mjs')

  return hash.digest('hex')
}

export async function buildDesktopTextures(desktopRoot, archs, options = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin' && platform !== 'win32') return
  const env = options.env ?? process.env
  const upstream = options.upstream ?? resolve(import.meta.dirname, '../deepseek-harness')
  const cacheRoot = options.cacheDir ?? join(desktopRoot, '.desktop-build', 'textures-cache')
  const noCache = options.useCache === false || env.DSH_DESKTOP_TEXTURES_NO_CACHE === '1'
  const verify = options.verify ?? verifySharedTextureAddons
  const compile = options.compile ?? ((app, arch) => {
    execFileSync(process.execPath, [join(app, 'native/shared-texture/scripts/build.ts'), '--arch', arch], {
      stdio: 'inherit',
      env,
    })
  })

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
      'packages/experimental/frame-forwarding/native',
    ]) {
      const target = join(scratch, entry)
      mkdirSync(dirname(target), { recursive: true })
      cpSync(join(upstream, entry), target, { recursive: true })
    }
    const app = join(scratch, 'apps/desktop')
    for (const arch of missed) {
      compile(app, arch)
      await verify(app, { platform, arch })
      const relativeNative = join('lib/native', `${platform}-${arch}`)
      const targetDir = join(desktopRoot, relativeNative)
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
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildDesktopTextures(process.cwd(), process.argv.slice(2).length ? process.argv.slice(2) : [process.arch])
}

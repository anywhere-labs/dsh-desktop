import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { buildDesktopTextures } from './build-desktop-textures.mjs'

function setupFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-textures-cache-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const upstream = join(root, 'upstream')
  const desktopRoot = join(root, 'desktop')
  const headersRoot = join(desktopRoot, 'node_modules', 'node-api-headers')

  const write = (file, content = '') => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }

  write(join(desktopRoot, 'package.json'), JSON.stringify({ name: 'test-desktop' }))
  write(join(headersRoot, 'package.json'), JSON.stringify({ name: 'node-api-headers', version: '1.9.0' }))
  write(join(headersRoot, 'include', 'node_api.h'), '// node_api\n')
  write(join(headersRoot, 'def', 'node_api.def'), 'EXPORTS\n')

  write(join(upstream, 'apps/desktop/native/shared-texture/hop.cc'), '// hop\n')
  write(join(upstream, 'apps/desktop/native/shared-texture/win-delay-load.LICENSE'), 'MIT\n')
  write(join(upstream, 'apps/desktop/scripts/native-package-builds.mjs'), 'export {}\n')
  write(join(upstream, 'apps/desktop/scripts/verify-shared-texture.mjs'), 'export {}\n')
  write(join(upstream, 'packages/experimental/frame-forwarding/native/receiver.cc'), '// receiver\n')
  write(join(upstream, 'packages/experimental/frame-forwarding/native/LICENSE'), 'MIT\n')

  let compiles = 0
  const compile = (app, arch) => {
    compiles++
    const out = join(app, 'lib', 'native', `darwin-${arch}`)
    write(join(out, 'shared-texture-hop.node'), `binary-${compiles}`)
    write(join(out, 'shared-texture-ingress.node'), `binary-${compiles}`)
    write(join(out, 'frame-forwarding.node'), `binary-${compiles}`)
    write(join(out, 'frame-forwarding.LICENSE'), 'MIT\n')
  }

  const verify = async (dir, { platform, arch }) => {
    const out = join(dir, 'lib', 'native', `${platform}-${arch}`)
    for (const file of ['shared-texture-hop.node', 'shared-texture-ingress.node', 'frame-forwarding.node']) {
      const contents = readFileSync(join(out, file), 'utf8')
      if (!contents.startsWith('binary-')) throw new Error(`corrupt ${file}`)
    }
  }

  return { root, upstream, desktopRoot, compile, verify, getCompiles: () => compiles }
}

test('caches compiled addons across clean lib rebuilds and reuses them on unchanged inputs', async (t) => {
  const { upstream, desktopRoot, compile, verify, getCompiles } = setupFixture(t)
  const opts = { platform: 'darwin', upstream, toolchainId: 'clang-test', compile, verify }

  await buildDesktopTextures(desktopRoot, ['arm64'], opts)
  assert.equal(getCompiles(), 1)
  const hop = join(desktopRoot, 'lib', 'native', 'darwin-arm64', 'shared-texture-hop.node')
  assert.equal(readFileSync(hop, 'utf8'), 'binary-1')
  assert.equal(existsSync(join(desktopRoot, 'lib', 'native', 'darwin-arm64', 'win-delay-load.LICENSE')), true)
  assert.equal(existsSync(join(desktopRoot, 'lib', 'native', 'darwin-arm64', 'frame-forwarding.LICENSE')), true)
  assert.equal(existsSync(join(desktopRoot, 'lib', 'native', 'darwin-arm64', 'inputs.sha256')), false)

  // Simulate scripts/clean.mjs wiping lib/
  rmSync(join(desktopRoot, 'lib'), { recursive: true, force: true })
  await buildDesktopTextures(desktopRoot, ['arm64'], opts)
  assert.equal(getCompiles(), 1)
  assert.equal(readFileSync(hop, 'utf8'), 'binary-1')
  assert.equal(existsSync(join(desktopRoot, 'lib', 'native', 'darwin-arm64', 'win-delay-load.LICENSE')), true)
})

test('invalidates cache when an upstream C++ source file changes', async (t) => {
  const { upstream, desktopRoot, compile, verify, getCompiles } = setupFixture(t)
  const opts = { platform: 'darwin', upstream, toolchainId: 'clang-test', compile, verify }

  await buildDesktopTextures(desktopRoot, ['arm64'], opts)
  assert.equal(getCompiles(), 1)

  writeFileSync(join(upstream, 'apps/desktop/native/shared-texture/hop.cc'), '// hop modified\n')
  await buildDesktopTextures(desktopRoot, ['arm64'], opts)
  assert.equal(getCompiles(), 2)
  assert.equal(readFileSync(join(desktopRoot, 'lib', 'native', 'darwin-arm64', 'shared-texture-hop.node'), 'utf8'), 'binary-2')
})

test('bypasses cache when DSH_DESKTOP_TEXTURES_NO_CACHE=1 is set', async (t) => {
  const { upstream, desktopRoot, compile, verify, getCompiles } = setupFixture(t)
  const opts = { platform: 'darwin', upstream, toolchainId: 'clang-test', compile, verify }

  await buildDesktopTextures(desktopRoot, ['arm64'], opts)
  assert.equal(getCompiles(), 1)

  await buildDesktopTextures(desktopRoot, ['arm64'], { ...opts, env: { ...process.env, DSH_DESKTOP_TEXTURES_NO_CACHE: '1' } })
  assert.equal(getCompiles(), 2)
})

test('falls back to full recompile when a cached addon fails verification', async (t) => {
  const { upstream, desktopRoot, compile, verify, getCompiles } = setupFixture(t)
  const opts = { platform: 'darwin', upstream, toolchainId: 'clang-test', compile, verify }

  await buildDesktopTextures(desktopRoot, ['arm64'], opts)
  assert.equal(getCompiles(), 1)

  writeFileSync(join(desktopRoot, '.desktop-build/textures-cache/darwin-arm64/shared-texture-hop.node'), 'corrupted')
  rmSync(join(desktopRoot, 'lib'), { recursive: true, force: true })

  await buildDesktopTextures(desktopRoot, ['arm64'], opts)
  assert.equal(getCompiles(), 2)
  assert.equal(readFileSync(join(desktopRoot, 'lib', 'native', 'darwin-arm64', 'shared-texture-hop.node'), 'utf8'), 'binary-2')
})

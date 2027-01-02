import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { buildDesktopTextures, isMissingToolchainError, parseBuildDesktopTexturesArgs, windowsVcToolsComponent } from './build-desktop-textures.mjs'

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

test('parseBuildDesktopTexturesArgs parses --optional, target archs, and rejects unknown flags', () => {
  assert.deepEqual(parseBuildDesktopTexturesArgs([], 'x64'), { archs: ['x64'], optional: false })
  assert.deepEqual(parseBuildDesktopTexturesArgs(['--optional'], 'x64'), { archs: ['x64'], optional: true })
  assert.deepEqual(parseBuildDesktopTexturesArgs(['--optional', 'x64', 'arm64'], 'arm64'), {
    archs: ['x64', 'arm64'],
    optional: true,
  })
  assert.deepEqual(parseBuildDesktopTexturesArgs(['arm64', '--optional'], 'x64'), {
    archs: ['arm64'],
    optional: true,
  })
  assert.throws(() => parseBuildDesktopTexturesArgs(['--unknown']), /Usage: node scripts\/build-desktop-textures\.mjs/)
  assert.equal(windowsVcToolsComponent('x64'), 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64')
  assert.equal(windowsVcToolsComponent('arm64'), 'Microsoft.VisualStudio.Component.VC.Tools.ARM64')
})

test('recognizes missing toolchain errors on win32 and darwin', () => {
  assert.equal(
    isMissingToolchainError(new Error('desktop native build: win32-x64 needs Visual Studio C++ build tools (Microsoft.VisualStudio.Component.VC.Tools.x86.x64)'), 'win32'),
    true,
  )
  assert.equal(
    isMissingToolchainError(new Error('desktop native build: vcvarsall.bat amd64 failed (1)'), 'win32'),
    true,
  )
  assert.equal(
    isMissingToolchainError(new Error("fatal error C1083: Cannot open include file: 'windows.h': No such file or directory"), 'win32'),
    true,
  )
  assert.equal(
    isMissingToolchainError(new Error('LINK : fatal error LNK1181: cannot open file \'dxgi.lib\''), 'win32'),
    true,
  )
  assert.equal(
    isMissingToolchainError(new Error('xcode-select: error: No developer tools were found'), 'darwin'),
    true,
  )
  assert.equal(
    isMissingToolchainError(new Error('syntax error in hop.cc'), 'win32'),
    false,
  )
})

test('optional dev mode skips missing Windows MSVC, warns clearly, cleans partial output, and writes no cache', async (t) => {
  const { upstream, desktopRoot, verify } = setupFixture(t)
  const partialTarget = join(desktopRoot, 'lib', 'native', 'win32-x64')
  mkdirSync(partialTarget, { recursive: true })
  writeFileSync(join(partialTarget, 'stale.node'), 'stale')

  const warnings = []
  const opts = {
    platform: 'win32',
    upstream,
    toolchainId: 'msvc-missing',
    optional: true,
    warn: message => warnings.push(message),
    verify,
    compile: () => {
      throw new Error('desktop native build: win32-x64 needs Visual Studio C++ build tools (Microsoft.VisualStudio.Component.VC.Tools.x86.x64)')
    },
  }

  await buildDesktopTextures(desktopRoot, ['x64'], opts)

  assert.equal(existsSync(partialTarget), false)
  assert.equal(existsSync(join(desktopRoot, '.desktop-build', 'textures-cache', 'win32-x64')), false)
  const combined = warnings.join('\n')
  assert.match(combined, /Microsoft\.VisualStudio\.Component\.VC\.Tools\.x86\.x64/)
  assert.match(combined, /PDF\/spreadsheet preview/)
})

test('DSH_DESKTOP_TEXTURES_OPTIONAL=1 enables dev fallback while optional: false keeps packaging strict', async (t) => {
  const { upstream, desktopRoot, verify } = setupFixture(t)
  const warnings = []
  const compile = () => {
    throw new Error('desktop native build: win32-x64 needs Visual Studio C++ build tools (Microsoft.VisualStudio.Component.VC.Tools.x86.x64)')
  }

  await buildDesktopTextures(desktopRoot, ['x64'], {
    platform: 'win32',
    upstream,
    toolchainId: 'msvc-missing',
    env: { ...process.env, DSH_DESKTOP_TEXTURES_OPTIONAL: '1' },
    warn: message => warnings.push(message),
    verify,
    compile,
  })
  assert.equal(warnings.length > 0, true)

  await assert.rejects(
    buildDesktopTextures(desktopRoot, ['arm64'], {
      platform: 'win32',
      upstream,
      toolchainId: 'msvc-missing',
      env: { ...process.env, DSH_DESKTOP_TEXTURES_OPTIONAL: '1' },
      optional: false,
      verify,
      compile: () => {
        throw new Error('desktop native build: win32-arm64 needs Visual Studio C++ build tools (Microsoft.VisualStudio.Component.VC.Tools.ARM64)')
      },
    }),
    (error) => {
      assert.match(error.message, /Microsoft\.VisualStudio\.Component\.VC\.Tools\.ARM64/)
      assert.match(error.message, /Microsoft\.VisualStudio\.Workload\.VCTools/)
      assert.doesNotMatch(error.message, /DSH_DESKTOP_TEXTURES_OPTIONAL=1/)
      return true
    },
  )
})

test('strict mode on win32 arm64 includes workload, component, and dev fallback hint when optional is unset', async (t) => {
  const { upstream, desktopRoot, verify } = setupFixture(t)
  await assert.rejects(
    buildDesktopTextures(desktopRoot, ['arm64'], {
      platform: 'win32',
      upstream,
      toolchainId: 'msvc-missing',
      env: { ...process.env, DSH_DESKTOP_TEXTURES_OPTIONAL: undefined },
      verify,
      compile: () => {
        throw new Error('desktop native build: win32-arm64 needs Visual Studio C++ build tools (Microsoft.VisualStudio.Component.VC.Tools.ARM64)')
      },
    }),
    (error) => {
      assert.match(error.message, /Microsoft\.VisualStudio\.Component\.VC\.Tools\.ARM64/)
      assert.match(error.message, /Microsoft\.VisualStudio\.Workload\.VCTools/)
      assert.match(error.message, /corepack yarn dev/)
      assert.match(error.message, /DSH_DESKTOP_TEXTURES_OPTIONAL=1/)
      return true
    },
  )
})

test('optional dev mode skips missing Xcode Command Line Tools on darwin', async (t) => {
  const { upstream, desktopRoot, verify } = setupFixture(t)
  const warnings = []
  await buildDesktopTextures(desktopRoot, ['arm64'], {
    platform: 'darwin',
    upstream,
    toolchainId: 'clang-missing',
    optional: true,
    warn: message => warnings.push(message),
    verify,
    compile: () => {
      throw new Error('xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools)')
    },
  })
  assert.match(warnings.join('\n'), /xcode-select --install/)
  assert.match(warnings.join('\n'), /PDF\/spreadsheet preview/)
})

test('missing upstream checkout still throws even when optional is true', async (t) => {
  const { root, desktopRoot, compile, verify } = setupFixture(t)
  await assert.rejects(
    buildDesktopTextures(desktopRoot, ['x64'], {
      platform: 'win32',
      upstream: join(root, 'missing-upstream'),
      toolchainId: 'test',
      optional: true,
      compile,
      verify,
    }),
    /git submodule update --init --recursive/,
  )
})

test('stages and hashes promoted packages/shared-texture/frame-forwarding/native when present', async (t) => {
  const { upstream, desktopRoot, compile, verify, getCompiles } = setupFixture(t)
  rmSync(join(upstream, 'packages/experimental/frame-forwarding'), { recursive: true, force: true })
  mkdirSync(join(upstream, 'packages/shared-texture/frame-forwarding/native'), { recursive: true })
  writeFileSync(join(upstream, 'packages/shared-texture/frame-forwarding/native/receiver.cc'), '// promoted receiver v1\n')
  writeFileSync(join(upstream, 'packages/shared-texture/frame-forwarding/native/LICENSE'), 'MIT\n')

  const opts = { platform: 'darwin', upstream, toolchainId: 'clang-test', compile, verify }
  await buildDesktopTextures(desktopRoot, ['arm64'], opts)
  assert.equal(getCompiles(), 1)

  writeFileSync(join(upstream, 'packages/shared-texture/frame-forwarding/native/receiver.cc'), '// promoted receiver v2\n')
  await buildDesktopTextures(desktopRoot, ['arm64'], opts)
  assert.equal(getCompiles(), 2)
})

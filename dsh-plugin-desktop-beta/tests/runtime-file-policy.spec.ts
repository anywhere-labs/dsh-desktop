import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { expect, it } from 'vitest'
import { isOptionalPackagedPeer, nextRuntimeFileExclusion, nextRuntimePackageExclusion } from '../scripts/runtime-file-policy.ts'
import { DESKTOP_RUNTIME_FILE, physicalPayload, verifyPayload } from '../src/runtime-tree.ts'
import { runtimeFixture } from './runtime-fixture.ts'

const windows = { platform: 'win32' as const, archs: ['x64'] }
const universal = { platform: 'darwin' as const, archs: ['arm64', 'x64'] }
const linuxX64 = { platform: 'linux' as const, archs: ['x64'] }

it('omits development artifacts while preserving executable modules, assets and license files', () => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-file-policy-'))
  const source = join(root, 'source')
  const output = join(root, 'output')
  const removed = [
    'example/index.d.ts', 'example/index.d.mts', 'example/index.d.cts',
    'example/index.js.map', 'example/index.mjs.map', 'example/index.cjs.map',
    'example/style.css.map', 'example/index.d.ts.map', 'example/index.d.mts.map',
    'example/index.d.cts.map', 'example/tsconfig.tsbuildinfo',
    'fs-ext/build/Release/obj/fs_ext/native.obj', 'fs-ext/build/Release/fs_ext.pdb',
    'fs-ext/build/Release/fs_ext.lib', 'fs-ext/build/Release/fs_ext.exp',
    'fs-ext/build/Release/fs_ext.iobj', 'fs-ext/build/Release/fs_ext.ipdb',
    'fs-ext/build/binding.sln', 'fs-ext/build/config.gypi',
    'fs-ext/build/fs_ext.vcxproj', 'fs-ext/build/fs_ext.vcxproj.filters',
    'node-pty/prebuilds/win32-arm64/conpty.node',
    'node-pty/prebuilds/linux-x64/pty.node', 'node-pty/prebuilds/darwin-x64/pty.node',
    'node-pty/prebuilds/win32-x64/conpty.pdb',
    'node-pty/third_party/conpty/1.25.260303002/win10-arm64/OpenConsole.exe',
    'node-pty/third_party/conpty/1.25.260303002/win10-arm64/conpty.dll',
    'pnpm/dist/node_modules/@reflink/reflink-win32-arm64-msvc/reflink.win32-arm64-msvc.node',
    'pnpm/dist/node_modules/@reflink/reflink-darwin-arm64/reflink.darwin-arm64.node',
    'pnpm/dist/node_modules/@reflink/reflink-darwin-x64/reflink.darwin-x64.node',
    '@koromix/koffi-win32-x64/win32_x64/koffi.lib',
    '@mixmark-io/domino/test/entities.html',
    '@mixmark-io/domino/.yarn/plugins/@yarnpkg/plugin-version.cjs',
    '@mixmark-io/domino/.yarn/versions/release.yml',
    '@deepseek-ai/libreoffice-kit-wasm/assets/soffice.data',
    '@deepseek-ai/libreoffice-kit-darwin-arm64/bin/libreoffice-kit',
    '@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds/darwin-arm64/frame-forwarding.node',
    '@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds/darwin-x64/frame-forwarding.node',
    '@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds/win32-arm64/frame-forwarding.node',
    '@img/sharp-wasm32/lib/sharp-wasm32-0.35.5.node.wasm',
    '@img/sharp-linux-x64/lib/sharp-linux-x64.node',
    '@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node',
    '.modules.yaml', '.pnpm-workspace-state-v1.json', '.yarn-state.yml', '.bin/tool', '.pnpm/cache',
  ]
  const retained = [
    'example/index.js', 'example/index.cjs', 'example/index.mjs', 'example/worker.js',
    'example/source.ts', 'example/src/entry.ts', 'example/test/runtime-fixture.json',
    'example/locale.json', 'example/data.map', 'example/module.wasm',
    'example/package.json', 'example/LICENSE', 'example/NOTICE', 'example/README.md',
    'example/native.lib', 'example/native.obj', 'example/symbols.pdb',
    'fs-ext/build/Release/fs_ext.node', 'fs-ext/build/Release/runtime.dll',
    'node-pty/prebuilds/win32-x64/conpty.node',
    'node-pty/prebuilds/win32-x64/conpty_console_list.node',
    'node-pty/prebuilds/win32-x64/conpty/conpty.dll',
    'node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe',
    'node-pty/third_party/conpty/win10-x64/OpenConsole.exe',
    'node-pty/third_party/conpty/1.25.260303002/win10-x64/conpty.dll',
    'example/assets/win10-arm64/help.json',
    '@koromix/koffi-win32-x64/win32_x64/koffi.node',
    '@mixmark-io/domino/lib/HTMLParser.js', '@mixmark-io/domino/lib/EntityParser.js',
    '@mixmark-io/domino/LICENSE', '@mixmark-io/domino/package.json',
    'example/.yarn/runtime.cjs', '@mixmark-io/domino/.yarn-data.json',
    '@img/sharp-win32-x64/lib/libvips-42.dll',
    'pnpm/dist/node_modules/@reflink/reflink-win32-x64-msvc/reflink.win32-x64-msvc.node',
    'pnpm/dist/node_modules/@reflink/reflink/index.js',
    '@deepseek-ai/libreoffice-kit-win32-x64/bin/libreoffice-kit.exe',
    '@deepseek-ai/libreoffice-kit-win32-x64/sources/core-source.json',
    '@deepseek-ai/libreoffice-kit-win32-x64/licenses/MPL-2.0.txt',
    '@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds/win32-x64/frame-forwarding.node',
    '@deepseek-ai/libreoffice-kit/frame-forwarding/sdk.json',
  ]
  try {
    const sealedSource = runtimeFixture(source)
    const modules = join(source, 'node_modules')
    for (const path of [...removed, ...retained]) {
      mkdirSync(join(modules, path, '..'), { recursive: true })
      writeFileSync(join(modules, path), `payload:${path}`)
    }
    cpSync(source, output, {
      recursive: true, dereference: true,
      filter: path => !path.startsWith(modules) || nextRuntimeFileExclusion(relative(modules, path), windows) === undefined,
    })
    for (const path of removed) expect(existsSync(join(output, 'node_modules', path)), path).toBe(false)
    for (const path of retained) expect(readFileSync(join(output, 'node_modules', path), 'utf8'), path).toBe(`payload:${path}`)
    const sealed = runtimeFixture(output)
    expect(verifyPayload(physicalPayload(output), join(output, DESKTOP_RUNTIME_FILE), sealed.release.version, { platform: process.platform, archs: [process.arch] })).toEqual(sealed)
    expect(sealed.files.length).toBe(sealedSource.files.length + retained.length)
    expect(readFileSync(join(modules, removed[0]!), 'utf8')).toBe(`payload:${removed[0]}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('applies package-specific rules inside scoped and nested dependency containers', () => {
  expect(nextRuntimeFileExclusion('outer/node_modules/@mixmark-io/domino/test/data.html', windows)).toBeDefined()
  expect(nextRuntimeFileExclusion('outer/node_modules/@mixmark-io/domino/.yarn/plugin.cjs', windows)).toBeDefined()
  expect(nextRuntimeFileExclusion('@mixmark-io/domino/.yarn', windows)).toBeDefined()
  expect(nextRuntimeFileExclusion('outer\\node_modules\\node-pty\\prebuilds\\win32-arm64\\conpty.node', windows)).toBeDefined()
  expect(nextRuntimeFileExclusion('outer/node_modules/unrelated/test/data.html', windows)).toBeUndefined()
  expect(nextRuntimeFileExclusion('outer/fs-ext/build/Release/fs_ext.lib', windows)).toBeUndefined()
})

it('retains native prebuilds and Office engines for every architecture of a universal macOS package', () => {
  expect(nextRuntimeFileExclusion('node-pty/prebuilds/darwin-arm64/pty.node', universal)).toBeUndefined()
  expect(nextRuntimeFileExclusion('node-pty/prebuilds/darwin-x64/spawn-helper', universal)).toBeUndefined()
  expect(nextRuntimeFileExclusion('node-pty/prebuilds/linux-arm64/pty.node', universal)).toBe('node-pty other platform')
  expect(nextRuntimeFileExclusion('node-pty/prebuilds/win32-x64/conpty.node', universal)).toBe('node-pty other platform')
  expect(nextRuntimeFileExclusion('node-pty/third_party/conpty/1.25.260303002/win10-x64/OpenConsole.exe', universal)).toBe('node-pty Windows ConPTY sources')
  expect(nextRuntimeFileExclusion('node-pty/third_party/conpty/1.25.260303002/win10-x64/OpenConsole.exe', windows)).toBeUndefined()
  expect(nextRuntimeFileExclusion('@deepseek-ai/libreoffice-kit-darwin-arm64/program/soffice', universal)).toBeUndefined()
  expect(nextRuntimeFileExclusion('@deepseek-ai/libreoffice-kit-darwin-x64/program/soffice', universal)).toBeUndefined()
  expect(nextRuntimeFileExclusion('@deepseek-ai/libreoffice-kit-win32-x64/bin/libreoffice-kit.exe', universal)).toBe('LibreOffice other platform')
  expect(nextRuntimeFileExclusion('@deepseek-ai/libreoffice-kit-wasm/assets/soffice.data', universal)).toBe('LibreOffice other platform')
  expect(nextRuntimeFileExclusion('@deepseek-ai/libreoffice-kit-wasm/assets/soffice.data', linuxX64)).toBe('LibreOffice other platform')
  for (const arch of ['arm64', 'x64']) {
    const manifest = `@deepseek-ai/libreoffice-kit-linux-${arch}-glibc/package.json`
    expect(nextRuntimeFileExclusion(manifest, { platform: 'linux', archs: [arch] })).toBeUndefined()
    expect(nextRuntimeFileExclusion(manifest, universal)).toBe('LibreOffice other platform')
  }
  expect(nextRuntimeFileExclusion('@deepseek-ai/libreoffice-kit-linux-arm64-glibc/package.json', linuxX64)).toBe('LibreOffice other platform')
  expect(nextRuntimeFileExclusion('@deepseek-ai/libreoffice-kit-darwin-arm64/program/soffice', linuxX64)).toBe('LibreOffice other platform')
  expect(nextRuntimeFileExclusion('@deepseek-ai/libreoffice-kit-win32-x64/bin/libreoffice-kit.exe', linuxX64)).toBe('LibreOffice other platform')
  expect(nextRuntimeFileExclusion('@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node', universal)).toBeUndefined()
  expect(nextRuntimeFileExclusion('@img/sharp-darwin-x64/lib/sharp-darwin-x64.node', universal)).toBeUndefined()
  expect(nextRuntimeFileExclusion('@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.18.2.dylib', universal)).toBeUndefined()
  expect(nextRuntimeFileExclusion('@img/sharp-wasm32/lib/sharp-wasm32-0.35.5.node.wasm', universal)).toBe('sharp other platform')
  expect(nextRuntimeFileExclusion('@img/sharp-linux-x64/lib/sharp-linux-x64.node', universal)).toBe('sharp other platform')
  expect(nextRuntimeFileExclusion('@img/sharp-wasm32/lib/sharp-wasm32-0.35.5.node.wasm', linuxX64)).toBeUndefined()
  expect(nextRuntimeFileExclusion('@img/sharp-linux-x64/lib/sharp-linux-x64.node', linuxX64)).toBe('sharp other platform')
  expect(nextRuntimeFileExclusion('@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.8.18.2', linuxX64)).toBe('sharp other platform')
  expect(nextRuntimeFileExclusion('node-pty/prebuilds/linux-x64/pty.node', linuxX64)).toBeUndefined()
  expect(nextRuntimeFileExclusion('node-pty/prebuilds/linux-arm64/pty.node', linuxX64)).toBe('node-pty other platform')
  expect(nextRuntimeFileExclusion('@deepseek-ai/libreoffice-kit/lib/cli.js', universal)).toBeUndefined()
  for (const arch of ['arm64', 'x64']) {
    expect(nextRuntimeFileExclusion(`pnpm/dist/node_modules/@reflink/reflink-darwin-${arch}/package.json`, universal)).toBeUndefined()
    expect(nextRuntimeFileExclusion(`@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds/darwin-${arch}/frame-forwarding.node`, universal)).toBeUndefined()
    expect(nextRuntimeFileExclusion(`@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds/win32-${arch}/frame-forwarding.node`, universal)).toBeDefined()
    expect(nextRuntimeFileExclusion(`@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds/darwin-${arch}/frame-forwarding.node`, linuxX64)).toBeDefined()
  }
  expect(nextRuntimeFileExclusion('pnpm/dist/node_modules/@reflink/reflink-linux-arm64-gnu/package.json', linuxX64)).toBeDefined()
  expect(nextRuntimeFileExclusion('pnpm/dist/node_modules/@reflink/reflink-linux-x64-musl/package.json', linuxX64)).toBeUndefined()
})

it('drops the native files of the other CPU from a macOS package for one CPU', () => {
  const arm64 = { platform: 'darwin' as const, archs: ['arm64'] }
  const x64 = { platform: 'darwin' as const, archs: ['x64'] }
  expect(nextRuntimeFileExclusion('node-pty/prebuilds/darwin-arm64/pty.node', arm64)).toBeUndefined()
  expect(nextRuntimeFileExclusion('node-pty/prebuilds/darwin-x64/spawn-helper', arm64)).toBe('node-pty other platform')
  expect(nextRuntimeFileExclusion('node-pty/prebuilds/darwin-arm64/spawn-helper', x64)).toBe('node-pty other platform')
  expect(nextRuntimeFileExclusion('@deepseek-ai/libreoffice-kit-darwin-x64/program/soffice', arm64)).toBe('LibreOffice other platform')
  expect(nextRuntimeFileExclusion('@deepseek-ai/libreoffice-kit-darwin-arm64/program/soffice', arm64)).toBeUndefined()
  expect(nextRuntimeFileExclusion('@img/sharp-darwin-x64/lib/sharp-darwin-x64.node', arm64)).toBe('sharp other platform')
  expect(nextRuntimeFileExclusion('@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.18.2.dylib', x64)).toBe('sharp other platform')
  expect(nextRuntimeFileExclusion('pnpm/dist/node_modules/@reflink/reflink-darwin-x64/package.json', arm64)).toBe('Reflink other platform or architecture')
  expect(nextRuntimePackageExclusion({ name: '@dataiku/uv-darwin-x64', os: ['darwin'], cpu: ['x64'] }, arm64)).toBe('package CPU does not match target')
  expect(nextRuntimePackageExclusion({ name: '@dataiku/uv-darwin-arm64', os: ['darwin'], cpu: ['arm64'] }, arm64)).toBeUndefined()
  expect(nextRuntimePackageExclusion({ name: 'sherpa-onnx-darwin-arm64', os: ['darwin'], cpu: ['arm64'] }, x64)).toBe('package CPU does not match target')
})

it('keeps every other platform file and unrecognized asset', () => {
  for (const path of ['@trycua/cua-driver-darwin-x64/cua_driver_node_runtime.node', '@dataiku/uv-darwin-arm64/bin/uv',
    'sherpa-onnx-darwin-x64/libonnxruntime.dylib', 'lucide-react/dist/esm/icons/a.js', 'openai/src/client.ts', 'dshmarket/package.json']) {
    expect(nextRuntimeFileExclusion(path, universal), path).toBeUndefined()
  }
})

it('selects native packages by published OS and CPU constraints, including universal and negative lists', () => {
  expect(nextRuntimePackageExclusion({ os: ['win32'], cpu: ['arm64'] }, windows)).toBe('package CPU does not match target')
  expect(nextRuntimePackageExclusion({ os: ['darwin'], cpu: ['x64'] }, windows)).toBe('package OS does not match target')
  expect(nextRuntimePackageExclusion({ os: ['win32'], cpu: ['x64'] }, windows)).toBeUndefined()
  for (const arch of ['arm64', 'x64']) {
    expect(nextRuntimePackageExclusion({ os: ['darwin'], cpu: [arch] }, universal)).toBeUndefined()
  }
  expect(nextRuntimePackageExclusion({ os: ['linux'], cpu: ['arm64'] }, linuxX64)).toBeDefined()
  expect(nextRuntimePackageExclusion({ os: ['linux'], cpu: ['arm64'] }, { platform: 'linux', archs: ['arm64'] })).toBeUndefined()
  expect(nextRuntimePackageExclusion({ name: '@img/sharp-wasm32' }, windows)).toBe('sharp other platform')
  expect(nextRuntimePackageExclusion({ name: '@img/sharp-wasm32' }, universal)).toBe('sharp other platform')
  expect(nextRuntimePackageExclusion({ name: '@img/sharp-wasm32' }, linuxX64)).toBeUndefined()
  expect(nextRuntimePackageExclusion({ name: '@img/sharp-linux-x64', os: ['linux'], cpu: ['x64'] }, linuxX64)).toBe('sharp other platform')
  expect(nextRuntimePackageExclusion({ name: '@img/sharp-libvips-linux-x64', os: ['linux'], cpu: ['x64'] }, linuxX64)).toBe('sharp other platform')
  expect(nextRuntimePackageExclusion({ name: '@img/sharp-linuxmusl-x64', os: ['linux'], cpu: ['x64'] }, linuxX64)).toBe('sharp other platform')
  expect(nextRuntimePackageExclusion({}, windows)).toBeUndefined()
  expect(nextRuntimePackageExclusion({ os: [], cpu: ['any'] }, windows)).toBeUndefined()
  expect(nextRuntimePackageExclusion({ os: ['!darwin'], cpu: ['!arm64'] }, windows)).toBeUndefined()
  expect(nextRuntimePackageExclusion({ cpu: ['!x64'] }, windows)).toBeDefined()
  expect(nextRuntimePackageExclusion({ os: ['any', '!win32'] }, windows)).toBeDefined()
})


it('keeps native ARM64 ConPTY helpers and removes x64 prebuilds from Windows ARM64', () => {
  const arm64 = { platform: 'win32' as const, archs: ['arm64'] }
  expect(nextRuntimeFileExclusion('@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds/win32-arm64/frame-forwarding.node', arm64)).toBeUndefined()
  expect(nextRuntimeFileExclusion('@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds/win32-x64/frame-forwarding.node', arm64)).toBeDefined()
  expect(nextRuntimeFileExclusion('@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds/darwin-arm64/frame-forwarding.node', arm64)).toBeDefined()
  expect(nextRuntimeFileExclusion('@earendil-works/pi-tui/native/linux/prebuilds/linux-arm64/linux-platform-x11.node', arm64)).toBeDefined()
  expect(nextRuntimeFileExclusion('@earendil-works/pi-tui/native/win32/prebuilds/win32-x64/win32-platform.node', arm64)).toBeDefined()
  expect(nextRuntimeFileExclusion('@earendil-works/pi-tui/native/win32/prebuilds/win32-arm64/win32-platform.node', arm64)).toBeUndefined()
  expect(nextRuntimeFileExclusion('@earendil-works/pi-tui/native/darwin/prebuilds/darwin-arm64/darwin-platform.node', arm64)).toBeDefined()
  expect(nextRuntimeFileExclusion('@earendil-works/pi-tui/native/darwin/prebuilds/darwin-arm64/darwin-platform.node', { platform: 'darwin', archs: ['arm64', 'x64'] })).toBeUndefined()
  expect(nextRuntimeFileExclusion('node-pty/prebuilds/win32-arm64/conpty.node', arm64)).toBeUndefined()
  expect(nextRuntimeFileExclusion('node-pty/prebuilds/win32-x64/conpty.node', arm64)).toBeDefined()
  expect(nextRuntimeFileExclusion('node-pty/third_party/conpty/1.25.260303002/win10-arm64/conpty.dll', arm64)).toBeUndefined()
  expect(nextRuntimeFileExclusion('node-pty/third_party/conpty/1.25.260303002/win10-x64/conpty.dll', arm64)).toBeDefined()
  expect(nextRuntimeFileExclusion('@koromix/koffi-win32-arm64/win32_arm64/koffi.lib', arm64)).toBe('Koffi import library')
  expect(nextRuntimeFileExclusion('@koromix/koffi-win32-arm64/win32_arm64/koffi.node', arm64)).toBeUndefined()
  expect(nextRuntimePackageExclusion({ os: ['win32'], cpu: ['arm64'] }, arm64)).toBeUndefined()
  expect(nextRuntimePackageExclusion({ os: ['win32'], cpu: ['x64'] }, arm64)).toBeDefined()
})

it('excludes bundled Claude Agent SDK CLI binaries and marks its inlined MCP peer optional', () => {
  for (const [pkg, target] of [
    ['@anthropic-ai/claude-agent-sdk-darwin-arm64', { platform: 'darwin' as const, archs: ['arm64'] }],
    ['@anthropic-ai/claude-agent-sdk-darwin-x64', universal],
    ['@anthropic-ai/claude-agent-sdk-win32-x64', windows],
    ['@anthropic-ai/claude-agent-sdk-linux-x64', linuxX64],
  ] as const) {
    expect(nextRuntimePackageExclusion({ name: pkg }, target)).toBe('Claude Agent SDK bundled CLI binary')
    expect(nextRuntimeFileExclusion(`${pkg}/claude`, target)).toBe('Claude Agent SDK bundled CLI binary')
  }
  expect(nextRuntimePackageExclusion({ name: '@anthropic-ai/claude-agent-sdk' }, universal)).toBeUndefined()
  expect(nextRuntimeFileExclusion('@anthropic-ai/claude-agent-sdk/sdk.mjs', universal)).toBeUndefined()
  expect(isOptionalPackagedPeer('@anthropic-ai/claude-agent-sdk', '@modelcontextprotocol/sdk')).toBe(true)
  expect(isOptionalPackagedPeer('@anthropic-ai/claude-agent-sdk', 'zod')).toBe(false)
  expect(isOptionalPackagedPeer('other-pkg', '@modelcontextprotocol/sdk')).toBe(false)
})

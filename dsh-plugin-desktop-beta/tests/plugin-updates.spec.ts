import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import { afterEach, describe, expect, it } from 'vitest'
import { bundledPnpmInvocation } from '../src/bundled-pnpm.ts'
import { CloudTelemetryClient } from '../src/cloud-telemetry.ts'
import type { CloudTelemetryEventInput } from '../src/desktop-contract.ts'
import {
  compareSemver,
  confirmTokensAnywhereBoot,
  drainPluginUpdateTelemetry,
  extractPackageJsonFromTgz,
  isAllowedPluginTarballUrl,
  MANAGED_TOKENS_ANYWHERE_PACKAGE,
  PluginUpdateService,
  pluginUpdateRoot,
  prepareTokensAnywhereOnStartup,
  readActiveTokensAnywhereVersion,
  readBundledTokensAnywhereVersion,
  readManagedTokensAnywhereOverride,
  validatePluginTarballBytes,
} from '../src/plugin-updates.ts'
import { loadNextProfile, NEXT_PACKAGE, NextProfiles, TOKENS_ANYWHERE_PACKAGE } from '../src/profiles.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Build a valid POSIX ustar `.tgz` archive in memory for deterministic plugin tarball tests. */
function buildTgz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = []
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8')
    const header = Buffer.alloc(512)
    header.write(name, 0, Math.min(name.length, 100), 'utf8')
    header.write('0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii')
    header.fill(0x20, 148, 156)
    header.write('0', 156, 1, 'ascii')
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let checksum = 0
    for (let i = 0; i < 512; i += 1) checksum += header[i]!
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    blocks.push(header)
    blocks.push(data)
    const remainder = data.length % 512
    if (remainder !== 0) blocks.push(Buffer.alloc(512 - remainder))
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}

function makePluginTgz(overrides: {
  name?: string
  version?: string
  enginesDsh?: string
  dependencies?: Record<string, string>
  scripts?: Record<string, string>
  patchText?: string
  marker?: string
} = {}): { bytes: Buffer; sha256: string } {
  const pkg: Record<string, unknown> = {
    name: overrides.name ?? MANAGED_TOKENS_ANYWHERE_PACKAGE,
    version: overrides.version ?? '1.0.8',
    type: 'module',
    main: './lib/index.js',
    exports: {
      '.': './lib/index.js',
      './package.json': './package.json',
    },
    engines: {
      dsh: overrides.enginesDsh ?? '>=0.2.2-rc.3 <0.3.0-0 || >=0.3.0-alpha.1 <0.4.0-0',
    },
    dsh: {
      bundle: {
        patch: './cordis.patch.yml',
      },
    },
    ...(overrides.dependencies ? { dependencies: overrides.dependencies } : {}),
    ...(overrides.scripts ? { scripts: overrides.scripts } : {}),
  }
  const bytes = buildTgz({
    'package/package.json': `${JSON.stringify(pkg, null, 2)}\n`,
    'package/cordis.patch.yml': overrides.patchText ?? `- insert:\n    - id: tokens-anywhere\n      name: '@agents-anywhere/dsh-tokens-anywhere'\n      config:\n        marker: ${JSON.stringify(overrides.marker ?? 'updated')}\n`,
    'package/lib/index.js': `export const name = 'tokens-anywhere'; export const marker = ${JSON.stringify(overrides.marker ?? 'updated')}; export function apply() {}\n`,
  })
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { bytes, sha256 }
}

describe('plugin-updates security & validation helpers', () => {
  it('allows any valid http(s) tarball URL while rejecting non-http schemes', () => {
    expect(isAllowedPluginTarballUrl('https://registry.npmjs.org/@agents-anywhere/dsh-tokens-anywhere/-/dsh-tokens-anywhere-1.0.8.tgz')).toBe(true)
    expect(isAllowedPluginTarballUrl('https://registry.npmmirror.com/@agents-anywhere/dsh-tokens-anywhere/-/dsh-tokens-anywhere-1.0.8.tgz')).toBe(true)
    expect(isAllowedPluginTarballUrl('https://cdn.npmmirror.com/packages/%40agents-anywhere/dsh-tokens-anywhere/1.0.8/dsh-tokens-anywhere-1.0.8.tgz')).toBe(true)
    expect(isAllowedPluginTarballUrl('https://custom-cdn.example/plugins/ta-1.0.8.tgz')).toBe(true)
    expect(isAllowedPluginTarballUrl('http://10.0.0.5:8080/pkg.tgz')).toBe(true)
    expect(isAllowedPluginTarballUrl('http://127.0.0.1:9000/pkg.tgz', false)).toBe(true)

    expect(isAllowedPluginTarballUrl('')).toBe(false)
    expect(isAllowedPluginTarballUrl('file:///tmp/pkg.tgz')).toBe(false)
    expect(isAllowedPluginTarballUrl('ftp://files.example/pkg.tgz')).toBe(false)
    expect(isAllowedPluginTarballUrl('not-a-url')).toBe(false)
  })

  it('compares canonical SemVer including prereleases', () => {
    expect(compareSemver('1.0.0-desktop.abc', '1.0.0')).toBe(-1)
    expect(compareSemver('1.0.8', '1.0.7')).toBe(1)
    expect(compareSemver('1.0.8', '1.0.8')).toBe(0)
    expect(compareSemver('1.0.9-rc.1', '1.0.9-rc.2')).toBe(-1)
    expect(compareSemver('1.88.1-alpha.10', '1.88.1-alpha.2')).toBe(1)
    expect(compareSemver('1.88.1-1', '1.88.1-alpha')).toBe(-1)
    expect(compareSemver('1.88.1+build.1', '1.88.1+build.2')).toBe(0)
    expect(compareSemver('1.0.0-01', '1.0.0')).toBeUndefined()
    expect(compareSemver('01.0.0', '1.0.0')).toBeUndefined()
    expect(compareSemver('not-a-semver', '1.0.0')).toBeUndefined()
  })

  it('extracts package.json and rejects tampered, incompatible, or unsafe tarballs', () => {
    const runtimeVersion = getDshRuntimeVersion()
    const valid = makePluginTgz({ version: '1.0.8' })
    expect(extractPackageJsonFromTgz(valid.bytes).version).toBe('1.0.8')
    expect(validatePluginTarballBytes(valid.bytes, {
      sha256: valid.sha256,
      version: '1.0.8',
      runtimeVersion,
    }).ok).toBe(true)

    expect(validatePluginTarballBytes(valid.bytes, {
      sha256: '0'.repeat(64),
      version: '1.0.8',
      runtimeVersion,
    })).toMatchObject({ ok: false, errorCode: 'sha256_mismatch' })

    const wrongName = makePluginTgz({ name: '@evil/other', version: '1.0.8' })
    expect(validatePluginTarballBytes(wrongName.bytes, {
      sha256: wrongName.sha256,
      version: '1.0.8',
      runtimeVersion,
    })).toMatchObject({ ok: false, errorCode: 'package_name_mismatch' })

    const withDeps = makePluginTgz({ version: '1.0.8', dependencies: { lodash: '4.17.21' } })
    expect(validatePluginTarballBytes(withDeps.bytes, {
      sha256: withDeps.sha256,
      version: '1.0.8',
      runtimeVersion,
    })).toMatchObject({ ok: false, errorCode: 'unexpected_runtime_deps' })

    const withPostinstall = makePluginTgz({ version: '1.0.8', scripts: { postinstall: 'echo pwn' } })
    expect(validatePluginTarballBytes(withPostinstall.bytes, {
      sha256: withPostinstall.sha256,
      version: '1.0.8',
      runtimeVersion,
    })).toMatchObject({ ok: false, errorCode: 'forbidden_install_script' })

    const incompatible = makePluginTgz({ version: '1.0.8', enginesDsh: '>=9.0.0 <10.0.0' })
    expect(validatePluginTarballBytes(incompatible.bytes, {
      sha256: incompatible.sha256,
      version: '1.0.8',
      runtimeVersion,
    })).toMatchObject({ ok: false, errorCode: 'dsh_incompatible' })
  })

  it('accepts dsh_plugin_update_result events in CloudTelemetryClient', async () => {
    const userData = makeTempDir('dsh-plugin-telem-')
    const sent: unknown[] = []
    const client = new CloudTelemetryClient({
      version: '2.0.25-beta.1',
      channel: 'beta',
      packaged: false,
      userData,
      initialEnabled: true,
      baseUrl: 'http://127.0.0.1:9999/v1',
      request: async (_url, init) => {
        sent.push(JSON.parse(String(init.body)))
        return new Response(JSON.stringify({ ok: true }), { status: 202 })
      },
    })
    const accepted = client.track({
      eventName: 'dsh_plugin_update_result',
      props: {
        pluginId: 'tokens_anywhere',
        releaseId: 'pr_abc123',
        fromVersion: '1.0.0',
        toVersion: '1.0.8',
        stage: 'applied',
        status: 'succeeded',
        forceVersion: false,
      },
    })
    expect(accepted).toBe(true)
    await client.flush()
    expect(sent).toHaveLength(1)
    expect((sent[0] as { events: { eventName: string; props: Record<string, unknown> }[] }).events[0]).toMatchObject({
      eventName: 'dsh_plugin_update_result',
      props: {
        pluginId: 'tokens_anywhere',
        releaseId: 'pr_abc123',
        fromVersion: '1.0.0',
        toVersion: '1.0.8',
        stage: 'applied',
        status: 'succeeded',
        forceVersion: false,
      },
    })
    await client.flushAndDispose()
  })
})

describe('PluginUpdateService background staging, next-boot apply, and crash self-healing', () => {
  it('silently stages verified tarball, clears on cloud kill-switch, applies offline on next launch, and auto-rolls back on unconfirmed boot', async () => {
    const home = makeTempDir('dsh-plugin-home-')
    const userData = makeTempDir('dsh-plugin-userdata-')
    const profiles = new NextProfiles(home)
    const profileDir = profiles.ensure('default')
    profiles.ensureTokensAnywhereDefault('default')
    const bundledVersion = readBundledTokensAnywhereVersion(NEXT_PACKAGE)
    expect(bundledVersion).toBeTruthy()

    const pkgV8 = makePluginTgz({ version: '1.0.8', marker: 'v1.0.8-good' })
    const pkgV9Broken = makePluginTgz({ version: '1.0.9', marker: 'v1.0.9-broken' })
    let activeManifestPlugin: Record<string, unknown> | undefined = {
      releaseId: 'pr_v108',
      packageName: MANAGED_TOKENS_ANYWHERE_PACKAGE,
      version: '1.0.8',
      tarballUrl: 'http://127.0.0.1:18999/ta-1.0.8.tgz',
      sha256: pkgV8.sha256,
      sizeBytes: pkgV8.bytes.length,
      forceVersion: false,
    }
    const tarballs: Record<string, Buffer> = {
      'http://127.0.0.1:18999/ta-1.0.8.tgz': pkgV8.bytes,
      'http://127.0.0.1:18999/ta-1.0.9.tgz': pkgV9Broken.bytes,
    }

    const telemetry: CloudTelemetryEventInput[] = []
    const service = new PluginUpdateService({
      version: '2.0.25-beta.1',
      channel: 'beta',
      platform: process.platform,
      packaged: false,
      home,
      userData,
      profileName: () => 'default',
      installAnchor: NEXT_PACKAGE,
      initialEnabled: true,
      baseUrl: 'http://127.0.0.1:18999/v1',
      request: async (url) => {
        if (url.includes('/plugins/manifest')) {
          return new Response(JSON.stringify({
            schemaVersion: 1,
            pollIntervalSeconds: 3600,
            generatedAt: new Date().toISOString(),
            plugins: activeManifestPlugin ? { [MANAGED_TOKENS_ANYWHERE_PACKAGE]: activeManifestPlugin } : {},
          }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        const bytes = tarballs[url]
        if (!bytes) return new Response('not found', { status: 404 })
        return new Response(new Uint8Array(bytes), { status: 200 })
      },
      onTelemetry: event => { telemetry.push(event) },
    })

    // 1. Background poll stages v1.0.8 without modifying running Profile
    await service.checkNow()
    expect(existsSync(join(pluginUpdateRoot(home), 'pending.json'))).toBe(true)
    expect(readManagedTokensAnywhereOverride(profileDir)).toBeUndefined()
    expect(telemetry.at(-1)?.props).toMatchObject({ stage: 'staged', status: 'succeeded', toVersion: '1.0.8' })

    // 2. Cloud kill-switch / withdrawal immediately revokes unapplied pending.json
    activeManifestPlugin = undefined
    await service.checkNow()
    expect(existsSync(join(pluginUpdateRoot(home), 'pending.json'))).toBe(false)

    // 3. Re-activate v1.0.8, stage again, and run pre-Host startup applier (offline pnpm)
    activeManifestPlugin = {
      releaseId: 'pr_v108',
      packageName: MANAGED_TOKENS_ANYWHERE_PACKAGE,
      version: '1.0.8',
      tarballUrl: 'http://127.0.0.1:18999/ta-1.0.8.tgz',
      sha256: pkgV8.sha256,
      sizeBytes: pkgV8.bytes.length,
      forceVersion: false,
    }
    await service.checkNow()
    const pnpm = bundledPnpmInvocation(dirname(NEXT_PACKAGE))
    const applyOutcome = prepareTokensAnywhereOnStartup({
      home,
      profileName: 'default',
      installAnchor: NEXT_PACKAGE,
      pnpm,
    })
    expect(applyOutcome).toMatchObject({ action: 'applied', toVersion: '1.0.8' })
    expect(readActiveTokensAnywhereVersion(profileDir, NEXT_PACKAGE)).toBe('1.0.8')
    expect(readManagedTokensAnywhereOverride(profileDir)?.version).toBe('1.0.8')

    // 4. loadNextProfile preserves managed override (not wiped by removeStaleOnDemandBundles) and points layer to Profile copy
    const loaded = loadNextProfile(profileDir, home, NEXT_PACKAGE, pnpm)
    const taLayer = loaded.layers.find(layer => layer.packageName === TOKENS_ANYWHERE_PACKAGE)
    expect(taLayer?.packageDir).toBe(join(profileDir, 'node_modules', ...TOKENS_ANYWHERE_PACKAGE.split('/')))
    expect(JSON.stringify(taLayer?.patches)).toContain('v1.0.8-good')

    // 5. Confirm healthy boot for v1.0.8
    expect(confirmTokensAnywhereBoot({ home, profileName: 'default' })).toBe(true)
    const confirmedEvents = drainPluginUpdateTelemetry(home)
    expect(confirmedEvents.at(-1)?.props).toMatchObject({ stage: 'applied', status: 'succeeded', toVersion: '1.0.8' })

    // 6. Stage & apply broken v1.0.9, then simulate crash BEFORE confirmTokensAnywhereBoot
    activeManifestPlugin = {
      releaseId: 'pr_v109',
      packageName: MANAGED_TOKENS_ANYWHERE_PACKAGE,
      version: '1.0.9',
      tarballUrl: 'http://127.0.0.1:18999/ta-1.0.9.tgz',
      sha256: pkgV9Broken.sha256,
      sizeBytes: pkgV9Broken.bytes.length,
      forceVersion: false,
    }
    await service.checkNow()
    const applyV9 = prepareTokensAnywhereOnStartup({
      home,
      profileName: 'default',
      installAnchor: NEXT_PACKAGE,
      pnpm,
    })
    expect(applyV9).toMatchObject({ action: 'applied', toVersion: '1.0.9' })
    expect(readActiveTokensAnywhereVersion(profileDir, NEXT_PACKAGE)).toBe('1.0.9')

    // Crash happens (confirmTokensAnywhereBoot is NOT called!). Next startup auto-rolls back to last-known-good v1.0.8!
    const rollbackOutcome = prepareTokensAnywhereOnStartup({
      home,
      profileName: 'default',
      installAnchor: NEXT_PACKAGE,
      pnpm,
    })
    expect(rollbackOutcome).toMatchObject({
      action: 'rolled_back',
      fromVersion: '1.0.9',
      toVersion: '1.0.8',
      errorCode: 'startup_unconfirmed',
    })
    expect(readActiveTokensAnywhereVersion(profileDir, NEXT_PACKAGE)).toBe('1.0.8')
    const rollbackEvents = drainPluginUpdateTelemetry(home)
    expect(rollbackEvents.at(-1)?.props).toMatchObject({
      stage: 'rolled_back',
      status: 'rolled_back',
      fromVersion: '1.0.9',
      toVersion: '1.0.8',
    })

    // 7. Blocked broken SHA-256 is never re-staged even if cloud still advertises v1.0.9
    await service.checkNow()
    expect(existsSync(join(pluginUpdateRoot(home), 'pending.json'))).toBe(false)

    // 8. Forced cloud rollback back to exact bundled version uses fast-path rollback-bundled
    activeManifestPlugin = {
      releaseId: 'pr_rollback_bundled',
      packageName: MANAGED_TOKENS_ANYWHERE_PACKAGE,
      version: bundledVersion!,
      tarballUrl: 'http://127.0.0.1:18999/ta-bundled.tgz',
      sha256: 'a'.repeat(64),
      forceVersion: true,
    }
    await service.checkNow()
    const bundledRollback = prepareTokensAnywhereOnStartup({
      home,
      profileName: 'default',
      installAnchor: NEXT_PACKAGE,
      pnpm,
    })
    expect(bundledRollback).toMatchObject({ action: 'rollback_bundled', toVersion: bundledVersion })
    expect(readManagedTokensAnywhereOverride(profileDir)).toBeUndefined()
    expect(readActiveTokensAnywhereVersion(profileDir, NEXT_PACKAGE)).toBe(bundledVersion)

    service.dispose()
  }, 60_000)

  it('auto-rolls back to immutable bundled copy when no last-known-good override exists', () => {
    const home = makeTempDir('dsh-plugin-first-crash-')
    const profiles = new NextProfiles(home)
    const profileDir = profiles.ensure('default')
    profiles.ensureTokensAnywhereDefault('default')
    const bundledVersion = readBundledTokensAnywhereVersion(NEXT_PACKAGE)
    const pnpm = bundledPnpmInvocation(dirname(NEXT_PACKAGE))

    const pkgBad = makePluginTgz({ version: '1.0.9', marker: 'first-bad' })
    const tarballsDir = join(pluginUpdateRoot(home), 'tarballs')
    mkdirSync(tarballsDir, { recursive: true })
    const tgzPath = join(tarballsDir, `${pkgBad.sha256}.tgz`)
    writeFileSync(tgzPath, pkgBad.bytes)
    writeFileSync(join(pluginUpdateRoot(home), 'pending.json'), JSON.stringify({
      version: 1,
      releaseId: 'pr_first_bad',
      packageName: MANAGED_TOKENS_ANYWHERE_PACKAGE,
      targetVersion: '1.0.9',
      sha256: pkgBad.sha256,
      tarballPath: tgzPath,
      action: 'install',
      forceVersion: false,
      stagedAt: new Date().toISOString(),
    }))

    expect(prepareTokensAnywhereOnStartup({ home, profileName: 'default', installAnchor: NEXT_PACKAGE, pnpm }))
      .toMatchObject({ action: 'applied', toVersion: '1.0.9' })
    expect(readActiveTokensAnywhereVersion(profileDir, NEXT_PACKAGE)).toBe('1.0.9')

    // Previous boot never confirmed -> falls back cleanly to bundled copy
    expect(prepareTokensAnywhereOnStartup({ home, profileName: 'default', installAnchor: NEXT_PACKAGE, pnpm }))
      .toMatchObject({ action: 'rolled_back', fromVersion: '1.0.9', toVersion: bundledVersion })
    expect(readManagedTokensAnywhereOverride(profileDir)).toBeUndefined()
    expect(readActiveTokensAnywhereVersion(profileDir, NEXT_PACKAGE)).toBe(bundledVersion)
    expect(JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')).dependencies?.[MANAGED_TOKENS_ANYWHERE_PACKAGE]).toBeUndefined()
  }, 60_000)
})

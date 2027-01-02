import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import {
  TOKENS_ANYWHERE_PACKAGE,
  TOKENS_ANYWHERE_PEERS,
  TOKENS_ANYWHERE_REPOSITORY,
  TOKENS_ANYWHERE_WORKSPACES,
  assertPreparedTokensAnywhereRelease,
  tokensAnywhereArtifactResolution,
} from './dsh-tokens-anywhere-release-policy.mjs'
import { patchManifest, versionForCommit } from './prepare-dsh-tokens-anywhere-release.mjs'

const commit = 'a'.repeat(40)
const version = '1.0.0-desktop.caaaaaaaaaaaa.r12345678'

function fixture(t, desktopVersion = version) {
  const artifact = `agents-anywhere-dsh-tokens-anywhere-${desktopVersion}.tgz`
  const root = mkdtempSync(join(tmpdir(), 'dsh-tokens-anywhere-policy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, data) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), typeof data === 'string' ? data : JSON.stringify(data))
  }
  const patch = (path, change) => {
    const data = JSON.parse(readFileSync(join(root, path), 'utf8'))
    change(data)
    write(path, data)
  }
  const runtimePeers = Object.fromEntries(TOKENS_ANYWHERE_PEERS.map(name => [name, '0.2.3-alpha.4']))
  write('package.json', { resolutions: { [TOKENS_ANYWHERE_PACKAGE]: tokensAnywhereArtifactResolution(artifact) } })
  for (const workspace of TOKENS_ANYWHERE_WORKSPACES) {
    write(`${workspace}/package.json`, {
      dependencies: {
        [TOKENS_ANYWHERE_PACKAGE]: `file:../vendor/dsh-tokens-anywhere/${artifact}`,
        ...runtimePeers,
      },
    })
    write(`${workspace}/node_modules/${TOKENS_ANYWHERE_PACKAGE}/package.json`, {
      version: desktopVersion,
      peerDependencies: runtimePeers,
    })
  }
  write(`vendor/dsh-tokens-anywhere/${artifact}`, 'prepared tokens anywhere bytes')
  write('vendor/dsh-tokens-anywhere/provenance.json', {
    repository: TOKENS_ANYWHERE_REPOSITORY,
    commit,
    artifact,
    desktopVersion,
    runtimePeers,
    sha256: createHash('sha256').update(readFileSync(join(root, 'vendor/dsh-tokens-anywhere', artifact))).digest('hex'),
  })
  return { root, patch, artifact }
}

test('accepts the latest dsh-tokens-anywhere artifact across Beta and Next runtime peers', t => {
  const { root } = fixture(t)
  assert.equal(assertPreparedTokensAnywhereRelease(root, commit).commit, commit)
})

for (const sourceVersion of ['1.0.0', '1.0.0-rc.1', '1.1.0+build.1']) {
  test(`accepts the generated artifact version for dsh-tokens-anywhere ${sourceVersion}`, t => {
    const generated = versionForCommit(sourceVersion, commit)
    const { root } = fixture(t, generated)
    assert.equal(assertPreparedTokensAnywhereRelease(root, commit).desktopVersion, generated)
  })
}

test('rejects a version identifying a different commit even when provenance matches', t => {
  const { root } = fixture(t, versionForCommit('1.0.0', 'b'.repeat(40)))
  assert.throws(() => assertPreparedTokensAnywhereRelease(root, commit), /artifact version does not identify the selected commit/)
})

test('rejects a root resolution pinned to a previous artifact', t => {
  const { root, patch } = fixture(t)
  patch('package.json', data => { data.resolutions[TOKENS_ANYWHERE_PACKAGE] = tokensAnywhereArtifactResolution('old.tgz') })
  assert.throws(() => assertPreparedTokensAnywhereRelease(root, commit), /root resolution references a different dsh-tokens-anywhere artifact/)
})

test('rejects a Next install left on an old artifact', t => {
  const { root, patch } = fixture(t)
  patch('dsh-desktop-next/package.json', data => { data.dependencies[TOKENS_ANYWHERE_PACKAGE] = 'file:../vendor/dsh-tokens-anywhere/old.tgz' })
  assert.throws(() => assertPreparedTokensAnywhereRelease(root, commit), /dsh-desktop-next references a different dsh-tokens-anywhere artifact/)
})

test('rejects stale installed code despite updated manifests and provenance', t => {
  const { root, patch } = fixture(t)
  patch(`dsh-plugin-desktop-beta/node_modules/${TOKENS_ANYWHERE_PACKAGE}/package.json`, data => { data.version = '1.0.0-old' })
  assert.throws(() => assertPreparedTokensAnywhereRelease(root, commit), /outdated installed dsh-tokens-anywhere package/)
})

test('requires rebuilding the peer stamp after a Desktop runtime update', t => {
  const { root, patch } = fixture(t)
  patch('dsh-plugin-desktop-beta/package.json', data => { data.dependencies[TOKENS_ANYWHERE_PEERS[0]] = '0.2.3-alpha.5' })
  assert.throws(() => assertPreparedTokensAnywhereRelease(root, commit), /runtime peers have changed/)
})

test('rejects corrupted or replaced vendor bytes', t => {
  const { root, artifact } = fixture(t)
  writeFileSync(join(root, 'vendor/dsh-tokens-anywhere', artifact), 'replaced bytes')
  assert.throws(() => assertPreparedTokensAnywhereRelease(root, commit), /checksum mismatch/)
})

test('patches staged manifest version, peerDependencies, and strips pack/prepare hooks', t => {
  const { root } = fixture(t)
  const stagedDir = join(root, 'staged')
  mkdirSync(stagedDir)
  writeFileSync(join(stagedDir, 'package.json'), JSON.stringify({
    name: TOKENS_ANYWHERE_PACKAGE,
    version: '1.0.0',
    scripts: { build: 'tsdown', prepare: 'tsdown', prepublishOnly: 'pnpm run check' },
    peerDependencies: { '@deepseek-ai/cordis': '~4.1.0 || ~4.2.0-alpha.1', '@deepseek-ai/dsh-credentials': '>=0.2.2-rc.3 <0.3.0-0' },
  }))
  const peers = { '@deepseek-ai/dsh-credentials': '0.2.3-alpha.4' }
  assert.deepEqual(patchManifest(stagedDir, peers, version), { sourceVersion: '1.0.0' })
  const patched = JSON.parse(readFileSync(join(stagedDir, 'package.json'), 'utf8'))
  assert.equal(patched.version, version)
  assert.equal(patched.scripts.prepare, undefined)
  assert.equal(patched.scripts.prepublishOnly, undefined)
  assert.equal(patched.peerDependencies['@deepseek-ai/dsh-credentials'], '0.2.3-alpha.4')
  assert.equal(patched.peerDependencies['@deepseek-ai/cordis'], '~4.1.0 || ~4.2.0-alpha.1')
})

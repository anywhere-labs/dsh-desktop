import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import {
  ORGANIZE_PACKAGE,
  ORGANIZE_PEERS,
  ORGANIZE_REPOSITORY,
  ORGANIZE_WORKSPACES,
  assertPreparedOrganizeRelease,
  organizeArtifactResolution,
} from './dsh-organize-release-policy.mjs'
import { patchManifest, versionForCommit } from './prepare-dsh-organize-release.mjs'

const commit = 'a'.repeat(40)
const version = '0.1.0-desktop.caaaaaaaaaaaa.r12345678'

function fixture(t, desktopVersion = version) {
  const artifact = `agents-anywhere-dsh-organize-${desktopVersion}.tgz`
  const root = mkdtempSync(join(tmpdir(), 'dsh-organize-policy-'))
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
  const runtimePeers = Object.fromEntries(ORGANIZE_PEERS.map(name => [name, '0.2.3-alpha.4']))
  write('package.json', { resolutions: { [ORGANIZE_PACKAGE]: organizeArtifactResolution(artifact) } })
  for (const workspace of ORGANIZE_WORKSPACES) {
    write(`${workspace}/package.json`, {
      dependencies: {
        [ORGANIZE_PACKAGE]: `file:../vendor/dsh-organize/${artifact}`,
        ...runtimePeers,
      },
    })
    write(`${workspace}/node_modules/${ORGANIZE_PACKAGE}/package.json`, {
      version: desktopVersion,
      peerDependencies: runtimePeers,
    })
  }
  write(`vendor/dsh-organize/${artifact}`, 'prepared organize bytes')
  write('vendor/dsh-organize/provenance.json', {
    repository: ORGANIZE_REPOSITORY,
    commit,
    artifact,
    desktopVersion,
    runtimePeers,
    sha256: createHash('sha256').update(readFileSync(join(root, 'vendor/dsh-organize', artifact))).digest('hex'),
  })
  return { root, patch, artifact }
}

test('accepts the latest dsh-organize artifact across Beta and Next runtime peers', t => {
  const { root } = fixture(t)
  assert.equal(assertPreparedOrganizeRelease(root, commit).commit, commit)
})

for (const sourceVersion of ['0.1.0', '0.1.0-rc.1', '1.0.0+build.1']) {
  test(`accepts the generated artifact version for dsh-organize ${sourceVersion}`, t => {
    const generated = versionForCommit(sourceVersion, commit)
    const { root } = fixture(t, generated)
    assert.equal(assertPreparedOrganizeRelease(root, commit).desktopVersion, generated)
  })
}

test('rejects a version identifying a different commit even when provenance matches', t => {
  const { root } = fixture(t, versionForCommit('0.1.0', 'b'.repeat(40)))
  assert.throws(() => assertPreparedOrganizeRelease(root, commit), /artifact version does not identify the selected commit/)
})

test('rejects a root resolution pinned to a previous artifact', t => {
  const { root, patch } = fixture(t)
  patch('package.json', data => { data.resolutions[ORGANIZE_PACKAGE] = organizeArtifactResolution('old.tgz') })
  assert.throws(() => assertPreparedOrganizeRelease(root, commit), /root resolution references a different dsh-organize artifact/)
})

test('rejects a Next install left on an old artifact', t => {
  const { root, patch } = fixture(t)
  patch('dsh-desktop-next/package.json', data => { data.dependencies[ORGANIZE_PACKAGE] = 'file:../vendor/dsh-organize/old.tgz' })
  assert.throws(() => assertPreparedOrganizeRelease(root, commit), /dsh-desktop-next references a different dsh-organize artifact/)
})

test('rejects stale installed code despite updated manifests and provenance', t => {
  const { root, patch } = fixture(t)
  patch(`dsh-plugin-desktop-beta/node_modules/${ORGANIZE_PACKAGE}/package.json`, data => { data.version = '0.1.0-old' })
  assert.throws(() => assertPreparedOrganizeRelease(root, commit), /outdated installed dsh-organize package/)
})

test('requires rebuilding the peer stamp after a Desktop runtime update', t => {
  const { root, patch } = fixture(t)
  patch('dsh-plugin-desktop-beta/package.json', data => { data.dependencies[ORGANIZE_PEERS[0]] = '0.2.3-alpha.5' })
  assert.throws(() => assertPreparedOrganizeRelease(root, commit), /runtime peers have changed/)
})

test('rejects corrupted or replaced vendor bytes', t => {
  const { root, artifact } = fixture(t)
  writeFileSync(join(root, 'vendor/dsh-organize', artifact), 'replaced bytes')
  assert.throws(() => assertPreparedOrganizeRelease(root, commit), /checksum mismatch/)
})

test('patches staged manifest version, peerDependencies, and strips pack hooks', t => {
  const { root } = fixture(t)
  const stagedDir = join(root, 'staged')
  mkdirSync(stagedDir)
  writeFileSync(join(stagedDir, 'package.json'), JSON.stringify({
    name: ORGANIZE_PACKAGE,
    version: '0.1.0',
    scripts: { build: 'tsdown', prepublishOnly: 'pnpm run check' },
    peerDependencies: { '@deepseek-ai/cordis': '~4.1.0 || ~4.2.0-alpha.1', '@deepseek-ai/dsh-client-ui-primitives': '>=0.2.2-rc.3 <0.3.0-0' },
  }))
  const peers = { '@deepseek-ai/dsh-client-ui-primitives': '0.2.3-alpha.4' }
  assert.deepEqual(patchManifest(stagedDir, peers, version), { sourceVersion: '0.1.0' })
  const patched = JSON.parse(readFileSync(join(stagedDir, 'package.json'), 'utf8'))
  assert.equal(patched.version, version)
  assert.equal(patched.scripts.prepublishOnly, undefined)
  assert.equal(patched.peerDependencies['@deepseek-ai/dsh-client-ui-primitives'], '0.2.3-alpha.4')
  assert.equal(patched.peerDependencies['@deepseek-ai/cordis'], '~4.1.0 || ~4.2.0-alpha.1')
})

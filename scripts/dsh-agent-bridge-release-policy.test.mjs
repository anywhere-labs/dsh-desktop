import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import {
  AGENT_BRIDGE_PACKAGE,
  AGENT_BRIDGE_PEERS,
  AGENT_BRIDGE_REPOSITORY,
  AGENT_BRIDGE_WORKSPACES,
  agentBridgeArtifactResolution,
  assertPreparedAgentBridgeRelease,
} from './dsh-agent-bridge-release-policy.mjs'
import { patchManifest, versionForCommit } from './prepare-dsh-agent-bridge-release.mjs'

const commit = 'a'.repeat(40)
const version = '1.0.0-desktop.caaaaaaaaaaaa.r12345678'

function fixture(t, desktopVersion = version) {
  const artifact = `agents-anywhere-dsh-agent-bridge-${desktopVersion}.tgz`
  const root = mkdtempSync(join(tmpdir(), 'dsh-agent-bridge-policy-'))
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
  const runtimePeers = Object.fromEntries(AGENT_BRIDGE_PEERS.map(name => [name, '0.2.3-alpha.4']))
  write('package.json', { resolutions: { [AGENT_BRIDGE_PACKAGE]: agentBridgeArtifactResolution(artifact) } })
  for (const workspace of AGENT_BRIDGE_WORKSPACES) {
    write(`${workspace}/package.json`, {
      dependencies: {
        [AGENT_BRIDGE_PACKAGE]: `file:../vendor/dsh-agent-bridge/${artifact}`,
        ...runtimePeers,
      },
    })
    write(`${workspace}/node_modules/${AGENT_BRIDGE_PACKAGE}/package.json`, {
      version: desktopVersion,
      peerDependencies: runtimePeers,
    })
  }
  write(`vendor/dsh-agent-bridge/${artifact}`, 'prepared agent bridge bytes')
  write('vendor/dsh-agent-bridge/provenance.json', {
    repository: AGENT_BRIDGE_REPOSITORY,
    commit,
    artifact,
    desktopVersion,
    runtimePeers,
    sha256: createHash('sha256').update(readFileSync(join(root, 'vendor/dsh-agent-bridge', artifact))).digest('hex'),
  })
  return { root, patch, artifact }
}

test('accepts the latest dsh-agent-bridge artifact across Beta and Next runtime peers', t => {
  const { root } = fixture(t)
  assert.equal(assertPreparedAgentBridgeRelease(root, commit).commit, commit)
})

for (const sourceVersion of ['1.0.0', '1.0.0-rc.1', '1.0.0+build.1']) {
  test(`accepts the generated artifact version for dsh-agent-bridge ${sourceVersion}`, t => {
    const generated = versionForCommit(sourceVersion, commit)
    const { root } = fixture(t, generated)
    assert.equal(assertPreparedAgentBridgeRelease(root, commit).desktopVersion, generated)
  })
}

test('rejects a version identifying a different commit even when provenance matches', t => {
  const { root } = fixture(t, versionForCommit('1.0.0', 'b'.repeat(40)))
  assert.throws(() => assertPreparedAgentBridgeRelease(root, commit), /artifact version does not identify the selected commit/)
})

test('rejects a root resolution pinned to a previous artifact', t => {
  const { root, patch } = fixture(t)
  patch('package.json', data => { data.resolutions[AGENT_BRIDGE_PACKAGE] = agentBridgeArtifactResolution('old.tgz') })
  assert.throws(() => assertPreparedAgentBridgeRelease(root, commit), /root resolution references a different dsh-agent-bridge artifact/)
})

test('rejects a Next install left on an old artifact', t => {
  const { root, patch } = fixture(t)
  patch('dsh-desktop-next/package.json', data => { data.dependencies[AGENT_BRIDGE_PACKAGE] = 'file:../vendor/dsh-agent-bridge/old.tgz' })
  assert.throws(() => assertPreparedAgentBridgeRelease(root, commit), /dsh-desktop-next references a different dsh-agent-bridge artifact/)
})

test('rejects stale installed code despite updated manifests and provenance', t => {
  const { root, patch } = fixture(t)
  patch(`dsh-plugin-desktop-beta/node_modules/${AGENT_BRIDGE_PACKAGE}/package.json`, data => { data.version = '1.0.0-old' })
  assert.throws(() => assertPreparedAgentBridgeRelease(root, commit), /outdated installed dsh-agent-bridge package/)
})

test('requires rebuilding the peer stamp after a Desktop runtime update', t => {
  const { root, patch } = fixture(t)
  patch('dsh-plugin-desktop-beta/package.json', data => { data.dependencies[AGENT_BRIDGE_PEERS[0]] = '0.2.3-alpha.5' })
  assert.throws(() => assertPreparedAgentBridgeRelease(root, commit), /runtime peers have changed/)
})

test('rejects corrupted or replaced vendor bytes', t => {
  const { root, artifact } = fixture(t)
  writeFileSync(join(root, 'vendor/dsh-agent-bridge', artifact), 'replaced bytes')
  assert.throws(() => assertPreparedAgentBridgeRelease(root, commit), /checksum mismatch/)
})

test('patches staged manifest version, peerDependencies, and strips prepare/pack hooks', t => {
  const { root } = fixture(t)
  const stagedDir = join(root, 'staged')
  mkdirSync(stagedDir)
  writeFileSync(join(stagedDir, 'package.json'), JSON.stringify({
    name: AGENT_BRIDGE_PACKAGE,
    version: '1.0.0',
    scripts: {
      build: 'tsdown',
      prepare: 'node scripts/clean.ts && tsdown',
      prepack: 'pnpm run build',
      postpack: 'echo done',
      prepublishOnly: 'pnpm run check:full',
    },
    peerDependencies: {
      '@deepseek-ai/cordis': '~4.0.4 || ~4.1.0 || ~4.2.0-alpha.1',
      '@deepseek-ai/dsh-typert-protocol': '>=0.2.2-rc.1 <0.3.0-0 || >=0.2.3-alpha.1 <0.3.0-0',
      '@deepseek-ai/schemastery': '~3.18.4 || ~3.19.0 || ~3.20.0-alpha.1',
    },
  }))
  const peers = Object.fromEntries(AGENT_BRIDGE_PEERS.map(name => [name, '0.2.3-alpha.4']))
  assert.deepEqual(patchManifest(stagedDir, peers, version), { sourceVersion: '1.0.0' })
  const patched = JSON.parse(readFileSync(join(stagedDir, 'package.json'), 'utf8'))
  assert.equal(patched.version, version)
  assert.equal(patched.scripts.prepare, undefined)
  assert.equal(patched.scripts.prepack, undefined)
  assert.equal(patched.scripts.postpack, undefined)
  assert.equal(patched.scripts.prepublishOnly, undefined)
  assert.equal(patched.scripts.build, 'tsdown')
  for (const name of AGENT_BRIDGE_PEERS) {
    assert.equal(patched.peerDependencies[name], '0.2.3-alpha.4')
  }
  assert.equal(patched.peerDependencies['@deepseek-ai/cordis'], '~4.0.4 || ~4.1.0 || ~4.2.0-alpha.1')
  assert.equal(patched.peerDependencies['@deepseek-ai/schemastery'], '~3.18.4 || ~3.19.0 || ~3.20.0-alpha.1')
})

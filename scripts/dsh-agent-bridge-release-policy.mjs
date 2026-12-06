/** Validate the vendored @agents-anywhere/dsh-agent-bridge artifact selected by Beta and Next. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

export const AGENT_BRIDGE_REPOSITORY = 'https://github.com/anywhere-labs/dsh-agent-bridge.git'
export const AGENT_BRIDGE_PACKAGE = '@agents-anywhere/dsh-agent-bridge'
export const AGENT_BRIDGE_WORKSPACES = ['dsh-plugin-desktop-beta', 'dsh-desktop-next']
export const AGENT_BRIDGE_PEERS = [
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-home-paths',
  '@deepseek-ai/dsh-mcp-client',
  '@deepseek-ai/dsh-scope',
  '@deepseek-ai/dsh-typert-protocol',
]

export function agentBridgeArtifactResolution(artifact) {
  return `file:vendor/dsh-agent-bridge/${artifact}`
}

const json = path => JSON.parse(readFileSync(path, 'utf8'))

export function runtimePeerRanges(root) {
  const manifests = AGENT_BRIDGE_WORKSPACES.map(workspace => json(join(root, workspace, 'package.json')))
  return Object.fromEntries(AGENT_BRIDGE_PEERS.map(name => {
    const ranges = manifests.map(manifest => manifest.dependencies?.[name])
    if (ranges.some(range => typeof range !== 'string' || !range)) throw new Error(`Missing dsh-agent-bridge runtime peer: ${name}`)
    return [name, [...new Set(ranges)].join(' || ')]
  }))
}

/** Throws on stale provenance, a mismatched channel, or an obsolete installation. */
export function assertPreparedAgentBridgeRelease(root, expectedCommit, { installed = true } = {}) {
  const provenance = json(join(root, 'vendor/dsh-agent-bridge/provenance.json'))
  const fail = message => { throw new Error(`dsh-agent-bridge release check failed: ${message}. Run corepack yarn agent-bridge:prepare-release.`) }
  if (!/^[a-f0-9]{40}$/.test(expectedCommit) || provenance.commit !== expectedCommit) fail('artifact is not from the latest dsh-agent-bridge main commit')
  if (provenance.repository !== AGENT_BRIDGE_REPOSITORY) fail('unexpected source repository')
  const artifact = provenance.artifact
  if (typeof artifact !== 'string' || basename(artifact) !== artifact || !artifact.endsWith('.tgz')) fail('invalid artifact path')
  if (json(join(root, 'package.json')).resolutions?.[AGENT_BRIDGE_PACKAGE] !== agentBridgeArtifactResolution(artifact)) {
    fail('root resolution references a different dsh-agent-bridge artifact')
  }
  if (JSON.stringify(provenance.runtimePeers) !== JSON.stringify(runtimePeerRanges(root))) fail('runtime peers have changed')
  const commitMarker = new RegExp(`(?:-|\\.)desktop\\.c${expectedCommit.slice(0, 12)}\\.`)
  if (typeof provenance.desktopVersion !== 'string' || !commitMarker.test(provenance.desktopVersion)) {
    fail('artifact version does not identify the selected commit')
  }
  const bytes = readFileSync(join(root, 'vendor/dsh-agent-bridge', artifact))
  if (createHash('sha256').update(bytes).digest('hex') !== provenance.sha256) fail('artifact checksum mismatch')
  for (const workspace of AGENT_BRIDGE_WORKSPACES) {
    const manifest = json(join(root, workspace, 'package.json'))
    if (manifest.dependencies?.[AGENT_BRIDGE_PACKAGE] !== `file:../vendor/dsh-agent-bridge/${artifact}`) {
      fail(`${workspace} references a different dsh-agent-bridge artifact`)
    }
    if (installed) {
      const dependency = json(join(root, workspace, 'node_modules', AGENT_BRIDGE_PACKAGE, 'package.json'))
      if (dependency.version !== provenance.desktopVersion) fail(`${workspace} has an outdated installed dsh-agent-bridge package`)
      for (const [name, range] of Object.entries(provenance.runtimePeers)) {
        if (dependency.peerDependencies?.[name] !== range) fail(`${workspace} has mismatched installed dsh-agent-bridge peers`)
      }
    }
  }
  return provenance
}

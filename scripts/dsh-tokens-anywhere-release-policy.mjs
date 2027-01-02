/** Validate the vendored @agents-anywhere/dsh-tokens-anywhere artifact selected by Beta and Next. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

export const TOKENS_ANYWHERE_REPOSITORY = 'https://github.com/anywhere-labs/dsh-tokens-anywhere.git'
export const TOKENS_ANYWHERE_PACKAGE = '@agents-anywhere/dsh-tokens-anywhere'
export const TOKENS_ANYWHERE_WORKSPACES = ['dsh-plugin-desktop-beta', 'dsh-desktop-next']
export const TOKENS_ANYWHERE_PEERS = ['@deepseek-ai/dsh-credentials', '@deepseek-ai/cordis', '@deepseek-ai/schemastery']

export function tokensAnywhereArtifactResolution(artifact) {
  return `file:vendor/dsh-tokens-anywhere/${artifact}`
}

const json = path => JSON.parse(readFileSync(path, 'utf8'))

export function runtimePeerRanges(root) {
  const manifests = TOKENS_ANYWHERE_WORKSPACES.map(workspace => json(join(root, workspace, 'package.json')))
  return Object.fromEntries(TOKENS_ANYWHERE_PEERS.map(name => {
    const ranges = manifests.map(manifest => manifest.dependencies?.[name])
    if (ranges.some(range => typeof range !== 'string' || !range)) throw new Error(`Missing dsh-tokens-anywhere runtime peer: ${name}`)
    return [name, [...new Set(ranges)].join(' || ')]
  }))
}

/** Throws on stale provenance, a mismatched channel, or an obsolete installation. */
export function assertPreparedTokensAnywhereRelease(root, expectedCommit, { installed = true, expectedRepository = TOKENS_ANYWHERE_REPOSITORY } = {}) {
  const provenance = json(join(root, 'vendor/dsh-tokens-anywhere/provenance.json'))
  const fail = message => { throw new Error(`dsh-tokens-anywhere release check failed: ${message}. Run corepack yarn tokens-anywhere:prepare-release.`) }
  if (!/^[a-f0-9]{40}$/.test(expectedCommit) || provenance.commit !== expectedCommit) fail('artifact is not from the latest dsh-tokens-anywhere main commit')
  if (provenance.repository !== expectedRepository) fail('unexpected source repository')
  const artifact = provenance.artifact
  if (typeof artifact !== 'string' || basename(artifact) !== artifact || !artifact.endsWith('.tgz')) fail('invalid artifact path')
  if (json(join(root, 'package.json')).resolutions?.[TOKENS_ANYWHERE_PACKAGE] !== tokensAnywhereArtifactResolution(artifact)) {
    fail('root resolution references a different dsh-tokens-anywhere artifact')
  }
  if (JSON.stringify(provenance.runtimePeers) !== JSON.stringify(runtimePeerRanges(root))) fail('runtime peers have changed')
  const commitMarker = new RegExp(`(?:-|\\.)desktop\\.c${expectedCommit.slice(0, 12)}\\.`)
  if (typeof provenance.desktopVersion !== 'string' || !commitMarker.test(provenance.desktopVersion)) {
    fail('artifact version does not identify the selected commit')
  }
  const bytes = readFileSync(join(root, 'vendor/dsh-tokens-anywhere', artifact))
  if (createHash('sha256').update(bytes).digest('hex') !== provenance.sha256) fail('artifact checksum mismatch')
  for (const workspace of TOKENS_ANYWHERE_WORKSPACES) {
    const manifest = json(join(root, workspace, 'package.json'))
    if (manifest.dependencies?.[TOKENS_ANYWHERE_PACKAGE] !== `file:../vendor/dsh-tokens-anywhere/${artifact}`) {
      fail(`${workspace} references a different dsh-tokens-anywhere artifact`)
    }
    if (installed) {
      const dependency = json(join(root, workspace, 'node_modules', TOKENS_ANYWHERE_PACKAGE, 'package.json'))
      if (dependency.version !== provenance.desktopVersion) fail(`${workspace} has an outdated installed dsh-tokens-anywhere package`)
      for (const [name, range] of Object.entries(provenance.runtimePeers)) {
        if (dependency.peerDependencies?.[name] !== range) fail(`${workspace} has mismatched installed dsh-tokens-anywhere peers`)
      }
    }
  }
  return provenance
}

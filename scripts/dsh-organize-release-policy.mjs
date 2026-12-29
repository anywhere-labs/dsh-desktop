/** Validate the vendored @agents-anywhere/dsh-organize artifact selected by Beta and Next. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

export const ORGANIZE_REPOSITORY = 'https://github.com/anywhere-labs/dsh-organize.git'
export const ORGANIZE_PACKAGE = '@agents-anywhere/dsh-organize'
export const ORGANIZE_WORKSPACES = ['dsh-plugin-desktop-beta', 'dsh-desktop-next']
export const ORGANIZE_PEERS = ['@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/cordis']

export function organizeArtifactResolution(artifact) {
  return `file:vendor/dsh-organize/${artifact}`
}

const json = path => JSON.parse(readFileSync(path, 'utf8'))

export function runtimePeerRanges(root) {
  const manifests = ORGANIZE_WORKSPACES.map(workspace => json(join(root, workspace, 'package.json')))
  return Object.fromEntries(ORGANIZE_PEERS.map(name => {
    const ranges = manifests.map(manifest => manifest.dependencies?.[name])
    if (ranges.some(range => typeof range !== 'string' || !range)) throw new Error(`Missing dsh-organize runtime peer: ${name}`)
    return [name, [...new Set(ranges)].join(' || ')]
  }))
}

/** Throws on stale provenance, a mismatched channel, or an obsolete installation. */
export function assertPreparedOrganizeRelease(root, expectedCommit, { installed = true, expectedRepository = ORGANIZE_REPOSITORY } = {}) {
  const provenance = json(join(root, 'vendor/dsh-organize/provenance.json'))
  const fail = message => { throw new Error(`dsh-organize release check failed: ${message}. Run corepack yarn organize:prepare-release.`) }
  if (!/^[a-f0-9]{40}$/.test(expectedCommit) || provenance.commit !== expectedCommit) fail('artifact is not from the latest dsh-organize main commit')
  if (provenance.repository !== expectedRepository) fail('unexpected source repository')
  const artifact = provenance.artifact
  if (typeof artifact !== 'string' || basename(artifact) !== artifact || !artifact.endsWith('.tgz')) fail('invalid artifact path')
  if (json(join(root, 'package.json')).resolutions?.[ORGANIZE_PACKAGE] !== organizeArtifactResolution(artifact)) {
    fail('root resolution references a different dsh-organize artifact')
  }
  if (JSON.stringify(provenance.runtimePeers) !== JSON.stringify(runtimePeerRanges(root))) fail('runtime peers have changed')
  const commitMarker = new RegExp(`(?:-|\\.)desktop\\.c${expectedCommit.slice(0, 12)}\\.`)
  if (typeof provenance.desktopVersion !== 'string' || !commitMarker.test(provenance.desktopVersion)) {
    fail('artifact version does not identify the selected commit')
  }
  const bytes = readFileSync(join(root, 'vendor/dsh-organize', artifact))
  if (createHash('sha256').update(bytes).digest('hex') !== provenance.sha256) fail('artifact checksum mismatch')
  for (const workspace of ORGANIZE_WORKSPACES) {
    const manifest = json(join(root, workspace, 'package.json'))
    if (manifest.dependencies?.[ORGANIZE_PACKAGE] !== `file:../vendor/dsh-organize/${artifact}`) {
      fail(`${workspace} references a different dsh-organize artifact`)
    }
    if (installed) {
      const dependency = json(join(root, workspace, 'node_modules', ORGANIZE_PACKAGE, 'package.json'))
      if (dependency.version !== provenance.desktopVersion) fail(`${workspace} has an outdated installed dsh-organize package`)
      for (const [name, range] of Object.entries(provenance.runtimePeers)) {
        if (dependency.peerDependencies?.[name] !== range) fail(`${workspace} has mismatched installed dsh-organize peers`)
      }
    }
  }
  return provenance
}

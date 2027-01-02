import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  TOKENS_ANYWHERE_PACKAGE,
  TOKENS_ANYWHERE_PEERS,
  TOKENS_ANYWHERE_REPOSITORY,
  TOKENS_ANYWHERE_WORKSPACES,
  assertPreparedTokensAnywhereRelease,
  runtimePeerRanges as readRuntimePeerRanges,
  tokensAnywhereArtifactResolution,
} from './dsh-tokens-anywhere-release-policy.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sourceRepository = process.env.DSH_TOKENS_ANYWHERE_SOURCE_REPOSITORY ?? TOKENS_ANYWHERE_REPOSITORY
const sourceRef = process.env.DSH_TOKENS_ANYWHERE_SOURCE_REF ?? 'main'
const vendorRoot = resolve(root, 'vendor/dsh-tokens-anywhere')
const provenancePath = join(vendorRoot, 'provenance.json')
const currentProvenance = existsSync(provenancePath) ? JSON.parse(readFileSync(provenancePath, 'utf8')) : {}
let desktopVersion
let artifactName

function invocation(name, args) {
  if (name === 'corepack') {
    const yarnEntry = process.env.COREPACK_ROOT
      ? join(process.env.COREPACK_ROOT, 'dist', 'yarn.js')
      : /\.[cm]?js$/u.test(process.env.npm_execpath ?? '') ? process.env.npm_execpath : undefined
    if (!yarnEntry || !existsSync(yarnEntry) || args[0] !== 'yarn') {
      throw new Error('Run this script through corepack yarn tokens-anywhere:prepare-release')
    }
    return [process.execPath, [yarnEntry, ...args.slice(1)]]
  }
  if (name === 'pnpm' && process.platform === 'win32') {
    return ['cmd.exe', ['/d', '/s', '/c', 'pnpm', ...args]]
  }
  return [name, args]
}

function run(name, args, cwd, extraEnvironment = {}) {
  const [binary, argv] = invocation(name, args)
  const env = {
    ...process.env,
    ...extraEnvironment,
    GIT_TERMINAL_PROMPT: '0',
    ...(name === 'corepack' && args[1] === 'install' ? { YARN_ENABLE_IMMUTABLE_INSTALLS: 'false' } : {}),
  }
  // Clear Yarn's npm_execpath when invoking pnpm inside the isolated staging checkout.
  if (name === 'pnpm') {
    delete env.npm_execpath
    delete env.COREPACK_ROOT
  }
  const result = spawnSync(binary, argv, { cwd, env, stdio: 'inherit', timeout: 600_000 })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`${name} exited with ${String(result.status)}`)
}

function capture(name, args, cwd) {
  return execFileSync(name, args, {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim()
}

export function versionForCommit(sourceVersion, commit, peerRanges = {}) {
  const match = /^(\d+\.\d+\.\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(sourceVersion)
  if (!match || !/^[0-9a-f]{40}$/u.test(commit)) throw new Error('Invalid dsh-tokens-anywhere source version or commit')
  return `${match[1]}-${match[2] ? `${match[2]}.` : ''}desktop.c${commit.slice(0, 12)}.r${createHash('sha256').update(JSON.stringify(peerRanges)).digest('hex').slice(0, 8)}`
}

function copySourceTree(source, destination) {
  const ignored = new Set(['.git', 'node_modules', 'lib', 'coverage'])
  cpSync(source, destination, {
    recursive: true,
    filter: current => {
      const parts = relative(source, current).split(sep)
      const name = basename(current)
      return !parts.some(part => ignored.has(part)) && !name.endsWith('.tsbuildinfo')
    },
  })
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function runtimePeerRanges() {
  return readRuntimePeerRanges(root)
}

export function patchManifest(packagePath, peerRanges, releaseVersion = desktopVersion) {
  const manifest = readJson(join(packagePath, 'package.json'))
  const sourceVersion = manifest.version
  manifest.version = releaseVersion
  // Check/build/test already ran on the clean upstream checkout before stamping Desktop peers.
  if (manifest.scripts) {
    delete manifest.scripts.prepare
    delete manifest.scripts.prepack
    delete manifest.scripts.postpack
    delete manifest.scripts.prepublishOnly
  }
  manifest.peerDependencies = { ...manifest.peerDependencies, ...peerRanges }
  writeFileSync(join(packagePath, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return { sourceVersion }
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function resolveCommit() {
  if (/^[0-9a-f]{40}$/iu.test(sourceRef)) return sourceRef.toLowerCase()
  const result = capture('git', ['ls-remote', '--exit-code', sourceRepository, `refs/heads/${sourceRef}`], root)
  const commit = result.split(/\s+/u)[0]
  if (!/^[0-9a-f]{40}$/u.test(commit)) throw new Error('dsh-tokens-anywhere branch did not resolve to one commit')
  return commit
}

function cloneSource(stagingRoot, commit) {
  const checkout = join(stagingRoot, 'source')
  mkdirSync(checkout)
  run('git', ['init', '--quiet'], checkout)
  run('git', ['remote', 'add', 'origin', sourceRepository], checkout)
  run('git', ['fetch', '--depth=1', '--no-tags', 'origin', commit], checkout)
  run('git', ['checkout', '--detach', 'FETCH_HEAD'], checkout)
  if (capture('git', ['rev-parse', 'HEAD'], checkout) !== commit) throw new Error('dsh-tokens-anywhere checkout changed during preparation')
  return checkout
}

function prepare() {
  const verifyRelease = process.argv.includes('--verify-release')
  if (verifyRelease && (sourceRepository !== TOKENS_ANYWHERE_REPOSITORY || sourceRef !== 'main')) {
    throw new Error('Release verification requires the official dsh-tokens-anywhere repository and main branch')
  }
  const expectedRepository = verifyRelease ? TOKENS_ANYWHERE_REPOSITORY : sourceRepository
  const commit = resolveCommit()
  console.log(`Selected dsh-tokens-anywhere ${sourceRef} at ${commit}`)
  if (verifyRelease || process.argv.includes('--check')) {
    assertPreparedTokensAnywhereRelease(root, commit, { expectedRepository })
    console.log(`dsh-tokens-anywhere release verified: Beta and Next use ${commit}`)
    return
  }
  const packagePaths = TOKENS_ANYWHERE_WORKSPACES.map(workspace => `${workspace}/package.json`)
  const peerRanges = runtimePeerRanges()
  const currentArtifact = currentProvenance.artifact ? join(vendorRoot, currentProvenance.artifact) : undefined
  const reusePrepared = currentProvenance.commit === commit
    && currentProvenance.repository === sourceRepository
    && JSON.stringify(currentProvenance.runtimePeers) === JSON.stringify(peerRanges)
    && currentArtifact && existsSync(currentArtifact)
    && sha256(currentArtifact) === currentProvenance.sha256
    && readJson(join(root, 'package.json')).resolutions?.[TOKENS_ANYWHERE_PACKAGE] === tokensAnywhereArtifactResolution(currentProvenance.artifact)
    && packagePaths.every(path => readJson(join(root, path)).dependencies?.[TOKENS_ANYWHERE_PACKAGE] === `file:../vendor/dsh-tokens-anywhere/${currentProvenance.artifact}`)
  if (reusePrepared) {
    try {
      assertPreparedTokensAnywhereRelease(root, commit, { expectedRepository })
      console.log(`dsh-tokens-anywhere artifact already matches ${commit}; skipping rebuild`)
      return
    } catch {
      console.log(`dsh-tokens-anywhere artifact matches ${commit}, syncing installed workspaces`)
      run('corepack', ['yarn', 'install', '--mode=skip-build'], root)
      assertPreparedTokensAnywhereRelease(root, commit, { expectedRepository })
      return
    }
  }

  mkdirSync(vendorRoot, { recursive: true })
  const snapshotPaths = ['package.json', ...packagePaths, 'yarn.lock', 'vendor/dsh-tokens-anywhere/provenance.json']
  const snapshots = new Map(snapshotPaths.filter(path => existsSync(join(root, path))).map(path => [path, readFileSync(join(root, path))]))
  let targetArtifact
  let published = false
  const stagingRoot = mkdtempSync(join(tmpdir(), 'dsh-tokens-anywhere-release-'))
  try {
    const checkout = cloneSource(stagingRoot, commit)
    const packageRoot = join(stagingRoot, 'build')
    const packRoot = join(stagingRoot, 'pack')
    mkdirSync(packageRoot)
    mkdirSync(packRoot)
    copySourceTree(checkout, packageRoot)

    run('pnpm', ['install', '--frozen-lockfile'], packageRoot)
    run('pnpm', ['run', 'check'], packageRoot)

    desktopVersion = versionForCommit(readJson(join(packageRoot, 'package.json')).version, commit, peerRanges)
    artifactName = `agents-anywhere-dsh-tokens-anywhere-${desktopVersion}.tgz`
    const { sourceVersion } = patchManifest(packageRoot, peerRanges)
    run('pnpm', ['pack', '--pack-destination', packRoot], packageRoot)

    const packed = readdirSync(packRoot).filter(name => name.endsWith('.tgz'))
    if (packed.length !== 1) throw new Error(`Expected one dsh-tokens-anywhere package, found ${packed.length}`)
    const destination = join(vendorRoot, artifactName)
    if (existsSync(destination)) {
      if (sha256(destination) !== sha256(join(packRoot, packed[0]))) {
        throw new Error(`Existing artifact differs: ${artifactName}; refusing to overwrite it`)
      }
    } else {
      targetArtifact = destination
      cpSync(join(packRoot, packed[0]), destination)
    }

    const provenance = {
      repository: sourceRepository,
      branch: /^[0-9a-f]{40}$/iu.test(sourceRef) ? (process.env.DSH_TOKENS_ANYWHERE_SOURCE_BRANCH ?? 'main') : sourceRef,
      commit,
      packageDirectory: '.',
      sourceVersion,
      desktopVersion,
      artifact: artifactName,
      sha256: sha256(destination),
      runtimePeers: peerRanges,
      manifestChanges: [
        `version set to ${desktopVersion}`,
        'release staging removes prepare/prepack/postpack/prepublishOnly hooks after running pnpm run check',
        ...TOKENS_ANYWHERE_PEERS.map(name => `${name} peer accepts ${peerRanges[name]}`),
      ],
      sourceChanges: [],
    }
    writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`)
    for (const path of packagePaths) {
      const manifest = readJson(join(root, path))
      manifest.dependencies[TOKENS_ANYWHERE_PACKAGE] = `file:../vendor/dsh-tokens-anywhere/${artifactName}`
      writeFileSync(join(root, path), `${JSON.stringify(manifest, null, 2)}\n`)
    }
    const rootManifest = readJson(join(root, 'package.json'))
    rootManifest.resolutions[TOKENS_ANYWHERE_PACKAGE] = tokensAnywhereArtifactResolution(artifactName)
    writeFileSync(join(root, 'package.json'), `${JSON.stringify(rootManifest, null, 2)}\n`)
    run('corepack', ['yarn', 'install', '--mode=skip-build'], root)
    assertPreparedTokensAnywhereRelease(root, commit, { expectedRepository })
    published = true
    console.log(`dsh-tokens-anywhere release package prepared from ${commit} (${destination})`)
  } catch (error) {
    for (const [path, contents] of snapshots) writeFileSync(join(root, path), contents)
    if (targetArtifact && !published) rmSync(targetArtifact, { force: true })
    console.error('dsh-tokens-anywhere preparation failed; manifests and lockfile restored. Run yarn install --immutable before retrying if installation started.')
    throw error
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true })
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    prepare()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

export { runtimePeerRanges }

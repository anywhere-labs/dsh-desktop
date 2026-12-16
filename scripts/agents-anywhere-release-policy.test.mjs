import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { AA_PACKAGE, AA_PEERS, AA_REPOSITORY, AA_SOURCE_PATHS, AA_WORKSPACES, aaArtifactResolution, assertPreparedAaRelease } from './agents-anywhere-release-policy.mjs'
import { patchManifest, sourceTreesMatch, versionForCommit } from './prepare-agents-anywhere-release.mjs'
import { prepareInstalledAaRuntime } from './prepare-agents-anywhere-runtime.mjs'

const commit = 'a'.repeat(40)
const version = '0.1.0-dev.0.desktop.caaaaaaaaaaaa.r12345678'
const artifact = `agents-anywhere-dsh-bridge-next-${version}.tgz`

function fixture(t, desktopVersion = version) {
  const artifact = `agents-anywhere-dsh-bridge-next-${desktopVersion}.tgz`
  const root = mkdtempSync(join(tmpdir(), 'dsh-aa-policy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, data) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), JSON.stringify(data))
  }
  const patch = (path, change) => {
    const data = JSON.parse(readFileSync(join(root, path), 'utf8'))
    change(data)
    write(path, data)
  }
  const runtimePeers = Object.fromEntries(AA_PEERS.map(name => [name, '0.1.5-rc.2 || 0.1.6-alpha.2']))
  write('package.json', { resolutions: { [AA_PACKAGE]: aaArtifactResolution(artifact) } })
  for (const [index, workspace] of AA_WORKSPACES.entries()) {
    write(`${workspace}/package.json`, {
      dependencies: {
        [AA_PACKAGE]: `file:../vendor/agents-anywhere/${artifact}`,
        ...Object.fromEntries(AA_PEERS.map(name => [name, index === 0 ? '0.1.5-rc.2' : '0.1.6-alpha.2'])),
      },
    })
    write(`${workspace}/node_modules/${AA_PACKAGE}/package.json`, { version: desktopVersion, peerDependencies: runtimePeers })
  }
  write(`vendor/agents-anywhere/${artifact}`, 'prepared AA bytes')
  write('vendor/agents-anywhere/provenance.json', {
    repository: AA_REPOSITORY, commit, artifact, desktopVersion, runtimePeers,
    sha256: createHash('sha256').update(readFileSync(join(root, 'vendor/agents-anywhere', artifact))).digest('hex'),
  })
  return { root, patch }
}

test('accepts the latest AA across Stable, Beta and Next runtime peers', t => {
  const { root } = fixture(t)
  assert.equal(assertPreparedAaRelease(root, commit).commit, commit)
})

for (const sourceVersion of ['0.1.0-dev.0', '2.0.1', '2.0.1+build.1']) {
  test(`accepts the generated artifact version for AA ${sourceVersion}`, t => {
    const generated = versionForCommit(sourceVersion, commit)
    const { root } = fixture(t, generated)
    assert.equal(assertPreparedAaRelease(root, commit).desktopVersion, generated)
  })
}

test('rejects a version identifying a different commit even when provenance matches', t => {
  const { root } = fixture(t, versionForCommit('2.0.1', 'b'.repeat(40)))
  assert.throws(() => assertPreparedAaRelease(root, commit), /artifact version does not identify the selected commit/)
})

test('rejects a root resolution pinned to a previous AA artifact', t => {
  const { root, patch } = fixture(t)
  patch('package.json', data => { data.resolutions[AA_PACKAGE] = aaArtifactResolution('old.tgz') })
  assert.throws(() => assertPreparedAaRelease(root, commit), /root resolution references a different AA artifact/)
})

test('rejects the retired Desktop compatibility patch', t => {
  const { root, patch } = fixture(t)
  assert.equal(aaArtifactResolution(artifact), `file:vendor/agents-anywhere/${artifact}`)
  patch('package.json', data => {
    data.resolutions[AA_PACKAGE] = `patch:${AA_PACKAGE}@file%3Avendor/agents-anywhere/${artifact}#./patches/agents-anywhere-connector-httpx.patch`
  })
  assert.throws(() => assertPreparedAaRelease(root, commit), /root resolution references a different AA artifact/)
})

for (const [schemaVersion, cosmokitVersion] of [['3.18.2', '1.8.3'], ['3.18.4', '1.8.5'], ['3.18.5', '1.8.6'], ['3.19.0', '1.9.0'], ['3.20.0-alpha.1', '1.10.0-alpha.1'], ['3.20.0-alpha.2', '1.10.0-alpha.2'], ['3.20.0-alpha.3', '1.10.0-alpha.3'], ['3.20.0-alpha.4', '1.10.0-alpha.4'], ['3.20.0', '1.10.0']]) {
  test(`pins the AA staging type graph for schemastery ${schemaVersion} while keeping Desktop runtime peer ranges`, t => {
    const { root } = fixture(t)
    const packagePath = join(root, 'staged')
    mkdirSync(packagePath)
    writeFileSync(join(packagePath, 'package.json'), JSON.stringify({
      version: '0.1.0-dev.0', scripts: { prepack: 'build', build: 'tsdown' },
      peerDependencies: { react: '^18' },
      devDependencies: {
        '@deepseek-ai/dsh-session': '0.1.5-rc.2',
        '@deepseek-ai/dsh-typert-protocol': '0.1.5-rc.2',
        '@deepseek-ai/schemastery': schemaVersion,
      },
      resolutions: { react: '18.3.1' },
    }))
    const peers = { '@deepseek-ai/dsh-session': '0.1.5-rc.2 || 0.1.7-alpha.2' }
    assert.deepEqual(patchManifest(packagePath, peers, version), { sourceVersion: '0.1.0-dev.0' })
    const staged = JSON.parse(readFileSync(join(packagePath, 'package.json'), 'utf8'))
    assert.equal(staged.version, version)
    assert.equal(staged.scripts.prepack, undefined)
    assert.equal(staged.peerDependencies['@deepseek-ai/dsh-session'], peers['@deepseek-ai/dsh-session'])
    assert.equal(staged.resolutions['@deepseek-ai/dsh-session'], '0.1.5-rc.2')
    assert.equal(staged.resolutions['@deepseek-ai/dsh-session-format'], '0.1.5-rc.2')
    assert.equal(staged.resolutions['@deepseek-ai/dsh-typert-protocol'], '0.1.5-rc.2')
    assert.equal(staged.resolutions['@deepseek-ai/schemastery'], schemaVersion)
    assert.equal(staged.resolutions['@deepseek-ai/cosmokit'], cosmokitVersion)
    assert.equal(staged.resolutions.react, '18.3.1')
  })
}

test('rejects the former stable-old/beta-new split even if the tarball is valid', t => {
  const { root, patch } = fixture(t)
  patch('dsh-plugin-desktop/package.json', data => { data.dependencies[AA_PACKAGE] = 'file:../vendor/agents-anywhere/old.tgz' })
  assert.throws(() => assertPreparedAaRelease(root, commit), /dsh-plugin-desktop references a different AA artifact/)
})

test('rejects a Next install left on the old AA artifact', t => {
  const { root, patch } = fixture(t)
  patch('dsh-desktop-next/package.json', data => { data.dependencies[AA_PACKAGE] = 'file:../vendor/agents-anywhere/old.tgz' })
  assert.throws(() => assertPreparedAaRelease(root, commit), /dsh-desktop-next references a different AA artifact/)
})

test('rejects a prepared artifact after AA main advances', t => {
  const { root } = fixture(t)
  assert.throws(() => assertPreparedAaRelease(root, 'b'.repeat(40)), /not from the latest AA main commit/)
})

test('accepts an older AA commit when sourceTreesMatch confirms packaged paths are unchanged', t => {
  const { root } = fixture(t)
  assert.equal(assertPreparedAaRelease(root, 'b'.repeat(40), { sourceTreesMatch: true }).commit, commit)
})

test('still rejects version commit-marker mismatch even when sourceTreesMatch is true', t => {
  const { root } = fixture(t, versionForCommit('2.0.1', 'c'.repeat(40)))
  assert.throws(
    () => assertPreparedAaRelease(root, 'b'.repeat(40), { sourceTreesMatch: true }),
    /artifact version does not identify the selected commit/,
  )
})

test('sourceTreesMatch ignores unrelated monorepo commits and flags bridge/connector changes', t => {
  const repo = mkdtempSync(join(tmpdir(), 'dsh-aa-repo-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
  const writeAndCommit = (relPath, content, message) => {
    const full = join(repo, relPath)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
    git('add', relPath)
    git('commit', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  git('init', '--quiet', '-b', 'main')
  mkdirSync(join(repo, 'dsh-bridge-next'), { recursive: true })
  mkdirSync(join(repo, 'connector'), { recursive: true })
  mkdirSync(join(repo, 'android-v3'), { recursive: true })
  writeFileSync(join(repo, 'dsh-bridge-next/index.ts'), 'export const bridge = 1\n')
  writeFileSync(join(repo, 'connector/main.py'), 'print("v1")\n')
  writeFileSync(join(repo, 'android-v3/App.kt'), 'class App\n')
  git('add', '.')
  git('commit', '-m', 'initial')
  const c1 = git('rev-parse', 'HEAD')

  const c2 = writeAndCommit('android-v3/App.kt', 'class App { val glass = true }\n', 'unrelated android change')
  assert.equal(sourceTreesMatch(repo, c1, c2, AA_SOURCE_PATHS), true)

  const c3 = writeAndCommit('dsh-bridge-next/index.ts', 'export const bridge = 2\n', 'bridge change')
  assert.equal(sourceTreesMatch(repo, c1, c3, AA_SOURCE_PATHS), false)

  const c4 = writeAndCommit('connector/main.py', 'print("v2")\n', 'connector change')
  assert.equal(sourceTreesMatch(repo, c3, c4, AA_SOURCE_PATHS), false)

  // Archiving unchanged bridge/connector directories under _deprecated/v2 preserves tree identity.
  mkdirSync(join(repo, '_deprecated', 'v2'), { recursive: true })
  git('mv', 'dsh-bridge-next', '_deprecated/v2/dsh-bridge-next')
  git('mv', 'connector', '_deprecated/v2/connector')
  git('commit', '-m', 'archive v2 bridge and connector')
  const c5 = git('rev-parse', 'HEAD')
  assert.equal(sourceTreesMatch(repo, c4, c5, AA_SOURCE_PATHS), true)

  const c6 = writeAndCommit('_deprecated/v2/dsh-bridge-next/index.ts', 'export const bridge = 3\n', 'archived bridge change')
  assert.equal(sourceTreesMatch(repo, c5, c6, AA_SOURCE_PATHS), false)

  // Fails closed on unreachable commit SHAs
  assert.equal(sourceTreesMatch(repo, c1, 'f'.repeat(40), AA_SOURCE_PATHS), false)
})

test('rejects stale installed code despite updated manifests and provenance', t => {
  const { root, patch } = fixture(t)
  patch(`dsh-plugin-desktop/node_modules/${AA_PACKAGE}/package.json`, data => { data.version = '0.1.0-old' })
  assert.throws(() => assertPreparedAaRelease(root, commit), /outdated installed AA package/)
})

test('requires rebuilding the AA peer patch after a Desktop runtime update', t => {
  const { root, patch } = fixture(t)
  patch('dsh-plugin-desktop-beta/package.json', data => { data.dependencies[AA_PEERS[0]] = '0.1.6-alpha.3' })
  assert.throws(() => assertPreparedAaRelease(root, commit), /runtime peers have changed/)
})

test('rejects corrupted or replaced vendor bytes', t => {
  const { root } = fixture(t)
  writeFileSync(join(root, 'vendor/agents-anywhere', artifact), 'replaced bytes')
  assert.throws(() => assertPreparedAaRelease(root, commit), /checksum mismatch/)
})

test('repairs the 0644 uv payload for both Mac architectures in all channels', { skip: process.platform === 'win32' }, t => {
  const { root } = fixture(t)
  const files = AA_WORKSPACES.flatMap(workspace => ['arm64', 'x64'].map(arch =>
    join(root, workspace, 'node_modules', '@dataiku', `uv-darwin-${arch}`, 'bin', 'uv')))
  for (const path of files) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'uv fixture')
    chmodSync(path, 0o644)
  }
  prepareInstalledAaRuntime(root, 'darwin')
  for (const path of files) {
    assert.equal(statSync(path).mode & 0o777, 0o755)
    assert.doesNotThrow(() => accessSync(path, constants.X_OK))
    assert.equal(readFileSync(path, 'utf8'), 'uv fixture')
  }
})

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { buildWorkspaceIfChanged } from './build-workspace-if-changed.mjs'

function setupWorkspace(t) {
  const rootDir = mkdtempSync(join(tmpdir(), 'dsh-ws-cache-'))
  t.after(() => rmSync(rootDir, { recursive: true, force: true }))
  const workspaceDir = join(rootDir, 'my-plugin')
  const stampDir = join(rootDir, '.build', 'workspace-stamps')
  const write = (file, content) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  write(join(rootDir, 'yarn.lock'), 'lock-v1\n')
  write(join(workspaceDir, 'package.json'), JSON.stringify({ name: '@scope/my-plugin' }))
  write(join(workspaceDir, 'src', 'index.ts'), 'export const value = 1\n')
  return { rootDir, workspaceDir, stampDir, write }
}

test('skips rebuild when inputs and lib outputs are unchanged', async (t) => {
  const { rootDir, workspaceDir, stampDir, write } = setupWorkspace(t)
  let builds = 0
  const runBuild = async () => {
    builds++
    write(join(workspaceDir, 'lib', 'index.js'), `export const value = ${builds}\n`)
  }

  const first = await buildWorkspaceIfChanged('@scope/my-plugin', { rootDir, workspaceDir, stampDir, runBuild })
  assert.deepEqual(first, { rebuilt: true })
  assert.equal(builds, 1)
  assert.equal(existsSync(join(stampDir, 'my-plugin.json')), true)

  const second = await buildWorkspaceIfChanged('@scope/my-plugin', { rootDir, workspaceDir, stampDir, runBuild })
  assert.deepEqual(second, { rebuilt: false })
  assert.equal(builds, 1)
})

test('rebuilds on source edit, yarn.lock change, lib mutation, or DSH_BUILD_NO_CACHE=1', async (t) => {
  const { rootDir, workspaceDir, stampDir, write } = setupWorkspace(t)
  let builds = 0
  const runBuild = async () => {
    builds++
    write(join(workspaceDir, 'lib', 'index.js'), `export const value = ${builds}\n`)
  }
  const opts = { rootDir, workspaceDir, stampDir, runBuild }

  await buildWorkspaceIfChanged('@scope/my-plugin', opts)
  assert.equal(builds, 1)

  // Source change triggers rebuild
  write(join(workspaceDir, 'src', 'index.ts'), 'export const value = 2\n')
  assert.deepEqual(await buildWorkspaceIfChanged('@scope/my-plugin', opts), { rebuilt: true })
  assert.equal(builds, 2)

  // yarn.lock change triggers rebuild
  write(join(rootDir, 'yarn.lock'), 'lock-v2\n')
  assert.deepEqual(await buildWorkspaceIfChanged('@scope/my-plugin', opts), { rebuilt: true })
  assert.equal(builds, 3)

  // Missing or tampered lib triggers rebuild
  rmSync(join(workspaceDir, 'lib'), { recursive: true, force: true })
  assert.deepEqual(await buildWorkspaceIfChanged('@scope/my-plugin', opts), { rebuilt: true })
  assert.equal(builds, 4)

  write(join(workspaceDir, 'lib', 'index.js'), 'tampered')
  assert.deepEqual(await buildWorkspaceIfChanged('@scope/my-plugin', opts), { rebuilt: true })
  assert.equal(builds, 5)

  // Env override forces rebuild
  assert.deepEqual(
    await buildWorkspaceIfChanged('@scope/my-plugin', { ...opts, env: { ...process.env, DSH_BUILD_NO_CACHE: '1' } }),
    { rebuilt: true },
  )
  assert.equal(builds, 6)
})

test('converges without extra rebuild when build updates a generated file inside src', async (t) => {
  const { rootDir, workspaceDir, stampDir, write } = setupWorkspace(t)
  let builds = 0
  const runBuild = async () => {
    builds++
    write(join(workspaceDir, 'src', 'generated.ts'), 'export type Generated = string\n')
    write(join(workspaceDir, 'lib', 'index.js'), 'export const ok = true\n')
  }
  const opts = { rootDir, workspaceDir, stampDir, runBuild }

  assert.deepEqual(await buildWorkspaceIfChanged('@scope/my-plugin', opts), { rebuilt: true })
  assert.equal(builds, 1)
  assert.equal(readFileSync(join(workspaceDir, 'src', 'generated.ts'), 'utf8'), 'export type Generated = string\n')

  assert.deepEqual(await buildWorkspaceIfChanged('@scope/my-plugin', opts), { rebuilt: false })
  assert.equal(builds, 1)
})

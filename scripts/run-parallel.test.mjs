import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { extractLeadingEnv, parseParallelArgs, resolveWorkspaceDir, runTask, splitSequential } from './run-parallel.mjs'

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)))

test('resolveWorkspaceDir resolves directory and scoped workspace package names', () => {
  assert.equal(resolveWorkspaceDir('dsh-community-market'), resolve(rootDir, 'dsh-community-market'))
  assert.equal(resolveWorkspaceDir('dsh-plugin-desktop-beta'), resolve(rootDir, 'dsh-plugin-desktop-beta'))
  assert.equal(resolveWorkspaceDir('@agents-anywhere/dsh-tokens-anywhere'), resolve(rootDir, 'dsh-tokens-anywhere'))
  assert.equal(resolveWorkspaceDir('@agents-anywhere/dsh-agent-bridge'), resolve(rootDir, 'dsh-agent-bridge'))
})

test('splitSequential splits top-level && without breaking quoted strings', () => {
  assert.deepEqual(
    splitSequential('yarn market:prepare && node scripts/run-parallel.mjs "yarn a && yarn b" && node scripts/end.mjs'),
    ['yarn market:prepare', 'node scripts/run-parallel.mjs "yarn a && yarn b"', 'node scripts/end.mjs'],
  )
})

test('parseParallelArgs parses quoted parallel task arguments', () => {
  assert.deepEqual(
    parseParallelArgs('"yarn workspace dsh-community-market build" "yarn workspace @agents-anywhere/dsh-tokens-anywhere build"'),
    ['yarn workspace dsh-community-market build', 'yarn workspace @agents-anywhere/dsh-tokens-anywhere build'],
  )
})

test('extractLeadingEnv and runTask propagate KEY=VAL overrides into nested workspace scripts', async (t) => {
  assert.deepEqual(extractLeadingEnv('FOO=1 BAR=baz yarn workspace demo build'), {
    command: 'yarn workspace demo build',
    env: { FOO: '1', BAR: 'baz' },
  })
  const dir = mkdtempSync(join(tmpdir(), 'dsh-run-parallel-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const out = join(dir, 'env.txt')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'temp-pkg',
    scripts: {
      capture: 'node -e "require(\'node:fs\').writeFileSync(process.env.OUT_FILE, process.env.TEST_FLAG)"',
    },
  }))
  await runTask('TEST_FLAG=from-prefix yarn capture', dir, { OUT_FILE: out })
  assert.equal(readFileSync(out, 'utf8'), 'from-prefix')
})

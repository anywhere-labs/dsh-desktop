import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseParallelArgs, resolveWorkspaceDir, splitSequential } from './run-parallel.mjs'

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

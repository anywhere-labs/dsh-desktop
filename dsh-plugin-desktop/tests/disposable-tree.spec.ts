/** Bounded cleanup of caller-owned disposable trees, including a root junction. */
import { lstatSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { cleanupDisposableTree } from '../src/disposable-tree.ts'

const roots: string[] = []
function home(): string { const root = mkdtempSync(join(tmpdir(), 'dsh-disposable-')); roots.push(root); return root }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('returns false for a disposable root that was never created', () => {
  expect(cleanupDisposableTree(join(home(), 'absent'))).toBe(false)
})

it('removes nested files and directories but leaves the parent alone', () => {
  const root = home()
  const disposable = join(root, 'scratch')
  mkdirSync(join(disposable, 'a', 'b'), { recursive: true })
  writeFileSync(join(disposable, 'a', 'b', 'file.txt'), 'x')
  writeFileSync(join(root, 'keep.txt'), 'keep')
  expect(cleanupDisposableTree(disposable)).toBe(true)
  expect(lstatSync(disposable, { throwIfNoEntry: false })).toBeUndefined()
  expect(lstatSync(join(root, 'keep.txt'))?.isFile()).toBe(true)
})

it('unlinks a symlink root without following it', () => {
  const root = home()
  const real = join(root, 'outside')
  mkdirSync(real)
  writeFileSync(join(real, 'precious.txt'), 'keep')
  const link = join(root, 'link')
  symlinkSync(real, link, 'dir')
  expect(cleanupDisposableTree(link)).toBe(true)
  expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined()
  expect(lstatSync(join(real, 'precious.txt'))?.isFile()).toBe(true)
})

it('unlinks a symlink inside the tree without touching its target', () => {
  const root = home()
  const outside = join(root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'precious.txt'), 'keep')
  const disposable = join(root, 'scratch')
  mkdirSync(disposable)
  symlinkSync(outside, join(disposable, 'linked'), 'dir')
  expect(cleanupDisposableTree(disposable)).toBe(true)
  expect(lstatSync(join(outside, 'precious.txt'))?.isFile()).toBe(true)
})

it('removes a file root', () => {
  const root = home()
  const file = join(root, 'temp.txt')
  writeFileSync(file, 'x')
  expect(cleanupDisposableTree(file)).toBe(true)
  expect(lstatSync(file, { throwIfNoEntry: false })).toBeUndefined()
})

/** private-files.ts guards shell-owned state: regular files only, bounded size, BOM tolerance. */
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { atomicJson, atomicText, privateDirectory, readPrivateFile, removePrivateFileBom } from '../src/private-files.ts'

const roots: string[] = []
function home(): string { const root = mkdtempSync(join(tmpdir(), 'dsh-private-files-')); roots.push(root); return root }
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('creates the directory chain with private modes and accepts a real directory', () => {
  const root = home()
  const target = join(root, 'a', 'b', 'state')
  privateDirectory(target)
  expect(lstatSync(target).isDirectory()).toBe(true)
  expect(() => privateDirectory(target)).not.toThrow()
})

it('refuses a file where a directory is expected', () => {
  const root = home()
  const file = join(root, 'occupied')
  writeFileSync(file, 'x', { mode: 0o600 })
  expect(() => privateDirectory(join(file, 'child'))).toThrow('Expected a real directory')
  expect(() => privateDirectory(file)).toThrow('Expected a real directory')
})

it('refuses a symlinked directory in the chain', () => {
  const root = home()
  const real = join(root, 'real')
  mkdirSync(real, { mode: 0o700 })
  const link = join(root, 'link')
  symlinkSync(real, link, 'dir')
  expect(() => privateDirectory(join(link, 'state'))).toThrow('Expected a real directory')
})

it('returns undefined for a missing file and reads a regular file', () => {
  const root = home()
  expect(readPrivateFile(join(root, 'absent.json'))).toBeUndefined()
  const file = join(root, 'state.json')
  writeFileSync(file, '{"a":1}\n', { mode: 0o600 })
  expect(readPrivateFile(file)).toBe('{"a":1}\n')
})

it('refuses symlinks, non-regular files and oversized files', () => {
  const root = home()
  const file = join(root, 'state.json')
  writeFileSync(file, 'x', { mode: 0o600 })
  symlinkSync(file, join(root, 'linked.json'))
  expect(() => readPrivateFile(join(root, 'linked.json'))).toThrow('regular file')
  mkdirSync(join(root, 'directory.json'))
  expect(() => readPrivateFile(join(root, 'directory.json'))).toThrow('regular file')
  writeFileSync(file, 'x'.repeat(1025), { mode: 0o600 })
  expect(() => readPrivateFile(file, 1024)).toThrow('smaller than 1024')
})

it('strips a UTF-8 BOM on read and rewrite', () => {
  const root = home()
  const file = join(root, 'bom.json')
  writeFileSync(file, '\uFEFF{"a":1}', { mode: 0o600 })
  expect(readPrivateFile(file)).toBe('{"a":1}')
  removePrivateFileBom(file)
  expect(readFileSync(file, 'utf8')).toBe('{"a":1}')
  removePrivateFileBom(file)
  expect(readFileSync(file, 'utf8')).toBe('{"a":1}')
  expect(readPrivateFile(join(root, 'absent.json'))).toBeUndefined()
})

it('replaces atomically and refuses to follow links', () => {
  const root = home()
  const file = join(root, 'state.txt')
  atomicText(file, 'first')
  expect(readFileSync(file, 'utf8')).toBe('first')
  atomicText(file, 'second')
  expect(readFileSync(file, 'utf8')).toBe('second')
  const real = join(root, 'real.txt')
  writeFileSync(real, 'real', { mode: 0o600 })
  const link = join(root, 'link.txt')
  symlinkSync(real, link)
  expect(() => atomicText(link, 'nope')).toThrow('linked or non-file')
  expect(readFileSync(real, 'utf8')).toBe('real')
  const occupied = join(root, 'occupied-dir')
  mkdirSync(occupied, { mode: 0o700 })
  expect(() => atomicText(occupied, 'nope')).toThrow('linked or non-file')
  rmSync(occupied, { recursive: true })
})

it('writes JSON with a trailing newline and two-space indentation', () => {
  const root = home()
  const file = join(root, 'state.json')
  atomicJson(file, { a: 1 })
  expect(readFileSync(file, 'utf8')).toBe('{\n  "a": 1\n}\n')
})

it('replaces a read-only file atomically', () => {
  const root = home()
  const file = join(root, 'readonly.json')
  writeFileSync(file, '{}', { mode: 0o600 })
  chmodSync(file, 0o400)
  atomicText(file, 'rewritten')
  expect(readFileSync(file, 'utf8')).toBe('rewritten')
})

/**
 * #1990: `publish()` must accept a Windows volume root that already exists. Windows reports an
 * existing drive root from `CreateDirectory` as ERROR_ACCESS_DENIED (Node EPERM), which
 * recursive `mkdir` does not tolerate, so a write straight under `X:\` failed as if the file
 * were not writable. A fake `C:\` drive mapped onto a temporary directory reproduces the EPERM
 * on any host.
 */
import * as nodeFs from 'node:fs/promises'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as nodePath from 'node:path'
import { join, win32 } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { fileOperation, type FileOperationEnv } from '@deepseek-ai/dsh-util-file-operations'

const drive = 'C:\\'
let hostRoot: string

const hostPath = (path: string): string => path === drive
  ? hostRoot
  : join(hostRoot, ...path.slice(drive.length).split('\\'))

const errno = (code: string, message: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: ${message}`), { code })

interface FakeDrive {
  readonly fs: typeof nodeFs
  readonly mkdirs: string[]
}

/** A fake `C:\` drive whose existing root makes `mkdir` fail the way Windows does. */
function fakeDrive(deniedDirectory?: string): FakeDrive {
  const mkdirs: string[] = []
  const fs = { ...nodeFs } as unknown as Record<string, (...args: any[]) => any>
  fs.mkdir = async (path: string, options?: unknown) => {
    mkdirs.push(path)
    if (path === drive) throw errno('EPERM', `operation not permitted, mkdir '${path}'`)
    if (path === deniedDirectory) throw errno('EACCES', `permission denied, mkdir '${path}'`)
    return nodeFs.mkdir(hostPath(path), options as never)
  }
  for (const name of ['stat', 'lstat', 'chmod', 'open', 'readFile', 'rm', 'link'] as const) {
    fs[name] = (path: string, ...rest: unknown[]) =>
      (nodeFs[name] as unknown as (...args: unknown[]) => unknown)(hostPath(path), ...rest)
  }
  fs.rename = (from: string, to: string) => nodeFs.rename(hostPath(from), hostPath(to))
  return { fs: fs as unknown as typeof nodeFs, mkdirs }
}

const environment = (fs: typeof nodeFs): FileOperationEnv => ({
  fs,
  path: win32 as unknown as typeof nodePath,
  platform: 'win32',
  cwd: drive,
})

const write = (fs: typeof nodeFs, path = 'C:\\root.txt', content = 'root file\n') => fileOperation({
  op: 'write',
  path,
  display: path,
  content,
  expected: undefined,
  basisMaxBytes: 1024 * 1024,
}, environment(fs))

beforeEach(async () => {
  hostRoot = await mkdtemp(join(tmpdir(), 'dsh-file-operations-root-'))
})

afterEach(async () => {
  await rm(hostRoot, { recursive: true, force: true })
})

it('writes a file directly below an existing volume root when mkdir reports EPERM', async () => {
  const { fs, mkdirs } = fakeDrive()
  const result = await write(fs)

  expect(result.operation).toBe('create')
  expect(mkdirs[0]).toBe(drive)
  expect(await readFile(join(hostRoot, 'root.txt'), 'utf8')).toBe('root file\n')
})

it('edits a file directly below an existing volume root', async () => {
  await writeFile(join(hostRoot, 'notes.txt'), 'one\ntwo\n')
  const { fs } = fakeDrive()
  const result = await fileOperation({
    op: 'edit',
    path: 'C:\\notes.txt',
    display: 'C:\\notes.txt',
    edit: { oldString: 'two', newString: 'three', replaceAll: false },
    expected: undefined,
  }, environment(fs))

  expect(result.after).toBe('one\nthree\n')
  expect(await readFile(join(hostRoot, 'notes.txt'), 'utf8')).toBe('one\nthree\n')
})

it('still reports the original mkdir failure when the directory does not exist', async () => {
  const { fs } = fakeDrive('C:\\missing')
  await expect(write(fs, 'C:\\missing\\note.txt')).rejects.toMatchObject({
    code: 'FS_PERMISSION_DENIED',
    message: 'cannot write "C:\\missing\\note.txt": permission denied',
    cause: { code: 'EACCES' },
  })
  expect(await stat(join(hostRoot, 'missing')).then(() => true, () => false)).toBe(false)
})

it('does not treat a file as the target directory', async () => {
  await writeFile(join(hostRoot, 'blocker'), 'not a directory')
  const { fs } = fakeDrive()
  await expect(write(fs, 'C:\\blocker\\note.txt')).rejects.toMatchObject({
    code: 'FS_IO_ERROR',
    message: /^cannot write "C:\\blocker\\note\.txt": /u,
  })
  expect((await stat(join(hostRoot, 'blocker'))).isFile()).toBe(true)
})

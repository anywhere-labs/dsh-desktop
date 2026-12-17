import { delimiter, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { bundledPnpmEntry, bundledPnpmInvocation, mergeSpawnEnv } from '../src/bundled-pnpm.ts'
import { NEXT_PACKAGE } from '../src/profiles.ts'
import { PNPM_IGNORE_MINIMUM_RELEASE_AGE } from '../src/pnpm-policy.ts'

afterEach(() => { vi.unstubAllEnvs() })

it('runs the bundled pnpm through this executable with the unpacked Node launchers first on PATH', () => {
  const resources = join('/Applications', 'DSH Desktop Beta.app', 'Contents', 'Resources')
  const invocation = bundledPnpmInvocation(join(resources, 'app.asar'))
  expect(invocation.command).toBe(process.execPath)
  expect(invocation.args).toEqual(['--expose-internals', bundledPnpmEntry(NEXT_PACKAGE), PNPM_IGNORE_MINIMUM_RELEASE_AGE])
  expect(invocation.env.DSH_DESKTOP_NODE_EXECUTABLE).toBe(process.execPath)
  expect(invocation.env.PATH?.split(delimiter)[0]).toBe(join(resources, 'app.asar.unpacked', 'scripts', 'node-bin'))
})

it('preserves ELECTRON_RUN_AS_NODE=1 when invoked from a Node-mode Electron child (#1901)', () => {
  vi.stubEnv('ELECTRON_RUN_AS_NODE', '1')
  const invocation = bundledPnpmInvocation(join('/Applications', 'DSH Desktop Beta.app', 'Contents', 'Resources', 'app.asar'))
  expect(invocation.env.ELECTRON_RUN_AS_NODE).toBe('1')
})

it('deduplicates case-colliding environment variables on Windows while keeping POSIX case sensitivity (#1901)', () => {
  const winMerged = mergeSpawnEnv({ Path: 'C:\\Windows\\System32', KEEP: '1' }, { PATH: 'C:\\node-bin;C:\\Windows\\System32' }, 'win32')
  expect(Object.keys(winMerged)).toEqual(['KEEP', 'PATH'])
  expect(winMerged.PATH).toBe('C:\\node-bin;C:\\Windows\\System32')

  const posixMerged = mergeSpawnEnv({ Path: '/old', KEEP: '1' }, { PATH: '/new' }, 'linux')
  expect(posixMerged).toEqual({ Path: '/old', KEEP: '1', PATH: '/new' })
})

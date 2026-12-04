import { expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileStamp, sameStamp, watchWorkspaceConflicts, WORKSPACE_FILE, type ExternalWrite, type FileStamp } from '../src/host/workspace-conflict.ts'

const stamp = (n: number): FileStamp => ({ mtimeMs: 1_000 * n, size: 100 + n, ino: n })

/** A watch over a scripted file identity, a manual clock and timers, and captured listeners. */
function harness(initial: FileStamp | undefined) {
  let current = initial
  let clock = 0
  let timers: { callback: () => void; ms: number }[] = []
  let changed: ((name: string | null) => void) | undefined
  let ownWrite: (() => void) | undefined
  const reports: ExternalWrite[] = []
  const warnings: string[] = []
  const unsubscribe = vi.fn()
  const watch = watchWorkspaceConflicts({
    directory: '/home/storages', settleMs: 3000,
    onOwnWrite: listener => { ownWrite = listener; return unsubscribe },
    report: write => { reports.push(write) },
    warn: message => { warnings.push(message) },
    stampOf: async path => { expect(path.endsWith(WORKSPACE_FILE)).toBe(true); return current },
    watchDirectory: (_directory, listener) => { changed = listener; return { close: vi.fn() } },
    setTimer: (callback, ms) => { const timer = { callback, ms }; timers.push(timer); return timer },
    clearTimer: timer => { timers = timers.filter(entry => entry !== timer) },
    setRepeat: () => 'poll', clearRepeat: () => {},
    now: () => clock,
  })
  return {
    watch, reports, warnings, unsubscribe,
    /** Another process, or this one, publishes a new version of the file. */
    publish(next: FileStamp | undefined) { current = next },
    /** The file system reports a change in the directory. */
    async change(name: string | null = WORKSPACE_FILE) { changed?.(name); await watch.settled() },
    /** The storage domain announces one of this process's writes. */
    async own() { ownWrite?.(); await watch.settled() },
    /** Let time pass and fire what waited on it. */
    async advance(ms: number) {
      clock += ms
      const due = timers.filter(timer => timer.ms <= ms)
      timers = timers.filter(timer => timer.ms > ms).map(timer => ({ ...timer, ms: timer.ms - ms }))
      for (const timer of due) timer.callback()
      await watch.settled()
    },
  }
}

it('compares published versions by modification time, size and file identity', () => {
  expect(sameStamp(stamp(1), stamp(1))).toBe(true)
  expect(sameStamp(stamp(1), { ...stamp(1), ino: 9 })).toBe(false)
  expect(sameStamp(undefined, undefined)).toBe(true)
  expect(sameStamp(stamp(1), undefined)).toBe(false)
})

it('reads only attributes, and reports a missing file as missing', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-conflict-'))
  try {
    const file = join(directory, WORKSPACE_FILE)
    expect(await fileStamp(file)).toBeUndefined()
    writeFileSync(file, '{}')
    const first = await fileStamp(file)
    expect(first?.size).toBe(2)
    expect(sameStamp(first, await fileStamp(file))).toBe(true)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

it('accepts every version this process announces as its own write', async () => {
  const io = harness(stamp(1))
  await io.watch.settled()
  // The file system often reports the rename before the domain announces the durable write.
  io.publish(stamp(2))
  await io.change()
  await io.own()
  await io.advance(3000)
  io.publish(stamp(3))
  await io.own()
  await io.change()
  await io.advance(3000)
  expect(io.reports).toEqual([])
})

it('reports a version no write of this process explains, once it stands past the settle delay', async () => {
  const io = harness(stamp(1))
  await io.watch.settled()
  // The other Host republishes its older registry.
  io.publish(stamp(2))
  await io.change()
  await io.change()
  // Duplicate change events inside the delay are not a second look.
  await io.advance(1000)
  expect(io.reports).toEqual([])
  await io.advance(2000)
  expect(io.reports).toEqual([{ stamp: stamp(2), previous: stamp(1) }])
  // The same version is not reported again; the next foreign one is.
  await io.change()
  await io.advance(3000)
  expect(io.reports).toHaveLength(1)
  io.publish(stamp(3))
  await io.change()
  await io.advance(3000)
  expect(io.reports).toEqual([{ stamp: stamp(2), previous: stamp(1) }, { stamp: stamp(3), previous: stamp(2) }])
})

it('restarts the delay when the file changes again before it settles', async () => {
  const io = harness(stamp(1))
  await io.watch.settled()
  io.publish(stamp(2))
  await io.change()
  await io.advance(2000)
  io.publish(stamp(3))
  await io.change()
  await io.advance(2000)
  expect(io.reports).toEqual([])
  await io.advance(1000)
  expect(io.reports).toEqual([{ stamp: stamp(3), previous: stamp(1) }])
})

it('also notices a registry another process creates or removes', async () => {
  const io = harness(undefined)
  await io.watch.settled()
  io.publish(stamp(1))
  await io.change()
  await io.advance(3000)
  expect(io.reports).toEqual([{ stamp: stamp(1), previous: undefined }])
})

it('ignores the directory\'s other files', async () => {
  const io = harness(stamp(1))
  await io.watch.settled()
  io.publish(stamp(2))
  await io.change('schedule.json')
  await io.advance(3000)
  expect(io.reports).toEqual([])
})

it('skips a failing attribute read without reporting', async () => {
  const warnings: string[] = []
  const report = vi.fn()
  const watch = watchWorkspaceConflicts({
    directory: '/home/storages', onOwnWrite: () => () => {}, report, warn: message => { warnings.push(message) },
    stampOf: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) },
    watchDirectory: () => ({ close: vi.fn() }), setRepeat: () => 'poll', clearRepeat: () => {},
  })
  await watch.settled()
  expect(report).not.toHaveBeenCalled()
  expect(warnings.some(message => message.includes('denied'))).toBe(true)
})

it('stops watching and leaves the write announcements', async () => {
  const io = harness(stamp(1))
  await io.watch.settled()
  io.watch.stop()
  expect(io.unsubscribe).toHaveBeenCalledOnce()
  io.publish(stamp(2))
  await io.change()
  await io.advance(3000)
  expect(io.reports).toEqual([])
})

/**
 * Notice another process writing this data directory's workspace registry.
 *
 * The official registry reads `storages/workspace.json` once, keeps it in memory, and republishes the whole file on
 * every change, last writer wins (dsh-storage-json). Two Hosts on one data directory — DSH Desktop Beta and a `dsh web`
 * started from a terminal, say — therefore erase each other's new workspaces, Session memberships, pins and archives
 * without an error (#1636): a Session a fork placed in its workspace lands under "Ungrouped" at the next restart.
 *
 * This Host cannot stop the other writer, but it can tell. The storage domain announces each of this process's
 * registry writes once it is durable (`domain/changed`); after each, the file's identity is noted. When the file later
 * carries an identity no write of this process explains, and keeps it past a settle delay, another process wrote it.
 *
 * Only file attributes are read, never the contents. Windows refuses to rename a file over a target any process holds
 * open (MoveFileEx, EPERM), and the official backend publishes by exactly that rename: reading the registry, or even
 * linking it (real-time protection then scans the new name), could fail this Host's own writes. An attribute query
 * holds no data handle and triggers no scan.
 */
import { stat } from 'node:fs/promises'
import { watch, type FSWatcher } from 'node:fs'
import { basename, join } from 'node:path'

/** What identifies one published version of the file: each publish renames a new file over the old one. */
export interface FileStamp {
  readonly mtimeMs: number
  readonly size: number
  readonly ino: number
}

/** Whether two observations saw the same published file; both missing counts as the same. */
export function sameStamp(left: FileStamp | undefined, right: FileStamp | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  return left.mtimeMs === right.mtimeMs && left.size === right.size && left.ino === right.ino
}

/** The storage domain that owns `workspace.json`. */
export const WORKSPACE_DOMAIN = 'workspace'
export const WORKSPACE_FILE = 'workspace.json'

/** A write to the registry file that no write of this process explains. */
export interface ExternalWrite {
  /** The file as the other process left it. */
  readonly stamp: FileStamp | undefined
  /** The file as this process last wrote or first saw it. */
  readonly previous: FileStamp | undefined
}

/** What the watch needs from its environment; tests pass doubles. */
export interface WorkspaceConflictWatchOptions {
  /** The data directory's `storages` folder. */
  readonly directory: string
  /** Subscribe to this process's durable registry writes; returns the unsubscribe. */
  readonly onOwnWrite: (listener: () => void) => () => void
  /** Called once for each version of the file another process published. */
  readonly report: (write: ExternalWrite) => void
  /** A problem the check skipped; never a conflict. */
  readonly warn?: (message: string) => void
  /** How long an unexplained version must stand: this process's own write announcement may still be on its way. */
  readonly settleMs?: number
  /** Fallback check interval for file systems whose change events are unreliable (network drives). */
  readonly pollMs?: number
  /** The file's identity, or undefined when it does not exist. */
  readonly stampOf?: (path: string) => Promise<FileStamp | undefined>
  readonly watchDirectory?: (directory: string, listener: (name: string | null) => void) => Pick<FSWatcher, 'close'> | undefined
  readonly setTimer?: (callback: () => void, ms: number) => unknown
  readonly clearTimer?: (timer: unknown) => void
  readonly setRepeat?: (callback: () => void, ms: number) => unknown
  readonly clearRepeat?: (timer: unknown) => void
  readonly now?: () => number
}

/**
 * Read a file's identity from its attributes alone.
 * @param path - The file.
 * @returns its stamp, or undefined when it does not exist.
 */
export async function fileStamp(path: string): Promise<FileStamp | undefined> {
  try {
    const info = await stat(path, { bigint: false })
    return { mtimeMs: info.mtimeMs, size: info.size, ino: info.ino }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Watch the registry file for versions this process did not publish.
 * @param options - The file, this process's write announcements, and where an external write goes.
 * @returns stop, plus `check` for an immediate pass and `settled` to await queued work (tests use both).
 */
export function watchWorkspaceConflicts(options: WorkspaceConflictWatchOptions): { stop(): void; check(): Promise<void>; settled(): Promise<void> } {
  const path = join(options.directory, WORKSPACE_FILE)
  const settleMs = options.settleMs ?? 3000
  const stampOf = options.stampOf ?? fileStamp
  const setTimer = options.setTimer ?? ((callback, ms) => { const timer = setTimeout(callback, ms); timer.unref(); return timer })
  const clearTimer = options.clearTimer ?? (timer => { clearTimeout(timer as NodeJS.Timeout) })
  const setRepeat = options.setRepeat ?? ((callback, ms) => { const timer = setInterval(callback, ms); timer.unref(); return timer })
  const clearRepeat = options.clearRepeat ?? (timer => { clearInterval(timer as NodeJS.Timeout) })
  const now = options.now ?? Date.now
  /** The version this process last published, or the one it found first; undefined until the first observation. */
  let known: { readonly stamp: FileStamp | undefined } | undefined
  /** An unexplained version, waiting to show it stands. */
  let pending: { readonly stamp: FileStamp | undefined; readonly since: number } | undefined
  let stopped = false
  let settle: unknown
  /** One observation at a time, in arrival order: an own-write note must not overtake a check, nor the reverse. */
  let queue: Promise<void> = Promise.resolve()
  const enqueue = (job: () => Promise<void>): Promise<void> => {
    queue = queue.then(async () => {
      if (stopped) return
      try { await job() } catch (error) { options.warn?.(`workspace registry check failed: ${String(error)}`) }
    })
    return queue
  }
  const schedule = (ms: number): void => {
    if (settle !== undefined) clearTimer(settle)
    settle = setTimer(() => { settle = undefined; void check() }, ms)
  }

  /** This process's write is durable: whatever the file is now, it published it. */
  const noteOwnWrite = (): Promise<void> => enqueue(async () => {
    known = { stamp: await stampOf(path) }
    pending = undefined
  })

  const check = (): Promise<void> => enqueue(async () => {
    const current = await stampOf(path)
    if (known === undefined) { known = { stamp: current }; return }
    if (sameStamp(current, known.stamp)) { pending = undefined; return }
    if (pending === undefined || !sameStamp(pending.stamp, current)) {
      pending = { stamp: current, since: now() }
      schedule(settleMs)
      return
    }
    // A file system reports one write several times; only elapsed time shows no announcement of ours is on its way.
    const waited = now() - pending.since
    if (waited < settleMs) { schedule(settleMs - waited); return }
    const previous = known.stamp
    // From here this version is the comparison point, so only a further foreign write reports again.
    known = { stamp: current }
    pending = undefined
    options.report({ stamp: current, previous })
  })

  let watcher: Pick<FSWatcher, 'close'> | undefined
  let poll: unknown
  let unsubscribe: (() => void) | undefined
  const stop = (): void => {
    if (stopped) return
    stopped = true
    unsubscribe?.()
    watcher?.close()
    if (poll !== undefined) clearRepeat(poll)
    if (settle !== undefined) clearTimer(settle)
  }
  unsubscribe = options.onOwnWrite(() => { void noteOwnWrite() })
  try {
    const watchDirectory = options.watchDirectory ?? ((directory, listener) => {
      const created = watch(directory, { persistent: false }, (_event, name) => { listener(name === null ? null : String(name)) })
      created.on('error', error => { options.warn?.(`workspace registry watch stopped: ${String(error)}`) })
      return created
    })
    // The directory, not the file: each publish renames a new file over it, which a watch on the file would lose.
    watcher = watchDirectory(options.directory, name => { if (name === null || basename(name) === WORKSPACE_FILE) void check() })
  } catch (error) { options.warn?.(`workspace registry watch unavailable: ${String(error)}`) }
  poll = setRepeat(() => { void check() }, options.pollMs ?? 60_000)
  // The first observation is the comparison point: a version another Host left before this one started counts as found.
  void check()
  return { stop, check, settled: () => queue }
}

/** The cleanup map tracks only in-flight work: settled entries drop out (#1772). */
import { describe, expect, it, vi } from 'vitest'
import type { Session } from 'electron'
import { DesktopPlatformView } from '../src/platform-view.ts'

vi.mock('electron', () => ({
  WebContentsView: class {},
  session: { fromPartition: () => { throw new Error('this spec never opens a view') } },
  shell: { openExternal: async () => {} },
}))

interface Deferred { promise: Promise<void>; resolve: () => void }

function deferred(): Deferred {
  let resolve!: () => void
  const promise = new Promise<void>(resolvePromise => { resolve = resolvePromise })
  return { promise, resolve: () => resolve() }
}

function stubSession(failures: Partial<Record<'clearStorageData' | 'clearCache' | 'clearAuthCache', () => Promise<void>>> = {}): Session {
  return {
    closeAllConnections: async () => {},
    clearStorageData: failures.clearStorageData ?? (async () => {}),
    clearCache: failures.clearCache ?? (async () => {}),
    clearAuthCache: failures.clearAuthCache ?? (async () => {}),
    isPersistent: () => false,
    flushStorageData: () => {},
  } as unknown as Session
}

/** cleanStorage is private; the spec exercises it directly through a typed view hole. */
function clean(instance: DesktopPlatformView): (session: Session, destroyed?: Promise<void>) => Promise<{ error: unknown } | null> {
  return (instance as unknown as { cleanStorage: (session: Session, destroyed?: Promise<void>) => Promise<{ error: unknown } | null> }).cleanStorage.bind(instance)
}

function view(): DesktopPlatformView {
  return new DesktopPlatformView('/preload', () => 'zh_CN', null, '2.0.0')
}

function tracked(viewInstance: DesktopPlatformView): Map<Session, Promise<unknown>> {
  return (viewInstance as unknown as { storageCleanup: Map<Session, Promise<unknown>> }).storageCleanup
}

describe('Platform view cleanup tracking', () => {
  it('drops the tracked entry once the cleanup settles', async () => {
    const instance = view()
    await clean(instance)(stubSession())

    await instance.closeAndWait()

    expect(tracked(instance).size).toBe(0)
    await instance.dispose()
  })

  it('keeps closeAndWait waiting until a pending cleanup settles', async () => {
    const instance = view()
    const gate = deferred()
    const session = stubSession({ clearStorageData: () => gate.promise })
    const cleanup = clean(instance)(session)

    const waited = instance.closeAndWait()
    let settled = false
    void waited.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)

    gate.resolve()
    await waited
    expect(await cleanup).toBeNull()
    expect(tracked(instance).size).toBe(0)
  })

  it('keeps the superseded cleanup result reachable and drops both entries', async () => {
    const instance = view()
    const session = stubSession()
    const first = clean(instance)(session)
    const second = clean(instance)(session)

    expect(await first).toBeNull()
    expect(await second).toBeNull()
    expect(tracked(instance).size).toBe(0)
    await instance.dispose()
  })

  it('reports the failure through the settled cleanup result and retains the entry', async () => {
    const instance = view()
    const result = await clean(instance)(stubSession({ clearAuthCache: async () => { throw new Error('cache refused') } }))

    expect(result).not.toBeNull()
    expect((result as { error: unknown }).error).toBeInstanceOf(AggregateError)
    // Settled failures stay tracked so the next closeAndWait surfaces them.
    expect(tracked(instance).size).toBe(1)
    await expect(instance.closeAndWait()).rejects.toThrow('Platform storage cleanup failed')
    // dispose() awaits closeAndWait, so the retained failure surfaces there too.
    await expect(instance.dispose()).rejects.toThrow('Platform storage cleanup failed')
  })

  it('rejects closeAndWait while a failing cleanup is still in flight', async () => {
    const instance = view()
    let fail!: () => void
    const boom = new Promise<void>((_, reject) => { fail = () => reject(new Error('cache refused')) })
    const session = stubSession({ clearAuthCache: () => boom })
    const cleanup = clean(instance)(session)

    const waited = instance.closeAndWait()
    let rejection: unknown
    void waited.catch((error: unknown) => { rejection = error })
    await Promise.resolve()
    expect(rejection).toBeUndefined()

    fail()
    await expect(waited).rejects.toThrow('Platform storage cleanup failed')
    expect(await cleanup).not.toBeNull()
    expect(tracked(instance).size).toBe(1)
  })

  it('drops a retained failure once a later cleanup of the same session succeeds', async () => {
    const instance = view()
    let refuse = true
    const session = stubSession({ clearAuthCache: async () => { if (refuse) throw new Error('cache refused') } })

    await clean(instance)(session)
    expect(tracked(instance).size).toBe(1)

    refuse = false
    await clean(instance)(session)
    expect(tracked(instance).size).toBe(0)
    await instance.dispose()
  })
})

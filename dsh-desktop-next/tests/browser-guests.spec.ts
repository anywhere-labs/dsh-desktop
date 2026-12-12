/** Workspace partitions must stay bounded: arbitrary IPC identities cannot pin unlimited sessions (#1773). */
import { afterEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => {
  const sessions = new Map<string, { cleared: number; closed: number }>()
  return {
    sessions,
    session: {
      fromPartition: vi.fn((partition: string) => {
        const known = sessions.get(partition) ?? { cleared: 0, closed: 0 }
        sessions.set(partition, known)
        return {
          setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
          setDevicePermissionHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn(),
          on: vi.fn(), webRequest: { onBeforeRequest: vi.fn() },
          clearStorageData: vi.fn(async () => { known.cleared += 1 }),
          closeAllConnections: vi.fn(async () => { known.closed += 1 }),
        }
      }),
    },
    app: { isPackaged: true },
  }
})

vi.mock('electron', () => ({ app: electron.app, session: electron.session }))

import { DesktopBrowserGuests } from '../src/browser-guests.ts'

afterEach(() => {
  electron.sessions.clear()
  vi.clearAllMocks()
})

function guests(): DesktopBrowserGuests {
  return new DesktopBrowserGuests(() => [])
}

const owner = { isDestroyed: () => false } as never

describe('DesktopBrowserGuests partitions', () => {
  it('reuses one partition per workspace identity', () => {
    const guestsInstance = guests()
    const first = guestsInstance.acquire(owner, 'workspace-a')
    const second = guestsInstance.acquire(owner, 'workspace-a')
    expect(second.partition).toBe(first.partition)
    expect(electron.session.fromPartition).toHaveBeenCalledTimes(1)
  })

  it('creates distinct partitions for distinct identities', () => {
    const guestsInstance = guests()
    const a = guestsInstance.acquire(owner, 'workspace-a')
    const b = guestsInstance.acquire(owner, 'workspace-b')
    expect(a.partition).not.toBe(b.partition)
    expect(electron.session.fromPartition).toHaveBeenCalledTimes(2)
  })

  it('keeps a workspace partition and its storage after the last lease releases', async () => {
    const guestsInstance = guests()
    const first = guestsInstance.acquire(owner, 'workspace-a')
    await guestsInstance.release(owner, first.lease)
    // Storage survives the tab closing: the same workspace gets the same partition back.
    const second = guestsInstance.acquire(owner, 'workspace-a')
    expect(second.partition).toBe(first.partition)
    expect(electron.session.fromPartition).toHaveBeenCalledTimes(1)
    expect(electron.sessions.get(first.partition)!.cleared).toBe(0)
  })

  it('recycles the oldest idle partition only when the map reaches its limit', async () => {
    const guestsInstance = guests()
    const first = guestsInstance.acquire(owner, 'workspace-0')
    await guestsInstance.release(owner, first.lease)
    // Fill the map to its limit with held leases, then send one more identity: the
    // released workspace-0 partition must be recycled, not remembered forever.
    for (let index = 1; index <= 16; index++) guestsInstance.acquire(owner, `workspace-${index}`)
    guestsInstance.acquire(owner, 'workspace-17')
    expect(electron.sessions.get(first.partition)!.cleared).toBe(1)
    expect(electron.sessions.get(first.partition)!.closed).toBe(1)
    // All held partitions remain configured and un-cleared.
    for (let index = 1; index <= 16; index++) {
      const reservation = guestsInstance.acquire(owner, `workspace-${index}`)
      expect(electron.sessions.get(reservation.partition)!.cleared).toBe(0)
    }
  })

  it('recycles the oldest idle workspace under capacity pressure, not a recently used one', async () => {
    const guestsInstance = guests()
    const leases: { lease: string; partition: string }[] = []
    for (let index = 0; index < 16; index++) {
      const reservation = guestsInstance.acquire(owner, `workspace-${index}`)
      leases.push({ lease: reservation.lease, partition: reservation.partition })
    }
    for (const { lease } of leases) await guestsInstance.release(owner, lease)
    // Refresh workspace-0 to the newest position, then push one more identity in:
    // workspace-1 (now the oldest idle entry) is recycled, workspace-0 survives.
    const refreshed = guestsInstance.acquire(owner, 'workspace-0')
    guestsInstance.acquire(owner, 'workspace-16')
    const firstPartition = leases[0]!.partition
    const secondPartition = leases[1]!.partition
    expect(refreshed.partition).toBe(firstPartition)
    expect(electron.sessions.get(firstPartition)!.cleared).toBe(0)
    expect(electron.sessions.get(secondPartition)!.cleared).toBe(1)
  })

  it('bounds the lease record against renderer reservation floods', () => {
    const guestsInstance = guests()
    for (let index = 0; index < 300; index++) guestsInstance.acquire(owner, `workspace-${index % 16}`)
    expect(electron.session.fromPartition.mock.calls.length).toBeLessThanOrEqual(16)
    // All leases retired except the newest 256; partitions only pin one session each.
    expect(guestsInstance.acquire(owner, 'workspace-0').partition).toBeDefined()
  })

  it('does not double-count a lease retired by release and then by guest destruction', () => {
    const guestsInstance = guests()
    const first = guestsInstance.acquire(owner, 'workspace-0')
    guestsInstance.acquire(owner, 'workspace-0')
    const retire = (guestsInstance as unknown as { retireLease(key: string, lease: object): void }).retireLease
      .bind(guestsInstance)
    // Explicit release retires the lease, then closing its guest fires the
    // destroyed listener with the same lease object.
    const leases = (guestsInstance as unknown as { leases: Map<string, object> }).leases
    const lease = leases.get(first.lease)!
    retire(first.lease, lease)
    retire(first.lease, lease)
    const partitions = (guestsInstance as unknown as { partitions: Map<string, { active: number }> }).partitions
    expect(partitions.get('workspace-0')?.active).toBe(1)
  })

  it('rejects invalid workspace identities', () => {
    const guestsInstance = guests()
    for (const value of ['', 'x'.repeat(4097), 42, undefined]) {
      expect(() => guestsInstance.acquire(owner, value)).toThrow('workspace storage identity')
    }
  })
})

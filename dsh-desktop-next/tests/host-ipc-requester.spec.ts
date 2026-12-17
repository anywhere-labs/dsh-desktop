/** Host → Main IPC request/reply: monotonic ids, timeouts, disconnect cleanup. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HostIpcRequester } from '../src/host/ipc-requester.ts'

function fixture(connected = true) {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>()
  const connection = {
    connected,
    send: vi.fn((_message: unknown, callback: (error?: Error) => void) => { callback() }),
    on: vi.fn((name: string, listener: (...args: unknown[]) => void) => {
      listeners.set(name, [...(listeners.get(name) ?? []), listener])
    }),
    off: vi.fn((name: string, listener: (...args: unknown[]) => void) => {
      listeners.set(name, (listeners.get(name) ?? []).filter(item => item !== listener))
    }),
  }
  const requester = new HostIpcRequester(connection as unknown as ConstructorParameters<typeof HostIpcRequester>[0], {
    replyType: 'reply', unavailableMessage: 'unavailable', disconnectedMessage: 'disconnected', timeoutMessage: 'timed out',
  })
  const deliver = (message: unknown) => { for (const listener of listeners.get('message') ?? []) listener(message) }
  const disconnect = () => { for (const listener of listeners.get('disconnect') ?? []) listener() }
  return { requester, connection, deliver, disconnect }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('HostIpcRequester', () => {
  it('matches replies by requestId and monotonically numbered requests', async () => {
    const { requester, connection, deliver } = fixture()
    const first = requester.request({ action: 'a' }, 1000)
    const second = requester.request({ action: 'b' }, 1000)
    expect(connection.send.mock.calls[0]![0]).toMatchObject({ action: 'a', requestId: 1 })
    expect(connection.send.mock.calls[1]![0]).toMatchObject({ action: 'b', requestId: 2 })
    deliver({ type: 'reply', requestId: 2, ok: 'second' })
    deliver({ type: 'other', requestId: 1 })
    deliver({ type: 'reply', requestId: '1' })
    await expect(second).resolves.toMatchObject({ ok: 'second' })
    deliver({ type: 'reply', requestId: 1, ok: 'first' })
    await expect(first).resolves.toMatchObject({ ok: 'first' })
  })

  it('rejects and cleans up on timeout', async () => {
    const { requester, deliver } = fixture()
    const pending = requester.request({}, 500)
    vi.advanceTimersByTime(500)
    await expect(pending).rejects.toThrow('timed out')
    deliver({ type: 'reply', requestId: 1 })
    expect(requester.request({}, 500)).toBeInstanceOf(Promise)
  })

  it('rejects immediately when the channel is unavailable', async () => {
    const offline = fixture(false)
    await expect(offline.requester.request({}, 100)).rejects.toThrow('unavailable')
    expect(offline.connection.send).not.toHaveBeenCalled()
    const noSend = fixture()
    delete (noSend.connection as { send?: unknown }).send
    await expect(noSend.requester.request({}, 100)).rejects.toThrow('unavailable')
  })

  it('propagates send callback errors', async () => {
    const { requester, connection } = fixture()
    connection.send.mockImplementationOnce((_message: unknown, callback: (error?: Error) => void) => { callback(new Error('send failed')) })
    await expect(requester.request({}, 1000)).rejects.toThrow('send failed')
  })

  it('rejects all in-flight requests and unsubscribes on disconnect', async () => {
    const { requester, connection, disconnect, deliver } = fixture()
    const first = requester.request({}, 1000)
    const second = requester.request({}, 1000)
    disconnect()
    await expect(first).rejects.toThrow('disconnected')
    await expect(second).rejects.toThrow('disconnected')
    expect(connection.off).toHaveBeenCalledWith('message', expect.any(Function))
    expect(connection.off).toHaveBeenCalledWith('disconnect', expect.any(Function))
    deliver({ type: 'reply', requestId: 1 })
    await expect(requester.request({}, 10)).rejects.toThrow('unavailable')
  })

  it('ignores malformed messages and late replies', async () => {
    const { requester, deliver } = fixture()
    const pending = requester.request({}, 1000)
    for (const message of [null, undefined, 'reply', {}, { type: 'reply' }, { type: 'reply', requestId: 999 }]) deliver(message)
    vi.advanceTimersByTime(1000)
    await expect(pending).rejects.toThrow('timed out')
  })
})

import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
const state = vi.hoisted(() => ({ fork: vi.fn() }))
vi.mock('electron', () => ({ utilityProcess: { fork: state.fork } }))
vi.mock('../src/host-launch-environment.ts', () => ({ serializeHostEnvironment: () => ({}) }))
vi.mock('../src/process-output-logging.ts', () => ({
  createProcessOutputLogging: () => ({ write: () => {}, end: () => {} }),
}))
vi.mock('../src/host-runtime-bridge.ts', () => ({
  bindNativeRuntime: () => () => {},
  runtimeSnapshot: () => ({}),
}))
import { startIsolatedDesktopHost, type IsolatedHostOptions } from '../src/host-process.ts'

function fixture(guard: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    postMessage: vi.fn((message: { kind: string; id: number; method?: string }) => {
      if (message.kind === 'call') queueMicrotask(() => child.emit('message', { kind: 'result', id: message.id, value: { pid: 123 } }))
    }),
    kill: vi.fn(() => { queueMicrotask(() => child.emit('exit', 0)); return true }),
  })
  state.fork.mockReturnValue(child)
  let host!: { fiber: { dispose(): Promise<void> } }
  const options = {
    host: {},
    runtime: {},
    rendererToken: 'fixture', prepareCertificate: async () => ({ failureCode: 'fixture' }),
    bindHost: (value: never) => { host = value }, requestQuit() {}, onFailure: vi.fn(), guard,
  } as unknown as IsolatedHostOptions & { onFailure: ReturnType<typeof vi.fn> }
  return { child, options, onFailure: (options as { onFailure: ReturnType<typeof vi.fn> }).onFailure, host: () => host }
}

it('holds the app-suspension guard while the Host is live and releases it at teardown', async () => {
  const guard = { start: vi.fn(), stop: vi.fn() }
  const f = fixture(guard)
  await startIsolatedDesktopHost(f.options)
  // A booted Host is live agent work: lock-screen App Nap must not reach it.
  expect(guard.start).toHaveBeenCalledOnce()
  expect(guard.stop).not.toHaveBeenCalled()
  await f.host().fiber.dispose()
  expect(guard.stop).toHaveBeenCalledOnce()
  await Promise.all([f.host().fiber.dispose(), f.host().fiber.dispose()])
  expect(guard.stop).toHaveBeenCalledOnce()
})

it('releases the guard when the Host exits on its own', async () => {
  const guard = { start: vi.fn(), stop: vi.fn() }
  const f = fixture(guard)
  await startIsolatedDesktopHost(f.options)
  f.child.emit('exit', 9)
  expect(guard.stop).toHaveBeenCalledOnce()
  expect(guard.start).toHaveBeenCalledOnce()
})

it('works without a guard, which the older embedded-host mode relies on', async () => {
  const f = fixture({ start: vi.fn(), stop: vi.fn() })
  delete (f.options as Partial<IsolatedHostOptions>).guard
  await startIsolatedDesktopHost(f.options)
  expect(f.onFailure).not.toHaveBeenCalled()
})

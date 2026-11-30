import { afterEach, expect, it, vi } from 'vitest'
import type { Context, Exporter, Message } from '@deepseek-ai/cordis'
import { clientError, formatLogMessage, installClientDiagnostics, LONG_FRAME_WINDOW_MS, MAX_CLIENT_DEVELOPER_REPORTS_PER_SECOND, MAX_CLIENT_REPORTS_PER_SECOND, type DiagnosticLevelSource } from '../src/client/client-diagnostics.ts'
import { MAX_CLIENT_STACK_CHARS, type ClientDiagnostic } from '../src/client-diagnostic.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

function client(buffer: Partial<Message>[] = [], level?: DiagnosticLevelSource) {
  const page = new EventTarget()
  vi.stubGlobal('window', page)
  let crashed: ((key: string, registration: { registrant?: string }, error: unknown, info: { abdicated: boolean }) => void) | undefined
  const exporters = new Set<Exporter>()
  const unsubscribe = vi.fn()
  const ctx = {
    slots: { onEntryError: (listener: typeof crashed) => { crashed = listener; return unsubscribe } },
    logger: { buffer, exporter: (exporter: Exporter) => { exporters.add(exporter); return () => { exporters.delete(exporter) } } },
  } as unknown as Context
  const reports: ClientDiagnostic[] = []
  let time = 0
  const stop = installClientDiagnostics(ctx, report => { reports.push(report) }, () => time, level)
  return { page, reports, exporters, unsubscribe, stop, crash: (...args: Parameters<NonNullable<typeof crashed>>) => crashed!(...args), at: (value: number) => { time = value } }
}

const message = (overrides: Partial<Message>): Message =>
  ({ sn: 1, ts: 0, name: 'loader', type: 'error', level: 0, args: [], ...overrides }) as Message

it('opens the channel, then reports a crashed slot entry with the plugin that registered it', () => {
  const { reports, crash } = client()
  const error = new TypeError('render failed')
  crash('sidebar.footer.action', { registrant: 'dsh-wallpaper-engine' }, error, { abdicated: true })
  crash('factory:panel', {}, 'thrown text', { abdicated: false })
  expect(reports).toEqual([
    { kind: 'ready' },
    { kind: 'slot-crash', slot: 'sidebar.footer.action', plugin: 'dsh-wallpaper-engine', abdicated: true, error: { name: 'TypeError', message: 'render failed', stack: error.stack } },
    { kind: 'slot-crash', slot: 'factory:panel', plugin: null, abdicated: false, error: { name: 'Error', message: 'thrown text', stack: '' } },
  ])
})

it('reports client logger warnings and errors, buffered ones first, with the plugin whose fiber logged them', () => {
  const fiber = { entry: { options: { id: 'x1', name: 'dsh-wallpaper-engine/client' } } }
  const { reports, exporters } = client([
    message({ sn: 3, type: 'error', name: 'loader', args: [new Error('import failed')] }),
    message({ sn: 4, type: 'info', name: 'hmr', args: ['ready'] }),
  ])
  for (const exporter of exporters) exporter.export(message({ sn: 9, type: 'warn', name: 'wallpaper', args: ['frame %s took %dms', 'main', 42, { late: true }], fiber: new WeakRef(fiber) as never }))
  expect(reports.slice(1)).toEqual([
    { kind: 'log', level: 'error', logger: 'loader', entry: null, message: expect.stringContaining('Error: import failed'), sn: 3 },
    { kind: 'log', level: 'warn', logger: 'wallpaper', entry: 'dsh-wallpaper-engine/client', message: 'frame main took 42ms {"late":true}', sn: 9 },
  ])
})

it('reports errors and rejections nothing caught, and stops when disposed', () => {
  const { page, reports, exporters, unsubscribe, stop } = client()
  page.dispatchEvent(Object.assign(new Event('error'), { error: new RangeError('out of range'), message: 'out of range' }))
  page.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: 'plain reason' }))
  expect(reports.slice(1)).toEqual([
    { kind: 'uncaught', rejection: false, error: expect.objectContaining({ name: 'RangeError', message: 'out of range' }) },
    { kind: 'uncaught', rejection: true, error: { name: 'Error', message: 'plain reason', stack: '' } },
  ])
  stop()
  page.dispatchEvent(Object.assign(new Event('error'), { error: new Error('after stop') }))
  expect(reports).toHaveLength(3)
  expect(exporters.size).toBe(0)
  expect(unsubscribe).toHaveBeenCalledOnce()
})

it('sends at most fifty reports a second and then says how many it dropped', () => {
  const { reports, crash, at } = client()
  for (let index = 0; index < MAX_CLIENT_REPORTS_PER_SECOND + 10; index++) crash('slot', {}, new Error(String(index)), { abdicated: false })
  expect(reports).toHaveLength(1 + MAX_CLIENT_REPORTS_PER_SECOND)
  at(1000)
  crash('slot', {}, new Error('next second'), { abdicated: false })
  expect(reports.slice(-2)).toEqual([{ kind: 'dropped', count: 10 }, expect.objectContaining({ kind: 'slot-crash', error: expect.objectContaining({ message: 'next second' }) })])
})

it('bounds what it sends', () => {
  const error = Object.assign(new Error('x'.repeat(20_000)), { stack: 'y'.repeat(40_000) })
  const bounded = clientError(error)
  expect(bounded.message).toHaveLength(8192)
  expect(bounded.stack).toHaveLength(MAX_CLIENT_STACK_CHARS)
  expect(bounded.stack.endsWith('…')).toBe(true)
  expect(formatLogMessage(['100%% done, %s', 'now', 'extra'])).toBe('100% done, now extra')
  expect(formatLogMessage(['missing %s'])).toBe('missing %s')
})

/** A diagnostic level the test switches, as the preload's bridge reports it. */
function levelSource(initial: 'standard' | 'developer') {
  let current = initial
  const listeners = new Set<(level: 'standard' | 'developer') => void>()
  const source: DiagnosticLevelSource = { current: () => current, subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } } }
  return { source, listeners, set: (level: 'standard' | 'developer') => { current = level; for (const listener of listeners) listener(level) } }
}

it('also reports info and debug logs at the developer level, within their own budget', () => {
  const level = levelSource('developer')
  const { reports, exporters, stop, at } = client([message({ sn: 2, type: 'debug', name: 'boot', args: ['buffered'] })], level.source)
  const exporter = [...exporters][0]!
  exporter.export(message({ sn: 5, type: 'info', name: 'chat', args: ['opened'] }))
  expect(reports.slice(1)).toEqual([
    { kind: 'log', level: 'debug', logger: 'boot', entry: null, message: 'buffered', sn: 2 },
    { kind: 'log', level: 'info', logger: 'chat', entry: null, message: 'opened', sn: 5 },
  ])
  for (let sn = 10; sn < 10 + MAX_CLIENT_DEVELOPER_REPORTS_PER_SECOND; sn++) exporter.export(message({ sn, type: 'debug', name: 'chat', args: ['chatter'] }))
  const serialize = vi.fn(() => 'expensive')
  exporter.export(message({ sn: 499, type: 'debug', name: 'chat', args: [{ toJSON: serialize }] }))
  expect(serialize).not.toHaveBeenCalled()
  // Developer chatter does not use up the failures' budget.
  exporter.export(message({ sn: 500, type: 'error', name: 'chat', args: ['failed'] }))
  expect(reports.at(-1)).toMatchObject({ kind: 'log', level: 'error', sn: 500 })
  expect(reports.filter(report => report.kind === 'log' && report.level !== 'error')).toHaveLength(MAX_CLIENT_DEVELOPER_REPORTS_PER_SECOND)
  at(1000)
  exporter.export(message({ sn: 501, type: 'info', name: 'chat', args: ['next second'] }))
  expect(reports.slice(-2)).toEqual([{ kind: 'dropped', count: 3, developer: true }, expect.objectContaining({ kind: 'log', sn: 501 })])
  level.set('standard')
  exporter.export(message({ sn: 600, type: 'info', name: 'chat', args: ['quiet'] }))
  expect(reports.some(report => report.kind === 'log' && report.sn === 600)).toBe(false)
  stop()
  expect(level.listeners.size).toBe(0)
})

it('reports failures only at the standard level, and without a level source', () => {
  for (const source of [levelSource('standard').source, undefined]) {
    const { reports, exporters } = client([message({ sn: 2, type: 'info', name: 'boot', args: ['buffered'] })], source)
    for (const exporter of exporters) exporter.export(message({ sn: 3, type: 'debug', name: 'chat', args: ['hidden'] }))
    expect(reports).toEqual([{ kind: 'ready' }])
  }
})

it('summarizes long animation frames per window, observing them at the developer level only', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const observers: { callback: (list: { getEntries(): unknown[] }) => void; observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = []
  vi.stubGlobal('PerformanceObserver', class {
    static supportedEntryTypes = ['long-animation-frame']
    observe = vi.fn()
    disconnect = vi.fn()
    constructor(readonly callback: (list: { getEntries(): unknown[] }) => void) { observers.push(this) }
  })
  const level = levelSource('standard')
  const { reports, at, stop } = client([], level.source)
  expect(observers).toHaveLength(0)
  level.set('developer')
  expect(observers).toHaveLength(1)
  expect(observers[0]!.observe).toHaveBeenCalledWith({ type: 'long-animation-frame', buffered: false })
  observers[0]!.callback({ getEntries: () => [
    { duration: 120.4, blockingDuration: 70, scripts: [
      { duration: 30, invoker: 'TimerHandler:setTimeout', sourceURL: 'dsh-app://app/a.js', sourceFunctionName: 'tick' },
      { duration: 90.2, invoker: 'DOMWindow.onclick', sourceURL: 'dsh-app://app/plugins/chat.js?v=3#x', sourceFunctionName: 'render' },
    ] },
    { duration: 60, blockingDuration: 10, scripts: [] },
  ] })
  at(LONG_FRAME_WINDOW_MS)
  vi.advanceTimersByTime(LONG_FRAME_WINDOW_MS)
  expect(reports.at(-1)).toEqual({ kind: 'long-frames', windowMs: LONG_FRAME_WINDOW_MS, count: 2, totalMs: 180, maxMs: 120, blockingMs: 80,
    worst: { invoker: 'DOMWindow.onclick', source: 'dsh-app://app/plugins/chat.js', function: 'render', durationMs: 90 } })
  const count = reports.length
  vi.advanceTimersByTime(LONG_FRAME_WINDOW_MS)
  expect(reports).toHaveLength(count)
  level.set('standard')
  expect(observers[0]!.disconnect).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
  level.set('developer')
  stop()
  expect(observers[1]!.disconnect).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

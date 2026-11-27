import { spawn } from 'node:child_process'
import { basename } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { DISPATCH_WINDOW_MS, installDeveloperDiagnostics } from '../src/host/developer-diagnostics.ts'
import type { LogInput } from '../src/log-record.ts'

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.useRealTimers()
})

function environment(ready = true) {
  const ctx = new Context(); contexts.push(ctx)
  const records: LogInput[] = []
  let time = 0
  const developer = installDeveloperDiagnostics(ctx, input => { records.push(input) }, { ready, now: () => time })
  ctx.effect(() => () => developer.dispose())
  // Deliberately partial payloads on the real bus, as host-logging.spec.ts dispatches them.
  const waterfall = ctx.waterfall.bind(ctx) as (...args: any[]) => any
  const emit = ctx.emit.bind(ctx) as (...args: any[]) => any
  return { ctx, records, developer, waterfall, emit, at: (value: number) => { time = value }, of: (source: string) => records.filter(record => record.source === source) }
}

it('counts dispatches by event and writes one summary per window that had any', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const { emit, at, of, developer } = environment()
  emit('test/ping'); emit('test/pong'); emit('test/ping')
  at(DISPATCH_WINDOW_MS)
  vi.advanceTimersByTime(DISPATCH_WINDOW_MS)
  expect(of('host.dispatch')).toEqual([{ source: 'host.dispatch', event: 'dispatch.summary', developer: true,
    message: 'emit test/ping ×2, emit test/pong ×1', fields: { windowMs: DISPATCH_WINDOW_MS, dispatches: 3, events: 2 } }])
  vi.advanceTimersByTime(DISPATCH_WINDOW_MS)
  expect(of('host.dispatch')).toHaveLength(1)
  developer.dispose()
  emit('test/ping')
  vi.advanceTimersByTime(DISPATCH_WINDOW_MS)
  expect(of('host.dispatch')).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('counts until the Host is ready, then records configuration changes and removals one by one', async () => {
  const { ctx, waterfall, emit, at, of, developer } = environment(false)
  const entry = { id: 'plugin-a', fiber: {}, options: { name: 'dsh-plugin-a' } }
  ctx.provide('testService', {})
  await waterfall('loader/patch-context', entry, async () => {})
  // An entry's first initialization passes through the waterfall before it has a fiber.
  await waterfall('loader/patch-context', { ...entry, fiber: undefined }, async () => {})
  emit('loader/partial-dispose', entry, {}, false)
  emit('loader/partial-dispose', entry, {}, true)
  expect(of('host.loader')).toEqual([])
  expect(developer.ready()).toEqual({ dispatches: 4, serviceChanges: 1, configChanges: 1, entriesRemoved: 1 })
  await waterfall('loader/patch-context', entry, async () => { at(180) })
  await waterfall('loader/patch-context', { ...entry, fiber: undefined }, async () => {})
  await expect(waterfall('loader/patch-context', entry, async () => { throw new Error('reload failed') })).rejects.toThrow('reload failed')
  emit('loader/partial-dispose', entry, {}, false)
  emit('loader/partial-dispose', entry, {}, true)
  expect(of('host.loader')).toEqual([
    { source: 'host.loader', event: 'entry.patched', developer: true, level: 'info', fields: { pluginId: 'plugin-a', durationMs: 180, failed: false } },
    { source: 'host.loader', event: 'entry.patched', developer: true, level: 'warn', fields: { pluginId: 'plugin-a', durationMs: 0, failed: true } },
    { source: 'host.loader', event: 'entry.removed', developer: true, fields: { pluginId: 'plugin-a' } },
  ])
})

it('records service changes and HMR activity by name only', async () => {
  const { ctx, emit, of } = environment()
  const provider = ctx.plugin({ name: 'test-provider', apply: (child: Context) => { child.provide('testService', { token: 'private-value' }) } })
  await provider.await()
  await provider.dispose()
  emit('hmr/change', 'file:///Users/someone/plugins/dsh-foo/src/index.ts')
  emit('hmr/reload', new Map([[function plugin() {}, { filename: '/Users/someone/plugins/dsh-foo/lib/index.js', modules: {} }]]))
  expect(of('host.plugins')).toEqual([
    { source: 'host.plugins', event: 'service.changed', developer: true, fields: { name: 'testService', available: true, provider: null } },
    { source: 'host.plugins', event: 'service.changed', developer: true, fields: { name: 'testService', available: false, provider: null } },
  ])
  expect(of('host.hmr')).toEqual([
    { source: 'host.hmr', event: 'change', developer: true, fields: { file: 'index.ts' } },
    { source: 'host.hmr', event: 'reload', developer: true, message: 'index.js', fields: { plugins: 1 } },
  ])
  expect(JSON.stringify(of('host.plugins'))).not.toContain('private-value')
})

it('times each tool call from its permission check to its result without recording arguments', async () => {
  const { waterfall, emit, at, of } = environment()
  const exec = { callId: 'call-1', name: 'bash', arguments: { command: 'echo private-argument' }, agent: { id: 'session-a' } }
  const decision = await waterfall('tools/pre-execute', exec, async () => { at(1200); return { kind: 'allow' } })
  expect(decision).toEqual({ kind: 'allow' })
  at(1500)
  const review = await waterfall('tools/post-execute', exec, { content: [] }, async () => { at(1540); return { kind: 'accept' } })
  expect(review).toEqual({ kind: 'accept' })
  at(1600)
  emit('tools/result', exec, { isError: false, content: [{ type: 'text', text: 'private-output' }] })
  await waterfall('tools/pre-execute', { ...exec, callId: 'call-2' }, async () => ({ kind: 'deny', reason: 'blocked' }))
  emit('tools/result', { ...exec, callId: 'call-2' }, { isError: true, error: { message: 'denied', info: { name: 'Denied', code: 'PERMISSION_DENIED' } }, content: [] })
  // A result whose call was never seen still records what it can.
  emit('tools/result', { ...exec, callId: 'call-3', agent: undefined }, { isError: false, content: [] })
  expect(of('host.tools')).toEqual([
    { source: 'host.tools', event: 'call.result', developer: true, fields: { callId: 'call-1', tool: 'bash', sessionId: 'session-a', decision: 'allow',
      waitMs: 1200, postMs: 40, totalMs: 1600, isError: false, failureCode: null } },
    { source: 'host.tools', event: 'call.result', developer: true, fields: { callId: 'call-2', tool: 'bash', sessionId: 'session-a', decision: 'deny',
      waitMs: 0, postMs: null, totalMs: 0, isError: true, failureCode: 'PERMISSION_DENIED' } },
    { source: 'host.tools', event: 'call.result', developer: true, fields: { callId: 'call-3', tool: 'bash', sessionId: null, decision: null,
      waitMs: null, postMs: null, totalMs: null, isError: false, failureCode: null } },
  ])
  expect(JSON.stringify(of('host.tools'))).not.toMatch(/private-(?:argument|output)/u)
})

it('records subagent and workflow lifecycles without names, labels, titles or narration', () => {
  const { emit, at, of } = environment()
  const run = { runId: 'run-1', provider: 'oar', parentSessionId: 'parent', id: 'child', local: true }
  emit('subagent/start', run)
  at(5000)
  emit('subagent/end', { ...run, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'private-answer' }] })
  const workflow = { id: 'wf-1', meta: { name: 'private-workflow-name' } }
  at(6000)
  emit('workflow/start', workflow)
  emit('workflow/phase', workflow, 'private-phase-title')
  emit('workflow/log', workflow, 'private-narration')
  emit('workflow/agent-start', workflow, { seq: 1, label: 'private-label', phase: 'private-phase-title', childId: 'agent-session' })
  at(7000)
  emit('workflow/agent-end', workflow, { seq: 1, label: 'private-label', childId: 'agent-session', outcome: 'failed' })
  at(9000)
  emit('workflow/end', workflow, { stopReason: 'error', error: 'private-error-text', errorCode: 'AGENT_FAILED', agentsStarted: 1 })
  expect(of('host.subagent')).toEqual([
    { source: 'host.subagent', event: 'start', developer: true, fields: { runId: 'run-1', provider: 'oar', parentSessionId: 'parent', sessionId: 'child', local: true } },
    { source: 'host.subagent', event: 'end', developer: true, fields: { runId: 'run-1', sessionId: 'child', stopReason: 'completed', durationMs: 5000 } },
  ])
  expect(of('host.workflow')).toEqual([
    { source: 'host.workflow', event: 'start', developer: true, fields: { runId: 'wf-1' } },
    { source: 'host.workflow', event: 'phase', developer: true, fields: { runId: 'wf-1' } },
    { source: 'host.workflow', event: 'agent.start', developer: true, fields: { runId: 'wf-1', seq: 1, sessionId: 'agent-session' } },
    { source: 'host.workflow', event: 'agent.end', developer: true, level: 'warn', fields: { runId: 'wf-1', seq: 1, sessionId: 'agent-session', outcome: 'failed', durationMs: 1000 } },
    { source: 'host.workflow', event: 'end', developer: true, level: 'warn', fields: { runId: 'wf-1', stopReason: 'error', errorCode: 'AGENT_FAILED', agentsStarted: 1, durationMs: 3000 } },
  ])
  expect(JSON.stringify([...of('host.subagent'), ...of('host.workflow')])).not.toContain('private-')
})

it('records child processes by executable name, leaves spawn errors to the spawning code and stops when disposed', async () => {
  const { of, developer } = environment()
  const child = spawn(process.execPath, ['-e', 'process.exit(3)', 'private-argument'], { stdio: 'ignore' })
  await new Promise(resolve => child.once('exit', resolve))
  expect(of('host.subprocess')).toEqual([
    { source: 'host.subprocess', event: 'spawn', developer: true, fields: { command: basename(process.execPath), pid: child.pid } },
    { source: 'host.subprocess', event: 'exit', developer: true, fields: { command: basename(process.execPath), pid: child.pid, exitCode: 3, signal: null, durationMs: 0 } },
  ])
  const missing = spawn('/nonexistent/dsh-developer-diagnostics-probe', ['private-argument'])
  // The collector adds no `error` listener: without the spawning code's own, the failure would still be thrown.
  expect(missing.listenerCount('error')).toBe(0)
  await new Promise(resolve => missing.once('error', resolve))
  expect(of('host.subprocess').at(-1)).toEqual({ source: 'host.subprocess', event: 'spawn.failed', developer: true, level: 'warn',
    fields: { command: 'dsh-developer-diagnostics-probe', code: 'ENOENT' } })
  expect(JSON.stringify(of('host.subprocess'))).not.toContain('private-argument')
  developer.dispose()
  const count = of('host.subprocess').length
  const after = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await new Promise(resolve => after.once('exit', resolve))
  expect(of('host.subprocess')).toHaveLength(count)
})

it('bounds distinct dispatch names while retaining total traffic', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const { emit, of } = environment()
  for (let i = 0; i < 2000; i++) emit(`plugin/${i}`)
  vi.advanceTimersByTime(DISPATCH_WINDOW_MS)
  expect(of('host.dispatch')[0]?.fields).toMatchObject({ dispatches: 2000, events: 512, untrackedDispatches: 1488 })
})

import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { DesktopDiagnostics, READABLE_INTERVAL_MS } from '../src/diagnostics.ts'
import { LogHistory, historyFiles } from '../src/log-history.ts'
import { HOST_LOG_PREFIX, sanitize } from '../src/log-record.ts'
import { exportHistory } from '../src/diagnostics-export.ts'
import { DEFAULT_PREFERENCES, type DesktopState } from '../src/desktop-contract.ts'

const homes: string[] = []
const logs: DesktopDiagnostics[] = []
const temporary = () => { const home = mkdtempSync(join(tmpdir(), 'next-logging-')); homes.push(home); return home }
const diagnostics = (home = temporary()) => { const log = new DesktopDiagnostics(home); logs.push(log); return log }
afterEach(() => { for (const log of logs.splice(0)) log.flush(true); vi.useRealTimers(); for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })
const state = { version: 'next-test', platform: 'test', selected: 'desktop', profiles: ['desktop'], phase: 'ready', safeMode: false,
  failure: '', features: { market: false, remoteControl: false }, preferences: { ...DEFAULT_PREFERENCES }, trayAvailable: true,
  browserUrl: null, lan: null } as DesktopState
function records(home: string) { return historyFiles(join(home, 'logs')).flatMap(file => readFileSync(file.file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))) }

it('keeps lifecycle evidence regardless of verbosity while developer events are opt-in', () => {
  const home = temporary(); const log = diagnostics(home)
  log.level = 'error'
  log.record({ source: 'electron', event: 'run.start' })
  log.record({ source: 'host.llm', event: 'request.start', developer: true })
  log.flush()
  expect(records(home).map(record => record.event)).toEqual(['run.start'])
  log.developer = true; log.level = 'info'
  log.record({ source: 'host.llm', event: 'request.start', developer: true })
  log.record({ source: 'host.kernel', event: 'debug', developer: true, level: 'debug' })
  log.level = 'debug'; log.record({ source: 'host.kernel', event: 'debug-enabled', developer: true, level: 'debug' }); log.flush()
  expect(records(home).map(record => record.event)).toEqual(['run.start', 'request.start', 'debug-enabled'])
})

it('persists related operations, complete error causes, process identity and redacted fields', () => {
  const home = temporary(); const log = diagnostics(home)
  log.begin({ version: 'test' })
  const finish = log.operation('desktop', 'host.stop')
  expect(log.pendingOperations()).toHaveLength(1)
  const cause = Object.assign(new Error('Authorization: Bearer private-value'), { code: 'ECONNRESET' })
  finish(new Error('token=private-value', { cause })); finish()
  log.record({ source: 'test', event: 'metadata', fields: { apiKey: 'secret-value', sessionId: 'session-a' } }); log.flush()
  const history = records(home)
  const start = history.find(record => record.event === 'host.stop.start')
  const failure = history.find(record => record.event === 'host.stop.failed')
  expect(failure).toMatchObject({ runId: log.runId, pid: process.pid, operationId: start.operationId, error: { cause: { code: 'ECONNRESET' } } })
  expect(failure.error.stack).toContain('Error:')
  expect(log.pendingOperations()).toEqual([])
  expect(JSON.stringify(history)).not.toContain('private-value')
  expect(JSON.stringify(history)).not.toContain('secret-value')
  expect(history.at(-1).fields.sessionId).toBe('session-a')
})

it('detects an unclean previous launch and does not report a clean launch as a crash', () => {
  const home = temporary(); const first = diagnostics(home)
  first.begin({ version: 'one' }); first.end(false)
  const second = diagnostics(home); second.begin({ version: 'two' })
  expect(records(home).filter(record => record.event === 'run.previous-unclean')).toHaveLength(1)
  second.end(true)
  const third = diagnostics(home); third.begin({ version: 'three' })
  expect(records(home).filter(record => record.event === 'run.previous-unclean')).toHaveLength(1)
})

it('separates streams and hosts, preserves structured severity and finishes partial lines at exit', () => {
  const home = temporary(); const log = diagnostics(home)
  log.hostChunk('Authorization: Bear', 'stderr', 11)
  log.hostChunk('other host\n', 'stdout', 12)
  log.hostChunk('er private-value\n', 'stderr', 11)
  const frame = HOST_LOG_PREFIX + JSON.stringify({ source: 'host.kernel.loader', event: 'log', level: 'warn', message: 'a plain warning', fields: { pluginId: 'example' } }) + '\n'
  log.hostChunk(frame.slice(0, 15), 'stdout', 11); log.hostChunk(frame.slice(15), 'stdout', 11)
  log.hostChunk('last line', 'stderr', 11); log.hostClosed(11)
  const history = records(home)
  expect(history.find(record => record.source === 'host.kernel.loader')).toMatchObject({ pid: 11, level: 'warn', fields: { pluginId: 'example' } })
  expect(history.some(record => record.message === 'last line')).toBe(true)
  expect(JSON.stringify(history)).not.toContain('private-value')
  expect(history.find(record => record.pid === 12).message).toBe('other host')
})

it('discards an entire oversized line, including its trailing secret, then recovers at newline', () => {
  const log = diagnostics()
  log.hostChunk('x'.repeat(150_000), 'stdout', 12)
  log.hostChunk('private-value\nnormal line\n', 'stdout', 12)
  expect(log.snapshot()).not.toContain('private-value')
  expect(log.snapshot()).toContain('normal line')
  expect(log.snapshot().length).toBeLessThanOrEqual(128 * 1024)
})

it('flushes fatal evidence immediately and retains errors without a developer setting', () => {
  const home = temporary(); const log = diagnostics(home)
  log.record({ source: 'electron', event: 'shutdown.timeout', level: 'error', fields: { pending: 'host.stop' } })
  expect(records(home).at(-1)).toMatchObject({ event: 'shutdown.timeout' })
})

it('rotates complete UTF-8 JSONL records, caps owned files and retains unrelated files', () => {
  const directory = join(temporary(), 'logs')
  const sink = new LogHistory(directory, { maxFileBytes: 1024, maxDirectoryBytes: 2048, retentionDays: 7 })
  writeFileSync(join(directory, 'unrelated.txt'), 'preserve')
  sink.append(Array.from({ length: 12 }, (_, index) => JSON.stringify({ index, text: '汉'.repeat(150) })))
  const files = historyFiles(directory)
  expect(files.length).toBeGreaterThan(1)
  expect(files.every(file => file.bytes <= 1024)).toBe(true)
  expect(files.reduce((sum, file) => sum + file.bytes, 0)).toBeLessThanOrEqual(2048)
  for (const file of files) expect(readFileSync(file.file, 'utf8').trim().split('\n').every(line => typeof JSON.parse(line).text === 'string')).toBe(true)
  expect(readFileSync(join(directory, 'unrelated.txt'), 'utf8')).toBe('preserve')
  if (process.platform !== 'win32') expect(lstatSync(files[0]!.file).mode & 0o777).toBe(0o600)
})

it('prunes the oldest history when another flush crosses the directory cap without rotating', () => {
  vi.useFakeTimers()
  const directory = join(temporary(), 'logs')
  const sink = new LogHistory(directory, { maxFileBytes: 1024, maxDirectoryBytes: 1536, retentionDays: 7 })
  sink.append([JSON.stringify('汉'.repeat(255)), JSON.stringify('汉'.repeat(253))])
  expect(historyFiles(directory).map(file => file.bytes)).toEqual([768, 762])

  sink.append(['"汉"'])
  const full = historyFiles(directory)
  expect(full.map(file => file.bytes)).toEqual([768, 768])

  sink.append(['{}'])
  expect(historyFiles(directory)).toMatchObject([{ name: full[1]!.name, bytes: 771 }])
})

it('cleans old owned history and prevents a torn record from corrupting the next line', () => {
  const directory = join(temporary(), 'logs'); const sink = new LogHistory(directory)
  const old = join(directory, 'desktop-next-2020-01-01.0.jsonl')
  writeFileSync(old, '{}\n'); utimesSync(old, new Date(0), new Date(0))
  sink.append(['{"first":true}'])
  expect(historyFiles(directory).some(file => file.file === old)).toBe(false)
  const file = historyFiles(directory)[0]!.file
  writeFileSync(file, '{"torn":')
  sink.append(['{"second":true}'])
  const summary = JSON.stringify({ format: 'test' })
  expect(JSON.parse(exportHistory(directory, summary)).history.records).toEqual([{ second: true }])
})

it('exports bounded historical records with a second redaction pass and explicit omissions', () => {
  const home = temporary(); const log = diagnostics(home)
  const directory = join(home, 'logs')
  const sink = new LogHistory(directory, { maxFileBytes: 1024, maxDirectoryBytes: 4096, retentionDays: 7 })
  sink.append([JSON.stringify({ text: 'token=private-value', filler: 'z'.repeat(700) }), JSON.stringify({ text: 'newer', filler: 'z'.repeat(700) })])
  const exported = exportHistory(directory, log.export(state), 1024)
  const data = JSON.parse(exported)
  expect(data.version).toBe(3)
  expect(data.renderer).toBeNull()
  expect(data.history.omittedFiles).toBe(1)
  expect(data.history.records).toHaveLength(1)
  expect(exported).not.toContain('private-value')
  expect(data.runtime).not.toHaveProperty('home')
})

it('ignores linked history files and refuses a linked logging directory without touching its target', () => {
  const home = temporary(); const outside = temporary(); mkdirSync(join(home, 'logs'))
  writeFileSync(join(outside, 'external.log'), 'preserve')
  if (process.platform === 'win32') return
  symlinkSync(join(outside, 'external.log'), join(home, 'logs', `desktop-next-${new Date().toISOString().slice(0, 10)}.0.jsonl`))
  const log = diagnostics(home); log.record({ source: 'test', event: 'write' }); log.flush()
  expect(readFileSync(join(outside, 'external.log'), 'utf8')).toBe('preserve')
  const linkedHome = temporary(); symlinkSync(outside, join(linkedHome, 'logs'))
  const linkedLog = diagnostics(linkedHome)
  expect(() => linkedLog.record({ source: 'test', event: 'failed-write', level: 'error' })).not.toThrow()
  expect(JSON.parse(linkedLog.export(state)).logging.storageError).toContain('directory')
})

it('safely renders cyclic and hostile diagnostic values', () => {
  const cycle: Record<string, unknown> = {}; cycle.self = cycle
  expect(() => JSON.stringify(sanitize(cycle))).not.toThrow()
  const hostile = { get message() { throw new Error('accessor') } }
  expect(sanitize(hostile)).toBe('[unrenderable diagnostic]')
})

it('rewrites the readable log only when its text changed and keeps history-only records out of it', () => {
  const home = temporary(); const log = diagnostics(home)
  const readable = join(home, 'logs', 'desktop-next.log')
  log.developer = true
  log.record({ source: 'desktop', event: 'visible' }); log.flush()
  // atomicText replaces the file, so an unchanged inode means no rewrite.
  const written = lstatSync(readable).ino
  log.record({ source: 'desktop.memory', event: 'memory.sample', developer: true, historyOnly: true, data: { freeMB: 1 } }); log.flush()
  log.flush()
  expect(lstatSync(readable).ino).toBe(written)
  expect(records(home).map(record => record.event)).toEqual(['visible', 'memory.sample'])
  expect(records(home).at(-1)).not.toHaveProperty('historyOnly')
  expect(readFileSync(readable, 'utf8')).not.toContain('memory.sample')
  // An unfinished process line is part of the readable snapshot, so it does count as a change once the copy is due.
  log.hostChunk('partial output without newline', 'stdout', 7); log.flush()
  expect(lstatSync(readable).ino).toBe(written)
  log.flush(true)
  expect(lstatSync(readable).ino).not.toBe(written)
  expect(readFileSync(readable, 'utf8')).toContain('partial output without newline')
  const framed = `${HOST_LOG_PREFIX}${JSON.stringify({ source: 'host', event: 'hidden', historyOnly: true })}\n`
  log.hostChunk(framed, 'stdout', 8); log.flush()
  expect(records(home).some(record => record.event === 'hidden')).toBe(false)
})

it('writes history at once but rewrites the readable copy at most every five seconds unless the log is opened', () => {
  vi.useFakeTimers()
  const home = temporary(); const log = diagnostics(home)
  const readable = join(home, 'logs', 'desktop-next.log')
  log.record({ source: 'desktop', event: 'first' }); log.flush()
  expect(readFileSync(readable, 'utf8')).toContain('first')
  log.record({ source: 'desktop', event: 'second' }); log.flush()
  expect(records(home).map(record => record.event)).toEqual(['first', 'second'])
  expect(readFileSync(readable, 'utf8')).not.toContain('second')
  vi.advanceTimersByTime(READABLE_INTERVAL_MS)
  expect(readFileSync(readable, 'utf8')).toContain('second')
  log.record({ source: 'desktop', event: 'third' }); log.flush(true)
  expect(readFileSync(readable, 'utf8')).toContain('third')
})

it('folds repeated plugin output, counts output beyond the source budget and never limits lifecycle records', () => {
  vi.useFakeTimers()
  const home = temporary(); const log = diagnostics(home)
  for (let index = 0; index < 300; index++) log.hostChunk(`[liveshare] share offline attempt=${index} reason=connect ECONNREFUSED\n`, 'stderr', 21)
  for (let index = 0; index < 400; index++) log.hostChunk(`${HOST_LOG_PREFIX}${JSON.stringify({ source: 'host.kernel.noisy', event: 'log', level: 'warn', message: `distinct ${'x'.repeat(index)}` })}\n`, 'stdout', 21)
  for (let index = 0; index < 300; index++) log.record({ source: 'desktop', event: 'lifecycle', fields: { index } })
  log.end(true)
  const history = records(home)
  expect(history.filter(record => record.source === 'host.stderr' && record.event === 'output')).toHaveLength(1)
  expect(history.find(record => record.event === 'output.repeated')).toMatchObject({ level: 'info', pid: 21, fields: { repeats: 299 } })
  expect(history.filter(record => record.source === 'host.kernel.noisy' && record.event === 'log')).toHaveLength(200)
  expect(history.find(record => record.event === 'log.dropped')).toMatchObject({ source: 'host.kernel.noisy', level: 'warn', fields: { dropped: 200, errors: 0 } })
  expect(history.filter(record => record.event === 'lifecycle')).toHaveLength(300)
  expect(log.snapshot()).toContain('[host.stderr] output.repeated {"repeats":299')
})

it('writes a folded line\'s count when it falls due even if nothing else is logged', () => {
  vi.useFakeTimers()
  const home = temporary(); const log = diagnostics(home)
  log.hostChunk('[plugin] reconnect failed attempt=1\n', 'stderr', 5)
  log.hostChunk('[plugin] reconnect failed attempt=2\n', 'stderr', 5)
  vi.advanceTimersByTime(1000)
  expect(records(home).map(record => record.event)).toEqual(['output'])
  vi.advanceTimersByTime(60_000)
  expect(records(home).at(-1)).toMatchObject({ source: 'host.stderr', event: 'output.repeated', pid: 5, fields: { repeats: 1 } })
})

it('keeps structured evidence in history only and refuses it from framed process output', () => {
  const home = temporary(); const log = diagnostics(home)
  const data = { samples: [{ freeMB: 12.5, processes: [{ type: 'Tab', pid: 7, workingSetMB: 2048 }] }] }
  log.record({ source: 'desktop.memory', event: 'memory.snapshot', level: 'error', fields: { samples: 1 }, data })
  log.hostChunk(`${HOST_LOG_PREFIX}${JSON.stringify({ source: 'host', event: 'forged', data: { nested: [1, 2] } })}\n`, 'stdout', 99)
  log.flush()
  const history = records(home)
  expect(history.find(record => record.event === 'memory.snapshot').data).toEqual(data)
  expect(history.some(record => record.event === 'forged')).toBe(false)
  expect(history.find(record => record.source === 'host.stdout')).toMatchObject({ event: 'output', pid: 99 })
  expect(log.snapshot()).toContain('[desktop.memory] memory.snapshot {"samples":1}')
  expect(log.snapshot()).not.toContain('workingSetMB')
})

it('describes local minidumps in exports without including or following them', () => {
  const home = temporary(); const log = diagnostics(home)
  const dumps = join(home, 'electron-user-data', 'Crashpad')
  mkdirSync(join(dumps, 'pending'), { recursive: true })
  writeFileSync(join(dumps, 'pending', 'host.dmp'), 'MDMP-private-memory')
  writeFileSync(join(dumps, 'settings.dat'), 'settings')
  const elsewhere = temporary(); writeFileSync(join(elsewhere, 'foreign.dmp'), 'MDMP')
  symlinkSync(elsewhere, join(dumps, 'linked'))
  expect(JSON.parse(log.export(state)).crashDumps).toBeNull()
  log.crashDumps = dumps
  const exported = log.export(state)
  expect(JSON.parse(exported).crashDumps).toEqual({ location: 'electron-user-data/Crashpad', count: 1,
    files: [{ name: 'pending/host.dmp', bytes: 19, modified: expect.any(String) }] })
  expect(exported).not.toContain('private-memory')
})


it('keeps previous-run history out of the current failure context', () => {
  const home = temporary()
  const previous = diagnostics(home)
  previous.append('old unrelated failure'); previous.flush()
  const current = diagnostics(home)
  current.append('current plugin load')
  current.hostChunk('unfinished current output', 'stderr')
  expect(current.snapshot()).toContain('old unrelated failure')
  expect(current.snapshot(true)).not.toContain('old unrelated failure')
  expect(current.snapshot(true)).toContain('current plugin load')
  expect(current.snapshot(true)).toContain('unfinished current output')
})

it('keeps per-plugin developer records in the history only, except a plugin that failed', () => {
  const home = temporary(); const log = diagnostics(home)
  log.developer = true
  log.level = 'debug'
  const frame = (event: string, fields: object) => `${HOST_LOG_PREFIX}${JSON.stringify({ source: 'host.plugins', event, developer: true, fields })}\n`
  log.hostChunk(frame('plugin.state', { pluginId: 'plugin-a', previous: 1, state: 2 }), 'stdout', 7)
  log.hostChunk(frame('plugin.state', { pluginId: 'plugin-b', previous: 1, state: 3 }), 'stdout', 7)
  log.hostChunk(frame('plugin.snapshot', { pluginId: 'plugin-a' }), 'stdout', 7)
  log.hostChunk(frame('service.changed', { name: 'testService' }), 'stdout', 7)
  log.hostChunk(frame('boot.summary', { pluginsLoaded: 2 }), 'stdout', 7)
  log.flush(true)
  expect(records(home).filter(record => record.source === 'host.plugins').map(record => record.event))
    .toEqual(['plugin.state', 'plugin.state', 'plugin.snapshot', 'service.changed', 'boot.summary'])
  const readable = readFileSync(join(home, 'logs', 'desktop-next.log'), 'utf8')
  expect(readable).not.toContain('plugin-a')
  expect(readable).not.toContain('testService')
  expect(readable).toContain('plugin-b')
  expect(readable).toContain('boot.summary')
})

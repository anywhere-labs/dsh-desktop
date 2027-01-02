import { chmod, mkdtemp, rm, symlink } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { NextDesktopRuntime } from '../src/desktop-runtime.ts'
import { DesktopHostControlTimeoutError, DesktopHostExitError, DesktopHostFatalError, DesktopHostProcess, type DesktopHostObserver } from '../src/host-process.ts'
import { DesktopHostUnresponsiveError } from '../src/host-unresponsive.ts'
import { hostCrash } from '../src/host-crash.ts'
import { historyFiles } from '../src/log-history.ts'
import { authenticateWebHost, DesktopHostAuthError } from '../src/web-document.ts'

vi.mock('../src/web-document.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/web-document.ts')>(),
  authenticateWebHost: vi.fn(async () => 'dsh-session=fixture'),
}))

const runtimes: NextDesktopRuntime[] = []
const directories: string[] = []
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(runtime => runtime.close()))
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
  vi.restoreAllMocks()
})

async function fixture(options: Partial<ConstructorParameters<typeof NextDesktopRuntime>[0]> = {}, prepare?: (home: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'next-failure-stage-'))
  directories.push(home)
  await prepare?.(home)
  const onFailure = vi.fn()
  const runtime = new NextDesktopRuntime({
    home, root: home, executable: process.execPath, addresses: () => ['127.0.0.1'],
    certificate: async () => { throw new Error('No LAN certificate in this test') },
    onFailure, onChange() {}, onRestart() {}, onTerminal() {}, onNotification() {},
    memoryProbe: { appMetrics: () => [{ type: 'Browser', pid: 1, cpu: { percentCPUUsage: 0 }, memory: { workingSetSize: 1024 } }] },
    ...options,
  })
  runtimes.push(runtime)
  const history = () => historyFiles(join(home, 'logs')).flatMap(file => readFileSync(file.file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { event: string; level?: string; fields?: Record<string, unknown> }))
  return { runtime, onFailure, history }
}

it('reports a Host that dies after readiness as a running Plugin Host failure, after its memory snapshot is on disk', async () => {
  let host: DesktopHostProcess | undefined
  vi.spyOn(DesktopHostProcess.prototype, 'stop').mockResolvedValue()
  vi.spyOn(DesktopHostProcess.prototype, 'start').mockImplementation(function (this: DesktopHostProcess) {
    host = this
    return Promise.resolve({ url: 'http://127.0.0.1:43120/?token=fixture', injections: [] })
  })
  const { runtime, onFailure, history } = await fixture()
  await runtime.start()
  expect(runtime.backend.state.phase).toBe('ready')
  let snapshotOnDisk = false
  onFailure.mockImplementation(() => { snapshotOnDisk = history().some(record => record.event === 'memory.snapshot') })
  // What the child's close handler does: observe the exit, then report the failure to the backend.
  const internals = host as unknown as { observer: DesktopHostObserver; onFailure(error: Error): void }
  internals.observer.exited!({ code: 3221225477, signal: null, expected: false }, 4242)
  internals.onFailure(new DesktopHostExitError(3221225477, null, 'dsh-plugin-desktop-beta: outbound proxy = none'))
  expect(onFailure).toHaveBeenCalledOnce()
  expect(snapshotOnDisk).toBe(true)
  const state = runtime.state()
  expect(state).toMatchObject({ failureStage: 'host-runtime', failureExit: { code: 3221225477, signal: null, output: 'dsh-plugin-desktop-beta: outbound proxy = none' } })
  expect(state.failure).toContain('exited with 0xC0000005 (3221225477, STATUS_ACCESS_VIOLATION)')
  expect(history().find(record => record.event === 'runtime.failed')?.fields).toEqual({ stage: 'host-runtime' })
  expect(history().find(record => record.event === 'memory.snapshot')?.fields).toMatchObject({ triggers: 'host unexpected 0xC0000005', samples: 1 })
})

it('reports a Host that ends during startup as Plugin Host startup and clears the failure on the next start', async () => {
  vi.spyOn(DesktopHostProcess.prototype, 'stop').mockResolvedValue()
  const start = vi.spyOn(DesktopHostProcess.prototype, 'start').mockRejectedValueOnce(new DesktopHostExitError(3221225477, null, ''))
  const { runtime, onFailure } = await fixture()
  await expect(runtime.start()).rejects.toThrow('0xC0000005')
  await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce())
  expect(runtime.state()).toMatchObject({ failureStage: 'host-boot', failureExit: { code: 3221225477, signal: null, output: '' } })
  start.mockResolvedValueOnce({ url: 'http://127.0.0.1:43120/?token=fixture', injections: [] })
  await runtime.start()
  expect(runtime.state()).not.toHaveProperty('failureStage')
  expect(runtime.state()).not.toHaveProperty('failureExit')
  expect(runtime.state()).not.toHaveProperty('failureReport')
  expect(runtime.state()).not.toHaveProperty('failureContext')
})

it('names preparation and Desktop action failures without inventing a Host exit', async () => {
  const { runtime, onFailure } = await fixture({ prepareEnvironment: async () => { throw new Error('login shell timed out') } })
  await expect(runtime.start()).rejects.toThrow('login shell timed out')
  await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce())
  expect(runtime.state()).toMatchObject({ failureStage: 'shell-environment', failure: 'login shell timed out' })
  expect(runtime.state()).not.toHaveProperty('failureExit')
  const { runtime: actions } = await fixture()
  actions.report(new Error('Profile is unavailable for Desktop Next'), 'desktop-runtime')
  expect(actions.state()).toMatchObject({ failureStage: 'desktop-runtime', failure: 'Profile is unavailable for Desktop Next' })
})

it('keeps the failure that opened recovery and reports a later failed action beside it', async () => {
  const { runtime, onFailure, history } = await fixture({ prepareEnvironment: async () => { throw new Error('login shell timed out', { cause: new Error('initial activation failed; token=abcdef') }) } })
  await expect(runtime.start()).rejects.toThrow('login shell timed out')
  await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce())
  const report = await runtime.failureReportFile()
  expect(report).toMatch(/-shell-environment\.log$/u)
  const context = runtime.state().failureContext!
  expect(context).toContain('initial activation failed; token=****')
  expect(context).not.toContain('abcdef')
  runtime.diagnostics.append('later recovery action')
  runtime.report(new Error('Diagnostics export failed: token=abcdef'), 'desktop-runtime')
  expect(runtime.state()).toMatchObject({ failureStage: 'shell-environment', failure: 'login shell timed out', actionFailure: 'Diagnostics export failed: token=****' })
  runtime.report(new Error('Renderer recovery exhausted'), 'renderer-runtime')
  expect(runtime.state()).toMatchObject({ failureStage: 'shell-environment', failure: 'login shell timed out' })
  expect(onFailure).toHaveBeenCalledOnce()
  expect(await runtime.failureReportFile()).toBe(report)
  expect(runtime.state().failureContext).toBe(context)
  expect(context).not.toContain('later recovery action')
  expect(history().filter(record => record.event === 'runtime.failed').map(record => record.fields)).toEqual([
    { stage: 'shell-environment' },
    { stage: 'desktop-runtime', recoveryReason: 'shell-environment' },
    { stage: 'renderer-runtime', recoveryReason: 'shell-environment' },
  ])
})

it('lets a failure of the Desktop itself replace a failed action as the reason', async () => {
  const { runtime, onFailure } = await fixture()
  runtime.report(new Error('Could not open the terminal'), 'desktop-runtime')
  runtime.report(new Error('Diagnostics export failed'), 'desktop-runtime')
  expect(runtime.state()).toMatchObject({ failureStage: 'desktop-runtime', failure: 'Could not open the terminal', actionFailure: 'Diagnostics export failed' })
  runtime.report(new DesktopHostExitError(1, null, ''), 'host-runtime')
  expect(runtime.state()).toMatchObject({ failureStage: 'host-runtime', failureExit: { code: 1, signal: null, output: '' } })
  expect(runtime.state()).not.toHaveProperty('actionFailure')
  expect(onFailure).toHaveBeenCalledTimes(2)
})

it('passes the fatal line a Host exit carries to recovery, masked like its stderr (#1574)', async () => {
  const { runtime } = await fixture()
  runtime.report(new DesktopHostExitError(1, null, 'plugin teardown', 'dsh: fatal load failure: Error: Authorization: Bearer abcdef'), 'host-runtime')
  expect(runtime.state().failureExit).toEqual({ code: 1, signal: null, output: 'plugin teardown', fatal: 'dsh: fatal load failure: Error: Authorization: Bearer ****' })
  const { runtime: crashed } = await fixture()
  crashed.report(new DesktopHostExitError(3221225477, null, ''), 'host-runtime')
  expect(crashed.state().failureExit).toStrictEqual({ code: 3221225477, signal: null, output: '' })
})

it('saves a masked report of the failure that opened recovery, with the Host diagnostic', async () => {
  vi.spyOn(DesktopHostProcess.prototype, 'stop').mockResolvedValue()
  vi.spyOn(DesktopHostProcess.prototype, 'start').mockRejectedValueOnce(new DesktopHostFatalError('dsh-plugin-desktop-beta: startup failed',
    'StartupError: dsh-plugin-desktop-beta: startup failed\nConfiguration file: /profiles/desktop/cordis.yml\nAuthorization: Bearer abcdef'))
  const { runtime, onFailure } = await fixture()
  runtime.diagnostics.begin({ version: '2.0.21-beta.1', platform: 'darwin' })
  await expect(runtime.start()).rejects.toThrow('startup failed')
  await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce())
  expect(runtime.state()).not.toHaveProperty('portConflict')
  const file = await runtime.failureReportFile()
  expect(file).toMatch(/[\\/]logs[\\/]dsh-plugin-desktop-beta-failure-[^\\/]+-host-boot\.log$/u)
  expect(runtime.state().failureReport).toEqual({ status: 'saved', file })
  const text = readFileSync(file!, 'utf8')
  expect(text).toContain(`stage: host-boot\nrun: ${runtime.diagnostics.runId}\nversion: 2.0.21-beta.1\nplatform: darwin\narch: ${process.arch}\nprofile: desktop\n`)
  expect(text).toContain('--- failure (as shown in the recovery assistant) ---\ndsh-plugin-desktop-beta: startup failed\n')
  expect(text).toContain('Configuration file: /profiles/desktop/cordis.yml\nAuthorization: Bearer ****\n')
  expect(text).not.toContain('--- error details ---')
  expect(text).not.toContain('packages in its stack')
})

it('names the port another program holds when the Host cannot listen on it', async () => {
  vi.spyOn(DesktopHostProcess.prototype, 'stop').mockResolvedValue()
  vi.spyOn(DesktopHostProcess.prototype, 'start').mockRejectedValueOnce(new DesktopHostFatalError('dsh-plugin-desktop-beta: startup failed',
    'StartupError: dsh-plugin-desktop-beta: 1 required entry did not activate\nwebserver (@deepseek-ai/dsh-host-webserver): failed: Error: listen EADDRINUSE: address already in use 127.0.0.1:3000'))
  const { runtime, onFailure } = await fixture()
  runtime.writePreferences({ ...runtime.preferences, port: 3000 })
  await expect(runtime.start()).rejects.toThrow('startup failed')
  await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce())
  expect(runtime.state().portConflict).toEqual({ address: '127.0.0.1:3000', port: 3000 })
  runtime.report(new Error('Invalid Next Profile manifest'), 'profile-composition')
  expect(runtime.state().portConflict).toEqual({ address: '127.0.0.1:3000', port: 3000 })
  // Switched to an automatic port, the Host cannot conflict on its next start.
  runtime.writePreferences({ ...runtime.preferences, port: 0 })
  expect(runtime.state()).not.toHaveProperty('portConflict')
})

it('reports a fail-loud Host crash with its block, the packages in its stack and the retained stderr', async () => {
  const { runtime } = await fixture()
  const stderr = 'dsh-plugin-desktop-beta: outbound proxy = none\n[flaky] tick\ndsh: fatal uncaught exception: TypeError: tick failed\n'
    + '    at tick (/profile/node_modules/.pnpm/dsh-flaky@2.1.0/node_modules/dsh-flaky/lib/index.js:4:7)\n[flaky] disposing token=private-value\n'
  runtime.report(new DesktopHostExitError(1, null, '[flaky] disposing', 'dsh: fatal uncaught exception: TypeError: tick failed', { stderr, crash: hostCrash(stderr) }), 'host-runtime')
  const text = readFileSync((await runtime.failureReportFile())!, 'utf8')
  expect(text).toContain('--- Host fatal error (as the Host printed it before exiting) ---\ndsh: fatal uncaught exception: TypeError: tick failed\n    at tick (/profile/')
  expect(text).toContain('packages in its stack, innermost first: dsh-flaky@2.1.0\nfirst package outside DeepSeek Harness: dsh-flaky@2.1.0\n')
  expect(text).toContain('--- Host stderr (oldest first) ---\ndsh-plugin-desktop-beta: outbound proxy = none\n[flaky] tick\n')
  expect(text).not.toContain('private-value')
})

it('includes repeat counts not yet due in the failure report it writes', async () => {
  const { runtime, onFailure } = await fixture()
  for (let index = 0; index < 5; index++) runtime.diagnostics.hostChunk(`[plugin] reconnect failed attempt=${index}\n`, 'stderr', 9)
  runtime.report(new Error('Invalid Next Profile manifest'), 'profile-composition')
  expect(onFailure).toHaveBeenCalledOnce()
  const text = readFileSync((await runtime.failureReportFile())!, 'utf8')
  expect(text).toContain('[plugin] reconnect failed attempt=0 [host.stderr] output')
  expect(text).toMatch(/\[host\.stderr\] output\.repeated \{"repeats":4,/u)
})

it.skipIf(process.platform === 'win32')('keeps recovery usable when the report cannot be saved', async () => {
  const outside = await mkdtemp(join(tmpdir(), 'next-failure-outside-'))
  directories.push(outside)
  const { runtime, onFailure } = await fixture({}, home => symlink(outside, join(home, 'logs')))
  runtime.report(new Error('Invalid Next Profile manifest'), 'profile-composition')
  expect(onFailure).toHaveBeenCalledOnce()
  expect(await runtime.failureReportFile()).toBeUndefined()
  expect(runtime.state().failureContext).toContain('Invalid Next Profile manifest')
  expect(runtime.state()).toMatchObject({ failureStage: 'profile-composition', failure: 'Invalid Next Profile manifest', failureReport: { status: 'failed' } })
})

it('appends what the renderer was drawing to the failure report it writes', async () => {
  const executeJavaScript = vi.fn(async () => ({
    view: { visibility: 'visible', focused: false, reducedMotion: false, width: 1280, height: 840, devicePixelRatio: 2 },
    dom: { elements: 99 },
    animations: [{ name: 'dsh-state-dot-spin', target: 'svg', pseudo: '::before', iterations: null, infinite: true, currentTime: 12 }],
    animationsTotal: 1,
    layers: [],
    frameLoop: { frames: 30, elapsedMs: 750, framesPerSecond: 40, sampledBy: 'raf' },
    longTasks: null,
  }))
  const { runtime, history } = await fixture({ renderer: () => ({ isDestroyed: () => false, executeJavaScript }) })
  runtime.report(new Error('the interface failed'), 'desktop-runtime')
  const file = await runtime.failureReportFile()
  if (file === undefined) throw new Error('expected a saved failure report')
  await vi.waitFor(() => { expect(readFileSync(file, 'utf8')).toContain('--- renderer at failure ---') })
  expect(readFileSync(file, 'utf8')).toContain('dsh-state-dot-spin on svg::before (infinite)')
  expect(executeJavaScript).toHaveBeenCalledOnce()
  await vi.waitFor(() => { expect(history().some(record => record.event === 'failure.snapshot' && record.fields?.available === true)).toBe(true) })
})

it('writes a report without renderer evidence when no window exists to ask', async () => {
  const { runtime, history } = await fixture()
  runtime.report(new Error('startup failed'), 'runtime-bootstrap')
  const file = await runtime.failureReportFile()
  if (file === undefined) throw new Error('expected a saved failure report')
  await vi.waitFor(() => { expect(history().some(record => record.event === 'failure.snapshot' && record.fields?.reason === 'no-window')).toBe(true) })
  expect(readFileSync(file, 'utf8')).not.toContain('--- renderer at failure ---')
})

it('falls back to the last known renderer sample when the page cannot answer', async () => {
  const { runtime } = await fixture({ rendererEvidence: () => ({
    sample: {
      available: true as const, sampledAt: '2026-11-13T00:00:00.000Z', sampleMs: 500,
      view: { visibility: 'visible', focused: true, reducedMotion: false, width: 1280, height: 840, devicePixelRatio: 2 },
      dom: { elements: 12 }, animations: [], animationsTotal: null, layers: [],
      frameLoop: { frames: 30, elapsedMs: 500, framesPerSecond: 60, sampledBy: 'raf' as const },
      longTasks: null,
    },
    ageMs: 42_000,
  }) })
  runtime.report(new Error('the interface stopped answering'), 'renderer-runtime')
  const file = await runtime.failureReportFile()
  if (file === undefined) throw new Error('expected a saved failure report')
  await vi.waitFor(() => { expect(readFileSync(file, 'utf8')).toContain('last known: 42 s before the failure') })
  expect(readFileSync(file, 'utf8')).toContain('dom: 12 elements\nlong tasks: unmeasured\nanimations: not listed by the periodic sample\n')
})

it('records non-fatal action failures without stopping the Host or opening recovery (#1853)', async () => {
  const { runtime, onFailure, history } = await fixture()
  runtime.profiles.ensure('desktop')
  const message = runtime.reportActionFailure('open-external', new Error('Failed to open: 0x483; token=abcdef'))
  expect(message).toBe('Failed to open: 0x483; token=****')
  expect(onFailure).not.toHaveBeenCalled()
  expect(await runtime.failureReportFile()).toBeUndefined()
  expect(runtime.state()).toMatchObject({ failure: '' })
  expect(runtime.state()).not.toHaveProperty('failureStage')
  expect(runtime.state()).not.toHaveProperty('actionFailure')
  runtime.diagnostics.flush(true)
  expect(history().filter(record => record.event === 'action.failed').map(record => ({ level: record.level, fields: record.fields }))).toEqual([
    { level: 'warn', fields: { action: 'open-external' } },
  ])
  expect(history().some(record => record.event === 'runtime.failed')).toBe(false)
})

it('publishes actionFailure without replacing recovery reason when recovery is already open', async () => {
  const { runtime, onFailure } = await fixture({ prepareEnvironment: async () => { throw new Error('login shell timed out') } })
  await expect(runtime.start()).rejects.toThrow('login shell timed out')
  await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce())
  const report = await runtime.failureReportFile()
  runtime.reportActionFailure('open-logs', new Error('Could not open logs: token=abcdef'))
  expect(onFailure).toHaveBeenCalledOnce()
  expect(await runtime.failureReportFile()).toBe(report)
  expect(runtime.state()).toMatchObject({
    failureStage: 'shell-environment',
    failure: 'login shell timed out',
    actionFailure: 'Could not open logs: token=****',
  })

  // Manual recovery mode also surfaces non-fatal action failures without filing a crash report.
  const { runtime: manual, onFailure: manualFailure } = await fixture()
  manual.profiles.ensure('desktop')
  manual.recoveryMode = true
  manual.reportActionFailure('open-home', new Error('Permission denied'))
  expect(manualFailure).not.toHaveBeenCalled()
  expect(await manual.failureReportFile()).toBeUndefined()
  expect(manual.state()).toMatchObject({ phase: 'recovery', failure: '', actionFailure: 'Permission denied' })
})

it('reports a fatal desktop-runtime failure only when applyPreferences rollback stops the Host', async () => {
  vi.spyOn(DesktopHostProcess.prototype, 'stop').mockResolvedValue()
  vi.spyOn(DesktopHostProcess.prototype, 'start').mockResolvedValue({ url: 'http://127.0.0.1:43120/?token=fixture', injections: [] })
  const setBrowserAccess = vi.spyOn(DesktopHostProcess.prototype, 'setBrowserAccess')
  const { runtime, onFailure } = await fixture()
  await runtime.start()
  expect(runtime.backend.state.phase).toBe('ready')

  // When rollback succeeds, the running Host stays healthy and recovery is not opened.
  setBrowserAccess.mockRejectedValueOnce(new Error('transient toggle error')).mockResolvedValueOnce(undefined)
  await expect(runtime.applyPreferences({ ...runtime.preferences, browserAccess: true })).rejects.toThrow('transient toggle error')
  expect(onFailure).not.toHaveBeenCalled()
  expect(runtime.backend.state.phase).toBe('ready')

  // When rollback itself fails, the Host is stopped for safety and desktop-runtime failure is reported.
  setBrowserAccess.mockRejectedValue(new Error('Host control channel closed'))
  await expect(runtime.applyPreferences({ ...runtime.preferences, browserAccess: true })).rejects.toThrow('Host control channel closed')
  expect(onFailure).toHaveBeenCalledOnce()
  expect(runtime.state()).toMatchObject({ failureStage: 'desktop-runtime', failure: 'Host control channel closed' })
})

it('explains HTTP 503 login storage unavailability with the data directory and .credentials.yaml path', async () => {
  vi.spyOn(DesktopHostProcess.prototype, 'stop').mockResolvedValue()
  vi.spyOn(DesktopHostProcess.prototype, 'start').mockResolvedValue({ url: 'http://127.0.0.1:43120/?token=fixture', injections: [] })
  vi.mocked(authenticateWebHost).mockRejectedValueOnce(new DesktopHostAuthError(
    'Desktop Host login storage unavailable (HTTP 503): Browser login temporarily unavailable.',
    503,
    'storage-unavailable',
    'Browser login temporarily unavailable.',
  ))
  const { runtime, onFailure } = await fixture()
  await expect(runtime.start()).rejects.toThrow('login storage unavailable')
  await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce())
  const state = runtime.state()
  expect(state.failureStage).toBe('host-boot')
  expect(state.failure).toContain('HTTP 503')
  expect(state.failure).toContain(runtime.options.home)
  expect(state.failure).toContain('.credentials.yaml')
  expect(state.failure).not.toContain('Desktop Host authentication failed')
})

it('surfaces .credentials.yaml permission guidance when no Host authentication provider registers after lock EPERM', async () => {
  const stderr = "[host.kernel.host-authentication-token] Error: EPERM: operation not permitted, open '.credentials.yaml.lock'"
  vi.spyOn(DesktopHostProcess.prototype, 'stop').mockResolvedValue()
  vi.spyOn(DesktopHostProcess.prototype, 'start').mockRejectedValueOnce(new DesktopHostFatalError(
    'No Host authentication provider offers a sign-in address for the Desktop window',
    'Error: provider failed',
    stderr,
  ))
  const { runtime, onFailure } = await fixture()
  await expect(runtime.start()).rejects.toThrow('login storage unavailable')
  await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce())
  const state = runtime.state()
  expect(state.failureStage).toBe('host-boot')
  expect(state.failure).toContain('.credentials.yaml')
  expect(state.failure).toContain(runtime.options.home)
  const report = readFileSync((await runtime.failureReportFile())!, 'utf8')
  expect(report).toContain('Error: provider failed')
  expect(report).toContain('.credentials.yaml.lock')
})

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('marks failureReport permissionDenied when the logs directory cannot be created', async () => {
  const { runtime, onFailure } = await fixture()
  const logs = join(runtime.options.home, 'logs')
  await chmod(logs, 0o500)
  try {
    runtime.report(new Error('Startup failed'), 'host-boot')
    expect(onFailure).toHaveBeenCalledOnce()
    expect(await runtime.failureReportFile()).toBeUndefined()
    expect(runtime.state().failureReport).toEqual({ status: 'failed', permissionDenied: true, code: 'EACCES' })
  } finally {
    await chmod(logs, 0o700)
  }
})

it('preserves fallback on non-timeout injection errors, rethrows first timeout, and escalates confirmed unresponsiveness with plugin evidence', async () => {
  vi.spyOn(DesktopHostProcess.prototype, 'stop').mockResolvedValue()
  vi.spyOn(DesktopHostProcess.prototype, 'start').mockResolvedValue({ url: 'http://127.0.0.1:43120/?token=fixture', injections: [{ kind: 'global', name: 'initial' }] })
  const collect = vi.spyOn(DesktopHostProcess.prototype, 'collectInjections')
  const { runtime } = await fixture()
  await runtime.start()

  // Non-timeout error where the Host answered still falls back to startup injections.
  collect.mockRejectedValueOnce(new Error('Could not collect Web boot injections'))
  expect(await runtime.injections()).toEqual([{ kind: 'global', name: 'initial' }])

  // First IPC timeout without missing heartbeat rethrows the timeout instead of serving stale injections.
  const firstTimeout = new DesktopHostControlTimeoutError('injections', 10_000, 'Web boot injection collection timed out')
  vi.spyOn(DesktopHostProcess.prototype, 'controlTimeoutState').mockReturnValue({ operation: 'injections', timeoutMs: 10_000, at: Date.now(), consecutiveCount: 1 })
  collect.mockRejectedValueOnce(firstTimeout)
  await expect(runtime.injections()).rejects.toBe(firstTimeout)

  // Feed Host plugin failures through diagnostics and mark heartbeat missing.
  runtime.diagnostics.hostChunk(`@@dsh-next-log ${JSON.stringify({ source: 'host.plugins', event: 'plugin.failed', level: 'error', message: 'cannot get property "root" without inject; token=secret123', fields: { pluginId: 'openmotion-workspace', module: 'openmotion' } })}\n`, 'stdout', 4242)
  runtime.diagnostics.hostChunk(`@@dsh-next-log ${JSON.stringify({ source: 'host.plugins', event: 'plugin.not-loaded', level: 'warn', message: 'Cannot find package', fields: { pluginId: 'orca-agent-hooks', module: '@deepseek-ai/dsh-hooks-claude-code' } })}\n`, 'stdout', 4242)
  vi.spyOn(DesktopHostProcess.prototype, 'retainedStderr').mockReturnValue('last stderr line token=secret123')
  vi.spyOn(runtime.memory, 'hostHeartbeatMissing').mockReturnValue({ pid: 4242, silenceMs: 83_054 })
  collect.mockRejectedValueOnce(new DesktopHostControlTimeoutError('injections', 10_000, 'Web boot injection collection timed out'))

  const error = await runtime.injections().then(() => undefined, cause => cause)
  expect(error).toBeInstanceOf(DesktopHostUnresponsiveError)
  expect((error as DesktopHostUnresponsiveError).message).toContain('no heartbeat for 83s')
  expect((error as DesktopHostUnresponsiveError).message).toContain('openmotion-workspace (failed)')
  expect((error as DesktopHostUnresponsiveError).message).toContain('orca-agent-hooks (not-loaded)')
  expect((error as DesktopHostUnresponsiveError).stderr).toBe('last stderr line token=secret123')
})

it('writes Host unresponsiveness details and masked stderr to the host-runtime report with a memory snapshot', async () => {
  const { runtime, onFailure, history } = await fixture()
  const error = new DesktopHostUnresponsiveError({
    pid: 4242,
    heartbeatSilenceMs: 83_054,
    controlTimeout: { operation: 'injections', timeoutMs: 10_000, at: Date.now(), consecutiveCount: 4 },
    downstreamSymptom: 'desktop web: failed to load plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=1',
    problemPlugins: [
      { id: 'openmotion-workspace', module: 'openmotion', kind: 'failed', diagnostic: 'cannot get property "root"; token=abcdef' },
      { id: 'orca-agent-hooks', module: '@deepseek-ai/dsh-hooks-claude-code', kind: 'not-loaded', diagnostic: 'ModuleNotFoundError' },
    ],
  }, 'stderr detail token=abcdef')
  runtime.report(error, 'host-runtime')
  expect(onFailure).toHaveBeenCalledOnce()
  const file = await runtime.failureReportFile()
  expect(file).toMatch(/-host-runtime\.log$/u)
  const text = readFileSync(file!, 'utf8')
  expect(text).toContain('--- Host unresponsiveness ---')
  expect(text).toContain('openmotion-workspace (openmotion): cannot get property "root"; token=****')
  expect(text).toContain('orca-agent-hooks (@deepseek-ai/dsh-hooks-claude-code): ModuleNotFoundError')
  expect(text).toContain('--- Host stderr (oldest first) ---')
  expect(text).toContain('stderr detail token=****')
  expect(text).not.toContain('abcdef')
  expect(text).not.toContain('--- error details ---')
  expect(history().find(record => record.event === 'memory.snapshot')?.fields).toMatchObject({ triggers: 'host unresponsive' })
})

import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installFailLoud } from '@deepseek-ai/dsh-app-boot'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopHostControlTimeoutError, DesktopHostExitError, DesktopHostFatalError, DesktopHostProcess, DesktopHostUncleanExitError, exitFatalLine, QUIT_INSPECTION_DEADLINE_MS } from '../src/host-process.ts'

const roots: string[] = []
const hosts: DesktopHostProcess[] = []

const HTTP_HOST = `
import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
const server = createServer((request, response) => {
  if (request.url === '/fatal') {
    process.send({ type: 'fatal', message: 'plugin unavailable' })
    response.end('reported')
    return
  }
  if (request.url === '/crash') {
    response.end('exiting', () => {
      process.stderr.write('plugin crashed', () => process.exit(7))
    })
    return
  }
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify({runtime: process.argv[2], profile: process.argv[3], cwd: process.cwd(), nodePath: process.env.NODE_PATH, registry: process.env.NPM_CONFIG_REGISTRY, nodeOptions: process.env.NODE_OPTIONS, runAsNode: process.env.ELECTRON_RUN_AS_NODE, internals: process.execArgv.includes('--expose-internals')}))
})
server.listen(0, '127.0.0.1', () => {
  process.send({ type: 'ready', url: 'http://127.0.0.1:' + server.address().port + '/?token=fixture' })
})
process.on('message', message => {
  if (message.type === 'browser-access') {
    process.send({ type: 'browser-access', requestId: message.requestId, ...(message.enabled ? {} : { error: 'fixture rejection' }) })
    return
  }
  if (message.type === 'update-tasks') {
    process.send({ type: 'update-tasks', requestId: message.requestId, active: message.action === 'lock' })
    return
  }
  if (message.type === 'quit-inspection') {
    // Ids divisible by three never answer; the others report scheduled work for odd ids.
    if (message.requestId % 3 === 0) return
    process.send({ type: 'quit-inspection', requestId: message.requestId, activeTasks: false, scheduledTasks: message.requestId % 2 === 1 })
    return
  }
  if (message.type === 'hot-reload') {
    if (message.requestId === 1) process.send({ type: 'hot-reload', requestId: message.requestId, applied: true, warnings: [], pendingCount: 0 })
    else if (message.requestId === 2) process.send({ type: 'hot-reload', requestId: message.requestId, applied: true, warnings: ['inactive plugin'], pendingCount: 2, restartReason: 'package-moved' })
    else process.send({ type: 'hot-reload', requestId: message.requestId, applied: false, warnings: [], pendingCount: 0, error: 'fixture hot-reload failure' })
    return
  }
  if (message.type !== 'shutdown') return
  server.close(() => {
    writeFileSync(join(process.argv[3], 'stopped'), '')
    process.send({ type: 'shutdown-complete' }, () => process.disconnect())
  })
  server.closeAllConnections()
})
`

function projectWithHost(source = HTTP_HOST): string {
  const project = mkdtempSync(join(tmpdir(), 'dsh-desktop-host-test-'))
  roots.push(project)
  const packageRoot = join(project, 'node_modules', '@deepseek-ai', 'dsh-desktop-host')
  mkdirSync(join(packageRoot, 'lib'), { recursive: true })
  writeFileSync(join(packageRoot, 'package.json'), '{"name":"@deepseek-ai/dsh-desktop-host","type":"module"}\n')
  writeFileSync(join(packageRoot, 'lib', 'index.js'), source)
  return project
}

function hostProcess(
  runtime: string, profile = runtime, onFailure?: (error: Error) => void, environment = process.env,
): DesktopHostProcess {
  const host = new DesktopHostProcess(process.execPath, runtime, profile, undefined, environment, onFailure)
  hosts.push(host)
  return host
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.stop()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('desktop host process', () => {
  it('returns Desktop permission snapshots over private child IPC', async () => {
    const snapshot = { permission: 'screen' as const, status: 'denied' as const, canRequest: false, canOpenSettings: true }
    const source = HTTP_HOST.replace('const server = createServer', 'let permissionResponse;\nconst server = createServer')
      .replace("  if (request.url === '/fatal') {", `
        if (request.url === '/permission') {
          permissionResponse = response;
          process.send({ type: 'permission', requestId: 7, action: 'query', permission: 'screen' }); return;
        }
        if (request.url === '/fatal') {`)
      .replace("  if (message.type === 'browser-access') {", `
        if (message.type === 'permission-result') { permissionResponse.end(JSON.stringify(message)); return; }
        if (message.type === 'browser-access') {`)
    const runtime = projectWithHost(source)
    const permission = vi.fn(async () => snapshot)
    const host = new DesktopHostProcess(process.execPath, runtime, runtime, undefined, process.env, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, permission)
    hosts.push(host)
    const { url } = await host.start()
    expect(await (await fetch(new URL('/permission', url))).json()).toEqual({ type: 'permission-result', requestId: 7, snapshot })
    expect(permission).toHaveBeenCalledExactlyOnceWith('query', 'screen')
  })

  it('delivers bounded user-turn previews over child IPC', async () => {
    const notification = { outcome: 'turn-completed', userMessage: 'Check my code', assistantMessage: 'Fixed the issue.' }
    const runtime = projectWithHost(HTTP_HOST.replace("  if (request.url === '/fatal') {", `
      if (request.url === '/notify') {
        process.send({ type: 'notification', notification: ${JSON.stringify(notification)} })
        response.end('sent'); return
      }
      if (request.url === '/fatal') {`))
    const notify = vi.fn()
    const failure = vi.fn()
    const host = new DesktopHostProcess(process.execPath, runtime, runtime, undefined, process.env, failure,
      undefined, undefined, undefined, undefined, notify)
    hosts.push(host)
    const { url } = await host.start()
    await fetch(new URL('/notify', url))
    await expect.poll(() => notify.mock.calls).toEqual([[notification]])
    expect(failure).not.toHaveBeenCalled()
  })

  it('applies logging settings through correlated acknowledgements and records IPC metadata only', async () => {
    const runtime = projectWithHost(HTTP_HOST.replace("  if (message.type === 'browser-access') {", `
      if (message.type === 'logging-config') {
        process.send({ type: 'logging-config', requestId: message.requestId }); return;
      }
      if (message.type === 'browser-access') {`))
    const diagnostic = vi.fn()
    const host = new DesktopHostProcess(process.execPath, runtime, runtime, undefined, process.env,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, diagnostic)
    hosts.push(host)
    await host.start()
    await Promise.all([host.setLogging({ developerLogging: true, logLevel: 'debug' }), host.setLogging({ developerLogging: false, logLevel: 'info' })])
    const complete = diagnostic.mock.calls.map(([record]) => record).filter(record => record.event === 'control.complete')
    expect(complete).toHaveLength(2)
    expect(complete[0].operationId).not.toBe(complete[1].operationId)
    expect(complete[0]).toMatchObject({ source: 'host.ipc', fields: { type: 'logging-config' } })
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain('token=fixture')
    await host.stop()
    await expect(host.setLogging({ developerLogging: true, logLevel: 'info' })).rejects.toThrow('unavailable')
  })

  it('correlates browser-policy acknowledgements and refuses stale or failed changes', async () => {
    const host = hostProcess(projectWithHost())
    await expect(host.setBrowserAccess(true)).rejects.toThrow('unavailable')
    await host.start()
    const results = await Promise.allSettled([host.setBrowserAccess(true), host.setBrowserAccess(false), host.setBrowserAccess(true)])
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
    await host.stop()
    await expect(host.setBrowserAccess(true)).rejects.toThrow('unavailable')
  })

  it('correlates task inspections and admission changes over private IPC', async () => {
    const host = hostProcess(projectWithHost())
    await expect(host.updateTasks('inspect')).rejects.toThrow('Host is unavailable')
    await host.start()
    expect(await Promise.all([host.updateTasks('inspect'), host.updateTasks('lock'), host.updateTasks('unlock')]))
      .toEqual([false, true, false])
    await host.stop(true)
    await expect(host.updateTasks('inspect')).rejects.toThrow('Host is unavailable')
  })

  it('correlates hot-reload requests over private IPC and rejects Host errors or unavailability', async () => {
    const host = hostProcess(projectWithHost())
    await expect(host.hotReload()).rejects.toThrow('Next Host is unavailable')
    await host.start()
    expect(await host.hotReload()).toEqual({ applied: true, warnings: [], pendingCount: 0 })
    expect(await host.hotReload()).toEqual({ applied: true, warnings: ['inactive plugin'], pendingCount: 2, restartReason: 'package-moved' })
    await expect(host.hotReload()).rejects.toThrow('fixture hot-reload failure')
    await host.stop()
    await expect(host.hotReload()).rejects.toThrow('Next Host is unavailable')
  })

  it('correlates quit inspections with task requests and fails an unanswered one at its own deadline', async () => {
    const host = hostProcess(projectWithHost())
    await expect(host.inspectQuit()).rejects.toThrow('desktop quit: Host is unavailable')
    await host.start()
    // Request ids 1 and 2: the fixture answers by id parity, so both control kinds share one id space.
    expect(await Promise.all([host.inspectQuit(), host.updateTasks('inspect')]))
      .toEqual([{ activeTasks: false, scheduledTasks: true }, false])
    const started = Date.now()
    await expect(host.inspectQuit()).rejects.toThrow('desktop quit: inspection timed out')
    expect(Date.now() - started).toBeGreaterThanOrEqual(QUIT_INSPECTION_DEADLINE_MS - 50)
    expect(await host.inspectQuit()).toEqual({ activeTasks: false, scheduledTasks: false })
  }, 15_000)

  it('asks a starting Host which Loader entries hold it, and refuses a malformed answer (#1617)', async () => {
    const runtime = projectWithHost(`
      let asked = 0
      process.on('message', message => {
        if (message.type !== 'startup-entries') return
        asked++
        if (asked === 1) process.send({ type: 'startup-entries', requestId: message.requestId, entries: [{ id: 'magpie-mcp-deepwiki', name: '@deepseek-ai/dsh-mcp-client', phase: 'starting', waitedMs: 46700 }] })
        else if (asked === 2) process.send({ type: 'startup-entries', requestId: message.requestId, error: 'The Host has not started loading plugins' })
        else process.send({ type: 'startup-entries', requestId: message.requestId, entries: [{ id: 'fixture', name: 'fixture', phase: 'active', waitedMs: 1 }] })
      })
      // Readiness never comes; this tells the test the listener above is in place.
      process.send({ type: 'notification', notification: { outcome: 'turn-failed' } })
    `)
    const onFailure = vi.fn()
    let listening!: () => void
    const listener = new Promise<void>(resolve => { listening = resolve })
    const host = new DesktopHostProcess(process.execPath, runtime, runtime, undefined, process.env, onFailure,
      undefined, undefined, undefined, undefined, () => { listening() })
    hosts.push(host)
    await expect(host.startupEntries()).rejects.toThrow('Next Host is unavailable')
    const starting = host.start()
    await listener
    expect(await host.startupEntries()).toEqual([{ id: 'magpie-mcp-deepwiki', name: '@deepseek-ai/dsh-mcp-client', phase: 'starting', waitedMs: 46700 }])
    await expect(host.startupEntries()).rejects.toThrow('The Host has not started loading plugins')
    await expect(host.startupEntries()).rejects.toThrow('invalid IPC event')
    await expect(starting).rejects.toThrow('invalid IPC event')
    expect(onFailure).toHaveBeenCalledOnce()
  })

  it.each([
    'process.exit(17)',
    'process.exit(0)',
  ])('refuses installation when exit lacks successful teardown acknowledgement: %s', async (exit) => {
    const host = hostProcess(projectWithHost(`
      process.send({ type: 'ready', url: 'http://127.0.0.1:3080/' })
      process.on('message', message => {
        if (message.type === 'shutdown') process.stderr.write('token=fixture-secret', () => { ${exit} })
      })
    `))
    await host.start()
    const error = await host.stop(true).then(() => undefined, (error: unknown) => error)
    expect(error).toBeInstanceOf(DesktopHostUncleanExitError)
    expect(String(error)).toContain('shutdown acknowledged false')
    expect(String(error)).toContain('graceful deadline exceeded false')
    expect(String(error)).not.toContain('fixture-secret')
    await expect(host.stop()).resolves.toBeUndefined()
  })

  it('escalates non-update stop within the 5-second Electron quit budget when active handles keep the child alive', async () => {
    const diagnostic = vi.fn()
    const runtime = projectWithHost(`
      setInterval(() => {}, 60_000)
      process.send({ type: 'ready', url: 'http://127.0.0.1:3080/' })
      process.on('message', message => {
        if (message.type !== 'shutdown') return
        process.send({ type: 'shutdown-complete' }, () => process.disconnect())
      })
    `)
    const host = new DesktopHostProcess(process.execPath, runtime, runtime, undefined, process.env, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, diagnostic)
    hosts.push(host)
    await host.start()
    const startedAt = Date.now()
    await host.stop()
    expect(Date.now() - startedAt).toBeLessThan(4_800)
    expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({
      source: 'host.process',
      event: 'shutdown.escalate',
      fields: { signal: 'SIGTERM' },
    }))
  })

  it('returns the Web authentication URL and waits for graceful shutdown', async () => {
    const runtime = projectWithHost()
    const failure = vi.fn()
    const host = hostProcess(runtime, runtime, failure)
    const ready = await host.start()
    expect(new URL(ready.url).searchParams.get('token')).toBe('fixture')
    expect(await host.start()).toEqual(ready)
    expect((await fetch(ready.url)).status).toBe(200)
    await host.stop()
    expect(existsSync(join(runtime, 'stopped'))).toBe(true)
    await expect(fetch(ready.url)).rejects.toThrow()
    expect(failure).not.toHaveBeenCalled()
  })

  it('passes external dependencies and package-manager paths to the Host', async () => {
    const runtime = projectWithHost(HTTP_HOST.replace('runtime: process.argv[2]',
      'pnpm: process.argv[5], nodeBin: process.argv[6], primaryRuntime: process.argv[4], runtime: process.argv[2]'))
    const primaryRuntime = join(runtime, 'external-primary-runtime')
    const host = new DesktopHostProcess(process.execPath, runtime, runtime, undefined, process.env,
      undefined, primaryRuntime, { pnpm: join(runtime, 'pnpm.mjs'), nodeBin: join(runtime, 'bin') })
    hosts.push(host)
    const { url } = await host.start()
    expect(await (await fetch(url)).json()).toMatchObject({ primaryRuntime, pnpm: join(runtime, 'pnpm.mjs'), nodeBin: join(runtime, 'bin') })
  })

  it('reports a fatal event after readiness once', async () => {
    const runtime = projectWithHost()
    const failure = vi.fn()
    const host = hostProcess(runtime, runtime, failure)
    const { url } = await host.start()
    await fetch(new URL('/fatal', url))
    await expect.poll(() => failure.mock.calls.length).toBe(1)
    await host.stop()
    expect(failure).toHaveBeenCalledTimes(1)
    expect(failure).toHaveBeenCalledWith(new Error('plugin unavailable'))
  })

  it('reports a child crash after readiness with its exit, observed first, and its stderr labelled as possibly unrelated', async () => {
    const runtime = projectWithHost()
    const failure = vi.fn()
    const exited = vi.fn()
    const host = new DesktopHostProcess(process.execPath, runtime, runtime, undefined, process.env, failure,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { exited })
    hosts.push(host)
    const { url } = await host.start()
    await fetch(new URL('/crash', url))
    await expect.poll(() => failure.mock.calls.length).toBe(1)
    const [error] = failure.mock.calls[0] as [DesktopHostExitError]
    expect(error).toBeInstanceOf(DesktopHostExitError)
    expect(error.message).toBe('dsh desktop host exited with code 7\nLast Host stderr (may be unrelated to the exit):\nplugin crashed')
    expect([error.exitCode, error.signal, error.output]).toEqual([7, null, 'plugin crashed'])
    expect(exited).toHaveBeenCalledExactlyOnceWith({ code: 7, signal: null, expected: false }, expect.any(Number))
    expect(exited.mock.invocationCallOrder[0]).toBeLessThan(failure.mock.invocationCallOrder[0]!)
  })

  it('delivers validated Host memory pushes to the observer without logging them as IPC traffic', async () => {
    const runtime = projectWithHost(HTTP_HOST.replace("process.send({ type: 'ready'",
      "process.send({ type: 'memory', rss: 5, heapTotal: 4, heapUsed: 3, external: 2, arrayBuffers: 1 }); process.send({ type: 'ready'"))
    const memory = vi.fn()
    const exited = vi.fn()
    const diagnostic = vi.fn()
    const host = new DesktopHostProcess(process.execPath, runtime, runtime, undefined, process.env, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, diagnostic, { memory, exited })
    hosts.push(host)
    await host.start()
    expect(memory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rss: 5, heapTotal: 4, heapUsed: 3, external: 2, arrayBuffers: 1 }), expect.any(Number))
    expect(diagnostic.mock.calls.map(([record]) => record.fields?.type)).not.toContain('memory')
    await host.stop()
    expect(exited).toHaveBeenCalledExactlyOnceWith({ code: 0, signal: null, expected: true }, expect.any(Number))
  })

  it('retains only recent diagnostics from a noisy child', async () => {
    const runtime = projectWithHost('process.stderr.write(\'discarded-prefix\' + \'x\'.repeat(70_000) + \'recent-failure\', () => { process.exitCode = 7; process.disconnect() })')
    const failure = await hostProcess(runtime).start().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DesktopHostExitError)
    const message = (failure as Error).message
    expect(message).not.toContain('discarded-prefix')
    expect(message.endsWith('recent-failure')).toBe(true)
    expect((failure as DesktopHostExitError).output.length).toBe(4096)
  })

  it('carries the fatal line the Host printed before its teardown pushed it out of the stderr tail (#1574)', async () => {
    const runtime = projectWithHost(`
const report = "dsh: fatal load failure: MeshCallError: Call deadline exceeded\\n    at localDeadlineError (client.js:781:12)\\n"
process.stderr.write("plugin started\\n" + report + "plugin teardown\\n".repeat(400), () => { process.exitCode = 1; process.disconnect() })
`)
    const failure = await hostProcess(runtime).start().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DesktopHostExitError)
    const exit = failure as DesktopHostExitError
    expect(exit.fatal).toBe('dsh: fatal load failure: MeshCallError: Call deadline exceeded')
    expect(exit.output).not.toContain('fatal load failure')
    expect(exit.message).toBe(`dsh desktop host exited with code 1\nHost fatal error: ${exit.fatal!}\nLast Host stderr (may be unrelated to the exit):\n${exit.output}`)
    // The whole block and the retained stderr travel beside the message, for the failure report.
    expect(exit.crash).toEqual({ label: 'load failure', text: 'dsh: fatal load failure: MeshCallError: Call deadline exceeded\n    at localDeadlineError (client.js:781:12)', packages: [] })
    expect(exit.stderr?.startsWith('plugin started\n')).toBe(true)
  })

  it('records a fail-loud crash with the packages in its stack before the exit it causes', async () => {
    const runtime = projectWithHost(`
const report = "dsh-plugin-desktop-beta: fatal uncaught exception: TypeError: tick failed\\n    at tick (/profile/node_modules/.pnpm/dsh-flaky@2.1.0/node_modules/dsh-flaky/lib/index.js:4:7)\\n"
process.stderr.write(report + "[flaky] disposing\\n", () => { process.exitCode = 1; process.disconnect() })
`)
    const diagnostic = vi.fn()
    const host = new DesktopHostProcess(process.execPath, runtime, runtime, undefined, process.env, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, diagnostic)
    hosts.push(host)
    const failure = await host.start().catch((error: unknown) => error) as DesktopHostExitError
    expect(failure.crash?.packages).toEqual(['dsh-flaky@2.1.0'])
    const records = diagnostic.mock.calls.map(([record]) => record).filter(record => record.source === 'host.process')
    expect(records.map(record => record.event).slice(-2)).toEqual(['fatal', 'exit'])
    expect(records.at(-2)).toMatchObject({ level: 'error', message: 'dsh-plugin-desktop-beta: fatal uncaught exception: TypeError: tick failed',
      fields: { label: 'uncaught exception', packages: 'dsh-flaky@2.1.0', outsidePackage: 'dsh-flaky@2.1.0' } })
  })

  it('settles teardown when the executable cannot be spawned', async () => {
    const runtime = projectWithHost()
    const host = new DesktopHostProcess(join(runtime, 'missing-node'), runtime, runtime)
    hosts.push(host)
    await expect(host.start()).rejects.toThrow()
    await host.stop()
  })

  it('loads the resource entry with a separate profile and inherits runtime and package-manager configuration', async () => {
    const runtime = projectWithHost()
    const profile = mkdtempSync(join(tmpdir(), 'desktop-external-profile-'))
    roots.push(profile)
    const host = hostProcess(runtime, profile, undefined, {
      ...process.env, NODE_OPTIONS: '--no-warnings', NODE_PATH: '/custom', NPM_CONFIG_REGISTRY: 'https://registry.example.test/',
    })
    const { url } = await host.start()
    const response = await fetch(url)
    expect(await response.json()).toEqual({ runtime, profile, cwd: realpathSync(profile), nodePath: '/custom', registry: 'https://registry.example.test/', nodeOptions: '--no-warnings', runAsNode: '1', internals: true })
  })

  it.each([
    ["process.send({ type: 'fatal', message: 'startup failed' }); process.disconnect()", 'startup failed'],
    ["process.send({ type: 'ready', url: 4 })", 'invalid IPC event'],
    ["process.send({ type: 'fatal', message: 'startup failed', diagnostic: 42 })", 'invalid IPC event'],
    ["process.send({ type: 'memory', rss: -1, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 })", 'invalid IPC event'],
    ["process.send({ type: 'memory', rss: 1.5, heapTotal: 0, heapUsed: 0, external: 0 })", 'invalid IPC event'],
    ['process.exit(0)', 'host stopped'],
  ])('rejects startup when the child fails before readiness: %s', async (source, message) => {
    const host = hostProcess(projectWithHost(source))
    await expect(host.start()).rejects.toThrow(message)
  })

  it('keeps the Host\'s inspected error separate from the message it reports', async () => {
    const diagnostic = "Error: startup failed\\n    at boot (lib/index.js:3:9) {\\n  code: 'ENOENT',\\n  path: '/profile/cordis.yml'\\n}"
    const failures: Error[] = []
    const host = hostProcess(projectWithHost(
      `process.send({ type: 'fatal', message: 'startup failed', diagnostic: ${JSON.stringify(diagnostic)} }); process.disconnect()`,
    ), undefined, (error) => { failures.push(error) })
    await expect(host.start()).rejects.toThrow('startup failed')
    const [failure] = failures
    expect(failure).toBeInstanceOf(DesktopHostFatalError)
    expect((failure as DesktopHostFatalError).diagnostic).toBe(diagnostic)
    expect(Object.keys(failure!)).not.toContain('diagnostic')
  })

  it('carries Platform credentials over private IPC and clears them on shutdown', async () => {
    const runtime = projectWithHost(HTTP_HOST.replace("process.send({ type: 'ready'", "process.send({ type: 'platform-session', session: { origin: 'https://platform.deepseek.com', userId: 'fixture-user', token: 'fixture-secret', embeddedPageDist: 'feat/test' } }); process.send({ type: 'ready'"))
    const changed = vi.fn()
    const host = new DesktopHostProcess(process.execPath, runtime, runtime, undefined, process.env, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, changed)
    hosts.push(host)
    await host.start()
    expect(changed).toHaveBeenCalledWith({ origin: 'https://platform.deepseek.com', userId: 'fixture-user', token: 'fixture-secret', embeddedPageDist: 'feat/test' })
    await host.stop()
    expect(changed).toHaveBeenLastCalledWith(null)
  })

  it('lets a stopping Host withdraw its Platform credentials but not install new ones', async () => {
    const runtime = projectWithHost(HTTP_HOST.replace("if (message.type !== 'shutdown') return", [
      "if (message.type !== 'shutdown') return",
      "  process.send({ type: 'platform-session', session: { origin: 'https://platform.deepseek.com', userId: null, token: 'late-secret' } })",
      "  process.send({ type: 'platform-session', session: null })",
    ].join('\n')))
    const changed = vi.fn()
    const received: string[] = []
    const host = new DesktopHostProcess(process.execPath, runtime, runtime, undefined, process.env, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, changed, undefined,
      (input) => { if (input.event === 'received') received.push(String(input.fields?.type)) })
    hosts.push(host)
    await host.start()
    await host.stop()
    expect(received.filter(type => type === 'platform-session')).toHaveLength(2)
    expect(changed).not.toHaveBeenCalledWith(expect.objectContaining({ token: 'late-secret' }))
    expect(changed).toHaveBeenLastCalledWith(null)
  })

  it.each([
    ["{ origin: 'https://platform.deepseek.com', userId: null, token: '' }", 'an empty credential'],
    ["{ origin: 'http://platform.deepseek.com', userId: null, token: 'secret' }", 'a plaintext non-loopback origin'],
    ["{ origin: 'https://user:pass@platform.deepseek.com', userId: null, token: 'secret' }", 'embedded userinfo'],
    ["{ origin: 'https://platform.deepseek.com/app', userId: null, token: 'secret' }", 'a path beyond the origin'],
    ["{ origin: 'https://platform.deepseek.com', userId: null, token: 'secret', requestHeaders: { 'X-Deploy': 'a' } }", 'an upper-case header name'],
    ["{ origin: 'https://platform.deepseek.com', userId: null, token: 'secret', requestHeaders: { authorization: 'a' } }", 'a forbidden header'],
    ["{ origin: 'https://platform.deepseek.com', userId: null, token: 'secret', requestHeaders: { 'x-deploy': 'a\\r\\nx: b' } }", 'a header value carrying CRLF'],
    ["{ origin: 'https://platform.deepseek.com', token: 'secret' }", 'no account ID'],
    ["{ origin: 'https://platform.deepseek.com', userId: '', token: 'secret' }", 'an empty account ID'],
    ["{ origin: 'https://platform.deepseek.com', userId: 7, token: 'secret' }", 'a numeric account ID'],
  ])('refuses a Platform session with %s (%s)', async (session) => {
    const host = hostProcess(projectWithHost(`process.send({ type: 'platform-session', session: ${session} })`))
    await expect(host.start()).rejects.toThrow('invalid IPC event')
  })

  it('hands Platform sign-in pages and ended attempts to the shell', async () => {
    const url = 'https://platform.deepseek.com/dsh/authorize?state=fixture'
    const runtime = projectWithHost(HTTP_HOST.replace("process.send({ type: 'ready'",
      `process.send({ type: 'platform-login', action: 'open', url: '${url}' }); process.send({ type: 'platform-login', action: 'close', focus: true }); process.send({ type: 'ready'`))
    const login = vi.fn()
    const host = new DesktopHostProcess(process.execPath, runtime, runtime, undefined, process.env, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, login)
    hosts.push(host)
    await host.start()
    expect(login.mock.calls).toEqual([[{ action: 'open', url }], [{ action: 'close', focus: true }]])
  })

  it.each([
    ["{ type: 'platform-login', action: 'open', url: 'http://platform.deepseek.com/dsh/authorize' }", 'a plaintext non-loopback page'],
    ["{ type: 'platform-login', action: 'open', url: 'https://user:pass@platform.deepseek.com/' }", 'embedded userinfo'],
    ["{ type: 'platform-login', action: 'open', url: 'file:///C:/Windows/System32/calc.exe' }", 'a local file'],
    ["{ type: 'platform-login', action: 'open' }", 'a missing page'],
    ["{ type: 'platform-login', action: 'run', url: 'https://platform.deepseek.com/' }", 'an unknown action'],
    ["{ type: 'platform-login', action: 'close' }", 'a close without a focus decision'],
  ])('refuses a Platform sign-in request %s (%s)', async (event) => {
    const host = hostProcess(projectWithHost(`process.send(${event})`))
    await expect(host.start()).rejects.toThrow('invalid IPC event')
  })
})

describe('Anywhere account IPC', () => {
  const CALLBACK = 'http://127.0.0.1:43123/oauth/callback'

  function hostWithBridge(script: string, bridge: { login: (request: unknown) => void; reveal?: (file: string) => void }) {
    const runtime = projectWithHost(HTTP_HOST.replace("process.send({ type: 'ready'", `${script}; process.send({ type: 'ready'`))
    const host = new DesktopHostProcess(process.execPath, runtime, runtime, undefined, process.env, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, bridge as never)
    hosts.push(host)
    return host
  }

  it('hands sign-in pages and ended attempts to the shell', async () => {
    const url = 'https://tokens-anywhere.com/oauth/authorize/?state=fixture'
    const login = vi.fn()
    const host = hostWithBridge(`process.send({ type: 'anywhere-login', action: 'open', url: '${url}', callback: '${CALLBACK}' }); process.send({ type: 'anywhere-login', action: 'close', focus: false })`,
      { login, reveal: () => {} })
    await host.start()
    expect(login.mock.calls).toEqual([[{ action: 'open', url, callback: CALLBACK }], [{ action: 'close', focus: false }]])
  })

  it('asks the shell to show the account\'s local files', async () => {
    const reveal = vi.fn()
    const host = hostWithBridge("process.send({ type: 'anywhere-reveal', file: 'profile-config' }); process.send({ type: 'anywhere-reveal', file: 'credentials' })",
      { login: () => {}, reveal })
    await host.start()
    expect(reveal.mock.calls).toEqual([['profile-config'], ['credentials']])
  })

  it.each([
    [`{ type: 'anywhere-login', action: 'open', url: 'http://tokens-anywhere.com/oauth/authorize/', callback: '${CALLBACK}' }`, 'a plaintext non-loopback page'],
    [`{ type: 'anywhere-login', action: 'open', url: 'file:///C:/Windows/System32/calc.exe', callback: '${CALLBACK}' }`, 'a local file'],
    ["{ type: 'anywhere-login', action: 'open', url: 'https://tokens-anywhere.com/' }", 'no callback'],
    ["{ type: 'anywhere-login', action: 'open', url: 'https://tokens-anywhere.com/', callback: 'https://evil.example/oauth/callback' }", 'a callback off this computer'],
    ["{ type: 'anywhere-login', action: 'open', url: 'https://tokens-anywhere.com/', callback: 'http://127.0.0.1:43123/other' }", 'a callback on another path'],
    ["{ type: 'anywhere-login', action: 'close' }", 'a close without a focus decision'],
    ["{ type: 'anywhere-secret', requestId: 1, action: 'seal', value: 'ta_rt_secret' }", 'removed secret IPC event'],
    ["{ type: 'anywhere-reveal', file: '/etc/passwd' }", 'a path instead of a known file'],
  ])('refuses %s (%s)', async (event) => {
    const host = hostProcess(projectWithHost(`process.send(${event})`))
    await expect(host.start()).rejects.toThrow('invalid IPC event')
  })
})

describe('Host fatal line', () => {
  /** What the DSH runtime's fail-loud handler writes for one fatal process event. */
  function failLoudReport(event: 'unhandledRejection' | 'uncaughtException', error: Error): string {
    let written = ''
    const proc = Object.assign(new EventEmitter(), { stderr: { write(chunk: string) { written += chunk } }, exit: vi.fn() })
    const uninstall = installFailLoud('dsh', proc)
    try {
      proc.emit(event, error)
    } finally {
      uninstall()
    }
    expect(proc.exit).toHaveBeenCalledWith(1)
    return written
  }

  it('finds the line the DSH runtime prints when it fails loud, among other Host output (#1574)', () => {
    const report = failLoudReport('unhandledRejection', new Error('Call deadline exceeded'))
    expect(exitFatalLine(`remote-web-ui: relay lease claim failed\n${report}(node:28708) PromiseRejectionHandledWarning: Promise rejection was handled asynchronously (rejection id: 3804)\n`))
      .toBe('dsh: fatal load failure: Error: Call deadline exceeded')
    expect(exitFatalLine(failLoudReport('uncaughtException', new TypeError('listener failed'))))
      .toBe('dsh: fatal uncaught exception: TypeError: listener failed')
  })

  it('ignores output that only mentions a fatal failure and bounds a long line', () => {
    expect(exitFatalLine('plugin: fatal error: disk full\n[bridge] dsh: fatal load failure: quoted\n')).toBeUndefined()
    expect(exitFatalLine('')).toBeUndefined()
    const long = exitFatalLine(`dsh: fatal load failure: Error: ${'x'.repeat(2000)}\n`)
    expect(long).toHaveLength(1024)
    expect(long?.endsWith('…')).toBe(true)
  })
})

describe('Host control IPC timeouts', () => {
  it('records consecutive control timeouts and clears them once any IPC message arrives', async () => {
    const runtime = projectWithHost(`
      let count = 0
      process.send({ type: 'ready', url: 'http://127.0.0.1:3080/' })
      process.on('message', message => {
        if (message.type === 'hot-reload') {
          count++
          if (count === 1) {
            setTimeout(() => {
              process.send({ type: 'memory', rss: 1024, heapTotal: 1024, heapUsed: 512, external: 0, arrayBuffers: 0 })
            }, 100)
          }
          return
        }
        if (message.type === 'shutdown') process.send({ type: 'shutdown-complete' }, () => process.disconnect())
      })
    `)
    const host = hostProcess(runtime)
    await host.start()
    expect(host.controlTimeoutState()).toBeUndefined()
    await expect(host.hotReload(30)).rejects.toBeInstanceOf(DesktopHostControlTimeoutError)
    expect(host.controlTimeoutState()).toMatchObject({ operation: 'hot-reload', timeoutMs: 30, consecutiveCount: 1 })
    await expect.poll(() => host.controlTimeoutState()).toBeUndefined()
    await expect(host.hotReload(30)).rejects.toBeInstanceOf(DesktopHostControlTimeoutError)
    expect(host.controlTimeoutState()).toMatchObject({ operation: 'hot-reload', timeoutMs: 30, consecutiveCount: 1 })
    await expect(host.hotReload(30)).rejects.toBeInstanceOf(DesktopHostControlTimeoutError)
    expect(host.controlTimeoutState()).toMatchObject({ operation: 'hot-reload', timeoutMs: 30, consecutiveCount: 2 })
  })
})

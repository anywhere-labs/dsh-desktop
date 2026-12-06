#!/usr/bin/env node
/**
 * stdio ⇄ RPC bridge for ACP applications, scripts and automation tools.
 *
 * An ACP client starts this script and speaks newline-delimited JSON-RPC on
 * its stdin/stdout. The script reaches a running DSH that loaded the plugin
 * through the public RPC client (client.ts), opens one ACP connection on it
 * and forwards every message unchanged in both directions. Stdout carries
 * protocol messages only; diagnostics go to stderr.
 */

import { createNdjsonFramePeer, MultiplexedFrameServer, type AapClient, type AapHandler } from '@anywhere-labs/aap'
import { join } from 'node:path'
import { realpath } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import { withStartupLock } from './startup-lock.js'
import { cliLaunch } from './cli-launch.js'
import { readStartup, writePrivateJson } from './startup-settings.js'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import type { LogContext, LogLevel, RpcLogger } from 'meshcall'
import { applicationId, applications, selectApplication, applicationLaunch, runningApplications } from './applications.js'
import { desktopLaunch, startDesktop, waitForDsh, waitWhileRunning, type DesktopLaunch, type StartedDesktop } from './autostart.js'
import { connectDsh, DshAcpError, listInstances, type AcpMessage, type DshConnection } from './client.js'
import { defaultHome } from './paths.js'
import { peekStdioProtocol, type ProtocolMode } from './stdio-protocol.js'

interface Options { app?: string, home: string, instance?: string, protocol: ProtocolMode, check: boolean, list: boolean, start: boolean, startTimeout: number }

const PLUGIN = '@agents-anywhere/dsh-agent-bridge'
const DEFAULT_START_TIMEOUT = 90

const USAGE = `用法：dsh-agent-bridge [选项]

通过 stdio 将 ACP 或 AAP v0.1 应用、脚本和自动化工具连接到 DeepSeek Harness。
DSH 需要已启用插件 ${PLUGIN}。DSH Desktop 没有运行时，
根据面板的默认应用设置启动，等插件就绪后再连接。官方应用在 Windows 上
隐藏窗口启动，在 macOS 上会显示窗口。

选项：
  --protocol <auto|acp|aap>  选择 stdio 协议：auto（默认，按首帧自动识别 ACP / AAP）、acp 或 aap
  --app <应用>               固定应用：next、beta、official 或面板中的应用 ID
  --instance <id>        连接指定的 DSH 实例（实例 ID 或其前缀）
  --list                 列出可以连接的 DSH 实例
  --check                只检查连接，打印实例信息后退出
  --no-start             DSH 没有运行时直接报错，不启动它
  --start-timeout <秒>   启动 DSH 后最多等待多少秒（默认 ${DEFAULT_START_TIMEOUT}）
  --home <目录>          读取其他位置的实例记录（默认 ~/.agents-anywhere/dsh-acp）
  --version              显示插件版本
  -h, --help             显示帮助
`

/** The plugin version, as `--version` prints it; the package resolves itself. */
function version(): string {
  try { return String(createRequire(import.meta.url)(`${PLUGIN}/package.json`).version) } catch { return '0.0.0' }
}

function fail(message: string): never {
  process.stderr.write(`dsh-agent-bridge: ${message}\n`)
  process.exit(1)
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = { home: defaultHome(), protocol: 'auto', check: false, list: false, start: true, startTimeout: DEFAULT_START_TIMEOUT }
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    const value = () => {
      const next = argv[++index]
      if (next === undefined || next.startsWith('--')) fail(`${argument} 需要一个参数`)
      return next
    }
    if (argument === '-h' || argument === '--help') { process.stdout.write(USAGE); process.exit(0) }
    // One line, the version alone: ACP clients read the last line of `--version` as the agent's version.
    else if (argument === '--version') { process.stdout.write(`${version()}\n`); process.exit(0) }
    else if (argument === '--protocol') {
      const mode = value().toLowerCase()
      if (mode !== 'auto' && mode !== 'acp' && mode !== 'aap') fail(`未知协议 ${mode}，仅支持 auto、acp 或 aap`)
      options.protocol = mode
    }
    else if (argument === '--check') options.check = true
    else if (argument === '--list') options.list = true
    else if (argument === '--no-start') options.start = false
    else if (argument === '--start-timeout') {
      const seconds = Number(value())
      if (!Number.isFinite(seconds) || seconds <= 0) fail('--start-timeout 需要一个正数（秒）')
      options.startTimeout = seconds
    }
    else if (argument === '--app') options.app = value()
    else if (argument === '--instance') options.instance = value()
    else if (argument === '--home') options.home = value()
    else fail(`未知选项 ${argument}，运行 --help 查看用法`)
  }
  return options
}

/** MeshCall diagnostics stay on stderr, and only when asked for. */
class StderrLogger implements RpcLogger {
  constructor(private readonly verbose: boolean, private readonly context: LogContext = {}) {}
  bind(context: LogContext): RpcLogger { return new StderrLogger(this.verbose, { ...this.context, ...context }) }
  log(level: LogLevel, message: string, ...args: unknown[]): void {
    if (!this.verbose && level !== 'error') return
    process.stderr.write(`dsh-agent-bridge [${level}] ${message} ${args.map(arg => arg instanceof Error ? arg.message : JSON.stringify(arg)).join(' ')}\n`)
  }
  debug(message: string, ...args: unknown[]): void { this.log('debug', message, ...args) }
  info(message: string, ...args: unknown[]): void { this.log('info', message, ...args) }
  warning(message: string, ...args: unknown[]): void { this.log('warning', message, ...args) }
  error(message: string, ...args: unknown[]): void { this.log('error', message, ...args) }
}

const logger = new StderrLogger(Boolean(process.env.DSH_ACP_DEBUG))

// Guard against any late unhandled rejection ending the editor's agent process (meshcall 0.5.0
// fixed #1574 upstream, kept here as a process-level safety net since every path awaits its errors).
process.on('unhandledRejection', reason => {
  process.stderr.write(`dsh-agent-bridge: 忽略了一个未处理的异步错误：${reason instanceof Error ? reason.message : String(reason)}\n`)
})

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The newest live instance that proves itself; the reason in Chinese when there is none. */
async function connect(options: Options): Promise<DshConnection> {
  const [settings, apps] = await Promise.all([readStartup(options.home), applications(options.home)])
  const target = selectApplication(apps, options.app, settings.defaultApp)
  const scoped = target ? settings.applications?.[target.id] : undefined
  if (!process.argv.includes('--start-timeout')) options.startTimeout = settings.timeoutSeconds
  const route = target && scoped?.mode === 'cli' ? { ...target, dshHome: scoped.dshHome,
    profileDirectory: await realpath(join(scoped.dshHome, 'profiles', scoped.profile)),
    id: applicationId(target.launcher.runtime, scoped.dshHome, await realpath(join(scoped.dshHome, 'profiles', scoped.profile))) } : target
  let strict = Boolean(options.app)
  let profileDirectory: string | undefined
  const attempt = () => connectDsh({ home: options.home, peerId: `dsh-acp-stdio-${process.pid}`, logger,
    ...(route && !profileDirectory ? { application: route, strictApplication: strict } : {}),
    ...(options.instance === undefined ? {} : { instance: options.instance }),
    ...(profileDirectory ? { profileDirectory } : {}) })
  try { return await attempt() } catch (error) {
    if (!options.start || options.check || options.instance !== undefined || !settings.enabled
      || !(error instanceof DshAcpError) || error.code !== 'no-instance') failConnect(error, options)
  }
  return withStartupLock(options.home, options.startTimeout * 1000, async () => {
    try { return await attempt() } catch (error) {
      if (!(error instanceof DshAcpError) || error.code !== 'no-instance') throw error
    }
    // Even a pinned editor must not open a second DSH beside another running application.
    const live = await listInstances({ home: options.home })
    if (live.length || (await runningApplications(apps)).length) {
      process.stderr.write('dsh-agent-bridge: DSH 已运行，等待目标插件就绪；不会启动第二个应用。\n')
      // An app that was still quitting counted as running: once no DSH runs, start one rather than wait out the timeout.
      const stillRunning = async () => {
        if ((await listInstances({ home: options.home })).length) return true
        // Processes that cannot be listed may include a DSH: keep waiting rather than start a second one.
        try { return (await runningApplications(apps)).length > 0 } catch { return true }
      }
      const connection = await waitWhileRunning(attempt, error => error instanceof DshAcpError, stillRunning,
        { timeoutMs: options.startTimeout * 1000 })
      if (connection) return connection
      process.stderr.write('dsh-agent-bridge: 运行中的 DSH 已退出，改为启动。\n')
    }
    // A legacy CLI setting without an application/data-directory binding must not inherit the last writer's home.
    if (settings.mode === 'cli' && !scoped) throw new Error('Please select and save the startup application in the ACP panel again')
    if (!target && settings.defaultApp) throw new Error('默认应用已不可用，请打开另一个 DSH 并在 ACP 面板选择默认应用。')
    const launch = target ? scoped?.mode === 'cli'
      ? await cliLaunch(target.launcher.runtime, process.platform, scoped.dshHome, scoped.profile)
      : applicationLaunch(target)
      : desktopLaunch(process.execPath, process.platform, Boolean(process.versions.electron))
    if (!launch) throw new Error('没有找到正在运行的 DSH。请打开 DSH 并启用 ACP 插件。')
    strict = Boolean(target)
    if (target && scoped?.mode === 'cli') profileDirectory = await realpath(join(scoped.dshHome, 'profiles', scoped.profile))
    if (target && !target.background && scoped?.mode !== 'cli' && !launch.hiddenStart) process.stderr.write('dsh-agent-bridge: 官方桌面端启动时可能显示窗口。\n')
    return startAndConnect(options, launch, attempt)
  })
}

/** Start DSH Desktop in the background and connect once the plugin in it is ready. */
async function startAndConnect(options: Options, launch: DesktopLaunch, attempt: () => Promise<DshConnection>): Promise<DshConnection> {
  const record = (ok: boolean, message: string) => writePrivateJson(options.home, 'last-start.json', { at: new Date().toISOString(), ok, message }).catch(() => {})
  process.stderr.write(`dsh-agent-bridge: 没有正在运行的 DSH，正在后台启动 ${launch.name}，最多等待 ${options.startTimeout} 秒…\n`)
  let started: StartedDesktop
  try {
    started = await startDesktop(launch)
  } catch (error) {
    await record(false, `Cannot start ${launch.name}: ${errorText(error)}`)
    throw new Error(`无法启动 ${launch.name}：${errorText(error)}。请手动打开 DSH，并在 DSH 中启用插件 ${PLUGIN}。`)
  }
  if (started.notHidden !== undefined) process.stderr.write(`dsh-agent-bridge: 无法隐藏启动 ${launch.name}（${started.notHidden}），已直接启动，可能显示窗口。\n`)
  try {
    const connection = await waitForDsh(attempt, error => error instanceof DshAcpError, { timeoutMs: options.startTimeout * 1_000 })
    await record(true, `${launch.name}: ACP connected`)
    return connection
  } catch (error) {
    if (launch.environment?.ELECTRON_RUN_AS_NODE === '1') started.child?.kill('SIGTERM')
    await record(false, `${launch.name}: ACP did not become ready within ${options.startTimeout}s`)
    if (error instanceof DshAcpError && error.code === 'no-instance') {
      throw new Error(`已启动 ${launch.name}，但 ${options.startTimeout} 秒内没有等到插件就绪。请打开 ${launch.name} 查看：`
        + `当前 Profile 需要启用插件 ${PLUGIN}；DSH 正在首次设置、恢复或升级时，请先完成。`)
    }
    throw new Error(`无法连接 ${launch.name}：${errorText(error)}`)
  }
}

function failConnect(error: unknown, options: Options): never {
  if (!(error instanceof DshAcpError)) fail(`无法连接 DSH：${errorText(error)}`)
  if (error.code === 'no-instance') {
    fail(options.instance === undefined
      ? `没有找到正在运行的 DSH。请启动 DSH，并在 DSH 中启用插件 ${PLUGIN}。`
      : `没有找到实例 ${options.instance}，运行 --list 查看可以连接的实例。`)
  }
  const last = error.failures.at(-1)
  fail(`无法连接 DSH：${last?.reason === 'unproven' ? `实例 ${last.instanceId} 无法证明身份，已跳过` : errorText(last?.error ?? error)}`)
}

async function list(options: Options): Promise<void> {
  const records = await listInstances({ home: options.home })
  if (!records.length) { process.stdout.write('没有正在运行的 DSH 实例。\n'); return }
  for (const record of records) {
    process.stdout.write(`${record.instanceId}  pid ${record.pid}  启动于 ${record.startedAt}  DSH ${record.runtimeVersion ?? '未知'}  插件 ${record.bridgeVersion}\n`)
  }
}

async function write(line: string): Promise<void> {
  if (!process.stdout.write(line)) await once(process.stdout, 'drain')
}

const PARSE_ERROR = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }

/** Forward messages until either side ends. Resolves with the process exit code. */
async function forward(connection: DshConnection, input: NodeJS.ReadableStream): Promise<number> {
  const call = connection.openAcpCall()
  let serverEnded = false
  const output = (async () => {
    for await (const message of call) await write(`${JSON.stringify(message)}\n`)
  })().then(() => { serverEnded = true }, (error: unknown) => {
    serverEnded = true
    process.stderr.write(`dsh-agent-bridge: DSH 连接中断：${errorText(error)}\n`)
    throw error
  })
  const lines = createInterface({ input, crlfDelay: Infinity })
  // DSH ending the call ends the agent: stop reading so the client sees EOF.
  void output.finally(() => lines.close()).catch(() => undefined)
  try {
    for await (const line of lines) {
      if (serverEnded) break
      if (!line.trim()) continue
      let message: unknown
      try { message = JSON.parse(line) } catch { await write(`${JSON.stringify(PARSE_ERROR)}\n`); continue }
      if (message === null || typeof message !== 'object' || Array.isArray(message)) {
        await write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } })}\n`)
        continue
      }
      await call.send(message as AcpMessage)
    }
    if (!serverEnded) await call.closeSend()
  } catch (error) {
    if (!serverEnded) process.stderr.write(`dsh-agent-bridge: 发送失败：${errorText(error)}\n`)
  }
  try {
    await output
    return 0
  } catch {
    return 1
  }
}

/** Adapt an `AapClient` into an `AapHandler` so stdio NDJSON frames proxy cleanly to DSH over MeshCall. */
function clientAsAapHandler(client: AapClient): AapHandler {
  return {
    getAgents: (_params, ctx) => client.getAgents(ctx),
    watchAgents: (_params, ctx) => client.watchAgents(ctx),
    authenticate: (params, ctx) => client.authenticate(params, ctx),
    inspectContext: (params, ctx) => client.inspectContext(params, ctx),
    getSessions: (params, ctx) => client.getSessions(params, ctx),
    watchSessions: (params, ctx) => client.watchSessions(params, ctx),
    getSession: (params, ctx) => client.getSession(params.session_id, ctx),
    createSession: (params, ctx) => client.createSession(params, ctx),
    renameSession: (params, ctx) => client.renameSession(params.session_id, params.title, ctx),
    deleteSession: (params, ctx) => client.deleteSession(params.session_id, ctx),
    forkSession: (params, ctx) => client.forkSession(params, ctx),
    rewindSession: (params, ctx) => client.rewindSession(params, ctx),
    runSessionAction: (params, ctx) => client.runSessionAction(params, ctx),
    getSnapshot: (params, ctx) => client.getSnapshot(params, ctx),
    getTimeline: (params, ctx) => client.getTimeline(params, ctx),
    watchSession: (params, ctx) => client.watchSession(params, ctx),
    send: (params, ctx) => client.send(params, ctx),
    cancelQueued: (params, ctx) => client.cancelQueued(params.session_id, params.queue_id, ctx),
    promoteQueued: (params, ctx) => client.promoteQueued(params, ctx),
    interrupt: (params, ctx) => client.interrupt(params.session_id, params.slot_id, ctx),
    setSelections: (params, ctx) => client.setSelections(params.session_id, params.values, ctx),
    runCommand: (params, ctx) => client.runCommand(params, ctx),
    interact: (params, ctx) => client.interact(params, ctx),
    getSlot: (params, ctx) => client.getSlot(params, ctx),
    watchSlot: (params, ctx) => client.watchSlot(params, ctx),
  }
}

/**
 * Forward AAP v0.1 NDJSON frames on stdin/stdout to the running DSH over MeshCall.
 * Closing stdin or cancelling a stream only detaches local watchers and never interrupts running DSH turns.
 */
async function forwardAap(connection: DshConnection, input: Readable, onCleanup: (fn: () => Promise<void>) => void): Promise<number> {
  if (!connection.info.aap) {
    process.stderr.write(`dsh-agent-bridge: 当前连接的 DSH 插件（${connection.info.bridgeVersion}）不支持 AAP 协议。\n`)
    return 1
  }
  const aapClient = connection.openAapClient()
  const peer = createNdjsonFramePeer(input, process.stdout)
  let resolveClosed!: () => void
  const closed = new Promise<void>(resolve => { resolveClosed = resolve })
  peer.onClose(resolveClosed)
  const server = new MultiplexedFrameServer(peer, clientAsAapHandler(aapClient))
  onCleanup(async () => {
    await server.close().catch(() => undefined)
    await aapClient.close().catch(() => undefined)
  })
  await closed
  await server.close().catch(() => undefined)
  await aapClient.close().catch(() => undefined)
  return 0
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  if (options.list) { await list(options); return }
  const connection = await connect(options)
  if (options.check) {
    process.stdout.write(`${JSON.stringify({ instanceId: connection.record.instanceId, ...connection.info }, null, 2)}\n`)
    await connection.close()
    return
  }
  let cleanup: (() => Promise<void>) | undefined
  let stopReplay: (() => void) | undefined
  const peekAbort = new AbortController()
  const stop = () => {
    peekAbort.abort()
    stopReplay?.()
    void (async () => {
      await cleanup?.().catch(() => undefined)
      await connection.close().catch(() => undefined)
    })().finally(() => process.exit(0))
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  let code = 0
  if (options.protocol === 'aap') {
    code = await forwardAap(connection, process.stdin, fn => { cleanup = fn })
  } else if (options.protocol === 'acp') {
    code = await forward(connection, process.stdin)
  } else {
    const detected = await peekStdioProtocol(process.stdin, peekAbort.signal)
    if (detected) {
      stopReplay = detected.stop
      try {
        code = detected.protocol === 'aap'
          ? await forwardAap(connection, detected.stream, fn => { cleanup = fn })
          : await forward(connection, detected.stream)
      } finally {
        detected.stop()
      }
    }
  }
  await connection.close().catch(() => undefined)
  process.exit(code)
}

main().catch((error: unknown) => fail(errorText(error)))

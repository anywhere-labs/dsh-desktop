/**
 * Plugin lifecycle: serve the RPC endpoint inside the DSH process, publish the
 * endpoint record and launcher, and close every ACP connection on unload.
 */

import { PROTOCOL_VERSION, type Stream } from '@agentclientprotocol/sdk'
import { AAP_PROTOCOL_VERSION } from '@anywhere-labs/aap'
import { AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE, createAapMeshServices } from '@anywhere-labs/aap/meshcall'
import type { Context } from '@deepseek-ai/cordis'
import {
  MeshCallServer, PermissionDeniedError, type LogContext, type LogLevel, type RpcLogger, type ServerInterceptor,
} from 'meshcall'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { fileURLToPath } from 'node:url'
import { DshAapHandler } from './aap/handler.js'
import { startAapLocalTransports, type AapLocalTransportsHandle } from './aap/local-transports.js'
import { AcpConnection } from './acp/connection.js'
import { DshHost } from './host/dsh-host.js'
import { InteractionHub } from './host/interactions.js'
import type { Log } from './host/log.js'
import { CONTRACT_VERSION, PROTOCOL, TOKEN_METADATA, type AapEndpointInfo, type BridgeInfo } from './contract.js'
import { processAlive, readRecords, writeRecord, type EndpointRecord } from './endpoint.js'
import { applications, identifyApplication, registerApplication, unregisterApplication, type Application } from './applications.js'
import { withdrawLauncher, writeLauncher, type LauncherTarget } from './launcher.js'
import { endpointName, homeSocket, pipeEndpoint, RPC_SERVICE, type LocalEndpoint } from './paths.js'
import { AcpRpcService, sameToken, type AcpServer } from './rpc.js'
import type { ConnectionState } from './management-contract.js'

function packageVersion(specifier: string): string | undefined {
  try { return String(createRequire(import.meta.url)(specifier).version) || undefined } catch { return undefined }
}

/** The host resolves this peer to its own copy, so it reports the running DSH release. */
const RUNTIME_VERSION = packageVersion('@deepseek-ai/dsh-typert-protocol/package.json')
const BRIDGE_VERSION = packageVersion('@agents-anywhere/dsh-agent-bridge/package.json') ?? '0.0.0'

/** MeshCall diagnostics through the plugin log; request content is never logged. */
class BridgeRpcLogger implements RpcLogger {
  constructor(private readonly sink: Log) {}
  bind(_context: LogContext): RpcLogger { return this }
  log(level: LogLevel, message: string): void {
    if (level === 'error') this.sink.warn(`agent-bridge rpc: ${message}`)
    else if (level === 'warning') this.sink.info(`agent-bridge rpc: ${message}`)
  }
  debug(): void {}
  info(): void {}
  warning(message: string): void { this.log('warning', message) }
  error(message: string): void { this.log('error', message) }
}

/**
 * A directory only this user can enter. A symbolic link, a non-directory or a
 * directory owned by someone else is refused, never followed or changed.
 */
async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') return
  const info = await lstat(path)
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) {
    throw new Error(`ACP endpoint directory is not a directory owned by this user: ${path}`)
  }
  if ((info.mode & 0o077) !== 0) await chmod(path, 0o700)
}

/** Fresh directories this plugin makes for sockets whose home path is too long. */
const TEMPORARY_PREFIX = 'aa-dsh-acp-'
function temporarySocketDirectory(socket: string): string | undefined {
  const directory = dirname(socket)
  return dirname(directory) === tmpdir() && basename(directory).startsWith(TEMPORARY_PREFIX) ? directory : undefined
}

export interface BridgeOptions {
  /** Where endpoint records, sockets and the launcher live. */
  home: string
  /** Whether to expose loopback-only AAP WebSocket & HTTP+SSE transports on 127.0.0.1 (default: false). */
  aapLocalHttp?: boolean
  /** Loopback port for local AAP WebSocket & HTTP+SSE transports (`0` = ephemeral). */
  aapLocalPort?: number
}

const AAP_BASE_SERVICES = [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE] as const

export class AcpBridge implements AcpServer {
  private readonly host: DshHost
  private readonly hub: InteractionHub
  readonly aap: DshAapHandler
  private readonly connections = new Set<AcpConnection>()
  private revision = 0
  private readonly statusInstanceId = randomUUID()
  private readonly listeners = new Set<() => void>()
  private server: MeshCallServer | undefined
  private localTransports: AapLocalTransportsHandle | undefined
  private published: { path: string, endpoint: LocalEndpoint } | undefined
  /** The app this instance runs in, once it was identified. */
  private applicationId: string | undefined
  /** What the launcher written by this instance runs, once it was written. */
  private launcher: { instanceId: string, target: LauncherTarget } | undefined
  private closed = false
  private starting: Promise<void> | undefined

  constructor(ctx: Context, private readonly options: BridgeOptions, private readonly log: Log) {
    this.host = new DshHost(ctx, log)
    this.hub = new InteractionHub(ctx, log)
    this.aap = new DshAapHandler(this.host, this.hub, log, {
      ...(RUNTIME_VERSION ? { runtimeVersion: RUNTIME_VERSION } : {}),
      bridgeVersion: BRIDGE_VERSION,
      onActivityChanged: this.changed,
    })
    ctx.on('commands/change', () => { for (const connection of this.connections) connection.refreshCommands() }, { global: true })
  }

  aapEndpointInfo(): AapEndpointInfo {
    const local = this.localTransports
    return {
      protocolVersion: AAP_PROTOCOL_VERSION,
      services: AAP_BASE_SERVICES,
      ...(local ? { wsUrl: local.wsUrl, httpUrl: local.httpUrl } : {}),
    }
  }

  get aapLocalHttpEnabled(): boolean {
    return Boolean(this.options.aapLocalHttp)
  }

  info(): BridgeInfo {
    return {
      protocol: PROTOCOL, version: CONTRACT_VERSION, acpProtocolVersion: PROTOCOL_VERSION,
      bridgeVersion: BRIDGE_VERSION, ...(RUNTIME_VERSION ? { runtimeVersion: RUNTIME_VERSION } : {}),
      pid: process.pid, connections: this.connections.size, followed: this.hub.size, interactions: this.hub.available,
      aap: this.aapEndpointInfo(),
    }
  }

  get ready(): boolean { return this.published !== undefined && !this.closed }

  connectionState(): ConnectionState {
    const clients = [...this.connections].map(connection => connection.details())
    const aapStats = this.aap.stats()
    return {
      instanceId: this.statusInstanceId,
      revision: this.revision,
      ready: this.ready,
      connections: clients.length,
      sessions: new Set(clients.flatMap(client => client.sessions.map(session => session.id))).size,
      clients,
      aap: {
        wsConnections: this.localTransports?.wsConnections ?? 0,
        activeWatchers: aapStats.activeWatchers,
        trackedSessions: aapStats.trackedSessions,
      },
    }
  }

  onConnectionsChanged(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private changed = (): void => {
    this.revision++
    for (const listener of this.listeners) {
      try { listener() } catch (error) { this.log.debug('agent-bridge: status listener failed', error) }
    }
  }

  async repairLauncher(): Promise<void> {
    if (!this.launcher || !this.ready) throw new Error('ACP is not ready')
    await writeLauncher(this.options.home, this.launcher.target)
  }

  async serve(stream: Stream, signal: AbortSignal): Promise<void> {
    if (this.closed) throw new Error('The ACP bridge is closing.')
    const connection = new AcpConnection(this.host, this.hub, this.log, { version: BRIDGE_VERSION }, this.changed)
    this.connections.add(connection)
    this.changed()
    const onAbort = () => { void connection.close().catch(error => this.log.debug('agent-bridge: connection close failed', error)) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      await connection.serve(stream)
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.connections.delete(connection)
      this.changed()
    }
  }

  start(): Promise<void> {
    return this.starting ??= this.open()
  }

  private async open(): Promise<void> {
    const home = this.options.home
    await privateDirectory(home)
    await this.removeStale()
    const instanceId = randomUUID()
    const token = randomBytes(32).toString('base64url')
    let endpoint: LocalEndpoint
    if (process.platform === 'win32') endpoint = pipeEndpoint(instanceId)
    else {
      const preferred = homeSocket(home, instanceId)
      if (preferred) {
        await privateDirectory(dirname(preferred))
        await rm(preferred, { force: true })
        endpoint = { unixPath: preferred }
      } else {
        // mkdtemp creates a new 0700 directory, so nobody can prepare it in advance.
        endpoint = { unixPath: join(await mkdtemp(join(tmpdir(), TEMPORARY_PREFIX)), `${endpointName(instanceId)}.sock`) }
      }
    }
    const tokenInterceptor: ServerInterceptor = async (context, _request, next) => {
      if (!(context.service === RPC_SERVICE && context.method === 'hello')) {
        if (!sameToken(context.metadata[TOKEN_METADATA], token)) {
          throw new PermissionDeniedError('A valid endpoint token is required; read it from the endpoint record.')
        }
      }
      return next()
    }
    const server = new MeshCallServer({
      services: [new AcpRpcService(this, token), ...createAapMeshServices(this.aap)],
      interceptors: [tokenInterceptor],
      ...endpoint, instanceId,
      accessLog: false, logger: new BridgeRpcLogger(this.log),
    })
    await server.start()
    if (this.closed) { await server.close().catch(() => undefined); return }
    this.server = server
    if ('unixPath' in endpoint) await chmod(endpoint.unixPath, 0o600).catch(() => undefined)
    if (this.options.aapLocalHttp) {
      const local = await startAapLocalTransports(this.aap, {
        token,
        ...(this.options.aapLocalPort !== undefined ? { port: this.options.aapLocalPort } : {}),
        onConnectionsChanged: this.changed,
      })
      if (this.closed) {
        await local.close().catch(() => undefined)
        return
      }
      this.localTransports = local
      this.log.info(`agent-bridge: local AAP transports listening at ${local.wsUrl} and ${local.httpUrl}`)
    }
    // DSH Desktop runs its host with ELECTRON_RUN_AS_NODE=1, which proves its binary allows
    // Node mode. Any other Electron host could start a second app instead: use Node from PATH.
    const electron = Boolean(process.versions.electron)
    const runtime = electron && process.env.ELECTRON_RUN_AS_NODE !== '1' ? 'node' : process.execPath
    const launcher: LauncherTarget = {
      runtime, electron: electron && runtime === process.execPath,
      script: fileURLToPath(new URL('./stdio.js', import.meta.url)), home, dshHome: resolveDshHome(),
    }
    const application = await this.register(launcher)
    const record: EndpointRecord = {
      version: CONTRACT_VERSION, protocol: 'meshcall', service: RPC_SERVICE, instanceId, pid: process.pid,
      startedAt: new Date().toISOString(), endpoint, token, bridgeVersion: BRIDGE_VERSION, profileDirectory: process.cwd(),
      ...(RUNTIME_VERSION ? { runtimeVersion: RUNTIME_VERSION } : {}), launcher, ...(application ? { application } : {}),
      aap: this.aapEndpointInfo(),
    }
    this.published = { path: await writeRecord(home, record), endpoint }
    const path = await writeLauncher(home, launcher)
    this.launcher = { instanceId, target: launcher }
    this.changed()
    this.log.info(`agent-bridge: ACP clients can start ${path}`)
  }

  /**
   * Register the app this DSH runs in, for connections to prefer and editors to start. Clients reach this DSH
   * without it, so a failure is only logged. The record names the app all the same: a registration from before
   * stays the one it belongs to.
   */
  private async register(launcher: LauncherTarget): Promise<Application | undefined> {
    let application: Application | undefined
    try {
      application = await identifyApplication(launcher, process.cwd(), BRIDGE_VERSION)
      if (!application) return undefined
      this.applicationId = application.id
      await registerApplication(this.options.home, application)
    } catch (error) {
      this.log.warn('agent-bridge: could not register this app for connections and automatic startup', error)
    }
    return application
  }

  /**
   * The plugin unloaded while DSH runs on (disabled, removed, uninstalled or reloaded): the launcher this
   * instance wrote has nothing behind it. Another running DSH that serves the plugin takes it over; otherwise it
   * is removed. Not called when DSH itself stops: the launcher then stays, to start DSH for the next editor.
   */
  async withdrawLauncher(): Promise<void> {
    const launcher = this.launcher
    if (!launcher) return
    this.launcher = undefined
    const others = (await readRecords(this.options.home)).map(stored => stored.record)
      .filter(record => record.instanceId !== launcher.instanceId && processAlive(record.pid))
    if (this.applicationId && !others.some(record => record.application?.id === this.applicationId)) {
      await unregisterApplication(this.options.home, this.applicationId)
    }
    const registered = await applications(this.options.home)
    const heirs = [...others, ...registered.map(app => ({ launcher: app.launcher }) as EndpointRecord)]
    const succession = await withdrawLauncher(this.options.home, launcher.target, heirs)
    if (succession.action === 'write') this.log.info(`agent-bridge: the launcher now runs ${succession.target.script}`)
    else if (succession.action === 'remove') this.log.info('agent-bridge: removed the launcher with the plugin')
  }

  /** Records left by DSH processes that exited without unloading the plugin. */
  private async removeStale(): Promise<void> {
    for (const { path, record } of await readRecords(this.options.home)) {
      if (processAlive(record.pid)) continue
      await rm(path, { force: true }).catch(() => undefined)
      if ('unixPath' in record.endpoint) await this.removeSocket(record.endpoint.unixPath)
    }
  }

  private async removeSocket(path: string): Promise<void> {
    await rm(path, { force: true }).catch(() => undefined)
    const temporary = temporarySocketDirectory(path)
    if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => undefined)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.changed()
    await this.starting?.catch(() => undefined)
    const published = this.published
    this.published = undefined
    if (published) await rm(published.path, { force: true }).catch(() => undefined)
    await Promise.allSettled([...this.connections].map(connection => connection.close()))
    const localTransports = this.localTransports
    this.localTransports = undefined
    await localTransports?.close().catch(error => this.log.debug('agent-bridge: local AAP transports close failed', error))
    this.aap.close()
    await this.server?.close().catch(error => this.log.debug('agent-bridge: RPC server close failed', error))
    if (published && 'unixPath' in published.endpoint) await this.removeSocket(published.endpoint.unixPath)
    await this.hub.close()
  }
}

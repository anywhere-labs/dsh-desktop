/**
 * Client for the plugin's local RPC, contract version 1 (see contract.ts),
 * published as `@agents-anywhere/dsh-agent-bridge/client`. It finds a running DSH
 * that loaded the plugin, has it prove that it wrote its endpoint record
 * before the token leaves this process, and opens ACP connections to it.
 * It needs Node.js and meshcall only, not DSH; the stdio launcher is built on it.
 *
 * Every ACP connection behaves as one editor connection: when it ends, the
 * prompts it started that are still running are cancelled and its queued
 * messages are withdrawn. A DSH restart ends every connection, and the next
 * DSH serves a new endpoint: connect again, `initialize`, then `session/load`
 * or `session/resume` the session to continue it.
 */

import type { AnyMessage, Stream } from '@agentclientprotocol/sdk'
import {
  AapClient, AapError, createWebSocketFramePeer, MultiplexedFrameClient,
  type AapTransportClient, type CallOptions as AapCallOptions, type RpcErrorShape,
} from '@anywhere-labs/aap'
import { connectMeshCall } from '@anywhere-labs/aap/meshcall'
import {
  MeshCallClient, type CallOptions as MeshCallOptions, type ClientInterceptor, type DuplexCallOptions, type MeshCallRpc,
  type RpcDuplex, type RpcLogger, type RpcStream,
} from 'meshcall'
import { randomBytes } from 'node:crypto'
import { WebSocket } from 'ws'
import { CONTRACT_VERSION, parseInfo, PROTOCOL, RPC_SERVICE, TOKEN_METADATA, type AapEndpointInfo, type BridgeInfo } from './contract.js'
import { processAlive, readRecords, validProof, type EndpointRecord } from './endpoint.js'
import { defaultHome, type LocalEndpoint } from './paths.js'

export { AapError, CONTRACT_VERSION, defaultHome, PROTOCOL, RPC_SERVICE, TOKEN_METADATA }
export type { AapClient, AapEndpointInfo, BridgeInfo, EndpointRecord, LocalEndpoint }

/** One ACP JSON-RPC message as the RPC carries it: a JSON object, never rewritten. */
export type AcpMessage = Record<string, unknown>

/** One ACP connection as the raw duplex call. Read DSH's messages while sending, or DSH stops sending. */
export interface AcpCall extends AsyncIterable<AcpMessage> {
  /** Send one message to DSH; rejects once the connection has ended. */
  send(message: AcpMessage): Promise<void>
  /** Send nothing more; DSH then ends this ACP connection. */
  closeSend(): Promise<void>
  /** End this ACP connection at once. */
  cancel(): Promise<void>
}

/** `no-instance`: no running DSH (matching `instance`) loaded the plugin. `unreachable`: every candidate failed. */
export type DshAcpErrorCode = 'no-instance' | 'unreachable'

/** Why one DSH instance was not used: it could not prove that it wrote its record, or the RPC failed. */
export interface InstanceFailure {
  instanceId: string
  reason: 'unproven' | 'error'
  error?: unknown
}

export class DshAcpError extends Error {
  /** Instances tried, in order, for `unreachable`. */
  readonly failures: readonly InstanceFailure[]

  constructor(readonly code: DshAcpErrorCode, message: string, failures: readonly InstanceFailure[] = [], options?: ErrorOptions) {
    super(message, options)
    this.name = 'DshAcpError'
    this.failures = failures
  }
}

export interface FindOptions {
  /** Where the endpoint records are; `~/.agents-anywhere/dsh-acp` of the operating-system user by default. */
  home?: string
}

/** Endpoint records of running DSH processes that loaded the plugin, newest first. Records of other contract versions are skipped. */
export async function listInstances(options: FindOptions = {}): Promise<EndpointRecord[]> {
  return (await readRecords(options.home ?? defaultHome())).map(stored => stored.record).filter(record => processAlive(record.pid))
}

export interface ConnectOptions extends FindOptions {
  /** An instance ID or a prefix of it. Without it, the newest instance that proves itself is used. */
  instance?: string
  /** Restrict a background launch to the selected Profile directory. */
  application?: import('./applications.js').Application
  strictApplication?: boolean
  profileDirectory?: string
  /** How long `hello` and `info` may take per instance, in milliseconds; 5000 by default. */
  timeoutMs?: number
  /** MeshCall peer ID, for diagnostics. */
  peerId?: string
  /** MeshCall's background diagnostics. */
  logger?: RpcLogger
}

export interface DshConnection {
  /** The endpoint record of the DSH this connection reached. */
  readonly record: EndpointRecord
  /** What the plugin reported when the connection was made. */
  readonly info: BridgeInfo
  /** What the plugin reports now. */
  fetchInfo(): Promise<BridgeInfo>
  /** Open one ACP connection as a stream for the ACP SDK: `client(...).connect(connection.openAcpStream())`. */
  openAcpStream(): Stream
  /** Open one ACP connection as the raw duplex call. */
  openAcpCall(): AcpCall
  /**
   * Open an AAP v0.1 client over this connection's MeshCall transport (token injected automatically).
   * Closing the returned AapClient does not close the shared DshConnection; call `DshConnection.close()` when done.
   */
  openAapClient(): AapClient
  /**
   * Open an authenticated AAP v0.1 client over the instance's loopback WebSocket endpoint.
   * Throws if local AAP HTTP/WebSocket transports are disabled on this DSH instance.
   */
  openAapWebSocket(options?: { signal?: AbortSignal }): Promise<AapClient>
  /**
   * Open an authenticated AAP v0.1 client over the instance's loopback Streamable HTTP+SSE endpoint.
   * Throws if local AAP HTTP/WebSocket transports are disabled on this DSH instance.
   */
  openAapHttpSse(): AapClient
  /** Close the RPC connection; every ACP connection opened through it ends. */
  close(): Promise<void>
}

const DEFAULT_TIMEOUT_MS = 5_000

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * A raw ACP call as an ACP SDK stream. A send after the connection ended rejects, which ends the
 * SDK connection and fails its pending requests instead of leaving them waiting.
 */
export function acpStream(call: AcpCall): Stream {
  const output = call[Symbol.asyncIterator]()
  return {
    readable: new ReadableStream<AnyMessage>({
      async pull(controller) {
        let next: IteratorResult<AcpMessage>
        try { next = await output.next() } catch (error) { controller.error(error); return }
        if (next.done) controller.close()
        else controller.enqueue(next.value as AnyMessage)
      },
      async cancel() { await call.cancel().catch(() => undefined) },
    }),
    writable: new WritableStream<AnyMessage>({
      async write(message) { await call.send(message as AcpMessage) },
      async close() { await call.closeSend() },
      async abort() { await call.cancel().catch(() => undefined) },
    }),
  }
}

/** Non-owning MeshCallRpc view over a shared MeshCallClient so `AapClient.close()` does not close the underlying connection. */
class SharedMeshCallRpc implements MeshCallRpc {
  constructor(private readonly rpc: MeshCallRpc) {}

  unary<Request, Response>(service: string, method: string, request: Request, options?: MeshCallOptions): Promise<Response> {
    return this.rpc.unary<Request, Response>(service, method, request, options)
  }

  serverStream<Request, Item>(service: string, method: string, request: Request, options?: MeshCallOptions): RpcStream<Item> {
    return this.rpc.serverStream<Request, Item>(service, method, request, options)
  }

  clientStream<Request, Item, Response>(
    service: string,
    method: string,
    request: Request,
    items: AsyncIterable<Item>,
    options?: MeshCallOptions,
  ): Promise<Response> {
    return this.rpc.clientStream<Request, Item, Response>(service, method, request, items, options)
  }

  duplex<Request, InputItem, OutputItem>(
    service: string,
    method: string,
    request: Request,
    options?: DuplexCallOptions,
  ): RpcDuplex<InputItem, OutputItem> {
    if (!this.rpc.duplex) throw new Error('Underlying MeshCall client does not support duplex calls.')
    return this.rpc.duplex<Request, InputItem, OutputItem>(service, method, request, options)
  }

  withOptions(options: MeshCallOptions): this {
    return new SharedMeshCallRpc(this.rpc.withOptions(options)) as this
  }

  async close(): Promise<void> {
    // Intentionally a no-op: DshConnection.close() owns the underlying MeshCallClient.
  }
}

/**
 * Connect an AAP v0.1 client to a local WebSocket endpoint with optional bearer token auth.
 */
export async function connectAapWebSocket(
  url: string,
  options: { token?: string, signal?: AbortSignal } = {},
): Promise<AapClient> {
  if (options.signal?.aborted) {
    throw new AapError('cancelled', 'WebSocket connection aborted before open')
  }
  const headers = options.token ? { Authorization: `Bearer ${options.token}` } : undefined
  const ws = new WebSocket(url, headers ? { headers } : undefined)
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      ws.off('open', onOpen)
      ws.off('error', onError)
      ws.off('unexpected-response', onUnexpectedResponse)
      options.signal?.removeEventListener('abort', onAbort)
    }
    const onOpen = () => { cleanup(); resolve() }
    const onError = (error: Error) => { cleanup(); reject(error) }
    const onUnexpectedResponse = (_req: unknown, res: { statusCode?: number, statusMessage?: string }) => {
      cleanup()
      ws.terminate()
      const status = res.statusCode ?? 0
      if (status === 401 || status === 403) {
        reject(new AapError('unauthenticated', `WebSocket upgrade rejected with HTTP ${status}`))
      } else {
        reject(new AapError('internal', `WebSocket upgrade rejected with HTTP ${status} ${res.statusMessage ?? ''}`.trim()))
      }
    }
    const onAbort = () => {
      cleanup()
      ws.terminate()
      reject(new AapError('cancelled', 'WebSocket connection aborted by caller'))
    }
    ws.once('open', onOpen)
    ws.once('error', onError)
    ws.once('unexpected-response', onUnexpectedResponse)
    options.signal?.addEventListener('abort', onAbort, { once: true })
  })
  const peer = createWebSocketFramePeer(ws)
  return new AapClient(new MultiplexedFrameClient(peer))
}

/**
 * Connect an AAP v0.1 client to a local Streamable HTTP+SSE endpoint with optional bearer token auth.
 */
export function connectAapHttpSse(baseUrl: string, options: { token?: string } = {}): AapClient {
  const normalizedBase = baseUrl.replace(/\/+$/u, '')
  const activeControllers = new Set<AbortController>()
  const authHeaders: Record<string, string> = options.token
    ? { Authorization: `Bearer ${options.token}` }
    : {}

  const parseErrorResponse = async (res: Response): Promise<AapError> => {
    try {
      const body = await res.json() as { ok?: boolean, error?: RpcErrorShape }
      if (body?.error && typeof body.error.code === 'string' && typeof body.error.message === 'string') {
        return AapError.fromShape(body.error)
      }
    } catch { /* non-JSON error body */ }
    if (res.status === 401 || res.status === 403) {
      return new AapError('unauthenticated', `HTTP ${res.status} ${res.statusText}`.trim())
    }
    return new AapError('internal', `HTTP ${res.status} ${res.statusText}`.trim())
  }

  const transport: AapTransportClient = {
    async unary<TRes>(method: string, params: Record<string, unknown>, callOptions?: AapCallOptions): Promise<TRes> {
      const ac = new AbortController()
      activeControllers.add(ac)
      const onCallerAbort = () => ac.abort()
      callOptions?.signal?.addEventListener('abort', onCallerAbort, { once: true })
      try {
        const res = await fetch(`${normalizedBase}/${encodeURIComponent(method)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify(params),
          signal: ac.signal,
        })
        if (!res.ok) throw await parseErrorResponse(res)
        const body = await res.json() as { ok: true, result: TRes } | { ok: false, error: RpcErrorShape }
        if (!body.ok) throw AapError.fromShape(body.error)
        return body.result
      } catch (error) {
        if (callOptions?.signal?.aborted) {
          throw new AapError('cancelled', 'HTTP request cancelled by caller')
        }
        throw AapError.fromUnknown(error)
      } finally {
        activeControllers.delete(ac)
        callOptions?.signal?.removeEventListener('abort', onCallerAbort)
      }
    },

    stream<TEv>(method: string, params: Record<string, unknown>, callOptions?: AapCallOptions): AsyncIterable<TEv> {
      return {
        async *[Symbol.asyncIterator](): AsyncGenerator<TEv> {
          const ac = new AbortController()
          activeControllers.add(ac)
          const onCallerAbort = () => ac.abort()
          if (callOptions?.signal) {
            if (callOptions.signal.aborted) {
              activeControllers.delete(ac)
              return
            }
            callOptions.signal.addEventListener('abort', onCallerAbort, { once: true })
          }
          try {
            const res = await fetch(`${normalizedBase}/${encodeURIComponent(method)}`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'text/event-stream',
                ...authHeaders,
              },
              body: JSON.stringify(params),
              signal: ac.signal,
            })
            if (!res.ok) throw await parseErrorResponse(res)
            if (!res.body) return
            const reader = res.body.getReader()
            const decoder = new TextDecoder()
            let buf = ''
            try {
              while (true) {
                const { value, done } = await reader.read()
                if (done) break
                buf += decoder.decode(value, { stream: true })
                let sepIdx: number
                while ((sepIdx = buf.indexOf('\n\n')) !== -1) {
                  const rawBlock = buf.slice(0, sepIdx)
                  buf = buf.slice(sepIdx + 2)
                  let eventType = 'message'
                  const dataLines: string[] = []
                  for (const line of rawBlock.split('\n')) {
                    if (line.startsWith(':')) continue
                    if (line.startsWith('event:')) eventType = line.slice(6).trim()
                    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
                  }
                  if (dataLines.length === 0) continue
                  const payload = JSON.parse(dataLines.join('\n')) as unknown
                  if (eventType === 'error') throw AapError.fromShape(payload as RpcErrorShape)
                  yield payload as TEv
                }
              }
            } finally {
              await reader.cancel().catch(() => undefined)
            }
          } catch (error) {
            if (ac.signal.aborted || callOptions?.signal?.aborted) return
            throw AapError.fromUnknown(error)
          } finally {
            activeControllers.delete(ac)
            callOptions?.signal?.removeEventListener('abort', onCallerAbort)
          }
        },
      }
    },

    async close(): Promise<void> {
      for (const ac of activeControllers) ac.abort()
      activeControllers.clear()
    },
  }

  return new AapClient(transport)
}

class Connection implements DshConnection {
  constructor(readonly record: EndpointRecord, readonly info: BridgeInfo, private readonly client: MeshCallClient, private readonly timeoutMs: number) {}

  async fetchInfo(): Promise<BridgeInfo> {
    return requireInfo(this.record, await this.client.unary<object, unknown>(RPC_SERVICE, 'info', {}, { timeoutMs: this.timeoutMs }))
  }

  openAcpCall(): AcpCall {
    return this.client.duplex<object, AcpMessage, AcpMessage>(RPC_SERVICE, 'connect', {}, {})
  }

  openAcpStream(): Stream {
    return acpStream(this.openAcpCall())
  }

  openAapClient(): AapClient {
    return connectMeshCall(new SharedMeshCallRpc(this.client), { instance: this.record.instanceId })
  }

  openAapWebSocket(options?: { signal?: AbortSignal }): Promise<AapClient> {
    const wsUrl = this.record.aap?.wsUrl ?? this.info.aap?.wsUrl
    if (!wsUrl) {
      throw new Error('Local AAP WebSocket transport is not enabled on this DSH instance (set aapLocalHttp: true in plugin config).')
    }
    return connectAapWebSocket(wsUrl, { token: this.record.token, ...(options?.signal ? { signal: options.signal } : {}) })
  }

  openAapHttpSse(): AapClient {
    const httpUrl = this.record.aap?.httpUrl ?? this.info.aap?.httpUrl
    if (!httpUrl) {
      throw new Error('Local AAP HTTP+SSE transport is not enabled on this DSH instance (set aapLocalHttp: true in plugin config).')
    }
    return connectAapHttpSse(httpUrl, { token: this.record.token })
  }

  async close(): Promise<void> {
    await this.client.close()
  }
}

function requireInfo(record: EndpointRecord, value: unknown): BridgeInfo {
  const info = parseInfo(value)
  if (!info) throw new Error(`Instance ${record.instanceId} answered info outside ${PROTOCOL} contract version ${CONTRACT_VERSION}.`)
  return info
}

/**
 * Connect to a running DSH: the newest instance first, then older ones when it does not answer
 * or cannot prove itself. The token is sent only after the proof checks out.
 */
export async function connectDsh(options: ConnectOptions = {}): Promise<DshConnection> {
  const { orderedInstances } = await import('./applications.js')
  const candidates = await listInstances(options)
  const records = (options.application ? orderedInstances(candidates, options.application, options.strictApplication) : candidates)
    .filter(record => options.instance === undefined || record.instanceId.startsWith(options.instance))
    .filter(record => options.profileDirectory === undefined || record.profileDirectory === options.profileDirectory)
  if (!records.length) {
    throw new DshAcpError('no-instance', options.instance === undefined
      ? 'No running DSH has loaded @agents-anywhere/dsh-agent-bridge.'
      : `No running DSH instance matches ${options.instance}.`)
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const failures: InstanceFailure[] = []
  for (const record of records) {
    // Only attach the endpoint token AFTER `hello` proof verification succeeds.
    let authorized = false
    const tokenInterceptor: ClientInterceptor = (info, next) => {
      if (authorized && !(info.service === RPC_SERVICE && info.method === 'hello')) {
        info.options = {
          ...info.options,
          metadata: { [TOKEN_METADATA]: record.token, ...info.options.metadata },
        }
      }
      return next(info)
    }
    // An endpoint belongs to one DSH process: once it is gone, connect again rather than wait for it.
    const client = new MeshCallClient(record.endpoint, options.peerId, {
      retry: false, reconnect: { enabled: false }, interceptors: [tokenInterceptor],
      ...(options.logger ? { logger: options.logger } : {}),
    })
    try {
      const nonce = randomBytes(24).toString('base64url')
      const hello = await client.unary<object, { proof?: unknown }>(RPC_SERVICE, 'hello', { nonce }, { timeoutMs })
      if (!validProof(record.token, nonce, hello.proof)) {
        failures.push({ instanceId: record.instanceId, reason: 'unproven' })
        await client.close().catch(() => undefined)
        continue
      }
      authorized = true
      const info = requireInfo(record, await client.unary<object, unknown>(RPC_SERVICE, 'info', {}, { timeoutMs }))
      return new Connection(record, info, client, timeoutMs)
    } catch (error) {
      failures.push({ instanceId: record.instanceId, reason: 'error', error })
      await client.close().catch(() => undefined)
    }
  }
  const summary = failures.map(failure => `${failure.instanceId}: ${failure.reason === 'unproven'
    ? 'could not prove that it wrote its endpoint record' : describe(failure.error)}`).join('; ')
  throw new DshAcpError('unreachable', `No running DSH could be used (${summary}).`, failures, { cause: failures.at(-1)?.error })
}

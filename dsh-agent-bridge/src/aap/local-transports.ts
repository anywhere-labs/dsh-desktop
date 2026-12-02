/**
 * Opt-in loopback-only local AAP v0.1 transports: WebSocket and Streamable HTTP+SSE.
 *
 * Security boundaries enforced on every HTTP request and WebSocket upgrade:
 * 1. Binds strictly to `127.0.0.1` (never `0.0.0.0` or wildcard interfaces).
 * 2. Validates the `Host` header against loopback (`127.0.0.1`, `localhost`, `[::1]`)
 *    matching the bound port to block DNS rebinding attacks.
 * 3. Rejects requests carrying an `Origin` header (unless explicitly allowlisted)
 *    to block cross-site browser access and Cross-Site WebSocket Hijacking (CSWSH).
 * 4. Requires the per-instance endpoint token via `Authorization: Bearer <token>`
 *    or `X-AA-Token: <token>`, verified in constant time via `sameToken`.
 */

import {
  AapError,
  createHttpSseListener,
  createWebSocketFramePeer,
  MultiplexedFrameServer,
  type AapHandler,
} from '@anywhere-labs/aap'
import * as http from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { sameToken } from '../rpc.js'

const BASE_PATH = '/v0.1'
const WS_PATH = `${BASE_PATH}/ws`
const DEFAULT_HEARTBEAT_MS = 15_000
const DEFAULT_PING_MS = 25_000

export interface AapLocalTransportsOptions {
  /** Per-instance secret token shared with EndpointRecord. */
  token: string
  /** Loopback port to bind (`0` selects an ephemeral OS-assigned port). */
  port?: number
  /** Optional SSE heartbeat comment interval in milliseconds. */
  heartbeatIntervalMs?: number
  /** Optional WebSocket ping keepalive interval in milliseconds. */
  pingIntervalMs?: number
  /** Optional exact `Origin` values allowed to connect (empty by default). */
  allowedOrigins?: readonly string[]
  /** Invoked whenever the active WebSocket connection count changes. */
  onConnectionsChanged?: () => void
}

export interface AapLocalTransportsHandle {
  readonly host: '127.0.0.1'
  readonly port: number
  readonly wsUrl: string
  readonly httpUrl: string
  readonly wsConnections: number
  close(): Promise<void>
}

export function isLoopbackHostHeader(hostHeader: string | undefined, boundPort: number): boolean {
  if (!hostHeader) return false
  const trimmed = hostHeader.trim()
  if (!trimmed) return false

  let hostPart: string
  let portPart: string | undefined

  if (trimmed.startsWith('[')) {
    const match = /^\[([^\]]+)\](?::(\d+))?$/u.exec(trimmed)
    if (!match) return false
    hostPart = match[1]!.toLowerCase()
    portPart = match[2]
    if (hostPart !== '::1') return false
  } else {
    const match = /^([^:\s]+)(?::(\d+))?$/u.exec(trimmed)
    if (!match) return false
    hostPart = match[1]!.toLowerCase()
    portPart = match[2]
    if (hostPart !== '127.0.0.1' && hostPart !== 'localhost') return false
  }

  if (portPart === undefined) return boundPort === 80
  const parsedPort = Number(portPart)
  return Number.isInteger(parsedPort) && parsedPort === boundPort
}

export function isAllowedOriginHeader(
  originHeader: string | string[] | undefined,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  if (originHeader === undefined) return true
  if (Array.isArray(originHeader)) return false
  return allowedOrigins.has(originHeader)
}

export function extractPresentedToken(headers: http.IncomingHttpHeaders): string | undefined {
  const auth = headers.authorization
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(\S+)$/iu.exec(auth.trim())
    if (match?.[1]) return match[1]
  }
  const alt = headers['x-aa-token']
  if (typeof alt === 'string' && alt.trim()) return alt.trim()
  return undefined
}

type GuardRejection = { status: 401 | 403, message: string }

function checkRequestGuards(
  req: http.IncomingMessage,
  boundPort: number,
  token: string,
  allowedOrigins: ReadonlySet<string>,
): GuardRejection | undefined {
  if (!isLoopbackHostHeader(req.headers.host, boundPort)) {
    return { status: 403, message: 'Forbidden Host header: only loopback requests are allowed.' }
  }
  if (!isAllowedOriginHeader(req.headers.origin, allowedOrigins)) {
    return { status: 403, message: 'Forbidden Origin header: cross-origin browser requests are not allowed.' }
  }
  const presented = extractPresentedToken(req.headers)
  if (!sameToken(presented, token)) {
    return { status: 401, message: 'A valid endpoint bearer token is required.' }
  }
  return undefined
}

function writeUpgradeError(socket: Duplex, status: 401 | 403 | 404, message: string): void {
  const reason = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Not Found'
  const extra = status === 401 ? 'WWW-Authenticate: Bearer\r\n' : ''
  const body = `${message}\n`
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\n`
    + extra
    + 'Content-Type: text/plain; charset=utf-8\r\n'
    + `Content-Length: ${Buffer.byteLength(body)}\r\n`
    + 'Connection: close\r\n'
    + '\r\n'
    + body,
  )
  socket.destroy()
}

export async function startAapLocalTransports(
  handler: AapHandler,
  options: AapLocalTransportsOptions,
): Promise<AapLocalTransportsHandle> {
  const host = '127.0.0.1' as const
  const allowedOrigins = new Set(options.allowedOrigins ?? [])
  const httpSseListener = createHttpSseListener(handler, {
    basePath: BASE_PATH,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS,
  })

  const wss = new WebSocketServer({ noServer: true })
  const activeWsServers = new Set<MultiplexedFrameServer>()
  let boundPort = options.port ?? 0

  const httpServer = http.createServer((req, res) => {
    const rejection = checkRequestGuards(req, boundPort, options.token, allowedOrigins)
    if (rejection) {
      const headers: http.OutgoingHttpHeaders = { 'Content-Type': 'application/json; charset=utf-8' }
      if (rejection.status === 401) headers['WWW-Authenticate'] = 'Bearer'
      res.writeHead(rejection.status, headers)
      res.end(JSON.stringify({
        ok: false,
        error: new AapError('unauthenticated', rejection.message).toJSON(),
      }))
      return
    }
    httpSseListener(req, res)
  })

  httpServer.on('upgrade', (req, socket, head) => {
    const rejection = checkRequestGuards(req, boundPort, options.token, allowedOrigins)
    if (rejection) {
      writeUpgradeError(socket, rejection.status, rejection.message)
      return
    }
    let pathname = '/'
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    } catch {
      writeUpgradeError(socket, 404, 'Not found')
      return
    }
    if (pathname !== WS_PATH && pathname !== '/') {
      writeUpgradeError(socket, 404, `WebSocket endpoint is served at ${WS_PATH}`)
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req)
    })
  })

  wss.on('connection', (ws) => {
    const peer = createWebSocketFramePeer(ws)
    const frameServer = new MultiplexedFrameServer(peer, handler)
    activeWsServers.add(frameServer)
    options.onConnectionsChanged?.()
    ws.once('close', () => {
      if (activeWsServers.delete(frameServer)) {
        options.onConnectionsChanged?.()
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    httpServer.once('listening', () => resolve())
    httpServer.once('error', reject)
    httpServer.listen(options.port ?? 0, host)
  })

  const address = httpServer.address()
  boundPort = typeof address === 'object' && address ? address.port : (options.port ?? 0)

  const pingMs = options.pingIntervalMs ?? DEFAULT_PING_MS
  const pingTimer = pingMs > 0
    ? setInterval(() => {
      for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN) client.ping()
      }
    }, pingMs)
    : undefined
  pingTimer?.unref()

  let closed = false

  return {
    host,
    port: boundPort,
    wsUrl: `ws://${host}:${boundPort}${WS_PATH}`,
    httpUrl: `http://${host}:${boundPort}${BASE_PATH}`,
    get wsConnections() { return activeWsServers.size },
    async close() {
      if (closed) return
      closed = true
      if (pingTimer) clearInterval(pingTimer)
      const servers = [...activeWsServers]
      activeWsServers.clear()
      await Promise.allSettled(servers.map(server => server.close()))
      await new Promise<void>(resolve => wss.close(() => resolve()))
      httpServer.closeAllConnections()
      await new Promise<void>(resolve => httpServer.close(() => resolve()))
    },
  }
}

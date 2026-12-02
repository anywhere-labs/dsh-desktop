/** Port policy of the Next/Beta WebServer wrapper, ported from Stable's webserver.spec.ts (#1774). */
import { createServer, Server, type Server as HttpServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { DESKTOP_WEB_PORT_RETRY_LIMIT } from '../src/webserver.ts'
import NextWebServer from '../src/webserver.ts'

const occupied: HttpServer[] = []
const contexts: Context[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(contexts.splice(0).map(context => context.fiber.dispose()))
  await Promise.all(occupied.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))))
})

async function occupy(): Promise<{ server: HttpServer; port: number }> {
  const server = createServer()
  occupied.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('test server did not expose an address')
  return { server, port: address.port }
}

/**
 * Make `listen` fail like Windows does for a port inside a Hyper-V/WinNAT
 * excluded range: no process owns it, but the bind reports `EACCES`.
 */
function rejectListen(code: string, rejects: (port: number) => boolean): number[] {
  const attempted: number[] = []
  const listen = Server.prototype.listen
  vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
    const port = Number(args[0])
    attempted.push(port)
    if (!rejects(port)) return Reflect.apply(listen, this, args) as Server
    process.nextTick(() => {
      this.emit('error', Object.assign(new Error(`listen ${code} 127.0.0.1:${String(port)}`), { code, syscall: 'listen', port }))
    })
    return this
  })
  return attempted
}

async function freePort(): Promise<number> {
  const { server, port } = await occupy()
  occupied.splice(occupied.indexOf(server), 1)
  await new Promise<void>(resolve => server.close(() => resolve()))
  return port
}

async function startWebServer(config: { host: string; port: number }): Promise<NextWebServer> {
  const context = new Context()
  contexts.push(context)
  await context.plugin(NextWebServer, config)
  const server = context.get('webServer')
  if (!(server instanceof NextWebServer)) throw new Error('Next WebServer did not start')
  return server
}

describe('Next WebServer port policy', () => {
  it('increments only after the requested loopback bind reports EADDRINUSE', async () => {
    const blocked = await occupy()

    const server = await startWebServer({ host: '127.0.0.1', port: blocked.port })

    expect(server.port).toBeGreaterThan(blocked.port)
    expect(server.port).toBeLessThanOrEqual(blocked.port + DESKTOP_WEB_PORT_RETRY_LIMIT)
  })

  it('moves past a Windows-reserved port that reports EACCES', async () => {
    const base = await freePort()
    const attempted = rejectListen('EACCES', port => port >= base && port < base + 3)

    const server = await startWebServer({ host: '127.0.0.1', port: base })

    expect(attempted.slice(0, 3)).toEqual([base, base + 1, base + 2])
    expect(server.port).toBeGreaterThanOrEqual(base + 3)
    expect(server.port).toBeLessThanOrEqual(base + DESKTOP_WEB_PORT_RETRY_LIMIT)
  })

  it('falls back to an OS-assigned port when the whole retry window is reserved', async () => {
    const base = await freePort()
    const attempted = rejectListen('EACCES', port => port !== 0)

    const server = await startWebServer({ host: '127.0.0.1', port: base })

    expect(attempted).toHaveLength(DESKTOP_WEB_PORT_RETRY_LIMIT + 2)
    expect(attempted.at(-2)).toBe(base + DESKTOP_WEB_PORT_RETRY_LIMIT)
    expect(attempted.at(-1)).toBe(0)
    expect(server.port).toBeGreaterThan(0)
  })

  it('still fails startup on bind errors that do not mean the port is unavailable', async () => {
    const base = await freePort()
    const attempted = rejectListen('EADDRNOTAVAIL', () => true)

    await expect(startWebServer({ host: '127.0.0.1', port: base }))
      .rejects.toMatchObject({ code: 'EADDRNOTAVAIL' })
    expect(attempted).toEqual([base])
  })

  it('preserves an OS-assigned port when the explicit value is zero', async () => {
    const server = await startWebServer({ host: '127.0.0.1', port: 0 })

    expect(server.port).toBeGreaterThan(0)
  })
})

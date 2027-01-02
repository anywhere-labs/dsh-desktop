/** Authenticated Host HTTP routes forwarding browser-safe service settings over private Host ↔ Main IPC. */
import { readFile, unlink } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { maskSecrets } from '../mask-secrets.ts'
import {
  parseServiceSettingsCommand,
  SERVICE_SETTINGS_CA_ROUTE,
  SERVICE_SETTINGS_COMMAND_ROUTE,
  SERVICE_SETTINGS_DIAGNOSTICS_ROUTE,
  SERVICE_SETTINGS_STATE_ROUTE,
  type ServiceSettingsCaExport,
  type ServiceSettingsCommandResult,
  type ServiceSettingsDiagnosticsExport,
  type ServiceSettingsHostAction,
  type ServiceSettingsStateResponse,
} from '../service-settings-contract.ts'
import { HostIpcRequester, type HostIpcConnection } from './ipc-requester.ts'

const NO_STORE = { 'cache-control': 'no-store' } as const
const SAFE_FILENAME = /^[A-Za-z0-9._-]+$/u
const STATE_TIMEOUT_MS = 10_000
const COMMAND_TIMEOUT_MS = 35_000
const DIAGNOSTICS_TIMEOUT_MS = 65_000

function jsonReply(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: NO_STORE })
}

/** Private request/reply IPC client from the Host child to the Electron main process. */
export class HostServiceSettingsBridge {
  private readonly requester: HostIpcRequester

  constructor(connection: HostIpcConnection) {
    this.requester = new HostIpcRequester(connection, {
      replyType: 'service-settings-result',
      unavailableMessage: 'Desktop service settings are unavailable',
      disconnectedMessage: 'Desktop service settings disconnected',
      timeoutMessage: 'Desktop service settings request timed out',
    })
  }

  async request<T>(payload: ServiceSettingsHostAction, timeoutMs: number): Promise<T> {
    const result = await this.requester.request({ type: 'service-settings', ...payload }, timeoutMs)
    if (result.ok === true) return result.value as T
    throw new Error(typeof result.error === 'string' && result.error ? result.error : 'Desktop service settings request failed')
  }

  dispose = (): void => {
    this.requester.dispose()
  }
}

/**
 * Mount the owner-authenticated service settings endpoints on `ctx.connection.fetch`.
 * Without an Electron parent IPC channel, `GET .../state` answers `{ available: false }` cleanly.
 */
export function installServiceSettings(ctx: Context, connection: HostIpcConnection | null = process.send ? process : null): void {
  const bridge = connection ? new HostServiceSettingsBridge(connection) : undefined
  if (bridge) ctx.effect(() => bridge.dispose, 'Next Host service settings bridge')

  ctx.inject(['connection'], inner => {
    inner.connection.fetch.register({
      path: SERVICE_SETTINGS_STATE_ROUTE,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (): Promise<Response> => {
        if (!bridge) return jsonReply({ available: false } satisfies ServiceSettingsStateResponse)
        try {
          const snapshot = await bridge.request<ServiceSettingsStateResponse>({ action: 'state' }, STATE_TIMEOUT_MS)
          return jsonReply(snapshot)
        } catch (error) {
          return jsonReply({ error: maskSecrets(error instanceof Error ? error.message : String(error)) }, 503)
        }
      },
    })

    inner.connection.fetch.register({
      path: SERVICE_SETTINGS_COMMAND_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request: Request): Promise<Response> => {
        if (!bridge) return jsonReply({ error: 'Desktop service settings are unavailable' }, 503)
        if (request.headers.get('content-type')?.split(';', 1)[0]?.trim() !== 'application/json') {
          return jsonReply({ error: 'Expected application/json body' }, 415)
        }
        let body: unknown
        try {
          body = await request.json()
        } catch {
          return jsonReply({ error: 'Invalid JSON body' }, 400)
        }
        let command
        try {
          command = parseServiceSettingsCommand(body)
        } catch (error) {
          return jsonReply({ error: error instanceof Error ? error.message : 'Invalid command' }, 400)
        }
        try {
          const result = await bridge.request<ServiceSettingsCommandResult>({ action: 'command', command }, COMMAND_TIMEOUT_MS)
          return jsonReply(result)
        } catch (error) {
          return jsonReply({ error: maskSecrets(error instanceof Error ? error.message : String(error)) }, 400)
        }
      },
    })

    inner.connection.fetch.register({
      path: SERVICE_SETTINGS_DIAGNOSTICS_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (): Promise<Response> => {
        if (!bridge) return jsonReply({ error: 'Desktop service settings are unavailable' }, 503)
        let exported: ServiceSettingsDiagnosticsExport
        try {
          exported = await bridge.request<ServiceSettingsDiagnosticsExport>({ action: 'diagnostics' }, DIAGNOSTICS_TIMEOUT_MS)
        } catch (error) {
          return jsonReply({ error: maskSecrets(error instanceof Error ? error.message : String(error)) }, 500)
        }
        if (typeof exported?.file !== 'string' || !isAbsolute(exported.file)
          || typeof exported.filename !== 'string' || !SAFE_FILENAME.test(exported.filename)) {
          if (typeof exported?.file === 'string' && isAbsolute(exported.file)) await unlink(exported.file).catch(() => {})
          return jsonReply({ error: 'Invalid diagnostics export' }, 500)
        }
        try {
          const content = await readFile(exported.file)
          return new Response(content, {
            status: 200,
            headers: {
              ...NO_STORE,
              'content-type': 'application/json; charset=utf-8',
              'content-disposition': `attachment; filename="${exported.filename}"`,
              'x-content-type-options': 'nosniff',
            },
          })
        } catch (error) {
          return jsonReply({ error: maskSecrets(error instanceof Error ? error.message : String(error)) }, 500)
        } finally {
          await unlink(exported.file).catch(() => {})
        }
      },
    })

    inner.connection.fetch.register({
      path: SERVICE_SETTINGS_CA_ROUTE,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (): Promise<Response> => {
        if (!bridge) return jsonReply({ error: 'Desktop service settings are unavailable' }, 503)
        try {
          const exported = await bridge.request<ServiceSettingsCaExport>({ action: 'ca' }, STATE_TIMEOUT_MS)
          if (!exported?.certificate) return jsonReply({ error: 'LAN CA certificate is unavailable' }, 404)
          const filename = typeof exported.filename === 'string' && SAFE_FILENAME.test(exported.filename)
            ? exported.filename : 'dsh-plugin-desktop-beta-ca.crt'
          return new Response(exported.certificate, {
            status: 200,
            headers: {
              ...NO_STORE,
              'content-type': 'application/x-x509-ca-cert',
              'content-disposition': `attachment; filename="${filename}"`,
              'x-content-type-options': 'nosniff',
            },
          })
        } catch (error) {
          return jsonReply({ error: maskSecrets(error instanceof Error ? error.message : String(error)) }, 503)
        }
      },
    })
  })
}

/** Apply the launch choices Desktop offers for official bundle rows through the official configuration editor. */
import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { Entry } from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { LAUNCH_PRESETS_ROUTE, matchLaunchPreset, type LaunchPresetBundle, type LaunchPresetState } from '../launch-presets.ts'

/** The methods of the official `configEditor` service (`@deepseek-ai/dsh-config-editor`) this route uses. */
interface ConfigEditing {
  /** Active rows the Profile patch can address by id. */
  entries(): Entry[]
  /** Validate a row's next raw config, record it in the Profile patch and reconcile the row. */
  edit(entry: Entry, change: (current: Record<string, unknown>) => Record<string, unknown>): Promise<void>
}

const NO_STORE = { 'cache-control': 'no-store' }

/** Read one buffered request body as UTF-8 text. */
async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Serve the rows' current launch choices and apply a chosen one. A choice replaces only the row's `launchArgs`. The
 * editor validates the complete config, records it in the active Profile's patch, or drops the override when it
 * matches the bundle's own row, and restarts the row; a row that does not run cannot change.
 * The capabilities plugin injects the Web server, so this runs with it available; registering here (rather than
 * inside an inject callback) binds the route to this plugin's lifetime.
 * @param ctx - Host context carrying the Web server and, per request, the configuration editor.
 * @param bundle - the rows and their choices.
 */
export function installLaunchPresets(ctx: Context, bundle: LaunchPresetBundle): void {
  const editor = (): ConfigEditing | undefined => ctx.get('configEditor') as ConfigEditing | undefined
  const running = (rowId: string): Entry | undefined =>
    editor()?.entries().find(entry => entry.options.id === rowId && entry.fiber !== undefined)
  const states = (): LaunchPresetState[] => bundle.rows.map((row) => {
    const entry = running(row.id)
    return { row: row.id, active: entry !== undefined,
      preset: entry === undefined ? null : matchLaunchPreset(row, entry.options.config?.launchArgs)?.id ?? null,
      choices: row.presets.map(preset => preset.id) }
  })
  const sendJson = (response: { writeHead: (status: number, headers: Record<string, string>) => void, end: (body?: string) => void }, status: number, value: unknown): void => {
    response.writeHead(status, { 'content-type': 'application/json', ...NO_STORE })
    response.end(JSON.stringify(value))
  }
  // A WebServer exact route registered from the inject scope without an effect: connection Fetch routes
  // die with their instance, and this plugin's settle-time effect scope ends during boot.
  ctx.inject(['connection', 'configEditor', 'webServer'], inner => {
    try {
    inner.webServer.register({
    kind: 'exact',
    path: LAUNCH_PRESETS_ROUTE,
    handler: async (request, response) => {
      if (request.method === 'GET') { sendJson(response, 200, { rows: states() }); return }
      let body: unknown
      try {
        body = JSON.parse(await readBody(request))
      } catch {
        sendJson(response, 400, { error: 'Invalid JSON body' }); return
      }
      const choice = typeof body === 'object' && body !== null ? body as { row?: unknown; preset?: unknown } : {}
      const row = bundle.rows.find(item => item.id === choice.row)
      const preset = row?.presets.find(item => item.id === choice.preset)
      if (row === undefined || preset === undefined) {
        sendJson(response, 400, { error: 'Unknown row or launch choice' }); return
      }
      const entry = running(row.id)
      if (entry === undefined) { sendJson(response, 409, { error: 'inactive', rows: states() }); return }
      try {
        await editor()?.edit(entry, config => ({ ...config, launchArgs: [...preset.launchArgs] }))
      } catch (error) {
        sendJson(response, 409, { error: error instanceof Error ? error.message : String(error), rows: states() }); return
      }
      sendJson(response, 200, { rows: states() })
    },
    })
    } catch { /* A reload re-registers while the previous activation's route still stands. */ }
  })
}

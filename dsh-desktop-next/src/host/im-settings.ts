import { createHmac, randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Entry } from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-client-connection'
import { IM_ROWS, IM_SETTINGS_ROUTE, type ImFormValues, type ImRow, type Routing, type SourceRule } from '../im-settings.ts'
import { IM_OPTIONS, validImOption, type ImValue } from '../im-options.ts'
import { hasImCredential } from '../im-credentials.ts'

type Config = Record<string, unknown>
interface ImEditor {
  entries(): Entry[]
  editRow(entry: Entry, change: (current: Config) => Config): Promise<void>
}

class Invalid extends Error {}

function object(value: unknown): Config {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Invalid()
  return value as Config
}

function string(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Invalid()
  return value.trim()
}

function ids(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Invalid()
  return value.map(string)
}

function source(value: unknown): SourceRule {
  const row = object(value)
  if (Object.keys(row).some(key => !['id', 'bot', 'writable', 'store', 'chats', 'users'].includes(key))) throw new Invalid()
  const { id, bot, writable = false, store = 'all' } = row
  if (typeof writable !== 'boolean' || (store !== 'all' && store !== 'addressed')) throw new Invalid()
  const chats = ids(row.chats)
  const users = ids(row.users)
  return { id: string(id), bot: string(bot), writable, store,
    ...(chats === undefined ? {} : { chats }), ...(users === undefined ? {} : { users }) }
}

/** Project only editable literal fields. An expression-owned routing field cannot be round-tripped as text. */
function routing(config: Config): Routing {
  const rows = config.sources === undefined ? [] : config.sources
  if (!Array.isArray(rows)) throw new Invalid()
  const sources = rows.map(source)
  if (new Set(sources.map(rule => rule.id)).size !== sources.length) throw new Invalid()
  if (config.defaultDispatch == null) return { sources, defaultDispatch: null }
  const { agentPreset, provider, model, cwd } = object(config.defaultDispatch)
  return { sources, defaultDispatch: { agentPreset: string(agentPreset), provider: string(provider), model: string(model), cwd: string(cwd) } }
}

const secretKey = (row: ImRow) => row === 'im-qq' ? 'secret' : 'appSecret'

export function readImConfig(row: ImRow, config: Config): ImFormValues {
  if (Object.hasOwn(config, '__jsExpr')) throw new Invalid()
  if (row === 'im-session-commands') return { commands: true }
  if (row === 'im') return routing(config)
  if (row === 'im-feishu' && config.platform !== undefined && config.platform !== 'feishu' && config.platform !== 'lark') throw new Invalid()
  return {
    appId: typeof config.appId === 'string' ? config.appId : '',
    inheritedId: typeof config.appId !== 'string' && hasImCredential(config.appId),
    secretConfigured: hasImCredential(config[secretKey(row)]),
    platform: config.platform === 'lark' ? 'lark' : 'feishu',
  }
}

function literalRecord(value: unknown): value is Config {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !Object.hasOwn(value, '__jsExpr')
}

export function readImOptions(row: ImRow, config: Config) {
  const options: Record<string, ImValue> = {}
  const locked: string[] = []
  for (const field of IM_OPTIONS[row].flatMap(group => group.fields)) {
    let value: unknown = config
    for (const part of field.key.split('.')) {
      if (value === undefined) break
      if (!literalRecord(value)) { value = null; break }
      value = value[part]
    }
    if (value === undefined) continue
    if (validImOption(field, value)) options[field.key] = value
    else locked.push(field.key)
  }
  return { options, locked }
}

function applyOptions(row: ImRow, next: Config, changes: unknown) {
  const { locked } = readImOptions(row, next)
  const fields = IM_OPTIONS[row].flatMap(group => group.fields)
  for (const [key, value] of Object.entries(object(changes))) {
    const field = fields.find(item => item.key === key)
    if (!field || locked.includes(key) || (value !== null && !validImOption(field, value))) throw new Invalid()
    if (key.startsWith('defaultDispatch.') && !next.defaultDispatch) throw new Invalid()
    const path = key.split('.')
    const leaf = path.pop()!
    let target = next
    for (const part of path) {
      if (target[part] !== undefined && !literalRecord(target[part])) throw new Invalid()
      const child = { ...(target[part] as Config | undefined) }
      target[part] = child
      target = child
    }
    if (value === null) delete target[leaf]
    else target[leaf] = value
  }
  return next
}

/** Only copy validated form fields into the Host's current raw config, keeping unedited expressions and options. */
export function applyImConfig(row: ImRow, current: Config, input: unknown, changes: unknown = {}): Config {
  const values = object(input)
  const next = { ...current }
  readImConfig(row, current)
  if (row === 'im-session-commands') {
    if (values.commands !== true) throw new Invalid()
  } else if (row === 'im') {
    if (!Array.isArray(values.sources) || !Object.hasOwn(values, 'defaultDispatch')) throw new Invalid()
    const { sources, defaultDispatch } = routing(values)
    if (defaultDispatch && !isAbsolute(defaultDispatch.cwd)) throw new Invalid()
    next.sources = sources
    if (defaultDispatch) next.defaultDispatch = { ...object(current.defaultDispatch ?? {}), ...defaultDispatch }
    else delete next.defaultDispatch
  } else {
    if (values.appId !== '') next.appId = string(values.appId)
    else if (typeof current.appId === 'string' && current.appId.trim()) throw new Invalid()
    if (values.secret !== '') next[secretKey(row)] = string(values.secret)
    if (row === 'im-feishu') {
      if (values.platform !== 'feishu' && values.platform !== 'lark') throw new Invalid()
      next.platform = values.platform
    }
  }
  return applyOptions(row, next, changes)
}

export function installImSettings(ctx: Context): void {
  ctx.inject(['connection', 'configEditor'], inner => {
    const editor: ImEditor = inner.get('configEditor')
    const key = randomBytes(32)
    const revision = (config: Config) => createHmac('sha256', key).update(JSON.stringify(config)).digest('hex')
    const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
    for (const row of Object.keys(IM_ROWS) as ImRow[]) {
      inner.connection.fetch.register({
        path: IM_SETTINGS_ROUTE + '/' + row, methods: ['GET', 'POST'], requestBody: 'buffered',
        fetch: async (request: Request): Promise<Response> => {
          const entry = editor.entries().find(item => item.options.id === row && item.options.name === IM_ROWS[row])
          if (!entry) return request.method === 'GET'
            ? reply(null) : reply({ error: 'inactive' }, 409)
          const snapshot = () => {
            const current = entry.options.config ?? {}
            return { revision: revision(current), values: readImConfig(row, current), ...readImOptions(row, current) }
          }
          if (request.method === 'GET') {
            try { return reply(snapshot()) } catch { return reply({ error: 'custom' }, 409) }
          }
          if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return reply({ error: 'invalid' }, 415)
          let body: Config
          try { body = object(await request.json()) } catch { return reply({ error: 'invalid' }, 400) }
          let conflict = false
          try {
            await editor.editRow(entry, current => {
              if (body.revision !== revision(current)) { conflict = true; throw new Error('changed') }
              return applyImConfig(row, current, body.values, body.optionChanges)
            })
            return reply(snapshot())
          } catch (error) {
            // Upstream validation and adapter errors may contain submitted credentials.
            return reply({ error: conflict ? 'conflict' : error instanceof Invalid ? 'invalid' : 'rejected' }, conflict ? 409 : 400)
          }
        },
      })
    }
  })
}

import { createHmac, randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Entry } from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-client-connection'
import {
  IM_ROWS, IM_SETTINGS_ROUTE, IM_SHARED_SESSION_ROUTE, IM_STATUS_ROUTE,
  type ImBotConnection, type ImBotRow, type ImBotStatus, type ImFormValues, type ImOverviewStatus, type ImRow, type ImSettings, type Routing, type SharedSessionState, type SourceRule,
} from '../im-settings.ts'
import { IM_OPTIONS, validImOption, type ImValue } from '../im-options.ts'
import { hasImCredential } from '../im-credentials.ts'

type Config = Record<string, unknown>
const DISPATCHER_KEY = 'im:dispatcher'
interface ImEditor {
  entries(): Entry[]
  editRow(entry: Entry, change: (current: Config) => Config): Promise<void>
}
interface SessionHeaderLike {
  readonly cwd?: unknown
  readonly agentPreset?: unknown
}
interface ImBotSnapshotLike {
  readonly id?: unknown
  readonly platform?: unknown
  readonly sid?: unknown
  readonly status?: unknown
}
interface ImHost {
  sessions: {
    get(key: string): { readonly sessionId: string } | undefined
    reset(key: string, reason: string): Promise<string | undefined>
  }
  status?(): { readonly bots?: readonly ImBotSnapshotLike[] }
}
interface WorkspaceHost {
  readonly archivedSessionIds: readonly string[]
  unarchiveSession(sessionId: string): Promise<void>
}
interface PersistenceHost {
  stat(sessionId: string): Promise<{ readonly header?: SessionHeaderLike } | undefined>
}
interface AgentsHost {
  get(sessionId: string): { readonly status?: unknown; readonly session?: { readonly header?: SessionHeaderLike } } | undefined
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

function imHost(ctx: Context): ImHost | undefined {
  const value = ctx.get('im') as Partial<ImHost> | undefined
  return value && typeof value === 'object' && value.sessions
    && typeof value.sessions.get === 'function' && typeof value.sessions.reset === 'function'
    ? value as ImHost : undefined
}

function workspaceHost(ctx: Context): WorkspaceHost | undefined {
  const value = ctx.get('workspaceRegistry') as Partial<WorkspaceHost> | undefined
  return value && typeof value === 'object' && Array.isArray(value.archivedSessionIds)
    && typeof value.unarchiveSession === 'function'
    ? value as WorkspaceHost : undefined
}

function persistenceHost(ctx: Context): PersistenceHost | undefined {
  const value = ctx.get('sessionPersistence') as Partial<PersistenceHost> | undefined
  return value && typeof value === 'object' && typeof value.stat === 'function' ? value as PersistenceHost : undefined
}

function agentsHost(ctx: Context): AgentsHost | undefined {
  const value = ctx.get('agents') as Partial<AgentsHost> | undefined
  return value && typeof value === 'object' && typeof value.get === 'function' ? value as AgentsHost : undefined
}

function mapBotConnection(status: unknown): ImBotConnection {
  if (status === 1) return 'online'
  if (status === 2) return 'connecting'
  if (status === 4) return 'reconnecting'
  return 'offline'
}

function readLiveBots(ctx: Context): readonly ImBotSnapshotLike[] {
  try {
    const bots = imHost(ctx)?.status?.()?.bots
    if (Array.isArray(bots) && bots.length > 0) return bots
  } catch { /* ignore status errors while IM service restarts */ }
  try {
    const satori = ctx.get('satori') as { readonly bots?: readonly ImBotSnapshotLike[] } | undefined
    if (Array.isArray(satori?.bots)) return satori.bots
  } catch { /* ignore satori lookup errors */ }
  return []
}

function matchesBotRow(bot: ImBotSnapshotLike, row: ImBotRow): boolean {
  if (row === 'im-qq') {
    return bot.platform === 'qq' || (typeof bot.id === 'string' && bot.id.startsWith('qq:'))
  }
  return bot.platform === 'feishu' || bot.platform === 'lark' || (typeof bot.id === 'string' && bot.id.startsWith('lark:'))
}

export function readImOverview(ctx: Context, editor: ImEditor): ImOverviewStatus {
  const liveBots = readLiveBots(ctx)
  const bots: ImBotStatus[] = []
  for (const row of ['im-feishu', 'im-qq'] as const satisfies readonly ImBotRow[]) {
    const entry = editor.entries().find(item => item.options.id === row && item.options.name === IM_ROWS[row])
    if (!entry) continue
    const config = literalRecord(entry.options.config) ? entry.options.config : {}
    const enabled = !entry.options.disabled
    const platform = row === 'im-qq' ? 'qq' : config.platform === 'lark' ? 'lark' : 'feishu'
    const idPrefix = row === 'im-qq' ? 'qq' : 'lark'
    const configured = hasImCredential(config.appId) && hasImCredential(config[secretKey(row)])
    const appId = typeof config.appId === 'string' && config.appId.trim() ? config.appId.trim() : undefined
    const expectedId = appId ? `${idPrefix}:${appId}` : undefined
    const live = (expectedId ? liveBots.find(bot => bot.id === expectedId) : undefined)
      ?? liveBots.find(bot => matchesBotRow(bot, row))
    const botId = (typeof live?.id === 'string' && live.id.trim() ? live.id.trim() : undefined) ?? expectedId
    const connection: ImBotConnection = !enabled ? 'disabled' : live ? mapBotConnection(live.status) : 'offline'
    bots.push({
      row,
      platform,
      ...(botId === undefined ? {} : { botId }),
      enabled,
      configured,
      connection,
    })
  }
  return { bots }
}

export async function readSharedSession(ctx: Context): Promise<SharedSessionState | null> {
  const record = imHost(ctx)?.sessions.get(DISPATCHER_KEY)
  if (!record) return null
  const live = agentsHost(ctx)?.get(record.sessionId)
  const persistence = persistenceHost(ctx)
  const stored = live ? undefined : await persistence?.stat(record.sessionId).catch(() => undefined)
  const archived = workspaceHost(ctx)?.archivedSessionIds.includes(record.sessionId) ?? false
  const exists = !!live || (persistence ? !!stored : true)
  if (!exists && !archived) return null
  const header = live?.session?.header ?? stored?.header
  const cwd = typeof header?.cwd === 'string' && header.cwd.trim() ? header.cwd : undefined
  const agentPreset = typeof header?.agentPreset === 'string' && header.agentPreset.trim() ? header.agentPreset : undefined
  return {
    sessionId: record.sessionId,
    archived,
    running: live?.status === 'running',
    ...(cwd === undefined ? {} : { cwd }),
    ...(agentPreset === undefined ? {} : { agentPreset }),
  }
}

interface ImElementLike {
  readonly type?: unknown
  readonly attrs?: Readonly<Record<string, unknown>>
  readonly children?: readonly ImElementLike[]
}

export interface ParsedImCommand {
  name: string
  rawInput: string
}

function isLeadingDecoration(node: ImElementLike, selfIds: ReadonlySet<string>): boolean {
  if (node.type === 'at') {
    const id = node.attrs?.id
    return typeof id === 'string' && selfIds.has(id)
  }
  return node.type === 'text' && typeof node.attrs?.content === 'string' && node.attrs.content.trim() === ''
}

function commandName(text: string): string | undefined {
  const match = /^\/([A-Za-z0-9][A-Za-z0-9_.-]*)(?=$|\s)/.exec(text)
  return match?.[1]
}

function elementText(node: ImElementLike): string {
  if (node.type === 'text') return typeof node.attrs?.content === 'string' ? node.attrs.content : ''
  if (node.type === 'br') return '\n'
  if (node.type === 'at') {
    const name = typeof node.attrs?.name === 'string' && node.attrs.name ? node.attrs.name
      : typeof node.attrs?.id === 'string' ? node.attrs.id : ''
    return name ? `@${name}` : ''
  }
  const children = Array.isArray(node.children) ? node.children : []
  return children.map(elementText).join('')
}

function nodesText(nodes: readonly ImElementLike[]): string {
  const parts: string[] = []
  for (const node of nodes) {
    const text = elementText(node)
    if (node.type === 'p' && parts.length > 0) parts.push('\n')
    parts.push(text)
  }
  return parts.join('')
}

function botSelfIds(bot: unknown): Set<string> {
  const ids = new Set<string>()
  if (!bot || typeof bot !== 'object') return ids
  const candidate = bot as { selfId?: unknown; unionOpenid?: unknown }
  if (typeof candidate.selfId === 'string' && candidate.selfId) ids.add(candidate.selfId)
  if (typeof candidate.unionOpenid === 'string' && candidate.unionOpenid) ids.add(candidate.unionOpenid)
  return ids
}

/**
 * Parse a leading `/command` even when the adapter wrapped inline elements inside `<p>` blocks
 * (as `im-core`'s `normalize` does for QQ and Lark `post` messages), matching upstream `parseCommand` rules.
 */
export function parseImCommand(content: unknown, selfIds: ReadonlySet<string>): ParsedImCommand | undefined {
  if (!content || typeof content !== 'object') return undefined
  const children = (content as ImElementLike).children
  if (!Array.isArray(children) || children.length === 0) return undefined

  let blockIndex = 0
  while (blockIndex < children.length) {
    const child = children[blockIndex]!
    if (isLeadingDecoration(child, selfIds)) { blockIndex++; continue }
    if (child.type === 'p' && Array.isArray(child.children) && child.children.every((item: ImElementLike) => isLeadingDecoration(item, selfIds))) {
      blockIndex++
      continue
    }
    break
  }
  const headBlock = children[blockIndex]
  if (!headBlock) return undefined

  let headText: string
  let trailingInline = ''
  if (headBlock.type === 'text' && typeof headBlock.attrs?.content === 'string') {
    headText = headBlock.attrs.content.replace(/^\s+/, '')
  } else if (headBlock.type === 'p' && Array.isArray(headBlock.children)) {
    const inlineIndex = headBlock.children.findIndex((item: ImElementLike) => !isLeadingDecoration(item, selfIds))
    const head = inlineIndex >= 0 ? headBlock.children[inlineIndex] : undefined
    if (!head || head.type !== 'text' || typeof head.attrs?.content !== 'string') return undefined
    headText = head.attrs.content.replace(/^\s+/, '')
    trailingInline = nodesText(headBlock.children.slice(inlineIndex + 1))
  } else {
    return undefined
  }

  const name = commandName(headText)
  if (name === undefined) return undefined
  const restBlocks = children.slice(blockIndex + 1)
  const trailingBlocks = restBlocks.length > 0
    ? (headBlock.type === 'p' ? '\n' : '') + nodesText(restBlocks)
    : ''
  return { name, rawInput: headText.slice(name.length + 1) + trailingInline + trailingBlocks }
}

/**
 * Backfill `event.message.command` before the `im/message` waterfall runs when upstream `parseCommand`
 * missed a `<p>`-wrapped slash command (e.g. QQ `/clear`, `/new`, `/help`), leaving already-parsed commands intact.
 */
export function installImCommandFallback(ctx: Context): void {
  ctx.inject(['im'], inner => {
    if (typeof inner.on !== 'function') return
    inner.on('internal/dispatch', (type, name, args) => {
      if (type !== 'waterfall' || name !== 'im/message' || !Array.isArray(args)) return
      const event = args[0] as { message?: { command?: unknown; content?: unknown }; bot?: unknown } | undefined
      if (!event || typeof event !== 'object' || !event.message || typeof event.message !== 'object') return
      if (event.message.command !== undefined) return
      const command = parseImCommand(event.message.content, botSelfIds(event.bot))
      if (command !== undefined) {
        args[0] = { ...event, message: { ...event.message, command } }
      }
    }, { global: true })
  })
}

export function installImSettings(ctx: Context): void {
  installImCommandFallback(ctx)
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
          const snapshot = async (): Promise<ImSettings> => {
            const current = entry.options.config ?? {}
            const state: ImSettings = { revision: revision(current), values: readImConfig(row, current), ...readImOptions(row, current) }
            if (row === 'im') state.session = await readSharedSession(inner)
            return state
          }
          if (request.method === 'GET') {
            try { return reply(await snapshot()) } catch { return reply({ error: 'custom' }, 409) }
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
            return reply(await snapshot())
          } catch (error) {
            // Upstream validation and adapter errors may contain submitted credentials.
            return reply({ error: conflict ? 'conflict' : error instanceof Invalid ? 'invalid' : 'rejected' }, conflict ? 409 : 400)
          }
        },
      })
    }
    inner.connection.fetch.register({
      path: IM_STATUS_ROUTE, methods: ['GET'], requestBody: 'buffered',
      fetch: async (): Promise<Response> => reply(readImOverview(inner, editor)),
    })
    inner.connection.fetch.register({
      path: IM_SHARED_SESSION_ROUTE, methods: ['POST'], requestBody: 'buffered',
      fetch: async (request: Request): Promise<Response> => {
        if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return reply({ error: 'invalid' }, 415)
        let body: Config
        try { body = object(await request.json()) } catch { return reply({ error: 'invalid' }, 400) }
        const action = body.action
        if (action !== 'reset' && action !== 'unarchive') return reply({ error: 'invalid' }, 400)
        const im = imHost(inner)
        if (!im) return reply({ error: 'inactive' }, 409)
        try {
          if (action === 'reset') {
            await im.sessions.reset(DISPATCHER_KEY, 'desktop-settings')
          } else {
            const record = im.sessions.get(DISPATCHER_KEY)
            const workspace = workspaceHost(inner)
            if (!record || !workspace) return reply({ error: 'inactive' }, 409)
            await workspace.unarchiveSession(record.sessionId)
          }
          return reply({ session: await readSharedSession(inner) })
        } catch {
          return reply({ error: 'rejected' }, 400)
        }
      },
    })
  })
}

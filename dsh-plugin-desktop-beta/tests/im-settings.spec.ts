import { afterEach, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { applyImConfig, installImCommandFallback, installImSettings, parseImCommand, readImConfig, readImOptions } from '../src/host/im-settings.ts'
import { IM_ROWS, IM_SETTINGS_ROUTE, IM_SHARED_SESSION_ROUTE, IM_STATUS_ROUTE } from '../src/im-settings.ts'

afterEach(() => vi.unstubAllEnvs())

const fromEnv = { __jsExpr: 'process.env.DSH_FEISHU_APP_SECRET' }
it('edits adapter credentials without reading the secret back or replacing blank environment references', () => {
  const config = { appId: { __jsExpr: 'process.env.DSH_FEISHU_APP_ID' }, appSecret: fromEnv, callbacks: true }
  vi.stubEnv('DSH_FEISHU_APP_ID', undefined)
  vi.stubEnv('DSH_FEISHU_APP_SECRET', undefined)
  expect(readImConfig('im-feishu', config)).toMatchObject({ inheritedId: false, secretConfigured: false })
  vi.stubEnv('DSH_FEISHU_APP_ID', 'test-id')
  vi.stubEnv('DSH_FEISHU_APP_SECRET', 'test-secret')
  const fields = readImConfig('im-feishu', config)
  expect(fields).toEqual({ appId: '', inheritedId: true, secretConfigured: true, platform: 'feishu' })
  expect(applyImConfig('im-feishu', config, { ...fields, platform: 'lark', secret: '' })).toEqual({ ...config, platform: 'lark' })
  expect(applyImConfig('im-qq', { sandbox: true }, { appId: '123', secret: 'test-only' }))
    .toEqual({ appId: '123', secret: 'test-only', sandbox: true })
  expect(() => applyImConfig('im-qq', {}, { appId: '123', secret: fromEnv })).toThrow()
})

it('keeps dispatcher restrictions and storage options while validating the ordered admission rules', () => {
  const dispatcher = { agentPreset: 'standard', cwd: resolve('test'), provider: 'test-provider', model: 'test-model' }
  const config = { maxRecords: 100, defaultDispatch: { ...dispatcher, restrict: { allow: ['im_reply'] } }, sources: [] }
  const rule = { id: 'one', bot: 'lark:test', chats: ['chat'], users: ['user'], writable: true, store: 'addressed' }
  const values = { sources: [rule], defaultDispatch: dispatcher }
  expect(applyImConfig('im', config, values)).toEqual({ ...config, sources: [rule] })
  expect(applyImConfig('im', config, { sources: [], defaultDispatch: null })).toEqual({ maxRecords: 100, sources: [] })
  expect(() => applyImConfig('im', config, { ...values, sources: [rule, rule] })).toThrow()
  expect(() => applyImConfig('im', config, { ...values, defaultDispatch: { ...dispatcher, cwd: './relative' } })).toThrow()
  expect(() => applyImConfig('im', config, { ...values, sources: [{ ...rule, users: [fromEnv] }] })).toThrow()
  expect(() => applyImConfig('im', { sources: fromEnv }, values)).toThrow()
})

it('scopes writes to the installed adapter, rejects stale drafts inside the editor lock and redacts failures', async () => {
  const entry = { options: { id: 'im-qq', name: IM_ROWS['im-qq'], config: { appId: 'old', secret: 'private' } } }
  type Config = Record<string, unknown>
  const routes = new Map<string, (req: Request) => Promise<Response>>()
  let fail = false
  const editor = {
    entries: () => [entry],
    editRow: async (_entry: unknown, change: (config: Config) => Config) => {
      if (fail) throw new Error('invalid credential: private')
      Object.assign(entry.options, { config: change(entry.options.config) })
    },
  }
  const inner = { get: () => editor, connection: { fetch: { register: (route: { path: string; fetch: (req: Request) => Promise<Response> }) => routes.set(route.path, route.fetch) } } }
  installImSettings({ inject: (_deps: string[], mount: (c: unknown) => void) => mount(inner) } as unknown as Context)
  const request = async (row: string, body?: unknown) => {
    const path = IM_SETTINGS_ROUTE + '/' + row
    return routes.get(path)!(new Request('http://localhost' + path, body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))
  }
  const inactive = await request('im-feishu')
  expect(inactive.status).toBe(200)
  expect(await inactive.json()).toBeNull()
  expect((await request('im-feishu', {})).status).toBe(409)
  const initial = await (await request('im-qq')).json()
  expect(JSON.stringify(initial)).not.toContain('private')
  const changes = { revision: initial.revision, values: { appId: 'new', secret: '' } }
  expect((await request('im-qq', changes)).ok).toBe(true)
  expect(entry.options.config).toEqual({ appId: 'new', secret: 'private' })
  expect((await request('im-qq', changes)).status).toBe(409)
  fail = true
  expect(await (await request('im-qq', changes)).json()).toEqual({ error: 'rejected' })
})

it('saves reply settings before bot setup and preserves unresolved credentials and custom options', () => {
  const raw = { appId: fromEnv, secret: fromEnv, passive: { c2cReplies: 2 }, ws: fromEnv }
  const base = { appId: '', secret: '' }
  const result = applyImConfig('im-qq', raw, base, { stream: true, 'passive.groupReplies': 0 })
  expect(result).toEqual({ ...raw, stream: true, passive: { c2cReplies: 2, groupReplies: 0 } })
  expect(raw.passive).toEqual({ c2cReplies: 2 })
  const view = readImOptions('im-qq', result)
  expect(view.options).toEqual({ stream: true, 'passive.c2cReplies': 2, 'passive.groupReplies': 0 })
  expect(view.locked).toContain('ws.retryTimes')
  for (const patch of [{ 'ws.retryTimes': 1 }, { 'passive.groupReplies': -1 }, { linkPolicy: 'bad' }, { markdown: fromEnv }, { tokenUrl: 'other' }]) {
    expect(() => applyImConfig('im-qq', raw, base, patch)).toThrow()
  }
  const feishu = { appId: '', secret: '', platform: 'feishu' }
  expect(applyImConfig('im-feishu', {}, feishu, { callbacks: false })).toEqual({ callbacks: false, platform: 'feishu' })
  expect(() => applyImConfig('im-feishu', {}, feishu, { callbackAnswerMs: 2501 })).toThrow()
})

it('keeps command admins and empty tool allowlists distinct from inherited defaults', () => {
  const row = 'im-session-commands'
  const commands = readImConfig(row, {})
  expect(applyImConfig(row, {}, commands, { allow: 'admins', admins: ['qq:1|2'], passthrough: [] }))
    .toEqual({ allow: 'admins', admins: ['qq:1|2'], passthrough: [] })
  expect(() => applyImConfig(row, {}, commands, { admins: [fromEnv] })).toThrow()
  const defaultDispatch = { agentPreset: 'standard', cwd: resolve('test'), provider: 'p', model: 'm' }
  const values = { sources: [], defaultDispatch }
  const changes = { 'defaultDispatch.restrict.allow': [], 'defaultDispatch.delivery': 'followup', 'tools.readOnly': true }
  const saved = applyImConfig('im', values, values, changes)
  expect(readImOptions('im', saved).options).toEqual(changes)
  const reset = applyImConfig('im', saved, values, { 'defaultDispatch.restrict.allow': null })
  expect(readImOptions('im', reset).options).toEqual({ 'defaultDispatch.delivery': 'followup', 'tools.readOnly': true })
  expect(() => applyImConfig('im', saved, { sources: [], defaultDispatch: null }, changes)).toThrow()
  expect(() => applyImConfig('im', values, values, { 'media.maxItems': 51 })).toThrow()
})

it('reports archived and stale shared-session state and supports unarchiving and resetting it', async () => {
  const entry = {
    options: {
      id: 'im', name: IM_ROWS.im,
      config: { sources: [], defaultDispatch: { agentPreset: 'standard', provider: 'p', model: 'm', cwd: resolve('next-cwd') } },
    },
  }
  const routes = new Map<string, (req: Request) => Promise<Response>>()
  const archived = new Set(['im-gen-0'])
  const stored = new Map<string, { header: { cwd: string; agentPreset: string } }>([
    ['im-gen-0', { header: { cwd: resolve('old-cwd'), agentPreset: 'standard' } }],
  ])
  let currentId = 'im-gen-0'
  const reset = vi.fn(async () => {
    const replaced = currentId
    currentId = 'im-gen-1'
    return replaced
  })
  const unarchiveSession = vi.fn(async (id: string) => { archived.delete(id) })
  const services: Record<string, unknown> = {
    configEditor: { entries: () => [entry], editRow: async () => {} },
    im: { sessions: { get: (key: string) => key === 'im:dispatcher' ? { sessionId: currentId } : undefined, reset } },
    workspaceRegistry: { get archivedSessionIds() { return [...archived] }, unarchiveSession },
    sessionPersistence: { stat: async (id: string) => stored.get(id) },
    agents: { get: () => undefined },
  }
  const inner = {
    get: (name: string) => services[name],
    connection: { fetch: { register: (route: { path: string; fetch: (req: Request) => Promise<Response> }) => routes.set(route.path, route.fetch) } },
  }
  installImSettings({ inject: (_deps: string[], mount: (c: unknown) => void) => mount(inner) } as unknown as Context)
  const getIm = () => routes.get(IM_SETTINGS_ROUTE + '/im')!(new Request('http://localhost' + IM_SETTINGS_ROUTE + '/im'))
  const postSession = (body: unknown, contentType = 'application/json') => routes.get(IM_SHARED_SESSION_ROUTE)!(
    new Request('http://localhost' + IM_SHARED_SESSION_ROUTE, {
      method: 'POST', headers: { 'content-type': contentType }, body: JSON.stringify(body),
    }),
  )

  const initial = await (await getIm()).json()
  expect(initial.session).toEqual({
    sessionId: 'im-gen-0', archived: true, running: false, cwd: resolve('old-cwd'), agentPreset: 'standard',
  })

  expect((await postSession({ action: 'bad' })).status).toBe(400)
  expect((await postSession({ action: 'reset' }, 'text/plain')).status).toBe(415)

  const unarchived = await (await postSession({ action: 'unarchive' })).json()
  expect(unarchiveSession).toHaveBeenCalledWith('im-gen-0')
  expect(unarchived).toEqual({
    session: { sessionId: 'im-gen-0', archived: false, running: false, cwd: resolve('old-cwd'), agentPreset: 'standard' },
  })

  const afterReset = await (await postSession({ action: 'reset' })).json()
  expect(reset).toHaveBeenCalledWith('im:dispatcher', 'desktop-settings')
  expect(afterReset).toEqual({ session: null })

  services.im = undefined
  expect((await postSession({ action: 'reset' })).status).toBe(409)
})

it('parses paragraph-wrapped IM slash commands and backfills them before prepended im/message listeners', async () => {
  const p = (...children: unknown[]) => ({ type: 'p', attrs: {}, children })
  const text = (content: string) => ({ type: 'text', attrs: { content }, children: [] })
  const at = (id: string, name?: string) => ({ type: 'at', attrs: { id, ...(name ? { name } : {}) }, children: [] })
  const msg = (...children: unknown[]) => ({ type: 'message', attrs: {}, children })
  const selfIds = new Set(['bot-self', 'bot-openid'])

  expect(parseImCommand(msg(p(text('/new'))), selfIds)).toEqual({ name: 'new', rawInput: '' })
  expect(parseImCommand(msg(p(text('  /clear'))), selfIds)).toEqual({ name: 'clear', rawInput: '' })
  expect(parseImCommand(msg(p(at('bot-openid'), text(' /compact '), at('u1', 'Alice'), text(' now'))), selfIds))
    .toEqual({ name: 'compact', rawInput: ' @Alice now' })
  expect(parseImCommand(msg(p(text('/compact line 1')), p(text('line 2'))), selfIds))
    .toEqual({ name: 'compact', rawInput: ' line 1\nline 2' })
  expect(parseImCommand(msg(p(text('/Users/xipian/work'))), selfIds)).toBeUndefined()
  expect(parseImCommand(msg(p(at('other'), text(' /new'))), selfIds)).toBeUndefined()
  expect(parseImCommand(msg({ type: 'img', attrs: {}, children: [] }, p(text('/new'))), selfIds)).toBeUndefined()

  const ctx = new Context()
  try {
    installImCommandFallback(ctx)
    ctx.provide('im', {})
    await new Promise<void>(resolve => setImmediate(resolve))
    const seen: unknown[] = []
    ctx.on('im/message' as never, ((event: { message: { command?: unknown } }, next: () => Promise<unknown>) => {
      seen.push(event.message.command)
      return event.message.command ? Promise.resolve({ kind: 'handled', by: 'session-commands' }) : next()
    }) as never, { prepend: true })

    const original = { content: msg(p(text('/clear'))), addressed: true }
    const outcome = await (ctx.waterfall as (...args: unknown[]) => Promise<unknown>)(
      'im/message',
      { message: original, bot: { selfId: 'bot-self', unionOpenid: 'bot-openid' } },
      () => Promise.resolve({ kind: 'handled', by: 'dispatcher' }),
    )
    expect(outcome).toEqual({ kind: 'handled', by: 'session-commands' })
    expect(seen).toEqual([{ name: 'clear', rawInput: '' }])
    expect((original as { command?: unknown }).command).toBeUndefined()

    const preset = { name: 'status', rawInput: '' }
    await (ctx.waterfall as (...args: unknown[]) => Promise<unknown>)(
      'im/message',
      { message: { content: msg(p(text('/new'))), command: preset }, bot: { selfId: 'bot-self' } },
      () => Promise.resolve({ kind: 'ignored' }),
    )
    expect(seen[1]).toBe(preset)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('reports bot configuration, enablement and live connection status through the status route', async () => {
  const entries = [
    { options: { id: 'im-feishu', name: IM_ROWS['im-feishu'], disabled: false, config: { appId: 'cli_1', appSecret: 'sec-1', platform: 'lark' } } },
    { options: { id: 'im-qq', name: IM_ROWS['im-qq'], disabled: true, config: { appId: '1903', secret: 'sec-2' } } },
  ]
  let liveBots: Array<{ id: string; platform: string; sid: string; status: number }> = [
    { id: 'lark:cli_1', platform: 'lark', sid: 'lark:cli_1', status: 1 },
  ]
  const routes = new Map<string, (req: Request) => Promise<Response>>()
  const services: Record<string, unknown> = {
    configEditor: { entries: () => entries, editRow: async () => {} },
    im: {
      sessions: { get: () => undefined, reset: async () => undefined },
      status: () => ({ bots: liveBots }),
    },
  }
  const inner = {
    get: (name: string) => services[name],
    connection: { fetch: { register: (route: { path: string; fetch: (req: Request) => Promise<Response> }) => routes.set(route.path, route.fetch) } },
  }
  installImSettings({ inject: (_deps: string[], mount: (c: unknown) => void) => mount(inner) } as unknown as Context)

  const readStatus = async () => (await routes.get(IM_STATUS_ROUTE)!(new Request('http://localhost' + IM_STATUS_ROUTE))).json()
  expect(await readStatus()).toEqual({
    bots: [
      { row: 'im-feishu', platform: 'lark', botId: 'lark:cli_1', enabled: true, configured: true, connection: 'online' },
      { row: 'im-qq', platform: 'qq', botId: 'qq:1903', enabled: false, configured: true, connection: 'disabled' },
    ],
  })

  entries[1]!.options.disabled = false
  liveBots = [
    { id: 'lark:cli_1', platform: 'lark', sid: 'lark:cli_1', status: 4 },
    { id: 'qq:1903', platform: 'qq', sid: 'qq:1903', status: 2 },
  ]
  expect(await readStatus()).toEqual({
    bots: [
      { row: 'im-feishu', platform: 'lark', botId: 'lark:cli_1', enabled: true, configured: true, connection: 'reconnecting' },
      { row: 'im-qq', platform: 'qq', botId: 'qq:1903', enabled: true, configured: true, connection: 'connecting' },
    ],
  })

  liveBots = []
  expect(await readStatus()).toEqual({
    bots: [
      { row: 'im-feishu', platform: 'lark', botId: 'lark:cli_1', enabled: true, configured: true, connection: 'offline' },
      { row: 'im-qq', platform: 'qq', botId: 'qq:1903', enabled: true, configured: true, connection: 'offline' },
    ],
  })

  // Feishu reports platform === 'feishu' even when appId is inherited via env, and falls back to satori.bots.
  entries[0]!.options.config = { appId: fromEnv, appSecret: fromEnv, platform: 'feishu' } as never
  vi.stubEnv('DSH_FEISHU_APP_SECRET', 'sec-env')
  services.im = undefined
  services.satori = {
    bots: [
      { id: 'lark:cli_env', platform: 'feishu', sid: 'feishu:bot', status: 1 },
      { id: 'qq:1903', platform: 'qq', sid: 'qq:1903', status: 1 },
    ],
  }
  expect(await readStatus()).toEqual({
    bots: [
      { row: 'im-feishu', platform: 'feishu', botId: 'lark:cli_env', enabled: true, configured: true, connection: 'online' },
      { row: 'im-qq', platform: 'qq', botId: 'qq:1903', enabled: true, configured: true, connection: 'online' },
    ],
  })
})

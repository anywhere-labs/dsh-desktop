import { afterEach, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { applyImConfig, installImSettings, readImConfig } from '../src/host/im-settings.ts'
import { IM_ROWS, IM_SETTINGS_ROUTE } from '../src/im-settings.ts'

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

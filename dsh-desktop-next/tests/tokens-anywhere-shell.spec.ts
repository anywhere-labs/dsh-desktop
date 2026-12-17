import { EventEmitter } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { describe, expect, it, vi } from 'vitest'
import { classifyAnywhereLoginRequest, deliverAnywhereCallback, isAnywhereLoginLink, isLocalSignIn } from '../src/anywhere-login.ts'
import { TokensAnywhereShell, installTokensAnywhereUninstallCleanup } from '../src/host/tokens-anywhere-shell.ts'

describe('sign-in window rules', () => {
  const CALLBACK = 'http://127.0.0.1:43123/oauth/callback'

  it.each([
    ['https://tokens-anywhere.com/oauth/authorize/?x=1', 'mainFrame', 'allow'],
    ['https://tokens-anywhere.cn/oauth/authorize/?x=1', 'mainFrame', 'allow'],
    ['https://cdn.example/app.js', 'script', 'allow'],
    ['wss://tokens-anywhere.com/socket', 'webSocket', 'allow'],
    ['wss://tokens-anywhere.com/socket', 'mainFrame', 'cancel'],
    ['http://tokens-anywhere.com/', 'mainFrame', 'cancel'],
    [`${CALLBACK}?code=c&state=s&iss=https%3A%2F%2Ftokens-anywhere.com`, 'mainFrame', 'callback'],
    [`${CALLBACK}?code=c`, 'subFrame', 'cancel'],
    ['http://127.0.0.1:43123/other', 'mainFrame', 'cancel'],
    ['http://127.0.0.1:43124/oauth/callback', 'mainFrame', 'cancel'],
    ['http://localhost:8080/admin', 'xhr', 'cancel'],
    ['https://127.0.0.1:8443/', 'mainFrame', 'cancel'],
    ['https://user:pass@tokens-anywhere.com/', 'mainFrame', 'cancel'],
    ['file:///etc/passwd', 'mainFrame', 'cancel'],
    ['data:text/html,hello', 'mainFrame', 'cancel'],
    ['data:image/png;base64,AA', 'image', 'allow'],
  ])('%s as %s is %s', (url, type, decision) => {
    expect(classifyAnywhereLoginRequest(url, type, CALLBACK, false)).toBe(decision)
  })

  it('reaches loopback pages only for a Tokens Anywhere on this computer, and the callback is still intercepted', () => {
    expect(isLocalSignIn('http://localhost:5173/oauth/authorize/')).toBe(true)
    expect(isLocalSignIn('https://tokens-anywhere.com/oauth/authorize/')).toBe(false)
    expect(classifyAnywhereLoginRequest('http://127.0.0.1:5174/#/tokens-anywhere-oauth', 'mainFrame', CALLBACK, true)).toBe('allow')
    expect(classifyAnywhereLoginRequest('ws://localhost:5173/_next/webpack-hmr', 'webSocket', CALLBACK, true)).toBe('allow')
    expect(classifyAnywhereLoginRequest(`${CALLBACK}?code=c`, 'mainFrame', CALLBACK, true)).toBe('callback')
    expect(classifyAnywhereLoginRequest('http://192.168.1.2/', 'mainFrame', CALLBACK, true)).toBe('cancel')
  })

  it('delivers only the current attempt\'s callback, without following its redirect', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302 }))
    const url = `${CALLBACK}?code=c&state=s`
    await expect(deliverAnywhereCallback(url, CALLBACK, fetchImpl as never)).resolves.toBe(302)
    expect(String((fetchImpl.mock.calls as unknown as [URL, RequestInit][])[0]![0])).toBe(url)
    expect((fetchImpl.mock.calls as unknown as [URL, RequestInit][])[0]![1]).toMatchObject({ method: 'GET', redirect: 'manual' })
    await expect(deliverAnywhereCallback(url, undefined, fetchImpl as never)).rejects.toThrow('No Tokens Anywhere sign-in')
    await expect(deliverAnywhereCallback('http://127.0.0.1:43124/oauth/callback?code=c', CALLBACK, fetchImpl as never)).rejects.toThrow('Not the Tokens')
    await expect(deliverAnywhereCallback('https://evil.example/oauth/callback', CALLBACK, fetchImpl as never)).rejects.toThrow('Not the Tokens')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

it('treats only the bare sign-in link as a trigger', () => {
  expect(isAnywhereLoginLink('dsh://v1/tokens/login')).toBe(true)
  expect(isAnywhereLoginLink('dsh://v1/tokens/login/')).toBe(true)
  for (const refused of [
    'dsh://v1/tokens/login?code=attacker', 'dsh://v1/tokens/login#code=attacker', 'dsh://v1/tokens/login?state=s&token=t',
    'dsh://v1/tokens', 'dsh://open', 'https://tokens-anywhere.com/oauth/authorize/', '--dsh-recovery',
  ]) expect(isAnywhereLoginLink(refused)).toBe(false)
})

describe('desktopTokensAnywhere', () => {
  function connection() {
    const events = new EventEmitter()
    const sent: Record<string, unknown>[] = []
    return {
      sent, events,
      connected: true,
      on: (name: string, listener: (...args: unknown[]) => void) => { events.on(name, listener) },
      off: (name: string, listener: (...args: unknown[]) => void) => { events.off(name, listener) },
      send: (message: Record<string, unknown>, callback?: (error: Error | null) => void) => { sent.push(message); callback?.(null); return true },
    }
  }

  it('forwards sign-in window controls, local file reveal, and shell callbacks', () => {
    const link = connection()
    const closed = vi.fn()
    const requested = vi.fn()
    const shell = new TokensAnywhereShell(link as never)
    expect(shell.opensLoginInBrowser).toBe(true)
    shell.onLoginClosed(closed)
    shell.onLinkOpened(requested)
    shell.openLogin('https://tokens.example/oauth/authorize/', 'http://127.0.0.1:43123/oauth/callback')
    shell.closeLogin(true)
    shell.revealFile('credentials')
    expect(link.sent).toEqual([
      { type: 'anywhere-login', action: 'open', url: 'https://tokens.example/oauth/authorize/', callback: 'http://127.0.0.1:43123/oauth/callback' },
      { type: 'anywhere-login', action: 'close', focus: true },
      { type: 'anywhere-reveal', file: 'credentials' },
    ])
    link.events.emit('message', { type: 'anywhere-login-closed' })
    expect(closed).toHaveBeenCalledOnce()
    link.events.emit('message', { type: 'anywhere-login-requested' })
    expect(requested).toHaveBeenCalledOnce()
    shell.dispose()
    shell.openLogin('https://tokens.example/after/', 'http://127.0.0.1:43123/oauth/callback')
    expect(link.sent).toHaveLength(3)
  })

  it('does not deliver a pending link to a listener disposed in the same tick', async () => {
    const link = connection()
    const shell = new TokensAnywhereShell(link as never)
    link.events.emit('message', { type: 'anywhere-login-requested' })
    const first = vi.fn()
    shell.onLinkOpened(first)()
    await Promise.resolve()
    expect(first).not.toHaveBeenCalled()
    // The unconsumed link stays pending for a later subscriber.
    const second = vi.fn()
    shell.onLinkOpened(second)
    await Promise.resolve()
    expect(second).toHaveBeenCalledOnce()
    shell.dispose()
  })

  it('keeps a link that came before the plugin listened for its first listener', async () => {
    const link = connection()
    const shell = new TokensAnywhereShell(link as never)
    link.events.emit('message', { type: 'anywhere-login-requested' })
    const first = vi.fn()
    const stop = shell.onLinkOpened(first)
    await Promise.resolve()
    expect(first).toHaveBeenCalledOnce()
    const second = vi.fn()
    shell.onLinkOpened(second)
    await Promise.resolve()
    expect(second).not.toHaveBeenCalled()
    stop()
    link.events.emit('message', { type: 'anywhere-login-requested' })
    expect(first).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledOnce()
    shell.dispose()
  })
})

describe('desktopTokensAnywhere uninstall fallback cleanup', () => {
  const PACKAGE = '@agents-anywhere/dsh-tokens-anywhere'
  const flush = (ms = 50) => new Promise<void>(resolve => { setTimeout(resolve, ms) })

  async function host() {
    const root = new Context()
    const providers: Record<string, { apiKeyEnv?: string; models: unknown[] }> = {
      'tokens-anywhere-deepseek': { apiKeyEnv: 'TOKENS_ANYWHERE_API_KEY', models: [] },
      'tokens-anywhere-acme': { apiKeyEnv: 'TOKENS_ANYWHERE_API_KEY', models: [] },
      'custom-user-provider': { apiKeyEnv: 'USER_KEY', models: [] },
    }
    const refs = new Map<string, string>([['TOKENS_ANYWHERE_API_KEY', 'ta_secret']])
    const records = new Map<string, unknown>([
      [credentialKey('tokens-anywhere', 'account'), { kind: 'grant', payload: {} }],
      [credentialKey('tokens-anywhere', 'models'), { kind: 'grant', payload: {} }],
      [credentialKey('tokens-anywhere', 'model-overrides'), { kind: 'grant', payload: {} }],
    ])
    const mutate = vi.fn(async (_ns: string, ops: readonly { op: string; path: readonly string[] }[]) => {
      for (const op of ops) {
        if (op.op === 'unset' && op.path[0] === 'providers' && typeof op.path[1] === 'string') {
          delete providers[op.path[1]]
        }
      }
    })
    root.provide('settings', {
      describe: () => [{ ns: 'llm-pi-ai', value: { providers }, user: { providers }, revision: 1 }],
      mutate,
    } as never)
    root.provide('credentials', {
      unset: vi.fn(async (ref: string) => { refs.delete(ref) }),
      deleteRecord: vi.fn(async (key: string) => { records.delete(key) }),
    } as never)
    await root.plugin((ctx: Context) => {
      installTokensAnywhereUninstallCleanup(ctx, { updateGraceMs: 20 })
    })
    const emit = (name: string, payload: unknown) =>
      (root as unknown as { parallel(event: string, data: unknown): Promise<void> }).parallel(name, payload)
    return { root, providers, refs, records, mutate, emit }
  }

  it('cleans up model routes and local credentials when a disabled plugin is uninstalled via plugin-manager', async () => {
    const { root, providers, refs, records, mutate, emit } = await host()
    try {
      await emit('plugin-manager/operation', {
        id: 'rm-disabled', phase: 'settled', reason: 'remove', stage: 'remove', target: PACKAGE, application: 'applied',
      })
      await flush()
      expect(mutate).toHaveBeenCalledOnce()
      expect(Object.keys(providers)).toEqual(['custom-user-provider'])
      expect(refs.has('TOKENS_ANYWHERE_API_KEY')).toBe(false)
      expect(records.has(credentialKey('tokens-anywhere', 'account'))).toBe(false)
      expect(records.has(credentialKey('tokens-anywhere', 'models'))).toBe(false)
      expect(records.has(credentialKey('tokens-anywhere', 'model-overrides'))).toBe(true)
    } finally {
      await root.fiber.dispose()
    }
  })

  it('cleans up model routes when uninstalled through dshmarket desktop/plugin-command', async () => {
    const { root, providers, refs, emit } = await host()
    try {
      await emit('desktop/plugin-command', {
        id: 'cmd-1', phase: 'settled', action: 'remove', target: PACKAGE, exitCode: 0,
      })
      await flush()
      expect(Object.keys(providers)).toEqual(['custom-user-provider'])
      expect(refs.has('TOKENS_ANYWHERE_API_KEY')).toBe(false)
    } finally {
      await root.fiber.dispose()
    }
  })

  it('skips cleanup when removeBundle is part of an update or already handled by the plugin', async () => {
    const { root, providers, mutate, emit } = await host()
    try {
      await emit('plugin-manager/operation', {
        id: 'rm-upd', phase: 'settled', reason: 'remove', stage: 'remove', target: PACKAGE, application: 'applied',
      })
      await emit('plugin-manager/operation', {
        id: 'inst-upd', phase: 'started', reason: 'install', stage: 'install', target: PACKAGE,
      })
      await flush()
      expect(mutate).not.toHaveBeenCalled()
      expect(Object.keys(providers).sort()).toEqual(['custom-user-provider', 'tokens-anywhere-acme', 'tokens-anywhere-deepseek'])

      // Simulate the plugin itself already having handled op id 'rm-dup'.
      const coord = (root as unknown as Record<symbol, { active: number; handledIds: Set<string> }>)[Symbol.for('dsh-tokens-anywhere.uninstall-cleanup')]!
      coord.handledIds.add('rm-dup')
      await emit('plugin-manager/operation', {
        id: 'rm-dup', phase: 'settled', reason: 'remove', stage: 'remove', target: PACKAGE, application: 'applied',
      })
      await flush()
      expect(mutate).not.toHaveBeenCalled()
    } finally {
      await root.fiber.dispose()
    }
  })
})

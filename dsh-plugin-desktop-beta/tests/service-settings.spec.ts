/** Unit tests for the browser-side Service settings contract, Host bridge, client adapter, and UI. */
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_PREFERENCES, type DesktopState } from '../src/desktop-contract.ts'
import { HostServiceSettingsBridge, installServiceSettings } from '../src/host/service-settings.ts'
import {
  isServiceSettingsHostAction,
  parseServiceSettingsCommand,
  resolveServiceSettingsUrl,
  SERVICE_SETTINGS_CA_ROUTE,
  SERVICE_SETTINGS_COMMAND_ROUTE,
  SERVICE_SETTINGS_DIAGNOSTICS_ROUTE,
  SERVICE_SETTINGS_STATE_ROUTE,
  type ServiceSettingsSnapshot,
} from '../src/service-settings-contract.ts'
import { ServiceSettingsAdapter, ServiceSettingsClient } from '../src/client/service-settings-client.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => createElement('button', props, children),
  Menu: Object.assign(
    ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    {
      Trigger: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
      Content: ({ children }: { children?: ReactNode }) => createElement('div', { role: 'menu' }, children),
      Item: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
        createElement('button', { type: 'button', role: 'menuitem', onClick }, children),
    },
  ),
  SegmentedTabs: ({ items, value }: { items: readonly { value: string; label: ReactNode }[]; value: string }) =>
    createElement('div', { role: 'tablist' }, items.map(item =>
      createElement('button', { key: item.value, role: 'tab', 'aria-selected': item.value === value }, item.label))),
  Switch: ({ checked, disabled, 'aria-label': ariaLabel }: { checked?: boolean; disabled?: boolean; 'aria-label'?: string }) =>
    createElement('button', { type: 'button', role: 'switch', 'aria-checked': Boolean(checked), disabled, 'aria-label': ariaLabel }),
  IconChevronDownOutlineRegular: () => createElement('span', { 'aria-hidden': 'true' }),
  IconChevronRightOutlineRegular: () => createElement('span', { 'aria-hidden': 'true' }),
}))

const { NextServiceSettings } = await import('../src/client/service-settings.tsx')

function createSampleSnapshot(overrides: Partial<ServiceSettingsSnapshot> = {}): ServiceSettingsSnapshot {
  const state: DesktopState = {
    selected: 'desktop',
    profiles: ['desktop', 'work'],
    unavailableProfiles: [],
    features: { remoteControl: false, market: true },
    preferences: { ...DEFAULT_PREFERENCES, browserAccess: true, networkExposure: 'lan' },
    phase: 'ready',
    busy: false,
    failure: '',
    safeMode: false,
    home: '/srv/dsh-home',
    dataDirectory: { source: 'environment', environmentHome: '/srv/dsh-home' },
    platform: 'linux',
    version: '2.0.30-beta.1',
    updates: { phase: 'available', version: '2.0.31-beta.1', installable: false },
    trayAvailable: false,
    notificationsAvailable: false,
    browserUrl: 'http://127.0.0.1:41234/',
    lan: { state: 'ready', actualPort: 43121, addresses: ['192.168.1.20'], caFingerprint: 'a'.repeat(64), errorCode: null },
    checkpoint: null,
    recovery: {
      bundles: [],
      checkpoints: [],
      profileDirectory: '/srv/dsh-home/profiles/desktop',
      usingDefaultDirectory: false,
    },
    logs: '',
  }
  return {
    available: true,
    displayless: true,
    state,
    browserLinks: {
      localUrl: 'http://127.0.0.1:41234/?token=' + 'A'.repeat(43),
      lanUrls: ['https://192.168.1.20:43121/?token=' + 'A'.repeat(43)],
    },
    canExportCa: true,
    ...overrides,
  }
}

describe('service-settings-contract', () => {
  it('resolves logical API routes against root and subpath reverse-proxy base URIs', () => {
    expect(resolveServiceSettingsUrl(SERVICE_SETTINGS_STATE_ROUTE, 'http://127.0.0.1:41234/'))
      .toBe('http://127.0.0.1:41234/api/desktop-next/service-settings/state')
    expect(resolveServiceSettingsUrl(SERVICE_SETTINGS_STATE_ROUTE, 'http://175.178.105.47/dsh-beta/'))
      .toBe('http://175.178.105.47/dsh-beta/api/desktop-next/service-settings/state')
    expect(resolveServiceSettingsUrl(SERVICE_SETTINGS_CA_ROUTE, 'https://host.example/dsh/index.html'))
      .toBe('https://host.example/dsh/api/desktop-next/service-settings/ca')
    expect(resolveServiceSettingsUrl(SERVICE_SETTINGS_STATE_ROUTE, ''))
      .toBe(SERVICE_SETTINGS_STATE_ROUTE)
  })

  it('validates browser-safe commands and rejects native or lockout inputs', () => {
    expect(parseServiceSettingsCommand({ type: 'preferences', preferences: { networkExposure: 'lan', developerLogging: true, logLevel: 'debug', hostStartupTimeout: 180 } }))
      .toEqual({ type: 'preferences', preferences: { networkExposure: 'lan', developerLogging: true, logLevel: 'debug', hostStartupTimeout: 180 } })
    expect(parseServiceSettingsCommand({ type: 'create', name: 'work_1' })).toEqual({ type: 'create', name: 'work_1' })
    expect(parseServiceSettingsCommand({ type: 'delete', name: 'work-2' })).toEqual({ type: 'delete', name: 'work-2' })
    expect(parseServiceSettingsCommand({ type: 'switch', name: 'work-2' })).toEqual({ type: 'switch', name: 'work-2' })
    expect(parseServiceSettingsCommand({ type: 'restart' })).toEqual({ type: 'restart' })
    expect(parseServiceSettingsCommand({ type: 'restart-app' })).toEqual({ type: 'restart-app' })
    expect(parseServiceSettingsCommand({ type: 'check-updates' })).toEqual({ type: 'check-updates' })

    for (const bad of [
      { type: 'reload' },
      { type: 'devtools' },
      { type: 'open-home' },
      { type: 'change-data-directory' },
      { type: 'preferences', preferences: {} },
      { type: 'preferences', preferences: { browserAccess: false } },
      { type: 'preferences', preferences: { closeToTray: true } },
      { type: 'preferences', preferences: { macosMaterial: 'transparent' } },
      { type: 'preferences', preferences: { hostStartupTimeout: 30 } },
      { type: 'create', name: '../escape' },
      { type: 'delete', name: 'con' },
      { type: 'switch', name: 'node_modules' },
    ]) {
      expect(() => parseServiceSettingsCommand(bad)).toThrow()
      expect(isServiceSettingsHostAction({ action: 'command', command: bad })).toBe(false)
    }
    expect(isServiceSettingsHostAction({ action: 'state' })).toBe(true)
    expect(isServiceSettingsHostAction({ action: 'diagnostics' })).toBe(true)
    expect(isServiceSettingsHostAction({ action: 'ca' })).toBe(true)
    expect(isServiceSettingsHostAction({ action: 'command', command: { type: 'restart' } })).toBe(true)
  })
})

describe('host service-settings bridge and HTTP routes', () => {
  function createFakeContext() {
    const routes = new Map<string, (req: Request) => Promise<Response>>()
    const cleanups: (() => void)[] = []
    const ctx = {
      connection: {
        fetch: {
          register: ({ path, fetch }: { path: string; fetch: (req: Request) => Promise<Response> }) => {
            routes.set(path, fetch)
            return () => { routes.delete(path) }
          },
        },
      },
      inject: (_deps: string[], fn: (inner: unknown) => void) => {
        fn(ctx)
      },
      effect: (fn: () => void | (() => void)) => {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
      },
    }
    return { ctx, routes, dispose: () => { for (const fn of cleanups) fn() } }
  }

  it('reports unavailable when the Host has no parent Electron IPC channel', async () => {
    const { ctx, routes, dispose } = createFakeContext()
    installServiceSettings(ctx as never, null)
    try {
      const stateRes = await routes.get(SERVICE_SETTINGS_STATE_ROUTE)!(new Request('http://127.0.0.1/state'))
      expect(stateRes.status).toBe(200)
      expect(await stateRes.json()).toEqual({ available: false })
      const cmdRes = await routes.get(SERVICE_SETTINGS_COMMAND_ROUTE)!(new Request('http://127.0.0.1/cmd', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'restart' }),
      }))
      expect(cmdRes.status).toBe(503)
    } finally {
      dispose()
    }
  })

  it('serves state, commands, diagnostics export with temp-file cleanup, CA export, and secret masking', async () => {
    const { ctx, routes, dispose } = createFakeContext()
    const tempDir = mkdtempSync(join(tmpdir(), 'service-settings-host-'))
    const diagFile = join(tempDir, 'diag.json')
    writeFileSync(diagFile, JSON.stringify({ ok: true, logs: 'clean' }))
    const snapshot = createSampleSnapshot()
    const connection = Object.assign(new EventEmitter(), {
      connected: true,
      send: vi.fn((message: { type: string; requestId: number; action: string; command?: unknown }) => {
        if (message.type !== 'service-settings') return
        queueMicrotask(() => {
          if (message.action === 'state') {
            connection.emit('message', { type: 'service-settings-result', requestId: message.requestId, ok: true, value: snapshot })
          } else if (message.action === 'command') {
            const cmd = message.command as { type: string; name?: string }
            if (cmd.type === 'create' && cmd.name === 'fail-secret') {
              connection.emit('message', {
                type: 'service-settings-result',
                requestId: message.requestId,
                ok: false,
                error: 'Request failed for http://127.0.0.1:41234/?token=SUPERSECRETTOKEN1234567890',
              })
            } else {
              connection.emit('message', {
                type: 'service-settings-result',
                requestId: message.requestId,
                ok: true,
                value: { ok: true, restartRequired: cmd.type === 'switch' || cmd.type === 'restart' },
              })
            }
          } else if (message.action === 'diagnostics') {
            connection.emit('message', {
              type: 'service-settings-result',
              requestId: message.requestId,
              ok: true,
              value: { file: diagFile, filename: 'dsh-diagnostics-test.json' },
            })
          } else if (message.action === 'ca') {
            connection.emit('message', {
              type: 'service-settings-result',
              requestId: message.requestId,
              ok: true,
              value: { certificate: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n', filename: 'dsh-desktop-ca.crt' },
            })
          }
        })
      }),
    })
    installServiceSettings(ctx as never, connection as unknown as NodeJS.Process)
    try {
      const stateRes = await routes.get(SERVICE_SETTINGS_STATE_ROUTE)!(new Request('http://127.0.0.1/state'))
      expect(stateRes.status).toBe(200)
      expect(await stateRes.json()).toEqual(snapshot)

      const badCmdRes = await routes.get(SERVICE_SETTINGS_COMMAND_ROUTE)!(new Request('http://127.0.0.1/cmd', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'devtools' }),
      }))
      expect(badCmdRes.status).toBe(400)

      const switchRes = await routes.get(SERVICE_SETTINGS_COMMAND_ROUTE)!(new Request('http://127.0.0.1/cmd', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'switch', name: 'work' }),
      }))
      expect(switchRes.status).toBe(200)
      expect(await switchRes.json()).toEqual({ ok: true, restartRequired: true })

      const secretErrRes = await routes.get(SERVICE_SETTINGS_COMMAND_ROUTE)!(new Request('http://127.0.0.1/cmd', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'create', name: 'fail-secret' }),
      }))
      expect(secretErrRes.status).toBe(400)
      const errBody = await secretErrRes.json() as { error: string }
      expect(errBody.error).not.toContain('SUPERSECRETTOKEN1234567890')

      const diagRes = await routes.get(SERVICE_SETTINGS_DIAGNOSTICS_ROUTE)!(new Request('http://127.0.0.1/diag', { method: 'POST' }))
      expect(diagRes.status).toBe(200)
      expect(diagRes.headers.get('content-disposition')).toContain('dsh-diagnostics-test.json')
      expect(await diagRes.json()).toEqual({ ok: true, logs: 'clean' })
      expect(existsSync(diagFile)).toBe(false)

      const caRes = await routes.get(SERVICE_SETTINGS_CA_ROUTE)!(new Request('http://127.0.0.1/ca'))
      expect(caRes.status).toBe(200)
      expect(caRes.headers.get('content-disposition')).toContain('dsh-desktop-ca.crt')
      expect(await caRes.text()).toContain('BEGIN CERTIFICATE')
    } finally {
      dispose()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('rejects pending bridge requests on IPC disconnect', async () => {
    const connection = Object.assign(new EventEmitter(), { connected: true, send: vi.fn() })
    const bridge = new HostServiceSettingsBridge(connection as unknown as NodeJS.Process)
    const pending = bridge.request({ action: 'state' }, 5_000)
    connection.emit('disconnect')
    await expect(pending).rejects.toThrow('disconnected')
    bridge.dispose()
  })
})

describe('ServiceSettingsClient and ServiceSettingsAdapter', () => {
  it('calls subpath-resolved routes, enforces narrow preference writes, and avoids refresh races on restart commands', async () => {
    const snapshot = createSampleSnapshot()
    const calls: { url: string; method: string; body?: string }[] = []
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? init.body : undefined
      calls.push({ url, method, body })
      if (url.endsWith('/state')) {
        return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/command')) {
        const parsed = JSON.parse(body ?? '{}') as { type: string }
        return new Response(JSON.stringify({ ok: true, restartRequired: parsed.type === 'switch' }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/diagnostics')) {
        return new Response('{"diag":1}', {
          status: 200,
          headers: { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="dsh-diag-2026.json"' },
        })
      }
      return new Response('not found', { status: 404 })
    })

    const client = new ServiceSettingsClient(fetcher, 'http://175.178.105.47/dsh-beta/')
    expect(client.caDownloadUrl()).toBe('http://175.178.105.47/dsh-beta/api/desktop-next/service-settings/ca')

    const adapter = new ServiceSettingsAdapter(client, snapshot)
    expect(adapter.getSnapshot()?.home).toBe('/srv/dsh-home')
    expect(adapter.getViewSnapshot()?.current).toBe('desktop')

    await expect(adapter.desktopSettings.set('openBrowser', false)).rejects.toThrow('Unsupported browser service preference')
    await expect(adapter.desktopSettings.set('macosMaterial', 'transparent')).rejects.toThrow('Unsupported browser service preference')

    expect(await adapter.desktopSettings.set('networkExposure', 'loopback')).toBe(true)
    expect(calls[0]).toEqual({
      url: 'http://175.178.105.47/dsh-beta/api/desktop-next/service-settings/command',
      method: 'POST',
      body: JSON.stringify({ type: 'preferences', preferences: { networkExposure: 'loopback' } }),
    })
    expect(calls[1]?.url).toBe('http://175.178.105.47/dsh-beta/api/desktop-next/service-settings/state')

    calls.length = 0
    const switched = await adapter.api.selectProfile('work')
    expect(switched).toEqual({ accepted: true, restartRequired: true })
    // Must not issue a follow-up GET /state that races with the stopping Host.
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('http://175.178.105.47/dsh-beta/api/desktop-next/service-settings/command')

    const diag = await adapter.downloadDiagnostics()
    expect(diag.filename).toBe('dsh-diag-2026.json')
    expect(await diag.blob.text()).toBe('{"diag":1}')
  })
})

describe('NextServiceSettings UI', () => {
  it('reuses DesktopSettingsSection with headless-safe tabs and excludes desktop-only controls', () => {
    const snapshot = createSampleSnapshot({ displayless: true })
    const client = new ServiceSettingsClient(async () => new Response(JSON.stringify(snapshot), { status: 200 }), 'http://175.178.105.47/dsh-beta/')
    const adapter = new ServiceSettingsAdapter(client, snapshot)
    const html = renderToStaticMarkup(createElement(NextServiceSettings, { adapter, language: 'zh', onOpenPlugins: () => {} }))

    // Three browser-safe tabs, no General tab
    expect(html).toContain('服务设置')
    expect(html).toContain('Profile 与数据')
    expect(html).toContain('浏览器与局域网')
    expect(html).toContain('诊断与服务')
    expect(html).not.toContain('>通用<')

    // Headless mode badge & locked browser access copy
    expect(html).toContain('无头模式')
    expect(html).toContain('无头模式下浏览器访问保持开启，无法在浏览器中关闭。')

    // Profiles & read-only paths
    expect(html).toContain('desktop')
    expect(html).toContain('work')
    expect(html).toContain('/srv/dsh-home')
    expect(html).toContain('/srv/dsh-home/profiles/desktop')
    expect(html).toContain('在浏览器中仅支持查看路径')

    // Access & CA export
    expect(html).toContain('导出 CA 证书')
    expect(html).toContain('http://175.178.105.47/dsh-beta/api/desktop-next/service-settings/ca')
    expect(html).toContain('前往插件页面')

    // Service control, diagnostics & updates
    expect(html).toContain('刷新页面')
    expect(html).toContain('重启插件服务')
    expect(html).toContain('重启应用')
    expect(html).toContain('诊断级别')
    expect(html).toContain('下载诊断信息')
    expect(html).toContain('更新公告')
    expect(html).toContain('前往下载')
    expect(html).toContain('检查更新')

    // Desktop-only controls must never appear
    for (const forbidden of [
      '打开数据目录',
      '打开 Profile 目录',
      '打开日志目录',
      '开发者工具',
      '打开恢复助手',
      '关闭窗口后保持后台运行',
      '设置向导',
      '>备份<',
      '>切换<',
    ]) {
      expect(html).not.toContain(forbidden)
    }
  })

  it('uses desktop-browser explanation and hides headless badge when displayless is false', () => {
    const snapshot = createSampleSnapshot({ displayless: false })
    const client = new ServiceSettingsClient(async () => new Response(JSON.stringify(snapshot), { status: 200 }))
    const adapter = new ServiceSettingsAdapter(client, snapshot)
    const html = renderToStaticMarkup(createElement(NextServiceSettings, { adapter, language: 'zh', onOpenPlugins: () => {} }))

    expect(html).not.toContain('无头模式')
    expect(html).toContain('为避免断开当前浏览器会话，无法在浏览器中关闭此开关；如需关闭请在桌面客户端中操作。')
  })
})

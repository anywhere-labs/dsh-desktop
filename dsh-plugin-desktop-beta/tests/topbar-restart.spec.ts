import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Menu: ({ anchor, align }: { anchor: ReactNode; align?: string }) => createElement('span', { 'data-mock-menu': align ?? '' }, anchor),
  Tooltip: ({ label, align, children }: { label: string; align?: string; children: ReactNode }) => createElement('span', { 'data-mock-tooltip': label, 'data-mock-align': align ?? '' }, children),
  Toast: ({ text }: { text: string }) => createElement('div', { role: 'status' }, text),
}))

import { DEFAULT_PREFERENCES, type DesktopBridge, type DesktopState } from '../src/desktop-contract.ts'
import { installDesktopSettingsStyles } from '../src/client/desktop-settings-styles.ts'
import { desktopTranslate } from '../src/client/settings.tsx'
import { NextSettingsAdapter } from '../src/client/settings-adapter.ts'
import {
  DesktopTopbarRestartAction,
  NextDesktopTopbarRestart,
  desktopRestartMenuItems,
  resolveMacosSidebarTopStrip,
  resolveTopbarRestartAlign,
  runDesktopRestartAction,
} from '../src/client/topbar-restart.tsx'

afterEach(() => { vi.unstubAllGlobals() })

describe('Desktop topbar restart action', () => {
  const api = {
    reloadRenderer: vi.fn(async () => {}),
    restart: vi.fn(async () => {}),
    restartToRecovery: vi.fn(async () => {}),
  }

  it('renders an accessible topbar menu trigger with platform alignment in both locales', () => {
    const enMarkup = renderToStaticMarkup(createElement(DesktopTopbarRestartAction, {
      api,
      t: desktopTranslate('en'),
      align: 'end',
    }))
    const zhMarkup = renderToStaticMarkup(createElement(DesktopTopbarRestartAction, {
      api,
      t: desktopTranslate('zh'),
      align: 'start',
    }))

    const sidebarMarkup = renderToStaticMarkup(createElement(DesktopTopbarRestartAction, {
      api,
      t: desktopTranslate('zh'),
      placement: 'sidebar',
      align: 'end',
    }))

    expect(enMarkup).toContain('data-desktop-topbar-restart=""')
    expect(enMarkup).not.toContain('data-placement=')
    expect(enMarkup).toContain('class="dshDesktopTopbarRestartButton"')
    expect(enMarkup).toContain('aria-label="Restart options"')
    expect(enMarkup).toContain('aria-haspopup="menu"')
    expect(enMarkup).toContain('aria-expanded="false"')
    expect(enMarkup).toContain('data-mock-menu="end"')
    expect(enMarkup).toContain('data-mock-tooltip="Restart options"')
    expect(zhMarkup).toContain('aria-label="重启选项"')
    expect(zhMarkup).toContain('data-mock-menu="start"')
    expect(zhMarkup).toContain('data-mock-tooltip="重启选项"')
    expect(sidebarMarkup).toContain('data-placement="sidebar"')
    expect(sidebarMarkup).toContain('data-mock-menu="end"')
  })

  it('chooses menu alignment from platform, sidebar placement, and fullscreen state', () => {
    expect(resolveTopbarRestartAlign('darwin', 'sidebar', false)).toBe('end')
    expect(resolveTopbarRestartAlign('darwin', 'sidebar', true)).toBe('start')
    expect(resolveTopbarRestartAlign('darwin', 'overlay', false)).toBe('start')
    expect(resolveTopbarRestartAlign('darwin', 'overlay', true)).toBe('start')
    expect(resolveTopbarRestartAlign('win32', 'overlay', false)).toBe('end')
    expect(resolveTopbarRestartAlign('linux', 'overlay', false)).toBe('end')
  })

  it('resolves the macOS sidebar top strip only when expanded without Windows titlebar chrome', () => {
    const mockElement = (attrs: string[] = [], parentElement: unknown = null) => ({
      hasAttribute: (name: string) => attrs.includes(name),
      parentElement,
    })
    const makeDoc = ({
      platform = 'darwin',
      windowsTitlebar = false,
      collapsed = false,
      drawer = false,
      dragStrip = true,
      hasFrame = true,
      hasToggle = true,
    }: {
      platform?: string
      windowsTitlebar?: boolean
      collapsed?: boolean
      drawer?: boolean
      dragStrip?: boolean
      hasFrame?: boolean
      hasToggle?: boolean
    }) => {
      const frame = hasFrame
        ? {
            hasAttribute: (name: string) =>
              (name === 'data-sidebar-collapsed' && collapsed)
              || (name === 'data-sidebar-drawer' && drawer),
            querySelector: (selector: string) => {
              if (selector !== '[data-sidebar-toggle]' || !hasToggle) return null
              const topStrip = mockElement(dragStrip ? ['data-window-drag'] : [])
              return mockElement(['data-sidebar-toggle'], topStrip)
            },
          }
        : null
      return {
        documentElement: {
          dataset: { platform },
          hasAttribute: (name: string) => name === 'data-windows-titlebar' && windowsTitlebar,
        },
        querySelector: (selector: string) => (selector === '[data-shell-overlay]' ? { parentElement: frame } : null),
      } as unknown as Document
    }

    expect(resolveMacosSidebarTopStrip(makeDoc({}))).not.toBeNull()
    expect(resolveMacosSidebarTopStrip(makeDoc({ drawer: true }))).not.toBeNull()
    expect(resolveMacosSidebarTopStrip(makeDoc({ collapsed: true }))).toBeNull()
    expect(resolveMacosSidebarTopStrip(makeDoc({ windowsTitlebar: true }))).toBeNull()
    expect(resolveMacosSidebarTopStrip(makeDoc({ platform: 'linux' }))).toBeNull()
    expect(resolveMacosSidebarTopStrip(makeDoc({ platform: 'win32' }))).toBeNull()
    expect(resolveMacosSidebarTopStrip(makeDoc({ dragStrip: false }))).toBeNull()
    expect(resolveMacosSidebarTopStrip(makeDoc({ hasFrame: false }))).toBeNull()
    expect(resolveMacosSidebarTopStrip(makeDoc({ hasToggle: false }))).toBeNull()
  })

  it('matches the Settings restart menu order with Hot Reload copy and dispatches each action through the shared API', async () => {
    expect(desktopRestartMenuItems(desktopTranslate('zh'), false).map(item => [item.id, item.label])).toEqual([
      ['reload', '热重载'],
      ['restart', '重启'],
      ['recovery', '重启到恢复模式'],
    ])
    expect(desktopRestartMenuItems(desktopTranslate('en'), false).map(item => [item.id, item.label])).toEqual([
      ['reload', 'Hot reload'],
      ['restart', 'Restart'],
      ['recovery', 'Restart in Recovery Mode'],
    ])

    await runDesktopRestartAction(api, 'reload')
    await runDesktopRestartAction(api, 'restart')
    await runDesktopRestartAction(api, 'recovery')
    expect(api.reloadRenderer).toHaveBeenCalledOnce()
    expect(api.restart).toHaveBeenCalledOnce()
    expect(api.restartToRecovery).toHaveBeenCalledOnce()
  })

  it('respects the topbarRestart preference and uses start alignment on macOS', async () => {
    const state: DesktopState = {
      selected: 'desktop', profiles: ['desktop'], unavailableProfiles: [],
      features: { market: false, remoteControl: false }, preferences: { ...DEFAULT_PREFERENCES },
      phase: 'ready', busy: false, failure: '', safeMode: false, home: '/fixture', platform: 'darwin', version: '0.1.0',
      trayAvailable: true, notificationsAvailable: true, browserUrl: null, lan: null, checkpoint: null, logs: '',
    }
    const bridge: DesktopBridge = {
      state: async () => structuredClone(state),
      browserLinks: async () => ({ localUrl: null, lanUrls: [] }),
      command: async () => {},
    }
    const adapter = new NextSettingsAdapter(bridge)
    // Before initial state resolves, nothing flashes in the topbar.
    expect(renderToStaticMarkup(createElement(NextDesktopTopbarRestart, { adapter, language: 'zh' }))).toBe('')

    await adapter.refresh()
    const visible = renderToStaticMarkup(createElement(NextDesktopTopbarRestart, { adapter, language: 'zh' }))
    expect(visible).toContain('data-desktop-topbar-restart=""')
    expect(visible).toContain('data-mock-menu="start"')

    state.preferences = { ...state.preferences, topbarRestart: false }
    await adapter.refresh()
    expect(renderToStaticMarkup(createElement(NextDesktopTopbarRestart, { adapter, language: 'zh' }))).toBe('')

    state.platform = 'win32'
    state.preferences = { ...state.preferences, topbarRestart: true }
    await adapter.refresh()
    const windowsVisible = renderToStaticMarkup(createElement(NextDesktopTopbarRestart, { adapter, language: 'en' }))
    expect(windowsVisible).toContain('data-mock-menu="end"')
  })

  it('installs macOS sidebar top-strip and collapsed clearance rules, Windows titlebar placement, and Linux clearance', () => {
    let css = ''
    vi.stubGlobal('document', {
      getElementById: () => null,
      createElement: () => ({ id: '', dataset: {}, textContent: '', remove: () => {} }),
      head: { appendChild: (node: { textContent: string }) => { css = node.textContent } },
    })

    installDesktopSettingsStyles('dsh-plugin-desktop-beta')()

    expect(css).toContain('.dshDesktopTopbarRestart')
    expect(css).toContain("html[data-platform='darwin'] .dshDesktopTopbarRestart[data-placement='sidebar']")
    expect(css).toContain("html[data-platform='darwin'][data-fullscreen] .dshDesktopTopbarRestart[data-placement='sidebar']")
    expect(css).toContain("html[data-platform='darwin'] .dshDesktopTopbarRestart:not([data-placement='sidebar'])")
    expect(css).toContain('--dsh-frame-leading-clearance: 196px')
    expect(css).toContain('--dsh-frame-leading-clearance: 120px')
    expect(css).toContain('html[data-windows-titlebar] .dshDesktopTopbarRestart')
    expect(css).toContain('html[data-linux-titlebar] .dshDesktopTopbarRestart')
    expect(css).toContain('--dsh-linux-titlebar-height')
    expect(css).toContain('env(titlebar-area-width')
    expect(css).toContain("html[data-platform='linux'] :has(> [data-shell-overlay] [data-desktop-topbar-restart])")
    expect(css).not.toContain('html:not([data-windows-titlebar])')
  })
})

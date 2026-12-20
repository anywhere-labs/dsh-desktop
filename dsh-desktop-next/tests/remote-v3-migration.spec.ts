import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'

const hooks = vi.hoisted(() => ({ states: [] as unknown[], cursor: 0, effects: [] as (() => (() => void) | void)[] }))
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useEffect: (fn: () => (() => void) | void) => { hooks.effects.push(fn) },
  useState: (initial: unknown) => {
    const index = hooks.cursor++
    if (!(index in hooks.states)) hooks.states[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [hooks.states[index], (next: unknown) => {
      hooks.states[index] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(hooks.states[index]) : next
    }]
  },
}))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: 'button',
  Modal: 'dialog',
}))

import { registerRemoteV3MigrationPrompt } from '../src/client/remote-v3-migration.tsx'

afterEach(() => {
  hooks.states = []
  hooks.cursor = 0
  hooks.effects = []
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

type Node = { type: string | ((props: any) => Node); props: Record<string, any> }
const nodes = (value: unknown): Node[] => Array.isArray(value) ? value.flatMap(nodes)
  : value && typeof value === 'object' && 'type' in value && 'props' in value
    ? [value as Node, ...nodes((value as Node).props.children), ...nodes((value as Node).props.footer)] : []

function mountPrompt(options: {
  pending: boolean
  v3LoggedIn: boolean
  hasTrigger?: boolean
  otherDialogOpen?: boolean
  legacyDesktop?: boolean
  language?: 'zh' | 'en'
}) {
  vi.useFakeTimers()
  const command = vi.fn(async () => {})
  const dispatchEvent = vi.fn()
  const setBundleEnabled = vi.fn(async () => ({ ok: true }))
  const selectPanel = vi.fn()
  const triggerClick = vi.fn()
  let otherDialogOpen = options.otherDialogOpen ?? false
  const fakeOtherDialog = {
    querySelector: () => null,
    getAttribute: () => 'true',
    closest: () => null,
  }
  vi.stubGlobal('document', {
    documentElement: { hasAttribute: () => false },
    body: null,
    querySelector: (selector: string) => {
      if (selector === '[data-agent-bridge-remote-trigger]' && options.hasTrigger) return { click: triggerClick }
      return null
    },
    querySelectorAll: (selector: string) => {
      if (selector === '[role="dialog"]' && otherDialogOpen) return [fakeOtherDialog]
      return []
    },
  })
  vi.stubGlobal('window', {
    desktopNext: {
      state: vi.fn(async () => ({
        remoteV3MigrationPending: options.pending,
        ...(options.legacyDesktop ? { remoteV3MigrationLegacyDesktop: true } : {}),
        safeMode: false,
        onboarding: false,
      })),
      command,
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    dispatchEvent,
  })
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({ connector: { status: { loggedIn: options.v3LoggedIn } } }),
  })))

  let Overlay: ((props: any) => Node) | undefined
  const ctx: any = {
    layout: { selectPanel },
    get: (name: string) => name === 'remote' ? { pluginManager: { setBundleEnabled } } : undefined,
    slots: {
      inject: (_slot: string, fn: () => () => void) => fn(),
      register: (opts: { id: string }, view: (props: any) => Node) => {
        if (opts.id === 'desktop-next-remote-v3-migration') Overlay = view
        return () => {}
      },
    },
  }
  registerRemoteV3MigrationPrompt(ctx as Context)
  const cleanups: Array<(() => void) | void> = []
  const flushEffects = () => {
    for (const fn of hooks.effects.splice(0)) cleanups.push(fn())
  }
  const renderOverlay = () => {
    hooks.cursor = 0
    const tree = Overlay!({ ctx, t: (key: string) => key === 'language' ? (options.language ?? 'zh') : key })
    flushEffects()
    return tree
  }
  const initial = renderOverlay()
  return {
    initial,
    renderOverlay,
    command,
    dispatchEvent,
    setBundleEnabled,
    selectPanel,
    cleanups,
    setOtherDialogOpen: (value: boolean) => { otherDialogOpen = value },
  }
}

function nodeText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(nodeText).join('')
  if (value && typeof value === 'object' && 'props' in value) return nodeText((value as Node).props.children)
  return ''
}

it('shows the v3 upgrade modal when v2 remote was previously used and opens the v3 modal on confirm', async () => {
  const mounted = mountPrompt({ pending: true, v3LoggedIn: false, hasTrigger: true })
  await vi.advanceTimersByTimeAsync(1_100)
  mounted.renderOverlay()
  await vi.advanceTimersByTimeAsync(300)
  const tree = mounted.renderOverlay()
  expect(tree.props.open).toBe(true)
  expect(tree.props.headless).toBe(true)
  expect(tree.props.title).toBe('远程插件已升级到 V3')
  expect(nodeText(tree)).toContain('请重新注册登录并绑定当前设备。')
  expect(nodeText(tree)).not.toContain('前往下载')

  const loginBtn = nodes(tree).find(node => node.type === 'button' && nodeText(node).includes('去登录并绑定'))!
  await loginBtn.props.onClick()
  await vi.advanceTimersByTimeAsync(100)
  expect(mounted.command).toHaveBeenCalledWith({ type: 'dismiss-remote-v3-migration' })
  // When sidebar trigger is already mounted, skips redundant setBundleEnabled reload.
  expect(mounted.setBundleEnabled).not.toHaveBeenCalled()
  expect(mounted.dispatchEvent).toHaveBeenCalledTimes(1)
  expect((mounted.dispatchEvent.mock.calls[0]![0] as CustomEvent).type).toBe('dsh-agent-bridge:open-remote-modal')
})

it('waits until another startup dialog closes and enables the plugin via ctx.get when trigger is absent', async () => {
  const mounted = mountPrompt({ pending: true, v3LoggedIn: false, hasTrigger: false, otherDialogOpen: true })
  await vi.advanceTimersByTimeAsync(1_100)
  mounted.renderOverlay()
  await vi.advanceTimersByTimeAsync(800)
  expect(mounted.renderOverlay().props.open).toBe(false)

  mounted.setOtherDialogOpen(false)
  await vi.advanceTimersByTimeAsync(900)
  const tree = mounted.renderOverlay()
  expect(tree.props.open).toBe(true)

  const loginBtn = nodes(tree).find(node => node.type === 'button' && nodeText(node).includes('去登录并绑定'))!
  await loginBtn.props.onClick()
  await vi.advanceTimersByTimeAsync(100)
  expect(mounted.setBundleEnabled).toHaveBeenCalledWith('@agents-anywhere/dsh-agent-bridge', true)
})

it('silently dismisses the migration notice when v3 Connector is already signed in', async () => {
  const mounted = mountPrompt({ pending: true, v3LoggedIn: true })
  await vi.advanceTimersByTimeAsync(1_100)
  const tree = mounted.renderOverlay()
  expect(tree.props.open).toBe(false)
  expect(mounted.command).toHaveBeenCalledWith({ type: 'dismiss-remote-v3-migration' })
})

it('does nothing when no v2 migration is pending', async () => {
  const mounted = mountPrompt({ pending: false, v3LoggedIn: false })
  await vi.advanceTimersByTimeAsync(1_100)
  const tree = mounted.renderOverlay()
  expect(tree.props.open).toBe(false)
  expect(mounted.command).not.toHaveBeenCalled()
})

it('shows the Agents Anywhere v3 desktop download notice only when a local v2 client is detected', async () => {
  const mounted = mountPrompt({ pending: true, v3LoggedIn: false, legacyDesktop: true })
  await vi.advanceTimersByTimeAsync(1_100)
  mounted.renderOverlay()
  await vi.advanceTimersByTimeAsync(300)
  const tree = mounted.renderOverlay()
  expect(tree.props.open).toBe(true)
  expect(nodeText(tree)).toContain('Agents Anywhere 客户端已升级到 V3。')
  const downloadLink = nodes(tree).find(node => node.type === 'a' && nodeText(node).includes('前往下载'))
  expect(downloadLink).toBeDefined()
  expect(downloadLink?.props.href).toBe('https://www.agents-anywhere.com')
  expect(downloadLink?.props.target).toBe('_blank')
  expect(downloadLink?.props.rel).toBe('noopener noreferrer')
})

it('renders the English Agents Anywhere v3 desktop download notice when locale is English', async () => {
  const mounted = mountPrompt({ pending: true, v3LoggedIn: false, legacyDesktop: true, language: 'en' })
  await vi.advanceTimersByTimeAsync(1_100)
  mounted.renderOverlay()
  await vi.advanceTimersByTimeAsync(300)
  const tree = mounted.renderOverlay()
  expect(nodeText(tree)).toContain('Agents Anywhere Desktop has upgraded to V3.')
  const downloadLink = nodes(tree).find(node => node.type === 'a' && nodeText(node).includes('Download'))
  expect(downloadLink?.props.href).toBe('https://www.agents-anywhere.com')
})

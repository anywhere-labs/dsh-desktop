/** The built-in official Computer Use row on the Computer Use (Next) page, titled after the platform whose provider it loads. */
import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'

const hooks = vi.hoisted(() => ({ effects: [] as (() => unknown)[], states: [] as unknown[], cursor: 0 }))
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useEffect: (effect: () => unknown) => { hooks.effects.push(effect) },
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    const index = hooks.cursor++
    if (!(index in hooks.states)) hooks.states[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [hooks.states[index], (next: unknown) => {
      hooks.states[index] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(hooks.states[index]) : next
    }]
  },
}))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: 'button', PluginArtworkDefault: 'svg', PluginArtworkSubagent: 'svg', Switch: 'input', StateDot: 'span',
  Toast: 'aside', Modal: 'dialog', IconSettingsOutlineRegular: 'svg',
  IconWarningOutlineRegular: 'svg', IconChevronRightOutlineRegular: 'svg', Tag: 'span',
}))
import { ComputerUseSettings } from '../../src/client/computer-use.tsx'

afterEach(() => { hooks.effects = []; hooks.states = []; hooks.cursor = 0; vi.unstubAllGlobals() })

type Node = { type: string | ((props: any) => Node); props: Record<string, any> }
const nodes = (value: unknown): Node[] => Array.isArray(value) ? value.flatMap(nodes)
  : value && typeof value === 'object' && 'type' in value && 'props' in value
    ? [value as Node, ...nodes((value as Node).props.children)] : []
const component = (tree: Node, name: string): Node | undefined => nodes(tree).find(node => typeof node.type === 'function' && node.type.name === name)
const render = (node: Node): Node => (node.type as (props: Node['props']) => Node)(node.props)

/** What the Host route reports about the official Computer Use. */
interface OfficialHost { officialSupported: boolean; officialPlatform?: 'macos' | 'windows' }
const MACOS: OfficialHost = { officialSupported: true, officialPlatform: 'macos' }
const WINDOWS: OfficialHost = { officialSupported: true, officialPlatform: 'windows' }

/** Where the Computer Use component renders: the Plugins list's card, the page's header actions, or the page. */
type Mode = 'overview' | 'actions' | 'page'

interface CuaFormSeed {
  status?: 'loading' | 'ready' | 'unavailable'
  enabled?: boolean
  writable?: boolean
}

/**
 * Mount the Computer Use component in `mode` against a Host that reports `host` and exposes a `ui-cua` config form.
 */
async function mountOfficialComputerUse(host: OfficialHost, seed: CuaFormSeed = {}, { mode = 'page' }: { mode?: Mode } = {}) {
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ commandMode: true, ...host }) })))
  const cuaRow = {
    entryId: 'include:cua',
    moduleName: '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native',
    enabled: true,
    fiberPhase: 'active',
  }
  const plugins: Record<string, unknown>[] = [cuaRow]
  const formState = {
    status: seed.status ?? 'ready',
    value: { enabled: seed.enabled ?? false },
    base: {},
    user: {},
    revision: 1,
    writable: seed.writable ?? true,
  }
  const listeners = new Set<() => void>()
  const form = {
    getSnapshot: () => ({ ...formState, value: { ...formState.value } }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: vi.fn(async (field: string, value: unknown) => {
      if (field === 'enabled') formState.value.enabled = Boolean(value)
      for (const listener of listeners) listener()
      return true
    }),
    unset: vi.fn(async () => true),
    mutate: vi.fn(async () => true),
  }
  const pluginManager = {
    listPlugins: vi.fn(async () => ({ ok: true as const, value: plugins })),
    setPluginEnabled: vi.fn(),
  }
  const navigation = { openBundle: vi.fn(), openItem: vi.fn(), openList: vi.fn() }
  const ctx: any = {
    on: () => () => {},
    get: (name: string) => {
      if (name === 'pluginNavigation') return navigation
      if (name === 'configForms') return { get: (ns: string) => ns === 'ui-cua' ? form : undefined }
      return undefined
    },
    remote: { $on: () => () => {}, pluginManager },
  }
  const page = (as: Mode = 'page') => {
    hooks.cursor = 0
    return ComputerUseSettings({ context: ctx as Context, zh: true, mode: as }) as unknown as Node
  }
  const settle = async (as: Mode = 'page') => {
    page(as)
    for (const effect of hooks.effects.splice(0)) effect()
    await new Promise(resolve => setTimeout(resolve, 0))
    hooks.effects = []
  }
  await settle(mode)
  const view = () => {
    const tree = page()
    hooks.effects = []
    const row = component(tree, 'OfficialComputerUseRow')
    const body = row === undefined ? undefined : render(row)
    return {
      count: nodes(tree).find(node => node.props.className === 'dshNextComponentSectionCount')!.props.children as string,
      row: body,
      title: body === undefined ? undefined : nodes(body).find(node => node.props.className === 'dshNextComponentRowId')!.props.children as string,
      toggle: body === undefined ? undefined : nodes(body).find(node => node.type === 'input' && String(node.props.label).startsWith('启用 ')),
      open: body === undefined ? undefined : nodes(body).find(node => node.type === 'button' && node.props.className === 'dshNextComponentRowOpen'),
      state: body === undefined ? undefined : nodes(body).find(node => node.props.className === 'dshNextComponentRowState')!.props.children as unknown[],
      description: body === undefined ? undefined : nodes(body).find(node => node.props.className === 'dshNextComponentRowModule' && typeof node.props.children === 'string')!.props.children as string,
    }
  }
  return { pluginManager, plugins, form, formState, navigation, settle, view }
}

it('switches built-in official Computer Use on the Computer Use (Next) page on macOS 14 and later', async () => {
  const app = await mountOfficialComputerUse(MACOS)
  let view = app.view()
  expect(view.row!.props['data-plugin-row']).toBe('official-computer-use')
  expect(view.title).toBe('macOS Computer Use')
  expect(view.row!.props['data-state']).toBe('off')
  expect(view.description).toBe('官方 Computer Use，需要 macOS 14 及以上。开启后所有会话都改用它，不再加载 Computer Use（Next）。访问每个应用前会先请你授权，系统权限在插件详情中设置。')
  expect(view.toggle!.props.label).toBe('启用 macOS Computer Use')
  expect(view.toggle!.props.checked).toBe(false)
  expect(view.toggle!.props.disabled).toBe(false)
  expect(view.toggle!.props.title).toBeUndefined()
  expect(view.state).toContain('已关闭')
  expect(view.count).toBe('共 2 个 · 1 运行中 · 1 已停用')
  expect(view.open).toBeUndefined()
  expect(view.row!.props['data-opens']).toBeUndefined()

  view.toggle!.props.onChange(true)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(app.form.set).toHaveBeenCalledWith('enabled', true)
  expect(app.navigation.openItem).not.toHaveBeenCalled()
  view = app.view()
  expect(view.toggle!.props.checked).toBe(true)
  expect(view.state).toContain('等待加载')

  // Once on, the row opens the built-in official Computer Use page in the Plugins panel.
  expect(view.row!.props['data-opens']).toBeDefined()
  expect(view.open!.props['aria-label']).toBe('查看 macOS Computer Use 的插件详情')
  view.open!.props.onClick()
  expect(app.navigation.openItem).toHaveBeenCalledExactlyOnceWith('ui-cua')

  // The macOS provider comes up after the runtime group mounts.
  app.plugins.push({ entryId: 'include:cua-macos', moduleName: '@deepseek-ai/dsh-cua-macos', enabled: true, fiberPhase: 'active' })
  await app.settle()
  view = app.view()
  expect(view.row!.props['data-state']).toBeUndefined()
  expect(view.state).toContain('运行中')
  expect(view.count).toBe('共 2 个 · 2 运行中')

  view.toggle!.props.onChange(false)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(app.form.set).toHaveBeenLastCalledWith('enabled', false)
  view = app.view()
  expect(view.toggle!.props.checked).toBe(false)
  expect(view.open).toBeUndefined()
  expect(app.navigation.openItem).toHaveBeenCalledOnce()
})

it('switches built-in Windows Computer Use where the package carries its helper', async () => {
  const app = await mountOfficialComputerUse(WINDOWS)
  let view = app.view()
  expect(view.title).toBe('Windows Computer Use')
  expect(view.toggle!.props.label).toBe('启用 Windows Computer Use')
  expect(view.description).toBe('官方 Computer Use（Windows 内置版）。开启后所有会话都改用它，不再加载 Computer Use（Next）。访问每个应用前会先请你授权；点击、滚动和拖拽会移动系统鼠标，部分输入需要目标窗口在前台。')
  expect(view.toggle!.props.disabled).toBe(false)
  view.toggle!.props.onChange(true)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(app.form.set).toHaveBeenCalledWith('enabled', true)
  // Only the Windows provider tells whether it runs here.
  app.plugins.push({ entryId: 'include:cua-macos', moduleName: '@deepseek-ai/dsh-cua-macos', enabled: true, fiberPhase: 'active' })
  await app.settle()
  view = app.view()
  expect(view.state).toContain('等待加载')
  app.plugins.push({ entryId: 'include:cua-windows', moduleName: '@deepseek-ai/dsh-cua-windows', enabled: true, fiberPhase: 'active' })
  await app.settle()
  view = app.view()
  expect(view.state).toContain('运行中')
  expect(view.open!.props['aria-label']).toBe('查看 Windows Computer Use 的插件详情')
  expect(view.count).toBe('共 2 个 · 2 运行中')
})

it('greys out the official Computer Use switch, off and locked, in a Windows build without its helper', async () => {
  const app = await mountOfficialComputerUse({ officialSupported: false, officialPlatform: 'windows' }, { enabled: true })
  const view = app.view()
  expect(view.title).toBe('Windows Computer Use')
  expect(view.row!.props['data-state']).toBe('off')
  expect(view.toggle!.props.checked).toBe(false)
  expect(view.toggle!.props.disabled).toBe(true)
  expect(view.toggle!.props.title).toBe('当前安装包没有带 Windows Computer Use 的辅助程序')
  expect(view.state).toContain('当前安装包不支持')
  expect(view.count).toBe('共 2 个 · 1 运行中 · 1 已停用')
  expect(view.open).toBeUndefined()
  expect(view.row!.props['data-opens']).toBeUndefined()
})

it('keeps the official Computer Use switch locked before macOS 14', async () => {
  const app = await mountOfficialComputerUse({ officialSupported: false, officialPlatform: 'macos' })
  const view = app.view()
  expect(view.toggle!.props.checked).toBe(false)
  expect(view.toggle!.props.disabled).toBe(true)
  expect(view.toggle!.props.title).toBe('macOS Computer Use 需要 macOS 14 及以上')
  expect(view.state).toContain('当前系统不支持')
})

it('shows the official row at once when the page opens again', async () => {
  const app = await mountOfficialComputerUse(MACOS)
  expect(app.view().title).toBe('macOS Computer Use')
  app.view().toggle!.props.onChange(true)
  await new Promise(resolve => setTimeout(resolve, 0))
  hooks.states = []
  const view = app.view()
  expect(view.title).toBe('macOS Computer Use')
  expect(view.toggle!.props.checked).toBe(true)
  expect(view.count).toBe('共 2 个 · 1 运行中 · 1 已停用')
})

it('caches the platform from overview/actions and omits the row on Linux or when ui-cua is unavailable', async () => {
  const app = await mountOfficialComputerUse(WINDOWS, { enabled: true }, { mode: 'overview' })
  await app.settle('actions')
  expect(fetch).toHaveBeenCalledOnce()
  hooks.states = []
  expect(app.view().title).toBe('Windows Computer Use')

  const linux = await mountOfficialComputerUse({ officialSupported: false }, { status: 'unavailable' })
  expect(linux.view().row).toBeUndefined()
  expect(linux.view().count).toBe('共 1 个 · 1 运行中')
})

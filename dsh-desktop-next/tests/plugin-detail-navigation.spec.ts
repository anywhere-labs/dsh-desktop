import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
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
  IconWarningOutlineRegular: 'svg', Tag: 'span',
}))
import { BETA_PLUGIN_BUNDLES, registerPluginControls } from '../src/client/plugin-controls.tsx'
import { OFFICIAL_ENVIRONMENT_BUNDLE } from '../src/upstream-family-labels.ts'
import { ComputerUseSettings } from '../src/client/computer-use.tsx'

afterEach(() => { hooks.effects = []; hooks.states = []; hooks.cursor = 0; vi.unstubAllGlobals() })

type Node = { type: string | ((props: any) => Node); props: Record<string, any> }
const jsx = (type: Node['type'], props: Node['props']): Node => ({ type, props })
const nodes = (value: unknown): Node[] => Array.isArray(value) ? value.flatMap(nodes)
  : value && typeof value === 'object' && 'type' in value && 'props' in value
    ? [value as Node, ...nodes((value as Node).props.children)] : []
const component = (tree: Node, name: string): Node | undefined => nodes(tree).find(node => typeof node.type === 'function' && node.type.name === name)
const render = (node: Node): Node => (node.type as (props: Node['props']) => Node)(node.props)
/** The switch an EnableSwitch renders; dsh 0.2.2 wraps it with its progress announcement. */
const switchOf = (enable: Node): Node => nodes(render(enable)).find(node => typeof node.props.onChange === 'function')!
const listNodes = (tree: Node | Node[]): Node[] => Array.isArray(tree) ? tree : nodes(tree)
/** Group ids on the two-pane My Plugins workspace sidebar. */
const groups = (tree: Node | Node[]): string[] => listNodes(tree).filter(node => node.props['data-mine-group']).map(node => node.props['data-mine-group'])
/** Sidebar rows rendered inside the My Plugins workspace navigation. */
const sidebarEntries = (tree: Node | Node[]): Node[] => listNodes(tree).filter(node => node.props['data-plugin-package'] || node.props['data-plugin-item'])

/** Execute the installed official page, replacing only its external services and React hook scheduler. */
function fixture(desktop = false) {
  const hookState: unknown[] = []
  let cursor = 0
  const layoutEffects: (() => void)[] = []
  let Page: (props: Record<string, unknown>) => Node
  let navigation: any
  let apply: (context: unknown) => void
  const source = readFileSync(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-client-ui-plugin-manager/client'), 'utf8')
  const officialBundles = {
    CONNECTOR_BUNDLES: [],
    EXTENSION_BUNDLES: ['@deepseek-ai/dsh-experimental-voice-input-bundle'],
    MORE_BUNDLES: ['@deepseek-ai/dsh-office-frame-forwarding-bundle'],
  }
  const hiddenBundles = new Set(['@deepseek-ai/dsh-client-ui-exec-host'])
  const require = (id: string) => {
    if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'fragment' }
    if (id === 'react') return {
      useState(initial: unknown) {
        const index = cursor++
        if (!(index in hookState)) hookState[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial
        return [hookState[index], (value: unknown) => { hookState[index] = value }]
      },
      useCallback: <T,>(fn: T) => fn,
      useMemo: <T,>(fn: () => T) => fn(),
      useEffect() {}, useId: () => 'description', useRef: (init: unknown = null) => ({ current: init }),
      // Unmounted headless renders have no DOM refs for scroll-position layout effects.
      useLayoutEffect() {},
    }
    if (id === 'react-dom') return {}
    if (id === '@deepseek-ai/dsh-client-ui-primitives' || id === '@deepseek-ai/dsh-client-ui-primitives/client') return new Proxy({}, { get: (_, name) => (props: Node['props']) => jsx(String(name), props) })
    if (id === '@deepseek-ai/dsh-client-ui-slots' || id === '@deepseek-ai/dsh-client-ui-slots/client') return { resolveSlotLabel: (label: unknown) => label }
    if (id === '@deepseek-ai/dsh-official-bundles') return officialBundles
    if (id === '@deepseek-ai/dsh-plugin-manager/catalog') return {
      listedInPlugins: (pkg: { name: string }) => !hiddenBundles.has(pkg.name),
    }
    if (id === '@deepseek-ai/dsh-util-text-search') return {
      localizedValues: (value: unknown) => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value as Record<string, string>) : [],
      TextSearchIndex: class {
        items: any[]
        constructor(items: any[]) { this.items = items }
        search(query: string) { return query.trim() === '' ? this.items : this.items }
      },
    }
    if (id === '@deepseek-ai/dsh-client-store') return {
      createSnapshotStore: (state: unknown) => {
        let current = state
        return { getSnapshot: () => current, set: (next: unknown) => { current = next }, subscribe: () => () => {} }
      },
      defineStore: ({ init, actions }: any) => ({ create: () => {
        const state = init()
        return { getSnapshot: () => state, subscribe: () => () => {}, actions: Object.fromEntries(Object.entries(actions).map(([name, action]) =>
          [name, (...args: unknown[]) => (action as any)(state, ...args)])) }
      } }),
    }
    throw new Error(`Unexpected browser dependency: ${id}`)
  }
  runInNewContext(source, { ...(desktop ? { dshDesktop: {} } : {}), window: { __ModuleLoader__: { load: (entry: { factory: (require: unknown) => { apply: typeof apply } }) => { apply = entry.factory(require).apply } } } })
  const noop = () => () => {}
  apply!({ inject: noop, effect: (effect: () => void) => effect(), on: noop, provide: noop,
    locale: { register: noop, bind: () => (key: string) => key, resolveText: (text: string) => text }, remote: { $on: noop },
    remoteAccess: { whenAccess: (_method: string, body: () => Iterable<unknown>) => { [...body()] } },
    layout: { panelInfo: { subscribe: noop }, selectPanel: vi.fn() }, reflect: { provide: noop },
    configForms: { describe: () => ({ getSnapshot: () => ({}), subscribe: noop }), get: () => undefined },
    slots: { registerFactory: noop, inject: (_name: string, register: () => unknown) => {
      const result = register()
      if (result && typeof result === 'object' && Symbol.iterator in result) [...result as Iterable<unknown>]
    }, register: (options: { name: string; store?: any }, view: typeof Page) => {
      if (options.name === 'main') { Page = view; navigation = options.store.create() }
      return () => {}
    } },
  })
  const remote = { name: '@agents-anywhere/dsh-bridge-next', enabled: true, installed: false, optional: true, official: true,
    availability: 'installation', removable: false,
    version: '0.1.0', description: 'Remote connection', rows: [{ entryId: undefined as string | undefined, rowId: 'bridge', moduleName: 'bridge', enabled: true, phase: 'active' }] }
  const official = { ...remote, name: 'official-team', rows: [] }
  const state = { status: 'ready', refreshStatus: 'idle', packages: [official, remote], busy: [] as string[], notice: null, highlight: null, confirm: null,
    install: { open: false }, versions: {}, update: null }
  const item = { id: 'desktop-next-computer-use', label: 'Computer Use (Next)' }
  const ledger = { items: [item], itemControls: new Set(), bundles: new Set([remote.name]), rows: new Set(), sections: [],
    groups: [] as { id: string; label: string; bundles: string[] }[],
    hiddenBundles: new Set([remote.name]), hiddenItems: new Set([item.id]), hasOverview: true }
  let overview: { onOpenBundle(name: string): void; onOpenItem(id: string): void } | undefined
  let tab: { openPackage(name: string): void } | undefined
  const tabs: { id: string; label: string }[] = []
  const setEnabled = vi.fn()
  const installFrom = vi.fn()
  const setRowEnabled = vi.fn()
  const props = {
    useDocumentPortal: () => 'portal',
    useMediaQuery: () => false,
    useStore: (select: (state: unknown) => unknown) => select(navigation.getSnapshot()), actions: navigation.actions,
    t: (key: string) => key, ensure: vi.fn(), resolveText: (text: string) => text,
    useConfigurations: () => [], usePluginManager: () => state, useConfigLedger: () => ledger, usePluginTabs: () => tabs,
    useSections: () => [], setEnabled, setRowEnabled, installFrom,
    useClientSync: (select: (sync: { syncing: boolean; failures: unknown[] }) => unknown) => select({ syncing: false, failures: [] }), retryClient: vi.fn(),
    useBundleDetails: (select: (details: unknown) => unknown) => select({}),
    useLocale: (select: (locale: { active: string }) => unknown) => select({ active: 'en' }),
    useTheme: (select: (theme: { active: { colorScheme: 'light' | 'dark' } }) => unknown) => select({ active: { colorScheme: 'light' } }),
    detailImage: () => undefined, retryDetail: vi.fn(),
    createHeaderRef: () => () => {}, ensureVersions: vi.fn(), loadDetail: vi.fn(),
    renderFactorySlot: (name: string, owner: Record<string, unknown>) => jsx('factory', { name, owner }),
    renderSlot: (name: string, owner: Record<string, unknown>, options?: unknown) => {
      if (name === 'plugins.overview') overview = owner as typeof overview
      if (name === 'plugins.tab') tab = owner as typeof tab
      return jsx('slot', { name, owner, options })
    },
  }
  return { state, remote, item, ledger, tabs, actions: navigation.actions, setEnabled, setRowEnabled, installFrom,
    page: () => {
      cursor = 0
      const tree = Page!(props)
      for (const effect of layoutEffects.splice(0)) effect()
      return tree
    },
    overview: () => overview!, tab: () => tab!,
  }
}

const expandTree = (node: unknown): Node[] => {
  const out: Node[] = []
  const visit = (value: unknown) => {
    if (Array.isArray(value)) { for (const child of value) visit(child); return }
    if (!value || typeof value !== 'object' || !('type' in value) || !('props' in value)) return
    const current = value as Node
    out.push(current)
    if (typeof current.type === 'function' && ['MyPluginsWorkspace', 'PackageDetail', 'ItemDetail', 'PluginDetailHero', 'PluginEnableButton'].includes(current.type.name)) {
      try { visit(render(current)) } catch { /* fall through to declared props */ }
    }
    visit(current.props.children)
    if (current.props.actions) visit(current.props.actions)
  }
  visit(node)
  return out
}

it('opens an overview-owned bundle through the official detail with native header actions, switch, settings and component rows', () => {
  const app = fixture()
  const list = app.page()
  const expanded = expandTree(list)
  expect(groups(expanded)).toEqual(['desktop-overview', 'experimental'])
  expect(sidebarEntries(expanded).map(node => node.props['data-plugin-package'])).toEqual(['official-team'])
  expect(nodes(list).find(node => 'data-empty' in node.props)?.props['data-empty']).toBeUndefined()
  app.overview().onOpenBundle(app.remote.name)
  const page = app.page()
  const detail = component(page, 'PackageDetail')!
  expect(detail.props.pkg.name).toBe(app.remote.name)
  const body = expandTree(detail)
  const toggle = nodes(body).find(node => typeof node.type === 'function' && node.type.name === 'PluginEnableButton')!
  toggle.props.onChange(false)
  expect(app.setEnabled).toHaveBeenCalledWith(app.remote.name, false)
  expect(nodes(body).some(node => node.props.name === 'plugins.detail.actions')).toBe(true)
  expect(nodes(body).some(node => node.props.name === 'plugins.bundle.config')).toBe(true)
  expect(component(detail, 'RowsSection') || body.find(node => typeof node.type === 'function' && node.type.name === 'RowsSection')).toMatchObject({ props: { rows: app.remote.rows } })
})

it('uses the official item detail without adding Computer Use to the basic group or changing the card count', () => {
  const app = fixture()
  app.page()
  app.overview().onOpenItem(app.item.id)
  const detail = component(app.page(), 'ItemDetail')!
  const body = expandTree(detail)
  const action = body.find(node => node.props.name === 'plugins.detail.actions')!
  expect(action.props.owner.subject).toEqual({ kind: 'item', id: app.item.id })
  expect(body.some(node => node.props.name === 'plugins.item' && node.props.owner.view === 'page')).toBe(true)
  app.actions.setView({ kind: 'list' })
  const backExpanded = expandTree(app.page())
  expect(groups(backExpanded)).toEqual(['desktop-overview', 'experimental'])
  expect(sidebarEntries(backExpanded).map(node => node.props['data-plugin-package'])).toEqual(['official-team'])
  app.overview().onOpenItem('missing')
  expect(component(app.page(), 'ItemDetail')).toBeUndefined()
  app.overview().onOpenBundle('missing')
  expect(component(app.page(), 'PackageDetail')).toBeUndefined()
})

it('labels the Computer Use (Next) item in the active language', () => {
  let language = 'zh'
  const items: { name: string; label?: () => string }[] = []
  const ctx = {
    inject: (_services: unknown, callback: (context: unknown) => void) => { callback(ctx) },
    locale: { bind: () => (key: string) => key === 'language' ? language : key },
    slots: {
      inject: (_name: string, callback: () => unknown) => { callback() },
      register: (options: { name: string; label?: () => string }) => { items.push(options); return () => {} },
    },
  }
  registerPluginControls(ctx as unknown as Context)
  const item = items.find(options => options.name === 'plugins.item')!
  expect(item.label?.()).toBe('Computer Use（Next）')
  language = 'en'
  expect(item.label?.()).toBe('Computer Use (Next)')
})

it('preserves ordinary official cards and their navigation when no overview entries are hidden', () => {
  const app = fixture()
  app.ledger.hiddenBundles.clear()
  app.ledger.hiddenItems.clear()
  const list = expandTree(app.page())
  expect(groups(list)).toEqual(['desktop-overview', 'builtin', 'experimental'])
  expect(sidebarEntries(list)).toHaveLength(3)
  app.actions.setView({ kind: 'package', name: 'official-team' })
  expect(component(app.page(), 'PackageDetail')?.props.pkg.name).toBe('official-team')
})

it('keeps an official optional bundle in the experimental sidebar group with its artwork and details', () => {
  const app = fixture()
  const name = '@deepseek-ai/dsh-experimental-voice-input-bundle'
  const { meta } = JSON.parse(readFileSync(createRequire(import.meta.url).resolve(`${name}/locale/zh.json`), 'utf8'))
  const voiceInput = { ...app.remote, name, enabled: false, meta: { ...meta, icon: '/voice-input/icon.svg' },
    rows: [{ rowId: 'voice-input', moduleName: '@deepseek-ai/dsh-experimental-client-ui-voice-input', entryId: 'include:voice-input', enabled: false, phase: 'disabled' }] }
  app.state.packages.push(voiceInput)
  const list = expandTree(app.page())
  expect(groups(list)).toEqual(['desktop-overview', 'experimental'])
  const entry = list.find(node => node.props['data-plugin-package'] === name)!
  expect(entry).toBeDefined()
  app.actions.setView({ kind: 'package', name })
  const detail = expandTree(component(app.page(), 'PackageDetail')!)
  const rowsSection = detail.find(node => typeof node.type === 'function' && node.type.name === 'RowsSection')!
  expect(rowsSection.props.rows).toEqual(voiceInput.rows)
  const toggle = detail.find(node => typeof node.type === 'function' && node.type.name === 'PluginEnableButton')!
  toggle.props.onChange(true)
  expect(app.setEnabled).toHaveBeenLastCalledWith(name, true)
})

it('surfaces an upstream-hidden bundle (Execution Host) in the Desktop beta group with its notice above PackageDetail', () => {
  const app = fixture()
  const environment = { ...app.remote, name: OFFICIAL_ENVIRONMENT_BUNDLE, enabled: false, rows: [] }
  app.state.packages.push(environment)
  // Outside any Desktop group, upstream listedInPlugins excludes it.
  expect(sidebarEntries(expandTree(app.page())).some(node => node.props['data-plugin-package'] === environment.name)).toBe(false)
  // Claimed by Desktop's Beta plugins group, it appears in desktop-beta with initiallyVisibleCount 4 and pinEnabled true.
  app.ledger.groups.push({ id: 'beta', label: 'Beta plugins', bundles: [environment.name] })
  const list = expandTree(app.page())
  expect(groups(list)).toEqual(['desktop-overview', 'desktop-beta', 'experimental'])
  const ws = component(app.page(), 'MyPluginsWorkspace')!
  const betaGroup = ws.props.groups.find((g: any) => g.id === 'desktop-beta')
  expect(betaGroup).toMatchObject({ id: 'desktop-beta', label: 'Beta plugins', initiallyVisibleCount: 4, pinEnabled: true })
  expect(betaGroup.entries.map((e: any) => e.packageName)).toEqual([environment.name])
  // Opening the bundle renders its plugins.group notice above PackageDetail.
  app.actions.setView({ kind: 'package', name: environment.name })
  const page = app.page()
  const notice = nodes(page).find(node => node.props.name === 'plugins.group')!
  expect([notice.props.owner, notice.props.options]).toEqual([{ group: 'beta' }, { only: 'beta' }])
  expect(component(page, 'PackageDetail')?.props.pkg.name).toBe(environment.name)
})


it('seeds PluginControls, AgentBridgeSettings, and ComputerUseSettings from the official snapshot and first-mount cache without disabling switches on remount', async () => {
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
  const packages = [
    { name: 'dsh-community-market', enabled: true },
    { name: 'dshmarket', enabled: false },
    { name: '@agents-anywhere/dsh-agent-bridge', enabled: true },
  ]
  const cuaRow = {
    entryId: 'include:cua',
    moduleName: '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native',
    enabled: true,
    fiberPhase: 'active',
  }
  const listBundles = vi.fn(async () => ({ ok: true as const, value: packages }))
  const listPlugins = vi.fn(async () => ({ ok: true as const, value: [cuaRow] }))
  let OverviewView: ((props: any) => Node) | undefined
  const ctx: any = {
    get: (key: string) => key === 'slots' ? ctx.slots : undefined,
    on: () => () => {},
    inject: (_services: unknown, callback: (context: unknown) => void) => { callback(ctx) },
    remote: {
      $on: () => () => {},
      pluginManager: { listBundles, listPlugins, setBundleEnabled: vi.fn(), setPluginEnabled: vi.fn() },
      pluginMarket: { listIndexes: vi.fn(async () => ({ ok: true as const, value: [] })) },
    },
    slots: {
      _core: {
        entries: (name: string) => name === 'main' ? [{
          options: { key: 'plugins' },
          inject: () => ({
            hooks: {
              pluginManager: {
                getSnapshot: () => ({ status: 'ready', packages }),
              },
            },
          }),
        }] : [],
      },
      inject: (_name: string, callback: () => unknown) => { callback() },
      register: (options: { name: string }, view: (props: any) => Node) => {
        if (options.name === 'plugins.overview') OverviewView = view
        return () => {}
      },
    },
  }
  registerPluginControls(ctx as Context)
  // Registration must not reach the Host: both listings block its event loop
  // and would delay the first window's account and onboarding state.
  await Promise.resolve()
  expect(listBundles).not.toHaveBeenCalled()
  expect(listPlugins).not.toHaveBeenCalled()

  // The first mount loads the listings and fills the per-context cache.
  const props = {
    context: ctx,
    t: (key: string) => key === 'language' ? 'zh' : key,
    onOpenBundle: vi.fn(),
    onOpenItem: vi.fn(),
  }
  render(component(OverviewView!(props), 'ComputerUseSettings')!)
  for (const effect of hooks.effects.splice(0)) effect()
  await vi.waitFor(() => {
    expect(listBundles).toHaveBeenCalledTimes(1)
    expect(listPlugins).toHaveBeenCalledTimes(1)
  })
  await Promise.all([listBundles.mock.results[0]!.value, listPlugins.mock.results[0]!.value])
  await new Promise(resolve => setTimeout(resolve, 0))

  // Simulate remounting the Installed Plugins page while background refresh RPCs are still in flight
  listBundles.mockReturnValue(new Promise(() => {}))
  listPlugins.mockReturnValue(new Promise(() => {}))
  hooks.states = []
  hooks.cursor = 0
  hooks.effects = []

  const tree = OverviewView!(props)
  const marketSwitch = nodes(tree).find(node => node.type === 'input' && node.props.label === '启用插件市场')!
  expect(marketSwitch.props.checked).toBe(true)
  expect(marketSwitch.props.disabled).toBe(false)

  const remoteCard = nodes(tree).find(
    node => typeof node.type === 'function' && node.type.name === 'PluginCard' && node.props.title === '远程桌面与连接',
  )!
  expect(typeof remoteCard.props.icon.type === 'function' && remoteCard.props.icon.type.name).toBe('BundleArtwork')
  expect(typeof remoteCard.props.icon.props.fallback?.type === 'function' && remoteCard.props.icon.props.fallback.type.name).toBe('AgentBridgePluginArtwork')
  const remoteNode = render(component(tree, 'AgentBridgeSettings')!)
  const remoteSwitch = nodes(remoteNode).find(node => node.type === 'input' && node.props.label === '启用远程桌面与连接')!
  expect(remoteSwitch.props.checked).toBe(true)
  expect(remoteSwitch.props.disabled).toBe(false)

  const cuaCard = nodes(tree).find(
    node => typeof node.type === 'function' && node.type.name === 'PluginCard' && node.props.title === 'Computer Use（Next）',
  )!
  expect(typeof cuaCard.props.icon.type === 'function' && cuaCard.props.icon.type.name).toBe('ComputerUsePluginArtwork')
  const cuaNode = render(component(tree, 'ComputerUseSettings')!)
  const cuaSwitch = nodes(cuaNode).find(node => node.type === 'input' && node.props.label === '启用 Computer Use（Next）')!
  expect(cuaSwitch.props.checked).toBe(true)
  expect(cuaSwitch.props.disabled).toBe(false)
})

it('renders the on-demand /computer-use command sub-switch on the Computer Use detail page (default on) and updates it via the Host route', async () => {
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
  let savedCommandMode = true
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as { commandMode?: boolean }
      savedCommandMode = Boolean(body.commandMode)
    }
    return {
      ok: true,
      json: async () => ({ commandMode: savedCommandMode }),
    }
  })
  vi.stubGlobal('fetch', fetchMock)

  const cuaRow = {
    entryId: 'include:cua',
    moduleName: '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native',
    enabled: true,
    fiberPhase: 'active',
  }
  const ctx: any = {
    on: () => () => {},
    remote: {
      $on: () => () => {},
      pluginManager: {
        listBundles: vi.fn(async () => ({ ok: true as const, value: [] })),
        listPlugins: vi.fn(async () => ({ ok: true as const, value: [cuaRow] })),
        setPluginEnabled: vi.fn(),
      },
    },
  }

  hooks.cursor = 0
  let pageTree = ComputerUseSettings({ context: ctx as Context, zh: true, mode: 'page' }) as unknown as Node
  for (const effect of hooks.effects.splice(0)) effect()
  await new Promise(resolve => setTimeout(resolve, 0))

  hooks.cursor = 0
  pageTree = ComputerUseSettings({ context: ctx as Context, zh: true, mode: 'page' }) as unknown as Node
  const sectionCount = nodes(pageTree).find(node => node.props.className === 'dshNextComponentSectionCount')!
  expect(sectionCount.props.children).toBe('共 1 个 · 1 运行中')
  const rowNode = nodes(pageTree).find(node => node.props['data-plugin-row'] === 'computer-use-command')!
  expect(rowNode.props['data-state']).toBeUndefined()
  const rowIcon = nodes(rowNode).find(
    node => typeof node.type === 'function' && node.type.name === 'ComputerUsePluginArtwork',
  )!
  expect(rowIcon).toBeDefined()
  expect(rowIcon.props.size).toBe(30)
  const commandSwitch = nodes(pageTree).find(
    node => node.type === 'input' && node.props.label === '按需命令加载（/computer-use）',
  )!
  expect(commandSwitch).toBeDefined()
  expect(commandSwitch.props.checked).toBe(true)
  expect(commandSwitch.props.disabled).toBe(false)

  commandSwitch.props.onChange(false)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(fetchMock).toHaveBeenCalledWith(
    '/api/desktop-next/computer-use',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ commandMode: false }),
    }),
  )

  hooks.cursor = 0
  pageTree = ComputerUseSettings({ context: ctx as Context, zh: true, mode: 'page' }) as unknown as Node
  const updatedSwitch = nodes(pageTree).find(
    node => node.type === 'input' && node.props.label === '按需命令加载（/computer-use）',
  )!
  expect(updatedSwitch.props.checked).toBe(false)
  const offRow = nodes(pageTree).find(node => node.props['data-plugin-row'] === 'computer-use-command')!
  expect(offRow.props['data-state']).toBe('off')

  // When the parent Computer Use plugin is disabled, the component row hides its switch and displays "已关闭"
  hooks.states = []
  hooks.effects = []
  hooks.cursor = 0
  cuaRow.enabled = false
  savedCommandMode = true
  const disabledCtx: any = {
    on: () => () => {},
    remote: {
      $on: () => () => {},
      pluginManager: {
        listBundles: vi.fn(async () => ({ ok: true as const, value: [] })),
        listPlugins: vi.fn(async () => ({ ok: true as const, value: [cuaRow] })),
        setPluginEnabled: vi.fn(),
      },
    },
  }
  pageTree = ComputerUseSettings({ context: disabledCtx as Context, zh: true, mode: 'page' }) as unknown as Node
  for (const effect of hooks.effects.splice(0)) effect()
  await new Promise(resolve => setTimeout(resolve, 0))

  hooks.cursor = 0
  pageTree = ComputerUseSettings({ context: disabledCtx as Context, zh: true, mode: 'page' }) as unknown as Node
  const disabledRow = nodes(pageTree).find(node => node.props['data-plugin-row'] === 'computer-use-command')!
  expect(disabledRow.props['data-state']).toBe('off')
  const disabledState = nodes(pageTree).find(node => node.props.className === 'dshNextComponentRowState')!
  expect(disabledState.props.children).toContain('已关闭')
  const hiddenSwitch = nodes(pageTree).find(
    node => node.type === 'input' && node.props.label === '按需命令加载（/computer-use）',
  )
  expect(hiddenSwitch).toBeUndefined()
})

it('reads the dshmarket download region from its status route, so quick configuration selects the Global index', async () => {
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
  // dshmarket reports its region only on its status route; a path it does not serve answers 404.
  const fetchMock = vi.fn(async (url: string) => url === '/dsh-market/status'
    ? { ok: true, json: async () => ({ region: 'global', regions: ['global', 'china'] }) }
    : { ok: false, status: 404, json: async () => ({ error: 'not found' }) })
  vi.stubGlobal('fetch', fetchMock)
  const packages = [
    { name: 'dsh-community-market', enabled: false },
    { name: 'dshmarket', enabled: true },
    { name: '@deepseek-ai/dsh-experimental-plugin-market-bundle', enabled: true },
  ]
  const custom = 'https://custom.example.com/index.json'
  const listIndexes = vi.fn(async () => ({ ok: true as const, value: [{ url: custom }] }))
  const setIndexes = vi.fn(async (_urls: string[]) => ({ ok: true as const, value: undefined }))
  let OverviewView: ((props: any) => Node) | undefined
  const ctx: any = {
    get: (key: string) => key === 'slots' ? ctx.slots : undefined,
    on: () => () => {},
    inject: (_services: unknown, callback: (context: unknown) => void) => { callback(ctx) },
    remote: {
      $on: () => () => {},
      pluginManager: { listBundles: vi.fn(async () => ({ ok: true as const, value: packages })), setBundleEnabled: vi.fn() },
      pluginMarket: { listIndexes, setIndexes, search: vi.fn(async () => ({ ok: true as const, value: {} })) },
    },
    slots: {
      _core: {
        entries: (name: string) => name === 'main' ? [{
          options: { key: 'plugins' },
          inject: () => ({ hooks: { pluginManager: { getSnapshot: () => ({ status: 'ready', packages }) } } }),
        }] : [],
      },
      inject: (_name: string, callback: () => unknown) => { callback() },
      register: (options: { name: string }, view: (props: any) => Node) => {
        if (options.name === 'plugins.overview') OverviewView = view
        return () => {}
      },
    },
  }
  registerPluginControls(ctx as Context)
  const props = { context: ctx, t: (key: string) => key === 'language' ? 'zh' : key, onOpenBundle: vi.fn(), onOpenItem: vi.fn() }
  const closed = component(render(component(OverviewView!(props), 'MarketSourcesButton')!), 'MarketSourcesDialog')!
  const Dialog = closed.type as (props: Node['props']) => Node
  // The overview's own state setters would write into the dialog's hook slots below.
  const dialogProps = { ...closed.props, open: true, onClose: vi.fn(), onChanged: vi.fn() }

  // Open the source configuration on hook slots of its own and run its mount effects.
  hooks.states = []
  hooks.effects = []
  hooks.cursor = 0
  Dialog(dialogProps)
  for (const effect of hooks.effects.splice(0)) effect()
  await vi.waitFor(() => { expect(listIndexes).toHaveBeenCalledTimes(1) })
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/dsh-market/status', expect.objectContaining({ cache: 'no-store' }))

  hooks.cursor = 0
  const quick = nodes(Dialog(dialogProps)).find(node => node.type === 'button' && node.props.children === '快速配置')!
  quick.props.onClick()
  await vi.waitFor(() => { expect(setIndexes).toHaveBeenCalledTimes(2) })
  const global = 'https://realguan.github.io/dsh-plugin-market/dsh-index.json'
  // The selected index is saved alone first, then the full list with it in front.
  expect(setIndexes).toHaveBeenNthCalledWith(1, [global])
  expect(setIndexes).toHaveBeenNthCalledWith(2, [global, 'https://api.dshfind.com/market/dsh-index.json', custom])
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(dialogProps.onChanged).toHaveBeenCalledTimes(1)
  hooks.cursor = 0
  expect(nodes(Dialog(dialogProps)).filter(node => node.props.role === 'alert')).toEqual([])
})

it('hides the uninstall button on installation-shipped bundles even when installed is true while keeping it on profile bundles', () => {
  const app = fixture()
  const bundled = {
    name: '@agents-anywhere/dsh-agent-bridge',
    enabled: true,
    installed: true,
    optional: true,
    official: true,
    availability: 'installation',
    removable: false,
    version: '1.0.0',
    description: 'Agent Bridge',
    rows: [],
  }
  const userRemovable = {
    name: 'user-removable-plugin',
    enabled: true,
    installed: true,
    optional: false,
    official: false,
    availability: 'profile',
    removable: true,
    version: '1.0.0',
    description: 'User plugin',
    rows: [],
  }
  const userReadOnly = {
    ...userRemovable,
    name: 'user-readonly-plugin',
    removable: false,
  }
  app.state.packages.push(bundled, userRemovable, userReadOnly)
  app.ledger.hiddenBundles.add(bundled.name)

  app.page()
  app.overview().onOpenBundle(bundled.name)
  const bundledBody = expandTree(component(app.page(), 'PackageDetail')!)
  expect(bundledBody.find(node => typeof node.type === 'function' && node.type.name === 'PackageMoreMenu')).toBeUndefined()
  expect(bundledBody.find(node => node.props['aria-label'] === 'uninstallLabel')).toBeUndefined()

  app.actions.setView({ kind: 'package', name: userRemovable.name })
  const removableBody = expandTree(component(app.page(), 'PackageDetail')!)
  const moreMenu = removableBody.find(node => typeof node.type === 'function' && node.type.name === 'PackageMoreMenu')
  expect(moreMenu).toBeDefined()
  expect(moreMenu!.props.busy).toBe(false)

  app.actions.setView({ kind: 'package', name: userReadOnly.name })
  const readOnlyBody = expandTree(component(app.page(), 'PackageDetail')!)
  expect(readOnlyBody.find(node => typeof node.type === 'function' && node.type.name === 'PackageMoreMenu')).toBeUndefined()
  expect(readOnlyBody.find(node => node.props['aria-label'] === 'uninstallLabel')).toBeUndefined()
})

it('opens the bundled Tokens Anywhere overview entry through the official detail with an active enable switch and no uninstall action', () => {
  const app = fixture()
  const tokens = {
    name: '@agents-anywhere/dsh-tokens-anywhere',
    enabled: false,
    installed: false,
    optional: true,
    official: true,
    removable: false,
    availability: 'installation',
    version: '1.0.0',
    meta: { title: { zh: 'Tokens Anywhere', en: 'Tokens Anywhere' }, description: { zh: 'desc', en: 'desc' } },
    rows: [],
  }
  app.state.packages.push(tokens as any)
  app.ledger.hiddenBundles.add(tokens.name)

  const list = expandTree(app.page())
  expect(groups(list)).toEqual(['desktop-overview', 'experimental'])
  expect(sidebarEntries(list).map(node => node.props['data-plugin-package'])).toEqual(['official-team'])

  app.overview().onOpenBundle(tokens.name)
  const detail = component(app.page(), 'PackageDetail')!
  expect(detail.props.pkg.name).toBe(tokens.name)
  const body = expandTree(detail)
  expect(body.some(node => node.props.children === 'statusNotInstalled')).toBe(false)
  expect(body.find(node => typeof node.type === 'function' && node.type.name === 'PackageMoreMenu')).toBeUndefined()
  expect(body.find(node => node.props['aria-label'] === 'uninstallLabel')).toBeUndefined()
  const toggle = body.find(node => typeof node.type === 'function' && node.type.name === 'PluginEnableButton')!
  expect(toggle.props.disabled).toBe(false)
  toggle.props.onChange(true)
  expect(app.setEnabled).toHaveBeenCalledWith(tokens.name, true)
})

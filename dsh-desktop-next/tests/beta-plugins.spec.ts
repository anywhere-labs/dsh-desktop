import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'

const hooks = vi.hoisted(() => ({ states: [] as unknown[], cursor: 0 }))
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useCallback: <T,>(fn: T) => fn,
  useEffect: () => {},
  useId: () => 'im-test',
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
  SegmentedControl: 'tabs', SegmentedTabs: 'tabs', Button: 'button', PluginArtworkDefault: 'svg', Switch: 'input', StateDot: 'span',
  Toast: 'aside', Modal: 'dialog', IconSettingsOutlineRegular: 'svg', IconWarningOutlineRegular: 'svg', Tag: 'span',
}))
import { BETA_PLUGIN_BUNDLES, BETA_PLUGINS_GROUP, registerPluginControls } from '../src/client/plugin-controls.tsx'
import { OFFICIAL_ENVIRONMENT_BUNDLE, OFFICIAL_OAR_SUBAGENTS } from '../src/upstream-family-labels.ts'

afterEach(() => { hooks.states = []; hooks.cursor = 0; vi.unstubAllGlobals() })

type Node = { type: string | ((props: any) => Node); props: Record<string, any> }
const nodes = (value: unknown): Node[] => Array.isArray(value) ? value.flatMap(nodes)
  : value && typeof value === 'object' && 'type' in value && 'props' in value
    ? [value as Node, ...nodes((value as Node).props.children)] : []
const named = (tree: unknown, name: string): Node[] => nodes(tree).filter(node => typeof node.type === 'function' && node.type.name === name)
const BASE_BUNDLES = [
  'dsh-community-market',
  'dshmarket',
  '@agents-anywhere/dsh-bridge-next',
  '@agents-anywhere/dsh-tokens-anywhere',
  '@agents-anywhere/dsh-organize',
  '@agents-anywhere/dsh-agent-bridge',
]

/** Register the Plugins overview against a Host whose official manager lists these bundles. */
function overview(packages: Record<string, any>[]) {
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
  const configs = new Map<string, (props: any) => Node>()
  const hidden: string[] = []
  const groups: { options: Record<string, any>; view: (props: any) => Node }[] = []
  const locale = { language: 'zh' }
  let View: ((props: any) => Node) | undefined
  const setBundleEnabled = vi.fn(async () => ({ ok: true as const, value: { application: 'applied' } }))
  const ctx: any = {
    get: (key: string) => key === 'slots' ? ctx.slots : undefined,
    on: () => () => {},
    inject: (_services: unknown, callback: (context: unknown) => void) => { callback(ctx) },
    locale: { bind: () => (key: string) => key === 'language' ? locale.language : key },
    remote: {
      $on: () => () => {},
      pluginManager: { listBundles: vi.fn(async () => ({ ok: true as const, value: packages })), setBundleEnabled },
    },
    slots: {
      // The official page's snapshot seeds the first render, as on a Host that already listed its bundles.
      _core: { entries: (name: string) => name === 'main' ? [{ options: { key: 'plugins' },
        inject: () => ({ hooks: { pluginManager: { getSnapshot: () => ({ status: 'ready', packages }) } } }) }] : [] },
      inject: (_name: string, callback: () => unknown) => { callback() },
      register: (options: Record<string, any>, view: (props: any) => Node) => {
        if (options.name === 'plugins.bundle.config') configs.set(options.key, view)
        if (options.name === 'plugins.overview') View = view
        if (options.name === 'plugins.bundle.hidden') hidden.push(options.key)
        if (options.name === 'plugins.group') groups.push({ options, view })
        return () => {}
      },
    },
  }
  registerPluginControls(ctx as Context)
  const onOpenBundle = vi.fn()
  const props = { context: ctx, t: (key: string) => key === 'language' ? 'zh' : key, onOpenBundle, onOpenItem: vi.fn() }
  return { configs, hidden, groups, locale, onOpenBundle, setBundleEnabled, tree: () => { hooks.cursor = 0; return View!(props) } }
}

it('lists OAR subagents, Environment and on-demand IM and sidechat in Beta plugins', () => {
  expect(BETA_PLUGIN_BUNDLES).toEqual([
    OFFICIAL_OAR_SUBAGENTS.bundle,
    OFFICIAL_ENVIRONMENT_BUNDLE,
    '@deepseek-ai/dsh-im-bundle',
    '@deepseek-ai/dsh-client-ui-sidechat',
  ])
  const page = overview(BASE_BUNDLES.map(name => ({ name, enabled: false })))
  expect(page.hidden).toEqual(BASE_BUNDLES)
  expect(page.groups).toHaveLength(1)
  const { options } = page.groups[0]!
  expect([options.id, options.order, options.locale]).toEqual([BETA_PLUGINS_GROUP, 0, 'desktop-next'])
  expect(options.inject()).toEqual({ bundles: BETA_PLUGIN_BUNDLES })
  expect(options.label()).toBe('Beta 插件')
  page.locale.language = 'en'
  expect(options.label()).toBe('Beta plugins')
})

it('keeps Remote Control, Tokens Anywhere, Computer Use (Next), Plugin Organize and Agent Bridge as the cards above the official groups', async () => {
  const page = overview([
    ...BASE_BUNDLES.map(name => ({ name, enabled: false, installed: false, optional: true, availability: 'installation' })),
    { name: OFFICIAL_OAR_SUBAGENTS.bundle, enabled: false },
  ])
  const cards = named(page.tree(), 'PluginCard')
  expect(cards.map(node => node.props.title)).toEqual(['远程控制', 'Tokens Anywhere', 'Computer Use（Next）', '插件整理', 'Agent 接入'])
  const [remoteCard, tokensCard, , organizeCard, agentBridgeCard] = cards
  expect(typeof remoteCard!.props.icon.type === 'function' && remoteCard!.props.icon.type.name).toBe('BundleArtwork')
  expect(typeof tokensCard!.props.icon.type === 'function' && tokensCard!.props.icon.type.name).toBe('BundleArtwork')
  expect(typeof organizeCard!.props.icon.type === 'function' && organizeCard!.props.icon.type.name).toBe('BundleArtwork')
  expect(typeof agentBridgeCard!.props.icon.type === 'function' && agentBridgeCard!.props.icon.type.name).toBe('BundleArtwork')
  hooks.states = []; hooks.cursor = 0
  const remoteFallback = (remoteCard!.props.icon.type as (props: any) => Node)(remoteCard!.props.icon.props)
  expect(typeof remoteFallback.type === 'function' && remoteFallback.type.name).toBe('RemoteControlPluginArtwork')
  hooks.states = []; hooks.cursor = 0
  const tokensFallback = (tokensCard!.props.icon.type as (props: any) => Node)(tokensCard!.props.icon.props)
  expect(typeof tokensFallback.type === 'function' && tokensFallback.type.name).toBe('TokensAnywherePluginArtwork')
  hooks.states = []; hooks.cursor = 0
  const organizeFallback = (organizeCard!.props.icon.type as (props: any) => Node)(organizeCard!.props.icon.props)
  expect(typeof organizeFallback.type === 'function' && organizeFallback.type.name).toBe('OrganizePluginArtwork')
  hooks.states = []; hooks.cursor = 0
  const agentBridgeFallback = (agentBridgeCard!.props.icon.type as (props: any) => Node)(agentBridgeCard!.props.icon.props)
  expect(typeof agentBridgeFallback.type === 'function' && agentBridgeFallback.type.name).toBe('AgentBridgePluginArtwork')
  tokensCard!.props.onOpen()
  expect(page.onOpenBundle).toHaveBeenCalledWith('@agents-anywhere/dsh-tokens-anywhere')
  const tokensSettings = named(tokensCard, 'TokensAnywhereSettings')[0]!
  const renderedTokens = (tokensSettings.type as (props: any) => Node)(tokensSettings.props)
  const tokensOpenButton = nodes(renderedTokens).find(node => node.type === 'button' && node.props.children === '打开配置')!
  expect(tokensOpenButton.props.disabled).toBe(true)
  const tokensToggle = nodes(renderedTokens).find(node => node.type === 'input' && node.props.label === '启用 Tokens Anywhere')!
  expect(tokensToggle.props.checked).toBe(false)
  expect(tokensToggle.props.disabled).toBe(false)
  tokensToggle.props.onChange(true)
  await Promise.resolve()
  expect(page.setBundleEnabled).toHaveBeenCalledWith('@agents-anywhere/dsh-tokens-anywhere', true)
  organizeCard!.props.onOpen()
  expect(page.onOpenBundle).toHaveBeenCalledWith('@agents-anywhere/dsh-organize')
  const organizeSettings = named(organizeCard, 'OrganizeSettings')[0]!
  const renderedOrganize = (organizeSettings.type as (props: any) => Node)(organizeSettings.props)
  const organizeOpenButton = nodes(renderedOrganize).find(node => node.type === 'button' && node.props.children === '打开整理')!
  expect(organizeOpenButton.props.disabled).toBe(true)
  const organizeToggle = nodes(renderedOrganize).find(node => node.type === 'input' && node.props.label === '启用插件整理')!
  expect(organizeToggle.props.checked).toBe(false)
  expect(organizeToggle.props.disabled).toBe(false)
  organizeToggle.props.onChange(true)
  await Promise.resolve()
  expect(page.setBundleEnabled).toHaveBeenCalledWith('@agents-anywhere/dsh-organize', true)

  agentBridgeCard!.props.onOpen()
  expect(page.onOpenBundle).toHaveBeenCalledWith('@agents-anywhere/dsh-agent-bridge')
  const agentBridgeSettings = named(agentBridgeCard, 'AgentBridgeSettings')[0]!
  const renderedAgentBridge = (agentBridgeSettings.type as (props: any) => Node)(agentBridgeSettings.props)
  const agentBridgeOpenButton = nodes(renderedAgentBridge).find(node => node.type === 'button' && node.props.children === '打开配置')!
  expect(agentBridgeOpenButton.props.disabled).toBe(true)
  const agentBridgeToggle = nodes(renderedAgentBridge).find(node => node.type === 'input' && node.props.label === '启用 Agent 接入')!
  expect(agentBridgeToggle.props.checked).toBe(false)
  expect(agentBridgeToggle.props.disabled).toBe(false)
  agentBridgeToggle.props.onChange(true)
  await Promise.resolve()
  expect(page.setBundleEnabled).toHaveBeenCalledWith('@agents-anywhere/dsh-agent-bridge', true)
})

it('reflects enabled state on the built-in Tokens Anywhere card', () => {
  const page = overview([
    { name: '@agents-anywhere/dsh-tokens-anywhere', enabled: true, installed: false, optional: true, availability: 'installation' },
  ])
  const tokensCard = named(page.tree(), 'PluginCard').find(node => node.props.title === 'Tokens Anywhere')!
  const tokensSettings = named(tokensCard, 'TokensAnywhereSettings')[0]!
  const renderedTokens = (tokensSettings.type as (props: any) => Node)(tokensSettings.props)
  const tokensOpenButton = nodes(renderedTokens).find(node => node.type === 'button' && node.props.children === '打开配置')!
  expect(tokensOpenButton.props.disabled).toBe(false)
  tokensOpenButton.props.onClick()
  expect(page.onOpenBundle).toHaveBeenCalledWith('@agents-anywhere/dsh-tokens-anywhere')
  const tokensToggle = nodes(renderedTokens).find(node => node.type === 'input' && node.props.label === '启用 Tokens Anywhere')!
  expect(tokensToggle.props.checked).toBe(true)
  expect(tokensToggle.props.disabled).toBe(false)
})

it('reflects enabled state on the built-in Plugin Organize card', () => {
  const page = overview([
    { name: '@agents-anywhere/dsh-organize', enabled: true, installed: false, optional: true, availability: 'installation' },
  ])
  const organizeCard = named(page.tree(), 'PluginCard').find(node => node.props.title === '插件整理')!
  const organizeSettings = named(organizeCard, 'OrganizeSettings')[0]!
  const renderedOrganize = (organizeSettings.type as (props: any) => Node)(organizeSettings.props)
  const organizeOpenButton = nodes(renderedOrganize).find(node => node.type === 'button' && node.props.children === '打开整理')!
  expect(organizeOpenButton.props.disabled).toBe(false)
  const organizeToggle = nodes(renderedOrganize).find(node => node.type === 'input' && node.props.label === '启用插件整理')!
  expect(organizeToggle.props.checked).toBe(true)
  expect(organizeToggle.props.disabled).toBe(false)
})

it('reflects enabled state on the built-in Agent Bridge card', () => {
  const page = overview([
    { name: '@agents-anywhere/dsh-agent-bridge', enabled: true, installed: false, optional: true, availability: 'installation' },
  ])
  const agentBridgeCard = named(page.tree(), 'PluginCard').find(node => node.props.title === 'Agent 接入')!
  const agentBridgeSettings = named(agentBridgeCard, 'AgentBridgeSettings')[0]!
  const renderedAgentBridge = (agentBridgeSettings.type as (props: any) => Node)(agentBridgeSettings.props)
  const agentBridgeOpenButton = nodes(renderedAgentBridge).find(node => node.type === 'button' && node.props.children === '打开配置')!
  expect(agentBridgeOpenButton.props.disabled).toBe(false)
  agentBridgeOpenButton.props.onClick()
  expect(page.onOpenBundle).toHaveBeenCalledWith('@agents-anywhere/dsh-agent-bridge')
  const agentBridgeToggle = nodes(renderedAgentBridge).find(node => node.type === 'input' && node.props.label === '启用 Agent 接入')!
  expect(agentBridgeToggle.props.checked).toBe(true)
  expect(agentBridgeToggle.props.disabled).toBe(false)
})

it('says on the Beta plugins page that the official plugins are optional and may be incomplete', () => {
  const Notice = overview(BASE_BUNDLES.map(name => ({ name, enabled: false }))).groups[0]!.view
  const zh = Notice({ t: (key: string) => key === 'language' ? 'zh' : key, group: BETA_PLUGINS_GROUP, bundles: BETA_PLUGIN_BUNDLES })
  expect(zh.props.className).toBe('dshNextBetaPluginsNotice')
  // A Chinese notice of one sentence ends without 。, as the official pages write them.
  expect(zh.props.children).toBe('这些插件由官方提供，请按需下载、配置和开启，目前可能还不完善')
  const en = Notice({ t: (key: string) => key === 'language' ? 'en' : key, group: BETA_PLUGINS_GROUP, bundles: BETA_PLUGIN_BUNDLES })
  expect(en.props.children).toBe('These plugins come from the official DeepSeek Harness releases. Download, configure and enable them as you need them; they may still be incomplete.')
})

it('leaves the official IM bundle detail slot to the official IM connector UI', () => {
  const page = overview([])
  expect(page.configs.has('@deepseek-ai/dsh-im-bundle')).toBe(false)
})

it('renders Remote Control, Tokens Anywhere, Plugin Organize and Agent Bridge card icons from bundle meta.icon and falls back on load error', () => {
  const iconDataUrl = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='
  const page = overview([
    { name: '@agents-anywhere/dsh-bridge-next', enabled: true, meta: { icon: iconDataUrl } },
    { name: '@agents-anywhere/dsh-tokens-anywhere', enabled: true, meta: { icon: iconDataUrl } },
    { name: '@agents-anywhere/dsh-organize', enabled: false },
    { name: '@agents-anywhere/dsh-agent-bridge', enabled: true, meta: { icon: iconDataUrl } },
  ])
  const cards = named(page.tree(), 'PluginCard')
  const remoteCard = cards.find(node => node.props.title === '远程控制')!
  const tokensCard = cards.find(node => node.props.title === 'Tokens Anywhere')!
  const organizeCard = cards.find(node => node.props.title === '插件整理')!
  const agentBridgeCard = cards.find(node => node.props.title === 'Agent 接入')!

  hooks.states = []; hooks.cursor = 0
  const renderRemoteIcon = () => {
    hooks.cursor = 0
    return (remoteCard.props.icon.type as (props: any) => Node)(remoteCard.props.icon.props)
  }
  const remoteImg = renderRemoteIcon()
  expect(remoteImg.type).toBe('img')
  expect(remoteImg.props.className).toBe('dshNextPluginIconImage')
  expect(remoteImg.props.src).toBe(iconDataUrl)
  expect(remoteImg.props.width).toBe(36)
  expect(remoteImg.props.height).toBe(36)

  remoteImg.props.onError()
  const remoteAfterError = renderRemoteIcon()
  expect(typeof remoteAfterError.type === 'function' && remoteAfterError.type.name).toBe('RemoteControlPluginArtwork')

  hooks.states = []; hooks.cursor = 0
  const renderTokensIcon = () => {
    hooks.cursor = 0
    return (tokensCard.props.icon.type as (props: any) => Node)(tokensCard.props.icon.props)
  }
  const tokensImg = renderTokensIcon()
  expect(tokensImg.type).toBe('img')
  expect(tokensImg.props.src).toBe(iconDataUrl)
  tokensImg.props.onError()
  const tokensAfterError = renderTokensIcon()
  expect(typeof tokensAfterError.type === 'function' && tokensAfterError.type.name).toBe('TokensAnywherePluginArtwork')

  hooks.states = []; hooks.cursor = 0
  const organizeFallback = (organizeCard.props.icon.type as (props: any) => Node)(organizeCard.props.icon.props)
  expect(typeof organizeFallback.type === 'function' && organizeFallback.type.name).toBe('OrganizePluginArtwork')

  hooks.states = []; hooks.cursor = 0
  const renderAgentBridgeIcon = () => {
    hooks.cursor = 0
    return (agentBridgeCard.props.icon.type as (props: any) => Node)(agentBridgeCard.props.icon.props)
  }
  const agentBridgeImg = renderAgentBridgeIcon()
  expect(agentBridgeImg.type).toBe('img')
  expect(agentBridgeImg.props.src).toBe(iconDataUrl)
  agentBridgeImg.props.onError()
  const agentBridgeAfterError = renderAgentBridgeIcon()
  expect(typeof agentBridgeAfterError.type === 'function' && agentBridgeAfterError.type.name).toBe('AgentBridgePluginArtwork')
})

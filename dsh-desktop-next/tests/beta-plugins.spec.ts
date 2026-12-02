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
import { OFFICIAL_OAR_SUBAGENTS } from '../src/upstream-family-labels.ts'

afterEach(() => { hooks.states = []; hooks.cursor = 0; vi.unstubAllGlobals() })

type Node = { type: string | ((props: any) => Node); props: Record<string, any> }
const nodes = (value: unknown): Node[] => Array.isArray(value) ? value.flatMap(nodes)
  : value && typeof value === 'object' && 'type' in value && 'props' in value
    ? [value as Node, ...nodes((value as Node).props.children)] : []
const named = (tree: unknown, name: string): Node[] => nodes(tree).filter(node => typeof node.type === 'function' && node.type.name === name)
const BASE_BUNDLES = ['dsh-community-market', 'dshmarket', '@agents-anywhere/dsh-bridge-next', '@agents-anywhere/dsh-tokens-anywhere']

/** Register the Plugins overview against a Host whose official manager lists these bundles. */
function overview(packages: Record<string, any>[]) {
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
  const configs = new Map<string, (props: any) => Node>()
  const hidden: string[] = []
  const groups: { options: Record<string, any>; view: (props: any) => Node }[] = []
  const locale = { language: 'zh' }
  let View: ((props: any) => Node) | undefined
  const ctx: any = {
    get: (key: string) => key === 'slots' ? ctx.slots : undefined,
    on: () => () => {},
    inject: (_services: unknown, callback: (context: unknown) => void) => { callback(ctx) },
    locale: { bind: () => (key: string) => key === 'language' ? locale.language : key },
    remote: {
      $on: () => () => {},
      pluginManager: { listBundles: vi.fn(async () => ({ ok: true as const, value: packages })), setBundleEnabled: vi.fn() },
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
  const onSetBundleEnabled = vi.fn()
  const props = { context: ctx, t: (key: string) => key === 'language' ? 'zh' : key, onOpenBundle, onOpenItem: vi.fn(), onSetBundleEnabled, busyBundles: [] as string[] }
  return { configs, hidden, groups, locale, onOpenBundle, onSetBundleEnabled, tree: () => { hooks.cursor = 0; return View!(props) } }
}

it('lists OAR subagents followed by on-demand IM and sidechat in Beta plugins', () => {
  expect(BETA_PLUGIN_BUNDLES).toEqual([OFFICIAL_OAR_SUBAGENTS.bundle, '@deepseek-ai/dsh-im-bundle', '@deepseek-ai/dsh-client-ui-sidechat'])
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

it('keeps Remote Control, Tokens Anywhere and Computer Use (Next) as the only cards above the official groups', () => {
  const page = overview([
    ...BASE_BUNDLES.map(name => name === '@agents-anywhere/dsh-tokens-anywhere'
      ? { name, enabled: false, installed: false, availability: 'missing', installTarget: { spec: `${name}@latest`, version: 'latest' } }
      : { name, enabled: false }),
    { name: OFFICIAL_OAR_SUBAGENTS.bundle, enabled: false },
  ])
  const cards = named(page.tree(), 'PluginCard')
  expect(cards.map(node => node.props.title)).toEqual(['远程控制', 'Tokens Anywhere', 'Computer Use（Next）'])
  const tokensCard = cards[1]!
  expect(tokensCard.props.tags?.props.children).toBe('未安装')
  tokensCard.props.onOpen()
  expect(page.onOpenBundle).toHaveBeenCalledWith('@agents-anywhere/dsh-tokens-anywhere')
  const settings = named(tokensCard, 'TokensAnywhereSettings')[0]!
  const rendered = (settings.type as (props: any) => Node)(settings.props)
  const toggle = nodes(rendered).find(node => node.type === 'input' && node.props.label === '启用 Tokens Anywhere')!
  expect(toggle.props.checked).toBe(false)
  expect(toggle.props.disabled).toBe(false)
  toggle.props.onChange(true)
  expect(page.onSetBundleEnabled).toHaveBeenCalledWith('@agents-anywhere/dsh-tokens-anywhere', true)
})

it('drops the not-installed tag once Tokens Anywhere is installed in the profile', () => {
  const page = overview([
    { name: '@agents-anywhere/dsh-tokens-anywhere', enabled: true, installed: true, availability: 'profile' },
  ])
  const tokensCard = named(page.tree(), 'PluginCard').find(node => node.props.title === 'Tokens Anywhere')!
  expect(tokensCard.props.tags).toBeUndefined()
  const settings = named(tokensCard, 'TokensAnywhereSettings')[0]!
  const rendered = (settings.type as (props: any) => Node)(settings.props)
  const toggle = nodes(rendered).find(node => node.type === 'input' && node.props.label === '启用 Tokens Anywhere')!
  expect(toggle.props.checked).toBe(true)
  expect(toggle.props.disabled).toBe(false)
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

it('opens Feishu/Lark, QQ and routing forms from the official IM bundle detail slot', () => {
  const page = overview([])
  const config = page.configs.get('@deepseek-ai/dsh-im-bundle')!
  const sections = named(config({ t: () => 'zh', view: 'page' }), 'ImSection')
  expect(sections.map(section => [section.props.row, section.props.title])).toEqual([
    ['im', '会话与规则'], ['im-feishu', '飞书 / Lark 机器人'], ['im-qq', 'QQ 机器人'], ['im-session-commands', '会话命令'],
  ])
})

/** Desktop choices on the official Plugins overview, using its manager and existing controls. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { BundleInfo } from '@deepseek-ai/dsh-api-remotes/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-plugin-market/types'
import {
  Button, IconWarningOutlineRegular, Modal, StateDot, Switch, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { readMarketState } from '../../../dsh-community-market/src/client/api.ts'
import { Choice, MARKET_OPTIONS, marketBody, marketTitle } from './DesktopSettingsSection.tsx'
import { en as desktopEn, zh as desktopZh, type DesktopSettingsLocaleKey } from '../../../dsh-plugin-desktop/src/client/desktop-settings-locales.ts'
import { ComputerUseSettings } from './computer-use.tsx'
import { ComputerUsePluginArtwork } from './computer-use-command-ui.tsx'
import { readOfficialBundles } from './official-plugin-snapshot.ts'
import {
  BUILT_IN_MARKET_SOURCES, COMMUNITY_MARKET as COMMUNITY, configureSingleMarketToOfficial, DSH_MARKET as MARKET,
  importMarketSourcesToOfficial, marketToggleTargets, OFFICIAL_CONFIGURABLE_MARKET_SOURCES, OFFICIAL_MARKET,
  readDshMarketRegion, removeMarketSourcesFromOfficial, resolveActiveMarketSource, toggleMarketEndpointInOfficial,
  type BuiltInMarketKey, type MarketName, type MarketRuntimeState,
} from './market-toggle.ts'
import { BETA_ON_DEMAND, OFFICIAL_ENVIRONMENT_BUNDLE, OFFICIAL_IM_BUNDLE, OFFICIAL_OAR_SUBAGENTS, OFFICIAL_PLUGIN_INDEX } from '../upstream-family-labels.ts'
import { listPluginBundles } from './upstream-family.ts'
import type { LaunchPresetBundle } from '../launch-presets.ts'
import { registerLaunchPresets } from './launch-presets.tsx'
import { VERSION_SWITCH_ITEM, VersionSwitchActions } from './plugin-version-switch-control.tsx'

const REMOTE = '@agents-anywhere/dsh-bridge-next'
const TOKENS_ANYWHERE = '@agents-anywhere/dsh-tokens-anywhere'
const ORGANIZE = '@agents-anywhere/dsh-organize'
const AGENT_BRIDGE = '@agents-anywhere/dsh-agent-bridge'
const COMPUTER_ITEM = 'desktop-next-computer-use'

type Translate = (cn: string, en: string) => string

/** Launch choices of the OAR provider rows, on their configuration pages. */
const OAR_LAUNCH_PRESETS: LaunchPresetBundle | undefined = OFFICIAL_OAR_SUBAGENTS

/** The Beta plugins group on the Plugins page includes OAR subagents, Environment, IM bots and on-demand sidechat. */
export const BETA_PLUGINS_GROUP = 'beta'
export const BETA_PLUGIN_BUNDLES: readonly string[] = [
  ...OAR_LAUNCH_PRESETS === undefined ? [] : [OAR_LAUNCH_PRESETS.bundle],
  ...OFFICIAL_ENVIRONMENT_BUNDLE === undefined ? [] : [OFFICIAL_ENVIRONMENT_BUNDLE],
  ...OFFICIAL_IM_BUNDLE === undefined ? [] : [OFFICIAL_IM_BUNDLE],
  ...Object.values(BETA_ON_DEMAND),
]

interface BundlesCacheEntry {
  loaded: boolean
  bundles: BundleInfo[]
  preferredMarket: MarketName
}

const bundlesCache = new WeakMap<Context, BundlesCacheEntry>()

function getBundlesCache(context: Context): BundlesCacheEntry {
  let entry = bundlesCache.get(context)
  if (!entry) {
    const official = readOfficialBundles(context)
    const community = official?.find(row => row.name === COMMUNITY)
    const market = official?.find(row => row.name === MARKET)
    const preferredMarket: MarketName = market?.enabled && !community?.enabled ? MARKET : COMMUNITY
    entry = {
      loaded: official !== undefined,
      bundles: official ?? [],
      preferredMarket,
    }
    bundlesCache.set(context, entry)
  } else if (!entry.loaded) {
    const official = readOfficialBundles(context)
    if (official !== undefined) {
      entry.loaded = true
      entry.bundles = official
      const community = official.find(row => row.name === COMMUNITY)
      const market = official.find(row => row.name === MARKET)
      if (market?.enabled && !community?.enabled) entry.preferredMarket = MARKET
      else if (community?.enabled && !market?.enabled) entry.preferredMarket = COMMUNITY
    }
  }
  return entry
}

// The cache fills on the first mount, never at registration. listBundles reads
// every bundle manifest synchronously on the Host and listPlugins walks the
// whole inventory; calling them at startup stalls the account, credential, and
// onboarding RPCs the first window waits on (the official manager loads lazily).
export function registerPluginControls(ctx: Context): void {
  ctx.inject(['remote', 'remote.pluginManager', 'remote.pluginMarket'], inner => {
    inner.slots.inject('plugins.overview', () => {
      const dispose = inner.slots.register({ name: 'plugins.overview', id: 'desktop-next', order: 0,
        locale: 'desktop-next', inject: () => ({ context: inner }),
      }, PluginControls)
      const hidden = [COMMUNITY, MARKET, REMOTE, TOKENS_ANYWHERE, ORGANIZE, AGENT_BRIDGE]
        .map(key => inner.slots.register({ name: 'plugins.bundle.hidden', key }, () => null))
      // The members leave the official lists for this group's section and More page, which draw the official cards.
      const group = BETA_PLUGIN_BUNDLES.length === 0 ? () => {} : inner.slots.register({ name: 'plugins.group', id: BETA_PLUGINS_GROUP,
        order: 0, label: () => inner.locale.bind('desktop-next')('language') === 'zh' ? 'Beta 插件' : 'Beta plugins',
        locale: 'desktop-next', inject: () => ({ bundles: BETA_PLUGIN_BUNDLES }),
      }, BetaPluginsNotice)
      const item = inner.slots.register({ name: 'plugins.item', id: COMPUTER_ITEM,
        label: () => inner.locale.bind('desktop-next')('language') === 'zh' ? 'Computer Use（Next）' : 'Computer Use (Next)',
        locale: 'desktop-next', inject: () => ({ context: inner }),
      }, ComputerUseItem)
      const hiddenItem = inner.slots.register({ name: 'plugins.item.hidden', key: COMPUTER_ITEM }, () => null)
      const actions = inner.slots.register({ name: 'plugins.detail.actions', id: COMPUTER_ITEM,
        locale: 'desktop-next', inject: () => ({ context: inner }),
      }, ComputerUseActions)
      // A third-party bundle the page's own Update does not cover is replaced from its page instead of uninstalled.
      const versionSwitch = inner.slots.register({ name: 'plugins.detail.actions', id: VERSION_SWITCH_ITEM,
        locale: 'desktop-next', inject: () => ({ context: inner }),
      }, VersionSwitchActions)
      return () => { versionSwitch(); group(); actions(); hiddenItem(); item(); for (const off of hidden) off(); dispose() }
    })
    if (OAR_LAUNCH_PRESETS !== undefined) registerLaunchPresets(inner, OAR_LAUNCH_PRESETS)
  })
}

/** The notice the Beta plugins page shows above its cards. */
function BetaPluginsNotice({ t }: PropsLocale<'desktop-next'> & PropsRuntime<'plugins.group'> & { bundles: readonly string[] }) {
  return <p className="dshNextBetaPluginsNotice" data-next-beta-plugins-notice>
    {t('language') === 'zh'
      ? '这些插件由官方提供，请按需下载、配置和开启，目前可能还不完善'
      : 'These plugins come from the official DeepSeek Harness releases. Download, configure and enable them as you need them; they may still be incomplete.'}
  </p>
}

function PluginControls({ context, t: translate, onOpenBundle, onOpenItem }: PropsLocale<'desktop-next'> & PropsRuntime<'plugins.overview'> & { context: Context }) {
  const zh = translate('language') === 'zh'
  const t = (cn: string, en: string): string => zh ? cn : en
  const desktopCopy = zh ? desktopZh : desktopEn
  const desktopText = (key: string): string => Object.hasOwn(desktopCopy, key) ? desktopCopy[key as DesktopSettingsLocaleKey] : key
  const cache = getBundlesCache(context)
  const [bundles, setBundles] = useState<BundleInfo[]>(() => cache.bundles)
  const [revision, refresh] = useState(0)
  const [loading, setLoading] = useState(() => !cache.loaded)
  const [busy, setBusy] = useState(false)
  const [preferredMarket, setPreferredMarket] = useState<MarketName>(() => cache.preferredMarket)
  const pending = useRef(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  useEffect(() => {
    const reload = (): void => { refresh(value => value + 1) }
    const off = context.remote.$on('plugin-manager/changed', reload)
    const reset = context.on('connection/reset', reload)
    window.addEventListener('focus', reload)
    return () => { off(); reset(); window.removeEventListener('focus', reload) }
  }, [context])
  useEffect(() => {
    let disposed = false
    if (!cache.loaded) setLoading(true)
    void listPluginBundles(context.remote.pluginManager).then(result => {
      if (disposed) return
      if (!result.ok) throw new Error(result.error.message)
      cache.bundles = result.value
      cache.loaded = true
      setBundles(result.value)
    }).catch(failure => {
      if (!disposed) {
        if (!cache.loaded) setBundles([])
        setError(String(failure))
      }
    }).finally(() => { if (!disposed) setLoading(false) })
    return () => { disposed = true }
  }, [cache, context, revision])
  const community = bundles.find(row => row.name === COMMUNITY)
  const market = bundles.find(row => row.name === MARKET)
  const remoteRow = bundles.find(row => row.name === REMOTE)
  const tokensRow = bundles.find(row => row.name === TOKENS_ANYWHERE)
  const organizeRow = bundles.find(row => row.name === ORGANIZE)
  const agentBridgeRow = bundles.find(row => row.name === AGENT_BRIDGE)
  useEffect(() => {
    if (community?.enabled && !market?.enabled) {
      cache.preferredMarket = COMMUNITY
      setPreferredMarket(COMMUNITY)
    }
    if (market?.enabled && !community?.enabled) {
      cache.preferredMarket = MARKET
      setPreferredMarket(MARKET)
    }
  }, [cache, community?.enabled, market?.enabled])
  const change = async (names: readonly string[], enabled: boolean): Promise<void> => {
    if (pending.current || loading) return
    pending.current = true
    setBusy(true); setError(''); setNotice('')
    try {
      // Each Host operation writes its selection under the official Profile lock.
      for (const name of names) {
        const result = await context.remote.pluginManager.setBundleEnabled(name, enabled)
        if (!result.ok) throw new Error(result.error.message)
        const change = result.value
        if (change.application === 'failed' || change.application === 'cancelled') throw new Error(change.error?.diagnostic ?? t('无法更改插件状态。', 'Could not change the plugin state.'))
        if (change.application === 'restart-required') setNotice(t('已保存，请重启后台服务以应用。', 'Saved. Restart the background service to apply.'))
        if (change.application === 'overridden') setNotice(t('已保存，但当前配置覆盖了此选择。', 'Saved, but another configuration overrides this choice.'))
        if (enabled && (name === COMMUNITY || name === MARKET)) {
          cache.preferredMarket = name
          setPreferredMarket(name)
        }
      }
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { pending.current = false; setBusy(false); refresh(value => value + 1) }
  }
  const bothMarkets = community?.enabled === true && market?.enabled === true
  const locked = (row?: BundleInfo): boolean => loading || busy || !row || row.readOnlyReason !== undefined || row.error !== undefined
  const activeMarkets = [community, market].flatMap(row => row?.enabled === true ? [row] : [])
  const marketToggleLocked = loading || busy || marketToggleTargets(bundles, preferredMarket, activeMarkets.length === 0).length === 0
  return <div className="dshNextPluginControls" data-next-plugin-controls>
    <section className="dshDesktopSettingsGroup" data-next-markets aria-labelledby="next-market-title">
      <div className="dshNextMarketHeader">
        <div><h3 id="next-market-title">{desktopText('marketTitle')}</h3>
          <p className="dshDesktopSettingsGroupIntro">{desktopText('marketIntro')}</p></div>
        <div className="dshNextPluginActions">
          <MarketSourcesButton context={context} bundles={bundles} preferredMarket={preferredMarket} zh={zh}
            disabled={loading || busy} onChanged={() => {
              refresh(value => value + 1)
            }} />
          <Switch label={t('启用插件市场', 'Enable plugin market')} checked={activeMarkets.length > 0}
            disabled={marketToggleLocked} onChange={enabled => {
              void change(marketToggleTargets(bundles, preferredMarket, enabled), enabled)
            }} />
        </div>
      </div>
      <div className="dshNextMarketChoices" role="radiogroup" aria-labelledby="next-market-title">
        {MARKET_OPTIONS.filter(option => option.id !== 'disabled').map(option => {
          const isCommunity = option.id === 'community-market'
          const row = isCommunity ? community : market
          return <Choice key={option.id} title={marketTitle(option, desktopText)} body={marketBody(option, desktopText)}
            badge={isCommunity ? desktopText('beta') : undefined} selected={row?.enabled === true && !bothMarkets}
            disabled={locked(row)} action={() => { void change([isCommunity ? COMMUNITY : MARKET], true) }} />
        })}
      </div>
      {bothMarkets && <p role="status" className="dshDesktopSettingsHint">{t('当前两个市场均已开启，请选择保留其中一个。', 'Both markets are currently enabled. Choose which one to keep.')}</p>}
    </section>
    <div className="dshNextPluginSections">
      <PluginCard title={t('远程控制', 'Remote Control')} description={remoteDescription(t)}
        icon={<BundleArtwork key={remoteRow?.meta?.icon} src={remoteRow?.meta?.icon} fallback={<RemoteControlPluginArtwork size={36} />} />} onOpen={() => { onOpenBundle(REMOTE) }}>
        <RemoteControlSettings context={context} t={t} row={remoteRow} loading={loading}
          onChanged={() => { refresh(value => value + 1) }} />
      </PluginCard>
      <PluginCard title="Tokens Anywhere" description={tokensAnywhereDescription(t)}
        icon={<BundleArtwork key={tokensRow?.meta?.icon} src={tokensRow?.meta?.icon} fallback={<TokensAnywherePluginArtwork size={36} />} />} onOpen={() => { onOpenBundle(TOKENS_ANYWHERE) }}>
        <TokensAnywhereSettings context={context} t={t} row={tokensRow} loading={loading}
          onOpen={() => { onOpenBundle(TOKENS_ANYWHERE) }}
          onChanged={() => { refresh(value => value + 1) }} />
      </PluginCard>
      <PluginCard title={t('Computer Use（Next）', 'Computer Use (Next)')} description={computerDescription(t)}
        icon={<ComputerUsePluginArtwork size={36} />} onOpen={() => { onOpenItem(COMPUTER_ITEM) }}>
        <ComputerUseSettings context={context} zh={zh} />
      </PluginCard>
      <PluginCard title={t('插件整理', 'Plugin Organize')} description={organizeDescription(t)}
        icon={<BundleArtwork key={organizeRow?.meta?.icon} src={organizeRow?.meta?.icon} fallback={<OrganizePluginArtwork size={36} />} />} onOpen={() => { onOpenBundle(ORGANIZE) }}>
        <OrganizeSettings context={context} t={t} row={organizeRow} loading={loading}
          onChanged={() => { refresh(value => value + 1) }} />
      </PluginCard>
      <PluginCard title={t('Agent 接入', 'Agent Bridge')} description={agentBridgeDescription(t)}
        icon={<BundleArtwork key={agentBridgeRow?.meta?.icon} src={agentBridgeRow?.meta?.icon} fallback={<AgentBridgePluginArtwork size={36} />} />} onOpen={() => { onOpenBundle(AGENT_BRIDGE) }}>
        <AgentBridgeSettings context={context} t={t} row={agentBridgeRow} loading={loading}
          onOpen={() => { onOpenBundle(AGENT_BRIDGE) }}
          onChanged={() => { refresh(value => value + 1) }} />
      </PluginCard>
    </div>
    {notice && <p role="status" className="dshDesktopSettingsHint">{notice}</p>}
    {error && <div role="alert" className="dshDesktopSettingsError">{error} <Button variant="outline" size="sm" disabled={loading || busy} onClick={() => { setError(''); refresh(value => value + 1) }}>{t('重试', 'Retry')}</Button></div>}
  </div>
}

function MarketSourcesButton({ context, bundles, preferredMarket, zh, disabled, onChanged }: {
  context: Context
  bundles: readonly BundleInfo[]
  preferredMarket: MarketName
  zh: boolean
  disabled: boolean
  onChanged(): void
}) {
  const [open, setOpen] = useState(false)
  const label = zh ? '来源配置' : 'Source configuration'
  return <>
    <Button variant="outline" size="sm" disabled={disabled} onClick={() => { setOpen(true) }}>{label}</Button>
    <MarketSourcesDialog open={open} onClose={() => { setOpen(false) }} context={context} bundles={bundles}
      preferredMarket={preferredMarket} zh={zh} onChanged={onChanged} />
  </>
}

function MarketSourcesDialog({ open, onClose, context, bundles, preferredMarket, zh, onChanged }: {
  open: boolean
  onClose(): void
  context: Context
  bundles: readonly BundleInfo[]
  preferredMarket: MarketName
  zh: boolean
  onChanged(): void
}) {
  const t: Translate = (cn, en) => zh ? cn : en
  const [runtime, setRuntime] = useState<MarketRuntimeState>({})
  const [configuredUrls, setConfiguredUrls] = useState<string[]>([])
  const [busyKeys, setBusyKeys] = useState<readonly string[]>([])
  const pendingKeys = useRef(new Set<string>())
  const operations = useRef(Promise.resolve())
  const [error, setError] = useState('')
  const [revision, refresh] = useState(0)

  const busy = (key: string): boolean => busyKeys.includes(key)
  const communityEnabled = bundles.find(row => row.name === COMMUNITY)?.enabled === true
  const dshMarketEnabled = bundles.find(row => row.name === MARKET)?.enabled === true
  const officialRow = bundles.find(row => row.name === OFFICIAL_MARKET)
  const officialEnabled = officialRow?.enabled === true
  const officialLocked = officialRow !== undefined && (officialRow.readOnlyReason !== undefined || officialRow.error !== undefined)

  useEffect(() => {
    if (!open) return undefined
    const reload = (): void => { refresh(value => value + 1) }
    const offMarket = context.remote.$on('plugin-market/changed', reload)
    const offManager = context.remote.$on('plugin-manager/changed', reload)
    return () => { offMarket(); offManager() }
  }, [context, open])

  useEffect(() => {
    if (!open) return undefined
    let disposed = false
    const controller = new AbortController()
    const loadRuntime = async (): Promise<void> => {
      const nextRuntime: { communitySources?: MarketRuntimeState['communitySources']; dshMarketRegion?: 'global' | 'china' } = {}
      if (communityEnabled) {
        try {
          const state = await readMarketState(controller.signal)
          nextRuntime.communitySources = state.sources
        } catch {
          // Fallback to default community provider if the host route is still warming up.
        }
      }
      if (dshMarketEnabled) {
        // Unset while dshmarket's status route is unavailable, which selects the default region.
        const region = await readDshMarketRegion(controller.signal)
        if (region !== undefined) nextRuntime.dshMarketRegion = region
      }
      if (!disposed) setRuntime(nextRuntime)
      if (officialEnabled) {
        const indexes = await context.remote.pluginMarket.listIndexes()
        if (!disposed) setConfiguredUrls(indexes.ok ? indexes.value.map(item => item.url) : [])
      } else if (!disposed) {
        setConfiguredUrls([])
      }
    }
    void loadRuntime()
    return () => { disposed = true; controller.abort() }
  }, [open, communityEnabled, dshMarketEnabled, officialEnabled, context, revision])

  const resolution = resolveActiveMarketSource(bundles, preferredMarket, runtime)
  const activeMarketDef = BUILT_IN_MARKET_SOURCES.find(item => item.key === resolution.marketKey) ?? BUILT_IN_MARKET_SOURCES[0]!
  const configuredSet = new Set(configuredUrls)

  /**
   * Mark only the clicked control busy. Operations still run one at a time: each reads the configured index list and
   * writes it back whole, so two running together would drop one of the changes.
   */
  const run = (key: string, operation: () => Promise<void>): void => {
    if (pendingKeys.current.has(key)) return
    pendingKeys.current.add(key)
    setBusyKeys([...pendingKeys.current]); setError('')
    operations.current = operations.current.then(operation).catch((failure: unknown) => {
      setError(failure instanceof Error ? failure.message : String(failure))
    }).finally(() => {
      pendingKeys.current.delete(key)
      setBusyKeys([...pendingKeys.current])
      refresh(value => value + 1)
    })
  }

  const handleToggleOfficialMarket = (enabled: boolean): void => {
    run('official-toggle', async () => {
      const result = await context.remote.pluginManager.setBundleEnabled(OFFICIAL_MARKET, enabled)
      if (!result.ok) throw new Error(result.error.message)
      const change = result.value
      if (change.application === 'failed' || change.application === 'cancelled') {
        throw new Error(change.error?.diagnostic ?? t('无法更改插件状态。', 'Could not change the plugin state.'))
      }
      if (!enabled) setConfiguredUrls([])
      onChanged()
    })
  }

  const handleImport = (): void => {
    run('all', async () => {
      const result = await importMarketSourcesToOfficial(context.remote, resolution, officialEnabled, runtime)
      setConfiguredUrls([...result.configuredUrls])
      reloadDiscoverIndexesIfMounted(context)
      onChanged()
    })
  }

  const handleConfigureSingle = (marketKey: BuiltInMarketKey, currentlyConfigured: boolean): void => {
    run(marketKey, async () => {
      if (currentlyConfigured) {
        const nextUrls = await removeMarketSourcesFromOfficial(context.remote, marketKey)
        setConfiguredUrls([...nextUrls])
        onChanged()
      } else {
        const result = await configureSingleMarketToOfficial(context.remote, marketKey, runtime, officialEnabled)
        setConfiguredUrls([...result.configuredUrls])
        reloadDiscoverIndexesIfMounted(context)
        onChanged()
      }
    })
  }

  const handleToggleEndpoint = (endpointUrl: string, enable: boolean): void => {
    run(endpointUrl, async () => {
      const result = await toggleMarketEndpointInOfficial(context.remote, endpointUrl, enable, officialEnabled)
      setConfiguredUrls([...result.configuredUrls])
      if (enable) reloadDiscoverIndexesIfMounted(context)
      onChanged()
    })
  }

  return <Modal open={open} onClose={onClose} title={t('来源配置', 'Source configuration')}
    closeLabel={t('关闭', 'Close')} className="dshNextPermissionsDialog">
    <div className="dshNextPermissionList" data-next-market-sources-dialog>
      <div className="dshNextMarketSourceNotice" role="note">
        <div className="dshNextMarketSourceNoticeCopy">
          <IconWarningOutlineRegular size={14} aria-hidden="true" />
          <span>{t(
            `“快速配置”会自动开启官方的“${OFFICIAL_PLUGIN_INDEX.title.zh}”插件，配置下方各插件市场的默认源，并选中当前所用插件市场对应的源；未开启插件市场或其没有对应源时，选中 dsh-market 默认源。`,
            `"Quick configuration" automatically enables the official "${OFFICIAL_PLUGIN_INDEX.title.en}" plugin, configures the default source of each plugin market below, and selects the source of the plugin market you use; when no plugin market is enabled or it has no adapted source, the dsh-market default source is selected.`,
          )}</span>
        </div>
        <Button variant="primary" size="sm" disabled={busy('all')} onClick={() => { handleImport() }}>
          {busy('all') ? t('正在配置…', 'Configuring…') : t('快速配置', 'Quick configuration')}
        </Button>
      </div>
      {error && <p role="alert" className="dshDesktopSettingsError">{error}</p>}
      <div className="dshNextPermissionRow" role="group" aria-label={t('当前插件市场状态', 'Current plugin market status')}>
        <div className="dshNextPermissionCopy">
          <div className="dshNextMarketSourceTitle">
            <strong>{t('当前使用的插件市场', 'Currently active plugin market')}</strong>
            {resolution.enabled && <Tag>{zh ? activeMarketDef.title.zh : activeMarketDef.title.en}</Tag>}
            {resolution.enabled && activeMarketDef.bundle === COMMUNITY && <Tag>Beta</Tag>}
            {officialEnabled && <Tag tone="info">{t(`官方${OFFICIAL_PLUGIN_INDEX.title.zh}`, `${OFFICIAL_PLUGIN_INDEX.title.en} (official)`)}</Tag>}
          </div>
          {officialEnabled ? (
            <span className="dshNextPermissionStatus" role="status">
              <StateDot state="done" />
              {t(`已开启官方“${OFFICIAL_PLUGIN_INDEX.title.zh}”插件（已配置 ${String(configuredUrls.length)} 个索引源）`,
                `Official "${OFFICIAL_PLUGIN_INDEX.title.en}" plugin enabled (${String(configuredUrls.length)} index sources configured)`)}
            </span>
          ) : !resolution.enabled ? (
            <p className="dshDesktopSettingsHint">
              {t('当前没有配置插件市场', 'No plugin market is currently configured')}
            </p>
          ) : null}
        </div>
      </div>
      <div className="dshNextPermissionRow" role="group" aria-label={t(`官方${OFFICIAL_PLUGIN_INDEX.title.zh}配置`, `Official "${OFFICIAL_PLUGIN_INDEX.title.en}" configuration`)}>
        <div className="dshNextPermissionCopy">
          <div className="dshNextMarketSourceHeaderMain">
            <div className="dshNextMarketSourceTitle">
              <strong>{t(OFFICIAL_PLUGIN_INDEX.title.zh, OFFICIAL_PLUGIN_INDEX.title.en)}</strong>
              {officialRow?.version && <Tag>{`v${officialRow.version}`}</Tag>}
              <Tag tone="info">{t('实验性', 'Experimental')}</Tag>
            </div>
            {officialEnabled && <code className="dshNextMarketSourceUrl">{OFFICIAL_MARKET}</code>}
            <p className="dshDesktopSettingsHint">
              {officialEnabled
                ? t(OFFICIAL_PLUGIN_INDEX.description.zh, OFFICIAL_PLUGIN_INDEX.description.en)
                : t(
                  `开启右侧开关或点击上方“快速配置”以启用官方“${OFFICIAL_PLUGIN_INDEX.title.zh}”，启用后可在下方配置与管理内置插件源。`,
                  `Turn on the switch on the right or click "Quick configuration" above to enable the official "${OFFICIAL_PLUGIN_INDEX.title.en}" and manage built-in sources below.`,
                )}
            </p>
          </div>
        </div>
        <div className="dshNextPluginActions">
          <Switch label={t(`启用官方${OFFICIAL_PLUGIN_INDEX.title.zh}`, `Enable the official "${OFFICIAL_PLUGIN_INDEX.title.en}"`)} checked={officialEnabled}
            disabled={busy('official-toggle') || officialLocked} onChange={enabled => { handleToggleOfficialMarket(enabled) }} />
        </div>
      </div>
      {officialEnabled && <div className="dshNextMarketSourceSectionHeader">
        <div className="dshNextMarketSourceHeaderMain">
          <strong>{t(`可供官方“${OFFICIAL_PLUGIN_INDEX.title.zh}”配置的插件源`, `Plugin sources available for the official "${OFFICIAL_PLUGIN_INDEX.title.en}"`)}</strong>
        </div>
      </div>}
      {officialEnabled && OFFICIAL_CONFIGURABLE_MARKET_SOURCES.map(marketDef => {
        const isCurrentMarket = resolution.enabled && resolution.marketKey === marketDef.key
        const isMarketConfigured = marketDef.sources.some(source => configuredSet.has(source.url))
        return <div key={marketDef.key} className="dshNextPermissionRow" role="group"
          aria-label={zh ? marketDef.title.zh : marketDef.title.en}>
          <div className="dshNextPermissionCopy">
            <div className="dshNextMarketSourceHeader">
              <div className="dshNextMarketSourceHeaderMain">
                <div className="dshNextMarketSourceTitle">
                  <strong>{zh ? marketDef.title.zh : marketDef.title.en}</strong>
                  <Tag>{marketDef.bundle === COMMUNITY ? t('社区插件市场', 'Community Market') : t('dsh-market', 'dsh-market')}</Tag>
                  {marketDef.bundle === COMMUNITY && <Tag>Beta</Tag>}
                  {isCurrentMarket && <Tag tone="info">{t('当前使用', 'In use')}</Tag>}
                  {isMarketConfigured && <Tag tone="success">{t('已配置', 'Configured')}</Tag>}
                </div>
                <p className="dshDesktopSettingsHint">{zh ? marketDef.description.zh : marketDef.description.en}</p>
              </div>
              <div className="dshNextPluginActions">
                <Button variant="outline" size="sm" disabled={busy(marketDef.key)}
                  className={isMarketConfigured ? 'dshNextMarketRemoveBtn' : undefined}
                  onClick={() => { handleConfigureSingle(marketDef.key, isMarketConfigured) }}>
                  {busy(marketDef.key)
                    ? t('正在处理…', 'Processing…')
                    : isMarketConfigured
                      ? t('重置', 'Reset')
                      : t('添加', 'Add')}
                </Button>
              </div>
            </div>
            <div className="dshNextMarketSourceEndpoints">
              {marketDef.sources.map(source => {
                const isConfigured = configuredSet.has(source.url)
                return <div key={source.url} className="dshNextMarketSourceItem" data-market-source-url={source.url}>
                  <div className="dshNextMarketSourceItemMain">
                    <div className="dshNextMarketSourceTitle">
                      <span>{zh ? source.label.zh : source.label.en}</span>
                      {isConfigured && <Tag tone="success">{t('已配置', 'Configured')}</Tag>}
                    </div>
                    <code className="dshNextMarketSourceUrl">{source.url}</code>
                  </div>
                  <Button variant="outline" size="sm" disabled={busy(source.url)}
                    className={isConfigured ? 'dshNextMarketRemoveBtn' : undefined}
                    onClick={() => { handleToggleEndpoint(source.url, !isConfigured) }}>
                    {busy(source.url)
                      ? t('正在处理…', 'Processing…')
                      : isConfigured
                        ? t('删除配置', 'Remove configuration')
                        : t('配置此源', 'Configure source')}
                  </Button>
                </div>
              })}
            </div>
          </div>
        </div>
      })}
    </div>
  </Modal>
}


const remoteDescription = (t: Translate): string => t(
  '通过 Agents Anywhere 从手机或其他设备连接。启用后，在侧边栏的“远程控制”中完成配对。',
  'Connect from your phone or another device with Agents Anywhere. After enabling, pair it from Remote Control in the sidebar.',
)

const tokensAnywhereDescription = (t: Translate): string => t(
  '登录 Tokens Anywhere 账户，自动配置模型，查看余额和用量。',
  'Sign in to your Tokens Anywhere account to get its models set up and see your balance and usage.',
)

const computerDescription = (t: Translate): string => t(
  '让 AI 查看屏幕、操作鼠标和键盘，支持 macOS、Windows 和 Linux。截图理解需要支持图片输入的模型。',
  'Let AI view the screen and control the mouse and keyboard on macOS, Windows and Linux. Understanding screenshots requires a model with image input.',
)

const organizeDescription = (t: Translate): string => t(
  '在插件页添加“整理”标签页，支持自定义分类、拖拽归类排序与一键启停。',
  'Adds an Organize tab to Plugins with custom categories, drag-and-drop grouping, and quick toggles.',
)

const agentBridgeDescription = (t: Translate): string => t(
  '通过 ACP 与原生 AAP v0.1 协议，让外部应用、脚本和 Agents Anywhere 共用 DSH 会话、模型与工具。',
  'Connect external apps, scripts and Agents Anywhere to DSH sessions, models and tools over ACP and native AAP v0.1.',
)

function BundleArtwork({ src, fallback, size = 36 }: {
  readonly src: string | undefined
  readonly fallback: ReactNode
  readonly size?: number
}) {
  const [failedSource, setFailedSource] = useState<string>()
  return src === undefined || src === failedSource
    ? fallback
    : <img className="dshNextPluginIconImage" src={src} width={size} height={size} alt="" onError={() => { setFailedSource(src) }} />
}

function RemoteControlPluginArtwork({ size }: { size: number }) {
  return <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true">
    <path d="M18 6.5C20.6 6.5 22.1 7.6 22.1 10.2V16.9A2.8 2.8 0 0 0 24.9 19.7H29.374A11.5 11.5 0 1 1 18 6.5Z" fill="url(#dsh-remote-control-overview-body)" fillOpacity="0.85" />
    <path d="M23.7 10.3L28.9 18.1H24.9A1.2 1.2 0 0 1 23.7 16.9V10.3Z" fill="url(#dsh-remote-control-overview-flap)" />
    <path d="M12.2 12.6L16.3 16L12.2 19.4" fill="none" stroke="#FFFFFF" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M15.8 21.5H20.8" fill="none" stroke="#FFFFFF" strokeWidth="2.3" strokeLinecap="round" />
    <defs>
      <linearGradient id="dsh-remote-control-overview-body" x1="18" y1="6.5" x2="18" y2="29.5" gradientUnits="userSpaceOnUse">
        <stop stopColor="#7AC2FF" />
        <stop offset="1" stopColor="#4A65E8" />
      </linearGradient>
      <linearGradient id="dsh-remote-control-overview-flap" x1="23.7" y1="10.3" x2="28.9" y2="18.1" gradientUnits="userSpaceOnUse">
        <stop stopColor="#5CE2EE" />
        <stop offset="1" stopColor="#2BB5D6" />
      </linearGradient>
    </defs>
  </svg>
}

function TokensAnywherePluginArtwork({ size }: { size: number }) {
  return <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true">
    <path d="M9.5 9.6L16.7 16.3L9.5 23.0" stroke="url(#tokens-anywhere-overview-chevron)" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" />
    <rect x="14.5" y="25.3" width="14.3" height="3.5" rx="1.4" fill="url(#tokens-anywhere-overview-bar)" />
    <defs>
      <linearGradient id="tokens-anywhere-overview-chevron" x1="8" y1="8" x2="19" y2="25" gradientUnits="userSpaceOnUse">
        <stop stopColor="#7AC2FF" />
        <stop offset="1" stopColor="#4A65E8" />
      </linearGradient>
      <linearGradient id="tokens-anywhere-overview-bar" x1="14.5" y1="27" x2="28.8" y2="27" gradientUnits="userSpaceOnUse">
        <stop stopColor="#5CE2EE" />
        <stop offset="1" stopColor="#2BB5D6" />
      </linearGradient>
    </defs>
  </svg>
}

function OrganizePluginArtwork({ size }: { size: number }) {
  return <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true">
    <g stroke="url(#dsh-organize-overview-grad)" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
      <rect x="7" y="7" width="9" height="9" rx="2.5" fill="url(#dsh-organize-overview-grad)" fillOpacity="0.18" />
      <rect x="20" y="7" width="9" height="9" rx="2.5" />
      <rect x="7" y="20" width="9" height="9" rx="2.5" />
      <rect x="20" y="20" width="9" height="9" rx="2.5" fill="url(#dsh-organize-overview-grad)" fillOpacity="0.18" />
    </g>
    <defs>
      <linearGradient id="dsh-organize-overview-grad" x1="7" y1="7" x2="29" y2="29" gradientUnits="userSpaceOnUse">
        <stop stopColor="#54ECE7" />
        <stop offset="1" stopColor="#658EFF" />
      </linearGradient>
    </defs>
  </svg>
}

function AgentBridgePluginArtwork({ size }: { size: number }) {
  return <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true">
    <path d="M14.5 14.7H21.5M14.5 21.3H21.5" fill="none" stroke="url(#dsh-agent-bridge-overview-pins)" strokeWidth="2.6" strokeLinecap="round" />
    <path d="M10.2 9H14C15.215 9 16.2 9.98497 16.2 11.2V24.8C16.2 26.015 15.215 27 14 27H10.2C7.8804 27 6 25.1196 6 22.8V13.2C6 10.8804 7.8804 9 10.2 9Z" fill="url(#dsh-agent-bridge-overview-left)" />
    <path d="M22 9H25.8C28.1196 9 30 10.8804 30 13.2V22.8C30 25.1196 28.1196 27 25.8 27H22C20.785 27 19.8 26.015 19.8 24.8V11.2C19.8 9.98497 20.785 9 22 9Z" fill="url(#dsh-agent-bridge-overview-right)" />
    <path d="M9.9 15.3L12.7 18L9.9 20.7" fill="none" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M26.1 15.3L23.3 18L26.1 20.7" fill="none" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
    <defs>
      <linearGradient id="dsh-agent-bridge-overview-pins" x1="14.5" y1="18" x2="21.5" y2="18" gradientUnits="userSpaceOnUse">
        <stop stopColor="#5877EC" />
        <stop offset="1" stopColor="#3CC8DF" />
      </linearGradient>
      <linearGradient id="dsh-agent-bridge-overview-left" x1="11.1" y1="9" x2="11.1" y2="27" gradientUnits="userSpaceOnUse">
        <stop stopColor="#7AC2FF" />
        <stop offset="1" stopColor="#4A65E8" />
      </linearGradient>
      <linearGradient id="dsh-agent-bridge-overview-right" x1="24.9" y1="9" x2="24.9" y2="27" gradientUnits="userSpaceOnUse">
        <stop stopColor="#5CE2EE" />
        <stop offset="1" stopColor="#2BB5D6" />
      </linearGradient>
    </defs>
  </svg>
}

function ComputerUseItem({ context, t, view }: PropsLocale<'desktop-next'> & PropsRuntime<'plugins.item'> & { context: Context }) {
  const zh = t('language') === 'zh'
  if (view === 'summary') return computerDescription((cn, en) => zh ? cn : en)
  return <ComputerUseSettings context={context} zh={zh} mode="page" />
}

function ComputerUseActions({ context, t, subject }: PropsLocale<'desktop-next'> & PropsRuntime<'plugins.detail.actions'> & { context: Context }) {
  if (subject.kind !== 'item' || subject.id !== COMPUTER_ITEM) return null
  return <ComputerUseSettings context={context} zh={t('language') === 'zh'} mode="actions" />
}

function PluginCard({ title, description, icon, onOpen, children }: {
  title: string; description: string; icon: ReactNode; onOpen(): void; children: ReactNode
}) {
  return <div className="dshNextPluginCard" data-next-plugin-card>
    <span className="dshNextPluginIcon" aria-hidden="true">{icon}</span>
    <div className="dshNextPluginCardMain">
      <div className="dshNextPluginCardTitle">
        <button type="button" className="dshNextPluginCardOpen" aria-label={`${title} — ${description}`} onClick={onOpen}>{title}</button>
      </div>
      <span className="dshNextPluginCardDescription">{description}</span>
    </div>
    <div className="dshNextPluginCardActions">{children}</div>
  </div>
}

function OrganizeSettings({ context, t, row, loading, onChanged }: {
  context: Context
  t: Translate
  row: BundleInfo | undefined
  loading: boolean
  onChanged(): void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const change = async (enabled: boolean): Promise<void> => {
    if (busy || loading || !row) return
    setBusy(true); setError(''); setNotice('')
    try {
      const result = await context.remote.pluginManager.setBundleEnabled(ORGANIZE, enabled)
      if (!result.ok) throw new Error(result.error.message)
      const change = result.value
      if (change.application === 'failed' || change.application === 'cancelled') throw new Error(change.error?.diagnostic ?? t('无法更改插件状态。', 'Could not change the plugin state.'))
      if (change.application === 'restart-required') setNotice(t('已保存，请重启后台服务以应用。', 'Saved. Restart the background service to apply.'))
      if (change.application === 'overridden') setNotice(t('已保存，但当前配置覆盖了此选择。', 'Saved, but another configuration overrides this choice.'))
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false); onChanged() }
  }
  const openOrganize = (): void => {
    const tab = document.querySelector<HTMLButtonElement>('button[role="tab"][id$="-dsh-organize"]')
    if (tab) { setError(''); tab.click() }
    else setError(t('“整理”标签页尚未就绪，请稍后重试。', 'Organize tab is not ready yet. Try again shortly.'))
  }
  return <div className="dshNextPluginDetail" data-next-dsh-organize>
    <div className="dshNextPluginActions">
      <Button variant="outline" size="sm" disabled={!row?.enabled || loading || busy} onClick={openOrganize}>{t('打开整理', 'Open Organize')}</Button>
      <Switch label={t('启用插件整理', 'Enable Plugin Organize')} checked={row?.enabled ?? false}
        disabled={loading || busy || !row || row.readOnlyReason !== undefined || row.error !== undefined}
        onChange={enabled => { void change(enabled) }} />
    </div>
    {notice && <span role="status" className="dshDesktopSettingsHint">{notice}</span>}
    {error && <span role="alert" className="dshDesktopSettingsError">{error}</span>}
  </div>
}

function AgentBridgeSettings({ context, t, row, loading, onOpen, onChanged }: {
  context: Context
  t: Translate
  row: BundleInfo | undefined
  loading: boolean
  onOpen(): void
  onChanged(): void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const change = async (enabled: boolean): Promise<void> => {
    if (busy || loading || !row) return
    setBusy(true); setError(''); setNotice('')
    try {
      const result = await context.remote.pluginManager.setBundleEnabled(AGENT_BRIDGE, enabled)
      if (!result.ok) throw new Error(result.error.message)
      const change = result.value
      if (change.application === 'failed' || change.application === 'cancelled') throw new Error(change.error?.diagnostic ?? t('无法更改插件状态。', 'Could not change the plugin state.'))
      if (change.application === 'restart-required') setNotice(t('已保存，请重启后台服务以应用。', 'Saved. Restart the background service to apply.'))
      if (change.application === 'overridden') setNotice(t('已保存，但当前配置覆盖了此选择。', 'Saved, but another configuration overrides this choice.'))
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false); onChanged() }
  }
  return <div className="dshNextPluginDetail" data-next-agent-bridge>
    <div className="dshNextPluginActions">
      <Button variant="outline" size="sm" disabled={!row?.enabled || loading || busy} onClick={onOpen}>{t('打开配置', 'Open settings')}</Button>
      <Switch label={t('启用 Agent 接入', 'Enable Agent Bridge')} checked={row?.enabled ?? false}
        disabled={loading || busy || !row || row.readOnlyReason !== undefined || row.error !== undefined}
        onChange={enabled => { void change(enabled) }} />
    </div>
    {notice && <span role="status" className="dshDesktopSettingsHint">{notice}</span>}
    {error && <span role="alert" className="dshDesktopSettingsError">{error}</span>}
  </div>
}

function TokensAnywhereSettings({ context, t, row, loading, onOpen, onChanged }: {
  context: Context
  t: Translate
  row: BundleInfo | undefined
  loading: boolean
  onOpen(): void
  onChanged(): void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const change = async (enabled: boolean): Promise<void> => {
    if (busy || loading || !row) return
    setBusy(true); setError(''); setNotice('')
    try {
      const result = await context.remote.pluginManager.setBundleEnabled(TOKENS_ANYWHERE, enabled)
      if (!result.ok) throw new Error(result.error.message)
      const change = result.value
      if (change.application === 'failed' || change.application === 'cancelled') throw new Error(change.error?.diagnostic ?? t('无法更改插件状态。', 'Could not change the plugin state.'))
      if (change.application === 'restart-required') setNotice(t('已保存，请重启后台服务以应用。', 'Saved. Restart the background service to apply.'))
      if (change.application === 'overridden') setNotice(t('已保存，但当前配置覆盖了此选择。', 'Saved, but another configuration overrides this choice.'))
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false); onChanged() }
  }
  return <div className="dshNextPluginDetail" data-next-tokens-anywhere>
    <div className="dshNextPluginActions">
      <Button variant="outline" size="sm" disabled={!row?.enabled || loading || busy} onClick={onOpen}>{t('打开配置', 'Open settings')}</Button>
      <Switch label={t('启用 Tokens Anywhere', 'Enable Tokens Anywhere')} checked={row?.enabled ?? false}
        disabled={loading || busy || !row || row.readOnlyReason !== undefined || row.error !== undefined}
        onChange={enabled => { void change(enabled) }} />
    </div>
    {notice && <span role="status" className="dshDesktopSettingsHint">{notice}</span>}
    {error && <span role="alert" className="dshDesktopSettingsError">{error}</span>}
  </div>
}

function RemoteControlSettings({ context, t, row, loading, onChanged }: {
  context: Context
  t: Translate
  row: BundleInfo | undefined
  loading: boolean
  onChanged(): void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const change = async (enabled: boolean): Promise<void> => {
    if (busy || loading || !row) return
    setBusy(true); setError(''); setNotice('')
    try {
      const result = await context.remote.pluginManager.setBundleEnabled(REMOTE, enabled)
      if (!result.ok) throw new Error(result.error.message)
      const change = result.value
      if (change.application === 'failed' || change.application === 'cancelled') throw new Error(change.error?.diagnostic ?? t('无法更改插件状态。', 'Could not change the plugin state.'))
      if (change.application === 'restart-required') setNotice(t('已保存，请重启后台服务以应用。', 'Saved. Restart the background service to apply.'))
      if (change.application === 'overridden') setNotice(t('已保存，但当前配置覆盖了此选择。', 'Saved, but another configuration overrides this choice.'))
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false); onChanged() }
  }
  const openPanel = (): void => {
    const trigger = document.querySelector<HTMLButtonElement>('[data-slot="sidebar.footer.action"] button[aria-haspopup="dialog"][aria-label="远程控制"], [data-slot="sidebar.footer.action"] button[aria-haspopup="dialog"][aria-label="Remote Control"], [data-slot="sidebar.footer.action"] button[aria-haspopup="dialog"][aria-label="Mobile connection"], [data-slot="sidebar.footer.action"] button[aria-haspopup="dialog"][aria-label="手机连接"], [data-slot="sidebar.footer.action"] button[aria-haspopup="dialog"][aria-label="Agents Anywhere"]')
    if (trigger) { setError(''); trigger.click() }
    else setError(t('远程控制界面尚未就绪，请稍后重试。', 'Remote control is not ready yet. Try again shortly.'))
  }
  return <div className="dshNextPluginDetail" data-next-remote-control>
    <div className="dshNextPluginActions">
      <Button variant="outline" size="sm" disabled={!row?.enabled || loading || busy} onClick={openPanel}>{t('打开面板', 'Open panel')}</Button>
      <Switch label={t('启用远程控制', 'Enable remote control')} checked={row?.enabled ?? false}
        disabled={loading || busy || !row || row.readOnlyReason !== undefined || row.error !== undefined}
        onChange={enabled => { void change(enabled) }} />
    </div>
    {notice && <span role="status" className="dshDesktopSettingsHint">{notice}</span>}
    {error && <span role="alert" className="dshDesktopSettingsError">{error}</span>}
  </div>
}

function reloadDiscoverIndexesIfMounted(context: Context): void {
  try {
    const slots = context.get('slots') as {
      readonly _core?: {
        readonly entries?: (key: string) => readonly {
          readonly options?: { readonly id?: string }
          readonly inject?: () => {
            readonly reload?: () => void
            readonly hooks?: { readonly discover?: { readonly getSnapshot?: () => { readonly status?: string } } }
          }
        }[]
      }
    } | undefined
    const entries = slots?._core?.entries?.('plugins.tab')
    const entry = entries?.find(item => item.options?.id === 'discover')
    const face = entry?.inject?.()
    if (face?.hooks?.discover?.getSnapshot?.().status !== 'idle') {
      face?.reload?.()
    }
  } catch {
    // Non-fatal UI refresh hint.
  }
}

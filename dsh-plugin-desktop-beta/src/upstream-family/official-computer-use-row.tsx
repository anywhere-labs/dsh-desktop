/**
 * Built-in official Computer Use on the Computer Use (Next) page, titled after the platform whose provider it loads:
 * a row that switches the official `ui-cua` setting through `configForms`, reports whether that platform provider runs,
 * and opens the built-in official Computer Use page (`pluginNavigation.openItem('ui-cua')`) while enabled. The page leaves
 * the row out on platforms that ship no official provider (such as Linux).
 * src/client/computer-use.tsx consumes it as `useOfficialComputerUse` from src/client/upstream-family.ts.
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { IconChevronRightOutlineRegular, StateDot, Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import { ComputerUsePluginArtwork } from '../client/computer-use-command-ui.tsx'

/** Registration id of the built-in official Computer Use settings item and config namespace. */
const OFFICIAL_ITEM = 'ui-cua'
/** Package providing the built-in official Computer Use UI and runtime group. */
const OFFICIAL_PACKAGE = '@deepseek-ai/dsh-cua'
/** Platforms the built-in official Computer Use has a provider for, as the Host route names them. */
type OfficialPlatform = 'macos' | 'windows'
/** The official provider and row title on each supported platform. */
const PLATFORMS: Readonly<Record<OfficialPlatform, { provider: string; title: string }>> = {
  macos: { provider: '@deepseek-ai/dsh-cua-macos', title: 'macOS Computer Use' },
  windows: { provider: '@deepseek-ai/dsh-cua-windows', title: 'Windows Computer Use' },
}
/** The Host settings route; it reports `officialSupported` and `officialPlatform` beside the command mode. */
const COMPUTER_USE_SETTINGS_ROUTE = '/api/desktop-next/computer-use'

interface CuaFormConfig {
  enabled?: boolean
}

const STYLES = `
.dshNextComponentRow[data-opens] .dshNextComponentRowLine { position: relative; margin: -6px -8px; padding: 6px 8px; border-radius: 10px; }
.dshNextComponentRow[data-opens] .dshNextComponentRowLine:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dshNextComponentRowOpen { display: inline-flex; align-items: center; gap: 2px; width: max-content; max-width: 100%; padding: 0; border: 0; background: transparent; color: inherit; text-align: left; font: inherit; cursor: pointer; }
.dshNextComponentRowOpen::after { content: ''; position: absolute; inset: 0; border-radius: 10px; }
.dshNextComponentRowOpen:focus-visible { outline: none; }
.dshNextComponentRowOpen:focus-visible::after { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dshNextComponentRowOpenIcon { flex: none; color: var(--dsw-alias-label-tertiary); }
.dshNextComponentRowLine:hover .dshNextComponentRowOpenIcon { color: var(--dsw-alias-label-primary); }
.dshNextComponentRowSwitch { position: relative; z-index: 1; display: inline-flex; flex: none; }
`

/**
 * Install the official row's styles for the client's lifetime.
 * @returns disposer that removes them.
 */
export function installOfficialComputerUseStyles(): () => void {
  const style = document.createElement('style')
  style.dataset.plugin = 'dsh-plugin-desktop-beta/official-computer-use'
  style.textContent = STYLES
  document.head.append(style)
  return () => style.remove()
}

/** What the Computer Use (Next) page hands the official row. */
export interface OfficialComputerUseOptions {
  context: Context
  t: (chinese: string, english: string) => string
  /**
   * Whether the Computer Use (Next) page is open. The card on the Plugins list and the page's header actions render no row;
   * they ask the Host route once, so the page knows its platform as soon as it opens.
   */
  page: boolean
  /** The page's reload counter, bumped by plugin-manager changes, window focus and writes. */
  revision: number
  onError(message: string): void
  onNotice(message: string): void
  /** Reload the page after a write. */
  onChanged(): void
}

/** The official row and the page's component count with it. */
export interface OfficialComputerUseView {
  row: ReactNode
  componentCount(commandActive: boolean): string
}

/** The fiber phase of each official provider, by module name. */
type ProviderPhases = Readonly<Record<string, string>>

interface OfficialConfigState {
  status: ConfigFormSnapshot<CuaFormConfig>['status']
  enabled: boolean
  writable: boolean
}

/** What the client last read about the built-in official Computer Use; a page that opens again starts from it. */
interface OfficialComputerUseCache {
  config: OfficialConfigState | undefined
  phases: ProviderPhases
  platform: OfficialPlatform | undefined
  supported: boolean
  /** Whether the Host route has answered once. */
  hostRead: boolean
}

const officialComputerUseCache = new WeakMap<Context, OfficialComputerUseCache>()

function officialComputerUseCacheOf(context: Context): OfficialComputerUseCache {
  let entry = officialComputerUseCache.get(context)
  if (entry === undefined) {
    entry = { config: undefined, phases: {}, platform: undefined, supported: false, hostRead: false }
    officialComputerUseCache.set(context, entry)
  }
  return entry
}

function isOfficialProvider(moduleName: string): boolean {
  return Object.values(PLATFORMS).some(({ provider }) => provider === moduleName)
}

function configFormOf(context: Context) {
  return typeof context.get === 'function' ? context.get('configForms')?.get<CuaFormConfig>(OFFICIAL_ITEM) : undefined
}

function readFormState(context: Context): OfficialConfigState | undefined {
  const form = configFormOf(context)
  if (form === undefined) return undefined
  const snapshot = form.getSnapshot()
  return {
    status: snapshot.status,
    enabled: snapshot.value?.enabled === true,
    writable: snapshot.writable,
  }
}

/**
 * Read the built-in official Computer Use config and provider status for the Computer Use (Next) page and render its row.
 * @param options - the page's context, copy, reload counter and notice callbacks.
 * @returns the row, or undefined outside the page, when `ui-cua` config is unavailable, or until the Host names a
 * supported platform.
 */
export function useOfficialComputerUse({ context, t, page, revision, onError, onNotice, onChanged }: OfficialComputerUseOptions): OfficialComputerUseView | undefined {
  const cache = officialComputerUseCacheOf(context)
  const [config, setConfig] = useState<OfficialConfigState | undefined>(() => cache.config ?? readFormState(context))
  const [phases, setPhases] = useState<ProviderPhases>(() => cache.phases)
  const [platform, setPlatform] = useState<OfficialPlatform | undefined>(() => cache.platform)
  const [supported, setSupported] = useState(() => cache.supported)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const form = configFormOf(context)
    if (form === undefined) return
    const sync = (): void => {
      const next = readFormState(context)
      if (next === undefined) return
      cache.config = next
      setConfig(next)
    }
    sync()
    return form.subscribe(sync)
  }, [cache, context, revision])

  useEffect(() => {
    if (!page) return
    let disposed = false
    void context.remote.pluginManager.listPlugins().then(plugins => {
      if (disposed) return
      if (!plugins.ok) throw new Error(plugins.error.message)
      cache.phases = Object.fromEntries(plugins.value.flatMap(item => isOfficialProvider(item.moduleName) && typeof item.fiberPhase === 'string'
        ? [[item.moduleName, item.fiberPhase]] : []))
      setPhases(cache.phases)
    }).catch(failure => { if (!disposed) onError(String(failure)) })
    return () => { disposed = true }
  }, [cache, context, page, revision])

  // The page asks on every reload; the card and the header actions ask once, which a page that opens first can start from.
  useEffect(() => {
    if ((!page && cache.hostRead) || typeof fetch !== 'function') return
    let disposed = false
    void fetch(COMPUTER_USE_SETTINGS_ROUTE, { method: 'GET' })
      .then(async response => {
        if (!response.ok) return
        const payload = await response.json() as { officialSupported?: unknown; officialPlatform?: unknown } | null
        if (disposed) return
        cache.supported = payload?.officialSupported === true
        cache.platform = payload?.officialPlatform === 'macos' || payload?.officialPlatform === 'windows' ? payload.officialPlatform : undefined
        cache.hostRead = true
        setSupported(cache.supported)
        setPlatform(cache.platform)
      })
      .catch(() => {
        // Keep the switch locked while the Host route is unreachable, as in a mock environment.
      })
    return () => { disposed = true }
  }, [cache, page, revision])

  if (!page || config === undefined || config.status === 'unavailable' || platform === undefined) return undefined
  const { provider, title } = PLATFORMS[platform]
  const phase = phases[provider]
  const change = async (enabled: boolean): Promise<void> => {
    const form = configFormOf(context)
    if (busy || form === undefined) return
    setBusy(true); onError(''); onNotice('')
    try {
      const saved = await form.set('enabled', enabled)
      if (!saved) throw new Error(t('无法更改插件状态。', 'Could not change the plugin state.'))
      const next = readFormState(context) ?? { ...config, enabled }
      cache.config = next
      setConfig(next)
    } catch (failure) { onError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false); onChanged() }
  }
  const active = supported && config.enabled && phase === 'active'
  return {
    row: <OfficialComputerUseRow t={t} platform={platform} title={title} enabled={config.enabled} phase={phase} available={supported}
      disabled={busy || config.status !== 'ready' || !config.writable} onChange={enabled => { void change(enabled) }}
      onOpen={() => { if (typeof context.get === 'function') context.get('pluginNavigation')?.openItem(OFFICIAL_ITEM) }} />,
    componentCount: commandActive => {
      const running = [commandActive, active].filter(Boolean).length
      return [t('共 2 个', '2 total'),
        ...running > 0 ? [t(`${String(running)} 运行中`, `${String(running)} running`)] : [],
        ...running < 2 ? [t(`${String(2 - running)} 已停用`, `${String(2 - running)} off`)] : []].join(' · ')
    },
  }
}

/** What the row says about the official Computer Use on each platform, and why its switch is locked where it cannot run. */
function platformCopy(t: (chinese: string, english: string) => string, platform: OfficialPlatform): { description: string; unavailable: string; reason: string } {
  return platform === 'windows' ? {
    description: t(
      '官方 Computer Use（Windows 内置版）。开启后所有会话都改用它，不再加载 Computer Use（Next）。访问每个应用前会先请你授权；点击、滚动和拖拽会移动系统鼠标，部分输入需要目标窗口在前台。',
      'Built-in official Computer Use for Windows. When on, every session uses it instead of Computer Use (Next). It asks for your approval before it accesses each app; clicks, scrolls and drags move the system pointer, and some input needs the target window in the foreground.',
    ),
    unavailable: t('当前安装包不支持', 'Not in this build'),
    reason: t('当前安装包没有带 Windows Computer Use 的辅助程序', 'This build does not include the Windows Computer Use helper'),
  } : {
    description: t(
      '官方 Computer Use，需要 macOS 14 及以上。开启后所有会话都改用它，不再加载 Computer Use（Next）。访问每个应用前会先请你授权，系统权限在插件详情中设置。',
      'The official Computer Use, for macOS 14 and later. When on, every session uses it instead of Computer Use (Next). It asks for your approval before it accesses each app; set its system permissions in the plugin details.',
    ),
    unavailable: t('当前系统不支持', 'Not supported on this system'),
    reason: t('macOS Computer Use 需要 macOS 14 及以上', 'macOS Computer Use requires macOS 14 or later'),
  }
}

/**
 * The switch for built-in official Computer Use, titled after the platform whose provider it loads. Where it cannot run,
 * it stays off and refuses input. While enabled, the whole row opens the official Computer Use settings page in Plugins;
 * the switch keeps its own clicks.
 */
function OfficialComputerUseRow({ t, platform, title, enabled: configured, phase, available, disabled, onChange, onOpen }: {
  t: (chinese: string, english: string) => string
  platform: OfficialPlatform
  title: string
  enabled: boolean
  phase: string | undefined
  available: boolean
  disabled: boolean
  onChange: (enabled: boolean) => void
  onOpen: () => void
}) {
  const copy = platformCopy(t, platform)
  const enabled = available && configured
  const active = enabled && phase === 'active'
  const failed = enabled && !active && phase === 'failed'
  const state = !available ? copy.unavailable
    : !enabled ? t('已关闭', 'Off') : active ? t('运行中', 'Running') : failed ? t('加载失败', 'Failed to load') : t('等待加载', 'Waiting to load')
  return <li className="dshNextComponentRow" data-plugin-row="official-computer-use"
    {...(active ? {} : { 'data-state': 'off' })} {...(enabled ? { 'data-opens': '' } : {})}>
    <div className="dshNextComponentRowLine">
      <span className="dshNextComponentRowIcon" aria-hidden="true">
        <ComputerUsePluginArtwork size={30} />
      </span>
      <div className="dshNextComponentRowMain">
        {enabled
          ? <button type="button" className="dshNextComponentRowOpen" onClick={onOpen}
            aria-label={t(`查看 ${title} 的插件详情`, `View the ${title} plugin details`)}>
            <span className="dshNextComponentRowId">{title}</span>
            <IconChevronRightOutlineRegular className="dshNextComponentRowOpenIcon" />
          </button>
          : <span className="dshNextComponentRowId">{title}</span>}
        <span className="dshNextComponentRowModule">{copy.description}</span>
        <code className="dshNextComponentRowModule">{OFFICIAL_PACKAGE}</code>
      </div>
      <span className="dshNextComponentRowState">
        <StateDot state={active ? 'done' : failed ? 'error' : 'idle'} />
        {state}
      </span>
      <span className="dshNextComponentRowSwitch">
        <Switch label={t(`启用 ${title}`, `Enable ${title}`)} checked={enabled} disabled={!available || disabled}
          title={available ? undefined : copy.reason}
          onChange={onChange} />
      </span>
    </div>
  </li>
}

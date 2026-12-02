/** AA-inspired first-run flow, using the existing Desktop theme and controls. */
import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ArrowLeft, ArrowLeftRight, ArrowRight, Check, ExternalLink, Keyboard, KeyRound, LifeBuoy, LoaderCircle, MousePointer2, Receipt, Scan, Zap } from 'lucide-react'
import { Button } from '../../../dsh-plugin-desktop/src/native-ui/components/ui/button.tsx'
import { Switch } from '../../../dsh-plugin-desktop/src/native-ui/components/ui/switch.tsx'
import { RadioGroup, RadioGroupItem } from '../../../dsh-plugin-desktop/src/native-ui/components/ui/radio-group.tsx'
import { Alert, AlertDescription } from '../../../dsh-plugin-desktop/src/native-ui/components/ui/alert.tsx'
import { DesktopFrame } from '../../../dsh-plugin-desktop/src/native-ui/shared/DesktopFrame.tsx'
import { appIconLabel, DESKTOP_APP_ICONS, isDesktopAppIcon, type DesktopAppIcon } from '../app-icon.ts'
import type { DesktopBridge, DesktopPreferences, DesktopState } from '../desktop-contract.ts'
import { AppIconPreview } from '../client/app-icon-previews.tsx'
import { installPluginControlsStyles } from '../client/plugin-controls-styles.ts'
import { OFFICIAL_PLUGIN_INDEX } from '../upstream-family-labels.ts'
import './onboarding.css'
import whaleArtwork from '../../build/app-icon.icon/Assets/whale-cobalt.svg'
import classicWhaleArtwork from '../../build/classic/app-icon.icon/Assets/DeepSeek.svg'
// Reuse the portable device family artwork and composition from the AA landing page.
import phoneArtwork from './assets/agents-anywhere-phone.webp'
import tabletArtwork from './assets/agents-anywhere-tablet.webp'
type Market = 'community' | 'dsh'
// Keep official dialog dependencies out of recovery and the earlier setup pages.
const DesktopPermissionsButton = lazy(() => import('../client/permissions.tsx').then(module => ({ default: module.DesktopPermissionsButton })))

export function Onboarding({ state, locale, bridge }: { state: Pick<DesktopState, 'selected' | 'features' | 'onboardingComputerUse' | 'onboardingTokensAnywhere'> & { platform?: string; preferences?: Pick<DesktopPreferences, 'browserAccess' | 'networkExposure'> & Partial<Pick<DesktopPreferences, 'macosMaterial' | 'appIcon'>> }; locale: 'zh' | 'en'; bridge: Pick<DesktopBridge, 'command' | 'permissions'> }) {
  const t = (zh: string, en: string) => locale === 'zh' ? zh : en
  const platform = state.platform ?? document.documentElement.dataset.platform ?? new URLSearchParams(location.search).get('platform') ?? undefined
  const material = platform === 'darwin' ? (state.preferences?.macosMaterial ?? (document.documentElement.dataset.material === 'off' ? 'off' : 'transparent')) : 'off'
  const [page, setPage] = useState(0)
  const [direction, setDirection] = useState(1)
  const [transitioning, setTransitioning] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [marketEnabled, setMarketEnabled] = useState(Boolean(state.features.market || state.features.dshMarket))
  const [market, setMarket] = useState<Market>(state.features.market ? 'community' : 'dsh')
  const [officialMarket, setOfficialMarket] = useState(Boolean(state.features.officialMarket))
  const [remote, setRemote] = useState(state.features.remoteControl)
  const [computerUse, setComputerUse] = useState(state.onboardingComputerUse ?? false)
  const [tokensAnywhere, setTokensAnywhere] = useState(state.onboardingTokensAnywhere ?? false)
  const [browserAccess, setBrowserAccess] = useState(state.preferences?.browserAccess ?? false)
  const [networkExposure, setNetworkExposure] = useState<'loopback' | 'lan'>(state.preferences?.browserAccess && state.preferences?.networkExposure === 'lan' ? 'lan' : 'loopback')
  const [appIcon, setAppIcon] = useState<DesktopAppIcon>(state.preferences?.appIcon ?? 'default')
  const appIconRequest = useRef(0)
  const confirmingLan = useRef(false)
  const slide = useRef<HTMLDivElement>(null)
  const navigationLock = useRef(false)
  const saving = useRef(false)
  const mounted = useRef(true)
  const animation = useRef<Animation | undefined>(undefined)
  const disabled = busy || transitioning
  const steps = [t('欢迎', 'Welcome'), t('插件市场', 'Plugin market'), t('远程控制', 'Remote control'), t('Computer Use（Next）', 'Computer Use (Next)'), t('浏览器访问', 'Browser access'), t('恢复模式', 'Recovery'), 'Tokens Anywhere']
  const lastPage = steps.length - 1
  const titles = [t('欢迎使用\nDSH Desktop Beta', 'Welcome to\nDSH Desktop Beta'), t('用插件，\n拓展更多可能。', 'Make room\nfor more possibilities.'), t('离开电脑，\n也能继续。', 'Keep going.\nAway from your desk.'), t('让 AI 帮你\n操作电脑。', 'Let AI work\non your desktop.'), t('在浏览器中，\n也能打开。', 'Open in a browser,\nwhen you need to.'), t('遇到问题，\n从这里恢复。', 'A way back,\nwhen you need it.'), t('一个账户，\n畅用主流模型。', 'One account,\nfor leading models.')]
  const tokensAnywhereUrl = locale === 'zh' ? 'https://tokens-anywhere.cn' : 'https://tokens-anywhere.com'
  const tokensAnywhereHost = locale === 'zh' ? 'tokens-anywhere.cn' : 'tokens-anywhere.com'
  const descriptions: readonly ReactNode[] = [
    t(`为 Profile「${state.selected}」选好常用功能。\n几步设置，就可以开始。`, `Set up the essentials for Profile “${state.selected}”.\nA few choices, then you’re ready to go.`),
    t(`选择一个插件市场，浏览和安装社区插件；\n或配置${OFFICIAL_PLUGIN_INDEX.title.zh}。\n也可以暂不开启，以后在插件页面调整。`, `Choose a market to browse and install community plugins,\nor configure "${OFFICIAL_PLUGIN_INDEX.title.en}".\nYou can also leave it off and decide later in Plugins.`),
    t('通过 Agents Anywhere，在手机、平板或其他电脑上，\n继续与你的 Agent 对话。', 'Use Agents Anywhere on your phone, tablet or another computer\nto keep the conversation going.'),
    t('查看屏幕内容，操作鼠标和键盘。\n理解截图需要支持图片输入的模型。', 'View the screen and control the mouse and keyboard.\nUnderstanding screenshots requires a model with image input.'),
    t('允许在浏览器中打开当前 Profile，\n并选择可访问的设备范围。', 'Allow browser access to the current Profile,\nand choose which devices can reach it.'),
    t('恢复助手可以在 Profile 无法启动时打开。\n先检查问题，再选择合适的恢复方式。', 'The recovery assistant works even when a Profile cannot start.\nCheck what happened, then choose how to recover.'),
    locale === 'zh'
      ? <>模型 API 聚合服务现已正式上线，详见 <a className="next-onboarding-inline-link" href={tokensAnywhereUrl} target="_blank" rel="noreferrer">{tokensAnywhereHost}<ExternalLink aria-hidden="true" /></a>。{'\n'}单密钥调用主流领先模型，余额全模型通用。</>
      : <>Our unified model API service is now live at <a className="next-onboarding-inline-link" href={tokensAnywhereUrl} target="_blank" rel="noreferrer">{tokensAnywhereHost}<ExternalLink aria-hidden="true" /></a>.{'\n'}Call leading models with one key and a shared balance.</>,
  ]
  const tokensAnywhereFeatures = [
    { icon: KeyRound, title: t('统一接入', 'Unified access'), detail: t('单密钥调用主流领先模型，余额全模型通用。', 'Call leading models with a single key and one shared balance.') },
    { icon: Zap, title: t('一键配置', 'One-click setup'), detail: t('授权登录后自动签发 DSH 专用密钥并一键配置对话模型，退出或卸载自动清理。', 'Sign in to issue a dedicated DSH key and configure chat models automatically; cleaned up on sign-out or uninstall.') },
    { icon: ArrowLeftRight, title: t('双协议兼容', 'Dual-protocol API'), detail: t('兼容 OpenAI 与 Anthropic 接口，替换 Base URL 和 Key 即可迁移。', 'Compatible with OpenAI and Anthropic APIs — swap the Base URL and Key to migrate.') },
    { icon: Receipt, title: t('计费透明', 'Transparent billing'), detail: t('在线充值即时到账，按量明码标价，每笔调用均有明细可查。', 'Instant top-ups, clear pay-as-you-go pricing, and itemized usage for every call.') },
  ] as const

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; animation.current?.cancel() } }, [])
  useEffect(installPluginControlsStyles, [])
  useEffect(() => {
    if (page > 0 || direction < 0) slide.current?.querySelector('h1')?.focus({ preventScroll: true })
    slide.current?.closest('main')?.scrollTo({ top: 0 })
  }, [page, direction])

  async function navigate(next: number) {
    if (navigationLock.current || saving.current || next < 0 || next > lastPage) return
    navigationLock.current = true
    setTransitioning(true)
    const nextDirection = next > page ? 1 : -1
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches && slide.current) {
      const current = getComputedStyle(slide.current)
      animation.current = slide.current.animate([
        { opacity: current.opacity, transform: current.transform },
        { opacity: 0, transform: `translateX(${-nextDirection * 18}px)` },
      ], { duration: 180, easing: 'cubic-bezier(.4, 0, 1, 1)', fill: 'forwards' })
      await animation.current.finished.catch(() => {})
    }
    if (!mounted.current) return
    setDirection(nextDirection); setPage(next); setTransitioning(false)
    navigationLock.current = false
  }

  // Unlike the other choices, the icon is saved and shown at once, so skipping setup keeps it.
  function chooseAppIcon(value: string) {
    if (!isDesktopAppIcon(value) || value === appIcon || disabled) return
    const previous = appIcon
    const request = ++appIconRequest.current
    setAppIcon(value); setFailure('')
    void bridge.command({ type: 'app-icon', appIcon: value }).catch(error => {
      if (!mounted.current || request !== appIconRequest.current) return
      setAppIcon(previous)
      setFailure(error instanceof Error ? error.message : String(error))
    })
  }

  async function finish(skip: boolean) {
    if (saving.current || navigationLock.current) return
    saving.current = true
    setBusy(true); setFailure('')
    try {
      await bridge.command(skip ? { type: 'onboarding-skip', profile: state.selected }
        : { type: 'onboarding-complete', profile: state.selected, browserAccess, networkExposure: browserAccess ? networkExposure : 'loopback', computerUse, tokensAnywhere, features: {
          market: marketEnabled && market === 'community', dshMarket: marketEnabled && market === 'dsh', ...(officialMarket ? { officialMarket: true } : {}), remoteControl: remote,
        } })
    } catch (error) {
      if (!mounted.current) return
      setFailure(error instanceof Error ? error.message : String(error))
      setBusy(false); saving.current = false
    }
  }

  const builtinMarkets = [
    { value: 'community', title: 'dsh-community-market', badge: 'Beta', detail: t('DSH Desktop 内置的开放插件市场，支持添加和选择自定义插件数据源。', 'DSH Desktop’s open plugin market, with support for custom plugin sources.') },
    { value: 'dsh', title: 'dsh-market', detail: t('社区热门的插件市场，数据来自 awesome-dsh-plugin。', 'A popular community market, powered by awesome-dsh-plugin.') },
  ] as const
  const exposures = [
    { value: 'loopback', title: t('仅这台电脑', 'This computer only'), detail: t('只有这台电脑上的浏览器可以访问。', 'Only browsers on this computer can connect.') },
    { value: 'lan', title: t('局域网', 'Local network'), badge: 'Beta', detail: t('同一局域网中的其他设备可通过访问链接连接。请先在访问设备上安装并信任本机提供的证书。', 'Other devices on the same local network can connect using the access link. First install and trust the certificate provided by this computer on each device.') },
  ] as const

  return <><DesktopFrame /><div className="next-onboarding dshNativeContent" lang={locale} data-platform={platform} data-material={material}>
    <header className="next-onboarding-progress">
      <ol aria-label={t('引导进度', 'Setup progress')}>{steps.map((step, index) => <li key={step} aria-current={index === page ? 'step' : undefined}><span className="sr-only">{step}</span></li>)}</ol>
      <span>{page + 1} / {steps.length}</span>
    </header>
    <main className="next-onboarding-main" aria-busy={busy}>
      <div key={page} ref={slide} className="next-onboarding-slide" data-page={page} style={{ '--entry-x': `${direction * 22}px` } as CSSProperties}>
        <section className="next-onboarding-copy" aria-labelledby="onboarding-title">
          {page > 0 && <p className="next-onboarding-eyebrow">{steps[page]}</p>}
          <h1 id="onboarding-title" tabIndex={-1}>{titles[page]!.split('\n').map((line, i) => <span className="next-onboarding-reveal" key={i} style={{ animationDelay: `${80 + i * 130}ms` }}>{line}</span>)}</h1>
          <p className="next-onboarding-description next-onboarding-reveal">{descriptions[page]}</p>
          {page === 0 && <div className="next-onboarding-option next-onboarding-reveal">
            <div className="next-onboarding-toggle"><span id="onboarding-app-icon">{t('应用图标', 'App icon')}</span></div>
            <RadioGroup aria-labelledby="onboarding-app-icon" className="next-onboarding-icon-choices" value={appIcon} disabled={disabled} onValueChange={value => { chooseAppIcon(String(value)) }}>
              {DESKTOP_APP_ICONS.map(icon => <label className="next-onboarding-choice next-onboarding-icon-choice" data-selected={appIcon === icon} key={icon}>
                <AppIconPreview icon={icon} size={36} />
                <span className="next-onboarding-choice-copy"><strong id={`app-icon-${icon}`}>{appIconLabel(icon, locale === 'zh')}</strong></span>
                <RadioGroupItem value={icon} aria-labelledby={`app-icon-${icon}`} />
              </label>)}
            </RadioGroup>
            <p>{t('以后也可以在桌面设置中切换。', 'You can also switch icons later in Desktop settings.')}</p>
          </div>}
          {page === 1 && <div className="next-onboarding-option next-onboarding-reveal">
            <div className="next-onboarding-toggle"><label htmlFor="onboarding-market">{t('启用插件市场', 'Enable plugin market')}</label><Switch id="onboarding-market" checked={marketEnabled} disabled={disabled} onCheckedChange={setMarketEnabled} /></div>
            <p>{t('以后也可以在插件页面开启或调整。', 'You can also enable or change this later in Plugins.')}</p>
          </div>}
          {page === 2 && <div className="next-onboarding-option next-onboarding-reveal">
            <div className="next-onboarding-toggle"><label htmlFor="onboarding-remote">{t('启用远程控制', 'Enable remote control')}</label><Switch id="onboarding-remote" checked={remote} disabled={disabled} onCheckedChange={setRemote} /></div>
            <p>{t('完成后，在侧边栏的“远程控制”中登录并配对。', 'After setup, sign in and pair your device in “Remote Control” in the sidebar.')}</p>
          </div>}
          {page === 3 && <div className="next-onboarding-option next-onboarding-reveal">
            <div className="next-onboarding-toggle">
              <label htmlFor="onboarding-computer-use">{t('启用 Computer Use（Next）', 'Enable Computer Use (Next)')}</label>
              <div className="next-onboarding-option-actions">
                <Suspense fallback={<span className="next-onboarding-permissions-loading" aria-hidden="true"><LoaderCircle className="animate-spin" /></span>}>
                  <DesktopPermissionsButton service={bridge.permissions} language={locale} label={t('权限设置', 'Permission settings')} disabled={disabled} />
                </Suspense>
                <Switch id="onboarding-computer-use" checked={computerUse} disabled={disabled} onCheckedChange={setComputerUse} />
              </div>
            </div>
            <p>{t('通过“权限设置”管理系统权限，也可以稍后在插件页面调整。', 'Manage system permissions in “Permission settings”. You can also change these settings later in Plugins.')}</p>
          </div>}
          {page === 4 && <div className="next-onboarding-option next-onboarding-reveal">
            <div className="next-onboarding-toggle"><label htmlFor="onboarding-browser-access">{t('允许在浏览器中打开', 'Allow opening this Profile in a browser')}</label><Switch id="onboarding-browser-access" checked={browserAccess} disabled={disabled} onCheckedChange={checked => { setBrowserAccess(checked); if (!checked) setNetworkExposure('loopback') }} /></div>
            <p>{t('选择仅允许这台电脑访问，或允许同一局域网中的其他设备通过 HTTPS 访问。', 'Allow access from this computer only, or from other devices on the same local network over HTTPS.')}</p>
          </div>}
          {page === 6 && <div className="next-onboarding-option next-onboarding-reveal">
            <div className="next-onboarding-toggle"><label htmlFor="onboarding-tokens-anywhere">{t('启用 Tokens Anywhere', 'Enable Tokens Anywhere')}</label><Switch id="onboarding-tokens-anywhere" checked={tokensAnywhere} disabled={disabled} onCheckedChange={setTokensAnywhere} /></div>
            <p>{t('开启后将在进入应用时按需安装并启用，完成后可在侧边栏登录使用；也可以稍后在插件页面安装。', 'When enabled, it installs and enables on demand as you enter the app so you can sign in from the sidebar; you can also install it later in Plugins.')}</p>
          </div>}
        </section>
        <aside className="next-onboarding-panel next-onboarding-reveal" aria-label={steps[page]}>
          {page === 0 && <div className="next-onboarding-wordmark" aria-hidden="true">
            <span key={appIcon} className="next-onboarding-whale" style={{ maskImage: `url("${appIcon === 'classic' ? classicWhaleArtwork : whaleArtwork}")` }} /><span>BETA</span>
          </div>}
          {page === 1 && <div className="grid w-full gap-3" aria-label={t('插件市场', 'Plugin market')}>
            <RadioGroup aria-label={t('内置插件市场', 'Built-in plugin markets')} className="next-onboarding-choice-group" value={market} disabled={disabled || !marketEnabled} onValueChange={value => { if (marketEnabled) setMarket(value as Market) }}>
              {builtinMarkets.map(option => <label className="next-onboarding-choice" data-selected={marketEnabled && market === option.value} data-disabled={!marketEnabled} key={option.value}>
                <span className="next-onboarding-choice-copy"><strong><span id={`market-${option.value}`}>{option.title}</span>{'badge' in option && option.badge && <small>{option.badge}</small>}</strong><span>{option.detail}</span></span>
                <RadioGroupItem value={option.value} aria-labelledby={`market-${option.value}`} />
              </label>)}
            </RadioGroup>
            <RadioGroup aria-label={t(OFFICIAL_PLUGIN_INDEX.title.zh, OFFICIAL_PLUGIN_INDEX.title.en)} value={officialMarket ? 'official' : ''} disabled={disabled}>
              <label className="next-onboarding-choice" data-selected={officialMarket} onClick={event => { event.preventDefault(); if (!disabled) setOfficialMarket(current => !current) }}>
                <span className="next-onboarding-choice-copy"><strong><span id="market-official">{t(OFFICIAL_PLUGIN_INDEX.title.zh, OFFICIAL_PLUGIN_INDEX.title.en)}</span><small>{t('实验性', 'Experimental')}</small></strong><span>{t('开启这个官方插件，并预置 dsh-market 索引源。', 'Enable this official plugin with the dsh-market index source preconfigured.')}</span></span>
                <RadioGroupItem value="official" aria-labelledby="market-official" />
              </label>
            </RadioGroup>
          </div>}
          {page === 2 && <figure className="next-onboarding-devices" aria-hidden="true">
            <img className="next-onboarding-tablet" src={tabletArtwork} width="1500" height="1067" alt="" draggable={false} />
            <img className="next-onboarding-phone" src={phoneArtwork} width="720" height="1487" alt="" draggable={false} />
          </figure>}
          {page === 3 && <figure className="next-onboarding-computer" data-enabled={computerUse} aria-hidden="true">
            <div className="next-onboarding-screen">
              <div className="next-onboarding-screen-toolbar"><i /><i /><i /></div>
              <div className="next-onboarding-screen-content">
                <div className="next-onboarding-screen-sidebar"><i /><i /><i /></div>
                <div className="next-onboarding-screen-document"><i /><i /><i /><div className="next-onboarding-screen-selection" /></div>
              </div>
              <MousePointer2 className="next-onboarding-pointer" />
            </div>
            <figcaption><span><Scan />{t('查看', 'See')}</span><span><MousePointer2 />{t('点击', 'Click')}</span><span><Keyboard />{t('输入', 'Type')}</span></figcaption>
          </figure>}
          {page === 4 && <RadioGroup aria-label={t('网络访问范围', 'Network access')} value={browserAccess ? networkExposure : 'loopback'} disabled={disabled || !browserAccess} onValueChange={value => {
            if (!browserAccess || disabled || confirmingLan.current) return
            if (value === 'lan') {
              if (networkExposure === 'lan') return
              confirmingLan.current = true
              void bridge.command({ type: 'confirm-lan' }).then(confirmed => {
                if (mounted.current && confirmed !== false) setNetworkExposure('lan')
              }).catch(error => {
                if (mounted.current) setFailure(error instanceof Error ? error.message : String(error))
              }).finally(() => {
                confirmingLan.current = false
              })
            } else if (value === 'loopback') setNetworkExposure('loopback')
          }}>
            {exposures.map(option => {
              const optionDisabled = disabled || !browserAccess
              const selected = browserAccess && networkExposure === option.value
              return <label className="next-onboarding-choice" data-selected={selected} data-disabled={optionDisabled || undefined} key={option.value}>
                <span className="next-onboarding-choice-copy"><strong><span id={`exposure-${option.value}`}>{option.title}</span>{'badge' in option && <small>{option.badge}</small>}</strong><span>{option.detail}</span></span>
                <RadioGroupItem value={option.value} disabled={optionDisabled} aria-labelledby={`exposure-${option.value}`} />
              </label>
            })}
          </RadioGroup>}
          {page === 5 && <div className="next-onboarding-recovery">
            <h2 className="next-onboarding-recovery-title"><LifeBuoy aria-hidden="true" />{t('恢复助手', 'Recovery Assistant')}</h2>
            <ol>
              <li><strong>{t('打开恢复助手', 'Open the recovery assistant')}</strong><p>{t('托盘菜单 → 恢复助手。也可以在设置的“重启”菜单中选择进入恢复模式，或在桌面设置的“诊断与恢复”中打开。', 'Choose Recovery Assistant in the tray menu, restart into recovery from the Restart menu in Settings, or open it from Diagnostics in Desktop settings.')}</p></li>
              <li><strong>{t('选择恢复方式', 'Choose a recovery option')}</strong><p>{t('尝试临时安全模式、修复 Profile，或回滚到最近成功启动的配置。', 'Try temporary safe mode, repair the Profile, or restore its last successful-start configuration.')}</p></li>
              <li><strong>{t('回到工作中', 'Get back to work')}</strong><p>{t('完成后点击“启动或重试”。仍有问题时，可以导出诊断信息。', 'Choose “Start or retry” when ready. If the issue remains, export diagnostics for help.')}</p></li>
            </ol>
          </div>}
          {page === 6 && <div className="next-onboarding-tokens">
            <div className="next-onboarding-tokens-head">
              <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
                <path d="M9.5 9.6L16.7 16.3L9.5 23.0" stroke="url(#tokens-anywhere-onboarding-chevron)" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" />
                <rect x="14.5" y="25.3" width="14.3" height="3.5" rx="1.4" fill="url(#tokens-anywhere-onboarding-bar)" />
                <defs>
                  <linearGradient id="tokens-anywhere-onboarding-chevron" x1="8" y1="8" x2="19" y2="25" gradientUnits="userSpaceOnUse">
                    <stop stopColor="#7AC2FF" />
                    <stop offset="1" stopColor="#4A65E8" />
                  </linearGradient>
                  <linearGradient id="tokens-anywhere-onboarding-bar" x1="14.5" y1="27" x2="28.8" y2="27" gradientUnits="userSpaceOnUse">
                    <stop stopColor="#5CE2EE" />
                    <stop offset="1" stopColor="#2BB5D6" />
                  </linearGradient>
                </defs>
              </svg>
              <h2>Tokens Anywhere</h2>
              <span>{t('模型 API 聚合服务', 'Model API Hub')}</span>
            </div>
            <ul className="next-onboarding-tokens-list">
              {tokensAnywhereFeatures.map(({ icon: Icon, title, detail }) => <li key={title}>
                <Icon aria-hidden="true" />
                <div>
                  <strong>{title}</strong>
                  <p>{detail}</p>
                </div>
              </li>)}
            </ul>
          </div>}
        </aside>
        <div className="next-onboarding-actions">
          <Button className="next-onboarding-next" size="lg" disabled={disabled} onClick={() => void (page === lastPage ? finish(false) : navigate(page + 1))}>
            {busy ? <><LoaderCircle className="animate-spin" />{t('正在进入…', 'Opening…')}</> : page === lastPage ? <>{t('完成并开始', 'Finish and start')}<Check /></> : <>{t('下一步', 'Continue')}<ArrowRight /></>}
          </Button>
        </div>
      </div>
      {failure && <Alert variant="destructive" className="next-onboarding-error"><AlertDescription>{failure}</AlertDescription></Alert>}
    </main>
    <nav className="next-onboarding-nav" aria-label={t('引导导航', 'Setup navigation')}>
      <footer className="next-onboarding-nav-bar">
        {page > 0 ? <Button variant="ghost" disabled={disabled} onClick={() => void navigate(page - 1)}><ArrowLeft />{t('上一步', 'Back')}</Button> : <span />}
        <Button variant="ghost" disabled={disabled} onClick={() => void finish(true)}>{t('跳过', 'Skip')}</Button>
      </footer>
    </nav>
  </div></>
}

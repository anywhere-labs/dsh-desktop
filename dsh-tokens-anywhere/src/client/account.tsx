/**
 * Anywhere account page in the official Settings dialog, driving the Host routes of ../account.ts; the main column and
 * the Conversation Views can show it too (./entries.tsx), the main column in the frame of the official entry pages. One
 * card in the official account page's style holds the identity over the balance; below it the official segmented tabs
 * lead to what only this account has: its models, its usage, its settings on this computer, and how the page shows:
 * where besides Settings, and in which currency.
 */
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import {
  Button, IconRefreshOutlineRegular, IconRightUpOutlineRegular, IconUserOutlineRegular, SegmentedTabs, Tag, type SegmentedTab,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  AGENTS_ANYWHERE_ORIGIN, ANYWHERE_ACCOUNT_ROUTES, TOKENS_ANYWHERE_CN_ORIGIN, TOKENS_ANYWHERE_ORIGIN,
  anywhereProviderFamily, compareFamilies,
  type AnywhereAccountSnapshot, type AnywhereEdition, type AnywhereModelFamily, type AnywhereProblem, type AnywhereSite,
} from '../account.ts'
import { ToggleRow } from './controls.tsx'
import { AnywhereKeyRows, AnywhereLocalFileRows } from './local.tsx'
import { AnywhereModelsPanel, ControlRow, familyName, type ModelSettings } from './models.tsx'
import {
  callHost, formatMoney, modelsUpdateText, moneyFormat, problemText, type AnywherePlacement, type Copy, type RouteReply,
  type WatchRoutes,
} from './shared.ts'
import { AnywhereUsageBoard } from './usage.tsx'

/** A sign-in and a first balance arrive soon; otherwise the page only has the balance to keep fresh. */
const POLL_WAITING_MS = 1500
const POLL_IDLE_MS = 15_000
/** Minimum gap between duplicate focus/visibilitychange events when the window returns to the foreground. */
const FOREGROUND_THROTTLE_MS = 2_000

/** Which control an action belongs to; only that control shows it is busy. */
type Control = 'sign-in' | 'sign-in-cn' | 'sign-in-global' | 'cancel' | 'sign-out'

const PENDING_PHASES: readonly string[] = ['waiting-browser', 'exchanging', 'configuring']

/** Vendors the signed-out page names before it says "and more". */
const NAMED_VENDORS = 4

function editionLabel(edition: AnywhereEdition, t: Copy): string {
  return edition === 'cn' ? t('国内站', 'China') : t('国际站', 'International')
}

function originEdition(origin: string): AnywhereEdition | undefined {
  return origin === TOKENS_ANYWHERE_CN_ORIGIN ? 'cn' : origin === TOKENS_ANYWHERE_ORIGIN ? 'global' : undefined
}

/**
 * The families a site serves, in the page's order: each provider it names a conversation model of, under DSH's name
 * for a vendor it knows and the provider's own otherwise. Undefined where it does not say which providers it serves.
 */
function servedFamilies(site: AnywhereSite | undefined): AnywhereModelFamily[] | undefined {
  if (site?.providers === undefined) return undefined
  return [...new Set(site.providers.flatMap(provider => anywhereProviderFamily(provider) ?? []))].sort(compareFamilies)
}

/** What the signed-out page promises, naming the site's vendors and currency when a single origin is fixed, or both editions otherwise. */
function introRows(site: AnywhereSite | undefined, editions: readonly AnywhereEdition[] | undefined, t: Copy): [string, string][] {
  if (editions !== undefined && editions.length > 1) {
    return [
      [t('模型', 'Models'), t('自动配置所选站点的对话模型，思考等级默认开启', 'Chat models from the site you choose are set up for you, with thinking on by default')],
      [t('计费', 'Billing'), t('国内站和国际站分别独立计费，按用量扣费，两站账号与余额互不相通', 'China and international sites are billed separately by usage; accounts and balances are not shared')],
      [t('本机', 'This computer'), t('退出登录后，本机的 Key 和模型配置都会移除', 'Signing out removes the key and the models from this computer')],
    ]
  }
  const families = servedFamilies(site) ?? []
  const names = families.slice(0, NAMED_VENDORS).map(family => familyName(family, t, site?.providerNames))
  const more = families.length > NAMED_VENDORS
  const english = more ? `${names.join(', ')} and more` : names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`
  const models = names.length === 0
    ? t('模型自动配置好，思考等级默认开启', 'Models set up for you, with thinking on by default')
    : t(`${names.join('、')} ${more ? '等模型' : ''}自动配置好，思考等级默认开启`, `${english} set up for you, with thinking on by default`)
  const billing = site === undefined
    ? t('按用量从余额扣费，可随时查看用量', 'A balance charged as you use it, with usage to check anytime')
    : site.currency === 'CNY'
      ? t('人民币余额，用多少扣多少，可随时查看用量', 'A balance in yuan, charged as you use it, with usage to check anytime')
      : t('美元余额，用多少扣多少，可随时查看用量', 'A US dollar balance, charged as you use it, with usage to check anytime')
  return [
    [t('模型', 'Models'), models],
    [t('计费', 'Billing'), billing],
    [t('本机', 'This computer'), t('退出登录后，本机的 Key 和模型配置都会移除', 'Signing out removes the key and the models from this computer')],
  ]
}

/** Open a Tokens Anywhere page: the Desktop window hands http(s) pages to the system browser. */
function ExternalLink({ href, className, children }: { href: string; className?: string; children: React.ReactNode }) {
  return <a href={href} className={className} target="_blank" rel="noreferrer">{children}</a>
}

interface SignInReply {
  readonly authorizeUrl?: string
  readonly opened?: boolean
}

/** Open the authorize page in the browser when the Desktop has no built-in sign-in window; Electron routes `window.open` to the system browser. */
function openInBrowser(url: string): void {
  if (typeof window === 'undefined' || typeof window.open !== 'function') return
  window.open(url, '_blank', 'noopener,noreferrer')
}

function SignedOut({ state, t, language, busy, run, signIn, notice }: {
  state: AnywhereAccountSnapshot
  t: Copy
  language: string
  busy: ReadonlySet<Control>
  run: (control: Control, path: string, body?: object) => Promise<RouteReply | undefined>
  signIn: (control: Control, body?: object) => Promise<void>
  notice: AnywhereProblem | undefined
}) {
  const attempt = state.attempt
  const pending = attempt !== undefined && PENDING_PHASES.includes(attempt.phase)
  const waiting = attempt?.phase === 'waiting-browser'
  const inWindow = attempt?.openedInWindow === true
  const failure = attempt !== undefined && attempt.error !== undefined && attempt.error.code !== 'cancelled' && !pending ? attempt.error : notice
  const signingInEdition = state.editions !== undefined ? originEdition(state.origin) : undefined
  const zh = language.startsWith('zh')
  const tokensHref = `${state.editions !== undefined ? TOKENS_ANYWHERE_CN_ORIGIN : state.origin}/`
  const tokensLink = <ExternalLink className="dshAnywhereInlineLink" href={tokensHref}>Tokens Anywhere</ExternalLink>
  const agentsLink = <ExternalLink className="dshAnywhereInlineLink" href={AGENTS_ANYWHERE_ORIGIN}>Agents Anywhere</ExternalLink>
  const title = !pending ? (zh ? <>登录 {tokensLink}</> : <>Sign in to {tokensLink}</>)
    : waiting
      ? inWindow
        ? signingInEdition === 'cn'
          ? t('请在登录窗口中完成国内站登录', 'Finish signing in to the China site')
          : signingInEdition === 'global'
            ? t('请在登录窗口中完成国际站登录', 'Finish signing in to the international site')
            : t('请在登录窗口中完成登录', 'Finish signing in in the sign-in window')
        : signingInEdition === 'cn'
          ? t('请在浏览器中完成国内站登录', 'Finish signing in to the China site in your browser')
          : signingInEdition === 'global'
            ? t('请在浏览器中完成国际站登录', 'Finish signing in to the international site in your browser')
            : t('请在浏览器中完成登录', 'Finish signing in in your browser')
      : attempt.phase === 'exchanging' ? t('正在验证账号…', 'Checking your account…') : t('正在配置模型…', 'Setting up models…')
  const opening = busy.has('sign-in') || busy.has('sign-in-cn') || busy.has('sign-in-global')
  return (
    <>
      <div className="dshAnywhereCard dshAnywhereSignedOut">
        <div className="dshAnywhereSignedOutTitle">{title}</div>
        <div className="dshAnywhereSignedOutDescription">{waiting
          ? inWindow
            ? t('窗口没有出现，或想用已登录的浏览器？可以在浏览器中打开。', 'No window, or prefer the browser you are signed in to? Open it there.')
            : t('浏览器没有自动打开？可以点击下方按钮手动打开。', 'Browser didn\'t open automatically? Use the button below to open it.')
          : zh
            ? <>用 {agentsLink} 账号登录，即可直接使用下面这些模型，不需要填写 API Key。</>
            : <>Sign in with your {agentsLink} account to use these models right away, with no API key to enter.</>}</div>
        {failure !== undefined && <div className="dshAnywhereError" role="alert">{problemText(failure, t)}</div>}
        <div className="dshAnywhereActions">
          {!pending && (state.editions !== undefined && state.editions.length > 0 ? (
            state.editions.map((edition) => {
              const control: Control = edition === 'cn' ? 'sign-in-cn' : 'sign-in-global'
              const label = edition === 'cn' ? t('登录国内站', 'Sign in (China)') : t('登录国际站', 'Sign in (International)')
              return (
                <Button key={edition} variant="primary" className="dshAnywhereSignIn" disabled={opening}
                  onClick={() => { void signIn(control, { edition }) }}>
                  {busy.has(control) ? t('正在打开…', 'Opening…') : label}
                </Button>
              )
            })
          ) : (
            <Button variant="primary" className="dshAnywhereSignIn" disabled={opening}
              onClick={() => { void signIn('sign-in') }}>
              {busy.has('sign-in') ? t('正在打开…', 'Opening…') : t('登录', 'Sign in')}
            </Button>
          ))}
          {waiting && attempt.authorizeUrl !== undefined && (
            <ExternalLink className="dshAnywhereLinkButton" href={attempt.authorizeUrl}>{t('在浏览器中打开', 'Open in browser')}</ExternalLink>
          )}
          {waiting && (
            <Button variant="outline" disabled={busy.has('cancel')}
              onClick={() => { void run('cancel', ANYWHERE_ACCOUNT_ROUTES.cancel, { id: attempt.id }) }}>
              {t('取消', 'Cancel')}
            </Button>
          )}
        </div>
      </div>
      <div className="dshAnywhereBalanceCard">
        {introRows(state.site, state.editions, t).map(([label, text], index) => (
          <div key={label}>
            {index > 0 && <div className="dshAnywhereDivider" />}
            <div className="dshAnywhereRow">
              <span>{label}</span>
              <span className="dshAnywhereSecondary dshAnywhereRowText">{text}</span>
            </div>
          </div>
        ))}
      </div>
    </>
  )
}

type AccountTab = 'models' | 'usage' | 'local' | 'placement'

type PlacementKey = 'sidebar' | 'conversation'

/** Where the account shows besides Settings; the right sidebar has no entry yet. */
function PlacementRows({ placement, t }: { placement: AnywherePlacement; t: Copy }) {
  const view = useSyncExternalStore(placement.subscribe, placement.getSnapshot)
  const [pending, setPending] = useState<ReadonlyMap<PlacementKey, boolean>>(new Map())
  useEffect(() => {
    if (view !== undefined) return
    void placement.load().catch(() => {})
    const timer = setInterval(() => { void placement.load().catch(() => {}) }, POLL_WAITING_MS)
    return () => { clearInterval(timer) }
  }, [placement, view])
  if (view === undefined) return <p className="dshAnywhereSecondary" role="status">{t('正在读取…', 'Loading…')}</p>
  const set = async (key: PlacementKey, value: boolean): Promise<void> => {
    setPending(current => new Map(current).set(key, value))
    try {
      await placement.set(key === 'sidebar' ? { sidebar: value } : { conversation: value })
    } catch {
      // The configuration keeps what it had, and the switch shows it again.
    } finally {
      setPending((current) => {
        const next = new Map(current)
        next.delete(key)
        return next
      })
    }
  }
  return (
    <>
      <ToggleRow
        label={t('在左侧边栏显示', 'Show in the left sidebar')}
        description={t('左侧边栏加一个 Tokens Anywhere 入口，点开直接进入这个页面。', 'Adds a Tokens Anywhere entry to the left sidebar that opens this page.')}
        checked={pending.get('sidebar') ?? view.sidebar}
        disabled={!view.writable || pending.has('sidebar')}
        onChange={(next) => { void set('sidebar', next) }}
      />
      <ToggleRow
        label={t('在会话区显示', 'Show in conversations')}
        description={t('会话的视图标签里加一个 Tokens Anywhere，不离开会话就能查看模型和用量。', 'Adds a Tokens Anywhere tab beside each conversation, to see models and usage without leaving it.')}
        checked={pending.get('conversation') ?? view.conversation}
        disabled={!view.writable || pending.has('conversation')}
        onChange={(next) => { void set('conversation', next) }}
      />
    </>
  )
}

/**
 * Amounts in the language's own currency instead of dollars: as the account has it in the Tokens Anywhere console until
 * changed here, which leaves the console's setting alone. Shown as it will be once saved.
 */
function LocalCurrencyRow({ state, t, act }: {
  state: AnywhereAccountSnapshot
  t: Copy
  act: (path: string, body?: object) => Promise<RouteReply | undefined>
}) {
  const [pending, setPending] = useState<boolean>()
  const set = async (next: boolean): Promise<void> => {
    setPending(next)
    await act(ANYWHERE_ACCOUNT_ROUTES.currency, { localCurrency: next })
    setPending(undefined)
  }
  return (
    <ToggleRow
      label={t('显示当地货币', 'Show local currency')}
      // As in the console, only Chinese has a currency of its own here.
      description={t(
        '按当天汇率以人民币显示金额。默认跟随网页端的设置，在这里更改不影响网页端。',
        'Your language has no local currency here, so amounts stay in US dollars.',
      )}
      checked={pending ?? state.money?.localCurrency === true}
      disabled={!state.local.writable || pending !== undefined}
      onChange={(next) => { void set(next) }}
    />
  )
}

function SignedIn({
  state, t, language, busy, run, signIn, act, modelSettings, placement,
  refreshingBalance, onRefreshBalance, refreshingModels, onRefreshModels, onEnterModels, foregroundTick,
}: {
  state: AnywhereAccountSnapshot
  t: Copy
  language: string
  busy: ReadonlySet<Control>
  run: (control: Control, path: string, body?: object) => Promise<RouteReply | undefined>
  signIn: (control: Control, body?: object) => Promise<void>
  act: (path: string, body?: object) => Promise<RouteReply | undefined>
  modelSettings: ModelSettings
  placement: AnywherePlacement | undefined
  refreshingBalance: boolean
  onRefreshBalance: () => Promise<void>
  refreshingModels: boolean
  onRefreshModels: () => Promise<void>
  onEnterModels: () => void
  foregroundTick: number
}) {
  const navId = useId()
  const [selected, setSelected] = useState<AccountTab>('models')
  // A part mounts when first shown and stays, so going elsewhere keeps its drafts and filters.
  const [visited, setVisited] = useState<ReadonlySet<AccountTab>>(new Set(['models']))
  const [confirmSignOut, setConfirmSignOut] = useState(false)
  const account = state.account!
  const attempt = state.attempt
  const pending = attempt !== undefined && PENDING_PHASES.includes(attempt.phase)
  const money = moneyFormat(state.money, language)
  // Gemini's switch only where Gemini offers both formats; before the list loads, fall back to whether the site serves Gemini.
  const served = servedFamilies(state.site)
  const gemini = state.geminiSwitchable !== undefined
    ? state.geminiSwitchable
    : served !== undefined ? served.includes('gemini') : state.models?.some(model => model.family === 'gemini') === true
  // Only the international site keeps dollars, which local currency can show in yuan.
  const dollars = state.money?.currency !== 'CNY'
  const part = (value: AccountTab, label: string): SegmentedTab<AccountTab> =>
    ({ value, label, id: `${navId}-${value}`, panelId: `${navId}-${value}-panel` })
  const parts: [SegmentedTab<AccountTab>, ...SegmentedTab<AccountTab>[]] = [
    part('models', t('模型', 'Models')),
    // The usage comes through the session, which may have ended while the models keep working.
    ...(account.sessionEnded === true ? [] : [part('usage', t('用量', 'Usage'))]),
    part('local', t('设置', 'Settings')),
    // Only where the page is given the placement to change.
    ...(placement === undefined ? [] : [part('placement', t('显示', 'Display'))]),
  ]
  const tab: AccountTab = parts.some(item => item.value === selected) ? selected : 'models'
  return (
    <>
      {/* One card for the account: who is signed in, then the balance, or why it cannot be read now. */}
      <div className="dshAnywhereBalanceCard">
        <div className="dshAnywhereRow">
          <div className="dshAnywhereIdentity">
            <span className="dshAnywhereAvatar"><IconUserOutlineRegular size={20} /></span>
            <span className="dshAnywhereIdentityCopy">
              <span className="dshAnywhereName">{account.displayName || account.email}</span>
              <span className="dshAnywhereSecondary">{account.displayName !== '' && account.email !== '' ? account.email : t('已登录', 'Signed in')}</span>
            </span>
          </div>
          <ExternalLink className="dshAnywhereAccountInfo" href={`${state.origin}/console/settings/account/`}>
            {t('更多账号信息', 'More account info')}<IconRightUpOutlineRegular size={12} />
          </ExternalLink>
        </div>
        <div className="dshAnywhereDivider" />
        {account.sessionEnded === true ? (
          <div className="dshAnywhereRow" role="status">
            <span className="dshAnywhereRowCopy">
              <span>{t('需要重新登录', 'Sign in again')}</span>
              <span className="dshAnywhereSecondary">{t('模型仍可继续使用，查看余额和用量需要重新登录。', 'Models keep working. Sign in again to see your balance and usage.')}</span>
            </span>
            <span className="dshAnywhereActions">
              {pending && attempt?.phase === 'waiting-browser' && attempt.authorizeUrl !== undefined && (
                <ExternalLink className="dshAnywhereLinkButton" href={attempt.authorizeUrl}>{t('在浏览器中打开', 'Open in browser')}</ExternalLink>
              )}
              {pending && attempt?.phase === 'waiting-browser' ? (
                <Button variant="outline" disabled={busy.has('cancel')}
                  onClick={() => { void run('cancel', ANYWHERE_ACCOUNT_ROUTES.cancel, { id: attempt.id }) }}>{t('取消', 'Cancel')}</Button>
              ) : (
                <Button variant="primary" disabled={busy.has('sign-in') || pending}
                  onClick={() => { void signIn('sign-in') }}>{t('重新登录', 'Sign in')}</Button>
              )}
            </span>
          </div>
        ) : (
          <div className="dshAnywhereRow">
            <span>{t('账户余额', 'Balance')}</span>
            <span className="dshAnywhereActions">
              {state.balance !== undefined ? (
                <span className="dshAnywhereAmountColumn">
                  <span className="dshAnywhereAmount">{formatMoney(state.balance.available, money)}</span>
                </span>
              ) : (
                <span className="dshAnywhereSecondary">{state.balanceError === undefined ? t('正在读取…', 'Reading…') : problemText(state.balanceError, t)}</span>
              )}
              <button
                type="button"
                className="dshAnywhereBalanceRefresh"
                aria-label={t('刷新余额', 'Refresh balance')}
                title={t('刷新余额', 'Refresh balance')}
                disabled={refreshingBalance}
                data-spinning={refreshingBalance ? '' : undefined}
                onClick={() => { void onRefreshBalance() }}
              >
                <IconRefreshOutlineRegular size={16} />
              </button>
              <ExternalLink className="dshAnywhereLinkButton dshAnywherePrimary" href={`${state.origin}/console/settings/billing/`}>{t('充值', 'Top up')}</ExternalLink>
            </span>
          </div>
        )}
      </div>

      {state.modelsUpdate !== undefined && state.local.writeModels && state.custom !== true && (
        <div className="dshAnywhereUpdateNotice" role="status">
          <span>{modelsUpdateText(state.modelsUpdate, t)}</span>
          <Button variant="primary" size="sm" icon={<IconRefreshOutlineRegular size={16} />} disabled={refreshingModels}
            onClick={() => { void onRefreshModels() }}>
            {refreshingModels ? t('正在刷新…', 'Refreshing…') : t('刷新模型', 'Refresh models')}
          </Button>
        </div>
      )}

      {/* The account's parts side by side, in the tabs of the official Plugins page. */}
      <SegmentedTabs
        className="dshAnywhereTabs"
        label={t('账户内容', 'Account sections')}
        value={tab}
        items={parts}
        onChange={(next) => {
          if (next === 'models' && tab !== 'models') onEnterModels()
          setSelected(next)
          setVisited(current => new Set(current).add(next))
        }}
      />
      <div role="tabpanel" id={`${navId}-models-panel`} aria-labelledby={`${navId}-models`} hidden={tab !== 'models'}>
        <AnywhereModelsPanel state={state} t={t} act={act} gemini={gemini} modelSettings={modelSettings}
          refreshing={refreshingModels} onRefresh={onRefreshModels} />
      </div>
      {account.sessionEnded !== true && visited.has('usage') && (
        <div role="tabpanel" id={`${navId}-usage-panel`} aria-labelledby={`${navId}-usage`} hidden={tab !== 'usage'}>
          <AnywhereUsageBoard t={t} language={language} models={state.models} money={state.money}
            active={tab === 'usage'} foregroundTick={foregroundTick} />
        </div>
      )}
      <div role="tabpanel" id={`${navId}-local-panel`} aria-labelledby={`${navId}-local`} hidden={tab !== 'local'}>
        <div className="dshAnywhereRows">
          <AnywhereKeyRows state={state} t={t} act={act} />
          <AnywhereLocalFileRows state={state} t={t} act={act} />
          {account.memoryOnly === true && (
            <ControlRow label={t('登录状态', 'Sign-in')} description={t(
              '系统钥匙串不可用，退出应用后需要重新登录才能查看余额和用量。',
              'The system keychain is unavailable, so you will need to sign in again after quitting to see your balance and usage.',
            )} />
          )}
          {confirmSignOut ? (
            <ControlRow label={t('退出登录？', 'Sign out?')} description={t(
              '退出后会断开这台电脑，并移除本机的 Key 和 Tokens Anywhere 模型。',
              'Signing out disconnects this computer and removes its key and the Tokens Anywhere models.',
            )}>
              <Button variant="outline" size="sm" onClick={() => { setConfirmSignOut(false) }}>{t('取消', 'Cancel')}</Button>
              <Button variant="primary" size="sm" disabled={busy.has('sign-out')}
                onClick={() => { void run('sign-out', ANYWHERE_ACCOUNT_ROUTES.signOut).then(() => { setConfirmSignOut(false) }) }}>
                {busy.has('sign-out') ? t('正在退出…', 'Signing out…') : t('确认退出', 'Sign out')}
              </Button>
            </ControlRow>
          ) : (
            <ControlRow label={t('退出登录', 'Sign out')} description={t('断开这台电脑和这个账户的连接。', 'Disconnect this computer from this account.')}>
              <Button variant="outline" size="sm" onClick={() => { setConfirmSignOut(true) }}>{t('退出', 'Sign out')}</Button>
            </ControlRow>
          )}
        </div>
      </div>
      {placement !== undefined && (
        <div role="tabpanel" id={`${navId}-placement-panel`} aria-labelledby={`${navId}-placement`} hidden={tab !== 'placement'}>
          <div className="dshAnywhereRows">
            <PlacementRows placement={placement} t={t} />
            {dollars && <LocalCurrencyRow state={state} t={t} act={act} />}
          </div>
        </div>
      )}
    </>
  )
}

/**
 * Where the page shows: a Settings section, under a heading of its own like the Desktop settings beside it; the main
 * column, in the official entry pages' frame with the page title; or a Conversation View, whose tab names the page.
 */
export type AnywherePageFrame = 'section' | 'page' | 'view'

export function AnywhereAccountSettings({ language, modelSettings, placement, watchRoutes, frame = 'section' }: {
  language: string
  modelSettings: ModelSettings
  /** Where the account shows besides Settings; absent where it cannot be changed. */
  placement?: AnywherePlacement | undefined
  /** Edits saved in Settings → Models, which the page shows as soon as they land. */
  watchRoutes?: WatchRoutes | undefined
  frame?: AnywherePageFrame
}) {
  const t: Copy = useCallback((zh, en) => language.startsWith('zh') ? zh : en, [language])
  const [state, setState] = useState<AnywhereAccountSnapshot>()
  const [unreachable, setUnreachable] = useState(false)
  const [busy, setBusy] = useState<ReadonlySet<Control>>(new Set())
  const [error, setError] = useState<AnywhereProblem>()
  const [refreshingBalance, setRefreshingBalance] = useState(false)
  const [refreshingModels, setRefreshingModels] = useState(false)
  const [foregroundTick, setForegroundTick] = useState(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const signedIn = state?.account !== undefined && state.account.sessionEnded !== true
  const signedInRef = useRef(false)
  signedInRef.current = signedIn
  const enterCheckedRef = useRef(false)
  const pending = state?.attempt !== undefined && PENDING_PHASES.includes(state.attempt.phase)
  // The Host reads the balance in the background and answers without it.
  const balanceDue = state?.account !== undefined && state.account.sessionEnded !== true && state.balance === undefined && state.balanceError === undefined

  const silentCheck = useCallback(async (reason: 'enter' | 'focus'): Promise<void> => {
    try {
      const reply = await callHost(`${ANYWHERE_ACCOUNT_ROUTES.state}?${reason}=1`)
      if (!mountedRef.current || reply.state === undefined) return
      setState(reply.state)
      setUnreachable(false)
    } catch {
      // Background checks stay silent; the main poll surfaces Host unreachability.
    }
  }, [])

  useEffect(() => {
    let stopped = false
    const read = async (): Promise<void> => {
      try {
        const reply = await callHost(ANYWHERE_ACCOUNT_ROUTES.state)
        if (stopped || reply.state === undefined) return
        setState(reply.state)
        setUnreachable(false)
      } catch {
        if (!stopped) setUnreachable(true)
      }
    }
    void read()
    const timer = setInterval(() => { void read() }, pending || balanceDue ? POLL_WAITING_MS : POLL_IDLE_MS)
    const unwatch = watchRoutes?.(() => { void read() })
    return () => { stopped = true; clearInterval(timer); unwatch?.() }
  }, [pending, balanceDue, watchRoutes])

  useEffect(() => {
    if (!signedIn) {
      enterCheckedRef.current = false
      return
    }
    if (enterCheckedRef.current) return
    enterCheckedRef.current = true
    void silentCheck('enter')
  }, [signedIn, silentCheck])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    let lastTrigger = 0
    const onForeground = (): void => {
      if (!mountedRef.current || document.visibilityState === 'hidden' || !signedInRef.current) return
      const now = Date.now()
      if (now - lastTrigger < FOREGROUND_THROTTLE_MS) return
      lastTrigger = now
      setForegroundTick(value => value + 1)
      void silentCheck('focus')
    }
    const onVisibility = (): void => { if (document.visibilityState === 'visible') onForeground() }
    window.addEventListener('focus', onForeground)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onForeground)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [silentCheck])

  const enterModels = useCallback((): void => {
    if (signedInRef.current) void silentCheck('enter')
  }, [silentCheck])

  const act = useCallback(async (path: string, body: object = {}): Promise<RouteReply | undefined> => {
    setError(undefined)
    try {
      const reply = await callHost(path, body)
      if (reply.state !== undefined) setState(reply.state)
      if (reply.error !== undefined) setError(reply.error)
      return reply
    } catch {
      setError({ code: 'failed' })
      return undefined
    }
  }, [])

  const refreshBalance = useCallback(async (): Promise<void> => {
    setRefreshingBalance(true)
    setError(undefined)
    try {
      const reply = await callHost(`${ANYWHERE_ACCOUNT_ROUTES.state}?refresh=balance`)
      if (reply.state !== undefined) {
        setState(reply.state)
        setUnreachable(false)
      }
      if (reply.error !== undefined) setError(reply.error)
    } catch {
      setError({ code: 'failed' })
    } finally {
      setRefreshingBalance(false)
    }
  }, [])

  const refreshModels = useCallback(async (): Promise<void> => {
    setRefreshingModels(true)
    try {
      await act(ANYWHERE_ACCOUNT_ROUTES.refresh, {})
    } finally {
      setRefreshingModels(false)
    }
  }, [act])

  const run = useCallback(async (control: Control, path: string, body: object = {}): Promise<RouteReply | undefined> => {
    setBusy(current => new Set(current).add(control))
    try {
      return await act(path, body)
    } finally {
      setBusy((current) => {
        const next = new Set(current)
        next.delete(control)
        return next
      })
    }
  }, [act])

  const signIn = useCallback(async (control: Control, body?: object): Promise<void> => {
    const reply = await run(control, ANYWHERE_ACCOUNT_ROUTES.signIn, body)
    const result = reply?.result as SignInReply | undefined
    const authorizeUrl = result?.authorizeUrl ?? reply?.state?.attempt?.authorizeUrl
    const opened = result?.opened === true || reply?.state?.attempt?.openedInWindow === true
    if (authorizeUrl !== undefined && !opened) openInBrowser(authorizeUrl)
  }, [run])

  const signedInEdition = state?.account !== undefined ? originEdition(state.origin) : undefined

  return (
    <div className="dshAnywherePage" data-tokens-anywhere="" data-frame={frame}>
      {frame !== 'view' && (
        // As the official title rows: the title, then its tags. In the main column the row, which reaches the window's
        // top strip, drags the window like the Plugins page's.
        <header className="dshAnywhereHeader" data-window-drag={frame === 'page' ? '' : undefined}>
          {frame === 'page' ? <h1>Tokens Anywhere</h1> : <h2>Tokens Anywhere</h2>}
          <Tag className="dshAnywhereStatusTag" tone="info">Beta</Tag>
          {signedInEdition !== undefined && <Tag className="dshAnywhereStatusTag" tone="neutral">{editionLabel(signedInEdition, t)}</Tag>}
        </header>
      )}
      <div className="dshAnywhereSection">
        {state === undefined && !unreachable && <p className="dshAnywhereSecondary" role="status">{t('正在读取…', 'Loading…')}</p>}
        {unreachable && <p className="dshAnywhereError" role="alert">{t('暂时读不到账户状态。', 'The account state is unavailable right now.')}</p>}
        {error !== undefined && <p className="dshAnywhereError" role="alert">{problemText(error, t)}</p>}
        {state !== undefined && state.account === undefined && <SignedOut state={state} t={t} language={language} busy={busy} run={run} signIn={signIn} notice={state.notice} />}
        {state?.account !== undefined && (
          <SignedIn
            state={state} t={t} language={language} busy={busy} run={run} signIn={signIn} act={act}
            modelSettings={modelSettings} placement={placement}
            refreshingBalance={refreshingBalance} onRefreshBalance={refreshBalance}
            refreshingModels={refreshingModels} onRefreshModels={refreshModels}
            onEnterModels={enterModels}
            foregroundTick={foregroundTick}
          />
        )}
      </div>
    </div>
  )
}

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PluginInfo } from '@deepseek-ai/dsh-api-remotes/client'
import type { PropsLocale, PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots'
import {
  Button, DisclosureRow, InlineEditor, Input, Menu, type MenuEntry, SegmentedTabs,
  SettingsForm, SettingsSecretField, SettingsValueField, StateDot, type StateDotState, Switch, Tag, type TagTone,
  useClipboardCopy,
  IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconCopyOutlineRegular, IconPlusOutlineRegular, IconWarningOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ModelCatalog, ModelProviderGroup } from '@deepseek-ai/dsh-api-session-controller/types'
import type { AgentPresetRoster } from '@deepseek-ai/dsh-agent-preset-registry/types'
import { desktopDirectoryPicker, NativeDirectoryFlow, shadowsHostDirectoryFlow } from './directory-picker.ts'
import { BETA_ON_DEMAND } from '../upstream-family-labels.ts'
import {
  IM_ROWS, IM_SETTINGS_ROUTE, IM_SHARED_SESSION_ROUTE, IM_STATUS_ROUTE,
  type Dispatcher, type ImBotConnection, type ImBotRow, type ImBotStatus, type ImFormValues,
  type ImOverviewStatus, type ImRow, type ImSettings, type Routing, type SharedSessionAction, type SharedSessionState, type SourceRule,
} from '../im-settings.ts'
import { IM_OPTIONS, validImOption, type ImOption, type ImValue } from '../im-options.ts'

type Changes = Record<string, ImValue | null>
type Translate = (zh: string, en: string) => string

const BUILT_IN_PRESET_LABELS: Record<string, [zh: string, en: string]> = {
  standard: ['标准模式', 'Standard mode'],
  ptc: ['PTC 模式', 'PTC mode'],
  minimal: ['极简模式', 'Minimal mode'],
  cordis: ['创造模式', 'Creator mode'],
}

function presetLabel(preset: { id: string; name?: string }, tr: Translate): string {
  if (preset.name === undefined) {
    const builtIn = BUILT_IN_PRESET_LABELS[preset.id]
    if (builtIn) return tr(...builtIn)
  }
  return preset.name ?? preset.id
}

const modelRouteKey = (provider: string, model: string) => JSON.stringify([provider, model])

function parseModelRouteKey(key: string): { provider: string; model: string } | null {
  try {
    const parsed = JSON.parse(key)
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return { provider: parsed[0], model: parsed[1] }
    }
  } catch { /* ignore */ }
  return null
}

function isAbsolutePath(path: string): boolean {
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u.test(path.trim())
}

function botDisplayName(row: ImBotRow, platform: 'feishu' | 'lark' | 'qq', tr: Translate): string {
  if (row === 'im-qq') return tr('QQ 机器人', 'QQ bot')
  return platform === 'lark' ? tr('Lark 机器人', 'Lark bot') : tr('飞书机器人', 'Feishu bot')
}

function botStateVisual(enabled: boolean, connection: ImBotConnection | undefined, plugin: PluginInfo | undefined, tr: Translate): {
  dot: StateDotState
  tone: TagTone
  label: string
} {
  if (!enabled) return { dot: 'idle', tone: 'neutral', label: tr('未启用', 'Disabled') }
  if (plugin?.diagnostic || plugin?.fiberPhase === 'failed') return { dot: 'error', tone: 'danger', label: tr('启动失败', 'Failed') }
  if (connection !== undefined) {
    switch (connection) {
      case 'online': return { dot: 'done', tone: 'success', label: tr('在线', 'Online') }
      case 'connecting': return { dot: 'ongoing', tone: 'info', label: tr('连接中', 'Connecting') }
      case 'reconnecting': return { dot: 'ongoing', tone: 'warning', label: tr('重连中', 'Reconnecting') }
      default: return { dot: 'warning', tone: 'warning', label: tr('离线', 'Offline') }
    }
  }
  if (plugin?.fiberPhase === 'active') return { dot: 'done', tone: 'success', label: tr('运行中', 'Running') }
  if (plugin?.fiberPhase === 'loading' || plugin?.fiberPhase === 'pending') return { dot: 'ongoing', tone: 'info', label: tr('启动中', 'Starting') }
  return { dot: 'idle', tone: 'neutral', label: tr('检查中', 'Checking') }
}

function uniqueRuleId(sources: readonly SourceRule[], base: string, skipIndex = -1): string {
  const taken = new Set(sources.filter((_, i) => i !== skipIndex).map(rule => rule.id.trim()).filter(Boolean))
  if (!taken.has(base)) return base
  let index = 2
  while (taken.has(`${base}-${index}`)) index += 1
  return `${base}-${index}`
}

function suggestedRuleBase(bot: string): string {
  if (bot === '*') return 'all-bots'
  if (bot.startsWith('qq:')) return 'qq'
  if (bot.startsWith('lark:')) return 'feishu'
  return 'rule'
}

interface BotToggleResult {
  ok: boolean
  notice?: string
  error?: string
}

interface ImOverviewHandle {
  bots: readonly ImBotStatus[]
  plugins: Partial<Record<ImBotRow, PluginInfo>>
  refresh: (burst?: boolean) => void
  setBotEnabled: (row: ImBotRow, enabled: boolean, tr: Translate) => Promise<BotToggleResult>
}

type ImClient = PropsRenderFactories & { context: Context; overview: ImOverviewHandle }
const ImClientContext = createContext<ImClient | null>(null)

export function registerImSettings(ctx: Context): void {
  ctx.inject(['remote.session', 'remote.agentPresets', 'remote.pluginManager', 'workspaces'], scope => {
    scope.slots.inject('plugins.bundle.config', () => scope.slots.register({
      name: 'plugins.bundle.config', key: BETA_ON_DEMAND.im, locale: 'desktop-next', inject: () => ({ context: scope }),
    }, ImSettingsPage))
  })
}

function useImOverview(context: Context): ImOverviewHandle {
  const [bots, setBots] = useState<readonly ImBotStatus[]>([])
  const [plugins, setPlugins] = useState<Partial<Record<ImBotRow, PluginInfo>>>({})
  const [revision, setRevision] = useState(0)
  const pollUntilRef = useRef(0)

  const refresh = useCallback((burst = false) => {
    if (burst) pollUntilRef.current = Math.max(pollUntilRef.current, Date.now() + 9000)
    setRevision(count => count + 1)
  }, [])

  useEffect(() => {
    const reload = () => refresh(false)
    const stops = [
      context.on('connection/reset', reload),
      context.remote.$on('plugin-manager/changed', reload),
    ]
    window.addEventListener('focus', reload)
    return () => {
      for (const stop of stops) stop()
      window.removeEventListener('focus', reload)
    }
  }, [context, refresh])

  useEffect(() => {
    const cancel = new AbortController()
    void fetch(IM_STATUS_ROUTE, { cache: 'no-store', signal: cancel.signal }).then(async response => {
      if (!response.ok || cancel.signal.aborted) return
      const payload = await response.json() as Partial<ImOverviewStatus> | null
      if (!cancel.signal.aborted && payload && Array.isArray(payload.bots)) setBots(payload.bots)
    }).catch(() => { /* ignore transient status fetch errors */ })

    void context.remote.pluginManager.listPlugins().then(result => {
      if (cancel.signal.aborted || !result.ok) return
      const next: Partial<Record<ImBotRow, PluginInfo>> = {}
      for (const row of ['im-feishu', 'im-qq'] as const satisfies readonly ImBotRow[]) {
        const matches = result.value.filter(item => item.moduleName === IM_ROWS[row])
        next[row] = matches.find(item => item.patchId === row) ?? matches[0]
      }
      setPlugins(next)
    }).catch(() => { /* ignore transient plugin list errors */ })

    return () => cancel.abort()
  }, [context, revision])

  const shouldPoll = bots.some(bot => bot.enabled && (bot.connection === 'connecting' || bot.connection === 'reconnecting'))
    || pollUntilRef.current > Date.now()

  useEffect(() => {
    if (!shouldPoll) return
    const timer = window.setTimeout(() => {
      setRevision(count => count + 1)
    }, 3000)
    return () => window.clearTimeout(timer)
  }, [shouldPoll, revision])

  const setBotEnabled = useCallback(async (row: ImBotRow, enabled: boolean, tr: Translate): Promise<BotToggleResult> => {
    const plugin = plugins[row]
    if (!plugin) return { ok: false, error: tr('未找到对应的机器人组件。', 'Could not find the bot component.') }
    try {
      const result = await context.remote.pluginManager.setPluginEnabled(plugin.entryId, enabled)
      if (!result.ok) return { ok: false, error: result.error.message }
      const change = result.value
      if (change.application === 'failed') {
        return { ok: false, error: change.error?.diagnostic ?? tr('无法更改机器人启用状态。', 'Could not change the bot state.') }
      }
      refresh(true)
      if (change.application === 'restart-required') {
        return { ok: true, notice: tr('已保存，请重启后台服务以生效。', 'Saved. Restart the background service to apply.') }
      }
      if (change.application === 'overridden') {
        return { ok: true, notice: tr('已保存，但当前 Profile 覆盖了此开关。', 'Saved, but another configuration overrides this switch.') }
      }
      return { ok: true }
    } catch (failure) {
      return { ok: false, error: failure instanceof Error ? failure.message : String(failure) }
    }
  }, [context, plugins, refresh])

  return { bots, plugins, refresh, setBotEnabled }
}

function ImSettingsPage({ t, context, renderFactorySlot }: PropsLocale<'desktop-next'> & PropsRenderFactories & { context: Context }) {
  const zh = t('language') === 'zh'
  const tr: Translate = (cn, en) => zh ? cn : en
  const id = useId()
  const overview = useImOverview(context)
  const [selected, setSelected] = useState<ImRow>('im')

  const botTabDot = (row: ImBotRow) => {
    const bot = overview.bots.find(item => item.row === row)
    const plugin = overview.plugins[row]
    const enabled = plugin?.enabled ?? bot?.enabled ?? false
    if (!enabled) return null
    const visual = botStateVisual(enabled, bot?.connection, plugin, tr)
    return <StateDot state={visual.dot} size={7} />
  }

  const tabs: [
    { value: ImRow; label: ReactNode; title: string; id: string; panelId: string },
    ...{ value: ImRow; label: ReactNode; title: string; id: string; panelId: string }[],
  ] = [
    { value: 'im', title: tr('会话与规则', 'Session & rules'), label: tr('会话与规则', 'Session & rules'), id: `${id}-im`, panelId: `${id}-im-panel` },
    {
      value: 'im-feishu',
      title: tr('飞书 / Lark 机器人', 'Feishu / Lark bot'),
      label: <span className="dshImTabLabel">{botTabDot('im-feishu')}<span>{tr('飞书 / Lark', 'Feishu / Lark')}</span></span>,
      id: `${id}-im-feishu`,
      panelId: `${id}-im-feishu-panel`,
    },
    {
      value: 'im-qq',
      title: tr('QQ 机器人', 'QQ bot'),
      label: <span className="dshImTabLabel">{botTabDot('im-qq')}<span>QQ</span></span>,
      id: `${id}-im-qq`,
      panelId: `${id}-im-qq-panel`,
    },
    { value: 'im-session-commands', title: tr('会话命令', 'Commands'), label: tr('会话命令', 'Commands'), id: `${id}-im-session-commands`, panelId: `${id}-im-session-commands-panel` },
  ]

  const title = tr('IM 配置', 'IM settings')
  return <ImClientContext.Provider value={{ context, renderFactorySlot, overview }}><section aria-label={title}>
    <h4>{title}</h4>
    <SegmentedTabs className="dshImTabs" size="sm" label={title} items={tabs} value={selected} onChange={setSelected} />
    {tabs.map(({ value, title: sectionTitle, id: tabId, panelId }) => <ImSection key={value} row={value} title={sectionTitle} tabId={tabId}
      panelId={panelId} active={selected === value} tr={tr} />)}
  </section></ImClientContext.Provider>
}

function ImSection({ row, title, tr, tabId, panelId, active }: {
  row: ImRow; title: string; tr: Translate; tabId: string; panelId: string; active: boolean
}) {
  const [visited, setVisited] = useState(active)
  useEffect(() => { if (active) setVisited(true) }, [active])
  return <section role="tabpanel" id={panelId} aria-labelledby={tabId} hidden={!active} title={title}>
    {(active || visited) && <ImForm row={row} tr={tr} />}
  </section>
}

function CopyableBotId({ botId, tr }: { botId: string; tr: Translate }) {
  const { copied, onCopy } = useClipboardCopy(botId)
  return <div className="dshImRow">
    <span>{tr('接收规则使用的机器人 ID', 'Bot ID for admission rules')}</span>
    <span className="dshImCodeRow">
      <code>{botId}</code>
      <Button size="sm" variant="ghost" icon={copied ? <IconCheckOutlineRegular size={14} /> : <IconCopyOutlineRegular size={14} />}
        onClick={onCopy}>{copied ? tr('已复制', 'Copied') : tr('复制', 'Copy')}</Button>
    </span>
  </div>
}

function BotStatusPanel({ row, platform, appId, inheritedId, secretConfigured, dirty, saved, disabled, tr }: {
  row: ImBotRow
  platform: 'feishu' | 'lark' | 'qq'
  appId: string
  inheritedId: boolean
  secretConfigured: boolean
  dirty: boolean
  saved: boolean
  disabled: boolean
  tr: Translate
}) {
  const { overview } = useContext(ImClientContext)!
  const [toggleBusy, setToggleBusy] = useState(false)
  const [toggleError, setToggleError] = useState('')
  const [toggleNotice, setToggleNotice] = useState('')

  const status = overview.bots.find(item => item.row === row)
  const plugin = overview.plugins[row]
  const enabled = plugin?.enabled ?? status?.enabled ?? false
  const configured = status?.configured ?? ((Boolean(appId.trim()) || inheritedId) && secretConfigured)
  const botId = status?.botId ?? (appId.trim() ? `${row === 'im-qq' ? 'qq' : 'lark'}:${appId.trim()}` : undefined)
  const pluginError = plugin?.diagnostic
  const visual = botStateVisual(enabled, status?.connection, plugin, tr)
  const canEnable = configured && !dirty
  const switchDisabled = disabled || toggleBusy || !plugin || Boolean(plugin.readOnlyReason) || (!enabled && !canEnable)

  const toggle = async (next: boolean) => {
    if (toggleBusy) return
    setToggleBusy(true); setToggleError(''); setToggleNotice('')
    const result = await overview.setBotEnabled(row, next, tr)
    if (!result.ok && result.error) setToggleError(result.error)
    if (result.notice) setToggleNotice(result.notice)
    setToggleBusy(false)
  }

  return <section aria-label={tr('机器人状态', 'Bot status')}>
    <div className="dshImPanel">
      <div className="dshImRow">
        <div>
          <div className="dshImTitleGroup">
            <StateDot state={visual.dot} size={8} />
            <span>{botDisplayName(row, platform, tr)}</span>
            <Tag tone={visual.tone}>{visual.label}</Tag>
          </div>
          {!enabled && !configured && <p className="dshImHint">
            {tr('先在下方填写并保存 App ID 与 App Secret，即可启用机器人。', 'Save App ID and App Secret below before enabling the bot.')}
          </p>}
          {!enabled && configured && dirty && <p className="dshImHint">
            {tr('请先保存下方修改，再启用机器人。', 'Save your changes below before enabling the bot.')}
          </p>}
          {!enabled && canEnable && saved && <p className="dshImHint">
            {tr('凭据已保存，可以立即启用此机器人。', 'Credentials saved. You can enable this bot now.')}
          </p>}
          {pluginError && <p className="dshImErrorText" role="alert">{pluginError}</p>}
          {toggleError && <p className="dshImErrorText" role="alert">{toggleError}</p>}
          {toggleNotice && <p className="dshImHint" role="status">{toggleNotice}</p>}
        </div>
        <div className="dshImActions">
          {!enabled && canEnable && saved && <Button size="sm" variant="outline" disabled={switchDisabled}
            onClick={() => { void toggle(true) }}>{toggleBusy ? tr('启用中…', 'Enabling…') : tr('立即启用', 'Enable now')}</Button>}
          <Switch label={tr('启用机器人', 'Enable bot')} checked={enabled} disabled={switchDisabled}
            onChange={next => { void toggle(next) }} />
        </div>
      </div>
      {botId && <CopyableBotId botId={botId} tr={tr} />}
    </div>
  </section>
}

function ImForm({ row, tr }: { row: ImRow; tr: Translate }) {
  const { overview } = useContext(ImClientContext)!
  const [snapshot, setSnapshot] = useState<ImSettings>()
  const [draft, setDraft] = useState<ImFormValues>()
  const [changes, setChanges] = useState<Changes>({})
  const [secret, setSecret] = useState('')
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [inactive, setInactive] = useState(false)
  const [sessionBusy, setSessionBusy] = useState<SharedSessionAction | null>(null)
  const [sessionError, setSessionError] = useState('')
  const [sessionNotice, setSessionNotice] = useState<SharedSessionAction | null>(null)
  const secretId = useId()
  const [reload, setReload] = useState(0)
  const url = IM_SETTINGS_ROUTE + '/' + row
  function accept(state: ImSettings) {
    setSnapshot(state); setDraft(state.values); setChanges({}); setSecret('')
  }
  useEffect(() => {
    const cancel = new AbortController()
    setInactive(false); setError(''); setSaved(false); setSnapshot(undefined); setDraft(undefined); setSecret('')
    setSessionBusy(null); setSessionError(''); setSessionNotice(null)
    void fetch(url, { cache: 'no-store', signal: cancel.signal }).then(async response => {
      const body = await response.json()
      if (cancel.signal.aborted) return
      if (!response.ok) setError(body.error)
      else if (body === null) setInactive(true)
      else accept(body)
    }).catch(() => { if (!cancel.signal.aborted) setError('load') })
    return () => cancel.abort()
  }, [url, reload])
  const groups = IM_OPTIONS[row]
  const fields = groups.flatMap(group => group.fields)
  const optionChanges: Changes = {}
  for (const { key } of fields) {
    const value = changes[key]
    if (value !== undefined) optionChanges[key] = Array.isArray(value) ? value.map(id => id.trim()).filter(Boolean) : value
  }
  const invalidOptions = fields.some(field => optionChanges[field.key] != null && !validImOption(field, optionChanges[field.key]))
  const save = async () => {
    if (busy || !snapshot || !draft) return
    setBusy(true); setError(''); setSaved(false); setSessionError(''); setSessionNotice(null)
    try {
      // Empty lines in a pasted allowlist are separators, never extra IDs.
      const values = 'sources' in draft ? { ...draft, sources: draft.sources.map(rule => ({
        ...rule,
        chats: rule.chats?.map(id => id.trim()).filter(Boolean),
        users: rule.users?.map(id => id.trim()).filter(Boolean),
      })) } : 'appId' in draft ? { ...draft, secret } : draft
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ revision: snapshot.revision, values, optionChanges }) })
      const body = await response.json()
      if (response.ok) {
        accept(body)
        setSaved(true)
        overview.refresh(row === 'im-feishu' || row === 'im-qq')
      } else {
        setError(body.error)
      }
    } catch { setError('network') }
    finally { setBusy(false) }
  }
  const runSessionAction = async (action: SharedSessionAction) => {
    if (busy || sessionBusy) return
    setSessionBusy(action); setSessionError(''); setSessionNotice(null)
    try {
      const response = await fetch(IM_SHARED_SESSION_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }) })
      const body = await response.json()
      if (response.ok) {
        setSnapshot(previous => previous ? { ...previous, session: body.session ?? null } : previous)
        setSessionNotice(action)
      } else {
        setSessionError(body.error ?? 'rejected')
      }
    } catch { setSessionError('network') }
    finally { setSessionBusy(null) }
  }
  const errors: Record<string, string> = {
    inactive: tr('安装并开启 IM 插件后重新读取配置。', 'Install and enable the IM plugin, then reload.'),
    custom: tr('此配置使用了表单无法编辑的自定义值。请在现有 Profile 配置中编辑。', 'This configuration uses custom values. Edit them in the existing profile configuration.'),
    conflict: tr('配置已在其他位置更改。请重新读取后再编辑。', 'This configuration changed elsewhere. Reload it before editing.'),
    invalid: tr('请检查必填项、规则 ID 是否重复，以及工作目录是否为绝对路径。', 'Check the required fields, unique rule IDs and absolute working directory.'),
    rejected: tr('Host 未能应用配置。请检查机器人凭据、组件状态及 Profile 覆盖项。', 'The Host could not apply these settings. Check the bot credentials, component status and profile overrides.'),
  }
  const retry = <Button size="sm" onClick={() => setReload(x => x + 1)}>{tr('重新读取', 'Reload')}</Button>
  const message = errors[error] ?? tr('无法连接 Host。请重新读取配置。', 'Could not reach the Host. Reload the configuration.')
  if (!draft) {
    if (error) return <div role="alert">{message} {retry}</div>
    return <p role="status">{inactive ? tr('安装并开启 IM 插件后即可配置。', 'Install and enable IM to configure it.') : tr('正在读取…', 'Loading…')} {inactive && retry}</p>
  }
  const edit = (value: ImFormValues) => { setDraft(value); setSaved(false); setError('') }
  const hasDispatchOptions = Object.keys(optionChanges).some(key => key.startsWith('defaultDispatch.'))
  const duplicateRuleIds = 'sources' in draft && new Set(draft.sources.map(rule => rule.id.trim())).size !== draft.sources.length
  const incomplete = duplicateRuleIds || invalidOptions || ('sources' in draft
    ? draft.sources.some(rule => !rule.id.trim() || !rule.bot.trim())
      || (hasDispatchOptions && !draft.defaultDispatch)
      || Object.values(draft.defaultDispatch ?? {}).some(value => !value.trim())
      || (!!draft.defaultDispatch && !isAbsolutePath(draft.defaultDispatch.cwd))
    : 'appId' in draft && ((draft.appId !== '' && !draft.appId.trim()) || (secret !== '' && !secret.trim())
      || (!draft.appId.trim() && !!snapshot && 'appId' in snapshot.values && !!snapshot.values.appId)))
  const dirty = !!secret || Object.keys(optionChanges).length > 0 || JSON.stringify(draft) !== JSON.stringify(snapshot?.values)
  const editOption = (key: string, value: ImValue | null) => {
    setChanges(previous => {
      const next = { ...previous }
      if (JSON.stringify(value) === JSON.stringify(snapshot?.options[key] ?? null)) delete next[key]
      else next[key] = value
      return next
    })
    setSaved(false); setError('')
  }
  const isGroupCustomized = (group: (typeof IM_OPTIONS)[ImRow][number]) => group.fields.some(field => {
    const staged = changes[field.key]
    if (staged !== undefined) return staged !== null
    return snapshot?.options[field.key] !== undefined
  })
  return <div className="dshImSections">
    {(row === 'im-feishu' || row === 'im-qq') && 'appId' in draft && <BotStatusPanel
      row={row}
      platform={row === 'im-qq' ? 'qq' : draft.platform}
      appId={draft.appId}
      inheritedId={draft.inheritedId}
      secretConfigured={draft.secretConfigured}
      dirty={dirty}
      saved={saved}
      disabled={busy}
      tr={tr}
    />}
    <form onSubmit={event => { event.preventDefault(); if (dirty && !incomplete) void save() }}>
      <SettingsForm labels={{ save: tr('保存', 'Save'), saving: tr('保存中…', 'Saving…'), saveFailed: message, unavailable: '', readOnly: '' }}
        state={{ available: true, writable: true, dirty, invalid: incomplete, saving: busy, failed: !!error }}
        onSave={() => { void save() }} onDiscard={() => { /* Drafts are local to this page. */ }}>
        <div className="dshImRouting">
          {'sources' in draft ? <RoutingFields value={draft} update={edit} tr={tr} disabled={busy}
            savedDispatch={snapshot && 'sources' in snapshot.values ? snapshot.values.defaultDispatch : null}
            session={snapshot?.session ?? null} sessionBusy={sessionBusy} sessionNotice={sessionNotice}
            sessionError={sessionError} onSessionAction={action => { void runSessionAction(action) }} />
            : 'appId' in draft ? <section aria-label={tr('机器人凭据', 'Bot credentials')}>
              <header className="dshImHeader"><h4>{tr('机器人凭据', 'Bot credentials')}</h4></header>
              <p className="dshImHint">{row === 'im-feishu'
                ? tr('在开放平台启用机器人和长连接，订阅 im.message.receive_v1，发布后将机器人加入目标聊天。',
                  'Enable the bot and long connection, subscribe to im.message.receive_v1, publish the app and add the bot to the chat.')
                : tr('在 QQ 开放平台创建机器人并获取 App ID 与 App Secret，保存后即可在上方启用。',
                  'Create a bot on the QQ Open Platform to get App ID and App Secret, then enable it above after saving.')}</p>
              <div className="dshImPanel">
                {row === 'im-feishu' && <Choice label={tr('平台', 'Platform')} disabled={busy} value={draft.platform}
                  items={[{ id: 'feishu', label: '飞书' }, { id: 'lark', label: 'Lark' }]}
                  change={platform => edit({ ...draft, platform })} />}
                <Field label="App ID" value={draft.appId} disabled={busy}
                  placeholder={draft.inheritedId ? tr('留空沿用现有配置', 'Leave blank to keep the configured reference') : undefined}
                  change={appId => edit({ ...draft, appId })} />
                <SettingsSecretField id={secretId} label="App Secret" text={secret} disabled={busy} configured={draft.secretConfigured}
                  stateLabel={draft.secretConfigured ? tr('已配置', 'Configured') : tr('未配置', 'Not configured')}
                  hint={draft.secretConfigured ? tr('留空保留现有密钥。', 'Leave blank to keep the existing secret.') : ''}
                  onEdit={text => { setSecret(text); setSaved(false); setError('') }} />
              </div>
            </section> : <p className="dshImHint">{tr('/help 和 /status 对所有已接纳的发送者开放。', '/help and /status are available to all admitted senders.')}</p>}
          {snapshot && groups.map(group => <OptionGroup key={group.label[1]} group={group} customized={isGroupCustomized(group)} tr={tr}>
            {group.fields.map(field => <OptionField key={snapshot.revision + field.key} field={field} tr={tr} disabled={busy}
              locked={snapshot.locked.includes(field.key)}
              value={changes[field.key] === undefined ? snapshot.options[field.key] : changes[field.key] ?? undefined}
              change={value => editOption(field.key, value)} />)}
          </OptionGroup>)}
        </div>
        <button type="submit" hidden disabled={busy || incomplete || !dirty} />
      </SettingsForm>
      {duplicateRuleIds && <p className="dshImErrorText" role="status">{tr('每条接收规则需要使用不同的 ID。', 'Each admission rule needs a distinct ID.')}</p>}
      {saved && <p className="dshImHint" role="status">{tr('已保存到当前 Profile。', 'Saved to the current profile.')}</p>}
      {error && retry}
    </form>
  </div>
}

function Field({ label, value, change, disabled, placeholder, hint, invalid = false, invalidLabel = '' }: {
  label: string; value: string; change: (value: string) => void; disabled: boolean; placeholder?: string; hint?: string; invalid?: boolean; invalidLabel?: string
}) {
  return <SettingsValueField id={useId()} label={label} text={value} disabled={disabled} hint={hint} placeholder={placeholder}
    overridden={false} invalid={invalid} overriddenLabel="" resetLabel="" invalidLabel={invalidLabel} onReset={() => {}} onEdit={change} />
}

function ToggleRow(props: Parameters<typeof Switch>[0]) {
  return <label className="dshImRow"><span>{props.label}</span><Switch {...props} /></label>
}

/** The anchored value menu used by the official Web Search settings card. */
function Choice<T extends string>({ label, items, value, change, disabled, placeholder }: {
  label: string; items: { id: T; label: string }[]; value: T; change: (value: T) => void; disabled: boolean; placeholder?: string
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const display = items.find(item => item.id === value)?.label ?? (value || placeholder)
  return <div className="dshImRow"><span>{label}</span><Menu align="end" open={open && !disabled} onClose={() => setOpen(false)} items={items} selectedId={value} portal autoFocus
    onSelect={id => {
      setOpen(false); trigger.current?.focus()
      const item = items.find(option => option.id === id)
      if (item) change(item.id)
    }}
    anchor={<Button ref={trigger} size="sm" variant="outline" disabled={disabled} aria-haspopup="menu" aria-expanded={open} aria-label={label + ' · ' + display}
      onClick={() => setOpen(v => !v)}>{display} <IconChevronDownOutlineRegular size={14} /></Button>} /></div>
}

function RuleActions({ index, count, disabled, tr, move, remove }: {
  index: number; count: number; disabled: boolean; tr: Translate; move: (offset: number) => void; remove: () => void
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const label = tr('规则操作', 'Rule actions')
  return <Menu open={open && !disabled} onClose={() => setOpen(false)} align="end" portal autoFocus
    items={[
      { id: 'up', label: tr('上移', 'Move up'), disabled: index === 0 },
      { id: 'down', label: tr('下移', 'Move down'), disabled: index + 1 === count },
      { type: 'separator', id: 'divider' },
      { id: 'remove', label: tr('删除规则', 'Remove rule'), danger: true },
    ]}
    onSelect={action => {
      setOpen(false)
      trigger.current?.focus()
      if (action === 'remove') remove()
      else if (action === 'up' && index > 0) move(-1)
      else if (action === 'down' && index + 1 < count) move(1)
    }}
    anchor={<Button ref={trigger} size="sm" variant="ghost" disabled={disabled} aria-haspopup="menu" aria-expanded={open}
      aria-label={label + ' ' + (index + 1)} onClick={() => setOpen(value => !value)}>
      {label}<IconChevronDownOutlineRegular size={14} />
    </Button>} />
}

const CUSTOM_BOT_ID = '__custom__'

function BotChoice({ value, bots, disabled, tr, change }: {
  value: string
  bots: readonly ImBotStatus[]
  disabled: boolean
  tr: Translate
  change: (bot: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [customMode, setCustomMode] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const known = bots.filter((bot): bot is ImBotStatus & { botId: string } => Boolean(bot.botId))
  const matched = known.find(bot => bot.botId === value)
  const isWildcard = value === '*'
  const showCustomInput = customMode || (value !== '' && !matched && !isWildcard) || (known.length === 0 && !isWildcard)

  const items: MenuEntry[] = []
  if (known.length > 0) {
    items.push({ type: 'label', id: 'group:configured', text: tr('已配置的机器人', 'Configured bots') })
    for (const bot of known) {
      items.push({ id: bot.botId, label: `${botDisplayName(bot.row, bot.platform, tr)} · ${bot.botId}` })
    }
    items.push({ type: 'separator', id: 'sep:known' })
  }
  items.push({ id: '*', label: tr('所有机器人 (*)', 'All bots (*)') })
  items.push({ id: CUSTOM_BOT_ID, label: tr('自定义机器人 ID…', 'Custom bot ID…') })

  const selectedId = customMode ? CUSTOM_BOT_ID : matched ? matched.botId : isWildcard ? '*' : value ? CUSTOM_BOT_ID : ''
  const display = matched
    ? `${botDisplayName(matched.row, matched.platform, tr)} · ${matched.botId}`
    : isWildcard
      ? tr('所有机器人 (*)', 'All bots (*)')
      : value && !customMode
        ? value
        : showCustomInput
          ? tr('自定义机器人 ID', 'Custom bot ID')
          : tr('选择机器人', 'Choose bot')
  const label = tr('机器人', 'Bot')

  return <>
    <div className="dshImRow">
      <span>{label}</span>
      <Menu align="end" open={open && !disabled} onClose={() => setOpen(false)} items={items} selectedId={selectedId} portal autoFocus
        onSelect={id => {
          setOpen(false); trigger.current?.focus()
          if (id === CUSTOM_BOT_ID) {
            setCustomMode(true)
          } else {
            setCustomMode(false)
            change(id)
          }
        }}
        anchor={<Button ref={trigger} size="sm" variant="outline" disabled={disabled} aria-haspopup="menu" aria-expanded={open}
          aria-label={label + ' · ' + display} onClick={() => setOpen(v => !v)}>{display} <IconChevronDownOutlineRegular size={14} /></Button>} />
    </div>
    {showCustomInput && <Field label={tr('机器人 ID', 'Bot ID')} value={value} disabled={disabled} placeholder="lark:cli_… / qq:…"
      change={bot => change(bot)} />}
  </>
}

function RuleCard({ rule, index, count, duplicateId, bots, disabled, tr, edit, move, remove }: {
  rule: SourceRule
  index: number
  count: number
  duplicateId: boolean
  bots: readonly ImBotStatus[]
  disabled: boolean
  tr: Translate
  edit: (patch: Partial<SourceRule>) => void
  move: (offset: number) => void
  remove: () => void
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const titleId = useId()
  const chatCount = rule.chats?.filter(id => id.trim()).length ?? 0
  const userCount = rule.users?.filter(id => id.trim()).length ?? 0
  const hasIdProblem = !rule.id.trim() || duplicateId
  const expanded = advancedOpen || hasIdProblem

  return <section className="dshImRuleCard" aria-labelledby={titleId}>
    <header className="dshImHeader">
      <div className="dshImTitleGroup">
        <h5 id={titleId}>{tr('接收规则', 'Admission rule')} {index + 1}</h5>
        {rule.id.trim() && <Tag tone={duplicateId ? 'danger' : 'neutral'}>{rule.id.trim()}</Tag>}
      </div>
      <RuleActions index={index} count={count} disabled={disabled} tr={tr} move={move} remove={remove} />
    </header>
    <BotChoice value={rule.bot} bots={bots} disabled={disabled} tr={tr} change={bot => {
      const autoPlaceholder = !rule.id.trim() || /^rule(?:-\d+)?$/u.test(rule.id.trim())
      edit({ bot, ...(autoPlaceholder && bot.trim() ? { id: suggestedRuleBase(bot.trim()) } : {}) })
    }} />
    <ToggleRow label={tr('允许会话向此聊天发送消息', 'Allow the session to send messages to these chats')}
      checked={rule.writable} disabled={disabled} onChange={writable => edit({ writable })} />
    <Choice label={tr('保存的消息', 'Messages to store')} value={rule.store} disabled={disabled}
      items={[{ id: 'addressed', label: tr('仅提及机器人', 'Only messages addressing the bot') }, { id: 'all', label: tr('全部', 'All messages') }]}
      change={store => edit({ store })} />
    <div className="dshImRuleDisclosure">
      <DisclosureRow
        title={tr('白名单与规则 ID', 'Allowlists & rule ID')}
        icon={<IconChevronDownOutlineRegular />}
        previewChevron={false}
        open={expanded}
        expandable
        expandOnRowClick
        onToggle={() => setAdvancedOpen(value => !value)}
        rowClassName="dshImDisclosureHeader"
        headerAccessory={(chatCount > 0 || userCount > 0) ? <span className="dshImActions">
          {chatCount > 0 && <Tag tone="neutral">{tr(`${chatCount} 个聊天`, `${chatCount} chats`)}</Tag>}
          {userCount > 0 && <Tag tone="neutral">{tr(`${userCount} 位发送者`, `${userCount} senders`)}</Tag>}
        </span> : undefined}
      >
        <div className="dshImRuleDisclosureBody">
          <Field label={tr('规则 ID', 'Rule ID')} value={rule.id} disabled={disabled}
            invalid={hasIdProblem}
            invalidLabel={duplicateId ? tr('规则 ID 与其他规则重复。', 'Rule ID must be unique.') : tr('请填写规则 ID。', 'Rule ID is required.')}
            change={id => edit({ id })} />
          {(['chats', 'users'] as const).map(key => <IdList key={key} disabled={disabled} ids={rule[key] ?? []}
            label={key === 'chats' ? tr('允许的聊天 ID', 'Allowed chat IDs') : tr('允许的发送者 ID', 'Allowed sender IDs')}
            update={ids => edit({ [key]: ids })} tr={tr} />)}
        </div>
      </DisclosureRow>
    </div>
  </section>
}

function ModelChoice({ label, providers, provider, model, change, disabled, tr }: {
  label: string
  providers: readonly ModelProviderGroup[]
  provider: string
  model: string
  change: (next: { provider: string; model: string }) => void
  disabled: boolean
  tr: Translate
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const selectedId = provider && model ? modelRouteKey(provider, model) : ''
  const items: MenuEntry[] = []
  let display = ''
  for (const group of providers) {
    const groupName = group.name || group.id
    items.push({ type: 'label', id: 'provider:' + group.id, text: groupName })
    for (const item of group.models) {
      const id = modelRouteKey(group.id, item.id)
      const itemName = item.name || item.id
      items.push({ id, label: itemName })
      if (id === selectedId) display = `${itemName} · ${groupName}`
    }
  }
  if (selectedId && !display) {
    display = `${model} · ${provider}`
    items.push({ type: 'label', id: 'provider:unavailable', text: tr('当前配置（不可用）', 'Current setting (unavailable)') })
    items.push({ id: selectedId, label: display })
  }
  const text = display || tr('选择模型', 'Choose model')
  return <div className="dshImRow"><span>{label}</span><Menu align="end" open={open && !disabled} onClose={() => setOpen(false)} items={items} selectedId={selectedId} portal autoFocus
    onSelect={id => {
      setOpen(false); trigger.current?.focus()
      const route = parseModelRouteKey(id)
      if (route) change(route)
    }}
    anchor={<Button ref={trigger} size="sm" variant="outline" disabled={disabled || items.length === 0} aria-haspopup="menu" aria-expanded={open} aria-label={label + ' · ' + text}
      onClick={() => setOpen(v => !v)}>{text} <IconChevronDownOutlineRegular size={14} /></Button>} /></div>
}

function WorkingDirectory({ value, change, disabled, tr }: {
  value: string; change: (path: string) => void; disabled: boolean; tr: Translate
}) {
  const { context, renderFactorySlot } = useContext(ImClientContext)!
  const [open, setOpen] = useState(false)
  const [error, setError] = useState(false)
  const inputId = useId()
  const anchorRef = useRef<HTMLButtonElement>(null)
  const picker = shadowsHostDirectoryFlow(document.documentElement.dataset.platform) && desktopDirectoryPicker()
  const close = () => setOpen(false)
  const picked = (path: string) => { close(); setError(false); change(path) }
  const failed = () => { close(); setError(true) }
  const invalidPath = !!value.trim() && !isAbsolutePath(value)
  return <div className="dshImDir">
    <label htmlFor={inputId}>{tr('工作目录', 'Working directory')}</label>
    <div className="dshImDirControl">
      <Input id={inputId} className="dshImDirInput" value={value} disabled={disabled} dir="auto"
        placeholder={tr('输入绝对路径，或点击右侧选择文件夹', 'Enter an absolute path, or choose a folder')}
        aria-invalid={invalidPath || undefined}
        onChange={event => { setError(false); change(event.target.value) }} />
      <Button ref={anchorRef} size="sm" variant="outline" disabled={disabled || open}
        onClick={() => { setError(false); setOpen(true) }}>{tr('选择文件夹…', 'Choose folder…')}</Button>
    </div>
    {invalidPath && <p className="dshImErrorText" role="alert">{tr('工作目录需要是绝对路径。', 'Working directory must be an absolute path.')}</p>}
    {error && <p className="dshImErrorText" role="alert">{tr('无法选择此目录，请重试。', 'Could not select this directory. Try again.')}</p>}
    {picker ? <NativeDirectoryFlow open={open} busy={disabled} pick={picker.pick} onPicked={picked} onCancel={close} onError={failed} />
      : renderFactorySlot('workspace.picker', { open, anchorRef, onClose: close, onPick: id => {
        const workspace = context.workspaces.list.getSnapshot().items.find(item => item.workspaceId === id)
        if (workspace?.path) picked(workspace.path)
        else failed()
      } })}
  </div>
}

function useDispatchCatalog(context: Context) {
  const [presets, setPresets] = useState<AgentPresetRoster['presets']>([])
  const [catalog, setCatalog] = useState<ModelCatalog>()
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const refresh = () => setRevision(count => count + 1)
    const stops = [
      context.on('connection/reset', refresh),
      context.remote.$on('llm/adapters-updated', refresh),
      context.remote.$on('llm/models-updated', refresh),
      context.remote.$on('settings/document-updated', refresh),
    ]
    return () => { for (const stop of stops) stop() }
  }, [context])
  useEffect(() => {
    let current = true
    setFailed(false)
    const failure = () => { if (current) setFailed(true) }
    void context.remote.agentPresets.list().then(result => {
      if (current && result.ok) setPresets(result.value.presets.filter(preset => !preset.broken))
      else if (!result.ok && result.error.code !== 'gateway/invocation-unavailable') failure()
    }).catch(failure)
    void context.remote.session.modelCatalog().then(result => {
      if (current && result.ok) setCatalog(result.value)
      else failure()
    }).catch(failure)
    return () => { current = false }
  }, [context, revision])
  return { presets, catalog, failed, reload: () => setRevision(count => count + 1) }
}

function RoutingFields({ value, update, tr, disabled, savedDispatch, session, sessionBusy, sessionNotice, sessionError, onSessionAction }: {
  value: Routing
  update: (value: Routing) => void
  tr: Translate
  disabled: boolean
  savedDispatch: Dispatcher | null
  session: SharedSessionState | null
  sessionBusy: SharedSessionAction | null
  sessionNotice: SharedSessionAction | null
  sessionError: string
  onSessionAction: (action: SharedSessionAction) => void
}) {
  const { context, overview } = useContext(ImClientContext)!
  const { presets, catalog, failed, reload } = useDispatchCatalog(context)
  const providers = catalog?.groups.filter(group => group.models.length > 0) ?? []
  const setRules = (sources: SourceRule[]) => update({ ...value, sources })
  const defaultRoute = providers.find(group => group.id === catalog?.default.provider)
  const fallbackDispatch: Dispatcher = {
    agentPreset: presets.find(preset => preset.isDefault)?.id ?? '',
    provider: defaultRoute?.id ?? '',
    model: defaultRoute?.models.find(model => model.id === catalog?.default.model)?.id ?? '',
    cwd: '',
  }
  const dispatcher = value.defaultDispatch
  const shownDispatch = dispatcher ?? fallbackDispatch
  const editDispatch = (patch: Partial<Dispatcher>) => {
    update({ ...value, defaultDispatch: { ...shownDispatch, ...patch } })
  }
  const presetName = (id: string) => {
    const found = presets.find(preset => preset.id === id)
    return presetLabel(found ?? { id }, tr)
  }
  const presetItems = presets.map(preset => ({ id: preset.id, label: presetLabel(preset, tr) }))
  if (shownDispatch.agentPreset && !presetItems.some(item => item.id === shownDispatch.agentPreset)) {
    presetItems.push({ id: shownDispatch.agentPreset, label: presetName(shownDispatch.agentPreset) })
  }
  const addRule = () => {
    const known = overview.bots.filter((bot): bot is ImBotStatus & { botId: string } => Boolean(bot.botId))
    const used = new Set(value.sources.map(rule => rule.bot.trim()))
    const preferred = known.find(bot => bot.enabled && !used.has(bot.botId))
      ?? known.find(bot => !used.has(bot.botId))
      ?? known[0]
    const bot = preferred?.botId ?? ''
    const id = uniqueRuleId(value.sources, suggestedRuleBase(bot))
    setRules([...value.sources, { id, bot, writable: true, store: 'addressed' }])
  }
  const idCounts = new Map<string, number>()
  for (const rule of value.sources) {
    const trimmed = rule.id.trim()
    if (trimmed) idCounts.set(trimmed, (idCounts.get(trimmed) ?? 0) + 1)
  }
  const cwdMismatch = !!session?.cwd && !!savedDispatch?.cwd && session.cwd !== savedDispatch.cwd
  const presetMismatch = !!session?.agentPreset && !!savedDispatch?.agentPreset && session.agentPreset !== savedDispatch.agentPreset
  const hasWarning = !!session && (session.archived || cwdMismatch || presetMismatch)
  const pendingDispatchEdit = !!dispatcher && !!savedDispatch
    && (dispatcher.cwd !== savedDispatch.cwd || dispatcher.agentPreset !== savedDispatch.agentPreset)
  const draftNeedsReset = !!session && !!dispatcher
    && ((!!session.cwd && !!dispatcher.cwd && session.cwd !== dispatcher.cwd)
      || (!!session.agentPreset && !!dispatcher.agentPreset && session.agentPreset !== dispatcher.agentPreset))
  const titleId = useId()

  return <div className="dshImRouting">
    <section aria-labelledby={titleId + '-dispatch'}>
      <header className="dshImHeader"><h4 id={titleId + '-dispatch'}>{tr('共享会话', 'Shared session')}</h4></header>
      <p className="dshImHint">{tr('提及机器人的消息会交给共享会话，多个聊天共用一个会话。',
        'Messages addressing the bot go to one shared session across chats.')}</p>
      {hasWarning && session && <div className="dshImNotice" role="alert">
        <div className="dshImNoticeCopy">
          <IconWarningOutlineRegular size={16} />
          <div>
            <p>
              {session.archived
                ? cwdMismatch
                  ? tr(`当前共享会话（${session.sessionId}）已归档，新的 IM 消息会被拦截且不会回复；同时它仍在使用旧工作目录 ${session.cwd}，建议直接重置以启用新目录。`,
                    `The shared session (${session.sessionId}) is archived, so incoming IM messages are blocked without replies. It also still uses ${session.cwd}; reset it to start in the saved directory.`)
                  : tr(`当前共享会话（${session.sessionId}）已归档，新的 IM 消息会被拦截且不会回复。可取消归档继续使用，或重置共享会话。`,
                    `The shared session (${session.sessionId}) is archived, so incoming IM messages are blocked without replies. Unarchive it to resume, or reset the shared session.`)
                : cwdMismatch
                  ? tr(`当前共享会话仍在使用旧工作目录 ${session.cwd}。重置共享会话后，下一条消息将按已保存配置创建新会话。`,
                    `The active shared session still uses ${session.cwd}. Reset it so the next message starts a new session with the saved settings.`)
                  : tr(`当前共享会话仍在使用旧预设「${presetName(session.agentPreset!)}」。重置共享会话后，下一条消息将按已保存配置创建新会话。`,
                    `The active shared session still uses preset ${presetName(session.agentPreset!)}. Reset it so the next message starts a new session with the saved settings.`)}
            </p>
            {pendingDispatchEdit && <p className="dshImHint">
              {tr('你有未保存的共享会话修改，如需生效请先保存再重置。',
                'Save your pending shared session changes before resetting to apply them.')}
            </p>}
          </div>
        </div>
        <div className="dshImActions">
          {session.archived && <Button size="sm" variant="outline" disabled={disabled || !!sessionBusy}
            onClick={() => onSessionAction('unarchive')}>
            {sessionBusy === 'unarchive' ? tr('恢复中…', 'Unarchiving…') : tr('取消归档', 'Unarchive')}
          </Button>}
          <Button size="sm" variant="outline" disabled={disabled || !!sessionBusy}
            onClick={() => onSessionAction('reset')}>
            {sessionBusy === 'reset' ? tr('重置中…', 'Resetting…') : tr('重置共享会话', 'Reset shared session')}
          </Button>
        </div>
      </div>}
      <div className="dshImPanel">
        <Choice label={tr('智能体预设', 'Agent preset')} value={shownDispatch.agentPreset} disabled={disabled || !presetItems.length}
          placeholder={tr('选择预设', 'Choose preset')} items={presetItems}
          change={agentPreset => editDispatch({ agentPreset })} />
        <ModelChoice label={tr('模型', 'Model')} providers={providers} provider={shownDispatch.provider} model={shownDispatch.model}
          disabled={disabled} tr={tr} change={({ provider, model }) => editDispatch({ provider, model })} />
        {failed && <div className="dshImRow">
          <span>{tr('模型或预设列表加载失败', 'Failed to load models or presets')}</span>
          <Button size="sm" variant="outline" onClick={reload}>{tr('重新读取', 'Reload')}</Button>
        </div>}
        <WorkingDirectory value={shownDispatch.cwd} change={cwd => editDispatch({ cwd })} disabled={disabled} tr={tr} />
        {session && !hasWarning && <div className="dshImRow">
          <div>
            <div className="dshImTitleGroup">
              <StateDot state={session.running ? 'ongoing' : 'done'} size={8} />
              <span>{tr('当前共享会话', 'Active shared session')}</span>
              {session.running && <Tag tone="info">{tr('运行中', 'Running')}</Tag>}
            </div>
            <p className="dshImHint dshImPath" dir="auto">{session.sessionId}</p>
            <p className="dshImHint">
              {draftNeedsReset
                ? tr('修改工作目录或预设后，需先保存并重置共享会话才会生效（重置等价于在主聊天发送 /clear 或 /new）。',
                  'After changing the working directory or preset, save and reset the shared session to apply it (equivalent to sending /clear or /new in the home chat).')
                : tr('重置共享会话等价于在主（home）聊天发送 /clear 或 /new，旧会话历史会保留。',
                  'Resetting the shared session is equivalent to sending /clear or /new in the home chat; previous history is kept.')}
            </p>
          </div>
          <div className="dshImActions">
            <Button size="sm" variant="outline" disabled={disabled || !!sessionBusy}
              onClick={() => onSessionAction('reset')}>
              {sessionBusy === 'reset' ? tr('重置中…', 'Resetting…') : tr('重置共享会话', 'Reset shared session')}
            </Button>
          </div>
        </div>}
      </div>
      {sessionNotice === 'reset' && <p className="dshImHint" role="status">
        {tr('已重置共享会话。下一条 IM 消息将按已保存配置创建新会话。',
          'Shared session reset. The next IM message will start a fresh session with the saved settings.')}
      </p>}
      {sessionNotice === 'unarchive' && <p className="dshImHint" role="status">
        {tr('已取消归档共享会话。', 'Shared session unarchived.')}
      </p>}
      {sessionError && <p className="dshImErrorText" role="alert">
        {sessionError === 'inactive'
          ? tr('请先开启 IM 插件后再操作共享会话。', 'Enable the IM plugin before managing the shared session.')
          : tr('共享会话操作失败，请重试。', 'Could not update the shared session. Try again.')}
      </p>}
    </section>
    <section aria-labelledby={titleId + '-rules'}>
      <header className="dshImHeader">
        <div className="dshImTitleGroup">
          <h4 id={titleId + '-rules'}>{tr('接收规则', 'Admission rules')}</h4>
          {value.sources.length > 0 && <Tag tone="neutral">{value.sources.length}</Tag>}
        </div>
        <Button size="sm" variant="outline" icon={<IconPlusOutlineRegular size={14} />} disabled={disabled} onClick={addRule}>
          {tr('添加接收规则', 'Add rule')}
        </Button>
      </header>
      <p className="dshImHint">{tr('按顺序匹配首条规则。聊天或发送者白名单留空表示允许所有。',
        'The first matching rule applies. Empty chat or sender allowlists allow all.')}</p>
      {value.sources.length === 0 ? <div className="dshImPanel">
        <div className="dshImRow">
          <div>
            <span>{tr('尚未配置接收规则', 'No admission rules yet')}</span>
            <p className="dshImHint">{overview.bots.some(bot => bot.configured)
              ? tr('添加一条规则并保存后，机器人收到的消息就会交给共享会话处理。',
                'Add a rule and save so messages from your bot enter the shared session.')
              : tr('先在「飞书 / Lark」或「QQ」标签页保存机器人凭据并启用，再在此添加接收规则。',
                'Configure and enable a bot under Feishu / Lark or QQ, then add an admission rule here.')}</p>
          </div>
          <Button size="sm" variant="outline" icon={<IconPlusOutlineRegular size={14} />} disabled={disabled} onClick={addRule}>
            {tr('添加接收规则', 'Add rule')}
          </Button>
        </div>
      </div> : <div className="dshImRuleStack">
        {value.sources.map((rule, index) => {
          const trimmedId = rule.id.trim()
          const duplicateId = Boolean(trimmedId) && (idCounts.get(trimmedId) ?? 0) > 1
          return <RuleCard
            key={index}
            rule={rule}
            index={index}
            count={value.sources.length}
            duplicateId={duplicateId}
            bots={overview.bots}
            disabled={disabled}
            tr={tr}
            edit={patch => {
              const nextPatch = patch.id !== undefined && patch.bot !== undefined && patch.id === suggestedRuleBase(patch.bot.trim())
                ? { ...patch, id: uniqueRuleId(value.sources, patch.id, index) }
                : patch
              setRules(value.sources.map((item, i) => i === index ? { ...item, ...nextPatch } : item))
            }}
            remove={() => setRules(value.sources.filter((_, i) => i !== index))}
            move={offset => {
              const ordered = [...value.sources]
              ordered.splice(index, 1)
              ordered.splice(index + offset, 0, rule)
              setRules(ordered)
            }}
          />
        })}
      </div>}
    </section>
  </div>
}

/** A comma-separated field also accepts a pasted column of IDs. */
function IdList({ ids, label, update, disabled, tr, hint }: {
  ids: string[]; label: string; update: (ids: string[]) => void; disabled: boolean; tr: Translate; hint?: string
}) {
  return <div onPaste={event => {
    const input = event.target
    const pasted = event.clipboardData.getData('text')
    if (!(input instanceof HTMLInputElement) || !/[\r\n]/u.test(pasted)) return
    event.preventDefault()
    const text = input.value.slice(0, input.selectionStart ?? 0) + pasted.replace(/\r?\n|\r/gu, ',') + input.value.slice(input.selectionEnd ?? input.value.length)
    update(text.split(','))
  }}><Field label={label} value={ids.join(',')} change={text => update(text.split(','))} disabled={disabled}
    hint={hint ?? tr('用逗号分隔，也可粘贴多行 ID。', 'Separate IDs with commas, or paste one per line.')} /></div>
}

function OptionGroup({ group, customized, children, tr }: {
  group: (typeof IM_OPTIONS)[ImRow][number]; customized: boolean; children: ReactNode; tr: Translate
}) {
  const [open, setOpen] = useState(false)
  const title = tr(...group.label)
  const panel = <div className="dshImPanel">{children}</div>
  if (!group.advanced) return <section aria-label={title}><header className="dshImHeader"><h4>{title}</h4></header>{panel}</section>
  return <DisclosureRow title={title} icon={<IconChevronDownOutlineRegular />} previewChevron={false} open={open}
    className="dshImDisclosure" rowClassName="dshImDisclosureHeader" expandable expandOnRowClick onToggle={() => setOpen(value => !value)}
    headerAccessory={customized ? <Tag tone="neutral">{tr('已自定义', 'Customized')}</Tag> : undefined}>
    {panel}
  </DisclosureRow>
}

function OptionField({ field, value, change, tr, disabled, locked }: {
  field: ImOption; value?: ImValue; change: (value: ImValue | null) => void; tr: Translate; disabled: boolean; locked: boolean
}) {
  const id = useId()
  const label = tr(...field.label)
  if (locked) return <div className="dshImRow"><span>{label}</span><Tag tone="quiet">{tr('由 Profile 自定义配置管理', 'Managed by custom profile configuration')}</Tag></div>
  const display = value ?? field.initial
  if (field.kind === 'choice') return <Choice label={label} value={String(display)} disabled={disabled}
    items={field.choices!.map(([id, zh, en]) => ({ id, label: tr(zh, en) }))} change={change} />
  if (field.kind === 'flag') return <ToggleRow label={label} checked={display === true} disabled={disabled} onChange={change} />
  if (field.kind === 'list') {
    const optional = field.initial === undefined
    return <>
      {optional && <ToggleRow label={tr('限制共享会话可用的工具', 'Limit the shared session to an allowlist')} disabled={disabled}
        checked={value !== undefined} onChange={enabled => change(enabled ? [] : null)} />}
      {(!optional || value !== undefined) && <IdList ids={Array.isArray(display) ? display : []} label={label} disabled={disabled} tr={tr} update={change}
        hint={optional ? tr('用逗号分隔工具名。列表留空将排除预设中的全部工具。', 'Separate tool names with commas. An empty allowlist excludes every preset tool.') : undefined} />}
    </>
  }
  if (field.key === 'defaultDispatch.prompt.text') return <PromptField label={label} value={String(display ?? '')}
    disabled={disabled} change={change} tr={tr} />
  const numeric = field.kind === 'count'
  const invalid = display !== undefined && !validImOption(field, display)
  return <SettingsValueField id={id} label={label} text={String(display ?? '')} numeric={numeric} disabled={disabled}
    overridden={value !== undefined} overriddenLabel={tr('已设置', 'Custom')} resetLabel={tr('恢复默认', 'Reset')}
    invalid={invalid} invalidLabel={tr('请输入有效整数', 'Enter an integer in range') + ' (' + field.min + '–' + (field.max ?? '∞') + ')'}
    onReset={() => change(null)} onEdit={text => change(numeric && /^\d+$/u.test(text) ? Number(text) : text)} />
}

function PromptField({ label, value, disabled, change, tr }: {
  label: string; value: string; disabled: boolean; change: (value: string | null) => void; tr: Translate
}) {
  const [original, setOriginal] = useState<string | null>(null)
  return <div className="dshImPrompt">
    <div className="dshImHeader"><h5>{label}</h5>
      <div className="dshImActions">
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => setOriginal(original === null ? value : null)}>
          {original === null ? tr('编辑提示词', 'Edit instructions') : tr('完成编辑', 'Finish editing')}
        </Button>
        {value && <Button size="sm" variant="ghost" disabled={disabled} onClick={() => { change(null); setOriginal(null) }}>
          {tr('恢复默认', 'Reset to default')}
        </Button>}
      </div>
    </div>
    {original !== null && !disabled
      ? <InlineEditor label={label} value={value} onChange={text => change(text || null)} onSave={() => setOriginal(null)}
        onCancel={() => { change(original || null); setOriginal(null) }} />
      : <p className="dshImHint">{value || tr('使用 DSH 默认会话提示词', 'Using the default DSH session instructions')}</p>}
  </div>
}

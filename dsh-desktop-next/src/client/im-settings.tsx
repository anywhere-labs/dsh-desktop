import { useEffect, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { BETA_ON_DEMAND } from '../upstream-family-labels.ts'
import { IM_SETTINGS_ROUTE, type Adapter, type Dispatcher, type ImRow, type ImSettings, type Routing, type SourceRule } from '../im-settings.ts'

type Translate = (zh: string, en: string) => string

export function registerImSettings(ctx: Context): void {
  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config', key: BETA_ON_DEMAND.im, locale: 'desktop-next',
  }, ImSettingsPage))
}

function ImSettingsPage({ t }: PropsLocale<'desktop-next'>) {
  const zh = t('language') === 'zh'
  const tr: Translate = (cn, en) => zh ? cn : en
  return <div className="dshNextLaunchPresets">
    <h4 className="dshNextLaunchPresetsTitle">{tr('IM 配置', 'IM settings')}</h4>
    <p className="dshDesktopSettingsHint">{tr('先配置要使用的机器人，再填写消息接收规则和共享会话。QQ 默认关闭，保存凭据后可在下方组件列表中开启。',
      'Configure a bot, then set up its message rules and shared session. For QQ, turn on the component below after saving its credentials.')}</p>
    {(['im-feishu', 'im-qq', 'im'] as const).map(row => <ImSection key={row} row={row} tr={tr}
      title={row === 'im' ? tr('消息接收规则与共享会话', 'Message rules and shared session')
        : row === 'im-feishu' ? tr('飞书 / Lark 机器人', 'Feishu / Lark bot') : tr('QQ 机器人', 'QQ bot')} />)}
  </div>
}

function ImSection({ row, title, tr }: { row: ImRow; title: string; tr: Translate }) {
  const [opened, setOpened] = useState(false)
  return <details className="dshImSection" onToggle={event => { if (event.currentTarget.open) setOpened(true) }}>
    <summary>{title}</summary>{opened && <ImForm row={row} tr={tr} />}
  </details>
}

function ImForm({ row, tr }: { row: ImRow; tr: Translate }) {
  const [snapshot, setSnapshot] = useState<ImSettings>()
  const [draft, setDraft] = useState<Adapter | Routing>()
  const [secret, setSecret] = useState('')
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  const url = IM_SETTINGS_ROUTE + '/' + row
  function accept(state: ImSettings) {
    setSnapshot(state); setDraft(state.values); setSecret('')
  }
  useEffect(() => {
    const cancel = new AbortController()
    setError(''); setSaved(false); setSnapshot(undefined); setDraft(undefined); setSecret('')
    void fetch(url, { cache: 'no-store', signal: cancel.signal }).then(async response => {
      const body = await response.json()
      if (cancel.signal.aborted) return
      if (!response.ok) setError(body.error)
      else accept(body)
    }).catch(() => { if (!cancel.signal.aborted) setError('load') })
    return () => cancel.abort()
  }, [url, reload])
  const save = async () => {
    if (busy || !snapshot || !draft) return
    setBusy(true); setError(''); setSaved(false)
    try {
      // Empty lines in a pasted allowlist are separators, never extra IDs.
      const values = 'sources' in draft ? { ...draft, sources: draft.sources.map(rule => ({
        ...rule,
        chats: rule.chats?.map(id => id.trim()).filter(Boolean),
        users: rule.users?.map(id => id.trim()).filter(Boolean),
      })) } : { ...draft, secret }
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ revision: snapshot.revision, values }) })
      const body = await response.json()
      if (response.ok) { accept(body); setSaved(true) }
      else setError(body.error)
    } catch { setError('network') }
    finally { setBusy(false) }
  }
  const errors: Record<string, string> = {
    inactive: tr('安装并开启 IM 插件后重新读取配置。', 'Install and enable the IM plugin, then reload.'),
    custom: tr('此配置使用了表单无法编辑的自定义值。请在现有 Profile 配置中编辑。', 'This configuration uses custom values. Edit them in the existing profile configuration.'),
    conflict: tr('配置已在其他位置更改。请重新读取后再编辑。', 'This configuration changed elsewhere. Reload it before editing.'),
    invalid: tr('请检查必填项、规则 ID 是否重复，以及工作目录是否为绝对路径。', 'Check the required fields, unique rule IDs and absolute working directory.'),
    rejected: tr('Host 未能应用配置。请检查机器人凭据、组件状态及 Profile 覆盖项。', 'The Host could not apply these settings. Check the bot credentials, component status and profile overrides.'),
  }
  return <form onSubmit={event => { event.preventDefault(); void save() }} onChange={() => { setSaved(false) }}>
    {!draft && !error && <p role="status">{tr('正在读取…', 'Loading…')}</p>}
    {draft && <fieldset disabled={busy}>
      {'sources' in draft ? <RoutingFields value={draft} update={value => { setDraft(value); setSaved(false) }} tr={tr} /> : <>
        {row === 'im-feishu' && <>
          <label>{tr('平台', 'Platform')}<select value={draft.platform} onChange={e => setDraft({ ...draft, platform: e.target.value as Adapter['platform'] })}>
            <option value="feishu">飞书</option><option value="lark">Lark</option>
          </select></label>
          <p className="dshDesktopSettingsHint">{tr('在开放平台启用机器人和长连接，订阅 im.message.receive_v1，发布应用后将机器人加入目标聊天。',
            'Enable the bot and long connection, subscribe to im.message.receive_v1, publish the app and add the bot to the chat.')}</p>
        </>}
        <Field label="App ID" value={draft.appId} required={!draft.inheritedId}
          placeholder={draft.inheritedId ? tr('留空沿用现有配置', 'Leave blank to keep the configured reference') : undefined}
          change={appId => setDraft({ ...draft, appId })} />
        <label>App Secret<input className="dshDesktopSettingsInput" type="password" autoComplete="new-password"
          required={!draft.secretConfigured} value={secret} onChange={e => setSecret(e.target.value)}
          placeholder={draft.secretConfigured ? tr('留空保留原密钥或环境变量引用', 'Leave blank to keep the secret or environment reference') : undefined} /></label>
      </>}
      <div><Button type="submit" size="sm" variant="primary"
        disabled={!secret && JSON.stringify(draft) === JSON.stringify(snapshot?.values)}>{busy ? tr('保存中…', 'Saving…') : tr('保存', 'Save')}</Button></div>
    </fieldset>}
    {saved && <p role="status">{tr('已保存到当前 Profile。', 'Saved to the current profile.')}</p>}
    {error && <div role="alert">{errors[error] ?? tr('无法连接 Host。请重新读取配置。', 'Could not reach the Host. Reload the configuration.')}
      <Button type="button" size="sm" onClick={() => setReload(x => x + 1)}>{tr('重新读取', 'Reload')}</Button></div>}
  </form>
}

function Field({ label, value, change, required = true, placeholder }: {
  label: string; value: string; change: (value: string) => void; required?: boolean; placeholder?: string | undefined
}) {
  return <label>{label}<input className="dshDesktopSettingsInput" value={value} onChange={e => change(e.target.value)}
    placeholder={placeholder} required={required} /></label>
}

function RoutingFields({ value, update, tr }: { value: Routing; update: (value: Routing) => void; tr: Translate }) {
  const setRules = (sources: SourceRule[]) => update({ ...value, sources })
  const dispatcher = value.defaultDispatch
  return <>
    <p className="dshDesktopSettingsHint">{tr('按顺序使用首条匹配规则。多个聊天共用一个会话；请填写允许的聊天或发送者 ID。列表留空表示允许所有。',
      'The first matching rule applies. Chats share one session. List the allowed chat or sender IDs. An empty list allows all.')}</p>
    {value.sources.map((rule, index) => {
      const edit = (patch: Partial<SourceRule>) => setRules(value.sources.map((item, i) => i === index ? { ...item, ...patch } : item))
      return <fieldset key={index}><legend>{tr('接收规则', 'Admission rule')} {index + 1}</legend>
        <Field label={tr('规则 ID', 'Rule ID')} value={rule.id} change={id => edit({ id })} />
        <Field label={tr('机器人 ID', 'Bot ID')} value={rule.bot} placeholder="lark:cli_… / qq:…"
          change={bot => edit({ bot })} />
        {(['chats', 'users'] as const).map(key => <label key={key}>
          {key === 'chats' ? tr('允许的聊天 ID（每行一个）', 'Allowed chat IDs (one per line)') : tr('允许的发送者 ID（每行一个）', 'Allowed sender IDs (one per line)')}
          <textarea className="dshDesktopSettingsInput" rows={2} value={rule[key]?.join('\n') ?? ''}
            onChange={e => edit({ [key]: e.target.value.split('\n') })} /></label>)}
        <label><input type="checkbox" checked={rule.writable} onChange={e => edit({ writable: e.target.checked })} />
          {tr('允许会话向此聊天发送消息', 'Allow the session to send messages to these chats')}</label>
        <label>{tr('保存的消息', 'Messages to store')}<select value={rule.store} onChange={e => edit({ store: e.target.value as SourceRule['store'] })}>
          <option value="all">{tr('全部', 'All messages')}</option><option value="addressed">{tr('仅提及机器人的消息', 'Only messages addressing the bot')}</option>
        </select></label>
        <div><Button type="button" size="sm" onClick={() => setRules(value.sources.filter((_, i) => i !== index))}>{tr('删除规则', 'Remove rule')}</Button></div>
      </fieldset>
    })}
    <div><Button type="button" size="sm" onClick={() => setRules([...value.sources, {
      id: '', bot: '', writable: false, store: 'addressed',
    }])}>{tr('添加接收规则', 'Add admission rule')}</Button></div>
    <label><input type="checkbox" checked={!!dispatcher} onChange={e => update({ ...value,
      defaultDispatch: e.target.checked ? { agentPreset: 'standard', provider: 'deepseek-official', model: 'deepseek-flash', cwd: '' } : null })} />
      {tr('将提及机器人的消息交给共享会话', 'Route messages addressing the bot to the shared session')}</label>
    {dispatcher && ([
      ['agentPreset', tr('智能体预设', 'Agent preset')], ['provider', tr('模型提供方 ID', 'Provider ID')],
      ['model', tr('模型 ID', 'Model ID')], ['cwd', tr('工作目录（绝对路径）', 'Working directory (absolute path)')],
    ] satisfies [keyof Dispatcher, string][]).map(([key, label]) => <Field key={key} label={label} value={dispatcher[key]}
      change={text => update({ ...value, defaultDispatch: { ...dispatcher, [key]: text } })} />)}
  </>
}

import { useEffect, useId, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  Button, Checkbox, IconChevronDownOutlineRegular, Menu, SegmentedControl, SettingsForm, SettingsSecretField, SettingsValueField,
} from '@deepseek-ai/dsh-client-ui-primitives'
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
  const id = useId()
  const [selected, setSelected] = useState<ImRow>('im-feishu')
  const sections: { value: ImRow; label: string }[] = [
    { value: 'im-feishu', label: tr('飞书 / Lark 机器人', 'Feishu / Lark bot') },
    { value: 'im-qq', label: tr('QQ 机器人', 'QQ bot') },
    { value: 'im', label: tr('消息接收规则与共享会话', 'Message rules and shared session') },
  ]
  const title = tr('IM 配置', 'IM settings')
  return <section aria-label={title}>
    <h4>{title}</h4>
    <SegmentedControl id={id} label={title} options={sections} value={selected} onChange={setSelected} />
    {sections.map(({ value, label }) => <ImSection key={value} row={value} title={label} tabId={id + '-' + value}
      active={selected === value} tr={tr} />)}
  </section>
}

function ImSection({ row, title, tr, tabId, active }: { row: ImRow; title: string; tr: Translate; tabId: string; active: boolean }) {
  const [visited, setVisited] = useState(active)
  useEffect(() => { if (active) setVisited(true) }, [active])
  return <section role="tabpanel" id={tabId + '-panel'} aria-labelledby={tabId} hidden={!active} title={title}>
    {(active || visited) && <ImForm row={row} tr={tr} />}
  </section>
}

function ImForm({ row, tr }: { row: ImRow; tr: Translate }) {
  const [snapshot, setSnapshot] = useState<ImSettings>()
  const [draft, setDraft] = useState<Adapter | Routing>()
  const [secret, setSecret] = useState('')
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [inactive, setInactive] = useState(false)
  const secretId = useId()
  const [reload, setReload] = useState(0)
  const url = IM_SETTINGS_ROUTE + '/' + row
  function accept(state: ImSettings) {
    setSnapshot(state); setDraft(state.values); setSecret('')
  }
  useEffect(() => {
    const cancel = new AbortController()
    setInactive(false); setError(''); setSaved(false); setSnapshot(undefined); setDraft(undefined); setSecret('')
    void fetch(url, { cache: 'no-store', signal: cancel.signal }).then(async response => {
      const body = await response.json()
      if (cancel.signal.aborted) return
      if (!response.ok) setError(body.error)
      else if (body === null) setInactive(true)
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
  const retry = <Button size="sm" onClick={() => setReload(x => x + 1)}>{tr('重新读取', 'Reload')}</Button>
  const message = errors[error] ?? tr('无法连接 Host。请重新读取配置。', 'Could not reach the Host. Reload the configuration.')
  if (!draft) {
    if (error) return <div role="alert">{message} {retry}</div>
    return <p role="status">{inactive ? tr('安装并开启 IM 插件后即可配置。', 'Install and enable IM to configure it.') : tr('正在读取…', 'Loading…')} {inactive && retry}</p>
  }
  const edit = (value: Adapter | Routing) => { setDraft(value); setSaved(false); setError('') }
  const incomplete = 'sources' in draft
    ? draft.sources.some(rule => !rule.id.trim() || !rule.bot.trim()) || Object.values(draft.defaultDispatch ?? {}).some(value => !value.trim())
    : (!draft.appId.trim() && !draft.inheritedId) || (!secret.trim() && !draft.secretConfigured)
  const dirty = !!secret || JSON.stringify(draft) !== JSON.stringify(snapshot?.values)
  return <form onSubmit={event => { event.preventDefault(); if (dirty && !incomplete) void save() }}>
    <SettingsForm labels={{ save: tr('保存', 'Save'), saving: tr('保存中…', 'Saving…'), saveFailed: message, unavailable: '', readOnly: '' }}
      state={{ available: true, writable: true, dirty, invalid: incomplete, saving: busy, failed: !!error }}
      onSave={() => { void save() }} onDiscard={() => { /* Drafts are local to this page. */ }}>
      {'sources' in draft ? <RoutingFields value={draft} update={edit} tr={tr} disabled={busy} /> : <>
        {row === 'im-feishu' && <Choice label={tr('平台', 'Platform')} disabled={busy} value={draft.platform}
          items={[{ id: 'feishu', label: '飞书' }, { id: 'lark', label: 'Lark' }]}
          change={platform => edit({ ...draft, platform })} />}
        <Field label="App ID" value={draft.appId} disabled={busy}
          hint={row === 'im-feishu' ? tr('在开放平台启用机器人和长连接，订阅 im.message.receive_v1，发布后将机器人加入目标聊天。',
            'Enable the bot and long connection, subscribe to im.message.receive_v1, publish the app and add the bot to the chat.')
            : tr('保存凭据后，在组件列表中开启 QQ 机器人。', 'After saving the credentials, enable the QQ bot in the component list.')}
          placeholder={draft.inheritedId ? tr('留空沿用现有配置', 'Leave blank to keep the configured reference') : undefined}
          change={appId => edit({ ...draft, appId })} />
        <SettingsSecretField id={secretId} label="App Secret" text={secret} disabled={busy} configured={draft.secretConfigured}
          stateLabel={draft.secretConfigured ? tr('已配置', 'Configured') : tr('未配置', 'Not configured')}
          hint={draft.secretConfigured ? tr('留空保留现有密钥。', 'Leave blank to keep the existing secret.') : ''}
          onEdit={text => { setSecret(text); setSaved(false); setError('') }} />
      </>}
      <button type="submit" hidden disabled={busy || incomplete || !dirty} />
    </SettingsForm>
    {saved && <p role="status">{tr('已保存到当前 Profile。', 'Saved to the current profile.')}</p>}
    {error && retry}
  </form>
}

function Field({ label, value, change, disabled, placeholder, hint }: {
  label: string; value: string; change: (value: string) => void; disabled: boolean; placeholder?: string; hint?: string
}) {
  return <SettingsValueField id={useId()} label={label} text={value} disabled={disabled} hint={hint} placeholder={placeholder}
    overridden={false} invalid={false} overriddenLabel="" resetLabel="" invalidLabel="" onReset={() => {}} onEdit={change} />
}

/** The anchored value menu used by the official Web Search settings card. */
function Choice<T extends string>({ label, items, value, change, disabled }: {
  label: string; items: { id: T; label: string }[]; value: T; change: (value: T) => void; disabled: boolean
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const selected = items.find(item => item.id === value)
  return <div><Menu open={open && !disabled} onClose={() => setOpen(false)} items={items} selectedId={value} portal autoFocus
    onSelect={id => {
      setOpen(false); trigger.current?.focus()
      const item = items.find(option => option.id === id)
      if (item) change(item.id)
    }}
    anchor={<Button ref={trigger} size="sm" variant="outline" disabled={disabled} aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(v => !v)}>{label} · {selected?.label} <IconChevronDownOutlineRegular size={14} /></Button>} /></div>
}

function RoutingFields({ value, update, tr, disabled }: { value: Routing; update: (value: Routing) => void; tr: Translate; disabled: boolean }) {
  const setRules = (sources: SourceRule[]) => update({ ...value, sources })
  const dispatcher = value.defaultDispatch
  return <>
    <p>{tr('按顺序使用首条匹配规则。多个聊天共用一个会话。聊天或发送者列表留空表示允许所有。',
      'The first matching rule applies. Chats share one session. An empty chat or sender list allows all.')}</p>
    {value.sources.map((rule, index) => {
      const edit = (patch: Partial<SourceRule>) => setRules(value.sources.map((item, i) => i === index ? { ...item, ...patch } : item))
      return <section key={index}><h4>{tr('接收规则', 'Admission rule')} {index + 1}</h4>
        <Field label={tr('规则 ID', 'Rule ID')} value={rule.id} disabled={disabled} change={id => edit({ id })} />
        <Field label={tr('机器人 ID', 'Bot ID')} value={rule.bot} disabled={disabled} placeholder="lark:cli_… / qq:…"
          change={bot => edit({ bot })} />
        {(['chats', 'users'] as const).map(key => <IdList key={key} disabled={disabled} ids={rule[key] ?? []}
          label={key === 'chats' ? tr('允许的聊天 ID', 'Allowed chat IDs') : tr('允许的发送者 ID', 'Allowed sender IDs')}
          update={ids => edit({ [key]: ids })} tr={tr} />)}
        <Checkbox checked={rule.writable} disabled={disabled} onChange={writable => edit({ writable })}
          label={tr('允许会话向此聊天发送消息', 'Allow the session to send messages to these chats')} />
        <Choice label={tr('保存的消息', 'Messages to store')} value={rule.store} disabled={disabled}
          items={[{ id: 'all', label: tr('全部', 'All messages') }, { id: 'addressed', label: tr('仅提及机器人', 'Only messages addressing the bot') }]}
          change={store => edit({ store })} />
        <Button size="sm" disabled={disabled} onClick={() => setRules(value.sources.filter((_, i) => i !== index))}>{tr('删除规则', 'Remove rule')}</Button>
      </section>
    })}
    <div><Button size="sm" variant="outline" disabled={disabled} onClick={() => setRules([...value.sources, {
      id: '', bot: '', writable: false, store: 'addressed',
    }])}>{tr('添加接收规则', 'Add admission rule')}</Button></div>
    <Checkbox checked={!!dispatcher} disabled={disabled} onChange={enabled => update({ ...value,
      defaultDispatch: enabled ? { agentPreset: 'standard', provider: 'deepseek-official', model: 'deepseek-flash', cwd: '' } : null })}
      label={tr('将提及机器人的消息交给共享会话', 'Route messages addressing the bot to the shared session')} />
    {dispatcher && ([
      ['agentPreset', tr('智能体预设', 'Agent preset')], ['provider', tr('模型提供方 ID', 'Provider ID')],
      ['model', tr('模型 ID', 'Model ID')], ['cwd', tr('工作目录（绝对路径）', 'Working directory (absolute path)')],
    ] satisfies [keyof Dispatcher, string][]).map(([key, label]) => <Field key={key} label={label} value={dispatcher[key]} disabled={disabled}
      change={text => update({ ...value, defaultDispatch: { ...dispatcher, [key]: text } })} />)}
  </>
}

/** A comma-separated field also accepts a pasted column of IDs. */
function IdList({ ids, label, update, disabled, tr }: {
  ids: string[]; label: string; update: (ids: string[]) => void; disabled: boolean; tr: Translate
}) {
  return <div onPaste={event => {
    const input = event.target
    const pasted = event.clipboardData.getData('text')
    if (!(input instanceof HTMLInputElement) || !/[\r\n]/u.test(pasted)) return
    event.preventDefault()
    const text = input.value.slice(0, input.selectionStart ?? 0) + pasted.replace(/\r?\n|\r/gu, ',') + input.value.slice(input.selectionEnd ?? input.value.length)
    update(text.split(','))
  }}><Field label={label} value={ids.join(',')} change={text => update(text.split(','))} disabled={disabled}
    hint={tr('用逗号分隔，也可粘贴多行 ID。', 'Separate IDs with commas, or paste one per line.')} /></div>
}

/** Mount the existing Desktop page and controls against Next's native adapter. */
import { DesktopSettingsGroup } from './desktop-settings/group.tsx'
import { useState, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { DesktopSettingsSection, DesktopSettingsSelect, DesktopSettingsToggleRow } from './DesktopSettingsSection.tsx'
import { DesktopNativeActions } from '../../../dsh-plugin-desktop/src/client/DesktopNativeActions.tsx'
import { en, zh, type DesktopSettingsLocaleKey } from '../../../dsh-plugin-desktop/src/client/desktop-settings-locales.ts'
import type { DesktopCommand, DesktopState } from '../desktop-contract.ts'
import { NextAppIconSetting } from './app-icon-setting.tsx'
import { DEFAULT_HOST_STARTUP_TIMEOUT, HOST_STARTUP_TIMEOUT_PRESETS, hostStartupLimitTitle, hostStartupTimeoutLabel, type HostStartupTimeout } from '../host-startup-limit.ts'
import { NextSettingsAdapter } from './settings-adapter.ts'
import { DesktopPermissionsSection } from './permissions.tsx'
import { useDesktopState } from './desktop-state.ts'
import { NextUpdateSettings } from './updates.tsx'

export function desktopTranslate(language: string): (key: string) => string {
  const copy = language.startsWith('zh') ? zh : en
  return key => {
    if (key === 'title') return language.startsWith('zh') ? 'DSH Desktop Beta 设置' : 'DSH Desktop Beta settings'
    if (key === 'presentationTitle') return language.startsWith('zh') ? '窗口外观' : 'Window appearance'
    if (key === 'windowMaterialBody') return language.startsWith('zh') ? '设置窗口背景效果，更改后立即生效。' : 'Set the window background effect. Changes apply immediately.'
    if (key === 'sidebarFooterCompat') return language.startsWith('zh') ? '侧边栏底部图标横向排列' : 'Arrange sidebar footer icons in a row'
    if (key === 'sidebarFooterCompatBody') return language.startsWith('zh') ? '展开侧边栏时将底部的紧凑图标按钮并排显示在同一行；关闭后恢复逐行纵向排列，更改后立即生效。' : 'Place compact icon actions on a single row while the sidebar is expanded. Turn off to stack every item vertically. Changes apply immediately.'
    if (key === 'sidebarFooterBalanced') return language.startsWith('zh') ? '多行图标均衡排列' : 'Balance multi-row icon layout'
    if (key === 'sidebarFooterBalancedBody') return language.startsWith('zh') ? '图标超出单行时自动均分每行数量并按列居中对齐；关闭后按顺序排满换行。' : 'Distribute icons evenly across rows and align columns when wrapping. Turn off to wrap greedily in order.'
    if (key === 'topbarRestart') return language.startsWith('zh') ? '在顶部栏显示重载与重启按钮' : 'Show reload and restart button in top bar'
    if (key === 'topbarRestartBody') return language.startsWith('zh') ? '在窗口顶部栏显示快捷按钮，提供热重载、重启与恢复模式入口，更改后立即生效。' : 'Show a quick button in the top bar for hot reload, restart, and recovery mode. Changes apply immediately.'
    if (key === 'linuxHideTitlebar') return language.startsWith('zh') ? '隐藏原生标题栏' : 'Hide native title bar'
    if (key === 'linuxHideTitlebarBody') return language.startsWith('zh') ? '在 Linux 上使用应用内顶栏，并显示原生窗口按钮。重启 DSH Desktop 后生效；GNOME、KDE 及 Wayland、X11 下的效果可能不同。' : 'Use the in-app top bar with native window buttons on Linux. Takes effect after DSH Desktop restarts; results may vary between GNOME, KDE, Wayland and X11.'
    if (key === 'reloadRenderer') return language.startsWith('zh') ? '热重载' : 'Hot reload'
    if (key === 'reloadRendererError') return language.startsWith('zh') ? '热重载失败。请重试。' : 'Hot reload failed. Please try again.'
    if (key === 'deleteProfileWarning') return language.startsWith('zh') ? '此 Profile 将移入恢复备份目录。共享的会话和设置会保留。' : 'Move this Profile to recovery backups. Shared sessions and settings are retained.'
    if (key === 'switchProfileTitle') return language.startsWith('zh') ? '切换到 Profile「{name}」并重启服务？' : 'Switch to Profile “{name}” and restart?'
    if (key === 'switchProfileBody') return language.startsWith('zh') ? '切换 Profile 会重启插件服务，当前浏览器连接将短暂断开，进行中的任务会中断。' : 'Switching Profiles restarts the plugin service. Your browser connection will briefly disconnect and running tasks will be interrupted.'
    if (key === 'switchProfileCancel') return language.startsWith('zh') ? '取消' : 'Cancel'
    if (key === 'switchProfileConfirm') return language.startsWith('zh') ? '切换并重启' : 'Switch and restart'
    if (key === 'presentationIntro') return language.startsWith('zh') ? '设置当前平台支持的窗口外观。' : 'Choose the window appearance supported on this platform.'
    if (key === 'browserCompatibilityNotice') return language.startsWith('zh') ? '开关即时生效；关闭访问会断开已有的浏览器连接。' : 'Changes take effect immediately. Disabling access disconnects existing browser connections.'
    if (key === 'tabs') return language.startsWith('zh') ? '桌面设置分类' : 'Desktop settings categories'
    if (key === 'tabGeneral') return language.startsWith('zh') ? '通用' : 'General'
    if (key === 'tabProfiles') return language.startsWith('zh') ? 'Profile 与数据' : 'Profiles & data'
    if (key === 'tabAccess') return language.startsWith('zh') ? '浏览器与局域网' : 'Browser access'
    if (key === 'tabDiagnostics') return language.startsWith('zh') ? '诊断与恢复' : 'Diagnostics'
    return Object.hasOwn(copy, key) ? copy[key as DesktopSettingsLocaleKey] : key
  }
}

export function NextDesktopSettings({ adapter, language, onOpenPlugins }: { adapter: NextSettingsAdapter; language: string; onOpenPlugins(): void }) {
  const state = useDesktopState(adapter)
  const t = desktopTranslate(language)
  return <div data-next-desktop-settings=""><DesktopSettingsSection
    t={t} api={adapter.api} version={state?.version ?? ''} platform={state?.platform === 'darwin' || state?.platform === 'win32' ? state.platform : 'linux'}
    initialMode="compatibility"
    setMode={async () => { throw new Error('Window modes are not supported in Next') }}
    desktopSettings={adapter.desktopSettings} notificationSettings={adapter.notificationSettings}
    capabilities={{ logging: false, windowModes: false, pluginSelectors: false, updates: false, materialRequiresRestart: false, nativeLanConfirmation: true, jobNotifications: false }}
    browserActions={state && <NextBrowserActions adapter={adapter} state={state} language={language} />}
    presentationRows={state && <NextAppIconSetting state={state} language={language} run={command => adapter.command(command)} />}
    tabSections={{
      general: state && <NextGeneralOptions adapter={adapter} state={state} language={language} />,
      profiles: state && <NextDataOptions adapter={adapter} state={state} language={language} />,
      access: <NextPluginSettingsNotice language={language} onOpenPlugins={onOpenPlugins} />,
      diagnostics: state && <NextDiagnosticsOptions adapter={adapter} state={state} language={language} />,
    }}
  /></div>
}

export function NextPluginSettingsNotice({ language, onOpenPlugins }: { language: string; onOpenPlugins(): void }) {
  return <div className="dshDesktopSettingsNotice dshNextPluginSettingsNotice" data-next-plugin-settings-notice>
    <span>{language.startsWith('zh') ? '插件市场和远程桌面与连接设置已移至插件页面。' : 'Plugin market and Remote Desktop & Connect settings have moved to the Plugins page.'}</span>
    <Button variant="outline" size="sm" className="dshDesktopSettingsButton" onClick={onOpenPlugins}>{language.startsWith('zh') ? '前往插件页面' : 'Go to Plugins'}</Button>
  </div>
}

export function NextDesktopActions({ adapter, language }: { adapter: NextSettingsAdapter; language: string }) {
  const state = useDesktopState(adapter)
  return <DesktopNativeActions api={adapter.api} t={desktopTranslate(language)} placement="settings" terminalAvailable={state?.platform === 'darwin' || state?.platform === 'win32'} />
}

function NextBrowserActions({ adapter, state, language }: { adapter: NextSettingsAdapter; state: DesktopState; language: string }) {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const run = async (): Promise<void> => {
    setBusy(true); setFailure('')
    try { await adapter.command({ type: 'export-ca' }) } catch (error) { setFailure(error instanceof Error ? error.message : String(error)) } finally { setBusy(false) }
  }
  if (!state.browserUrl || state.lan?.state !== 'ready') return null
  return <>
    {failure && <p role="alert" className="dshDesktopSettingsError">{failure}</p>}
    <div className="dshDesktopSettingsDialogActions">
      <button type="button" className="dshDesktopSettingsButton dshDesktopSettingsButtonSecondary" disabled={busy || state.busy} onClick={() => { void run() }}>{language.startsWith('zh') ? '导出 CA 证书' : 'Export CA certificate'}</button>
    </div>
  </>
}

const DATA_DIRECTORY_FORM_ID = 'dsh-next-data-directory-form'

/**
 * The data directory in use and how it was chosen: a choice made in the app wins over
 * `DSH_DESKTOP_NEXT_HOME`, which wins over `~/.dsh`. Changing or backing up never moves data.
 */
export function NextDataDirectory({ state, language, unavailable = false, readOnly = false, run, onApply, onBrowse, footerActions }: {
  state: DesktopState
  language: string
  unavailable?: boolean
  readOnly?: boolean
  run?(command: DesktopCommand): void
  onApply?(path: string): Promise<boolean>
  onBrowse?(): Promise<string | null | undefined>
  footerActions?: ReactNode
}) {
  const t = (cn: string, en: string): string => language.startsWith('zh') ? cn : en
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(state.home)
  const source = state.dataDirectory?.source
  const environmentHome = state.dataDirectory?.environmentHome ?? null
  const label = source === 'desktop' ? t('应用内选择', 'Chosen in app') : source === 'environment' ? 'DSH_DESKTOP_NEXT_HOME' : source === 'default' ? t('默认', 'Default') : undefined
  const overridden = source === 'desktop' && environmentHome !== null
  const openEditor = (): void => {
    setDraft(state.home)
    setEditing(true)
  }
  const submit = async (event: { preventDefault(): void }): Promise<void> => {
    event.preventDefault()
    if (!onApply || unavailable) return
    const target = draft.trim()
    if (target.length === 0) return
    if (await onApply(target)) setEditing(false)
  }
  return <>
    <div className="dshDesktopSettingsUpdateRow" data-next-data-directory="">
      <span className="dshDesktopSettingsToggleCopy">
        <span className="dshDesktopSettingsToggleLabel">{t('数据目录', 'Data directory')}{label && <span className="dshDesktopSettingsBadge" title={t('优先级：应用内选择 > DSH_DESKTOP_NEXT_HOME > 默认目录', 'Precedence: chosen in app > DSH_DESKTOP_NEXT_HOME > default')}>{label}</span>}</span>
        {editing && !readOnly ? <form id={DATA_DIRECTORY_FORM_ID} className="dshDesktopSettingsDataEditorRow" data-next-data-directory-editor="" onSubmit={event => { void submit(event) }}>
          <input
            id="dsh-next-data-directory-input"
            type="text"
            aria-label={t('数据目录', 'Data directory')}
            className="dshDesktopSettingsInput"
            data-next-data-directory-input=""
            value={draft}
            maxLength={32_768}
            autoComplete="off"
            spellCheck={false}
            autoFocus
            disabled={unavailable}
            placeholder={t('输入完整路径（支持 ~），或点击浏览选择', 'Enter a full path (supports ~), or browse')}
            onChange={event => { setDraft(event.currentTarget.value) }}
            onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); setEditing(false) } }}
          />
          {onBrowse && <button
            type="button"
            className="dshDesktopSettingsButton dshDesktopSettingsButtonSecondary"
            data-next-data-directory-browse=""
            disabled={unavailable}
            onClick={() => { void onBrowse().then(picked => { if (typeof picked === 'string') setDraft(picked) }) }}
          >{t('浏览…', 'Browse…')}</button>}
        </form> : <code className="dshDesktopSettingsDataPath">{state.home}</code>}
        <p className="dshDesktopSettingsToggleDescription">
          {overridden && t('应用内选择优先于 DSH_DESKTOP_NEXT_HOME。', 'The directory chosen in the app takes precedence over DSH_DESKTOP_NEXT_HOME. ')}
          {readOnly
            ? t('在浏览器中仅支持查看路径。如需切换、备份或重置数据目录，请通过启动环境（DSH_DESKTOP_NEXT_HOME）或桌面客户端操作。', 'Directory paths are read-only in the browser. To change, back up, or reset the data directory, configure DSH_DESKTOP_NEXT_HOME or use the Desktop app.')
            : t('如需重置当前数据目录，请先备份，再到恢复助手中操作。', 'To reset this data directory, back it up first, then use the recovery assistant.')}
        </p>
      </span>
      {!readOnly && !editing && (run || onApply) && <span className="dshDesktopSettingsRowActions">
        <button type="button" className="dshDesktopSettingsButton dshDesktopSettingsButtonSecondary" disabled={unavailable} onClick={() => { if (onApply) openEditor(); else run?.({ type: 'change-data-directory' }) }}>{t('切换', 'Change')}</button>
        {run && <button type="button" className="dshDesktopSettingsButton dshDesktopSettingsButtonSecondary" disabled={unavailable} onClick={() => run({ type: 'backup-data-directory' })}>{t('备份', 'Back up')}</button>}
      </span>}
    </div>
    {(footerActions !== undefined || (editing && !readOnly)) && <div className="dshDesktopSettingsToolActions dshDesktopSettingsDataFooter">
      {footerActions}
      {editing && !readOnly && <span className="dshDesktopSettingsToolActionsEnd" data-next-data-directory-actions="">
        <button type="button" className="dshDesktopSettingsButton dshDesktopSettingsButtonSecondary" disabled={unavailable} onClick={() => { setEditing(false) }}>{t('取消', 'Cancel')}</button>
        <button type="submit" form={DATA_DIRECTORY_FORM_ID} className="dshDesktopSettingsButton" data-next-data-directory-apply="" disabled={unavailable || draft.trim().length === 0}>{t('应用并重启', 'Apply and restart')}</button>
      </span>}
    </div>}
    {readOnly && state.recovery?.profileDirectory && <div className="dshDesktopSettingsUpdateRow" data-next-profile-directory="">
      <span className="dshDesktopSettingsToggleCopy">
        <span className="dshDesktopSettingsToggleLabel">{t('当前 Profile 目录', 'Active Profile directory')}</span>
        <code className="dshDesktopSettingsDataPath">{state.recovery.profileDirectory}</code>
      </span>
    </div>}
  </>
}

/** One choice for what the Desktop log records; each level's description says what it adds. */
export function NextDiagnosticLevel({ state, language, save }: { state: DesktopState; language: string; save(developer: boolean): void }) {
  const t = (cn: string, en: string): string => language.startsWith('zh') ? cn : en
  const developer = state.preferences.developerLogging
  const title = t('诊断级别', 'Diagnostic level')
  return <div className="dshDesktopSettingsUpdateRow" data-next-diagnostic-level="">
    <span className="dshDesktopSettingsToggleCopy">
      <span className="dshDesktopSettingsToggleLabel">{title}</span>
      <p className="dshDesktopSettingsToggleDescription">{developer
        ? t('在标准级别之外，另记录插件加载与服务注册、事件分发计数、接口请求、模型首包耗时与重试、工具执行的每个环节、子代理与工作流、子进程、渲染长帧和客户端的全部日志，用于排查性能和插件问题。会多占用一些 CPU 和磁盘，排查完请切回标准。会话事件带序号，可与 Session Log 对照。',
          'Beyond the standard level, also records plugin loading and service registration, event dispatch counts, API requests, time to the model\'s first chunk and its retries, each step of tool execution, subagents and workflows, child processes, long renderer frames and every client log, for investigating performance and plugin problems. Uses some extra CPU and disk; switch back to Standard when you are done. Session events carry sequence numbers to match them with the Session Log.')
        : t('记录启动耗时、各类故障、插件和 MCP 服务的错误、插件命令失败时的输出、插件服务卡顿和窗口无响应。开销很小，适合日常使用。',
          'Records startup timing, failures, plugin and MCP server errors, the output of failed plugin commands, plugin service stalls and unresponsive windows. Costs very little and suits everyday use.')}
      {' '}{t('两种级别都不记录聊天正文、提示词或工具的输入输出。日志保留七天，最多占用 200 MiB。',
        'Neither level records chat content, prompts or tool inputs and outputs. Logs are kept for seven days, up to 200 MiB.')}</p>
    </span>
    <DesktopSettingsSelect
      ariaLabel={title}
      value={developer ? 'developer' : 'standard'}
      disabled={state.safeMode}
      options={[{ value: 'standard', label: t('标准', 'Standard') }, { value: 'developer', label: t('开发者', 'Developer') }]}
      onChange={choice => { save(choice === 'developer') }}
    />
  </div>
}

/**
 * How long the Host may take to start before recovery opens (#1569). A limit saved outside the presets,
 * such as one edited by hand, stays listed. Safe Mode applies its own fixed limit.
 */
export function NextStartupLimit({ state, language, displayless = false, save }: { state: DesktopState; language: string; displayless?: boolean; save(value: HostStartupTimeout): void }) {
  const zh = language.startsWith('zh')
  const t = (cn: string, en: string): string => zh ? cn : en
  const value = state.preferences.hostStartupTimeout ?? DEFAULT_HOST_STARTUP_TIMEOUT
  const choices = typeof value === 'number' && !HOST_STARTUP_TIMEOUT_PRESETS.includes(value)
    ? [...HOST_STARTUP_TIMEOUT_PRESETS.filter(preset => preset !== 'none' && preset < value), value, ...HOST_STARTUP_TIMEOUT_PRESETS.filter(preset => preset === 'none' || preset > value)]
    : HOST_STARTUP_TIMEOUT_PRESETS
  return <div className="dshDesktopSettingsUpdateRow" data-next-startup-limit="">
    <span className="dshDesktopSettingsToggleCopy">
      <span className="dshDesktopSettingsToggleLabel">{hostStartupLimitTitle(zh)}</span>
      <p className="dshDesktopSettingsToggleDescription">{state.safeMode ? t('安全模式固定使用 60 秒。', 'Safe Mode always allows 60 seconds.')
        : displayless
          ? t('插件服务需在此时间内就绪，否则无头启动会超时退出。插件较多或机器较慢时可以延长。下次启动插件服务时生效。',
            'The plugin service must be ready within this time, or headless startup exits on timeout. Allow longer when many plugins are installed or the host is slow. Applies the next time the plugin service starts.')
          : t('插件服务需在此时间内就绪，否则打开恢复助手。插件较多或电脑较慢时可以延长。下次启动插件服务时生效。',
            'The plugin service must be ready within this time, or the recovery assistant opens. Allow longer when many plugins are installed or the computer is slow. Applies the next time the plugin service starts.')}</p>
    </span>
    <DesktopSettingsSelect
      ariaLabel={hostStartupLimitTitle(zh)}
      value={String(value)}
      disabled={state.safeMode}
      options={choices.map(choice => ({ value: String(choice), label: hostStartupTimeoutLabel(choice, zh) }))}
      onChange={choice => { save(choice === 'none' ? 'none' : Number(choice)) }}
    />
  </div>
}

/**
 * The command and preference runner of one tab's Next-only groups. A failure shows above those groups, and a running
 * command disables only that tab's buttons.
 */
function useDesktopOptions(adapter: NextSettingsAdapter, state: DesktopState, language: string) {
  const t = (cn: string, en: string): string => language.startsWith('zh') ? cn : en
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const runAsync = async <T,>(operation: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true); setFailure('')
    try { return await operation() } catch (error) { setFailure(error instanceof Error ? error.message : String(error)); return undefined } finally { setBusy(false) }
  }
  const run = (operation: () => Promise<void>): Promise<void> => runAsync(operation).then(() => {})
  const command = (value: DesktopCommand): void => { void run(() => adapter.command(value)) }
  const savePreference = async (patch: Parameters<NextSettingsAdapter['savePreferences']>[0]): Promise<void> => {
    setFailure('')
    try { await adapter.savePreferences(patch) } catch (error) { setFailure(error instanceof Error ? error.message : String(error)) }
  }
  const action = (type: DesktopCommand['type'], cn: string, en: string) => <button key={type} type="button" className="dshDesktopSettingsButton dshDesktopSettingsButtonSecondary" disabled={busy || state.busy} onClick={() => { command({ type } as DesktopCommand) }}>{t(cn, en)}</button>
  const failureLine = failure && <p role="alert" className="dshDesktopSettingsError">{failure}</p>
  return { t, busy, runAsync, command, savePreference, action, failureLine }
}

/** General: background operation, system permissions, the setup wizard and app updates. */
function NextGeneralOptions({ adapter, state, language }: { adapter: NextSettingsAdapter; state: DesktopState; language: string }) {
  const { t, busy, command, savePreference, failureLine } = useDesktopOptions(adapter, state, language)
  return <>
    {failureLine}
    <DesktopSettingsGroup heading={t('后台运行', 'Background operation')}>
      <DesktopSettingsToggleRow
        label={t('关闭窗口后保持后台运行', 'Keep running after closing the window')}
        description={state.trayAvailable ? t('可从托盘重新打开窗口。', 'Reopen the window from the tray.') : t('系统托盘不可用，关闭主窗口将退出应用。', 'The tray is unavailable; closing the main window quits the application.')}
        checked={state.preferences.closeToTray}
        disabled={state.safeMode}
        onChange={closeToTray => { void savePreference({ closeToTray }) }}
      />
    </DesktopSettingsGroup>
    {adapter.bridge.permissions && <DesktopPermissionsSection service={adapter.bridge.permissions} language={language} />}
    <DesktopSettingsGroup aria-label={t('设置向导', 'Setup wizard')} data-next-setup-wizard="">
      <div className="dshDesktopSettingsUpdateRow">
        <div className="dshDesktopSettingsUpdateSummary">
          <h3>{t('设置向导', 'Setup wizard')}</h3>
        </div>
        <Button variant="outline" size="sm" className="dshDesktopSettingsButton" disabled={busy || state.busy || state.safeMode} onClick={() => { command({ type: 'restart-onboarding' }) }}>{t('重新打开', 'Reopen')}</Button>
      </div>
    </DesktopSettingsGroup>
    <NextUpdateSettings state={state} language={language} run={command} />
    <DesktopSettingsGroup heading={t('用户体验改进计划', 'User Experience Improvement Program')} data-next-experience-program="">
      <DesktopSettingsToggleRow
        label={t('加入用户体验改进计划', 'Join User Experience Improvement Program')}
        description={state.experienceProgramLocked
          ? t('当前启动环境已通过 DSH_EXPERIENCE_PROGRAM_DISABLED 强制关闭用户体验改进计划。', 'Disabled by DSH_EXPERIENCE_PROGRAM_DISABLED in the current environment.')
          : t('开启后，将接收云端新功能灰测与体验引导，并仅发送匿名的功能触达与使用统计，帮助我们持续改进 DSH Desktop。不会收集对话内容、代码、本地路径或 API Key。更改后立即生效。',
            'Receive cloud-managed feature previews and send anonymous feature interaction metrics to help improve DSH Desktop. Conversations, code, local paths, and API keys are never collected. Changes apply immediately.')}
        checked={!state.safeMode && !state.experienceProgramLocked && state.preferences.experienceProgram !== false}
        disabled={state.safeMode || state.experienceProgramLocked === true}
        onChange={experienceProgram => { void savePreference({ experienceProgram }) }}
      />
    </DesktopSettingsGroup>
  </>
}

/** Profiles & data: the data directory beside the Profile list, and the folders to open. */
function NextDataOptions({ adapter, state, language }: { adapter: NextSettingsAdapter; state: DesktopState; language: string }) {
  const { t, busy, runAsync, command, action, failureLine } = useDesktopOptions(adapter, state, language)
  return <>
    {failureLine}
    <DesktopSettingsGroup aria-label={t('数据目录', 'Data directory')}>
      <NextDataDirectory
        state={state}
        language={language}
        unavailable={busy || state.busy || state.safeMode}
        run={command}
        onApply={async path => (await runAsync(async () => { await adapter.command({ type: 'change-data-directory', path }); return true })) === true}
        onBrowse={() => runAsync(() => adapter.pickDataDirectory())}
        footerActions={<>{action('open-home', '打开数据目录', 'Open data directory')}{action('open-profile', '打开 Profile 目录', 'Open Profile directory')}</>}
      />
    </DesktopSettingsGroup>
  </>
}

/** Diagnostics: logging and developer tools, then the Host startup limit and the recovery assistant. */
function NextDiagnosticsOptions({ adapter, state, language }: { adapter: NextSettingsAdapter; state: DesktopState; language: string }) {
  const { t, command, savePreference, action, failureLine } = useDesktopOptions(adapter, state, language)
  return <>
    {failureLine}
    <DesktopSettingsGroup heading={t('诊断', 'Diagnostics')}>
      <NextDiagnosticLevel state={state} language={language}
        save={developerLogging => { void savePreference({ developerLogging, logLevel: developerLogging ? 'debug' : 'info' }) }} />
      <div className="dshDesktopSettingsToolActions">
        {action('open-logs', '打开日志目录', 'Open log directory')}{action('devtools', '开发者工具', 'Developer Tools')}
      </div>
    </DesktopSettingsGroup>
    <DesktopSettingsGroup heading={t('恢复', 'Recovery')}>
      <NextStartupLimit state={state} language={language} save={hostStartupTimeout => { void savePreference({ hostStartupTimeout }) }} />
      <div className="dshDesktopSettingsUpdateRow">
        <span className="dshDesktopSettingsChoiceCopy">
          <span className="dshDesktopSettingsChoiceTitle">{t('恢复助手', 'Recovery assistant')}</span>
        </span>
        <button type="button" className="dshDesktopSettingsButton" onClick={() => { command({ type: 'controls', page: 'recovery' }) }}>{t('打开恢复助手', 'Open recovery assistant')}</button>
      </div>
    </DesktopSettingsGroup>
  </>
}

import { DesktopSettingsGroup } from './desktop-settings/group.tsx'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { DesktopCommand, DesktopState } from '../desktop-contract.ts'
import { manualUpdate, manualUpdateHint, releaseNotesUrl, updateAction, updateLabel } from '../update-state.ts'

export function NextUpdateSettings({ state, language, browserOnly = false, displayless = false, run }: {
  state: DesktopState
  language: string
  browserOnly?: boolean
  displayless?: boolean
  run(command: DesktopCommand): void
}) {
  const update = state.updates
  if (!update) return null
  const t = (zh: string, en: string) => language.startsWith('zh') ? zh : en
  // Linux and portable Windows copies have no in-app installer; their download action opens the release page instead.
  const manual = manualUpdate(update, state.platform)
  const action = updateAction(update)
  return <DesktopSettingsGroup data-next-updates heading={t('应用更新', 'App updates')}>
    <p className="dshDesktopSettingsHint">
      DSH Desktop Beta · {state.version}
      {displayless && <> <span className="dshDesktopSettingsBadge">{t('无头模式', 'Headless')}</span></>}
    </p>
    <p role={update.phase === 'error' ? 'alert' : 'status'}>{updateLabel(update, language)}</p>
    {!browserOnly && update.phase === 'ready' && <p className="dshDesktopSettingsHint">{t('安装时会重启应用并中断正在运行的任务，Profile 和会话会保留。', 'Installation restarts the app and interrupts running tasks. Profiles and sessions are retained.')}</p>}
    {!browserOnly && update.phase === 'downloading' && <progress style={{ width: '100%' }} aria-label={t('更新下载进度', 'Update download progress')} max={update.total ?? 1} value={update.total ? update.received ?? 0 : undefined} />}
    {browserOnly
      ? <p className="dshDesktopSettingsHint">{manual
        ? manualUpdateHint(language, update.portable)
        : t('在浏览器中仅支持检查更新与查看发布页，请前往发布页下载更新或在桌面端内安装。', 'Browser sessions can check for updates and open the release page. Download updates from the release page or install from the Desktop app.')}</p>
      : manual
        ? <p className="dshDesktopSettingsHint">{manualUpdateHint(language, update.portable)}</p>
        : !update.installable && <p className="dshDesktopSettingsHint">{t('应用内安装更新需要使用 macOS 或 Windows 安装版。', 'Install a packaged macOS or Windows build to use in-app updates.')}</p>}
    <div className="dshDesktopSettingsDialogActions">
      <a className="dshDesktopSettingsButton" href={releaseNotesUrl(update.version ?? state.version)} target="_blank" rel="noopener noreferrer">{t('更新公告', 'Release notes')}</a>
      {browserOnly
        ? <>
          {update.phase === 'available' && update.version && (
            <a className="dshDesktopSettingsButton" href={releaseNotesUrl(update.version)} target="_blank" rel="noopener noreferrer">{t('前往下载', 'Open download page')}</a>
          )}
          <Button variant="outline" size="sm" className="dshDesktopSettingsButton" disabled={state.busy || update.phase === 'checking'} onClick={() => { run({ type: 'check-updates' }) }}>
            {t('检查更新', 'Check for updates')}
          </Button>
        </>
        : <Button variant="outline" size="sm" className="dshDesktopSettingsButton" disabled={state.busy || !action || action !== 'check-updates' && !update.installable && !manual} onClick={() => { if (action) run({ type: action }) }}>
          {action === 'install-update' ? t('安装并重启', 'Install and restart') : action === 'download-update' ? manual ? t('前往下载', 'Open download page') : t('下载更新', 'Download update') : t('检查更新', 'Check for updates')}
        </Button>}
    </div>
  </DesktopSettingsGroup>
}

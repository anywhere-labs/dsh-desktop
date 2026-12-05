/** Browser-side Service settings section reusing DesktopSettingsSection and its shared controls. */
import { useEffect, useState } from 'react'
import type { DesktopState } from '../desktop-contract.ts'
import { DesktopSettingsGroup } from './desktop-settings/group.tsx'
import { DesktopSettingsSection } from './DesktopSettingsSection.tsx'
import { useDesktopState } from './desktop-state.ts'
import {
  desktopTranslate,
  NextDataDirectory,
  NextDiagnosticLevel,
  NextPluginSettingsNotice,
  NextStartupLimit,
} from './settings.tsx'
import { type ServiceSettingsAdapter, triggerBrowserDownload } from './service-settings-client.ts'
import { NextUpdateSettings } from './updates.tsx'

type ServiceRestartAction = 'restart' | 'restart-app'

function serviceTranslate(language: string, displayless: boolean): (key: string) => string {
  const base = desktopTranslate(language)
  const zh = language.startsWith('zh')
  return key => {
    if (key === 'title') return zh ? '服务设置' : 'Service settings'
    if (key === 'intro') {
      if (displayless) {
        return zh
          ? '当前实例运行在无头服务模式。在此管理 Profile、网络访问、服务重启、诊断日志与更新状态。'
          : 'This instance is running in headless service mode. Manage Profiles, network access, service restarts, diagnostics, and updates here.'
      }
      return zh
        ? '当前正在浏览器中管理此 DSH Desktop Beta 实例。窗口外观、托盘和系统权限等桌面功能请在桌面客户端中调整。'
        : 'You are managing this DSH Desktop Beta instance from a browser. Window appearance, tray, and OS permissions are available in the Desktop app.'
    }
    if (key === 'tabs') return zh ? '服务设置分类' : 'Service settings categories'
    if (key === 'tabDiagnostics') return zh ? '诊断与服务' : 'Diagnostics & service'
    if (key === 'restarting') return zh ? '正在重启插件服务，连接恢复后请刷新页面…' : 'Restarting the plugin service. Refresh this page once the connection returns…'
    if (key === 'restartRequired') return zh ? '已提交重启请求。若页面未自动恢复，请稍后刷新页面。' : 'Restart requested. Refresh this page shortly if it does not reconnect automatically.'
    return base(key)
  }
}

export function NextServiceSettings({ adapter, language, onOpenPlugins }: {
  adapter: ServiceSettingsAdapter
  language: string
  onOpenPlugins(): void
}) {
  const state = useDesktopState(adapter)
  const snapshot = adapter.getServiceSnapshot()
  const displayless = snapshot?.displayless === true
  const canExportCa = snapshot?.canExportCa === true
  const zh = language.startsWith('zh')
  const t = serviceTranslate(language, displayless)
  const browserAccessLockedReason = displayless
    ? (zh ? '无头模式下浏览器访问保持开启，无法在浏览器中关闭。' : 'Browser access stays enabled in headless mode and cannot be disabled from the browser.')
    : (zh ? '为避免断开当前浏览器会话，无法在浏览器中关闭此开关；如需关闭请在桌面客户端中操作。' : 'This switch cannot be disabled from the browser to avoid disconnecting your current session. Disable it from the Desktop app.')

  return <div data-next-service-settings=""><DesktopSettingsSection
    t={t}
    api={adapter.api}
    initialView={adapter.getViewSnapshot()}
    version={state?.version ?? ''}
    platform={state?.platform === 'darwin' || state?.platform === 'win32' ? state.platform : 'linux'}
    initialMode="compatibility"
    setMode={async () => { throw new Error('Window modes are unavailable in the browser') }}
    desktopSettings={adapter.desktopSettings}
    notificationSettings={adapter.notificationSettings}
    capabilities={{
      tabs: ['profiles', 'access', 'diagnostics'],
      logging: false,
      windowModes: false,
      pluginSelectors: false,
      updates: false,
      materialRequiresRestart: false,
      nativeLanConfirmation: false,
      browserAccessLocked: true,
      browserAccessLockedReason,
      confirmProfileSwitch: true,
      jobNotifications: false,
    }}
    browserActions={state && canExportCa && state.lan?.state === 'ready' && (
      <div className="dshDesktopSettingsDialogActions">
        <a
          className="dshDesktopSettingsButton dshDesktopSettingsButtonSecondary"
          href={adapter.caDownloadUrl()}
          download="dsh-desktop-ca.crt"
        >
          {zh ? '导出 CA 证书' : 'Export CA certificate'}
        </a>
      </div>
    )}
    tabSections={{
      profiles: state && <DesktopSettingsGroup heading={zh ? '数据目录' : 'Data directory'}>
        <NextDataDirectory state={state} language={language} readOnly />
      </DesktopSettingsGroup>,
      access: <NextPluginSettingsNotice language={language} onOpenPlugins={onOpenPlugins} />,
      diagnostics: state && <ServiceDiagnosticsOptions adapter={adapter} state={state} language={language} displayless={displayless} />,
    }}
  /></div>
}

function ServiceDiagnosticsOptions({ adapter, state, language, displayless }: {
  adapter: ServiceSettingsAdapter
  state: DesktopState
  language: string
  displayless: boolean
}) {
  const t = (cn: string, en: string): string => language.startsWith('zh') ? cn : en
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [status, setStatus] = useState('')
  const [confirmRestart, setConfirmRestart] = useState<ServiceRestartAction>()

  useEffect(() => {
    if (!confirmRestart) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setConfirmRestart(undefined)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [confirmRestart])

  const run = async (operation: () => Promise<void>): Promise<void> => {
    setBusy(true); setFailure(''); setStatus('')
    try {
      await operation()
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const executeRestart = async (action: ServiceRestartAction): Promise<void> => {
    setConfirmRestart(undefined)
    await run(async () => {
      await adapter.command({ type: action }, false)
      setStatus(action === 'restart'
        ? t('正在重启插件服务，连接恢复后请刷新页面。', 'Restarting the plugin service. Refresh this page once the connection returns.')
        : t('正在重启应用，连接恢复后请刷新页面。', 'Restarting the application. Refresh this page once the connection returns.'))
    })
  }

  const downloadDiagnostics = async (): Promise<void> => {
    await run(async () => {
      const { blob, filename } = await adapter.downloadDiagnostics()
      triggerBrowserDownload(blob, filename)
    })
  }

  return <>
    {failure && <p role="alert" className="dshDesktopSettingsError">{failure}</p>}
    {status && <p role="status" className="dshDesktopSettingsSuccess">{status}</p>}

    <DesktopSettingsGroup heading={t('服务控制', 'Service control')} data-next-service-control="">
      <div className="dshDesktopSettingsUpdateRow">
        <span className="dshDesktopSettingsToggleCopy">
          <span className="dshDesktopSettingsToggleLabel">{t('页面与服务重启', 'Page and service restart')}</span>
          <p className="dshDesktopSettingsToggleDescription">
            {t('刷新当前浏览器界面，或重启后台插件服务 / 整个服务进程。重启期间连接会短暂中断。', 'Reload the browser UI, or restart the background plugin service or entire service process. Your connection will briefly disconnect during restarts.')}
          </p>
        </span>
      </div>
      <div className="dshDesktopSettingsToolActions">
        <button
          type="button"
          className="dshDesktopSettingsButton dshDesktopSettingsButtonSecondary"
          disabled={busy}
          onClick={() => { if (typeof window !== 'undefined') window.location.reload() }}
        >
          {t('刷新页面', 'Reload page')}
        </button>
        <button
          type="button"
          className="dshDesktopSettingsButton dshDesktopSettingsButtonSecondary"
          disabled={busy || state.busy}
          onClick={() => { setConfirmRestart('restart') }}
        >
          {t('重启插件服务', 'Restart plugin service')}
        </button>
        <button
          type="button"
          className="dshDesktopSettingsButton dshDesktopSettingsButtonSecondary"
          disabled={busy || state.busy}
          onClick={() => { setConfirmRestart('restart-app') }}
        >
          {t('重启应用', 'Restart application')}
        </button>
      </div>
    </DesktopSettingsGroup>

    <DesktopSettingsGroup heading={t('诊断', 'Diagnostics')}>
      <NextDiagnosticLevel
        state={state}
        language={language}
        save={developerLogging => { void run(() => adapter.savePreferences({ developerLogging, logLevel: developerLogging ? 'debug' : 'info' })) }}
      />
      <NextStartupLimit
        state={state}
        language={language}
        displayless={displayless}
        save={hostStartupTimeout => { void run(() => adapter.savePreferences({ hostStartupTimeout })) }}
      />
      <div className="dshDesktopSettingsUpdateRow" data-next-service-diagnostics-export="">
        <span className="dshDesktopSettingsToggleCopy">
          <span className="dshDesktopSettingsToggleLabel">{t('导出诊断信息', 'Export diagnostics')}</span>
          <p className="dshDesktopSettingsToggleDescription">
            {t('生成不包含聊天正文或密钥的诊断 JSON 文件并通过浏览器下载。', 'Generate a diagnostics JSON file without chat contents or secrets and download it in your browser.')}
          </p>
        </span>
        <button
          type="button"
          className="dshDesktopSettingsButton dshDesktopSettingsButtonSecondary"
          disabled={busy || state.busy}
          onClick={() => { void downloadDiagnostics() }}
        >
          {t('下载诊断信息', 'Download diagnostics')}
        </button>
      </div>
    </DesktopSettingsGroup>

    <NextUpdateSettings
      state={state}
      language={language}
      browserOnly
      displayless={displayless}
      run={command => { if (command.type === 'check-updates') void run(async () => { await adapter.command({ type: 'check-updates' }, true) }) }}
    />

    {confirmRestart && (
      <div className="dshDesktopSettingsDialogBackdrop" role="presentation">
        <div className="dshDesktopSettingsDialog" role="alertdialog" aria-modal="true" aria-labelledby="dsh-service-restart-title" aria-describedby="dsh-service-restart-body">
          <h3 id="dsh-service-restart-title">
            {confirmRestart === 'restart'
              ? t('重启插件服务？', 'Restart plugin service?')
              : t('重启整个应用？', 'Restart the application?')}
          </h3>
          <p id="dsh-service-restart-body">
            {confirmRestart === 'restart'
              ? t('重启插件服务会中断正在运行的会话任务，并短暂断开浏览器连接。', 'Restarting the plugin service interrupts active tasks and briefly disconnects your browser.')
              : t('重启整个应用会停止当前服务进程并重新拉起，进行中的任务将中断，浏览器需在服务恢复后刷新。', 'Restarting the application stops and relaunches the service process. Active tasks will be interrupted and your browser will need to refresh once it returns.')}
          </p>
          <div className="dshDesktopSettingsDialogActions">
            <button
              type="button"
              className="dshDesktopSettingsButton dshDesktopSettingsButtonSecondary"
              onClick={() => { setConfirmRestart(undefined) }}
            >
              {t('取消', 'Cancel')}
            </button>
            <button
              type="button"
              className="dshDesktopSettingsButton dshDesktopSettingsButtonDanger"
              onClick={() => { void executeRestart(confirmRestart) }}
            >
              {confirmRestart === 'restart'
                ? t('重启插件服务', 'Restart plugin service')
                : t('重启应用', 'Restart application')}
            </button>
          </div>
        </div>
      </div>
    )}
  </>
}

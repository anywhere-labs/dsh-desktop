/** The Diagnostics tab of the Desktop settings page. */

import { DesktopSettingsGroup } from './group.tsx'
import type { DesktopSettingsModel } from './use-desktop-settings-section.ts'
import { DesktopSettingsSelect, DesktopSettingsToggleRow } from './controls.tsx'

/** The Diagnostics tab: developer logging and the log level. */
export function DesktopSettingsDiagnosticsTab({ model }: { model: DesktopSettingsModel }) {
  const { t, desktopSettings, capabilities, tabSections, desktop, runPreference, settingsWritable } = model
  return (
    <>
      {capabilities?.logging !== false && <DesktopSettingsGroup aria-labelledby="dsh-desktop-logging-title" heading={t('loggingTitle')}>
        <DesktopSettingsToggleRow
          label={t('developerLogging')}
          description={t('developerLoggingBody')}
          checked={desktop.value?.developerLogging === true}
          disabled={!settingsWritable}
          onChange={checked => { void runPreference(async () => { await desktopSettings.set('developerLogging', checked) }) }}
        />
        <div className="dshDesktopSettingsToggleRow">
          <span className="dshDesktopSettingsToggleLabel">{t('logLevel')}</span>
          <DesktopSettingsSelect
            value={desktop.value?.logLevel ?? 'info'}
            ariaLabel={t('logLevel')}
            disabled={!settingsWritable}
            options={[
              { value: 'debug', label: 'Debug' },
              { value: 'info', label: 'Info' },
              { value: 'warn', label: 'Warn' },
              { value: 'error', label: 'Error' },
            ]}
            onChange={(value) => { void runPreference(async () => { await desktopSettings.set('logLevel', value) }) }}
          />
        </div>
      </DesktopSettingsGroup>}

      {tabSections?.diagnostics}
    </>
  )
}

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { DESKTOP_INSTALLER_QUIT_FLAG } from '../src/desktop-installer-quit.ts'

describe('Windows NSIS running-app handoff', () => {
  it('checks for the exact app before requesting orderly shutdown', () => {
    const script = readFileSync(join(process.cwd(), 'build', 'installer.nsh'), 'utf8')
    const firstDetection = script.indexOf('!insertmacro FIND_PROCESS')
    const request = script.indexOf(DESKTOP_INSTALLER_QUIT_FLAG)
    const wait = script.indexOf('dsh_installer_wait_for_exit:')
    const fallback = script.indexOf('dsh_installer_scoped_fallback:')

    expect(script).toContain('!macro customCheckAppRunning')
    expect(script).toContain('Var pid')
    expect(script).toContain('ExecWait')
    expect(script).toContain('$INSTDIR\\${APP_EXECUTABLE_FILENAME}')
    expect(script).toContain('!insertmacro IS_POWERSHELL_AVAILABLE')
    expect(firstDetection).toBeGreaterThanOrEqual(0)
    expect(request).toBeGreaterThan(firstDetection)
    expect(wait).toBeGreaterThan(request)
    expect(fallback).toBeGreaterThan(wait)
  })

  it('waits for graceful disposal before using the scoped builder fallback', () => {
    const script = readFileSync(join(process.cwd(), 'build', 'installer.nsh'), 'utf8')

    expect(script).toContain('$R1 < 120')
    expect(script).toContain('Sleep 500')
    expect(script).toContain('!insertmacro KILL_PROCESS "${APP_EXECUTABLE_FILENAME}" 0')
    expect(script).toContain('!insertmacro KILL_PROCESS "${APP_EXECUTABLE_FILENAME}" 1')
    expect(script).not.toContain('taskkill')
    expect(script).not.toContain('nsProcess::KillProcess')
    expect(script).not.toContain('getProcessInfo.nsh')
  })

  it('stops processes still running from the installation before replacing it', () => {
    const script = readFileSync(join(process.cwd(), 'build', 'installer.nsh'), 'utf8')
    const stopped = script.indexOf('dsh_installer_app_stopped:')
    const call = script.indexOf('Call dshStopLeftoverInstallationProcesses')

    // Detached helpers outlive the orderly quit handoff and keep the installation folder open,
    // which makes the directory transaction fail to rename it with Win32 error 5.
    expect(script).toContain('Function dshStopLeftoverInstallationProcesses')
    expect(stopped).toBeGreaterThanOrEqual(0)
    expect(call).toBeGreaterThan(stopped)
    expect(script).toContain('!ifdef DSH_SEVENZIP_PATH')
    // Match by image path so helpers of another installation or unrelated programs are left alone.
    expect(script).toContain('SetEnvironmentVariableW(w "DSH_INSTALL_DIR", w "$INSTDIR")')
    expect(script).toContain("$$_.Path.StartsWith($$p,'OrdinalIgnoreCase')")
    expect(script).toContain('Stop-Process -Id $$id -Force -ErrorAction Stop')
    expect(script).toContain('WaitForExit(3000)')
    expect(script).toContain('!macro customInstallerBeforePromote')
    expect(script).toContain('!macro customInstallerDirectoryRetry')
    expect(script).toContain('Function dshLogLockingProcesses')
    // PowerShell is the only matcher; without it the cleanup is skipped rather than killed by name.
    expect(script).toContain('PowerShell is unavailable; leftover processes under $INSTDIR were not stopped')
    // The builder declares its probe Vars only where customCheckAppRunning expands, far below the
    // header that compiles the cleanup function; the call site copies the result into header Vars.
    // Not gated on the builder's PowerShell probe: the stock Restricted execution policy still
    // runs an inline -Command, while the probe classifies that policy as unavailable.
    expect(script).toContain('$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(script).toContain('IfFileExists "$0" 0 dsh_stop_helpers_no_powershell')
    expect(script).not.toContain('$dshStopHelpersPowerShell')
    expect(script).not.toContain('taskkill')
  })

  it('skips wizard pages during --updated and auto-relaunches when --force-run completes visibly', () => {
    const script = readFileSync(join(process.cwd(), 'build', 'installer.nsh'), 'utf8')

    expect(script).toContain('!macro customInit')
    expect(script).toContain('SetSilent normal')
    expect(script).toContain('ShowWindow $HWNDPARENT ${SW_SHOW}')
    expect(script).toContain('BringToFront')
    expect(script).toContain('!macro customInstallMode')
    expect(script).toContain('StrCpy $isForceMachineInstall "1"')
    expect(script).toContain('StrCpy $isForceCurrentInstall "1"')
    expect(script).toContain('!macro customInstall')
    expect(script).toContain('${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"')
    expect(script).toContain('!insertmacro quitSuccess')
  })
})

describe('Windows assisted installer messages', () => {
  it('sets a clearer message for the slow install stage', () => {
    const messages = parse(readFileSync(join(process.cwd(), 'build', 'assistedMessages.yml'), 'utf8')) as {
      installing?: Record<string, string>
    }

    expect(messages.installing?.zh_CN).toBe('DSH Desktop 正在安装，可能需要几分钟；请保持此窗口打开。')
    expect(messages.installing?.en).toContain('This may take several minutes')
  })
})

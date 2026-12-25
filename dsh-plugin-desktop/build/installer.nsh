; Check the exact app process before launching the quit handoff. This preserves
; the #469 fix: unrelated helpers under $INSTDIR must never block an upgrade.
Var pid

; Next and Beta install through the directory transaction in installer-directories.nsh,
; which scripts/windows-directory-installer.ts enables by defining DSH_SEVENZIP_PATH.
; Frozen Stable never defines it and keeps electron-builder's in-place installation.
!define /ifndef DSH_INSTALLER_SCRIPTS_DIR "${__FILEDIR__}"
!define DSH_DOWNLOAD_URL "https://dshdesktop.cn"
; The transaction keeps its failure evidence beside the Setup log.
!define DSH_INSTALLER_LOG_DIR "$dshInstallLogDir"

; Quit after staging removes the transaction directories first. Visible installers
; also clean up from .onGUIEnd; silent ones end without it.
!macro dshQuit
  !ifndef BUILD_UNINSTALLER
    !ifdef DSH_SEVENZIP_PATH
      Call dshCleanupDirectories
    !endif
  !endif
  Quit
!macroend

!macro customCheckAppRunning
  ${if} ${isUpdated}
  ${andIfNot} ${Silent}
    ; Ensure the installer progress window is visible and focused even when an
    ; older updater (<= 2.0.18-next) spawned the installer with windowsHide: true.
    ShowWindow $HWNDPARENT ${SW_SHOW}
    BringToFront
  ${endIf}
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
  ${if} $R0 != 0
    Goto dsh_installer_app_stopped
  ${endIf}

  IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 dsh_installer_scoped_fallback
    ; Newer versions receive this through Electron's single-instance channel.
    ; 2.0.2 ignores it, so the scoped builder fallback remains necessary for
    ; the first upgrade to a version that supports orderly shutdown.
    ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --dsh-installer-quit'
    StrCpy $R1 0

  dsh_installer_wait_for_exit:
    !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
    ${if} $R0 != 0
      Goto dsh_installer_app_stopped
    ${endIf}
    IntOp $R1 $R1 + 1
    ; Slow disks, antivirus hooks, and a large physical runtime can keep the
    ; process alive after Cordis disposal begins. Give the orderly handoff a
    ; full 60 seconds before escalating to the scoped forced-close path.
    ${if} $R1 < 120
      Sleep 500
      Goto dsh_installer_wait_for_exit
    ${endIf}

  dsh_installer_scoped_fallback:
    ; The patched builder macros match DSH Desktop.exe, not every executable
    ; below $INSTDIR. They handle pre-handoff releases and stubborn processes.
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK dsh_installer_stop_app
    !insertmacro dshQuit

  dsh_installer_stop_app:
    DetailPrint "$(appClosing)"
    ; KILL_PROCESS's tasklist fallback excludes $pid. The installer never has
    ; the application executable name, so zero is a safe sentinel here.
    StrCpy $pid 0
    !insertmacro KILL_PROCESS "${APP_EXECUTABLE_FILENAME}" 0
    Sleep 500
    StrCpy $R1 0

  dsh_installer_wait_for_fallback:
    !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
    ${if} $R0 != 0
      Goto dsh_installer_app_stopped
    ${endIf}
    IntOp $R1 $R1 + 1
    ${if} $R1 > 1
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY dsh_installer_wait_for_fallback
      !insertmacro dshQuit
    ${endIf}
    Sleep 1000
    !insertmacro KILL_PROCESS "${APP_EXECUTABLE_FILENAME}" 1
    Sleep 500
    Goto dsh_installer_wait_for_fallback

  dsh_installer_app_stopped:
  ; The orderly quit handoff closes only ${APP_EXECUTABLE_FILENAME}. Detached
  ; helpers (the Computer Use driver, the AA bridge router) keep running from
  ; $INSTDIR, hold the folder open, and make the directory transaction fail to
  ; rename the installation with Win32 error 5. Stop them before staging.
  !ifdef DSH_SEVENZIP_PATH
    !ifndef BUILD_UNINSTALLER
      Call dshStopLeftoverInstallationProcesses
      StrCpy $dshLeftoversStopped "1"
    !endif
  !endif
!macroend

; .onInit inserts this first. An in-app update starts Setup in the application's
; working directory, normally the installation itself, and Windows refuses to
; rename a directory any process works in. An elevating Setup waits there for its
; elevated copy, which then cannot replace the installation, so leave it first, as
; electron-builder's uninstaller does before removing it.
!macro preInit
  !ifndef BUILD_UNINSTALLER
    !ifdef DSH_SEVENZIP_PATH
      SetOutPath $TEMP
      !insertmacro dshRequireMediumIntegrity
    !endif
  !endif
!macroend

; Override /S when an older updater (<= 2.0.18-next) launches an in-app update
; with ['/S', '--updated', '--force-run'], so the new installer still displays
; the visible extraction progress window.
!macro customInit
  !ifndef BUILD_UNINSTALLER
    ${if} ${isUpdated}
    ${andIf} ${isForceRun}
      SetSilent normal
    ${endIf}
    !ifdef DSH_SEVENZIP_PATH
      !insertmacro dshBeginInstallLog
    !endif
  !endif
!macroend

; Skip the install-mode wizard page during in-app updates while preserving
; the existing per-machine or per-user installation scope, so the installer
; opens directly to the visible extraction progress window.
!macro customInstallMode
  !ifndef BUILD_UNINSTALLER
    ${if} ${isUpdated}
      ${if} $hasPerMachineInstallation == "1"
      ${andIf} $hasPerUserInstallation == "0"
        StrCpy $isForceMachineInstall "1"
      ${else}
        StrCpy $isForceCurrentInstall "1"
      ${endIf}
    ${endIf}
  !endif
!macroend

; Remove the replaced version before launch. When launched visibly by an in-app
; update (--updated --force-run), relaunch the updated application and close the
; installer as soon as installation finishes without stopping on the Finish page.
!macro customInstall
  !ifmacrodef dshFinishDirectories
    !insertmacro InstallerPublishStage 4
    !insertmacro dshFinishDirectories
    !insertmacro dshLog "Installed $INSTDIR and removed the replaced version"
  !endif
  ${if} ${isUpdated}
  ${andIf} ${isForceRun}
  ${andIfNot} ${Silent}
    HideWindow
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
    !insertmacro quitSuccess
  ${endIf}
!macroend

; This file is included before the builder templates add LogicLib, FileFunc and
; the bundled plugin directories, and before the adapter's defines.
; customHeader is inserted after all of them.
!macro customHeader
  !ifndef BUILD_UNINSTALLER
    !ifdef DSH_SEVENZIP_PATH
      ; The transaction's functions expand the custom* macros below, which use these.
      Var dshInstallLogDir
      Var dshInstallLog
      Var dshStageError
      Var dshErrorText
      Var dshText
      Var dshMessage
      Var dshIntegrity
      Var dshLabelPath
      Var dshLeftoversStopped

      !include "${DSH_INSTALLER_SCRIPTS_DIR}\installer-directories.nsh"

      ; Detached helpers that outlive the app's quit handoff still run from
      ; $INSTDIR and keep the folder open, so the directory transaction cannot
      ; rename it (Win32 error 5). Match by image path, not by file name, so a
      ; helper of another installation or an unrelated program with the same
      ; name is left alone. Pass $INSTDIR via environment variable to avoid
      ; PowerShell quoting hazards, wait for stopped processes to exit, and log
      ; stopped PIDs or termination failures rather than swallowing errors.
      Function dshStopLeftoverInstallationProcesses
        Push $0
        Push $1
        Push $2
        ; Do not gate this on the builder's IS_POWERSHELL_AVAILABLE probe: an inline
        ; -Command still runs under the Restricted execution policy, which the probe
        ; treats as unavailable and would skip the cleanup on stock Windows.
        StrCpy $0 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
        IfFileExists "$0" 0 dsh_stop_helpers_no_powershell
          System::Call 'kernel32::SetEnvironmentVariableW(w "DSH_INSTALL_DIR", w "$INSTDIR")'
          nsExec::ExecToStack `"$0" -NoProfile -NonInteractive -C "if(-not $$env:DSH_INSTALL_DIR){exit 0};$$p=[IO.Path]::GetFullPath($$env:DSH_INSTALL_DIR).TrimEnd('\')+'\';$$hit=@();$$err=@();Get-CimInstance -ClassName Win32_Process|?{$$_.ProcessId -ne $$PID -and $$_.Path -and $$_.Path.StartsWith($$p,'OrdinalIgnoreCase')}|%{$$id=[int]$$_.ProcessId;$$nm=$$_.Name;try{Stop-Process -Id $$id -Force -ErrorAction Stop;try{[Diagnostics.Process]::GetProcessById($$id).WaitForExit(3000)|Out-Null}catch{};$$hit+=($$nm+'('+$$id+')')}catch{try{[Diagnostics.Process]::GetProcessById($$id)|Out-Null;$$err+=($$nm+'('+$$id+'):'+$$_.Exception.Message)}catch{}}};if($$hit.Count){'stopped: '+($$hit -join ', ')};if($$err.Count){'failed: '+($$err -join '; ');exit 1}"`
          Pop $0
          Pop $1
          System::Call 'kernel32::SetEnvironmentVariableW(w "DSH_INSTALL_DIR", p 0)'
          StrCpy $2 $1 "" -2
          ${if} $2 == "$\r$\n"
            StrCpy $1 $1 -2
          ${endIf}
          ${if} $1 != ""
            !insertmacro dshLog "Stopped leftover processes under $INSTDIR (PowerShell exit $0): $1"
          ${else}
            !insertmacro dshLog "Stopped leftover processes under $INSTDIR (PowerShell exit $0)"
          ${endIf}
          ${if} $0 != 0
            DetailPrint "Leftover process cleanup under $INSTDIR failed: $1"
          ${endIf}
          Goto dsh_stop_helpers_done
        dsh_stop_helpers_no_powershell:
          !insertmacro dshLog "PowerShell is unavailable; leftover processes under $INSTDIR were not stopped"
        dsh_stop_helpers_done:
        Sleep 300
        Pop $2
        Pop $1
        Pop $0
      FunctionEnd

      ; Record processes whose image path or command line still references
      ; $dshFinalDirectory when directory replacement fails with a lock error.
      Function dshLogLockingProcesses
        Push $0
        Push $1
        Push $2
        StrCpy $0 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
        IfFileExists "$0" 0 dsh_log_lockers_done
          System::Call 'kernel32::SetEnvironmentVariableW(w "DSH_INSTALL_DIR", w "$dshFinalDirectory")'
          nsExec::ExecToStack `"$0" -NoProfile -NonInteractive -C "if(-not $$env:DSH_INSTALL_DIR){exit 0};$$d=[IO.Path]::GetFullPath($$env:DSH_INSTALL_DIR).TrimEnd('\');$$p=$$d+'\';$$m=@(Get-CimInstance -ClassName Win32_Process|?{$$_.ProcessId -ne $$PID -and (($$_.Path -and $$_.Path.StartsWith($$p,'OrdinalIgnoreCase')) -or ($$_.CommandLine -and $$_.CommandLine.IndexOf($$d,[StringComparison]::OrdinalIgnoreCase) -ge 0))}|%{$$_.Name+'('+$$_.ProcessId+')'});if($$m.Count){$$m -join ', '}"`
          Pop $0
          Pop $1
          System::Call 'kernel32::SetEnvironmentVariableW(w "DSH_INSTALL_DIR", p 0)'
          StrCpy $2 $1 "" -2
          ${if} $2 == "$\r$\n"
            StrCpy $1 $1 -2
          ${endIf}
          ${if} $0 == 0
          ${andIf} $1 != ""
            !insertmacro dshLog "Processes referencing $dshFinalDirectory after lock failure: $1"
          ${endIf}
        dsh_log_lockers_done:
        Pop $2
        Pop $1
        Pop $0
      FunctionEnd

      ; Read only LABEL_SECURITY_INFORMATION from the actual file. A directory label
      ; may apply to directories alone, or may stop propagating before this file.
      Function dshCheckFileIntegrity
        Pop $dshLabelPath
        Push $0
        Push $1
        Push $2
        Push $3
        Push $4
        StrCpy $dshIntegrity ""
        ; SE_FILE_OBJECT = 1. The returned security descriptor owns the SACL and its ACEs.
        System::Call 'advapi32::GetNamedSecurityInfoW(w "$dshLabelPath", i 1, i 0x10, p 0, p 0, p 0, *p .r0, *p .r1) i .r2'
        ${if} $2 = 0
          ${if} $0 != 0
            StrCpy $2 0
            ${do}
              System::Call 'advapi32::GetAce(p r0, i r2, *p .r3) i .r4'
              ${if} $4 = 0
                ${exitDo}
              ${endIf}
              ; ACE_HEADER starts with type and flags. Ignore inherit-only ACEs.
              System::Call '*$3(&i2 .r4)'
              IntOp $4 $4 & 0x08FF
              ${if} $4 = 0x11
                ; Check AceSize before reading the 8-byte header/mask and 12-byte
                ; S-1-16-<level> SID. Only that authority denotes an integrity RID.
                System::Call '*$3(&i2, &i2 .r4)'
                ${if} $4 >= 20
                  System::Call '*$3(i, i, i .r0, i .r2, i .r4)'
                  ; Revision 1, one subauthority, identifier authority 16 (big endian).
                  ${if} $0 = 0x00000101
                  ${andIf} $2 = 0x10000000
                    StrCpy $dshIntegrity $4
                  ${endIf}
                ${endIf}
                ${exitDo}
              ${endIf}
              IntOp $2 $2 + 1
            ${loop}
          ${endIf}
          System::Call 'kernel32::LocalFree(p r1)'
        ${endIf}
        Pop $4
        Pop $3
        Pop $2
        Pop $1
        Pop $0
        ${if} $dshIntegrity != ""
        ${andIf} $dshIntegrity U< 8192
          !insertmacro dshLog "Setup cancelled: file integrity $dshIntegrity below Medium in $dshLabelPath for $dshFinalDirectory"
          StrCpy $dshMessage "此位置的程序文件带有低完整性标签，可能无法启动。请重新运行安装程序，选择工作区以外的安装目录。$\r$\n$dshFinalDirectory$\r$\n$\r$\n"
          StrCpy $dshMessage "$dshMessageProgram files at this location have a low integrity label and may fail to start. Run Setup again and choose an installation folder outside the workspace."
          !insertmacro dshAppendInstallLog
          MessageBox MB_OK|MB_ICONSTOP "$dshMessage" /SD IDOK
          SetErrorLevel 2
          !insertmacro dshQuit
        ${endIf}
      FunctionEnd

      ; Append one timestamped line to the UTF-16LE Setup log. Logging never
      ; affects the installation.
      Function dshWriteInstallLog
        Exch $R0
        ${if} $dshInstallLog != ""
          Push $R1
          Push $0
          Push $1
          Push $2
          Push $3
          Push $4
          Push $5
          Push $6
          ClearErrors
          FileOpen $R1 $dshInstallLog a
          ${ifNot} ${Errors}
            ; Every FileOpen mode starts at offset 0; /BOM only marks an empty file.
            FileSeek $R1 0 END
            ${GetTime} "" "L" $0 $1 $2 $3 $4 $5 $6
            FileWriteUTF16LE /BOM $R1 "$2-$1-$0 $4:$5:$6 $R0$\r$\n"
            FileClose $R1
          ${endIf}
          ClearErrors
          Pop $6
          Pop $5
          Pop $4
          Pop $3
          Pop $2
          Pop $1
          Pop $0
          Pop $R1
        ${endIf}
        Pop $R0
      FunctionEnd
    !endif
  !endif
!macroend

!macro dshLog LINE
  Push `${LINE}`
  Call dshWriteInstallLog
!macroend

; The Setup log sits beside electron-builder's per-user installer copy, outside
; $INSTDIR and the transaction directories, so it outlives a failed installation.
; Where that folder takes no log, Setup keeps it in its own temporary folder.
!macro dshBeginInstallLog
  ${if} $installMode == "all"
    SetShellVarContext current
  ${endIf}
  StrCpy $dshInstallLogDir "$LOCALAPPDATA\${DSH_UPDATER_CACHE_NAME}"
  ${if} $installMode == "all"
    SetShellVarContext all
  ${endIf}
  !insertmacro dshOpenInstallLog
  ${if} $dshInstallLog == ""
    StrCpy $dshInstallLogDir "$TEMP\${DSH_UPDATER_CACHE_NAME}"
    !insertmacro dshOpenInstallLog
  ${endIf}
  ${if} ${isUpdated}
    StrCpy $dshText "update"
  ${else}
    StrCpy $dshText "install"
  ${endIf}
  ${if} ${Silent}
    StrCpy $dshText "$dshText, silent"
  ${endIf}
  !insertmacro dshLog "${PRODUCT_NAME} ${VERSION} $dshText ($installMode) from $EXEPATH"
!macroend

; Set $dshInstallLog to install.log in $dshInstallLogDir if Setup can append to
; it there, else to "", which turns logging off.
!macro dshOpenInstallLog
  Push $0
  CreateDirectory $dshInstallLogDir
  StrCpy $dshInstallLog "$dshInstallLogDir\install.log"
  ClearErrors
  FileOpen $0 $dshInstallLog a
  ${if} ${Errors}
    StrCpy $dshInstallLog ""
  ${else}
    FileClose $0
  ${endIf}
  ClearErrors
  Pop $0
!macroend

; End a failure message with the Setup log, if Setup could write one.
!macro dshAppendInstallLog
  ${if} $dshInstallLog != ""
    StrCpy $dshMessage "$dshMessage$\r$\n$\r$\n安装日志 / Setup log:$\r$\n$dshInstallLog"
  ${endIf}
!macroend

; Set $dshIntegrity to the integrity level of this process (the mandatory label
; RID: 4096 Low, 8192 Medium, 12288 High), or to "" if it cannot be read.
!macro dshReadIntegrity
  Push $0
  Push $1
  Push $2
  Push $3
  StrCpy $dshIntegrity ""
  System::Call 'kernel32::GetCurrentProcess() p .r0'
  ; TOKEN_QUERY
  System::Call 'advapi32::OpenProcessToken(p r0, i 0x8, *p .r0) i .r1'
  ${if} $1 <> 0
    ; TokenIntegrityLevel (25) returns TOKEN_MANDATORY_LABEL followed by its SID;
    ; 64 bytes hold both.
    System::Alloc 64
    Pop $2
    System::Call 'advapi32::GetTokenInformation(p r0, i 25, p r2, i 64, *i .r3) i .r1'
    ${if} $1 <> 0
      ; Label.Sid. A mandatory label SID has one sub-authority: the level.
      System::Call '*$2(p .r3)'
      System::Call 'advapi32::GetSidSubAuthorityCount(p r3) p .r1'
      System::Call '*$1(i .r1)'
      IntOp $1 $1 & 0xFF
      ${if} $1 = 1
        System::Call 'advapi32::GetSidSubAuthority(p r3, i 0) p .r1'
        System::Call '*$1(i .r1)'
        StrCpy $dshIntegrity $1
      ${endIf}
    ${endIf}
    System::Free $2
    System::Call 'kernel32::CloseHandle(p r0)'
  ${endIf}
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

; Windows starts a program at the lower of its parent's integrity level and the
; label of its file, which a download takes from its folder. DSH labels a
; workspace-write workspace Low for good, so an installer saved there runs Low.
; Below Medium, Setup can write neither the installation, the registry nor its
; usual log, and nothing it starts runs any higher: explain and stop before
; anything changes. A level that cannot be read never stops Setup.
!macro dshRequireMediumIntegrity
  !insertmacro dshReadIntegrity
  ${if} $dshIntegrity != ""
  ${andIf} $dshIntegrity < 8192
    ; Setup's temporary folder is the one it can write at this level.
    StrCpy $dshInstallLogDir "$TEMP\${DSH_UPDATER_CACHE_NAME}"
    !insertmacro dshOpenInstallLog
    !insertmacro dshLog "${PRODUCT_NAME} ${VERSION} from $EXEPATH runs at integrity level $dshIntegrity, below Medium (8192)"
    StrCpy $dshMessage "安装程序正以低完整性级别运行，无法写入安装目录和注册表，重试也不会成功。$\r$\n$\r$\n"
    StrCpy $dshMessage "$dshMessage通常是因为安装包所在的文件夹或它的上级（例如 DSH 的数据目录）曾被 DSH 用作“工作区内修改”沙箱的工作区；从这样的文件夹或 DSH 沙箱命令中启动的程序都以低完整性运行。安装包：$\r$\n$EXEPATH$\r$\n$\r$\n"
    StrCpy $dshMessage "$dshMessage请从 ${DSH_DOWNLOAD_URL} 下载安装包，在“下载”文件夹中双击运行。安装目录没有任何改动，已安装的版本仍可使用。用户数据不在安装目录中，不受影响。$\r$\n$\r$\n"
    StrCpy $dshMessage "$dshMessageSetup is running at low integrity, so it cannot write the installation folder or the registry, and retrying does not help.$\r$\n$\r$\n"
    StrCpy $dshMessage "$dshMessageThe folder holding the installer, or a folder above it (such as the DSH data folder), was most likely a DSH workspace-write sandbox workspace. Programs started from such a folder or from a DSH sandbox command run at low integrity. Installer:$\r$\n$EXEPATH$\r$\n$\r$\n"
    StrCpy $dshMessage "$dshMessageDownload the installer from ${DSH_DOWNLOAD_URL} and run it from your Downloads folder. Nothing in the installation folder was changed; an installed version keeps working. Your user data is stored outside the installation folder and is not affected."
    !insertmacro dshAppendInstallLog
    MessageBox MB_OK|MB_ICONSTOP "$dshMessage" /SD IDOK
    !insertmacro dshLog "Setup cancelled: it runs below Medium integrity"
    SetErrorLevel 2
    !insertmacro dshQuit
  ${endIf}
!macroend

; Set $dshErrorText to the system's description of a Win32 error code.
!macro dshDescribeError CODE
  Push $0
  Push $1
  StrCpy $0 ""
  ; FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS
  System::Call 'kernel32::FormatMessageW(i 0x1200, p 0, i ${CODE}, i 0, w .r0, i ${NSIS_MAX_STRLEN}, p 0) i .r1'
  StrCpy $1 $0 "" -2
  ${if} $1 == "$\r$\n"
    StrCpy $0 $0 -2
  ${endIf}
  StrCpy $dshErrorText $0
  Pop $1
  Pop $0
!macroend

; Upstream's stage hook: 1 extraction, 2 directory replacement, 3 replaced,
; 4 removing the replaced version. Without its native window, the status line
; above the progress bar names the slow stages.
!macro InstallerPublishStage Stage
  ${ifNot} ${Silent}
    SetDetailsPrint textonly
    !if ${Stage} == 1
      DetailPrint "正在解压新版本… / Extracting the new version…"
    !else if ${Stage} == 2
      DetailPrint "正在替换旧版本… / Replacing the previous version…"
    !else if ${Stage} == 4
      DetailPrint "正在清理旧版本… / Removing the previous version…"
    !else
      DetailPrint ""
    !endif
    SetDetailsPrint none
  ${endIf}
!macroend

; Upstream's command-line extraction, with the stage line it otherwise draws natively.
!macro customInstallerExtract Archive
  ; The stage is renamed into place on the same volume. A newly created file here
  ; tests the actual inheritance before extracting the archive, including on /S.
  ClearErrors
  GetTempFileName $dshLabelPath "$dshNewDirectory"
  ${ifNot} ${Errors}
    Push $dshLabelPath
    Call dshCheckFileIntegrity
    Delete "$dshLabelPath"
  ${endIf}
  ClearErrors
  !insertmacro InstallerPublishStage 1
  nsExec::ExecToStack '"$PLUGINSDIR\dsh-7za.exe" x -y -bd -bb0 "-o$INSTDIR" "${Archive}"'
  Pop $R0
  Pop $R1
!macroend

; The staging directory beside the installation could not be created. Waiting
; cannot fix a folder this account may not write to, so ask at once.
!macro customInstallerStageFailed
  dsh_installer_stage_retry:
    Push $0
    ; Unlike CreateDirectory, this returns the Win32 error of the step that failed.
    System::Call 'shell32::SHCreateDirectoryExW(p 0, w "$dshNewDirectory", p 0) i .r0'
    StrCpy $dshStageError $0
    Pop $0
    ${if} $dshStageError = 0
    ${orIf} $dshStageError = 183
      ClearErrors
      Goto dsh_installer_stage_ready
    ${endIf}
    !insertmacro dshDescribeError $dshStageError
    ${GetParent} $dshFinalDirectory $dshText
    !insertmacro dshLog "Cannot create $dshNewDirectory (Win32 error $dshStageError: $dshErrorText)"
    StrCpy $dshMessage "无法写入安装位置：$\r$\n$dshText$\r$\n系统错误 $dshStageError：$dshErrorText$\r$\n$\r$\n"
    StrCpy $dshMessage "$dshMessage当前账户可能没有这个位置的写入权限，也可能是安全软件拦截了写入。请点击“取消”退出，然后重新运行安装包并选择有写入权限的位置（例如默认位置）；如果已经修复权限或在安全软件中放行，可以点击“重试”。安装包：$\r$\n$EXEPATH$\r$\n"
    StrCpy $dshMessage "$dshMessage或从 ${DSH_DOWNLOAD_URL} 下载。用户数据不在安装目录中，不受影响。$\r$\n$\r$\n"
    StrCpy $dshMessage "$dshMessageSetup cannot write to the installation location:$\r$\n$dshText$\r$\nSystem error $dshStageError: $dshErrorText$\r$\n$\r$\n"
    StrCpy $dshMessage "$dshMessageYour account may not be allowed to write there, or security software is blocking Setup. Click Cancel, then run the installer again and choose a location you can write to (such as the default one). If you have fixed the permissions or allowed Setup, click Retry. Installer:$\r$\n$EXEPATH$\r$\n"
    StrCpy $dshMessage "$dshMessageor download it from ${DSH_DOWNLOAD_URL}. Your user data is stored outside the installation folder and is not affected."
    !insertmacro dshAppendInstallLog
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$dshMessage" /SD IDCANCEL IDRETRY dsh_installer_stage_retry
    !insertmacro dshLog "Setup cancelled: the installation location is not writable"
    SetErrorLevel 2
    !insertmacro dshQuit
  dsh_installer_stage_ready:
!macroend

; Add RELATIVE to $dshText unless the staged tree has it as a regular file.
!macro dshRequireStagedFile RELATIVE
  ${ifNot} ${FileExists} "$dshNewDirectory\${RELATIVE}"
  ${orIf} ${FileExists} "$dshNewDirectory\${RELATIVE}\*.*"
    ${if} $dshText == ""
      StrCpy $dshText "${RELATIVE}"
    ${else}
      StrCpy $dshText "$dshText, ${RELATIVE}"
    ${endIf}
  ${endIf}
!macroend

; 7-Zip reported success, but security software can still remove a file it
; wrote. Check the staged tree before anything replaces the installation.
!macro customInstallerStaged
  StrCpy $dshText ""
  !insertmacro dshRequireStagedFile "${APP_EXECUTABLE_FILENAME}"
  !insertmacro dshRequireStagedFile "resources\app.asar"
  !insertmacro dshRequireStagedFile "${UNINSTALL_FILENAME}"
  ${if} $dshText == ""
    Push "$dshNewDirectory\${APP_EXECUTABLE_FILENAME}"
    Call dshCheckFileIntegrity
    !insertmacro dshLog "Staged the new version in $dshNewDirectory for $dshFinalDirectory"
  ${else}
    !insertmacro dshLog "Staged files are missing: $dshText; the installation folder is unchanged"
    Call dshRollbackDirectories
    StrCpy $dshMessage "新版本文件不完整，缺少：$\r$\n$dshText$\r$\n$\r$\n"
    StrCpy $dshMessage "$dshMessage安装目录保持原样，已安装的版本仍可使用。通常是安全软件删除或拦截了刚解压的文件，请在安全软件中放行后重新运行安装包：$\r$\n$EXEPATH$\r$\n"
    StrCpy $dshMessage "$dshMessage或从 ${DSH_DOWNLOAD_URL} 下载。用户数据不在安装目录中，不受影响。$\r$\n$\r$\n"
    StrCpy $dshMessage "$dshMessageThe new version is incomplete. Missing:$\r$\n$dshText$\r$\n$\r$\n"
    StrCpy $dshMessage "$dshMessageThe installation folder was left unchanged; an installed version keeps working. Security software usually removed or blocked the extracted files. Allow Setup in it, then run the installer again:$\r$\n$EXEPATH$\r$\n"
    StrCpy $dshMessage "$dshMessageor download it from ${DSH_DOWNLOAD_URL}. Your user data is stored outside the installation folder and is not affected."
    !insertmacro dshAppendInstallLog
    MessageBox MB_OK|MB_ICONSTOP "$dshMessage" /SD IDOK
    SetErrorLevel 2
    !insertmacro dshQuit
  ${endIf}
!macroend

; dshExtractPayload has already rolled back the staging directory.
!macro customInstallerExtractFailed Archive
  !insertmacro dshLog "7-Zip exit code $R0 extracting ${Archive}; the installation folder is unchanged. Output: $R1"
  StrCpy $dshMessage "无法解压新版本（7-Zip 退出码 $R0）。$\r$\n$\r$\n"
  StrCpy $dshMessage "$dshMessage安装目录保持原样，已安装的版本仍可使用。通常是磁盘空间不足或安全软件拦截，请处理后重新运行安装包：$\r$\n$EXEPATH$\r$\n"
  StrCpy $dshMessage "$dshMessage或从 ${DSH_DOWNLOAD_URL} 下载。用户数据不在安装目录中，不受影响。$\r$\n$\r$\n"
  StrCpy $dshMessage "$dshMessageSetup could not extract the new version (7-Zip exit code $R0).$\r$\n$\r$\n"
  StrCpy $dshMessage "$dshMessageThe installation folder was left unchanged; an installed version keeps working. Low disk space or security software is the usual cause. Fix it, then run the installer again:$\r$\n$EXEPATH$\r$\n"
  StrCpy $dshMessage "$dshMessageor download it from ${DSH_DOWNLOAD_URL}. Your user data is stored outside the installation folder and is not affected."
  !insertmacro dshAppendInstallLog
  MessageBox MB_OK|MB_ICONSTOP "$dshMessage" /SD IDOK
!macroend

; Per-machine elevated installers skip CHECK_APP_RUNNING in UAC_IsInnerInstance.
; Ensure leftover processes under $INSTDIR are stopped before promoting directories.
!macro customInstallerBeforePromote
  ${if} $dshLeftoversStopped != "1"
    Call dshStopLeftoverInstallationProcesses
    StrCpy $dshLeftoversStopped "1"
  ${endIf}
!macroend

; Re-run leftover process cleanup if backup rename still hits a lock error on retry
; (e.g. a helper that exited late or was respawned during staging).
!macro customInstallerDirectoryRetry PHASE ATTEMPT ERROR
  ${if} "${PHASE}" == "backup"
    ${if} ${ATTEMPT} == 2
    ${orIf} ${ATTEMPT} == 6
      Call dshStopLeftoverInstallationProcesses
    ${endIf}
  ${endIf}
!macroend

; dshReportDirectoryFailure calls this after rollback. A failed restoration keeps
; the complete backup, which exit cleanup then leaves alone.
!macro customInstallerDirectoryFailed
  !insertmacro dshDescribeError $dshDirectoryError
  ; Every failed attempt is recorded below $PLUGINSDIR, which Setup deletes on exit.
  System::Call 'kernel32::CopyFileW(w "$PLUGINSDIR\directory-operations.log", w "$dshDirectoryLogDirectory\directory-operations.log", i 0)'
  !insertmacro dshLog "Cannot move $dshDirectorySource to $dshDirectoryDestination (Win32 error $dshDirectoryError: $dshErrorText); restore error $dshRestoreError; attempts in directory-operations.log"
  ${if} $dshDirectoryError == 5
  ${orIf} $dshDirectoryError == 32
  ${orIf} $dshDirectoryError == 33
    Call dshLogLockingProcesses
  ${endIf}
  StrCpy $dshMessage "无法替换安装目录：$\r$\n$dshFinalDirectory$\r$\n系统错误 $dshDirectoryError：$dshErrorText$\r$\n$\r$\n"
  ${if} $dshRestoreError = 0
    StrCpy $dshMessage "$dshMessage安装目录保持原样，已安装的版本仍可使用。通常是仍在运行的程序、资源管理器窗口、编辑器或安全软件占用了安装目录中的文件，请关闭它们后重新运行安装包：$\r$\n$EXEPATH$\r$\n"
  ${else}
    StrCpy $dshMessage "$dshMessage旧版本未能移回原位置（系统错误 $dshRestoreError），它完整保存在：$\r$\n$dshOldDirectory$\r$\n请不要删除这个目录，带上安装日志联系我们后再重新安装。安装包：$\r$\n$EXEPATH$\r$\n"
  ${endIf}
  StrCpy $dshMessage "$dshMessage或从 ${DSH_DOWNLOAD_URL} 下载。用户数据不在安装目录中，不受影响。$\r$\n$\r$\n"
  StrCpy $dshMessage "$dshMessageSetup could not replace the installation folder:$\r$\n$dshFinalDirectory$\r$\nSystem error $dshDirectoryError: $dshErrorText$\r$\n$\r$\n"
  ${if} $dshRestoreError = 0
    StrCpy $dshMessage "$dshMessageThe installation folder was left unchanged; an installed version keeps working. A running program, a File Explorer window, an editor or security software usually has files in the installation folder open. Close them, then run the installer again:$\r$\n$EXEPATH$\r$\n"
  ${else}
    StrCpy $dshMessage "$dshMessageThe previous version could not be moved back (system error $dshRestoreError). It is complete in:$\r$\n$dshOldDirectory$\r$\nDo not delete this folder; contact us with the Setup log before reinstalling. Installer:$\r$\n$EXEPATH$\r$\n"
  ${endIf}
  StrCpy $dshMessage "$dshMessageor download it from ${DSH_DOWNLOAD_URL}. Your user data is stored outside the installation folder and is not affected."
  !insertmacro dshAppendInstallLog
  MessageBox MB_OK|MB_ICONSTOP "$dshMessage" /SD IDOK
!macroend

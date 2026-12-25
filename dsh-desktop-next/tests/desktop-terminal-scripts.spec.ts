import { describe, expect, it, vi } from 'vitest'
import { ELECTRON_HEADERS_URL } from '../src/bundled-pnpm.ts'
import { PNPM_DISABLE_UPDATE_NOTIFIER, PNPM_IGNORE_MINIMUM_RELEASE_AGE } from '../src/pnpm-policy.ts'
import {
  type DesktopTerminalFiles,
  type DesktopTerminalOptions,
  assertScriptValue,
  terminalModeLabel,
} from '../src/desktop-terminal/contract.ts'
import { macBashRc, macDshShim, macPnpmShim, macShim, macWelcome, macZshRc } from '../src/desktop-terminal/mac-scripts.ts'
import {
  resolveWindowsCommandProcessor,
  resolveWindowsShell,
  resolveWindowsTerminal,
  windowsLaunchBroker,
  windowsShellArgv,
} from '../src/desktop-terminal/windows-shell.ts'
import {
  windowsCmdWelcome,
  windowsDshShim,
  windowsPnpmShim,
  windowsShim,
  windowsWelcome,
} from '../src/desktop-terminal/windows-scripts.ts'

function options(overrides: Partial<DesktopTerminalOptions> = {}): DesktopTerminalOptions {
  return {
    platform: 'darwin',
    appExecutable: "/Applications/DSH's App.app/Contents/MacOS/DSH's App",
    dshBootstrapPath: '/Applications/DSH App.app/Contents/Resources/dsh-bootstrap.mjs',
    pnpmBinPath: '/Applications/DSH App.app/Contents/Resources/pnpm.mjs',
    electronVersion: '44.11.5',
    profileName: 'desktop',
    productVersion: '2.0.30-next',
    profileDir: '/Users/me/.dsh/profiles/desktop',
    homeDir: "/Users/me/.dsh's home",
    stateDir: '/Users/me/Library/Application Support/DSH/zsh',
    spawn: vi.fn() as unknown as DesktopTerminalOptions['spawn'],
    ...overrides,
  }
}

const files: DesktopTerminalFiles = {
  shimDir: '/tmp/dsh-shims',
  dshShimPath: '/tmp/dsh-shims/dsh',
  pnpmShimPath: '/tmp/dsh-shims/pnpm',
  nodeShimPath: '/tmp/dsh-shims/node',
  welcomePath: '/tmp/dsh-shims/welcome.sh',
  windowsCmdWelcomePath: '/tmp/dsh-shims/welcome.cmd',
}

describe('macOS terminal scripts', () => {
  it('quotes the executable and bootstrap in POSIX shell words and enables Node mode only for the child', () => {
    const shim = macShim("/Applications/A's App/Contents/MacOS/DSH App", '/tmp/bin entry.mjs')
    expect(shim.startsWith('#!/bin/sh\n')).toBe(true)
    expect(shim).toContain(`ELECTRON_RUN_AS_NODE=1 exec '/Applications/A'"'"'s App/Contents/MacOS/DSH App' '/tmp/bin entry.mjs' "$@"`)
    expect(macShim('/app/exec')).toContain("ELECTRON_RUN_AS_NODE=1 exec '/app/exec' \"$@\"")
  })

  it('pins the default profile and passes Loader internals in the dsh shim', () => {
    const script = macDshShim(options())
    expect(script).toContain("DSH_DESKTOP_DEFAULT_PROFILE='desktop'")
    expect(script).toContain('ELECTRON_RUN_AS_NODE=1')
    expect(script).toContain("exec '/Applications/DSH'\"'\"'s App.app/Contents/MacOS/DSH'\"'\"'s App' --expose-internals '/Applications/DSH App.app/Contents/Resources/dsh-bootstrap.mjs' \"$@\"")
  })

  it('targets the app Electron headers and pnpm policy in the pnpm shim', () => {
    const script = macPnpmShim(options())
    expect(script).toContain("npm_config_target='44.11.5'")
    expect(script).toContain(`npm_config_disturl='${ELECTRON_HEADERS_URL}'`)
    expect(script).toContain(`npm_config_runtime=electron`)
    expect(script).toContain(`${PNPM_DISABLE_UPDATE_NOTIFIER} ${PNPM_IGNORE_MINIMUM_RELEASE_AGE} "$@"`)
  })

  it('writes zsh and bash rc files that restore the user rc before resetting desktop variables', () => {
    const zsh = macZshRc(options(), '/tmp/shim dir')
    expect(zsh).toContain('if [[ -n "${DSH_DESKTOP_USER_ZDOTDIR:-}" && -r "${DSH_DESKTOP_USER_ZDOTDIR}/.zshrc" ]]; then')
    expect(zsh).toContain('source "${DSH_DESKTOP_USER_ZDOTDIR}/.zshrc"')
    expect(zsh).toContain('unset ELECTRON_RUN_AS_NODE')
    expect(zsh).toContain("export DSH_HOME='/Users/me/.dsh'\"'\"'s home'")
    expect(zsh).toContain("path=('/tmp/shim dir' $path)")
    expect(zsh).toContain('export PATH')
    expect(zsh).toContain('unset DSH_DESKTOP_USER_ZDOTDIR')

    const bash = macBashRc(options(), '/tmp/shim dir')
    expect(bash).toContain('. "${DSH_DESKTOP_USER_BASHRC}"')
    expect(bash).toContain('unset ELECTRON_RUN_AS_NODE')
    expect(bash).toContain("export DSH_HOME='/Users/me/.dsh'\"'\"'s home'")
    expect(bash).toContain("  *:'/tmp/shim dir':*) ;;")
    expect(bash).toContain(`  *) export PATH='/tmp/shim dir':"\${PATH:-}" ;;`)
    expect(bash).toContain('unset DSH_DESKTOP_USER_BASHRC')
  })

  it('launches bash and zsh with the generated rc files and prints the selected mode and profile details', () => {
    const welcome = macWelcome(options({ mode: 'recovery' }), '/tmp/shim dir', '/tmp/bashrc')
    expect(welcome).toContain("cd '/Users/me/.dsh/profiles/desktop'")
    expect(welcome).toContain(`printf '%s\\n' '${terminalModeLabel('recovery')}'`)
    expect(welcome).toContain("printf '%s\\n' 'Profile: desktop'")
    expect(welcome).toContain(`export DSH_DESKTOP_USER_BASHRC="\${HOME:-}/.bashrc"`)
    expect(welcome).toContain("exec \"${SHELL}\" --noprofile --rcfile '/tmp/bashrc' -i")
    expect(welcome).toContain("export ZDOTDIR='/Users/me/Library/Application Support/DSH/zsh'")
    expect(welcome).toContain('exec /bin/zsh -i')
  })
})

describe('Windows terminal shell resolution', () => {
  it('prefers PowerShell 7, then Windows PowerShell, then cmd.exe', () => {
    const map = new Map<string, string>([['pwsh.exe', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'], ['powershell.exe', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'], ['cmd.exe', 'C:\\Windows\\System32\\cmd.exe']])
    const custom = (command: string) => map.get(command)
    expect(resolveWindowsShell(options({ windowsExecutableResolver: custom }), {}))
      .toEqual({ kind: 'powershell', executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' })
    map.delete('pwsh.exe')
    expect(resolveWindowsShell(options({ windowsExecutableResolver: custom }), {}))
      .toEqual({ kind: 'powershell', executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' })
    map.delete('powershell.exe')
    expect(resolveWindowsShell(options({ windowsExecutableResolver: custom }), {}))
      .toEqual({ kind: 'cmd', executable: 'C:\\Windows\\System32\\cmd.exe' })
    map.delete('cmd.exe')
    expect(() => resolveWindowsShell(options({ windowsExecutableResolver: custom }), {})).toThrow(/requires pwsh\.exe/)
  })

  it('finds shells through case-insensitive Windows environment keys when no resolver is injected', () => {
    const env = { SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe', Path: 'C:\\Tools' }
    const seen: string[] = []
    const exists = (candidate: string): boolean => {
      seen.push(candidate)
      return candidate === 'C:\\Windows\\System32\\cmd.exe'
    }
    expect(resolveWindowsShell(options({ windowsExecutableExists: exists }), env))
      .toEqual({ kind: 'cmd', executable: 'C:\\Windows\\System32\\cmd.exe' })
    expect(seen).toContain('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(seen).toContain('C:\\Windows\\System32\\cmd.exe')
    expect(seen).toContain('C:\\Tools\\pwsh.exe')
  })

  it('builds argv for PowerShell and cmd shells and rejects a missing cmd welcome script', () => {
    expect(windowsShellArgv({ kind: 'powershell', executable: 'pwsh.exe' }, files))
      .toEqual(['-NoLogo', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', files.welcomePath])
    expect(windowsShellArgv({ kind: 'cmd', executable: 'cmd.exe' }, files))
      .toEqual(['/D', '/K', 'call', files.windowsCmdWelcomePath])
    expect(() => windowsShellArgv({ kind: 'cmd', executable: 'cmd.exe' }, { ...files, windowsCmdWelcomePath: undefined }))
      .toThrow(/did not generate the Windows command prompt welcome script/)
  })

  it('selects the trusted command processor and builds the visible-console broker', () => {
    const custom = (command: string) => command === 'cmd.exe' ? 'C:\\Windows\\System32\\cmd.exe' : undefined
    const cmdShell = { kind: 'cmd' as const, executable: 'C:\\Windows\\System32\\cmd.exe' }
    const psShell = { kind: 'powershell' as const, executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' }
    expect(resolveWindowsCommandProcessor(options({ windowsExecutableResolver: custom }), {}, cmdShell)).toBe(cmdShell.executable)
    expect(resolveWindowsCommandProcessor(options({ windowsExecutableResolver: custom }), {}, psShell)).toBe('C:\\Windows\\System32\\cmd.exe')
    const missing = () => undefined
    expect(() => resolveWindowsCommandProcessor(options({ windowsExecutableResolver: missing }), {}, psShell)).toThrow(/requires cmd\.exe/)

    const broker = windowsLaunchBroker(psShell)
    expect(broker.startsWith('@echo off\r\n')).toBe(true)
    expect(broker).toContain('setlocal EnableDelayedExpansion')
    expect(broker).toContain(`start "DSH`)
    expect(broker).toContain(`/D "!DSH_DESKTOP_PROFILE_DIRECTORY!" "!DSH_DESKTOP_SHELL_EXECUTABLE!" -NoLogo -NoExit -ExecutionPolicy Bypass -File "!DSH_DESKTOP_POWERSHELL_WELCOME!"`)
    expect(broker).toContain('exit /b %errorlevel%')
    expect(windowsLaunchBroker(cmdShell)).toContain(`"!DSH_DESKTOP_SHELL_EXECUTABLE!" /D /K call "!DSH_DESKTOP_CMD_WELCOME!"`)
    expect(resolveWindowsTerminal(options({ windowsTerminal: { executable: 'wt.exe', arguments: ['-w', '0'] } }), {})).toEqual({ executable: 'wt.exe', arguments: ['-w', '0'] })
  })
})

describe('Windows terminal scripts', () => {
  it('creates CRLF batch shims that scope Electron Node mode and pnpm policy to setlocal', () => {
    const shim = windowsShim()
    expect(shim).toBe([
      '@echo off',
      'setlocal DisableDelayedExpansion',
      'set "ELECTRON_RUN_AS_NODE=1"',
      '"%DSH_DESKTOP_APP_EXECUTABLE%" %*',
      'exit /b %errorlevel%',
      '',
    ].join('\r\n'))
    expect(windowsDshShim()).toContain('"%DSH_DESKTOP_APP_EXECUTABLE%" --expose-internals "%DSH_DESKTOP_DSH_BOOTSTRAP%" %*')
    const pnpm = windowsPnpmShim()
    expect(pnpm).toContain('set "npm_config_runtime=electron"')
    expect(pnpm).toContain('set "npm_config_target=%DSH_DESKTOP_ELECTRON_VERSION%"')
    expect(pnpm).toContain(`set "npm_config_disturl=${ELECTRON_HEADERS_URL}"`)
    expect(pnpm).toContain(`"%DSH_DESKTOP_APP_EXECUTABLE%" "%DSH_DESKTOP_PNPM_ENTRY%" ${PNPM_DISABLE_UPDATE_NOTIFIER} ${PNPM_IGNORE_MINIMUM_RELEASE_AGE} %*`)
    expect(pnpm).toContain('setlocal DisableDelayedExpansion')
    expect(pnpm.indexOf('setlocal DisableDelayedExpansion')).toBeLessThan(pnpm.indexOf('ELECTRON_RUN_AS_NODE=1'))
  })

  it('prints the PowerShell welcome without keeping Electron Node mode', () => {
    const welcome = windowsWelcome()
    expect(welcome.startsWith('Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue\r\n')).toBe(true)
    expect(welcome).toContain("$dshDesktopPath = @($env:PATH -split ';' | Where-Object { -not [string]::Equals($_, $dshDesktopShimDir, [StringComparison]::OrdinalIgnoreCase) })")
    expect(welcome).toContain('$env:PATH = (@($dshDesktopShimDir) + $dshDesktopPath) -join \';\'')
    expect(welcome).toContain('Set-Location -LiteralPath $env:DSH_DESKTOP_PROFILE_DIRECTORY')
    expect(welcome).toContain('Write-Host ("DSH Desktop {0} terminal" -f $env:DSH_DESKTOP_PRODUCT_VERSION)')
    expect(welcome).toContain('Write-Host \'Restart DSH Desktop after plugin changes.\'')
  })

  it('prints the cmd welcome with delayed expansion and clears Node mode on exit', () => {
    const welcome = windowsCmdWelcome()
    expect(welcome).toContain('@echo off\r\nsetlocal EnableDelayedExpansion')
    expect(welcome).toContain('set "ELECTRON_RUN_AS_NODE="')
    expect(welcome).toContain('cd /d "!DSH_DESKTOP_PROFILE_DIRECTORY!"')
    expect(welcome).toContain('echo(DSH Desktop !DSH_DESKTOP_PRODUCT_VERSION! terminal')
    expect(welcome).toContain('echo(  dsh --dump-config')
    expect(welcome).toContain('endlocal & set "ELECTRON_RUN_AS_NODE="')
  })

  it('rejects unsafe values with an empty or multi-line message', () => {
    expect(() => assertScriptValue('executable', '')).toThrow(/must not be empty/)
    expect(() => assertScriptValue('executable', 'a\nb')).toThrow(/must not contain NUL or newlines/)
    expect(() => assertScriptValue('executable', 'a\0b')).toThrow(/must not contain NUL or newlines/)
    expect(terminalModeLabel(undefined)).toBe('正常环境 / Normal environment')
    expect(terminalModeLabel('safe')).toBe('安全模式临时环境 / Safe mode: temporary environment')
    expect(terminalModeLabel('recovery')).toBe('恢复修复终端：原 Profile / Recovery terminal: original Profile')
  })
})

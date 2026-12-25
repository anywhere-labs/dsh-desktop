/** Native Linux `~/.local/bin/dsh` command-management dialogs using in-process file transactions. */
import { execFile } from 'node:child_process'
import { userInfo } from 'node:os'
import { isAbsolute, normalize } from 'node:path'
import { promisify } from 'node:util'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import {
  CommandInstallationError,
  inspectFileCommand,
  installFileCommand,
  removeFileCommand,
  type CommandInspection,
} from './command-installation.ts'
import { linuxCommandOptions } from './linux-command.ts'
import type { DesktopMessages } from './menu-locale.ts'

/** Data required to render one command-management decision. */
export interface CommandPresentation {
  readonly appImage?: string
  readonly managed: boolean
  readonly available: boolean
  readonly destination: string
  readonly activeCommand?: string
  readonly target?: string
  readonly selectionUnknown?: boolean
}

/** Observed state merged with the user's shell lookup. */
export interface CommandState extends CommandInspection {
  readonly activeCommand?: string
  readonly registrationError?: 'ENOENT' | 'EINVAL'
  readonly occupied: boolean
  readonly selectionUnknown?: boolean
}

/** Shell-owned collaborators for Linux command management. */
export interface CommandManagerOptions {
  readonly home: () => string
  readonly execPath: () => string
  readonly appImage: () => string | undefined
  readonly dataHome?: () => string | undefined
  readonly waitForRegistration?: () => Promise<void>
  readonly isPackaged: boolean
  readonly isInstalling: () => boolean
  readonly isQuitting: () => boolean
  readonly messages: () => DesktopMessages
  readonly show: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>
  readonly shellLookup?: () => Promise<{ activeCommand?: string; selectionUnknown?: boolean }>
  readonly warn?: (message: string) => void
}

function format(text: string, path: string): string {
  return text.replace('{path}', () => path)
}

function sameCommand(left: string, right: string): boolean {
  return normalize(left) === normalize(right)
}

/**
 * Describe installation state using Desktop-owned copy.
 * @returns Native dialog with stable Close/Repair/Remove or Install/Cancel button indices.
 */
export function presentCommandManagement(
  state: CommandPresentation,
  messages: DesktopMessages,
): MessageBoxOptions {
  const other = state.activeCommand !== undefined && !sameCommand(state.activeCommand, state.destination)
  const detail = [
    format(messages.cliCommandLocation, state.destination),
    ...(state.appImage ? [format(messages.cliCommandAppImage, state.appImage)] : []),
    ...(state.activeCommand === undefined ? [] : [format(messages.cliCommandSelected, state.activeCommand)]),
    ...(state.target === undefined ? [] : [format(messages.cliCommandTarget, state.target)]),
    ...(other ? [messages.cliCommandShadowed] : []),
    ...(state.selectionUnknown ? [messages.cliCommandSelectionUnknown] : []),
  ].join('\n\n')
  return {
    type: other ? 'warning' : 'info',
    title: messages.cliCommandTitle,
    message: state.managed
      ? (state.available ? messages.cliCommandInstalled : messages.cliCommandBroken)
      : messages.cliCommandNotInstalled,
    detail,
    buttons: state.managed
      ? [messages.cliCommandClose, messages.cliCommandRepair, messages.cliCommandRemove]
      : [messages.cliCommandInstall, messages.cancel],
    defaultId: 0,
    cancelId: state.managed ? 0 : 1,
    noLink: true,
  }
}

async function defaultShellCommand(): Promise<{ activeCommand?: string; selectionUnknown?: boolean }> {
  const shell = userInfo().shell
  if (shell === null || shell === '') return { selectionUnknown: true }
  const script = "printf '\\0DSH_COMMAND\\0'; command -v dsh; printf '\\0'"
  const query = promisify(execFile)(shell, ['-ilc', script], {
    env: scrubbedParentEnv(),
    timeout: 5000,
    killSignal: 'SIGKILL',
    maxBuffer: 65536,
  })
  query.child.stdin?.end()
  const { stdout } = await query
  const value = stdout.split('\0DSH_COMMAND\0')[1]?.split('\0')[0]?.trim()
  if (value === undefined) return { selectionUnknown: true }
  if (value === '') return {}
  return isAbsolute(value) && !/[\r\n]/u.test(value) ? { activeCommand: value } : { selectionUnknown: true }
}

/** One visible operation; update preparation or quit paths can await `idle()`. */
export class DesktopCommandManager {
  private operation: Promise<void> | undefined

  constructor(private readonly options: CommandManagerOptions) {}

  /** Open or join the command-management operation. */
  show(): Promise<void> {
    return this.operation ??= this.run().finally(() => { this.operation = undefined })
  }

  /** Wait for a command operation already started by the user. */
  async idle(): Promise<void> {
    await this.operation
  }

  private async runOperation(operation: 'inspect' | 'install' | 'remove', expected?: string): Promise<CommandState> {
    const appImage = this.options.appImage()
    const dataHome = this.options.dataHome?.()
    const opts = await linuxCommandOptions({
      home: this.options.home(),
      execPath: this.options.execPath(),
      ...(appImage === undefined ? {} : { appImage }),
      ...(dataHome === undefined ? {} : { dataHome }),
      operation,
    })
    const result = operation === 'inspect'
      ? await inspectFileCommand(opts)
      : operation === 'install'
        ? await installFileCommand(opts, expected!)
        : await removeFileCommand(opts, expected!)
    return {
      ...result,
      occupied: result.kind !== 'missing',
      ...(opts.registrationError === undefined ? {} : { registrationError: opts.registrationError }),
    }
  }

  private async inspect(): Promise<CommandState> {
    const state = await this.runOperation('inspect')
    if (state.registrationError) return state
    try {
      const lookup = this.options.shellLookup ?? defaultShellCommand
      return { ...state, ...await lookup() }
    } catch {
      // A custom login shell can fail or wait for interaction; its output is not a diagnostic.
      return { ...state, selectionUnknown: true }
    }
  }

  private async run(): Promise<void> {
    const messages = this.options.messages()
    if (!this.options.isPackaged) {
      await this.options.show({
        type: 'info',
        title: messages.cliCommandTitle,
        message: messages.cliCommandInstallApp,
        buttons: [messages.cliCommandClose],
        noLink: true,
      })
      return
    }
    if (this.options.isInstalling()) {
      await this.options.show({
        type: 'info',
        title: messages.cliCommandTitle,
        message: messages.cliCommandUpdating,
        buttons: [messages.cliCommandClose],
        noLink: true,
      })
      return
    }
    try {
      await this.options.waitForRegistration?.()
      if (this.options.isQuitting()) return
      const state = await this.inspect()
      if (this.options.isQuitting()) return
      const appImage = this.options.appImage()
      let operation: 'install' | 'remove' | undefined
      if (state.registrationError) {
        this.options.warn?.(`Cannot read the AppImage launcher link: ${state.registrationError} ${state.launcher}`)
        const detail = state.registrationError === 'EINVAL'
          ? format(messages.cliCommandEntryOccupied, state.launcher)
          : messages.cliCommandRestoreEntry
        const choice = await this.options.show({
          type: 'warning',
          title: messages.cliCommandTitle,
          message: messages.cliCommandRegistration,
          detail,
          buttons: state.managed ? [messages.cliCommandClose, messages.cliCommandRemove] : [messages.cliCommandClose],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        })
        if (state.managed && choice.response === 1) operation = 'remove'
      } else {
        const choice = await this.options.show(presentCommandManagement({
          ...state,
          ...(appImage ? { appImage } : {}),
        }, messages))
        if (state.managed) {
          if (choice.response === 1) operation = 'install'
          if (choice.response === 2) operation = 'remove'
        } else if (choice.response === 0) {
          operation = 'install'
        }
      }
      if (this.options.isQuitting() || operation === undefined) return
      const ownsSelection = state.managed
        && (state.activeCommand === undefined || sameCommand(state.activeCommand, state.destination))
      if (operation === 'install' && (state.selectionUnknown || (!ownsSelection && (state.occupied || state.activeCommand !== undefined)))) {
        const confirmation = await this.options.show({
          type: 'warning',
          title: messages.cliCommandTitle,
          message: messages.cliCommandSwitch,
          detail: `${state.selectionUnknown
            ? messages.cliCommandSelectionUnknown
            : format(messages.cliCommandSelected, state.activeCommand ?? state.destination)}\n\n${messages.cliCommandPreserve}`,
          buttons: [messages.cliCommandContinue, messages.cancel],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        })
        if (confirmation.response !== 0 || this.options.isQuitting()) return
      }
      const result = await this.runOperation(operation, state.fingerprint)
      if (this.options.isQuitting()) return
      const current = await this.inspect()
      if (this.options.isQuitting()) return
      const shadowed = current.activeCommand !== undefined && !sameCommand(current.activeCommand, current.destination)
      await this.options.show({
        type: shadowed && operation === 'install' ? 'warning' : 'info',
        title: messages.cliCommandTitle,
        message: operation === 'remove' ? messages.cliCommandRemoved : messages.cliCommandInstalled,
        detail: [
          operation === 'install'
            ? messages.cliCommandNewTerminal
            : state.backup !== undefined && state.managed
              ? messages.cliCommandPreviousRestored
              : messages.cliCommandOtherKept,
          ...(operation === 'install' && !current.activeCommand ? [messages.cliCommandPathHint] : []),
          ...(shadowed && operation === 'install' && current.activeCommand !== undefined
            ? [
              format(messages.cliCommandLocation, current.destination),
              format(messages.cliCommandSelected, current.activeCommand),
              messages.cliCommandShadowed,
            ]
            : []),
          ...(current.selectionUnknown && operation === 'install' ? [messages.cliCommandSelectionUnknown] : []),
          ...(result.preservedBackup === undefined ? [] : [format(messages.cliCommandBackupKept, result.preservedBackup)]),
        ].join('\n\n'),
        buttons: [messages.cliCommandClose],
        noLink: true,
      })
    } catch (error) {
      if (this.options.isQuitting()) return
      const code = error instanceof CommandInstallationError ? error.code : 'EIO'
      if (code === 'ECANCELED') return
      if (error instanceof CommandInstallationError && (code === 'ELAUNCHERCONFLICT' || code === 'ENOREGISTRATION')) {
        this.options.warn?.(`AppImage launcher changed during command installation: ${code} ${error.message}`)
        await this.options.show({
          type: 'warning',
          title: messages.cliCommandTitle,
          message: messages.cliCommandRegistration,
          detail: code === 'ELAUNCHERCONFLICT' ? format(messages.cliCommandEntryOccupied, error.message) : messages.cliCommandRestoreEntry,
          buttons: [messages.acknowledge],
          cancelId: 0,
          noLink: true,
        })
        return
      }
      if (code === 'EIMAGECONFLICT') {
        await this.options.show({
          type: 'warning',
          title: messages.cliCommandTitle,
          message: messages.cliCommandImageConflict,
          detail: messages.cliCommandMoveImage,
          buttons: [messages.acknowledge],
          cancelId: 0,
          noLink: true,
        })
        return
      }
      await this.options.show({
        type: 'error',
        title: messages.cliCommandTitle,
        message: code === 'ESTALE'
          ? messages.cliCommandChanged
          : code === 'EOWNERSHIP'
            ? messages.cliCommandOwnershipError
            : messages.cliCommandFailed,
        detail: error instanceof Error ? error.message : String(error),
        buttons: [messages.cliCommandClose],
        noLink: true,
      })
    }
  }
}

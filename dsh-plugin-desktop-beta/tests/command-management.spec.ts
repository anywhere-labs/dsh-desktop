import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MessageBoxOptions } from 'electron'
import { afterEach, expect, it } from 'vitest'
import { DesktopCommandManager, presentCommandManagement } from '../src/command-management.ts'
import { resolveDesktopLocale } from '../src/menu-locale.ts'

const roots: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('formats install, broken, and shadowed command management dialogs', () => {
  const messages = resolveDesktopLocale('zh').messages
  const notInstalled = presentCommandManagement({ managed: false, available: false, destination: '/home/u/.local/bin/dsh' }, messages)
  expect(notInstalled.message).toBe(messages.cliCommandNotInstalled)
  expect(notInstalled.buttons).toEqual([messages.cliCommandInstall, messages.cancel])

  const shadowed = presentCommandManagement({
    managed: true,
    available: true,
    destination: '/home/u/.local/bin/dsh',
    activeCommand: '/usr/local/bin/dsh',
    appImage: '/home/u/Apps/DSH.AppImage',
  }, messages)
  expect(shadowed.type).toBe('warning')
  expect(shadowed.detail).toContain(messages.cliCommandShadowed)
  expect(shadowed.detail).toContain('/home/u/Apps/DSH.AppImage')
  expect(shadowed.buttons).toEqual([messages.cliCommandClose, messages.cliCommandRepair, messages.cliCommandRemove])
})

it('installs and removes ~/.local/bin/dsh through dialog responses and guards unpackaged/updating states', async () => {
  const root = tempDir('dsh-cmd-mgr-')
  const home = join(root, 'home')
  const launcher = join(root, 'dsh-desktop-beta')
  mkdirSync(home, { recursive: true })
  writeFileSync(launcher, '#!/bin/sh\nexit 0\n')
  chmodSync(launcher, 0o755)
  const messages = resolveDesktopLocale('en').messages

  const dialogs: MessageBoxOptions[] = []
  let responses: number[] = [0]
  const manager = new DesktopCommandManager({
    home: () => home,
    execPath: () => launcher,
    appImage: () => undefined,
    isPackaged: true,
    isInstalling: () => false,
    isQuitting: () => false,
    messages: () => messages,
    shellLookup: async () => ({}),
    show: async (options) => {
      dialogs.push(options)
      return { response: responses.shift() ?? 0, checkboxChecked: false }
    },
  })

  // Install flow.
  await manager.show()
  const dest = join(home, '.local', 'bin', 'dsh')
  expect(readFileSync(dest, 'utf8')).toContain(launcher)
  expect(dialogs[0]?.message).toBe(messages.cliCommandNotInstalled)
  expect(dialogs[1]?.message).toBe(messages.cliCommandInstalled)

  // Remove flow (index 2 = Remove).
  dialogs.length = 0
  responses = [2]
  await manager.show()
  expect(dialogs[0]?.message).toBe(messages.cliCommandInstalled)
  expect(dialogs[1]?.message).toBe(messages.cliCommandRemoved)

  // Unpackaged guard.
  dialogs.length = 0
  const devManager = new DesktopCommandManager({
    home: () => home,
    execPath: () => launcher,
    appImage: () => undefined,
    isPackaged: false,
    isInstalling: () => false,
    isQuitting: () => false,
    messages: () => messages,
    show: async (options) => { dialogs.push(options); return { response: 0, checkboxChecked: false } },
  })
  await devManager.show()
  expect(dialogs[0]?.message).toBe(messages.cliCommandInstallApp)

  // Updating guard.
  dialogs.length = 0
  const updatingManager = new DesktopCommandManager({
    home: () => home,
    execPath: () => launcher,
    appImage: () => undefined,
    isPackaged: true,
    isInstalling: () => true,
    isQuitting: () => false,
    messages: () => messages,
    show: async (options) => { dialogs.push(options); return { response: 0, checkboxChecked: false } },
  })
  await updatingManager.show()
  expect(dialogs[0]?.message).toBe(messages.cliCommandUpdating)
})

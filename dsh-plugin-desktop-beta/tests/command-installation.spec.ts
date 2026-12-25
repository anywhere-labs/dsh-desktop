import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
  CommandInstallationError,
  inspectFileCommand,
  installFileCommand,
  removeFileCommand,
} from '../src/command-installation.ts'
import { appImageLaunchPath } from '../src/linux-appimage-entry.ts'
import { linuxCommandOptions } from '../src/linux-command.ts'

const roots: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('installs, repairs, replaces with backup, and restores the previous command on removal', async () => {
  const root = tempDir('dsh-cmd-install-')
  const home = join(root, 'home')
  const binDir = join(home, '.local', 'bin')
  const launcher = join(root, 'opt', 'dsh-desktop-beta')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(join(root, 'opt'), { recursive: true })
  writeFileSync(launcher, '#!/bin/sh\nexit 0\n')
  chmodSync(launcher, 0o755)

  // Seed a pre-existing user command.
  const destination = join(binDir, 'dsh')
  writeFileSync(destination, '#!/bin/sh\necho old-dsh\n')
  chmodSync(destination, 0o755)

  const options = await linuxCommandOptions({ home, execPath: launcher, operation: 'inspect' })
  expect(options.script).toContain(`exec "$launcher" dsh "$@"`)
  const initial = await inspectFileCommand(options)
  expect(initial.managed).toBe(false)
  expect(initial.kind).toBe('file')

  // Reject stale fingerprint.
  await expect(installFileCommand(options, '0'.repeat(64))).rejects.toMatchObject({ code: 'ESTALE' })

  // Install replaces existing command and records a backup.
  const installed = await installFileCommand(options, initial.fingerprint)
  expect(installed.managed).toBe(true)
  expect(installed.available).toBe(true)
  expect(installed.backup).toBeDefined()
  expect(readFileSync(destination, 'utf8')).toContain(launcher)

  // Remove restores the original user command and deletes the receipt.
  const removed = await removeFileCommand(options, installed.fingerprint)
  expect(removed.managed).toBe(false)
  expect(readFileSync(destination, 'utf8')).toContain('echo old-dsh')
  expect(existsSync(join(binDir, '.dsh-desktop-command.json'))).toBe(false)
})

it('refuses to overwrite when the receipt is tampered or the AppImage occupies ~/.local/bin/dsh', async () => {
  const root = tempDir('dsh-cmd-guard-')
  const home = join(root, 'home')
  const dataHome = join(root, 'data')
  const binDir = join(home, '.local', 'bin')
  mkdirSync(binDir, { recursive: true })
  const dshSlot = join(binDir, 'dsh')
  writeFileSync(dshSlot, 'appimage-binary')
  chmodSync(dshSlot, 0o755)

  const launch = appImageLaunchPath(dataHome)
  mkdirSync(join(dataHome, 'dsh-desktop-beta'), { recursive: true })
  symlinkSync(dshSlot, launch)

  const options = await linuxCommandOptions({ home, execPath: '/tmp/mount/app', appImage: dshSlot, dataHome, operation: 'inspect' })
  await expect(inspectFileCommand(options)).rejects.toThrow(CommandInstallationError)
  await expect(inspectFileCommand(options)).rejects.toMatchObject({ code: 'EIMAGECONFLICT' })

  // Tampered receipt fails with EOWNERSHIP.
  const otherLauncher = join(root, 'other')
  writeFileSync(otherLauncher, '#!/bin/sh\n')
  chmodSync(otherLauncher, 0o755)
  writeFileSync(join(binDir, '.dsh-desktop-command.json'), '{not-json')
  const debOpts = await linuxCommandOptions({ home, execPath: otherLauncher, operation: 'inspect' })
  await expect(inspectFileCommand(debOpts)).rejects.toMatchObject({ code: 'EOWNERSHIP' })
})

it('checks the persistent launch symlink for AppImage invocations', async () => {
  const root = tempDir('dsh-cmd-appimage-')
  const home = join(root, 'home')
  const dataHome = join(root, 'data')
  const image = join(root, 'DSH.AppImage')
  const inspectMissing = await linuxCommandOptions({ home, execPath: '/tmp/mount/app', appImage: image, dataHome, operation: 'inspect' })
  expect(inspectMissing.registrationError).toBe('ENOENT')
  await expect(linuxCommandOptions({ home, execPath: '/tmp/mount/app', appImage: image, dataHome, operation: 'install' }))
    .rejects.toMatchObject({ code: 'ENOREGISTRATION' })
})

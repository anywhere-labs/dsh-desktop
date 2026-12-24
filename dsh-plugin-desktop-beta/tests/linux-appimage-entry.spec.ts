import { chmodSync, existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  APPIMAGE_ENTRY_MARKER,
  adoptMovedAppImage,
  appImageDataHome,
  appImageLaunchPath,
  installLinuxAppImageEntry,
} from '../src/linux-appimage-entry.ts'

const roots: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('resolves XDG_DATA_HOME when absolute and falls back to ~/.local/share', () => {
  expect(appImageDataHome('/home/alice', {})).toBe('/home/alice/.local/share')
  expect(appImageDataHome('/home/alice', { XDG_DATA_HOME: 'relative/share' })).toBe('/home/alice/.local/share')
  expect(appImageDataHome('/home/alice', { XDG_DATA_HOME: '/custom/share' })).toBe('/custom/share')
})

it('writes the managed AppImage symlink, desktop entry with dsh:// scheme, pixmap icon, and refreshes database', async () => {
  const root = tempDir('dsh-appimage-entry-')
  const dataHome = join(root, 'data')
  const image = join(root, 'Apps', 'DSH$Beta "100%".AppImage')
  const iconSource = join(root, 'icon.png')
  writeFileSync(iconSource, 'png-bytes')
  const refresh = vi.fn(async () => {})

  await installLinuxAppImageEntry({
    dataHome,
    image,
    desktopId: 'dsh-desktop-beta.desktop',
    iconSource,
    refresh,
  })

  const launch = appImageLaunchPath(dataHome)
  expect(readlinkSync(launch)).toBe(image)
  expect(readFileSync(join(dataHome, 'pixmaps', 'dsh-desktop-beta.png'), 'utf8')).toBe('png-bytes')
  const entryPath = join(dataHome, 'applications', 'dsh-desktop-beta.desktop')
  const entry = readFileSync(entryPath, 'utf8')
  expect(entry).toContain(`Exec=/usr/bin/env -- "${launch}" %u\n${APPIMAGE_ENTRY_MARKER}`)
  expect(entry).toContain(`Icon=${join(dataHome, 'pixmaps', 'dsh-desktop-beta.png')}`)
  expect(entry).toContain('MimeType=x-scheme-handler/dsh;')
  expect(refresh).toHaveBeenCalledWith(join(dataHome, 'applications'))

  // Preserves a user-owned desktop entry without the managed marker.
  const userEntry = '[Desktop Entry]\nName=Custom DSH\nExec=/usr/local/bin/custom %u\n'
  writeFileSync(entryPath, userEntry)
  await installLinuxAppImageEntry({ dataHome, image, desktopId: 'dsh-desktop-beta.desktop', iconSource, refresh })
  expect(readFileSync(entryPath, 'utf8')).toBe(userEntry)
})

it('adopts a moved AppImage only for the same version when the old path is gone and the new path is executable', async () => {
  const root = tempDir('dsh-appimage-move-')
  const dataHome = join(root, 'data')
  const oldImage = join(root, 'old.AppImage')
  const newImage = join(root, 'new.AppImage')
  const iconSource = join(root, 'icon.png')
  writeFileSync(oldImage, 'old')
  writeFileSync(newImage, 'new')
  chmodSync(newImage, 0o755)
  writeFileSync(iconSource, 'png')
  await installLinuxAppImageEntry({ dataHome, image: oldImage, desktopId: 'dsh-desktop-beta.desktop', iconSource, refresh: async () => {} })

  const env: NodeJS.ProcessEnv = { APPIMAGE: oldImage }
  // Still refuses while the original path exists.
  expect(await adoptMovedAppImage(dataHome, '2.0.25-beta.1', { appVersion: '2.0.25-beta.1', appImagePath: newImage }, env)).toBe(false)
  expect(env.APPIMAGE).toBe(oldImage)

  rmSync(oldImage)
  expect(existsSync(oldImage)).toBe(false)
  // Refuses mismatched version.
  expect(await adoptMovedAppImage(dataHome, '2.0.25-beta.1', { appVersion: '2.0.24-beta.1', appImagePath: newImage }, env)).toBe(false)
  expect(env.APPIMAGE).toBe(oldImage)

  // Succeeds when old path is gone, version matches, and target is executable.
  expect(await adoptMovedAppImage(dataHome, '2.0.25-beta.1', { appVersion: '2.0.25-beta.1', appImagePath: newImage }, env)).toBe(true)
  expect(env.APPIMAGE).toBe(newImage)
  expect(readlinkSync(appImageLaunchPath(dataHome))).toBe(newImage)
})

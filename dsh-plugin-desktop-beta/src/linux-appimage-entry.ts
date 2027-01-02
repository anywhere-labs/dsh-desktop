/** Per-user freedesktop integration for a directly launched AppImage. */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, readFile, readlink, rename, symlink, unlink, mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { DESKTOP_ENTRY_MARKER } from './installed-app-icon.ts'

export const APPIMAGE_ENTRY_MARKER = 'X-DSH-Desktop-Managed=true'
export const APPIMAGE_LAUNCH_DIR = 'dsh-desktop-beta'

/** Options for registering or updating a directly launched AppImage's freedesktop desktop entry. */
export interface InstallLinuxAppImageEntryOptions {
  readonly dataHome: string
  readonly image: string
  readonly desktopId: string
  readonly iconSource: string
  readonly templatePath?: string
  readonly refresh?: (applicationsDir: string) => Promise<void>
}

/** Resolve the user's XDG data directory (`XDG_DATA_HOME` when absolute, otherwise `~/.local/share`). */
export function appImageDataHome(home: string, env: Readonly<Record<string, string | undefined>>): string {
  const configured = env.XDG_DATA_HOME
  return configured && isAbsolute(configured) ? configured : join(home, '.local', 'share')
}

/** Return the persistent symlink path that points to the currently active AppImage. */
export function appImageLaunchPath(dataHome: string): string {
  return join(dataHome, APPIMAGE_LAUNCH_DIR, 'launch')
}

function defaultTemplate(desktopId: string): string {
  const wmClass = desktopId.replace(/\.desktop$/u, '')
  return `[Desktop Entry]
Name=DSH Desktop Beta
Exec=${wmClass} %u
Terminal=false
Type=Application
Icon=${wmClass}
StartupWMClass=${wmClass}
Comment=Agentic coding desktop for the DeepSeek Harness (Beta)
Categories=Development;
MimeType=x-scheme-handler/dsh;
`
}

function ensureDshMimeType(content: string): string {
  const lines = content.replace(/\r\n?/gu, '\n').split('\n')
  const index = lines.findIndex(line => /^MimeType\s*=/u.test(line.trim()))
  if (index >= 0) {
    const value = lines[index]!.slice(lines[index]!.indexOf('=') + 1)
    if (!value.split(';').map(entry => entry.trim()).includes('x-scheme-handler/dsh')) {
      const separator = value === '' || value.endsWith(';') ? '' : ';'
      lines[index] = `MimeType=${value}${separator}x-scheme-handler/dsh;`
    }
    return lines.join('\n')
  }
  const entryStart = lines.findIndex(line => line.trim() === '[Desktop Entry]')
  if (entryStart < 0) return content
  const nextGroup = lines.findIndex((line, i) => i > entryStart && line.trim().startsWith('['))
  const insertAt = nextGroup < 0 ? lines.length : nextGroup
  let end = insertAt
  while (end > entryStart + 1 && lines[end - 1]!.trim() === '') end--
  lines.splice(end, 0, 'MimeType=x-scheme-handler/dsh;')
  return lines.join('\n')
}

async function updateLaunch(dataHome: string, image: string): Promise<string> {
  if (!isAbsolute(image) || /[\r\n\0]/u.test(image)) {
    throw new TypeError('Invalid AppImage path for desktop registration')
  }
  if (!isAbsolute(dataHome) || /[\r\n\0]/u.test(dataHome)) {
    throw new TypeError('Invalid XDG data path for desktop registration')
  }
  const launch = appImageLaunchPath(dataHome)
  await mkdir(dirname(launch), { recursive: true })
  try {
    await symlink(image, launch)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    // The app owns this link even after a partial install; readlink rejects regular files with EINVAL.
    if (await readlink(launch) !== image) {
      const temporary = `${launch}.${randomUUID()}`
      await symlink(image, temporary)
      try { await rename(temporary, launch) } catch (renameError) { await unlink(temporary); throw renameError }
    }
  }
  return launch
}

/**
 * Point the per-user launch symlink at the running AppImage and refresh GIO's list of URI handlers.
 */
export async function installLinuxAppImageEntry(options: InstallLinuxAppImageEntryOptions): Promise<void> {
  const {
    dataHome,
    image,
    desktopId,
    iconSource,
    templatePath,
    refresh = async (directory) => {
      await promisify(execFile)('update-desktop-database', [directory], { env: scrubbedParentEnv(), timeout: 10_000 })
    },
  } = options
  const launch = await updateLaunch(dataHome, image)
  const entry = join(dataHome, 'applications', desktopId)
  const info = await lstat(entry).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  })
  if (info && !info.isFile()) return
  const previous = info ? await readFile(entry, 'utf8') : undefined
  if (previous !== undefined) {
    const lines = previous.split(/\r?\n/u)
    const managed = lines.includes(APPIMAGE_ENTRY_MARKER) || lines.some(line => line.startsWith(`${DESKTOP_ENTRY_MARKER}=`))
    if (!managed) return
  }
  let template: string
  if (templatePath !== undefined) {
    try {
      template = await readFile(templatePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      template = defaultTemplate(desktopId)
    }
  } else {
    template = defaultTemplate(desktopId)
  }
  if (!/^Exec=.+$/mu.test(template)) {
    throw new Error('AppImage desktop entry is missing Exec')
  }
  const executable = launch.replace(/["$`\\]/gu, '\\$&').replaceAll('\\', '\\\\').replaceAll('%', '%%')
  const execLine = `Exec=/usr/bin/env -- "${executable}" %u`
  const iconPath = join(dataHome, 'pixmaps', 'dsh-desktop-beta.png')
  const iconValue = iconPath.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
  // GIO resolves the first Exec token before expanding %% in launcher paths.
  let content = template
    .replace(/^Icon=.+$/mu, () => `Icon=${iconValue}`)
    .replace(/^Exec=.+$/mu, () => `${execLine}\n${APPIMAGE_ENTRY_MARKER}`)
  if (!/^Icon=/mu.test(content)) content = content.replace(/^\[Desktop Entry\]/mu, `[Desktop Entry]\nIcon=${iconValue}`)
  content = ensureDshMimeType(content)
  if (!content.endsWith('\n')) content += '\n'
  await writeFileAtomic(iconPath, await readFile(iconSource), { mode: 0o644 })
  if (previous !== content) await writeFileAtomic(entry, content, { mode: 0o644 })
  await refresh(dirname(entry))
}

/**
 * Adopt a same-build move only after the original path disappears.
 * @returns true when the symlink and environment APPIMAGE path were updated.
 */
export async function adoptMovedAppImage(
  dataHome: string,
  version: string,
  data: unknown,
  environment: NodeJS.ProcessEnv,
): Promise<boolean> {
  const current = environment.APPIMAGE
  if (!current || !isAbsolute(current) || !data || typeof data !== 'object'
    || !('appVersion' in data) || data.appVersion !== version || !('appImagePath' in data)) return false
  const image = data.appImagePath
  if (typeof image !== 'string' || image === current || !isAbsolute(image) || /[\r\n\0]/u.test(image)) return false
  try {
    await lstat(current)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (!(await lstat(image)).isFile()) return false
  await access(image, constants.X_OK)
  await updateLaunch(dataHome, image)
  environment.APPIMAGE = image
  return true
}

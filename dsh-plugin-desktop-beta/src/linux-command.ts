/** A user-installed Linux `dsh` wrapper invoking `<launcher> dsh "$@"` via `src/dsh-command.ts`. */
import { readlink } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { CommandInstallationError, type FileCommandInstallation } from './command-installation.ts'
import { appImageDataHome, appImageLaunchPath } from './linux-appimage-entry.ts'

/** Inputs for resolving the Linux `~/.local/bin/dsh` launcher options. */
export interface LinuxCommandOptionsInput {
  readonly home: string
  readonly execPath: string
  readonly appImage?: string
  readonly dataHome?: string
  readonly operation: 'inspect' | 'install' | 'remove'
}

/**
 * Build the POSIX wrapper script for both AppImage (via the persistent launch symlink) and `.deb` (`execPath`).
 * Reuses `src/dsh-command.ts`'s `<app> dsh …` `execve` entry without relying on `setsid`, `setpriv`, or `--appimage-mount`.
 */
export async function linuxCommandOptions(
  input: LinuxCommandOptionsInput,
): Promise<FileCommandInstallation & { readonly registrationError?: 'ENOENT' | 'EINVAL' }> {
  const { home, execPath, appImage, dataHome, operation } = input
  let launcher: string
  let registrationError: 'ENOENT' | 'EINVAL' | undefined
  if (appImage !== undefined && appImage !== '') {
    const data = appImageDataHome(home, dataHome === undefined ? {} : { XDG_DATA_HOME: dataHome })
    launcher = appImageLaunchPath(data)
    let target: string | undefined
    if (operation !== 'remove') {
      try {
        target = await readlink(launcher)
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'EINVAL'))) throw error
        registrationError = error.code
        if (operation === 'install') {
          throw new CommandInstallationError(error.code === 'EINVAL' ? 'ELAUNCHERCONFLICT' : 'ENOREGISTRATION', launcher)
        }
      }
    }
    if (operation === 'install' && (!isAbsolute(appImage) || target !== appImage)) {
      throw new CommandInstallationError('ESTALE', 'The desktop entry does not point to this AppImage.')
    }
  } else {
    if (!isAbsolute(execPath) || /[\r\n\0]/u.test(execPath)) {
      throw new CommandInstallationError('ENOENT', 'The installed executable path is unavailable.')
    }
    launcher = execPath
  }
  const script = `#!/bin/sh
launcher='${launcher.replaceAll("'", "'\\''")}'
if [ ! -x "$launcher" ]; then
  echo 'dsh: DSH Desktop Beta launcher unavailable. Launch DSH Desktop Beta from its new location or repair the command.' >&2
  exit 127
fi
exec "$launcher" dsh "$@"
`
  return {
    destination: join(home, '.local', 'bin', 'dsh'),
    launcher,
    script,
    ...(registrationError === undefined ? {} : { registrationError }),
  }
}

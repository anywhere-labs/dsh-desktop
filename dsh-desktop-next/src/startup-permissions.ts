/** Messages only: never change permissions, replace credentials or select a different home. */
type Language = 'zh' | 'en'

/** Normal startup can fail before the recovery renderer or even the log directory exists. */
export function electronDataError(error: unknown, directory: string, language: Language): { title: string; message: string } | undefined {
  if (!(error instanceof Error) || !('code' in error)) return
  const { code } = error
  if (code !== 'EPERM' && code !== 'EACCES') return
  const detail = `${directory}\n${code}`
  return language === 'zh'
    ? { title: '无法访问桌面数据目录', message: `无法创建或访问以下目录：\n${detail}\n\n请检查当前 Windows 帐户能否在父目录中创建文件和文件夹，并读写此目录。恢复权限后重新启动。无需删除原有数据。` }
    : { title: 'Cannot access desktop data', message: `Could not create or access this directory:\n${detail}\n\nCheck that your Windows account can create files and folders in the parent directory and read and write this directory. Restore access and restart. You do not need to delete your data.` }
}

/** The recovery log may contain a previous run. Never echo log lines or infer a cause from an auth error alone. */
export function loginStorageHint(failure: string, logs: string, language: Language): string | undefined {
  if (!failure.includes('Desktop Host authentication failed') &&
      !failure.includes('No Host authentication provider offers a sign-in address')) return
  const start = logs.lastIndexOf('[desktop] host.start.start')
  if (start < 0 || start < logs.lastIndexOf('[electron] run.start')) return
  const attempt = logs.slice(start)
  if (/(?:EPERM|EACCES)[^\r\n]*\.credentials\.yaml\.lock\b/u.test(attempt)) {
    return language === 'zh'
      ? '无法创建登录锁文件。请检查当前帐户能否在数据目录中创建和删除临时文件，然后重启。无需删除凭据。'
      : 'The login lock file could not be created. Check that your account can create and remove temporary files in the data directory, then restart. Do not delete your credentials.'
  }
  if (attempt.includes('TOKEN_LOGIN_WRITE_UNAVAILABLE')) {
    return language === 'zh'
      ? '无法保存登录状态。请检查磁盘空间，以及当前帐户能否写入数据目录并更新其中的 .credentials.yaml 文件，然后重启。'
      : 'Login state could not be saved. Check free disk space and whether your account can write to the data directory and update .credentials.yaml there, then restart.'
  }
}

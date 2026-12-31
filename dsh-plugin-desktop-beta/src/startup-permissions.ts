/** Messages only: never change permissions, replace credentials or select a different home. */
type Language = 'zh' | 'en'

/** The recovery log may contain a previous run. Never echo log lines or infer a cause from an auth error alone. */
export function loginStorageHint(failure: string, logs: string, language: Language): string | undefined {
  if (!failure.includes('Desktop Host authentication failed') &&
      !failure.includes('Desktop Host login storage unavailable') &&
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

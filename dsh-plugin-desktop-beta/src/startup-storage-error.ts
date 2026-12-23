/**
 * Native guidance for data-directory initialization failures and shared
 * filesystem permission error helpers.
 */
import { DATA_DIRECTORY_VARIABLE, type DataDirectorySource } from './data-directory.ts'
import { maskSecrets } from './mask-secrets.ts'
import { SAFE_ARGUMENT } from './relaunch.ts'

const PERMISSION_OR_READONLY_CODES = new Set(['EPERM', 'EACCES', 'EROFS'])
const MAX_CAUSE_DEPTH = 5

/**
 * Extract a filesystem or Node error code from an error or its cause chain.
 * @param error - thrown value to inspect.
 * @returns string error code when present, otherwise undefined.
 */
export function errorCodeOf(error: unknown): string | undefined {
  let current: unknown = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && typeof current === 'object' && current !== null; depth++) {
    if ('code' in current && typeof current.code === 'string' && current.code !== '') return current.code
    current = 'cause' in current ? current.cause : undefined
  }
  return undefined
}

/**
 * Return whether an error or its cause chain indicates a permission or read-only filesystem failure.
 * @param error - thrown value to inspect.
 * @returns true for EPERM, EACCES, or EROFS.
 */
export function isPermissionOrReadOnlyError(error: unknown): boolean {
  const code = errorCodeOf(error)
  return code !== undefined && PERMISSION_OR_READONLY_CODES.has(code)
}

/** Inputs used to build the startup dialog when `electron-user-data` cannot be created or accessed. */
export interface ElectronUserDataDialogInput {
  readonly home: string
  readonly directory: string
  readonly dataSource: DataDirectorySource
  readonly error: unknown
  readonly language: 'zh' | 'en'
  readonly safeArgument?: string
  readonly envVariable?: string
}

/** Text for the native startup error box shown when Electron user data cannot be initialized. */
export interface ElectronUserDataDialog {
  readonly title: string
  readonly message: string
  readonly detail: string
}

function dataSourceLabel(source: DataDirectorySource, t: (zh: string, en: string) => string): string {
  if (source === 'desktop') return t('应用内设置', 'in-app setting')
  if (source === 'environment') return t('环境变量', 'environment variable')
  return t('默认路径', 'default path')
}

/**
 * Build a non-destructive native error message when `electron-user-data` cannot be initialized
 * inside the active data directory.
 * @param input - active data directory, failing subdirectory, error, and language.
 * @returns localized title, summary message, and recovery details.
 */
export function electronUserDataDialog(input: ElectronUserDataDialogInput): ElectronUserDataDialog {
  const t = (zh: string, en: string): string => input.language === 'zh' ? zh : en
  const safeArgument = input.safeArgument ?? SAFE_ARGUMENT
  const envVariable = input.envVariable ?? DATA_DIRECTORY_VARIABLE
  const rawError = maskSecrets(input.error instanceof Error ? input.error.message : String(input.error))
  const code = errorCodeOf(input.error)
  const errorLine = code !== undefined && !rawError.includes(code) ? `${code}: ${rawError}` : rawError
  const permission = isPermissionOrReadOnlyError(input.error)
  const affected = permission
    ? t('受影响的操作：无法创建或访问 Electron 用户数据目录（electron-user-data），应用不会自动提权、修改目录权限、清空凭证或切换到空目录。',
      'Affected operation: could not create or access the Electron user data folder (electron-user-data). The app will not elevate privileges, relax directory permissions, clear credentials, or switch to an empty directory.')
    : t('受影响的操作：无法初始化 Electron 用户数据目录（electron-user-data），应用不会修改目录权限、清空凭证或切换到空目录。',
      'Affected operation: could not initialize the Electron user data folder (electron-user-data). The app will not relax directory permissions, clear credentials, or switch to an empty directory.')
  const steps = [
    t('恢复步骤：', 'Recovery steps:'),
    t('• 检查当前账户对上述数据目录及其文件是否拥有写入权限（例如目录此前是否被管理员账户创建或修改、被设为只读，或被安全软件拦截）。请勿直接删除现有凭证或重置目录。',
      '• Check that the current user account has write permission to the data directory and its files (for example, if it was created or modified with administrator rights, marked read-only, or blocked by security software). Do not delete existing credentials or reset the directory blindly.'),
    t(`• 如需在不读取或修改现有数据的前提下临时启动，可附带 ${safeArgument} 参数启动。`,
      `• To start temporarily without reading or modifying existing data, launch with ${safeArgument}.`),
    t(`• 如需使用其他位置，可将环境变量 ${envVariable} 设为另一个可写的数据目录后再启动。`,
      `• To use another location, set ${envVariable} to another writable data directory and start again.`),
  ]
  return {
    title: t('DSH Desktop Beta 无法启动', 'DSH Desktop Beta cannot start'),
    message: t('无法在当前数据目录中初始化 electron-user-data，DSH Desktop Beta 即将退出。',
      'Could not initialize electron-user-data in the current data directory, so DSH Desktop Beta will quit.'),
    detail: [
      t(`当前数据目录（${dataSourceLabel(input.dataSource, t)}）：${input.home}`,
        `Current data directory (${dataSourceLabel(input.dataSource, t)}): ${input.home}`),
      t(`失败位置：${input.directory}`, `Failed path: ${input.directory}`),
      affected,
      t(`错误详情：${errorLine}`, `Error details: ${errorLine}`),
      steps.join('\n'),
    ].join('\n\n'),
  }
}

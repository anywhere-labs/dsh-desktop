import type { MenuItemConstructorOptions } from 'electron'

/**
 * Built-in Desktop languages: the native-menu copy, and the quit confirmation in upstream Desktop's words with
 * this product's name, plus the question and button of the confirmations before a restart and an update.
 */
const en = { application: 'Application', edit: 'Edit', menuBar: 'Application menu',
  undo: 'Undo', redo: 'Redo', cut: 'Cut', copy: 'Copy', paste: 'Paste', delete: 'Delete', selectAll: 'Select All',
  view: 'View', reload: 'Reload', forceReload: 'Force Reload', toggleDevTools: 'Toggle Developer Tools',
  actualSize: 'Actual Size', zoomIn: 'Zoom In', zoomOut: 'Zoom Out', toggleFullScreen: 'Toggle Full Screen',
  window: 'Window', minimize: 'Minimize', close: 'Close',
  minimizeWindow: 'Minimize', toggleMaximize: 'Maximize or restore', closeWindow: 'Close', acknowledge: 'OK',
  cliCommandMenu: 'Manage dsh Command…',
  cliCommandTitle: 'Manage dsh Command',
  cliCommandAppImage: 'AppImage: {path}\n\nIf you move or rename the AppImage, launch it once from its new location.',
  cliCommandImageConflict: 'Cannot install the dsh command',
  cliCommandMoveImage: 'The AppImage is at ~/.local/bin/dsh. Move or rename it, then reopen the app.',
  cliCommandRegistration: 'The app launcher is unavailable.',
  cliCommandRestoreEntry: 'Restart the app and try again.',
  cliCommandEntryOccupied: 'The launcher path is occupied. Check {path}.',
  cliCommandPathHint: 'If dsh is not found, add ~/.local/bin to PATH.',
  cliCommandLocation: 'Install location: {path}',
  cliCommandSelected: 'Current dsh command: {path}',
  cliCommandTarget: 'Current launcher target: {path}',
  cliCommandShadowed: 'Another dsh takes precedence. Adjust your PATH or use the full installation path shown above.',
  cliCommandSelectionUnknown: 'Your shell command could not be verified. An alias or another dsh installation may take precedence.',
  cliCommandInstalled: 'The dsh command is installed.',
  cliCommandNotInstalled: 'Add the dsh command to your terminal.',
  cliCommandBroken: 'The dsh command needs repair.',
  cliCommandInstall: 'Install',
  cliCommandRepair: 'Repair',
  cliCommandRemove: 'Remove',
  cliCommandClose: 'Close',
  cliCommandSwitch: 'Switch to the dsh command included with this app?',
  cliCommandPreserve: 'An existing command will be preserved. Other installations and shell startup files will not be changed.',
  cliCommandContinue: 'Continue',
  cliCommandInstallApp: 'Run the packaged Linux application before managing the dsh command.',
  cliCommandUpdating: 'An update is being installed. Manage the command after installation finishes.',
  cliCommandNewTerminal: 'Open a new terminal and run dsh --version.',
  cliCommandRemoved: 'dsh command registration removed.',
  cliCommandPreviousRestored: 'The previous launcher has been restored.',
  cliCommandOtherKept: 'Other command installations have been left in place.',
  cliCommandBackupKept: 'A previous launcher is preserved at: {path}',
  cliCommandChanged: 'The command or PATH changed while this dialog was open. Open Manage dsh Command again to review the current state.',
  cliCommandOwnershipError: 'The command registration or backup changed. No unrelated command was removed.',
  cliCommandFailed: 'The command could not be updated. Check that the application is installed and the destination is writable, then retry.',
  aboutProduct: 'DSH Desktop Beta', quit: 'Quit', cancel: 'Cancel', quitTitle: 'Quit DSH Desktop Beta?',
  quitActiveTasks: 'Running tasks will be interrupted.',
  quitScheduledTasks: 'Scheduled tasks will not run while the app is closed.',
  quitActiveAndScheduledTasks: 'Running tasks will be interrupted, and scheduled tasks will not run while the app is closed.',
  quitAndRestart: 'Quit and Restart', quitAndRestartTitle: 'Quit and restart DSH Desktop Beta?',
  installAndRestart: 'Install and Restart', installAndRestartTitle: 'Install the update and restart DSH Desktop Beta?' }
const zh: typeof en = { application: '应用', edit: '编辑', menuBar: '应用菜单',
  undo: '撤销', redo: '重做', cut: '剪切', copy: '复制', paste: '粘贴', delete: '删除', selectAll: '全选',
  view: '查看', reload: '重新加载', forceReload: '强制重新加载', toggleDevTools: '切换开发者工具',
  actualSize: '实际大小', zoomIn: '放大', zoomOut: '缩小', toggleFullScreen: '切换全屏',
  window: '窗口', minimize: '最小化', close: '关闭',
  minimizeWindow: '最小化', toggleMaximize: '最大化或还原', closeWindow: '关闭', acknowledge: '好',
  cliCommandMenu: '管理 dsh 命令…',
  cliCommandTitle: '管理 dsh 命令',
  cliCommandAppImage: 'AppImage：{path}\n\n移动或重命名 AppImage 后，请从新位置启动一次应用。',
  cliCommandImageConflict: '无法安装 dsh 命令',
  cliCommandMoveImage: '当前 AppImage 占用了命令的安装位置 ~/.local/bin/dsh。请将 AppImage 移至其他位置或重命名，然后重新打开应用。',
  cliCommandRegistration: '应用启动入口不可用，无法安装或修复 dsh 命令。',
  cliCommandRestoreEntry: '请重新启动应用后重试。',
  cliCommandEntryOccupied: '启动入口被占用，请检查 {path}。',
  cliCommandPathHint: '如果找不到 dsh，请将 ~/.local/bin 加入 PATH。',
  cliCommandLocation: '安装位置：{path}',
  cliCommandSelected: '当前 dsh 命令：{path}',
  cliCommandTarget: '当前启动器目标：{path}',
  cliCommandShadowed: '另一个 dsh 的优先级更高。请调整 PATH 顺序，或使用上方安装位置的完整路径运行。',
  cliCommandSelectionUnknown: '无法确认 shell 中的命令。别名或另一个 dsh 安装可能具有更高优先级。',
  cliCommandInstalled: 'dsh 命令已安装。',
  cliCommandNotInstalled: '将 dsh 命令添加到终端。',
  cliCommandBroken: 'dsh 命令需要修复。',
  cliCommandInstall: '安装',
  cliCommandRepair: '修复',
  cliCommandRemove: '移除',
  cliCommandClose: '关闭',
  cliCommandSwitch: '切换到此应用提供的 dsh 命令？',
  cliCommandPreserve: '现有命令会被保留，不会修改其他安装或 shell 启动文件。',
  cliCommandContinue: '继续',
  cliCommandInstallApp: '请先运行打包后的 Linux 应用，再管理 dsh 命令。',
  cliCommandUpdating: '正在安装更新。请在安装完成后管理命令。',
  cliCommandNewTerminal: '打开新终端并运行 dsh --version。',
  cliCommandRemoved: '已移除 dsh 命令注册。',
  cliCommandPreviousRestored: '已恢复之前的启动器。',
  cliCommandOtherKept: '其他命令安装保持不变。',
  cliCommandBackupKept: '之前的启动器保留在：{path}',
  cliCommandChanged: '对话框打开期间命令或 PATH 已改变。请重新打开“管理 dsh 命令”检查当前状态。',
  cliCommandOwnershipError: '命令注册或备份已改变，未移除无关命令。',
  cliCommandFailed: '无法更新命令。请检查应用是否已安装、目标位置是否可写，然后重试。',
  aboutProduct: 'DSH Desktop Beta', quit: '退出', cancel: '取消', quitTitle: '退出 DSH Desktop Beta？',
  quitActiveTasks: '当前正在运行的任务将会中断',
  quitScheduledTasks: '应用关闭期间，定时任务不会运行',
  quitActiveAndScheduledTasks: '当前正在运行的任务将会中断，且应用关闭期间，定时任务不会运行',
  quitAndRestart: '退出并重启', quitAndRestartTitle: '退出并重启 DSH Desktop Beta？',
  installAndRestart: '安装并重启', installAndRestartTitle: '安装更新并重启 DSH Desktop Beta？' }

/** The copy of one built-in language. */
export type DesktopMessages = typeof en
/** One resolved built-in language. */
export interface DesktopLocale { readonly messages: DesktopMessages }

/** Follow the OS preference order, using the same primary-language match as the official frontend. */
export function preferredDesktopLocale(languages: readonly string[]): 'zh' | 'en' {
  for (const language of languages) {
    const primary = language.toLowerCase().replaceAll('_', '-').split('-')[0]
    if (primary === 'zh' || primary === 'en') return primary
  }
  return 'en'
}

export function resolveDesktopLocale(language: string): DesktopLocale {
  return { messages: language.toLowerCase().startsWith('zh') ? zh : en }
}

/**
 * Application-menu bars that Electron only localizes on macOS. On Linux the bare
 * `role` menus stay English, so expand them with the same bilingual copy Windows
 * already uses; macOS keeps the roles and the system-owned translations.
 */
export function roleApplicationMenuTemplate(appItems: MenuItemConstructorOptions[], language: string): MenuItemConstructorOptions[] {
  const application: MenuItemConstructorOptions = { label: 'DSH Desktop Beta', submenu: appItems }
  if (process.platform !== 'linux') return [application, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }]
  const { messages: m } = resolveDesktopLocale(language)
  return [
    application,
    { label: m.edit, submenu: [
      { role: 'undo', label: m.undo }, { role: 'redo', label: m.redo },
      { type: 'separator' },
      { role: 'cut', label: m.cut }, { role: 'copy', label: m.copy }, { role: 'paste', label: m.paste },
      { role: 'delete', label: m.delete },
      { type: 'separator' }, { role: 'selectAll', label: m.selectAll },
    ] },
    { label: m.view, submenu: [
      { role: 'reload', label: m.reload }, { role: 'forceReload', label: m.forceReload },
      { role: 'toggleDevTools', label: m.toggleDevTools },
      { type: 'separator' },
      { role: 'resetZoom', label: m.actualSize }, { role: 'zoomIn', label: m.zoomIn }, { role: 'zoomOut', label: m.zoomOut },
      { type: 'separator' }, { role: 'togglefullscreen', label: m.toggleFullScreen },
    ] },
    { label: m.window, submenu: [
      { role: 'minimize', label: m.minimize }, { role: 'close', label: m.close },
    ] },
  ]
}

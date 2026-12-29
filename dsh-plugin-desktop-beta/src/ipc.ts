export const IPC = {
  shortcutsInput: 'dsh-next:shortcuts-input', shortcutsCloseWindow: 'dsh-next:shortcuts-close-window',
  shortcutsGet: 'dsh-next:shortcuts-get', shortcutsEdit: 'dsh-next:shortcuts-edit',
  shortcutsChanged: 'dsh-next:shortcuts-changed', shortcutsRecording: 'dsh-next:shortcuts-recording',
  boot: 'dsh-next:boot', failed: 'dsh-next:failed', directory: 'dsh-next:directory',
  rendererStatus: 'dsh-next:renderer-status', rendererDiagnostic: 'dsh-next:renderer-diagnostic',
  diagnosticLevel: 'dsh-next:diagnostic-level',
  state: 'dsh-next:state', command: 'dsh-next:command',
  settingsOpen: 'dsh-next:settings-open', settingsTake: 'dsh-next:settings-take',
  browserLinks: 'dsh-next:browser-links',
  browserAcquire: 'dsh-next:browser-acquire', browserRelease: 'dsh-next:browser-release',
  browserOpenRequested: 'dsh-next:browser-open-requested',
  permissionQuery: 'dsh-next:permission-query', permissionRequest: 'dsh-next:permission-request', permissionSettings: 'dsh-next:permission-settings',
  material: 'dsh-next:material', windowFullscreen: 'dsh-next:window-fullscreen',
  locale: 'dsh-next:locale', localeRead: 'dsh-next:locale-read',
  nativeThemeSet: 'dsh-next:native-theme-set', windowsAppearance: 'dsh-next:windows-appearance', windowsMenu: 'dsh-next:windows-menu',
  linuxCaption: 'dsh-next:linux-caption', linuxMaximized: 'dsh-next:linux-maximized', terminalSelectAll: 'dsh-next:terminal-select-all',
  cloudSnapshot: 'dsh-next:cloud-snapshot', cloudChanged: 'dsh-next:cloud-changed',
  cloudRefresh: 'dsh-next:cloud-refresh', cloudDismiss: 'dsh-next:cloud-dismiss', cloudTrack: 'dsh-next:cloud-track',
  cloudAcceptBonus: 'dsh-next:cloud-accept-bonus',
  windowVisibility: 'dsh-next:window-visibility', windowVisibilityRead: 'dsh-next:window-visibility-read',
} as const
export const APP_URL = 'dsh-app://app/'
export const SHELL_URL = 'dsh-app://shell/index.html'
/** In-memory session partition that isolates shell UI documents from the application protocol. */
export const SHELL_PARTITION = 'dsh-shell'

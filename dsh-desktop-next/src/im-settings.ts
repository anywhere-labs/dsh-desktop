/** Editable fields on the IM bundle's three configuration pages. */
export const IM_SETTINGS_ROUTE = '/api/desktop/im-settings'
export const IM_ROWS = {
  'im-feishu': '@deepseek-ai/cordis-plugin-im-adapter-lark',
  'im-qq': '@deepseek-ai/cordis-plugin-im-adapter-qq',
  im: '@deepseek-ai/dsh-im',
} as const
export type ImRow = keyof typeof IM_ROWS
export interface SourceRule {
  id: string
  bot: string
  chats?: string[]
  users?: string[]
  writable: boolean
  store: 'all' | 'addressed'
}
export interface Dispatcher {
  agentPreset: string
  provider: string
  model: string
  cwd: string
}
export interface Routing {
  sources: SourceRule[]
  defaultDispatch: Dispatcher | null
}
export interface Adapter {
  appId: string
  inheritedId: boolean
  secretConfigured: boolean
  platform: 'feishu' | 'lark'
}
export interface ImSettings {
  revision: string
  values: Adapter | Routing
}

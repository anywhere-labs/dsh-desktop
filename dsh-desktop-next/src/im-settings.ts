import type { ImValue } from './im-options.ts'

/** Editable rows of the official IM bundle. */
export const IM_SETTINGS_ROUTE = '/api/desktop/im-settings'
export const IM_SHARED_SESSION_ROUTE = IM_SETTINGS_ROUTE + '/im/session'
export const IM_STATUS_ROUTE = IM_SETTINGS_ROUTE + '/status'
export const IM_ROWS = {
  'im-feishu': '@deepseek-ai/cordis-plugin-im-adapter-lark',
  'im-qq': '@deepseek-ai/cordis-plugin-im-adapter-qq',
  'im-session-commands': '@deepseek-ai/dsh-im-session-commands',
  im: '@deepseek-ai/dsh-im',
} as const
export type ImRow = keyof typeof IM_ROWS
export type ImBotRow = 'im-feishu' | 'im-qq'
export type ImBotConnection = 'disabled' | 'offline' | 'connecting' | 'online' | 'reconnecting'
export interface ImBotStatus {
  row: ImBotRow
  platform: 'feishu' | 'lark' | 'qq'
  botId?: string
  enabled: boolean
  configured: boolean
  connection: ImBotConnection
}
export interface ImOverviewStatus {
  bots: ImBotStatus[]
}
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
export type ImFormValues = Adapter | Routing | { commands: true }
export type SharedSessionAction = 'reset' | 'unarchive'
export interface SharedSessionState {
  sessionId: string
  archived: boolean
  running: boolean
  cwd?: string
  agentPreset?: string
}
export interface ImSettings {
  revision: string
  values: ImFormValues
  options: Record<string, ImValue>
  locked: string[]
  session?: SharedSessionState | null
}

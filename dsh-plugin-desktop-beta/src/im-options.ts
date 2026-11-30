// Literal options supported by the installed DSH IM bundle. Keep UI defaults and Host validation together.
import type { ImRow } from './im-settings.ts'

type Label = [zh: string, en: string]
export type ImValue = string | string[] | number | boolean
export interface ImOption {
  key: string
  label: Label
  initial?: ImValue
  choices?: [value: string, ...label: Label][]
  min?: number
  max?: number
  kind: 'flag' | 'choice' | 'list' | 'count' | 'text'
}
interface Group { label: Label; fields: ImOption[]; advanced?: boolean; dispatcher?: boolean }

const flag = (key: string, zh: string, en: string, initial: boolean): ImOption => ({ key, label: [zh, en], initial, kind: 'flag' })
const count = (key: string, zh: string, en: string, initial: number, min = 1, max?: number): ImOption =>
  ({ key, label: [zh, en], initial, min, max, kind: 'count' })
const list = (key: string, zh: string, en: string, initial?: string[]): ImOption => ({ key, label: [zh, en], initial, kind: 'list' })
const choice = (key: string, label: Label, initial: string, choices: ImOption['choices']): ImOption => ({ key, label, initial, choices, kind: 'choice' })
const ws = [
  count('ws.retryTimes', '初次连接重试次数', 'Initial connection retries', 6, 0),
  count('ws.retryInterval', '初次连接重试间隔（毫秒）', 'Initial retry interval (ms)', 5000, 0),
  count('ws.retryLazy', '断线重连间隔（毫秒）', 'Reconnect interval (ms)', 60000, 0),
]

export const IM_OPTIONS: Record<ImRow, Group[]> = {
  'im-qq': [
    { label: ['消息与回复', 'Messages and replies'], fields: [
      flag('sandbox', '使用 QQ 沙箱环境', 'Use the QQ sandbox', false),
      flag('markdown', '发送 Markdown 消息', 'Send Markdown messages', false),
      flag('keyboard', '附加交互按钮（需要 Markdown 和平台权限）', 'Attach buttons (requires Markdown and platform permission)', false),
      flag('stream', '单聊流式回复（桌面 QQ 可能无法显示）', 'Stream private replies (desktop QQ may not display them)', false),
      choice('linkPolicy', ['未获许可的链接', 'Unapproved links'], 'text', [['text', '仅显示文字', 'Show label only'], ['keep', '保留链接', 'Keep link']]),
    ] },
    { label: ['连接与被动回复限制', 'Connection and passive reply limits'], advanced: true, fields: [
      choice('transport', ['连接模式', 'Transport'], 'ws', [['ws', '接收网关事件', 'Receive gateway events'], ['none', '仅 REST', 'REST only']]),
      count('passive.groupWindowMs', '群聊回复窗口（毫秒）', 'Group reply window (ms)', 300000, 0),
      count('passive.c2cWindowMs', '单聊回复窗口（毫秒）', 'Private reply window (ms)', 3600000, 0),
      count('passive.groupReplies', '每条群聊消息的回复次数', 'Replies per group message', 5, 0),
      count('passive.c2cReplies', '每条单聊消息的回复次数', 'Replies per private message', 4, 0),
      count('passive.seqBase', '被动回复起始序号', 'Initial reply sequence number', 2, 0), ...ws,
    ] },
  ],
  'im-feishu': [
    { label: ['卡片与提及', 'Cards and mentions'], fields: [
      flag('cardStreaming', '流式更新同一张消息卡片', 'Stream updates to the same card', true),
      flag('callbacks', '接收卡片按钮回调', 'Receive card button actions', true),
      flag('allowAtAll', '允许提及所有人', 'Allow mentions of everyone', true),
    ] },
    { label: ['长连接与回调', 'Connection and callbacks'], advanced: true, fields: [
      count('callbackAnswerMs', '卡片回调等待时间（毫秒）', 'Card response timeout (ms)', 1500, 0, 2500), ...ws,
      count('ws.maxFrameBytes', '单帧上限（字节）', 'Maximum frame size (bytes)', 1048576),
      count('ws.maxFrameParts', '每条消息的分片上限', 'Maximum fragments per message', 128),
      count('ws.maxPendingFrames', '待重组消息上限', 'Maximum pending frames', 64),
      count('ws.maxPendingEvents', '待处理事件上限', 'Maximum pending events', 64),
      count('ws.frameTimeoutMs', '分片重组超时（毫秒）', 'Frame timeout (ms)', 30000),
    ] },
  ],
  im: [
    { label: ['共享会话行为', 'Shared session behavior'], dispatcher: true, fields: [
      choice('defaultDispatch.delivery', ['消息投递方式', 'Message delivery'], 'steer', [
        ['steer', '加入当前轮次', 'Steer the current turn'], ['followup', '排队开始新轮次', 'Queue a follow-up turn'],
        ['inject', '仅补充上下文', 'Inject context only'],
      ]),
      { key: 'defaultDispatch.prompt.text', label: ['会话提示词', 'Session instructions'], kind: 'text' },
      list('defaultDispatch.restrict.allow', '仅允许这些工具', 'Allow only these tools'),
      list('defaultDispatch.restrict.deny', '禁用的工具', 'Denied tools', []),
    ] },
    { label: ['会话输出与提示词顺序', 'Session output and prompt ordering'], advanced: true, dispatcher: true, fields: [
      { key: 'defaultDispatch.output', label: ['输出渲染器 ID', 'Output renderer ID'], initial: 'none', kind: 'text' },
      { key: 'defaultDispatch.prompt.name', label: ['提示词段名称', 'Prompt section name'], initial: 'im:dispatcher', kind: 'text' },
      count('defaultDispatch.prompt.order', '提示词段顺序', 'Prompt section order', 81, 0),
    ] },
    { label: ['媒体与工具', 'Media and tools'], advanced: true, fields: [
      flag('media.download', '下载接收的媒体', 'Download incoming media', true),
      count('media.maxBytes', '下载文件上限（字节）', 'Maximum download size (bytes)', 10485760),
      count('media.maxItems', '每条消息下载媒体数', 'Media items per message', 9, 1, 50),
      count('media.timeoutMs', '媒体下载超时（毫秒）', 'Download timeout (ms)', 30000),
      flag('media.source.file', '允许本地文件作为媒体来源', 'Allow local file media sources', false),
      flag('media.source.internal', '允许内网媒体来源', 'Allow internal network media sources', false),
      count('send.maxMediaBytes', '发送文件上限（字节）', 'Maximum upload size (bytes)', 10485760),
      count('send.operationTimeoutMs', '发送超时（毫秒）', 'Send timeout (ms)', 30000),
      flag('tools.readOnly', 'IM 工具只读', 'Read-only IM tools', false),
      count('tools.maxReadBytes', '工具读取上限（字节）', 'Tool read limit (bytes)', 65536),
      count('tools.maxHistoryItems', '聊天历史条数上限', 'Chat history limit', 50, 1, 200),
      count('tools.maxMembers', '成员数上限', 'Member limit', 200, 1, 1000),
      count('tools.maxMemberPages', '成员分页上限', 'Member page limit', 10, 1, 100),
      { key: 'tools.fileDir', label: ['媒体文件目录', 'Media file directory'], initial: '.dsh/im', kind: 'text' },
    ] },
    { label: ['消息存储与超时', 'Storage and timeouts'], advanced: true, fields: [
      count('retentionMs', '消息保留时间（毫秒）', 'Message retention (ms)', 30 * 86400000, 3600000),
      count('maxRecords', '最大记录数', 'Maximum records', 10000),
      count('maxInputBytes', '单条消息上限（字节）', 'Maximum input size (bytes)', 262144),
      count('retryIntervalMs', '重试间隔（毫秒）', 'Retry interval (ms)', 5000),
      count('platformTimeoutMs', '平台请求超时（毫秒）', 'Platform timeout (ms)', 30000),
      count('compositionWarnMs', '等待组件就绪提醒（毫秒）', 'Composition warning delay (ms)', 30000),
    ] },
  ],
  'im-session-commands': [
    { label: ['命令权限', 'Command permissions'], fields: [
      choice('allow', ['谁可以停止、重置会话和执行透传命令', 'Who can stop, reset and run forwarded commands'], 'all', [
        ['all', '所有已接纳的发送者', 'All admitted senders'], ['admins', '仅管理员', 'Admins only'],
      ]),
      list('admins', '管理员 ID（用户 ID 或 机器人ID|用户ID）', 'Admin IDs (user ID or botId|userId)', []),
      list('passthrough', '透传命令名（不含 /）', 'Forwarded command names (without /)', ['compact']),
      list('resettable', '允许重置的会话所有者', 'Resettable session owners', ['dispatcher']),
      choice('locale', ['命令回复语言', 'Command reply language'], 'zh', [['zh', '中文', 'Chinese'], ['en', '英文', 'English']]),
      count('retentionMs', '命令回执保留时间（毫秒）', 'Command receipt retention (ms)', 7 * 86400000),
    ] },
  ],
}

export function validImOption(field: ImOption, value: unknown): value is ImValue {
  switch (field.kind) {
    case 'flag': return typeof value === 'boolean'
    case 'choice': return !!field.choices?.some(([id]) => id === value)
    case 'count': return typeof value === 'number' && Number.isSafeInteger(value) && value >= field.min! && value <= (field.max ?? Number.MAX_SAFE_INTEGER)
    case 'text': return typeof value === 'string' && !value.includes('\0')
    case 'list': return Array.isArray(value) && value.every(id => typeof id === 'string' && !!id.trim() && !id.includes('\0'))
  }
}

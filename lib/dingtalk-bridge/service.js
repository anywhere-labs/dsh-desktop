/*
 * WorkHub-integrated host service, derived from dsh-plugin-dingtalk-bridge@0.4.11
 * at commit a76096b10a8cd37cd48609f54fa6fd706d9af6d7. See this directory's MIT LICENSE.
 */
import { readFile, writeFile, rename, mkdir, unlink, appendFile, readdir, rm, realpath } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { WORKHUB_MODEL_ID, WORKHUB_MODEL_PROVIDER } from '../ai-model.js'

import {
  describeFailure,
  killTree,
  parseDeviceFlow,
  parseLooseJson,
  runDws,
  spawnDws,
  toText,
  createLineReader,
} from './dws.js'
import QRCode from 'qrcode'
import { extractTarGz, tarballUrl } from './dws-tar.js'

import { buildSuggestPrompt, generateAcknowledgementSuggestion, generateSuggestion, formatClock } from './suggest.js'
import { buildKnowledgePrompt, filterKnowledgeContext, searchKnowledge } from './knowledge.js'
import { knowledgeContext, knowledgeContextQuery, knowledgeSearchQueries, normalizeKnowledgeQuestion } from './knowledge-context.js'
import { saveKnowledgeQa } from './knowledge-qa.js'
import { ConversationFollow, conversationNoteScope } from './conversation-follow.js'
import { knowledgeConversationKey, normalizeKnowledgeConversations, senderPolicyKey } from './auto-reply-policy.js'
import { internalGroupAudience, verifyGroupEmployees } from './group-audience.js'
import { ARCHIVE_CHECK_INTERVAL, DEFAULT_ARCHIVE_RETENTION_DAYS, archiveMediaPath, archiveRetentionDays, isArchiveRecord, pageArchives } from './archive.js'
import { COMPLETION_AUTO_ACK_TEXT, isAcknowledgementOnly, isFixedAutoAckCandidate, mayNeedAcknowledgementHistory, shouldClassifyAcknowledgement } from './auto-ack.js'

export const ROUTE_PREFIX = '/api/dingtalk-bridge'
/** 每次改动宿主行为就换个标记：界面与 http-debug.log 都会带上，用来确认「跑的是新代码」。 */
export const HOST_BUILD = 'workhub-0.2.0-at-all-manual-only'

/** 私信（单聊）全部消息。 */
const O2O_KEY = 'user_im_message_receive_o2o_all'
/** 群聊中 @ 我的消息。 */
const AT_KEY = 'user_im_message_receive_at'
/** DWS 没有单独的 @all 事件；订阅全部群消息后在本地只放行可识别的 @all。 */
const GROUP_ALL_KEY = 'user_im_message_receive_group_all'

const MAX_SEEN = 4000
const SEEN_TTL = 10 * 60 * 1000
const HEALTH_INTERVAL = 5 * 60 * 1000
const MIN_STABLE_MS = 30 * 1000
const SUGGEST_CONCURRENCY = 2
const POPUP_AUTO_REPLY_DELAY_MS = 2000
const BODY_LIMIT = 64 * 1024

/** dws 的 npm 包名：`npm install -g dingtalk-workspace-cli` 之后就有 `dws` 命令。 */
const DWS_PACKAGE = 'dingtalk-workspace-cli'
const DWS_REGISTRY_DEFAULT = 'https://registry.npmjs.org/'
const INSTALL_TIMEOUT = 300 * 1000
const INSTALL_LOG_LIMIT = 4000

/** 拼 `npm install -g` 的参数：只在用户点「安装 dws」时才会真正执行。 */
export function buildInstallArgs({ target = '', registry = DWS_REGISTRY_DEFAULT } = {}) {
  const version = String(target ?? '').trim().replace(/^v/, '')
  const spec = version === '' ? DWS_PACKAGE : `${DWS_PACKAGE}@${version}`
  const source = String(registry ?? '').trim() || DWS_REGISTRY_DEFAULT
  return ['install', '-g', spec, '--no-fund', '--no-audit', `--registry=${source}`]
}

/** 判断命令失败是不是「根本没有这个命令」（而不是参数错、未登录之类的业务错误）。 */
export function looksLikeMissingCommand(text) {
  return /ENOENT|not recognized|不是内部或外部命令|command not found|无法将.{0,20}识别|No such file/i.test(
    String(text ?? ''),
  )
}

/**
 * 判断一段回复正文是不是「模型返回的原始 JSON」。
 *
 * 为什么需要：dws 发消息时会把 `--text` 的值包进 `{"content": …}` 的结构化消息体，
 * 如果正文本身就是一段 JSON（且没有 content 字段），服务端解析后内容为空，
 * 就会报「请求参数不能为空」——用户完全看不懂这个错。
 */
export function looksLikeJsonEnvelope(text) {
  const raw = String(text ?? '').trim()
  if (!raw.startsWith('{') || !raw.endsWith('}')) return false
  try {
    const payload = JSON.parse(raw)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
    return ['reply', 'replies', 'needsHuman', 'needs_human', 'confidence', 'reason'].some(
      (key) => key in payload,
    )
  } catch {
    return false
  }
}

function asBool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function asNumber(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''))
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

function asString(value, fallback) {
  return typeof value === 'string' ? value : fallback
}

function asStringArray(value) {
  if (!Array.isArray(value)) return []
  return value.map((item) => String(item ?? '').trim()).filter((item) => item !== '')
}

/** 时间戳归一化为毫秒：支持秒/毫秒数字与「2026-11-14 11:31:27」这类日期字符串。 */
function normalizeTimestamp(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text !== '' && !/^\d+(?:\.\d+)?$/.test(text)) {
    const parsed = Date.parse(text.replace(' ', 'T'))
    return Number.isFinite(parsed) && parsed > 0 ? parsed : Date.now()
  }
  const number = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''))
  if (!Number.isFinite(number) || number <= 0) return Date.now()
  return number < 1e11 ? Math.round(number * 1000) : Math.round(number)
}

const EARLIEST_PLAUSIBLE = Date.UTC(2020, 0, 1)

/**
 * 修正历史存档里的脏时间戳。
 * 早期版本用 Number.parseFloat 处理 "2026-11-14 11:31:27" 这类字符串，得到 2026 → 2026000，
 * 面板上就显示成 1970-01-24。读档时把明显不合理的值重置为「现在」，
 * 避免旧记录一直挂在 1970 年（正文与状态都保留，只修时间）。
 */
function repairStoredTime(value) {
  const repaired = normalizeTimestamp(value)
  const latest = Date.now() + 24 * 60 * 60 * 1000
  if (repaired < EARLIEST_PLAUSIBLE || repaired > latest) return Date.now()
  return repaired
}

/**
 * 早期版本发送命令缺少 --yes，dws 会以 confirmation_required 拒绝，失败结果被写进存档。
 * 这类失败是插件自身的 bug、不是消息本身的问题：读档时清掉失败标记，
 * 让卡片回到「有建议、可直接发送」的状态，避免用户看到永远不会自愈的红色报错。
 */
function healLegacyFailure(message) {
  const replyError = String(message.reply?.error ?? '')
  const legacy = /confirmation_required|需要用户确认/i.test(replyError) || /confirmation_required|需要用户确认/i.test(String(message.error ?? ''))
  if (!legacy || message.reply?.ok === true) return message
  const suggestion = message.suggestion && typeof message.suggestion.text === 'string' && message.suggestion.text !== ''
  return {
    ...message,
    reply: null,
    error: '',
    status: suggestion ? 'suggested' : 'received',
    needsHuman: false,
  }
}

function collapseWhitespace(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim()
}

/** 从事件里提取可展示的正文。 */
export function extractEventText(event) {
  const candidate = []
  const content = event?.content

  if (typeof content === 'string') candidate.push(content)
  else if (content && typeof content === 'object') {
    candidate.push(content.text, content.content, content.title, content.markdown)
  }

  candidate.push(event?.text, event?.markdown)

  for (const item of candidate) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed === '') continue
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const parsed = parseLooseJson(trimmed)
      if (parsed && typeof parsed === 'object') {
        const nested = [parsed.text, parsed.content, parsed.title, parsed.markdown, parsed.fileName]
          .find((value) => typeof value === 'string' && value.trim() !== '')
        if (nested) return collapseWhitespace(nested)
      }
      // 解析不出 JSON 时按普通正文继续（例如 '[图片消息](mediaId=…)' 这种 markdown，
      // 曾经因为以 '[' 开头被当成 JSON 直接丢掉）。
    }
    return collapseWhitespace(trimmed)
  }

  const msgtype = String(event?.msgtype || event?.message_type || '')
  if (msgtype !== '' && !/text/i.test(msgtype)) return `[${msgtype} 消息]`
  return ''
}

const AT_ALL_MARKER = /(?:@(?:all|所有人|全体成员|全体群成员|全员)(?=$|[\s,，。.!！?？<])|<at\b[^>]*>[^<]{0,80}(?:all|所有人|全体成员|全体群成员|全员)[^<]{0,80}<\/at>|(?:at_all|is_at_all)\s*[:=]\s*(?:true|1))/iu
const AT_ALL_FIELDS = ['at_all', 'is_at_all', 'atAll', 'isAtAll', 'mention_all', 'mentionAll']
const AT_LIST_FIELDS = ['at_users', 'atUsers', 'at_user_ids', 'at_open_dingtalk_ids', 'mentions', 'mention_list', 'mentioned_users', 'mentionedUsers']

/** Detect @all using documented text markers or explicit payload flags/lists. */
export function isAtAllEvent(event) {
  const sources = [event, event?.message, event?.payload].filter(value => value && typeof value === 'object')
  for (const source of sources) {
    if (AT_ALL_FIELDS.some(key => source[key] === true || source[key] === 1 || /^(?:true|1)$/iu.test(String(source[key] ?? '')))) return true
    for (const key of AT_LIST_FIELDS) {
      const entries = Array.isArray(source[key]) ? source[key] : typeof source[key] === 'string' ? [source[key]] : []
      if (entries.some(item => {
        if (typeof item === 'string') return /^(?:@?all|everyone|所有人|全体成员|全体群成员|全员)$/iu.test(item.trim())
        if (!item || typeof item !== 'object') return false
        return ['id', 'user_id', 'userId', 'open_dingtalk_id', 'openDingTalkId', 'name', 'type']
          .some(field => /^(?:@?all|everyone|所有人|全体成员|全体群成员|全员)$/iu.test(String(item[field] ?? '').trim()))
      })) return true
    }
  }
  return AT_ALL_MARKER.test(extractEventText(event))
}

/** 判定消息来源类型：私信还是群 @。 */
export function detectMessageKind(event) {
  const type = String(event?.type || event?.event_type || '').toLowerCase()
  if (type.includes('_o2o') || type.includes('direct') || type.includes('single')) return 'dm'
  if (type.includes('_at') || type.endsWith('at') || type.includes('group')) return 'group'
  const conversationType = String(event?.conversation_type ?? event?.chat_type ?? '')
  if (conversationType === '2' || conversationType.toLowerCase().includes('group')) return 'group'
  if (String(event?.conversation_title ?? '').trim() !== '') return 'group'
  return 'dm'
}

function sourceKeyOf(record) {
  return record.kind === 'group'
    ? `group:${record.conversationId || record.conversationTitle || 'unknown'}`
    : `dm:${record.senderId || record.sender || 'unknown'}`
}

// Display buckets may mix profiles and fall back to names. Refusal uses only the existing stable destination identity.
function rejectionKeyOf(record) {
  const scope = knowledgeConversationKey(record)
  return scope ? createHash('sha256').update(scope).digest('hex') : ''
}

function rejectionLabelOf(record) {
  const name = record.kind === 'group'
    ? record.conversationTitle || record.conversationId
    : record.sender || record.senderId
  return `${String(name).trim().slice(0, 160)} · ${record.profile.trim()}`
}

/** 钉钉图片消息在正文里的标记：`[图片消息](mediaId=@xxxx)`。 */
const IMAGE_MARKER = /\[图片消息\]\s*\(\s*mediaId\s*=\s*([^\s)]+)\s*\)/gi

/**
 * 从事件正文里抽出图片 mediaId（钉钉事件不提供结构化媒体字段，
 * 只能从 content 的 markdown 标记里取，再用 dws 下载）。
 */
export function extractImageRefs(event) {
  const raw = extractEventText(event)
  const refs = []
  if (raw === '') return refs
  IMAGE_MARKER.lastIndex = 0
  let match = IMAGE_MARKER.exec(raw)
  while (match) {
    const mediaId = String(match[1] || '').trim()
    if (mediaId !== '' && !refs.some((item) => item.mediaId === mediaId)) {
      refs.push({ mediaId })
    }
    match = IMAGE_MARKER.exec(raw)
  }
  return refs
}

/** 钉钉在图片消息正文里附带的下载提示，对用户和模型都是噪音，直接丢掉。 */
const IMAGE_HINT = /注意[:：]\s*如需下载[^]*?命令下载|如需下载使用\s*dws[^\n]*?下载/gi

/** 把正文里的图片标记替换成可读占位，避免把一段 markdown 直接丢给模型。 */
export function stripImageMarkers(text) {
  return String(text ?? '')
    .replace(IMAGE_MARKER, '[图片]')
    .replace(IMAGE_HINT, ' ')
    .replace(/\[\s*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 按文件头判断图片类型（dws 落盘的文件没有扩展名保证）。 */
export function sniffImageMediaType(buffer) {
  if (!buffer || buffer.length < 12) return ''
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png'
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return 'image/gif'
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp'
  }
  return ''
}

/**
 * 钉钉侧的幂等键冲突：同一个 `--idempotency-key` 再提交一次会被拒，
 * 报错形如 `sendPersonalMessageByServerPush error: Request is repeated with uuid '…'`。
 * 这既可能是「上一次其实已经发出去了」，也可能是老版本插件反复用同一个键导致永远发不出去，
 * 所以 UI 要单独提示并允许换键重发。
 */
export function isDuplicateSendFailure(text) {
  const value = String(text ?? '')
  return /Request is repeated with uuid/i.test(value) || /is repeated with uuid/i.test(value) || /幂等/.test(value)
}

/**
 * 群消息回复时先 @ 对方：dws 要求正文里带 `<@openDingTalkId>` 占位符，
 * 并且用 `--at-open-dingtalk-ids` 声明要 @ 的人，钉钉会把它渲染成真正的 @提及。
 */
export function composeReplyBody({ record, text, replyPrefix = '', atSender = false }) {
  const plain = String(text ?? '')
  const prefix = String(replyPrefix ?? '')
  const mention =
    atSender && record && record.kind === 'group' && record.senderId ? `<@${String(record.senderId)}> ` : ''
  return `${mention}${prefix}${plain}`.trim()
}

/**
 * 把一次回复拆成「要依次发出的多条消息」。
 * - `multiSend` 关闭时永远只发一条（多条用换行连起来）；
 * - 自动回复优先用模型给的 `replies`，人工回复按换行拆分（空行/单换行都算分隔）；
 * - 最多 `max` 条，空串与相邻重复会被丢掉。
 */
export function planReplyParts({ text = '', replies = [], multiSend = true, max = 5 }) {
  const raw = String(text ?? '')
  if (!multiSend) return [raw.trim()].filter((item) => item !== '')
  const limit = Math.max(1, Math.min(10, Math.round(Number(max) || 5)))
  const fromModel = Array.isArray(replies)
    ? replies.map((item) => String(item ?? '').trim()).filter((item) => item !== '')
    : []
  const candidates =
    fromModel.length > 1
      ? fromModel
      : raw
          .split(/\r?\n+/)
          .map((item) => item.trim())
          .filter((item) => item !== '')
  const parts = []
  for (const item of candidates.length > 0 ? candidates : [raw.trim()]) {
    if (item === '') continue
    if (parts.length > 0 && parts[parts.length - 1] === item) continue
    parts.push(item)
    if (parts.length >= limit) break
  }
  return parts
}

/** 组装 `dws chat +messages-send` 参数（纯函数，便于自测）。 */
export function buildSendArgs({ record, body, auto = false, dryRun = false, attempt = 0, atSender = false, partIndex = 1 }) {
  const args = ['chat', '+messages-send', '--as', 'user']
  if (record.kind === 'group') {
    args.push('--group', String(record.conversationId ?? ''))
  } else {
    args.push('--open-dingtalk-id', String(record.senderId ?? ''))
  }
  args.push('--text', String(body))
  // 群 @ 回复：明确 @ 回发送人，保证「谁 @ 我，我就 @ 谁」。
  if (atSender && record.kind === 'group' && record.senderId) {
    args.push('--at-open-dingtalk-ids', String(record.senderId))
  }
  // 幂等键：同一事件的第一发用固定键（重复提交时钉钉会去重，避免连点发出两条）；
  // 之后每次重试都换一个新键（-r2/-r3…），否则钉钉会一直报
  // 「Request is repeated with uuid ...」，导致重发永远发不出去。
  // 连续发多条时每条再带 -p2/-p3…，否则第二条会被当成重复消息直接丢掉。
  const baseKey = `dsh-dingtalk-${String(record.id ?? '')}`
  const tries = Math.max(0, Number(attempt) || 0)
  const part = Math.max(1, Number(partIndex) || 1)
  const key = `${baseKey}${part > 1 ? `-p${part}` : ''}${tries === 0 ? '' : `-r${tries + 1}`}`
  args.push('--idempotency-key', key)
  // 用户明确要求 WorkHub 发出的所有消息都带 AI 角标。
  args.push('--ai-tag')
  if (record.profile) args.push('--profile', String(record.profile))
  // dws 在非交互环境要求显式确认，否则会以 confirmation_required 失败。
  if (dryRun) {
    args.push('--dry-run')
  } else {
    args.push('--yes')
  }
  return args
}

export class DingTalkBridgeService {
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.config = {
      enabled: asBool(config.enabled, true),
      dwsPath: asString(config.dwsPath, 'dws').trim() || 'dws',
      dwsRegistry: asString(config.dwsRegistry, DWS_REGISTRY_DEFAULT).trim() || DWS_REGISTRY_DEFAULT,
      profiles: asStringArray(config.profiles),
      listenDirect: asBool(config.listenDirect, true),
      listenGroupAt: asBool(config.listenGroupAt, true),
      listenGroupAll: asBool(config.listenGroupAll, false),
      autoReply: asBool(config.autoReply, false),
      allowUnverifiedAutoReply: asBool(config.allowUnverifiedAutoReply, false),
      autoSuggest: asBool(config.autoSuggest, true),
      acknowledgementReplies: asBool(config.acknowledgementReplies, true),
      autoAckCompletion: asBool(config.autoAckCompletion, false),
      minConfidence: asNumber(config.minConfidence, 0.72, 0, 1),
      contextMessages: Math.round(asNumber(config.contextMessages, 5, 1, 20)),
    // 每个消息来源（私信按发送人、群 @ 按群）各自维护的滑动窗口长度。
    // 这个数字同时决定「存多少」和「喂给模型多少」——只有一个口径，避免两处配置打架。
    windowMessages: Math.round(asNumber(config.windowMessages, 5, 2, 20)),
      remoteContext: asBool(config.remoteContext, true),
      remoteContextLimit: Math.round(asNumber(config.remoteContextLimit, 10, 0, 30)),
      imageRecognition: asBool(config.imageRecognition, true),
      imageMax: Math.round(asNumber(config.imageMax, 2, 1, 4)),
      replyPrefix: asString(config.replyPrefix, ''),
      // 群消息回复时先在正文 @ 回发送人（dws --at-open-dingtalk-ids + <@id> 占位符）。
      groupReplyAt: asBool(config.groupReplyAt, true),
      // 连续多条：模型可把回复拆成若干条依次发出（「给我发 10 条消息试试」这种需求）。
      multiSend: asBool(config.multiSend, true),
      multiSendMax: Math.round(asNumber(config.multiSendMax, 5, 1, 10)),
      multiSendDelayMs: Math.round(asNumber(config.multiSendDelayMs, 600, 100, 5000)),
      notifyModal: asBool(config.notifyModal, true),
      maxInbox: Math.round(asNumber(config.maxInbox, 120, 20, 500)),
      suggestProvider: asString(config.suggestProvider, '').trim(),
      suggestModel: asString(config.suggestModel, '').trim(),
      suggestReasoningEffort: asString(config.suggestReasoningEffort, '').trim(),
      suggestTimeoutMs: Math.round(asNumber(config.suggestTimeoutMs, 30000, 5000, 180000)),
      knowledgeEnabled: asBool(config.knowledgeWholeLibrary, false) || asBool(config.knowledgeEnabled, false),
      knowledgeWholeLibrary: asBool(config.knowledgeWholeLibrary, false),
      knowledgeQaSynthesis: asBool(config.knowledgeWholeLibrary, false) && asBool(config.knowledgeQaSynthesis, false),
      knowledgeRoot: asString(config.knowledgeRoot, '/home/fate/code/FateDocs').trim(),
      knowledgeDirectories: asStringArray(config.knowledgeDirectories),
      knowledgeApprovedModel: asString(config.knowledgeApprovedModel, '').trim(),
      knowledgeAutoReplyCorpId: asString(config.knowledgeAutoReplyCorpId, '').trim(),
      knowledgeAutoReplyConversations: normalizeKnowledgeConversations(asStringArray(config.knowledgeAutoReplyConversations)),
      dryRun: asBool(config.dryRun, false),
      // loopback = 本机浏览器授权（无需授权码）；device = 设备流（授权码 + 二维码）。
      loginMode: config.loginMode === 'device' ? 'device' : 'loopback',
      // 重新授权前先退出已登录组织，避免越授权越多组织（默认开启）。
      loginReset: asBool(config.loginReset, true),
    }

    // 只留一个口径：喂给模型的条数始终等于滑动窗口大小。
    // 配置里若还写着旧的 contextMessages，会被这里的窗口值覆盖（保持向后兼容，不再各调各的）。
    this.config.contextMessages = this.config.windowMessages

    this.dshHomePath =
      process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
    this.statePath = join(this.dshHomePath, 'integrations', 'dingtalk-bridge', 'state.json')

    this.senderReplyPolicies = new Map()
    this.mutedPopupSources = new Set()
    this.rejectedSources = new Map()
    this.conversationFollow = new ConversationFollow()
    this.pendingSourceRefusals = new Map()
    this.refusedRecords = new WeakSet()
    this.pendingPopups = new WeakSet()
    this.popupEligible = new WeakSet()
    this.popupShownAt = new WeakMap()
    this.popupAutoReplyReady = new WeakMap()
    this.pendingAutomaticReplies = new WeakSet()
    this.automaticReplyTimers = new WeakMap()
    this.automaticReplyTimerSet = new Set()
    this.sendingReplies = new Set()
    this.archivePending = new Set()
    this.archivedIds = new Set()
    this.downloadingImages = new WeakSet()
    this.suggestionRuns = new WeakMap()
    this.autoAckSuggestions = new WeakSet()
    this.verifiedKnowledgeRecipients = new WeakMap()
    this.verifyingKnowledgeGroup = false
    this.state = {
      autoReply: this.config.autoReply,
      autoReplyTouched: false,
      // 本次开启自动回复的时刻（毫秒）。早于它到达的消息不自动发送。
      autoReplyAt: this.config.autoReply ? Date.now() : 0,
      messages: [],
      archives: [],
      archiveRetentionDays: DEFAULT_ARCHIVE_RETENTION_DAYS,
      archiveMediaGarbage: [],
      selfName: '',
      currentProfile: '',
      profiles: [],
      // 「还没登录钉钉」的提示。和 tool.ok 分开：没登录不是 dws 坏了。
      loginNotice: '',
    }

    this.tool = { ok: false, version: '', error: '', checkedAt: 0 }
    // dws 的安装状态：只有用户点「安装 dws」才会真的执行 npm 命令。
    this.install = {
      status: 'unknown',
      mode: '',
      currentVersion: '',
      targetVersion: '',
      source: '',
      log: '',
      // 安装步骤（进度）：[{ key, label, status, detail, ms }]
      steps: [],
      startedAt: 0,
      finishedAt: 0,
      checkedAt: 0,
    }
    this.installPromise = null
    this.stepClock = new Map()
    this.login = { status: 'idle', code: '', url: '', qr: '', startedAt: 0, error: '', message: '' }
    this.loginChild = null
    this.listeners = new Map()
    this.sseClients = new Set()
    this.seen = new Map()
    this.titleCache = new Map()
    this.remoteCache = new Map()
    // 每个来源（sourceKey）一条独立的滑动窗口，AI 回复只看自己窗口里的最近若干条。
    this.windows = new Map()
    // null = 未知，true/false = 当前模型是否支持图片输入（仅用于界面提示）。
    this.vision = null
    this.timers = new Set()
    this.restartTimers = new Map()
    this.suggestQueue = []
    this.suggestBusy = 0
    this.saveChain = Promise.resolve()
    this.started = false
    this.stopped = false
  }

  // ---------------------------------------------------------------- lifecycle

  start() {
    this.started = true
    this.stopped = false

    if (this.config.enabled) {
      this.archiveLoading = true
      this.bootstrap().catch(() => {
        // bootstrap 内部已广播错误状态，这里只兜住未捕获异常。
      })
    }

    this.setInterval(() => this.healthCheck(), HEALTH_INTERVAL)
    this.setInterval(() => this.pruneSeen(), 60 * 1000)
    if (this.config.enabled) this.setInterval(() => this.cleanArchives().catch(error => this.archiveError(error)), ARCHIVE_CHECK_INTERVAL)

    return async () => {
      this.stopped = true
      this.started = false
      for (const timer of this.timers) clearInterval(timer)
      this.timers.clear()
      for (const timer of this.restartTimers.values()) clearTimeout(timer)
      this.restartTimers.clear()
      for (const timer of this.automaticReplyTimerSet) clearTimeout(timer)
      this.automaticReplyTimerSet.clear()
      for (const record of this.state.messages) this.suggestionRuns.get(record)?.controller?.abort()
      await this.stopAllListeners()
      if (this.loginChild) {
        killTree(this.loginChild)
        this.loginChild = null
      }
      for (const res of this.sseClients) {
        try {
          res.end()
        } catch {
          // 忽略。
        }
      }
      this.sseClients.clear()
    }
  }

  setInterval(fn, ms) {
    const timer = setInterval(() => {
      if (this.stopped) return
      try {
        fn()
      } catch {
        // 定时任务异常不打断宿主。
      }
    }, ms)
    if (typeof timer.unref === 'function') timer.unref()
    this.timers.add(timer)
    return timer
  }

  async bootstrap() {
    // 调试日志别无限长：超过 ~400KB 就在启动时清空。
    try {
      const logPath = join(this.dataDir(), 'http-debug.log')
      const text = await readFile(logPath, 'utf8')
      if (text.length > 400000) await writeFile(logPath, '', 'utf8')
    } catch {
      // 文件还不存在，忽略。
    }
    this.noteRequest('BOOT', ROUTE_PREFIX, 200, `${HOST_BUILD} pid=${process.pid}${this.config.knowledgeWholeLibrary ? ' knowledge=whole-library' : ''}${this.config.knowledgeQaSynthesis ? ' qa=enabled' : ''}`)
    try {
      await this.loadState()
      await this.cleanArchives().catch(error => this.archiveError(error))
    } finally {
      this.archiveLoading = false
    }
    this.broadcast()
    await this.checkTool()
    await this.refreshProfiles()
    if (this.state.profiles.length === 0 && this.login.status !== 'pending') {
      this.login = {
        ...this.login,
        status: 'idle',
        message: '尚未登录钉钉，请点击右上角「钉钉授权」，在弹出的授权页扫码或登录即可',
      }
    }
    this.startAllListeners()
    this.refreshVision().catch(() => {})
    this.broadcast()
  }

  /**
   * 探测当前模型是否支持图片输入。
   * 结果只用于界面提示：不支持时消息里的图片仍然会下载、展示，只是不交给模型分析。
   */
  async refreshVision() {
    const selection = this.modelInfo()
    const llm = this.ctx?.get?.('llm')
    if (selection.provider === '' || !llm || typeof llm.resolveModelInfo !== 'function') return
    try {
      const info = await llm.resolveModelInfo(selection.provider, selection.model)
      const modalities = Array.isArray(info?.inputModalities) ? info.inputModalities : null
      const next = modalities === null ? null : modalities.includes('image')
      if (next !== this.vision) {
        this.vision = next
        this.broadcast()
      }
    } catch {
      if (this.vision !== null) {
        this.vision = null
        this.broadcast()
      }
    }
  }

  // ------------------------------------------------------------------- 外部命令

  /** 安装 dws 时使用的 npm 源。 */
  registry() {
    return String(this.config.dwsRegistry ?? '').trim() || DWS_REGISTRY_DEFAULT
  }

  setInstall(patch) {
    this.install = { ...this.install, ...patch, checkedAt: Date.now() }
    this.broadcast()
    return this.install
  }

  /** 开始一次安装：把步骤清单重置为 pending，并记下开始时间（界面据此显示进度与耗时）。 */
  beginInstallSteps(steps) {
    this.stepClock = new Map()
    this.setInstall({
      steps: steps.map(([key, label]) => ({ key, label, status: 'pending', detail: '', ms: 0 })),
      startedAt: Date.now(),
      finishedAt: 0,
    })
  }

  /** 更新某个安装步骤的状态；running / done / error 会记下该步骤耗时。 */
  markStep(key, status, detail = '') {
    const now = Date.now()
    if (status === 'running' && !this.stepClock.has(key)) this.stepClock.set(key, now)
    const startedAt = this.stepClock.get(key) ?? 0
    const steps = (this.install.steps ?? []).map((step) => {
      if (step.key !== key) return step
      const next = { ...step, status }
      if (detail !== '') next.detail = detail
      if ((status === 'done' || status === 'error') && startedAt > 0) next.ms = now - startedAt
      return next
    })
    this.setInstall({ steps })
  }

  /** 安装结束：没走到的步骤标成 skipped，失败的当前步标成 error，并记下结束时间。 */
  finishInstallSteps(ok) {
    const steps = (this.install.steps ?? []).map((step) => {
      if (step.status === 'done' || step.status === 'error' || step.status === 'skipped') return step
      if (step.status === 'running') return { ...step, status: ok ? 'done' : 'error' }
      return { ...step, status: 'skipped' }
    })
    this.setInstall({ steps, finishedAt: Date.now() })
  }

  /** 本插件自己的版本号（读包根的 package.json；读不到就退回构建号前缀）。 */
  async findNpm() {    const candidates = []
    const execPath = String(process.env.npm_execpath ?? '').trim()
    if (execPath !== '' && !/\.(?:c|m)?js$/i.test(execPath)) candidates.push(execPath)
    const nodeDir = dirname(process.execPath)
    if (process.platform === 'win32') {
      candidates.push(join(nodeDir, 'npm.cmd'))
      candidates.push(join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'npm.cmd'))
      candidates.push(join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'nodejs', 'npm.cmd'))
      if (process.env.APPDATA) candidates.push(join(process.env.APPDATA, 'npm', 'npm.cmd'))
      if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'npm.cmd'))
    } else {
      candidates.push(join(nodeDir, 'bin', 'npm'), join(nodeDir, 'npm'))
      candidates.push('/usr/local/bin/npm', '/opt/homebrew/bin/npm', '/usr/bin/npm')
    }
    candidates.push('npm')
    for (const candidate of candidates) {
      const probe = await runDws(candidate, ['--version'], { timeoutMs: 15_000 })
      if (probe.code === 0 && /\d+\.\d+\.\d+/.test(`${probe.stdout}${probe.stderr}`)) {
        return candidate
      }
    }
    return ''
  }

  /** 找一个能跑 install.js 的 node：优先自己（node 启动时），其次 DSH 自带的 node，最后 PATH。 */
  async findNode() {
    const candidates = []
    if (process.versions && process.versions.node && !process.versions.electron) candidates.push(process.execPath)
    const runtimeRoot = join(this.dshHome(), 'dsh-runtimes')
    try {
      const entries = await readdir(runtimeRoot, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const base = join(runtimeRoot, entry.name, 'dependencies', 'node')
        candidates.push(join(base, 'bin', process.platform === 'win32' ? 'node.exe' : 'node'))
        candidates.push(join(base, process.platform === 'win32' ? 'node.exe' : 'node'))
      }
    } catch {
      // 没有 dsh-runtimes 目录就跳过。
    }
    if (process.versions && process.versions.node) candidates.push(process.execPath)
    candidates.push('node')
    for (const candidate of candidates) {
      const probe = await runDws(candidate, ['--version'], { timeoutMs: 15_000 })
      if (probe.code === 0 && /v?\d+\.\d+\.\d+/.test(`${probe.stdout}${probe.stderr}`)) return candidate
    }
    return ''
  }

  /** 不依赖 npm 的安装目录：<state 目录>/dws-runtime/node_modules/dingtalk-workspace-cli。 */
  runtimePackageDir() {
    return join(this.dataDir(), 'dws-runtime', 'node_modules', DWS_PACKAGE)
  }

  /** 平台上的 dws 可执行文件名。 */
  dwsExeName() {
    return process.platform === 'win32' ? 'dws.exe' : 'dws'
  }

  /**
   * 可能藏着 dws 的位置（按「便宜的先试」排序）。
   * 为什么要这份清单：dws 可能装在 npm 全局目录、也可能装在插件数据目录，
   * 而全局目录通常**不在 PATH 里**。卸载插件再装回来时 state.json 里的 dwsPath 会丢，
   * 只靠 PATH 就会误报「未安装」——所以启动时要把这些位置都探一遍。
   */
  dwsCandidates() {
    const exe = this.dwsExeName()
    const vendor = (root) => join(root, DWS_PACKAGE, 'vendor', exe)
    const list = []
    const configured = String(this.config.dwsPath ?? '').trim()
    if (configured !== '' && configured !== 'dws') list.push(configured)
    list.push(join(this.runtimePackageDir(), 'vendor', exe))
    const nodeDir = dirname(process.execPath)
    list.push(vendor(join(nodeDir, 'node_modules')))
    list.push(vendor(join(nodeDir, '..', 'lib', 'node_modules')))
    if (process.platform === 'win32') {
      if (process.env.APPDATA) list.push(vendor(join(process.env.APPDATA, 'npm', 'node_modules')))
      const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
      list.push(vendor(join(programFiles, 'nodejs', 'node_modules')))
      const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
      list.push(vendor(join(programFilesX86, 'nodejs', 'node_modules')))
    } else {
      for (const root of ['/usr/local/lib/node_modules', '/opt/homebrew/lib/node_modules', '/usr/lib/node_modules']) {
        list.push(vendor(root))
      }
    }
    // 最后才试 PATH 里的 dws（配置里显式写了别的路径时也兜底）。
    list.push('dws')
    return [...new Set(list.filter((item) => item !== ''))]
  }

  /** 挨个试候选路径，返回第一个能跑出 `x.y.z` 的。 */
  async discoverDws() {
    for (const candidate of this.dwsCandidates()) {
      // 明确是文件路径的，先看文件在不在——省掉一次进程启动（找不到时这步最费时间）。
      if (candidate !== 'dws' && !existsSync(candidate)) continue
      const probe = await runDws(candidate, ['--version'], { timeoutMs: 8000 })
      const version = /(\d+\.\d+\.\d+)/.exec(`${probe.stdout}\n${probe.stderr}`)?.[1] || ''
      if (probe.code === 0 && version !== '') return { command: candidate, version }
    }
    // 还有一处：npm 全局目录（prefix 可能不在上面这些常见位置）。
    const npm = await this.findNpm()
    if (npm !== '') {
      const root = await this.npmGlobalRoot(npm)
      if (root !== '') {
        const candidate = join(root, DWS_PACKAGE, 'vendor', this.dwsExeName())
        if (existsSync(candidate)) {
          const probe = await runDws(candidate, ['--version'], { timeoutMs: 8000 })
          const version = /(\d+\.\d+\.\d+)/.exec(`${probe.stdout}\n${probe.stderr}`)?.[1] || ''
          if (probe.code === 0 && version !== '') return { command: candidate, version }
        }
      }
    }
    return null
  }


  /** `npm root -g`：全局 node_modules，用来找安装后的包目录。 */
  async npmGlobalRoot(npm) {
    const result = await runDws(npm, ['root', '-g'], { timeoutMs: 20_000 })
    const text = `${result.stdout}`.trim().split(/\r?\n/).filter((line) => line.trim() !== '')
    return result.code === 0 ? String(text.at(-1) ?? '').trim() : ''
  }

  /** 用户点「安装 dws」才会走到这里。 */
  async installDws(target = '') {
    if (this.installPromise) return this.installPromise
    this.installPromise = this.runInstallDws(String(target ?? '').trim()).finally(() => {
      this.installPromise = null
    })
    return this.installPromise
  }

  async runInstallDws(target) {
    const registry = this.registry()
    const npm = await this.findNpm()
    if (npm === '') {
      // 没有 npm 也能装：直接下 tarball 解压，再用 node 跑包内 install.js。
      this.setInstall({
        status: 'installing',
        mode: 'tarball',
        source: registry,
        targetVersion: target,
        log: '没有找到 npm，改用免 npm 方式：直接从 npm 源下载安装包并解压。',
      })
      return this.installFromTarball(target)
    }

    this.beginInstallSteps([
      ['npm', 'npm 全局安装'],
      ['prepare', '准备 dws 可执行文件'],
      ['verify', '校验 dws 版本'],
    ])
    this.setInstall({
      status: 'installing',
      mode: 'npm',
      source: registry,
      targetVersion: target,
      log: `正在执行：${npm} ${buildInstallArgs({ target, registry }).join(' ')}`,
    })

    const args = buildInstallArgs({ target, registry })
    this.markStep('npm', 'running', 'npm 正在下载并写入全局目录…')
    const result = await runDws(npm, args, { timeoutMs: INSTALL_TIMEOUT })
    const output = `${result.stdout}\n${result.stderr}`.trim()
    if (result.code !== 0) {
      // npm 装失败（权限、网络、被拦的 postinstall…）同样退到免 npm 方式，别让用户卡住。
      this.markStep('npm', 'error', `npm 退出码 ${result.code}`)
      this.setInstall({
        status: 'installing',
        mode: 'tarball',
        log: `npm 安装失败，改用免 npm 方式重试。\n\n${output.slice(-1200)}`,
      })
      return this.installFromTarball(target)
    }
    this.markStep('npm', 'done', 'npm 安装完成')

    const root = await this.npmGlobalRoot(npm)
    const pkgDir = join(root || join(dirname(process.execPath), 'node_modules'), DWS_PACKAGE)
    this.markStep('prepare', 'running', '正在执行包内 install.js（解压平台二进制）…')
    const postinstallLog = await this.preparePackage(pkgDir)
    const vendor = join(pkgDir, 'vendor', process.platform === 'win32' ? 'dws.exe' : 'dws')
    const installed = await runDws(vendor, ['--version'], { timeoutMs: 20_000 })
    if (installed.code === 0) this.config.dwsPath = vendor
    this.markStep('prepare', 'done', postinstallLog.split('\n').filter(Boolean).at(-1) || '平台二进制已就绪')

    this.markStep('verify', 'running', '正在校验 dws --version…')
    await this.checkTool()
    if (!this.tool.ok) {
      this.markStep('verify', 'error', this.tool.error)
      this.finishInstallSteps(false)
      this.setInstall({
        status: 'error',
        log: `${output.slice(-INSTALL_LOG_LIMIT)}\n\n${postinstallLog}\n\n安装完成但 dws 仍不可用：${this.tool.error}`.trim(),
      })
      return { ok: false, error: this.tool.error }
    }
    this.markStep('verify', 'done', `dws v${this.tool.version}`)
    this.finishInstallSteps(true)

    this.setInstall({
      status: 'ready',
      mode: 'npm',
      currentVersion: this.tool.version,
      log: `已安装 dws v${this.tool.version}（来源：${registry}）`,
    })
    await this.refreshProfiles()
    this.startAllListeners()
    return { ok: true, version: this.tool.version, mode: 'npm' }
  }

  /**
   * 跑包内 install.js：npm 12 会拦掉依赖的 postinstall，而 dws 靠这一步把
   * 平台二进制解压到 vendor/。返回日志尾部，便于失败时展示。
   */
  async preparePackage(pkgDir) {
    const postinstall = join(pkgDir, 'install.js')
    try {
      await readFile(postinstall)
    } catch {
      return ''
    }
    const node = await this.findNode()
    if (node === '') return '没有找到可用的 node，无法执行 install.js'
    const prepared = await runDws(node, [postinstall], {
      cwd: pkgDir,
      timeoutMs: 180_000,
      env: { ...process.env, DWS_NO_SKILLS: '1' },
    })
    const log = `${prepared.stdout}\n${prepared.stderr}`.trim().slice(-1200)
    return prepared.code === 0 ? log : `install.js 退出码 ${prepared.code}\n${log}`
  }

  /** 免 npm 安装：下载 npm 包 tarball → 解压到插件数据目录 → 跑 install.js → 定位 vendor 可执行文件。 */
  async installFromTarball(target) {
    const registry = this.registry().replace(/\/+$/, '')
    const wanted = String(target ?? '').replace(/^v/, '').trim()
    const metaUrl = wanted === '' ? `${registry}/${DWS_PACKAGE}/latest` : `${registry}/${DWS_PACKAGE}/${wanted}`
    this.beginInstallSteps([
      ['resolve', '读取版本信息'],
      ['download', '下载安装包'],
      ['extract', '解压安装包'],
      ['prepare', '准备 dws 可执行文件'],
      ['verify', '校验 dws 版本'],
    ])
    this.setInstall({ status: 'installing', mode: 'tarball', source: registry, targetVersion: wanted })
    try {
      this.markStep('resolve', 'running', '正在查询 npm 上的版本信息…')
      const metaResponse = await fetch(metaUrl, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(20_000),
      })
      if (!metaResponse.ok) throw new Error(`获取版本信息失败（HTTP ${metaResponse.status}）`)
      const meta = await metaResponse.json()
      const url = tarballUrl(meta, DWS_PACKAGE)
      const version = String(meta?.version ?? wanted ?? '')
      if (url === '') throw new Error('版本信息里没有安装包地址')
      this.markStep('resolve', 'done', `v${version}`)

      const buffer = await this.fetchTarball(url, version)

      this.markStep('extract', 'running', '正在解压…')
      const pkgDir = this.runtimePackageDir()
      await rm(pkgDir, { recursive: true, force: true })
      await mkdir(pkgDir, { recursive: true })
      let lastReport = 0
      const files = await extractTarGz(buffer, pkgDir, (count) => {
        const now = Date.now()
        if (now - lastReport < 300) return
        lastReport = now
        this.markStep('extract', 'running', `已解压 ${count} 个文件`)
      })
      this.markStep('extract', 'done', `${files.length} 个文件`)

      this.markStep('prepare', 'running', '正在执行 install.js（解压平台二进制）…')
      const postinstallLog = await this.preparePackage(pkgDir)
      const vendor = join(pkgDir, 'vendor', process.platform === 'win32' ? 'dws.exe' : 'dws')
      const probe = await runDws(vendor, ['--version'], { timeoutMs: 20_000 })
      if (probe.code === 0) this.config.dwsPath = vendor
      this.markStep('prepare', 'done', '平台二进制已就绪')

      this.markStep('verify', 'running', '正在校验 dws --version…')
      await this.checkTool()
      if (!this.tool.ok) {
        this.markStep('verify', 'error', this.tool.error)
        this.finishInstallSteps(false)
        this.setInstall({
          status: 'error',
          mode: 'tarball',
          log: `已解压 ${files.length} 个文件到 ${pkgDir}，但 dws 仍不可用：${this.tool.error}\n\n${postinstallLog}`.trim(),
        })
        return { ok: false, error: this.tool.error }
      }
      this.markStep('verify', 'done', `dws v${this.tool.version}`)
      this.finishInstallSteps(true)

      this.setInstall({
        status: 'ready',
        mode: 'tarball',
        currentVersion: this.tool.version,
        log: `已安装 dws v${this.tool.version}（免 npm，来源：${registry}）`,
      })
      await this.refreshProfiles()
      this.startAllListeners()
      return { ok: true, version: this.tool.version, mode: 'tarball' }
    } catch (error) {
      const message = String(error?.message || error)
      this.finishInstallSteps(false)
      this.setInstall({
        status: 'error',
        mode: 'tarball',
        log: `免 npm 安装失败：${message}。请检查网络能否访问 ${registry}，或手动安装 dws 后在配置项 dwsPath 里填绝对路径。`,
      })
      return { ok: false, error: message }
    }
  }

  /** 下载 tarball：优先用本地缓存（<dataDir>/dws-cache），否则带进度下载后写入缓存。 */
  async fetchTarball(url, version) {
    const cacheDir = join(this.dataDir(), 'dws-cache')
    const cachePath = join(cacheDir, `${DWS_PACKAGE}-${version || 'latest'}.tgz`)
    try {
      const cached = await readFile(cachePath)
      if (cached.length > 1024) {
        this.markStep('download', 'done', `使用本地缓存（${(cached.length / 1048576).toFixed(1)} MB）`)
        return cached
      }
    } catch {
      // 没有缓存就正常下载。
    }

    this.markStep('download', 'running', '正在连接 npm 源…')
    const response = await fetch(url, { signal: AbortSignal.timeout(180_000) })
    if (!response.ok) throw new Error(`下载安装包失败（HTTP ${response.status}）`)
    const total = Number(response.headers.get('content-length') ?? 0)
    const chunks = []
    let received = 0
    let lastReport = 0
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        chunks.push(Buffer.from(value))
        received += value.length
        const now = Date.now()
        if (now - lastReport > 300) {
          lastReport = now
          const mb = (received / 1048576).toFixed(1)
          const percent = total > 0 ? ` · ${Math.round((received / total) * 100)}%` : ''
          this.markStep('download', 'running', `已下载 ${mb} MB${percent}`)
        }
      }
    } else {
      const whole = Buffer.from(await response.arrayBuffer())
      chunks.push(whole)
      received = whole.length
    }
    const buffer = Buffer.concat(chunks)
    if (buffer.length === 0) throw new Error('下载到的安装包是空的')
    this.markStep('download', 'done', `${(buffer.length / 1048576).toFixed(1)} MB`)
    try {
      await mkdir(cacheDir, { recursive: true })
      await writeFile(cachePath, buffer)
    } catch {
      // 缓存写不进去不影响安装。
    }
    return buffer
  }

  async checkTool({ discover = true } = {}) {
    const result = await runDws(this.config.dwsPath, ['--version'], { timeoutMs: 15000 })
    const output = `${result.stdout}\n${result.stderr}`.trim()
    const version = /(\d+\.\d+\.\d+)/.exec(output)?.[1] || ''
    this.tool = {
      ok: result.code === 0 && version !== '',
      version,
      error: result.code === 0 ? '' : describeFailure(result),
      checkedAt: Date.now(),
    }
    // 配置里的路径不可用时，去常见位置找一遍：卸载重装后 state.json 会丢 dwsPath，
    // 而 npm 全局目录通常不在 PATH 里，不主动找就会误报「未安装」。
    if (!this.tool.ok && discover) {
      const found = await this.discoverDws()
      if (found && found.command !== this.config.dwsPath) {
        this.config.dwsPath = found.command
        await this.saveState()
        this.noteRequest('DISCOVER', ROUTE_PREFIX, 200, found.command)
        return this.checkTool({ discover: false })
      }
    }
    const missing = !this.tool.ok && looksLikeMissingCommand(output)
    const current = version || this.install.currentVersion || ''
    this.install = {
      ...this.install,
      status: this.tool.ok ? 'ready' : missing ? 'missing' : 'error',
      currentVersion: current,
      log: this.tool.ok
        ? this.install.log
        : missing
          ? `未检测到 dws 命令（当前配置：${this.config.dwsPath}）。点击「安装 dws」会自动执行 npm install -g ${DWS_PACKAGE}（来源：${this.registry()}）。`
          : this.tool.error,
      checkedAt: Date.now(),
    }
    return this.tool
  }

  async refreshProfiles() {
    const result = await runDws(this.config.dwsPath, ['profile', 'list', '-f', 'json'], { timeoutMs: 20000 })
    const payload = parseLooseJson(result.stdout)
    const raw = Array.isArray(payload?.profiles) ? payload.profiles : []
    const profiles = raw
      .map((item) => ({
        profile: String(item?.profile ?? ''),
        corpId: String(item?.corpId ?? ''),
        corpName: String(item?.corpName ?? ''),
        userId: String(item?.userId ?? ''),
        userName: String(item?.userName ?? ''),
        status: String(item?.status ?? ''),
      }))
      .filter((item) => item.profile !== '')

    this.state.profiles = profiles
    this.state.currentProfile = String(payload?.currentProfile ?? '')
    const current = profiles.find((item) => item.profile === this.state.currentProfile)
    this.state.selfName = current?.userName || this.state.selfName || ''

    if (profiles.length === 0) {
      // 注意：这里**不能**把 tool.ok 置 false。tool.ok 只表示「dws 二进制能不能用」，
      // 「还没登录钉钉」是另一种状态——否则 startLogin() 的前置检查会认为 dws 不可用，
      // 用户就永远点不动「钉钉授权」（新机器上首次授权必然如此）。
      this.state.loginNotice =
        result.code === 0 ? '未找到已登录的钉钉组织，请点击右上角「钉钉授权」登录' : describeFailure(result)
    } else {
      this.state.loginNotice = ''
      if (!this.tool.ok) {
        // 重新授权成功后要把「dws 未就绪」的旧结论翻回来，否则面板一直显示错误态。
        this.tool = { ok: true, version: this.tool.version, error: '', checkedAt: Date.now() }
      }
    }

    return profiles
  }

  /** 需要监听的组织 profile 列表。登录态过期的组织不再监听（否则监听进程会反复报鉴权失败）。 */
  targetProfiles() {
    if (this.config.profiles.length > 0) return this.config.profiles
    const usable = this.state.profiles.filter((item) => item && (item.status === '' || item.status === 'active'))
    const current = this.state.currentProfile
    if (current !== '' && (usable.length === 0 || usable.some((item) => item.profile === current))) return [current]
    const names = usable.map((item) => item.profile).filter((name) => name !== '')
    if (names.length > 0) return names
    return current !== '' ? [current] : []
  }

  /** 判断记录里的 profile 是否仍然有效：失效时发送命令不再带 --profile，交给 dws 用当前账号。 */
  knownProfile(name) {
    const value = typeof name === 'string' ? name : ''
    if (value === '') return ''
    if (this.state.currentProfile === value) return value
    if (this.state.profiles.some((item) => item && item.profile === value)) return value
    return ''
  }

  // ------------------------------------------------------------------ 授权登录

  /** 当前是否有可用登录态（组织列表里有 active 或至少一个 profile）。 */
  hasLogin() {
    if (this.state.currentProfile !== '') return true
    return this.state.profiles.some((item) => item && item.profile !== '')
  }

  /** 已登录但登录态过期的组织，界面上提示「建议重新授权」。 */
  expiredProfiles() {
    return this.state.profiles.filter((item) => item && item.status !== '' && item.status !== 'active')
  }

  /**
   * 退出钉钉登录：先停掉所有事件监听（避免退出后监听进程反复报鉴权失败），
   * 再执行 `dws auth logout --yes`（默认退出全部账号），最后清空本地组织缓存。
   */
  async logoutAll({ quiet = false } = {}) {
    if (!quiet) {
      this.login = { ...this.login, status: 'idle', message: '正在退出钉钉登录…', error: '' }
      this.broadcast()
    }

    await this.stopAllListeners()

    let result = { code: 0, stdout: '', stderr: '' }
    try {
      result = await runDws(this.config.dwsPath, ['auth', 'logout', '--yes'], { timeoutMs: 40000 })
    } catch (error) {
      result = { code: -1, stdout: '', stderr: String(error?.message || error) }
    }

    const ok = result.code === 0
    this.state.profiles = []
    this.state.currentProfile = ''
    this.state.selfName = ''
    // 退出登录只影响「登录态」，跟 dws 本身能不能用无关：
    // 以前这里把 tool.ok 置成 false，界面就会显示「dws 未就绪 / 未检测到 dws 命令」，
    // 让人以为 dws 没装，还会去点「安装 dws」。现在只改登录提示。
    this.state.loginNotice = ok
      ? '已退出钉钉登录，点击右上角「钉钉授权」重新登录'
      : `退出登录未成功：${describeFailure(result)}`

    if (!quiet) {
      this.login = {
        ...this.login,
        status: 'idle',
        code: '',
        url: '',
        qr: '',
        qrUrl: '',
        error: ok ? '' : describeFailure(result),
        message: ok ? '已退出钉钉登录，可重新点击「钉钉授权」登录新的组织' : '退出登录未成功，请稍后重试',
      }
      this.broadcast()
    }

    await this.saveState()
    return { ok, output: `${result.stdout}\n${result.stderr}`.trim() }
  }

  /**
   * 启动钉钉授权。
   *
   * 默认走 loopback（`dws auth login --no-browser`）：dws 起一个 127.0.0.1 回调，
   * 我们只需要把授权页链接交给界面打开，用户在页面里扫码/登录，回调写回 token 即完成，
   * **全程不需要抄授权码**。远程/无浏览器环境可配置 loginMode=device 走设备流
   * （--device，输出授权码 + 二维码链接）。
   */
  async startLogin() {
    if (this.loginChild) return { ok: true, login: this.login }

    // dws 不可用时直接授权只会拿到一句「'dws' 不是内部或外部命令」，
    // 所以先拦一下，把用户引到「安装 dws」上。
    if (!this.tool.ok) {
      this.login = {
        ...this.login,
        status: 'failed',
        code: '',
        url: '',
        qr: '',
        qrUrl: '',
        error: this.tool.error || `未检测到 dws 命令（当前配置：${this.config.dwsPath}）`,
        message: '还没有可用的 dws，所以无法发起钉钉授权。请先在上方「dws 未安装」提示卡里点「安装 dws」（没有 npm 也能装），装好后再点「钉钉授权」。',
      }
      this.broadcast()
      return { ok: false, error: 'dws not ready' }
    }

    // 默认先退出已登录的组织：否则每授权一次就多一个组织，监听列表越滚越长。
    if (this.config.loginReset && this.config.profiles.length === 0 && this.hasLogin()) {
      this.login = {
        ...this.login,
        status: 'idle',
        code: '',
        url: '',
        qr: '',
        qrUrl: '',
        error: '',
        message: '正在退出已登录的钉钉组织，随后申请新的授权…',
      }
      this.broadcast()
      await this.logoutAll({ quiet: true })
    }

    const mode = this.config.loginMode === 'device' ? 'device' : 'loopback'
    const args =
      mode === 'device'
        ? ['auth', 'login', '--device', '--no-browser']
        : ['auth', 'login', '--no-browser', '--yes']

    this.login = {
      status: 'pending',
      mode,
      code: '',
      url: '',
      qr: '',
      startedAt: Date.now(),
      error: '',
      message:
        mode === 'device' ? '正在向钉钉申请设备授权…' : '正在向钉钉申请授权链接…',
    }
    this.broadcast()

    let child
    try {
      child = spawnDws(this.config.dwsPath, args, {
        cwd: this.workdir(),
      })
    } catch (error) {
      this.login = {
        ...this.login,
        status: 'failed',
        error: String(error?.message || error),
        message: '无法启动 dws 授权命令',
      }
      this.broadcast()
      return { ok: false, error: this.login.error, login: this.login }
    }

    this.loginChild = child
    const reader = createLineReader((line) => this.handleLoginLine(line))
    child.stdout?.on('data', (chunk) => reader.push(toText(chunk)))
    child.stderr?.on('data', (chunk) => reader.push(toText(chunk)))
    child.on('error', (error) => {
      this.loginChild = null
      this.login = { ...this.login, status: 'failed', error: String(error?.message || error), message: '' }
      this.broadcast()
    })
    child.on('close', (code) => {
      reader.flush()
      this.loginChild = null
      if (this.login.status === 'pending') {
        this.login =
          code === 0
            ? { ...this.login, status: 'authorized', message: '授权成功，正在刷新账号与监听…' }
            : {
                ...this.login,
                status: 'failed',
                error: this.login.error || `授权未完成（退出码 ${code}）`,
                message:
                  this.login.mode === 'device'
                    ? '扫码/授权码流程已结束，但未获取到有效登录态，请重试'
                    : '本机浏览器授权没有完成（浏览器没打开或回调端口被拦截）。可以再点一次「钉钉授权」，或把配置项 loginMode 改成 device 用二维码授权。',
              }
      }
      this.broadcast()
      if (this.login.status === 'authorized') {
        // 重新授权 = 换环境。清空旧组织的收件箱，避免新组织看到一个塞满旧消息的列表。
        this.resetInbox('重新授权成功，已清空旧消息')
        this.refreshProfiles()
          .then(() => {
            this.startAllListeners()
            this.login = { ...this.login, message: '授权成功，已开始接收消息' }
            this.broadcast()
          })
          .catch(() => {})
      }
    })

    return { ok: true, login: this.login }
  }

  handleLoginLine(line) {
    const text = String(line || '')
    if (text.trim() === '') return
    const flow = parseDeviceFlow(text)
    if (flow) {
      this.login = {
        ...this.login,
        code: flow.code || this.login.code,
        url: flow.url || this.login.url,
        message:
          this.login.mode === 'device'
            ? '用钉钉扫码，或点击「打开授权页面」在浏览器里确认授权'
            : '点击「打开钉钉授权页面」，在弹出的页面里扫码或登录即可完成授权',
      }
      this.broadcast()
      // 设备流才有可扫的授权码二维码；loopback 的回调指向本机 127.0.0.1，扫二维码没意义。
      if (this.login.mode === 'device' && this.login.url !== '') this.renderLoginQr(this.login.url)
      return
    }
    if (/授权成功|登录成功|login success/i.test(text)) {
      this.login = { ...this.login, status: 'authorized', message: '授权成功' }
      this.broadcast()
      return
    }
    const failure = /授权失败|登录失败|error[:：]\s*(.+)/i.exec(text)
    if (failure) {
      this.login = { ...this.login, error: String(failure[1] || failure[0]).trim() }
      this.broadcast()
    }
  }

  /**
   * 把设备授权链接渲染成二维码（dataURL）直接放进快照，
   * 页面就不用让用户再抄一遍授权码。
   */
  renderLoginQr(url) {
    if (typeof url !== 'string' || url === '') return
    if (this.login.qrUrl === url && this.login.qr !== '') return
    QRCode.toDataURL(url, { margin: 1, width: 260, errorCorrectionLevel: 'M' })
      .then((dataUrl) => {
        if (this.login.status !== 'pending') return
        this.login = { ...this.login, qr: dataUrl, qrUrl: url }
        this.broadcast()
      })
      .catch(() => {
        // 二维码生成失败不影响授权码与链接两条路径。
      })
  }

  cancelLogin() {
    if (this.loginChild) {
      killTree(this.loginChild)
      this.loginChild = null
    }
    this.login = { ...this.login, status: 'idle', message: '已取消授权', error: '', qr: '', qrUrl: '' }
    this.broadcast()
    return { ok: true, login: this.login }
  }

  // ------------------------------------------------------------------ listeners

  listenerEventKeys() {
    const keys = []
    if (this.config.listenDirect) keys.push(O2O_KEY)
    if (this.config.listenGroupAt) keys.push(AT_KEY)
    if (this.config.listenGroupAll) keys.push(GROUP_ALL_KEY)
    return keys
  }

  startAllListeners() {
    if (!this.config.enabled || this.listenerEventKeys().length === 0) return
    for (const profile of this.targetProfiles()) {
      if (this.listeners.has(profile)) continue
      this.startListener(profile)
    }
  }

  startListener(profile, attempt = 0) {
    if (this.stopped) return
    if (this.listeners.has(profile)) return

    const keys = this.listenerEventKeys()
    if (keys.length === 0) return

    const args = ['--profile', profile, 'event', 'consume', ...keys, '--flatten', '-f', 'ndjson']

    let child
    try {
      child = spawnDws(this.config.dwsPath, args, { cwd: this.workdir() })
    } catch (error) {
      this.broadcastListenerError(profile, String(error?.message || error))
      return
    }

    const entry = {
      profile,
      userName: this.state.profiles.find((item) => item.profile === profile)?.userName || this.state.selfName || '',
      child,
      status: 'connecting',
      since: Date.now(),
      readyAt: 0,
      lastEventAt: 0,
      error: '',
      attempt,
      stderrTail: '',
      buffer: '',
    }

    const reader = createLineReader((line) => this.handleLine(profile, line))

    child.stdout?.on('data', (chunk) => reader.push(toText(chunk)))
    child.stderr?.on('data', (chunk) => this.handleStderr(entry, toText(chunk)))
    child.on('error', (error) => {
      entry.error = String(error?.message || error)
      entry.status = 'error'
      this.broadcast()
    })
    child.on('close', (code) => {
      reader.flush()
      this.handleListenerClose(profile, entry, code)
    })

    this.listeners.set(profile, entry)
    this.broadcast()
  }

  handleStderr(entry, text) {
    const cleaned = String(text || '')
    if (cleaned.trim() === '') return
    entry.stderrTail = `${entry.stderrTail}${cleaned}`.slice(-2000)

    if (/\[event\]\s*ready/i.test(cleaned)) {
      entry.status = 'online'
      entry.error = ''
      entry.readyAt = Date.now()
      this.broadcast()
      return
    }

    const errorLine = cleaned
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .filter((line) => /error|失败|拒绝|denied|unauthorized|expired|invalid/i.test(line))
      .pop()

    if (errorLine) {
      entry.error = errorLine.slice(0, 500)
      if (entry.status === 'connecting') entry.status = 'error'
      this.broadcast()
    }
  }

  handleListenerClose(profile, entry, code) {
    this.listeners.delete(profile)
    if (this.stopped) return

    const stable = entry.readyAt > 0 && Date.now() - entry.readyAt > MIN_STABLE_MS
    const attempt = stable ? 1 : entry.attempt + 1
    const delay = Math.min(60000, 1000 * 2 ** Math.min(attempt - 1, 6))

    this.broadcastListenerError(
      profile,
      entry.error || `事件监听已退出（退出码 ${code}），${Math.round(delay / 1000)} 秒后重连`,
      { retryIn: delay },
    )
    this.scheduleRestart(profile, attempt, delay)
  }

  broadcastListenerError(profile, message, extra = {}) {
    const entry = {
      profile,
      child: null,
      status: 'error',
      since: Date.now(),
      readyAt: 0,
      lastEventAt: 0,
      error: String(message || ''),
      attempt: 0,
      stderrTail: '',
      buffer: '',
      ...extra,
    }
    this.listeners.set(profile, entry)
    this.broadcast()
  }

  scheduleRestart(profile, attempt, delay) {
    const existing = this.restartTimers.get(profile)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.restartTimers.delete(profile)
      if (this.stopped || !this.config.enabled) return
      const current = this.listeners.get(profile)
      if (current && current.child) return
      this.listeners.delete(profile)
      this.startListener(profile, attempt)
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
    this.restartTimers.set(profile, timer)
  }

  async stopListener(profile, { graceful = true } = {}) {
    const entry = this.listeners.get(profile)
    if (!entry) return
    this.listeners.delete(profile)
    const child = entry.child
    if (!child) return

    if (graceful) {
      try {
        child.stdin?.end()
      } catch {
        // 忽略。
      }
      const closed = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 2500)
        child.once('close', () => {
          clearTimeout(timer)
          resolve(true)
        })
      })
      if (closed) return
    }
    killTree(child)
  }

  async stopAllListeners() {
    const profiles = [...this.listeners.keys()]
    await Promise.all(profiles.map((profile) => this.stopListener(profile)))
  }

  async restartAll() {
    await this.stopAllListeners()
    await this.refreshProfiles()
    this.startAllListeners()
    this.broadcast()
  }

  async healthCheck() {
    this.pruneSeen()
    if (!this.config.enabled || this.stopped) return

    for (const profile of this.targetProfiles()) {
      const entry = this.listeners.get(profile)
      if (!entry || entry.child === null) continue

      const result = await runDws(this.config.dwsPath, ['--profile', profile, 'event', 'status'], {
        timeoutMs: 15000,
      })
      const output = `${result.stdout}\n${result.stderr}`

      // 订阅被清空时 dws 会输出 Subscriptions: none，需要重建监听。
      if (/Subscriptions:\s*none/i.test(output)) {
        await this.stopListener(profile)
        this.scheduleRestart(profile, 1, 5000)
        this.broadcastListenerError(profile, '订阅已被清空，5 秒后重建监听')
      }
    }
  }

  pruneSeen() {
    const now = Date.now()
    for (const [key, at] of this.seen) {
      if (now - at > SEEN_TTL) this.seen.delete(key)
    }
    while (this.seen.size > MAX_SEEN) {
      const oldest = this.seen.keys().next()
      if (oldest.done) break
      this.seen.delete(oldest.value)
    }
  }

  workdir() {
    return process.cwd()
  }

  // ------------------------------------------------------------------ 消息接入

  handleLine(profile, line) {
    const payload = parseLooseJson(line)
    if (!payload || typeof payload !== 'object') return

    const errorMessage = payload?.error?.message || payload?.error?.msg
    if (typeof errorMessage === 'string' && errorMessage.trim() !== '') {
      const entry = this.listeners.get(profile)
      if (entry) {
        entry.error = errorMessage.trim().slice(0, 500)
        const retry = normalizeTimestamp(payload?.error?.retry_after_seconds || payload?.retry_after_seconds)
        if (retry > Date.now()) {
          entry.status = 'error'
          this.broadcast()
        }
      }
      return
    }

    const entry = this.listeners.get(profile)
    if (entry) {
      entry.lastEventAt = Date.now()
      if (entry.status !== 'online') {
        entry.status = 'online'
        entry.error = ''
        this.broadcast()
      }
    }

    this.ingest(profile, payload)
  }

  ingest(profile, event) {
    const type = String(event?.type || event?.event_type || '').toLowerCase()

    // 只处理两个订阅来源的事件，其余（已读、撤回、表情回复等）一律忽略。
    const isDirect = type === O2O_KEY.toLowerCase() || type.includes('_o2o')
    const isGroupAt = type === AT_KEY.toLowerCase() || type.endsWith('_at')
    const isGroupAll = type === GROUP_ALL_KEY
    const isAtAll = isGroupAll && isAtAllEvent(event)
    if (!isDirect && !isGroupAt && !isGroupAll) return
    if (isGroupAll && !isAtAll) return
    if (/recall|revoke|reaction|read|remove/i.test(type)) return

    const sender = String(event?.sender ?? '').trim()
    const senderId = String(event?.sender_open_dingtalk_id ?? event?.open_dingtalk_id ?? '').trim()
    const selfName = this.listeners.get(profile)?.userName || this.state.selfName

    // 自己发送的消息会回流，忽略。
    if (sender !== '' && selfName !== '' && sender === selfName) return

    const kind = isGroupAt || isAtAll ? 'group' : detectMessageKind(event)
    if (isGroupAt && !this.config.listenGroupAt) return
    if (isAtAll && !this.config.listenGroupAll) return
    if (kind === 'dm' && !this.config.listenDirect) return

    const conversationId = String(event?.conversation_id ?? event?.open_conversation_id ?? '').trim()
    const source = { kind, profile, senderId, conversationId }
    if (this.sourceRefused(source)) return
    const pending = this.pendingSourceRefusals.get(rejectionKeyOf(source))
    if (pending) {
      // Do not ingest during the transaction. If the disk write fails, the source was never refused.
      void pending.catch(() => this.ingest(profile, event))
      return
    }

    const eventId = String(event?.event_id ?? event?.message_id ?? '').trim()
    if (eventId !== '') {
      if (this.seen.has(eventId) || this.archivedIds.has(eventId) || this.state.messages.some(item => item.id === eventId)) return
      this.seen.set(eventId, Date.now())
    }

    // 图片消息的正文只有 `[图片消息](mediaId=…)` 标记：先把 mediaId 抠出来，
    // 再把标记换成 [图片]，避免把 markdown 原文丢给模型。
    const imageRefs = this.config.imageRecognition
      ? extractImageRefs(event).slice(0, this.config.imageMax)
      : []
    const text = stripImageMarkers(extractEventText(event))
    if (text === '' && imageRefs.length === 0) return

    const at = repairStoredTime(event?.create_time ?? event?.timestamp ?? event?.event_time)

    const record = {
      id: eventId !== '' ? eventId : randomUUID(),
      messageId: String(event?.message_id ?? '').trim(),
      kind,
      sender: sender !== '' ? sender : '未知联系人',
      senderId,
      text: text !== '' ? text : '[图片]',
      images: imageRefs.map((ref) => ({
        mediaId: ref.mediaId,
        file: '',
        mediaType: '',
        bytes: 0,
        state: 'pending',
      })),
      conversationId,
      conversationTitle: kind === 'group' ? this.titleCache.get(conversationId) || '' : '',
      at,
      profile,
      receivedAt: Date.now(),
      groupMention: isGroupAt || isAtAll,
      groupAll: isAtAll,
      sourceKey: '',
      status: 'received',
      suggestion: null,
      reply: null,
      needsHuman: false,
      dismissed: false,
      error: '',
      quoted: this.extractQuoted(event),
    }
    record.sourceKey = sourceKeyOf(record)

    // 推进本来源的滑动窗口：新消息进来，最早一条被挤出去。
    this.remember(record, {
      direction: 'in',
      sender: record.sender,
      text: record.text,
      at: record.at,
      key: record.messageId || record.id,
    })

    if (this.config.notifyModal && (kind === 'dm' || isGroupAt || isAtAll) && this.popupEnabled(record)) {
      this.pendingPopups.add(record)
      this.popupEligible.add(record)
    }
    this.state.messages.unshift(record)
    this.trimInbox()

    if (kind === 'group' && conversationId !== '') this.resolveTitle(conversationId).catch(() => {})
    this.broadcast()
    if (record.images.length > 0) this.downloadImages(record).catch(() => {})
    this.enqueueSuggestion(record)
    this.saveState().catch(() => {})
  }

  extractQuoted(event) {
    const quoted = event?.quoted_message
    if (!quoted || typeof quoted !== 'object') return ''
    const text = extractEventText(quoted)
    if (text === '') return ''
    const who = String(quoted?.sender ?? '').trim()
    return who !== '' ? `${who}：${text.slice(0, 160)}` : text.slice(0, 160)
  }

  trimInbox() {
    const limit = this.config.maxInbox
    let active = 0
    if (this.state.messages.length > limit) {
      this.state.messages = this.state.messages.filter(item => this.archivePending.has(item) || ++active <= limit)
    }
  }

  async resolveTitle(conversationId) {
    if (this.titleCache.has(conversationId)) return this.titleCache.get(conversationId)
    this.titleCache.set(conversationId, '')

    const result = await runDws(
      this.config.dwsPath,
      ['chat', '+conversation-info', '--group', conversationId, '-f', 'json'],
      { timeoutMs: 15000 },
    )
    const payload = parseLooseJson(result.stdout)
    const title = String(
      payload?.name ?? payload?.title ?? payload?.conversationName ?? payload?.conversation?.name ?? '',
    ).trim()

    if (title === '') {
      this.titleCache.delete(conversationId)
      return ''
    }

    this.titleCache.set(conversationId, title)
    let changed = false
    for (const item of this.state.messages) {
      if (item.conversationId === conversationId && item.conversationTitle !== title) {
        item.conversationTitle = title
        item.sourceKey = sourceKeyOf(item)
        changed = true
      }
    }
    if (changed) this.broadcast()
    return title
  }

  // -------------------------------------------------------------------- 图片

  /** 图片落地目录（放在插件的状态目录下，与 state.json 同级）。 */
  /**
   * 插件数据目录（与状态文件同级），图片等二进制资源都落在这里。
   * 用它作为 dws 的工作目录：`--output` 只接受相对于工作目录的路径，
   * 而应用安装目录通常是只读的，不能作为下载落点。
   */
  dataDir() {
    return dirname(this.statePath)
  }

  /** DSH 的数据目录（dsh-runtimes 就在这里，用来找自带的 node）。 */
  dshHome() {
    return this.dshHomePath
  }

  mediaDir() {
    return join(this.dataDir(), 'media')
  }

  /**
   * 下载消息里的图片。钉钉事件只给 mediaId，必须用 `+messages-resource-download`
   * 才能真正拿到字节；`--output` 只接受相对工作目录的路径。
   */
  async downloadImages(record) {
    if (!Array.isArray(record?.images) || !record.images.length) return
    this.downloadingImages.add(record.images)
    try {
      await this.downloadMessageImages(record)
    } finally {
      this.downloadingImages.delete(record.images)
    }
  }

  async downloadMessageImages(record) {
    const images = Array.isArray(record?.images) ? record.images : []
    if (images.length === 0) return
    if (record.messageId === '') {
      for (const image of images) {
        image.state = 'failed'
        image.error = '缺少 message_id，无法下载图片'
      }
      this.broadcast()
      return
    }

    let dirReady = false
    for (let index = 0; index < images.length; index += 1) {
      const image = images[index]
      if (image.file !== '' && image.state === 'ready') continue
      image.state = 'downloading'

      if (!dirReady) {
        try {
          await mkdir(this.mediaDir(), { recursive: true })
          dirReady = true
        } catch {
          // 目录创建失败时让下面的下载命令自己报错。
        }
      }

      // Use a fresh path: an old archived attachment must never alias a new download.
      const relative = `media/${randomUUID()}.png`
      const args = [
        'chat',
        '+messages-resource-download',
        '--type',
        'mediaId',
        '--resource-id',
        image.mediaId,
        '--message-id',
        record.messageId,
        '--output',
        relative,
        '-f',
        'json',
      ]
      if (record.conversationId !== '') args.push('--open-conversation-id', record.conversationId)
      if (record.profile !== '') args.push('--profile', record.profile)

      const result = await runDws(this.config.dwsPath, args, { cwd: this.dataDir(), timeoutMs: 45000 })
      const payload = parseLooseJson(result.stdout) || parseLooseJson(result.stderr)
      const localPath = String(payload?.localPath ?? payload?.local_path ?? '').trim()
      if (result.code !== 0 || localPath === '') {
        image.state = 'failed'
        image.error = describeFailure(result).slice(0, 200)
        continue
      }

      const file = localPath.replace(/\\/g, '/')
      try {
        const bytes = await readFile(join(this.dataDir(), file))
        const mediaType = sniffImageMediaType(bytes)
        if (mediaType === '') {
          image.state = 'failed'
          image.error = '下载到的文件不是可识别的图片'
          continue
        }
        image.file = file
        image.mediaType = mediaType
        image.bytes = bytes.length
        image.state = 'ready'
      } catch (error) {
        image.state = 'failed'
        image.error = String(error?.message || error)
      }
    }

    this.broadcast()
    this.saveState().catch(() => {})
  }

  /** 复用 WorkHub 图标，供兼容的 GET /icon 路由返回。 */
  async readIcon() {
    if (this.iconCache && this.iconCache.length > 0) return this.iconCache
    const bytes = await readFile(new URL('../../assets/icon-180.png', import.meta.url))
    this.iconCache = bytes
    return bytes
  }

  /** 读一张已下载的图片字节，供 HTTP 路由与模型输入复用。 */
  async readMedia(record, index) {
    const image = Array.isArray(record?.images) ? record.images[index] : null
    if (!image || image.state !== 'ready' || image.file === '') return null
    const bytes = await readFile(join(this.dataDir(), image.file))
    return { image, bytes, mediaType: image.mediaType || sniffImageMediaType(bytes) || 'image/png' }
  }

  /**
   * 把消息图片交给模型。
   * 只有在模型确实声明支持图片输入、且附件服务可用时才附带图片；
   * 否则返回空数组，由 prompt 里的文字说明降级处理。
   */
  async buildImageBlocks(record, selection, llm) {
    const images = Array.isArray(record?.images) ? record.images.filter((item) => item.state === 'ready') : []
    if (images.length === 0 || !selection) return { blocks: [], note: '' }

    const attachments = this.ctx?.get?.('attachments')
    if (!attachments || typeof attachments.saveImage !== 'function') {
      return { blocks: [], note: '（消息含图片，但当前环境无法读取图片内容）' }
    }

    try {
      if (llm && typeof llm.resolveModelInfo === 'function') {
        const info = await llm.resolveModelInfo(selection.provider, selection.model)
        const modalities = Array.isArray(info?.inputModalities) ? info.inputModalities : null
        if (modalities !== null && !modalities.includes('image')) {
          return { blocks: [], note: '（消息含图片，但当前模型不支持图片输入，已忽略图片内容）' }
        }
      }
    } catch {
      // 模型元数据不可用时按不支持处理，避免整次建议失败。
      return { blocks: [], note: '（消息含图片，但无法确认模型是否支持图片输入，已忽略图片内容）' }
    }

    const blocks = []
    for (let index = 0; index < images.length; index += 1) {
      try {
        const media = await this.readMedia(record, index)
        if (!media) continue
        const ref = await attachments.saveImage({
          data: media.bytes,
          mediaType: media.mediaType,
          name: `dingtalk-${record.id.slice(0, 12)}-${index}`,
        })
        blocks.push({ type: 'image', attachment: ref })
      } catch {
        // 单张失败不影响其余图片与文字建议。
      }
    }
    return { blocks, note: blocks.length > 0 ? '' : '（消息含图片，但图片读取失败）' }
  }

  // ------------------------------------------------------- 钉钉侧历史上下文

  /**
   * 从钉钉拉取该会话最新消息作为上下文。
   * 拉到的是会话真实历史，比插件本地内存里的更完整；失败时静默回退本地记录。
   */
  async remoteHistory(record) {
    if (!this.config.remoteContext || this.config.remoteContextLimit <= 0) return []
    const conversationId = String(record?.conversationId ?? '')
    if (conversationId === '') return []

    const cached = this.remoteCache.get(conversationId)
    if (cached && Date.now() - cached.at < 60 * 1000) return cached.entries

    const args = [
      'chat',
      '+chat-messages',
      '--chat-id',
      conversationId,
      '--limit',
      String(this.config.remoteContextLimit),
      '-f',
      'json',
    ]
    const result = await runDws(this.config.dwsPath, args, { timeoutMs: 20000 })
    if (result.code !== 0) return []
    const payload = parseLooseJson(result.stdout)
    const raw = payload?.data?.messages ?? payload?.messages ?? payload?.data?.items ?? payload?.items
    if (!Array.isArray(raw)) return []

    const selfName = this.state.selfName
    const entries = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const text = stripImageMarkers(String(item.text ?? item.content ?? '')).slice(0, 400)
      if (text === '') continue
      const sender = String(item.sender ?? '').trim()
      entries.push({
        direction: selfName !== '' && sender === selfName ? 'out' : 'in',
        sender: sender !== '' ? sender : '对方',
        text,
        at: normalizeTimestamp(item.createTime ?? item.create_time ?? item.timestamp),
        messageId: String(item.messageId ?? item.message_id ?? ''),
      })
    }
    entries.sort((a, b) => a.at - b.at)
    if (entries.length > 0) this.remoteCache.set(conversationId, { at: Date.now(), entries })
    return entries
  }

  runChatSearch(args, options = {}) {
    return runDws(this.config.dwsPath, args, options)
  }

  /** Search exact task-title lines in the current account's DingTalk history; incomplete pages are never treated as exhaustive. */
  async searchRelatedChatHistory(record) {
    const hasTaskLink = /(?:dingtalk:\/\/dingtalkclient\/action\/open_platform_link|teambition\.com\/detail\/tasks\/)/iu.test(String(record?.text ?? ''))
    const queries = hasTaskLink ? knowledgeSearchQueries(record.text) : []
    if (!queries.length || !record?.profile) return { complete: false, queries, messages: [] }

    const messages = new Map()
    let complete = true
    for (const query of queries) {
      const result = await this.runChatSearch([
        'chat', '+search-msg', '--profile', String(record.profile), '--query', query,
        '--all-time', '--page-all', '--page-limit', '10', '--limit', '50', '-f', 'json',
      ], { timeoutMs: 45000 })
      const payload = result.code === 0 ? parseLooseJson(result.stdout) : null
      const rows = payload?.messages ?? payload?.data?.messages
      const queryComplete = Boolean(payload?.complete === true && payload?.hasMore === false &&
        payload?.failedCount === 0 && payload?.truncated !== true && payload?.partial !== true)
      if (!queryComplete || !Array.isArray(rows)) complete = false
      if (!Array.isArray(rows)) continue
      for (const item of rows) {
        if (!item || typeof item !== 'object') continue
        const messageId = String(item.messageId ?? item.message_id ?? '')
        if (messageId && messageId === String(record.messageId ?? '')) continue
        const text = normalizeKnowledgeQuestion(String(item.text ?? item.content ?? ''))
        if (!text || !text.toLocaleLowerCase().includes(query.toLocaleLowerCase())) continue
        const at = normalizeTimestamp(item.createTime ?? item.create_time ?? item.timestamp)
        const key = messageId || `${at}:${text.slice(0, 100)}`
        if (!messages.has(key)) messages.set(key, {
          sourceType: 'dingtalk-history',
          title: `钉钉聊天记录 · ${String(item.sender ?? item.senderName ?? '会话成员').slice(0, 80)}`,
          section: at ? new Date(at).toISOString() : '时间未知',
          conversationTitle: String(item.conversationTitle ?? item.chatName ?? '').slice(0, 120),
          messageId,
          at,
          text: text.slice(0, 640),
        })
        if (messages.size >= 12) break
      }
    }
    return { complete, queries, messages: [...messages.values()] }
  }

  // ------------------------------------------------------- 每个来源的滑动窗口

  /**
   * 消息按来源（私信=发送人，群 @=群会话）分桶，每个桶只保留最近 `windowMessages` 条。
   * 新消息进来就推进窗口、挤掉最早一条，AI 回复永远只看「本来源最近 N 条」。
   */
  windowKeyOf(record) {
    return sourceKeyOf(record)
  }

  remember(record, entry) {
    const key = this.windowKeyOf(record)
    if (key === '' || !entry) return
    const list = this.windows.get(key) || []
    const id = String(entry.key ?? '')
    if (id !== '' && list.some((item) => item.key === id)) return
    const text = String(entry.text ?? '').trim()
    if (text === '') return
    list.push({
      direction: entry.direction === 'out' ? 'out' : 'in',
      sender: String(entry.sender ?? ''),
      text: text.slice(0, 400),
      at: Number(entry.at) || Date.now(),
      key: id,
    })
    list.sort((a, b) => a.at - b.at)
    const size = this.config.windowMessages
    this.windows.set(key, list.length > size ? list.slice(-size) : list)
  }

  windowEntries(record) {
    const list = this.windows.get(this.windowKeyOf(record)) || []
    const currentId = String(record?.messageId ?? '') || String(record?.id ?? '')
    return list.filter((item) => item.at <= Number(record?.at) && item.key !== currentId && item.key !== String(record?.id ?? ''))
  }

  /** 状态文件里存下所有窗口，重启后上下文不丢。 */
  windowSnapshot() {
    const out = {}
    for (const [key, list] of this.windows) out[key] = list
    return out
  }

  restoreWindows(raw) {
    this.windows.clear()
    if (!raw || typeof raw !== 'object') return
    const size = this.config.windowMessages
    for (const [key, list] of Object.entries(raw)) {
      if (typeof key !== 'string' || key === '' || !Array.isArray(list)) continue
      const entries = list
        .filter((item) => item && typeof item.text === 'string' && item.text.trim() !== '')
        .map((item) => ({
          direction: item.direction === 'out' ? 'out' : 'in',
          sender: String(item.sender ?? ''),
          text: String(item.text).slice(0, 400),
          at: Number(item.at) || Date.now(),
          key: String(item.key ?? ''),
        }))
        .sort((a, b) => a.at - b.at)
      if (entries.length === 0) continue
      this.windows.set(key, entries.slice(-size))
    }
  }

  // -------------------------------------------------------------- 建议与自动回复

  /** WorkHub 的建议、知识整理等模型调用统一固定到 github-copilot/gpt-6-luna。 */
  modelInfo() {
    return {
      provider: WORKHUB_MODEL_PROVIDER,
      model: WORKHUB_MODEL_ID,
      reasoningEffort: this.config.suggestReasoningEffort || undefined,
      source: 'workhub-fixed',
    }
  }

  async resolveSelection() {
    const info = this.modelInfo()
    const llm = this.ctx?.get?.('llm')
    if (llm && typeof llm.resolveModelInfo === 'function') {
      try { await llm.resolveModelInfo(WORKHUB_MODEL_PROVIDER, WORKHUB_MODEL_ID) } catch { return null }
    }
    return { provider: WORKHUB_MODEL_PROVIDER, model: WORKHUB_MODEL_ID, reasoningEffort: info.reasoningEffort }
  }

  findMessage(id) {
    return this.state.messages.find((item) => item.id === id && !this.archivePending.has(item)) || null
  }

  async buildHistory(record) {
    // 一个口径：窗口有多大，就喂多少条给模型（不再和 contextMessages 各算各的）。
    const limit = Math.max(1, this.config.windowMessages)

    // 主来源：本来源自己的滑动窗口（含对方消息与我的回复，已按时间排序）。
    let entries = this.windowEntries(record).map((item) => ({ ...item }))

    // 窗口还没攒满时，用钉钉侧最新消息补齐（首次接触某个来源、或刚清空收件箱时尤其有用）。
    if (entries.length < limit) {
      const remote = await this.remoteHistory(record).catch(() => [])
      for (const item of remote) {
        if (item.at > record.at) continue
        const key = item.messageId || `remote:${item.at}`
        if (entries.some((entry) => entry.key === key)) continue
        entries.push({ direction: item.direction, sender: item.sender, text: item.text, at: item.at, key })
      }
    }

    const seen = new Set()
    entries = entries.filter((item) => {
      const key = item.key || `${item.direction}:${item.at}:${item.text.slice(0, 24)}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })

    entries.sort((a, b) => a.at - b.at)
    return entries.slice(-limit).map(({ direction, sender, text, at }) => ({
      direction,
      sender,
      text,
      at,
    }))
  }

  /**
   * 这条消息现在还能不能由 AI 自动回复？
   * 必须同时满足：当前开着自动回复，且消息是在「本次开启」之后收到的。
   * 关闭期间积压、或关闭时正在生成建议的消息，一律不自动发送。
   */
  popupSourceKey(record) {
    return record?.kind === 'group' ? knowledgeConversationKey(record) : senderPolicyKey(record)
  }

  popupEnabled(record) {
    return !this.mutedPopupSources.has(this.popupSourceKey(record))
  }

  sourceRefused(record, key = rejectionKeyOf(record)) {
    return this.refusedRecords.has(record) || this.rejectedSources.has(key)
  }

  sourceWorkBlocked(record) {
    const key = rejectionKeyOf(record)
    return this.sourceRefused(record, key) || this.pendingSourceRefusals.has(key)
  }

  async setSourceRejected({ id, key, enabled }) {
    if (enabled === false && typeof key === 'string' && key !== '') {
      try {
        return await this.queueStateWrite(async () => {
          if (!this.rejectedSources.has(key)) return { ok: false, error: '未找到已拒收来源 / Rejected source not found' }
          const rejectedSources = new Map(this.rejectedSources)
          rejectedSources.delete(key)
          await this.writeState(this.statePayload({ rejectedSources }))
          this.rejectedSources = rejectedSources
          this.broadcast()
          return { ok: true }
        })
      } catch {
        return { ok: false, error: '无法保存拒收设置 / Could not save source refusal' }
      }
    }
    if (enabled !== true || typeof id !== 'string' || id.trim() === '' || key !== undefined) {
      return { ok: false, error: '需要消息 ID 或准确的恢复键，并指定布尔状态 / A message ID or exact resume key and boolean state are required' }
    }
    if (this.archivePending.size) return { ok: false, error: '正在归档，请稍候 / Archiving in progress' }
    const record = this.findMessage(id)
    if (!record) return { ok: false, error: '消息不存在 / Message not found' }
    const sourceKey = rejectionKeyOf(record)
    if (!sourceKey) return { ok: false, error: '无法确认消息来源 / Message source unavailable' }
    if (this.pendingSourceRefusals.has(sourceKey)) return { ok: false, error: '正在保存拒收设置，请稍候 / Source refusal in progress' }

    const matches = item => rejectionKeyOf(item) === sourceKey
    const pending = this.queueStateWrite(async () => {
      const rejectedSources = new Map(this.rejectedSources).set(sourceKey, rejectionLabelOf(record))
      const remaining = this.state.messages.filter(item => !matches(item))
      await this.writeState(this.statePayload({ messages: remaining, rejectedSources }))

      // Publish refusal and purge together, preserving unrelated arrivals while the write was in flight.
      const removedIds = new Set()
      const discard = item => {
        this.refusedRecords.add(item)
        this.pendingPopups.delete(item)
        this.suggestionRuns.delete(item)
      }
      discard(record)
      for (const item of this.sendingReplies) if (matches(item)) discard(item)
      this.state.messages = this.state.messages.filter(item => {
        if (!matches(item)) return true
        discard(item)
        removedIds.add(item.id)
        return false
      })
      this.suggestQueue = this.suggestQueue.filter(id => !removedIds.has(id))
      this.rejectedSources = rejectedSources
      this.broadcast()
    }).finally(() => this.pendingSourceRefusals.delete(sourceKey))
    this.pendingSourceRefusals.set(sourceKey, pending)
    try {
      await pending
      return { ok: true }
    } catch {
      return { ok: false, error: '无法保存拒收设置 / Could not save source refusal' }
    }
  }

  knowledgeOrganizationCandidate(record) {
    return Boolean(this.config.knowledgeAutoReplyCorpId && knowledgeConversationKey(record) && senderPolicyKey(record) &&
      (record.kind === 'dm' || record.groupMention === true) &&
      this.state.profiles.some(profile => profile.profile === record.profile &&
        profile.corpId === this.config.knowledgeAutoReplyCorpId && profile.status === 'active'))
  }

  knowledgeAutoReplyAllowed(record) {
    if (!this.config.knowledgeAutoReplyCorpId) {
      return this.config.knowledgeAutoReplyConversations.has(knowledgeConversationKey(record))
    }
    const proof = this.verifiedKnowledgeRecipients.get(record)
    return this.knowledgeOrganizationCandidate(record) && proof?.corpId === this.config.knowledgeAutoReplyCorpId && proof.senderKey === senderPolicyKey(record) &&
      proof?.destination === knowledgeConversationKey(record) &&
      proof?.suggestion === record.suggestion && proof.expiresAt > Date.now()
  }

  async lookupKnowledgeEmployee(profile, senderId) {
    const result = await runDws(this.config.dwsPath, [
      'contact', 'user', 'get-by-open-dingtalk-id', '--profile', profile, '--id', senderId,
      '--timeout', '8', '-f', 'json',
    ], { timeoutMs: 10000 })
    if (result.code !== 0) return false
    const payload = parseLooseJson(result.stdout)
    return payload?.success === true && typeof payload.user_id === 'string' && payload.user_id.trim() !== ''
  }

  async readKnowledgeGroupAudience(profile, identity) {
    const read = async (args) => {
      const result = await runDws(this.config.dwsPath, [...args, '--profile', profile, '--timeout', '8', '-f', 'json'], { timeoutMs: 10000 })
      return result.code === 0 ? parseLooseJson(result.stdout) : null
    }
    const [info, roster] = await Promise.all([
      read(['im', '+conversation-info', '--group', identity.conversationId]),
      read(['im', '+chat-members-list', '--conversation-id', identity.conversationId, '--page-limit', '4']),
    ])
    return internalGroupAudience(info, roster, identity)
  }

  async verifyKnowledgeGroup(profile, identity) {
    if (this.verifyingKnowledgeGroup) return false
    this.verifyingKnowledgeGroup = true
    const deadline = Date.now() + 25000
    try {
      const ids = await this.readKnowledgeGroupAudience(profile, identity)
      if (!ids || !await verifyGroupEmployees(ids, id => this.lookupKnowledgeEmployee(profile, id), deadline)) return false
      const current = await this.readKnowledgeGroupAudience(profile, identity)
      return Date.now() < deadline && current?.length === ids.length && ids.every((id, i) => current[i] === id)
    } finally {
      this.verifyingKnowledgeGroup = false
    }
  }

  async verifyKnowledgeRecipient(record) {
    if (!this.knowledgeOrganizationCandidate(record)) return
    const { profile, senderId, suggestion, kind, conversationId } = record
    const corpId = this.config.knowledgeAutoReplyCorpId
    const senderKey = senderPolicyKey(record)
    const destination = knowledgeConversationKey(record)
    try {
      const verified = kind === 'group'
        ? await this.verifyKnowledgeGroup(profile, { corpId, conversationId, senderId })
        : await this.lookupKnowledgeEmployee(profile, senderId)
      if (verified && record.suggestion === suggestion && knowledgeConversationKey(record) === destination &&
          senderPolicyKey(record) === senderKey && this.config.knowledgeAutoReplyCorpId === corpId && this.knowledgeOrganizationCandidate(record)) {
        this.verifiedKnowledgeRecipients.set(record, { corpId, senderKey, destination, suggestion, expiresAt: Date.now() + (kind === 'group' ? 5000 : 15000) })
      }
    } catch {
      // Lookup failure never authorizes sending.
    }
  }

  autoReplyPolicy(record, { allowAutoAck = false } = {}) {
    if (this.sourceWorkBlocked(record)) return 'source-rejected'
    if (!this.state.autoReply && !allowAutoAck) return 'global-off'
    const key = senderPolicyKey(record)
    if (!key) return 'missing-identity'
    const policy = this.senderReplyPolicies.get(key)
    if (policy?.blocked) return 'sender-blocked'
    if (record?.autoCancelled || record?.reply?.ok) return 'cancelled'
    if (policy && !(Number(record.at) > policy.changedAt && Number(record.receivedAt ?? record.at) > policy.changedAt)) return 'stale'
    const enabledAt = Number(this.state.autoReplyAt) || 0
    return !allowAutoAck && enabledAt > 0 && !(Number(record.at) >= enabledAt) ? 'stale' : ''
  }

  canAutoReply(record) {
    const autoAck = this.autoAckSuggestions.has(record)
    const destinationAllowed = this.config.allowUnverifiedAutoReply
      ? this.knowledgeOrganizationCandidate(record) : this.knowledgeAutoReplyAllowed(record)
    return !this.autoReplyPolicy(record, { allowAutoAck: autoAck }) && (!this.config.knowledgeEnabled || destinationAllowed)
  }

  autoReplyBlocker(record, { skipDestination = false } = {}) {
    const autoAck = this.autoAckSuggestions.has(record)
    const policy = this.autoReplyPolicy(record, { allowAutoAck: autoAck })
    if (policy) return policy
    if (record?.groupAll === true) return 'group-all-manual-only'
    if (autoAck) {
      if (!this.config.autoAckCompletion || !isFixedAutoAckCandidate(record)) return 'auto-ack-rule-no-longer-matches'
      if (!this.knowledgeOrganizationCandidate(record)) return 'conversation-not-approved'
      if (this.config.allowUnverifiedAutoReply) return ''
      return this.knowledgeAutoReplyAllowed(record) ? '' : 'organization-member-unverified'
    }
    const suggestion = record.suggestion
    const status = suggestion?.knowledgeStatus
    if (suggestion?.replyKind === 'acknowledgement' && !suggestion.contextEvidence) return 'no-context-evidence'
    if (this.config.knowledgeEnabled && suggestion?.replyKind === 'acknowledgement') {
      if (!skipDestination) {
        if (this.config.allowUnverifiedAutoReply) {
          if (!this.knowledgeOrganizationCandidate(record)) return 'conversation-not-approved'
        } else if (!this.knowledgeAutoReplyAllowed(record)) {
          if (!this.knowledgeOrganizationCandidate(record)) return 'conversation-not-approved'
          return record.kind === 'group' ? 'organization-group-unverified' : 'organization-member-unverified'
        }
      }
      if (!suggestion.provider || !suggestion.model || !this.config.knowledgeApprovedModel ||
          `${suggestion.provider}/${suggestion.model}` !== this.config.knowledgeApprovedModel) return 'model-not-approved'
    } else if (this.config.knowledgeEnabled) {
      if (['no-directories', 'model-not-approved', 'no-evidence', 'no-grounded-reply', 'model-error',
        'knowledge-incomplete', 'partial-evidence', 'conflicting-evidence', 'invalid-model-output',
        'qa-project-uncertain', 'qa-save-failed', 'qa-scoped-evidence'].includes(status)) return status
      if (!skipDestination) {
        if (this.config.allowUnverifiedAutoReply) {
          if (!this.knowledgeOrganizationCandidate(record)) return 'conversation-not-approved'
        } else if (!this.knowledgeAutoReplyAllowed(record)) {
          if (!this.knowledgeOrganizationCandidate(record)) return 'conversation-not-approved'
          return record.kind === 'group' ? 'organization-group-unverified' : 'organization-member-unverified'
        }
      }
      if (status !== 'draft' || !suggestion.citations?.length) return 'no-grounded-reply'
      if (suggestion.citations.some(source => source.sourceType === 'dingtalk-history') && suggestion.historySearchComplete !== true) return 'chat-history-incomplete'
      if (`${suggestion.provider}/${suggestion.model}` !== this.config.knowledgeApprovedModel) return 'model-not-approved'
    } else if (status) return 'no-suggestion'
    if (!suggestion?.ok || !suggestion.text?.trim()) return 'no-suggestion'
    if (suggestion.needsHuman !== false) return 'needs-human'
    if (!Number.isFinite(suggestion.confidence) || suggestion.confidence < this.config.minConfidence) return 'below-threshold'
    return ''
  }

  canSendAutomatically(record) {
    return !this.autoReplyBlocker(record)
  }

  cancelAutomaticReply(record) {
    if (!record) return
    const timer = this.automaticReplyTimers.get(record)
    if (timer) {
      clearTimeout(timer)
      this.automaticReplyTimers.delete(record)
      this.automaticReplyTimerSet.delete(timer)
    }
    this.popupAutoReplyReady.delete(record)
    this.pendingAutomaticReplies.delete(record)
  }

  scheduleAutomaticReply(record, payload) {
    if (!record || record.autoCancelled || this.findMessage(record.id) !== record) return false
    this.popupAutoReplyReady.set(record, payload)
    this.pendingAutomaticReplies.add(record)
    const shownAt = this.popupShownAt.get(record)
    if (this.popupEligible.has(record) && !shownAt) {
      record.autoReplyDecision = { code: 'popup-delay', threshold: this.config.minConfidence }
      return true
    }
    const delay = this.popupEligible.has(record)
      ? Math.max(0, shownAt + POPUP_AUTO_REPLY_DELAY_MS - Date.now())
      : 0
    record.autoReplyDecision = delay > 0
      ? { code: 'popup-delay', threshold: this.config.minConfidence }
      : null
    if (delay === 0) return this.tryAutomaticReply(record, payload)
    const timer = setTimeout(() => {
      this.automaticReplyTimerSet.delete(timer)
      this.automaticReplyTimers.delete(record)
      this.tryAutomaticReply(record, payload).catch(() => {})
    }, delay)
    timer.unref?.()
    this.automaticReplyTimers.set(record, timer)
    this.automaticReplyTimerSet.add(timer)
    return true
  }

  async tryAutomaticReply(record, payload) {
    this.cancelAutomaticReply(record)
    if (payload.autoAck) this.autoAckSuggestions.add(record)
    try {
      if (record.autoCancelled || this.findMessage(record.id) !== record) return false
      const blocker = this.autoReplyBlocker(record)
      if (blocker) {
        record.autoReplyDecision = { code: blocker, threshold: this.config.minConfidence }
        record.status = 'suggested'
        this.broadcast()
        this.saveState().catch(() => {})
        return false
      }
      const sent = await this.deliver(record, payload.text, {
        auto: true, autoAck: payload.autoAck === true, imageCount: payload.imageCount, replies: payload.replies,
      })
      if (!sent && !record.autoReplyDecision) record.autoReplyDecision = { code: 'send-failed', threshold: this.config.minConfidence }
      this.broadcast()
      this.saveState().catch(() => {})
      return sent
    } finally {
      if (payload.autoAck) this.autoAckSuggestions.delete(record)
    }
  }

  markPopupShown(record) {
    if (!record || !this.popupEligible.has(record)) return false
    if (!this.popupShownAt.has(record)) this.popupShownAt.set(record, Date.now())
    const ready = this.popupAutoReplyReady.get(record)
    if (ready) this.scheduleAutomaticReply(record, ready)
    return true
  }

  /**
   * 群消息回复要不要先 @ 发送人：谁 @ 我，我就 @ 谁。
   * 私信没有 @ 的概念；群聊需要 conversationId + 对方的 openDingTalkId。
   */
  shouldAtSender(record) {
    if (!this.config.groupReplyAt) return false
    if (!record || record.kind !== 'group') return false
    return String(record.senderId ?? '') !== '' && String(record.conversationId ?? '') !== ''
  }

  /** 关闭自动回复时，把还在排队/生成中的消息标记为「自动回复已取消」，稍后不会补发。 */  cancelPendingAutoReplies() {
    let touched = 0
    for (const record of this.state.messages) {
      if (record.reply && record.reply.ok) continue
      const ready = this.popupAutoReplyReady.get(record)
      if (this.autoAckSuggestions.has(record) || ready?.autoAck === true) continue
      if (record.status === 'suggesting' || record.status === 'received' || record.status === 'sending' || this.pendingAutomaticReplies.has(record)) {
        record.autoCancelled = true
        record.needsHuman = false
        this.cancelAutomaticReply(record)
        if (record.status === 'sending') record.status = 'suggested'
        touched += 1
      }
    }
    return touched
  }

  /** 清空收件箱（重新授权、手动清空都走这里），reason 用于界面提示。 */
  resetInbox(reason = '') {
    this.state.messages = []
    this.seen.clear()
    this.remoteCache.clear()
    this.windows.clear()
    this.state.inboxNotice = reason
    this.broadcast()
    this.saveState().catch(() => {})
  }

  archiveError(error) {
    this.noteRequest('ARCHIVE', `${ROUTE_PREFIX}/action`, 500, String(error?.code || 'archive-persist-failed'))
    return { ok: false, error: '无法保存本地归档，未执行本次变更 / Could not save local archives; no changes applied' }
  }

  async archiveAll() {
    if (this.archivePending.size) return { ok: false, error: '正在归档，请稍候 / Archiving in progress' }
    if (this.pendingSourceRefusals.size) return { ok: false, error: '正在保存拒收设置，请稍候 / Source refusal in progress' }
    const batch = this.state.messages.slice()
    if (!batch.length) return { ok: true, count: 0 }
    if (this.sendingReplies.size) {
      return { ok: false, error: '有回复正在发送，请等发送结束后再归档 / Wait for replies to finish sending before archiving' }
    }
    const archivedAt = Date.now()
    this.archivePending = new Set(batch)
    try {
      await this.queueStateWrite(async () => {
        const selected = this.archivePending
        const archives = [...batch.map(record => ({
          ...record,
          ...(record.status === 'suggesting' ? { status: record.suggestion?.ok ? 'suggested' : 'received' } : {}),
          archivedAt,
        })), ...this.state.archives]
        await this.writeState(this.statePayload({
          messages: this.state.messages.filter(record => !selected.has(record)),
          archives,
        }))
        // Keep messages that arrived while the write was in flight; their queued saves run after this commit.
        this.state.messages = this.state.messages.filter(record => !selected.has(record))
        this.state.archives = archives
        for (const record of batch) {
          this.archivedIds.add(record.id)
          this.pendingPopups.delete(record)
          this.suggestionRuns.delete(record)
        }
        const ids = new Set(batch.map(record => record.id))
        this.suggestQueue = this.suggestQueue.filter(id => !ids.has(id))
        this.state.inboxNotice = ''
      })
    } catch (error) {
      // An interrupted suggestion must not resume automatically after a failed archive write.
      for (const record of batch) {
        this.suggestionRuns.delete(record)
        if (record.status === 'suggesting') record.status = record.suggestion?.ok ? 'suggested' : 'received'
      }
      this.broadcast()
      return this.archiveError(error)
    } finally {
      this.archivePending.clear()
    }
    this.broadcast()
    return { ok: true, count: batch.length }
  }

  async cleanArchives({ retentionDays, now = Date.now() } = {}) {
    return this.queueStateWrite(async () => {
      const days = retentionDays ?? this.state.archiveRetentionDays
      const cutoff = days === 0 ? -Infinity : now - days * ARCHIVE_CHECK_INTERVAL
      const removed = this.state.archives.filter(item => item.archivedAt <= cutoff && !this.downloadingImages.has(item.images))
      const removedSet = new Set(removed)
      const archives = removed.length ? this.state.archives.filter(item => !removedSet.has(item)) : this.state.archives
      const garbage = [...new Set([...this.state.archiveMediaGarbage,
        ...removed.flatMap(item => (Array.isArray(item.images) ? item.images : []).map(image => archiveMediaPath(image?.file)).filter(Boolean)),
      ])]
      if (removed.length || days !== this.state.archiveRetentionDays) {
        // Commit deletion first, so a failed state write can never leave live records with missing attachments.
        await this.writeState(this.statePayload({ archives, archiveRetentionDays: days, archiveMediaGarbage: garbage }))
        this.state.archives = archives
        this.state.archiveRetentionDays = days
        this.state.archiveMediaGarbage = garbage
        for (const record of removed) this.archivedIds.delete(record.id)
        this.broadcast()
      }
      if (garbage.length) {
        try {
          await this.collectArchiveMedia(garbage)
        } catch (error) {
          // The durable garbage list survives interruption and is retried on the next pass.
          this.noteRequest('ARCHIVE', `${ROUTE_PREFIX}/media`, 500, String(error?.code || 'archive-media-cleanup-failed'))
        }
      }
      return { ok: true, removed: removed.length }
    })
  }

  async collectArchiveMedia(garbage) {
    const root = await realpath(this.dataDir())
    const dir = join(root, 'media')
    // Do not follow a symlink out of the plugin's media directory.
    const realDir = await realpath(dir).catch(error => {
      if (error?.code === 'ENOENT') return null
      throw error
    })
    if (realDir !== null && realDir !== dir) return
    const remaining = []
    if (realDir !== null) {
      for (const file of garbage) {
        const key = process.platform === 'win32' ? file.toLowerCase() : file
        const referenced = [this.state.messages, this.state.archives].some(records => records.some(record =>
          Array.isArray(record.images) && record.images.some(image => {
            const ref = String(image?.file ?? '').replace(/\\/g, '/')
            return (process.platform === 'win32' ? ref.toLowerCase() : ref) === key
          })))
        if (referenced) {
          remaining.push(file)
          continue
        }
        try {
          await unlink(join(root, file))
        } catch (error) {
          if (error?.code !== 'ENOENT') remaining.push(file)
        }
      }
    }
    if (remaining.length === garbage.length) return
    await this.writeState(this.statePayload({ archiveMediaGarbage: remaining }))
    this.state.archiveMediaGarbage = remaining
  }

  enqueueSuggestion(record) {
    if (!this.config.autoSuggest) {
      record.status = 'received'
      return
    }
    if (!this.suggestQueue.includes(record.id)) this.suggestQueue.push(record.id)
    this.pumpSuggestQueue()
  }

  pumpSuggestQueue() {
    while (this.suggestBusy < SUGGEST_CONCURRENCY && this.suggestQueue.length > 0) {
      const id = this.suggestQueue.shift()
      const record = this.findMessage(id)
      if (!record || record.suggestion !== null) continue
      this.suggestBusy += 1
      this.refreshSuggestion(id)
        .catch(() => {})
        .finally(() => {
          this.suggestBusy -= 1
          this.pumpSuggestQueue()
        })
    }
  }

  async tryFixedAutoAck(record) {
    if (!this.config.autoAckCompletion || !isFixedAutoAckCandidate(record)) return false
    const suggestion = {
      text: COMPLETION_AUTO_ACK_TEXT,
      replies: [COMPLETION_AUTO_ACK_TEXT],
      confidence: 1,
      needsHuman: false,
      reason: 'fixed-auto-ack',
      provider: 'workhub-rule',
      model: 'fixed-auto-ack',
      ok: true,
      at: Date.now(),
      contextCount: 0,
    }
    record.suggestion = suggestion
    this.autoAckSuggestions.add(record)
    try {
      if (!this.config.allowUnverifiedAutoReply && this.knowledgeOrganizationCandidate(record)) await this.verifyKnowledgeRecipient(record)
      const blocker = this.autoReplyBlocker(record)
      if (blocker) {
        record.status = 'needs-human'
        record.needsHuman = true
        record.autoReplyDecision = { code: blocker }
        this.broadcast()
        this.saveState().catch(() => {})
        return true
      }
      record.status = 'suggested'
      record.error = ''
      this.broadcast()
      const sent = await this.scheduleAutomaticReply(record, {
        text: COMPLETION_AUTO_ACK_TEXT, autoAck: true, imageCount: 0, replies: [COMPLETION_AUTO_ACK_TEXT],
      })
      if (!sent && !record.autoReplyDecision) record.autoReplyDecision = { code: 'send-failed' }
      this.saveState().catch(() => {})
      return true
    } catch {
      record.status = 'needs-human'
      record.needsHuman = true
      record.autoReplyDecision = { code: 'organization-member-unverified' }
      this.broadcast()
      this.saveState().catch(() => {})
      return true
    } finally {
      this.autoAckSuggestions.delete(record)
    }
  }

  async refreshSuggestion(id, { manual = false } = {}) {
    const record = this.findMessage(id)
    if (!record) return

    const key = rejectionKeyOf(record)
    const waitForRefusal = () => this.pendingSourceRefusals.get(key)?.catch(() => {})
    let pending = waitForRefusal()
    if (pending) await pending
    if (this.findMessage(id) !== record || this.sourceWorkBlocked(record) || record.manualIntervention) return
    if (await this.tryFixedAutoAck(record)) return
    if (!manual && this.config.acknowledgementReplies && isAcknowledgementOnly(record.text)) {
      record.suggestion = {
        text: '', replies: [], confidence: 1, needsHuman: false,
        reason: '对方已确认，避免重复回复', replyKind: 'no-reply', at: Date.now(),
      }
      record.status = 'suggested'
      record.error = ''
      record.autoReplyDecision = { code: 'no-reply', threshold: this.config.minConfidence }
      this.broadcast()
      this.saveState().catch(() => {})
      return
    }

    const run = { controller: new AbortController() }
    const isCurrentRun = () => this.findMessage(id) === record && this.suggestionRuns.get(record) === run &&
      !this.sourceWorkBlocked(record) && !record.manualIntervention && !run.controller.signal.aborted
    this.suggestionRuns.set(record, run)
    record.status = 'suggesting'
    record.error = ''
    this.broadcast()

    const llm = this.ctx?.get?.('llm')
    const selection = await this.resolveSelection()

    const knowledge = this.config.knowledgeEnabled
    let history = []
    let imageBlocks = []
    let result
    let acknowledgementHistory = []
    if (this.config.acknowledgementReplies) {
      const localHistory = this.windowEntries(record)
      const localCandidate = shouldClassifyAcknowledgement(record, localHistory)
      if (localCandidate || mayNeedAcknowledgementHistory(record)) {
        acknowledgementHistory = await this.buildHistory(record)
        pending = waitForRefusal()
        if (pending) await pending
        if (!isCurrentRun()) return
        if (shouldClassifyAcknowledgement(record, acknowledgementHistory)) {
          result = await generateAcknowledgementSuggestion({
            llm, selection, record, history: acknowledgementHistory, selfName: this.state.selfName || '我',
            timeoutMs: this.config.suggestTimeoutMs,
            signal: run.controller.signal,
          })
          pending = waitForRefusal()
          if (pending) await pending
          if (!isCurrentRun()) return
        }
      }
    }
    if (result?.replyKind === 'acknowledgement') {
      result.contextEvidence = Boolean(String(record.text ?? '').trim())
    } else if (knowledge) {
      const empty = (knowledgeStatus) => ({ ok: false, reply: '', replies: [], confidence: 0, needsHuman: true, reason: '', knowledgeStatus })
      const wholeLibrary = this.config.knowledgeWholeLibrary
      const approved = selection && this.config.knowledgeApprovedModel === `${selection.provider}/${selection.model}`
      const context = wholeLibrary ? filterKnowledgeContext(knowledgeContext(record,
        this.state.messages.filter(item => !this.archivePending.has(item)), this.config.windowMessages)) : []
      const normalizedQuestion = normalizeKnowledgeQuestion(record.text)
      const retrievalQuestion = normalizeKnowledgeQuestion(knowledgeContextQuery(normalizedQuestion, context))
      const approvedNotes = wholeLibrary ? this.conversationFollow.approvedNotes(record) : []
      const indexed = wholeLibrary ? await searchKnowledge({ root: this.config.knowledgeRoot, wholeLibrary, question: retrievalQuestion, approvedNotes }) : null
      const taskLinked = /(?:dingtalk:\/\/dingtalkclient\/action\/open_platform_link|teambition\.com\/detail\/tasks\/)/iu.test(record.text)
      const chatSearch = wholeLibrary && approved && taskLinked
        ? await this.searchRelatedChatHistory(record)
        : { complete: false, queries: [], messages: [] }
      if (!wholeLibrary && this.config.knowledgeDirectories.length === 0) {
        result = empty('no-directories')
      } else if (indexed && !['ready', 'no-evidence'].includes(indexed.status) && !(wholeLibrary && approved && taskLinked)) {
        result = empty(indexed.status)
      } else if (!approved) {
        result = empty('model-not-approved')
      } else {
        const documentSources = indexed?.sources ?? await searchKnowledge({ root: this.config.knowledgeRoot, directories: this.config.knowledgeDirectories, question: normalizedQuestion })
        const historySources = wholeLibrary ? chatSearch.messages : []
        const currentSource = wholeLibrary && taskLinked ? [{
          sourceType: 'dingtalk-current', title: `当前钉钉来信 · ${String(record.sender ?? '会话成员').slice(0, 80)}`,
          section: new Date(record.at).toISOString(), conversationTitle: String(record.conversationTitle ?? '').slice(0, 120),
          messageId: String(record.messageId ?? ''), at: record.at, text: normalizedQuestion.slice(0, 640),
        }] : []
        const chatSources = [...historySources, ...currentSource].map((source, index) => ({ ...source, id: `C${index + 1}` }))
        const sources = [...documentSources, ...chatSources]
        let questions = indexed?.questions ?? null
        if (wholeLibrary && Array.isArray(questions)) {
          if (questions.length === 0 && chatSources.length > 0) questions = [{ id: 'Q1', text: 'Write a concise reply supported by the current message and relevant chat history.', candidates: [] }]
          questions = questions.map(question => ({ ...question,
            candidates: [...new Set([...question.candidates, ...chatSources.map(source => source.id)])] }))
        }
        const hasChatSources = chatSources.length > 0
        const synthesize = wholeLibrary && this.config.knowledgeQaSynthesis && !hasChatSources
        if (sources.length === 0 || (wholeLibrary && (!Array.isArray(questions) || questions.some(question => question.candidates.length === 0)))) {
          result = empty(indexed?.status === 'knowledge-incomplete' ? 'knowledge-incomplete' : 'no-evidence')
        } else {
          pending = waitForRefusal()
          if (pending) await pending
          if (!isCurrentRun()) return
          const preferred = hasChatSources ? null : indexed?.preferredDocument
          const startedAt = performance.now()
          const generate = (inputSources, inputQuestions, preferredDocument, timeoutMs) => generateSuggestion({ llm, selection,
            prompt: buildKnowledgePrompt(normalizedQuestion, inputSources, inputQuestions, { context,
              synthesize: synthesize && !preferredDocument, preferredDocument, chatHistoryComplete: chatSearch.complete }),
            timeoutMs, knowledgeSources: inputSources, knowledgeQuestions: inputQuestions,
            knowledgeSynthesis: synthesize, knowledgeDirectOnly: Boolean(preferredDocument), signal: run.controller.signal })
          if (preferred) {
            const preferredIds = new Set(preferred.candidates)
            const focusedSources = sources.filter(source => preferredIds.has(source.id) && source.path === preferred.path)
            const validIds = new Set(focusedSources.map(source => source.id))
            const focusedQuestions = questions.map(question => ({ ...question, candidates: question.candidates.filter(id => validIds.has(id)) }))
            if (focusedQuestions.every(question => question.candidates.length > 0)) {
              result = await generate(focusedSources, focusedQuestions, preferred, Math.max(1000, Math.floor(this.config.suggestTimeoutMs * 0.6)))
            }
          }
          // Reassess coverage with complementary original records if one candidate cannot answer everything.
          if (!result || (!result.ok && (['no-evidence', 'partial-evidence', 'invalid-model-output'].includes(result.knowledgeStatus) ||
            result.knowledgeDiagnostic === 'model-timeout'))) {
            pending = waitForRefusal()
            if (pending) await pending
            if (!isCurrentRun()) return
            const remaining = this.config.suggestTimeoutMs - (performance.now() - startedAt)
            if (remaining > 0) result = await generate(sources, questions, null, Math.ceil(remaining))
          }
          // Provider errors can echo the request; do not persist or display those details in this mode.
          if (!result || (!result.ok && !result.knowledgeStatus)) result = empty('model-error')
          if (result.ok && result.document) {
            pending = waitForRefusal()
            if (pending) await pending
            if (!isCurrentRun()) return
            if (result.document.sources.some(source => approvedNotes.includes(source.path))) {
              // Never copy conversation-scoped information into an unscoped QA document.
              result = empty('qa-scoped-evidence')
            } else {
              const saved = await saveKnowledgeQa({ root: this.config.knowledgeRoot, ...result.document })
              result = saved.status === 'saved' ? { ...result, qaSaved: true } : empty(saved.status)
            }
          }
          // Retain counts and completeness only; never persist the separate model context or proposed QA text.
          result.contextCount = context.length + historySources.length
          if (hasChatSources) {
            result.historySearchComplete = chatSearch.complete
            if (!chatSearch.complete) {
              result.knowledgeDiagnostic ||= 'chat-history-incomplete'
              result.reason ||= '钉钉历史检索不完整；当前建议仅根据本条来信生成。 / DingTalk history search is incomplete; this draft uses only the incoming message.'
            }
          }
          if (result.ok && !chatSearch.complete && result.citations?.some(source => source.sourceType === 'dingtalk-history')) {
            result.needsHuman = true
          }
        }
      }
    } else {
      history = await this.buildHistory(record)
      pending = waitForRefusal()
      if (pending) await pending
      if (!isCurrentRun()) return
      const image = await this.buildImageBlocks(record, selection, llm)
      pending = waitForRefusal()
      if (pending) await pending
      if (!isCurrentRun()) return
      imageBlocks = image.blocks
      const prompt = buildSuggestPrompt({ record, history, selfName: this.state.selfName || '我',
        imageNote: image.note, imageCount: imageBlocks.length, maxReplies: this.config.multiSendMax })
      result = await generateSuggestion({ llm, selection, prompt, images: imageBlocks, timeoutMs: this.config.suggestTimeoutMs, signal: run.controller.signal })
    }

    pending = waitForRefusal()
    if (pending) await pending
    if (!isCurrentRun()) return
    const current = record

    current.suggestion = {
      text: result.reply,
      // 模型给出的「多条消息」：界面上会提示将分几条发送，自动回复时按顺序依次发出。
      replies: Array.isArray(result.replies) && result.replies.length > 0 ? result.replies : [result.reply].filter(Boolean),
      confidence: result.confidence,
      needsHuman: result.needsHuman,
      reason: result.reason,
      model: result.model,
      provider: result.provider,
      ok: result.ok,
      imageCount: imageBlocks.length,
      contextCount: result.contextCount ?? history.length,
      ...(result.replyKind ? { replyKind: result.replyKind } : {}),
      ...(result.acknowledgementIntent ? { acknowledgementIntent: result.acknowledgementIntent } : {}),
      ...(result.contextEvidence ? { contextEvidence: true } : {}),
      ...(knowledge && result.replyKind !== 'acknowledgement' ? { knowledgeStatus: result.knowledgeStatus ?? 'draft', citations: result.citations ?? [],
        ...(result.qaSaved ? { qaSaved: true } : {}),
        ...(result.historySearchComplete !== undefined ? { historySearchComplete: result.historySearchComplete } : {}),
        ...(result.knowledgeDiagnostic ? { knowledgeDiagnostic: result.knowledgeDiagnostic } : {}) } : {}),
      at: Date.now(),
    }

    if (!manual && knowledge && this.config.knowledgeAutoReplyCorpId && !this.config.allowUnverifiedAutoReply &&
        !this.autoReplyBlocker(current, { skipDestination: true })) {
      await this.verifyKnowledgeRecipient(current)
      pending = waitForRefusal()
      if (pending) await pending
      if (!isCurrentRun()) return
    }
    const blocker = manual ? 'manual' : this.autoReplyBlocker(current)
    current.autoReplyDecision = blocker ? {
      code: blocker,
      ...(blocker === 'chat-history-incomplete' ? { reason: '钉钉聊天历史检索不完整，已转人工确认 / DingTalk history search is incomplete; manual review required' } : {}),
      threshold: this.config.minConfidence,
    } : null
    if (!blocker) {
      current.status = 'suggested'
      await this.scheduleAutomaticReply(current, { text: result.reply, imageCount: imageBlocks.length, replies: result.replies })
      if (!isCurrentRun()) return
      if (!current.reply?.ok && !current.autoReplyDecision) current.autoReplyDecision = { code: 'send-failed' }
    } else {
      const review = !manual && this.canAutoReply(current) && !this.autoReplyPolicy(current)
      current.status = review || (!result.ok && (knowledge || result.format === 'json-empty'))
        ? 'needs-human' : result.ok ? 'suggested' : 'failed'
      current.needsHuman = this.config.notifyModal && (review || (manual && result.format === 'json-empty'))
      if (manual || review) current.dismissed = false
      current.error = result.ok || result.format === 'json-empty' ? '' : result.reason
    }

    this.broadcast()
    this.saveState().catch(() => {})
  }

  runReplyCommand(args) {
    return runDws(this.config.dwsPath, args, { timeoutMs: 45000 })
  }

  /** 真正把回复发到钉钉。 */
  async deliver(record, text, options) {
    if (this.sourceWorkBlocked(record) || this.sendingReplies.has(record) || this.archivePending.has(record) || this.archivedIds.has(record.id)) return false
    this.sendingReplies.add(record)
    try {
      return await this.deliverReply(record, text, options)
    } finally {
      this.sendingReplies.delete(record)
    }
  }

  async deliverReply(record, text, { auto = false, autoAck = false, imageCount = 0, replies = [] } = {}) {
    if (this.sourceWorkBlocked(record)) return false
    const key = rejectionKeyOf(record)
    const waitForRefusal = () => this.pendingSourceRefusals.get(key)?.catch(() => {})
    const destinationBlocked = profile => this.sourceWorkBlocked(record) ||
      (profile !== record.profile && this.sourceWorkBlocked({ ...record, profile }))
    const replyPrefix = autoAck ? '' : this.config.replyPrefix
    // 群消息回复前先 @ 发送人（可配置 groupReplyAt 关闭），私信不需要。
    const atSender = !autoAck && this.shouldAtSender(record)
    const body = composeReplyBody({ record, text, replyPrefix, atSender })
    if (body === '') return false

    // 防呆：模型偶尔会把整段 JSON 当正文返回（例如 reply 为空、只有 reason 的情况）。
    // 那串东西发到钉钉会被当成结构化消息体，服务端直接报「请求参数不能为空」，
    // 所以在这里拦下，换成一句人能看懂的错误。
    if (looksLikeJsonEnvelope(body)) {
      record.reply = {
        text: body.slice(0, 400),
        at: Date.now(),
        atSender,
        ok: false,
        error: '回复内容看起来是模型的原始 JSON，不是能直接发送的文本。请点「换一条建议」，或手动输入回复后再发送。',
        auto,
      }
      record.status = 'failed'
      this.broadcast()
      await this.saveState().catch(() => {})
      return false
    }

    // 自动回复在「模型思考的这几秒」里可能已被用户关掉，或这条消息早于本次开启时间：
    // 发之前再判一次状态，避免关掉开关后仍然把回复发出去。
    if (auto && !this.canSendAutomatically(record)) {
      record.autoReplyDecision = { code: this.autoReplyBlocker(record) }
      record.status = 'suggested'
      record.autoCancelled = true
      record.needsHuman = false
      record.reply = null
      this.broadcast()
      this.saveState().catch(() => {})
      return false
    }

    const imagesUsed = Math.max(
      imageCount,
      Array.isArray(record.images) ? record.images.filter((item) => item.state === 'ready').length : 0,
    )

    if (record.kind === 'group' && record.conversationId === '') {
      record.reply = { text: String(text ?? ''), at: Date.now(), atSender, ok: false, error: '缺少群会话 ID，无法发送', auto }
      record.status = 'failed'
      this.broadcast()
      return false
    }
    if (record.kind !== 'group' && record.senderId === '') {
      record.reply = { text: String(text ?? ''), at: Date.now(), atSender, ok: false, error: '缺少对方 openDingTalkId，无法发送', auto }
      record.status = 'failed'
      this.broadcast()
      return false
    }

    // 上一次已经撞过幂等键（旧版本固定键留下的历史记录）时，直接从 -r2 开始，
    // 免得用户点一次失败、再点一次才成功。旧记录只有 error 文本，所以两种都认。
    const burnedKey = Boolean(
      (record.reply && record.reply.duplicate) ||
        isDuplicateSendFailure(record.error) ||
        isDuplicateSendFailure(record.reply && record.reply.error),
    )
    const attempt = Math.max(0, Number(record.sendAttempts) || 0, burnedKey ? 1 : 0)
    record.sendAttempts = attempt + 1
    const parts = planReplyParts({
      text,
      replies,
      multiSend: this.config.multiSend,
      max: this.config.multiSendMax,
    })
    if (parts.length === 0) return false

    const sent = []
    const authorizedSuggestion = record.suggestion
    const analysisSource = auto ? {
      kind: authorizedSuggestion.knowledgeStatus ? 'knowledge' : 'conversation',
      contextCount: authorizedSuggestion.contextCount ?? 0,
      imageCount: authorizedSuggestion.imageCount ?? 0,
      citations: (authorizedSuggestion.citations ?? []).map(({ title, section }) => ({ title, section })),
    } : undefined
    let failureText = ''
    let duplicateAny = false
    let cancelled = false
    if (auto) record.status = 'sending'
    for (let index = 0; index < parts.length; index += 1) {
      let pending = waitForRefusal()
      if (pending) await pending
      const profile = auto ? record.profile : this.knownProfile(record.profile)
      if (destinationBlocked(profile || this.state.currentProfile)) return false
      if (auto && (record.suggestion !== authorizedSuggestion || !this.canSendAutomatically(record))) {
        record.autoReplyDecision = { code: this.autoReplyBlocker(record) || 'cancelled' }
        cancelled = true
        break
      }
      const part = parts[index]
      const partIndex = index + 1
      // 只有第一条带 @ 提及，避免群里被连 @ 多次。
      const partAt = atSender && partIndex === 1
      const partBody = composeReplyBody({ record, text: part, replyPrefix, atSender: partAt })
      if (partBody === '') continue
      const args = buildSendArgs({
        record: { ...record, profile },
        body: partBody,
        auto,
        dryRun: this.config.dryRun,
        attempt,
        atSender: partAt,
        partIndex,
      })
      let result = await this.runReplyCommand(args)
      pending = waitForRefusal()
      if (pending) await pending
      if (this.sourceWorkBlocked(record)) return false
      let payload = parseLooseJson(result.stdout)
      // 记录里的 profile 已被移除（例如重新授权后 profile 标识变化）时，回退到 dws 当前登录账号重试一次。
      if (!auto && result.code !== 0 && /profile\b.*not found/i.test(`${result.stderr}${result.stdout}`) && args.includes('--profile')) {
        if (destinationBlocked(this.state.currentProfile)) return false
        const retryArgs = buildSendArgs({
          record: { ...record, profile: '' },
          body: partBody,
          auto,
          dryRun: this.config.dryRun,
          attempt,
          atSender: partAt,
          partIndex,
        })
        result = await this.runReplyCommand(retryArgs)
        pending = waitForRefusal()
        if (pending) await pending
        if (this.sourceWorkBlocked(record)) return false
        payload = parseLooseJson(result.stdout)
      }
      const failed =
        result.code !== 0 ||
        (payload &&
          (payload.ok === false ||
            typeof payload?.error === 'string' ||
            (payload?.error && typeof payload.error === 'object')))
      const duplicate = failed && isDuplicateSendFailure(`${result.stderr}\n${result.stdout}\n${describeFailure(result)}`)
      if (duplicate) duplicateAny = true
      sent.push({ text: part, ok: !failed, error: failed ? (duplicate ? '幂等键重复（已提交过）' : describeFailure(result)) : '' })
      if (failed) {
        failureText = duplicate
          ? '钉钉提示这条回复已经用同一个幂等键提交过（Request is repeated）。如果对方没收到，再点「发送」会自动换新的幂等键重发。'
          : describeFailure(result)
        break
      }
      // 连续发多条时留一点间隔，读起来更像人发的，也避免触发钉钉的频率限制。
      if (partIndex < parts.length) {
        await new Promise((resolve) => setTimeout(resolve, Math.max(100, this.config.multiSendDelayMs)))
      }
    }

    if (cancelled) {
      record.autoCancelled = true
      if (sent.length === 0) {
        record.status = 'suggested'
        this.broadcast()
        this.saveState().catch(() => {})
        return false
      }
      failureText = '自动回复已停止，仅前面的消息已提交 / Auto-reply stopped after partial delivery'
    }
    const failed = failureText !== ''
    record.reply = {
      // 存纯回复正文（不含 <@id> 占位符），界面上用 atSender 标记「已 @ 对方」。
      text: sent.map((item) => item.text).join('\n'),
      parts: sent,
      partCount: parts.length,
      at: Date.now(),
      atSender,
      ok: !failed,
      error: failureText,
      auto,
      dryRun: this.config.dryRun === true,
      duplicate: duplicateAny,
      attempt: record.sendAttempts,
      ...(analysisSource && sent.some(item => item.ok) ? { analysisSource } : {}),
      matchBy: imagesUsed > 0 ? 'images' : 'text',
      imageCount: imagesUsed,
    }
    if (auto && failed && !record.autoReplyDecision) record.autoReplyDecision = { code: 'send-failed' }
    record.status = failed ? 'failed' : auto ? 'auto-replied' : 'replied'
    if (failed) record.error = record.reply.error
    else {
      record.error = ''
      record.needsHuman = false
      if (this.config.dryRun === true) record.error = '演练模式：仅预览发送内容，未真实发送'
      // 我发出去的回复也进窗口，下一轮 AI 才知道「我刚刚已经回过什么」。
      this.remember(record, {
        direction: 'out',
        sender: this.state.selfName || '我',
        text: record.reply.text,
        at: record.reply.at,
        key: `${record.id}:reply`,
      })
    }
    this.broadcast()
    this.saveState().catch(() => {})
    return !failed
  }

  // ---------------------------------------------------------------------- HTTP

  handleHttp(ctx, req, res) {
    this.dispatchHttp(ctx, req, res).catch((error) => {
      try {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }))
      } catch {
        // 响应可能已经结束。
      }
    })
  }

  async dispatchHttp(ctx, req, res) {
    const connection = ctx?.get?.('connection')
    if (!connection || typeof connection.requestRejection !== 'function') {
      this.sendJson(res, 503, { ok: false, error: 'connection service unavailable' })
      return
    }
    const rejection = connection.requestRejection(req)
    if (rejection !== undefined) {
      const status = Number(rejection) || 403
      const detail = `rejected site=${req.headers?.['sec-fetch-site'] ?? '-'} origin=${req.headers?.origin ?? '-'} host=${req.headers?.host ?? '-'}`
      this.noteRequest(String(req.method ?? 'GET'), String(req.url ?? '/'), status, detail)
      this.sendJson(res, status, { ok: false, error: status === 401 ? 'unauthorized' : 'forbidden' })
      return
    }

    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const path = url.pathname
    const method = (req.method ?? 'GET').toUpperCase()

    if (path === `${ROUTE_PREFIX}/state` && method === 'GET') {
      this.sendJson(res, 200, { ok: true, state: this.snapshot() })
      return
    }

    if (path === `${ROUTE_PREFIX}/events` && method === 'GET') {
      this.attachSse(res)
      return
    }

    // 插件图标：GET /icon —— 客户端侧边栏与面板头部渲染彩色图标用
    if (path === `${ROUTE_PREFIX}/icon` && method === 'GET') {
      try {
        const bytes = await this.readIcon()
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': String(bytes.length),
          'cache-control': 'private, max-age=86400',
        })
        res.end(bytes)
      } catch (error) {
        this.sendJson(res, 404, { ok: false, error: String(error?.message || error) })
      }
      return
    }

    // 消息图片：GET /media?id=<消息 id>&i=<序号>
    if (path === `${ROUTE_PREFIX}/media` && method === 'GET') {
      const id = url.searchParams.get('id') ?? ''
      const index = Number.parseInt(url.searchParams.get('i') ?? '0', 10)
      const inboxRecord = this.findMessage(id)
      const record = inboxRecord || this.state.archives.find(item => item.id === id)
      if (!record) {
        this.sendJson(res, 404, { ok: false, error: 'message not found' })
        return
      }
      try {
        const media = await this.readMedia(record, Number.isFinite(index) ? index : 0)
        if (!media) {
          this.sendJson(res, 404, { ok: false, error: 'image not available' })
          return
        }
        res.writeHead(200, {
          'content-type': media.mediaType,
          'content-length': String(media.bytes.length),
          'cache-control': inboxRecord ? 'private, max-age=600' : 'private, no-store',
        })
        res.end(media.bytes)
      } catch (error) {
        this.sendJson(res, 500, { ok: false, error: String(error?.message || error) })
      }
      return
    }

    if (path === `${ROUTE_PREFIX}/action` && method === 'POST') {
      const body = await this.readBody(req)
      let payload = null
      try {
        payload = JSON.parse(body || '{}')
      } catch {
        this.noteRequest(method, path, 400, 'invalid json body')
        this.sendJson(res, 400, { ok: false, error: 'invalid json body' })
        return
      }
      const result = await this.handleAction(ctx, payload ?? {})
      this.noteRequest(method, path, 200, String(payload?.type ?? ''))
      const response = { ok: result.ok !== false, ...result }
      if (payload?.type !== 'list-archives' && !String(payload?.type ?? '').startsWith('conversation-notes-')) response.state = this.snapshot()
      this.sendJson(res, 200, response)
      return
    }

    // 某些宿主/浏览器组合里 POST 会被安全护栏拦下（GET 正常），客户端会自动改用
    // 带查询参数的 GET /action... 作为兜底通道，两边执行同一套 handleAction。
    if (path === `${ROUTE_PREFIX}/action` && method === 'GET') {
      const payload = {}
      for (const [key, raw] of url.searchParams.entries()) {
        if (key === 'value') payload[key] = Number(raw)
        else if (raw === 'true') payload[key] = true
        else if (raw === 'false') payload[key] = false
        else payload[key] = raw
      }
      if (String(payload.type ?? '').startsWith('conversation-notes-')) {
        this.sendJson(res, 405, { ok: false, error: 'Conversation organization actions require POST' })
        return
      }
      if (payload.type === 'set-source-rejected') {
        this.sendJson(res, 405, { ok: false, error: 'Source refusal actions require POST' })
        return
      }
      if (['archive-all', 'list-archives', 'archive-retention'].includes(payload.type)) {
        this.sendJson(res, 405, { ok: false, error: 'Archive actions require POST' })
        return
      }
      const result = await this.handleAction(ctx, payload)
      this.noteRequest(method, path, 200, String(payload.type ?? ''))
      this.sendJson(res, 200, { ok: result.ok !== false, ...result, state: this.snapshot() })
      return
    }

    this.sendJson(res, 404, { ok: false, error: 'not found' })
  }

  /** 记录最近若干次 API 请求，便于排查「按钮点了没反应」这类环境问题。 */
  noteRequest(method, path, status, detail = '') {
    const entry = { at: Date.now(), method, path, status, detail: String(detail).slice(0, 120) }
    if (!Array.isArray(this.requestLog)) this.requestLog = []
    this.requestLog.push(entry)
    if (this.requestLog.length > 20) this.requestLog.splice(0, this.requestLog.length - 20)
    if (status >= 400) this.lastError = `${method} ${path} → ${status}`
    const line = `${new Date(entry.at).toISOString()} ${method} ${path} ${status} ${entry.detail}\n`
    appendFile(join(this.dataDir(), 'http-debug.log'), line).catch(() => {})
  }

  async readBody(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > BODY_LIMIT) throw new Error('request body too large')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  sendJson(res, status, payload) {
    try {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(payload))
    } catch {
      // 连接已断开。
    }
  }

  attachSse(res) {
    try {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write(`data: ${JSON.stringify(this.snapshot())}\n\n`)
    } catch {
      return
    }

    this.sseClients.add(res)
    const ping = setInterval(() => {
      if (this.stopped) return
      try {
        res.write(': ping\n\n')
      } catch {
        // 忽略。
      }
    }, 25000)
    if (typeof ping.unref === 'function') ping.unref()

    res.on('close', () => {
      clearInterval(ping)
      this.sseClients.delete(res)
    })
  }

  broadcast() {
    if (this.sseClients.size === 0) return
    const frame = `data: ${JSON.stringify(this.snapshot())}\n\n`
    for (const res of this.sseClients) {
      try {
        res.write(frame)
      } catch {
        this.sseClients.delete(res)
      }
    }
  }

  // -------------------------------------------------------------------- action

  async handleAction(ctx, payload) {
    const type = String(payload.type ?? '')
    if (type.startsWith('conversation-notes-')) {
      if (!this.config.enabled || !this.config.knowledgeWholeLibrary || this.archiveLoading) {
        return { ok: false, error: '全文档库或收件箱未就绪 / Full-library inbox is unavailable' }
      }
      return this.conversationFollow.action(this, { ...payload, type }, (args, options) => runDws(this.config.dwsPath, args, options))
    }

    switch (type) {
      case 'set-auto-reply': {
        const enabled = Boolean(payload.enabled)
        this.state.autoReply = enabled
        this.state.autoReplyTouched = true
        // 记录「本次开启」的时刻：只有在这之后到达的消息才允许自动回复，
        // 这样关掉再打开不会把关闭期间积压的旧消息补发出去。
        if (enabled) this.state.autoReplyAt = Date.now()
        if (!enabled) this.cancelPendingAutoReplies()
        this.broadcast()
        await this.saveState()
        return { ok: true }
      }

      case 'set-source-rejected': {
        if (!this.config.enabled || this.archiveLoading) return { ok: false, error: '收件箱不可用 / Inbox unavailable' }
        return this.setSourceRejected(payload)
      }

      case 'set-source-popup': {
        const record = this.findMessage(String(payload.id ?? ''))
        const key = this.popupSourceKey(record)
        if (!key || typeof payload.enabled !== 'boolean') return { ok: false, error: '无法确认消息来源 / Message source unavailable' }
        if (payload.enabled) this.mutedPopupSources.delete(key)
        else {
          this.mutedPopupSources.add(key)
          for (const item of this.state.messages) {
            if (this.popupSourceKey(item) === key) this.pendingPopups.delete(item)
          }
        }
        this.broadcast()
        await this.saveState()
        return { ok: true }
      }

      case 'popup-shown': {
        const record = this.findMessage(String(payload.id ?? ''))
        return { ok: this.markPopupShown(record) }
      }

      case 'manual-intervention': {
        const record = this.findMessage(String(payload.id ?? ''))
        if (!record || !this.pendingPopups.has(record)) return { ok: false, error: '弹窗已关闭或消息不存在 / Popup closed or message not found' }
        if (record.reply?.ok || this.sendingReplies.has(record)) return { ok: false, error: '回复已发送或正在发送 / Reply already sent or in progress' }
        record.autoCancelled = true
        record.manualIntervention = true
        record.needsHuman = true
        record.autoReplyDecision = { code: 'manual-intervention', threshold: this.config.minConfidence }
        this.cancelAutomaticReply(record)
        const run = this.suggestionRuns.get(record)
        if (run) {
          run.controller?.abort()
          this.suggestionRuns.delete(record)
        }
        this.suggestQueue = this.suggestQueue.filter(id => id !== record.id)
        if (record.status === 'suggesting') record.status = record.suggestion?.ok ? 'suggested' : 'received'
        record.error = ''
        this.broadcast()
        await this.saveState().catch(() => {})
        return { ok: true }
      }

      case 'dismiss-popup': {
        const record = this.findMessage(String(payload.id ?? ''))
        if (record) {
          // Closing only hides the UI. A displayed message keeps its existing auto-send timer.
          this.pendingPopups.delete(record)
          this.broadcast()
        }
        return { ok: true }
      }

      case 'set-sender-auto-reply': {
        const record = this.findMessage(String(payload.id ?? ''))
        const key = senderPolicyKey(record)
        if (!key || typeof payload.enabled !== 'boolean') return { ok: false, error: '缺少可确认的发件人身份 / Sender identity unavailable' }
        const blocked = !payload.enabled
        const previous = this.senderReplyPolicies.get(key)
        if ((previous?.blocked ?? false) === blocked) return { ok: true }
        this.senderReplyPolicies.set(key, { blocked, changedAt: Date.now() })
        if (blocked) {
          for (const item of this.state.messages) {
            if (senderPolicyKey(item) === key) {
              item.autoCancelled = true
              this.cancelAutomaticReply(item)
            }
          }
        }
        this.broadcast()
        await this.saveState()
        return { ok: true }
      }

      case 'set-min-confidence': {
        const value = Math.round(asNumber(payload.value, this.config.minConfidence, 0.3, 1) * 100) / 100
        this.config.minConfidence = value
        this.broadcast()
        await this.saveState()
        return { ok: true }
      }

      // 上下文窗口长度：每个来源各留最近 N 条，改动立即生效并落盘。
      // 喂给模型的条数同步跟着变（只有一个口径，不存在「存 20 喂 6」）。
      case 'set-window-messages': {
        const size = Math.round(asNumber(payload.value, this.config.windowMessages, 2, 20))
        this.config.windowMessages = size
        this.config.contextMessages = size
        for (const [key, entries] of this.windows.entries()) {
          this.windows.set(key, entries.slice(-size))
        }
        this.broadcast()
        await this.saveState()
        return { ok: true }
      }

      case 'login-start': {
        return await this.startLogin()
      }

      case 'login-cancel': {
        return this.cancelLogin()
      }

      case 'logout': {
        return await this.logoutAll()
      }

      case 'send-popup-reply':
      case 'send-reply': {
        const record = this.findMessage(String(payload.id ?? ''))
        if (!record) return { ok: false, error: '消息不存在' }
        if (this.sourceWorkBlocked(record)) return { ok: false, error: '此来源已拒收或正在保存拒收设置 / Source refused or refusal pending' }
        if (this.sendingReplies.has(record)) return { ok: false, error: '回复正在发送 / Reply is already sending' }
        if (type === 'send-popup-reply' && (!this.pendingPopups.has(record) || record.reply?.ok || record.reply?.duplicate || record.reply?.parts?.some(part => part.ok))) {
          return { ok: false, error: '此消息已处理或弹窗已关闭 / This message was handled or its popup was closed' }
        }
        const typed = String(payload.text ?? '').trim()
        const text = typed || String(record.suggestion?.text ?? '').trim()
        if (text === '') return { ok: false, error: '回复内容为空' }
        // 用户没改建议就点发送时，沿用模型拆好的多条（「给我发 10 条试试」这种需求）。
        const replies = typed === '' && Array.isArray(record.suggestion?.replies) ? record.suggestion.replies : []
        // A deliberate manual send takes ownership of this message and prevents a later auto-send duplicate.
        record.autoCancelled = true
        record.autoReplyDecision = { code: 'manual', threshold: this.config.minConfidence }
        this.cancelAutomaticReply(record)
        const ok = await this.deliver(record, text, { auto: false, replies })
        if (ok && type === 'send-popup-reply') {
          this.pendingPopups.delete(record)
          this.broadcast()
        }
        return { ok }
      }

      case 'regenerate': {
        const record = this.findMessage(String(payload.id ?? ''))
        if (!record) return { ok: false, error: '消息不存在' }
        if (record.manualIntervention) return { ok: false, error: '此消息已切换为人工介入 / Manual intervention is already active' }
        if (this.sourceWorkBlocked(record)) return { ok: false, error: '此来源已拒收或正在保存拒收设置 / Source refused or refusal pending' }
        record.suggestion = null
        await this.refreshSuggestion(record.id, { manual: true })
        return { ok: true }
      }

      case 'dismiss': {
        const record = this.findMessage(String(payload.id ?? ''))
        if (record) {
          this.pendingPopups.delete(record)
          record.dismissed = true
          if (record.status === 'needs-human') record.status = 'waiting'
          this.broadcast()
          await this.saveState()
        }
        return { ok: true }
      }

      case 'archive-all':
      case 'list-archives':
      case 'archive-retention': {
        if (!this.config.enabled) return { ok: false, error: '插件未启用 / Plugin is disabled' }
        if (this.archiveLoading) return { ok: false, error: '归档正在加载，请稍候 / Archives are still loading' }
        if (type === 'archive-all') return this.archiveAll()
        if (type === 'archive-retention') {
          const days = archiveRetentionDays(payload.days)
          if (days === null) return { ok: false, error: '无效的归档保留期限 / Invalid archive retention period' }
          return this.cleanArchives({ retentionDays: days }).catch(error => this.archiveError(error))
        }
        const page = pageArchives(this.state.archives, payload)
        if (!page.ok) return page
        return { ...page, records: page.records.map(item => ({
          id: item.id, text: item.text, sender: item.sender, conversationTitle: item.conversationTitle,
          kind: item.kind, at: item.at, atText: formatClock(item.at), archivedAt: item.archivedAt,
          suggestion: item.suggestion, reply: item.reply, quoted: item.quoted,
          status: item.status, error: item.error,
          conversationFollowAvailable: this.config.knowledgeWholeLibrary && Boolean(conversationNoteScope(item)) && !this.sourceWorkBlocked(item),
          images: (Array.isArray(item.images) ? item.images : []).map((image, index) => ({
            index, state: image.state, mediaType: image.mediaType, bytes: image.bytes, error: image.error ?? '',
          })),
        })) }
      }

      case 'clear-inbox': {
        if (this.archivePending.size) return { ok: false, error: '正在归档，请稍候 / Archiving in progress' }
        this.state.messages = []
        this.state.inboxNotice = '收件箱已清空'
        this.broadcast()
        await this.saveState()
        return { ok: true }
      }

      case 'remove': {
        const id = String(payload.id ?? '')
        if ([...this.archivePending].some(item => item.id === id)) {
          return { ok: false, error: '正在归档，请稍候 / Archiving in progress' }
        }
        this.state.messages = this.state.messages.filter((item) => item.id !== id)
        this.broadcast()
        await this.saveState()
        return { ok: true }
      }

      case 'restart-listeners': {
        await this.checkTool()
        await this.restartAll()
        return { ok: true }
      }

      case 'refresh': {
        await this.checkTool()
        await this.refreshProfiles()
        await this.refreshVision()
        this.startAllListeners()
        this.broadcast()
        return { ok: true }
      }


      case 'install-dws': {
        const result = await this.installDws(String(payload.version ?? ''))
        return { ...result, state: this.snapshot() }
      }

      default:
        return { ok: false, error: `unknown action: ${type}` }
    }
  }

  // ------------------------------------------------------------------ snapshot

  snapshot() {
    const messages = this.state.messages
    const sources = new Map()
    const sourceIdentities = new Map()
    const popupIdentities = new Map()
    const refusalIdentities = new Map()
    for (const item of messages) {
      const key = item.sourceKey || sourceKeyOf(item)
      const identity = item.kind === 'dm' ? senderPolicyKey(item) : ''
      const known = sourceIdentities.get(key)
      sourceIdentities.set(key, known === undefined || known === identity ? identity : '')
      const popupKey = this.popupSourceKey(item)
      const previousPopupKey = popupIdentities.get(key)
      popupIdentities.set(key, previousPopupKey === undefined || previousPopupKey === popupKey ? popupKey : '')
      const refusalScope = knowledgeConversationKey(item)
      const previousRefusalScope = refusalIdentities.get(key)
      refusalIdentities.set(key, previousRefusalScope === undefined || previousRefusalScope === refusalScope ? refusalScope : '')
      const existing = sources.get(key)
      if (existing) {
        existing.count += 1
        existing.lastAt = Math.max(existing.lastAt, item.at)
      } else {
        sources.set(key, {
          key,
          kind: item.kind,
          sender: item.sender,
          senderId: item.senderId,
          conversationTitle: item.conversationTitle,
          senderAutoReplyMessageId: item.id,
          count: 1,
          lastAt: item.at,
        })
      }
    }

    const pending = messages.filter((item) => item.needsHuman && !item.dismissed && item.status !== 'replied')

    return {
      enabled: this.config.enabled,
      build: HOST_BUILD,
      started: this.started,
      tool: this.tool,
      install: this.install,
      dwsPath: this.config.dwsPath,
      dwsRuntimeDir: this.runtimePackageDir(),
      dwsCacheDir: join(this.dataDir(), 'dws-cache'),
      selfName: this.state.selfName,
      currentProfile: this.state.currentProfile,
      profiles: this.state.profiles,
      expiredProfiles: this.expiredProfiles().map((item) => ({
        profile: item.profile,
        corpName: item.corpName,
        userName: item.userName,
        status: item.status,
      })),
      loginReset: this.config.loginReset,
      loginNotice: String(this.state.loginNotice ?? ''),
      autoReply: this.state.autoReply,
      allowUnverifiedAutoReply: this.config.allowUnverifiedAutoReply,
      autoReplyAt: Number(this.state.autoReplyAt) || 0,
      autoSuggest: this.config.autoSuggest,
      acknowledgementReplies: this.config.acknowledgementReplies,
      autoAckCompletion: this.config.autoAckCompletion,
      listenDirect: this.config.listenDirect,
      listenGroupAt: this.config.listenGroupAt,
      listenGroupAll: this.config.listenGroupAll,
      knowledgeEnabled: this.config.knowledgeEnabled,
      knowledgeWholeLibrary: this.config.knowledgeWholeLibrary,
      knowledgeQaSynthesis: this.config.knowledgeQaSynthesis,
      knowledgeOrganizationMode: Boolean(this.config.knowledgeAutoReplyCorpId),
      notifyModal: this.config.notifyModal,
      minConfidence: this.config.minConfidence,
      contextMessages: this.config.contextMessages,
      windowMessages: this.config.windowMessages,
      windowCount: this.windows.size,
      remoteContext: this.config.remoteContext,
      remoteContextLimit: this.config.remoteContextLimit,
      imageRecognition: this.config.imageRecognition,
      imageMax: this.config.imageMax,
      vision: this.vision,
      replyPrefix: this.config.replyPrefix,
      groupReplyAt: this.config.groupReplyAt,
      multiSend: this.config.multiSend,
      multiSendMax: this.config.multiSendMax,
      multiSendDelayMs: this.config.multiSendDelayMs,
      dryRun: this.config.dryRun,
      model: this.modelInfo(),
      login: this.login,
      listeners: [...this.listeners.values()].map((entry) => ({
        profile: entry.profile,
        status: entry.status,
        since: entry.since,
        readyAt: entry.readyAt,
        lastEventAt: entry.lastEventAt,
        error: entry.error,
      })),
      messages: messages.map((item) => ({
        id: item.id,
        messageId: item.messageId,
        kind: item.kind,
        groupAll: item.groupAll === true,
        sender: item.sender,
        senderId: item.senderId,
        popupAvailable: Boolean(this.popupSourceKey(item)),
        popupEnabled: this.popupEnabled(item),
        popupPending: this.pendingPopups.has(item) && this.popupEnabled(item),
        sourceRejectAvailable: Boolean(knowledgeConversationKey(item)),
        conversationFollowAvailable: this.config.knowledgeWholeLibrary && Boolean(conversationNoteScope(item)),
        sourceRejectKey: rejectionKeyOf(item),
        senderAutoReplyAvailable: Boolean(senderPolicyKey(item)),
        senderAutoReplyBlocked: this.senderReplyPolicies.get(senderPolicyKey(item))?.blocked === true,
        knowledgeAutoReplyAllowed: this.knowledgeAutoReplyAllowed(item),
        autoReplyDestinationAllowed: this.config.allowUnverifiedAutoReply
          ? this.knowledgeOrganizationCandidate(item) : this.knowledgeAutoReplyAllowed(item),
        knowledgeOrganizationCandidate: this.knowledgeOrganizationCandidate(item),
        knowledgeAutoReplyKey: this.config.knowledgeEnabled ? knowledgeConversationKey(item) : '',
        text: item.text,
        conversationId: item.conversationId,
        conversationTitle: item.conversationTitle,
        sourceKey: item.sourceKey,
        at: item.at,
        atText: formatClock(item.at),
        status: item.status,
        suggestion: item.suggestion,
        autoReplyDecision: item.autoReplyDecision ?? null,
        reply: item.reply,
        needsHuman: item.needsHuman,
        dismissed: item.dismissed,
        error: item.error,
        quoted: item.quoted,
        autoCancelled: Boolean(item.autoCancelled),
        manualIntervention: item.manualIntervention === true,
        sendAttempts: Number(item.sendAttempts) || 0,
        images: (Array.isArray(item.images) ? item.images : []).map((image, index) => ({
          index,
          state: image.state,
          mediaType: image.mediaType,
          bytes: image.bytes,
          error: image.error ?? '',
        })),
      })),
      sources: [...sources.values()].map(source => {
        const key = sourceIdentities.get(source.key)
        const popupKey = popupIdentities.get(source.key)
        const refusalScope = refusalIdentities.get(source.key)
        return { ...source, senderAutoReplyMessageId: key ? source.senderAutoReplyMessageId : '',
          sourceRejectMessageId: refusalScope ? source.senderAutoReplyMessageId : '', sourceRejectAvailable: Boolean(refusalScope),
          popupMessageId: popupKey ? source.senderAutoReplyMessageId : '',
          popupAvailable: Boolean(popupKey), popupEnabled: !this.mutedPopupSources.has(popupKey),
          senderAutoReplyAvailable: Boolean(key), senderAutoReplyBlocked: this.senderReplyPolicies.get(key)?.blocked === true }
      }).sort((a, b) => b.lastAt - a.lastAt),
      rejectedSources: [...this.rejectedSources].map(([key, label]) => ({ key, label })),
      pendingCount: pending.length,
      requests: Array.isArray(this.requestLog) ? this.requestLog.slice(-8).map((entry) => ({
        at: entry.at,
        method: entry.method,
        status: entry.status,
        detail: entry.detail,
      })) : [],
      lastError: this.lastError ?? '',
      inboxNotice: String(this.state.inboxNotice ?? ''),
      archiveCount: this.state.archives.length,
      archiveRetentionDays: this.state.archiveRetentionDays,
      serverTime: Date.now(),
    }
  }

  // ----------------------------------------------------------------- persistence

  async loadState() {
    try {
      const raw = await readFile(this.statePath, 'utf8')
      const payload = JSON.parse(raw)
      if (payload && typeof payload === 'object') {
        if (typeof payload.autoReply === 'boolean' && payload.autoReplyTouched === true) {
          this.state.autoReply = payload.autoReply
        }
        this.state.autoReplyTouched = payload.autoReplyTouched === true
        if (Number.isFinite(payload.autoReplyAt) && payload.autoReplyAt > 0) {
          this.state.autoReplyAt = payload.autoReplyAt
        } else if (this.state.autoReply) {
          // 老状态文件没有开启时间：按「一直开着」处理，不误伤升级后的自动回复。
          this.state.autoReplyAt = 0
        }
        if (Array.isArray(payload.mutedPopupSources)) {
          for (const key of payload.mutedPopupSources) {
            if (typeof key === 'string' && key.length > 0 && key.length <= 6200) this.mutedPopupSources.add(key)
          }
        }
        if (Array.isArray(payload.senderReplyPolicies)) {
          for (const row of payload.senderReplyPolicies) {
            if (!Array.isArray(row) || typeof row[0] !== 'string' || typeof row[1]?.blocked !== 'boolean' || !Number.isFinite(row[1]?.changedAt)) continue
            this.senderReplyPolicies.set(row[0], row[1])
          }
        }
        this.conversationFollow.restore(payload.followedConversations)
        this.rejectedSources.clear()
        if (Array.isArray(payload.rejectedSources)) {
          for (const row of payload.rejectedSources) {
            if (!Array.isArray(row) || typeof row[0] !== 'string' || !/^[0-9a-f]{64}$/.test(row[0]) ||
                typeof row[1] !== 'string' || row[1].trim() === '' || row[1].length > 700) continue
            this.rejectedSources.set(row[0], row[1])
          }
        }
        this.state.archiveRetentionDays = archiveRetentionDays(payload.archiveRetentionDays) ?? DEFAULT_ARCHIVE_RETENTION_DAYS
        this.state.archives = Array.isArray(payload.archives)
          ? payload.archives.filter(isArchiveRecord).sort((a, b) => b.archivedAt - a.archivedAt) : []
        this.archivedIds = new Set(this.state.archives.map(item => item.id))
        this.state.archiveMediaGarbage = Array.isArray(payload.archiveMediaGarbage)
          ? [...new Set(payload.archiveMediaGarbage.map(archiveMediaPath).filter(Boolean))] : []
        if (Array.isArray(payload.messages)) {
          this.state.messages = payload.messages
            .filter((item) => item && typeof item.id === 'string' && typeof item.text === 'string' && !this.archivedIds.has(item.id) && !this.sourceRefused(item))
            .slice(0, this.config.maxInbox)
            .map((item) =>
              healLegacyFailure({
                ...item,
                // 旧存档里的图片消息正文带着钉钉的下载提示，读档时顺手清理一遍。
                text: stripImageMarkers(String(item.text ?? '')),
                at: repairStoredTime(item.at),
                sender: String(item.sender ?? '未知联系人'),
                sourceKey: item.sourceKey || sourceKeyOf(item),
                suggestion: item.suggestion ?? null,
                reply: item.reply ?? null,
                needsHuman: Boolean(item.needsHuman),
                dismissed: Boolean(item.dismissed),
                error: String(item.error ?? ''),
                quoted: String(item.quoted ?? ''),
                images: Array.isArray(item.images) ? item.images : [],
                sendAttempts: Number(item.sendAttempts) || 0,
              }),
            )
        }
        if (payload.titles && typeof payload.titles === 'object') {
          for (const [key, value] of Object.entries(payload.titles)) {
            if (typeof value === 'string' && value !== '') this.titleCache.set(key, value)
          }
        }
        if (typeof payload.selfName === 'string' && payload.selfName !== '') {
          this.state.selfName = payload.selfName
        }
        if (typeof payload.minConfidence === 'number' && payload.minConfidence > 0 && payload.minConfidence <= 1) {
          this.config.minConfidence = payload.minConfidence
        }
        if (typeof payload.windowMessages === 'number' && payload.windowMessages >= 2 && payload.windowMessages <= 20) {
          this.config.windowMessages = Math.round(payload.windowMessages)
          // 读档后同样保持一个口径：喂多少条 == 窗口多大。
          this.config.contextMessages = this.config.windowMessages
        }
        // 上次自动安装记下的 dws 路径：只在用户没显式配置（仍为默认 'dws'）时采用，
        // 并且必须真的存在，否则继续用 PATH 里的 dws。
        if (typeof payload.dwsPath === 'string' && payload.dwsPath.trim() !== '') {
          const saved = payload.dwsPath.trim()
          const configured = this.config.dwsPath
          if ((configured === 'dws' || configured === '') && existsSync(saved)) this.config.dwsPath = saved
        }
        // 恢复每个来源的滑动窗口；老存档没有这一段，就等新消息进来再重建。
        this.restoreWindows(payload.windows)
      }
    } catch {
      // 首次运行或文件损坏：使用默认状态。
    }
  }

  statePayload({
    messages = this.state.messages, archives = this.state.archives,
    archiveRetentionDays = this.state.archiveRetentionDays, archiveMediaGarbage = this.state.archiveMediaGarbage,
    rejectedSources = this.rejectedSources,
    followedConversations = this.conversationFollow.records,
  } = {}) {
    return {
      version: 1,
      senderReplyPolicies: [...this.senderReplyPolicies],
      mutedPopupSources: [...this.mutedPopupSources],
      rejectedSources: [...rejectedSources],
      followedConversations: [...followedConversations],
      autoReply: this.state.autoReply,
      autoReplyTouched: this.state.autoReplyTouched,
      autoReplyAt: Number(this.state.autoReplyAt) || 0,
      minConfidence: this.config.minConfidence,
      windowMessages: this.config.windowMessages,
      // 自动安装后 dwsPath 会指向 npm 全局包里的 vendor 可执行文件；记下来，
      // 否则重启后 PATH 里没有 dws 又会退回「未安装」。
      dwsPath: this.config.dwsPath,
      selfName: this.state.selfName,
      titles: Object.fromEntries([...this.titleCache.entries()].filter(([, value]) => value !== '')),
      messages: messages.slice(0, this.config.maxInbox),
      archives,
      archiveRetentionDays,
      archiveMediaGarbage,
      windows: this.windowSnapshot(),
      savedAt: Date.now(),
    }
  }

  queueStateWrite(operation) {
    const result = this.saveChain.then(operation)
    this.saveChain = result.catch(() => {})
    return result
  }

  async writeState(payload) {
    const tmp = `${this.statePath}.${process.pid}.${randomUUID()}.tmp`
    const body = JSON.stringify(payload)
    try {
      await mkdir(dirname(this.statePath), { recursive: true })
      await writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, this.statePath)
    } catch (error) {
      await unlink(tmp).catch(() => {})
      throw error
    }
  }

  saveState() {
    this.queueStateWrite(() => this.writeState(this.statePayload()))
    return this.saveChain
  }
}

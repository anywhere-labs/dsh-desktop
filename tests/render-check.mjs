/**
 * Render smoke test: stub React + fetch, render every WorkHub page with
 * representative mock data; report the component that throws.
 */
import fs from 'node:fs'

function describeChild(c) {
  if (c === null || c === undefined || typeof c === 'string' || typeof c === 'number' || typeof c === 'boolean') return null
  if (Array.isArray(c)) return null
  if (typeof c === 'object' && c.type) return null
  return `INVALID CHILD (React error #31): plain object with keys {${Object.keys(c).join(', ')}}`
}

const ReactStub = {
  createElement(type, props, ...children) {
    const kids = children.filter((c) => c !== null && c !== undefined && c !== false)
    for (const c of kids.flat()) {
      const bad = describeChild(c)
      if (bad) throw new Error(`${bad} — inside <${typeof type === 'function' ? type.name : type}>`)
    }
    return { type, props: props ?? {}, children: kids }
  },
}
class StubComponent {
  constructor(props) { this.props = props ?? {} }
}
ReactStub.Component = StubComponent
ReactStub.useState = (initial) => [typeof initial === 'function' ? initial() : initial, () => {}]
ReactStub.useEffect = () => {}
ReactStub.useRef = (initial) => ({ current: initial })
ReactStub.useCallback = (fn) => fn

const mock = {
  '/api/workhub/analytics/dashboard?': {
    range: { startDate: '2026-11-01', endDate: '2026-11-03', granularity: 'day', prevStartDate: '2026-10-29', prevEndDate: '2026-10-31' },
    counts: { todo: 38, report: 4, minutes: 2, attendance: 2 }, activity: [{ bucket: '2026-11-03', source_type: 'todo', n: 38 }],
    projectActivity: [{ id: 'p1', name: '示例项目', source_type: 'report', n: 5 }],
    activeProjects: 2, compare: { range: {}, counts: { todo: 1 }, activeProjects: 0 },
  },
  '/api/workhub/analyses?': { analyses: [{ id: 'a1', kind: 'insight', scope: {}, payload: { title: 't', description: 'd', importance: 'medium', origin: 'rule' }, sources: [{ sourceType: 'todo' }], generatedAt: '2026-11-03T10:00:00Z' }] },
  '/api/workhub/calendar?': { days: [{ date: '2026-11-03', events: 45, meetings: 0, todos: 38, chats: 3, reports: 4, attendance: 2, projects: { 示例项目: 2 }, hasSummary: false }] },
  '/api/workhub/calendar/day?': { events: [{ id: 'x', time: '09:43', sourceType: 'attendance', title: '上班', actor: '示例用户', projects: ['示例项目'] }], metrics: { total: 1, byType: { attendance: 1 }, projects: ['示例项目'] }, summary: { status: 'stale', overview: 'o', achievements: ['a'], decisions: [], blockers: [], nextActions: [], sources: [{}], generatedAt: '2026-11-03T10:00:00Z', metrics: { generatedBy: 'ai', model: 'deepseek/deepseek-chat' } } },
  '/api/workhub/projects': { projects: [
    { id: 'p1', name: '示例项目', origin: 'user', createdAt: '', rules: { aliases: [], keywords: ['NewAPI'], chatIds: [], externalId: null } }] },
  '/api/workhub/sync/status': { sources: [{ source: 'dws.todo', initialDays: 30, state: { status: 'ok', last_sync_at: '2026-11-03T10:00:00Z', total_synced: 67 } }], chats: [{ conversation_id: 'cid1', name: '测试群', latest_message_time: '2026-11-03 10:00', last_collected_at: '2026-11-03 12:00' }] },
  '/api/workhub/analytics/project?': { project: { id: 'p1', name: '示例项目', origin: 'user', rules: { keywords: [], aliases: [], chatIds: [], externalId: null } }, range: { startDate: 'a', endDate: 'b' }, total: 5, counts: { report: 5 }, insights: [], factStats: { meetings: 0, attendance: 2, chatMessages: 3, reports: 1, todos: 2 }, linkedItems: { report: [{ id: 'r1', occurredAt: '2026-11-01', title: '周报' }] } },
  '/api/workhub/analytics/efficiency?': { range: { startDate: 'a', endDate: 'b' }, matrix: Array.from({ length: 7 }, () => Array(24).fill(1)), hourHistogram: Array(24).fill(1), topActors: [{ actor: '示例用户', n: 11 }] },
  '/api/workhub/analyses/input/chat?': { chat: { name: '测试群' }, stats: { total: 3, byDay: {}, bySender: { 示例用户: 2, 李四: 1 }, participants: 2 }, messages: [{ itemId: 'm1', day: '2026-11-03', sender: '示例用户', text: 'hello' }], sources: [] },
  '/api/workhub/sources': {
    dingtalk: { status: 'connected', account: '示例用户', organization: '测试', profile: { current: 'x', count: 1 }, expiresAt: '2026-11-03' },
    capabilities: [{ capability: 'dws.todo', status: 'available' }],
  },
  '/api/workhub/items?': { items: [{ id: 'i1', source_type: 'todo', title: 't', actor: 'a', occurred_at: '2026-11-03T02:00:00.000Z' }] },
  '/api/workhub/llm/models': { providers: [{ id: 'github-copilot', name: 'github-copilot', models: [{ id: 'gpt-6-luna', name: 'OpenAI GPT-6 Luna', description: null }] }], workhubModelProviders: [{ id: 'github-copilot', name: 'github-copilot', modelId: 'gpt-6-luna', modelName: 'OpenAI GPT-6 Luna' }], workhubModelProvider: 'github-copilot', workhubModel: 'gpt-6-luna', workhubModelName: 'OpenAI GPT-6 Luna', dshDefault: { provider: 'github-copilot', model: 'gpt-6-luna' }, selection: { provider: 'github-copilot', model: 'gpt-6-luna', source: 'workhub-fixed' } },
}

const bridgeFetches = []
globalThis.fetch = (url, init = {}) => {
  const path = String(url)
  if (path.startsWith('/api/dingtalk-bridge/')) {
    bridgeFetches.push({ path, init })
    const state = { enabled: true, messages: [], listeners: [], profiles: [], sources: [], archiveCount: 1, archiveRetentionDays: 7 }
    const payload = init.body ? JSON.parse(init.body) : {}
    let body = { ok: true, state }
    if (path.endsWith('/state')) body = { ok: true, state }
    else if (payload.type === 'list-archives') body = { ok: true, records: [{ id: 'arc1', kind: 'dm', sender: '示例联系人', text: '合成归档记录', archivedAt: Date.parse('2026-11-03T10:00:00Z'), images: [] }], page: 1, pageSize: 20, total: 1 }
    else if (payload.type === 'conversation-notes-list') body = { ok: true, projects: ['示例项目'], conversations: [{ key: 'demo:conversation', label: '示例私聊', project: '示例项目', paused: false, coverage: { seen: 12, processed: 8, textCount: 8, unsupportedCount: 1, complete: false } }] }
    return Promise.resolve({ ok: true, json: () => Promise.resolve(body) })
  }
  for (const [prefix, data] of Object.entries(mock)) {
    if (path.startsWith(prefix)) return Promise.resolve({ ok: true, json: () => Promise.resolve(data) })
  }
  return Promise.reject(new Error(`unmocked: ${path}`))
}
globalThis.window = {
  __ModuleLoader__: { load: () => {} },
  open: () => {},
  confirm: () => true,
}
Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true })

let applyFn = null
const loader = {
  load(def) {
    const result = def.factory((n) => (n === 'react' ? ReactStub : null))
    applyFn = result?.apply
  },
}
globalThis.window.__ModuleLoader__ = loader

;(0, eval)(fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8'))

const captured = []
applyFn({
  slots: {
    inject: (_slot, fn) => fn(),
    register: (opts, component) => { captured.push({ opts, component }); return () => {} },
  },
})
const panel = captured.find((c) => c.opts.key === 'workhub')?.component
console.log('registered:', captured.map((c) => c.opts.id ?? c.opts.key).join(', '))

function renderTree(node, path, errors) {
  if (!node || Array.isArray(node)) {
    if (Array.isArray(node)) node.forEach((n) => renderTree(n, path, errors))
    return
  }
  if (typeof node === 'object' && node.type) {
    if (typeof node.type === 'function') {
      const name = node.type.name || 'anon'
      try {
        renderTree(node.type(node.props), `${path}>${name}`, errors)
      } catch (e) {
        errors.push(`${path}>${name}: ${e.message}\n    ${e.stack?.split('\n')[1] ?? ''}`)
      }
    } else {
      renderTree(node.children, path, errors)
    }
  }
}
function collectRenderedText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectRenderedText).join(' ')
  if (!node || typeof node !== 'object' || !node.type) return ''
  if (typeof node.type === 'function') {
    return `${collectRenderedText(node.type({ ...node.props, children: node.children }))} ${collectRenderedText(node.children)}`
  }
  return collectRenderedText(node.children)
}

const PAGES = globalThis.window.__WORKHUB_DEBUG__?.PAGES ?? []
const range = { preset: 'last_7_days', granularity: null, compare: false, resolved: { startDate: 'a', endDate: 'b', prevStartDate: 'c', prevEndDate: 'd' } }
let failed = 0
for (const [id, label, Comp] of PAGES) {
  const errors = []
  try {
    // 统一传入 range/setRange：页面各取所需，避免新增时间范围页时因 props 为 null 误报。
    const props = { range, setRange: () => {} }
    renderTree(Comp(props), label, errors)
    if (errors.length) {
      failed++
      console.log(`✗ ${label}`)
      errors.slice(0, 3).forEach((e) => console.log('   ', e))
    } else {
      console.log(`✓ ${label}`)
    }
  } catch (e) {
    failed++
    console.log(`✗ ${label} (top level): ${e.message}\n    ${e.stack?.split('\n')[1] ?? ''}`)
  }
}
const pagesFailed = failed

// ---- data-arrived branches: render subcomponents with realistic props ----
const D = globalThis.window.__WORKHUB_DEBUG__
const subErrors = []
function tryRender(name, el) { renderTree(el, name, subErrors) }
function findElement(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) { const found = findElement(child, predicate); if (found) return found }
    return null
  }
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  return findElement(node.children, predicate)
}
const regenerateCalls = []
const messageDetailProps = {
  message: { id: 'm-regenerate', kind: 'group', sender: '示例同事', conversationTitle: '示例群', text: '已授权。', at: Date.now(),
    status: 'needs-human', needsHuman: true, suggestion: { text: '', knowledgeStatus: 'no-evidence' }, images: [], reply: null, quoted: '',
    sourceRejectAvailable: false, senderAutoReplyAvailable: false, conversationFollowAvailable: false },
  state: {}, draft: '', setDraft: () => {}, busy: '', onAction: (...args) => regenerateCalls.push(args), onFollow: () => {},
}
const messageDetail = D.BridgeMessageDetail(messageDetailProps)
tryRender('BridgeMessageDetail(regenerate direct)', messageDetail)
const regenerateButton = findElement(messageDetail, (node) => node.type === D.Btn && node.props.title?.includes('重新生成建议'))
if (!regenerateButton) subErrors.push('reply regenerate button must render')
else {
  regenerateButton.props.onClick()
  if (regenerateCalls.length !== 1 || regenerateCalls[0].length !== 1 || regenerateCalls[0][0]?.type !== 'regenerate') {
    subErrors.push('reply regenerate must execute directly without a confirmation option')
  }
}
const sendCalls = []
const manualSendDetail = D.BridgeMessageDetail({ ...messageDetailProps, draft: '收到', onAction: (...args) => sendCalls.push(args) })
const manualSendButton = findElement(manualSendDetail, (node) => node.type === D.Btn && node.props.variant === 'primary')
if (!manualSendButton) subErrors.push('manual send button must render')
else {
  manualSendButton.props.onClick()
  if (sendCalls.length !== 1 || sendCalls[0].length !== 1 || sendCalls[0][0]?.type !== 'send-reply') {
    subErrors.push('manual reply must execute directly without a send confirmation option')
  }
}
const reportSectionTitles = D.reportSections({ sections: [
  { title: '周期概览', content: 'metrics' },
  { title: '近期工作项', content: 'todos' },
  { title: '群聊与私聊沟通内容', content: 'messages' },
] }).map((section) => section.title)
if (reportSectionTitles.join(',') !== '周期概览,近期工作项,群聊与私聊沟通内容') {
  subErrors.push('report cards must render every generated section, including work items and chat content')
}

tryRender('ProjectDetail', D.ProjectDetail({ projectId: 'p1' }))
tryRender('DayPanel(data+stale summary)', D.DayPanel({ date: '2026-11-03' }))
tryRender('DayPanel(projectId)', D.DayPanel({ date: '2026-11-03', projectId: 'p1' }))
tryRender('TopicsSection', D.TopicsSection({ chatId: 'cid1' }))
tryRender('AiChatPage(initial)', D.AiChatPage({}))
tryRender('AiMd', D.AiMd({ text: '# 标题\n- **要点**：一条 `code`\n1. 第一条\n普通段落' }))
tryRender('Heatmap', D.Heatmap({ matrix: Array.from({ length: 7 }, () => Array(24).fill(2)) }))
tryRender('InsightCard(rule)', D.InsightCard({ a: { payload: { title: 't', description: 'd', importance: 'high', origin: 'rule' }, sources: [{ sourceType: 'todo' }, { sourceType: 'report' }], generatedAt: '2026-11-03T10:00:00Z' } }))
tryRender('InsightCard(no payload)', D.InsightCard({ a: { payload: null, sources: [], generatedAt: '2026-11-03T10:00:00Z' } }))
const projectInsightItem = {
  id: 'daily-1', kind: 'project_summary', scope: { projectId: 'p1', date: '2026-11-03' },
  payload: { title: '当天项目洞察', summary: '当天联调推进，仍有一项验证待确认。', sections: [
    { title: '1. 当日进展', summary: '联调按计划推进。', details: ['主要流程已完成联调'] },
    { title: '2. 风险与待确认', summary: '仍有一项验证待完成。', details: ['确认设备端回归结果'] },
    { title: '3. 下一步', summary: '继续收敛验收项。', details: ['完成设备回归'] },
  ] }, sources: [{ sourceType: 'todo' }], generatedAt: '2026-11-03T10:00:00Z',
}
const structuredProjectInsight = D.ProjectInsightCard({ a: projectInsightItem, onDelete: () => {} })
tryRender('ProjectInsightCard(structured)', structuredProjectInsight)
const projectInsightText = collectRenderedText(structuredProjectInsight)
if (!projectInsightText.includes('删除')) {
  subErrors.push('project insight items must expose an individual delete action')
}
if (!['当天联调推进', '1. 当日进展', '2. 风险与待确认', '3. 下一步'].every((text) => projectInsightText.includes(text))) {
  subErrors.push('project insight cards must show the overall summary followed by separate numbered sections')
}
function countClass(node, className) {
  if (Array.isArray(node)) return node.reduce((sum, item) => sum + countClass(item, className), 0)
  if (!node || typeof node !== 'object' || !node.type) return 0
  const own = String(node.props?.className ?? '').split(/\\s+/).includes(className) ? 1 : 0
  return own + countClass(node.children, className)
}
if (countClass(structuredProjectInsight, 'wh-project-insight-section') !== 3 || !projectInsightText.includes('当天联调推进')) {
  subErrors.push('project insight card must render one summary and three visually separated insight blocks')
}
const legacyProjectInsight = D.ProjectInsightCard({ a: { payload: { title: '旧洞察', description: '总体判断：整体正常。 **风险：**待验证。 1. 进展：联调完成。 2. 风险：设备回归待定。 3. 下一步：继续验证。' }, sources: [], generatedAt: '2026-11-03T10:00:00Z' } })
tryRender('ProjectInsightCard(legacy text)', legacyProjectInsight)
if (countClass(legacyProjectInsight, 'wh-project-insight-details') !== 0 || !collectRenderedText(legacyProjectInsight).includes('3.')) {
  subErrors.push('legacy project insight text must remain readable after line/section formatting')
}
tryRender('Stat', D.Stat({ label: '工作事件', value: 42, hint: 'x' }))
tryRender('TimeBar(week)', D.TimeBar({ range: { preset: 'this_week', granularity: null, compare: false, resolved: { startDate: 'a', endDate: 'b' } }, onChange: () => {} }))
tryRender('TimeBar(custom)', D.TimeBar({ range: { preset: 'custom', start: '2026-10-30', end: '2026-11-05', granularity: null, compare: true, resolved: { startDate: 'a', endDate: 'b' } }, onChange: () => {} }))

const bridgeSnapshot = {
  enabled: true, build: '0.4.11-test', started: true, tool: { ok: true, version: '1.0.0' },
  selfName: '示例用户', currentProfile: '示例组织', profiles: [{ profile: 'demo' }],
  listeners: [{ profile: 'demo', status: 'ready' }], pendingCount: 1, autoReply: false, allowUnverifiedAutoReply: false, listenGroupAll: true, autoAckCompletion: true, knowledgeWholeLibrary: true, knowledgeQaSynthesis: true,
  minConfidence: 0.72, archiveCount: 1, archiveRetentionDays: 7, rejectedSources: [], sources: [],
  messages: [{ id: 'm1', kind: 'dm', sender: '示例联系人', conversationTitle: '示例私聊', sourceKey: 'dm:demo',
    text: '请确认接口联调时间。', at: Date.parse('2026-11-03T10:00:00Z'), status: 'needs-human', needsHuman: true,
    dismissed: false, popupAvailable: true, popupEnabled: true, sourceRejectAvailable: true,
    senderAutoReplyAvailable: true, senderAutoReplyBlocked: false, conversationFollowAvailable: true,
    suggestion: { text: '建议回复：我会在下午同步。', confidence: 0.86, knowledgeStatus: 'draft', citations: [{ title: '项目手册', section: '2.1', snippet: '已核实的接口计划。' }] },
    images: [], reply: null, quoted: '', error: '',
  }],
}
const onlineStatusChip = D.BridgeStatusChip({ state: { ...bridgeSnapshot, listeners: [{ profile: 'demo', status: 'online' }] } })
if (onlineStatusChip.props?.tone !== 'ok' || !onlineStatusChip.children?.flat().includes('监听中')) {
  subErrors.push('an online bridge listener must be shown as listening, not not-ready')
}
const activeConnectionText = collectRenderedText(D.DingTalkConnectionPage({ initialState: { ...bridgeSnapshot, autoReply: true, allowUnverifiedAutoReply: true, listeners: [{ profile: 'demo', status: 'online' }] } }))
if (!activeConnectionText.includes('已授权对未核验/组织外收件人自动发送') || !activeConnectionText.includes('固定规则回执已开启') || !activeConnectionText.includes('@all 监听') || !activeConnectionText.includes('仅处理明确 @all 标记') || !activeConnectionText.includes('知识问答写入') || !activeConnectionText.includes('监听中')) {
  subErrors.push('connection diagnostics must show the live auto-reply and online-listener states')
}
const popupIds = D.popupPendingIds({ notifyModal: true, messages: [
  { id: 'new-message', popupPending: true, popupEnabled: true },
  { id: 'muted-message', popupPending: true, popupEnabled: false },
  { id: 'resolved-message', popupPending: false, popupEnabled: true },
] })
if (popupIds.join(',') !== 'new-message' || D.popupPendingIds({ notifyModal: false, messages: [{ id: 'muted-all', popupPending: true, popupEnabled: true }] }).length !== 0) {
  subErrors.push('WorkHub event-driven alerts must honor notifyModal and per-source popup policy')
}
const popupInitial = D.popupStateDelta([], { notifyModal: true, messages: [{ id: 'existing', popupPending: true, popupEnabled: true }] }, true)
const popupNext = D.popupStateDelta(popupInitial.ids, { notifyModal: true, messages: [
  { id: 'existing', popupPending: true, popupEnabled: true },
  { id: 'arrived-later', popupPending: true, popupEnabled: true },
] })
if (popupInitial.added.length !== 0 || popupNext.added.join(',') !== 'arrived-later') {
  subErrors.push('WorkHub event-driven alerts must not backfill the initial snapshot and must surface only new pending IDs')
}
const popupItems = D.popupMessagesById({ messages: [
  { id: 'new-message', sender: '群成员', kind: 'group', text: '@all 请看一下', suggestion: { text: '收到', confidence: 0.98 }, popupPending: true, popupEnabled: true },
  { id: 'sent-message', sender: '同事', kind: 'dm', text: '确认了吗？', reply: { ok: true, auto: true, text: '已确认。' }, popupPending: true, popupEnabled: true },
] }, ['new-message', 'sent-message'])
if (popupItems.length !== 2 || popupItems[0].text !== '@all 请看一下') subErrors.push('center-screen popup must resolve pending IDs to full message content')
const popupDialog = D.DingTalkAttentionDialog({ notice: { ids: ['new-message', 'sent-message'], messages: popupItems }, onOpenInbox: () => {}, onDismiss: () => {} })
tryRender('DingTalkAttentionDialog(content)', popupDialog)
const popupDialogNode = findElement(popupDialog, node => node.props?.role === 'dialog')
const popupDialogText = collectRenderedText(popupDialog)
if (!popupDialogNode || popupDialogNode.props['aria-modal'] !== 'true' || popupDialog.props?.style?.position !== 'fixed' ||
    !popupDialogText.includes('@all 请看一下') || !popupDialogText.includes('收到') || !popupDialogText.includes('已确认。')) {
  subErrors.push('center-screen dialog must show original content, suggestion, and auto-send result')
}
tryRender('WorkHubDingTalkAttention(initial)', D.WorkHubDingTalkAttention())
tryRender('DingTalkBridgePage(synthetic inbox)', D.DingTalkBridgePage({ initialState: bridgeSnapshot }))
tryRender('DingTalkConnectionPage(synthetic state)', D.DingTalkConnectionPage({ initialState: bridgeSnapshot }))
tryRender('DingTalkConnectionPage(pending authorization)', D.DingTalkConnectionPage({ initialState: { ...bridgeSnapshot, login: { status: 'pending', mode: 'device', code: 'DEMO', url: 'https://example.invalid/auth', qr: 'data:image/png;base64,AA==' } } }))
tryRender('BridgeArchivePanel(initial state)', D.BridgeArchivePanel({ state: bridgeSnapshot, onState: () => {} }))
tryRender('BridgeConversationNotes(initial)', D.BridgeConversationNotes({ onState: () => {} }))

const bridgeStateResult = await D.dingtalkBridgeRequest('/state')
if (!bridgeStateResult.state || bridgeFetches.at(-1)?.path !== '/api/dingtalk-bridge/state' || bridgeFetches.at(-1)?.init?.credentials !== 'same-origin') {
  subErrors.push('DingTalk bridge reads must use the same-origin bridge route and preserve host credentials')
}
await D.dingtalkBridgeRequest('/action', { method: 'POST', body: JSON.stringify({ type: 'dismiss', id: 'm1' }) })
if (bridgeFetches.at(-1)?.path !== '/api/dingtalk-bridge/action' || bridgeFetches.at(-1)?.init?.method !== 'POST') {
  subErrors.push('DingTalk bridge mutations must use the protected POST action route without GET retry')
}

if (subErrors.length) {
  console.log('\nSUBCOMPONENT FAILURES:')
  subErrors.forEach((e) => console.log('  ✗', e))
} else {
  console.log('\nsubcomponents: all OK')
}

process.exit((pagesFailed || subErrors.length) ? 1 : 0)

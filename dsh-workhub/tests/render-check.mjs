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

const stateUpdates = []
let useStateOverride = null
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
const defaultUseState = (initial) => {
  let value = typeof initial === 'function' ? initial() : initial
  return [value, (next) => {
    value = typeof next === 'function' ? next(value) : next
    stateUpdates.push(value)
  }]
}
ReactStub.useState = (initial) => (useStateOverride ?? defaultUseState)(initial)
ReactStub.useEffect = () => {}
ReactStub.useRef = (initial) => ({ current: initial })
ReactStub.useCallback = (fn) => fn

const mock = {
  '/api/workhub/sync/run': {},
  '/api/workhub/dt/agenda?': { events: [{ id: 'event-1', title: '示例会议', start: { dateTime: '2026-11-03T09:00:00+08:00', timeZone: 'Asia/Shanghai' }, online: null }] },
  '/api/workhub/dt/todos?scope=my': { todos: [{ taskId: 'todo-1', subject: '示例待办', dueTime: Date.parse('2026-11-03T08:00:00+08:00'), done: false }] },
  '/api/workhub/dt/approvals?scope=pending': { approvals: [{ taskId: 'approval-1', instanceId: 'approval-1', title: '示例审批', originator: '示例发起人' }] },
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
const apiFetches = []
const failingApiPrefixes = new Set()
globalThis.fetch = (url, init = {}) => {
  const path = String(url)
  if (path.startsWith('/api/workhub/')) apiFetches.push(path)
  if ([...failingApiPrefixes].some((prefix) => path.startsWith(prefix))) return Promise.reject(new Error(`mock failure: ${path}`))
  if (path === '/api/workhub/cache/flush') return Promise.resolve({ ok: true, json: () => Promise.resolve({}) })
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
    if (path.startsWith(prefix)) return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, ...data }) })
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
const NAV_PAGES = globalThis.window.__WORKHUB_DEBUG__?.NAV_PAGES ?? []
const hiddenPageIds = new Set(['chats', 'ai', 'efficiency'])
if (NAV_PAGES.some(([id]) => hiddenPageIds.has(id)) || NAV_PAGES.some(([, , , , group]) => group === '洞察')) {
  throw new Error('洞察分组页面仍出现在导航或页面搜索列表中')
}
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
const dingTalkFetches = () => apiFetches.filter((path) => path.includes('/api/workhub/dt/'))
apiFetches.length = 0
D.clearDingTalkTodayCache()
const todayData = await D.loadDingTalkToday('2026-11-03')
if (todayData.events.length !== 1 || todayData.todos.length !== 1 || todayData.approvals.length !== 1 || todayData.errors.length) {
  subErrors.push('DingTalkToday must load today events, due todos, and pending approvals')
}
if (dingTalkFetches().length !== 3) subErrors.push('DingTalkToday initial load must fetch each endpoint once')
await D.loadDingTalkToday('2026-11-03')
if (dingTalkFetches().length !== 3) subErrors.push('DingTalkToday must reuse the shared 60-second date cache')
const cachedTodayCard = D.DingTalkToday({ date: '2026-11-03' })
tryRender('DingTalkToday(cached)', cachedTodayCard)
const cachedTodayText = collectRenderedText(cachedTodayCard)
if (cachedTodayText.includes('Invalid Date')) subErrors.push('DingTalkToday must render DWS dateTime objects without Invalid Date')
D.clearDingTalkTodayCache()
if (dingTalkFetches().length !== 3) subErrors.push('clearing the DingTalk cache must not itself issue requests')
failingApiPrefixes.add('/api/workhub/dt/approvals?')
const partialTodayData = await D.loadDingTalkToday('2026-11-03')
if (partialTodayData.events.length !== 1 || partialTodayData.todos.length !== 1 || !partialTodayData.errors.some((error) => error.includes('审批加载失败'))) {
  subErrors.push('DingTalkToday endpoint failures must preserve partial data and report a card-level error')
}
const failedTodayCard = D.DingTalkToday({ date: '2026-11-03' })
tryRender('DingTalkToday(partial failure)', failedTodayCard)
if (!findElement(failedTodayCard, (node) => node.props?.role === 'alert')) subErrors.push('DingTalkToday failures must expose a local retryable alert')
failingApiPrefixes.clear()
D.clearDingTalkTodayCache()
apiFetches.length = 0
const refreshTree = D.WorkHubPanel()
const refreshButton = findElement(refreshTree, (node) => node.type === 'button' && node.props.title === '刷新全部数据（清缓存并重新加载）')
if (!refreshButton) subErrors.push('WorkHub panel must expose its global data refresh button')
else {
  stateUpdates.length = 0
  const originalSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = () => 0
  try { await refreshButton.props.onClick() } catch (error) { subErrors.push(`global refresh must complete without a missing-cache error: ${error.message}`) }
  finally { globalThis.setTimeout = originalSetTimeout }
  if (!stateUpdates.includes(1)) subErrors.push('global refresh must increment refreshKey to remount the current page content')
}
const calendarPage = D.PAGES.find(([id]) => id === 'calendar')?.[2]
const noAttendanceCell = D.CalCell({ date: '2026-12-03', d: undefined, selected: '', todayIso: '2026-12-03', onClick: () => {}, loading: false })
tryRender('CalCell(no attendance data)', noAttendanceCell)
const noAttendanceCellText = collectRenderedText(noAttendanceCell)
if (!noAttendanceCellText.includes('暂无打卡数据') || noAttendanceCellText.includes('未打卡')) {
  subErrors.push('calendar must say attendance data is unavailable, not assert that the user did not punch')
}
const calendarDayData = {
  events: [
    { id: 'att-day', sourceType: 'attendance', time: '09:00', title: '上班打卡', actor: '示例用户', projects: [] },
    { id: 'todo-system', sourceType: 'todo', time: '08:00', title: '[HR] 历史待办提醒', actor: '示例用户', projects: [] },
    { id: 'chat-day', sourceType: 'chat_message', time: '10:00', title: '确认日程', actor: '示例用户', chatName: '示例群', projects: [] },
  ],
  metrics: { byType: { attendance: 1, chat_message: 1 }, me: '示例用户' },
  summary: { status: 'fresh', overview: '日历详情示例总结', achievements: ['完成验证'], decisions: [], blockers: [], nextActions: [], sources: [], generatedAt: '2026-11-03T10:00:00Z', metrics: { generatedBy: 'rule' } },
  meetings: [{ title: '示例会议纪要', summary: '确认本日安排', actions: ['继续验证'] }],
}
const calendarDateData = { days: [{ date: '2026-11-03', events: 3, attendance: 1, attendanceComplete: true, checkIn: '09:00', checkOut: '18:00', agenda: 2, hasSummary: true, reports: 1, todos: 1, meetings: 1, chats: 1 }] }
const pendingDayData = {
  events: [{ id: 'agenda-day', title: '示例日程', start: '2026-11-03T09:00:00+08:00' }],
  todos: [{ taskId: 'todo-day', subject: '示例待办' }],
  approvals: [{ taskId: 'approval-day', instanceId: 'approval-day', title: '示例审批' }],
  errors: [],
}
const calendarStateValues = [
  '2026-11', '2026-11-03', calendarDateData, null, {}, [], '', 'month', {}, 0, 0,
  calendarDayData, null, false, false, null, false, 'summary', false,
  pendingDayData, '', '',
]
const originalUseStateOverride = useStateOverride
let calendarStateIndex = 0
useStateOverride = (initial) => {
  const index = calendarStateIndex++
  let value = index < calendarStateValues.length
    ? calendarStateValues[index]
    : (typeof initial === 'function' ? initial() : initial)
  return [value, (next) => {
    value = typeof next === 'function' ? next(value) : next
    stateUpdates.push(value)
  }]
}
try {
  if (!calendarPage) subErrors.push('Calendar page must be registered')
  else {
    const calendarTree = calendarPage({ refreshKey: 0 })
    const dayPanelElement = findElement(calendarTree, (node) => node.type === D.DayPanel)
    if (!dayPanelElement || dayPanelElement.props.date !== '2026-11-03') subErrors.push(`Calendar page must open the selected date in its day panel (found ${dayPanelElement?.props?.date ?? 'none'})`)
    calendarStateIndex = 11
    const calendarErrors = []
    renderTree(calendarTree, 'CalendarPage(data)', calendarErrors)
    if (calendarErrors.length) subErrors.push(`Calendar month/data view must render: ${calendarErrors[0]}`)
    calendarStateIndex = 11
    const calendarText = collectRenderedText(calendarTree)
    if (!calendarText.includes('2026 年 11 月') || !calendarText.includes('日程 1') || !calendarText.includes('到期待办 1') || !calendarText.includes('待我审批 1')) {
      subErrors.push(`Calendar month view must show selected-day schedule, todo, and approval details (rendered: ${calendarText.slice(0, 400)})`)
    }

    calendarStateValues[7] = 'week'
    calendarStateIndex = 0
    const weekTree = calendarPage({ refreshKey: 0 })
    calendarStateIndex = 11
    const weekErrors = []
    renderTree(weekTree, 'CalendarPage(week data)', weekErrors)
    calendarStateIndex = 11
    const weekGrid = findElement(weekTree, (node) => node.props?.className === 'wh-cal')
    const weekCells = weekGrid?.children?.flat(Infinity).filter(Boolean) ?? []
    const weekText = collectRenderedText(weekTree)
    if (weekErrors.length || weekCells.length !== 7 || !weekText.includes('日程 1')) {
      subErrors.push(`Calendar week view must render its seven selected-week days and detail card${weekErrors.length ? `: ${weekErrors[0]}` : ''}`)
    }
    calendarStateValues[7] = 'month'

    calendarStateIndex = 11
    const dayPanelTree = D.DayPanel({ ...dayPanelElement.props, refreshKey: 0 })
    const dayPendingCard = findElement(dayPanelTree, (node) => node.type === D.DingTalkToday)
    if (!dayPendingCard || dayPendingCard.props.date !== '2026-11-03' || dayPendingCard.props.refreshKey !== 0) {
      subErrors.push('Calendar day panel must bind DingTalkToday to the selected date and refresh signal')
    }
    const daySummaryCard = findElement(dayPanelTree, (node) => node.type === D.Card && node.props.title === '2026-11-03 每日总结')
    const refreshDayButton = findElement(daySummaryCard?.props.action, (node) => node.type === D.Btn && node.props.title?.includes('重新同步该日相关数据'))
    if (!refreshDayButton) subErrors.push('Calendar day panel must expose its scoped day-refresh action')
    else {
      stateUpdates.length = 0
      apiFetches.length = 0
      const originalSetTimeout = globalThis.setTimeout
      globalThis.setTimeout = () => 0
      try { await refreshDayButton.props.onClick() } catch (error) { subErrors.push(`calendar day refresh must finish successfully: ${error.message}`) }
      finally { globalThis.setTimeout = originalSetTimeout }
      if (!apiFetches.some((path) => path.startsWith('/api/workhub/sync/run'))) subErrors.push('calendar day refresh must call the targeted sync route')
      if (!stateUpdates.includes(1)) subErrors.push('calendar day refresh must signal month/agenda/detail reload')
    }
    calendarStateValues[17] = 'events'
    calendarStateIndex = 11
    const eventTimelineTree = D.DayPanel({ ...dayPanelElement.props, refreshKey: 0 })
    calendarStateIndex = 11
    const timelineErrors = []
    renderTree(eventTimelineTree, 'DayPanel(event timeline)', timelineErrors)
    calendarStateIndex = 11
    const timelineText = collectRenderedText(eventTimelineTree)
    if (timelineErrors.length || !timelineText.includes('系统待办 1 条') || !timelineText.includes('示例群 · 1 条消息')) {
      subErrors.push(`Calendar event timeline must group system todos and chat events${timelineErrors.length ? `: ${timelineErrors[0]}` : ''}`)
    }
    calendarStateValues[17] = 'summary'
  }
} catch (error) {
  subErrors.push(`Calendar data branch test failed: ${error.message}`)
} finally {
  useStateOverride = originalUseStateOverride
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
  { id: 'manual-message', sender: '群成员', kind: 'group', text: '@all 请看一下', suggestion: { text: '收到', confidence: 0.98 }, autoReplyDecision: { code: 'manual-intervention' }, popupPending: true, popupEnabled: true },
  { id: 'new-message', sender: '群成员', kind: 'group', groupAll: true, text: '@all 请确认一下', suggestion: { text: '我会确认', confidence: 0.88 }, autoReplyDecision: { code: 'group-all-manual-only' }, popupPending: true, popupEnabled: true },
  { id: 'sent-message', sender: '同事二', kind: 'dm', text: '确认了吗？', reply: { ok: true, auto: true, text: '已确认。' }, popupPending: true, popupEnabled: true },
] }, ['manual-message', 'new-message', 'sent-message'])
if (popupItems.length !== 3 || popupItems[0].text !== '@all 请看一下') subErrors.push('center-screen popup must resolve pending IDs to full message content')
const popupDialog = D.DingTalkAttentionDialog({ notice: { ids: ['manual-message', 'new-message', 'sent-message'], messages: popupItems }, onOpenInbox: () => {}, onDismiss: () => {}, onAction: async () => ({ ok: true }) })
tryRender('DingTalkAttentionDialog(content)', popupDialog)
const popupDialogNode = findElement(popupDialog, node => node.props?.role === 'dialog')
const popupComposer = findElement(popupDialog, node => node.type === 'textarea' && node.props?.['aria-label'] === '回复正文')
const popupEditor = findElement(popupDialog, node => node.type === 'section' && node.props?.className === 'wh-dt-reply-editor')
const popupEditorLabel = findElement(popupEditor, node => node.type === 'label' && node.props?.htmlFor === `wh-dt-reply-${popupItems[0].id}`)
const popupActionRow = findElement(popupDialog, node => node.type === 'div' &&
  node.children?.some(child => child?.type === 'button' && child.props?.['aria-pressed'] === false) &&
  node.children?.some(child => child?.type === 'button' && child.props?.['aria-label'] === '发送回复'))
const popupSendButton = popupActionRow?.children?.find(child => child?.props?.['aria-label'] === '发送回复')
const popupDialogText = collectRenderedText(popupDialog)
if (!popupDialogNode || popupDialogNode.props['aria-modal'] !== 'true' || popupDialog.props?.style?.position !== 'fixed' ||
    typeof popupDialog.props?.onClick === 'function' ||
    !popupDialogText.includes('@all 请看一下') || !popupDialogText.includes('群 @all') ||
    !popupDialogText.includes('@all 消息仅手动回复，自动发送已禁用') || !popupDialogText.includes('收到') || !popupDialogText.includes('已确认。') ||
    !popupDialogText.includes('回复内容') || !popupDialogText.includes('可编辑草稿') || !popupDialogText.includes('需人工介入') ||
     !popupDialogText.includes('人工介入') || !popupDialogText.includes('发送') || popupComposer?.props?.disabled !== false || popupComposer?.props?.rows !== 4 || popupComposer?.props?.style?.width !== '100%' || popupComposer?.props?.style?.minHeight < 112 ||
    !popupEditor || !popupEditorLabel || !D.CSS.includes('.wh-dt-composer{display:block;width:100%;min-height:112px') ||
     !popupActionRow || !popupSendButton || popupSendButton.props?.style?.fontWeight !== 800 || popupSendButton.props?.style?.minWidth < 120) {
  subErrors.push('popup must ignore outside clicks and show a prominent send button alongside manual intervention')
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

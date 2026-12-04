/**
 * Screenshot generator for README.
 *
 * Renders the REAL client.js component tree (no DOM) with a stub React +
 * fake API data into standalone HTML files, then the caller uses headless
 * Chrome to turn them into PNGs. All data below is synthetic.
 *
 *   node tests/screenshot.mjs            # writes docs/screens/*.html
 *   # then: Google Chrome --headless --screenshot=...
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const outDir = process.env.WORKHUB_SCREENSHOT_DIR ? path.resolve(process.env.WORKHUB_SCREENSHOT_DIR) : path.join(here, '..', 'docs', 'screens')
fs.mkdirSync(outDir, { recursive: true })

/* ------------------------------------------------------------------ */
/* fake dataset (fully synthetic)                                      */
/* ------------------------------------------------------------------ */

const WEEK = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05']

const MOCK = {
  '/api/workhub/time/resolve': {
    range: { preset: 'this_week', startDate: '2026-11-02', endDate: '2026-11-04', days: 3, granularity: 'day', compare: false, prevStartDate: '2026-10-30', prevEndDate: '2026-11-01' },
  },
  '/api/workhub/analytics/dashboard': {
    range: { preset: 'this_week', startDate: '2026-11-02', endDate: '2026-11-04', days: 3, granularity: 'day', compare: true, prevStartDate: '2026-10-30', prevEndDate: '2026-11-01' },
    counts: { attendance: 6, chat_message: 208, report: 4, todo: 15, minutes: 3 },
    activity: [
      { bucket: '2026-11-02', source_type: 'report', n: 4 },
      { bucket: '2026-11-02', source_type: 'todo', n: 5 },
      { bucket: '2026-11-02', source_type: 'chat_message', n: 96 },
      { bucket: '2026-11-03', source_type: 'report', n: 3 },
      { bucket: '2026-11-03', source_type: 'todo', n: 3 },
      { bucket: '2026-11-03', source_type: 'chat_message', n: 84 },
      { bucket: '2026-11-03', source_type: 'attendance', n: 2 },
      { bucket: '2026-11-04', source_type: 'report', n: 1 },
      { bucket: '2026-11-04', source_type: 'chat_message', n: 28 },
      { bucket: '2026-11-04', source_type: 'attendance', n: 2 },
    ],
    projectActivity: [
      { id: 'p1', name: '示例项目 A', source_type: 'report', n: 4 },
      { id: 'p1', name: '示例项目 A', source_type: 'chat_message', n: 8 },
      { id: 'p2', name: '示例项目 B', source_type: 'todo', n: 5 },
    ],
    activeProjects: 3,
    identityConfigured: true,
    compare: {
      range: { startDate: '2026-10-30', endDate: '2026-11-01' },
      counts: { attendance: 4, chat_message: 150, report: 3, todo: 8, minutes: 2 },
      activeProjects: 2,
    },
  },
  '/api/workhub/analyses?kind=insight': {
    analyses: [
      { id: 'i1', kind: 'insight', scope: { projectId: 'p1' }, payload: { title: '示例项目 A 的沟通信息需要进一步梳理', description: '近两周会话中有若干事项尚未转成待办；建议在下次例会确认负责人。', importance: 'high', origin: 'ai' }, sources: [{ sourceType: 'chat_message' }, { sourceType: 'todo' }], generatedAt: '2026-11-04T09:12:00Z' },
      { id: 'i2', kind: 'insight', scope: {}, payload: { title: '示例项目 A 最近一周沟通较少', description: '近期关联记录较少，可以确认项目是否已收尾。', importance: 'medium', origin: 'rule' }, sources: [{ sourceType: 'report' }], generatedAt: '2026-11-04T09:12:00Z' },
    ],
  },
  '/api/workhub/analyses?kind=report_draft': {
    analyses: [{
      id: 'r1', kind: 'report_draft',
      scope: { startDate: '2026-10-30', endDate: '2026-11-04' },
      payload: {
        title: '工作周报草稿（2026-10-30 ~ 2026-11-04）',
        overview: '本周记录了多条钉钉日志、待办与聊天消息，主要投入示例项目 A；会议纪要中有 1 项待跟进。',
        sections: [
          { title: '工作概况', content: '周期：2026-10-30 ~ 2026-11-04（6 天）\n钉钉日志、待办、会议与聊天记录汇总，按手动项目与群聊归集。' },
          { title: '逐日概览', content: '10-30：会议纪要 1 篇 / 我发言 24 条\n11-02：日志 1 篇 / 我发言 96 条\n11-03：待办 3 项 / 我发言 84 条' },
          { title: '沟通协作', content: '示例技术群讨论接口联调安排，行动项已记录在会话小结中。' },
        ],
        generatedBy: 'rule',
      },
      sources: new Array(18).fill(0).map(() => ({ sourceType: 'report' })),
      generatedAt: '2026-11-04T09:30:00Z',
    }],
  },
  '/api/workhub/analyses?kind=chat_summary': {
    analyses: [{
      id: 'c1', kind: 'chat_summary', scope: { chatId: 'cid_demo_1', chatName: '示例技术群', days: 14 },
      payload: {
        overview: '示例技术群近 14 天共 186 条消息，7 人参与、活跃 8 天；主要发言：张三(48)、李四(36)、王五(21)；讨论集中在会议安排与问题跟进；提取到 4 条行动项，3 个未决问题。',
        topics: [
          { name: '会议安排', count: 42, samples: ['张三：本周五上午安排一次联调检查', '李四：我把会议时间同步给测试同学，明天给结论'] },
          { name: '问题跟进', count: 26, samples: ['王五：线上服务偶发超时，我先补充复现步骤'] },
          { name: '数据与指标', count: 12, samples: ['张三：看板数据昨天开始正常'] },
        ],
        actionItems: [
          { sender: '张三', text: '今天下班前把接口说明补齐并发群里' },
          { sender: '李四', text: '明天上午 10 点约一次联调，确认服务超时配置' },
          { sender: '王五', text: '本周内把服务监控告警接上' },
        ],
        questions: [
          { sender: '李四', text: '服务超时是不是要先跟运维确认？' },
          { sender: '王五', text: '会议安排要不要顺延一天？' },
        ],
        topSenders: [['张三', 48], ['李四', 36], ['王五', 21]],
        activeDays: 8, generatedBy: 'rule',
      },
      sources: new Array(60).fill(0).map(() => ({ sourceType: 'chat_message' })),
      generatedAt: '2026-11-04T09:40:00Z',
    }],
  },
  '/api/workhub/calendar?': {
    days: [
      { date: '2026-10-30', events: 42, meetings: 2, todos: 6, chats: 0, reports: 1, attendance: 2, checkIn: '09:12', checkOut: '20:41', attendanceComplete: true, projects: { '示例项目 A': 12 }, hasSummary: true },
      { date: '2026-11-02', events: 64, meetings: 1, todos: 4, chats: 96, reports: 1, attendance: 0, projects: { '示例项目 A': 18 }, hasSummary: true },
      { date: '2026-11-03', events: 58, meetings: 1, todos: 3, chats: 84, reports: 1, attendance: 2, checkIn: '09:43', checkOut: '21:17', attendanceComplete: true, projects: { '示例项目 A': 9 }, hasSummary: false, agenda: 3 },
      { date: '2026-11-04', events: 28, meetings: 0, todos: 2, chats: 28, reports: 0, attendance: 2, checkIn: '08:58', checkOut: '18:30', attendanceComplete: true, projects: { '示例项目 B': 4 }, hasSummary: false, agenda: 1 },
    ],
  },
  '/api/workhub/calendar/day?': {
    events: [
      { id: 'e1', time: '08:58', sourceType: 'attendance', title: '上班 · 示例园区 A 座', actor: '示例用户', projects: [] },
      { id: 'e2', time: '09:20', sourceType: 'chat_message', title: '张三：接口说明我下午补齐', actor: '张三', chatId: 'cid_demo_1', chatName: '示例技术群', projects: ['示例项目 A'] },
            { id: 'e4', time: '11:00', sourceType: 'minutes', title: '11-04 示例项目 A 评审', actor: '示例用户', projects: ['示例项目 A'] },
      { id: 'e5', time: '14:30', sourceType: 'todo', title: '补齐会议行动项', actor: '李四', projects: ['示例项目 B'] },
      { id: 'e6', time: '18:30', sourceType: 'attendance', title: '下班 · 示例园区 A 座', actor: '示例用户', projects: [] },
    ],
    meetings: [
      {
        title: '11-04 示例项目 A 评审',
        summary: '项目例会 · 本周工作同步（议题数 3 · 听记时长 46 分钟） 1. 当前进展 2. 待办跟进 3. 后续安排',
        actions: ['补齐接口说明并沉淀到示例知识库', '周三前完成服务超时配置确认', '补充应急处理步骤与演练记录'],
        keywords: ['工作进展', '待办跟进', '后续安排'],
        durationMinutes: 46,
      },
    ],
    metrics: { total: 6, byType: { attendance: 2, chat_message: 1, minutes: 1, todo: 2 }, projects: ['示例项目 A', '示例项目 B'], checkIn: '08:58', checkOut: '18:30' },
    summary: {
      status: 'ready',
      overview: '上午完成项目例会和待办梳理；与示例技术群确认后续安排；下午补充会议行动项。',
      achievements: ['完成项目例会并整理待办', '示例技术群确认后续安排'],
      decisions: ['后续事项由项目成员分别跟进'],
      blockers: ['有一项服务配置待运维确认'],
      nextActions: ['补充工作说明', '更新应急处理步骤'],
      metrics: { checkIn: '08:58', checkOut: '18:30' },
      sources: new Array(18).fill(0).map(() => ({ sourceType: 'report' })),
      generatedAt: '2026-11-04T10:00:00Z',
    },
    identityConfigured: true,
  },
  '/api/workhub/projects': {
    projects: [
      { id: 'p1', name: '示例项目 A', origin: 'user', createdAt: '', rules: { aliases: [], keywords: ['示例项目 A'], chatIds: ['c1'], externalId: null } },
    ],
  },
  '/api/workhub/sync/status': {
    sources: [
      { source: 'dws.todo', initialDays: 30, state: { status: 'ok', last_sync_at: '2026-11-04T09:00:00Z', total_synced: 42 } },
      { source: 'dws.report', initialDays: 90, state: { status: 'ok', last_sync_at: '2026-11-04T09:00:00Z', total_synced: 18 } },
      { source: 'dws.minutes', initialDays: 90, state: { status: 'ok', last_sync_at: '2026-11-04T09:00:00Z', total_synced: 6 } },
      { source: 'dws.chats', initialDays: 30, state: { status: 'ok', last_sync_at: '2026-11-04T09:00:00Z', total_synced: 32 } },
      { source: 'dws.attendance', initialDays: 31, state: { status: 'ok', last_sync_at: '2026-11-04T09:00:00Z', total_synced: 22 } },
      { source: 'dws.calendar', initialDays: 30, state: { status: 'ok', last_sync_at: '2026-11-04T09:00:00Z', total_synced: 9 } },
    ],
    chats: [
      { conversation_id: 'cid_demo_1', name: '示例技术群', latest_message_time: '2026-11-04 09:20', last_collected_at: '2026-11-04T09:00:00Z', messageCount: 186 },
      { conversation_id: 'cid_demo_2', name: '示例项目群', latest_message_time: '2026-11-04 08:40', last_collected_at: null, messageCount: 0 },
      { conversation_id: 'cid_demo_3', name: '示例运维群', latest_message_time: '2026-11-03 21:10', last_collected_at: null, messageCount: 0 },
    ],
  },
  '/api/workhub/sources': {
    dingtalk: { status: 'connected', account: '示例用户', organization: '示例组织', profile: { current: 'demo', count: 1 }, expiresAt: '2026-11-04T23:00:00Z' },
    capabilities: [
      { capability: 'dws.todo', status: 'available' }, { capability: 'dws.report', status: 'available' },
      { capability: 'dws.minutes', status: 'available' }, { capability: 'dws.chats', status: 'available' },
      { capability: 'dws.attendance', status: 'available' }, { capability: 'dws.calendar', status: 'available' },
    ],
  },
  '/api/workhub/summaries': {
    summaries: [
      {
        date: '2026-11-04', status: 'ready', overview: '上午完成 示例事项 接口兼容改造并进入自测；与示例技术群确认灰度范围；下午推进 示例事项 埋点补齐。',
        achievements: ['示例事项 接口适配完成，兼容旧版返回结构', '示例技术群确认灰度放量节奏（5% → 20%）', '补齐 示例事项 埋点清单'],
        metrics: { checkIn: '08:58', checkOut: '18:30' },
        sources: new Array(18).fill(0).map(() => ({ sourceType: 'report' })), generatedAt: '2026-11-04T10:00:00Z',
      },
      {
        date: '2026-11-03', status: 'ready', overview: '集中跟进项目协作问题；完成待办更新并同步当天工作情况。',
        achievements: ['定位并解决协作问题', '更新项目待办并同步进展'],
        metrics: { checkIn: '09:43', checkOut: '21:17' },
        sources: new Array(22).fill(0).map(() => ({ sourceType: 'report' })), generatedAt: '2026-11-03T22:10:00Z',
      },
    ],
    from: '2026-08-06', to: '2026-11-04',
  },
  '/api/workhub/analytics/project?': {
    project: { id: 'p1', name: '示例项目 A', origin: 'user', rules: { keywords: ['示例项目 A'], aliases: [], chatIds: ['c1'], externalId: null } },
    range: { startDate: '2026-10-05', endDate: '2026-11-04' },
    total: 20, counts: { chat_message: 8, report: 2, todo: 4, minutes: 2, attendance: 4 },
    insights: [{ id: 'i1', kind: 'project_summary', scope: { projectId: 'p1', date: '2026-11-04' }, payload: { title: '当天项目洞察', summary: '当天联调推进顺利，设备端仍有一项回归待确认。', importance: 'medium', origin: 'ai', sections: [
      { title: '1. 当日进展', summary: '接口联调按计划完成，主要流程已有验证记录。', details: ['接口联调完成', '验证结果已同步'] },
      { title: '2. 风险与待确认', summary: '设备端回归结果尚未确认。', details: ['等待设备端回归反馈'] },
      { title: '3. 下一步', summary: '先完成设备复测，再收敛交付项。', details: ['确认回归结论', '更新交付清单'] },
    ] }, sources: [{ sourceType: 'todo' }, { sourceType: 'chat_message' }], generatedAt: '2026-11-04T09:00:00Z' }],
    factStats: { meetings: 2, attendance: 4, chatMessages: 8, reports: 2, todos: 4 },
    linkedItems: {
      report: [{ id: 'r1', occurredAt: '2026-11-03', title: '示例项目 A 周报' }],
      todo: [{ id: 't1', occurredAt: '2026-11-02', title: '补充会议行动项' }],
      minutes: [{ id: 'm1', occurredAt: '2026-11-01', title: '示例项目 A 周例会' }],
    },
    identityConfigured: true,
  },
  '/api/workhub/analytics/efficiency?': {
    range: { startDate: '2026-10-06', endDate: '2026-11-04' },
    matrix: Array.from({ length: 7 }, (_, d) => Array.from({ length: 24 }, (_, h) => {
      const workday = d < 5
      if (!workday) return h > 10 && h < 16 && d === 5 ? 3 : 0
      if (h < 9 || h > 21) return 0
      if (h >= 9 && h <= 11) return 4 + ((d + h) % 4)
      if (h >= 14 && h <= 18) return 6 + ((d + h) % 5)
      return 2 + ((d + h) % 3)
    })),
    hourHistogram: Array.from({ length: 24 }, (_, h) => (h < 8 || h > 21 ? 0 : h < 12 ? 18 + h : h < 18 ? 24 + (h % 7) : 9 + (h % 5))),
    hourDetails: Array.from({ length: 24 }, (_, h) => ({
      hour: h,
      reqs: h >= 9 && h <= 21 && h % 3 === 0
        ? [{ serial: '示例事项', count: 2 + (h % 3), title: '示例事项 接口适配：兼容旧版返回结构' }, { serial: '示例事项', count: 1, title: '示例事项 网关超时参数调优' }]
        : [],
      chats: h === 10 || h === 16
        ? [{ sender: '张三', text: '接口说明我下午补齐，大家先按现有方案联调' }, { sender: '李四', text: '服务偶发超时，我先补充复现步骤' }]
        : [],
    })),
    topActors: [{ actor: '张三', n: 48 }, { actor: '李四', n: 36 }, { actor: '王五', n: 21 }, { actor: '赵六', n: 14 }, { actor: '孙七', n: 9 }],
  },
  '/api/workhub/analyses/input/chat?': {
    chat: { name: '示例技术群' },
    stats: { total: 186, byDay: {}, bySender: { 张三: 48, 李四: 36, 王五: 21, 赵六: 14 }, participants: 7 },
    messages: [
      { itemId: 'm1', day: '2026-11-04', sender: '张三', text: '示例事项 的接口文档我下午补齐，大家先按旧结构联调' },
      { itemId: 'm2', day: '2026-11-04', sender: '李四', text: '新网关的超时是不是要先跟运维确认？' },
      { itemId: 'm3', day: '2026-11-03', sender: '王五', text: '灰度实例偶发 502，怀疑超时配置' },
    ],
    sources: new Array(40).fill(0).map(() => ({ sourceType: 'chat_message' })),
  },
  '/api/workhub/items?': { items: [] },
}

/* ------------------------------------------------------------------ */
/* tiny React runtime (no DOM)                                          */
/* ------------------------------------------------------------------ */

function createRuntime() {
  const store = {}
  const storeDeps = {}
  let hookPath = ''
  let cursor = 0
  let effects = []
  let dirty = false

  const h = (type, props, ...children) => {
    const kids = children.filter((c) => c !== null && c !== undefined && c !== false)
    // React 语义：children 同时挂在 props 上，函数组件通过 props.children 取到
    const mergedProps = { ...(props ?? {}), children: kids.length === 1 ? kids[0] : kids }
    return { type, props: mergedProps, children: kids }
  }
  const hookKey = () => `${hookPath}#${cursor++}`
  const useState = (init) => {
    const k = hookKey()
    if (!(k in store)) store[k] = typeof init === 'function' ? init() : init
    return [store[k], (v) => { store[k] = typeof v === 'function' ? v(store[k]) : v; dirty = true }]
  }
  const useEffect = (fn, deps) => {
    const k = hookKey()
    effects.push({ k, fn, deps: JSON.stringify(deps ?? null) })
  }
  const useCallback = (fn) => { hookKey(); return fn }
  const useRef = (init) => {
    const k = hookKey()
    if (!(k in store)) store[k] = { current: init }
    return store[k]
  }

  class Component {
    constructor(props) { this.props = props ?? {} }
  }

  const ReactStub = { createElement: h, useState, useEffect, useCallback, useRef, Component }

  function build(node, path) {
    if (node == null || node === false) return node
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((n, i) => build(n, `${path}[${i}]`))
    const { type, props, children } = node
    if (typeof type === 'function') {
      if (type.prototype && type.prototype.isReactComponent) return { type, props, children }
      const prev = hookPath
      hookPath = `${path}>${type.name || 'anon'}`
      cursor = 0
      try {
        return build(type(props), hookPath)
      } finally {
        hookPath = prev
      }
    }
    return { type, props, children: children.map((c, i) => build(c, `${path}[${i}]`)) }
  }

  async function render(Comp, props) {
    let tree
    for (let pass = 0; pass < 10; pass++) {
      effects = []
      dirty = false
      const element = build({ type: Comp, props, children: [] }, 'root')
      tree = element
      for (const e of effects) {
        if (storeDeps[e.k] === e.deps) continue
        storeDeps[e.k] = e.deps
        try { e.fn() } catch {}
      }
      await new Promise((r) => setTimeout(r, 8))
      if (!dirty) break
    }
    return tree
  }

  globalThis.fetch = (url, init = {}) => {
    const path = String(url)
    if (path.startsWith('/api/dingtalk-bridge/')) {
      const payload = init.body ? JSON.parse(init.body) : {}
      const body = payload.type === 'list-archives'
        ? { ok: true, records: [{ id: 'm-archive', kind: 'dm', sender: '张同事', text: '已确认接口联调时间。', archivedAt: Date.parse('2026-11-03T11:00:00Z'), images: [], reply: { ok: true, text: '收到，下午同步。' } }], page: 1, pageSize: 20, total: 1 }
        : payload.type === 'conversation-notes-list'
          ? { ok: true, projects: ['示例项目 A'], conversations: [{ key: 'demo:conversation', label: '示例技术群', project: '示例项目 A', paused: false, lastSaved: '', coverage: { seen: 186, processed: 74, textCount: 80, unsupportedCount: 6, complete: false, oldest: Date.parse('2026-10-01T10:00:00Z'), newest: Date.parse('2026-11-04T10:00:00Z') } }] }
          : { ok: true, state: {} }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(body) })
    }
    const key = Object.keys(MOCK).find((k) => path.startsWith(k))
    const data = key ? MOCK[key] : {}
    const body = { ok: true, ...JSON.parse(JSON.stringify(data)) }
    return Promise.resolve({ ok: true, json: () => Promise.resolve(body) })
  }
  return { ReactStub, render }
}

/* ------------------------------------------------------------------ */
/* serialize to HTML                                                    */
/* ------------------------------------------------------------------ */

const UNITLESS = new Set(['opacity', 'fontWeight', 'zIndex', 'flex', 'flexGrow', 'flexShrink', 'lineHeight', 'order', 'gridColumn', 'gridRow'])
function styleStr(style) {
  return Object.entries(style || {})
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}:${typeof v === 'number' && !UNITLESS.has(k) ? `${v}px` : v}`)
    .join(';')
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function toHtml(node) {
  if (node == null || node === false) return ''
  if (Array.isArray(node)) return node.map(toHtml).join('')
  if (typeof node !== 'object') return esc(node)
  const { type, props, children } = node
  if (typeof type === 'function') return ''
  if (props.dangerouslySetInnerHTML) return `<${type}>${props.dangerouslySetInnerHTML.__html}</${type}>`
  const attrs = []
  if (props.className) attrs.push(`class="${esc(props.className)}"`)
  if (props.style) attrs.push(`style="${esc(styleStr(props.style))}"`)
  const attrNames = { className: 'class', strokeWidth: 'stroke-width', strokeLinecap: 'stroke-linecap', strokeLinejoin: 'stroke-linejoin' }
  for (const key of ['type', 'value', 'placeholder', 'aria-label', 'aria-hidden', 'role', 'min', 'max', 'step', 'href', 'target', 'rel', 'src', 'alt', 'viewBox', 'width', 'height', 'fill', 'stroke', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin', 'x', 'y', 'rx', 'ry', 'cx', 'cy', 'r', 'd', 'opacity']) {
    if (props[key] !== undefined && props[key] !== null && typeof props[key] !== 'object') attrs.push(`${attrNames[key] || key}="${esc(props[key])}"`)
  }
  if (props.title) attrs.push(`title="${esc(props.title)}"`)
  if (props.checked) attrs.push('checked')
  if (props.disabled) attrs.push('disabled')
  const open = attrs.length ? `<${type} ${attrs.join(' ')}>` : `<${type}>`
  if (['input', 'img', 'br', 'hr'].includes(type)) return open
  const content = type === 'textarea' && props.value !== undefined ? esc(props.value) : children.map(toHtml).join('')
  return `${open}${content}</${type}>`
}

const THEME = `
:root{
  --dsw-alias-bg-base:#ffffff;--dsw-alias-bg-layer-1:#fbfbfd;--dsw-alias-bg-layer-2:#f2f4f7;
  --dsw-alias-bg-overlay:#ffffff;--dsw-alias-border-l1:#e7e9ee;--dsw-alias-border-l2:#d5d9e0;
  --dsw-alias-label-primary:#1f2329;--dsw-alias-label-secondary:#727b8a;
  --dsw-alias-brand-primary:#2f6feb;--dsw-alias-state-error-primary:#d9483b;
  --dsw-alias-state-idle-primary:#9aa3b0;--dsw-alias-state-success-primary:#1f9d68;
  --dsw-alias-state-warn-primary:#b8770a;--dsw-specific-sidebar-fill:#f7f8fb;
  --dsw-alias-surface:transparent;--dsw-alias-surface-raised:transparent;
}
html,body{margin:0;height:100%;background:#fff;font-family:-apple-system,"PingFang SC","Helvetica Neue",sans-serif}
#app{height:100%}
body{ -webkit-font-smoothing:antialiased }
`

/* ------------------------------------------------------------------ */
/* page shell for detail screenshots                                    */
/* ------------------------------------------------------------------ */

function shell({ title, sub, navLabel, body, PAGES, Icons, h }) {
  const nav = []
  let currentGroup = null
  for (const [id, label, , , group] of PAGES) {
    if (group !== currentGroup) {
      nav.push(h('div', { key: `group:${group}`, className: 'wh-group' }, group))
      currentGroup = group
    }
    const Icon = Icons?.[id]
    nav.push(h('button', { key: id, className: label === navLabel ? 'wh-nav on' : 'wh-nav', title: label, 'aria-label': label }, Icon ? Icon({}) : null, h('span', null, label)))
  }
  return h('div', { className: `wh-root${['消息中心', '钉钉连接'].includes(String(navLabel)) ? ' wh-dt-layout' : ''}` },
    h('aside', { className: 'wh-side' },
      h('div', { className: 'wh-brand' },
        h('div', { className: 'wh-brand-mark' }, h('svg', { viewBox: '0 0 24 24', width: 16, height: 16 },
          h('rect', { x: 3, y: 3, width: 8, height: 8, rx: 2, fill: '#fff', opacity: 0.95 }),
          h('rect', { x: 13, y: 3, width: 8, height: 8, rx: 2, fill: '#fff', opacity: 0.5 }),
          h('rect', { x: 3, y: 13, width: 8, height: 8, rx: 2, fill: '#fff', opacity: 0.5 }),
          h('rect', { x: 13, y: 13, width: 8, height: 8, rx: 2, fill: '#fff', opacity: 0.95 }))),
        h('div', null,
          h('div', { className: 'wh-brand-name' }, 'WorkHub'),
          h('div', { className: 'wh-brand-tag' }, '钉钉工作台'))),
      nav),
    h('div', { className: 'wh-main' },
      h('header', { className: 'wh-top' },
        h('div', null,
          h('div', { className: 'wh-toolbar', style: { gap: 8 } },
            h('div', { className: 'wh-title' }, title),
            h('div', { className: 'wh-toolbar', style: { gap: 6 } },
              h('button', { className: 'wh-ds-pill', style: { background: 'rgba(22,119,255,.12)', color: '#1677FF' } },
                h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: 'var(--wh-ok)' } }), '钉钉'),
              )),
          h('div', { className: 'wh-sub' }, sub))),
      h('div', { className: 'wh-scroll' },
        body)))
}

/* ------------------------------------------------------------------ */

const { ReactStub, render } = createRuntime()
let applyFn = null
globalThis.window = { __ModuleLoader__: { load: (def) => { const r = def.factory((n) => (n === 'react' ? ReactStub : null)); applyFn = r?.apply } }, confirm: () => true }
;(0, eval)(fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8'))

const registered = []
applyFn({ slots: { inject: (_k, fn) => fn(), register: (opts, comp) => { registered.push({ opts, comp }); return () => {} } } })
const Panel = registered.find((r) => r.opts.key === 'workhub')?.comp
const D = globalThis.window.__WORKHUB_DEBUG__
const CSS = D.CSS

function write(name, tree) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${THEME}${CSS}</style></head><body><div id="app">${toHtml(tree)}</div></body></html>`
  fs.writeFileSync(path.join(outDir, `${name}.html`), html)
  console.log('wrote', name + '.html')
}

const pages = Object.fromEntries(D.PAGES.map(([id, label, Comp]) => [id, { label, Comp }]))

async function main() {
  const bridgeOnly = process.argv.includes('--bridge-only')
  if (process.argv.includes('--popup-only')) {
    const popup = await render(function AttentionPopupPreview() {
      return ReactStub.createElement(D.DingTalkAttentionDialog, {
        notice: { ids: ['group-1', 'dm-1'], messages: [
          { id: 'group-1', kind: 'group', groupAll: true, sender: '示例群成员', atText: '2026/12/3 11:20', text: '@所有人 请查看本周评审材料。', quoted: '徐磊：文档下周评审', images: [], suggestion: { text: '收到，我会提前看完并整理问题。', confidence: 0.97 },
            autoReplyDecision: { code: 'group-all-manual-only' } },
          { id: 'dm-1', kind: 'dm', sender: '示例同事', atText: '2026/12/3 11:21', text: '部署已经完成，麻烦验证一下。', quoted: '', images: [], suggestion: { text: '收到，我现在检查。', confidence: 0.99 }, reply: { ok: true, auto: true, text: '收到，我现在检查。' }, autoReplyDecision: null },
        ] }, onOpenInbox: () => {}, onDismiss: () => {},
      })
    }, {})
    write('dingtalk-attention-popup', shell({
      title: '消息中心', sub: '弹窗预览 · 合成示例数据', navLabel: '消息中心', PAGES: D.PAGES, Icons: D.Icons, h: ReactStub.createElement,
      body: ReactStub.createElement('div', { className: 'wh-content' }, popup),
    }))
    return
  }
  if (process.argv.includes('--calendar-only')) {
    const dayData = MOCK['/api/workhub/calendar/day?']
    if (dayData) {
      dayData.events = dayData.events.filter(event => event.sourceType !== 'attendance')
      dayData.metrics = { ...dayData.metrics, byType: { ...dayData.metrics.byType, attendance: 0 }, checkIn: null, checkOut: null }
      if (dayData.summary?.metrics) dayData.summary.metrics = { ...dayData.summary.metrics, checkIn: null, checkOut: null }
    }
    const calendarPage = D.PAGES.find(([id]) => id === 'calendar')?.[2]
    const calendar = await render(calendarPage, {})
    write('calendar-attendance-preview', shell({
      title: '工作日历', sub: '打卡时段只显示 DWS 同步到的记录；无数据不代表未打卡', navLabel: '工作日历', PAGES: D.PAGES, Icons: D.Icons, h: ReactStub.createElement,
      body: ReactStub.createElement('div', { className: 'wh-content' }, calendar),
    }))
    return
  }
  if (!bridgeOnly) {
    // project detail
    const detail = await render(D.ProjectDetail, { projectId: 'p1', onClose: () => {} })
    const detailHtml = toHtml(detail)
    if (!detailHtml.includes('当天洞察') || !detailHtml.includes('1. 当日进展') || !detailHtml.includes('2. 风险与待确认') || !detailHtml.includes('3. 下一步')) {
      throw new Error('项目分析预览缺少当天洞察按钮或分层编号内容')
    }
    write('project-detail', shell({
      title: '项目分析', sub: '示例项目 A · 近 30 天分析', navLabel: '项目分析', PAGES: D.PAGES, Icons: D.Icons, h: ReactStub.createElement,
      body: ReactStub.createElement('div', { className: 'wh-content' }, detail),
    }))

    // chat detail
    const chatSummary = await render(D.ChatSummarySection, { chatId: 'cid_demo_1' })
    write('chat-detail', shell({
      title: '聊天洞察', sub: '示例技术群 · 会话小结', navLabel: '聊天洞察', PAGES: D.PAGES, Icons: D.Icons, h: ReactStub.createElement,
      body: ReactStub.createElement('div', { className: 'wh-content' }, chatSummary),
    }))
  }

  const bridgePreviewState = {
    enabled: true, build: 'workhub-0.2.0-dingtalk-bridge', started: true, tool: { ok: true, version: '1.0.0' },
    selfName: '示例用户', currentProfile: '示例组织', profiles: [{ profile: 'demo' }],
    listeners: [{ profile: 'demo', status: 'online' }], pendingCount: 1, autoReply: true, allowUnverifiedAutoReply: true, listenGroupAll: true, autoAckCompletion: true,
    model: { provider: 'github-copilot', model: 'gpt-6-luna', source: 'workhub-fixed' }, knowledgeWholeLibrary: true, knowledgeQaSynthesis: true,
    minConfidence: .95, archiveCount: 3, archiveRetentionDays: 7, rejectedSources: [],
    sources: [{ key: 'dm:sample', sender: '张同事', count: 1, lastAt: Date.parse('2026-11-04T09:00:00Z') }],
    messages: [{ id: 'm-demo', kind: 'dm', sender: '张同事', conversationTitle: '项目联调', sourceKey: 'dm:sample',
      text: '接口联调时间能否改到今天下午？我会把验证步骤补到项目文档。', at: Date.parse('2026-11-04T09:00:00Z'),
      status: 'needs-human', needsHuman: true, dismissed: false, popupAvailable: true, popupEnabled: true,
      sourceRejectAvailable: true, senderAutoReplyAvailable: true, senderAutoReplyBlocked: false, conversationFollowAvailable: true,
      suggestion: { text: '可以，今天下午我会先核对接口验证步骤，再同步具体时间。', confidence: .91, knowledgeStatus: 'grounded',
        citations: [{ title: '项目操作手册', section: '3.2 联调流程', snippet: '联调前需要确认接口版本和验证时间。' }] },
      images: [], reply: null, quoted: '', error: '',
    }],
  }
  const bridgeInbox = await render(function BridgeInboxPreview() {
    return ReactStub.createElement(D.DingTalkBridgePage, { initialState: bridgePreviewState, initialSection: 'inbox' })
  }, {})
  write('dingtalk-message-center', shell({
    title: '钉钉消息中心 · 收件箱', sub: '连接正常 · 示例用户 · 仅合成数据', navLabel: '消息中心', PAGES: D.PAGES, Icons: D.Icons, h: ReactStub.createElement,
    body: ReactStub.createElement('div', { className: 'wh-content' }, bridgeInbox),
  }))
  const bridgeArchive = await render(function BridgeArchivePreview() {
    return ReactStub.createElement(D.DingTalkBridgePage, { initialState: bridgePreviewState, initialSection: 'archive' })
  }, {})
  write('dingtalk-archive-preview', shell({
    title: '钉钉消息中心 · 本地归档', sub: '连接正常 · 示例用户 · 仅合成数据', navLabel: '消息中心', PAGES: D.PAGES, Icons: D.Icons, h: ReactStub.createElement,
    body: ReactStub.createElement('div', { className: 'wh-content' }, bridgeArchive),
  }))
  const bridgeNotes = await render(function BridgeNotesPreview() {
    return ReactStub.createElement(D.DingTalkBridgePage, { initialState: bridgePreviewState, initialSection: 'notes' })
  }, {})
  write('dingtalk-notes-preview', shell({
    title: '钉钉消息中心 · 会话整理', sub: '连接正常 · 示例用户 · 仅合成数据', navLabel: '消息中心', PAGES: D.PAGES, Icons: D.Icons, h: ReactStub.createElement,
    body: ReactStub.createElement('div', { className: 'wh-content' }, bridgeNotes),
  }))
  const connectionPage = await render(function BridgeConnectionPreview() {
    return ReactStub.createElement(D.DingTalkConnectionPage, { initialState: bridgePreviewState, onBack: () => {} })
  }, {})
  write('dingtalk-connection-preview', shell({
    title: '钉钉连接与诊断', sub: '示例配置 · 仅合成数据', navLabel: '钉钉连接', PAGES: D.PAGES, Icons: D.Icons, h: ReactStub.createElement,
    body: ReactStub.createElement('div', { className: 'wh-content' }, connectionPage),
  }))
}

await main()

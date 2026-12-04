const WORK_CATEGORIES = [
  { title: '设备、故障与 ROM', pattern: /设备|BUG|故障|唤醒|相机|摄像头|camera|ROM|扫描|welcome/i },
  { title: '系统日志与问题定位', pattern: /日志|log|debug|broadcast|syslog|kernel|排障/i },
  { title: '产品功能与系统对接', pattern: /对接|集成|API|TTS|投播|听记|网络检测|数据采集|悬浮球|绑定|解绑|技能市场/i },
  { title: '资产、运营与合规', pattern: /资产|盘点|借用|归还|考试|宣导|承诺书/i },
]

const TYPE_LABELS = {
  todo: '待办', report: '日志/报告', minutes: '会议纪要', calendar_event: '日程', attendance: '考勤',
}

function clean(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').trim()
}

/** Deterministic work themes from titles; deliberately never implies completion. */
export function summarizeWorkItems(rows) {
  const todos = rows.filter((row) => row.source_type === 'todo')
  const categoryRows = WORK_CATEGORIES.map((category) => ({ title: category.title, titles: new Map() }))
  const otherTodos = new Map()
  const addTitle = (map, title) => map.set(title, (map.get(title) ?? 0) + 1)
  for (const row of todos) {
    const title = clean(row.title)
    if (!title) continue
    const category = WORK_CATEGORIES.find((candidate) => candidate.pattern.test(title))
    const group = categoryRows.find((entry) => entry.title === category?.title)
    addTitle(group?.titles ?? otherTodos, title)
  }
  const activeCategories = categoryRows.filter((group) => group.titles.size)
  if (otherTodos.size) activeCategories.push({ title: '其他待办', titles: otherTodos })

  const lines = []
  if (activeCategories.length) {
    lines.push('以下按工作项标题关键词归类；相同标题合并并标出数量，仅表示本期记录，不代表已完成：')
    for (const group of activeCategories) {
      const total = [...group.titles.values()].reduce((sum, count) => sum + count, 0)
      lines.push(`【${group.title}】${total} 条记录，${group.titles.size} 种标题`)
      for (const [title, count] of group.titles) lines.push(`- ${title}${count > 1 ? ` ×${count}` : ''}`)
    }
  }
  for (const type of ['minutes', 'calendar_event', 'report', 'attendance']) {
    const items = rows.filter((row) => row.source_type === type)
    if (!items.length) continue
    lines.push(`【${TYPE_LABELS[type]}】${items.length} 项`)
    for (const row of items) {
      const title = clean(row.title) || '（无标题）'
      const content = clean(row.content)
      lines.push(`- ${row.local_date ?? ''} ${title}${content && content !== title ? `：${content}` : ''}`.trim())
    }
  }
  return lines.join('\n')
}

/** Include every locally collected group/private message, preserving full text and conversation context. */
export function formatChatMessages(rows) {
  const conversations = new Map()
  for (const row of rows) {
    if (row.source_type !== 'chat_message') continue
    const type = row.chat_type === 'group' ? '群聊' : row.chat_type === 'direct' ? '私聊' : '会话（类型未确认）'
    const name = clean(row.chat_name) || '未命名会话'
    const key = `${type}\u0000${row.chat_id ?? name}`
    if (!conversations.has(key)) conversations.set(key, { type, name, rows: [] })
    conversations.get(key).rows.push(row)
  }
  if (!conversations.size) return '本期没有已采集的群聊或私聊消息。'

  const sections = []
  for (const conversation of conversations.values()) {
    conversation.rows.sort((a, b) => String(a.occurred_at ?? '').localeCompare(String(b.occurred_at ?? '')))
    sections.push(`【${conversation.type}：${conversation.name}】（${conversation.rows.length} 条）`)
    for (const row of conversation.rows) {
      const content = clean(row.content) || clean(row.title) || '（无文本内容）'
      const sender = clean(row.actor) || '发送人未记录'
      sections.push(`- ${row.local_date ?? ''} ${sender}：${content}`.trim())
    }
  }
  return sections.join('\n')
}

/** Describe collection completeness without treating an uncollected conversation as empty. */
export function formatChatCoverage({
  collection, messages = [], registryCandidates = 0, uncollectedCandidates = 0,
  registryCounts = {}, collectedCounts = {}, uncollectedCounts = {},
} = {}) {
  const chatIds = new Set(messages.map((row) => row.chat_id).filter(Boolean))
  const parts = [`本期报告读取到 ${messages.length} 条本地聊天消息，覆盖 ${chatIds.size} 个会话。`]
  if (collection) {
    parts.push(`本次尝试采集 ${collection.candidateConversations} 个近期活跃会话：完整 ${collection.completedConversations} 个，部分 ${collection.partialConversations} 个，失败 ${collection.failedConversations} 个，采集中 ${collection.busyConversations} 个。`)
  }
  if (registryCandidates > 0) {
    const byType = (counts) => `群聊 ${counts.group ?? 0}、私聊 ${counts.direct ?? 0}、类型未确认 ${counts.other ?? 0}`
    parts.push(`会话目录候选 ${registryCandidates} 个（${byType(registryCounts)}）；报告覆盖 ${byType(collectedCounts)}。`)
    if (uncollectedCandidates > 0) parts.push(`尚无本地消息记录的活跃会话 ${uncollectedCandidates} 个（${byType(uncollectedCounts)}）。`)
  }
  parts.push('内容范围：列出标准消息分页返回的文本正文；媒体附件未下载，线程回复未单独补查。')
  if (collection?.registrySyncStatus && collection.registrySyncStatus !== 'ok') parts.push(`会话目录刷新状态：${collection.registrySyncStatus}；报告使用现有本地目录继续生成。`)
  if (collection?.fatalError) parts.push(`批量采集错误：${collection.fatalError}`)
  if (collection?.failedConversations || collection?.partialConversations || collection?.busyConversations || uncollectedCandidates > 0 || collection?.fatalError || (collection?.registrySyncStatus && collection.registrySyncStatus !== 'ok')) {
    parts.push('因此不能把当前草稿称为全量；失败、部分读取或尚未采集的会话未被当作“没有消息”。')
  } else {
    parts.push('已采集会话的消息正文按会话完整列入下方；本报告不把未采集历史推断为无内容。')
  }
  return parts.join('\n')
}

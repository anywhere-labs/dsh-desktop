/**
 * WorkHub storage — node:sqlite (built into the DSH Host Node runtime,
 * verified by M0 probe). Driver is experimental, so all SQL lives behind
 * this module to allow swapping to better-sqlite3 later.
 */
import { DatabaseSync } from 'node:sqlite'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const WORK_SOURCE_TYPES = ['todo', 'report', 'minutes', 'chat_message', 'attendance', 'calendar_event']
const ANALYSIS_SOURCE_TYPES = [...WORK_SOURCE_TYPES, 'fatedocs_document']
const SOURCE_TYPE_SQL = WORK_SOURCE_TYPES.map((type) => `'${type}'`).join(',')
const MIGRATIONS = [
  {
    version: 1,
    sql: `
CREATE TABLE IF NOT EXISTS sync_state (
  source TEXT PRIMARY KEY,
  cursor TEXT,
  last_sync_at TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  total_synced INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS work_items (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  title TEXT,
  content TEXT,
  actor TEXT,
  occurred_at TEXT NOT NULL,
  chat_id TEXT,
  raw_json TEXT,
  fetched_at TEXT NOT NULL,
  UNIQUE(source_type, source_id)
);
CREATE INDEX IF NOT EXISTS idx_items_occurred ON work_items(occurred_at);
CREATE INDEX IF NOT EXISTS idx_items_source ON work_items(source_type);
CREATE INDEX IF NOT EXISTS idx_items_chat ON work_items(chat_id);
CREATE TABLE IF NOT EXISTS chats (
  conversation_id TEXT PRIMARY KEY,
  name TEXT,
  type TEXT,
  latest_message_time TEXT,
  last_collected_at TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  aliases TEXT,
  origin TEXT NOT NULL DEFAULT 'user',
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS entity_links (
  entity_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 1.0,
  reason TEXT,
  PRIMARY KEY(entity_id, item_id)
);
CREATE TABLE IF NOT EXISTS analyses (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  payload TEXT NOT NULL,
  sources TEXT NOT NULL,
  model TEXT,
  generated_at TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    sql: `
CREATE TABLE IF NOT EXISTS daily_summaries (
  id TEXT PRIMARY KEY,
  summary_date TEXT NOT NULL UNIQUE,
  overview TEXT,
  achievements TEXT,
  decisions TEXT,
  blockers TEXT,
  next_actions TEXT,
  metrics TEXT,
  source_references TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  generated_at TEXT,
  updated_at TEXT
);
`,
  },
  {
    version: 3,
    sql: `
ALTER TABLE work_items ADD COLUMN local_date TEXT;
CREATE INDEX IF NOT EXISTS idx_items_local_date ON work_items(local_date);
`,
  },
  {
    version: 4,
    sql: `
ALTER TABLE work_items ADD COLUMN local_hour INTEGER;
`,
  },
  {
    version: 5,
    sql: `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT
);
`,
  },
  {
    version: 6,
    sql: `
CREATE TABLE IF NOT EXISTS action_logs (
  id TEXT PRIMARY KEY,
  operator TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  params TEXT,
  status TEXT NOT NULL,
  result TEXT,
  created_at TEXT NOT NULL
);
`,
  },
  {
    // AI 对话（面板内聊天）：会话与消息持久化，模型仍由 DSH llm 服务提供
    version: 7,
    sql: `
CREATE TABLE IF NOT EXISTS ai_chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_chat_msgs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  model TEXT,
  aborted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_chat_msgs_chat ON ai_chat_msgs (chat_id, id);
`,
  },
]

export class WorkHubDB {
  constructor(filePath) {
    const dir = process.env.DSH_PROFILE_DIR
      ? path.join(process.env.DSH_PROFILE_DIR, 'workhub')
      : path.join(os.homedir(), '.dsh', 'workhub')
    fs.mkdirSync(dir, { recursive: true })
    this.filePath = filePath ?? path.join(dir, 'data.db')
    this.db = new DatabaseSync(this.filePath)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.migrate()
  }

  migrate() {
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT)',
    )
    const applied = new Set(
      (this.db.prepare('SELECT version FROM schema_migrations').all() || []).map((r) => r.version),
    )
    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue
      this.db.exec('BEGIN')
      try {
        this.db.exec(m.sql)
        this.db
          .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
          .run(m.version, new Date().toISOString())
        this.db.exec('COMMIT')
      } catch (e) {
        this.db.exec('ROLLBACK')
        throw e
      }
    }
    this.backfillLocalDates()
  }

  /** local_date = enterprise-TZ calendar day of occurred_at (host timezone). */
  backfillLocalDates() {
    const rows =
      this.db
        .prepare("SELECT id, occurred_at FROM work_items WHERE local_date IS NULL OR local_date = '' OR local_hour IS NULL")
        .all() || []
    if (!rows.length) return
    const stmt = this.db.prepare('UPDATE work_items SET local_date = ?, local_hour = ? WHERE id = ?')
    this.db.exec('BEGIN')
    try {
      for (const r of rows) {
        const d = new Date(r.occurred_at)
        if (Number.isNaN(d.getTime())) {
          stmt.run(String(r.occurred_at).slice(0, 10), 12, r.id)
          continue
        }
        const local = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
        stmt.run(local, d.getHours(), r.id)
      }
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  /* ------------------------------ work_items ------------------------------ */

  /** Mark daily summaries stale when their underlying events change (v3 §7.2). */
  markSummariesStale(dates) {
    if (!dates.length) return
    const stmt = this.db.prepare("UPDATE daily_summaries SET status = 'stale', updated_at = ? WHERE summary_date = ? AND status != 'stale'")
    for (const d of dates) stmt.run(new Date().toISOString(), d)
  }

  upsertWorkItems(rows) {
    if (!rows.length) return 0
    // Positional parameters only: the Host's node:sqlite build showed
    // stricter named-parameter behavior than the system Node.
    const stmt = this.db.prepare(`
      INSERT INTO work_items (id, source_type, source_id, title, content, actor, occurred_at, chat_id, raw_json, fetched_at, local_date, local_hour)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_type, source_id) DO UPDATE SET
        title = excluded.title,
        content = excluded.content,
        actor = excluded.actor,
        occurred_at = excluded.occurred_at,
        chat_id = excluded.chat_id,
        raw_json = excluded.raw_json,
        fetched_at = excluded.fetched_at,
        local_date = excluded.local_date,
        local_hour = excluded.local_hour
    `)
    let n = 0
    this.db.exec('BEGIN')
    try {
      for (const r of rows) {
        const x = normalizeRow(r)
        stmt.run(
          x.id, x.source_type, x.source_id, x.title, x.content, x.actor,
          x.occurred_at, x.chat_id, x.raw_json, x.fetched_at, x.local_date, x.local_hour,
        )
        n++
      }
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    this.markSummariesStale([...new Set(rows.map((r) => r.local_date ?? normalizeRow(r).local_date).filter(Boolean))])
    return n
  }

  listWorkItems({ sourceType, chatId, limit = 50, offset = 0, withRaw = false, actors } = {}) {
    if (sourceType && !WORK_SOURCE_TYPES.includes(sourceType)) return []
    const where = [`source_type IN (${SOURCE_TYPE_SQL})`]
    const params = []
    if (sourceType) {
      where.push('source_type = ?')
      params.push(sourceType)
    }
    if (chatId) {
      where.push('chat_id = ?')
      params.push(chatId)
    }
    if (Array.isArray(actors) && actors.length) {
      where.push(`actor IN (${actors.map(() => '?').join(',')})`)
      params.push(...actors.map(String))
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    params.push(Math.min(200, Math.max(1, limit)), Math.max(0, offset))
    // withRaw：minutes 采集器需要 raw_json 判断详情是否已拉取（此前恒缺列导致每次全量重拉）
    const cols = withRaw
      ? 'id, source_type, source_id, title, content, actor, occurred_at, chat_id, fetched_at, raw_json'
      : 'id, source_type, source_id, title, content, actor, occurred_at, chat_id, fetched_at'
    return this.db
      .prepare(
        `SELECT ${cols}
         FROM work_items ${clause}
         ORDER BY occurred_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...params)
  }

  countItems() {
    const rows = this.db
      .prepare(`SELECT source_type, COUNT(*) AS n FROM work_items WHERE source_type IN (${SOURCE_TYPE_SQL}) GROUP BY source_type`)
      .all()
    return Object.fromEntries((rows || []).map((r) => [r.source_type, r.n]))
  }

  activityByDay(days = 14) {
    const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
    return (
      this.db
        .prepare(
          `SELECT local_date AS day, source_type, COUNT(*) AS n
           FROM work_items WHERE local_date >= ? AND source_type IN (${SOURCE_TYPE_SQL})
           GROUP BY day, source_type ORDER BY day`,
        )
        .all(since) || []
    )
  }

  /* --------------------------------- chats -------------------------------- */

  upsertChats(rows) {
    if (!rows.length) return 0
    const stmt = this.db.prepare(`
      INSERT INTO chats (conversation_id, name, type, latest_message_time, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        name = excluded.name,
        type = excluded.type,
        latest_message_time = excluded.latest_message_time,
        updated_at = excluded.updated_at
    `)
    let n = 0
    this.db.exec('BEGIN')
    try {
      for (const r of rows) {
        stmt.run(
          r.conversation_id,
          r.name ?? null,
          r.type ?? null,
          r.latest_message_time ?? null,
          new Date().toISOString(),
        )
        n++
      }
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    return n
  }

  /** conversationId → collected chat_message count. */
  chatMessageCounts() {
    const rows = this.db
      .prepare("SELECT chat_id, COUNT(*) AS n FROM work_items WHERE source_type = 'chat_message' AND chat_id IS NOT NULL GROUP BY chat_id")
      .all() || []
    return Object.fromEntries(rows.map((r) => [r.chat_id, r.n]))
  }

  listChats(limit = 100) {
    return (
      this.db
        .prepare(
          `SELECT * FROM chats
           ORDER BY COALESCE(latest_message_time, '') DESC LIMIT ?`,
        )
        .all(Math.min(500, Math.max(1, limit))) || []
    )
  }

  markChatCollected(conversationId) {
    this.db
      .prepare('UPDATE chats SET last_collected_at = ? WHERE conversation_id = ?')
      .run(new Date().toISOString(), conversationId)
  }

  /* ------------------------------ sync_state ------------------------------ */

  getSyncState(source) {
    return this.db.prepare('SELECT * FROM sync_state WHERE source = ?').get(source)
  }

  listSyncState() {
    return this.db.prepare('SELECT * FROM sync_state ORDER BY source').all() || []
  }

  setSyncState(source, { status, cursor, totalSynced, error } = {}) {
    const now = new Date().toISOString()
    const prev = this.getSyncState(source)
    const total = totalSynced ?? (prev ? prev.total_synced || 0 : 0)
    const st = status ?? 'idle'
    const err = error ?? null
    const cur = cursor ?? null
    this.db
      .prepare(
        `INSERT INTO sync_state (source, cursor, last_sync_at, status, total_synced, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source) DO UPDATE SET
           cursor = COALESCE(?, cursor),
           last_sync_at = ?,
           status = ?,
           total_synced = COALESCE(?, total_synced),
           last_error = ?,
           updated_at = ?`,
      )
      .run(
        source, cur, now, st, total, err, now,
        cur, now, st, total, err, now,
      )
  }

  /* ------------------------------ projects ------------------------------- */

  createProject({ name, aliases = [], keywords = [], chatIds = [] }) {
    const id = `project:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    this.db
      .prepare('INSERT INTO entities (id, type, name, aliases, origin, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, 'project', name, JSON.stringify({ aliases, keywords, chatIds }), 'user', new Date().toISOString())
    return this.getProject(id)
  }

  updateProject(id, { name, aliases, keywords, chatIds }) {
    const prev = this.getProject(id)
    if (!prev) throw new Error('project not found')
    const merged = {
      ...prev.rules,
      ...(aliases !== undefined ? { aliases } : {}),
      ...(keywords !== undefined ? { keywords } : {}),
      ...(chatIds !== undefined ? { chatIds } : {}),
    }
    this.db
      .prepare('UPDATE entities SET name = ?, aliases = ? WHERE id = ?')
      .run(name ?? prev.name, JSON.stringify(merged), id)
    return this.getProject(id)
  }

  deleteProject(id) {
    this.db.exec('BEGIN')
    try {
      this.db.prepare('DELETE FROM entity_links WHERE entity_id = ?').run(id)
      this.db.prepare('DELETE FROM entities WHERE id = ?').run(id)
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  getProject(id) {
    const row = this.db.prepare("SELECT * FROM entities WHERE id = ? AND type = 'project' AND origin = 'user'").get(id)
    return row ? decodeProject(row) : null
  }

  listProjects() {
    const rows = this.db.prepare("SELECT * FROM entities WHERE type = 'project' AND origin = 'user' ORDER BY name").all() || []
    return rows.map(decodeProject)
  }

  /**
   * Rule-based ProjectResolver (v2 §5.1 layer 2): chat binding + keyword/alias
   * matching. Rebuilds rule links (confidence 1.0); future AI links
   * (confidence < 1) are preserved.
   */
  resolveProjectLinks({ incremental = false } = {}) {
    // incremental=true（定时同步路径）：以 rowid 游标只扫描上次归集后新增的行，
    // 不重建既有链接；游标缺失或超过 24h 自动退回全量（兜住「内容改后命中关键词」的漂移）。
    // 项目增删改与手动归集仍走全量（incremental 缺省）。
    const cursorAt = Number(this.getSetting('projects.linkCursorAt') ?? 0)
    const useIncremental = incremental && cursorAt > 0 && Date.now() - cursorAt < 24 * 3600_000
    const projects = this.listProjects()
    let linkRows = 0
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO entity_links (entity_id, item_id, confidence, reason) VALUES (?, ?, 1.0, ?)',
    )
    this.db.exec('BEGIN')
    try {
      let cursor = 0
      if (useIncremental) {
        cursor = Number(this.getSetting('projects.linkCursor') ?? 0)
      } else {
        // rebuild rule-based links while preserving other manually maintained links.
        this.db.prepare("DELETE FROM entity_links WHERE reason = 'chat-binding' OR reason LIKE 'keyword:%'").run()
      }
      const bindChat = this.db.prepare(
        `SELECT id FROM work_items WHERE chat_id = ? AND source_type IN (${SOURCE_TYPE_SQL}) ${cursor ? 'AND rowid > ?' : ''}`,
      )
      const matchTerm = this.db.prepare(
        `SELECT id FROM work_items WHERE source_type IN (${SOURCE_TYPE_SQL}) AND source_type != 'chat_message' AND (title LIKE ? OR content LIKE ? OR actor LIKE ?) ${cursor ? 'AND rowid > ?' : ''}`,
      )
      for (const p of projects) {
        const { keywords, chatIds, aliases } = p.rules
        for (const cid of chatIds ?? []) {
          const rows = cursor ? bindChat.all(cid, cursor) : bindChat.all(cid)
          for (const r of rows || []) {
            insert.run(p.id, r.id, `chat-binding`)
            linkRows++
          }
        }
        const terms = [...new Set([...(keywords ?? []), ...(aliases ?? []), p.name])].filter(Boolean)
        for (const term of terms) {
          const like = `%${term.replace(/[%_]/g, ' ')}%`
          const rows = cursor ? matchTerm.all(like, like, like, cursor) : matchTerm.all(like, like, like)
          for (const r of rows || []) {
            insert.run(p.id, r.id, `keyword:${term}`)
            linkRows++
          }
        }
      }
      const maxRowid = (this.db.prepare('SELECT MAX(rowid) AS m FROM work_items').get() || {}).m ?? 0
      this.setSetting('projects.linkCursor', String(maxRowid))
      this.setSetting('projects.linkCursorAt', String(Date.now()))
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM work_items WHERE source_type IN (${SOURCE_TYPE_SQL})`).get() || {}).n ?? 0
    const linkedItems = new Set(
      (this.db.prepare(`SELECT DISTINCT l.item_id FROM entity_links l JOIN work_items w ON w.id = l.item_id WHERE w.source_type IN (${SOURCE_TYPE_SQL})`).all() || []).map((r) => r.item_id),
    ).size
    return { projects: projects.length, linkRows, totalItems: total, linkedItems, unlinkedItems: total - linkedItems, incremental: useIncremental }
  }

  /** Link a manually managed project to a locally collected work item. */
  linkItemToProject(entityId, itemId, reason) {
    this.db
      .prepare('INSERT OR IGNORE INTO entity_links (entity_id, item_id, confidence, reason) VALUES (?, ?, 1.0, ?)')
      .run(entityId, itemId, reason)
  }

  /** Deterministic project fact stats over a date range (v3 §7.3). */
  projectFactStats(projectId, startDate, endDate) {
    const rows =
      this.db
        .prepare(
          `SELECT w.source_type, w.content, w.raw_json FROM entity_links l
           JOIN work_items w ON w.id = l.item_id
           WHERE l.entity_id = ? AND w.local_date >= ? AND w.local_date <= ?
             AND w.source_type IN (${SOURCE_TYPE_SQL})`,
        )
        .all(projectId, startDate, endDate) || []
    const stats = { byType: {}, total: 0 }
    for (const r of rows) {
      if (!WORK_SOURCE_TYPES.includes(r.source_type)) continue
      stats.byType[r.source_type] = (stats.byType[r.source_type] ?? 0) + 1
      stats.total++
    }
    return stats
  }

  /* ----------------------------- action logs ------------------------------ */

  logAction({ operator, action, target, params, status, result }) {
    const id = `act:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    this.db
      .prepare('INSERT INTO action_logs (id, operator, action, target, params, status, result, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, operator, action, target ?? null, params ? JSON.stringify(params) : null, status ?? 'ok', result ? JSON.stringify(result) : null, new Date().toISOString())
    return id
  }

  listActions(limit = 50) {
    return this.db.prepare('SELECT * FROM action_logs ORDER BY created_at DESC LIMIT ?').all(Math.min(200, limit)) || []
  }

  /* ------------------------------ analytics ------------------------------ */

  projectActivity(days = 7) {
    const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
    return (
      this.db
        .prepare(
          `SELECT e.id, e.name, w.source_type, COUNT(*) AS n
           FROM entity_links l
           JOIN entities e ON e.id = l.entity_id
           JOIN work_items w ON w.id = l.item_id
           WHERE e.origin = 'user' AND substr(w.occurred_at, 1, 10) >= ? AND w.source_type IN (${SOURCE_TYPE_SQL})
           GROUP BY e.id, e.name, w.source_type
           ORDER BY e.name`,
        )
        .all(since) || []
    )
  }

  projectActivityRange(startDate, endDate, actors) {
    const ph = Array.isArray(actors) && actors.length ? ` AND w.actor IN (${actors.map(() => '?').join(',')})` : ''
    return (
      this.db
        .prepare(
          `SELECT e.id, e.name, w.source_type, COUNT(*) AS n
           FROM entity_links l
           JOIN entities e ON e.id = l.entity_id
           JOIN work_items w ON w.id = l.item_id
           WHERE e.origin = 'user' AND w.local_date >= ? AND w.local_date <= ? AND w.source_type IN (${SOURCE_TYPE_SQL})${ph}
           GROUP BY e.id, e.name, w.source_type
           ORDER BY e.name`,
        )
        .all(...[startDate, endDate, ...(Array.isArray(actors) ? actors.map(String) : [])]) || []
    )
  }

  /** Group activity rows (day, source_type, n) within a range for bucketing. */
  activityRange(startDate, endDate, actors) {
    const mine = this.mineActivityClause(actors)
    const where = mine
      ? `WHERE local_date >= ? AND local_date <= ? AND source_type IN (${SOURCE_TYPE_SQL}) AND ${mine.sql}`
      : `WHERE local_date >= ? AND local_date <= ? AND source_type IN (${SOURCE_TYPE_SQL})`
    const params = mine ? [startDate, endDate, ...mine.params] : [startDate, endDate]
    return this.db.prepare(
      `SELECT local_date AS day, source_type, COUNT(*) AS n FROM work_items ${where} GROUP BY day, source_type ORDER BY day`,
    ).all(...params) || []
  }

  periodCounts(daysAgoFrom, daysAgoTo) {
    const rows = this.db.prepare(
      `SELECT source_type, COUNT(*) AS n FROM work_items
       WHERE local_date <= ? AND local_date > ? AND source_type IN (${SOURCE_TYPE_SQL}) GROUP BY source_type`,
    ).all(dayIso(daysAgoFrom), dayIso(daysAgoTo)) || []
    return Object.fromEntries(rows.map((r) => [r.source_type, r.n]))
  }

  /* ------------------------------ analyses ------------------------------- */

  saveAnalysis({ kind, scope, payload, sources, model }) {
    const id = `an:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    this.db
      .prepare('INSERT INTO analyses (id, kind, scope, payload, sources, model, generated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        id, kind,
        JSON.stringify(scope ?? {}),
        JSON.stringify(payload ?? {}),
        JSON.stringify(sources ?? []),
        model ?? null,
        new Date().toISOString(),
      )
    return this.getAnalysis(id)
  }

  /** Replace the current day's project insight instead of accumulating duplicate snapshots. */
  saveProjectDailyInsight({ projectId, date, payload, sources, model }) {
    const existing = this.db.prepare(
      `SELECT id FROM analyses
       WHERE kind = 'project_summary'
         AND json_extract(scope, '$.projectId') = ?
         AND json_extract(scope, '$.date') = ?
       ORDER BY generated_at DESC LIMIT 1`,
    ).get(String(projectId), String(date))
    if (!existing) {
      return this.saveAnalysis({
        kind: 'project_summary',
        scope: { projectId: String(projectId), date: String(date), days: 1 },
        payload, sources, model,
      })
    }
    this.db.prepare(
      `UPDATE analyses SET scope = ?, payload = ?, sources = ?, model = ?, generated_at = ? WHERE id = ?`,
    ).run(
      JSON.stringify({ projectId: String(projectId), date: String(date), days: 1 }),
      JSON.stringify(payload ?? {}), JSON.stringify(sources ?? []), model ?? null,
      new Date().toISOString(), existing.id,
    )
    return this.getAnalysis(existing.id)
  }

  getAnalysis(id) {
    const row = this.db.prepare('SELECT * FROM analyses WHERE id = ?').get(id)
    return row ? decodeAnalysis(row) : null
  }

  listAnalyses({ kind, projectId, limit = 50 } = {}) {
    // 过滤条件下推 SQL：此前先 LIMIT 再 JS 过滤，最新 N 条若全是其他 kind 会漏结果
    // （曾导致 Watchdog 24h 去重失效，重复生成同标题洞见）
    const where = []
    const params = []
    if (kind) { where.push('kind = ?'); params.push(kind) }
    if (projectId) { where.push("json_extract(scope, '$.projectId') = ?"); params.push(projectId) }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
    params.push(Math.min(200, Math.max(1, limit)))
    const rows = this.db
      .prepare(`SELECT * FROM analyses ${clause} ORDER BY generated_at DESC LIMIT ?`)
      .all(...params) || []
    return rows.map(decodeAnalysis).filter(Boolean)
  }

  deleteAnalysis(id) {
    return this.db.prepare('DELETE FROM analyses WHERE id = ?').run(id).changes
  }

  deleteProjectAnalyses(projectId) {
    return this.db.prepare("DELETE FROM analyses WHERE json_extract(scope, '$.projectId') = ?").run(String(projectId)).changes
  }

  /* ------------------------------- ai_chats ------------------------------- */

  listAiChats(limit = 50) {
    return (
      this.db
        .prepare(
          `SELECT c.id, c.title, c.created_at, c.updated_at,
                  (SELECT COUNT(*) FROM ai_chat_msgs m WHERE m.chat_id = c.id) AS msgs
           FROM ai_chats c ORDER BY c.updated_at DESC LIMIT ?`,
        )
        .all(Math.min(200, Math.max(1, limit))) || []
    )
  }

  getAiChat(id) {
    const chat = this.db.prepare('SELECT * FROM ai_chats WHERE id = ?').get(id)
    if (!chat) return null
    const messages =
      this.db
        .prepare('SELECT id, role, content, model, aborted, created_at FROM ai_chat_msgs WHERE chat_id = ? ORDER BY id ASC LIMIT 400')
        .all(id) || []
    return { chat, messages }
  }

  createAiChat() {
    const now = new Date().toISOString()
    const r = this.db.prepare('INSERT INTO ai_chats (title, created_at, updated_at) VALUES (?, ?, ?)').run('', now, now)
    return Number(r.lastInsertRowid)
  }

  /** 追加一条消息并触碰会话；首条用户消息自动成为标题。 */
  saveAiChatMessage({ chatId, role, content, model = null, aborted = false }) {
    const now = new Date().toISOString()
    const r = this.db
      .prepare('INSERT INTO ai_chat_msgs (chat_id, role, content, model, aborted, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(chatId, role, String(content ?? ''), model, aborted ? 1 : 0, now)
    const title = role === 'user' ? String(content ?? '').replace(/\s+/g, ' ').trim().slice(0, 24) : null
    this.db
      .prepare("UPDATE ai_chats SET updated_at = ?, title = CASE WHEN title = '' AND ? IS NOT NULL THEN ? ELSE title END WHERE id = ?")
      .run(now, title, title, chatId)
    return Number(r.lastInsertRowid)
  }

  deleteAiChat(id) {
    this.db.exec('BEGIN')
    try {
      this.db.prepare('DELETE FROM ai_chat_msgs WHERE chat_id = ?').run(id)
      this.db.prepare('DELETE FROM ai_chats WHERE id = ?').run(id)
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  /** Assemble an LLM analysis input for one project: linked items + sources. */
  projectAnalysisInput(projectId, days = 14) {
    const project = this.getProject(projectId)
    if (!project) throw new Error('project not found')
    const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
    const rows =
      this.db
        .prepare(
          `SELECT w.* FROM entity_links l JOIN work_items w ON w.id = l.item_id
           WHERE l.entity_id = ? AND substr(w.occurred_at, 1, 10) >= ? AND w.source_type IN (${SOURCE_TYPE_SQL})
           ORDER BY w.occurred_at DESC LIMIT 200`,
        )
        .all(projectId, since) || []
    const grouped = {}
    const sources = []
    for (const w of rows) {
      grouped[w.source_type] = grouped[w.source_type] || []
      grouped[w.source_type].push({
        id: w.id,
        title: w.title,
        actor: w.actor,
        occurredAt: w.occurred_at,
        contentPreview: w.content ? w.content.slice(0, 300) : undefined,
      })
      sources.push({
        sourceType: w.source_type,
        sourceId: w.source_id,
        itemId: w.id,
        title: w.title,
        timestamp: w.occurred_at,
      })
    }
    return { project, days, grouped, sources, stats: { total: rows.length } }
  }

  /** Look up minimal source refs for item ids (used when saving insights). */
  sourcesForItems(itemIds) {
    const out = []
    for (const itemId of (itemIds ?? []).slice(0, 100)) {
      const w = this.db.prepare('SELECT * FROM work_items WHERE id = ?').get(String(itemId))
      if (w && WORK_SOURCE_TYPES.includes(w.source_type)) {
        out.push({
          sourceType: w.source_type, sourceId: w.source_id, itemId: w.id,
          title: w.title, timestamp: w.occurred_at,
        })
      }
    }
    return out
  }

  /** Deterministic chat analysis input: per-day/per-sender stats + messages. */
  chatAnalysisInput(chatId, days = 14) {
    const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
    const rows =
      this.db
        .prepare(
          `SELECT * FROM work_items
           WHERE chat_id = ? AND source_type = 'chat_message' AND local_date >= ?
           ORDER BY occurred_at DESC LIMIT 500`,
        )
        .all(chatId, since) || []
    const byDay = {}
    const bySender = {}
    const messages = []
    const sources = []
    for (const m of rows) {
      const day = m.occurred_at.slice(0, 10)
      byDay[day] = (byDay[day] ?? 0) + 1
      const sender = m.actor || 'unknown'
      bySender[sender] = (bySender[sender] ?? 0) + 1
      messages.push({
        itemId: m.id, day, sender,
        text: (m.content || m.title || '').slice(0, 200),
        occurredAt: m.occurred_at,
      })
      sources.push({
        sourceType: 'chat_message', sourceId: m.source_id, itemId: m.id,
        title: m.title, timestamp: m.occurred_at,
      })
    }
    const chat = this.db.prepare('SELECT * FROM chats WHERE conversation_id = ?').get(chatId)
    return {
      chat: chat ? { conversationId: chat.conversation_id, name: chat.name, type: chat.type } : { conversationId: chatId },
      days,
      stats: {
        total: rows.length,
        byDay,
        bySender,
        participants: Object.keys(bySender).length,
      },
      messages: messages.slice(0, 200),
      sources,
    }
  }

  /** Deterministic report input: project-linked or global, plus period metrics. */
  /**
   * 周报草稿（按人维度）：近 7 天概览 + 每人钉钉活动分区。
   * 返回 saveAnalysis 所需结构；evidence 用近期 DWS 工作项兜底。
   */
  buildWeeklyDraft({ agendaSection, actors } = {}) {
    // 已配置「我的身份」→ 周报草稿只含我的工作；未配置则保持团队按人分区
    const mine = Array.isArray(actors) && actors.length ? actors : this.identityActors()
    const input = this.reportInput({ days: 7, actors: mine })
    const counts = input.thisPeriod ?? {}
    const total = Object.values(counts).reduce((a, b) => a + b, 0)
    const start = dayIso(7)
    const end = dayIso(1)
    const sections = [{ title: '整体概览', content: `近 7 天（${start} ~ ${end}）共 ${total} 条工作事件：${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(' · ')}` }]
    for (const m of input.byPerson?.members ?? []) {
      const lines = []
      const activity = Object.entries(m.activity ?? {}).map(([type, count]) => `${type} ${count}`).join(' · ')
      if (activity) lines.push(activity)
      sections.push({ title: `${m.name} · ${m.total ?? 0} 条活动`, content: lines.join('\n') || '本周无记录' })
    }
    // 待办统计（同步库内 source_type='todo'，按周区间）
    const todoRows = this.db
      .prepare("SELECT title, local_date AS day FROM work_items WHERE source_type = 'todo' AND local_date >= ? AND local_date <= ? ORDER BY day")
      .all(start, end) || []
    if (todoRows.length) {
      const byDay = {}
      for (const r of todoRows) byDay[r.day] = (byDay[r.day] ?? 0) + 1
      sections.push({
        title: `待办 · 本周新增 ${todoRows.length} 条`,
        content: `按日新增：${Object.entries(byDay).map(([d, n]) => `${d.slice(5)} ${n} 条`).join('；')}`,
      })
    }
    if (agendaSection) sections.push(agendaSection)
    const evidence = (input.recent ?? []).slice(0, 5).map((r) => r.itemId).filter(Boolean)
    return {
      title: mine.length ? `周报草稿（我的 · ${mine[0]}） · ${start} ~ ${end}` : `周报草稿（按人） · ${start} ~ ${end}`,
      overview: mine.length
        ? `近 7 天个人工作概览（${mine[0]}），共 ${total} 条事件。由 WorkHub 自动汇总，供修改后提交。`
        : `近 7 天团队工作概览，共 ${total} 条事件，覆盖 ${sections.length - 1} 名成员。由 WorkHub 自动汇总，供修改后提交。`,
      sections,
      evidenceItemIds: evidence,
    }
  }

  /** 周五 17 点后自动生成本周草稿（每周一份；report.weeklyAuto 开关）。force=1 手动触发。 */
  saveWeeklyDraftIfDue({ force = false, agendaSection } = {}) {
    if (force !== true && this.getSetting('report.weeklyAuto') !== '1') return null
    const now = new Date()
    if (force !== true && (now.getDay() !== 5 || now.getHours() < 17)) return null
    const weekKey = dayIso(0) // 周五当天日期
    if (!force && this.getSetting('report.weeklyLast') === weekKey) return null
    const draft = this.buildWeeklyDraft({ agendaSection })
    const evidence = this.sourcesForItems(draft.evidenceItemIds)
    if (!evidence.length) return null
    const analysis = this.saveAnalysis({
      kind: 'report_draft',
      scope: { periodDays: 7, auto: true },
      payload: { title: draft.title, overview: draft.overview, sections: draft.sections },
      sources: evidence,
      model: 'workhub-auto',
    })
    this.setSetting('report.weeklyLast', weekKey)
    return analysis
  }

  /** 「我的身份」名字列表（与 api.js myActors 同源，供 db 内部路径使用）。 */
  identityActors() {
    try {
      const raw = JSON.parse(this.getSetting('identity.actors') ?? '[]')
      if (!Array.isArray(raw)) return []
      return [...new Set(raw.map((x) => String(x).trim()).filter(Boolean))].slice(0, 8)
    } catch { return [] }
  }

  /**
   * 按人维度聚合（日报/周报的个人分区数据源）：
   * 传 actors（身份视角）→ 只聚合「我」；否则取所有部门成员（无部门则高频活跃人），
   * 在周期内的钉钉日志/会议/聊天活动，按总活跃倒序。
   */
  byPersonInput({ days = 7, start, end, perMember = 3, actors } = {}) {
    const mine = Array.isArray(actors) && actors.length ? actors : null
    let members = []
    if (mine) {
      members = [{ name: mine[0], aliases: mine.slice(1) }]
    } else {
      try {
        const raw = JSON.parse(this.getSetting('workhub.groups') ?? '[]')
        if (Array.isArray(raw)) members = raw.flatMap((g) => (Array.isArray(g?.members) ? g.members : []))
      } catch { /* ignore */ }
      if (!members.length) {
        const names = [...this.topActorsByType('report', 8), ...this.topActorsByType('minutes', 8), ...this.topActorsByType('chat_message', 8)]
        members = [...new Set(names)].slice(0, 10)
      }
    }
    const acts = this.groupMemberActivity({ start: start ?? dayIso(days), end: end ?? dayIso(0), members, perMember })
      .filter((m) => m.total > 0)
      .sort((a, b) => b.total - a.total)
    return { windowDays: days, members: acts }
  }

  reportInput({ projectId, days = 7, actors } = {}) {
    const mine = Array.isArray(actors) && actors.length ? actors : null
    const base = {
      days,
      // Current report window ends yesterday; compare with the immediately preceding window.
      thisPeriod: this.rangeCounts(dayIso(days), dayIso(1), mine),
      prevPeriod: this.rangeCounts(dayIso(days * 2), dayIso(days + 1), mine),
      byPerson: this.byPersonInput({ days, start: dayIso(days), end: dayIso(1), actors }),
    }
    if (projectId) {
      const project = this.projectAnalysisInput(projectId, days)
      return { ...base, project: project.project, grouped: project.grouped, sources: project.sources }
    }
    const actorsSql = mine?.length ? ` AND actor IN (${mine.map(() => '?').join(',')})` : ''
    const rows = this.db.prepare(
      `SELECT id, source_type, source_id, title, occurred_at FROM work_items
       WHERE local_date >= ? AND local_date <= ? AND source_type IN (${SOURCE_TYPE_SQL})${actorsSql}
       ORDER BY occurred_at DESC LIMIT 100`,
    ).all(dayIso(days), dayIso(1), ...(mine ?? [])) || []
    return {
      ...base,
      recent: rows.map((r) => ({ itemId: r.id, sourceType: r.source_type, title: r.title, occurredAt: r.occurred_at })),
      sources: rows.map((r) => ({
        sourceType: r.source_type, sourceId: r.source_id, itemId: r.id, title: r.title, timestamp: r.occurred_at,
      })),
    }
  }

  /* ------------------------------ calendar ------------------------------- */
  // Work events are derived from work_items (+ project links) rather than a
  // duplicate work_events table; daily_summaries stores the AI layer only.

  /** Per-day counts for collected DingTalk events, optionally one project. */
  calendarMonth(month, projectId, _mineActors) {
    if (!/^\d{4}-\d{2}$/.test(String(month))) {
      const err = new Error('invalid month (YYYY-MM)'); err.status = 400; throw err
    }
    const linkJoin = projectId ? 'JOIN entity_links l ON l.item_id = w.id AND l.entity_id = ?' : ''
    const scopeParams = projectId ? [projectId, month] : [month]
    const rows = this.db.prepare(
      `SELECT w.local_date AS day, w.source_type, COUNT(*) AS n
       FROM work_items w ${linkJoin}
       WHERE substr(w.local_date, 1, 7) = ? AND w.source_type IN (${SOURCE_TYPE_SQL})
       GROUP BY day, w.source_type`,
    ).all(...scopeParams) || []
    const attendanceRows = this.db.prepare(
      `SELECT local_date AS day, occurred_at FROM work_items
       WHERE substr(local_date, 1, 7) = ? AND source_type = 'attendance'`,
    ).all(month) || []
    const projectRows = this.db.prepare(
      `SELECT w.local_date AS day, e.name AS projectName, COUNT(*) AS n
       FROM entity_links l JOIN entities e ON e.id = l.entity_id
       JOIN work_items w ON w.id = l.item_id
       WHERE substr(w.local_date, 1, 7) = ? AND e.origin = 'user' AND w.source_type IN (${SOURCE_TYPE_SQL})
       GROUP BY day, e.id`,
    ).all(month) || []
    const summaries = new Set(this.listDailySummaries(month).map((summary) => summary.date))
    const hhmm = (iso) => {
      const d = new Date(iso)
      return Number.isNaN(d.getTime()) ? null : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    }
    const days = {}
    const ensure = (date) => (days[date] = days[date] || {
      date, events: 0, byType: {}, meetings: 0, todos: 0, chats: 0, reports: 0,
      attendance: 0, checkIn: null, checkOut: null, projects: {},
    })
    for (const r of rows) {
      const d = ensure(r.day)
      d.events += r.n
      d.byType[r.source_type] = r.n
      if (r.source_type === 'minutes' || r.source_type === 'calendar_event') d.meetings += r.n
      if (r.source_type === 'todo') d.todos += r.n
      if (r.source_type === 'chat_message') d.chats += r.n
      if (r.source_type === 'report') d.reports += r.n
      if (r.source_type === 'attendance') d.attendance += r.n
    }
    for (const r of attendanceRows) {
      const d = ensure(r.day)
      const t = hhmm(r.occurred_at)
      if (!t) continue
      if (!d.checkIn || t < d.checkIn) d.checkIn = t
      if (!d.checkOut || t > d.checkOut) d.checkOut = t
    }
    for (const r of projectRows) {
      const d = days[r.day]
      if (d) d.projects[r.projectName] = (d.projects[r.projectName] ?? 0) + r.n
    }
    for (const d of Object.values(days)) {
      d.hasSummary = summaries.has(d.date)
      if (d.checkIn && d.checkIn === d.checkOut) d.checkOut = null
      d.attendanceComplete = d.attendance >= 2
    }
    return Object.values(days).sort((a, b) => a.date.localeCompare(b.date))
  }

  /** Actor filter for personal activity; an empty list means team scope. */
  mineActivityClause(actors) {
    const list = (Array.isArray(actors) ? actors : []).map((a) => String(a).trim()).filter(Boolean)
    if (!list.length) return null
    const ph = list.map(() => '?').join(',')
    return {
      sql: `(actor IN (${ph}) OR (actor IS NULL AND source_type IN ('todo','attendance')))`,
      params: list,
    }
  }

  /** Frequently seen DingTalk actors used as identity candidates. */
  topDingtalkActors(limit = 8) {
    const types = ['report', 'minutes', 'chat_message']
    const rows = this.db.prepare(
      `SELECT actor FROM work_items WHERE source_type IN (${types.map(() => '?').join(',')})
       AND actor IS NOT NULL AND actor != '' GROUP BY actor ORDER BY COUNT(*) DESC LIMIT ?`,
    ).all(...types, Math.min(20, Math.max(1, limit))) || []
    return rows.map((r) => r.actor)
  }

  /** Top actors by one supported DWS source. */
  topActorsByType(sourceType, limit = 8) {
    if (!WORK_SOURCE_TYPES.includes(sourceType)) return []
    const rows = this.db.prepare(
      `SELECT actor FROM work_items WHERE source_type = ? AND actor IS NOT NULL AND actor != ''
       GROUP BY actor ORDER BY COUNT(*) DESC LIMIT ?`,
    ).all(sourceType, Math.min(20, Math.max(1, limit))) || []
    return rows.map((row) => row.actor)
  }

  /** Aggregate collected DingTalk activity by configured group member. */
  groupMemberActivity({ start, end, members, perMember = 3 } = {}) {
    const entries = (Array.isArray(members) ? members : []).map((m) => {
      if (typeof m === 'string') {
        const [head, tail] = m.trim().split(/[:：]/)
        m = { name: head, aliases: String(tail ?? '').split(/[|｜,，、\s]+/) }
      }
      return {
        name: String(m?.name ?? '').trim(),
        aliases: (Array.isArray(m?.aliases) ? m.aliases : []).map((a) => String(a).trim()).filter(Boolean),
      }
    }).filter((e) => e.name)
    if (!entries.length) return []
    const owner = new Map()
    const names = []
    for (const e of entries) for (const name of [e.name, ...e.aliases]) {
      if (!owner.has(name)) { owner.set(name, e.name); names.push(name) }
    }
    const rows = this.db.prepare(
      `SELECT actor, source_type, COUNT(*) AS n FROM work_items
       WHERE local_date >= ? AND local_date <= ? AND source_type IN (${SOURCE_TYPE_SQL})
         AND actor IN (${names.map(() => '?').join(',')})
       GROUP BY actor, source_type`,
    ).all(start, end, ...names) || []
    const by = new Map(entries.map((e) => [e.name, { name: e.name, aliases: e.aliases, activity: {}, total: 0 }]))
    for (const row of rows) {
      const member = by.get(owner.get(row.actor))
      if (!member) continue
      member.activity[row.source_type] = (member.activity[row.source_type] ?? 0) + row.n
      member.total += row.n
    }
    return [...by.values()]
  }

  /** Timeline of one day's locally collected DWS events. */
  dayEvents(date, projectId) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
      const err = new Error('invalid date (YYYY-MM-DD)'); err.status = 400; throw err
    }
    const rows = this.db.prepare(
      `SELECT w.* FROM work_items w
       ${projectId ? 'JOIN entity_links l ON l.item_id = w.id AND l.entity_id = ?' : ''}
       WHERE w.local_date = ? AND w.source_type IN (${SOURCE_TYPE_SQL})
       ORDER BY w.occurred_at`,
    ).all(...(projectId ? [projectId, date] : [date])) || []
    const chatNames = new Map((this.db.prepare('SELECT conversation_id, name FROM chats').all() || [])
      .map((c) => [c.conversation_id, c.name]))
    const projectOf = {}
    for (const link of this.db.prepare(
      `SELECT l.item_id, e.name FROM entity_links l JOIN entities e ON e.id = l.entity_id WHERE e.origin = 'user'`,
    ).all() || []) {
      projectOf[link.item_id] = projectOf[link.item_id] || []
      projectOf[link.item_id].push(link.name)
    }
    const localTime = (iso) => {
      const d = new Date(iso)
      return Number.isNaN(d.getTime()) ? '--:--' : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    }
    return rows.map((w) => ({
      id: w.id, time: localTime(w.occurred_at), sourceType: w.source_type, title: w.title,
      actor: w.actor, chatId: w.chat_id ?? undefined,
      chatName: w.chat_id ? (chatNames.get(w.chat_id) ?? null) : undefined,
      contentPreview: w.content ? w.content.slice(0, 200) : undefined,
      projects: projectOf[w.id] ?? [],
    }))
  }

  listDailySummariesBetween(from, to) {
    return (
      this.db
        .prepare('SELECT * FROM daily_summaries WHERE summary_date >= ? AND summary_date <= ? ORDER BY summary_date DESC')
        .all(String(from), String(to)) || []
    ).map(decodeDailySummary).filter(Boolean)
  }

  getDailySummary(date) {
    const row = this.db.prepare('SELECT * FROM daily_summaries WHERE summary_date = ?').get(String(date))
    return row ? decodeDailySummary(row) : null
  }

  listDailySummaries(month) {
    const rows =
      this.db
        .prepare('SELECT * FROM daily_summaries WHERE substr(summary_date, 1, 7) = ? ORDER BY summary_date')
        .all(String(month)) || []
    return rows.map(decodeDailySummary).filter(Boolean)
  }

  deleteDailySummary(date) {
    this.db.prepare('DELETE FROM daily_summaries WHERE summary_date = ?').run(String(date))
  }

  saveDailySummary(input) {
    const { date } = input
    const now = new Date().toISOString()
    const encode = (v) => JSON.stringify(v ?? null)
    this.db
      .prepare(
        `INSERT INTO daily_summaries
           (id, summary_date, overview, achievements, decisions, blockers, next_actions, metrics, source_references, status, generated_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)
         ON CONFLICT(summary_date) DO UPDATE SET
           overview = excluded.overview,
           achievements = excluded.achievements,
           decisions = excluded.decisions,
           blockers = excluded.blockers,
           next_actions = excluded.next_actions,
           metrics = excluded.metrics,
           source_references = excluded.source_references,
           status = 'ready',
           updated_at = excluded.updated_at`,
      )
      .run(
        `day:${date}`, String(date),
        input.overview ?? null, encode(input.achievements), encode(input.decisions),
        encode(input.blockers), encode(input.nextActions), encode(input.metrics),
        encode(input.sources), now, now,
      )
    return this.getDailySummary(date)
  }

  /** Deterministic daily analysis input from supported DWS sources only. */
  dayAnalysisInput(date, projectId) {
    const events = this.dayEvents(date, projectId)
    const byType = {}
    for (const event of events) byType[event.sourceType] = (byType[event.sourceType] ?? 0) + 1
    const hhmm = (iso) => {
      const d = new Date(iso)
      return Number.isNaN(d.getTime()) ? null : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    }
    const attendance = this.db.prepare(
      "SELECT occurred_at FROM work_items WHERE local_date = ? AND source_type = 'attendance'",
    ).all(String(date)) || []
    let checkIn = null
    let checkOut = null
    for (const row of attendance) {
      const time = hhmm(row.occurred_at)
      if (time && (!checkIn || time < checkIn)) checkIn = time
      if (time && (!checkOut || time > checkOut)) checkOut = time
    }
    const meetingRows = this.db.prepare(
      "SELECT title, raw_json, source_type FROM work_items WHERE local_date = ? AND source_type IN ('minutes','calendar_event')",
    ).all(String(date)) || []
    const hasMinutes = meetingRows.some((m) => m.source_type === 'minutes')
    const meetings = meetingRows.filter((m) =>
      m.source_type !== 'calendar_event' || !hasMinutes || !/预定的会议|视频会议|会议$/.test(String(m.title ?? '')),
    ).map((m) => {
      let raw = {}
      try { raw = JSON.parse(m.raw_json ?? '{}') } catch {}
      return {
        title: m.title,
        summary: raw.summary ? String(raw.summary).replace(/[#*>`>\-|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) : null,
        actions: Array.isArray(raw.actions) ? raw.actions.slice(0, 6) : [],
        keywords: Array.isArray(raw.keywords) ? raw.keywords.slice(0, 6) : [],
        durationMinutes: raw.durationMinutes ?? null,
      }
    })
    const projects = [...new Set(events.flatMap((e) => e.projects))]
    const sources = events.map((e) => ({ sourceType: e.sourceType, itemId: e.id, title: e.title, timestamp: e.time }))
    return {
      date,
      meetings,
      byPerson: this.byPersonInput({ start: String(date), end: String(date) }),
      metrics: {
        total: events.length, byType, projects, checkIn,
        checkOut: checkOut === checkIn ? null : checkOut,
      },
      events,
      sources,
    }
  }

  /* ------------------------------ settings ------------------------------- */

  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(String(key))
    return row ? row.value : fallback
  }

  setSetting(key, value) {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(String(key), value === null || value === undefined ? null : String(value), new Date().toISOString())
  }

  /* ----------------------------- efficiency ------------------------------ */

  /** weekday(1=Mon..7=Sun) x hour activity matrix for DWS sources. */
  dowHourMatrix(startDate, endDate, actors) {
    const mine = this.mineActivityClause(actors)
    const where = mine
      ? `WHERE local_date >= ? AND local_date <= ? AND local_hour IS NOT NULL AND source_type IN (${SOURCE_TYPE_SQL}) AND ${mine.sql}`
      : `WHERE local_date >= ? AND local_date <= ? AND local_hour IS NOT NULL AND source_type IN (${SOURCE_TYPE_SQL})`
    const params = mine ? [startDate, endDate, ...mine.params] : [startDate, endDate]
    const rows = this.db.prepare(`SELECT local_date, local_hour, COUNT(*) AS n FROM work_items ${where} GROUP BY local_date, local_hour`).all(...params) || []
    const matrix = Array.from({ length: 7 }, () => Array(24).fill(0))
    for (const r of rows) {
      const [y, m, dd] = String(r.local_date).split('-').map(Number)
      const dow = ((new Date(y, m - 1, dd).getDay() + 6) % 7)
      matrix[dow][Math.min(23, Math.max(0, r.local_hour))] += r.n
    }
    return matrix
  }

  hourHistogram(startDate, endDate, actors) {
    const mine = this.mineActivityClause(actors)
    const where = mine
      ? `WHERE local_date >= ? AND local_date <= ? AND local_hour IS NOT NULL AND source_type IN (${SOURCE_TYPE_SQL}) AND ${mine.sql}`
      : `WHERE local_date >= ? AND local_date <= ? AND local_hour IS NOT NULL AND source_type IN (${SOURCE_TYPE_SQL})`
    const params = mine ? [startDate, endDate, ...mine.params] : [startDate, endDate]
    const rows = this.db.prepare(`SELECT local_hour, COUNT(*) AS n FROM work_items ${where} GROUP BY local_hour ORDER BY local_hour`).all(...params) || []
    const hist = Array(24).fill(0)
    for (const r of rows) hist[Math.min(23, Math.max(0, r.local_hour))] = r.n
    return hist
  }

  /** Per-hour type counts for the selected DWS activity scope. */
  hourDetails(startDate, endDate, actors) {
    const mine = this.mineActivityClause(actors)
    const where = mine
      ? `WHERE local_date >= ? AND local_date <= ? AND local_hour IS NOT NULL AND ${mine.sql}`
      : 'WHERE local_date >= ? AND local_date <= ? AND local_hour IS NOT NULL'
    const params = mine ? [startDate, endDate, ...mine.params] : [startDate, endDate]
    const rows = this.db.prepare(
      `SELECT local_hour, source_type, COUNT(*) AS n FROM work_items
       ${where} AND source_type IN (${SOURCE_TYPE_SQL}) GROUP BY local_hour, source_type`,
    ).all(...params) || []
    const details = Array.from({ length: 24 }, (_, hour) => ({ hour, byType: {} }))
    for (const row of rows) details[Math.min(23, Math.max(0, row.local_hour))].byType[row.source_type] = row.n
    return details
  }

  topActors(startDate, endDate, limit = 10) {
    return (
      this.db
        .prepare(
          `SELECT actor, COUNT(*) AS n FROM work_items
           WHERE local_date >= ? AND local_date <= ? AND source_type IN (${SOURCE_TYPE_SQL}) AND actor IS NOT NULL AND actor != ''
           GROUP BY actor ORDER BY n DESC LIMIT ?`,
        )
        .all(startDate, endDate, Math.min(50, Math.max(1, limit))) || []
    )
  }

  /* -------------------------- range analytics --------------------------- */

  rangeCounts(startDate, endDate, actors) {
    const mine = this.mineActivityClause(actors)
    const where = mine
      ? `WHERE local_date >= ? AND local_date <= ? AND source_type IN (${SOURCE_TYPE_SQL}) AND ${mine.sql}`
      : `WHERE local_date >= ? AND local_date <= ? AND source_type IN (${SOURCE_TYPE_SQL})`
    const params = mine ? [startDate, endDate, ...mine.params] : [startDate, endDate]
    const rows = this.db.prepare(`SELECT source_type, COUNT(*) AS n FROM work_items ${where} GROUP BY source_type`).all(...params) || []
    return Object.fromEntries(rows.map((r) => [r.source_type, r.n]))
  }

  activeProjectsCount(startDate, endDate) {
    return (
      (this.db
        .prepare(
          `SELECT COUNT(DISTINCT l.entity_id) AS n FROM entity_links l
           JOIN entities e ON e.id = l.entity_id
           JOIN work_items w ON w.id = l.item_id
           WHERE e.origin = 'user' AND w.local_date >= ? AND w.local_date <= ? AND w.source_type IN (${SOURCE_TYPE_SQL})`,
        )
        .get(startDate, endDate) || {}).n ?? 0
    )
  }

  close() {
    try {
      this.db.close()
    } catch {}
  }
}

export function dayIso(daysAgo) {
  const d = new Date(Date.now() - daysAgo * 86_400_000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function decodeProject(row) {
  let rules = {}
  try {
    rules = JSON.parse(row.aliases || '{}')
  } catch {}
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    origin: 'manual',
    rules: {
      aliases: rules.aliases ?? [],
      keywords: rules.keywords ?? [],
      chatIds: rules.chatIds ?? [],
    },
  }
}

function decodeAnalysis(row) {
  const parse = (text, fallback) => {
    try { return JSON.parse(text) } catch { return fallback }
  }
  const rawSources = parse(row.sources, [])
  const sources = Array.isArray(rawSources)
    ? rawSources.filter((source) => source && ANALYSIS_SOURCE_TYPES.includes(source.sourceType))
    : []
  return {
    id: row.id,
    kind: row.kind,
    scope: parse(row.scope, {}),
    payload: parse(row.payload, {}),
    sources,
    model: row.model,
    generatedAt: row.generated_at,
  }
}

function decodeDailySummary(row) {
  const parse = (text, fallback) => {
    try { return JSON.parse(text) } catch { return fallback }
  }
  const rawSources = parse(row.source_references, [])
  const sources = Array.isArray(rawSources)
    ? rawSources.filter((source) => source && WORK_SOURCE_TYPES.includes(source.sourceType))
    : []
  return {
    id: row.id,
    date: row.summary_date,
    overview: row.overview,
    achievements: parse(row.achievements, []),
    decisions: parse(row.decisions, []),
    blockers: parse(row.blockers, []),
    nextActions: parse(row.next_actions, []),
    metrics: parse(row.metrics, {}),
    sources,
    status: row.status,
    generatedAt: row.generated_at,
    updatedAt: row.updated_at,
  }
}

function normalizeRow(r) {
  if (!WORK_SOURCE_TYPES.includes(r.source_type)) throw new Error(`unsupported work source: ${String(r.source_type)}`)
  const occurred = r.occurred_at ?? new Date().toISOString()
  const d = new Date(occurred)
  const localDate = Number.isNaN(d.getTime())
    ? String(occurred).slice(0, 10)
    : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return {
    id: `${r.source_type}:${r.source_id}`,
    source_type: r.source_type,
    source_id: String(r.source_id),
    title: r.title ?? null,
    content: r.content ?? null,
    actor: r.actor ?? null,
    occurred_at: occurred,
    chat_id: r.chat_id ?? null,
    raw_json: r.raw_json ? JSON.stringify(r.raw_json) : null,
    fetched_at: new Date().toISOString(),
    local_date: localDate,
    local_hour: Number.isNaN(d.getTime()) ? 12 : d.getHours(),
  }
}

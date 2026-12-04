export const DEFAULT_ARCHIVE_RETENTION_DAYS = 7
export const ARCHIVE_CHECK_INTERVAL = 24 * 60 * 60 * 1000
const RETENTION_OPTIONS = new Set([0, 7, 30, 90])
const ARCHIVE_PAGE_SIZE = 20

export function archiveRetentionDays(value) {
  return RETENTION_OPTIONS.has(value) ? value : null
}

export function archiveMediaPath(file) {
  return typeof file === 'string' && /^media\/[\w.-]+\.png$/i.test(file) ? file : ''
}

export function isArchiveRecord(record) {
  return record && typeof record.id === 'string' && typeof record.text === 'string' &&
    Number.isFinite(record.archivedAt) && record.archivedAt > 0
}

function archiveDateBoundary(value, end) {
  if (value == null || value === '') return end ? Infinity : -Infinity
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (typeof value !== 'string') return NaN
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!parts) return NaN
  const [, year, month, day] = parts.map(Number)
  const date = new Date(0)
  date.setFullYear(year, month - 1, day)
  date.setHours(0, 0, 0, 0)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return NaN
  if (!end) return date.getTime()
  date.setDate(date.getDate() + 1)
  return date.getTime() - 1
}

export function pageArchives(archives, payload) {
  const normalize = (value) => String(value ?? '').trim().slice(0, 500).toLowerCase()
  const query = normalize(payload.query)
  const sender = normalize(payload.sender)
  const from = archiveDateBoundary(payload.from, false)
  const to = archiveDateBoundary(payload.to, true)
  if (Number.isNaN(from) || Number.isNaN(to) || from > to) {
    return { ok: false, error: '归档日期范围无效 / Invalid archive date range' }
  }
  const matches = archives.filter((item) => item.archivedAt >= from && item.archivedAt <= to &&
    (!sender || String(item.sender ?? '').toLowerCase().includes(sender)) &&
    (!query || [item.sender, item.conversationTitle, item.text, item.quoted, item.suggestion?.text, item.reply?.text]
      .some((value) => String(value ?? '').toLowerCase().includes(query))))
  const requested = Number(payload.page)
  const page = Math.min(Number.isSafeInteger(requested) && requested > 0 ? requested : 1,
    Math.max(1, Math.ceil(matches.length / ARCHIVE_PAGE_SIZE)))
  return {
    ok: true,
    total: matches.length,
    page,
    pageSize: ARCHIVE_PAGE_SIZE,
    records: matches.slice((page - 1) * ARCHIVE_PAGE_SIZE, page * ARCHIVE_PAGE_SIZE),
  }
}

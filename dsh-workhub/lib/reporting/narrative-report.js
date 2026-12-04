import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const clean = (value) => String(value ?? '').replace(/\r\n?/g, '\n').trim()
const localStart = (date) => Date.parse(`${date}T00:00:00+08:00`)
const localEnd = (date) => Date.parse(`${date}T23:59:59.999+08:00`)

function parsePorcelainPaths(output) {
  return String(output ?? '').split('\0')
    .filter((entry) => entry.length >= 4)
    .map((entry) => entry.slice(3))
}

function safeRelativeMarkdownPath(value) {
  const normalized = String(value ?? '').replaceAll('\\', '/')
  if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) return null
  if (!normalized.toLowerCase().endsWith('.md')) return null
  if (normalized.split('/').some((part) => part === '.git' || part === 'node_modules')) return null
  return normalized
}

/**
 * Read FateDocs Markdown versions changed during the requested local-date
 * window. Uncommitted files use filesystem timestamps; committed files use the
 * latest in-window Git snapshot. No source file is modified.
 */
export async function collectFateDocsDocuments({ root, startDate, endDate, maxDocuments = 120, maxTotalChars = 360_000, maxDocumentChars = 60_000 } = {}) {
  if (!root || !startDate || !endDate) throw new Error('FateDocs 根目录和报告日期范围必填')
  const absoluteRoot = path.resolve(String(root))
  const startMs = localStart(startDate)
  const endMs = localEnd(endDate)
  const status = await execFileAsync('git', [
    'status', '--porcelain', '-z', '--untracked-files=all', '--', ':(glob)**/*.md',
  ], { cwd: absoluteRoot, maxBuffer: 8 * 1024 * 1024, timeout: 15_000 })
  const since = new Date(startMs).toISOString()
  const until = new Date(endMs).toISOString()
  let log
  try {
    log = await execFileAsync('git', [
      '-c', 'core.quotePath=false', 'log', '-z', `--since=${since}`, `--until=${until}`, '--format=COMMIT:%ct:%H', '--name-only', '--', ':(glob)**/*.md',
    ], { cwd: absoluteRoot, maxBuffer: 8 * 1024 * 1024, timeout: 15_000 })
  } catch (error) {
    const detail = `${error?.message ?? ''}\n${error?.stderr ?? ''}`
    if (/尚无任何提交|没有任何提交|does not have any commits yet/i.test(detail)) log = { stdout: '' }
    else throw error
  }
  const committedPaths = new Map()
  let currentCommit = null
  for (const token of String(log.stdout ?? '').split('\0')) {
    const value = token.replace(/^\r?\n+/, '')
    const header = /^COMMIT:(\d+):([0-9a-f]{7,64})$/i.exec(value)
    if (header) {
      currentCommit = { timestamp: Number(header[1]) * 1000, hash: header[2] }
      continue
    }
    const relativePath = safeRelativeMarkdownPath(value)
    if (!relativePath || !currentCommit || currentCommit.timestamp < startMs || currentCommit.timestamp > endMs) continue
    const previous = committedPaths.get(relativePath)
    if (!previous || currentCommit.timestamp > previous.timestamp) committedPaths.set(relativePath, currentCommit)
  }
  const worktreePaths = parsePorcelainPaths(status.stdout).map(safeRelativeMarkdownPath).filter(Boolean)
  const candidates = [...new Set([...worktreePaths, ...committedPaths.keys()])]
  const documents = []
  let totalChars = 0
  let inRangeCandidates = 0
  let omittedDocuments = 0

  for (const relativePath of candidates) {
    const absolutePath = path.resolve(absoluteRoot, relativePath)
    if (!absolutePath.startsWith(`${absoluteRoot}${path.sep}`)) continue
    let stat = null
    try { stat = await lstat(absolutePath) } catch {}
    if (stat?.isSymbolicLink() || (stat && !stat.isFile())) continue
    const worktreeInRange = !!stat && stat.mtimeMs >= startMs && stat.mtimeMs <= endMs
    const commit = committedPaths.get(relativePath)
    if (!worktreeInRange && !commit) continue
    inRangeCandidates++
    if (documents.length >= maxDocuments) { omittedDocuments++; continue }
    const remaining = maxTotalChars - totalChars
    if (remaining <= 0) { omittedDocuments++; continue }
    const maxChars = Math.min(maxDocumentChars, remaining)
    let content
    let modifiedAt
    let modifiedVia
    try {
      if (worktreeInRange) {
        content = await readFile(absolutePath, 'utf8')
        modifiedAt = new Date(stat.mtimeMs).toISOString()
        modifiedVia = 'worktree'
      } else {
        const snapshot = await execFileAsync('git', ['show', `${commit.hash}:${relativePath}`], {
          cwd: absoluteRoot, maxBuffer: 8 * 1024 * 1024, timeout: 15_000,
        })
        content = snapshot.stdout
        modifiedAt = new Date(commit.timestamp).toISOString()
        modifiedVia = 'commit'
      }
    } catch { omittedDocuments++; continue }
    const truncated = content.length > maxChars
    content = content.slice(0, maxChars)
    totalChars += content.length
    const title = content.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? path.basename(relativePath, '.md')
    documents.push({
      sourceType: 'fatedocs_document',
      sourceId: relativePath,
      itemId: `fatedocs:${relativePath}`,
      title,
      path: relativePath,
      modifiedAt,
      modifiedVia,
      documentType: relativePath.endsWith('.进度.md') ? 'progress' : relativePath.endsWith('.调研.md') ? 'research' : relativePath.includes('/release/') ? 'release' : 'markdown',
      truncated,
      content,
    })
  }

  const truncatedDocuments = documents.filter((doc) => doc.truncated).length
  const partial = omittedDocuments > 0 || truncatedDocuments > 0
  return {
    root: absoluteRoot,
    status: partial ? 'partial' : 'ok',
    candidateDocuments: inRangeCandidates,
    includedDocuments: documents.length,
    omittedDocuments,
    truncatedDocuments,
    totalChars,
    documents,
  }
}

/** Pack every standard message into bounded chronological inputs with conversation labels. */
export function buildMessageChunks(rows, { maxChars = 24_000 } = {}) {
  const messages = (rows ?? []).filter((row) => row.source_type === 'chat_message').map((row) => ({
    row,
    evidenceId: String(row.id ?? `${row.source_type}:${row.source_id}`),
    chatId: String(row.chat_id ?? row.chat_name ?? 'unknown'),
    chatName: clean(row.chat_name) || '未命名会话',
    chatType: row.chat_type === 'group' ? '群聊' : row.chat_type === 'direct' ? '私聊' : '类型未确认',
  })).sort((a, b) => String(a.row.occurred_at ?? '').localeCompare(String(b.row.occurred_at ?? '')))

  const chunks = []
  let lines = []
  let chars = 0
  const flush = () => {
    if (!lines.length) return
    const conversations = [...new Map(lines.map((line) => [line.chatId, {
      chatId: line.chatId, chatName: line.chatName, chatType: line.chatType,
    }])).values()]
    chunks.push({
      chunkId: `chat-chunk-${chunks.length + 1}`,
      conversations,
      conversationCount: conversations.length,
      messageCount: new Set(lines.map((line) => line.evidenceId)).size,
      evidenceIds: [...new Set(lines.map((line) => line.evidenceId))],
      text: lines.map((line) => line.text).join('\n'),
    })
    lines = []
    chars = 0
  }

  for (const { row, evidenceId, chatId, chatName, chatType } of messages) {
    const content = clean(row.content) || '（本地记录没有文本正文；附件/线程未独立读取）'
    const prefix = `【${chatType}：${chatName}】[${evidenceId}] ${row.occurred_at ?? ''} ${row.actor ? `发送人:${clean(row.actor)} ` : ''}`
    const meta = `${prefix}${content}`
    if (lines.length && chars + meta.length > maxChars) flush()
    if (meta.length <= maxChars) {
      lines.push({ evidenceId, chatId, chatName, chatType, text: meta })
      chars += meta.length
      continue
    }
    // Preserve very long single-message bodies by splitting only the text,
    // repeating its evidence id so every segment remains traceable.
    const step = Math.max(1000, maxChars - prefix.length - 4)
    for (let offset = 0; offset < content.length; offset += step) {
      const part = `${prefix}（同一条消息正文续段）${content.slice(offset, offset + step)}`
      if (lines.length) flush()
      lines.push({ evidenceId, chatId, chatName, chatType, text: part })
      flush()
    }
  }
  flush()
  return chunks
}

/** Split changed FateDocs into line-addressable chunks for evidence-grounded synthesis. */
export function buildDocumentChunks(documents, { maxChars = 20_000 } = {}) {
  const chunks = []
  for (const document of documents ?? []) {
    const lines = String(document.content ?? '').split('\n')
    if (lines.at(-1) === '') lines.pop() // trailing newline is not an extra source line
    let buffer = []
    let startLine = 1
    let chars = 0
    const flush = () => {
      if (!buffer.length) return
      const endLine = startLine + buffer.length - 1
      chunks.push({
        chunkId: `doc-chunk-${chunks.length + 1}`,
        path: document.path,
        title: document.title,
        sourceId: `${document.path}#L${startLine}-L${endLine}`,
        evidenceId: `fatedocs:${document.path}#L${startLine}-L${endLine}`,
        modifiedAt: document.modifiedAt ?? null,
        modifiedVia: document.modifiedVia ?? null,
        startLine,
        endLine,
        text: buffer.join('\n'),
      })
      startLine = endLine + 1
      buffer = []
      chars = 0
    }
    for (const line of lines) {
      if (buffer.length && chars + line.length + 1 > maxChars) flush()
      if (line.length > maxChars && !buffer.length) {
        let offset = 0
        while (offset < line.length) {
          const part = line.slice(offset, offset + maxChars)
          chunks.push({
            chunkId: `doc-chunk-${chunks.length + 1}`,
            path: document.path,
            title: document.title,
            sourceId: `${document.path}#L${startLine}`,
            evidenceId: `fatedocs:${document.path}#L${startLine}`,
            modifiedAt: document.modifiedAt ?? null,
            modifiedVia: document.modifiedVia ?? null,
            startLine,
            endLine: startLine,
            text: part,
          })
          offset += part.length
        }
        startLine++
        continue
      }
      if (!buffer.length) startLine = Math.max(1, startLine)
      buffer.push(line)
      chars += line.length + 1
    }
    flush()
  }
  return chunks
}

export async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (true) {
      const index = next++
      if (index >= items.length) return
      results[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

/** Keep model citations inside the evidence set and reject uncited themes. */
export function normalizeNarrativeSummary(value, validEvidenceIds) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('模型总结格式无效')
  const allowed = validEvidenceIds instanceof Set ? validEvidenceIds : new Set(validEvidenceIds ?? [])
  const text = (value.overview ?? value.summary ?? '').toString().trim()
  if (text.length < 20 || text.length > 3000) throw new Error('模型总结缺少有效的总体概述')
  const rawThemes = Array.isArray(value.workstreams) ? value.workstreams : Array.isArray(value.themes) ? value.themes : []
  const allowedStatuses = new Set(['已验证', '推进中', '待确认', '仅方案'])
  const workstreams = rawThemes.slice(0, 8).map((theme) => {
    const evidenceIds = [...new Set((Array.isArray(theme?.evidenceIds) ? theme.evidenceIds : [])
      .map((id) => String(id)).filter((id) => allowed.has(id)))].slice(0, 12)
    const candidateStatus = String(theme?.status ?? '待确认').trim()
    return {
      title: String(theme?.title ?? theme?.theme ?? '').trim().slice(0, 80),
      narrative: String(theme?.narrative ?? theme?.summary ?? '').trim().slice(0, 1600),
      status: allowedStatuses.has(candidateStatus) ? candidateStatus : '待确认',
      evidenceIds,
    }
  }).filter((theme) => theme.title && theme.narrative && theme.evidenceIds.length)
  if (!workstreams.length) throw new Error('模型总结没有可核验的工作主线')
  const strings = (input) => Array.isArray(input) ? input.map((item) => String(item).trim()).filter(Boolean).slice(0, 12) : []
  return {
    overview: text,
    workstreams,
    decisions: strings(value.decisions),
    openItems: strings(value.openItems ?? value.nextSteps),
    routineSummary: String(value.routineSummary ?? '').trim().slice(0, 1200),
  }
}

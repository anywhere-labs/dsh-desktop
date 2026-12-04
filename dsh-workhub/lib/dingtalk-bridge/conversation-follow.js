import { createHash, randomUUID } from 'node:crypto'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { knowledgeConversationKey } from './auto-reply-policy.js'
import { readConversationHistory } from './conversation-history.js'
import { readConversationThreads } from './conversation-threads.js'
import { saveConversationNote, validateConversationNote } from './conversation-notes.js'
import { conversationBatches, summarizeConversationBatch } from './conversation-summarize.js'

export const CONVERSATION_NOTES_DIRECTORY = '钉钉会话整理'
const digest = value => createHash('sha256').update(value).digest('hex')
const exactProfile = value => typeof value === 'string' && /^[A-Za-z0-9_][\w.-]{0,249}:[A-Za-z0-9_][\w.-]{0,249}$/u.test(value)
const projectName = value => typeof value === 'string' && value === value.trim() && !value.startsWith('.') && /^[\p{L}\p{M}\p{N}_ -]{1,90}$/u.test(value)
const fail = (zh, en) => ({ ok: false, error: `${zh} / ${en}` })
export const conversationNoteScope = record => {
  const key = knowledgeConversationKey(record)
  const target = record?.kind === 'group' ? /^cid[A-Za-z0-9_+\-=/]{9,}$/iu.test(record.conversationId || '')
    : /^[A-Za-z0-9_][\w.-]{0,249}$/u.test(record?.senderId || '')
  return key && target && exactProfile(record?.profile) ? digest(key) : ''
}

async function projects(root) {
  if (!isAbsolute(root) || resolve(root) !== root || await realpath(root) !== root || !(await lstat(root)).isDirectory()) return []
  return (await readdir(root, { withFileTypes: true })).filter(item => item.isDirectory() && projectName(item.name)).map(item => item.name).sort()
}

function projection(state, continuations) {
  return [...state].map(([key, item]) => ({ key, label: item.label, project: item.project, paused: item.paused,
    coverage: item.coverage?.reason === 'continuation-available' && !continuations.has(key)
      ? { ...item.coverage, reason: 'continuation-expired' } : item.coverage, lastSaved: item.lastSaved }))
}

export class ConversationFollow {
  constructor() {
    this.records = new Map()
    this.drafts = new Map()
    this.continuations = new Map()
    this.active = false
  }

  restore(rows) {
    if (!Array.isArray(rows)) return
    for (const [key, record] of rows.filter(row => Array.isArray(row))) {
      if (key !== conversationNoteScope(record) || !key || !projectName(record.project) || typeof record.label !== 'string') continue
      this.records.set(key, record)
    }
  }

  approvedNotes(record) {
    const scope = conversationNoteScope(record)
    const followed = this.records.get(scope)
    if (!followed || followed.paused || !Array.isArray(followed.approvedNotes)) return []
    const prefix = `${followed.project}/${CONVERSATION_NOTES_DIRECTORY}/${scope}-`
    return followed.approvedNotes.filter(path => typeof path === 'string' && path.startsWith(prefix))
  }

  async action(service, payload, run) {
    const root = service.config.knowledgeRoot
    const type = payload.type.slice('conversation-notes-'.length)
    const key = payload.key
    const activeProfile = profile => exactProfile(profile) && service.state.profiles.some(item => item.profile === profile && item.status !== 'expired')
    const record = this.records.get(key)
    const persist = mutation => service.queueStateWrite(async () => {
      const records = new Map(this.records)
      mutation(records)
      await service.writeState(service.statePayload({ followedConversations: records }))
      this.records = records
    })
    try {
      if (type === 'list') return { ok: true, projects: await projects(root), conversations: projection(this.records, this.continuations) }
      if (this.active) return fail('正在处理会话整理，请稍候', 'Conversation processing is already in progress')
      this.active = true
      try {
        if (type === 'follow') {
          const id = typeof payload.id === 'string' ? payload.id : ''
          const item = service.findMessage(id) ?? service.state.archives.find(entry => entry.id === id)
          const scope = conversationNoteScope(item)
          if (!scope || !activeProfile(item.profile) || service.sourceWorkBlocked(item)) return fail('会话或已登录账号无法确认', 'Could not verify the conversation and signed-in profile')
          if (!(await projects(root)).includes(payload.project)) return fail('请选择有效项目', 'Select a valid project')
          if (this.records.has(scope) || this.records.size >= 100) return fail('已关注该会话，或关注数已达上限', 'Already followed, or follow limit reached')
          const { profile, kind, conversationId, senderId, sender, conversationTitle } = item
          await persist(records => records.set(scope, { profile, kind, conversationId, senderId,
            label: String((kind === 'group' ? conversationTitle : sender) || (kind === 'group' ? '群聊' : '私聊')).slice(0, 100),
            project: payload.project, paused: false }))
          return { ok: true, conversations: projection(this.records, this.continuations) }
        }
        if (!record) return fail('没有找到关注会话', 'Followed conversation not found')
        if (type === 'toggle' && typeof payload.paused === 'boolean') {
          await persist(records => records.set(key, { ...record, paused: payload.paused }))
          this.drafts.delete(key)
          this.continuations.delete(key)
          return { ok: true }
        }
        if (record.paused || !activeProfile(record.profile) || service.sourceWorkBlocked(record)) {
          return fail('会话已暂停、拒收或账号不可用', 'The conversation is paused, rejected, or its profile is unavailable')
        }
        if (type === 'draft') {
          const selection = await service.resolveSelection()
          const llm = service.ctx?.get?.('llm')
          if (!selection || !llm || `${selection.provider}/${selection.model}` !== service.config.knowledgeApprovedModel) {
            return fail('当前模型未批准处理会话整理', 'The current model is not approved for conversation processing')
          }
          this.drafts.delete(key)
          const revision = randomUUID()
          const resume = this.continuations.get(key)
          let markdown = resume?.markdown ?? ''
          let processed = resume?.processed ?? 0
          let next
          const threadIds = new Set([...(Array.isArray(record.threadIds) ? record.threadIds : []), ...(resume?.threadIds ?? [])])
          const seenText = new Set(resume?.seenText)
          const scopedRun = (args, options) => {
            if (!activeProfile(record.profile) || service.sourceWorkBlocked(record)) throw new Error('conversation-scope-changed')
            return run(args, options)
          }
          const processPage = async entries => {
            if (!activeProfile(record.profile) || service.sourceWorkBlocked(record)) throw new Error('conversation-scope-changed')
            const unique = entries.filter(entry => !seenText.has(digest(entry.messageId)))
            const processedIds = new Set()
            let pageMarkdown = markdown
            for (const batch of conversationBatches(unique)) {
              if (!activeProfile(record.profile) || service.sourceWorkBlocked(record)) throw new Error('conversation-scope-changed')
              pageMarkdown = await summarizeConversationBatch({ llm, selection, prior: pageMarkdown, entries: batch, timeoutMs: service.config.suggestTimeoutMs })
              for (const item of batch) processedIds.add(item.source)
            }
            markdown = pageMarkdown
            processed += processedIds.size
            for (const [index, entry] of unique.entries()) {
              if (processedIds.has(`M${index + 1}`)) seenText.add(digest(entry.messageId))
            }
            return processedIds.size
          }
          const coverage = await readConversationHistory({ ...record, after: record.checkpoint, run: scopedRun,
            continuation: resume?.reader, pagesPerRun: 8, onYield: value => { next = value }, onPage: async (entries, details) => {
              await processPage(entries)
              for (const id of details.threadIds) threadIds.add(id)
            } })
          if (record.kind === 'group' && coverage.complete && threadIds.size) {
            let threadText = 0
            coverage.threads = await readConversationThreads({ profile: record.profile, conversationId: record.conversationId,
              threadIds: [...threadIds], after: record.checkpoint, end: coverage.end, run: scopedRun,
              onPage: async entries => { threadText += await processPage(entries) } })
            coverage.textCount += threadText
            coverage.unsupportedCount += coverage.threads.unsupportedCount
            if (coverage.threads.oldest != null) coverage.oldest = Math.min(coverage.oldest ?? Infinity, coverage.threads.oldest)
            if (coverage.threads.newest != null) coverage.newest = Math.max(coverage.newest ?? 0, coverage.threads.newest)
          }
          coverage.processed = processed
          if (!activeProfile(record.profile) || service.sourceWorkBlocked(record)) return fail('会话访问状态发生变化', 'Conversation access changed')
          await persist(records => records.set(key, { ...record, coverage }))
          if (markdown) {
            const validated = validateConversationNote(markdown)
            if (!validated.ok) return fail('整理稿含不适合入库的内容', 'The draft contains content unsuitable for saving')
            markdown = validated.markdown
          }
          if (next) {
            this.continuations.set(key, { reader: next, markdown, processed, threadIds, seenText })
            return { ok: true, draft: { revision, markdown: '', coverage } }
          }
          if (coverage.complete || !resume) this.continuations.delete(key)
          // A failed continuation is retried from its last trusted cursor; never approve that range as complete.
          if (resume && !coverage.complete) return { ok: true, draft: { revision, markdown: '', coverage } }
          if (markdown) this.drafts.set(key, { revision, markdown, coverage, threadIds: [...threadIds] })
          return { ok: true, draft: { revision, markdown, coverage } }
        }
        if (type === 'approve') {
          const draft = this.drafts.get(key)
          if (!draft || draft.revision !== payload.revision || !draft.markdown || typeof payload.markdown !== 'string') {
            return fail('整理稿已变化或不存在，请重新整理', 'Draft missing or stale; organize it again')
          }
          const saved = await saveConversationNote({ root, project: record.project, scope: key, markdown: payload.markdown, reuseIdentical: true })
          if (!saved?.relativePath) return fail('无法写入文档', 'Could not save the note')
          // Incomplete or unprocessed ranges are never used as an incremental checkpoint.
          const threadCoverageComplete = !draft.coverage.unresolvedThreadMarkerCount &&
            (!draft.threadIds.length ? !draft.coverage.threadRootCount : draft.coverage.threads?.complete === true)
          const checkpoint = draft.coverage.complete && draft.coverage.processed === draft.coverage.textCount &&
            !draft.coverage.unsupportedCount && threadCoverageComplete ? draft.coverage.end ?? record.checkpoint : record.checkpoint
          await persist(records => records.set(key, { ...record, coverage: draft.coverage, checkpoint, threadIds: draft.threadIds,
            lastSaved: saved.relativePath, approvedNotes: [...new Set([...(record.approvedNotes || []), saved.relativePath])].slice(-50) }))
          this.drafts.delete(key)
          return { ok: true, relativePath: saved.relativePath }
        }
        return fail('未知整理操作', 'Unknown conversation action')
      } finally { this.active = false }
    } catch { return fail('会话整理未完成；没有更新读取位置', 'Conversation operation failed; the history checkpoint was not advanced') }
  }
}

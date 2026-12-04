import { buildSuggestPrompt, generateAcknowledgementSuggestion, generateSuggestion } from '../suggest.js'
import { buildKnowledgePrompt, filterKnowledgeContext, searchKnowledge } from '../knowledge.js'
import { knowledgeContext, knowledgeContextQuery, normalizeKnowledgeQuestion } from '../knowledge-context.js'
import { saveKnowledgeQa } from '../knowledge-qa.js'
import { rejectionKeyOf } from '../auto-reply-policy.js'
import {
  COMPLETION_AUTO_ACK_TEXT,
  isAcknowledgementOnly,
  isFixedAutoAckCandidate,
  mayNeedAcknowledgementHistory,
  shouldClassifyAcknowledgement,
} from '../auto-ack.js'

export async function tryFixedAutoAck(service, record) {
  if (!service.config.autoAckCompletion || !isFixedAutoAckCandidate(record)) return false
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
  service.autoAckSuggestions.add(record)
  try {
    if (!service.config.allowUnverifiedAutoReply && service.knowledgeOrganizationCandidate(record)) await service.verifyKnowledgeRecipient(record)
    const blocker = service.autoReplyBlocker(record)
    if (blocker) {
      record.status = 'needs-human'
      record.needsHuman = true
      record.autoReplyDecision = { code: blocker }
      service.broadcast()
      service.saveState().catch(() => {})
      return true
    }
    record.status = 'suggested'
    record.error = ''
    service.broadcast()
    const sent = await service.scheduleAutomaticReply(record, {
      text: COMPLETION_AUTO_ACK_TEXT, autoAck: true, imageCount: 0, replies: [COMPLETION_AUTO_ACK_TEXT],
    })
    if (!sent && !record.autoReplyDecision) record.autoReplyDecision = { code: 'send-failed' }
    service.saveState().catch(() => {})
    return true
  } catch {
    record.status = 'needs-human'
    record.needsHuman = true
    record.autoReplyDecision = { code: 'organization-member-unverified' }
    service.broadcast()
    service.saveState().catch(() => {})
    return true
  } finally {
    service.autoAckSuggestions.delete(record)
  }
}

export async function refreshSuggestion(service, id, { manual = false } = {}) {
  const record = service.findMessage(id)
  if (!record) return

  const key = rejectionKeyOf(record)
  const waitForRefusal = () => service.pendingSourceRefusals.get(key)?.catch(() => {})
  let pending = waitForRefusal()
  if (pending) await pending
  if (service.findMessage(id) !== record || service.sourceWorkBlocked(record) || record.manualIntervention) return
  if (await service.tryFixedAutoAck(record)) return
  if (!manual && service.config.acknowledgementReplies && isAcknowledgementOnly(record.text)) {
    record.suggestion = {
      text: '', replies: [], confidence: 1, needsHuman: false,
      reason: '对方已确认，避免重复回复', replyKind: 'no-reply', at: Date.now(),
    }
    record.status = 'suggested'
    record.error = ''
    record.autoReplyDecision = { code: 'no-reply', threshold: service.config.minConfidence }
    service.broadcast()
    service.saveState().catch(() => {})
    return
  }

  const run = { controller: new AbortController() }
  const isCurrentRun = () => service.findMessage(id) === record && service.suggestionRuns.get(record) === run &&
    !service.sourceWorkBlocked(record) && !record.manualIntervention && !run.controller.signal.aborted
  service.suggestionRuns.set(record, run)
  record.status = 'suggesting'
  record.error = ''
  service.broadcast()

  const llm = service.ctx?.get?.('llm')
  const selection = await service.resolveSelection()

  const knowledge = service.config.knowledgeEnabled
  let history = []
  let imageBlocks = []
  let result
  let acknowledgementHistory = []
  if (service.config.acknowledgementReplies) {
    const localHistory = service.windowEntries(record)
    const localCandidate = shouldClassifyAcknowledgement(record, localHistory)
    if (localCandidate || mayNeedAcknowledgementHistory(record)) {
      acknowledgementHistory = await service.buildHistory(record)
      pending = waitForRefusal()
      if (pending) await pending
      if (!isCurrentRun()) return
      if (shouldClassifyAcknowledgement(record, acknowledgementHistory)) {
        result = await generateAcknowledgementSuggestion({
          llm, selection, record, history: acknowledgementHistory, selfName: service.state.selfName || '我',
          timeoutMs: service.config.suggestTimeoutMs,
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
    const wholeLibrary = service.config.knowledgeWholeLibrary
    const approved = selection && service.config.knowledgeApprovedModel === `${selection.provider}/${selection.model}`
    const context = wholeLibrary ? filterKnowledgeContext(knowledgeContext(record,
      service.state.messages.filter(item => !service.archivePending.has(item)), service.config.windowMessages)) : []
    const normalizedQuestion = normalizeKnowledgeQuestion(record.text)
    const retrievalQuestion = normalizeKnowledgeQuestion(knowledgeContextQuery(normalizedQuestion, context))
    const approvedNotes = wholeLibrary ? service.conversationFollow.approvedNotes(record) : []
    const indexed = wholeLibrary ? await searchKnowledge({ root: service.config.knowledgeRoot, wholeLibrary, question: retrievalQuestion, approvedNotes }) : null
    const taskLinked = /(?:dingtalk:\/\/dingtalkclient\/action\/open_platform_link|teambition\.com\/detail\/tasks\/)/iu.test(record.text)
    const chatSearch = wholeLibrary && approved && taskLinked
      ? await service.searchRelatedChatHistory(record)
      : { complete: false, queries: [], messages: [] }
    if (!wholeLibrary && service.config.knowledgeDirectories.length === 0) {
      result = empty('no-directories')
    } else if (indexed && !['ready', 'no-evidence'].includes(indexed.status) && !(wholeLibrary && approved && taskLinked)) {
      result = empty(indexed.status)
    } else if (!approved) {
      result = empty('model-not-approved')
    } else {
      const documentSources = indexed?.sources ?? await searchKnowledge({ root: service.config.knowledgeRoot, directories: service.config.knowledgeDirectories, question: normalizedQuestion })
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
      const synthesize = wholeLibrary && service.config.knowledgeQaSynthesis && !hasChatSources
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
            result = await generate(focusedSources, focusedQuestions, preferred, Math.max(1000, Math.floor(service.config.suggestTimeoutMs * 0.6)))
          }
        }
        // Reassess coverage with complementary original records if one candidate cannot answer everything.
        if (!result || (!result.ok && (['no-evidence', 'partial-evidence', 'invalid-model-output'].includes(result.knowledgeStatus) ||
          result.knowledgeDiagnostic === 'model-timeout'))) {
          pending = waitForRefusal()
          if (pending) await pending
          if (!isCurrentRun()) return
          const remaining = service.config.suggestTimeoutMs - (performance.now() - startedAt)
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
            const saved = await saveKnowledgeQa({ root: service.config.knowledgeRoot, ...result.document })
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
    history = await service.buildHistory(record)
    pending = waitForRefusal()
    if (pending) await pending
    if (!isCurrentRun()) return
    const image = await service.buildImageBlocks(record, selection, llm)
    pending = waitForRefusal()
    if (pending) await pending
    if (!isCurrentRun()) return
    imageBlocks = image.blocks
    const prompt = buildSuggestPrompt({ record, history, selfName: service.state.selfName || '我',
      imageNote: image.note, imageCount: imageBlocks.length, maxReplies: service.config.multiSendMax })
    result = await generateSuggestion({ llm, selection, prompt, images: imageBlocks, timeoutMs: service.config.suggestTimeoutMs, signal: run.controller.signal })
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

  if (!manual && knowledge && service.config.knowledgeAutoReplyCorpId && !service.config.allowUnverifiedAutoReply &&
      !service.autoReplyBlocker(current, { skipDestination: true })) {
    await service.verifyKnowledgeRecipient(current)
    pending = waitForRefusal()
    if (pending) await pending
    if (!isCurrentRun()) return
  }
  const blocker = manual ? 'manual' : service.autoReplyBlocker(current)
  current.autoReplyDecision = blocker ? {
    code: blocker,
    ...(blocker === 'chat-history-incomplete' ? { reason: '钉钉聊天历史检索不完整，已转人工确认 / DingTalk history search is incomplete; manual review required' } : {}),
    threshold: service.config.minConfidence,
  } : null
  if (!blocker) {
    current.status = 'suggested'
    await service.scheduleAutomaticReply(current, { text: result.reply, imageCount: imageBlocks.length, replies: result.replies })
    if (!isCurrentRun()) return
    if (!current.reply?.ok && !current.autoReplyDecision) current.autoReplyDecision = { code: 'send-failed' }
  } else {
    const review = !manual && service.canAutoReply(current) && !service.autoReplyPolicy(current)
    current.status = review || (!result.ok && (knowledge || result.format === 'json-empty'))
      ? 'needs-human' : result.ok ? 'suggested' : 'failed'
    current.needsHuman = service.config.notifyModal && (review || (manual && result.format === 'json-empty'))
    if (manual || review) current.dismissed = false
    current.error = result.ok || result.format === 'json-empty' ? '' : result.reason
  }

  service.broadcast()
  service.saveState().catch(() => {})
}

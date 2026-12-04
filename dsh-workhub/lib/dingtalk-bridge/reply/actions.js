import { senderPolicyKey } from '../auto-reply-policy.js'

/** Dispatch state-changing reply controls while keeping HTTP service routing thin. */
export async function handleReplyAction(service, type, payload, asNumber) {
  switch (type) {
    case 'set-source-rejected': {
      if (!service.config.enabled || service.archiveLoading) return { ok: false, error: '收件箱不可用 / Inbox unavailable' }
      return service.setSourceRejected(payload)
    }

    case 'set-auto-reply': {
      const enabled = Boolean(payload.enabled)
      service.state.autoReply = enabled
      service.state.autoReplyTouched = true
      // Only messages arriving after this enable timestamp may be auto-sent.
      if (enabled) service.state.autoReplyAt = Date.now()
      if (!enabled) service.cancelPendingAutoReplies()
      service.broadcast()
      await service.saveState()
      return { ok: true }
    }

    case 'set-sender-auto-reply': {
      const record = service.findMessage(String(payload.id ?? ''))
      const key = senderPolicyKey(record)
      if (!key || typeof payload.enabled !== 'boolean') return { ok: false, error: '缺少可确认的发件人身份 / Sender identity unavailable' }
      const blocked = !payload.enabled
      const previous = service.senderReplyPolicies.get(key)
      if ((previous?.blocked ?? false) === blocked) return { ok: true }
      service.senderReplyPolicies.set(key, { blocked, changedAt: Date.now() })
      if (blocked) {
        for (const item of service.state.messages) {
          if (senderPolicyKey(item) === key) {
            item.autoCancelled = true
            service.cancelAutomaticReply(item)
          }
        }
      }
      service.broadcast()
      await service.saveState()
      return { ok: true }
    }

    case 'set-min-confidence': {
      const value = Math.round(asNumber(payload.value, service.config.minConfidence, 0.3, 1) * 100) / 100
      service.config.minConfidence = value
      service.broadcast()
      await service.saveState()
      return { ok: true }
    }

    case 'set-window-messages': {
      const size = Math.round(asNumber(payload.value, service.config.windowMessages, 2, 20))
      service.config.windowMessages = size
      service.config.contextMessages = size
      for (const [key, entries] of service.windows.entries()) service.windows.set(key, entries.slice(-size))
      service.broadcast()
      await service.saveState()
      return { ok: true }
    }

    case 'popup-shown': {
      const record = service.findMessage(String(payload.id ?? ''))
      return { ok: service.markPopupShown(record) }
    }

    case 'manual-intervention': {
      const record = service.findMessage(String(payload.id ?? ''))
      if (!record || !service.pendingPopups.has(record)) return { ok: false, error: '弹窗已关闭或消息不存在 / Popup closed or message not found' }
      if (record.reply?.ok || service.sendingReplies.has(record)) return { ok: false, error: '回复已发送或正在发送 / Reply already sent or in progress' }
      record.autoCancelled = true
      record.manualIntervention = true
      record.needsHuman = true
      record.autoReplyDecision = { code: 'manual-intervention', threshold: service.config.minConfidence }
      service.cancelAutomaticReply(record)
      const run = service.suggestionRuns.get(record)
      if (run) {
        run.controller?.abort()
        service.suggestionRuns.delete(record)
      }
      service.suggestQueue = service.suggestQueue.filter(id => id !== record.id)
      if (record.status === 'suggesting') record.status = record.suggestion?.ok ? 'suggested' : 'received'
      record.error = ''
      service.broadcast()
      await service.saveState().catch(() => {})
      return { ok: true }
    }

    case 'dismiss-popup': {
      const record = service.findMessage(String(payload.id ?? ''))
      if (record) {
        // Hiding a popup does not cancel the already scheduled automatic reply.
        service.pendingPopups.delete(record)
        service.broadcast()
      }
      return { ok: true }
    }

    case 'send-popup-reply':
    case 'send-reply': {
      const record = service.findMessage(String(payload.id ?? ''))
      if (!record) return { ok: false, error: '消息不存在' }
      if (service.sourceWorkBlocked(record)) return { ok: false, error: '此来源已拒收或正在保存拒收设置 / Source refused or refusal pending' }
      if (service.sendingReplies.has(record)) return { ok: false, error: '回复正在发送 / Reply is already sending' }
      if (type === 'send-popup-reply' && (!service.pendingPopups.has(record) || record.reply?.ok || record.reply?.duplicate || record.reply?.parts?.some(part => part.ok))) {
        return { ok: false, error: '此消息已处理或弹窗已关闭 / This message was handled or its popup was closed' }
      }
      const typed = String(payload.text ?? '').trim()
      const text = typed || String(record.suggestion?.text ?? '').trim()
      if (text === '') return { ok: false, error: '回复内容为空' }
      const replies = typed === '' && Array.isArray(record.suggestion?.replies) ? record.suggestion.replies : []
      // A deliberate manual send owns this message and prevents later auto-send duplicates.
      record.autoCancelled = true
      record.autoReplyDecision = { code: 'manual', threshold: service.config.minConfidence }
      service.cancelAutomaticReply(record)
      const ok = await service.deliver(record, text, { auto: false, replies })
      if (ok && type === 'send-popup-reply') {
        service.pendingPopups.delete(record)
        service.broadcast()
      }
      return { ok }
    }

    case 'regenerate': {
      const record = service.findMessage(String(payload.id ?? ''))
      if (!record) return { ok: false, error: '消息不存在' }
      if (record.manualIntervention) return { ok: false, error: '此消息已切换为人工介入 / Manual intervention is already active' }
      if (service.sourceWorkBlocked(record)) return { ok: false, error: '此来源已拒收或正在保存拒收设置 / Source refused or refusal pending' }
      record.suggestion = null
      await service.refreshSuggestion(record.id, { manual: true })
      return { ok: true }
    }

    default:
      return undefined
  }
}

export const POPUP_AUTO_REPLY_DELAY_MS = 2000

export function cancelAutomaticReply(service, record) {
  if (!record) return
  const timer = service.automaticReplyTimers.get(record)
  if (timer) {
    clearTimeout(timer)
    service.automaticReplyTimers.delete(record)
    service.automaticReplyTimerSet.delete(timer)
  }
  service.popupAutoReplyReady.delete(record)
  service.pendingAutomaticReplies.delete(record)
}

export function scheduleAutomaticReply(service, record, payload) {
  if (!record || record.autoCancelled || service.findMessage(record.id) !== record) return false
  service.popupAutoReplyReady.set(record, payload)
  service.pendingAutomaticReplies.add(record)
  const shownAt = service.popupShownAt.get(record)
  if (service.popupEligible.has(record) && !shownAt) {
    record.autoReplyDecision = { code: 'popup-delay', threshold: service.config.minConfidence }
    return true
  }
  const delay = service.popupEligible.has(record)
    ? Math.max(0, shownAt + POPUP_AUTO_REPLY_DELAY_MS - Date.now())
    : 0
  record.autoReplyDecision = delay > 0
    ? { code: 'popup-delay', threshold: service.config.minConfidence }
    : null
  if (delay === 0) return tryAutomaticReply(service, record, payload)
  const timer = setTimeout(() => {
    service.automaticReplyTimerSet.delete(timer)
    service.automaticReplyTimers.delete(record)
    tryAutomaticReply(service, record, payload).catch(() => {})
  }, delay)
  timer.unref?.()
  service.automaticReplyTimers.set(record, timer)
  service.automaticReplyTimerSet.add(timer)
  return true
}

export async function tryAutomaticReply(service, record, payload) {
  cancelAutomaticReply(service, record)
  if (payload.autoAck) service.autoAckSuggestions.add(record)
  try {
    if (record.autoCancelled || service.findMessage(record.id) !== record) return false
    const blocker = service.autoReplyBlocker(record)
    if (blocker) {
      record.autoReplyDecision = { code: blocker, threshold: service.config.minConfidence }
      record.status = 'suggested'
      service.broadcast()
      service.saveState().catch(() => {})
      return false
    }
    const sent = await service.deliver(record, payload.text, {
      auto: true, autoAck: payload.autoAck === true, imageCount: payload.imageCount, replies: payload.replies,
    })
    if (!sent && !record.autoReplyDecision) record.autoReplyDecision = { code: 'send-failed', threshold: service.config.minConfidence }
    service.broadcast()
    service.saveState().catch(() => {})
    return sent
  } finally {
    if (payload.autoAck) service.autoAckSuggestions.delete(record)
  }
}

export function markPopupShown(service, record) {
  if (!record || !service.popupEligible.has(record)) return false
  if (!service.popupShownAt.has(record)) service.popupShownAt.set(record, Date.now())
  const ready = service.popupAutoReplyReady.get(record)
  if (ready) scheduleAutomaticReply(service, record, ready)
  return true
}

export function cancelPendingAutoReplies(service) {
  let touched = 0
  for (const record of service.state.messages) {
    if (record.reply && record.reply.ok) continue
    const ready = service.popupAutoReplyReady.get(record)
    if (service.autoAckSuggestions.has(record) || ready?.autoAck === true) continue
    if (record.status === 'suggesting' || record.status === 'received' || record.status === 'sending' || service.pendingAutomaticReplies.has(record)) {
      record.autoCancelled = true
      record.needsHuman = false
      cancelAutomaticReply(service, record)
      if (record.status === 'sending') record.status = 'suggested'
      touched += 1
    }
  }
  return touched
}

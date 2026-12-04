export const SUGGEST_CONCURRENCY = 2

export function enqueueSuggestion(service, record) {
  if (!service.config.autoSuggest) {
    record.status = 'received'
    return
  }
  if (!service.suggestQueue.includes(record.id)) service.suggestQueue.push(record.id)
  pumpSuggestQueue(service)
}

export function pumpSuggestQueue(service) {
  while (service.suggestBusy < SUGGEST_CONCURRENCY && service.suggestQueue.length > 0) {
    const id = service.suggestQueue.shift()
    const record = service.findMessage(id)
    if (!record || record.suggestion !== null) continue
    service.suggestBusy += 1
    service.refreshSuggestion(id)
      .catch(() => {})
      .finally(() => {
        service.suggestBusy -= 1
        pumpSuggestQueue(service)
      })
  }
}

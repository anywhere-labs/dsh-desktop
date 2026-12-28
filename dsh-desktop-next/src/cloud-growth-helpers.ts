/**
 * Shared pure helpers for Tokens Anywhere cloud growth telemetry (sidebar control group
 * attribution & click tracking) and foreground window visibility gating (preventing
 * background/minimized windows from inflating popup or sidebar exposure UVs).
 * Pure TypeScript without Node built-in imports so both main and renderer bundles share it.
 */
import type { CloudExperimentDecision, CloudTelemetryEventInput } from './desktop-contract.ts'

export const TOKENS_ANYWHERE_EXPERIMENT_KEY = 'tokens_anywhere_growth'
export const OFFICIAL_TOKENS_ANYWHERE_CN_ORIGIN = 'https://tokens-anywhere.cn'
export const OFFICIAL_TOKENS_ANYWHERE_GLOBAL_ORIGIN = 'https://tokens-anywhere.com'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
const SIDEBAR_CLICK_DEDUP_MS = 3_000

/** Map an official Tokens Anywhere URL to its site key when known. */
export function classifyTokensAnywhereSite(rawUrl: string): 'cn' | 'global' | undefined {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.origin === OFFICIAL_TOKENS_ANYWHERE_CN_ORIGIN) return 'cn'
    if (parsed.origin === OFFICIAL_TOKENS_ANYWHERE_GLOBAL_ORIGIN) return 'global'
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Append missing DSH cloud experiment attribution query params (`from`, `ta_batch`, `ta_group`,
 * `ta_initial_site`, and optional `ta_attempt`) to an official Tokens Anywhere authorize URL
 * opened by the plugin, while preserving any existing attribution or PKCE parameters verbatim.
 */
export function appendCloudAttributionToAuthorizeUrl(
  rawUrl: string,
  decision: CloudExperimentDecision | undefined,
  options: { readonly allowLoopback?: boolean; readonly attemptId?: string } = {},
): string {
  if (!decision?.enabled) return rawUrl
  const batchId = typeof decision.batchId === 'string' ? decision.batchId.trim() : ''
  const groupId = typeof decision.groupId === 'string' ? decision.groupId.trim() : ''
  if (!batchId) return rawUrl
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return rawUrl
  }
  const site = classifyTokensAnywhereSite(rawUrl)
  const isAllowedLoopback = options.allowLoopback === true
    && parsed.protocol === 'http:'
    && LOOPBACK_HOSTS.has(parsed.hostname)
  if (site === undefined && !isAllowedLoopback) return rawUrl

  if (!parsed.searchParams.get('from')) parsed.searchParams.set('from', 'dsh')
  if (!parsed.searchParams.get('ta_batch')) parsed.searchParams.set('ta_batch', batchId)
  if (groupId && !parsed.searchParams.get('ta_group')) parsed.searchParams.set('ta_group', groupId)
  if (site && !parsed.searchParams.get('ta_initial_site')) parsed.searchParams.set('ta_initial_site', site)
  if (!parsed.searchParams.get('ta_attempt')) {
    const legacyAttemptId = parsed.searchParams.get('ta_attempt_id')?.trim()
    const fallbackAttemptId = typeof options.attemptId === 'string' ? options.attemptId.trim() : ''
    const attemptId = legacyAttemptId || fallbackAttemptId
    if (attemptId) parsed.searchParams.set('ta_attempt', attemptId)
  }
  return parsed.toString()
}

/**
 * Build a `dsh_ta_site_click` event when the sidebar control group initiates a Tokens Anywhere
 * sign-in through the plugin's native landing page (which does not route clicks through
 * `tokens-anywhere-growth.tsx`). Suppresses duplicates when the renderer already recorded a
 * `dsh_ta_site_click` within {@link SIDEBAR_CLICK_DEDUP_MS}.
 */
export function buildSidebarSignInClickEvent(input: {
  readonly decision: CloudExperimentDecision | undefined
  readonly authorizeUrl: string
  readonly lastRendererSiteClickAt: number
  readonly nowMs: number
  readonly allowLoopback?: boolean
  readonly attemptId?: string
}): CloudTelemetryEventInput | undefined {
  const { decision, authorizeUrl, lastRendererSiteClickAt, nowMs, allowLoopback = false } = input
  if (!decision?.enabled || decision.payload?.entryType !== 'sidebar') return undefined
  if (
    lastRendererSiteClickAt > 0
    && nowMs >= lastRendererSiteClickAt
    && nowMs - lastRendererSiteClickAt < SIDEBAR_CLICK_DEDUP_MS
  ) {
    return undefined
  }
  let site = classifyTokensAnywhereSite(authorizeUrl)
  if (site === undefined && allowLoopback) {
    try {
      const parsed = new URL(authorizeUrl)
      if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)) {
        const hint = parsed.searchParams.get('ta_initial_site') ?? parsed.searchParams.get('edition')
        site = hint === 'global' ? 'global' : 'cn'
      }
    } catch { /* ignore malformed URL */ }
  }
  if (site === undefined) return undefined
  const attemptId = typeof input.attemptId === 'string' ? input.attemptId.trim() : ''
  return {
    eventName: 'dsh_ta_site_click',
    ...(attemptId ? { attemptId } : {}),
    experimentKey: TOKENS_ANYWHERE_EXPERIMENT_KEY,
    batchId: decision.batchId,
    groupId: decision.groupId,
    site,
    props: {
      targetSite: site,
      triggerSource: 'sidebar',
    },
  }
}

export interface DocumentVisibilityLike {
  readonly visibilityState?: string
  readonly hasFocus?: () => boolean
}

/**
 * Authoritative foreground visibility check combining main-process BrowserWindow state
 * (`isVisible && !isMinimized && isFocused`) with DOM visibility and focus state.
 */
export function isWindowForegroundVisible(
  mainWindowVisible: boolean | undefined,
  doc?: DocumentVisibilityLike,
): boolean {
  if (mainWindowVisible === false) return false
  if (doc !== undefined) {
    if (typeof doc.visibilityState === 'string' && doc.visibilityState !== 'visible') return false
    if (typeof doc.hasFocus === 'function' && !doc.hasFocus()) return false
  }
  return true
}

/**
 * Cloud-driven Tokens Anywhere growth surfaces ("用户体验改进计划"): renders either a
 * non-intrusive dismissible Anywhere UI dialog (`entryType: 'modal'`) or a non-duplicate
 * left-sidebar entry (`entryType: 'sidebar'`), with optional bonus banner and one-click
 * plugin enable + sign-in.
 *
 * Built with Anywhere UI primitives (`@base-ui/react/dialog`, `@base-ui/react/button`,
 * `lucide-react`) and scoped monochrome tokens (`[data-anywhere-ui]`) with two-tier G2
 * corner geometry (`superellipse(1.35)` for cards/dialogs, `round` for pills/badges).
 *
 * UX guardrails:
 * - Never interrupts onboarding, account setup, recovery/safe mode, IME composition, or an already-open dialog.
 * - No local 30–60s client timer: popup triggering is fully driven by the User Experience Improvement
 *   Program cloud control plane (immediate when unscheduled, or strictly gated on cloud scheduled
 *   task rounds via `payload.schedule.triggerId`).
 * - Dismissible via dialog close / Escape / backdrop.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button as BaseButton } from '@base-ui/react/button'
import { Dialog as BaseDialog } from '@base-ui/react/dialog'
import { ArrowRightIcon, Loader2Icon, XIcon } from 'lucide-react'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { isWindowForegroundVisible } from '../cloud-growth-helpers.ts'
import { buildCloudModalImgSrcCsp, isAllowedCloudLinkUrl } from '../cloud-link-policy.ts'
import type {
  CloudBonusDecision,
  CloudExperimentDecision,
  CloudExperimentsSnapshot,
  CloudLocalizedCopy,
  CloudModalButton,
  CloudModalFooter,
  CloudModalSurface,
  CloudPopupScheduleDecision,
  CloudRewardDecision,
  CloudTokensGrowthPayload,
  DesktopCloudBridge,
} from '../desktop-contract.ts'
import { ONBOARDING_STYLE_ATTRIBUTE } from './onboarding-style-scope.ts'
import { TOKENS_ANYWHERE_WORDMARK_MASK_URI } from './tokens-anywhere-wordmark.ts'

const EXPERIMENT_KEY = 'tokens_anywhere_growth'
const TOKENS_ANYWHERE_PACKAGE = '@agents-anywhere/dsh-tokens-anywhere'
const TOKENS_ANYWHERE_PANEL_ID = 'tokens-anywhere' as MainPanelId
const GROWTH_PANEL_ID = 'desktop-next-tokens-anywhere-growth' as MainPanelId
const GROWTH_MODAL_ID = 'desktop-next-tokens-anywhere-growth-modal'
const SIGN_IN_ROUTE = '/api/tokens-anywhere/sign-in'
const STATE_ROUTE = '/api/tokens-anywhere/state'
const PLACEMENT_ROUTE = '/api/tokens-anywhere/placement'
const PLACEMENT_CHANGED_EVENT = 'tokens-anywhere:placement-changed'
const DEFAULT_COOLDOWN_HOURS = 0
const DEFAULT_POPUP_DELAY_MIN_MS = 20_000
const DEFAULT_POPUP_DELAY_MAX_MS = 30_000
const MAX_POPUP_DELAY_SECONDS = 600
const FAREWELL_AUTO_CLOSE_MS = 3_200
const FOREGROUND_SETTLE_MS = 300
const DIALOG_CLEAR_RETRY_MS = 1_000
const ENABLE_POLL_TIMEOUT_MS = 6_000
const ENABLE_POLL_INTERVAL_MS = 250
const SIGN_IN_POLL_INTERVAL_MS = 1_500
const SIGN_IN_POLL_MAX_MS = 5 * 60_000

interface TokensStatePayload {
  readonly state?: {
    readonly account?: { readonly displayName?: string }
  }
}

interface TokensPlacementReply {
  readonly result?: {
    readonly sidebar?: boolean
    readonly conversation?: boolean
    readonly writable?: boolean
  }
}

function notifyPlacementChanged(detail?: TokensPlacementReply['result']): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return
  window.dispatchEvent(new CustomEvent(PLACEMENT_CHANGED_EVENT, detail === undefined ? undefined : { detail }))
}

function localized(copy: CloudLocalizedCopy | undefined, zh: boolean, fallbackZh: string, fallbackEn: string): string {
  if (copy) {
    const picked = zh ? copy.zh : copy.en
    if (typeof picked === 'string' && picked.trim().length > 0) return picked.trim()
  }
  return zh ? fallbackZh : fallbackEn
}

function isDismissedWithinCooldown(
  dismissed: Readonly<Record<string, string>>,
  batchId: string | undefined,
  cooldownHours: number,
): boolean {
  if (!batchId) return false
  const stamp = dismissed[`${EXPERIMENT_KEY}:${batchId}`]
  if (!stamp) return false
  const ts = Date.parse(stamp)
  if (!Number.isFinite(ts)) return false
  const effectiveHours = typeof cooldownHours === 'number' && Number.isFinite(cooldownHours)
    ? Math.max(0, cooldownHours)
    : DEFAULT_COOLDOWN_HOURS
  // 0 means permanently suppressed for the entire active batch (this round of the experiment).
  if (effectiveHours <= 0) return true
  return Date.now() - ts < effectiveHours * 60 * 60 * 1000
}

function parseSchedule(raw: unknown): CloudPopupScheduleDecision | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  return {
    enabled: value.enabled === true,
    ...(typeof value.scheduleId === 'string' ? { scheduleId: value.scheduleId } : {}),
    ...(typeof value.triggerId === 'string' || value.triggerId === null ? { triggerId: value.triggerId } : {}),
    ...(typeof value.triggeredAt === 'string' || value.triggeredAt === null ? { triggeredAt: value.triggeredAt } : {}),
    ...(typeof value.expiresAt === 'string' || value.expiresAt === null ? { expiresAt: value.expiresAt } : {}),
    ...(typeof value.nextTriggerAt === 'string' || value.nextTriggerAt === null ? { nextTriggerAt: value.nextTriggerAt } : {}),
  }
}

function isScheduleTriggerActive(schedule: CloudPopupScheduleDecision | undefined, nowMs = Date.now()): boolean {
  if (!schedule?.enabled) return true
  if (typeof schedule.triggerId !== 'string' || schedule.triggerId.trim().length === 0) return false
  if (typeof schedule.expiresAt === 'string' && schedule.expiresAt.trim().length > 0) {
    const expiresMs = Date.parse(schedule.expiresAt)
    if (Number.isFinite(expiresMs) && nowMs >= expiresMs) return false
  }
  return true
}

function parseModalSurface(raw: unknown): CloudModalSurface | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const html = typeof value.html === 'string' ? value.html.trim() : ''
  const rawButtons = Array.isArray(value.buttons) ? value.buttons : []
  const buttons: CloudModalButton[] = []
  for (const item of rawButtons.slice(0, 4)) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const b = item as Record<string, unknown>
    const label = parseCopy(b.label)
    if (!label) continue
    const caption = parseCopy(b.caption)
    const variant = b.variant === 'primary' || b.variant === 'outline' || b.variant === 'secondary' ? b.variant : 'outline'
    const action = b.action === 'dismiss' ? 'dismiss' : 'redirect'
    const site = b.site === 'global' || b.site === 'cn' ? b.site : undefined
    const href = typeof b.href === 'string' && b.href.trim().length > 0 ? b.href.trim() : undefined
    buttons.push({
      label,
      ...(caption ? { caption } : {}),
      variant,
      action,
      ...(site ? { site } : {}),
      ...(href ? { href } : {}),
    })
  }
  if (!html && buttons.length === 0) return undefined
  const title = parseCopy(value.title)
  const height = typeof value.height === 'number' && Number.isFinite(value.height)
    ? Math.max(24, Math.min(560, Math.round(value.height)))
    : 28
  const width = typeof value.width === 'number' && Number.isFinite(value.width)
    ? Math.max(320, Math.min(640, Math.round(value.width)))
    : 440
  const buttonLayout = value.buttonLayout === 'stack' ? 'stack' : 'row'
  let footer: CloudModalFooter | undefined
  if (typeof value.footer === 'object' && value.footer !== null && !Array.isArray(value.footer)) {
    const f = value.footer as Record<string, unknown>
    const note = parseCopy(f.note)
    const prefix = parseCopy(f.prefix)
    const linkText = parseCopy(f.linkText)
    const suffix = parseCopy(f.suffix)
    const href = typeof f.href === 'string' && f.href.trim().length > 0 ? f.href.trim() : undefined
    if (note || prefix || linkText || suffix) {
      footer = {
        ...(note ? { note } : {}),
        ...(prefix ? { prefix } : {}),
        ...(linkText ? { linkText } : {}),
        ...(suffix ? { suffix } : {}),
        ...(href ? { href } : {}),
      }
    }
  }
  return {
    ...(title ? { title } : {}),
    html,
    height,
    width,
    buttonLayout,
    buttons,
    ...(footer ? { footer } : {}),
  }
}

function parseGrowthPayload(decision: CloudExperimentDecision | undefined): CloudTokensGrowthPayload | undefined {
  if (!decision?.enabled) return undefined
  const payload = decision.payload
  const entryType = payload.entryType === 'modal' || payload.entryType === 'sidebar' || payload.entryType === 'none'
    ? payload.entryType
    : undefined
  const dismissCooldownHours = typeof payload.dismissCooldownHours === 'number' && Number.isFinite(payload.dismissCooldownHours)
    ? Math.max(0, payload.dismissCooldownHours)
    : DEFAULT_COOLDOWN_HOURS
  const popupDelaySeconds = typeof payload.popupDelaySeconds === 'number' && Number.isFinite(payload.popupDelaySeconds)
    ? Math.max(0, Math.min(MAX_POPUP_DELAY_SECONDS, payload.popupDelaySeconds))
    : undefined
  const sidebarLabel = parseCopy(payload.sidebarLabel)
  const bonus = parseBonus(payload.bonus)
  const reward = parseReward(payload.reward)
  const schedule = parseSchedule(payload.schedule)
  const modal = parseModalSurface(payload.modal)
  return {
    entryType,
    dismissCooldownHours,
    ...(popupDelaySeconds !== undefined ? { popupDelaySeconds } : {}),
    sidebarLabel,
    bonus,
    ...(reward ? { reward } : {}),
    schedule,
    ...(modal ? { modal } : {}),
  }
}

function parseReward(raw: unknown): CloudRewardDecision | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  return {
    ...(typeof value.type === 'string' ? { type: value.type } : {}),
    enabled: value.enabled === true,
    ...(typeof value.ticket === 'string' && value.ticket.trim().length > 0 ? { ticket: value.ticket.trim() } : {}),
  }
}

function parseCopy(raw: unknown): CloudLocalizedCopy | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  if (typeof value.zh !== 'string' || typeof value.en !== 'string') return undefined
  return { zh: value.zh, en: value.en }
}

function parseBonus(raw: unknown): CloudBonusDecision | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  return {
    enabled: value.enabled === true,
    ...(typeof value.amount === 'string' ? { amount: value.amount } : {}),
    ...(typeof value.currency === 'string' ? { currency: value.currency } : {}),
    exhausted: value.exhausted === true,
    onExhausted: value.onExhausted === 'pause_experiment' ? 'pause_experiment' : 'fallback_no_bonus',
    ...(parseCopy(value.badge) ? { badge: parseCopy(value.badge) } : {}),
    ...(parseCopy(value.headline) ? { headline: parseCopy(value.headline) } : {}),
    ...(typeof value.bonusSig === 'string' ? { bonusSig: value.bonusSig } : {}),
  }
}

async function probeTokensAnywhereState(): Promise<{ reachable: boolean; signedIn: boolean }> {
  try {
    const response = await fetch(STATE_ROUTE, { cache: 'no-store' })
    if (!response.ok) return { reachable: false, signedIn: false }
    const data = await response.json() as TokensStatePayload
    return { reachable: true, signedIn: data.state?.account !== undefined }
  } catch {
    return { reachable: false, signedIn: false }
  }
}

async function waitForTokensAnywhereReady(): Promise<boolean> {
  const deadline = Date.now() + ENABLE_POLL_TIMEOUT_MS
  while (Date.now() < deadline) {
    const probe = await probeTokensAnywhereState()
    if (probe.reachable) return true
    await new Promise<void>(resolve => { setTimeout(resolve, ENABLE_POLL_INTERVAL_MS) })
  }
  return false
}

async function ensureTokensAnywherePluginReady(ctx: Context): Promise<{
  reachable: boolean
  signedIn: boolean
  autoEnabledPlugin: boolean
}> {
  const probe = await probeTokensAnywhereState()
  if (probe.reachable) {
    return { reachable: true, signedIn: probe.signedIn, autoEnabledPlugin: false }
  }
  const pluginManager = (ctx as unknown as {
    remote?: { pluginManager?: { setBundleEnabled?: (name: string, enabled: boolean) => Promise<unknown> } }
  }).remote?.pluginManager
  if (typeof pluginManager?.setBundleEnabled !== 'function') {
    return { reachable: false, signedIn: false, autoEnabledPlugin: false }
  }
  await pluginManager.setBundleEnabled(TOKENS_ANYWHERE_PACKAGE, true)
  const ready = await waitForTokensAnywhereReady()
  if (!ready) return { reachable: false, signedIn: false, autoEnabledPlugin: true }
  const after = await probeTokensAnywhereState()
  return { reachable: after.reachable, signedIn: after.signedIn, autoEnabledPlugin: true }
}

function createAttemptId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

/**
 * Determine whether a modal site button carries a bonus accept ticket:
 * - When `btn.href` points to `/experiments/accept`, extract its `ticket` query parameter.
 * - When `btn.href` is a direct site URL (no `/experiments/accept`), treat it as a no-bonus button.
 * - When `btn.href` is absent, fall back to the active payload reward ticket.
 */
function extractAcceptTicketFromButton(
  btn: CloudModalButton,
  payload: CloudTokensGrowthPayload,
): string | undefined {
  if (btn.href) {
    try {
      const parsed = new URL(btn.href)
      if (parsed.pathname.replace(/\/+$/u, '').endsWith('/experiments/accept')) {
        return parsed.searchParams.get('ticket')?.trim() || undefined
      }
      return undefined
    } catch {
      return undefined
    }
  }
  if (payload.reward?.enabled && payload.reward.ticket) return payload.reward.ticket
  if (payload.bonus?.enabled && !payload.bonus.exhausted && payload.bonus.bonusSig) return payload.bonus.bonusSig
  return undefined
}

function openTokensAnywherePluginConfig(ctx: Context): void {
  const nav = (ctx as unknown as {
    pluginNavigation?: { openBundle?: (packageName: string) => void }
  }).pluginNavigation
  if (typeof nav?.openBundle === 'function') {
    nav.openBundle(TOKENS_ANYWHERE_PACKAGE)
    return
  }
  ctx.layout.selectPanel('plugins' as MainPanelId)
}

function isOnboardingOverlayActive(): boolean {
  return typeof document !== 'undefined' && document.documentElement.hasAttribute(ONBOARDING_STYLE_ATTRIBUTE)
}

function hasOtherDialogOpen(): boolean {
  return typeof document !== 'undefined' && document.querySelector('[role="dialog"]') !== null
}

const ANYWHERE_UI_STYLE_ID = 'dsh-anywhere-ui-growth-styles'
const ANYWHERE_UI_STYLES = `
/* Scoped Anywhere UI tokens & primitives (calm monochrome, pure round capsules, strict 12/14/16/18px scale). */
[data-anywhere-ui] {
  --au-font-sans: "HarmonyOS Sans SC", "SF Pro Text", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --au-font-display: "HarmonyOS Sans SC", "SF Pro Display", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  --au-font-mono: ui-monospace, "SF Mono", "JetBrains Mono", Consolas, Menlo, monospace;
  --au-background: oklch(1 0 0);
  --au-foreground: oklch(0.145 0 0);
  --au-foreground-secondary: oklch(0.4 0 0);
  --au-card: #f3f3f3;
  --au-popover: oklch(1 0 0);
  --au-popover-foreground: oklch(0.145 0 0);
  --au-secondary: #ececec;
  --au-secondary-foreground: oklch(0.205 0 0);
  --au-muted: #ececec;
  --au-muted-foreground: #666666;
  --au-surface-raised: #f3f3f3;
  --au-surface-hover: #e4e4e4;
  --au-destructive: oklch(0.55 0.245 27.325);
  --au-border: rgb(0 0 0 / 8%);
  --au-border-strong: rgb(0 0 0 / 16%);
  --au-ring: oklch(0.708 0 0);
  --au-dialog-ring: rgb(0 0 0 / 6%);
  --au-backdrop: rgb(0 0 0 / 28%);
  --au-badge-on-primary: rgb(255 255 255 / 18%);
  font-family: var(--au-font-sans);
  color: var(--au-foreground);
  -webkit-font-smoothing: antialiased;
}

/* Override DSH global corner-shape: superellipse(1.5) so dialog corners and full-round pills keep smooth circular arcs. */
[data-anywhere-ui],
[data-anywhere-ui] *,
[data-anywhere-ui] *::before,
[data-anywhere-ui] *::after {
  corner-shape: round;
}

body[data-ds-dark-theme] [data-anywhere-ui],
.dark [data-anywhere-ui] {
  --au-background: #000000;
  --au-foreground: #ffffff;
  --au-foreground-secondary: #b5b5b5;
  --au-card: #222222;
  --au-popover: #191919;
  --au-popover-foreground: #ffffff;
  --au-secondary: #262626;
  --au-secondary-foreground: #ffffff;
  --au-muted: #242424;
  --au-muted-foreground: #929292;
  --au-surface-raised: #242424;
  --au-surface-hover: #2c2c2c;
  --au-destructive: oklch(0.704 0.191 22.216);
  --au-border: rgb(255 255 255 / 10%);
  --au-border-strong: rgb(255 255 255 / 18%);
  --au-ring: #929292;
  --au-dialog-ring: rgb(255 255 255 / 10%);
  --au-backdrop: rgb(0 0 0 / 56%);
  --au-badge-on-primary: rgb(0 0 0 / 10%);
}

[data-anywhere-ui][data-slot="dialog-overlay"] {
  position: fixed;
  inset: 0;
  z-index: 1000;
  background: var(--au-backdrop);
  backdrop-filter: blur(3px);
  animation: auFadeIn 140ms ease-out;
}

[data-anywhere-ui][data-slot="dialog-content"] {
  box-sizing: border-box;
  position: fixed;
  top: 50%;
  left: 50%;
  z-index: 1001;
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: min(calc(100% - 2rem), 26rem);
  padding: 20px 22px 18px;
  transform: translate(-50%, -50%);
  border-radius: 22px;
  background: var(--au-popover);
  color: var(--au-popover-foreground);
  box-shadow: 0 20px 60px rgb(0 0 0 / 18%), 0 0 0 1px var(--au-dialog-ring);
  outline: none;
  font-size: 14px;
  line-height: 1.5;
  animation: auDialogIn 160ms cubic-bezier(0.16, 1, 0.3, 1);
}

.auDialogHeaderRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

[data-anywhere-ui][data-slot="dialog-content"].auCloudModalDialog {
  gap: 24px;
  padding: 40px 44px 32px;
  border-radius: 28px;
}

[data-anywhere-ui][data-slot="dialog-content"].auCloudModalDialog.auCloudModalDialogTitleless {
  padding-top: 44px;
}

.auDialogHeaderRowTitleless {
  position: absolute;
  top: 18px;
  right: 18px;
  z-index: 2;
}

.auDialogHeaderRowTitleless .auDialogCloseBtn {
  margin-right: 0;
  width: 36px;
  height: 36px;
}

[data-anywhere-ui] [data-slot="dialog-title"] {
  margin: 0;
  font-family: var(--au-font-display);
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
  letter-spacing: -0.01em;
  color: var(--au-foreground);
}

.auDialogCloseBtn {
  flex: none;
  margin-right: -6px;
}

/* Anywhere UI Button primitives (@base-ui/react/button) */
[data-anywhere-ui] [data-slot="button"] {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  border: 1px solid transparent;
  background-clip: padding-box;
  font-family: inherit;
  font-size: 14px;
  font-weight: 500;
  line-height: 1.4;
  text-align: left;
  cursor: pointer;
  user-select: none;
  outline: none;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease, opacity 140ms ease, transform 80ms ease;
}

[data-anywhere-ui] [data-slot="button"]:focus-visible {
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--au-ring) 45%, transparent);
}

[data-anywhere-ui] [data-slot="button"]:active:not(:disabled) {
  transform: translateY(1px);
}

[data-anywhere-ui] [data-slot="button"]:disabled {
  pointer-events: none;
  opacity: 0.5;
}

[data-anywhere-ui] [data-slot="button"][data-variant="default"] {
  background: var(--au-foreground);
  color: var(--au-background);
}

[data-anywhere-ui] [data-slot="button"][data-variant="default"]:hover:not(:disabled) {
  opacity: 0.86;
}

[data-anywhere-ui] [data-slot="button"][data-variant="outline"] {
  border-color: var(--au-border-strong);
  background: transparent;
  color: var(--au-foreground);
}

[data-anywhere-ui] [data-slot="button"][data-variant="outline"]:hover:not(:disabled) {
  background: var(--au-surface-raised);
}

[data-anywhere-ui] [data-slot="button"][data-variant="secondary"] {
  background: var(--au-secondary);
  color: var(--au-secondary-foreground);
}

[data-anywhere-ui] [data-slot="button"][data-variant="secondary"]:hover:not(:disabled) {
  background: var(--au-surface-hover);
}

[data-anywhere-ui] [data-slot="button"][data-variant="ghost"] {
  background: transparent;
  color: var(--au-muted-foreground);
}

[data-anywhere-ui] [data-slot="button"][data-variant="ghost"]:hover:not(:disabled) {
  background: var(--au-muted);
  color: var(--au-foreground);
}

[data-anywhere-ui] [data-slot="button"][data-size="default"] {
  height: 36px;
  padding: 0 16px;
  border-radius: 9999px;
}

[data-anywhere-ui] [data-slot="button"][data-size="sm"] {
  height: 32px;
  padding: 0 14px;
  border-radius: 9999px;
}

[data-anywhere-ui] [data-slot="button"][data-size="icon-sm"] {
  width: 32px;
  height: 32px;
  padding: 0;
  border-radius: 9999px;
}

/* Anywhere UI Badge primitive */
[data-anywhere-ui] [data-slot="badge"] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 20px;
  padding: 0 8px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
}

/* Growth Picker layout (left-aligned editorial rail, borderless entitlement card, action rows) */
.auGrowthBody {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.auGrowthBonusCard {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 13px 16px;
  border-radius: 14px;
  background: var(--au-card);
  text-align: left;
}

.auGrowthBonusText {
  margin: 0;
  font-size: 13px;
  font-weight: 400;
  line-height: 1.45;
  color: var(--au-foreground-secondary);
}

.auGrowthThanks {
  margin: 0;
  font-size: 13px;
  font-weight: 400;
  line-height: 1.5;
  text-align: left;
  color: var(--au-foreground-secondary);
}

.auGrowthBonusAmount {
  flex: none;
  font-family: var(--au-font-display);
  font-size: 20px;
  font-weight: 600;
  line-height: 1.1;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
  color: var(--au-foreground);
}

.auGrowthSites {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

[data-anywhere-ui] [data-slot="button"].auGrowthSitePill {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  height: auto;
  padding: 13px 16px;
  border-radius: 14px;
  text-align: left;
}

.auGrowthSiteText {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  min-width: 0;
}

.auGrowthSiteTitle {
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
}

.auGrowthSiteCaption {
  font-size: 12px;
  font-weight: 400;
  line-height: 1.4;
  text-align: left;
}

.auGrowthSiteGlobal .auGrowthSiteCaption {
  color: color-mix(in srgb, var(--au-background) 72%, transparent);
}

.auGrowthSiteCn .auGrowthSiteCaption {
  color: var(--au-muted-foreground);
}

.auGrowthSiteAction {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: transform 140ms ease, color 140ms ease;
}

.auGrowthSiteGlobal .auGrowthSiteAction {
  color: color-mix(in srgb, var(--au-background) 68%, transparent);
}

.auGrowthSiteGlobal:hover:not(:disabled) .auGrowthSiteAction {
  color: var(--au-background);
  transform: translateX(2px);
}

.auGrowthSiteCn .auGrowthSiteAction {
  color: var(--au-muted-foreground);
}

.auGrowthSiteCn:hover:not(:disabled) .auGrowthSiteAction {
  color: var(--au-foreground);
  transform: translateX(2px);
}

[data-anywhere-ui] [data-slot="button"].auGrowthAccountBtn {
  width: 100%;
  height: 40px;
  padding: 0 16px;
  border-radius: 14px;
  justify-content: space-between;
}

.auGrowthStatus {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  text-align: left;
  color: var(--au-muted-foreground);
}

.auGrowthError {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  text-align: left;
  color: var(--au-destructive);
}

.auCloudModalBody {
  display: flex;
  flex-direction: column;
  gap: 26px;
}

.auCloudModalIframe {
  display: block;
  width: 100%;
  border: 0;
  background: transparent;
}

.auCloudModalButtons {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
}

.auCloudModalButtonsRow {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.auCloudModalBtnCol {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

[data-anywhere-ui] [data-slot="button"].auCloudModalBtnPill {
  width: 100%;
  height: 44px;
  padding: 0 18px;
  border-radius: 9999px;
  justify-content: center;
  white-space: nowrap;
}

[data-anywhere-ui] [data-slot="button"].auCloudModalBtnSplit {
  width: 100%;
  height: 48px;
  padding: 0 20px;
  border-radius: 16px;
  justify-content: space-between;
  gap: 12px;
  white-space: nowrap;
}

[data-anywhere-ui] [data-slot="button"].auCloudModalBtnSplitCenter {
  justify-content: center;
}

.auCloudModalBtnSplitLabel {
  flex: none;
  font-size: 15px;
  font-weight: 500;
  line-height: 1.3;
}

.auCloudModalBtnSplitCaption {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 13px;
  font-weight: 400;
  line-height: 1.3;
  color: var(--au-muted-foreground);
}

[data-anywhere-ui] [data-slot="button"][data-variant="default"] .auCloudModalBtnSplitCaption {
  color: color-mix(in srgb, var(--au-background) 70%, transparent);
}

[data-anywhere-ui] [data-slot="button"].auCloudModalBtnSplit[data-variant="outline"]:hover:not(:disabled),
[data-anywhere-ui] [data-slot="button"].auCloudModalBtnSplit[data-variant="outline"]:focus-visible:not(:disabled),
[data-anywhere-ui] [data-slot="button"].auCloudModalBtnSplit[data-variant="outline"]:active:not(:disabled) {
  background: var(--au-foreground);
  border-color: var(--au-foreground);
  color: var(--au-background);
}

[data-anywhere-ui] [data-slot="button"].auCloudModalBtnSplit[data-variant="outline"]:hover:not(:disabled) .auCloudModalBtnSplitCaption,
[data-anywhere-ui] [data-slot="button"].auCloudModalBtnSplit[data-variant="outline"]:focus-visible:not(:disabled) .auCloudModalBtnSplitCaption,
[data-anywhere-ui] [data-slot="button"].auCloudModalBtnSplit[data-variant="outline"]:active:not(:disabled) .auCloudModalBtnSplitCaption {
  color: color-mix(in srgb, var(--au-background) 70%, transparent);
}

.auCloudModalBtnCaption {
  margin: 0;
  font-size: 12px;
  font-weight: 400;
  line-height: 1.4;
  text-align: center;
  color: var(--au-muted-foreground);
}

.auCloudModalFooter {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding-top: 2px;
  font-size: 12px;
  line-height: 1.5;
  text-align: center;
  color: var(--au-muted-foreground);
}

.auCloudModalFooterNote {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--au-muted-foreground);
}

.auGrowthFooter {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  padding-top: 12px;
  border-top: 1px solid var(--au-border);
  font-size: 12px;
  line-height: 1.5;
  text-align: left;
  color: var(--au-muted-foreground);
}

.auGrowthFooterLink {
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
  color: inherit;
  font: inherit;
  text-decoration: underline;
  text-underline-offset: 3px;
  text-decoration-color: color-mix(in srgb, currentColor 45%, transparent);
  transition: color 120ms ease;
}

.auGrowthFooterLink:hover {
  color: var(--au-foreground);
  text-decoration-color: currentColor;
}

.auGrowthConnected {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.auGrowthConnectedText {
  margin: 0;
  font-size: 14px;
  line-height: 1.6;
  color: var(--au-foreground);
}

.auGrowthConnectedActions {
  display: flex;
  justify-content: flex-end;
}

.auGrowthStandalone {
  display: flex;
  justify-content: center;
  height: 100%;
  overflow: auto;
  padding: 48px 24px;
}

.auGrowthStandaloneCard {
  width: 100%;
  max-width: 26rem;
  align-self: flex-start;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 20px 22px 18px;
  border-radius: 22px;
  background: var(--au-popover);
  box-shadow: 0 0 0 1px var(--au-dialog-ring);
}

.auCloseStageBody {
  display: flex;
  flex-direction: column;
  gap: 16px;
  animation: auFadeIn 140ms ease-out;
}

.auCloseStageText {
  margin: 0;
  font-size: 14px;
  font-weight: 400;
  line-height: 1.6;
  color: var(--au-foreground-secondary);
}

.auCloseStageActions {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.auCloseStageActionsSingle {
  display: flex;
  justify-content: flex-end;
}

[data-anywhere-ui] [data-slot="button"].auCloseStageBtn {
  width: 100%;
  height: 40px;
  padding: 0 16px;
  border-radius: 9999px;
  justify-content: center;
  white-space: nowrap;
}

[data-anywhere-ui] [data-slot="button"].auCloseStageBtnCompact {
  min-width: 96px;
  height: 36px;
  padding: 0 18px;
  border-radius: 9999px;
  justify-content: center;
  white-space: nowrap;
}

.auSrOnly {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.auSpin {
  animation: auSpin 900ms linear infinite;
}

@keyframes auSpin {
  to { transform: rotate(360deg); }
}

@keyframes auFadeIn {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes auDialogIn {
  from { opacity: 0; transform: translate(-50%, -48%) scale(0.97); }
  to { opacity: 1; transform: translate(-50%, -50%) scale(1); }
}

@media (prefers-reduced-motion: reduce) {
  [data-anywhere-ui][data-slot="dialog-overlay"],
  [data-anywhere-ui][data-slot="dialog-content"],
  .auSpin {
    animation: none;
  }
}
`

function ensureAnywhereUiStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(ANYWHERE_UI_STYLE_ID)) return
  const style = document.createElement('style')
  style.id = ANYWHERE_UI_STYLE_ID
  style.textContent = ANYWHERE_UI_STYLES
  document.head.append(style)
}

const BONUS_AMOUNT_PATTERN = /((?:¥|￥|\$)\s*\d+(?:\.\d+)?|\b(?:CNY|USD)\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:元|美元))/iu

function splitBonusHeadline(headline: string): { label: string; amount?: string } {
  const match = BONUS_AMOUNT_PATTERN.exec(headline)
  if (!match || match.index === undefined) return { label: headline }
  const amount = match[0].trim()
  const before = headline.slice(0, match.index).replace(/\s+$/u, '')
  const after = headline.slice(match.index + match[0].length).replace(/^\s+/u, '')
  const needsSpace = /[A-Za-z0-9—–-]$/u.test(before) && /^[A-Za-z0-9]/u.test(after)
  const label = `${before}${needsSpace ? ' ' : ''}${after}`
    .replace(/\s*[—–-]\s*$/u, '')
    .replace(/\s{2,}/gu, ' ')
    .trim()
  return { label: label || headline, amount }
}

function GrowthGlyph({ size }: { size: number; active: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3.4 4.1L7.0 7.45L3.4 10.8" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="6.0" y="11.6" width="7.2" height="1.65" rx="0.8" fill="currentColor" />
    </svg>
  )
}

interface GrowthPickerProps {
  ctx: Context
  cloud: DesktopCloudBridge
  snapshot: CloudExperimentsSnapshot
  decision: CloudExperimentDecision
  payload: CloudTokensGrowthPayload
  zh: boolean
  signedIn?: boolean
  triggerSource: 'modal' | 'sidebar'
  onSignedIn: () => void
  onClose?: () => void
}

function TokensAnywhereGrowthPicker({
  ctx, cloud, snapshot, decision, payload, zh, signedIn = false, triggerSource, onSignedIn, onClose,
}: GrowthPickerProps) {
  const t = (cn: string, en: string): string => zh ? cn : en
  const [busySite, setBusySite] = useState<'global' | 'cn' | null>(null)
  const [waitingBrowser, setWaitingBrowser] = useState(false)
  const [pollTimedOut, setPollTimedOut] = useState(false)
  const [connected, setConnected] = useState(false)
  const [error, setError] = useState('')
  const pollRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined)

  useEffect(() => {
    ensureAnywhereUiStyles()
  }, [])

  useEffect(() => () => {
    if (pollRef.current !== undefined) clearInterval(pollRef.current)
  }, [])

  const bonus = payload.bonus
  const showBonus = bonus?.enabled === true && !bonus.exhausted
  const bonusHeadline = showBonus
    ? localized(
      bonus.headline,
      zh,
      bonus.amount ? `感谢使用 DSH Desktop，赠您 ¥${bonus.amount} 额度` : '感谢使用 DSH Desktop，赠您体验额度',
      bonus.amount ? `Thanks for using DSH — ${bonus.currency === 'USD' ? '$' : '¥'}${bonus.amount} credit on us` : 'Thanks for using DSH — trial credit on us',
    )
    : undefined

  const startSignIn = useCallback(async (edition: 'global' | 'cn') => {
    setBusySite(edition)
    setError('')
    setPollTimedOut(false)
    const attemptId = createAttemptId()

    try {
      const ready = await ensureTokensAnywherePluginReady(ctx)
      if (!signedIn && ready.signedIn) {
        setConnected(true)
        onSignedIn()
        return
      }
      if (!ready.reachable) {
        throw new Error(
          ready.autoEnabledPlugin
            ? t('Tokens Anywhere 插件正在初始化，请稍后重试。', 'Tokens Anywhere is still initializing. Please try again in a moment.')
            : t('请先在插件页启用 Tokens Anywhere 插件。', 'Please enable Tokens Anywhere in the Plugins page first.'),
        )
      }

      let redeemCode: string | null = null
      if (triggerSource === 'modal' && showBonus && cloud.acceptBonus) {
        const ticket = payload.reward?.ticket ?? bonus?.bonusSig
        if (ticket) {
          const accepted = await cloud.acceptBonus(ticket, edition)
          redeemCode = accepted.redeemCode
        }
      }

      cloud.track({
        eventName: 'dsh_ta_site_click',
        attemptId,
        experimentKey: EXPERIMENT_KEY,
        batchId: decision.batchId,
        groupId: decision.groupId,
        site: edition,
        props: {
          targetSite: edition,
          isCustomOrigin: false,
          autoEnabledPlugin: ready.autoEnabledPlugin,
          triggerSource,
          bonusEnabled: triggerSource === 'modal' ? Boolean(redeemCode) : showBonus,
        },
      })

      const authorizeParams: Record<string, string> | undefined = snapshot.enabled || triggerSource === 'modal'
        ? {
          ta_attempt: attemptId,
          ta_attempt_id: attemptId,
          utm_source: 'dsh_desktop',
          ...(triggerSource === 'modal' ? { ta_trigger: 'modal' } : {}),
          ...(decision.batchId ? { ta_batch: decision.batchId } : {}),
          ...(decision.groupId ? { ta_group: decision.groupId } : {}),
          ...(redeemCode ? { ta_redeem_code: redeemCode } : {}),
        }
        : undefined

      const body = { edition, ...(authorizeParams ? { authorizeParams } : {}) }

      const response = await fetch(SIGN_IN_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        throw new Error(t('无法发起登录，请检查网络或稍后重试。', 'Could not start sign-in. Check your network and try again.'))
      }

      setWaitingBrowser(true)
      const deadline = Date.now() + SIGN_IN_POLL_MAX_MS
      if (pollRef.current !== undefined) clearInterval(pollRef.current)
      pollRef.current = setInterval(() => {
        if (Date.now() > deadline) {
          if (pollRef.current !== undefined) {
            clearInterval(pollRef.current)
            pollRef.current = undefined
          }
          setWaitingBrowser(false)
          setPollTimedOut(true)
          return
        }
        void probeTokensAnywhereState().then(next => {
          if (!next.signedIn) return
          if (pollRef.current !== undefined) {
            clearInterval(pollRef.current)
            pollRef.current = undefined
          }
          setWaitingBrowser(false)
          setConnected(true)
          onSignedIn()
        })
      }, SIGN_IN_POLL_INTERVAL_MS)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusySite(null)
    }
  }, [bonus?.bonusSig, cloud, ctx, decision.batchId, decision.groupId, onSignedIn, payload.reward?.ticket, showBonus, signedIn, snapshot.enabled, t, triggerSource])

  if (connected) {
    return (
      <div className="auGrowthConnected" data-tokens-growth-connected="">
        <p className="auGrowthConnectedText">
          {t('已成功连接 Tokens Anywhere，可用模型路由已自动配置。', 'Connected to Tokens Anywhere. Available model routes are ready to use.')}
        </p>
        <div className="auGrowthConnectedActions">
          <BaseButton
            data-slot="button"
            data-variant="default"
            data-size="default"
            onClick={() => {
              ctx.layout.selectPanel(TOKENS_ANYWHERE_PANEL_ID)
              onClose?.()
            }}
          >
            {t('打开 Tokens Anywhere', 'Open Tokens Anywhere')}
          </BaseButton>
        </div>
      </div>
    )
  }

  const bonusParts = bonusHeadline ? splitBonusHeadline(bonusHeadline) : undefined

  return (
    <div className="auGrowthBody" data-tokens-growth-picker="">
      {showBonus && bonusParts ? (
        <div className="auGrowthBonusCard" data-au-card="" data-tokens-growth-bonus="">
          <p className="auGrowthBonusText">{bonusParts.label}</p>
          {bonusParts.amount && (
            <strong className="auGrowthBonusAmount" data-tokens-growth-bonus-amount="">
              {bonusParts.amount}
            </strong>
          )}
        </div>
      ) : (
        <p className="auGrowthThanks" data-tokens-growth-thanks="">
          {t('选择站点登录，免配置使用主流模型。', 'Choose a site to sign in and use leading models with zero setup.')}
        </p>
      )}

      <div className="auGrowthSites">
        <BaseButton
          data-slot="button"
          data-variant="default"
          className="auGrowthSitePill auGrowthSiteGlobal"
          disabled={busySite !== null}
          data-tokens-growth-site="global"
          onClick={() => { void startSignIn('global') }}
        >
          <span className="auGrowthSiteText">
            <span className="auGrowthSiteTitle">
              {busySite === 'global' ? t('正在连接国际站…', 'Connecting…') : t('国际站', 'International')}
            </span>
            <span className="auGrowthSiteCaption" data-tokens-growth-global-notice="">
              {t('支持国际顶尖模型', 'Supports global frontier models')}
            </span>
          </span>
          <span className="auGrowthSiteAction" aria-hidden="true">
            {busySite === 'global' ? <Loader2Icon size={15} className="auSpin" /> : <ArrowRightIcon size={15} strokeWidth={1.75} />}
          </span>
        </BaseButton>

        <BaseButton
          data-slot="button"
          data-variant="outline"
          className="auGrowthSitePill auGrowthSiteCn"
          disabled={busySite !== null}
          data-tokens-growth-site="cn"
          onClick={() => { void startSignIn('cn') }}
        >
          <span className="auGrowthSiteText">
            <span className="auGrowthSiteTitle">
              {busySite === 'cn' ? t('正在连接中国站…', 'Connecting…') : t('中国站', 'China site')}
            </span>
            <span className="auGrowthSiteCaption" data-tokens-growth-cn-notice="">
              {t('支持国内主流模型', 'Supports China leading models')}
            </span>
          </span>
          <span className="auGrowthSiteAction" aria-hidden="true">
            {busySite === 'cn' ? <Loader2Icon size={15} className="auSpin" /> : <ArrowRightIcon size={15} strokeWidth={1.75} />}
          </span>
        </BaseButton>

        {signedIn && (
          <BaseButton
            data-slot="button"
            data-variant="secondary"
            data-size="default"
            className="auGrowthAccountBtn"
            data-tokens-growth-open-account=""
            onClick={() => {
              ctx.layout.selectPanel(TOKENS_ANYWHERE_PANEL_ID)
              onClose?.()
            }}
          >
            <span>{t('查看账户与额度', 'View account & credit')}</span>
            <ArrowRightIcon size={14} strokeWidth={1.75} aria-hidden="true" />
          </BaseButton>
        )}
      </div>

      {waitingBrowser && (
        <p className="auGrowthStatus" role="status">
          {t('已在浏览器打开授权页，完成登录后将自动同步配置。', 'Browser sign-in opened. Configuration will sync automatically once complete.')}
        </p>
      )}

      {pollTimedOut && (
        <p className="auGrowthStatus" role="status">
          {t('尚未检测到登录完成，如已关闭浏览器可重新点击上方站点。', 'Sign-in has not completed yet. Click a site above to try again if you closed the browser.')}
        </p>
      )}

      {error && (
        <p className="auGrowthError" role="alert">
          {error}
        </p>
      )}

      <div className="auGrowthFooter">
        <span>
          {t('来自 ', 'From ')}
          <button
            type="button"
            className="auGrowthFooterLink"
            data-tokens-growth-plugin-link=""
            onClick={() => {
              onClose?.()
              openTokensAnywherePluginConfig(ctx)
            }}
          >
            Tokens Anywhere
          </button>
        </span>
      </div>
    </div>
  )
}

/**
 * Register the cloud-managed Tokens Anywhere growth surfaces when `window.desktopNext.cloud` exists.
 * Turning off the User Experience Improvement Program clears the snapshot and hides all surfaces immediately.
 */
export function registerTokensAnywhereGrowth(ctx: Context): void {
  const cloud = window.desktopNext?.cloud
  if (!cloud) return

  let currentSnapshot: CloudExperimentsSnapshot | undefined
  let signedIn = false
  let shownModalKey: string | null = null
  let mainWindowVisible: boolean | undefined
  let disposed = false
  let disposeSidebar: (() => void) | undefined
  let disposeMain: (() => void) | undefined
  const listeners = new Set<() => void>()
  const exposedKeys = new Set<string>()
  const openedPickerKeys = new Set<string>()
  const placementStates = new Map<string, 'pending' | 'plugin' | 'fallback'>()
  let pendingSidebarExpose: { decision: CloudExperimentDecision; payload: CloudTokensGrowthPayload } | null = null

  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const isForegroundVisible = (): boolean => isWindowForegroundVisible(
    mainWindowVisible,
    typeof document === 'undefined' ? undefined : document,
  )

  const isPluginSidebarMounted = (): boolean => ctx.slots.entries('sidebar.panellist').some(entry => {
    const candidate = entry as {
      readonly id?: unknown
      readonly key?: unknown
      readonly options?: { readonly id?: unknown; readonly key?: unknown }
    }
    return candidate.options?.id === TOKENS_ANYWHERE_PANEL_ID
      || candidate.options?.key === TOKENS_ANYWHERE_PANEL_ID
      || candidate.id === TOKENS_ANYWHERE_PANEL_ID
      || candidate.key === TOKENS_ANYWHERE_PANEL_ID
  })

  const disposeFallbackSidebar = (): void => {
    disposeSidebar?.(); disposeSidebar = undefined
    disposeMain?.(); disposeMain = undefined
  }

  const trackSidebarExpose = (decision: CloudExperimentDecision, payload: CloudTokensGrowthPayload): void => {
    const exposeKey = `sidebar:${decision.batchId ?? ''}:${decision.groupId ?? ''}`
    if (exposedKeys.has(exposeKey)) return
    if (!isForegroundVisible()) {
      pendingSidebarExpose = { decision, payload }
      return
    }
    pendingSidebarExpose = null
    exposedKeys.add(exposeKey)
    cloud.track({
      eventName: 'dsh_ta_entry_expose',
      experimentKey: EXPERIMENT_KEY,
      batchId: decision.batchId,
      groupId: decision.groupId,
      props: {
        entryType: 'sidebar',
        bonusEnabled: payload.bonus?.enabled === true && !payload.bonus.exhausted,
      },
    })
  }

  const flushPendingSidebarExpose = (): void => {
    if (!pendingSidebarExpose || !isForegroundVisible()) return
    const active = getActiveSidebarModeA()
    if (!active) {
      pendingSidebarExpose = null
      return
    }
    const { decision, payload } = pendingSidebarExpose
    if (active.decision.batchId === decision.batchId && active.decision.groupId === decision.groupId) {
      trackSidebarExpose(active.decision, active.payload)
    } else {
      pendingSidebarExpose = null
    }
  }

  const trackSidebarPanelOpen = (): void => {
    if (disposed) return
    const active = getActiveSidebarModeA()
    if (!active) return
    const activePanelId = (ctx.layout as {
      panelInfo?: { getSnapshot?: () => { readonly activePanelId?: unknown } }
    }).panelInfo?.getSnapshot?.().activePanelId
    if (activePanelId !== TOKENS_ANYWHERE_PANEL_ID) return
    const openKey = `picker:${active.placementKey}`
    if (openedPickerKeys.has(openKey)) return
    openedPickerKeys.add(openKey)
    cloud.track({
      eventName: 'dsh_ta_picker_open',
      experimentKey: EXPERIMENT_KEY,
      batchId: active.decision.batchId,
      groupId: active.decision.groupId,
      props: { triggerSource: 'sidebar' },
    })
  }

  const mountFallbackSidebar = (decision: CloudExperimentDecision, payload: CloudTokensGrowthPayload): void => {
    trackSidebarExpose(decision, payload)

    if (disposeMain === undefined) {
      disposeMain = ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: GROWTH_PANEL_ID,
        locale: 'desktop-next',
        inject: () => ({ ctx, cloud, subscribe, getState, onSignedIn: handleSidebarSignedIn }),
      }, GrowthStandalonePanel))
    }

    if (disposeSidebar === undefined) {
      const t = ctx.locale.bind('desktop-next')
      const sidebarLabel = (): string => {
        const zh = t('language') === 'zh'
        const latest = parseGrowthPayload(currentSnapshot?.experiments[EXPERIMENT_KEY])
        const base = localized(latest?.sidebarLabel, zh, 'Tokens Anywhere', 'Tokens Anywhere')
        const bonus = latest?.bonus
        if (bonus?.enabled && !bonus.exhausted) {
          const badge = localized(bonus.badge, zh, bonus.amount ? `赠 ¥${bonus.amount}` : '赠额度', bonus.amount ? `+${bonus.amount}` : 'Credit')
          return `${base} · ${badge}`
        }
        return base
      }
      disposeSidebar = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: GROWTH_PANEL_ID,
        order: 21,
        locale: 'desktop-next',
        label: sidebarLabel,
      }, GrowthGlyph))
    }
  }

  const getActiveSidebarModeA = (): {
    decision: CloudExperimentDecision
    payload: CloudTokensGrowthPayload
    placementKey: string
  } | undefined => {
    if (currentSnapshot?.enabled !== true || currentSnapshot.killSwitch || signedIn) return undefined
    const decision = currentSnapshot.experiments[EXPERIMENT_KEY]
    const payload = parseGrowthPayload(decision)
    if (decision?.enabled !== true || payload?.entryType !== 'sidebar') return undefined
    return {
      decision,
      payload,
      placementKey: `${decision.batchId ?? ''}:${decision.groupId ?? ''}`,
    }
  }

  const syncSidebarSlot = (): void => {
    const active = getActiveSidebarModeA()
    if (!active) {
      pendingSidebarExpose = null
      disposeFallbackSidebar()
      return
    }
    const { decision, payload, placementKey } = active
    if (isPluginSidebarMounted()) {
      disposeFallbackSidebar()
      trackSidebarExpose(decision, payload)
      return
    }
    const state = placementStates.get(placementKey)
    if (state === 'pending' || state === 'plugin') {
      disposeFallbackSidebar()
      return
    }
    if (state === 'fallback') {
      mountFallbackSidebar(decision, payload)
      return
    }

    placementStates.set(placementKey, 'pending')
    void fetch(PLACEMENT_ROUTE, {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoSidebar: true }),
    }).then(async (response) => {
      if (disposed) return
      if (response.ok) {
        let reply: TokensPlacementReply | undefined
        try { reply = await response.json() as TokensPlacementReply } catch { reply = undefined }
        if (disposed) return
        if (reply?.result !== undefined) {
          placementStates.set(placementKey, 'plugin')
          disposeFallbackSidebar()
          notifyPlacementChanged(reply.result)
          const latest = getActiveSidebarModeA()
          if (reply.result.sidebar === true && latest?.placementKey === placementKey) {
            trackSidebarExpose(latest.decision, latest.payload)
          }
          return
        }
      }
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        placementStates.set(placementKey, 'fallback')
        const latest = getActiveSidebarModeA()
        if (latest?.placementKey === placementKey && !isPluginSidebarMounted()) {
          mountFallbackSidebar(latest.decision, latest.payload)
        }
        return
      }
      if (response.status >= 400 && response.status < 500) {
        placementStates.set(placementKey, 'plugin')
      } else {
        placementStates.delete(placementKey)
      }
      disposeFallbackSidebar()
    }).catch(() => {
      if (disposed) return
      placementStates.delete(placementKey)
    })
  }

  const getState = (): {
    snapshot: CloudExperimentsSnapshot | undefined
    signedIn: boolean
    shownModalKey: string | null
    windowForegroundVisible: boolean
  } => ({
    snapshot: currentSnapshot,
    signedIn,
    shownModalKey,
    windowForegroundVisible: isForegroundVisible(),
  })
  const markModalShown = (key: string): void => { shownModalKey = key }
  const markSignedInState = (): void => {
    signedIn = true
    syncSidebarSlot()
    notifyPlacementChanged()
    notify()
  }
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  const handleModalSignedIn = (): void => {
    markSignedInState()
    void cloud.refresh({ tokensAnywhereBundled: true, tokensAnywhereEnabled: true, tokensAnywhereSignedIn: true })
  }

  const handleSidebarSignedIn = (): void => {
    // Navigate to the real Tokens Anywhere panel before removing the temporary promo panel to avoid a blank view.
    ctx.layout.selectPanel(TOKENS_ANYWHERE_PANEL_ID)
    markSignedInState()
    void cloud.refresh({ tokensAnywhereBundled: true, tokensAnywhereEnabled: true, tokensAnywhereSignedIn: true })
  }

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: GROWTH_MODAL_ID,
    order: 85,
    locale: 'desktop-next',
    inject: () => ({ ctx, cloud, subscribe, getState, markModalShown, markSignedInState, onSignedIn: handleModalSignedIn }),
  }, GrowthModalOverlay))

  ctx.effect(() => {
    disposed = false
    const handleVisibilityChanged = (): void => {
      if (disposed) return
      flushPendingSidebarExpose()
      notify()
    }
    const applySnapshot = (next: CloudExperimentsSnapshot): void => {
      if (disposed) return
      currentSnapshot = next
      syncSidebarSlot()
      trackSidebarPanelOpen()
      notify()
    }
    const unsub = cloud.subscribe(applySnapshot)
    const unsubWindowVis = cloud.onWindowVisibility?.((visible) => {
      mainWindowVisible = visible
      handleVisibilityChanged()
    })
    const panelInfo = (ctx.layout as {
      panelInfo?: { subscribe?: (listener: () => void) => () => void }
    }).panelInfo
    const unsubPanel = panelInfo?.subscribe?.(trackSidebarPanelOpen)
    const hasWindowListeners = typeof window !== 'undefined' && typeof window.addEventListener === 'function'
    const hasDocumentListeners = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
    if (hasDocumentListeners) document.addEventListener('visibilitychange', handleVisibilityChanged)
    if (hasWindowListeners) {
      window.addEventListener('focus', handleVisibilityChanged)
      window.addEventListener('blur', handleVisibilityChanged)
    }
    void Promise.all([
      cloud.snapshot(),
      probeTokensAnywhereState(),
      cloud.isWindowVisible?.().catch(() => undefined) ?? Promise.resolve(undefined),
    ]).then(([snap, probe, initialWindowVisible]) => {
      if (disposed) return
      if (typeof initialWindowVisible === 'boolean' && mainWindowVisible === undefined) {
        mainWindowVisible = initialWindowVisible
      }
      signedIn = probe.signedIn
      applySnapshot(snap)
      const lang = ctx.locale.bind('desktop-next')('language') === 'zh' ? 'zh-CN' : 'en-US'
      void cloud.refresh({
        locale: lang,
        tokensAnywhereBundled: true,
        tokensAnywhereEnabled: probe.reachable,
        tokensAnywhereSignedIn: probe.signedIn,
      }).then(refreshed => {
        if (!disposed) applySnapshot(refreshed)
      }).catch(() => {})
    }).catch(() => {})
    return () => {
      disposed = true
      unsub()
      unsubWindowVis?.()
      unsubPanel?.()
      if (hasDocumentListeners) document.removeEventListener('visibilitychange', handleVisibilityChanged)
      if (hasWindowListeners) {
        window.removeEventListener('focus', handleVisibilityChanged)
        window.removeEventListener('blur', handleVisibilityChanged)
      }
      pendingSidebarExpose = null
      disposeFallbackSidebar()
      placementStates.clear()
    }
  }, 'Cloud Tokens Anywhere growth controller')
}

function isDarkThemeActive(): boolean {
  if (typeof document === 'undefined') return false
  return document.body?.hasAttribute('data-ds-dark-theme') || document.documentElement.classList.contains('dark')
}

function buildCloudModalSrcDoc(htmlFragment: string, dark: boolean): string {
  const vars = dark
    ? '--au-bg: #191919; --au-fg: #ffffff; --au-fg-secondary: #b5b5b5; --au-card: #242424; --au-muted-fg: #929292; --au-border: rgba(255,255,255,0.10);'
    : '--au-bg: #ffffff; --au-fg: #141414; --au-fg-secondary: #4a4a4a; --au-card: #f3f3f3; --au-muted-fg: #666666; --au-border: rgba(0,0,0,0.08);'
  const imgSrc = buildCloudModalImgSrcCsp()
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'; style-src 'unsafe-inline'; img-src ${imgSrc}; font-src data:;" />
<style>
  :root { ${vars} }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    overflow-x: hidden;
    overflow-y: auto;
    scrollbar-width: thin;
    scrollbar-color: var(--au-border) transparent;
    background: transparent;
    color: var(--au-fg);
    font-family: "HarmonyOS Sans SC", "SF Pro Text", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 14px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  ::-webkit-scrollbar { width: 4px; height: 4px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: var(--au-border); border-radius: 9999px; }
  .au-wordmark-tokens {
    position: relative;
    display: inline-block;
    font-size: 1.16em;
    width: 5.67em;
    height: 0.942em;
    line-height: 1;
    vertical-align: -0.21em;
    margin: 0 0.06em;
    color: transparent;
    overflow: hidden;
    white-space: nowrap;
  }
  .au-wordmark-tokens::before {
    content: "";
    position: absolute;
    inset: 0;
    background-color: var(--au-fg);
    -webkit-mask: url("${TOKENS_ANYWHERE_WORDMARK_MASK_URI}") no-repeat center / contain;
    mask: url("${TOKENS_ANYWHERE_WORDMARK_MASK_URI}") no-repeat center / contain;
  }
</style>
</head>
<body>${htmlFragment}</body>
</html>`
}

function isSafeRedirectHref(raw: string | undefined): raw is string {
  if (typeof raw !== 'string') return false
  // Main process already enforces allowLoopback = !app.isPackaged; renderer repeats the official host allowlist in depth.
  return isAllowedCloudLinkUrl(raw, true)
}

function CloudModalSurfaceBody({
  ctx, cloud, decision, payload, modal, zh, scheduledTriggerId, onClose,
}: {
  ctx: Context
  cloud: DesktopCloudBridge
  decision: CloudExperimentDecision
  payload: CloudTokensGrowthPayload
  modal: CloudModalSurface
  zh: boolean
  scheduledTriggerId?: string
  onClose: (reason?: string) => void
}) {
  const [dark, setDark] = useState(isDarkThemeActive)
  const [busyIdx, setBusyIdx] = useState<number | null>(null)

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const sync = (): void => { setDark(isDarkThemeActive()) }
    sync()
    const observer = new MutationObserver(sync)
    if (document.body) {
      observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'class'] })
    }
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    return () => { observer.disconnect() }
  }, [])

  const srcDoc = modal.html ? buildCloudModalSrcDoc(modal.html, dark) : undefined
  const useRowLayout = modal.buttonLayout === 'row' && modal.buttons.length === 2

  const handleButtonClick = async (btn: CloudModalButton, idx: number): Promise<void> => {
    if (btn.action === 'dismiss') {
      onClose('decline')
      return
    }
    if (busyIdx !== null) return
    const site = btn.site
    if (site === 'global' || site === 'cn') {
      setBusyIdx(idx)
      const attemptId = createAttemptId()
      try {
        const ready = await ensureTokensAnywherePluginReady(ctx)
        if (!ready.reachable) {
          throw new Error('tokens-anywhere plugin unavailable')
        }
        const ticket = extractAcceptTicketFromButton(btn, payload)
        let redeemCode: string | null = null
        if (ticket && cloud.acceptBonus) {
          const accepted = await cloud.acceptBonus(ticket, site)
          redeemCode = accepted.redeemCode
        }
        cloud.track({
          eventName: 'dsh_ta_site_click',
          attemptId,
          experimentKey: EXPERIMENT_KEY,
          batchId: decision.batchId,
          groupId: decision.groupId,
          site,
          props: {
            targetSite: site,
            triggerSource: 'modal',
            autoEnabledPlugin: ready.autoEnabledPlugin,
            bonusEnabled: Boolean(redeemCode),
            ...(scheduledTriggerId ? { triggerId: scheduledTriggerId } : {}),
          },
        })
        const response = await fetch(SIGN_IN_ROUTE, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            edition: site,
            authorizeParams: {
              ta_attempt: attemptId,
              ta_attempt_id: attemptId,
              utm_source: 'dsh_desktop',
              ta_trigger: 'modal',
              ...(decision.batchId ? { ta_batch: decision.batchId } : {}),
              ...(decision.groupId ? { ta_group: decision.groupId } : {}),
              ...(redeemCode ? { ta_redeem_code: redeemCode } : {}),
            },
          }),
        })
        if (!response.ok) {
          throw new Error(`sign-in request failed (${response.status})`)
        }
        onClose('redirect')
        return
      } catch {
        if (isSafeRedirectHref(btn.href)) {
          cloud.track({
            eventName: 'dsh_ta_site_click',
            attemptId,
            experimentKey: EXPERIMENT_KEY,
            batchId: decision.batchId,
            groupId: decision.groupId,
            site,
            props: {
              targetSite: site,
              triggerSource: 'modal',
              ...(scheduledTriggerId ? { triggerId: scheduledTriggerId } : {}),
            },
          })
          window.open(btn.href, '_blank', 'noopener,noreferrer')
          onClose('redirect')
        }
      } finally {
        setBusyIdx(null)
      }
      return
    }
    if (!isSafeRedirectHref(btn.href)) return
    cloud.track({
      eventName: 'dsh_ta_site_click',
      experimentKey: EXPERIMENT_KEY,
      batchId: decision.batchId,
      groupId: decision.groupId,
      props: {
        targetSite: 'external',
        triggerSource: 'modal',
        ...(scheduledTriggerId ? { triggerId: scheduledTriggerId } : {}),
      },
    })
    window.open(btn.href, '_blank', 'noopener,noreferrer')
    onClose('redirect')
  }

  return (
    <div className="auCloudModalBody" data-cloud-modal-surface="">
      {srcDoc && (
        <iframe
          title={localized(modal.title, zh, 'DSH 活动说明', 'DSH Announcement')}
          className="auCloudModalIframe"
          data-cloud-modal-iframe=""
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
          style={{ height: `${modal.height}px` }}
        />
      )}

      {modal.buttons.length > 0 && (
        <div
          className={useRowLayout ? 'auCloudModalButtons auCloudModalButtonsRow' : 'auCloudModalButtons'}
          data-cloud-modal-buttons=""
        >
          {modal.buttons.map((btn, idx) => {
            const label = localized(btn.label, zh, '继续', 'Continue')
            const caption = btn.caption ? localized(btn.caption, zh, '', '') : ''
            const variant = btn.variant === 'primary' ? 'default' : btn.variant
            if (!useRowLayout) {
              return (
                <BaseButton
                  key={idx}
                  data-slot="button"
                  data-variant={variant}
                  className={caption ? 'auCloudModalBtnSplit' : 'auCloudModalBtnSplit auCloudModalBtnSplitCenter'}
                  disabled={busyIdx !== null}
                  data-cloud-modal-action={btn.action}
                  {...(btn.site ? { 'data-cloud-modal-site': btn.site } : {})}
                  onClick={() => { void handleButtonClick(btn, idx) }}
                >
                  <span className="auCloudModalBtnSplitLabel">{label}</span>
                  {busyIdx === idx
                    ? <Loader2Icon size={15} className="auSpin" aria-hidden="true" />
                    : (caption && <span className="auCloudModalBtnSplitCaption">{caption}</span>)}
                </BaseButton>
              )
            }
            return (
              <div key={idx} className="auCloudModalBtnCol">
                <BaseButton
                  data-slot="button"
                  data-variant={variant}
                  className="auCloudModalBtnPill"
                  disabled={busyIdx !== null}
                  data-cloud-modal-action={btn.action}
                  {...(btn.site ? { 'data-cloud-modal-site': btn.site } : {})}
                  onClick={() => { void handleButtonClick(btn, idx) }}
                >
                  {busyIdx === idx && <Loader2Icon size={15} className="auSpin" aria-hidden="true" />}
                  <span>{label}</span>
                </BaseButton>
                {caption && <p className="auCloudModalBtnCaption">{caption}</p>}
              </div>
            )
          })}
        </div>
      )}

      {modal.footer && (() => {
        const prefixText = modal.footer.prefix ? localized(modal.footer.prefix, zh, '', '') : ''
        const linkLabel = modal.footer.linkText ? localized(modal.footer.linkText, zh, 'Tokens Anywhere', 'Tokens Anywhere') : ''
        const suffixText = modal.footer.suffix ? localized(modal.footer.suffix, zh, '', '') : ''
        const spaceBeforeLink = prefixText.length > 0 && linkLabel.length > 0 && !/\s$/u.test(prefixText)
        const spaceAfterLink = linkLabel.length > 0 && suffixText.length > 0 && !/^[\s.,。，、；;!?！？]/u.test(suffixText)
        return (
          <div className="auCloudModalFooter">
            {modal.footer.note && (
              <p className="auCloudModalFooterNote">
                {localized(modal.footer.note, zh, '', '')}
              </p>
            )}
            {(prefixText || linkLabel || suffixText) && (
              <span>
                {prefixText}
                {spaceBeforeLink ? ' ' : ''}
                {linkLabel && (
                  <button
                    type="button"
                    className="auGrowthFooterLink"
                    data-tokens-growth-plugin-link=""
                    onClick={() => {
                      if (isSafeRedirectHref(modal.footer?.href)) {
                        window.open(modal.footer.href, '_blank', 'noopener,noreferrer')
                      } else {
                        openTokensAnywherePluginConfig(ctx)
                      }
                      onClose('footer')
                    }}
                  >
                    {linkLabel}
                  </button>
                )}
                {spaceAfterLink ? ' ' : ''}
                {suffixText}
              </span>
            )}
          </div>
        )
      })()}
    </div>
  )
}

function GrowthModalOverlay({
  t, ctx, cloud, subscribe, getState, markModalShown, markSignedInState, onSignedIn,
}: PropsLocale<'desktop-next'> & {
  ctx: Context
  cloud: DesktopCloudBridge
  subscribe: (listener: () => void) => () => void
  getState: () => {
    snapshot: CloudExperimentsSnapshot | undefined
    signedIn: boolean
    shownModalKey: string | null
    windowForegroundVisible: boolean
  }
  markModalShown: (key: string) => void
  markSignedInState: () => void
  onSignedIn: () => void
}) {
  const [, setTick] = useState(0)
  const [retryTick, setRetryTick] = useState(0)
  const [onboardingActive, setOnboardingActive] = useState(isOnboardingOverlayActive)
  const [pageLoaded, setPageLoaded] = useState(() => typeof document === 'undefined' || document.readyState === 'complete')
  const [delayReadyModalKey, setDelayReadyModalKey] = useState<string | null>(null)
  const [dismissedModalKey, setDismissedModalKey] = useState<string | null>(null)
  const [verifiedModalKey, setVerifiedModalKey] = useState<string | null>(null)
  const [foregroundSettled, setForegroundSettled] = useState(() => getState().windowForegroundVisible)
  const [closeStage, setCloseStage] = useState<'main' | 'confirm' | 'farewell'>('main')
  const delayPickRef = useRef<{ key: string; ms: number } | null>(null)
  const dismissRecordedRef = useRef<string | null>(null)
  const exposedRef = useRef<string | null>(null)
  const probingRef = useRef(false)
  const composingRef = useRef(false)

  useEffect(() => {
    ensureAnywhereUiStyles()
  }, [])

  // Wait until the desktop window has finished loading before counting popup delay.
  useEffect(() => {
    if (pageLoaded || typeof window === 'undefined') return
    if (document.readyState === 'complete') {
      setPageLoaded(true)
      return
    }
    const onLoad = (): void => { setPageLoaded(true) }
    window.addEventListener('load', onLoad, { once: true })
    return () => { window.removeEventListener('load', onLoad) }
  }, [pageLoaded])

  useEffect(() => subscribe(() => { setTick(value => value + 1) }), [subscribe])

  // Avoid interrupting active IME composition when a cloud trigger arrives.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onCompositionStart = (): void => { composingRef.current = true }
    const onCompositionEnd = (): void => {
      composingRef.current = false
      setRetryTick(value => value + 1)
    }
    window.addEventListener('compositionstart', onCompositionStart, true)
    window.addEventListener('compositionend', onCompositionEnd, true)
    return () => {
      window.removeEventListener('compositionstart', onCompositionStart, true)
      window.removeEventListener('compositionend', onCompositionEnd, true)
    }
  }, [])

  // Watch onboarding attribute so modal display stays paused during onboarding.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const sync = (): void => { setOnboardingActive(isOnboardingOverlayActive()) }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: [ONBOARDING_STYLE_ATTRIBUTE] })
    return () => { observer.disconnect() }
  }, [])

  const { snapshot, signedIn, shownModalKey, windowForegroundVisible } = getState()
  const decision = snapshot?.experiments[EXPERIMENT_KEY]
  const payload = parseGrowthPayload(decision)
  const schedule = payload?.schedule
  const scheduledTriggerId = schedule?.enabled && typeof schedule.triggerId === 'string' && schedule.triggerId.trim().length > 0
    ? schedule.triggerId.trim()
    : undefined
  const scheduleReady = isScheduleTriggerActive(schedule)
  const activeModalKey = decision?.enabled && payload?.entryType === 'modal' && scheduleReady
    ? `${decision.batchId ?? ''}:${decision.groupId ?? ''}:${scheduledTriggerId ?? 'immediate'}`
    : null
  const localDismissed = activeModalKey !== null && dismissedModalKey === activeModalKey
  const verifiedReady = activeModalKey !== null && verifiedModalKey === activeModalKey
  const modalShownInSession = activeModalKey !== null && shownModalKey === activeModalKey

  const batchId = decision?.batchId
  const batchDismissed = isDismissedWithinCooldown(
    snapshot?.dismissed ?? {},
    batchId,
    payload?.dismissCooldownHours ?? DEFAULT_COOLDOWN_HOURS,
  )
  const triggerDismissed = scheduledTriggerId !== undefined && batchId !== undefined
    ? Boolean(snapshot?.dismissed[`${EXPERIMENT_KEY}:${batchId}:${scheduledTriggerId}`])
    : false
  const dismissedByUser = batchDismissed || triggerDismissed

  const eligible = !onboardingActive
    && !localDismissed
    && snapshot?.enabled === true
    && !snapshot.killSwitch
    && decision?.enabled === true
    && payload?.entryType === 'modal'
    && scheduleReady
    && !dismissedByUser
  const delayReady = activeModalKey !== null && delayReadyModalKey === activeModalKey

  // After the app finishes loading, wait 20-30s (or cloud popupDelaySeconds) before showing the modal.
  useEffect(() => {
    if (!eligible || !pageLoaded || activeModalKey === null || delayReady || verifiedReady || modalShownInSession) return
    let delayMs: number
    if (payload?.popupDelaySeconds !== undefined) {
      delayMs = Math.round(payload.popupDelaySeconds * 1000)
    } else if (delayPickRef.current?.key === activeModalKey) {
      delayMs = delayPickRef.current.ms
    } else {
      delayMs = DEFAULT_POPUP_DELAY_MIN_MS
        + Math.floor(Math.random() * (DEFAULT_POPUP_DELAY_MAX_MS - DEFAULT_POPUP_DELAY_MIN_MS + 1))
      delayPickRef.current = { key: activeModalKey, ms: delayMs }
    }
    if (delayMs <= 0) {
      setDelayReadyModalKey(activeModalKey)
      return
    }
    const timer = setTimeout(() => {
      setDelayReadyModalKey(activeModalKey)
    }, delayMs)
    return () => { clearTimeout(timer) }
  }, [activeModalKey, delayReady, eligible, modalShownInSession, pageLoaded, payload?.popupDelaySeconds, verifiedReady])

  // If a cloud trigger arrives while another dialog or IME composition is open, retry once clear.
  useEffect(() => {
    if (!eligible || !delayReady || verifiedReady || modalShownInSession) return
    if (!hasOtherDialogOpen() && !composingRef.current) return
    const timer = setInterval(() => {
      if (!hasOtherDialogOpen() && !composingRef.current) {
        setRetryTick(value => value + 1)
      }
    }, DIALOG_CLEAR_RETRY_MS)
    return () => { clearInterval(timer) }
  }, [delayReady, eligible, modalShownInSession, retryTick, verifiedReady])

  // Require foreground window visibility to settle briefly after returning from background/minimized
  // so fleeting focus transitions never pop the modal or inflate exposure UVs.
  useEffect(() => {
    if (!windowForegroundVisible) {
      setForegroundSettled(false)
      return
    }
    if (foregroundSettled) return
    const timer = setTimeout(() => {
      setForegroundSettled(true)
    }, FOREGROUND_SETTLE_MS)
    return () => { clearTimeout(timer) }
  }, [foregroundSettled, windowForegroundVisible])

  // Before opening the modal, refresh sign-in status for display and ensure the window is foreground visible and no other dialog is active.
  useEffect(() => {
    if (!eligible || !delayReady || verifiedReady || modalShownInSession || probingRef.current || activeModalKey === null) return
    if (!windowForegroundVisible || !foregroundSettled || hasOtherDialogOpen() || composingRef.current) return
    probingRef.current = true
    let cancelled = false
    void probeTokensAnywhereState().then(probe => {
      if (cancelled) return
      if (probe.signedIn && !signedIn) {
        markSignedInState()
      }
      if (!getState().windowForegroundVisible || isOnboardingOverlayActive() || hasOtherDialogOpen() || composingRef.current) {
        setRetryTick(value => value + 1)
        return
      }
      markModalShown(activeModalKey)
      setVerifiedModalKey(activeModalKey)
    }).finally(() => {
      probingRef.current = false
    })
    return () => { cancelled = true }
  }, [activeModalKey, delayReady, eligible, foregroundSettled, getState, markModalShown, markSignedInState, modalShownInSession, retryTick, signedIn, verifiedReady, windowForegroundVisible])

  const open = verifiedReady && (eligible || closeStage === 'farewell')

  const persistBatchDismiss = useCallback((): void => {
    if (batchId) void cloud.dismiss(EXPERIMENT_KEY, batchId)
  }, [batchId, cloud])

  const finalizeClose = useCallback((reason?: string): void => {
    setCloseStage('main')
    setDismissedModalKey(activeModalKey)
    setVerifiedModalKey(null)
    if (!decision || (activeModalKey !== null && dismissRecordedRef.current === activeModalKey)) return
    dismissRecordedRef.current = activeModalKey
    cloud.track({
      eventName: 'dsh_ta_modal_close',
      experimentKey: EXPERIMENT_KEY,
      batchId: decision.batchId,
      groupId: decision.groupId,
      props: {
        entryType: 'modal',
        ...(reason ? { reason } : {}),
        ...(scheduledTriggerId ? { triggerId: scheduledTriggerId } : {}),
      },
    })
    persistBatchDismiss()
  }, [activeModalKey, cloud, decision, persistBatchDismiss, scheduledTriggerId])

  useEffect(() => {
    if (!open || closeStage !== 'farewell') return
    const timer = setTimeout(() => {
      finalizeClose('declined_after_prompt')
    }, FAREWELL_AUTO_CLOSE_MS)
    return () => { clearTimeout(timer) }
  }, [closeStage, finalizeClose, open])

  useEffect(() => {
    if (!open || !decision || !windowForegroundVisible) return
    const key = `modal:${decision.batchId ?? ''}:${decision.groupId ?? ''}:${scheduledTriggerId ?? 'immediate'}`
    if (exposedRef.current === key) return
    exposedRef.current = key
    cloud.track({
      eventName: 'dsh_ta_entry_expose',
      experimentKey: EXPERIMENT_KEY,
      batchId: decision.batchId,
      groupId: decision.groupId,
      props: {
        entryType: 'modal',
        bonusEnabled: payload?.bonus?.enabled === true && !payload.bonus.exhausted,
        ...(scheduledTriggerId ? { triggerId: scheduledTriggerId } : {}),
      },
    })
  }, [cloud, decision, open, payload?.bonus?.enabled, payload?.bonus?.exhausted, scheduledTriggerId, windowForegroundVisible])

  if (!open || !snapshot || !decision || !payload) return null
  const zh = t('language') === 'zh'
  const cloudModal = payload.modal
  const hasBonusOffer = payload.bonus?.enabled === true && !payload.bonus.exhausted

  const enterFarewellStage = (): void => {
    // Persist dismissal immediately upon confirming decline so even quitting the app before farewell closes won't re-show this batch.
    persistBatchDismiss()
    setCloseStage('farewell')
  }

  const handleCloseRequest = (): void => {
    if (closeStage === 'main') {
      setCloseStage('confirm')
      return
    }
    if (closeStage === 'confirm') {
      enterFarewellStage()
      return
    }
    finalizeClose('declined_after_prompt')
  }

  const cloudModalActive = closeStage === 'main' && Boolean(cloudModal)
  const cloudModalTitle = cloudModalActive && cloudModal?.title
    ? localized(cloudModal.title, zh, '', '').trim()
    : ''
  const hideHeaderTitle = cloudModalActive && cloudModalTitle === ''
  const dialogTitle = closeStage === 'confirm'
    ? (zh ? '确认关闭吗？' : 'Close for now?')
    : closeStage === 'farewell'
      ? (zh ? '随时可以开启' : 'Available anytime')
      : cloudModalActive
        ? (cloudModalTitle || (zh ? 'Tokens Anywhere 礼遇' : 'Tokens Anywhere Offer'))
        : (zh ? '连接 Tokens Anywhere' : 'Connect Tokens Anywhere')

  return (
    <BaseDialog.Root open={open} onOpenChange={(nextOpen) => { if (!nextOpen) handleCloseRequest() }}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop data-anywhere-ui="" data-slot="dialog-overlay" />
        <BaseDialog.Popup
          data-anywhere-ui=""
          data-slot="dialog-content"
          className={cloudModalActive
            ? (hideHeaderTitle ? 'auCloudModalDialog auCloudModalDialogTitleless' : 'auCloudModalDialog')
            : undefined}
          style={cloudModalActive && cloudModal ? { width: `min(calc(100% - 2rem), ${cloudModal.width}px)` } : undefined}
        >
          <div className={hideHeaderTitle ? 'auDialogHeaderRowTitleless' : 'auDialogHeaderRow'} data-slot="dialog-header">
            <BaseDialog.Title data-slot="dialog-title" className={hideHeaderTitle ? 'auSrOnly' : undefined}>
              {dialogTitle}
            </BaseDialog.Title>
            <BaseDialog.Close
              aria-label={zh ? '关闭' : 'Close'}
              render={
                <BaseButton
                  className="auDialogCloseBtn"
                  data-slot="button"
                  data-variant="ghost"
                  data-size="icon-sm"
                />
              }
            >
              <XIcon size={hideHeaderTitle ? 18 : 16} strokeWidth={1.75} />
            </BaseDialog.Close>
          </div>
          <BaseDialog.Description className="auSrOnly">
            {zh ? '选择站点连接 Tokens Anywhere。' : 'Choose a site to connect Tokens Anywhere.'}
          </BaseDialog.Description>
          {closeStage === 'confirm' ? (
            <div className="auCloseStageBody" data-tokens-growth-close-confirm="">
              <p className="auCloseStageText">
                {zh
                  ? '您将失去本次活动赠送的额度，后续无法手动领取'
                  : 'You will lose the promotional credits from this event and cannot claim them manually later.'}
              </p>
              <div className="auCloseStageActions">
                <BaseButton
                  className="auCloseStageBtn"
                  data-slot="button"
                  data-variant="outline"
                  data-tokens-growth-confirm-decline=""
                  onClick={enterFarewellStage}
                >
                  {zh ? '暂不需要' : 'No thanks'}
                </BaseButton>
                <BaseButton
                  className="auCloseStageBtn"
                  data-slot="button"
                  data-variant="default"
                  data-tokens-growth-confirm-keep=""
                  onClick={() => { setCloseStage('main') }}
                >
                  {hasBonusOffer
                    ? (zh ? '去领取免费额度' : 'Claim free credits')
                    : (zh ? '去连接' : 'Connect')}
                </BaseButton>
              </div>
            </div>
          ) : closeStage === 'farewell' ? (
            <div className="auCloseStageBody" data-tokens-growth-close-farewell="">
              <p className="auCloseStageText">
                {zh
                  ? '后续可在内置的 Tokens Anywhere 插件中随时开启。'
                  : 'You can enable it anytime in the built-in Tokens Anywhere plugin.'}
              </p>
              <div className="auCloseStageActionsSingle">
                <BaseButton
                  className="auCloseStageBtnCompact"
                  data-slot="button"
                  data-variant="default"
                  data-tokens-growth-farewell-done=""
                  onClick={() => { finalizeClose('declined_after_prompt') }}
                >
                  {zh ? '好的' : 'Got it'}
                </BaseButton>
              </div>
            </div>
          ) : cloudModal ? (
            <CloudModalSurfaceBody
              ctx={ctx}
              cloud={cloud}
              decision={decision}
              payload={payload}
              modal={cloudModal}
              zh={zh}
              scheduledTriggerId={scheduledTriggerId}
              onClose={finalizeClose}
            />
          ) : (
            <TokensAnywhereGrowthPicker
              ctx={ctx}
              cloud={cloud}
              snapshot={snapshot}
              decision={decision}
              payload={payload}
              zh={zh}
              signedIn={signedIn}
              triggerSource="modal"
              onSignedIn={onSignedIn}
              onClose={() => { handleCloseRequest() }}
            />
          )}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  )
}

function GrowthStandalonePanel({
  t, ctx, cloud, subscribe, getState, onSignedIn,
}: PropsLocale<'desktop-next'> & {
  ctx: Context
  cloud: DesktopCloudBridge
  subscribe: (listener: () => void) => () => void
  getState: () => { snapshot: CloudExperimentsSnapshot | undefined; signedIn: boolean }
  onSignedIn: () => void
}) {
  const [, setTick] = useState(0)
  const trackedRef = useRef<string | null>(null)
  useEffect(() => {
    ensureAnywhereUiStyles()
  }, [])
  useEffect(() => subscribe(() => { setTick(value => value + 1) }), [subscribe])

  const { snapshot, signedIn } = getState()
  const decision = snapshot?.experiments[EXPERIMENT_KEY]
  const payload = parseGrowthPayload(decision)

  useEffect(() => {
    if (!decision) return
    const key = `${decision.batchId ?? ''}:${decision.groupId ?? ''}`
    if (trackedRef.current === key) return
    trackedRef.current = key
    cloud.track({
      eventName: 'dsh_ta_picker_open',
      experimentKey: EXPERIMENT_KEY,
      batchId: decision.batchId,
      groupId: decision.groupId,
      props: { triggerSource: 'sidebar' },
    })
  }, [cloud, decision])

  if (!snapshot || !decision || !payload) return null
  const zh = t('language') === 'zh'
  return (
    <div className="auGrowthStandalone" data-anywhere-ui="">
      <div className="auGrowthStandaloneCard" data-au-card="">
        <div data-slot="dialog-header" style={{ paddingRight: 0 }}>
          <h2 data-slot="dialog-title">
            {zh ? '连接 Tokens Anywhere' : 'Connect Tokens Anywhere'}
          </h2>
        </div>
        <TokensAnywhereGrowthPicker
          ctx={ctx}
          cloud={cloud}
          snapshot={snapshot}
          decision={decision}
          payload={payload}
          zh={zh}
          signedIn={signedIn}
          triggerSource="sidebar"
          onSignedIn={onSignedIn}
        />
      </div>
    </div>
  )
}

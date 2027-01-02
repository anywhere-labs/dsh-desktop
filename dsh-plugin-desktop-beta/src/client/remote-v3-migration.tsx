/**
 * One-time v2 -> v3 remote connection migration prompt: when an upgraded Profile previously had
 * legacy v2 remote control enabled (or v2 credentials on disk) and v3 Connector is not yet signed
 * in, show a minimal Onboarding-inspired split modal guiding the user to sign in and bind this
 * device in the v3 Remote Desktop & Connect modal.
 */
import { useEffect, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { AGENTS_ANYWHERE_WORDMARK } from './agents-anywhere-wordmark.ts'
import { ONBOARDING_STYLE_ATTRIBUTE } from './onboarding-style-scope.ts'
import phoneArtwork from '../native-ui/assets/agents-anywhere-phone.webp'
import tabletArtwork from '../native-ui/assets/agents-anywhere-tablet.webp'

const AGENT_BRIDGE_PACKAGE = '@agents-anywhere/dsh-agent-bridge'
const AGENT_BRIDGE_MANAGEMENT_PATH = '/api/agents-anywhere/agent-bridge'
const OPEN_REMOTE_MODAL_EVENT = 'dsh-agent-bridge:open-remote-modal'
const AGENTS_ANYWHERE_DOWNLOAD_URL = 'https://www.agents-anywhere.com'
const STYLE_ID = 'dsh-desktop-remote-v3-migration-styles'
const INITIAL_EVAL_DELAY_MS = 1_000
const PROMPT_CHECK_RETRY_MS = 1_200
const DIALOG_SETTLE_MS = 250
const DIALOG_POLL_MS = 600
const MAX_PROBE_ATTEMPTS = 12

const STYLES = `
.dshRemoteV3Modal[role="dialog"] {
  width: min(600px, 100%);
  padding: 0;
  gap: 0;
  border-radius: 24px;
  overflow: hidden;
}

.dshRemoteV3Card {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(200px, 0.85fr);
  min-height: 300px;
  color: var(--dsw-alias-label-primary);
}

.dshRemoteV3Close {
  position: absolute;
  top: 14px;
  right: 14px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 0;
  border-radius: 9999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}

@media (hover: hover) {
  .dshRemoteV3Close:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.dshRemoteV3Close:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.dshRemoteV3Left {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 28px;
  padding: 36px 28px 34px 36px;
  min-width: 0;
}

.dshRemoteV3Copy {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.dshRemoteV3Eyebrow {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 9px;
}

.dshRemoteV3Wordmark {
  display: inline-block;
  flex: none;
  font-size: 20px;
  fill: currentColor;
  color: var(--dsw-alias-label-primary);
}

.dshRemoteV3Jump {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 9px;
  border-radius: 9999px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Consolas, monospace);
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
}

.dshRemoteV3JumpMuted {
  color: var(--dsw-alias-label-tertiary);
  font-weight: 500;
}

.dshRemoteV3Title {
  margin: 4px 0 0;
  font-size: 24px;
  font-weight: 600;
  line-height: 1.3;
  letter-spacing: -0.02em;
  color: var(--dsw-alias-label-primary);
}

.dshRemoteV3Subtitle {
  margin: 0;
  font-size: 14px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
}

.dshRemoteV3DesktopNote {
  margin: 2px 0 0;
  padding-top: 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  font-size: 13px;
  line-height: 1.55;
  color: var(--dsw-alias-label-secondary);
}

.dshRemoteV3DownloadLink {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-weight: 500;
  color: var(--dsw-alias-state-business-primary, var(--dsw-alias-label-primary));
  text-decoration: none;
  white-space: nowrap;
  border-radius: 4px;
  transition: opacity 140ms ease;
}

@media (hover: hover) {
  .dshRemoteV3DownloadLink:hover {
    text-decoration: underline;
    text-underline-offset: 3px;
  }
}

.dshRemoteV3DownloadLink:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}

.dshRemoteV3Actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.dshRemoteV3Modal .dshRemoteV3PrimaryBtn {
  height: 40px;
  padding: 0 18px;
  border-radius: 9999px;
  gap: 6px;
}

.dshRemoteV3Modal .dshRemoteV3GhostBtn {
  height: 40px;
  padding: 0 14px;
  border-radius: 9999px;
  color: var(--dsw-alias-label-secondary);
}

.dshRemoteV3Right {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px 24px 28px;
  border-left: 0.5px solid var(--dsw-alias-border-l2);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-1) 75%, var(--dsw-alias-bg-layer-2));
}

.dshRemoteV3Devices {
  display: grid;
  grid-template-columns: repeat(20, minmax(0, 1fr));
  align-items: end;
  width: 100%;
  max-width: 220px;
  margin: 0;
}

.dshRemoteV3Devices img {
  grid-row: 1;
  width: 100%;
  height: auto;
  display: block;
  filter: drop-shadow(0 14px 20px color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent));
  user-select: none;
}

.dshRemoteV3Tablet {
  grid-column: 4 / 21;
}

.dshRemoteV3Phone {
  grid-column: 1 / 8;
  z-index: 1;
  transform: translateY(6%);
}

@media (max-width: 640px) {
  .dshRemoteV3Card {
    grid-template-columns: 1fr;
    min-height: auto;
  }

  .dshRemoteV3Right {
    display: none;
  }

  .dshRemoteV3Left {
    padding: 28px 24px 24px;
  }
}
`

function installRemoteV3MigrationStyles(): () => void {
  if (typeof document === 'undefined' || !document.head) return () => {}
  const existing = document.getElementById(STYLE_ID)
  if (existing !== null) {
    existing.textContent = STYLES
    return () => {}
  }
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.dataset.plugin = 'dsh-desktop/remote-v3-migration'
  style.textContent = STYLES
  document.head.append(style)
  return () => { style.remove() }
}

function AgentsAnywhereWordmark() {
  const { unitsPerEm, top, advance, path } = AGENTS_ANYWHERE_WORDMARK
  return (
    <svg
      role="img"
      aria-label="Agents Anywhere"
      viewBox={`0 ${-top} ${advance} ${top}`}
      overflow="visible"
      className="dshRemoteV3Wordmark"
      style={{
        width: `${advance / unitsPerEm}em`,
        height: `${top / unitsPerEm}em`,
      }}
    >
      <path d={path} />
    </svg>
  )
}

function CloseIcon() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true">
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  )
}

function ArrowRightIcon() {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12h14" />
      <path d="m12 5 7 7-7 7" />
    </svg>
  )
}

function ExternalLinkIcon() {
  return (
    <svg width={12} height={12} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 11L11 5" />
      <path d="M6 5h5v5" />
    </svg>
  )
}

interface AgentBridgeStatusResponse {
  readonly connector?: {
    readonly status?: {
      readonly loggedIn?: boolean
    }
  }
}

interface OptionalRemoteService {
  readonly pluginManager?: {
    setBundleEnabled?: (name: string, enabled: boolean) => Promise<unknown>
  }
}

function hasOtherBlockingUi(): boolean {
  if (typeof document === 'undefined') return true
  if (document.documentElement.hasAttribute(ONBOARDING_STYLE_ATTRIBUTE)) return true
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"]')
  for (const dialog of dialogs) {
    if (dialog.querySelector('[data-remote-v3-migration-dialog]') !== null) continue
    if (dialog.getAttribute('aria-modal') === 'false') continue
    if (dialog.closest('[hidden], [inert]') !== null) continue
    const style = window.getComputedStyle(dialog)
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') continue
    return true
  }
  return false
}

function getOptionalRemoteService(ctx: Context): OptionalRemoteService | undefined {
  try {
    const getter = (ctx as unknown as { get?: (name: string) => unknown }).get
    if (typeof getter !== 'function') return undefined
    return getter.call(ctx, 'remote') as OptionalRemoteService | undefined
  } catch {
    return undefined
  }
}

function openRemoteV3Modal(ctx: Context): void {
  const trigger = document.querySelector<HTMLButtonElement>('[data-agent-bridge-remote-trigger]')
  if (trigger) {
    window.dispatchEvent(new CustomEvent(OPEN_REMOTE_MODAL_EVENT, { detail: { tab: 'connection' } }))
    return
  }
  window.dispatchEvent(new CustomEvent(OPEN_REMOTE_MODAL_EVENT, { detail: { tab: 'connection' } }))
  // If the sidebar trigger hasn't mounted yet, fall back to opening the Remote Desktop & Connect page.
  setTimeout(() => {
    if (document.querySelector('[role="dialog"]') !== null) return
    const lateTrigger = document.querySelector<HTMLButtonElement>('[data-agent-bridge-remote-trigger]')
    if (lateTrigger) {
      lateTrigger.click()
      return
    }
    try {
      ctx.layout.selectPanel('agent-bridge' as MainPanelId)
    } catch {
      ctx.layout.selectPanel('plugins' as MainPanelId)
    }
  }, 180)
}

function RemoteV3MigrationOverlay({ ctx, t }: PropsLocale<'desktop-next'> & { ctx: Context }) {
  const zh = t('language') === 'zh'
  const [eligible, setEligible] = useState(false)
  const [hasLegacyDesktop, setHasLegacyDesktop] = useState(false)
  const [blockedByOtherDialog, setBlockedByOtherDialog] = useState(true)
  const [dismissed, setDismissed] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const bridge = window.desktopNext
    if (!bridge?.state || !bridge.command) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0

    const dismissSilently = async (): Promise<void> => {
      await bridge.command({ type: 'dismiss-remote-v3-migration' }).catch(() => {})
    }

    const evaluate = async (): Promise<void> => {
      if (cancelled) return
      let desktopState
      try {
        desktopState = await bridge.state()
      } catch {
        return
      }
      if (cancelled || !desktopState.remoteV3MigrationPending || desktopState.safeMode || desktopState.onboarding) return
      setHasLegacyDesktop(desktopState.remoteV3MigrationLegacyDesktop === true)

      try {
        const response = await fetch(AGENT_BRIDGE_MANAGEMENT_PATH, { cache: 'no-store' })
        if (response.ok) {
          const data = await response.json().catch(() => undefined) as AgentBridgeStatusResponse | undefined
          if (cancelled) return
          if (data?.connector?.status?.loggedIn === true) {
            await dismissSilently()
            return
          }
          setEligible(true)
          return
        }
      } catch {
        // Retry briefly while the Agent Bridge plugin finishes activating.
      }

      attempts += 1
      if (!cancelled && attempts < MAX_PROBE_ATTEMPTS) {
        timer = setTimeout(() => { void evaluate() }, PROMPT_CHECK_RETRY_MS)
      } else if (!cancelled) {
        setEligible(true)
      }
    }

    timer = setTimeout(() => { void evaluate() }, INITIAL_EVAL_DELAY_MS)
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [])

  // Wait for any startup / welcome dialog (e.g. Preview Notice) to close before presenting our modal.
  useEffect(() => {
    if (!eligible || dismissed || typeof document === 'undefined') return
    let cancelled = false
    let settleTimer: ReturnType<typeof setTimeout> | undefined

    const syncBlocking = (): void => {
      if (cancelled) return
      if (hasOtherBlockingUi()) {
        if (settleTimer !== undefined) {
          clearTimeout(settleTimer)
          settleTimer = undefined
        }
        setBlockedByOtherDialog(true)
        return
      }
      if (settleTimer !== undefined) return
      settleTimer = setTimeout(() => {
        settleTimer = undefined
        if (!cancelled && !hasOtherBlockingUi()) setBlockedByOtherDialog(false)
      }, DIALOG_SETTLE_MS)
    }

    syncBlocking()
    const observer = typeof MutationObserver !== 'undefined' && document.body
      ? new MutationObserver(syncBlocking)
      : undefined
    if (observer && document.body) {
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'inert', 'style', 'class'] })
    }
    const interval = setInterval(syncBlocking, DIALOG_POLL_MS)

    return () => {
      cancelled = true
      if (settleTimer !== undefined) clearTimeout(settleTimer)
      observer?.disconnect()
      clearInterval(interval)
    }
  }, [eligible, dismissed])

  const open = eligible && !dismissed && !blockedByOtherDialog
  const title = zh ? '远程插件已升级到 V3' : 'Remote plugin upgraded to V3'

  const handleDismiss = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await window.desktopNext?.command({ type: 'dismiss-remote-v3-migration' })
    } catch { /* ignore */ }
    finally {
      setBusy(false)
      setDismissed(true)
    }
  }

  const handleLoginNow = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await window.desktopNext?.command({ type: 'dismiss-remote-v3-migration' }).catch(() => {})
      if (!document.querySelector('[data-agent-bridge-remote-trigger]')) {
        const remote = getOptionalRemoteService(ctx)
        await remote?.pluginManager?.setBundleEnabled?.(AGENT_BRIDGE_PACKAGE, true).catch(() => {})
      }
    } finally {
      setBusy(false)
      setDismissed(true)
      setTimeout(() => { openRemoteV3Modal(ctx) }, 60)
    }
  }

  return (
    <Modal
      open={open}
      onClose={() => { void handleDismiss() }}
      title={title}
      headless
      className="dshRemoteV3Modal"
    >
      <div className="dshRemoteV3Card" data-remote-v3-migration-dialog="">
        <button
          type="button"
          className="dshRemoteV3Close"
          aria-label={zh ? '关闭提示' : 'Close notice'}
          disabled={busy}
          onClick={() => { void handleDismiss() }}
        >
          <CloseIcon />
        </button>

        <div className="dshRemoteV3Left">
          <div className="dshRemoteV3Copy">
            <div className="dshRemoteV3Eyebrow">
              <AgentsAnywhereWordmark />
              <span className="dshRemoteV3Jump">
                <span className="dshRemoteV3JumpMuted">V2</span>
                <span className="dshRemoteV3JumpMuted" aria-hidden="true">→</span>
                <span>V3</span>
              </span>
            </div>

            <h2 className="dshRemoteV3Title">{title}</h2>

            <p className="dshRemoteV3Subtitle">
              {zh ? '请重新注册登录并绑定当前设备。' : 'Please sign in again and bind this device.'}
            </p>

            {hasLegacyDesktop && (
              <p className="dshRemoteV3DesktopNote" data-remote-v3-legacy-desktop-note="">
                <span>
                  {zh ? 'Agents Anywhere 客户端已升级到 V3。' : 'Agents Anywhere Desktop has upgraded to V3. '}
                </span>
                <a
                  className="dshRemoteV3DownloadLink"
                  href={AGENTS_ANYWHERE_DOWNLOAD_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span>{zh ? '前往下载' : 'Download'}</span>
                  <ExternalLinkIcon />
                </a>
              </p>
            )}
          </div>

          <div className="dshRemoteV3Actions">
            <Button
              variant="primary"
              className="dshRemoteV3PrimaryBtn"
              disabled={busy}
              onClick={() => { void handleLoginNow() }}
            >
              <span>{zh ? '去登录并绑定' : 'Sign in & bind'}</span>
              <ArrowRightIcon />
            </Button>
            <Button
              variant="ghost"
              className="dshRemoteV3GhostBtn"
              disabled={busy}
              onClick={() => { void handleDismiss() }}
            >
              {zh ? '稍后再说' : 'Later'}
            </Button>
          </div>
        </div>

        <aside className="dshRemoteV3Right" aria-hidden="true">
          <figure className="dshRemoteV3Devices">
            <img className="dshRemoteV3Tablet" src={tabletArtwork} width="1500" height="1067" alt="" draggable={false} />
            <img className="dshRemoteV3Phone" src={phoneArtwork} width="720" height="1487" alt="" draggable={false} />
          </figure>
        </aside>
      </div>
    </Modal>
  )
}

export function registerRemoteV3MigrationPrompt(ctx: Context): void {
  if (typeof ctx.effect === 'function') {
    ctx.effect(installRemoteV3MigrationStyles, 'Remote v3 migration modal styles')
  }
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'desktop-next-remote-v3-migration',
    order: 95,
    locale: 'desktop-next',
    inject: () => ({ ctx }),
  }, RemoteV3MigrationOverlay))
}

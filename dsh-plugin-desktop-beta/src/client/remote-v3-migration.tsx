/**
 * One-time v2 -> v3 remote connection migration prompt: when an upgraded Profile previously had
 * legacy v2 remote control enabled (or v2 credentials on disk) and v3 Connector is not yet signed
 * in, show a clear modal guiding the user to sign in to the new v3 Remote Desktop & Connect modal.
 */
import { useEffect, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { ONBOARDING_STYLE_ATTRIBUTE } from './onboarding-style-scope.ts'

const AGENT_BRIDGE_PACKAGE = '@agents-anywhere/dsh-agent-bridge'
const AGENT_BRIDGE_MANAGEMENT_PATH = '/api/agents-anywhere/agent-bridge'
const OPEN_REMOTE_MODAL_EVENT = 'dsh-agent-bridge:open-remote-modal'
const INITIAL_EVAL_DELAY_MS = 1_000
const PROMPT_CHECK_RETRY_MS = 1_200
const DIALOG_SETTLE_MS = 250
const DIALOG_POLL_MS = 600
const MAX_PROBE_ATTEMPTS = 12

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
      title={zh ? '远程桌面与连接已升级至 3.0' : 'Remote Desktop & Connect upgraded to 3.0'}
      closeLabel={zh ? '关闭提示' : 'Close notice'}
      description={zh
        ? '检测到你之前开启过旧版（v2）远程控制。现已全面升级为新一代端到端加密「远程桌面与连接」（v3），旧版登录态已不再兼容，请重新登录一次以继续在手机和网页端远程连接本机。'
        : 'Legacy v2 Remote Control was enabled previously. Remote access has been upgraded to end-to-end encrypted Remote Desktop & Connect (v3). Please sign in again to reconnect from mobile or Web.'}
      footer={
        <>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => { void handleDismiss() }}>
            {zh ? '稍后再说' : 'Later'}
          </Button>
          <Button variant="primary" size="sm" disabled={busy} onClick={() => { void handleLoginNow() }}>
            {zh ? '立即登录 v3 远程' : 'Sign in to v3 remote'}
          </Button>
        </>
      }
    >
      <p
        data-remote-v3-migration-dialog=""
        style={{ margin: 0, fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' }}
      >
        {zh
          ? '升级后支持 Agents Anywhere 3.0 手机扫码登录、端到端加密安全码配对以及多 Agent 协议直连。你随时也可以从左下角侧边栏的「远程桌面与连接」打开控制面板。'
          : 'v3 adds Agents Anywhere 3.0 mobile QR login, end-to-end encrypted pairing, and ACP/AAP agent bridging. You can also open it anytime from “Remote Desktop & Connect” in the sidebar.'}
      </p>
    </Modal>
  )
}

export function registerRemoteV3MigrationPrompt(ctx: Context): void {
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'desktop-next-remote-v3-migration',
    order: 95,
    locale: 'desktop-next',
    inject: () => ({ ctx }),
  }, RemoteV3MigrationOverlay))
}

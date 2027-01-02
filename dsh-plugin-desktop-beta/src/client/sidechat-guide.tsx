/**
 * Right-sidebar Start (guide) card for the optional `@deepseek-ai/dsh-client-ui-sidechat` plugin.
 *
 * Earlier upstream releases expose side conversations through `/side` and the Session panel section
 * without adding a guide card on the right-sidebar Start tab. While the sidechat plugin is active
 * and registers no guide entry of its own, Desktop contributes one using the plugin's own `sidechat`
 * locale copy, icon, fork Remote and tab type so users can branch a side conversation directly from
 * the right sidebar, replacing the Start tab in place when creation succeeds.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { TabId } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { IconCompareSplitOutlineRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives'

/** Upstream tab kind registered by `@deepseek-ai/dsh-client-ui-sidechat`. */
export const SIDECHAT_KIND = 'sidechat'
/** Canonical resource prefix consumed by `@deepseek-ai/dsh-client-ui-sidechat`. */
export const SIDECHAT_ADDRESS = 'dsh-resource://sidechat/session/'
/** Companion tab-type identity that contributes the guide card without colliding with `sidechat`. */
export const SIDECHAT_GUIDE_ID = 'desktop-next:sidechat-guide'
/** Companion tab kind registered while upstream `sidechat` provides no guide entry of its own. */
export const SIDECHAT_GUIDE_KIND = 'desktop-sidechat-guide'
/** Root overlay slot identity for creation-failure toasts triggered from the guide card. */
export const SIDECHAT_GUIDE_NOTICE_ID = 'desktop-next-sidechat-guide-notice'
/** After Session Inspector (60) and before the More Tools menu. */
export const SIDECHAT_GUIDE_ORDER = 70

export type SidechatNoticeKey = 'createFailed' | 'noTurn' | 'subagentSource' | 'sideSource'
type SidechatCopyKey = 'title' | 'command.description' | 'loading' | SidechatNoticeKey

export interface SidechatGuideNotice {
  readonly serial: number
  readonly key: SidechatNoticeKey
}

interface SidechatForkRemote {
  fork(request: { readonly sessionId: SessionId }): Promise<
    | { readonly ok: true; readonly value: { readonly sessionId: SessionId } }
    | {
        readonly ok: false
        readonly error: {
          readonly code: string
          readonly details?: { readonly sessionId?: SessionId }
        }
      }
  >
}

interface SidechatGuideEntryInjected {
  readonly launch: (sessionId: SessionId, replaceTab?: TabId) => Promise<boolean>
}

interface SidechatGuideTabInjected extends SidechatGuideEntryInjected {
  readonly loadingText: () => string
}

interface SidechatGuideNoticeInjected {
  readonly hooks: { readonly notice: ObservableSnapshot<SidechatGuideNotice | null> }
  readonly dismiss: () => void
  readonly resolveText: (key: SidechatNoticeKey) => string
}

const FALLBACK_COPY: Readonly<Record<'zh' | 'en', Readonly<Record<SidechatCopyKey, string>>>> = {
  zh: {
    'title': '侧栏对话',
    'command.description': '从当前位置分支，在右侧栏继续',
    'loading': '正在打开对话…',
    'createFailed': '无法创建侧栏对话，请稍后再试',
    'noTurn': '当前会话还没有开始的轮次',
    'subagentSource': '子智能体会话不能创建侧栏对话',
    'sideSource': '侧栏对话里不能再创建侧栏对话',
  },
  en: {
    'title': 'Side conversation',
    'command.description': 'Branch from the current point and continue in the right sidebar',
    'loading': 'Opening conversation…',
    'createFailed': 'Could not create the side conversation. Try again later.',
    'noTurn': 'This session has no started turn',
    'subagentSource': 'A subagent conversation cannot start a side conversation.',
    'sideSource': 'A side conversation cannot start another side conversation.',
  },
}

const STYLES = `
.dshNextSidechatGuideEntry {
  display: flex;
  gap: 14px;
  align-items: center;
  box-sizing: border-box;
  width: 380px;
  max-width: 100%;
  min-height: 56px;
  padding: 14px 20px;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  text-align: left;
  background: var(--dsw-alias-bg-layer-1);
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsl-guide-entry-radius);
  cursor: pointer;
}
@media (hover: hover) {
  .dshNextSidechatGuideEntry:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.dshNextSidechatGuideEntry:disabled {
  opacity: 0.65;
  cursor: progress;
}
.dshNextSidechatGuideIcon {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  color: var(--dsw-alias-label-secondary);
}
.dshNextSidechatGuideText {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.dshNextSidechatGuideTitle {
  overflow: hidden;
  font-size: 14px;
  line-height: 1.4;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.dshNextSidechatGuideDescription {
  overflow: hidden;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 1.4;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.dshNextSidechatGuideLoading {
  margin: 0;
  padding: 20px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 13px;
  line-height: 1.5;
}
`

function createNoticeStore(): ObservableSnapshot<SidechatGuideNotice | null> & { set(next: SidechatGuideNotice | null): void } {
  let current: SidechatGuideNotice | null = null
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: (next) => {
      current = next
      for (const listener of [...listeners]) listener()
    },
  }
}

/** Increment a trailing fork number while preserving half-width or full-width parentheses. */
function incrementedTitle(title: string): string {
  const ascii = /^(.*?)\((\d+)\)$/u.exec(title)
  if (ascii?.[1] !== undefined && ascii[2] !== undefined) {
    return `${ascii[1]}(${BigInt(ascii[2]) + 1n})`
  }
  const fullWidth = /^(.*?)（(\d+)）$/u.exec(title)
  if (fullWidth?.[1] !== undefined && fullWidth[2] !== undefined) {
    return `${fullWidth[1]}（${BigInt(fullWidth[2]) + 1n}）`
  }
  return `${title} (1)`
}

/** Number a forked side conversation after its source, skipping titles already in use. */
export function increasedForkTitle(title: string, taken: ReadonlySet<string>): string {
  let next = incrementedTitle(title)
  while (taken.has(next)) next = incrementedTitle(next)
  return next
}

/** Read localized copy from the upstream `sidechat` namespace when present, falling back to Desktop zh/en. */
export function readSidechatCopy(locale: Context['locale'], key: SidechatCopyKey): string {
  const translate = locale.bind('sidechat' as never) as (lookup: string) => string
  const resolved = translate(key)
  if (resolved !== key) return resolved
  const isZh = locale.bind('desktop-next')('language') === 'zh'
  return (isZh ? FALLBACK_COPY.zh : FALLBACK_COPY.en)[key]
}

/** Install styles matching `GuideBody`'s native entry capsules while the sidechat guide card is mounted. */
function installSidechatGuideStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  const style = document.createElement('style')
  style.dataset.plugin = 'dsh-plugin-desktop-beta/sidechat-guide'
  style.textContent = STYLES
  document.head.append(style)
  return () => style.remove()
}

/** Host and Client share one tsconfig, so cast `ctx.sessions` to the Client `ISessions` contract. */
function clientSessions(ctx: Context): ISessions {
  return ctx.sessions as unknown as ISessions
}

/** Forks via `remote.sidechat.fork`, numbers the title, waits for listing, and opens in place of the Start tab. */
export class SidechatGuideControl {
  readonly notice = createNoticeStore()
  private serial = 0
  private closed = false
  private readonly inFlight = new Set<string>()
  private readonly waiting = new Set<() => void>()

  constructor(private readonly ctx: Context) {}

  async launch(sessionId: SessionId, replaceTab?: TabId): Promise<boolean> {
    if (this.closed) return false
    const key = `${sessionId}:${replaceTab ?? ''}`
    if (this.inFlight.has(key)) return false
    const origin = clientSessions(this.ctx).list.getSnapshot().byId[sessionId]?.origin
    if (origin === 'subagent' || origin === 'side') {
      this.notice.set({ serial: ++this.serial, key: origin === 'subagent' ? 'subagentSource' : 'sideSource' })
      return false
    }
    this.inFlight.add(key)
    try {
      return await this.create(sessionId, replaceTab)
    } finally {
      this.inFlight.delete(key)
    }
  }

  dismiss(): void {
    this.notice.set(null)
  }

  dispose(): void {
    this.closed = true
    for (const release of this.waiting) release()
    this.waiting.clear()
  }

  private async create(sessionId: SessionId, replaceTab?: TabId): Promise<boolean> {
    const sourceTitle = clientSessions(this.ctx).list.getSnapshot().byId[sessionId]?.title
    let result: Awaited<ReturnType<SidechatForkRemote['fork']>>
    try {
      const sidechatRemote = (this.ctx.remote as unknown as { readonly sidechat?: SidechatForkRemote }).sidechat
      if (sidechatRemote === undefined) {
        this.notice.set({ serial: ++this.serial, key: 'createFailed' })
        return false
      }
      result = await sidechatRemote.fork({ sessionId })
    } catch (error: unknown) {
      if (this.closed) return false
      this.ctx.logger.error('Side conversation creation failed', error)
      this.notice.set({ serial: ++this.serial, key: 'createFailed' })
      return false
    }
    if (this.closed) return false
    if (result.ok) {
      return await this.open(result.value.sessionId, sessionId, sourceTitle, replaceTab)
    }
    const { error } = result
    if (error.code === 'session/workspace-attach-failed' && error.details?.sessionId !== undefined) {
      this.ctx.logger.error('Side conversation setup failed after creation', error)
      return await this.open(error.details.sessionId, sessionId, sourceTitle, replaceTab)
    }
    const unavailable = error.code === 'session/fork-unavailable'
    this.notice.set({ serial: ++this.serial, key: unavailable ? 'noTurn' : 'createFailed' })
    if (!unavailable) this.ctx.logger.error('Side conversation creation failed', error)
    return false
  }

  private async open(
    childId: SessionId,
    mainSessionId: SessionId,
    sourceTitle: string | undefined,
    replaceTab?: TabId,
  ): Promise<boolean> {
    if (sourceTitle !== undefined) {
      const list = clientSessions(this.ctx).list.getSnapshot()
      const taken = new Set(list.ids.flatMap(id => list.byId[id]?.title ?? []))
      try {
        const renamed = await this.ctx.remote.session.rename({
          sessionId: childId,
          title: increasedForkTitle(sourceTitle, taken),
        })
        if (this.closed) return false
        if (!renamed.ok) this.ctx.logger.error('Side conversation setup failed after creation', renamed.error)
      } catch (error: unknown) {
        if (this.closed) return false
        this.ctx.logger.error('Side conversation setup failed after creation', error)
      }
    }
    await this.listed(childId)
    if (this.closed) return false
    this.ctx.sidebarRight.openResourceIn(mainSessionId, `${SIDECHAT_ADDRESS}${encodeURIComponent(childId)}`, {
      kind: SIDECHAT_KIND,
      ...replaceTab === undefined ? {} : { replaceTab },
    })
    return true
  }

  private listed(childId: SessionId): Promise<void> {
    const { list } = clientSessions(this.ctx)
    if (list.getSnapshot().byId[childId] !== undefined) return Promise.resolve()
    return new Promise((resolve) => {
      const release = (): void => {
        unsubscribe()
        this.waiting.delete(release)
        resolve()
      }
      const unsubscribe = list.subscribe(() => {
        if (list.getSnapshot().byId[childId] !== undefined) release()
      })
      this.waiting.add(release)
    })
  }
}

/** Guide card on the right-sidebar Start tab, styled identically to native `EntryBox` capsules. */
export function SidechatGuideEntry({
  title, description, kind, sessionId, useTabInfo, launch,
}: PropsRuntime<'sidebar.right.tab.guide.entry'> & InjectFace<SidechatGuideEntryInjected>): ReactNode {
  const { tab } = useTabInfo()
  const [busy, setBusy] = useState(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const onClick = useCallback(() => {
    if (busy) return
    setBusy(true)
    void launch(sessionId, tab.id).finally(() => {
      if (alive.current) setBusy(false)
    })
  }, [busy, launch, sessionId, tab.id])
  return (
    <button
      type="button"
      className="dshNextSidechatGuideEntry"
      data-sidebar-right-guide-entry={kind}
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={onClick}
    >
      <span className="dshNextSidechatGuideIcon" aria-hidden="true">
        <IconCompareSplitOutlineRegular size={description === undefined ? 22 : 26} />
      </span>
      <span className="dshNextSidechatGuideText">
        <span className="dshNextSidechatGuideTitle">{title}</span>
        {description !== undefined && <span className="dshNextSidechatGuideDescription">{description}</span>}
      </span>
    </button>
  )
}

/** Fallback tab body if `openTab('desktop-sidechat-guide')` is invoked programmatically (e.g. from a menu action). */
function SidechatGuideLauncherTab({
  sessionId, useTabInfo, launch, loadingText,
}: PropsRuntime<'sidebar.right.pane.tab'> & InjectFace<SidechatGuideTabInjected>): ReactNode {
  const { tab } = useTabInfo()
  const started = useRef(false)
  useEffect(() => {
    if (started.current) return
    started.current = true
    let active = true
    void launch(sessionId, tab.id).then((opened) => {
      if (!opened && active) tab.actions.openTab('guide', { replaceTab: true })
    })
    return () => { active = false }
  }, [launch, sessionId, tab.actions, tab.id])
  return <p className="dshNextSidechatGuideLoading" role="status">{loadingText()}</p>
}

/** Root overlay Toast matching upstream `SidechatToast` for failures triggered from the Start card. */
function SidechatGuideToast({
  useNotice, dismiss, resolveText,
}: PropsRuntime<'shell.overlay'> & InjectFace<SidechatGuideNoticeInjected>): ReactNode {
  const notice = useNotice(value => value)
  return notice === null ? null : <Toast key={notice.serial} text={resolveText(notice.key)} onDone={dismiss} />
}

function mountSidechatGuide(ctx: Context): () => void {
  const disposeStyles = installSidechatGuideStyles()
  const control = new SidechatGuideControl(ctx)
  const disposeNotice = ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: SIDECHAT_GUIDE_NOTICE_ID,
    inject: (): SidechatGuideNoticeInjected => ({
      hooks: { notice: control.notice },
      dismiss: () => { control.dismiss() },
      resolveText: key => readSidechatCopy(ctx.locale, key),
    }),
  }, SidechatGuideToast))
  const disposeEntry = ctx.slots.inject('sidebar.right.tab.guide.entry', () => ctx.slots.register({
    name: 'sidebar.right.tab.guide.entry',
    key: SIDECHAT_GUIDE_ID,
    inject: (): SidechatGuideEntryInjected => ({
      launch: (sessionId, replaceTab) => control.launch(sessionId, replaceTab),
    }),
  }, SidechatGuideEntry))
  const disposeTab = ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: SIDECHAT_GUIDE_ID,
    inject: (): SidechatGuideTabInjected => ({
      launch: (sessionId, replaceTab) => control.launch(sessionId, replaceTab),
      loadingText: () => readSidechatCopy(ctx.locale, 'loading'),
    }),
  }, SidechatGuideLauncherTab))
  const disposeType = ctx.sidebarRightTabs.register({
    id: SIDECHAT_GUIDE_ID,
    kind: SIDECHAT_GUIDE_KIND,
    title: () => readSidechatCopy(ctx.locale, 'title'),
    guide: [{
      id: 'open',
      order: SIDECHAT_GUIDE_ORDER,
      title: () => readSidechatCopy(ctx.locale, 'title'),
      description: () => readSidechatCopy(ctx.locale, 'command.description'),
      icon: IconCompareSplitOutlineRegular,
    }],
  })
  return () => {
    disposeType()
    disposeTab()
    disposeEntry()
    disposeNotice()
    control.dispose()
    disposeStyles()
  }
}

/**
 * Watch for the optional sidechat plugin and expose a Start-tab entry whenever `sidechat` is active
 * without declaring a guide entry of its own.
 * @param ctx - Desktop client context.
 */
export function registerSidechatGuide(ctx: Context): void {
  ctx.inject(
    ['remote', 'remote.sidechat' as never, 'remote.session', 'sidebarRight', 'sidebarRightTabs', 'sessions', 'slots', 'locale'],
    (inner) => {
      inner.effect(() => {
        let disposeGuide: (() => void) | undefined
        let reconciling = false
        let dirty = false

        const reconcile = (): void => {
          if (reconciling) {
            dirty = true
            return
          }
          reconciling = true
          try {
            do {
              dirty = false
              const sidechat = inner.sidebarRightTabs.get(SIDECHAT_KIND)
              const needed = sidechat !== undefined && (sidechat.guide?.length ?? 0) === 0
              if (needed && disposeGuide === undefined) {
                disposeGuide = mountSidechatGuide(inner)
              } else if (!needed && disposeGuide !== undefined) {
                const dispose = disposeGuide
                disposeGuide = undefined
                dispose()
              }
            } while (dirty)
          } finally {
            reconciling = false
          }
        }

        const unsubscribe = inner.sidebarRightTabs.subscribe(reconcile)
        reconcile()
        return () => {
          unsubscribe()
          const dispose = disposeGuide
          disposeGuide = undefined
          dispose?.()
        }
      }, 'Sidechat right-sidebar guide entry')
    },
  )
}

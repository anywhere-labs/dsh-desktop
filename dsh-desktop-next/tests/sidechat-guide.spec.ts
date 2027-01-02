import { createElement } from 'react'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SidebarRightTabDefinition, TabId } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'

const mockPrimitives = vi.hoisted(() => ({
  IconCompareSplitOutlineRegular: ({ size }: { size?: number }) =>
    createElement('svg', { 'data-icon': 'compare-split', 'data-size': size }),
  Toast: ({ text }: { text: string }) => createElement('div', { 'data-toast': text }),
}))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => mockPrimitives)

import { IconCompareSplitOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  increasedForkTitle,
  readSidechatCopy,
  registerSidechatGuide,
  SIDECHAT_ADDRESS,
  SIDECHAT_GUIDE_ID,
  SIDECHAT_GUIDE_KIND,
  SIDECHAT_GUIDE_NOTICE_ID,
  SIDECHAT_GUIDE_ORDER,
  SIDECHAT_KIND,
  SidechatGuideControl,
  SidechatGuideEntry,
} from '../src/client/sidechat-guide.tsx'

type SessionRow = {
  id: SessionId
  title?: string
  origin?: 'subagent' | 'side'
}

function createFakeSessions(initial: SessionRow[]) {
  const byId: Record<string, SessionRow> = {}
  const ids: SessionId[] = []
  for (const row of initial) {
    byId[row.id] = row
    ids.push(row.id)
  }
  const listeners = new Set<() => void>()
  return {
    list: {
      getSnapshot: () => ({ ids: [...ids], byId: { ...byId } }),
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    announce(row: SessionRow) {
      byId[row.id] = row
      if (!ids.includes(row.id)) ids.push(row.id)
      for (const listener of [...listeners]) listener()
    },
  }
}

function createFakeTabRegistry() {
  const kinds = new Map<string, SidebarRightTabDefinition>()
  const listeners = new Set<() => void>()
  const notify = () => { for (const listener of [...listeners]) listener() }
  return {
    get: (kind: string) => kinds.get(kind),
    register(definition: SidebarRightTabDefinition) {
      if (kinds.has(definition.kind)) {
        throw new Error(`duplicate tab kind: ${definition.kind}`)
      }
      kinds.set(definition.kind, definition)
      notify()
      return () => {
        if (kinds.get(definition.kind) === definition) {
          kinds.delete(definition.kind)
          notify()
        }
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    guideEntries() {
      return [...kinds.values()]
        .flatMap(def => (def.guide ?? []).map(entry => ({ ...entry, kind: def.kind, providerId: def.id })))
        .sort((left, right) => left.order - right.order)
    },
  }
}

function createFakeLocale(dictionaries: Record<string, Record<string, string>> = {}) {
  return {
    bind: (ns: string) => (key: string) => dictionaries[ns]?.[key] ?? key,
  }
}

function createFakeContext(options: {
  sessions?: ReturnType<typeof createFakeSessions>
  fork?: ReturnType<typeof vi.fn>
  rename?: ReturnType<typeof vi.fn>
  dictionaries?: Record<string, Record<string, string>>
  tabs?: ReturnType<typeof createFakeTabRegistry>
} = {}) {
  const sessions = options.sessions ?? createFakeSessions([{ id: 's-main' as SessionId, title: 'Main chat' }])
  const fork = options.fork ?? vi.fn(async () => ({ ok: true as const, value: { sessionId: 's-child' as SessionId } }))
  const rename = options.rename ?? vi.fn(async () => ({ ok: true as const, value: {} }))
  const openResourceIn = vi.fn()
  const tabs = options.tabs ?? createFakeTabRegistry()
  const activeSlots = new Map<string, { options: Record<string, unknown>; component: unknown }>()
  const slotKey = (opts: Record<string, unknown>) => `${String(opts.name)}:${String(opts.key ?? opts.id ?? '')}`
  const cleanups: (() => void)[] = []
  let injectCallback: ((inner: unknown) => void) | undefined

  const ctx = {
    logger: { error: vi.fn(), warn: vi.fn() },
    locale: createFakeLocale(options.dictionaries ?? {
      'desktop-next': { language: 'zh' },
      'sidechat': {
        'title': '侧栏对话',
        'command.description': '从当前位置分支，在右侧栏继续',
        'loading': '正在打开对话…',
        'noTurn': '当前会话还没有开始的轮次',
        'subagentSource': '子智能体会话不能创建侧栏对话',
        'sideSource': '侧栏对话里不能再创建侧栏对话',
        'createFailed': '无法创建侧栏对话，请稍后再试',
      },
    }),
    sessions,
    remote: {
      sidechat: { fork },
      session: { rename },
    },
    sidebarRight: { openResourceIn },
    sidebarRightTabs: tabs,
    slots: {
      inject: (_name: string, register: () => () => void) => {
        const dispose = register()
        return () => { dispose() }
      },
      register: (slotOptions: Record<string, unknown>, component: unknown) => {
        const key = slotKey(slotOptions)
        activeSlots.set(key, { options: slotOptions, component })
        return () => { activeSlots.delete(key) }
      },
    },
    effect: (run: () => (() => void) | void) => {
      const dispose = run()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return () => { dispose?.() }
    },
    inject: (_deps: readonly string[], callback: (inner: unknown) => void) => {
      injectCallback = callback
      callback(ctx)
    },
    disposeAll: () => {
      for (const cleanup of cleanups.splice(0).reverse()) cleanup()
    },
  }

  return { ctx, sessions, fork, rename, openResourceIn, tabs, activeSlots, getInjectCallback: () => injectCallback }
}

describe('increasedForkTitle', () => {
  it('increments ASCII and full-width numbers while skipping taken titles', () => {
    expect(increasedForkTitle('Design', new Set())).toBe('Design (1)')
    expect(increasedForkTitle('Design', new Set(['Design (1)', 'Design (2)']))).toBe('Design (3)')
    expect(increasedForkTitle('方案（1）', new Set(['方案（2）']))).toBe('方案（3）')
  })
})

describe('readSidechatCopy', () => {
  it('prefers the upstream sidechat locale dictionary and falls back to Desktop zh/en when absent', () => {
    const jaLocale = createFakeLocale({
      'sidechat': { 'title': 'サイド会話', 'command.description': '現在の位置から分岐し、右サイドバーで続ける' },
      'desktop-next': { language: 'en' },
    })
    expect(readSidechatCopy(jaLocale as never, 'title')).toBe('サイド会話')
    expect(readSidechatCopy(jaLocale as never, 'command.description')).toBe('現在の位置から分岐し、右サイドバーで続ける')

    const fallbackZh = createFakeLocale({ 'desktop-next': { language: 'zh' } })
    expect(readSidechatCopy(fallbackZh as never, 'title')).toBe('侧栏对话')
    expect(readSidechatCopy(fallbackZh as never, 'noTurn')).toBe('当前会话还没有开始的轮次')

    const fallbackEn = createFakeLocale({ 'desktop-next': { language: 'en' } })
    expect(readSidechatCopy(fallbackEn as never, 'title')).toBe('Side conversation')
  })
})

describe('registerSidechatGuide', () => {
  it('adds a right-sidebar guide card only while sidechat is registered without its own guide entry', () => {
    const { ctx, tabs, activeSlots } = createFakeContext()
    registerSidechatGuide(ctx as never)

    // Before sidechat registers its tab type, Desktop adds nothing.
    expect(tabs.get(SIDECHAT_GUIDE_KIND)).toBeUndefined()
    expect(activeSlots.size).toBe(0)

    // Sidechat registers its tab type without a guide entry -> Desktop contributes one at order 70.
    const disposeSidechat = tabs.register({
      id: '@deepseek-ai/dsh-client-ui-sidechat',
      kind: SIDECHAT_KIND,
      patterns: [`${SIDECHAT_ADDRESS}**`],
      title: () => '侧栏对话',
    })
    const guideEntry = tabs.guideEntries().find(entry => entry.kind === SIDECHAT_GUIDE_KIND)
    expect(guideEntry).toBeDefined()
    expect(guideEntry?.providerId).toBe(SIDECHAT_GUIDE_ID)
    expect(guideEntry?.order).toBe(SIDECHAT_GUIDE_ORDER)
    expect(guideEntry?.title()).toBe('侧栏对话')
    expect(guideEntry?.description?.()).toBe('从当前位置分支，在右侧栏继续')
    expect(guideEntry?.icon).toBe(IconCompareSplitOutlineRegular)
    expect(activeSlots.has(`sidebar.right.tab.guide.entry:${SIDECHAT_GUIDE_ID}`)).toBe(true)
    expect(activeSlots.has(`sidebar.right.pane.tab:${SIDECHAT_GUIDE_ID}`)).toBe(true)
    expect(activeSlots.has(`shell.overlay:${SIDECHAT_GUIDE_NOTICE_ID}`)).toBe(true)

    // When sidechat is disabled/unregistered, Desktop withdraws its card and slots.
    disposeSidechat()
    expect(tabs.get(SIDECHAT_GUIDE_KIND)).toBeUndefined()
    expect(activeSlots.size).toBe(0)

    // If a future upstream release ships its own guide entry on `sidechat`, Desktop stays out of the way.
    const disposeUpstreamWithGuide = tabs.register({
      id: '@deepseek-ai/dsh-client-ui-sidechat',
      kind: SIDECHAT_KIND,
      patterns: [`${SIDECHAT_ADDRESS}**`],
      title: () => '侧栏对话',
      guide: [{ id: 'upstream', order: 70, title: () => '侧栏对话' }],
    })
    expect(tabs.get(SIDECHAT_GUIDE_KIND)).toBeUndefined()
    expect(activeSlots.size).toBe(0)

    disposeUpstreamWithGuide()
    ctx.disposeAll()
  })

  it('injects `remote` under real Cordis strict service access so clicking the Start card forks and opens', async () => {
    const sessions = createFakeSessions([{ id: 's-main' as SessionId, title: 'Live chat' }])
    const fork = vi.fn(async () => ({ ok: true as const, value: { sessionId: 's-child' as SessionId } }))
    const rename = vi.fn(async () => ({ ok: true as const, value: {} }))
    const openResourceIn = vi.fn()
    const tabs = createFakeTabRegistry()
    const activeSlots = new Map<string, { options: Record<string, unknown>; component: unknown }>()

    class FakeRemoteService extends Service {
      readonly sidechat = { fork }
      readonly session = { rename }
      constructor(ctx: Context) {
        super(ctx, 'remote')
      }
    }

    const root = new Context()
    await root.plugin(FakeRemoteService).await()
    root.provide('remote.sidechat' as never, { fork })
    root.provide('remote.session' as never, { rename })
    root.provide('sidebarRight' as never, { openResourceIn })
    root.provide('sidebarRightTabs' as never, tabs)
    root.provide('sessions' as never, sessions)
    root.provide('locale' as never, createFakeLocale({ 'desktop-next': { language: 'zh' } }))
    root.provide('slots' as never, {
      inject: (_name: string, register: () => () => void) => {
        const dispose = register()
        return () => { dispose() }
      },
      register: (slotOptions: Record<string, unknown>, component: unknown) => {
        const key = `${String(slotOptions.name)}:${String(slotOptions.key ?? slotOptions.id ?? '')}`
        activeSlots.set(key, { options: slotOptions, component })
        return () => { activeSlots.delete(key) }
      },
    })

    // Mount through a real plugin that does not declare `remote` at the top level, mirroring Desktop's client entry.
    await root.plugin({
      name: 'desktop-client-entry',
      inject: ['slots', 'locale'],
      apply(ctx) {
        registerSidechatGuide(ctx)
      },
    }).await()

    const disposeSidechat = tabs.register({
      id: '@deepseek-ai/dsh-client-ui-sidechat',
      kind: SIDECHAT_KIND,
      patterns: [`${SIDECHAT_ADDRESS}**`],
      title: () => '侧栏对话',
    })

    const slot = activeSlots.get(`sidebar.right.tab.guide.entry:${SIDECHAT_GUIDE_ID}`)
    expect(slot).toBeDefined()
    const injected = (slot!.options.inject as () => { launch: (id: SessionId, tabId?: TabId) => Promise<boolean> })()
    const pending = injected.launch('s-main' as SessionId, 'tab-start' as TabId)
    await vi.waitFor(() => {
      expect(fork).toHaveBeenCalledWith({ sessionId: 's-main' })
      expect(rename).toHaveBeenCalledWith({ sessionId: 's-child', title: 'Live chat (1)' })
    })
    sessions.announce({ id: 's-child' as SessionId, title: 'Live chat (1)', origin: 'side' })
    await expect(pending).resolves.toBe(true)
    expect(openResourceIn).toHaveBeenCalledWith(
      's-main',
      `${SIDECHAT_ADDRESS}s-child`,
      { kind: SIDECHAT_KIND, replaceTab: 'tab-start' },
    )

    disposeSidechat()
    await root.fiber.dispose()
  })
})

describe('SidechatGuideControl', () => {
  it('forks, numbers the title, waits for listing, and replaces the Start tab in place', async () => {
    const sessions = createFakeSessions([
      { id: 's-main' as SessionId, title: 'Debug SSH' },
      { id: 's-other' as SessionId, title: 'Debug SSH (1)' },
    ])
    const { ctx, fork, rename, openResourceIn } = createFakeContext({ sessions })
    const control = new SidechatGuideControl(ctx as never)

    const pending = control.launch('s-main' as SessionId, 'tab-guide-1' as TabId)
    await vi.waitFor(() => {
      expect(fork).toHaveBeenCalledWith({ sessionId: 's-main' })
      expect(rename).toHaveBeenCalledWith({ sessionId: 's-child', title: 'Debug SSH (2)' })
    })
    expect(openResourceIn).not.toHaveBeenCalled()

    sessions.announce({ id: 's-child' as SessionId, title: 'Debug SSH (2)', origin: 'side' })
    await expect(pending).resolves.toBe(true)
    expect(openResourceIn).toHaveBeenCalledWith(
      's-main',
      `${SIDECHAT_ADDRESS}s-child`,
      { kind: SIDECHAT_KIND, replaceTab: 'tab-guide-1' },
    )
    expect(control.notice.getSnapshot()).toBeNull()
  })

  it('keeps the Start tab open and publishes the localized notice key on refusal or failure', async () => {
    const sessions = createFakeSessions([
      { id: 's-empty' as SessionId, title: 'Empty' },
      { id: 's-sub' as SessionId, title: 'Sub', origin: 'subagent' },
      { id: 's-side' as SessionId, title: 'Side', origin: 'side' },
    ])
    const fork = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: { code: 'session/fork-unavailable' } })
      .mockRejectedValueOnce(new Error('network down'))
    const { ctx, openResourceIn } = createFakeContext({ sessions, fork })
    const control = new SidechatGuideControl(ctx as never)

    await expect(control.launch('s-sub' as SessionId, 'tab-1' as TabId)).resolves.toBe(false)
    expect(control.notice.getSnapshot()?.key).toBe('subagentSource')
    expect(fork).not.toHaveBeenCalled()

    await expect(control.launch('s-side' as SessionId, 'tab-1' as TabId)).resolves.toBe(false)
    expect(control.notice.getSnapshot()?.key).toBe('sideSource')
    expect(fork).not.toHaveBeenCalled()

    await expect(control.launch('s-empty' as SessionId, 'tab-1' as TabId)).resolves.toBe(false)
    expect(control.notice.getSnapshot()?.key).toBe('noTurn')

    await expect(control.launch('s-empty' as SessionId, 'tab-1' as TabId)).resolves.toBe(false)
    expect(control.notice.getSnapshot()?.key).toBe('createFailed')
    expect(openResourceIn).not.toHaveBeenCalled()

    control.dismiss()
    expect(control.notice.getSnapshot()).toBeNull()
  })

  it('still opens the child on workspace-attach-failed and deduplicates rapid double clicks', async () => {
    const sessions = createFakeSessions([{ id: 's-main' as SessionId, title: 'Main' }])
    let resolveFork!: (value: unknown) => void
    const fork = vi.fn(() => new Promise(resolve => { resolveFork = resolve }))
    const { ctx, openResourceIn } = createFakeContext({ sessions, fork })
    const control = new SidechatGuideControl(ctx as never)

    const first = control.launch('s-main' as SessionId, 'tab-guide' as TabId)
    const second = control.launch('s-main' as SessionId, 'tab-guide' as TabId)
    await expect(second).resolves.toBe(false)
    expect(fork).toHaveBeenCalledOnce()

    sessions.announce({ id: 's-partial' as SessionId, origin: 'side' })
    resolveFork({ ok: false, error: { code: 'session/workspace-attach-failed', details: { sessionId: 's-partial' } } })
    await expect(first).resolves.toBe(true)
    expect(openResourceIn).toHaveBeenCalledWith(
      's-main',
      `${SIDECHAT_ADDRESS}s-partial`,
      { kind: SIDECHAT_KIND, replaceTab: 'tab-guide' },
    )
  })
})

describe('SidechatGuideEntry', () => {
  it('renders the Start capsule matching GuideBody density rules', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server')
    const baseProps = {
      entryId: 'open',
      kind: SIDECHAT_GUIDE_KIND,
      title: '侧栏对话',
      sessionId: 's-main' as SessionId,
      useTabInfo: () => ({ tab: { id: 'tab-guide' as TabId } }),
      launch: vi.fn(async () => true),
    }

    const compact = renderToStaticMarkup(createElement(SidechatGuideEntry as never, baseProps as never))
    expect(compact).toContain(`data-sidebar-right-guide-entry="${SIDECHAT_GUIDE_KIND}"`)
    expect(compact).toContain('data-icon="compare-split"')
    expect(compact).toContain('data-size="22"')
    expect(compact).toContain('侧栏对话')
    expect(compact).not.toContain('dshNextSidechatGuideDescription')

    const described = renderToStaticMarkup(createElement(SidechatGuideEntry as never, {
      ...baseProps,
      description: '从当前位置分支，在右侧栏继续',
    } as never))
    expect(described).toContain('data-size="26"')
    expect(described).toContain('dshNextSidechatGuideDescription')
    expect(described).toContain('从当前位置分支，在右侧栏继续')
  })

  it('references primitives exported by the official client runtime', () => {
    const require = createRequire(import.meta.url)
    const primitivesClient = readFileSync(require.resolve('@deepseek-ai/dsh-client-ui-primitives/client'), 'utf8')
    expect(primitivesClient).toContain('exports.IconCompareSplitOutlineRegular=')
    expect(primitivesClient).toContain('exports.Toast=')
  })
})

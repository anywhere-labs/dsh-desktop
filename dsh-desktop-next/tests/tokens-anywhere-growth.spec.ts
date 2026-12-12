import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { CloudExperimentsSnapshot, DesktopCloudBridge } from '../src/desktop-contract.ts'
import { registerTokensAnywhereGrowth } from '../src/client/tokens-anywhere-growth.tsx'

const GROWTH_PANEL_ID = 'desktop-next-tokens-anywhere-growth'
const TOKENS_ANYWHERE_PANEL_ID = 'tokens-anywhere'
const PLACEMENT_CHANGED_EVENT = 'tokens-anywhere:placement-changed'

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise<void>(resolve => { setTimeout(resolve, 0) })
}

function sidebarSnapshot(overrides: Partial<CloudExperimentsSnapshot> = {}, decisionOverrides: Record<string, unknown> = {}): CloudExperimentsSnapshot {
  return {
    enabled: true,
    locked: false,
    killSwitch: false,
    fetchedAt: null,
    dismissed: {},
    experiments: {
      tokens_anywhere_growth: {
        enabled: true,
        batchId: 'batch-1',
        groupId: 'grp-sidebar',
        payload: {
          entryType: 'sidebar',
          bonus: { enabled: true, amount: '5.00', currency: 'CNY', exhausted: false, onExhausted: 'fallback_no_bonus' },
        },
        ...decisionOverrides,
      },
    },
    ...overrides,
  }
}

interface HarnessOptions {
  initialSnapshot: CloudExperimentsSnapshot
  refreshedSnapshot?: CloudExperimentsSnapshot
  initialSidebarEntries?: Array<{ options?: { id?: string; key?: string }; id?: string; key?: string }>
  fetchHandler: (url: string, init?: RequestInit) => Promise<Response> | Response
}

function setupGrowthHarness(options: HarnessOptions) {
  const events: Array<{ type: string; detail: unknown }> = []
  const subscribers = new Set<(snapshot: CloudExperimentsSnapshot) => void>()
  const tracked: unknown[] = []
  const selectedPanels: string[] = []
  const registeredSlots = new Map<string, Array<{ options: Record<string, unknown>; dispose: () => void }>>()
  const sidebarEntries: Array<{ options?: { id?: string; key?: string }; id?: string; key?: string }> = [
    ...(options.initialSidebarEntries ?? []),
  ]
  let effectCleanup: (() => void) | undefined

  const cloud: DesktopCloudBridge = {
    snapshot: vi.fn(async () => options.initialSnapshot),
    refresh: vi.fn(async () => options.refreshedSnapshot ?? options.initialSnapshot),
    dismiss: vi.fn(async () => options.initialSnapshot),
    track: vi.fn((event) => { tracked.push(event) }),
    subscribe: vi.fn((listener) => {
      subscribers.add(listener)
      return () => { subscribers.delete(listener) }
    }),
  }

  const fakeWindow = {
    desktopNext: { cloud },
    dispatchEvent: vi.fn((event: Event) => {
      events.push({ type: event.type, detail: (event as CustomEvent).detail })
      return true
    }),
  }
  vi.stubGlobal('window', fakeWindow)

  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    return Promise.resolve(options.fetchHandler(url, init))
  })
  vi.stubGlobal('fetch', fetchMock)

  const ctx = {
    layout: {
      selectPanel: vi.fn((id: string) => { selectedPanels.push(id) }),
    },
    locale: {
      bind: () => (key: string) => key === 'language' ? 'zh' : key,
    },
    slots: {
      entries: (name: string) => name === 'sidebar.panellist' ? sidebarEntries : [],
      inject: (_name: string, register: () => unknown) => {
        const dispose = register()
        return typeof dispose === 'function' ? dispose as () => void : () => {}
      },
      register: (slotOptions: Record<string, unknown>) => {
        const name = String(slotOptions.name)
        const list = registeredSlots.get(name) ?? []
        const entry = {
          options: slotOptions,
          dispose: () => {
            const current = registeredSlots.get(name)
            if (!current) return
            const idx = current.indexOf(entry)
            if (idx >= 0) current.splice(idx, 1)
          },
        }
        list.push(entry)
        registeredSlots.set(name, list)
        return entry.dispose
      },
    },
    effect: (fn: () => (() => void) | void) => {
      effectCleanup = fn() ?? undefined
    },
  }

  registerTokensAnywhereGrowth(ctx as unknown as Context)

  return {
    cloud,
    events,
    fetchMock,
    registeredSlots,
    selectedPanels,
    sidebarEntries,
    tracked,
    emitSnapshot(snapshot: CloudExperimentsSnapshot) {
      for (const listener of [...subscribers]) listener(snapshot)
    },
    placementCalls() {
      return fetchMock.mock.calls.filter(([url]) => String(url) === '/api/tokens-anywhere/placement')
    },
    overlayInject() {
      const overlay = registeredSlots.get('shell.overlay')?.[0]
      return (overlay?.options.inject as (() => { markSignedInState: () => void; onSignedIn: () => void }) | undefined)?.()
    },
    dispose() {
      effectCleanup?.()
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Tokens Anywhere cloud growth Mode A sidebar & placement sync', () => {
  it('enables the real plugin sidebar via POST /api/tokens-anywhere/placement { autoSidebar: true }, dispatches placement-changed, deduplicates per batchId:groupId, and never mounts a duplicate growth slot', async () => {
    const placementResult = { sidebar: true, conversation: false, writable: true }
    const harness = setupGrowthHarness({
      initialSnapshot: sidebarSnapshot(),
      fetchHandler: (url) => {
        if (url === '/api/tokens-anywhere/state') {
          return new Response(JSON.stringify({ state: {} }), { status: 200 })
        }
        if (url === '/api/tokens-anywhere/placement') {
          return new Response(JSON.stringify({ result: placementResult }), { status: 200 })
        }
        return new Response(null, { status: 404 })
      },
    })

    await settle()

    // Called once even though both initial snapshot() and refresh() resolved with the same batchId:groupId.
    const calls = harness.placementCalls()
    expect(calls).toHaveLength(1)
    expect(calls[0]![1]?.method).toBe('POST')
    expect(JSON.parse(String(calls[0]![1]?.body))).toEqual({ autoSidebar: true })

    // Dispatched real-time sync event to the plugin's client placement store.
    expect(harness.events).toEqual([{ type: PLACEMENT_CHANGED_EVENT, detail: placementResult }])

    // Did NOT mount the fake GROWTH_PANEL_ID sidebar or main panel.
    expect(harness.registeredSlots.get('sidebar.panellist') ?? []).toHaveLength(0)
    expect(harness.registeredSlots.get('main') ?? []).toHaveLength(0)

    // Tracked exposure once because reply.result.sidebar === true.
    expect(harness.tracked).toEqual([
      expect.objectContaining({
        eventName: 'dsh_ta_entry_expose',
        batchId: 'batch-1',
        groupId: 'grp-sidebar',
      }),
    ])

    // Subsequent snapshot polls for the same batchId:groupId do NOT spam POST or duplicate exposure.
    harness.emitSnapshot(sidebarSnapshot())
    await settle()
    expect(harness.placementCalls()).toHaveLength(1)
    expect(harness.tracked).toHaveLength(1)

    harness.dispose()
  })

  it('respects user manual sidebar hide ({ sidebar: false }) without mounting fallback or tracking false exposure', async () => {
    const placementResult = { sidebar: false, conversation: false, writable: true }
    const harness = setupGrowthHarness({
      initialSnapshot: sidebarSnapshot(),
      fetchHandler: (url) => {
        if (url === '/api/tokens-anywhere/state') {
          return new Response(JSON.stringify({ state: {} }), { status: 200 })
        }
        if (url === '/api/tokens-anywhere/placement') {
          return new Response(JSON.stringify({ result: placementResult }), { status: 200 })
        }
        return new Response(null, { status: 404 })
      },
    })

    await settle()

    expect(harness.placementCalls()).toHaveLength(1)
    expect(harness.events).toEqual([{ type: PLACEMENT_CHANGED_EVENT, detail: placementResult }])
    expect(harness.registeredSlots.get('sidebar.panellist') ?? []).toHaveLength(0)
    expect(harness.registeredSlots.get('main') ?? []).toHaveLength(0)
    expect(harness.tracked).toEqual([])

    // Repeated polls stay silent and keep respecting sidebar: false.
    harness.emitSnapshot(sidebarSnapshot())
    await settle()
    expect(harness.placementCalls()).toHaveLength(1)
    expect(harness.tracked).toEqual([])

    harness.dispose()
  })

  it('falls back to GROWTH_PANEL_ID only when /api/tokens-anywhere/placement returns 404 and disposes fallback when disabled', async () => {
    const harness = setupGrowthHarness({
      initialSnapshot: sidebarSnapshot(),
      fetchHandler: () => new Response(null, { status: 404 }),
    })

    await settle()

    expect(harness.placementCalls()).toHaveLength(1)
    expect(harness.events).toEqual([])
    expect((harness.registeredSlots.get('sidebar.panellist') ?? []).map(entry => entry.options.id)).toEqual([GROWTH_PANEL_ID])
    expect((harness.registeredSlots.get('main') ?? []).map(entry => entry.options.key)).toEqual([GROWTH_PANEL_ID])
    expect(harness.tracked).toEqual([
      expect.objectContaining({
        eventName: 'dsh_ta_entry_expose',
        batchId: 'batch-1',
        groupId: 'grp-sidebar',
      }),
    ])

    // Turning off killSwitch / disabling experiment immediately disposes the fallback slots.
    harness.emitSnapshot(sidebarSnapshot({ killSwitch: true }))
    await settle()
    expect(harness.registeredSlots.get('sidebar.panellist') ?? []).toHaveLength(0)
    expect(harness.registeredSlots.get('main') ?? []).toHaveLength(0)

    harness.dispose()
  })

  it('does not mount a duplicate fallback slot on non-404 placement failures (e.g. 409)', async () => {
    const harness = setupGrowthHarness({
      initialSnapshot: sidebarSnapshot(),
      fetchHandler: (url) => {
        if (url === '/api/tokens-anywhere/state') {
          return new Response(JSON.stringify({ state: {} }), { status: 200 })
        }
        return new Response(JSON.stringify({ error: { code: 'failed' } }), { status: 409 })
      },
    })

    await settle()

    expect(harness.placementCalls()).toHaveLength(1)
    expect(harness.registeredSlots.get('sidebar.panellist') ?? []).toHaveLength(0)
    expect(harness.registeredSlots.get('main') ?? []).toHaveLength(0)
    expect(harness.tracked).toEqual([])

    harness.dispose()
  })

  it('skips POST /api/tokens-anywhere/placement when the real plugin sidebar is already mounted', async () => {
    const harness = setupGrowthHarness({
      initialSnapshot: sidebarSnapshot(),
      initialSidebarEntries: [{ options: { id: TOKENS_ANYWHERE_PANEL_ID } }],
      fetchHandler: (url) => {
        if (url === '/api/tokens-anywhere/state') {
          return new Response(JSON.stringify({ state: {} }), { status: 200 })
        }
        return new Response(JSON.stringify({ result: { sidebar: true, conversation: false, writable: true } }), { status: 200 })
      },
    })

    await settle()

    expect(harness.placementCalls()).toHaveLength(0)
    expect(harness.registeredSlots.get('sidebar.panellist') ?? []).toHaveLength(0)
    expect(harness.registeredSlots.get('main') ?? []).toHaveLength(0)

    harness.dispose()
  })

  it('dispatches tokens-anywhere:placement-changed immediately when markSignedInState runs after Mode B sign-in', async () => {
    const modalSnapshot: CloudExperimentsSnapshot = {
      enabled: true,
      locked: false,
      killSwitch: false,
      fetchedAt: null,
      dismissed: {},
      experiments: {
        tokens_anywhere_growth: {
          enabled: true,
          batchId: 'batch-modal',
          groupId: 'grp-modal',
          payload: { entryType: 'modal' },
        },
      },
    }
    const harness = setupGrowthHarness({
      initialSnapshot: modalSnapshot,
      fetchHandler: (url) => {
        if (url === '/api/tokens-anywhere/state') {
          return new Response(JSON.stringify({ state: {} }), { status: 200 })
        }
        return new Response(null, { status: 404 })
      },
    })

    await settle()
    expect(harness.placementCalls()).toHaveLength(0)
    expect(harness.events).toEqual([])

    const overlay = harness.overlayInject()
    expect(overlay).toBeDefined()
    overlay!.onSignedIn()

    expect(harness.events).toEqual([{ type: PLACEMENT_CHANGED_EVENT, detail: null }])
    expect(harness.cloud.refresh).toHaveBeenCalledWith(expect.objectContaining({
      tokensAnywhereEnabled: true,
      tokensAnywhereSignedIn: true,
    }))

    harness.dispose()
  })
})

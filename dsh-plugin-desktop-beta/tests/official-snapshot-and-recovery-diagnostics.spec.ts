import { describe, expect, it } from 'vitest'
import { readOfficialBundles } from '../src/client/official-plugin-snapshot.ts'
import { recoverySupport } from '../src/recovery-support.ts'
import { desktopErrorState } from '../src/startup-error.ts'
import { WINDOWS_TITLEBAR_HEIGHT } from '../src/windows-layout.ts'

type Context = Parameters<typeof readOfficialBundles>[0]
type Entry = {
  readonly options?: { readonly id?: string; readonly key?: string }
  readonly inject?: () => {
    readonly hooks?: {
      readonly pluginManager?: {
        readonly getSnapshot?: () => { readonly status?: string; readonly packages?: readonly unknown[] }
      }
    }
  }
}

function pluginEntry(getSnapshot: () => unknown, key = 'plugins'): Entry {
  return {
    options: { key },
    inject: () => ({ hooks: { pluginManager: { getSnapshot: getSnapshot as () => { readonly status?: string; readonly packages?: readonly unknown[] } } } }),
  }
}

function context(entries: (kind: 'main' | 'shell.overlay') => readonly Entry[] | undefined): Context {
  return {
    get: (key: string) => key === 'slots' ? { _core: { entries } } : undefined,
  } as unknown as Context
}

describe('readOfficialBundles', () => {
  it('returns the listed bundles from the ready plugins entry of the main slot tree', () => {
    const packages = [{ id: 'a' }, { id: 'b' }]
    const result = readOfficialBundles(context(() => [pluginEntry(() => ({ status: 'ready', packages }))]))
    expect(result).toEqual(packages)
    expect(result).not.toBe(packages)
  })

  it('accepts an error snapshot because the store still holds its last listing', () => {
    const packages = [{ id: 'stale' }]
    expect(readOfficialBundles(context(() => [pluginEntry(() => ({ status: 'error', packages }))]))).toEqual(packages)
  })

  it('falls back to the shell overlay refresh-toast entry when main has no plugins entry', () => {
    const packages = [{ id: 'overlay' }]
    const entry: Entry = {
      options: { id: 'plugin-manager.refresh-toast' },
      inject: () => ({ hooks: { pluginManager: { getSnapshot: () => ({ status: 'ready', packages }) } } }),
    }
    expect(readOfficialBundles(context(kind => kind === 'shell.overlay' ? [entry] : []))).toEqual(packages)
  })

  it('prefers the main plugins entry over the overlay entry', () => {
    const mainPackages = [{ id: 'main' }]
    const overlayPackages = [{ id: 'overlay' }]
    const overlay: Entry = {
      options: { id: 'plugin-manager.refresh-toast' },
      inject: () => ({ hooks: { pluginManager: { getSnapshot: () => ({ status: 'ready', packages: overlayPackages }) } } }),
    }
    const result = readOfficialBundles(context(kind => kind === 'main'
      ? [pluginEntry(() => ({ status: 'ready', packages: mainPackages }))]
      : [overlay]))
    expect(result).toEqual(mainPackages)
  })

  it('returns undefined while the store is not ready or the listing is not an array', () => {
    for (const snapshot of [
      { status: 'loading', packages: [{ id: 'ignored' }] },
      { status: 'ready', packages: 'not-an-array' },
      { packages: [{ id: 'missing-status' }] },
      undefined,
    ]) {
      expect(readOfficialBundles(context(() => [pluginEntry(() => snapshot)]))).toBeUndefined()
    }
  })

  it('returns undefined when entries, inject, hooks or getSnapshot are absent', () => {
    expect(readOfficialBundles(context(() => []))).toBeUndefined()
    expect(readOfficialBundles(context(() => undefined))).toBeUndefined()
    expect(readOfficialBundles(context(() => [{ options: { key: 'plugins' } }]))).toBeUndefined()
    expect(readOfficialBundles(context(() => [{ options: { key: 'plugins' }, inject: () => ({}) }]))).toBeUndefined()
    expect(readOfficialBundles(context(() => [pluginEntry(() => undefined, 'other')]))).toBeUndefined()
  })

  it('swallows slot lookup and snapshot failures so plugin controls fall back to direct RPC', () => {
    const throwingGet = { get: () => { throw new Error('slots unavailable') } } as unknown as Context
    expect(readOfficialBundles(throwingGet)).toBeUndefined()
    expect(readOfficialBundles({} as unknown as Context)).toBeUndefined()
    const throwingSnapshot = context(() => [pluginEntry(() => { throw new Error('store disposed') })])
    expect(readOfficialBundles(throwingSnapshot)).toBeUndefined()
  })
})

describe('desktopErrorState', () => {
  it('serializes Error instances and non-Error values under the error phase', () => {
    expect(desktopErrorState(new Error('boot failed'))).toEqual({ phase: 'error', message: 'boot failed' })
    expect(desktopErrorState('raw failure')).toEqual({ phase: 'error', message: 'raw failure' })
    expect(desktopErrorState(42)).toEqual({ phase: 'error', message: '42' })
    expect(desktopErrorState(null)).toEqual({ phase: 'error', message: 'null' })
  })

  it('flattens nested AggregateError diagnostics into newline-separated messages', () => {
    const nested = new AggregateError([new Error('inner one'), 'inner two'], 'nested')
    const outer = new AggregateError([nested, new Error('leaf')], 'outer')
    expect(desktopErrorState(outer)).toEqual({
      phase: 'error',
      message: 'outer\nnested\ninner one\ninner two\nleaf',
    })
  })

  it('keeps nested AggregateError messages even when the parent message is empty', () => {
    const error = new AggregateError([new Error('only child')], '')
    expect(desktopErrorState(error)).toEqual({ phase: 'error', message: '\nonly child' })
  })
})

describe('recoverySupport', () => {
  it('links Chinese and English recovery screens to the issue tracker without attaching logs', () => {
    const zh = recoverySupport('zh')
    expect(zh.href).toBe('https://github.com/anywhere-labs/dsh-desktop/issues')
    expect(zh.label).toBe('联系我们')
    expect(zh.hint).toContain('请提供下方完整报错')
    expect(zh.hint).toContain('隐藏密钥')

    const en = recoverySupport('en')
    expect(en.href).toBe(zh.href)
    expect(en.label).toBe('Contact us')
    expect(en.hint).toContain('include the full error below')
    expect(en.hint).toContain('redact API keys')
  })

  it('shares the Windows caption titlebar height across main and preload geometry', () => {
    expect(WINDOWS_TITLEBAR_HEIGHT).toBe(40)
  })
})

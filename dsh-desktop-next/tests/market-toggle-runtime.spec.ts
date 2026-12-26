import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  deduplicateUrls,
  quickConfigurationUrl,
  readDshMarketRegion,
  resolveMarketSourceByKey,
} from '../src/client/market-toggle/active-source.ts'

function fakeFetch(response: { ok: boolean; json: () => Promise<unknown> }): ReturnType<typeof vi.fn> {
  return vi.fn(async () => response as unknown as Response)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('readDshMarketRegion', () => {
  it('returns the region reported by the dshmarket status route and forwards cache and signal', async () => {
    const fetchMock = fakeFetch({ ok: true, json: async () => ({ region: 'global' }) })
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()

    await expect(readDshMarketRegion(controller.signal)).resolves.toBe('global')
    expect(fetchMock).toHaveBeenCalledWith('/dsh-market/status', { cache: 'no-store', signal: controller.signal })
  })

  it('accepts china and omits the signal option when none is supplied', async () => {
    const fetchMock = fakeFetch({ ok: true, json: async () => ({ region: 'china' }) })
    vi.stubGlobal('fetch', fetchMock)

    await expect(readDshMarketRegion()).resolves.toBe('china')
    expect(fetchMock).toHaveBeenCalledWith('/dsh-market/status', { cache: 'no-store' })
  })

  it('returns undefined for non-OK, malformed or unknown-region responses', async () => {
    for (const response of [
      { ok: false, json: async () => ({ region: 'global' }) },
      { ok: true, json: async () => ({ region: 'europe' }) },
      { ok: true, json: async () => ({}) },
      { ok: true, json: async () => null },
      { ok: true, json: async () => { throw new SyntaxError('bad json') } },
    ]) {
      vi.stubGlobal('fetch', fakeFetch(response))
      await expect(readDshMarketRegion()).resolves.toBeUndefined()
    }
  })

  it('swallows network failures and aborts', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    await expect(readDshMarketRegion()).resolves.toBeUndefined()

    const abort = new Error('aborted')
    abort.name = 'AbortError'
    vi.stubGlobal('fetch', vi.fn(async () => { throw abort }))
    await expect(readDshMarketRegion(new AbortController().signal)).resolves.toBeUndefined()
  })
})

describe('deduplicateUrls', () => {
  it('trims, drops empty or unparseable entries, and keeps the first spelling of each canonical URL', () => {
    expect(deduplicateUrls([
      ' https://example.com/a ',
      'https://example.com/a',
      'https://example.com',
      'https://example.com/',
      '',
      'not a url',
      'https://example.com/a#fragment',
      'https://example.com/a#fragment',
    ])).toEqual([
      'https://example.com/a',
      'https://example.com',
      'https://example.com/a#fragment',
    ])
  })

  it('does not treat distinct query orders or paths as duplicates', () => {
    expect(deduplicateUrls([
      'https://example.com/index?b=2&a=1',
      'https://example.com/index?a=1&b=2',
      'https://example.com/index',
    ])).toHaveLength(3)
  })
})

describe('quickConfigurationUrl', () => {
  it('uses the selected market sync URL when the active market is officially configurable', () => {
    expect(quickConfigurationUrl(
      { enabled: true, marketKey: 'dshmarket', syncUrl: 'https://custom.example/dshmarket.json' },
      {},
    )).toBe('https://custom.example/dshmarket.json')
    expect(quickConfigurationUrl(
      { enabled: true, marketKey: 'dshfind', syncUrl: 'https://custom.example/dshfind.json' },
      {},
    )).toBe('https://custom.example/dshfind.json')
  })

  it('falls back to the region-specific dshmarket index when no market is enabled or the active one has no official source', () => {
    const china = resolveMarketSourceByKey('dshmarket', {}).syncUrl
    const global = resolveMarketSourceByKey('dshmarket', { dshMarketRegion: 'global' }).syncUrl

    expect(quickConfigurationUrl(
      { enabled: false, marketKey: 'dshmarket', syncUrl: 'https://ignored.example/index.json' },
      {},
    )).toBe(china)
    expect(quickConfigurationUrl(
      { enabled: true, marketKey: 'dsh-1024store', syncUrl: 'https://ignored.example/index.json' },
      { dshMarketRegion: 'global' },
    )).toBe(global)
  })

  it('keeps distinct regional dshmarket endpoints for global and china status', () => {
    expect(resolveMarketSourceByKey('dshmarket', { dshMarketRegion: 'global' })).toEqual({
      marketKey: 'dshmarket',
      desktopActiveUrl: 'https://awesome-dsh-plugin.com/plugins.json',
      syncUrl: 'https://realguan.github.io/dsh-plugin-market/dsh-index.json',
      region: 'global',
    })
    expect(resolveMarketSourceByKey('dshmarket', { dshMarketRegion: 'china' }).syncUrl)
      .toBe('https://cdn.jsdelivr.net/gh/realguan/dsh-plugin-market@dist/dsh-index.json')
  })
})

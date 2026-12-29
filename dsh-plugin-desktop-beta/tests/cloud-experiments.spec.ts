import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildCloudModalImgSrcCsp,
  isAllowedCloudLinkUrl,
  isSafeCloudModalHtml,
} from '../src/cloud-link-policy.ts'
import {
  CloudExperimentService,
  DEFAULT_CLOUD_API_BASE_URL,
  computeNextCloudRefreshDelayMs,
  isExperimentDismissed,
  isSafeCloudPayload,
  resolveCloudApiBaseUrl,
} from '../src/cloud-experiments.ts'
import { CloudTelemetryClient } from '../src/cloud-telemetry.ts'
import { DEFAULT_PREFERENCES, SAFE_MODE_PREFERENCES } from '../src/desktop-contract.ts'
import { DesktopPreferenceStore } from '../src/desktop-preferences.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cloud-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('User Experience Improvement Program preferences & cloud services', () => {
  it('stores experienceProgram only in desktop-preferences-extra.json with default true and Safe Mode false', () => {
    expect(DEFAULT_PREFERENCES.experienceProgram).toBe(true)
    expect(SAFE_MODE_PREFERENCES.experienceProgram).toBe(false)

    const home = makeTempDir()
    const store = new DesktopPreferenceStore(home)
    expect(store.read().experienceProgram).toBe(true)

    store.write({ ...DEFAULT_PREFERENCES, experienceProgram: false })
    expect(store.read().experienceProgram).toBe(false)

    const baseJson = JSON.parse(readFileSync(store.file, 'utf8')) as Record<string, unknown>
    const extraJson = JSON.parse(readFileSync(store.extraFile, 'utf8')) as Record<string, unknown>
    expect('experienceProgram' in baseJson).toBe(false)
    expect(extraJson.experienceProgram).toBe(false)
  })

  it('fetches, caches, enforces dismiss cooldown, and immediately clears state when turned off', async () => {
    const userData = makeTempDir()
    let calls = 0
    const mockFetch = vi.fn(async (url: string, init: RequestInit) => {
      calls++
      expect(url).toBe('http://127.0.0.1:8090/v1/experiments/assign')
      const headers = init.headers as Record<string, string>
      expect(headers['X-DSH-Desktop-Installation-Id']).toMatch(/^[0-9a-f-]{36}$/iu)
      expect(headers['X-DSH-Desktop-Channel']).toBe('beta')
      return new Response(JSON.stringify({
        schemaVersion: 1,
        serverTime: '2026-12-09T02:00:00Z',
        pollIntervalSeconds: 21600,
        killSwitch: false,
        experiments: {
          tokens_anywhere_growth: {
            enabled: true,
            batchId: '202612_batch1',
            batchName: 'Phase 1',
            groupId: 'grp_modal_5cny',
            payload: {
              entryType: 'modal',
              dismissCooldownHours: 24,
              bonus: { enabled: true, amount: '5.00', currency: 'CNY', exhausted: false, bonusSig: 'v1.abc.def' },
            },
          },
          unsafe_experiment: {
            enabled: true,
            batchId: 'bad',
            groupId: 'bad',
            payload: { html: '<script>alert(1)</script>' },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    })

    const nowMs = Date.parse('2026-12-09T02:00:00Z')
    const service = new CloudExperimentService({
      version: '2.0.25-beta.1',
      channel: 'beta',
      platform: 'win32',
      arch: 'x64',
      packaged: false,
      userData,
      initialEnabled: true,
      baseUrl: 'http://127.0.0.1:8090/v1',
      request: mockFetch,
      now: () => nowMs,
    })

    const snap = await service.refresh({ tokensAnywhereBundled: true, tokensAnywhereSignedIn: false })
    expect(snap.enabled).toBe(true)
    expect(snap.experiments.tokens_anywhere_growth?.groupId).toBe('grp_modal_5cny')
    expect(snap.experiments.unsafe_experiment).toBeUndefined()

    // Dismiss cooldown check
    const afterDismiss = await service.dismiss('tokens_anywhere_growth', '202612_batch1')
    expect(isExperimentDismissed(afterDismiss.dismissed, 'tokens_anywhere_growth', '202612_batch1', 24, nowMs + 1_000)).toBe(true)
    expect(isExperimentDismissed(afterDismiss.dismissed, 'tokens_anywhere_growth', '202612_batch1', 24, nowMs + 25 * 3600_000)).toBe(false)

    // Reloading a second instance picks up the valid cached experiments before network fetch
    const reloaded = new CloudExperimentService({
      version: '2.0.25-beta.1',
      channel: 'beta',
      platform: 'win32',
      arch: 'x64',
      packaged: false,
      userData,
      initialEnabled: true,
      baseUrl: 'http://127.0.0.1:8090/v1',
      request: mockFetch,
      now: () => nowMs + 60_000,
    })
    expect(reloaded.snapshot().experiments.tokens_anywhere_growth?.groupId).toBe('grp_modal_5cny')
    reloaded.dispose()

    // Turning off experienceProgram immediately clears state and prevents future fetches
    const disabledSnap = service.setEnabled(false)
    expect(disabledSnap.enabled).toBe(false)
    expect(disabledSnap.experiments).toEqual({})
    await service.refresh()
    expect(calls).toBe(1)
    service.dispose()

    // Simulating real app restart where main.ts constructs with initialEnabled: false then calls setEnabled(true):
    // persisted batch dismissals must survive restart and subsequent cloud refreshes.
    const restarted = new CloudExperimentService({
      version: '2.0.25-beta.1',
      channel: 'beta',
      platform: 'win32',
      arch: 'x64',
      packaged: false,
      userData,
      initialEnabled: false,
      baseUrl: 'http://127.0.0.1:8090/v1',
      request: mockFetch,
      now: () => nowMs + 2_000,
    })
    const afterRestartEnable = restarted.setEnabled(true)
    expect(isExperimentDismissed(afterRestartEnable.dismissed, 'tokens_anywhere_growth', '202612_batch1', 0, nowMs + 2_000)).toBe(true)
    const afterRestartRefresh = await restarted.refresh({ tokensAnywhereBundled: true })
    expect(isExperimentDismissed(afterRestartRefresh.dismissed, 'tokens_anywhere_growth', '202612_batch1', 0, nowMs + 5_000)).toBe(true)
    restarted.dispose()
  })

  it('validates safe cloud payloads, cooldown floor, and packaged endpoint lock', () => {
    expect(isSafeCloudPayload({ entryType: 'modal', bonus: { amount: '5.00' } })).toBe(true)
    expect(isSafeCloudPayload({ script: '<script>x</script>' })).toBe(false)
    expect(isSafeCloudPayload({ url: 'https://evil.example/phish' })).toBe(false)

    // Sandboxed HTML modal + allowlisted button redirect links
    expect(isSafeCloudPayload({
      entryType: 'modal',
      modal: {
        title: { zh: '连接', en: 'Connect' },
        html: '<div class="hero"><strong>$1.00 / ¥5.00</strong></div>',
        height: 150,
        buttonLayout: 'row',
        buttons: [
          { label: { zh: '国际站', en: 'Global' }, action: 'redirect', site: 'global', href: 'https://www.dshdesktop.cn/api/v1/experiments/accept?ticket=abc&site=global' },
          { label: { zh: '中国站', en: 'China' }, action: 'redirect', site: 'cn', href: 'https://tokens-anywhere.cn/login' },
        ],
      },
    }, 0, false)).toBe(true)
    // Dev loopback button link allowed only when allowLoopback=true (unpackaged builds)
    expect(isSafeCloudPayload({
      entryType: 'modal',
      modal: {
        html: '<p>Dev</p>',
        buttons: [{ label: { zh: 'Go', en: 'Go' }, action: 'redirect', href: 'http://127.0.0.1:8090/v1/experiments/accept?ticket=x&site=global' }],
      },
    }, 0, false)).toBe(false)
    expect(isSafeCloudPayload({
      entryType: 'modal',
      modal: {
        html: '<p>Dev</p>',
        buttons: [{ label: { zh: 'Go', en: 'Go' }, action: 'redirect', href: 'http://127.0.0.1:8090/v1/experiments/accept?ticket=x&site=global' }],
      },
    }, 0, true)).toBe(true)
    // Rejects scripts, forms, meta-refresh, anchor navigation, CSS escapes, and untrusted button URLs inside modal config
    expect(isSafeCloudPayload({ entryType: 'modal', modal: { html: '<script>alert(1)</script>' } }, 0, true)).toBe(false)
    expect(isSafeCloudPayload({ entryType: 'modal', modal: { html: '<form><input /></form>' } }, 0, true)).toBe(false)
    expect(isSafeCloudModalHtml('<meta http-equiv="refresh" content="0;url=https://evil.example">')).toBe(false)
    expect(isSafeCloudModalHtml('<a href="https://evil.example">click</a>')).toBe(false)
    expect(isSafeCloudModalHtml('<div onmouseover="alert(1)">hi</div>')).toBe(false)
    expect(isSafeCloudModalHtml('<style>.x{background:image-set(url("https://evil.example/a.png") 1x)}</style>')).toBe(false)
    expect(isSafeCloudModalHtml('<style>@\\69mport "https://evil.example/a.css";</style>')).toBe(false)
    expect(isAllowedCloudLinkUrl('https://user:pass@tokens-anywhere.com/sign-in', true)).toBe(false)
    expect(buildCloudModalImgSrcCsp()).not.toContain(' https: ')
    expect(buildCloudModalImgSrcCsp()).toContain('https://dshdesktop.cn')
    expect(isSafeCloudPayload({
      entryType: 'modal',
      modal: { html: '<p>Hi</p>', buttons: [{ label: { zh: 'Phish', en: 'Phish' }, action: 'redirect', href: 'https://evil.example/steal' }] },
    }, 0, true)).toBe(false)

    // Unpackaged dev builds accept loopback HTTP or HTTPS overrides (auto-appending /v1 on bare origins);
    // packaged builds ALWAYS lock to the fixed official endpoint.
    expect(resolveCloudApiBaseUrl(false, { DSH_CLOUD_CONFIG_URL: 'http://127.0.0.1:8090' })).toBe('http://127.0.0.1:8090/v1')
    expect(resolveCloudApiBaseUrl(false, { DSH_CLOUD_CONFIG_URL: 'http://127.0.0.1:8090/' })).toBe('http://127.0.0.1:8090/v1')
    expect(resolveCloudApiBaseUrl(false, { DSH_CLOUD_CONFIG_URL: 'http://127.0.0.1:8090/v1/' })).toBe('http://127.0.0.1:8090/v1')
    expect(resolveCloudApiBaseUrl(false, { DSH_CLOUD_CONFIG_URL: 'https://cloud.dshdesktop.cn/v1/' })).toBe('https://cloud.dshdesktop.cn/v1')
    expect(resolveCloudApiBaseUrl(true, { DSH_CLOUD_CONFIG_URL: 'http://127.0.0.1:8090/v1' })).toBe(DEFAULT_CLOUD_API_BASE_URL)
    expect(resolveCloudApiBaseUrl(true, { DSH_CLOUD_CONFIG_URL: 'https://evil.example/v1' })).toBe(DEFAULT_CLOUD_API_BASE_URL)

    // Cloud scheduled trigger wake-up calculation: wakes right after nextTriggerAt instead of using a local 30-60s timer.
    const nowMs = Date.parse('2026-12-09T15:00:00Z')
    expect(computeNextCloudRefreshDelayMs(21600, {}, nowMs)).toBe(21_600_000)
    expect(computeNextCloudRefreshDelayMs(30, {}, nowMs)).toBe(30_000)
    expect(computeNextCloudRefreshDelayMs(21600, {
      tokens_anywhere_growth: {
        enabled: true,
        batchId: '202612_demo1',
        groupId: 'grp_modal',
        payload: {
          entryType: 'modal',
          schedule: {
            enabled: true,
            scheduleId: 'sched_1',
            triggerId: null,
            nextTriggerAt: '2026-12-09T15:02:00Z',
          },
        },
      },
    }, nowMs)).toBe(121_000)

    // Cooldown 0 suppresses permanently for the rest of the dismissed batch (a new batchId still shows);
    // positive cooldown values still re-show after the configured hour window elapses.
    const dismissedAt = Date.parse('2026-12-09T02:00:00Z')
    const dismissed = { 'tokens_anywhere_growth:b1': new Date(dismissedAt).toISOString() }
    expect(isExperimentDismissed(dismissed, 'tokens_anywhere_growth', 'b1', 0, dismissedAt + 1_000)).toBe(true)
    expect(isExperimentDismissed(dismissed, 'tokens_anywhere_growth', 'b1', 0, dismissedAt + 30 * 24 * 3600_000)).toBe(true)
    expect(isExperimentDismissed(dismissed, 'tokens_anywhere_growth', 'b2', 0, dismissedAt + 1_000)).toBe(false)
    expect(isExperimentDismissed(dismissed, 'tokens_anywhere_growth', 'b1', 1, dismissedAt + 30 * 60_000)).toBe(true)
    expect(isExperimentDismissed(dismissed, 'tokens_anywhere_growth', 'b1', 1, dismissedAt + 61 * 60_000)).toBe(false)
    expect(isExperimentDismissed(dismissed, 'tokens_anywhere_growth', 'b1', 24, dismissedAt + 12 * 3600_000)).toBe(true)
    expect(isExperimentDismissed(dismissed, 'tokens_anywhere_growth', 'b1', 24, dismissedAt + 25 * 3600_000)).toBe(false)
  })

  it('filters telemetry strictly by allowlist and drops buffered events immediately when disabled', async () => {
    const userData = makeTempDir()
    const sentBatches: Array<{ events: Array<Record<string, unknown>> }> = []
    const mockFetch = vi.fn(async (_url: string, init: RequestInit) => {
      sentBatches.push(JSON.parse(String(init.body)) as { events: Array<Record<string, unknown>> })
      return new Response(JSON.stringify({ ok: true, accepted: 1, dropped: 0 }), { status: 202 })
    })

    const telemetry = new CloudTelemetryClient({
      version: '2.0.25-beta.1',
      channel: 'beta',
      packaged: false,
      userData,
      initialEnabled: true,
      baseUrl: 'http://127.0.0.1:8090/v1',
      request: mockFetch,
    })

    expect(telemetry.track({ eventName: 'unknown_event' })).toBe(false)
    expect(telemetry.track({
      eventName: 'dsh_ta_site_click',
      attemptId: 'att-1',
      site: 'global',
      props: { targetSite: 'global', secretPrompt: 'strip me' } as unknown as Record<string, string>,
    })).toBe(true)

    expect(telemetry.trackSignInOutcome(
      {
        attemptId: 'att-1',
        initialOrigin: 'https://tokens-anywhere.com',
        finalOrigin: 'https://tokens-anywhere.cn',
        status: 'succeeded',
      },
      { experimentKey: 'tokens_anywhere_growth', batchId: '202612_batch1', groupId: 'grp_modal_5cny' },
    )).toBe(true)

    await telemetry.flush()
    expect(sentBatches).toHaveLength(1)
    expect(sentBatches[0]!.events).toHaveLength(2)
    expect(sentBatches[0]!.events[0]!.props).toEqual({ targetSite: 'global' })
    expect(sentBatches[0]!.events[1]).toMatchObject({
      eventName: 'dsh_ta_bind_result',
      initialSite: 'global',
      site: 'cn',
      props: { status: 'succeeded', switched: true },
    })

    // Disabling immediately clears buffered events and sends nothing
    telemetry.track({ eventName: 'dsh_ta_entry_expose' })
    telemetry.setEnabled(false)
    await telemetry.flushAndDispose()
    expect(sentBatches).toHaveLength(1)
  })

  it('uses Anywhere UI Base UI dialog/button primitives focused on International with highlighted bonus and no custom-URL or Not-now clutter', () => {
    const src = readFileSync(join(import.meta.dirname, '../src/client/tokens-anywhere-growth.tsx'), 'utf8')
    expect(src).toContain("from '@base-ui/react/dialog'")
    expect(src).toContain("from '@base-ui/react/button'")
    expect(src).toContain('corner-shape: round;')
    expect(src).toContain('auDialogHeaderRow')
    expect(src).toContain('auGrowthSitePill')
    expect(src).toContain('data-tokens-growth-bonus-amount=""')
    expect(src).not.toContain('<Tag>')
    expect(src).not.toContain('使用自定义服务器地址')
    expect(src).not.toContain('Use a custom server URL')
    expect(src).not.toContain('暂不连接')
    expect(src).not.toContain('data-tokens-growth-not-now')
    expect(src).not.toContain('一键接入主流大模型并自动配置路由')
    expect(src).not.toContain('tokens-anywhere.com')
    expect(src).not.toContain('tokens-anywhere.cn')
    expect(src).not.toContain('仅支持中国模型')
    expect(src).not.toContain('支持全球主流模型')
    expect(src).not.toContain('面向中国大陆地区提供服务')
    expect(src).not.toContain('推荐')
    expect(src).not.toContain('前往设置关闭')
    expect(src).not.toContain('来自「用户体验改进计划」')
    expect(src).not.toContain('即领')
    expect(src).not.toContain('体验金')
    expect(src).not.toContain('灰测邀请')
    expect(src).not.toContain('QWQ')
    expect(src).not.toContain('国内站支持国内主流模型')
    expect(src).toContain('连接 Tokens Anywhere')
    expect(src).toContain('支持国际顶尖模型')
    expect(src).toContain('支持国内主流模型')
    expect(src).toContain('DEFAULT_POPUP_DELAY_MIN_MS')
    expect(src).toContain('popupDelaySeconds')
    expect(src).toContain('data-tokens-growth-close-confirm=""')
    expect(src).toContain('data-tokens-growth-close-farewell=""')
    expect(src).toContain('openTokensAnywherePluginConfig')
    expect(src).toContain('data-tokens-growth-plugin-link=""')
    expect(src).toContain('auGrowthSiteGlobal')
    expect(src).toContain('auGrowthSiteCn')
    // No local 30-60s client timer; popup timing is purely cloud-scheduled
    expect(src).not.toContain('cloud-modal-timing')
    expect(src).not.toContain('activeUsageMs')
    expect(src).toContain('isScheduleTriggerActive')
    // Sandboxed zero-JS middle iframe + outer side-by-side native button row + no legacy ta_bonus_sig leak
    expect(src).toContain('sandbox=""')
    expect(src).toContain("script-src 'none'")
    expect(src).toContain('buildCloudModalImgSrcCsp')
    expect(src).not.toContain('ta_bonus_sig')
    expect(src).toContain('auCloudModalButtonsRow')
    expect(src).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))')
    // International hero card appears before China site card and account button
    const globalIdx = src.indexOf('data-tokens-growth-site="global"')
    const cnIdx = src.indexOf('data-tokens-growth-site="cn"')
    const accountIdx = src.indexOf('data-tokens-growth-open-account=""')
    expect(globalIdx).toBeGreaterThan(-1)
    expect(cnIdx).toBeGreaterThan(globalIdx)
    expect(accountIdx).toBeGreaterThan(cnIdx)
  })

  it('refreshes promptly on window focus after short cooldown so online clients receive newly scheduled popup triggers', async () => {
    const userData = makeTempDir()
    let nowMs = Date.parse('2026-12-09T16:49:31Z')
    let calls = 0
    const mockFetch = vi.fn(async () => {
      calls++
      const schedule = calls >= 2
        ? { enabled: true, scheduleId: 'sched_1', triggerId: 'trig_1', triggeredAt: '2026-12-09T16:50:28Z', expiresAt: '2026-12-09T17:50:28Z', nextTriggerAt: null }
        : undefined
      return new Response(JSON.stringify({
        schemaVersion: 1,
        serverTime: new Date(nowMs).toISOString(),
        pollIntervalSeconds: calls >= 2 ? 30 : 21600,
        killSwitch: false,
        experiments: {
          tokens_anywhere_growth: {
            enabled: true,
            batchId: '202612_demo1',
            groupId: 'grp_demo_modal',
            payload: { entryType: 'modal', ...(schedule ? { schedule } : {}) },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    })

    const service = new CloudExperimentService({
      version: '2.0.25-beta.1',
      channel: 'beta',
      platform: 'win32',
      arch: 'x64',
      packaged: false,
      userData,
      initialEnabled: true,
      baseUrl: 'http://127.0.0.1:8090/v1',
      request: mockFetch,
      now: () => nowMs,
    })

    await service.refresh()
    expect(calls).toBe(1)

    // Within 15s cooldown -> focus does not spam refresh
    nowMs += 5_000
    service.onWindowFocus()
    await Promise.resolve()
    expect(calls).toBe(1)

    // After 15s cooldown -> focus immediately fetches the newly created/triggered cloud schedule
    nowMs += 15_000
    service.onWindowFocus()
    await vi.waitFor(() => { expect(calls).toBe(2) })
    const schedule = service.snapshot().experiments.tokens_anywhere_growth?.payload.schedule as { triggerId?: string } | undefined
    expect(schedule?.triggerId).toBe('trig_1')
    service.dispose()
  })

  it('exchanges a reward ticket via GET /experiments/accept (manual redirect) and extracts dsh_r_ redeem_code safely', async () => {
    const userData = makeTempDir()
    const seenRequests: Array<{ url: string; redirect?: RequestRedirect }> = []
    const mockFetch = vi.fn(async (url: string, init: RequestInit) => {
      seenRequests.push({ url, redirect: init.redirect })
      if (url.includes('ticket=valid_ticket')) {
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://tokens-anywhere.cn/sign-in?from=dsh&redeem_code=dsh_r_1234567890abcdef',
          },
        })
      }
      if (url.includes('ticket=exhausted_ticket')) {
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://tokens-anywhere.cn/sign-in?from=dsh&bonus_status=exhausted',
          },
        })
      }
      if (url.includes('ticket=untrusted_redirect')) {
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://evil.example/sign-in?redeem_code=dsh_r_1234567890abcdef',
          },
        })
      }
      return new Response('rate limited', { status: 429 })
    })

    const service = new CloudExperimentService({
      version: '2.0.30-beta.1',
      channel: 'beta',
      platform: 'darwin',
      arch: 'arm64',
      packaged: true,
      userData,
      initialEnabled: true,
      baseUrl: 'https://www.dshdesktop.cn/api/v1',
      request: mockFetch,
    })

    const issued = await service.acceptBonus('valid_ticket', 'cn')
    expect(issued).toEqual({ redeemCode: 'dsh_r_1234567890abcdef', status: 'issued' })
    expect(seenRequests[0]).toEqual({
      url: 'https://www.dshdesktop.cn/api/v1/experiments/accept?ticket=valid_ticket&site=cn',
      redirect: 'manual',
    })

    expect(await service.acceptBonus('exhausted_ticket', 'cn')).toEqual({
      redeemCode: null,
      status: 'exhausted',
    })
    expect(await service.acceptBonus('untrusted_redirect', 'cn')).toEqual({
      redeemCode: null,
      status: 'http_302',
    })
    expect(await service.acceptBonus('rate_limited', 'global')).toEqual({
      redeemCode: null,
      status: 'http_429',
    })
    expect(await service.acceptBonus('bad ticket with spaces', 'cn')).toEqual({
      redeemCode: null,
      status: 'invalid_request',
    })

    service.setEnabled(false)
    expect(await service.acceptBonus('valid_ticket', 'cn')).toEqual({
      redeemCode: null,
      status: 'disabled',
    })
    service.dispose()
  })
})

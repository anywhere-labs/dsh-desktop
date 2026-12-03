/** What the account page shares: Host calls, wording of failures, number formats. */
import {
  ANYWHERE_ACCOUNT_ROUTES, type AnywhereAccountSnapshot, type AnywhereCurrency, type AnywhereModelsUpdate,
  type AnywhereMoneyDisplay, type AnywherePlacementState, type AnywhereProblem,
} from '../account.ts'

export type Copy = (zh: string, en: string) => string

/** Where the account shows besides Settings, as the plugin's configuration keeps it. */
export type AnywherePlacementView = AnywherePlacementState

/** The placement as a store the page reads and writes. */
export interface AnywherePlacement {
  getSnapshot(): AnywherePlacementView | undefined
  subscribe(listener: () => void): () => void
  load(): Promise<void>
  set(change: { sidebar?: boolean; conversation?: boolean }): Promise<void>
}

/** Tells the page the routes changed in the Profile, as an edit saved in Settings → Models does; returns the disposer. */
export type WatchRoutes = (listener: () => void) => () => void

export interface RouteReply<T = unknown> {
  readonly state?: AnywhereAccountSnapshot
  readonly result?: T
  readonly error?: AnywhereProblem
}

/**
 * Call a Host route of the account: GET without a body, POST with one.
 * @throws when the Host cannot be reached.
 */
export async function callHost<T = unknown>(path: string, body?: object): Promise<RouteReply<T>> {
  const response = await fetch(path, body === undefined
    ? { cache: 'no-store' }
    : { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return await response.json() as RouteReply<T>
}

/** The placement in the plugin's configuration, read from and written through the Host's placement route. */
export function anywherePlacement(): AnywherePlacement {
  let view: AnywherePlacementView | undefined
  let loading: Promise<void> | undefined
  const listeners = new Set<() => void>()
  const publish = (state: AnywherePlacementState | undefined): void => {
    if (state === undefined) return
    view = state
    for (const listener of [...listeners]) listener()
  }
  const load = (): Promise<void> => {
    loading ??= (async () => {
      const reply = await callHost<AnywherePlacementState>(ANYWHERE_ACCOUNT_ROUTES.placement)
      if (reply.result === undefined) throw new Error('placement-unavailable')
      publish(reply.result)
    })().finally(() => { loading = undefined })
    return loading
  }
  return {
    getSnapshot: () => view,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    load,
    set: async (change) => {
      const reply = await callHost<AnywherePlacementState>(ANYWHERE_ACCOUNT_ROUTES.placement, change)
      publish(reply.result)
      if (reply.error !== undefined) throw new Error(reply.error.code)
    },
  }
}

/** A failure in the page's language, with Tokens Anywhere's own wording where it says more. */
export function problemText(problem: AnywhereProblem, t: Copy): string {
  const text = (() => {
    switch (problem.code) {
      case 'network': return t('无法连接 Tokens Anywhere，请检查网络后重试。', 'Couldn\'t reach Tokens Anywhere. Check your connection and try again.')
      case 'server': return t('Tokens Anywhere 暂时出错了，请稍后重试。', 'Tokens Anywhere had a problem. Try again shortly.')
      case 'rejected': return t('Tokens Anywhere 拒绝了这次请求。', 'Tokens Anywhere refused this request.')
      case 'session-ended': return t('登录已失效，请重新登录。', 'Your sign-in has ended. Sign in again.')
      case 'denied': return t('你取消了这次授权。', 'You cancelled the authorization.')
      case 'cancelled': return t('已取消登录。', 'Sign-in cancelled.')
      case 'expired': return t('登录超时了，请重新登录。', 'Sign-in timed out. Try again.')
      case 'busy': return t('正在完成上一次登录，请稍候。', 'The last sign-in is still finishing.')
      case 'no-models': return t('这个账户暂时没有可用的模型。', 'This account has no models available yet.')
      case 'no-catalog': return t('还没有读到模型列表，请先刷新。', 'The model list has not loaded yet. Refresh it first.')
      case 'unknown-model': return t('这个模型不在 Tokens Anywhere 的列表里。', 'This model is not in the Tokens Anywhere list.')
      case 'failed': return t('操作没有完成，请重试。', 'That did not finish. Try again.')
    }
  })()
  return problem.code === 'rejected' && problem.detail !== undefined ? `${text}（${problem.detail}）` : text
}

/** Human-readable prompt describing pending model list changes waiting for the user to refresh. */
export function modelsUpdateText(update: Pick<AnywhereModelsUpdate, 'added' | 'removed' | 'updated'>, t: Copy): string {
  const zh: string[] = []
  const en: string[] = []
  if (update.added > 0) {
    zh.push(`新增 ${update.added} 个`)
    en.push(`${update.added} added`)
  }
  if (update.removed > 0) {
    zh.push(`移除 ${update.removed} 个`)
    en.push(`${update.removed} removed`)
  }
  if (update.updated > 0) {
    zh.push(`更新 ${update.updated} 个`)
    en.push(`${update.updated} updated`)
  }
  if (zh.length === 0) return t('模型列表有更新，点击刷新以同步最新模型。', 'Model list updated. Refresh to apply the latest models.')
  return t(
    `模型列表有更新（${zh.join('、')}），点击刷新以同步最新模型。`,
    `Model list updated (${en.join(', ')}). Refresh to apply the latest models.`,
  )
}

export function intlLocale(language: string): string {
  return language.startsWith('zh') ? 'zh-CN' : 'en-US'
}

/**
 * How the page writes money, in one currency: the site's own, as Tokens Anywhere bills (US dollars on the international
 * site, yuan on the China site), or on the international site, for a Chinese reader with local currency on, yuan at the
 * day's rate instead, rounded as the console rounds them (web/lib/local-currency.ts). English has no currency of its
 * own, so it stays in dollars.
 */
export interface MoneyFormat {
  readonly locale: string
  /** The currency amounts are written in. */
  readonly currency: AnywhereCurrency
  /** What one unit of the site's currency comes to in `currency`, for reading only; undefined writes the site's own amounts. */
  readonly rate?: number
}

export function moneyFormat(money: AnywhereMoneyDisplay | undefined, language: string): MoneyFormat {
  const locale = intlLocale(language)
  if (money?.currency === 'CNY') return { locale, currency: 'CNY' }
  const rate = language.startsWith('zh') && money?.localCurrency === true ? money.cnyRate : undefined
  return rate === undefined ? { locale, currency: 'USD' } : { locale, currency: 'CNY', rate }
}

/** An amount in the site's currency: two decimals for yuan on the China site, and at least two (up to six) for US dollars. */
export function formatAmount(amount: string, currency: AnywhereCurrency, locale: string): string {
  // Intl reads the decimal string itself, so six decimals never pass through a float.
  return new Intl.NumberFormat(locale, {
    style: 'currency', currency, currencyDisplay: 'narrowSymbol',
    minimumFractionDigits: 2, maximumFractionDigits: currency === 'CNY' ? 2 : 6,
  }).format(amount as unknown as number)
}

/** A dollar amount in yuan at `rate`, for reading rather than paying: three significant digits, whole yuan from a thousand up. */
export function formatYuanOf(usd: string, rate: number, locale: string): string {
  const value = Number(usd) * rate
  return new Intl.NumberFormat(locale, {
    style: 'currency', currency: 'CNY', currencyDisplay: 'narrowSymbol',
    ...(Math.abs(value) >= 1000 ? { maximumFractionDigits: 0 } : { maximumSignificantDigits: 3 }),
  }).format(value)
}

/** An amount in one currency: yuan at the day's rate while they stand in for dollars, otherwise the site's own amount. */
export function formatMoney(amount: string, format: MoneyFormat): string {
  return format.rate === undefined ? formatAmount(amount, format.currency, format.locale) : formatYuanOf(amount, format.rate, format.locale)
}

/** A count, compact from ten thousand up in Chinese and a thousand up otherwise. */
export function formatCount(value: number, language: string): string {
  const locale = intlLocale(language)
  if (value < (language.startsWith('zh') ? 10_000 : 1_000)) return new Intl.NumberFormat(locale).format(value)
  return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}

/** A token limit the way models are talked about: 200K, 1M. */
export function formatTokenLimit(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}K`
  return String(value)
}

/** Clean y-axis ticks for an amount up to at least `max`, starting at zero, never finer than a cent or a fen. */
export function usageTicks(max: number): number[] {
  if (max <= 0) return [0]
  const rough = max / 3
  const power = 10 ** Math.floor(Math.log10(rough))
  const step = Math.max(0.01, [1, 2, 5, 10].map(factor => factor * power).find(candidate => candidate >= rough) ?? power * 10)
  const ticks: number[] = []
  for (let index = 0; ticks.length === 0 || ticks[ticks.length - 1]! < max; index++) ticks.push(Number((index * step).toPrecision(12)))
  return ticks
}

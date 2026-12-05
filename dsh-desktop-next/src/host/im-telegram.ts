/**
 * Telegram platform for `@deepseek-ai/dsh-im-connector`, bridging upstream
 * `@deepseek-ai/cordis-plugin-im-adapter-telegram` (MTProto over mtcute) and
 * `@deepseek-ai/dsh-im-telegram-store` into the IM bots page.
 *
 * Activated only while `@deepseek-ai/dsh-im-bundle` is enabled (providing `imConnector`, `satori`,
 * and `http` in the `im` isolation realm) and automatically steps aside if upstream ships its own
 * `telegram` platform registration.
 */
import type { Context, Plugin } from '@deepseek-ai/cordis'
import type { Http } from '@deepseek-ai/cordis-plugin-http'
import type { TelegramConfig } from '@deepseek-ai/cordis-plugin-im-adapter-telegram'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import type { ImBot, ImBotReadiness, ImConnectorPlatform } from '@deepseek-ai/dsh-im-connector'
import z from '@deepseek-ai/schemastery'

export const name = 'desktop-im-telegram'

/** Platform id stored on Telegram connector bots. */
export const TELEGRAM_PLATFORM_ID = 'telegram'

/** Credential scope for cached MTProto app settings (`apiHash` and optional default `apiId`). */
const CREDENTIAL_SCOPE = 'desktop-im-telegram'
const SHARED_APP_RECORD_ID = 'mtproto-app'

/** Strict numeric Telegram bot id (the prefix before `:` in a BotFather token). */
const TELEGRAM_BOT_ID_PATTERN = /^\d+$/u
/** BotFather token format `<bot id>:<secret>`. */
const TELEGRAM_BOT_TOKEN_PATTERN = /^(\d+):([\w-]+)$/u

export interface TelegramBotOptions {
  apiId?: number | undefined
  testMode: boolean
  richMessages: 'auto' | 'on' | 'off'
  streamDraft: boolean
  linkPreview: boolean
}

export const TelegramBotOptions: z<Record<string, unknown>, TelegramBotOptions> = z.object({
  apiId: z.natural().min(1),
  testMode: z.boolean().default(false),
  richMessages: z.union(['auto', 'on', 'off'] as const).default('auto'),
  streamDraft: z.boolean().default(true),
  linkPreview: z.boolean().default(false),
})

/** Cached MTProto credentials kept encrypted in `ctx.credentials` so rotating a Bot Token preserves `apiHash`. */
export interface TelegramMtprotoFallback {
  readonly apiId?: number | undefined
  readonly apiHash?: string | undefined
}

export interface ParsedTelegramCredentials {
  readonly botId: string
  readonly token: string
  readonly apiId: number
  readonly apiHash: string
}

export type TelegramHttpGet = (url: string, signal: AbortSignal) => Promise<{ status: number; data: unknown }>

interface MtprotoPayload {
  apiHash: string
  apiId?: number | undefined
}

function isMtprotoPayload(value: unknown): value is MtprotoPayload {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (typeof record.apiHash !== 'string' || record.apiHash.trim() === '') return false
  return record.apiId === undefined || (typeof record.apiId === 'number' && Number.isInteger(record.apiId) && record.apiId >= 1)
}

function envFallback(env: NodeJS.ProcessEnv = process.env): TelegramMtprotoFallback {
  const rawId = env.DSH_TELEGRAM_API_ID?.trim()
  const parsedId = rawId && /^\d+$/u.test(rawId) ? Number(rawId) : undefined
  const apiId = parsedId !== undefined && Number.isSafeInteger(parsedId) && parsedId >= 1 ? parsedId : undefined
  const rawHash = env.DSH_TELEGRAM_API_HASH?.trim()
  return {
    ...apiId === undefined ? {} : { apiId },
    ...rawHash ? { apiHash: rawHash } : {},
  }
}

/**
 * Validate a Telegram BotFather token and extract its numeric bot id.
 * @param raw - candidate token string.
 * @returns normalized `{ botId, token }`, or undefined when invalid.
 */
export function parseTelegramBotToken(raw: string): { botId: string; token: string } | undefined {
  const token = raw.trim()
  const match = TELEGRAM_BOT_TOKEN_PATTERN.exec(token)
  if (!match?.[1]) return undefined
  return { botId: match[1], token }
}

/**
 * Validate a Telegram bot `appId` and derive its Satori id (`telegram:<bot id>`).
 * Rejects full BotFather tokens so a secret cannot accidentally be persisted in plaintext `appId`.
 */
export function telegramSatoriId(appId: string): string {
  const trimmed = appId.trim()
  if (!TELEGRAM_BOT_ID_PATTERN.test(trimmed)) {
    throw new Error('Telegram bot appId must be the numeric bot ID (the digits before ":" in the BotFather token).')
  }
  return `telegram:${trimmed}`
}

/**
 * Parse the bot's stored credential secret (either JSON `{ apiHash, token }` or a bare BotFather token)
 * and resolve MTProto `apiId` / `apiHash` using per-bot options, cached credentials, and env fallbacks.
 */
export function resolveTelegramCredentials(input: {
  readonly appId: string
  readonly options: Pick<TelegramBotOptions, 'apiId'>
  readonly secret: string
  readonly fallback?: TelegramMtprotoFallback | undefined
}): { readonly ok: true; readonly value: ParsedTelegramCredentials; readonly explicitApiHash: boolean }
  | { readonly ok: false; readonly code: 'credentials' | 'telegram-mtproto'; readonly message: string } {
  const botId = input.appId.trim()
  if (!TELEGRAM_BOT_ID_PATTERN.test(botId)) {
    return { ok: false, code: 'credentials', message: 'Telegram bot ID must be numeric.' }
  }
  const raw = input.secret.trim()
  let tokenCandidate = ''
  let explicitApiHash = ''
  if (raw.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { ok: false, code: 'credentials', message: 'Telegram credential payload is malformed.' }
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, code: 'credentials', message: 'Telegram credential payload must be an object.' }
    }
    const record = parsed as Record<string, unknown>
    tokenCandidate = typeof record.token === 'string' ? record.token.trim() : ''
    explicitApiHash = typeof record.apiHash === 'string' ? record.apiHash.trim() : ''
  } else {
    tokenCandidate = raw
  }

  const parsedToken = parseTelegramBotToken(tokenCandidate)
  if (parsedToken === undefined) {
    return { ok: false, code: 'credentials', message: 'Telegram Bot Token must match <bot id>:<secret>.' }
  }
  if (parsedToken.botId !== botId) {
    return { ok: false, code: 'credentials', message: `Telegram Bot Token belongs to bot ${parsedToken.botId}, expected ${botId}.` }
  }

  const apiId = input.options.apiId ?? input.fallback?.apiId
  const apiHash = explicitApiHash || input.fallback?.apiHash?.trim() || ''
  if (apiId === undefined || !Number.isSafeInteger(apiId) || apiId < 1 || apiHash === '') {
    return {
      ok: false,
      code: 'telegram-mtproto',
      message: 'Configure Telegram MTProto api_id and api_hash from my.telegram.org.',
    }
  }
  return {
    ok: true,
    value: { botId, token: parsedToken.token, apiId, apiHash },
    explicitApiHash: explicitApiHash !== '',
  }
}

/** Build the upstream `TelegramBot` adapter configuration from a stored connector bot. */
export function buildTelegramAdapterConfig(
  options: TelegramBotOptions,
  credentials: ParsedTelegramCredentials,
): TelegramConfig {
  return {
    apiId: credentials.apiId,
    apiHash: credentials.apiHash,
    account: { type: 'bot', token: credentials.token },
    testMode: options.testMode,
    richMessages: options.richMessages,
    stream: {
      draft: options.streamDraft,
      draftIntervalMs: 300,
      editIntervalMs: 1000,
      canStop: false,
    },
    callbackAnswerMs: 1500,
    messageGroupingMs: 500,
    receiveOutgoing: false,
    linkPreview: options.linkPreview,
  }
}

/**
 * Inspect Telegram bot readiness by verifying MTProto fields and calling Bot API `getMe`.
 */
export async function checkTelegramBot(input: {
  readonly bot: Pick<ImBot, 'id' | 'appId'>
  readonly options: TelegramBotOptions
  readonly secret: string
  readonly get: TelegramHttpGet
  readonly signal: AbortSignal
  readonly fallback?: TelegramMtprotoFallback | undefined
}): Promise<ImBotReadiness> {
  const resolved = resolveTelegramCredentials({
    appId: input.bot.appId,
    options: input.options,
    secret: input.secret,
    fallback: input.fallback,
  })
  if (!resolved.ok) {
    const url = resolved.code === 'telegram-mtproto' ? 'https://my.telegram.org/apps' : 'https://t.me/BotFather'
    return { kind: 'incomplete', issues: [{ code: resolved.code, message: resolved.message, url }] }
  }
  const { token, botId } = resolved.value
  const endpoint = `https://api.telegram.org/bot${token}/getMe`
  let response: { status: number; data: unknown }
  try {
    response = await input.get(endpoint, input.signal)
  } catch (error: unknown) {
    return { kind: 'unknown', error: error instanceof Error ? error.message : String(error) }
  }
  const body = typeof response.data === 'object' && response.data !== null ? response.data as Record<string, unknown> : undefined
  if (response.status === 200 && body?.ok === true) {
    const result = typeof body.result === 'object' && body.result !== null ? body.result as Record<string, unknown> : undefined
    const remoteId = result?.id !== undefined ? String(result.id) : undefined
    if (remoteId !== undefined && remoteId !== botId) {
      return {
        kind: 'incomplete',
        issues: [{
          code: 'credentials',
          message: `Telegram returned bot ID ${remoteId}, expected ${botId}.`,
          url: 'https://t.me/BotFather',
        }],
      }
    }
    return { kind: 'ready' }
  }
  if (response.status === 401 || response.status === 404 || body?.ok === false) {
    const description = typeof body?.description === 'string' && body.description.trim() !== ''
      ? body.description.trim()
      : 'Telegram rejected the bot token.'
    return {
      kind: 'incomplete',
      issues: [{ code: 'credentials', message: description, url: 'https://t.me/BotFather' }],
    }
  }
  return { kind: 'unknown', error: `Telegram API returned HTTP ${String(response.status)}.` }
}

export function httpGetter(http: Http): TelegramHttpGet {
  return async (url, signal) => {
    const response = await http(url, { method: 'GET', signal, validateStatus: () => true })
    let data: unknown
    try {
      data = await response.json()
    } catch {
      data = undefined
    }
    return { status: response.status, data }
  }
}

/**
 * Create the `telegram` platform registration consumed by `ctx.imConnector.registerPlatform`.
 */
export function telegramPlatform(deps: {
  readonly adapter: Plugin
  readonly get: TelegramHttpGet
  readonly fallbackFor: (botId: string) => TelegramMtprotoFallback
  readonly rememberMtproto?: (botId: string, payload: MtprotoPayload) => void
}): ImConnectorPlatform<TelegramBotOptions> {
  return {
    id: TELEGRAM_PLATFORM_ID,
    options: TelegramBotOptions,
    adapter: deps.adapter,
    satoriId: telegramSatoriId,
    adapterConfig(bot, options, secret): TelegramConfig {
      const resolved = resolveTelegramCredentials({
        appId: bot.appId,
        options,
        secret,
        fallback: deps.fallbackFor(bot.id),
      })
      if (!resolved.ok) throw new Error(resolved.message)
      if (resolved.explicitApiHash) {
        deps.rememberMtproto?.(bot.id, { apiHash: resolved.value.apiHash, apiId: resolved.value.apiId })
      }
      return buildTelegramAdapterConfig(options, resolved.value)
    },
    async check(bot, options, secret, signal): Promise<ImBotReadiness> {
      const fallback = deps.fallbackFor(bot.id)
      const resolved = resolveTelegramCredentials({ appId: bot.appId, options, secret, fallback })
      if (resolved.ok && resolved.explicitApiHash) {
        deps.rememberMtproto?.(bot.id, { apiHash: resolved.value.apiHash, apiId: resolved.value.apiId })
      }
      return await checkTelegramBot({ bot, options, secret, get: deps.get, signal, fallback })
    },
  }
}

/**
 * Mount durable Telegram session storage and register the `telegram` IM connector platform whenever
 * `@deepseek-ai/dsh-im-bundle` is enabled and no upstream `telegram` platform is already active.
 */
export function apply(ctx: Context): void {
  ctx.inject(
    ['imConnector' as never, 'credentials', 'storageDomain', 'satori' as never, 'http' as never],
    async (inner) => {
      const connector = inner.imConnector
      if (connector.platforms().includes(TELEGRAM_PLATFORM_ID)) return

      let disposed = false
      inner.effect(() => () => { disposed = true }, 'desktop-im-telegram: disposal guard')

      const cachedByBot = new Map<string, MtprotoPayload>()
      let sharedApp: MtprotoPayload | undefined

      const readCached = async (recordId: string): Promise<MtprotoPayload | undefined> => {
        try {
          const record = await inner.credentials.readRecord(credentialKey(CREDENTIAL_SCOPE, recordId))
          if (record?.kind === 'grant' && isMtprotoPayload(record.payload)) return record.payload
        } catch (error: unknown) {
          inner.logger.warn('desktop-im-telegram: failed to read cached MTProto credentials (%s): %s',
            recordId, error instanceof Error ? error.message : String(error))
        }
        return undefined
      }

      sharedApp = await readCached(SHARED_APP_RECORD_ID)
      for (const bot of connector.list()) {
        if (bot.platform !== TELEGRAM_PLATFORM_ID) continue
        const found = await readCached(`bot-${bot.id}`)
        if (found !== undefined) cachedByBot.set(bot.id, found)
      }
      if (disposed) return

      // Provide durable MTProto session storage unless the profile already mounted `telegram-store`.
      if (inner.get('telegram-store' as never) === undefined) {
        const storePlugin = await import('@deepseek-ai/dsh-im-telegram-store')
        if (disposed) return
        if (inner.get('telegram-store' as never) === undefined) {
          const storeFiber = inner.plugin(storePlugin)
          await storeFiber.await()
        }
      }

      const { default: TelegramBot } = await import('@deepseek-ai/cordis-plugin-im-adapter-telegram')
      if (disposed || connector.platforms().includes(TELEGRAM_PLATFORM_ID)) return

      const persistMtproto = (recordId: string, payload: MtprotoPayload): void => {
        void inner.credentials.modifyRecord(
          credentialKey(CREDENTIAL_SCOPE, recordId),
          () => Promise.resolve({ kind: 'grant' as const, payload }),
        ).catch((error: unknown) => {
          inner.logger.warn('desktop-im-telegram: failed to cache MTProto credentials (%s): %s',
            recordId, error instanceof Error ? error.message : String(error))
        })
      }

      const rememberMtproto = (botId: string, payload: MtprotoPayload): void => {
        const prevBot = cachedByBot.get(botId)
        if (prevBot?.apiHash !== payload.apiHash || prevBot?.apiId !== payload.apiId) {
          cachedByBot.set(botId, payload)
          persistMtproto(`bot-${botId}`, payload)
        }
        if (sharedApp?.apiHash !== payload.apiHash || sharedApp?.apiId !== payload.apiId) {
          sharedApp = payload
          persistMtproto(SHARED_APP_RECORD_ID, payload)
        }
      }

      const fallbackFor = (botId: string): TelegramMtprotoFallback => {
        const perBot = cachedByBot.get(botId)
        const env = envFallback()
        return {
          apiId: perBot?.apiId ?? sharedApp?.apiId ?? env.apiId,
          apiHash: perBot?.apiHash ?? sharedApp?.apiHash ?? env.apiHash,
        }
      }

      inner.effect(
        () => connector.registerPlatform(telegramPlatform({
          adapter: TelegramBot as unknown as Plugin,
          get: httpGetter(inner.http),
          fallbackFor,
          rememberMtproto,
        })),
        'imConnector.registerPlatform(telegram)',
      )

      // Prune cached per-bot MTProto records when a Telegram bot is removed.
      inner.effect(() => connector.observe(() => {
        const liveIds = new Set(connector.list().filter(bot => bot.platform === TELEGRAM_PLATFORM_ID).map(bot => bot.id))
        for (const botId of [...cachedByBot.keys()]) {
          if (liveIds.has(botId as ImBot['id'])) continue
          cachedByBot.delete(botId)
          void inner.credentials.deleteRecord(credentialKey(CREDENTIAL_SCOPE, `bot-${botId}`)).catch(() => {})
        }
      }), 'desktop-im-telegram: prune removed bot caches')
    },
  )
}

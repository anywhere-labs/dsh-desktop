import { describe, expect, it, vi } from 'vitest'
import type { ImBot } from '@deepseek-ai/dsh-im-connector'
import {
  buildTelegramAdapterConfig,
  checkTelegramBot,
  parseTelegramBotToken,
  resolveTelegramCredentials,
  TELEGRAM_PLATFORM_ID,
  TelegramBotOptions,
  telegramPlatform,
  telegramSatoriId,
} from '../src/host/im-telegram.ts'

const TOKEN = '123456789:AAH_sample-token_0123456789'
const API_HASH = '0123456789abcdef0123456789abcdef'

describe('Telegram bot id and credential parsing', () => {
  it('parses valid BotFather tokens and rejects malformed ones', () => {
    expect(parseTelegramBotToken(`  ${TOKEN}  `)).toEqual({ botId: '123456789', token: TOKEN })
    expect(parseTelegramBotToken('not-a-token')).toBeUndefined()
    expect(parseTelegramBotToken('abc:secret')).toBeUndefined()
    expect(parseTelegramBotToken('123456:')).toBeUndefined()
  })

  it('derives telegram:<botId> and refuses leaking a full token into appId', () => {
    expect(telegramSatoriId('123456789')).toBe('telegram:123456789')
    expect(() => telegramSatoriId(TOKEN)).toThrow(/numeric bot ID/u)
    expect(() => telegramSatoriId('my-bot')).toThrow(/numeric bot ID/u)
  })

  it('resolves structured JSON secrets and bare Bot Token rotations with cached apiHash fallback', () => {
    const structured = resolveTelegramCredentials({
      appId: '123456789',
      options: { apiId: 42000 },
      secret: JSON.stringify({ apiHash: API_HASH, token: TOKEN }),
    })
    expect(structured).toEqual({
      ok: true,
      explicitApiHash: true,
      value: { botId: '123456789', token: TOKEN, apiId: 42000, apiHash: API_HASH },
    })

    const rotated = resolveTelegramCredentials({
      appId: '123456789',
      options: { apiId: 42000 },
      secret: '123456789:AAH_rotated-secret_999',
      fallback: { apiId: 42000, apiHash: API_HASH },
    })
    expect(rotated).toEqual({
      ok: true,
      explicitApiHash: false,
      value: { botId: '123456789', token: '123456789:AAH_rotated-secret_999', apiId: 42000, apiHash: API_HASH },
    })

    const mismatched = resolveTelegramCredentials({
      appId: '123456789',
      options: { apiId: 42000 },
      secret: JSON.stringify({ apiHash: API_HASH, token: '987654321:AAH_wrong' }),
    })
    expect(mismatched.ok).toBe(false)
    if (!mismatched.ok) expect(mismatched.code).toBe('credentials')

    const missingMtproto = resolveTelegramCredentials({
      appId: '123456789',
      options: {},
      secret: TOKEN,
    })
    expect(missingMtproto.ok).toBe(false)
    if (!missingMtproto.ok) expect(missingMtproto.code).toBe('telegram-mtproto')
  })

  it('builds a full upstream TelegramConfig from resolved options and credentials', () => {
    const options = TelegramBotOptions({ apiId: 42000, richMessages: 'on', streamDraft: false, linkPreview: true, testMode: true })
    const config = buildTelegramAdapterConfig(options, {
      botId: '123456789',
      token: TOKEN,
      apiId: 42000,
      apiHash: API_HASH,
    })
    expect(config).toEqual({
      apiId: 42000,
      apiHash: API_HASH,
      account: { type: 'bot', token: TOKEN },
      testMode: true,
      richMessages: 'on',
      stream: { draft: false, draftIntervalMs: 300, editIntervalMs: 1000, canStop: false },
      callbackAnswerMs: 1500,
      messageGroupingMs: 500,
      receiveOutgoing: false,
      linkPreview: true,
    })
  })
})

describe('checkTelegramBot and telegramPlatform', () => {
  const bot = { id: 'bot-1' as ImBot['id'], appId: '123456789' }

  it('reports ready when Telegram getMe accepts the token and matches bot ID', async () => {
    const get = vi.fn(async () => ({ status: 200, data: { ok: true, result: { id: 123456789, is_bot: true, username: 'demo_bot' } } }))
    const readiness = await checkTelegramBot({
      bot,
      options: TelegramBotOptions({ apiId: 42000 }),
      secret: JSON.stringify({ apiHash: API_HASH, token: TOKEN }),
      get,
      signal: new AbortController().signal,
    })
    expect(readiness).toEqual({ kind: 'ready' })
    expect(get).toHaveBeenCalledWith(`https://api.telegram.org/bot${TOKEN}/getMe`, expect.any(AbortSignal))
  })

  it('reports incomplete credentials when Telegram rejects the token or returns a different bot ID', async () => {
    const unauthorized = await checkTelegramBot({
      bot,
      options: TelegramBotOptions({ apiId: 42000 }),
      secret: JSON.stringify({ apiHash: API_HASH, token: TOKEN }),
      get: async () => ({ status: 401, data: { ok: false, error_code: 401, description: 'Unauthorized' } }),
      signal: new AbortController().signal,
    })
    expect(unauthorized).toEqual({
      kind: 'incomplete',
      issues: [{ code: 'credentials', message: 'Unauthorized', url: 'https://t.me/BotFather' }],
    })

    const missingMtproto = await checkTelegramBot({
      bot,
      options: TelegramBotOptions({}),
      secret: TOKEN,
      get: vi.fn(),
      signal: new AbortController().signal,
    })
    expect(missingMtproto.kind).toBe('incomplete')
    if (missingMtproto.kind === 'incomplete') {
      expect(missingMtproto.issues[0]?.code).toBe('telegram-mtproto')
      expect(missingMtproto.issues[0]?.url).toBe('https://my.telegram.org/apps')
    }
  })

  it('reports unknown on network errors and caches explicit apiHash on adapterConfig', async () => {
    const rememberMtproto = vi.fn()
    const platform = telegramPlatform({
      adapter: (() => {}) as never,
      get: async () => { throw new Error('ECONNRESET') },
      fallbackFor: () => ({}),
      rememberMtproto,
    })
    expect(platform.id).toBe(TELEGRAM_PLATFORM_ID)
    const config = platform.adapterConfig(
      bot as ImBot,
      TelegramBotOptions({ apiId: 42000 }),
      JSON.stringify({ apiHash: API_HASH, token: TOKEN }),
    )
    expect(config).toMatchObject({ apiId: 42000, apiHash: API_HASH, account: { type: 'bot', token: TOKEN } })
    expect(rememberMtproto).toHaveBeenCalledWith('bot-1', { apiHash: API_HASH, apiId: 42000 })

    const check = await platform.check!(
      bot as ImBot,
      TelegramBotOptions({ apiId: 42000 }),
      JSON.stringify({ apiHash: API_HASH, token: TOKEN }),
      new AbortController().signal,
    )
    expect(check).toEqual({ kind: 'unknown', error: 'ECONNRESET' })
  })
})

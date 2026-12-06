import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import {
  ANYWHERE_API_KEY_REF, ANYWHERE_ROUTE_IDS, TOKENS_ANYWHERE_CN_ORIGIN, TOKENS_ANYWHERE_ORIGIN, anywhereFamilyName,
  anywhereProviderFamily, anywhereRoutes, beijingDates, commonThinkingLevel, conversationProviders, defaultPricedModels,
  diffAnywhereModels, geminiHasBothFormats, isAnywhereRoute, nonChatModelIds, offeredAnywhereModels, planAnywhereModels,
  providerDisplayNames, stableJson, summarizeAnywhereUsage, tokensAnywhereOrigin, tokensAnywhereOverride,
  type PiAiRoute,
} from '../src/account.ts'
import {
  anywherePlacement, formatAmount, formatCount, formatMoney, formatTokenLimit, formatYuanOf, modelsUpdateText,
  moneyFormat, usageTicks,
} from '../src/client/shared.ts'
import {
  AnywhereAccount, LoopbackCallback, openProfileConfiguration, type CallbackResult, type CurrencyChoice, type LocalFiles,
} from '../src/host/account.ts'
import { piAiSupportsGeminiXhigh } from '../src/host/models.ts'
import { AnywhereShell } from '../src/host/shell.ts'
import { TOKENS_ANYWHERE_PACKAGE, installUninstallCleanup } from '../src/host/uninstall.ts'

afterEach(() => { vi.unstubAllGlobals() })

/** One GET against a loopback listener, with the Host header a browser would send unless overridden. */
function get(url: string, host?: string): Promise<{ status: number; location?: string; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const req = httpRequest({ hostname: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, agent: false,
      headers: host === undefined ? {} : { host } }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => { body += chunk })
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, ...(res.headers.location ? { location: res.headers.location } : {}), body }) })
    })
    req.on('error', reject)
    req.end()
  })
}

const priced = [
  { model: 'claude-sonnet-5-5', provider: 'anthropic', maxOutputTokens: 64000 },
  { model: 'claude-haiku-4-5', provider: 'anthropic', maxOutputTokens: 8192 },
  { model: 'deepseek-v4-pro', provider: 'deepseek', maxOutputTokens: 128000 },
  { model: 'gpt-6-sol', provider: 'openai', maxOutputTokens: 128000 },
  { model: 'gemini-3.5-flash', provider: 'gemini', maxOutputTokens: 65536 },
]
const profiles = {
  'claude-sonnet-5-5': { displayName: 'Claude Sonnet 5.5', contextWindow: 1_000_000, capabilities: ['reasoning', 'vision', 'tools'] },
  'gpt-6-sol': { displayName: 'GPT-6 Sol', contextWindow: 400_000, capabilities: ['tools'] },
}
const CHAT_IDS = ['gpt-6-sol', 'deepseek-v4-pro', 'gemini-3.5-flash', 'mystery-model']
const ANTHROPIC_IDS = ['claude-sonnet-5-5', 'claude-haiku-4-5', 'deepseek-v4-pro']
const GEMINI_IDS = ['gemini-3.5-flash']

function catalog(chat = CHAT_IDS) {
  return planAnywhereModels({ chat, anthropic: ANTHROPIC_IDS, gemini: GEMINI_IDS, priced, profiles })
}

describe('models', () => {
  it('groups what the key can call by family, each vendor on a route of its own', () => {
    const models = catalog()
    expect(models.map(model => [model.family, model.id])).toEqual([
      ['deepseek', 'deepseek-v4-pro'],
      ['claude', 'claude-haiku-4-5'], ['claude', 'claude-sonnet-5-5'],
      ['gpt', 'gpt-6-sol'],
      ['gemini', 'gemini-3.5-flash'],
      ['other', 'mystery-model'],
    ])
    const byId = new Map(models.map(model => [model.id, model]))
    expect(byId.get('deepseek-v4-pro')?.route).toBe(ANYWHERE_ROUTE_IDS.deepseek)
    expect(byId.get('claude-sonnet-5-5')).toMatchObject({ route: ANYWHERE_ROUTE_IDS.claude, name: 'Claude Sonnet 5.5', contextWindow: 1_000_000, maxTokens: 64000, vision: true })
    expect(byId.get('gpt-6-sol')?.route).toBe(ANYWHERE_ROUTE_IDS.gpt)
    expect(byId.get('gemini-3.5-flash')?.route).toBe(ANYWHERE_ROUTE_IDS.gemini)
    expect(byId.get('mystery-model')).toMatchObject({ route: ANYWHERE_ROUTE_IDS.other, thinking: [] })
    // Listed where its family has no route, as nothing can call it that way.
    const stray = planAnywhereModels({ chat: ['claude-stray'], anthropic: [], gemini: [], priced: [], profiles: {} })
    expect(stray[0]).toMatchObject({ family: 'claude', enabled: false })
    expect(stray[0]?.route).toBeUndefined()
  })

  it('offers each model its own thinking levels, off first where it can be turned off', () => {
    const byId = new Map(catalog().map(model => [model.id, model]))
    expect(byId.get('deepseek-v4-pro')?.thinking).toEqual(['off', 'high', 'max'])
    expect(byId.get('claude-sonnet-5-5')?.thinking).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(byId.get('claude-haiku-4-5')?.thinking).toEqual(['off', 'low', 'medium', 'high'])
    expect(byId.get('gpt-6-sol')?.thinking).toEqual(['off', 'low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('applies the user\'s switches and names, and leaves switched-off models out of the routes', () => {
    const models = planAnywhereModels({
      chat: CHAT_IDS, anthropic: ANTHROPIC_IDS, gemini: [], priced, profiles, overrides: { hidden: ['gpt-6-sol'], names: { 'deepseek-v4-pro': 'DS Pro' } },
    })
    const byId = new Map(models.map(model => [model.id, model]))
    expect(byId.get('gpt-6-sol')?.enabled).toBe(false)
    expect(byId.get('deepseek-v4-pro')).toMatchObject({ enabled: true, name: 'DS Pro', defaultName: 'deepseek-v4-pro' })
    const routes = anywhereRoutes(models, 'https://tokens.example/')
    expect(routes[ANYWHERE_ROUTE_IDS.deepseek]?.models.map(model => [model.id, model.name])).toEqual([['deepseek-v4-pro', 'DS Pro']])
    expect(routes[ANYWHERE_ROUTE_IDS.gpt]).toBeUndefined()
    expect(routes[ANYWHERE_ROUTE_IDS.other]?.models.map(model => model.id)).toEqual(['mystery-model'])
    const familyOff = planAnywhereModels({
      chat: CHAT_IDS, anthropic: ANTHROPIC_IDS, gemini: [], priced, profiles, overrides: { hidden: [], names: {}, hiddenFamilies: ['claude'] },
    })
    expect(familyOff.filter(model => model.family === 'claude').map(model => model.enabled)).toEqual([false, false])
    expect(anywhereRoutes(familyOff, 'https://tokens.example/')[ANYWHERE_ROUTE_IDS.claude]).toBeUndefined()
  })

  it('sends Gemini through Chat Completions unless Google\'s format is on, routing what that format lists', () => {
    const input = { chat: ['gemini-3.5-flash'], anthropic: [], gemini: ['gemini-3.5-flash', 'gemini-4-argon'], priced, profiles }
    const chat = planAnywhereModels(input)
    expect(chat.map(model => [model.id, model.route])).toEqual([['gemini-3.5-flash', ANYWHERE_ROUTE_IDS.gemini], ['gemini-4-argon', undefined]])
    const route = anywhereRoutes(chat, 'https://tokens.example/')[ANYWHERE_ROUTE_IDS.gemini]
    expect(route).toMatchObject({
      displayName: 'Tokens Anywhere · Gemini', api: 'openai-completions', baseURL: 'https://tokens.example/v1', apiKeyEnv: ANYWHERE_API_KEY_REF, reasoning: 'high',
    })
    expect(route?.models.map(model => [model.id, model.compat])).toEqual([['gemini-3.5-flash', { supportsStore: false, supportsDeveloperRole: false }]])
    const native = planAnywhereModels({ ...input, geminiNative: true })
    expect(native.map(model => model.route)).toEqual([ANYWHERE_ROUTE_IDS.gemini, ANYWHERE_ROUTE_IDS.gemini])
  })

  it('writes a Gemini route in Google\'s format with the levels of pi-ai\'s catalog it accepts, thinking by default', () => {
    const listed = ['gemini-2.5-flash', 'gemini-3.1-pro-preview', 'gemini-3.5-flash', 'gemini-4-argon']
    const models = planAnywhereModels({ chat: listed, anthropic: [], gemini: listed, priced, profiles, geminiNative: true })
    // Gemini's own protocol takes minimal to high under their own names and no Off, as rc.3's Models page checks.
    expect(Object.fromEntries(models.map(model => [model.id, model.thinking]))).toEqual({
      'gemini-2.5-flash': ['minimal', 'low', 'medium', 'high'],
      'gemini-3.1-pro-preview': ['low', 'medium', 'high'],
      'gemini-3.5-flash': ['minimal', 'low', 'medium', 'high'],
      // Not in the catalog: the levels every catalogued Gemini 3 offers.
      'gemini-4-argon': ['low', 'medium', 'high'],
    })
    const route = anywhereRoutes(models, 'https://tokens.example/')[ANYWHERE_ROUTE_IDS.gemini]
    expect(route).toMatchObject({ api: 'google-generative-ai', baseURL: 'https://tokens.example/v1beta', apiKeyEnv: ANYWHERE_API_KEY_REF, reasoning: 'high' })
    const byId = new Map(route?.models.map(model => [model.id, model]))
    expect(byId.get('gemini-2.5-flash')?.reasoningEfforts).toEqual({ minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' })
    expect(byId.get('gemini-3.5-flash')?.reasoningEfforts).toEqual({ minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' })
    expect(byId.get('gemini-3.5-flash')?.compat).toBeUndefined()
    // Through Chat Completions, Gemini 2.5 Flash can still turn thinking off.
    const chat = new Map(anywhereRoutes(planAnywhereModels({ chat: listed, anthropic: [], gemini: listed, priced, profiles }), 'https://tokens.example/')[ANYWHERE_ROUTE_IDS.gemini]?.models.map(model => [model.id, model]))
    expect(chat.get('gemini-2.5-flash')?.reasoningEfforts).toEqual({ off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' })
  })

  it('writes Chat Completions routes per vendor and an Anthropic route, all thinking by default', () => {
    const routes = anywhereRoutes(catalog(['gpt-6-sol', 'deepseek-v4-pro']), 'https://tokens.example/')
    expect(routes[ANYWHERE_ROUTE_IDS.deepseek]).toMatchObject({
      displayName: 'Tokens Anywhere · DeepSeek', api: 'openai-completions', baseURL: 'https://tokens.example/v1', apiKeyEnv: ANYWHERE_API_KEY_REF, reasoning: 'high',
    })
    expect(routes[ANYWHERE_ROUTE_IDS.gpt]).toMatchObject({
      displayName: 'Tokens Anywhere · GPT', api: 'openai-completions', baseURL: 'https://tokens.example/v1', apiKeyEnv: ANYWHERE_API_KEY_REF, reasoning: 'high',
    })
    expect(routes[ANYWHERE_ROUTE_IDS.claude]).toMatchObject({
      api: 'anthropic-messages', baseURL: 'https://tokens.example', apiKeyEnv: ANYWHERE_API_KEY_REF, reasoning: 'high',
    })
    const chat = new Map([...routes[ANYWHERE_ROUTE_IDS.deepseek]?.models ?? [], ...routes[ANYWHERE_ROUTE_IDS.gpt]?.models ?? []].map(model => [model.id, model]))
    expect(chat.get('deepseek-v4-pro')).toMatchObject({
      reasoningEfforts: { off: null, high: 'high', max: 'max' },
      compat: { thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true },
    })
    expect(chat.get('gpt-6-sol')?.reasoningEfforts).toMatchObject({ off: 'none', high: 'high', xhigh: 'xhigh', max: 'max' })
    const claude = new Map(routes[ANYWHERE_ROUTE_IDS.claude]?.models.map(model => [model.id, model]))
    expect(claude.get('claude-sonnet-5-5')).toMatchObject({
      input: ['text', 'image'], compat: { forceAdaptiveThinking: true, supportsTemperature: false },
    })
  })

  it('gives MiniMax, GLM, Kimi and Grok routes of their own, in the protocols pi-ai sets those vendors up with', () => {
    const models = planAnywhereModels({
      chat: ['glm-5.3', 'glm-4.6', 'kimi-k3', 'kimi-k2.6', 'grok-4.5', 'MiniMax-M3'],
      anthropic: ['MiniMax-M3', 'MiniMax-M3.1-Flash', 'glm-5.3'],
      gemini: [],
      // The family comes from the price list, else the provider the OpenAI form names, else the id.
      priced: [{ model: 'glm-4.6', provider: 'glm' }], profiles: {}, owners: { 'kimi-k3': 'kimi', 'grok-4.5': 'grok' },
    })
    expect(models.map(model => [model.family, model.id, model.route])).toEqual([
      ['minimax', 'MiniMax-M3', ANYWHERE_ROUTE_IDS.minimax], ['minimax', 'MiniMax-M3.1-Flash', ANYWHERE_ROUTE_IDS.minimax],
      ['glm', 'glm-4.6', ANYWHERE_ROUTE_IDS.glm], ['glm', 'glm-5.3', ANYWHERE_ROUTE_IDS.glm],
      ['kimi', 'kimi-k2.6', ANYWHERE_ROUTE_IDS.kimi], ['kimi', 'kimi-k3', ANYWHERE_ROUTE_IDS.kimi],
      ['grok', 'grok-4.5', ANYWHERE_ROUTE_IDS.grok],
    ])
    expect(Object.fromEntries(models.map(model => [model.id, model.thinking]))).toEqual({
      // MiniMax takes Anthropic's efforts, which have no minimal.
      'MiniMax-M3': ['off', 'low', 'medium', 'high'],
      'MiniMax-M3.1-Flash': ['low', 'medium', 'high', 'xhigh', 'max'],
      'glm-4.6': ['off', 'minimal', 'low', 'medium', 'high'],
      'glm-5.3': ['low', 'high', 'max'],
      'kimi-k2.6': ['off', 'minimal', 'low', 'medium', 'high'],
      'kimi-k3': ['low', 'high', 'max'],
      // Grok gets no thinking levels through Chat Completions.
      'grok-4.5': [],
    })
    const routes = anywhereRoutes(models, 'https://tokens.example/')
    expect(routes[ANYWHERE_ROUTE_IDS.minimax]).toMatchObject({
      displayName: 'Tokens Anywhere · MiniMax', api: 'anthropic-messages', baseURL: 'https://tokens.example', apiKeyEnv: ANYWHERE_API_KEY_REF, reasoning: 'high',
    })
    expect(routes[ANYWHERE_ROUTE_IDS.minimax]?.models.map(model => [model.id, model.compat])).toEqual([
      ['MiniMax-M3', undefined], ['MiniMax-M3.1-Flash', { forceAdaptiveThinking: true }],
    ])
    for (const [route, name] of [[ANYWHERE_ROUTE_IDS.glm, 'GLM'], [ANYWHERE_ROUTE_IDS.kimi, 'Kimi'], [ANYWHERE_ROUTE_IDS.grok, 'Grok']] as const) {
      expect(routes[route]).toMatchObject({ displayName: `Tokens Anywhere · ${name}`, api: 'openai-completions', baseURL: 'https://tokens.example/v1' })
    }
    const chat = new Map([ANYWHERE_ROUTE_IDS.glm, ANYWHERE_ROUTE_IDS.kimi, ANYWHERE_ROUTE_IDS.grok].flatMap(id => routes[id]?.models ?? []).map(model => [model.id, model]))
    const plain = { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false }
    expect(chat.get('glm-4.6')?.compat).toEqual({ ...plain, maxTokensField: 'max_tokens', thinkingFormat: 'zai' })
    expect(chat.get('glm-5.3')).toMatchObject({
      reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
      compat: { ...plain, supportsReasoningEffort: true, maxTokensField: 'max_tokens', thinkingFormat: 'zai' },
    })
    expect(chat.get('kimi-k2.6')?.compat).toEqual({ ...plain, maxTokensField: 'max_tokens', thinkingFormat: 'deepseek' })
    expect(chat.get('kimi-k3')?.compat).toEqual({
      ...plain, supportsReasoningEffort: true, maxTokensField: 'max_tokens', thinkingFormat: 'openai', requiresReasoningContentOnAssistantMessages: true,
    })
    expect(chat.get('grok-4.5')).toMatchObject({ reasoningEfforts: false, compat: plain })
    expect(routes[ANYWHERE_ROUTE_IDS.grok]?.reasoning).toBeUndefined()
  })

  it('configures the November 2026 models with pi-ai 1.7 thinking levels and compat switches', () => {
    const models = planAnywhereModels({
      chat: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gemini-4-hydrogen', 'kimi-k3.1-pro'],
      anthropic: ['claude-fable-5-2', 'MiniMax-M3'],
      gemini: ['gemini-4-hydrogen'],
      priced: [
        { model: 'claude-fable-5-2', provider: 'anthropic' },
        { model: 'gpt-6-luna', provider: 'openai' },
        { model: 'gpt-6.1-terra', provider: 'openai' },
        { model: 'gpt-6.2-astra', provider: 'openai' },
        { model: 'gpt-6.2-sol', provider: 'openai' },
        { model: 'gemini-4-hydrogen', provider: 'gemini' },
        { model: 'kimi-k3.1-pro', provider: 'kimi' },
        { model: 'MiniMax-M3', provider: 'minimax' },
      ],
      profiles: {},
    })
    expect(Object.fromEntries(models.map(model => [model.id, model.thinking]))).toEqual({
      'claude-fable-5-2': ['low', 'medium', 'high', 'xhigh', 'max'],
      'gpt-6-luna': ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
      'gpt-6.1-terra': ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
      'gpt-6.2-astra': ['low', 'medium', 'high', 'xhigh', 'max'],
      'gpt-6.2-sol': ['low', 'medium', 'high', 'xhigh', 'max'],
      'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
      'kimi-k3.1-pro': ['low', 'high', 'max'],
      'MiniMax-M3': ['off', 'low', 'medium', 'high'],
    })
    const routes = anywhereRoutes(models, 'https://tokens.example/')
    const byId = new Map(Object.values(routes).flatMap(route => route.models).map(model => [model.id, model]))
    expect(byId.get('claude-fable-5-2')?.compat).toEqual({ forceAdaptiveThinking: true })
    expect(byId.get('gpt-6-luna')?.reasoningEfforts).toMatchObject({ off: 'none', xhigh: 'xhigh', max: 'max' })
    expect(byId.get('gpt-6.2-astra')?.reasoningEfforts).toEqual({ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })
    expect(byId.get('gpt-6.2-sol')?.reasoningEfforts).toEqual({ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })
    expect(byId.get('gemini-4-hydrogen')?.reasoningEfforts).toEqual({ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' })
    expect(byId.get('kimi-k3.1-pro')).toMatchObject({
      reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
      compat: {
        supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true,
        maxTokensField: 'max_tokens', thinkingFormat: 'openai', requiresReasoningContentOnAssistantMessages: true,
      },
    })
    // In Google's native Gemini protocol, xhigh is kept on pi-ai >= 1.7 (DSH 0.2.3-alpha.4+) and trimmed on earlier releases.
    const nativeHydrogen = planAnywhereModels({
      chat: ['gemini-4-hydrogen'], anthropic: [], gemini: ['gemini-4-hydrogen'],
      priced: [{ model: 'gemini-4-hydrogen', provider: 'gemini' }], profiles: {}, geminiNative: true,
    })
    expect(nativeHydrogen[0]?.thinking).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(anywhereRoutes(nativeHydrogen, 'https://tokens.example/')[ANYWHERE_ROUTE_IDS.gemini]?.models[0]?.reasoningEfforts)
      .toEqual({ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' })

    const legacyNativeHydrogen = planAnywhereModels({
      chat: ['gemini-4-hydrogen'], anthropic: [], gemini: ['gemini-4-hydrogen'],
      priced: [{ model: 'gemini-4-hydrogen', provider: 'gemini' }], profiles: {}, geminiNative: true, geminiXhigh: false,
    })
    expect(legacyNativeHydrogen[0]?.thinking).toEqual(['low', 'medium', 'high'])
    expect(anywhereRoutes(legacyNativeHydrogen, 'https://tokens.example/')[ANYWHERE_ROUTE_IDS.gemini]?.models[0]?.reasoningEfforts)
      .toEqual({ low: 'low', medium: 'medium', high: 'high' })
  })

  it('syncs pi-ai 1.8.0 thinking levels, temperature compat, and new models', () => {
    const models = planAnywhereModels({
      chat: ['glm-5.4', 'kimi-k3.1-pro-highspeed', 'gpt-5.6-cyber', 'gpt-5.6-luna', 'gpt-6-cyber', 'gemini-4-neon'],
      anthropic: ['claude-sonnet-4-6', 'claude-sonnet-5', 'claude-haiku-5-5', 'claude-opus-5'],
      gemini: ['gemini-4-neon'],
      priced: [
        { model: 'claude-sonnet-4-6', provider: 'anthropic' },
        { model: 'claude-sonnet-5', provider: 'anthropic' },
        { model: 'claude-haiku-5-5', provider: 'anthropic' },
        { model: 'claude-opus-5', provider: 'anthropic' },
        { model: 'gemini-4-neon', provider: 'gemini' },
        { model: 'glm-5.4', provider: 'glm' },
        { model: 'kimi-k3.1-pro-highspeed', provider: 'kimi' },
        { model: 'gpt-5.6-cyber', provider: 'openai' },
        { model: 'gpt-5.6-luna', provider: 'openai' },
        { model: 'gpt-6-cyber', provider: 'openai' },
      ],
      profiles: {},
      geminiNative: true,
    })
    expect(Object.fromEntries(models.map(model => [model.id, model.thinking]))).toEqual({
      'claude-haiku-5-5': ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
      'claude-opus-5': ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
      'claude-sonnet-4-6': ['off', 'low', 'medium', 'high', 'max'],
      'claude-sonnet-5': ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
      'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
      'glm-5.4': ['low', 'high', 'max'],
      'gpt-5.6-cyber': ['low', 'medium', 'high', 'xhigh', 'max'],
      'gpt-5.6-luna': ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
      'gpt-6-cyber': ['low', 'medium', 'high', 'xhigh', 'max'],
      'kimi-k3.1-pro-highspeed': ['low', 'high', 'max'],
    })
    const routes = anywhereRoutes(models, 'https://tokens.example/')
    const byId = new Map(Object.values(routes).flatMap(route => route.models).map(model => [model.id, model]))
    expect(byId.get('claude-sonnet-4-6')?.compat).toEqual({ forceAdaptiveThinking: true })
    expect(byId.get('claude-sonnet-5')?.compat).toEqual({ forceAdaptiveThinking: true, supportsTemperature: false })
    expect(byId.get('claude-haiku-5-5')?.reasoningEfforts).toEqual({ off: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })
    expect(byId.get('claude-opus-5')?.reasoningEfforts).toEqual({ off: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })
    expect(byId.get('gemini-4-neon')?.reasoningEfforts).toEqual({ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' })
    expect(byId.get('glm-5.4')).toMatchObject({
      reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
      compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true, maxTokensField: 'max_tokens', thinkingFormat: 'zai' },
    })
    expect(byId.get('kimi-k3.1-pro-highspeed')).toMatchObject({
      reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
      compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true, maxTokensField: 'max_tokens', thinkingFormat: 'openai', requiresReasoningContentOnAssistantMessages: true },
    })
    expect(byId.get('gpt-5.6-cyber')?.reasoningEfforts).toEqual({ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })
    expect(byId.get('gpt-5.6-luna')?.reasoningEfforts).toEqual({ off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })
  })

  it('detects Gemini native xhigh support from the live llm-pi-ai schema', () => {
    expect(piAiSupportsGeminiXhigh(undefined)).toBe(false)
    expect(piAiSupportsGeminiXhigh(null)).toBe(false)
    // DSH 0.2.2-rc.3..0.2.3-alpha.3 Schemastery ref-graph without pi-ai 1.7+ compat switches.
    expect(piAiSupportsGeminiXhigh({
      uid: 1,
      refs: { 109: { type: 'object', dict: { supportsDeveloperRole: { type: 'boolean' }, supportsStrictTools: { type: 'boolean' } } } },
    })).toBe(false)
    // DSH 0.2.3-alpha.4+ Schemastery ref-graph with pi-ai 1.7/1.8 compat switches.
    expect(piAiSupportsGeminiXhigh({
      uid: 1,
      refs: { 133: { type: 'object', dict: { supportsDeveloperRole: { type: 'boolean' }, supportsMessageThreads: { type: 'boolean' } } } },
    })).toBe(true)
    // Nested non-ref schema shape.
    expect(piAiSupportsGeminiXhigh({
      dict: { providers: { inner: { dict: { compat: { dict: { supportsMessageThreads: {} } } } } } },
    })).toBe(true)
  })

  it('falls back to another served format when upstreams omit a vendor\'s preferred endpoint, and strips wrong-protocol compat', () => {
    // Gemini with only generate_content still works when geminiNative is off.
    const geminiOnlyNative = planAnywhereModels({
      chat: [], anthropic: [], gemini: ['gemini-4-argon'], priced: [{ model: 'gemini-4-argon', provider: 'gemini' }], profiles: {},
    })
    expect(geminiOnlyNative[0]).toMatchObject({ route: ANYWHERE_ROUTE_IDS.gemini, api: 'google-generative-ai', enabled: true })
    expect(geminiHasBothFormats({ chat: [], gemini: ['gemini-4-argon'], priced: [] })).toBe(false)
    // Gemini with only chat_completions still works when geminiNative is on.
    const geminiOnlyChat = planAnywhereModels({
      chat: ['gemini-4-argon'], anthropic: [], gemini: [], priced: [{ model: 'gemini-4-argon', provider: 'gemini' }], profiles: {}, geminiNative: true,
    })
    expect(geminiOnlyChat[0]).toMatchObject({ route: ANYWHERE_ROUTE_IDS.gemini, api: 'openai-completions', enabled: true })
    expect(geminiHasBothFormats({ chat: ['gemini-4-argon'], gemini: ['gemini-4-argon'], priced: [] })).toBe(true)

    // MiniMax falling back to Chat Completions omits Anthropic's forceAdaptiveThinking; Kimi falling back to Messages omits Chat Completions compat.
    const fallbackModels = planAnywhereModels({
      chat: ['MiniMax-M3.1-Flash'],
      anthropic: ['kimi-k3.1-pro', 'deepseek-v4-pro'],
      gemini: [],
      priced: [
        { model: 'MiniMax-M3.1-Flash', provider: 'minimax' },
        { model: 'kimi-k3.1-pro', provider: 'kimi' },
        { model: 'deepseek-v4-pro', provider: 'deepseek' },
      ],
      profiles: {},
    })
    expect(fallbackModels.map(model => [model.id, model.api])).toEqual([
      ['deepseek-v4-pro', 'anthropic-messages'],
      ['MiniMax-M3.1-Flash', 'openai-completions'],
      ['kimi-k3.1-pro', 'anthropic-messages'],
    ])
    const routes = anywhereRoutes(fallbackModels, 'https://tokens.example/')
    expect(routes[ANYWHERE_ROUTE_IDS.minimax]?.models[0]?.compat).toBeUndefined()
    expect(routes[ANYWHERE_ROUTE_IDS.kimi]?.models[0]?.compat).toBeUndefined()
    expect(routes[ANYWHERE_ROUTE_IDS.deepseek]?.models[0]?.compat).toBeUndefined()
  })

  it('leaves models that hold no conversation out, by the endpoints Tokens Anywhere names or by their video price', () => {
    const left = nonChatModelIds([
      { id: 'MiniMax-M3', owned_by: 'minimax', endpoints: [{ type: 'chat_completions' }, { type: 'messages' }] },
      { id: 'MiniMax-Hailuo-03', owned_by: 'minimax', endpoints: [{ type: 'minimax_video' }] },
      { id: 'seedance-2-0', owned_by: 'seedance', endpoints: [{ type: 'video_tasks' }] },
      { id: 'text-embedding-4', owned_by: 'openai', endpoints: [{ type: 'embeddings' }] },
      // Releases before November 2026 name no endpoints.
      { id: 'deepseek-flash', owned_by: 'deepseek' },
    ], [
      { model: 'seedance-2-0', provider: 'seedance', video: { rates: [] } },
      { model: 'MiniMax-Hailuo-02', provider: 'minimax', video: { rates: [] } },
      { model: 'deepseek-flash', provider: 'deepseek' },
      // No provider is left out by name: one of its models that converses stays.
      { model: 'seedance-chat', provider: 'seedance' },
    ])
    expect([...left].sort()).toEqual(['MiniMax-Hailuo-02', 'MiniMax-Hailuo-03', 'seedance-2-0', 'text-embedding-4'])
    expect([...conversationProviders([
      { model: 'seedance-2-0', provider: 'seedance', video: { rates: [] } }, { model: 'MiniMax-M3', provider: 'minimax' },
      { model: 'MiniMax-Hailuo-02', provider: 'minimax', video: { rates: [] } },
    ])]).toEqual(['minimax'])
    // When the price list includes `endpoints` per model, only providers with a conversation endpoint count.
    expect([...conversationProviders([
      { model: 'seedance-2-0', provider: 'seedance', endpoints: ['video_tasks'] },
      { model: 'MiniMax-H3', provider: 'minimax', endpoints: ['minimax_video'] },
      { model: 'text-embedding-4', provider: 'embedder', endpoints: ['embeddings'] },
      { model: 'unrouted-model', provider: 'ghost', endpoints: [] },
      { model: 'deepseek-flash', provider: 'deepseek', endpoints: ['chat_completions', 'messages'] },
    ])]).toEqual(['deepseek'])
    expect(defaultPricedModels({ groups: [{ name: 'vip', models: [] }, { name: 'default', models: [{ model: 'a', provider: 'b' }] }] })).toEqual([{ model: 'a', provider: 'b' }])
    expect(defaultPricedModels(undefined)).toBeUndefined()
  })

  it('gives a vendor it does not know a family and a route of its own, through the first protocol that reaches it', () => {
    const models = planAnywhereModels({
      chat: ['qwen-max', 'mystery-model'], anthropic: ['ernie-5'], gemini: [],
      priced: [{ model: 'ernie-5', provider: 'ernie' }], profiles: {}, owners: { 'qwen-max': 'qwen' },
    })
    expect(models.map(model => [model.family, model.id, model.route, model.api])).toEqual([
      ['ernie', 'ernie-5', 'tokens-anywhere-ernie', 'anthropic-messages'],
      ['qwen', 'qwen-max', 'tokens-anywhere-qwen', 'openai-completions'],
      ['other', 'mystery-model', ANYWHERE_ROUTE_IDS.other, 'openai-completions'],
    ])
    // Nothing says how it takes thinking, so it offers none.
    expect(models.find(model => model.id === 'qwen-max')?.thinking).toEqual([])
    const routes = anywhereRoutes(models, 'https://tokens.example/')
    expect(routes['tokens-anywhere-qwen']).toEqual({
      displayName: 'Tokens Anywhere · Qwen', apiKeyEnv: ANYWHERE_API_KEY_REF, api: 'openai-completions', baseURL: 'https://tokens.example/v1',
      models: [{ id: 'qwen-max', name: 'qwen-max', input: ['text'], reasoningEfforts: false }],
    })
    expect(routes['tokens-anywhere-ernie']).toMatchObject({ displayName: 'Tokens Anywhere · Ernie', api: 'anthropic-messages', baseURL: 'https://tokens.example' })
    // Site provider names from `GET /api/v1/providers` name unknown providers without overriding DSH's names for known ones.
    const providerNames = providerDisplayNames({
      items: [
        { id: 'anthropic', name: 'Anthropic' },
        { id: 'openai', name: 'OpenAI' },
        { id: 'z_ai', name: 'Z.ai' },
        { id: 'qwen', name: 'Alibaba Qwen' },
      ],
    })
    expect(providerNames).toEqual({ 'z-ai': 'Z.ai', qwen: 'Alibaba Qwen' })
    expect(anywhereFamilyName('claude', providerNames)).toBe('Claude')
    expect(anywhereFamilyName('gpt', providerNames)).toBe('GPT')
    expect(anywhereFamilyName('z-ai', providerNames)).toBe('Z.ai')
    expect(anywhereRoutes(models, 'https://tokens.example/', providerNames)['tokens-anywhere-qwen']?.displayName).toBe('Tokens Anywhere · Alibaba Qwen')
    // Anthropic's and OpenAI's models keep the families DSH has always named them by.
    expect(['anthropic', 'openai', 'deepseek', ' Moonshot_AI ', '', 'other'].map(anywhereProviderFamily)).toEqual(['claude', 'gpt', 'deepseek', 'moonshot-ai', undefined, undefined])
    // A route under the account's prefix is its own only where it reads the account's key; a known vendor's always is.
    expect(isAnywhereRoute('tokens-anywhere-qwen', { apiKeyEnv: ANYWHERE_API_KEY_REF })).toBe(true)
    expect(isAnywhereRoute('tokens-anywhere-mine', { apiKeyEnv: 'MY_KEY' })).toBe(false)
    expect(isAnywhereRoute('tokens-anywhere-gpt', { apiKeyEnv: 'MY_KEY' })).toBe(true)
    expect(isAnywhereRoute('deepseek', { apiKeyEnv: ANYWHERE_API_KEY_REF })).toBe(false)
  })

  it('declares no route default that some model on the route lacks', () => {
    const routes = anywhereRoutes(catalog(), 'https://tokens.example')
    // The unknown model does not think, so nothing is common to every model on the route.
    expect(routes[ANYWHERE_ROUTE_IDS.other]?.reasoning).toBeUndefined()
    expect(new Map(routes[ANYWHERE_ROUTE_IDS.other]?.models.map(model => [model.id, model])).get('mystery-model')?.reasoningEfforts).toBe(false)
    expect(commonThinkingLevel([])).toBeUndefined()
    expect(commonThinkingLevel([{ reasoningEfforts: { high: 'high', max: 'max' } }, { reasoningEfforts: { off: null, high: 'high' } }])).toBe('high')
  })

  it('says what routes offer, however they were edited', () => {
    expect(offeredAnywhereModels({
      a: { models: [
        { id: 'plain', name: '', input: ['text'] },
        { id: 'thinks', name: 'Thinks', input: ['text'], reasoningEfforts: { max: 'max', off: null, low: 'low' } },
        { id: 'never', name: 'Never', input: ['text'], reasoningEfforts: false },
      ] },
    })).toEqual([
      { route: 'a', id: 'plain', name: 'plain', thinking: [] },
      { route: 'a', id: 'thinks', name: 'Thinks', thinking: ['off', 'low', 'max'] },
      { route: 'a', id: 'never', name: 'Never', thinking: [] },
    ])
    expect(stableJson({ b: 1, a: [{ d: 1, c: 2 }] })).toBe(stableJson({ a: [{ c: 2, d: 1 }], b: 1 }))
  })
})

describe('usage', () => {
  it('counts Beijing days, whatever the local clock says', () => {
    // 16:30 UTC on Nov 1 is already Nov 2 in Beijing.
    expect(beijingDates(3, new Date('2026-11-01T16:30:00Z'))).toEqual({ from: '2026-10-31', to: '2026-11-02', dates: ['2026-10-31', '2026-11-01', '2026-11-02'] })
    expect(beijingDates(1, new Date('2026-11-01T15:59:00Z')).to).toBe('2026-11-01')
  })

  it('fills days without use and adds amounts exactly', () => {
    const row = (date: string, model: string | null, amount: string, requests: number) => ({
      date, model, requests, inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWrite5mTokens: 1, cacheWrite1hTokens: 0, amountCharged: amount,
    })
    const usage = summarizeAnywhereUsage({ days: 7, dates: ['2026-10-31', '2026-11-01', '2026-11-02'], rows: [
      row('2026-11-01', 'deepseek-v4-pro', '0.100000', 1),
      row('2026-11-01', 'claude-sonnet-5-5', '0.200000', 1),
      // Tokens Anywhere bills in millionths of a dollar: a short reply costs less than a cent.
      row('2026-11-02', 'claude-sonnet-5-5', '1.000250', 2),
      row('2026-10-01', 'old-model', '9.000000', 9),
    ] })
    expect(usage).toMatchObject({ days: 7, from: '2026-10-31', to: '2026-11-02' })
    expect(usage.totals).toEqual({ requests: 4, inputTokens: 30, outputTokens: 15, cacheTokens: 9, amount: '1.300250' })
    expect(usage.daily.map(day => [day.date, day.amount, day.requests])).toEqual([['2026-10-31', '0.000000', 0], ['2026-11-01', '0.300000', 2], ['2026-11-02', '1.000250', 2]])
    // Each day's spend per model, for the stacked chart.
    expect(usage.daily.map(day => day.byModel)).toEqual([{}, { 'deepseek-v4-pro': '0.100000', 'claude-sonnet-5-5': '0.200000' }, { 'claude-sonnet-5-5': '1.000250' }])
    expect(usage.models.map(model => [model.model, model.amount])).toEqual([['claude-sonnet-5-5', '1.200250'], ['deepseek-v4-pro', '0.100000']])
  })

  it('sums up one model alone, and rows without a model under no name', () => {
    const row = (date: string, model: string | null, amount: string) => ({
      date, model, requests: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, amountCharged: amount,
    })
    const read = { days: 7 as const, dates: ['2026-11-01', '2026-11-02'], rows: [
      row('2026-11-01', 'deepseek-v4-pro', '0.100000'),
      row('2026-11-01', 'claude-sonnet-5-5', '0.200000'),
      row('2026-11-02', null, '0.400000'),
    ] }
    const one = summarizeAnywhereUsage(read, 'claude-sonnet-5-5')
    expect(one.totals).toMatchObject({ requests: 1, inputTokens: 10, amount: '0.200000' })
    expect(one.daily.map(day => [day.date, day.amount])).toEqual([['2026-11-01', '0.200000'], ['2026-11-02', '0.000000']])
    expect(one.models.map(model => model.model)).toEqual(['claude-sonnet-5-5'])
    expect(summarizeAnywhereUsage(read, '').totals.amount).toBe('0.400000')
    expect(summarizeAnywhereUsage(read, 'not-used').totals.requests).toBe(0)
    expect(summarizeAnywhereUsage(read).totals.amount).toBe('0.700000')
  })

  it('writes money as the Tokens Anywhere console does', () => {
    expect(formatAmount('12.345600', 'USD', 'en-US')).toBe('$12.3456')
    expect(formatAmount('19.500000', 'USD', 'zh-CN')).toBe('$19.50')
    expect(formatAmount('0.000250', 'USD', 'en-US')).toBe('$0.00025')
    expect(formatAmount('1234.000000', 'USD', 'en-US')).toBe('$1,234.00')
    expect(formatAmount('20.000000', 'CNY', 'zh-CN')).toBe('¥20.00')
    expect(formatAmount('12.345600', 'CNY', 'zh-CN')).toBe('¥12.35')
    expect(formatAmount('0.001200', 'CNY', 'zh-CN')).toBe('¥0.00')
    expect(formatYuanOf('10.000000', 7.1, 'zh-CN')).toBe('¥71')
    expect(formatYuanOf('1.000000', 7.12345, 'zh-CN')).toBe('¥7.12')
    expect(formatYuanOf('200.000000', 7.1, 'zh-CN')).toBe('¥1,420')
    // One currency at a time: yuan for a Chinese reader with local currency on and a rate, otherwise dollars.
    expect(formatMoney('10.000000', moneyFormat({ currency: 'USD', localCurrency: true, cnyRate: 7.1 }, 'zh'))).toBe('¥71')
    // English has no currency of its own; local currency turned off or a missing rate leaves dollars alone too.
    for (const dollars of [
      moneyFormat({ currency: 'USD', localCurrency: true, cnyRate: 7.1 }, 'en'),
      moneyFormat({ currency: 'USD', localCurrency: false, cnyRate: 7.1 }, 'zh'),
      moneyFormat({ currency: 'USD', localCurrency: true }, 'zh'),
      moneyFormat(undefined, 'zh'),
    ]) {
      expect(formatMoney('10.000000', dollars)).toBe('$10.00')
    }
    // The China site keeps yuan: its amounts are written as they are, for every reader, with no rate.
    expect(formatMoney('20.500000', moneyFormat({ currency: 'CNY', localCurrency: false }, 'zh'))).toBe('¥20.50')
    expect(formatMoney('20.500000', moneyFormat({ currency: 'CNY', localCurrency: false }, 'en'))).toBe('¥20.50')
  })

  it('formats counts and limits for reading', () => {
    expect(formatCount(1284, 'zh')).toBe('1,284')
    expect(formatCount(12900, 'en')).toBe('12.9K')
    expect(formatTokenLimit(1_000_000)).toBe('1M')
    expect(formatTokenLimit(64000)).toBe('64K')
  })

  it('picks clean axis ticks at any scale', () => {
    expect(usageTicks(0)).toEqual([0])
    expect(usageTicks(10)).toEqual([0, 5, 10])
    // The axis never steps below a cent or a fen.
    expect(usageTicks(0.0053)).toEqual([0, 0.01])
    expect(usageTicks(0.2874)).toEqual([0, 0.1, 0.2, 0.3])
    expect(usageTicks(137)).toEqual([0, 50, 100, 150])
  })
})

it('sends tokens and the key only to HTTPS or to Tokens Anywhere on this computer', () => {
  expect(tokensAnywhereOrigin(undefined)).toBe(TOKENS_ANYWHERE_ORIGIN)
  expect(tokensAnywhereOrigin('  ')).toBe(TOKENS_ANYWHERE_ORIGIN)
  expect(tokensAnywhereOverride(undefined)).toBeUndefined()
  expect(tokensAnywhereOverride('  ')).toBeUndefined()
  expect(tokensAnywhereOrigin('http://localhost:5173')).toBe('http://localhost:5173')
  expect(tokensAnywhereOverride('http://localhost:5173')).toBe('http://localhost:5173')
  expect(tokensAnywhereOrigin('http://127.0.0.1:5173/console/')).toBe('http://127.0.0.1:5173')
  expect(tokensAnywhereOrigin('https://staging.tokens.example/')).toBe('https://staging.tokens.example')
  for (const refused of ['http://tokens.example', 'http://192.168.1.2:5173', 'ftp://localhost', 'https://user:pass@tokens.example', 'not a url']) {
    expect(tokensAnywhereOrigin(refused)).toBe(TOKENS_ANYWHERE_ORIGIN)
    expect(tokensAnywhereOverride(refused)).toBeUndefined()
  }
})

describe('loopback callback', () => {
  it('takes one callback for its own state on 127.0.0.1, answers once the code is redeemed, then stops listening', async () => {
    const results: CallbackResult[] = []
    let settle: () => void = () => {}
    const callback = new LoopbackCallback('https://tokens.example/oauth/done/', (result) => {
      results.push(result)
      return new Promise((resolve) => { settle = resolve })
    })
    await callback.listen()
    const port = new URL(callback.redirectUri).port
    const target = `${callback.redirectUri}?code=abc&state=${callback.state}&iss=https%3A%2F%2Ftokens.example`
    expect((await get(target, `localhost:${port}`)).status).toBe(403)
    expect((await get(`${callback.redirectUri}?code=abc&state=wrong`)).status).toBe(400)
    expect((await get(`http://127.0.0.1:${port}/other?code=abc&state=${callback.state}`)).status).toBe(404)
    expect(results).toEqual([])
    const answered = vi.fn()
    const first = get(target).then((reply) => { answered(); return reply })
    await vi.waitFor(() => { expect(results).toEqual([{ code: 'abc', iss: 'https://tokens.example' }]) })
    expect(answered).not.toHaveBeenCalled()
    settle()
    const reply = await first
    expect(reply.status).toBe(302)
    expect(reply.location).toBe('https://tokens.example/oauth/done/')
    expect(reply.body).toBe('')
    await expect(get(target)).rejects.toThrow()
    expect(results).toHaveLength(1)
    callback.close()
  })

  it('reports a refused authorization', async () => {
    const results: CallbackResult[] = []
    const callback = new LoopbackCallback('https://tokens.example/oauth/done/', async (result) => { results.push(result) })
    await callback.listen()
    const reply = await get(`${callback.redirectUri}?error=access_denied&state=${callback.state}`)
    expect(reply.status).toBe(302)
    expect(results).toEqual([{ error: 'access_denied', iss: null }])
    callback.close()
  })

  it('makes a verifier and challenge RFC 7636 accepts', () => {
    const callback = new LoopbackCallback('https://tokens.example/oauth/done/', async () => {})
    expect(callback.verifier).toMatch(/^[\w-]{43,128}$/)
    expect(callback.challenge).toBe(createHash('sha256').update(callback.verifier).digest('base64url'))
    expect(callback.state.length).toBeGreaterThanOrEqual(32)
  })
})

describe('Desktop sign-in window and keychain', () => {
  function desktop() {
    const closed = new Set<() => void>()
    const links = new Set<() => void>()
    return {
      closed, links,
      openLogin: vi.fn(), closeLogin: vi.fn(),
      seal: vi.fn(async (value: string): Promise<string | undefined> => `sealed:${value}`),
      open: vi.fn(async (value: string): Promise<string | undefined> => value.replace(/^sealed:/, '')),
      onLoginClosed: (listener: () => void) => { closed.add(listener); return () => { closed.delete(listener) } },
      onLinkOpened: (listener: () => void) => { links.add(listener); return () => { links.delete(listener) } },
    }
  }

  it('uses DSH Next\'s window and keychain while they are there, and seals nothing without them', async () => {
    const closed = vi.fn()
    const requested = vi.fn()
    const shell = new AnywhereShell(closed, requested)
    expect(shell.opensLoginInWindow).toBe(false)
    await expect(shell.seal('ta_rt_secret')).resolves.toBeUndefined()
    expect(shell.openLogin('https://tokens.example/', 'http://127.0.0.1:43123/oauth/callback')).toBe(false)
    const service = desktop()
    const release = shell.attach(service)
    expect(shell.opensLoginInWindow).toBe(true)
    await expect(shell.seal('ta_rt_secret')).resolves.toBe('sealed:ta_rt_secret')
    expect(shell.openLogin('https://tokens.example/oauth/authorize/', 'http://127.0.0.1:43123/oauth/callback')).toBe(true)
    shell.closeLogin(true)
    expect(service.openLogin).toHaveBeenCalledExactlyOnceWith('https://tokens.example/oauth/authorize/', 'http://127.0.0.1:43123/oauth/callback')
    expect(service.closeLogin).toHaveBeenCalledExactlyOnceWith(true)
    for (const listener of service.closed) listener()
    for (const listener of service.links) listener()
    expect(closed).toHaveBeenCalledOnce()
    expect(requested).toHaveBeenCalledOnce()
    release()
    expect(shell.opensLoginInWindow).toBe(false)
    expect(service.closed.size + service.links.size).toBe(0)
    await expect(shell.seal('later')).resolves.toBeUndefined()
    expect(shell.openLogin('https://tokens.example/after/', 'http://127.0.0.1:43123/oauth/callback')).toBe(false)
    // A Desktop shell that opens sign-in in the system browser handles openLogin without a built-in window.
    const browserService = { ...desktop(), opensLoginInBrowser: true as const }
    const releaseBrowser = shell.attach(browserService)
    expect(shell.opensLoginInWindow).toBe(false)
    expect(shell.openLogin('https://tokens.example/oauth/authorize/', 'http://127.0.0.1:43123/oauth/callback')).toBe(true)
    expect(browserService.openLogin).toHaveBeenCalledOnce()
    releaseBrowser()
    shell.dispose()
  })

  it('gives a Desktop that loads after the plugin a moment to open the stored token', async () => {
    vi.useFakeTimers()
    try {
      const shell = new AnywhereShell(() => {}, () => {})
      const opening = shell.open('sealed:ta_rt_1')
      shell.attach(desktop())
      await expect(opening).resolves.toBe('ta_rt_1')
      const alone = new AnywhereShell(() => {}, () => {})
      const waiting = alone.open('sealed:ta_rt_2')
      await vi.advanceTimersByTimeAsync(5_000)
      await expect(waiting).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
})

/** In-memory stand-ins for the Host services the account writes. */
function services(schema?: unknown) {
  const refs = new Map<string, string>()
  const records = new Map<string, { kind: 'grant'; payload: unknown }>()
  let providers: Record<string, unknown> = {}
  /** The routes' revision: a write naming another is refused, as the settings service refuses it. */
  let revision = 0
  /** One-shot: an edit landing after the next write was decided and before it is checked. */
  let meanwhile: (() => void) | undefined
  /** Apply settings edits, as Settings → Models or the account writes them. */
  const edit = (ops: { op: 'set' | 'unset'; path: string[]; value?: unknown }[]) => {
    const next = structuredClone(providers)
    for (const op of ops) {
      const parents = op.path.slice(1, -1)
      const parent = parents.reduce<Record<string, unknown>>((node, key) => node[key] as Record<string, unknown>, next)
      if (op.op === 'set') parent[op.path.at(-1)!] = op.value
      else delete parent[op.path.at(-1)!]
    }
    providers = next
    revision++
  }
  const credentials = {
    resolve: async (ref: string) => refs.has(ref) ? { value: refs.get(ref)!, source: 'file' } : undefined,
    set: vi.fn(async (ref: string, value: string) => { refs.set(ref, value) }),
    unset: vi.fn(async (ref: string) => { refs.delete(ref) }),
    readRecord: async (key: string) => records.get(key) as never,
    modifyRecord: vi.fn(async (key: string, mutate: (current: unknown) => Promise<{ kind: 'grant'; payload: unknown } | undefined>) => {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key) as never
    }),
    deleteRecord: vi.fn(async (key: string) => { records.delete(key) }),
  }
  const settings = {
    describe: () => [{ ns: 'llm-pi-ai', value: { providers }, user: { providers }, revision, ...(schema === undefined ? {} : { schema }) }],
    mutate: vi.fn(async (_ns: string, ops: { op: 'set' | 'unset'; path: string[]; value?: unknown }[], expectedRevision?: number) => {
      const landing = meanwhile
      meanwhile = undefined
      landing?.()
      if (expectedRevision !== undefined && expectedRevision !== revision) throw Object.assign(new Error('settings changed'), { code: 'SETTINGS_CONFLICT' })
      edit(ops)
    }),
  }
  const shell = {
    openLogin: vi.fn(() => true), closeLogin: vi.fn(),
    opensLoginInWindow: true,
    seal: vi.fn(async (value: string): Promise<string | undefined> => `sealed:${value}`),
    open: vi.fn(async (value: string): Promise<string | undefined> => value.replace(/^sealed:/, '')),
    dispose: vi.fn(),
  }
  return {
    credentials, settings, shell, refs, records, edit,
    set meanwhile(run: (() => void) | undefined) { meanwhile = run },
    get providers() { return providers },
    get record() { return records.get(credentialKey('tokens-anywhere', 'account') as string)?.payload as Record<string, unknown> | undefined },
  }
}

const ORIGIN = 'http://tokens.test'
const KEY = 'sk-secret-value-1'

/** A Tokens Anywhere that checks what DSH sends the way the server does. */
function fakeTokens(expectedOrigin = ORIGIN) {
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
  const server = {
    challenge: '', redirectUri: '', refreshed: 0, refreshError: undefined as string | undefined,
    access: new Set<string>(), refresh: new Set<string>(), revoked: [] as string[], keySecret: KEY,
    models: { chat: ['deepseek-v4-pro', 'gpt-6-sol'], anthropic: ['claude-sonnet-5-5', 'deepseek-v4-pro'] } as { chat: string[]; anthropic: string[]; gemini?: string[] },
    /** The endpoints the list names per model, where they are not the formats `models` lists it in. */
    endpoints: {} as Record<string, string[]>,
    /** The provider the list names per model, where the price list has none. */
    owners: {} as Record<string, string>,
    /** Answer as releases before November 2026: `?protocol=any` is the OpenAI form, without endpoints. */
    legacyList: false,
    /** What `GET /api/v1/status` says of the site. */
    status: { currency: 'USD', providers: ['anthropic', 'openai', 'gemini', 'deepseek'] } as Record<string, unknown>,
    /** What `GET /api/v1/providers` says of the site's providers; undefined answers 404, as releases before providers-as-data. */
    providers: undefined as { id: string; name: string }[] | undefined,
    /** The account's display preferences; undefined answers 404, as a Tokens Anywhere without them would. */
    preferences: { localCurrency: true } as Record<string, unknown> | undefined,
    /** Available balance answered by `GET /api/v1/balance`. */
    balance: '19.500000',
    /** Optional HTTP status returned by `/v1/models` to simulate transient failures. */
    modelsStatus: 200,
    usageQueries: [] as URLSearchParams[], calls: [] as string[],
  }
  let counter = 0
  const pair = () => {
    counter++
    server.access.add(`ta_at_${counter}`)
    server.refresh.add(`ta_rt_${counter}`)
    return json({ access_token: `ta_at_${counter}`, refresh_token: `ta_rt_${counter}`, token_type: 'Bearer', expires_in: 3600, scope: 'user' })
  }
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const path = url.pathname
    server.calls.push(`${init?.method ?? 'GET'} ${path}`)
    expect(url.origin).toBe(expectedOrigin)
    const headers = new Headers(init?.headers)
    if (path === '/api/v1/oauth/token') {
      expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded')
      const form = new URLSearchParams(String(init?.body))
      expect(form.get('client_id')).toBe('dsh')
      if (form.get('grant_type') === 'authorization_code') {
        const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
        if (form.get('code') !== 'the-code' || challenge !== server.challenge || form.get('redirect_uri') !== server.redirectUri) {
          return json({ error: 'invalid_grant', error_description: 'bad code' }, 400)
        }
        return pair()
      }
      if (server.refreshError !== undefined) return json({ error: server.refreshError }, 400)
      if (!server.refresh.delete(form.get('refresh_token') ?? '')) return json({ error: 'invalid_grant' }, 400)
      server.refreshed++
      return pair()
    }
    if (path === '/api/v1/oauth/revoke') {
      server.revoked.push(new URLSearchParams(String(init?.body)).get('token') ?? '')
      return new Response(null, { status: 200 })
    }
    if (path === '/v1/models') {
      if (server.modelsStatus !== 200) return json({ error: { code: 'server_error' } }, server.modelsStatus)
      expect(headers.get('authorization')?.replace(/^Bearer /, '') ?? headers.get('x-api-key') ?? headers.get('x-goog-api-key')).toBe(server.keySecret)
      // Every model the key can call, with its provider and the endpoints that reach it, as Tokens Anywhere lists them.
      if (url.searchParams.get('protocol') === 'any' && !server.legacyList) {
        const ids = [...new Set([...server.models.chat, ...server.models.anthropic, ...server.models.gemini ?? []])]
        return json({ object: 'list', data: ids.map((id) => {
          const owner = server.owners[id] ?? priced.find(item => item.model === id)?.provider
          const endpoints = server.endpoints[id] ?? [
            ...server.models.chat.includes(id) ? ['chat_completions'] : [],
            ...server.models.anthropic.includes(id) ? ['messages'] : [],
            ...server.models.gemini?.includes(id) === true ? ['generate_content'] : [],
          ]
          return { id, object: 'model', ...(owner === undefined ? {} : { owned_by: owner }), endpoints: endpoints.map(type => ({ type })) }
        }) })
      }
      const listed = headers.has('x-goog-api-key') ? server.models.gemini ?? [] : headers.has('x-api-key') ? server.models.anthropic : server.models.chat
      return json({ data: listed.map(id => ({ id })) })
    }
    if (path === '/api/v1/pricing') return json({ groups: [{ name: 'default', models: priced }], profiles })
    if (path === '/api/v1/status') return json(server.status)
    if (path === '/api/v1/providers') return server.providers === undefined ? json({ error: { code: 'not_found' } }, 404) : json({ items: server.providers })
    if (path === '/api/v1/exchange-rates') return json({ date: '2026-11-06', rates: { CNY: 7.1, JPY: 152 } })
    const bearer = headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
    if (!server.access.has(bearer)) return json({ error: { code: 'unauthenticated' } }, 401)
    if (path === '/api/v1/me') return json({ id: '7', displayName: 'Ada', email: 'ada@example.com', loginName: '' })
    if (path === '/api/v1/balance') return json({ balance: '20.000000', held: '0.500000', available: server.balance, bonus: '0.000000', topupPayRate: 10000 })
    if (path === '/api/v1/me/preferences') return server.preferences === undefined ? json({ error: { code: 'not_found' } }, 404) : json(server.preferences)
    if (path === '/api/v1/keys/42/rotate') {
      server.keySecret = `sk-rotated-${String(++counter)}`
      return json({ key: { id: '42', prefix: server.keySecret.slice(0, 11) }, secret: server.keySecret })
    }
    if (path === '/api/v1/keys/managed') {
      expect(JSON.parse(String(init?.body))).toEqual({ app: 'dsh-next' })
      return json({ key: { id: '42', prefix: `${server.keySecret.slice(0, 11)}` }, secret: server.keySecret })
    }
    if (path === '/api/v1/usage/daily') {
      server.usageQueries.push(url.searchParams)
      return json({ items: [{ date: url.searchParams.get('to'), model: 'deepseek-v4-pro', requests: 3, inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, amountCharged: '0.000250' }] })
    }
    throw new Error(`unexpected ${path}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return server
}

function newAccount(fake: ReturnType<typeof services>, local?: LocalFiles, currency?: CurrencyChoice) {
  return new AnywhereAccount(fake.credentials as never, fake.settings as never, fake.shell as never, ORIGIN, local, currency)
}

/** The page's own choice of local currency, saved as the configuration editor would. */
function currencyChoice() {
  const state: { localCurrency?: boolean } = {}
  const currency: CurrencyChoice = { localCurrency: () => state.localCurrency, save: async (localCurrency) => { state.localCurrency = localCurrency } }
  return { state, currency }
}

/** The plugin's switches for DSH's local files, saved as the configuration editor would. */
function localFiles(initial: Partial<{ storeKey: boolean; writeModels: boolean; geminiNative: boolean }> = {}) {
  const state = { storeKey: true, writeModels: true, geminiNative: false, ...initial }
  const files: LocalFiles = {
    storeKey: () => state.storeKey, writeModels: () => state.writeModels, geminiNative: () => state.geminiNative, writable: true,
    save: async (change) => { Object.assign(state, change) },
  }
  return { state, files }
}

/** Run the browser part of a sign-in: the authorize URL opens, and Tokens Anywhere redirects back with a code. */
async function signIn(account: AnywhereAccount, server: ReturnType<typeof fakeTokens>, query = 'code=the-code&iss=http%3A%2F%2Ftokens.test') {
  const { authorizeUrl } = await account.begin()
  const page = new URL(authorizeUrl)
  server.challenge = page.searchParams.get('code_challenge') ?? ''
  server.redirectUri = page.searchParams.get('redirect_uri') ?? ''
  const reply = await get(`${server.redirectUri}?${query}&state=${page.searchParams.get('state')}`)
  return { page, reply }
}

describe('Anywhere account', () => {
  it('signs in per spec, keeps the refresh token sealed, sets the models up thinking, and undoes it all on sign-out', async () => {
    const server = fakeTokens()
    const fake = services()
    const account = newAccount(fake)
    try {
      const { page, reply } = await signIn(account, server)
      // The authorize request is the registered public client's, with PKCE and no secret.
      expect(`${page.origin}${page.pathname}`).toBe(`${ORIGIN}/oauth/authorize/`)
      expect(Object.fromEntries(page.searchParams)).toMatchObject({ response_type: 'code', client_id: 'dsh', code_challenge_method: 'S256', scope: 'user' })
      expect(server.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/)
      expect(fake.shell.openLogin).toHaveBeenCalledWith(page.href, server.redirectUri)
      // The browser is sent on to the done page, once everything is set up.
      expect(reply).toMatchObject({ status: 302, location: `${ORIGIN}/oauth/done/` })
      expect((await account.snapshot()).attempt?.phase).toBe('succeeded')
      expect(fake.shell.closeLogin).toHaveBeenCalledWith(true)

      expect(fake.refs.get(ANYWHERE_API_KEY_REF)).toBe(KEY)
      expect(Object.keys(fake.providers).sort()).toEqual(['tokens-anywhere-claude', 'tokens-anywhere-deepseek', 'tokens-anywhere-gpt'])
      // Thinking is on by default: each route names a level.
      expect(fake.providers['tokens-anywhere-deepseek']).toMatchObject({ reasoning: 'high', api: 'openai-completions', baseURL: `${ORIGIN}/v1` })

      // Only the sealed form of the refresh token is stored, and the page never gets a secret.
      expect(fake.shell.seal).toHaveBeenCalledWith('ta_rt_1')
      expect(fake.record).toMatchObject({ version: 3, origin: ORIGIN, sealedRefreshToken: 'sealed:ta_rt_1', key: { id: '42' } })
      expect(JSON.stringify(fake.record)).not.toMatch(new RegExp(`"ta_rt_1"|ta_at_|${KEY}`))
      await vi.waitFor(async () => { expect((await account.snapshot()).balance?.available).toBe('19.500000') })
      // With the balance comes how the account shows money: the site's currency, the account's preference and the day's yuan rate.
      await vi.waitFor(async () => { expect((await account.snapshot()).money).toEqual({ currency: 'USD', localCurrency: true, cnyRate: 7.1 }) })
      const snapshot = await account.snapshot()
      expect(snapshot.site).toEqual({ currency: 'USD', providers: ['anthropic', 'openai', 'gemini', 'deepseek'] })
      expect(fake.record).toMatchObject({ currency: 'USD' })
      expect(snapshot.account).toMatchObject({ displayName: 'Ada', email: 'ada@example.com', keyPrefix: KEY.slice(0, 11) })
      expect(snapshot.models?.map(model => model.id)).toContain('claude-sonnet-5-5')
      expect(JSON.stringify(snapshot)).not.toMatch(new RegExp(`ta_at_|ta_rt_|${KEY}`))

      await account.signOut()
      expect(server.revoked).toEqual(['ta_rt_1'])
      expect(fake.refs.has(ANYWHERE_API_KEY_REF)).toBe(false)
      expect(fake.providers).toEqual({})
      expect(fake.record).toBeUndefined()
      expect((await account.snapshot()).account).toBeUndefined()
    } finally {
      account.dispose()
    }
  })

  it('refuses a response from another Tokens Anywhere without redeeming anything', async () => {
    const server = fakeTokens()
    const fake = services()
    const account = newAccount(fake)
    try {
      await signIn(account, server, 'code=the-code&iss=https%3A%2F%2Fevil.example')
      expect((await account.snapshot()).attempt).toMatchObject({ phase: 'failed', error: { code: 'rejected' } })
      // Only the site's public status, price list and providers are read, for the page.
      expect(server.calls.filter(call => !['GET /api/v1/status', 'GET /api/v1/pricing', 'GET /api/v1/providers'].includes(call))).toEqual([])
      expect(fake.credentials.set).not.toHaveBeenCalled()
    } finally {
      account.dispose()
    }
  })

  it('says so when the user cancels at Tokens Anywhere, and keeps nothing', async () => {
    const server = fakeTokens()
    const fake = services()
    const account = newAccount(fake)
    try {
      await signIn(account, server, 'error=access_denied')
      expect((await account.snapshot()).attempt).toMatchObject({ phase: 'cancelled', error: { code: 'denied' } })
      expect(fake.shell.closeLogin).toHaveBeenCalledWith(false)
      expect(server.calls.filter(call => !['GET /api/v1/status', 'GET /api/v1/pricing', 'GET /api/v1/providers'].includes(call))).toEqual([])
    } finally {
      account.dispose()
    }
  })

  it('cancels a waiting sign-in when its window closes, and shows the window again when asked', async () => {
    fakeTokens()
    const fake = services()
    const account = newAccount(fake)
    try {
      const first = await account.begin()
      const again = await account.begin()
      expect(again.id).toBe(first.id)
      expect(fake.shell.openLogin).toHaveBeenCalledTimes(2)
      account.windowClosed()
      expect((await account.snapshot()).attempt?.phase).toBe('cancelled')
      const next = await account.begin()
      expect(next.id).not.toBe(first.id)
    } finally {
      account.dispose()
    }
  })

  it('starts a sign-in from the link only when there is no working account', async () => {
    const server = fakeTokens()
    const fake = services()
    const account = newAccount(fake)
    try {
      account.linkOpened()
      await vi.waitFor(() => { expect(fake.shell.openLogin).toHaveBeenCalledOnce() })
      await signIn(account, server)
      expect((await account.snapshot()).account).toBeDefined()
      fake.shell.openLogin.mockClear()
      account.linkOpened()
      await account.snapshot()
      await new Promise((resolve) => { setTimeout(resolve, 10) })
      expect(fake.shell.openLogin).not.toHaveBeenCalled()
    } finally {
      account.dispose()
    }
  })

  it('reports a refused code and revokes a grant it could not finish setting up', async () => {
    const server = fakeTokens()
    const fake = services()
    const account = newAccount(fake)
    try {
      await signIn(account, server, 'code=wrong-code')
      expect((await account.snapshot()).attempt).toMatchObject({ phase: 'failed', error: { code: 'session-ended', detail: 'bad code' } })
      expect(fake.credentials.set).not.toHaveBeenCalled()
      expect(fake.settings.mutate).not.toHaveBeenCalled()

      // No model to offer: the grant goes, with nothing left behind.
      server.models = { chat: [], anthropic: [] }
      await signIn(account, server)
      expect((await account.snapshot()).attempt).toMatchObject({ phase: 'failed', error: { code: 'no-models' } })
      await vi.waitFor(() => { expect(server.revoked).toEqual(['ta_rt_1']) })
      expect(fake.credentials.set).not.toHaveBeenCalled()
      expect(fake.record).toBeUndefined()
      expect(fake.providers).toEqual({})
    } finally {
      account.dispose()
    }
  })

  it('rotates the refresh token as one at a time, resealing it each time', async () => {
    const server = fakeTokens()
    const fake = services()
    const account = newAccount(fake)
    try {
      await signIn(account, server)
      await vi.waitFor(() => { expect(server.calls).toContain('GET /api/v1/balance') })
      // Tokens Anywhere refuses the access token: concurrent calls share one refresh.
      server.access.clear()
      const results = await Promise.all([
        account.usage(new URLSearchParams({ days: '7' })),
        account.usage(new URLSearchParams({ days: '30' })),
      ])
      expect(server.refreshed).toBe(1)
      expect(fake.record).toMatchObject({ sealedRefreshToken: 'sealed:ta_rt_2' })
      expect(results[0].days).toBe(7)
      expect(results[0].dates).toHaveLength(7)
      expect(summarizeAnywhereUsage(results[0]).totals).toMatchObject({ requests: 3, amount: '0.000250' })
      expect(results[1].days).toBe(30)
      expect(server.usageQueries[0]?.has('keyId')).toBe(false)
      expect(server.usageQueries[0]?.get('groupBy')).toBe('model')
    } finally {
      account.dispose()
    }
  })

  it('signs itself out when the grant has ended, and tells the user why', async () => {
    const server = fakeTokens()
    const fake = services()
    const account = newAccount(fake)
    try {
      await signIn(account, server)
      await vi.waitFor(() => { expect(server.calls).toContain('GET /api/v1/balance') })
      server.access.clear()
      server.refreshError = 'invalid_grant'
      await expect(account.usage(new URLSearchParams())).rejects.toMatchObject({ code: 'session-ended' })
      await vi.waitFor(() => { expect(fake.record).toBeUndefined() })
      expect(fake.refs.has(ANYWHERE_API_KEY_REF)).toBe(false)
      expect(fake.providers).toEqual({})
      const snapshot = await account.snapshot()
      expect(snapshot.account).toBeUndefined()
      expect(snapshot.notice).toEqual({ code: 'session-ended' })
    } finally {
      account.dispose()
    }
  })

  it('stays signed in through a network failure', async () => {
    const server = fakeTokens()
    const fake = services()
    const account = newAccount(fake)
    try {
      await signIn(account, server)
      await vi.waitFor(() => { expect(server.calls).toContain('GET /api/v1/balance') })
      server.access.clear()
      vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
      await expect(account.usage(new URLSearchParams())).rejects.toMatchObject({ code: 'network' })
      expect(fake.record).toBeDefined()
      expect(fake.refs.get(ANYWHERE_API_KEY_REF)).toBe(KEY)
      expect(fake.providers).not.toEqual({})
    } finally {
      account.dispose()
    }
  })

  it('picks a stored account up on start, following a key rotated elsewhere', async () => {
    const server = fakeTokens()
    const fake = services()
    const first = newAccount(fake)
    await signIn(first, server)
    await vi.waitFor(() => { expect(server.calls).toContain('GET /api/v1/balance') })
    first.dispose()
    fake.settings.mutate.mockClear()

    server.keySecret = 'sk-secret-rotated'
    server.models = { chat: ['deepseek-v4-pro'], anthropic: [] }
    const second = newAccount(fake)
    try {
      await second.start()
      expect(fake.shell.open).toHaveBeenCalledWith('sealed:ta_rt_1')
      await vi.waitFor(() => { expect(fake.refs.get(ANYWHERE_API_KEY_REF)).toBe('sk-secret-rotated') })
    } finally {
      second.dispose()
    }
  })

  it('has the balance ready after start, before any page asks for it', async () => {
    const server = fakeTokens()
    const fake = services()
    const first = newAccount(fake)
    await signIn(first, server)
    await vi.waitFor(() => { expect(server.calls).toContain('GET /api/v1/balance') })
    first.dispose()

    server.calls.length = 0
    const second = newAccount(fake)
    try {
      await second.start()
      await vi.waitFor(() => { expect(server.calls).toContain('GET /api/v1/balance') })
      await vi.waitFor(async () => { expect((await second.snapshot()).balance?.available).toBe('19.500000') })
      // The key check and the balance share one refresh.
      expect(server.refreshed).toBe(1)
    } finally {
      second.dispose()
    }
  })

  it('waits for the stored refresh token before deciding the session has ended', async () => {
    const server = fakeTokens()
    const fake = services()
    const first = newAccount(fake)
    await signIn(first, server)
    await vi.waitFor(() => { expect(server.calls).toContain('GET /api/v1/balance') })
    first.dispose()

    // The OS credential store may be waiting for the user while the page already asks.
    let open = (): void => {}
    fake.shell.open.mockImplementationOnce((value: string) => new Promise<string | undefined>((resolve) => {
      open = () => { resolve(value.replace(/^sealed:/, '')) }
    }))
    const second = newAccount(fake)
    try {
      const started = second.start()
      await vi.waitFor(() => { expect(fake.shell.open).toHaveBeenCalledTimes(1) })
      expect((await second.snapshot()).account?.sessionEnded).toBeUndefined()
      open()
      await started
      await vi.waitFor(async () => { expect((await second.snapshot()).balance?.available).toBe('19.500000') })
      expect((await second.snapshot()).account?.sessionEnded).toBeUndefined()
      expect(server.refreshed).toBe(1)
    } finally {
      second.dispose()
    }
  })

  it('keeps the models working without a usable refresh token, and asks for a new sign-in', async () => {
    const server = fakeTokens()
    const fake = services()
    const first = newAccount(fake)
    await signIn(first, server)
    await vi.waitFor(() => { expect(server.calls).toContain('GET /api/v1/balance') })
    first.dispose()

    fake.shell.open.mockResolvedValue(undefined)
    const second = newAccount(fake)
    try {
      await second.start()
      const snapshot = await second.snapshot()
      expect(snapshot.account?.sessionEnded).toBe(true)
      expect(fake.refs.get(ANYWHERE_API_KEY_REF)).toBe(KEY)
      expect(fake.providers).not.toEqual({})
      await expect(second.usage(new URLSearchParams())).rejects.toMatchObject({ code: 'session-ended' })
    } finally {
      second.dispose()
    }
  })

  it('persists the refresh token in the DSH credentials document across restarts when no OS sealer is available', async () => {
    const server = fakeTokens()
    const fake = services()
    fake.shell.seal.mockResolvedValue(undefined)
    const first = newAccount(fake)
    try {
      await signIn(first, server)
      expect(fake.record).not.toHaveProperty('sealedRefreshToken')
      expect(fake.record).toMatchObject({ refreshToken: 'ta_rt_1' })
      const snapshot = await first.snapshot()
      expect(snapshot.account?.memoryOnly).toBeUndefined()
      await vi.waitFor(() => { expect(server.calls).toContain('GET /api/v1/balance') })
      server.access.clear()
      await first.usage(new URLSearchParams())
      expect(server.refreshed).toBe(1)
      expect(fake.record).toMatchObject({ refreshToken: 'ta_rt_2' })
    } finally {
      first.dispose()
    }

    // Restarting without an OS sealer restores the session from the credentials document without asking to sign in again.
    const second = newAccount(fake)
    try {
      await second.start()
      const snapshot = await second.snapshot()
      expect(snapshot.account?.sessionEnded).toBeUndefined()
      await second.usage(new URLSearchParams())
      expect(server.refreshed).toBe(2)
      expect(fake.record).toMatchObject({ refreshToken: 'ta_rt_3' })
    } finally {
      second.dispose()
    }
  })

  it('writes a Gemini route for what the key lists, in the format the switch picks, and removes it on sign-out', async () => {
    const server = fakeTokens()
    const fake = services()
    const { state, files } = localFiles()
    const account = newAccount(fake, files)
    try {
      server.models = { chat: ['deepseek-v4-pro', 'gemini-3.5-flash'], anthropic: ['claude-sonnet-5-5'], gemini: ['gemini-3.5-flash'] }
      await signIn(account, server)
      expect(fake.providers['tokens-anywhere-gemini']).toMatchObject({ api: 'openai-completions', baseURL: `${ORIGIN}/v1`, apiKeyEnv: ANYWHERE_API_KEY_REF, reasoning: 'high' })
      const snapshot = await account.snapshot()
      expect(snapshot.local.geminiNative).toBe(false)
      expect(snapshot.geminiSwitchable).toBe(true)
      expect(snapshot.models?.find(model => model.id === 'gemini-3.5-flash')).toMatchObject({ route: 'tokens-anywhere-gemini', enabled: true })
      expect(snapshot.offered).toContainEqual({ route: 'tokens-anywhere-gemini', id: 'gemini-3.5-flash', name: 'gemini-3.5-flash', thinking: ['minimal', 'low', 'medium', 'high'] })

      await account.setLocal({ geminiNative: true })
      expect(state).toEqual({ storeKey: true, writeModels: true, geminiNative: true })
      expect(fake.providers['tokens-anywhere-gemini']).toMatchObject({ api: 'google-generative-ai', baseURL: `${ORIGIN}/v1beta`, apiKeyEnv: ANYWHERE_API_KEY_REF, reasoning: 'high' })
      expect((fake.providers['tokens-anywhere-gemini'] as PiAiRoute).models.map(model => model.compat)).toEqual([undefined])
      expect((await account.snapshot()).local.geminiNative).toBe(true)
      await account.signOut()
      expect(fake.providers).toEqual({})
    } finally {
      account.dispose()
    }
  })

  it('enables Gemini native xhigh only when the live llm-pi-ai schema indicates pi-ai >= 1.7', async () => {
    const server = fakeTokens()
    server.models = { chat: ['gemini-4-hydrogen'], anthropic: [], gemini: ['gemini-4-hydrogen'] }

    const alpha4Schema = {
      uid: 1,
      refs: { 133: { type: 'object', dict: { supportsDeveloperRole: { type: 'boolean' }, supportsMessageThreads: { type: 'boolean' } } } },
    }
    const alpha4 = services(alpha4Schema)
    const account4 = newAccount(alpha4, localFiles({ geminiNative: true }).files)
    try {
      await signIn(account4, server)
      expect((alpha4.providers['tokens-anywhere-gemini'] as PiAiRoute).models[0]?.reasoningEfforts)
        .toEqual({ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' })
    } finally {
      account4.dispose()
    }

    const alpha3Schema = {
      uid: 1,
      refs: { 109: { type: 'object', dict: { supportsDeveloperRole: { type: 'boolean' }, supportsStrictTools: { type: 'boolean' } } } },
    }
    const alpha3 = services(alpha3Schema)
    const account3 = newAccount(alpha3, localFiles({ geminiNative: true }).files)
    try {
      await signIn(account3, server)
      expect((alpha3.providers['tokens-anywhere-gemini'] as PiAiRoute).models[0]?.reasoningEfforts)
        .toEqual({ low: 'low', medium: 'medium', high: 'high' })
    } finally {
      account3.dispose()
    }
  })

  it('writes neither settings nor credentials when a sync finds the same list', async () => {
    const server = fakeTokens()
    const fake = services()
    const account = newAccount(fake)
    try {
      await signIn(account, server)
      fake.settings.mutate.mockClear()
      fake.credentials.modifyRecord.mockClear()
      await account.sync()
      expect(fake.settings.mutate).not.toHaveBeenCalled()
      expect(fake.credentials.modifyRecord).not.toHaveBeenCalled()

      // A model Tokens Anywhere adds is written, once.
      server.models = { ...server.models, chat: [...server.models.chat, 'mystery-model'] }
      await account.sync()
      expect(fake.settings.mutate).toHaveBeenCalledTimes(1)
      expect(fake.credentials.modifyRecord).toHaveBeenCalledTimes(1)
    } finally {
      account.dispose()
    }
  })

  it('gives a vendor Tokens Anywhere starts serving a route of its own, and leaves models that hold no conversation out', async () => {
    const server = fakeTokens()
    server.models = { ...server.models, chat: [...server.models.chat, 'qwen-max', 'text-embedding-4'] }
    server.owners = { 'qwen-max': 'qwen', 'text-embedding-4': 'openai' }
    server.endpoints = { 'text-embedding-4': ['embeddings'] }
    const fake = services()
    const account = newAccount(fake)
    try {
      await signIn(account, server)
      expect(Object.keys(fake.providers).sort()).toEqual(['tokens-anywhere-claude', 'tokens-anywhere-deepseek', 'tokens-anywhere-gpt', 'tokens-anywhere-qwen'])
      expect(fake.providers['tokens-anywhere-qwen']).toMatchObject({ displayName: 'Tokens Anywhere · Qwen', api: 'openai-completions', baseURL: `${ORIGIN}/v1` })
      const snapshot = await account.snapshot()
      expect(snapshot.models?.find(model => model.id === 'qwen-max')).toMatchObject({ family: 'qwen', route: 'tokens-anywhere-qwen', enabled: true })
      expect(snapshot.models?.map(model => model.id)).not.toContain('text-embedding-4')

      // Its family switches off like any other, and its route goes.
      await account.changeModel({ family: 'qwen', enabled: false })
      expect(fake.providers['tokens-anywhere-qwen']).toBeUndefined()
      // Gone from Tokens Anywhere, its family goes from the page too.
      server.models = { ...server.models, chat: server.models.chat.filter(id => id !== 'qwen-max') }
      await account.sync()
      expect((await account.snapshot()).models?.map(model => model.family)).not.toContain('qwen')
    } finally {
      account.dispose()
    }
  })

  it('uses provider display names from /api/v1/providers for unknown vendors and reports geminiSwitchable accurately', async () => {
    const server = fakeTokens()
    server.providers = [{ id: 'anthropic', name: 'Anthropic' }, { id: 'z_ai', name: 'Z.ai' }]
    server.models = { chat: ['deepseek-v4-pro', 'z-model'], anthropic: ['claude-sonnet-5-5'], gemini: ['gemini-4-argon'] }
    server.owners = { 'z-model': 'z_ai', 'gemini-4-argon': 'gemini' }
    const fake = services()
    const account = newAccount(fake)
    try {
      await signIn(account, server)
      expect(fake.providers['tokens-anywhere-z-ai']).toMatchObject({ displayName: 'Tokens Anywhere · Z.ai', api: 'openai-completions' })
      // Gemini is only offered through generate_content here: it falls back automatically and hides the format switch.
      expect(fake.providers['tokens-anywhere-gemini']).toMatchObject({ api: 'google-generative-ai', baseURL: `${ORIGIN}/v1beta` })
      const snapshot = await account.snapshot()
      expect(snapshot.site?.providerNames).toEqual({ 'z-ai': 'Z.ai' })
      expect(snapshot.geminiSwitchable).toBe(false)
    } finally {
      account.dispose()
    }
  })

  it('diffs model catalogs ignoring user overrides and formats bilingual update summaries', () => {
    const base = catalog()
    const renamed = planAnywhereModels({
      chat: CHAT_IDS, anthropic: ANTHROPIC_IDS, gemini: GEMINI_IDS, priced, profiles,
      overrides: { hidden: ['gpt-6-sol'], names: { 'deepseek-v4-pro': 'DS Custom' } },
    })
    expect(diffAnywhereModels(base, renamed)).toBeUndefined()

    const changed = planAnywhereModels({
      chat: ['deepseek-v4-pro', 'gemini-3.5-flash', 'new-model-x'],
      anthropic: ANTHROPIC_IDS,
      gemini: GEMINI_IDS,
      priced: priced.map(item => item.model === 'deepseek-v4-pro' ? { ...item, maxOutputTokens: 256000 } : item),
      profiles,
    })
    // Added `new-model-x`, removed `gpt-6-sol` and `mystery-model`, updated `deepseek-v4-pro`.
    expect(diffAnywhereModels(base, changed)).toEqual({ added: 1, removed: 2, updated: 1 })

    const zh = (z: string) => z
    const en = (_z: string, e: string) => e
    expect(modelsUpdateText({ added: 2, removed: 0, updated: 0 }, zh)).toBe('模型列表有更新（新增 2 个），点击刷新以同步最新模型。')
    expect(modelsUpdateText({ added: 1, removed: 2, updated: 1 }, en)).toBe('Model list updated (1 added, 2 removed, 1 updated). Refresh to apply the latest models.')
  })

  it('detects remote model list changes without mutating routes until refresh, and forces site refresh on apply', async () => {
    const server = fakeTokens()
    server.providers = [{ id: 'anthropic', name: 'Anthropic' }]
    const fake = services()
    const account = newAccount(fake)
    try {
      await signIn(account, server)
      expect((await account.snapshot()).modelsUpdate).toBeUndefined()
      fake.settings.mutate.mockClear()

      // Remote adds a model from a newly named provider and drops gpt-6-sol.
      server.providers = [{ id: 'anthropic', name: 'Anthropic' }, { id: 'z_ai', name: 'Z.ai' }]
      server.models = { chat: ['deepseek-v4-pro', 'z-model'], anthropic: ['claude-sonnet-5-5', 'deepseek-v4-pro'] }
      server.owners = { 'z-model': 'z_ai' }

      // Background check detects the diff without modifying `llm-pi-ai` routes.
      await account.checkModelsUpdate({ force: true })
      expect(fake.settings.mutate).not.toHaveBeenCalled()
      const detected = (await account.snapshot()).modelsUpdate
      expect(detected).toMatchObject({ added: 1, removed: 1, updated: 0 })
      expect(fake.providers['tokens-anywhere-z-ai']).toBeUndefined()

      // Repeating an identical check keeps detectedAt stable.
      await account.checkModelsUpdate({ force: true })
      expect((await account.snapshot()).modelsUpdate?.detectedAt).toBe(detected?.detectedAt)

      // Custom configuration hides the update prompt since automatic additions are off.
      await account.setCustom({ enabled: true })
      expect((await account.snapshot()).modelsUpdate).toBeUndefined()
      await account.setCustom({ enabled: false })
      expect((await account.snapshot()).modelsUpdate).toMatchObject({ added: 1, removed: 1, updated: 0 })

      // Clicking Refresh forces site metadata refresh (picking up Z.ai immediately), applies routes, and clears modelsUpdate.
      await account.refresh()
      const applied = await account.snapshot()
      expect(applied.modelsUpdate).toBeUndefined()
      expect(applied.site?.providerNames).toEqual({ 'z-ai': 'Z.ai' })
      expect(fake.providers['tokens-anywhere-z-ai']).toMatchObject({ displayName: 'Tokens Anywhere · Z.ai' })
      expect(fake.providers['tokens-anywhere-gpt']).toBeUndefined()
    } finally {
      account.dispose()
    }
  })

  it('checks models immediately on page entry/focus after 10s, passively after 60s, backs off 30s on failure, and clears when reverted', async () => {
    const server = fakeTokens()
    const fake = services()
    const account = newAccount(fake)
    const realNow = Date.now
    let now = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      await signIn(account, server)
      fake.settings.mutate.mockClear()
      server.models = { ...server.models, chat: [...server.models.chat, 'mystery-model'] }

      // Within the 10s enter cooldown, enter=1 skips re-checking models.
      now += 5_000
      await account.onStateRequest(new URLSearchParams('enter=1'))
      expect((await account.snapshot()).modelsUpdate).toBeUndefined()

      // After 10s (still well under the 60s passive interval), enter=1 checks immediately and surfaces modelsUpdate.
      now += 6_000
      await account.onStateRequest(new URLSearchParams('enter=1'))
      expect((await account.snapshot()).modelsUpdate).toMatchObject({ added: 1, removed: 0, updated: 0 })
      expect(fake.settings.mutate).not.toHaveBeenCalled()

      // Remote reverts back; passive snapshot() stays quiet within 60s, then clears modelsUpdate once 60s pass.
      server.models = { ...server.models, chat: server.models.chat.filter(id => id !== 'mystery-model') }
      now += 30_000
      await account.snapshot()
      await new Promise(resolve => setTimeout(resolve, 10))
      expect((await account.snapshot()).modelsUpdate).toMatchObject({ added: 1, removed: 0, updated: 0 })

      now += 31_000
      await account.snapshot()
      await vi.waitFor(async () => {
        expect((await account.snapshot()).modelsUpdate).toBeUndefined()
      })

      // A failed check triggers a 30s failure backoff even for enter=1, then recovers once 30s elapse.
      server.models = { ...server.models, chat: [...server.models.chat, 'mystery-model'] }
      server.modelsStatus = 500
      now += 15_000
      await account.onStateRequest(new URLSearchParams('enter=1'))
      expect((await account.snapshot()).modelsUpdate).toBeUndefined()

      server.modelsStatus = 200
      now += 15_000
      await account.onStateRequest(new URLSearchParams('enter=1'))
      expect((await account.snapshot()).modelsUpdate).toBeUndefined()

      now += 16_000
      await account.onStateRequest(new URLSearchParams('enter=1'))
      expect((await account.snapshot()).modelsUpdate).toMatchObject({ added: 1, removed: 0, updated: 0 })
      expect(fake.settings.mutate).not.toHaveBeenCalled()
    } finally {
      Date.now = realNow
      vi.restoreAllMocks()
      account.dispose()
    }
  })

  it('refreshes balance promptly on focus/enter (with 5s cooldown) and on explicit balance refresh without mutating models', async () => {
    const server = fakeTokens()
    const fake = services()
    const account = newAccount(fake)
    const realNow = Date.now
    let now = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      await signIn(account, server)
      await vi.waitFor(async () => { expect((await account.snapshot()).balance?.available).toBe('19.500000') })
      fake.settings.mutate.mockClear()

      // Balance changes on the server right after a top-up.
      server.balance = '50.000000'
      server.models = { ...server.models, chat: [...server.models.chat, 'mystery-model'] }

      // Focus within 5s cooldown skips re-fetching balance.
      now += 2_000
      await account.onStateRequest(new URLSearchParams('focus=1'))
      expect((await account.snapshot()).balance?.available).toBe('19.500000')

      // Explicit balance refresh bypasses even the 5s cooldown and updates immediately.
      await account.onStateRequest(new URLSearchParams('refresh=balance'))
      expect((await account.snapshot()).balance?.available).toBe('50.000000')
      expect(fake.settings.mutate).not.toHaveBeenCalled()

      // Focus after 5s cooldown (still well under the 30s idle balance TTL) forces a fresh balance read.
      server.balance = '88.000000'
      now += 6_000
      await account.onStateRequest(new URLSearchParams('focus=1'))
      expect((await account.snapshot()).balance?.available).toBe('88.000000')
      expect(fake.settings.mutate).not.toHaveBeenCalled()

      // Focus after 10s since initial load also picks up remote model changes without mutating routes.
      now += 5_000
      await account.onStateRequest(new URLSearchParams('focus=1'))
      expect((await account.snapshot()).modelsUpdate).toMatchObject({ added: 1, removed: 0, updated: 0 })
      expect(fake.settings.mutate).not.toHaveBeenCalled()
    } finally {
      Date.now = realNow
      vi.restoreAllMocks()
      account.dispose()
    }
  })

  it('offers both China and international editions when no override is fixed, and remembers the signed-in edition', async () => {
    const server = fakeTokens(TOKENS_ANYWHERE_CN_ORIGIN)
    server.status = { currency: 'CNY', providers: ['deepseek'] }
    server.models = { chat: ['deepseek-v4-pro'], anthropic: [] }
    const fake = services()
    const account = new AnywhereAccount(fake.credentials as never, fake.settings as never, fake.shell as never, TOKENS_ANYWHERE_ORIGIN)
    try {
      await account.start()
      const signedOut = await account.snapshot()
      expect(signedOut.editions).toEqual(['cn', 'global'])
      expect(signedOut.site).toBeUndefined()
      expect(server.calls).toEqual([])

      // Switching between editions while waiting opens the newly chosen site.
      const globalAttempt = await account.begin('global')
      expect(new URL(globalAttempt.authorizeUrl).origin).toBe(TOKENS_ANYWHERE_ORIGIN)
      const cnAttempt = await account.begin('cn')
      expect(cnAttempt.id).not.toBe(globalAttempt.id)
      const cnUrl = new URL(cnAttempt.authorizeUrl)
      expect(cnUrl.origin).toBe(TOKENS_ANYWHERE_CN_ORIGIN)

      // Complete sign-in on the China site.
      server.challenge = cnUrl.searchParams.get('code_challenge') ?? ''
      server.redirectUri = cnUrl.searchParams.get('redirect_uri') ?? ''
      const reply = await get(`${server.redirectUri}?code=the-code&iss=${encodeURIComponent(TOKENS_ANYWHERE_CN_ORIGIN)}&state=${cnUrl.searchParams.get('state')}`)
      expect(reply).toMatchObject({ status: 302, location: `${TOKENS_ANYWHERE_CN_ORIGIN}/oauth/done/` })
      const signedIn = await account.snapshot()
      expect(signedIn.origin).toBe(TOKENS_ANYWHERE_CN_ORIGIN)
      expect(signedIn.editions).toBeUndefined()
      expect(signedIn.money).toEqual({ currency: 'CNY', localCurrency: false })
      expect(fake.providers['tokens-anywhere-deepseek']).toMatchObject({ baseURL: `${TOKENS_ANYWHERE_CN_ORIGIN}/v1` })
      account.dispose()

      // After restart with an unreadable refresh token, signing in again without naming an edition uses the stored China origin.
      fake.shell.open.mockResolvedValue(undefined)
      const reopened = new AnywhereAccount(fake.credentials as never, fake.settings as never, fake.shell as never, TOKENS_ANYWHERE_ORIGIN)
      try {
        await reopened.start()
        const retry = await reopened.begin()
        expect(new URL(retry.authorizeUrl).origin).toBe(TOKENS_ANYWHERE_CN_ORIGIN)
      } finally {
        reopened.dispose()
      }
    } finally {
      account.dispose()
    }
  })

  it('keeps a single fixed origin when an override is configured, even if an edition is passed', async () => {
    fakeTokens()
    const fake = services()
    const account = newAccount(fake)
    try {
      expect((await account.snapshot()).editions).toBeUndefined()
      const attempt = await account.begin('cn')
      expect(new URL(attempt.authorizeUrl).origin).toBe(ORIGIN)
    } finally {
      account.dispose()
    }
  })

  it('reports whether the Desktop shell opened a sign-in window or the system browser so the page acts and labels accordingly', async () => {
    fakeTokens()
    const fake = services()
    const account = newAccount(fake)
    try {
      const inWindow = await account.begin()
      expect(inWindow.opened).toBe(true)
      expect((await account.snapshot()).attempt?.openedInWindow).toBe(true)

      // Desktop shell opens the system browser directly: page does not open a duplicate tab, and shows browser copy.
      fake.shell.opensLoginInWindow = false
      const inDesktopBrowser = await account.begin()
      expect(inDesktopBrowser.opened).toBe(true)
      expect((await account.snapshot()).attempt?.openedInWindow).toBeUndefined()

      // Standalone Host without a Desktop shell: page opens the authorize URL in the browser itself.
      fake.shell.openLogin.mockReturnValue(false)
      const inBrowser = await account.begin()
      expect(inBrowser.opened).toBe(false)
      expect((await account.snapshot()).attempt?.openedInWindow).toBeUndefined()
    } finally {
      account.dispose()
    }
  })

  it('reads an earlier release\'s model lists once per format', async () => {
    const server = fakeTokens()
    server.legacyList = true
    const fake = services()
    const account = newAccount(fake)
    try {
      await signIn(account, server)
      // Claude comes only from the Anthropic form's list.
      expect(Object.keys(fake.providers).sort()).toEqual(['tokens-anywhere-claude', 'tokens-anywhere-deepseek', 'tokens-anywhere-gpt'])
    } finally {
      account.dispose()
    }
  })

  describe('model switches and names', () => {
    /** The Chat Completions models: DeepSeek's route, then GPT's. */
    const chatModels = (fake: ReturnType<typeof services>) => ['tokens-anywhere-deepseek', 'tokens-anywhere-gpt']
      .flatMap(route => (fake.providers[route] as { models: { id: string; name: string }[] } | undefined)?.models ?? [])

    it('applies them to the routes and keeps them for the next sign-in', async () => {
      const server = fakeTokens()
      const fake = services()
      const account = newAccount(fake)
      try {
        await signIn(account, server)
        await account.changeModel({ id: 'deepseek-v4-pro', name: '  Pro  ' })
        expect(chatModels(fake).find(model => model.id === 'deepseek-v4-pro')?.name).toBe('Pro')

        await account.changeModel({ id: 'deepseek-v4-pro', enabled: false })
        expect(chatModels(fake).map(model => model.id)).toEqual(['gpt-6-sol'])
        const snapshot = await account.snapshot()
        expect(snapshot.models?.find(model => model.id === 'deepseek-v4-pro')).toMatchObject({ enabled: false, name: 'Pro', defaultName: 'deepseek-v4-pro' })
        expect(snapshot.offered?.map(model => model.id)).not.toContain('deepseek-v4-pro')

        // Reading the list again is no edit: the routes still follow it, with the switches.
        await account.sync()
        expect(await account.snapshot()).toMatchObject({ custom: false, customEdited: false })
        expect(chatModels(fake).map(model => model.id)).toEqual(['gpt-6-sol'])

        await expect(account.changeModel({ id: 'no-such-model', enabled: false })).rejects.toMatchObject({ code: 'unknown-model' })

        await account.resetModels()
        expect((await account.snapshot()).models?.find(model => model.id === 'deepseek-v4-pro')).toMatchObject({ enabled: true, name: 'deepseek-v4-pro' })
        expect(chatModels(fake).map(model => model.id)).toEqual(['deepseek-v4-pro', 'gpt-6-sol'])

        await account.changeModel({ id: 'gpt-6-sol', enabled: false })
        await account.signOut()
        await signIn(account, server)
        expect((await account.snapshot()).models?.find(model => model.id === 'gpt-6-sol')?.enabled).toBe(false)
        expect(chatModels(fake).map(model => model.id)).toEqual(['deepseek-v4-pro'])
      } finally {
        account.dispose()
      }
    })

    it('switches a whole family, and keeps models added to it later off', async () => {
      const server = fakeTokens()
      const fake = services()
      const account = newAccount(fake)
      const enabled = async () => Object.fromEntries(((await account.snapshot()).models ?? []).map(model => [model.id, model.enabled]))
      const claudeModels = () => (fake.providers['tokens-anywhere-claude'] as { models: { id: string }[] } | undefined)?.models.map(model => model.id)
      try {
        await signIn(account, server)
        await account.changeModel({ family: 'claude', enabled: false })
        expect(claudeModels()).toBeUndefined()
        expect(await enabled()).toMatchObject({ 'claude-sonnet-5-5': false, 'deepseek-v4-pro': true, 'gpt-6-sol': true })

        // A model Tokens Anywhere adds to a family that is off stays off.
        server.models = { ...server.models, anthropic: ['claude-sonnet-5-5', 'claude-haiku-4-5', 'deepseek-v4-pro'] }
        await account.sync()
        expect(await enabled()).toMatchObject({ 'claude-sonnet-5-5': false, 'claude-haiku-4-5': false })
        expect(claudeModels()).toBeUndefined()

        // One model of it back on leaves the rest of the family off.
        await account.changeModel({ id: 'claude-haiku-4-5', enabled: true })
        expect(await enabled()).toMatchObject({ 'claude-sonnet-5-5': false, 'claude-haiku-4-5': true })
        expect(claudeModels()).toEqual(['claude-haiku-4-5'])

        await account.changeModel({ family: 'claude', enabled: true })
        expect(claudeModels()).toEqual(['claude-haiku-4-5', 'claude-sonnet-5-5'])

        await account.changeModel({ family: 'claude', enabled: false })
        await account.changeModel({ family: 'gpt', enabled: false })
        await expect(account.changeModel({ family: 'grok', enabled: false })).rejects.toMatchObject({ code: 'unknown-model' })
        expect(chatModels(fake).map(model => model.id)).toEqual(['deepseek-v4-pro'])
      } finally {
        account.dispose()
      }
    })

    it('lets every model go off: the routes go, and the account stays signed in', async () => {
      const server = fakeTokens()
      const fake = services()
      const account = newAccount(fake)
      try {
        server.models = { chat: ['deepseek-v4-pro', 'gpt-6-sol'], anthropic: [] }
        await signIn(account, server)
        await account.changeModel({ id: 'gpt-6-sol', enabled: false })
        await account.changeModel({ id: 'deepseek-v4-pro', enabled: false })
        expect(fake.providers).toEqual({})
        expect(await account.snapshot()).toMatchObject({ account: { email: expect.any(String) }, offered: [] })

        // Reading the list again, or signing in again, keeps them off and is no failure.
        await account.sync()
        expect(fake.providers).toEqual({})
        await account.signOut()
        await signIn(account, server)
        expect((await account.snapshot()).attempt).toMatchObject({ phase: 'succeeded' })
        expect(fake.providers).toEqual({})

        await account.changeModel({ id: 'gpt-6-sol', enabled: true })
        expect(chatModels(fake).map(model => model.id)).toEqual(['gpt-6-sol'])
      } finally {
        account.dispose()
      }
    })

    it('leave custom routes alone until custom configuration is off', async () => {
      const server = fakeTokens()
      const fake = services()
      const account = newAccount(fake)
      try {
        await signIn(account, server)
        await account.setCustom({ enabled: true })
        await fake.settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', 'tokens-anywhere-deepseek', 'models'], value: [{ id: 'hand-made', name: 'Hand made' }] }])
        await account.changeModel({ id: 'gpt-6-sol', enabled: false })
        expect(chatModels(fake).map(model => model.id)).toEqual(['hand-made', 'gpt-6-sol'])

        await account.setCustom({ enabled: false })
        expect(chatModels(fake).map(model => model.id)).toEqual(['deepseek-v4-pro'])
      } finally {
        account.dispose()
      }
    })

    it('never overwrite an edit made in Settings → Models: it turns custom configuration on', async () => {
      const server = fakeTokens()
      const fake = services()
      const account = newAccount(fake)
      try {
        await signIn(account, server)
        await fake.settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', 'tokens-anywhere-deepseek', 'models'], value: [{ id: 'hand-made', name: 'Hand made' }] }])
        await account.changeModel({ id: 'gpt-6-sol', enabled: false })
        expect(chatModels(fake).map(model => model.id)).toEqual(['hand-made', 'gpt-6-sol'])
        expect((await account.snapshot()).custom).toBe(true)
      } finally {
        account.dispose()
      }
    })
  })

  describe('custom configuration', () => {
    /** What the official model editor does on save: one write to a route's models. */
    const officialSave = (fake: ReturnType<typeof services>, route: string, models: unknown[]) =>
      fake.settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', route, 'models'], value: models }])
    const chatRoute = (fake: ReturnType<typeof services>) => fake.providers['tokens-anywhere-deepseek'] as { reasoning?: string; models: { id: string; name: string }[] }

    it('follows Tokens Anywhere until it is on, then leaves the routes alone until it is off', async () => {
      const server = fakeTokens()
      const fake = services()
      const account = newAccount(fake)
      try {
        await signIn(account, server)
        expect((await account.snapshot()).custom).toBe(false)
        server.models = { chat: ['deepseek-v4-pro'], anthropic: ['claude-sonnet-5-5'] }
        await account.sync()
        expect(chatRoute(fake).models.map(model => model.id)).toEqual(['deepseek-v4-pro'])

        await account.setCustom({ enabled: true })
        let snapshot = await account.snapshot()
        expect(snapshot).toMatchObject({ custom: true, customEdited: false })

        await officialSave(fake, 'tokens-anywhere-deepseek', [{ id: 'deepseek-v4-pro', name: 'Mine', reasoningEfforts: { high: 'high' } }, { id: 'extra', name: 'Extra', reasoningEfforts: { high: 'high' } }])
        await account.setCustom({ enabled: true })
        server.models = { chat: ['deepseek-v4-pro', 'gpt-6-sol'], anthropic: ['claude-sonnet-5-5'] }
        await account.sync()
        expect(chatRoute(fake).models.map(model => model.name)).toEqual(['Mine', 'Extra'])
        snapshot = await account.snapshot()
        expect(snapshot).toMatchObject({ custom: true, customEdited: true })
        expect(snapshot.offered?.filter(model => model.route === 'tokens-anywhere-deepseek').map(model => model.id)).toEqual(['deepseek-v4-pro', 'extra'])
        // The list is still read, for the official reset and for going back.
        expect(snapshot.models?.map(model => model.id)).toContain('gpt-6-sol')

        await account.setCustom({ enabled: false })
        expect(chatRoute(fake).models.map(model => model.id)).toEqual(['deepseek-v4-pro'])
        expect((fake.providers['tokens-anywhere-gpt'] as { models: { id: string }[] }).models.map(model => model.id)).toEqual(['gpt-6-sol'])
        snapshot = await account.snapshot()
        expect(snapshot).toMatchObject({ custom: false, customEdited: false })
      } finally {
        account.dispose()
      }
    })

    it('keeps edited routes working: the route default follows them', async () => {
      const server = fakeTokens()
      const fake = services()
      const account = newAccount(fake)
      try {
        await signIn(account, server)
        await account.setCustom({ enabled: true })

        // A model that does not think would fail its requests under a route default of high.
        await officialSave(fake, 'tokens-anywhere-deepseek', [{ id: 'deepseek-v4-pro', name: 'Pro', reasoningEfforts: { low: 'low', max: 'max' } }, { id: 'plain', name: 'Plain' }])
        await account.setCustom({ enabled: true })
        expect(chatRoute(fake).reasoning).toBeUndefined()
      } finally {
        account.dispose()
      }
    })

    it('never overwrites an edit made in Settings → Models: it turns custom configuration on', async () => {
      const server = fakeTokens()
      const fake = services()
      const account = newAccount(fake)
      try {
        await signIn(account, server)
        // Reading the list again is no edit.
        await account.sync()
        expect((await account.snapshot()).custom).toBe(false)

        await officialSave(fake, 'tokens-anywhere-deepseek', [{ id: 'hand-made', name: 'Hand made' }])
        await account.sync()
        expect(chatRoute(fake).models.map(model => model.id)).toEqual(['hand-made'])
        expect((await account.snapshot()).custom).toBe(true)
      } finally {
        account.dispose()
      }
    })

    it('takes renames and removals saved in Settings → Models as the list\'s own, and keeps following Tokens Anywhere', async () => {
      const server = fakeTokens()
      const fake = services()
      const account = newAccount(fake)
      try {
        await signIn(account, server)
        await officialSave(fake, 'tokens-anywhere-deepseek', chatRoute(fake).models.map(model => ({ ...model, name: 'Mine' })))
        account.routesChanged()
        let snapshot = await account.snapshot()
        expect(snapshot).toMatchObject({ custom: false, customEdited: false })
        expect(snapshot.models?.find(model => model.id === 'deepseek-v4-pro')).toMatchObject({ name: 'Mine', enabled: true })

        // A whole route removed there is its models switched off here.
        await fake.settings.mutate('llm-pi-ai', [{ op: 'unset', path: ['providers', 'tokens-anywhere-gpt'] }])
        account.routesChanged()
        snapshot = await account.snapshot()
        expect(snapshot.custom).toBe(false)
        expect(snapshot.models?.find(model => model.id === 'gpt-6-sol')?.enabled).toBe(false)

        // The list still writes the routes: a model Tokens Anywhere adds comes in, in id order, and the rename stays.
        server.models = { ...server.models, chat: [...server.models.chat, 'deepseek-v4-flash'] }
        await account.sync()
        expect(chatRoute(fake).models.map(model => [model.id, model.name])).toEqual([['deepseek-v4-flash', 'deepseek-v4-flash'], ['deepseek-v4-pro', 'Mine']])
        expect(fake.providers['tokens-anywhere-gpt']).toBeUndefined()
      } finally {
        account.dispose()
      }
    })

    it('settles an edit the list cannot express at once: custom configuration, with the edit kept', async () => {
      const server = fakeTokens()
      const fake = services()
      const account = newAccount(fake)
      try {
        await signIn(account, server)
        await officialSave(fake, 'tokens-anywhere-deepseek', chatRoute(fake).models.map(model => ({ ...model, contextWindow: 123 })))
        account.routesChanged()
        expect(await account.snapshot()).toMatchObject({ custom: true, customEdited: true })
        expect((chatRoute(fake).models as { contextWindow?: number }[]).map(model => model.contextWindow)).toEqual([123])
      } finally {
        account.dispose()
      }
    })

    it('reads an edit that lands between its read and its write again, instead of overwriting it', async () => {
      const server = fakeTokens()
      const fake = services()
      const account = newAccount(fake)
      try {
        await signIn(account, server)
        // Settings → Models saves a hand-made model while the account writes a longer list.
        fake.meanwhile = () => { fake.edit([{ op: 'set', path: ['providers', 'tokens-anywhere-deepseek', 'models'], value: [{ id: 'hand-made', name: 'Hand made' }] }]) }
        server.models = { ...server.models, chat: [...server.models.chat, 'deepseek-v4-flash'] }
        await account.sync()
        expect(chatRoute(fake).models.map(model => model.id)).toEqual(['hand-made'])
        expect((await account.snapshot()).custom).toBe(true)
      } finally {
        account.dispose()
      }
    })

    it('needs the list to go back, and sign-out forgets it all', async () => {
      const server = fakeTokens()
      const fake = services()
      const first = newAccount(fake)
      await signIn(first, server)
      await first.setCustom({ enabled: true })
      await officialSave(fake, 'tokens-anywhere-deepseek', [{ id: 'hand-made', name: 'Hand made' }])
      first.dispose()

      // Nothing was read yet in this run, so there is no list to go back to.
      const second = newAccount(fake)
      try {
        await expect(second.setCustom({ enabled: false })).rejects.toMatchObject({ code: 'no-catalog' })
        expect((await second.snapshot()).custom).toBe(true)
        await second.start()
        await second.sync()
        expect(chatRoute(fake).models.map(model => model.id)).toEqual(['hand-made'])

        await second.signOut()
        expect(fake.providers).toEqual({})
        await signIn(second, server)
        expect((await second.snapshot()).custom).toBe(false)
        expect(chatRoute(fake).models.map(model => model.id)).toEqual(['deepseek-v4-pro'])
      } finally {
        second.dispose()
      }
    })
  })

  describe('local currency', () => {
    it('follows the account\'s setting in the console, off where it says nothing, until the page chooses for itself', async () => {
      const server = fakeTokens()
      const fake = services()
      const choice = currencyChoice()
      const account = newAccount(fake, undefined, choice.currency)
      try {
        server.preferences = undefined
        await signIn(account, server)
        await account.refresh()
        expect((await account.snapshot()).money).toEqual({ currency: 'USD', localCurrency: false, cnyRate: 7.1 })
        server.preferences = {}
        await account.refresh()
        expect((await account.snapshot()).money?.localCurrency).toBe(false)
        server.preferences = { localCurrency: true }
        await account.refresh()
        expect((await account.snapshot()).money?.localCurrency).toBe(true)

        // The page's own choice wins over the account's, which is only ever read.
        await account.setLocalCurrency({ localCurrency: false })
        expect(choice.state).toEqual({ localCurrency: false })
        expect((await account.snapshot()).money?.localCurrency).toBe(false)
        await account.refresh()
        expect((await account.snapshot()).money?.localCurrency).toBe(false)
        expect(server.calls.filter(call => call.endsWith('/api/v1/me/preferences') && !call.startsWith('GET '))).toEqual([])
        await expect(account.setLocalCurrency({ localCurrency: 'on' })).rejects.toThrow()
        expect(choice.state).toEqual({ localCurrency: false })
      } finally {
        account.dispose()
      }
    })

    it('keeps the China site\'s yuan as they are, without a rate or the preference, and leaves its video models out', async () => {
      const server = fakeTokens()
      server.status = { currency: 'CNY', providers: ['deepseek', 'minimax', 'glm', 'seedance', 'kimi'] }
      server.models = { chat: ['deepseek-v4-pro', 'MiniMax-Hailuo-03'], anthropic: ['deepseek-v4-pro', 'MiniMax-Hailuo-03'] }
      server.endpoints = { 'deepseek-v4-pro': ['chat_completions', 'responses', 'messages'], 'MiniMax-Hailuo-03': ['minimax_video'] }
      const fake = services()
      const account = newAccount(fake)
      try {
        await signIn(account, server)
        // The account keeps the site's currency, for the times its status cannot be read.
        expect(fake.record).toMatchObject({ currency: 'CNY' })
        await account.refresh()
        await vi.waitFor(async () => { expect((await account.snapshot()).balance?.available).toBe('19.500000') })
        const snapshot = await account.snapshot()
        // Of the providers it serves, only those whose conversation models it prices: Seedance makes only video, and
        // this price list has nothing of MiniMax, GLM or Kimi yet.
        expect(snapshot.site).toEqual({ currency: 'CNY', providers: ['deepseek'] })
        expect(snapshot.money).toEqual({ currency: 'CNY', localCurrency: false })
        expect(snapshot.models?.map(model => model.id)).toEqual(['deepseek-v4-pro'])
        expect(Object.keys(fake.providers)).toEqual(['tokens-anywhere-deepseek'])
        expect(server.calls.filter(call => call.endsWith('/api/v1/exchange-rates') || call.endsWith('/api/v1/me/preferences'))).toEqual([])
      } finally {
        account.dispose()
      }
    })
  })

  describe('local files', () => {
    it('takes the models out but keeps the key, then the key too, and brings both back', async () => {
      const server = fakeTokens()
      const fake = services()
      const { state, files } = localFiles()
      const account = newAccount(fake, files)
      try {
        await signIn(account, server)
        await account.setLocal({ writeModels: false })
        expect(state).toEqual({ storeKey: true, writeModels: false, geminiNative: false })
        expect(fake.providers).toEqual({})
        expect(fake.refs.get(ANYWHERE_API_KEY_REF)).toBe(KEY)
        expect((await account.snapshot()).local).toEqual({ storeKey: true, writeModels: false, geminiNative: false, writable: true, revealFiles: false })

        await account.setLocal({ storeKey: false })
        expect(fake.refs.has(ANYWHERE_API_KEY_REF)).toBe(false)
        // A sync still reads the list, with the key Tokens Anywhere hands out, and writes nothing.
        await account.sync()
        expect(fake.refs.has(ANYWHERE_API_KEY_REF)).toBe(false)
        expect(fake.providers).toEqual({})
        expect((await account.snapshot()).models?.map(model => model.id)).toContain('gpt-6-sol')
        await expect(account.copyKey()).resolves.toEqual({ secret: KEY })

        // The models need the key: switching them on keeps it again.
        await account.setLocal({ writeModels: true })
        expect(state).toEqual({ storeKey: true, writeModels: true, geminiNative: false })
        expect(fake.refs.get(ANYWHERE_API_KEY_REF)).toBe(KEY)
        expect(Object.keys(fake.providers).sort()).toEqual(['tokens-anywhere-claude', 'tokens-anywhere-deepseek', 'tokens-anywhere-gpt'])
      } finally {
        account.dispose()
      }
    })

    it('signs in without writing either file while both are off', async () => {
      const server = fakeTokens()
      const fake = services()
      const { files } = localFiles({ storeKey: false, writeModels: false })
      const account = newAccount(fake, files)
      try {
        await signIn(account, server)
        expect((await account.snapshot()).attempt?.phase).toBe('succeeded')
        expect(fake.refs.has(ANYWHERE_API_KEY_REF)).toBe(false)
        expect(fake.providers).toEqual({})
      } finally {
        account.dispose()
      }
    })

    it('copies the key and rotates it; the routes read the new one from the credentials document', async () => {
      const server = fakeTokens()
      const fake = services()
      const account = newAccount(fake)
      try {
        await signIn(account, server)
        await expect(account.copyKey()).resolves.toEqual({ secret: KEY })
        await account.rotateKey()
        expect(server.keySecret).not.toBe(KEY)
        expect(fake.refs.get(ANYWHERE_API_KEY_REF)).toBe(server.keySecret)
        expect((await account.snapshot()).account?.keyPrefix).toBe(server.keySecret.slice(0, 11))
        await expect(account.copyKey()).resolves.toEqual({ secret: server.keySecret })
        expect(fake.providers['tokens-anywhere-deepseek']).toMatchObject({ apiKeyEnv: ANYWHERE_API_KEY_REF })
      } finally {
        account.dispose()
      }
    })
  })
})

describe('Open configuration file', () => {
  it('runs the official settings controller, as the Settings dialog does', async () => {
    const controller = { openSettingsDocument: vi.fn(async (_signal: AbortSignal) => ({ opened: true as const })) }
    await openProfileConfiguration({ get: (name: string) => name === 'settingsController' ? controller : undefined } as unknown as Context)
    expect(controller.openSettingsDocument).toHaveBeenCalledOnce()
    expect(controller.openSettingsDocument.mock.calls[0]![0]).toBeInstanceOf(AbortSignal)
  })

  it('fails plainly without the controller or when no editor opens the document', async () => {
    await expect(openProfileConfiguration({ get: () => undefined } as unknown as Context)).rejects.toMatchObject({ code: 'failed' })
    const refused = { openSettingsDocument: vi.fn(async (_signal: AbortSignal) => { throw new Error('no text editor') }) }
    await expect(openProfileConfiguration({ get: () => refused } as unknown as Context)).rejects.toMatchObject({ code: 'failed' })
  })
})

describe('Placement store', () => {
  it('rejects while the Host route is not mounted yet, then publishes once it answers', async () => {
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1
      return calls === 1
        ? new Response(JSON.stringify({ error: 'Not Found' }), { status: 404, headers: { 'content-type': 'application/json' } })
        : new Response(JSON.stringify({ result: { sidebar: true, conversation: false, writable: true } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    const placement = anywherePlacement()
    const notified = vi.fn()
    placement.subscribe(notified)

    await expect(placement.load()).rejects.toThrow('placement-unavailable')
    expect(placement.getSnapshot()).toBeUndefined()
    expect(notified).not.toHaveBeenCalled()

    await placement.load()
    expect(placement.getSnapshot()).toEqual({ sidebar: true, conversation: false, writable: true })
    expect(notified).toHaveBeenCalledOnce()
  })
})

describe('Uninstall cleanup', () => {
  async function mountHost() {
    const root = new Context()
    const fake = services()
    fake.providers[ANYWHERE_ROUTE_IDS.deepseek] = {
      displayName: 'Tokens Anywhere · DeepSeek', api: 'openai-completions', baseURL: 'https://tokens-anywhere.cn/v1',
      apiKeyEnv: ANYWHERE_API_KEY_REF, models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }],
    }
    fake.providers['tokens-anywhere-acme'] = {
      displayName: 'Tokens Anywhere · Acme', api: 'openai-completions', baseURL: 'https://tokens-anywhere.cn/v1',
      apiKeyEnv: ANYWHERE_API_KEY_REF, models: [{ id: 'acme-1', name: 'Acme 1' }],
    }
    fake.providers['my-custom-provider'] = {
      displayName: 'My Provider', api: 'openai-completions', baseURL: 'https://my.example/v1',
      apiKeyEnv: 'MY_API_KEY', models: [{ id: 'my-model', name: 'My Model' }],
    }
    fake.refs.set(ANYWHERE_API_KEY_REF, 'ta_secret_key')
    fake.records.set(credentialKey('tokens-anywhere', 'account'), { kind: 'grant', payload: { version: 3 } })
    fake.records.set(credentialKey('tokens-anywhere', 'models'), { kind: 'grant', payload: { custom: false, written: 'abc' } })
    fake.records.set(credentialKey('tokens-anywhere', 'model-overrides'), { kind: 'grant', payload: { hidden: ['gpt-6-sol'], names: {} } })
    root.provide('settings', fake.settings as never)
    root.provide('credentials', fake.credentials as never)
    const fiber = root.plugin((ctx: Context) => {
      installUninstallCleanup(ctx, { updateGraceMs: 20, watchTimeoutMs: 5_000 })
    })
    await fiber
    const emitOp = (event: Record<string, unknown>) =>
      (root as unknown as { parallel(name: string, payload: unknown): Promise<void> }).parallel('plugin-manager/operation', event)
    const emitUpdate = (event: Record<string, unknown>) =>
      (root as unknown as { emit(name: string, payload: unknown): void }).emit('plugin-manager/update-state', event)
    return { root, fake, fiber, emitOp, emitUpdate }
  }

  const flush = (ms = 50) => new Promise<void>(resolve => { setTimeout(resolve, ms) })

  it('removes Tokens Anywhere model routes and local credentials after removeBundle settles, keeping other providers', async () => {
    const { root, fake, fiber, emitOp } = await mountHost()
    try {
      await emitOp({ id: 'op-1', phase: 'started', reason: 'remove', stage: 'remove', target: TOKENS_ANYWHERE_PACKAGE })
      // Plugin is unloaded mid-removal before pnpm remove completes; routes must stay untouched until settled.
      await fiber.dispose()
      expect(Object.keys(fake.providers)).toContain(ANYWHERE_ROUTE_IDS.deepseek)

      await emitOp({ id: 'op-1', phase: 'settled', reason: 'remove', stage: 'remove', target: TOKENS_ANYWHERE_PACKAGE, application: 'applied', changed: true })
      await flush()

      expect(Object.keys(fake.providers)).toEqual(['my-custom-provider'])
      expect(fake.refs.has(ANYWHERE_API_KEY_REF)).toBe(false)
      expect(fake.records.has(credentialKey('tokens-anywhere', 'account'))).toBe(false)
      expect(fake.records.has(credentialKey('tokens-anywhere', 'models'))).toBe(false)
      expect(fake.records.has(credentialKey('tokens-anywhere', 'model-overrides'))).toBe(true)
    } finally {
      await root.fiber.dispose()
    }
  })

  it('skips cleanup when removeBundle is followed immediately by updateBundle install', async () => {
    const { root, fake, fiber, emitOp, emitUpdate } = await mountHost()
    try {
      await emitOp({ id: 'op-upd', phase: 'started', reason: 'remove', stage: 'remove', target: TOKENS_ANYWHERE_PACKAGE })
      await fiber.dispose()
      await emitOp({ id: 'op-upd', phase: 'settled', reason: 'remove', stage: 'remove', target: TOKENS_ANYWHERE_PACKAGE, application: 'applied', changed: true })
      // Registry or Git updateBundle immediately announces install after removeBundle resolves.
      emitUpdate({ requestId: 'req-1', step: 'installing' })
      await emitOp({ id: 'op-inst', phase: 'started', reason: 'install', stage: 'install', target: null })
      await flush()

      expect(Object.keys(fake.providers).sort()).toEqual(['my-custom-provider', 'tokens-anywhere-acme', ANYWHERE_ROUTE_IDS.deepseek])
      expect(fake.refs.get(ANYWHERE_API_KEY_REF)).toBe('ta_secret_key')
      expect(fake.records.has(credentialKey('tokens-anywhere', 'account'))).toBe(true)
    } finally {
      await root.fiber.dispose()
    }
  })

  it('leaves model routes alone when removal fails or the plugin is merely disabled/disposed', async () => {
    const { root, fake, fiber, emitOp } = await mountHost()
    try {
      await emitOp({ id: 'op-fail', phase: 'started', reason: 'remove', stage: 'remove', target: TOKENS_ANYWHERE_PACKAGE })
      await emitOp({ id: 'op-fail', phase: 'settled', reason: 'remove', stage: 'remove', target: TOKENS_ANYWHERE_PACKAGE, application: 'failed', changed: false })
      await fiber.dispose()
      await flush()

      expect(Object.keys(fake.providers).sort()).toEqual(['my-custom-provider', 'tokens-anywhere-acme', ANYWHERE_ROUTE_IDS.deepseek])
      expect(fake.refs.get(ANYWHERE_API_KEY_REF)).toBe('ta_secret_key')
    } finally {
      await root.fiber.dispose()
    }
  })

  it('skips cleanup if the plugin starts back up before the grace window expires', async () => {
    const { root, fake, fiber, emitOp } = await mountHost()
    try {
      await emitOp({ id: 'op-re', phase: 'started', reason: 'remove', stage: 'remove', target: TOKENS_ANYWHERE_PACKAGE })
      await fiber.dispose()
      await emitOp({ id: 'op-re', phase: 'settled', reason: 'remove', stage: 'remove', target: TOKENS_ANYWHERE_PACKAGE, application: 'applied', changed: true })
      await root.plugin((ctx: Context) => { installUninstallCleanup(ctx, { updateGraceMs: 20, watchTimeoutMs: 5_000 }) })
      await flush()

      expect(Object.keys(fake.providers).sort()).toEqual(['my-custom-provider', 'tokens-anywhere-acme', ANYWHERE_ROUTE_IDS.deepseek])
      expect(fake.refs.get(ANYWHERE_API_KEY_REF)).toBe('ta_secret_key')
    } finally {
      await root.fiber.dispose()
    }
  })

  it('resolves the root context on Cordis 4.1 hosts (ctx.root without Context.root)', async () => {
    const fake = services()
    fake.providers[ANYWHERE_ROUTE_IDS.deepseek] = {
      displayName: 'Tokens Anywhere · DeepSeek', api: 'openai-completions', baseURL: 'https://tokens-anywhere.cn/v1',
      apiKeyEnv: ANYWHERE_API_KEY_REF, models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }],
    }
    fake.refs.set(ANYWHERE_API_KEY_REF, 'ta_secret_key')
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const childEffects: Array<() => void> = []
    const rootBus = {
      on(name: string, listener: (...args: unknown[]) => void) {
        let set = listeners.get(name)
        if (set === undefined) { set = new Set(); listeners.set(name, set) }
        set.add(listener)
        return () => { set.delete(listener) }
      },
      effect(cb: () => () => void) {
        return cb()
      },
      get(name: string) {
        if (name === 'settings') return fake.settings
        if (name === 'credentials') return fake.credentials
        return undefined
      },
    }
    const cordis41Child = new Proxy({
      root: rootBus,
      on: rootBus.on,
      effect(cb: () => () => void) {
        const dispose = cb()
        childEffects.push(dispose)
        return dispose
      },
    }, {
      get(target, prop, receiver) {
        if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver)
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver)
        throw new Error(`cannot get property "${String(prop)}" without inject`)
      },
    })

    installUninstallCleanup(cordis41Child as unknown as Context, { updateGraceMs: 20, watchTimeoutMs: 5_000 })
    const emit = (name: string, payload: unknown) => {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(payload)
    }
    emit('plugin-manager/operation', { id: 'op-41', phase: 'started', reason: 'remove', stage: 'remove', target: TOKENS_ANYWHERE_PACKAGE })
    for (const dispose of childEffects) dispose()
    emit('plugin-manager/operation', { id: 'op-41', phase: 'settled', reason: 'remove', stage: 'remove', target: TOKENS_ANYWHERE_PACKAGE, application: 'applied', changed: true })
    await flush()

    expect(Object.keys(fake.providers)).toEqual([])
    expect(fake.refs.has(ANYWHERE_API_KEY_REF)).toBe(false)
  })
})

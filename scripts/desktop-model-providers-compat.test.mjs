/**
 * Exercise Desktop's built-in Fenno, ModelGo, and Qiniu Cloud provider catalog patches
 * across dsh-llm-pi-ai, dsh-client-ui-settings-models, and dsh-client-ui-model-selection.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const WORKSPACES = ['dsh-plugin-desktop-beta', 'dsh-desktop-next']
const NOT_INSTALLED = 'runtime dependencies are not installed; run corepack yarn install'

function installed(require, specifier) {
  try {
    return require.resolve(specifier)
  } catch (error) {
    // check:layout also runs in CI jobs that do not install runtime dependencies.
    if (error?.code === 'MODULE_NOT_FOUND' && String(error.message).includes(`'${specifier}'`)) return undefined
    throw error
  }
}

async function startMockModelsServer(handler) {
  const requests = []
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization })
    handler(req, res)
  })
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => new Promise(resolveClose => server.close(resolveClose)),
  }
}

async function mountPiAi(require, { providers = {}, credentials = {}, providerRows = [] } = {}) {
  const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href)
  const piAi = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm-pi-ai')).href)
  const providerRow = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm-pi-ai/provider')).href)

  const ctx = new Context()
  let directoryEntries = []
  let discoveryHandler
  let registeredRoutes = []
  let adapterInstance

  ctx.provide('llm')
  ctx.set('llm', {
    registerConfigurableProviders(entries) {
      directoryEntries = entries
      return {
        replace(next) {
          directoryEntries = next
        },
        dispose() {},
      }
    },
    registerModelDiscovery(_ns, handler) {
      discoveryHandler = handler
      return () => {}
    },
    registerAdapter(routes, adapter) {
      registeredRoutes = [...routes]
      adapterInstance = adapter
      return {
        replace(next) {
          registeredRoutes = [...next]
        },
        dispose() {},
      }
    },
  })

  ctx.provide('credentials')
  ctx.set('credentials', {
    async resolve(ref) {
      const value = credentials[ref]
      return value === undefined ? undefined : { value }
    },
  })

  const fibers = []
  fibers.push(await ctx.plugin(piAi, { providers }))
  for (const row of providerRows) fibers.push(await ctx.plugin(providerRow, row))

  return {
    ctx,
    getDirectory: () => directoryEntries,
    getDiscovery: () => discoveryHandler,
    getRoutes: () => registeredRoutes,
    getAdapter: () => adapterInstance,
    dispose: async () => {
      for (const fiber of fibers.reverse()) await fiber.dispose()
    },
  }
}

for (const workspace of WORKSPACES) {
  const require = createRequire(resolve(workspace, 'package.json'))
  const piAiEntry = installed(require, '@deepseek-ai/dsh-llm-pi-ai')
  const settingsModelsManifest = installed(require, '@deepseek-ai/dsh-client-ui-settings-models/package.json')
  const modelSelectionManifest = installed(require, '@deepseek-ai/dsh-client-ui-model-selection/package.json')
  const skip = (piAiEntry === undefined || settingsModelsManifest === undefined || modelSelectionManifest === undefined) && NOT_INSTALLED

  test(`${workspace}: dsh-llm-pi-ai registers Fenno, ModelGo, and Qiniu Cloud in the built-in catalog`, { skip }, async () => {
    const runtime = await mountPiAi(require)
    try {
      const entries = runtime.getDirectory()
      const ids = entries.map(entry => entry.provider)
      assert.deepEqual([...ids], [...ids].sort((left, right) => left < right ? -1 : left > right ? 1 : 0))
      assert.equal(new Set(ids).size, ids.length)
      assert.ok(ids.includes('openai'), 'upstream catalog providers stay registered')

      const fenno = entries.find(entry => entry.provider === 'fenno')
      assert.deepEqual(fenno, {
        provider: 'fenno',
        displayName: 'Fenno',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'fenno'],
        declared: false,
        defaultBaseURL: 'https://api.fenno.ai/v1',
        nativeAuth: { env: ['FENNO_API_KEY'], oauth: false },
      })

      const modelgo = entries.find(entry => entry.provider === 'modelgo')
      assert.deepEqual(modelgo, {
        provider: 'modelgo',
        displayName: 'ModelGo',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'modelgo'],
        declared: false,
        defaultBaseURL: 'https://api.modelgo.ai/v1',
        nativeAuth: { env: ['MODELGO_API_KEY'], oauth: false },
      })

      const qiniu = entries.find(entry => entry.provider === 'qiniu')
      assert.deepEqual(qiniu, {
        provider: 'qiniu',
        displayName: 'Qiniu Cloud',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'qiniu'],
        declared: false,
        defaultBaseURL: 'https://api.qnaigc.com/v1',
        nativeAuth: { env: ['QINIU_API_KEY'], oauth: false },
      })
    } finally {
      await runtime.dispose()
    }
  })

  test(`${workspace}: Fenno, ModelGo, and Qiniu Cloud resolve curated, overridden, and unlisted models with gateway compat`, { skip }, async () => {
    const runtime = await mountPiAi(require, {
      providers: {
        fenno: { apiKeyEnv: 'FENNO_API_KEY' },
        modelgo: { apiKeyEnv: 'MODELGO_API_KEY' },
        qiniu: { apiKeyEnv: 'QINIU_API_KEY' },
      },
      credentials: {
        FENNO_API_KEY: 'sk-fenno-test',
        MODELGO_API_KEY: 'sk-modelgo-test',
        QINIU_API_KEY: 'sk-qiniu-test',
      },
    })
    try {
      const adapter = runtime.getAdapter()
      assert.ok(adapter)
      assert.deepEqual(runtime.getRoutes().sort(), ['fenno', 'modelgo', 'qiniu'])
      assert.deepEqual(adapter.providerInfo('fenno'), { id: 'fenno', name: 'Fenno' })
      assert.deepEqual(adapter.providerInfo('modelgo'), { id: 'modelgo', name: 'ModelGo' })
      assert.deepEqual(adapter.providerInfo('qiniu'), { id: 'qiniu', name: 'Qiniu Cloud' })

      const fennoList = await adapter.listModels('fenno')
      const modelgoList = await adapter.listModels('modelgo')
      const qiniuList = await adapter.listModels('qiniu')
      assert.equal(fennoList.length, 15)
      assert.equal(modelgoList.length, 18)
      assert.equal(qiniuList.length, 18)

      const snapshot = adapter.current()
      for (const [provider, expectedCount, expectedBaseUrl, deepSeekIds] of [
        ['fenno', 15, 'https://api.fenno.ai/v1', new Set(['deepseek-v4-1-flash', 'deepseek-v4-pro', 'deepseek-v4-flash'])],
        ['modelgo', 18, 'https://api.modelgo.ai/v1', new Set(['deepseek-flash', 'deepseek-v4-pro'])],
        ['qiniu', 18, 'https://api.qnaigc.com/v1', new Set(['deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4-pro-0813', 'deepseek/deepseek-v4-flash-20260731'])],
      ]) {
        const models = snapshot.models.getModels(provider)
        assert.equal(models.length, expectedCount)
        for (const model of models) {
          assert.equal(model.api, 'openai-completions', `${provider}/${model.id}`)
          assert.equal(model.baseUrl, expectedBaseUrl, `${provider}/${model.id}`)
          assert.equal(model.compat?.supportsStore, false, `${provider}/${model.id}`)
          assert.equal(model.compat?.supportsDeveloperRole, false, `${provider}/${model.id}`)
          if (deepSeekIds.has(model.id)) {
            assert.equal(model.compat?.requiresReasoningContentOnAssistantMessages, true, `${provider}/${model.id}`)
          }
        }
      }

      const fennoDs = await adapter.resolveModel('fenno', 'deepseek-v4-1-flash')
      assert.equal(fennoDs.name, 'DeepSeek V4.1 Flash')
      assert.deepEqual(fennoDs.inputModalities, ['text', 'image'])
      assert.equal(fennoDs.context.contextWindow, 1000000)
      assert.equal(fennoDs.reasoning?.defaultEffort, 'off')
      assert.deepEqual(fennoDs.reasoning?.efforts.map(level => level.id), ['off', 'low', 'medium', 'high'])

      const dsFlash = await adapter.resolveModel('modelgo', 'deepseek-flash')
      assert.equal(dsFlash.name, 'DeepSeek V4.1 Flash')
      assert.deepEqual(dsFlash.inputModalities, ['text', 'image'])
      assert.equal(dsFlash.context.contextWindow, 1000000)
      assert.equal(dsFlash.reasoning?.defaultEffort, 'off')
      assert.deepEqual(dsFlash.reasoning?.efforts.map(level => level.id), ['off', 'low', 'medium', 'high'])

      const gemini4 = await adapter.resolveModel('modelgo', 'gemini-4-neon')
      assert.equal(gemini4.reasoning?.defaultEffort, 'off')
      assert.deepEqual(gemini4.reasoning?.efforts.map(level => level.id), ['off', 'low', 'medium', 'high', 'xhigh'])

      const qiniuDs = await adapter.resolveModel('qiniu', 'deepseek/deepseek-v4.1-flash')
      assert.equal(qiniuDs.name, 'DeepSeek-V4.1-Flash')
      assert.deepEqual(qiniuDs.inputModalities, ['text', 'image'])
      assert.equal(qiniuDs.reasoning?.defaultEffort, 'off')
    } finally {
      await runtime.dispose()
    }

    const customized = await mountPiAi(require, {
      providers: {
        fenno: {
          apiKeyEnv: 'FENNO_API_KEY',
          models: [{ id: 'claude-sonnet-4-6' }],
        },
        modelgo: {
          apiKeyEnv: 'MODELGO_API_KEY',
          displayName: 'ModelGo Mirror',
          baseURL: 'https://api.modelgo.com/v1',
          models: [{ id: 'future-model-v9' }],
        },
        qiniu: {
          apiKeyEnv: 'QINIU_API_KEY',
          models: [{ id: 'vendor/new-model' }],
        },
      },
      credentials: {
        FENNO_API_KEY: 'sk-fenno-test',
        MODELGO_API_KEY: 'sk-modelgo-test',
        QINIU_API_KEY: 'sk-qiniu-test',
      },
    })
    try {
      const adapter = customized.getAdapter()
      assert.deepEqual(adapter.providerInfo('modelgo'), { id: 'modelgo', name: 'ModelGo Mirror' })
      const snapshot = adapter.current()
      const fnCustom = snapshot.models.getModel('fenno', 'claude-sonnet-4-6')
      assert.equal(fnCustom?.api, 'openai-completions')
      assert.equal(fnCustom?.baseUrl, 'https://api.fenno.ai/v1')
      assert.deepEqual(fnCustom?.compat, { supportsStore: false, supportsDeveloperRole: false })

      const mgCustom = snapshot.models.getModel('modelgo', 'future-model-v9')
      assert.equal(mgCustom?.api, 'openai-completions')
      assert.equal(mgCustom?.baseUrl, 'https://api.modelgo.com/v1')
      assert.deepEqual(mgCustom?.compat, { supportsStore: false, supportsDeveloperRole: false })

      const qnCustom = snapshot.models.getModel('qiniu', 'vendor/new-model')
      assert.equal(qnCustom?.api, 'openai-completions')
      assert.equal(qnCustom?.baseUrl, 'https://api.qnaigc.com/v1')
      assert.deepEqual(qnCustom?.compat, { supportsStore: false, supportsDeveloperRole: false })
    } finally {
      await customized.dispose()
    }
  })

  test(`${workspace}: dsh-llm-pi-ai/provider accepts Fenno, ModelGo, and Qiniu Cloud routes without explicit models or baseURL`, { skip }, async () => {
    const runtime = await mountPiAi(require, {
      providerRows: [
        { provider: 'fenno', apiKeyEnv: 'FENNO_API_KEY' },
        { provider: 'modelgo', apiKeyEnv: 'MODELGO_API_KEY' },
        { provider: 'qiniu', apiKeyEnv: 'QINIU_API_KEY' },
      ],
      credentials: {
        FENNO_API_KEY: 'sk-fenno-row',
        MODELGO_API_KEY: 'sk-modelgo-row',
        QINIU_API_KEY: 'sk-qiniu-row',
      },
    })
    try {
      assert.deepEqual(runtime.getRoutes().sort(), ['fenno', 'modelgo', 'qiniu'])
      const adapter = runtime.getAdapter()
      assert.equal((await adapter.listModels('fenno')).length, 15)
      assert.equal((await adapter.listModels('modelgo')).length, 18)
      assert.equal((await adapter.listModels('qiniu')).length, 18)
    } finally {
      await runtime.dispose()
    }
  })

  test(`${workspace}: Fenno, ModelGo, and Qiniu Cloud discovery uses offline catalog on mount and live /models with metadata enrichment on fetch`, { skip }, async () => {
    const server = await startMockModelsServer((req, res) => {
      if (req.headers.authorization === 'Bearer sk-bad') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'invalid api key' } }))
        return
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          object: 'list',
          data: [
            { id: 'deepseek-v4-1-flash', object: 'model' },
            { id: 'deepseek-flash', object: 'model' },
            { id: 'deepseek/deepseek-v4.1-flash', object: 'model' },
            { id: 'live-only-model', object: 'model', name: 'Live Only Model', context_length: 256000 },
          ],
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    try {
      const runtimeWithoutEnv = await mountPiAi(require)
      try {
        const discover = runtimeWithoutEnv.getDiscovery()
        assert.ok(discover)

        // 1. ModelListEditor on-mount lookup omits baseURL -> offline static catalog, zero network traffic.
        const mountFenno = await discover({ provider: 'fenno' })
        assert.equal(mountFenno.length, 15)
        assert.equal(mountFenno[0].id, 'deepseek-v4-1-flash')
        assert.deepEqual(mountFenno[0].inputModalities, ['text', 'image'])
        const mountModelGo = await discover({ provider: 'modelgo' })
        assert.equal(mountModelGo.length, 18)
        assert.equal(mountModelGo[0].id, 'deepseek-flash')
        assert.deepEqual(mountModelGo[0].inputModalities, ['text', 'image'])
        const mountQiniu = await discover({ provider: 'qiniu' })
        assert.equal(mountQiniu.length, 18)
        assert.equal(server.requests.length, 0)

        // 2. Explicit fetch without any key falls back to the static catalog with zero network traffic.
        const keylessFenno = await discover({ provider: 'fenno', baseURL: server.baseURL })
        assert.equal(keylessFenno.length, 15)
        const keylessModelGo = await discover({ provider: 'modelgo', baseURL: server.baseURL })
        assert.equal(keylessModelGo.length, 18)
        const keylessQiniu = await discover({ provider: 'qiniu', baseURL: server.baseURL })
        assert.equal(keylessQiniu.length, 18)
        assert.equal(server.requests.length, 0)

        // 3. Explicit fetch with a typed API key calls GET /v1/models and enriches matching curated metadata.
        const liveFenno = await discover({ provider: 'fenno', baseURL: server.baseURL, apiKey: 'sk-typed-fn' })
        assert.equal(server.requests.length, 1)
        assert.equal(server.requests[0].url, '/v1/models')
        assert.equal(server.requests[0].authorization, 'Bearer sk-typed-fn')
        assert.deepEqual(liveFenno.find(model => model.id === 'deepseek-v4-1-flash'), {
          id: 'deepseek-v4-1-flash',
          name: 'DeepSeek V4.1 Flash',
          contextWindow: 1000000,
          maxTokens: 393216,
          inputModalities: ['text', 'image'],
        })

        const liveModelGo = await discover({ provider: 'modelgo', baseURL: server.baseURL, apiKey: 'sk-typed-mg' })
        assert.equal(server.requests.length, 2)
        assert.equal(server.requests[1].url, '/v1/models')
        assert.equal(server.requests[1].authorization, 'Bearer sk-typed-mg')
        const enrichedMg = liveModelGo.find(model => model.id === 'deepseek-flash')
        assert.deepEqual(enrichedMg, {
          id: 'deepseek-flash',
          name: 'DeepSeek V4.1 Flash',
          contextWindow: 1000000,
          maxTokens: 393216,
          inputModalities: ['text', 'image'],
        })
        const liveOnly = liveModelGo.find(model => model.id === 'live-only-model')
        assert.equal(liveOnly?.id, 'live-only-model')
        assert.equal(liveOnly?.name, 'Live Only Model')
        assert.equal(liveOnly?.contextWindow, 256000)

        // 4. Invalid API key surfaces a real discovery error instead of silently hiding auth failure.
        await assert.rejects(
          () => discover({ provider: 'qiniu', baseURL: server.baseURL, apiKey: 'sk-bad' }),
          error => error?.code === 'DISCOVERY_FAILED' && /401/.test(error.message),
        )

        // 5. Upstream catalog providers (e.g. openai) still stay on their static catalog even when baseURL is passed.
        const beforeOpenAi = server.requests.length
        const openAiModels = await discover({ provider: 'openai', baseURL: server.baseURL, apiKey: 'sk-openai' })
        assert.ok(openAiModels.length > 0)
        assert.equal(server.requests.length, beforeOpenAi)
      } finally {
        await runtimeWithoutEnv.dispose()
      }

      // 6. Native env/credential fallback triggers live /v1/models even before the provider profile is saved.
      const runtimeWithEnv = await mountPiAi(require, {
        credentials: { QINIU_API_KEY: 'sk-env-qiniu' },
      })
      try {
        const discover = runtimeWithEnv.getDiscovery()
        const beforeEnv = server.requests.length
        const liveQiniu = await discover({ provider: 'qiniu', baseURL: server.baseURL })
        assert.equal(server.requests.length, beforeEnv + 1)
        assert.equal(server.requests.at(-1)?.authorization, 'Bearer sk-env-qiniu')
        const enrichedQn = liveQiniu.find(model => model.id === 'deepseek/deepseek-v4.1-flash')
        assert.deepEqual(enrichedQn, {
          id: 'deepseek/deepseek-v4.1-flash',
          name: 'DeepSeek-V4.1-Flash',
          contextWindow: 1000000,
          maxTokens: 384000,
          inputModalities: ['text', 'image'],
        })
      } finally {
        await runtimeWithEnv.dispose()
      }
    } finally {
      await server.close()
    }
  })

  test(`${workspace}: Fenno, ModelGo, and Qiniu Cloud stream OpenAI-compatible chat completions with safe gateway defaults`, { skip }, async () => {
    const captured = []
    const server = createServer((req, res) => {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        captured.push({
          url: req.url,
          authorization: req.headers.authorization,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        })
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'pong' }, finish_reason: null }],
        })}\n\n`)
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(0, '127.0.0.1', resolveListen)
    })
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const baseURL = `http://127.0.0.1:${address.port}/v1`

    try {
      const runtime = await mountPiAi(require, {
        providers: {
          fenno: { apiKeyEnv: 'FENNO_API_KEY', baseURL },
          modelgo: { apiKeyEnv: 'MODELGO_API_KEY', baseURL },
          qiniu: { apiKeyEnv: 'QINIU_API_KEY', baseURL },
        },
        credentials: {
          FENNO_API_KEY: 'sk-fn-stream',
          MODELGO_API_KEY: 'sk-mg-stream',
          QINIU_API_KEY: 'sk-qn-stream',
        },
      })
      try {
        const adapter = runtime.getAdapter()
        const collectText = async options => {
          let text = ''
          for await (const chunk of adapter.stream(options)) {
            if (chunk.type === 'text-delta') text += chunk.text
          }
          return text
        }

        const baseMessages = [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }]
        assert.equal(await collectText({
          provider: 'fenno',
          model: 'gpt-6.2-sol',
          system: 'Be concise.',
          messages: baseMessages,
        }), 'pong')
        assert.equal(await collectText({
          provider: 'modelgo',
          model: 'deepseek-flash',
          system: 'Be concise.',
          messages: baseMessages,
        }), 'pong')
        assert.equal(await collectText({
          provider: 'modelgo',
          model: 'deepseek-flash',
          system: 'Be concise.',
          messages: baseMessages,
          reasoningEffort: 'high',
        }), 'pong')
        assert.equal(await collectText({
          provider: 'qiniu',
          model: 'deepseek/deepseek-v4.1-flash',
          system: 'Be concise.',
          messages: baseMessages,
        }), 'pong')

        assert.equal(captured.length, 4)
        assert.equal(captured[0].url, '/v1/chat/completions')
        assert.equal(captured[0].authorization, 'Bearer sk-fn-stream')
        assert.equal(captured[0].body.model, 'gpt-6.2-sol')
        assert.equal(Object.hasOwn(captured[0].body, 'store'), false)
        assert.equal(Object.hasOwn(captured[0].body, 'reasoning_effort'), false)
        assert.equal(captured[0].body.messages[0]?.role, 'system')

        assert.equal(captured[1].url, '/v1/chat/completions')
        assert.equal(captured[1].authorization, 'Bearer sk-mg-stream')
        assert.equal(captured[1].body.model, 'deepseek-flash')
        assert.equal(Object.hasOwn(captured[1].body, 'store'), false)
        assert.equal(Object.hasOwn(captured[1].body, 'reasoning_effort'), false)
        assert.equal(captured[1].body.messages[0]?.role, 'system')

        assert.equal(captured[2].body.reasoning_effort, 'high')
        assert.equal(Object.hasOwn(captured[2].body, 'store'), false)

        assert.equal(captured[3].url, '/v1/chat/completions')
        assert.equal(captured[3].authorization, 'Bearer sk-qn-stream')
        assert.equal(captured[3].body.model, 'deepseek/deepseek-v4.1-flash')
        assert.equal(Object.hasOwn(captured[3].body, 'store'), false)
        assert.equal(Object.hasOwn(captured[3].body, 'reasoning_effort'), false)
        assert.equal(captured[3].body.messages[0]?.role, 'system')
      } finally {
        await runtime.dispose()
      }
    } finally {
      await new Promise(resolveClose => server.close(resolveClose))
    }
  })

  test(`${workspace}: client UI patches pass defaultBaseURL to model discovery and localize Qiniu Cloud`, { skip }, () => {
    const settingsPkg = JSON.parse(readFileSync(settingsModelsManifest, 'utf8'))
    const settingsSource = readFileSync(join(dirname(settingsModelsManifest), settingsPkg.exports['./client'].default), 'utf8')
    assert.ok(
      settingsSource.includes('const probeBaseURL=stringAt(draft,`baseURL`)??stringAt(fallback,`baseURL`)??props.defaultBaseURL;'),
      'ProviderEditor must pass props.defaultBaseURL into probeBaseURL',
    )
    assert.ok(
      settingsSource.includes('row.entry.provider===`qiniu`&&row.entry.displayName===`Qiniu Cloud`?{...row,entry:{...row.entry,displayName:t(`qiniuProvider`)}}:row'),
      'ModelsSection must localize default Qiniu Cloud displayName while preserving custom names',
    )
    assert.ok(settingsSource.includes('deepSeekAccount:`DeepSeek 账号`,qiniuProvider:`七牛云`'), 'zh locale must label qiniu as 七牛云')
    for (const anchor of [
      'deepSeekAccount:`DeepSeek Account`,qiniuProvider:`Qiniu Cloud`',
      '"deepSeekAccount":`DeepSeekアカウント`,qiniuProvider:`Qiniu Cloud`',
      'deepSeekAccount:`Cuenta DeepSeek`,qiniuProvider:`Qiniu Cloud`',
      'deepSeekAccount:`Compte DeepSeek`,qiniuProvider:`Qiniu Cloud`',
      'deepSeekAccount:`DeepSeek-Konto`,qiniuProvider:`Qiniu Cloud`',
      workspace === 'dsh-plugin-desktop-beta'
        ? 'deepSeekAccount:`Аккаунт DeepSeek`,qiniuProvider:`Qiniu Cloud`'
        : 'deepSeekAccount:`DeepSeek Аккаунт`,qiniuProvider:`Qiniu Cloud`',
      'deepSeekAccount:`DeepSeek Conta`,qiniuProvider:`Qiniu Cloud`',
    ]) {
      assert.ok(settingsSource.includes(anchor), `ui-settings-models missing locale anchor: ${anchor}`)
    }

    const selectionPkg = JSON.parse(readFileSync(modelSelectionManifest, 'utf8'))
    const selectionSource = readFileSync(join(dirname(modelSelectionManifest), selectionPkg.exports['./client'].default), 'utf8')
    if (workspace === 'dsh-plugin-desktop-beta') {
      assert.ok(
        selectionSource.includes('group.id===`qiniu`&&group.name===`Qiniu Cloud`&&qiniuName!==void 0?{...group,name:qiniuName}:group')
          && selectionSource.includes('pickerGroups(state.groups,accountProviderName,qiniuProviderName)'),
        'ModelSelect must localize default Qiniu Cloud group headers',
      )
    } else {
      assert.ok(
        selectionSource.includes('group.id===`qiniu`&&group.name===`Qiniu Cloud`?qiniuProviderName:group.name'),
        'ModelSelect must localize default Qiniu Cloud group headers',
      )
    }
    assert.ok(
      selectionSource.includes('failure.id===`qiniu`&&failure.name===`Qiniu Cloud`?t(`provider.qiniu`):failure.name'),
      'ModelSelect and /model commands must localize default Qiniu Cloud failure headers',
    )
    assert.ok(
      workspace === 'dsh-plugin-desktop-beta'
        ? selectionSource.includes('pickerGroups(directory.groups,t(`provider.account`),t(`provider.qiniu`))')
        : selectionSource.includes('group.id===`qiniu`&&group.name===`Qiniu Cloud`?t(`provider.qiniu`):group.name'),
      '/model command rows must localize default Qiniu Cloud provider group labels',
    )
    assert.ok(selectionSource.includes('"provider.account":`DeepSeek 账号`,"provider.qiniu":`七牛云`'), 'zh model-selection locale must label qiniu as 七牛云')
    for (const anchor of [
      '"provider.account":`DeepSeek Account`,"provider.qiniu":`Qiniu Cloud`',
      '"provider.account":`DeepSeek アカウント`,"provider.qiniu":`Qiniu Cloud`',
      '"provider.account":`Cuenta DeepSeek`,"provider.qiniu":`Qiniu Cloud`',
      '"provider.account":`Compte DeepSeek`,"provider.qiniu":`Qiniu Cloud`',
      '"provider.account":`DeepSeek-Konto`,"provider.qiniu":`Qiniu Cloud`',
      workspace === 'dsh-plugin-desktop-beta'
        ? '"provider.account":`Аккаунт DeepSeek`,"provider.qiniu":`Qiniu Cloud`'
        : '"provider.account":`DeepSeek Аккаунт`,"provider.qiniu":`Qiniu Cloud`',
      '"provider.account":`DeepSeek Conta`,"provider.qiniu":`Qiniu Cloud`',
    ]) {
      assert.ok(selectionSource.includes(anchor), `ui-model-selection missing locale anchor: ${anchor}`)
    }
  })
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { searchKnowledge, buildKnowledgePrompt } from '../lib/dingtalk-bridge/knowledge.js'
import { knowledgeSearchQueries, normalizeKnowledgeQuestion } from '../lib/dingtalk-bridge/knowledge-context.js'
import { knowledgeConversationKey, normalizeKnowledgeConversations, senderPolicyKey } from '../lib/dingtalk-bridge/auto-reply-policy.js'
import { acknowledgementReply, COMPLETION_AUTO_ACK_TEXT, isAcknowledgementOnly, isFixedAutoAckCandidate, shouldClassifyAcknowledgement } from '../lib/dingtalk-bridge/auto-ack.js'
import { internalGroupAudience } from '../lib/dingtalk-bridge/group-audience.js'
import { existsSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { DingTalkBridgeService, buildSendArgs, composeReplyBody, detectMessageKind, isAtAllEvent, extractEventText, extractImageRefs, buildInstallArgs, isDuplicateSendFailure, looksLikeJsonEnvelope, looksLikeMissingCommand, sniffImageMediaType, stripImageMarkers, planReplyParts } from '../lib/dingtalk-bridge/service.js'
import { registerDingTalkBridgeHost } from '../lib/dingtalk-bridge/register.js'
import { buildSuggestPrompt, buildStreamOptions, cleanReply, generateAcknowledgementSuggestion, generateSuggestion, parseSuggestion } from '../lib/dingtalk-bridge/suggest.js'
import { createLineReader, describeFailure, parseLooseJson } from '../lib/dingtalk-bridge/dws.js'
import { extractTarGz, tarballUrl } from '../lib/dingtalk-bridge/dws-tar.js'

test('WorkHub owns the Bridge route only when enabled', () => {
  const effects = []
  const routes = []
  const calls = []
  class FakeService {
    constructor(ctx, config) { this.ctx = ctx; this.config = config }
    start() { calls.push('start'); return () => calls.push('stop') }
    handleHttp(ctx, req, res) { calls.push(['http', ctx, req, res]) }
  }
  const ctx = {
    webServer: { register(route) { routes.push(route); return () => calls.push('unregister') } },
    effect(fn, label) { effects.push({ fn, label }) },
  }
  const service = registerDingTalkBridgeHost(ctx, { enabled: true }, FakeService)
  assert.ok(service instanceof FakeService)
  assert.deepEqual(effects.map(item => item.label), [
    'workhub:dingtalk-bridge:service lifecycle', 'workhub:dingtalk-bridge:http routes',
  ])
  const stop = effects[0].fn()
  const unregister = effects[1].fn()
  assert.equal(routes[0].path, '/api/dingtalk-bridge')
  const req = {}, res = {}
  routes[0].handler(req, res)
  assert.deepEqual(calls, ['start', ['http', ctx, req, res]])
  unregister()
  stop()
  assert.deepEqual(calls.slice(-2), ['unregister', 'stop'])

  const disabledEffects = []
  const disabledCtx = { ...ctx, effect: (fn, label) => disabledEffects.push({ fn, label }) }
  assert.equal(registerDingTalkBridgeHost(disabledCtx, { enabled: false }, FakeService), null)
  assert.equal(disabledEffects.length, 0)
})

test('建议请求不发送 temperature，并保留宿主模型错误及取消原因', async () => {
  for (const kind of ['error', 'aborted', 'failure']) {
    const result = await generateSuggestion({
      selection: { provider: 'github-copilot', model: 'gpt-6.2-sol' },
      prompt: { system: 'test', user: 'test' },
      llm: {
        async *stream(options) {
          assert.equal(Object.hasOwn(options, 'temperature'), false)
          yield { type: 'finish', reason: { kind, failure: { message: `test ${kind}` } } }
        },
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.reason, `test ${kind}`)
  }
})

const home = await mkdtemp(join(tmpdir(), 'dingtalk-bridge-test-'))
process.env.DSH_HOME = home
test.after(async () => {
  // 后台任务可能还在写临时目录，重试几次再放弃清理。
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(home, { recursive: true, force: true })
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 60))
    }
  }
})

async function knowledgeFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dingtalk-knowledge-')))
  t.after(() => rm(root, { force: true, recursive: true }))
  for (const name of ['shared', 'internal']) await mkdir(join(root, name))
  await writeFile(join(root, 'shared', '交付说明.md'), '# 交付说明\n\n## 退款流程\n标准退款时限为五个工作日。')
  await writeFile(join(root, 'internal', 'private.md'), '退款流程和退款时限 PRIVATE_FIXTURE')
  return root
}

const knowledgeSkip = { skip: process.platform === 'win32' }

test('钉钉历史检索按任务标题全量翻页并披露完整性', async () => {
  const service = new DingTalkBridgeService(null, { dwsPath: 'fixture-dws' })
  const record = { profile: 'corp:user', kind: 'dm', senderId: 'sender', messageId: 'current',
    text: '[BUG] 周年庆版本+8台设备推送验证\ndingtalk://dingtalkclient/action/open_platform_link?task=123' }
  let response = { complete: true, hasMore: false, failedCount: 0, truncated: false, partial: false, messages: [
    { messageId: 'current', text: '[BUG] 周年庆版本+8台设备推送验证', sender: 'Iris', timestamp: 1000 },
    { messageId: 'older', text: '已讨论[BUG] 周年庆版本+8台设备推送验证安排', sender: '同事', timestamp: 2000 },
  ] }
  let argsSeen
  service.runChatSearch = async args => { argsSeen = args; return { code: 0, stdout: JSON.stringify(response) } }
  const complete = await service.searchRelatedChatHistory(record)
  assert.equal(complete.complete, true)
  assert.equal(complete.messages.length, 1)
  assert.equal(complete.messages[0].messageId, 'older')
  assert.ok(argsSeen.includes('--all-time') && argsSeen.includes('--page-all'))
  assert.ok(argsSeen.includes('--profile') && argsSeen.includes(record.profile))
  assert.ok(argsSeen.includes('[BUG] 周年庆版本+8台设备推送验证'))
  response = { ...response, complete: false, hasMore: true, partial: true }
  assert.equal((await service.searchRelatedChatHistory(record)).complete, false)
})

test('长钉钉任务通知先剥离重复深链，再按可读任务标题检索', knowledgeSkip, async (t) => {
  const root = await knowledgeFixture(t)
  await writeFile(join(root, 'shared', '周年庆任务.md'), '周年庆版本+8台设备推送验证安排于12月4日开始。')
  const link = `dingtalk://dingtalkclient/action/open_platform_link?pcLink=${'x'.repeat(760)}`
  const incoming = `@冯帅 Fate Feng\n该任务明天启动开发，请及时安排。\n[BUG] 周年庆版本+8台设备推送验证\nOS 专项\nDec 4 11:44\n${link}\n${link}`
  assert.ok(incoming.length > 1000)
  const normalized = normalizeKnowledgeQuestion(incoming)
  assert.ok(normalized.length < 1000)
  assert.match(normalized, /周年庆版本\+8台设备推送验证/u)
  assert.doesNotMatch(normalized, /dingtalk:\/\//u)
  assert.ok(knowledgeSearchQueries(incoming).some(query => query.includes('周年庆版本+8台设备推送验证')))
  const indexed = await searchKnowledge({ root, wholeLibrary: true, question: incoming })
  assert.equal(indexed.status, 'ready')
  assert.ok(indexed.sources.some(source => source.title === '周年庆任务'))
})

test('知识回复提示把聊天消息作为可引用证据而非已完成事实', () => {
  const prompt = buildKnowledgePrompt('任务进度？', [{ id: 'C1', sourceType: 'dingtalk-history',
    title: '钉钉聊天记录 · 同事', section: '2026-12-03T03:44:00.000Z', at: Date.now(),
    conversationTitle: '项目私聊', text: '对方说计划明天开始，但没有确认完成。' }],
  [{ id: 'Q1', text: '任务进度', candidates: ['C1'] }], { chatHistoryComplete: false })
  assert.match(prompt.system, /do not treat them as proof that an external action was completed/u)
  assert.match(prompt.system, /needsHuman=true/u)
  const user = JSON.parse(prompt.user)
  assert.equal(user.chatHistoryComplete, false)
  assert.equal(user.sources[0].sourceType, 'dingtalk-history')
  assert.equal(user.sources[0].conversationTitle, '项目私聊')
})

test('全库检索包含根目录与新增子目录，更新和删除立即生效，排除秘密和链接', knowledgeSkip, async (t) => {
  const root = await knowledgeFixture(t)
  const rootDoc = join(root, '根目录.md')
  const extra = join(root, 'added', 'deep')
  await mkdir(extra, { recursive: true })
  const extraDoc = join(extra, '无线方案.txt')
  await writeFile(rootDoc, '媒体音量通过内部系统接口调整；不是模拟点击。')
  await writeFile(extraDoc, 'Wi-Fi 开关通过系统服务的 enableWifi 接口控制。')
  await writeFile(join(root, 'keys.md'), '音量通过 API 调整。\napi_key=SECRET_VALUE_EXAMPLE123486')
  await symlink('/etc', join(root, 'external'))
  await symlink(rootDoc, join(root, 'duplicate.md'))
  const query = () => searchKnowledge({ root, wholeLibrary: true, question: '手机音量、打开/关闭 Wi-Fi 是通过哪种方案？' })
  const first = await query()
  assert.equal(first.status, 'ready')
  assert.equal(first.questions.length, 2)
  assert.ok(first.sources.some(s => s.title === '根目录'))
  assert.ok(first.sources.some(s => s.title === '无线方案'))
  assert.ok(first.sources.every(s => !/SECRET_VALUE|duplicate/.test(s.text + s.title)))
  await writeFile(extraDoc, 'Wi-Fi 开关由修订后的 WifiSystemService 处理。')
  await rm(rootDoc)
  const next = await query()
  assert.ok(next.sources.some(s => s.text.includes('WifiSystemService')))
  assert.ok(next.sources.every(s => !s.text.includes('enableWifi') && s.title !== '根目录'))
  assert.equal((await searchKnowledge({ root: join(root, 'missing'), wholeLibrary: true, question: '音量' })).status, 'knowledge-incomplete')
})

test('全库模式强制所有生成先查；逐问题校验、无充分依据不发、手动生成不发', knowledgeSkip, async (t) => {
  const root = await knowledgeFixture(t)
  await writeFile(join(root, '音量说明.md'), '音量直接通过系统接口设置。')
  await writeFile(join(root, '开关说明.md'), 'Wi-Fi 开关通过服务 enableWifi 设置。')
  await writeFile(join(root, '开关历史.md'), 'Wi-Fi 开关旧版实现记录：曾使用旧方法。')
  const selection = { provider: 'fixture', model: 'text' }
  let calls = 0
  let scenario = 'valid'
  const ctx = { get(name) {
    if (name === 'agentDefaultModel') return { currentSelection: () => selection }
    if (name === 'llm') return { async *stream(options) {
      assert.equal(options.provider, 'github-copilot')
       assert.equal(options.model, 'gpt-6-luna')
      assert.equal(Object.hasOwn(options, 'temperature'), false)
      calls++
      const { questions, sources } = JSON.parse(options.messages[0].content[0].text)
      assert.equal(questions.length, 2)
      assert.ok(sources.length && sources.every(s => Object.keys(s).length === 2))
      const coverage = questions.map(q => ({ id: q.id, status: 'supported', citationIds: q.candidates.slice(0, 1) }))
      if (scenario === 'partial') coverage[1] = { id: 'Q2', status: 'missing', citationIds: [] }
      if (scenario === 'conflict') coverage[1] = { id: 'Q2', status: 'conflict', citationIds: questions[1].candidates.slice(0, 2) }
      if (scenario === 'invalid') coverage[1].citationIds = ['D999']
      if (scenario === 'missing') for (const row of coverage) Object.assign(row, { status: 'missing', citationIds: [] })
      yield { type: 'text-delta', text: JSON.stringify({ reply: scenario === 'valid' ? '两项都通过系统接口实现。' : '', complete: scenario === 'valid', needsHuman: false, confidence: 1, coverage }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
    return null
  } }
  const service = new DingTalkBridgeService(ctx, { knowledgeWholeLibrary: true, knowledgeEnabled: false,
    knowledgeRoot: root, knowledgeApprovedModel: 'github-copilot/gpt-6-luna', autoReply: true, autoSuggest: true })
  service.saveState = async () => {}
  service.deliver = () => assert.fail('真实发送未获授权')
  const message = { id: 'whole', kind: 'dm', senderId: 'fixture', profile: 'corp:fixture', text: '音量、Wi-Fi 怎么实现？', at: Date.now() }
  service.state.messages.push(message)
  assert.equal(service.config.knowledgeEnabled, true)
  assert.equal(service.config.knowledgeDirectories.length, 0)
  for (const [mode, status] of Object.entries({ partial: 'partial-evidence', conflict: 'conflicting-evidence', invalid: 'invalid-model-output', missing: 'no-evidence' })) {
    scenario = mode
    await service.refreshSuggestion(message.id)
    assert.equal(message.suggestion.knowledgeStatus, status)
    assert.equal(message.suggestion.text, '')
    assert.equal(message.autoReplyDecision.code, status)
  }
  scenario = 'valid'
  await service.refreshSuggestion(message.id, { manual: true })
  assert.equal(message.suggestion.knowledgeStatus, 'draft')
  assert.equal(message.autoReplyDecision.code, 'manual')
  assert.equal(calls, 6, 'invalid citations got one bounded repair attempt')
  await service.refreshSuggestion(message.id)
  assert.equal(message.autoReplyDecision.code, 'conversation-not-approved')
  service.config.knowledgeApprovedModel = 'wrong/model'
  await service.refreshSuggestion(message.id, { manual: true })
  assert.equal(message.suggestion.knowledgeStatus, 'model-not-approved')
  assert.equal(calls, 7)
})

test('任务提醒使用可追溯钉钉聊天证据；历史不完整时阻止自动发送', knowledgeSkip, async (t) => {
  const root = await knowledgeFixture(t)
  await writeFile(join(root, 'shared', '周年庆任务.md'), '周年庆版本的八台设备推送验证安排在12月4日开始。')
  let history = { complete: true, queries: ['[BUG] 周年庆版本+8台设备推送验证'], messages: [{
    sourceType: 'dingtalk-history', title: '钉钉聊天记录 · 同事', section: '2026-12-02T03:00:00.000Z',
    conversationTitle: 'OS 专项', messageId: 'old-message', at: Date.parse('2026-12-02T03:00:00Z'),
    text: '已确认测试设备到位，OTA 验证计划明天开始。',
  }] }
  let deliveries = 0
  const ctx = { get(name) {
    if (name !== 'llm') return null
    return { async *stream(options) {
      const { questions, sources, chatHistoryComplete } = JSON.parse(options.messages[0].content[0].text)
      assert.equal(chatHistoryComplete, history.complete)
      const evidence = sources.find(source => source.sourceType?.startsWith('dingtalk-'))
      assert.ok(evidence, 'task notification and matched history must be model-visible sources')
      const coverage = questions.map(question => ({ id: question.id, status: 'supported', citationIds: [evidence.id] }))
      yield { type: 'text-delta', text: JSON.stringify({ reply: '收到，我会按安排跟进。', complete: true, needsHuman: false, confidence: 0.99, coverage }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } }
  const service = new DingTalkBridgeService(ctx, { knowledgeWholeLibrary: true, knowledgeRoot: root,
    knowledgeApprovedModel: 'github-copilot/gpt-6-luna', knowledgeAutoReplyCorpId: 'corp',
    allowUnverifiedAutoReply: true, autoReply: true, minConfidence: 0.95 })
  service.state.profiles = [{ profile: 'corp:user', corpId: 'corp', status: 'active' }]
  service.searchRelatedChatHistory = async () => history
  service.saveState = async () => {}
  service.deliver = async (record, text, options) => {
    deliveries++
    record.reply = { ok: true, auto: options.auto, text }
    record.status = 'replied'
    return true
  }
  const makeMessage = id => ({ id, messageId: `${id}-remote`, kind: 'dm', sender: '同事', senderId: 'sender',
    profile: 'corp:user', conversationId: `chat-${id}`, text: '@冯帅\n该任务明天启动开发，请及时安排。\n[BUG] 周年庆版本+8台设备推送验证\n' +
      'dingtalk://dingtalkclient/action/open_platform_link?pcLink=task', at: Date.now(), receivedAt: Date.now(), status: 'received' })
  const complete = makeMessage('complete-history')
  service.state.messages.push(complete)
  await service.refreshSuggestion(complete.id)
  assert.equal(complete.suggestion.knowledgeStatus, 'draft')
  assert.equal(complete.suggestion.citations[0].sourceType, 'dingtalk-history')
  assert.equal(complete.suggestion.historySearchComplete, true)
  assert.equal(complete.reply.auto, true)
  assert.equal(deliveries, 1)

  history = { ...history, complete: false }
  const partial = makeMessage('partial-history')
  service.state.messages.push(partial)
  await service.refreshSuggestion(partial.id)
  assert.equal(partial.suggestion.needsHuman, true)
  assert.match(partial.suggestion.reason, /历史检索不完整/u)
  assert.equal(partial.autoReplyDecision.code, 'chat-history-incomplete')
  assert.equal(deliveries, 1, 'incomplete history must never auto-send a history-based summary')

  history = { complete: true, queries: ['[BUG] 周年庆版本+8台设备推送验证'], messages: [] }
  const currentOnly = makeMessage('current-only')
  service.state.messages.push(currentOnly)
  await service.refreshSuggestion(currentOnly.id)
  assert.equal(currentOnly.suggestion.citations[0].sourceType, 'dingtalk-current')
  assert.equal(currentOnly.reply.auto, true, 'a brief acknowledgement may be grounded in the incoming notice itself')
  assert.equal(deliveries, 2)
})

test('文档检索仅访问白名单，拒绝越界、符号链接、硬链接与隐藏文件', knowledgeSkip, async (t) => {
  const root = await knowledgeFixture(t)
  await symlink(join(root, 'internal'), join(root, 'shared', 'escape'))
  await symlink(join(root, 'internal', 'private.md'), join(root, 'shared', 'escape.md'))
  await link(join(root, 'internal', 'private.md'), join(root, 'shared', 'hardlink.md'))
  await writeFile(join(root, 'shared', '.hidden.md'), '退款流程和退款时限 HIDDEN_FIXTURE')
  const input = { root, question: '请问退款流程和退款时限？' }
  assert.deepEqual(await searchKnowledge({ ...input, directories: ['.', '../', '/etc', 'shared/escape'] }), [])
  const found = await searchKnowledge({ ...input, directories: ['shared'] })
  assert.deepEqual(found, [{ id: 'D1', title: '交付说明', section: '退款流程', text: '标准退款时限为五个工作日。' }])
})

test('文档草稿只在明确授权的模型上生成，拒绝无依据草稿且不自动发送', knowledgeSkip, async (t) => {
  const root = await knowledgeFixture(t)
  let calls = 0
  let finish = { kind: 'stop' }
  let response = { reply: '退款时限是五个工作日。', confidence: 1, citationIds: ['D1'] }
  const config = { autoSuggest: false, autoReply: true, knowledgeEnabled: true, knowledgeRoot: root, knowledgeDirectories: ['shared'],
    knowledgeApprovedModel: 'copilot/chatgpt6.2-sol' }
  const selection = { provider: 'github-copilot', model: 'gpt-6.2-sol' }
  const ctx = { get(name) {
    if (name === 'agentDefaultModel') return { currentSelection: () => selection }
    if (name === 'llm') return { async *stream(options) {
      assert.equal(options.provider, 'github-copilot')
       assert.equal(options.model, 'gpt-6-luna')
      assert.equal(Object.hasOwn(options, 'temperature'), false)
      calls++
      const payload = options.messages[0].content[0].text
      assert.match(payload, /五个工作日/u)
      assert.doesNotMatch(payload, /PRIVATE_FIXTURE|交付说明/u)
      yield { type: 'text-delta', text: JSON.stringify(response) }
      yield { type: 'finish', reason: finish }
    } }
  } }
  const service = new DingTalkBridgeService(ctx, config)
  service.saveState = async () => {}
  service.state.autoReply = true
  const message = { id: 'fixture', text: '退款流程和退款时限？', at: Date.now() }
  service.state.messages.push(message)
  await service.refreshSuggestion(message.id)
  assert.equal(message.suggestion.knowledgeStatus, 'model-not-approved')
  assert.equal(calls, 0)
  service.config.knowledgeApprovedModel = 'github-copilot/gpt-6-luna'
  service.config.knowledgeDirectories = []
  await service.refreshSuggestion(message.id)
  assert.equal(message.suggestion.knowledgeStatus, 'no-directories')
  assert.equal(calls, 0)
  service.config.knowledgeDirectories = ['shared']
  message.text = '如何部署发布服务？'
  await service.refreshSuggestion(message.id)
  assert.equal(message.suggestion.knowledgeStatus, 'no-evidence')
  assert.equal(calls, 0)
  message.text = '退款流程和退款时限？'
  assert.equal(service.canAutoReply(message), false)
  assert.equal(await service.deliver(message, 'do not send', { auto: true }), false)
  service.deliver = () => assert.fail('文档草稿不能自动发送')
  await service.refreshSuggestion(message.id)
  assert.equal(message.status, 'suggested')
  assert.equal(message.suggestion.needsHuman, true)
  assert.deepEqual(message.suggestion.citations, [{ title: '交付说明', section: '退款流程' }])
  response = { ...response, citationIds: ['D999'] }
  await service.refreshSuggestion(message.id)
  assert.equal(message.suggestion.text, '')
  assert.equal(message.suggestion.knowledgeStatus, 'no-grounded-reply')
  finish = { kind: 'error', failure: { message: 'sensitive echo' } }
  await service.refreshSuggestion(message.id)
  assert.equal(message.suggestion.knowledgeStatus, 'model-error')
  assert.equal(message.suggestion.reason, '')
  assert.equal(calls, 3)

  Object.assign(message, { kind: 'group', conversationId: 'g1', senderId: 'u1', profile: 'p1', autoCancelled: false })
  service.state.autoReplyAt = 0
  service.config.knowledgeAutoReplyConversations = normalizeKnowledgeConversations(['["p1","group","g1"]'])
  finish = { kind: 'stop' }
  let sent = 0
  service.runReplyCommand = async (args) => {
    sent++
    assert.ok(args.includes('p1'))
    assert.ok(args.includes('g1'))
    assert.ok(args.includes('退款时限是五个工作日。') || args.some(arg => arg.includes('退款时限是五个工作日。')))
    assert.ok(!args.some(arg => arg.includes('交付说明')))
    return { code: 0, stdout: '{}', stderr: '' }
  }
  service.deliver = DingTalkBridgeService.prototype.deliver.bind(service)
  for (const payload of [
    { confidence: 0.71, needsHuman: false, citationIds: ['D1'] },
    { confidence: 1, needsHuman: true, citationIds: ['D1'] },
    { confidence: 1, citationIds: ['D1'] },
    { confidence: 1, needsHuman: false, citationIds: ['D999'] },
  ]) {
    response = { reply: '退款时限是五个工作日。', ...payload }
    await service.refreshSuggestion(message.id)
    assert.equal(sent, 0)
  }
  response = { reply: '退款时限是五个工作日。', confidence: 0.72, needsHuman: false, citationIds: ['D1'] }
  await service.refreshSuggestion(message.id, { manual: true })
  assert.equal(sent, 0)
  message.conversationId = 'g2'
  await service.refreshSuggestion(message.id)
  assert.equal(sent, 0)
  message.conversationId = 'g1'
  await service.refreshSuggestion(message.id)
  assert.equal(sent, 1)
  assert.equal(message.status, 'auto-replied')
  assert.deepEqual(message.reply.analysisSource, { kind: 'knowledge', contextCount: 0, imageCount: 0,
    citations: [{ title: '交付说明', section: '退款流程' }] })
})

test('文档组织模式只在精确通讯录核验通过后发给内部员工', knowledgeSkip, async (t) => {
  const root = await knowledgeFixture(t)
  const ctx = makeCtx({ llmText: '{"reply":"时限为五个工作日。","confidence":0.99,"needsHuman":false,"citationIds":["D1"]}' })
  const service = new DingTalkBridgeService(ctx, { autoReply: true, minConfidence: 0.95, knowledgeEnabled: true,
    knowledgeRoot: root, knowledgeDirectories: ['shared'], knowledgeApprovedModel: 'github-copilot/gpt-6-luna',
    suggestProvider: 'mock', suggestModel: 'mock-model', knowledgeAutoReplyCorpId: 'corp-a',
    knowledgeAutoReplyConversations: ['["p-a","group","g"]'] })
  service.state.profiles = [{ profile: 'p-a', corpId: 'corp-a', status: 'active' }, { profile: 'p-b', corpId: 'corp-b', status: 'active' }]
  service.state.autoReplyAt = 0
  service.saveState = async () => {}
  const lookups = []
  const sent = []
  service.lookupKnowledgeEmployee = async (profile, id) => {
    lookups.push([profile, id])
    if (id === 'error') throw Error('directory unavailable')
    return id === 'employee'
  }
  service.runReplyCommand = async (args) => { sent.push(args); return { code: 0, stdout: '{}', stderr: '' } }
  async function generate(id, options = {}, manual = false) {
    const item = { id, kind: 'dm', senderId: id, profile: 'p-a', text: '退款流程和退款时限？', at: Date.now(), ...options }
    service.state.messages.push(item)
    await service.refreshSuggestion(id, { manual })
    return item
  }
  assert.equal((await generate('employee', {}, true)).autoReplyDecision.code, 'manual')
  service.state.messages.length = 0
  assert.equal((await generate('external')).autoReplyDecision.code, 'organization-member-unverified')
  assert.equal((await generate('error')).autoReplyDecision.code, 'organization-member-unverified')
  assert.equal((await generate('other-org', { profile: 'p-b' })).autoReplyDecision.code, 'conversation-not-approved')
  assert.equal((await generate('group', { kind: 'group', senderId: 'employee', conversationId: 'g' })).autoReplyDecision.code, 'conversation-not-approved')
  assert.equal(sent.length, 0)
  assert.equal((await generate('employee')).status, 'auto-replied')
  assert.equal(sent.length, 1)
  assert.deepEqual(lookups, [['p-a', 'external'], ['p-a', 'error'], ['p-a', 'employee']])
  const group = { kind: 'group', groupMention: true, conversationId: 'g', senderId: 'employee' }
  service.readKnowledgeGroupAudience = async () => ['employee', 'external']
  assert.equal((await generate('mixed-group', group)).autoReplyDecision.code, 'organization-group-unverified')
  let rosterReads = 0
  service.readKnowledgeGroupAudience = async () => ++rosterReads === 1 ? ['employee'] : ['external']
  assert.equal((await generate('changed-group', group)).autoReplyDecision.code, 'organization-group-unverified')
  assert.equal(sent.length, 1)
  service.readKnowledgeGroupAudience = async () => ['employee']
  const reply = await generate('internal-group', group)
  assert.equal(reply.status, 'auto-replied')
  assert.equal(sent.length, 2)
  assert.ok(sent[1].includes('g'))
  assert.ok(sent[1].includes('--at-open-dingtalk-ids'))
  assert.equal(service.knowledgeAutoReplyAllowed({ ...reply, conversationId: 'g-other' }), false)
})

test('群核验拒绝外组织、缺页、机器人、成员数不符及错会话', () => {
  const identity = { corpId: 'corp', conversationId: 'group', senderId: 'sender' }
  const group = { corpId: 'corp', openConversationId: 'group', singleChat: false, memberCount: 2 }
  const info = { success: true, result: { conversationInfo: group } }
  const roster = { conversationId: 'group', complete: true, partial: false, hasMore: false, failedCount: 0, failures: [],
    users: [{ openDingtalkId: 'sender' }, { openDingtalkId: 'other' }], bots: [], counts: { users: 2, bots: 0, total: 2 },
    buckets: { users: { complete: true, partial: false, hasMore: false, count: 2 }, bots: { complete: true, count: 0 } } }
  assert.deepEqual(internalGroupAudience(info, roster, identity), ['other', 'sender'])
  for (const override of [{ hasMore: true }, { complete: false }, { bots: [{}] }, { conversationId: 'wrong' }, { users: [roster.users[0], roster.users[0]] }]) {
    assert.equal(internalGroupAudience(info, { ...roster, ...override }, identity), null)
  }
  assert.equal(internalGroupAudience(info, roster, { ...identity, senderId: 'not-in-group' }), null)
  assert.equal(internalGroupAudience(info, roster, { ...identity, corpId: 'wrong' }), null)
  group.memberCount = 3
  assert.equal(internalGroupAudience(info, roster, identity), null)
})

async function useFreshHome() {
  const dir = await mkdtemp(join(home, 'h-'))
  process.env.DSH_HOME = dir
  return dir
}

function makeCtx({ rejection, llmText } = {}) {
  return {
    get(name) {
      if (name === 'connection') {
        return {
          requestRejection: () => (typeof rejection === 'function' ? rejection() : rejection),
        }
      }
      if (name === 'llm' && llmText !== undefined) {
        return {
          async resolveModelInfo(provider, model) {
            assert.equal(provider, 'github-copilot')
            assert.equal(model, 'gpt-6-luna')
            return {}
          },
          async *stream(options) {
            assert.equal(options.provider, 'github-copilot')
            assert.equal(options.model, 'gpt-6-luna')
            assert.equal(Object.hasOwn(options, 'temperature'), false)
            yield { type: 'text-delta', text: llmText }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      }
      if (name === 'agentDefaultModel' && llmText !== undefined) {
        return { currentSelection: () => ({ provider: 'mock', model: 'mock-1' }) }
      }
      return null
    },
  }
}

function makeRes() {
  return {
    statusCode: 0,
    headers: null,
    body: '',
    chunked: false,
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
      return this
    },
    write(chunk) {
      this.chunked = true
      this.body += chunk
      return true
    },
    end(chunk) {
      if (typeof chunk === 'string') this.body += chunk
      return this
    },
    on() {
      return this
    },
  }
}

function makeReq({ method = 'GET', url = '/', body = '' } = {}) {
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      if (body !== '') yield Buffer.from(body)
    },
  }
}

function dmEvent(overrides = {}) {
  return {
    type: 'user_im_message_receive_o2o_all',
    event_id: 'evt-1',
    message_id: 'msg-1',
    sender: '张三',
    sender_open_dingtalk_id: 'open-zhangsan',
    conversation_id: 'cid-dm-1',
    content: '在吗？帮忙看下昨天的周报',
    create_time: Date.now(),
    ...overrides,
  }
}

// ------------------------------------------------------------------ dws helpers

test('parseLooseJson 从日志中截取 JSON', () => {
  assert.deepEqual(parseLooseJson('info: start\n{"a":1}\n'), { a: 1 })
  assert.equal(parseLooseJson('no json here'), null)
  assert.equal(parseLooseJson('{broken'), null)
})

test('createLineReader 按行切分并 flush 尾部', () => {
  const seen = []
  const reader = createLineReader((line) => seen.push(line))
  reader.push('{"a":1}\n{"b":')
  reader.push('2}\r\n\n')
  reader.flush()
  assert.deepEqual(seen, ['{"a":1}', '{"b":2}'])
})

test('createLineReader 尾部残余也会被 flush', () => {
  const seen = []
  const reader = createLineReader((line) => seen.push(line))
  reader.push('{"a":1}')
  reader.flush()
  assert.deepEqual(seen, ['{"a":1}'])
})

test('describeFailure 优先给出可读错误', () => {
  assert.equal(describeFailure({ code: 1, stdout: '{"ok":false,"error":{"message":"boom"}}', stderr: '' }), 'boom')
  assert.equal(describeFailure({ code: 7, stdout: '', stderr: 'network down' }), 'network down')
  assert.match(describeFailure({ code: 2, stdout: '', stderr: '' }), /退出码 2/)
})

// ------------------------------------------------------------------ 事件解析

test('extractEventText 支持字符串 / 对象 / JSON 字符串', () => {
  assert.equal(extractEventText({ content: '你好' }), '你好')
  assert.equal(extractEventText({ content: { text: '对象内容' } }), '对象内容')
  assert.equal(extractEventText({ content: '{"text":"内嵌JSON"}' }), '内嵌JSON')
  assert.equal(extractEventText({ content: '  多行\n文本  ' }), '多行\n文本')
  assert.equal(extractEventText({ content: '', msgtype: 'picture' }), '[picture 消息]')
  assert.equal(extractEventText({}), '')
})

test('detectMessageKind 区分私信与群 @', () => {
  assert.equal(detectMessageKind({ type: 'user_im_message_receive_o2o_all' }), 'dm')
  assert.equal(detectMessageKind({ type: 'user_im_message_receive_at' }), 'group')
  assert.equal(detectMessageKind({ type: 'user_im_message_receive_at', conversation_title: '产品群' }), 'group')
  assert.equal(detectMessageKind({ conversation_type: '2' }), 'group')
})

test('isAtAllEvent 只认明确的全员提及标记', () => {
  assert.equal(isAtAllEvent({ content: '@所有人 请查看' }), true)
  assert.equal(isAtAllEvent({ content: '@all review this' }), true)
  assert.equal(isAtAllEvent({ content: '<at userId="all">全体成员</at> 通知' }), true)
  assert.equal(isAtAllEvent({ is_at_all: true, content: '今晚开会' }), true)
  assert.equal(isAtAllEvent({ content: '请把结果通知所有人' }), false)
  assert.equal(isAtAllEvent({ content: '普通群消息' }), false)
})

test('监听事件键包含可选的全群消息源以识别 @all', () => {
  const service = new DingTalkBridgeService(makeCtx(), { listenDirect: true, listenGroupAt: true, listenGroupAll: true })
  assert.deepEqual(service.listenerEventKeys(), [
    'user_im_message_receive_o2o_all', 'user_im_message_receive_at', 'user_im_message_receive_group_all',
  ])
  assert.deepEqual(new DingTalkBridgeService(makeCtx(), { listenDirect: false, listenGroupAt: false, listenGroupAll: true }).listenerEventKeys(), [
    'user_im_message_receive_group_all',
  ])
})

// ------------------------------------------------------------------ 建议回复解析

test('parseSuggestion 解析标准 JSON', () => {
  const result = parseSuggestion('{"reply":"收到，我下午看","confidence":0.86,"needsHuman":false,"reason":"常见请求"}')
  assert.equal(result.ok, true)
  assert.equal(result.reply, '收到，我下午看')
  assert.equal(result.confidence, 0.86)
  assert.equal(result.needsHuman, false)
  assert.equal(result.format, 'json')
})

test('parseSuggestion 兼容代码块与中文引号', () => {
  const result = parseSuggestion('```json\n{"reply":"好的 👌","confidence":"0.9"}\n```')
  assert.equal(result.reply, '好的 👌')
  assert.equal(result.confidence, 0.9)
})

test('parseSuggestion 非 JSON 输出降级为草稿并要求人工确认', () => {
  const result = parseSuggestion('回复：我稍后回复你')
  assert.equal(result.ok, true)
  assert.equal(result.reply, '我稍后回复你')
  assert.equal(result.needsHuman, true)
  assert.equal(result.format, 'text')
})

test('parseSuggestion 空输出标记失败', () => {
  const result = parseSuggestion('   ')
  assert.equal(result.ok, false)
  assert.equal(result.reply, '')
  assert.equal(result.needsHuman, true)
})

test('cleanReply 去掉前缀与包裹引号', () => {
  assert.equal(cleanReply('回复：稍等'), '稍等')
  assert.equal(cleanReply('"好的"'), '好的')
  assert.equal(cleanReply('```\n行内代码\n```'), '行内代码')
})

test('buildSuggestPrompt 携带来源、发送人与上下文', () => {
  const prompt = buildSuggestPrompt({
    record: {
      kind: 'group',
      conversationTitle: '产品讨论群',
      sender: '李四',
      text: '这个需求什么时候能上线？',
      at: new Date('2026-11-13T10:30:00+08:00').getTime(),
    },
    history: [
      { direction: 'in', sender: '李四', text: '排期确认了吗', at: 1 },
      { direction: 'out', text: '今天会给结论', at: 2 },
    ],
    selfName: '张三',
  })
  assert.match(prompt.system, /张三/)
  assert.match(prompt.user, /群聊「产品讨论群」/)
  assert.match(prompt.user, /【发送人】李四/)
  assert.match(prompt.user, /- 李四：排期确认了吗/)
  assert.match(prompt.user, /- 张三：今天会给结论/)
  assert.match(prompt.user, /这个需求什么时候能上线？/)
  assert.match(prompt.user, /请直接输出 JSON/)
})

// ------------------------------------------------------------------ 发送参数

test('buildSendArgs 群聊走 --group 并带幂等键', () => {
  const args = buildSendArgs({
    record: { id: 'evt-9', kind: 'group', conversationId: 'cid-group-1', profile: 'corp:user' },
    body: '收到',
    auto: false,
  })
  assert.deepEqual(args.slice(0, 3), ['chat', '+messages-send', '--as'])
  assert.equal(args[args.indexOf('--group') + 1], 'cid-group-1')
  assert.equal(args[args.indexOf('--text') + 1], '收到')
  assert.equal(args[args.indexOf('--idempotency-key') + 1], 'dsh-dingtalk-evt-9')
  assert.ok(args.includes('--ai-tag'))
  assert.ok(!args.includes('--ai-tag=false'))
  assert.ok(args.includes('--yes'), '非交互环境必须显式确认，否则 dws 会 confirmation_required')
  assert.ok(!args.includes('--dry-run'))
  assert.equal(args[args.indexOf('--profile') + 1], 'corp:user')
  assert.ok(!args.includes('--open-dingtalk-id'))
})

test('buildSendArgs 演练模式用 --dry-run 替代 --yes', () => {
  const args = buildSendArgs({
    record: { id: 'evt-11', kind: 'dm', senderId: 'open-li' },
    body: '好的',
    auto: true,
    dryRun: true,
  })
  assert.ok(args.includes('--dry-run'))
  assert.ok(!args.includes('--yes'))
})

test('buildSendArgs 私信走 --open-dingtalk-id 且所有 WorkHub 发送保留 AI 角标', () => {
  const args = buildSendArgs({
    record: { id: 'evt-10', kind: 'dm', senderId: 'open-li' },
    body: '好的',
    auto: true,
  })
  assert.equal(args[args.indexOf('--open-dingtalk-id') + 1], 'open-li')
  assert.ok(args.includes('--ai-tag'))
  assert.ok(!args.includes('--ai-tag=false'))
  assert.ok(!args.includes('--group'))
})

// ------------------------------------------------------------------ 服务状态

test('ingest 记录消息源并按事件 id 去重', async () => {
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false })
  service.ingest('profile-1', dmEvent())
  service.ingest('profile-1', dmEvent())

  const snapshot = service.snapshot()
  assert.equal(snapshot.messages.length, 1)
  const message = snapshot.messages[0]
  assert.equal(message.kind, 'dm')
  assert.equal(message.sender, '张三')
  assert.equal(message.sourceKey, 'dm:open-zhangsan')
  assert.match(message.text, /周报/)
  assert.equal(snapshot.sources.length, 1)
  assert.equal(snapshot.sources[0].count, 1)
  assert.equal(snapshot.pendingCount, 0)
})

test('group_all 监听只把明确 @all 的群消息放入收件箱和弹窗', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { listenGroupAll: true, autoSuggest: false, autoReply: false })
  service.resolveTitle = async () => ''
  const base = { type: 'user_im_message_receive_group_all', conversation_id: 'group-all', sender: '群成员', sender_open_dingtalk_id: 'employee-1' }
  service.ingest('corp:user', { ...base, event_id: 'ordinary-group', content: '普通群消息' })
  assert.equal(service.snapshot().messages.length, 0, 'non-@all group traffic is discarded before storage')
  service.ingest('corp:user', { ...base, event_id: 'all-group', content: '@所有人 评审材料已经发出' })
  const record = service.findMessage('all-group')
  assert.ok(record)
  assert.equal(record.kind, 'group')
  assert.equal(record.groupMention, true)
  assert.equal(record.groupAll, true, '@all must be distinguished from an ordinary group @')
  assert.equal(service.pendingPopups.has(record), true)
  assert.equal(service.snapshot().messages.find(item => item.id === 'all-group').groupAll, true)
  assert.equal(service.snapshot().messages.find(item => item.id === 'all-group').popupPending, true)
  assert.equal(service.snapshot().listenGroupAll, true)
})

test('@all 一律需要人工发送，固定收到和高置信度建议均不可自动发出', async () => {
  const service = new DingTalkBridgeService(makeCtx(), {
    listenGroupAll: true, autoSuggest: false, autoReply: true, autoAckCompletion: true,
    allowUnverifiedAutoReply: true, knowledgeEnabled: true, knowledgeAutoReplyCorpId: 'corp-a',
  })
  service.state.autoReply = true
  service.state.autoReplyAt = 0
  service.state.profiles = [{ profile: 'corp-a:user-1', corpId: 'corp-a', status: 'active' }]
  service.resolveTitle = async () => ''
  service.saveState = async () => {}
  let sends = 0
  service.runReplyCommand = async () => { sends++; return { code: 0, stdout: '{}', stderr: '' } }

  service.ingest('corp-a:user-1', {
    type: 'user_im_message_receive_group_all', event_id: 'all-fixed-ack',
    conversation_id: 'all-group', sender: '群成员', sender_open_dingtalk_id: 'employee-1',
    content: '@all 替换好了',
  })
  const fixed = service.findMessage('all-fixed-ack')
  await service.refreshSuggestion(fixed.id)
  assert.equal(fixed.suggestion.text, '收到', 'fixed acknowledgement may remain a manual suggestion')
  assert.equal(fixed.autoReplyDecision.code, 'group-all-manual-only')
  assert.equal(fixed.reply, null)
  assert.equal(sends, 0, 'even an authorized fixed completion acknowledgement cannot auto-send for @all')

  const suggested = {
    id: 'all-model-suggestion', kind: 'group', groupMention: true, groupAll: true,
    sender: '群成员', senderId: 'employee-2', conversationId: 'all-group-2', profile: 'corp-a:user-1',
    at: Date.now(), receivedAt: Date.now(), status: 'suggested', autoCancelled: false,
    suggestion: { ok: true, text: '自动回复草稿', confidence: 1, needsHuman: false,
      provider: 'github-copilot', model: 'gpt-6-luna', knowledgeStatus: 'draft',
      citations: [{ title: '材料', section: '1', snippet: '已核验内容' }] },
    reply: null, images: [],
  }
  service.state.messages.unshift(suggested)
  service.pendingPopups.add(suggested)
  const sentAutomatically = await service.scheduleAutomaticReply(suggested, { text: suggested.suggestion.text })
  assert.equal(sentAutomatically, false)
  assert.equal(suggested.autoReplyDecision.code, 'group-all-manual-only')
  assert.equal(sends, 0, 'a high-confidence model suggestion cannot auto-send for @all')

  const manual = await service.handleAction(null, { type: 'send-popup-reply', id: suggested.id, text: '人工确认后的回复' })
  assert.equal(manual.ok, true, 'explicit manual send remains available')
  assert.equal(suggested.reply.auto, false)
  assert.equal(sends, 1)
})

test('ingest 过滤自己发送的消息与不支持的事件类型', () => {
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false })
  service.state.selfName = '张三'

  service.ingest('profile-1', dmEvent({ event_id: 'e-self', sender: '张三' }))
  service.ingest('profile-1', { type: 'user_im_message_reaction', event_id: 'e-react', sender: '张三' })
  service.ingest('profile-1', { type: 'user_im_chat_updated', event_id: 'e-chat', sender: '张三' })
  assert.equal(service.snapshot().messages.length, 0)
})

test('close 后的消息不再入箱（listenDirect 关闭时过滤私信）', () => {
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, listenDirect: false })
  service.ingest('profile-1', dmEvent({ event_id: 'e-nodirect' }))
  assert.equal(service.snapshot().messages.length, 0)
})

// ------------------------------------------------------------------ 建议生成与自动回复判定

test('autoReply 关闭时只生成建议不发送', async () => {
  const llmText = '{"reply":"我下午看下再回复你","confidence":0.9,"needsHuman":false,"reason":"常见请求"}'
  const service = new DingTalkBridgeService(makeCtx({ llmText }), {
    autoSuggest: false,
    autoReply: false,
  })
  service.ingest('profile-1', dmEvent({ event_id: 'e-suggest' }))
  const id = service.snapshot().messages[0].id

  await service.refreshSuggestion(id)

  const message = service.snapshot().messages[0]
  assert.equal(message.suggestion.text, '我下午看下再回复你')
  assert.equal(message.suggestion.confidence, 0.9)
  assert.equal(message.status, 'suggested')
  assert.equal(message.reply, null)
})

test('autoReply 开启但置信度不足时转为人工确认', async () => {
  const llmText = '{"reply":"可能吧","confidence":0.3,"needsHuman":false,"reason":"信息不足"}'
  const service = new DingTalkBridgeService(makeCtx({ llmText }), {
    autoSuggest: false,
    autoReply: true,
    minConfidence: 0.72,
    notifyModal: true,
  })
  service.ingest('profile-1', dmEvent({ event_id: 'e-unclear' }))
  const id = service.snapshot().messages[0].id

  await service.refreshSuggestion(id)

  const message = service.snapshot().messages[0]
  assert.equal(message.status, 'needs-human')
  assert.equal(message.needsHuman, true)
  assert.equal(message.reply, null)
  assert.equal(service.snapshot().pendingCount, 1)
})

test('autoReply 开启且模型认为需人工时同样转人工', async () => {
  const llmText = '{"reply":"需要确认预算","confidence":0.95,"needsHuman":true,"reason":"缺少预算信息"}'
  const service = new DingTalkBridgeService(makeCtx({ llmText }), {
    autoSuggest: false,
    autoReply: true,
    minConfidence: 0.5,
  })
  service.ingest('profile-1', dmEvent({ event_id: 'e-human' }))
  const id = service.snapshot().messages[0].id
  await service.refreshSuggestion(id)
  assert.equal(service.snapshot().messages[0].status, 'needs-human')
})

// ------------------------------------------------------------------ HTTP 层

test('HTTP 路由拒绝未授权请求', async () => {
  const service = new DingTalkBridgeService(makeCtx({ rejection: { status: 403 } }), {})
  const res = makeRes()
  await service.dispatchHttp(makeCtx({ rejection: { status: 403 } }), makeReq({ url: '/api/dingtalk-bridge/state' }), res)
  assert.equal(res.statusCode, 403)
})

test('HTTP /state 返回快照', async () => {
  const ctx = makeCtx({ rejection: undefined })
  const service = new DingTalkBridgeService(ctx, { autoSuggest: false })
  service.ingest('profile-1', dmEvent({ event_id: 'e-http' }))
  const res = makeRes()
  await service.dispatchHttp(ctx, makeReq({ url: '/api/dingtalk-bridge/state' }), res)
  assert.equal(res.statusCode, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.state.messages.length, 1)
  assert.equal(payload.state.autoReply, false)
})

test('HTTP /action 切换自动回复开关并持久化', async () => {
  await useFreshHome()
  const ctx = makeCtx({ rejection: undefined })
  const service = new DingTalkBridgeService(ctx, { autoReply: false })
  const res = makeRes()
  await service.dispatchHttp(
    ctx,
    makeReq({
      method: 'POST',
      url: '/api/dingtalk-bridge/action',
      body: JSON.stringify({ type: 'set-auto-reply', enabled: true }),
    }),
    res,
  )
  assert.equal(res.statusCode, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.state.autoReply, true)

  const reloaded = new DingTalkBridgeService(ctx, { autoReply: false })
  await reloaded.loadState()
  assert.equal(reloaded.state.autoReply, true)
})

test('HTTP /action 未知类型返回失败', async () => {
  const ctx = makeCtx({ rejection: undefined })
  const service = new DingTalkBridgeService(ctx, {})
  const res = makeRes()
  await service.dispatchHttp(
    ctx,
    makeReq({ method: 'POST', url: '/api/dingtalk-bridge/action', body: JSON.stringify({ type: 'nope' }) }),
    res,
  )
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.match(payload.error, /unknown action/)
})

test('拒绝旧版 dws 更新操作，保留显式安装入口', async () => {
  const ctx = makeCtx()
  const service = new DingTalkBridgeService(ctx, {})
  service.installDws = async (version) => ({ ok: true, version })
  for (const type of ['check-dws-update', 'update-dws']) {
    assert.deepEqual(await service.handleAction(ctx, { type }), { ok: false, error: `unknown action: ${type}` })
  }
  const installed = await service.handleAction(ctx, { type: 'install-dws', version: '1.0.70' })
  assert.equal(installed.ok, true)
  assert.equal(installed.version, '1.0.70')
})

test('dismiss 清空待确认计数', async () => {
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false })
  service.ingest('profile-1', dmEvent({ event_id: 'e-dismiss' }))
  const id = service.snapshot().messages[0].id
  service.state.messages[0].needsHuman = true
  service.state.messages[0].status = 'needs-human'
  assert.equal(service.snapshot().pendingCount, 1)

  await service.handleAction(makeCtx(), { type: 'dismiss', id })
  assert.equal(service.snapshot().pendingCount, 0)
  assert.equal(service.snapshot().messages[0].dismissed, true)
})

// ------------------------------------------------------------------ 阈值设置与「换一条建议」

test('HTTP /action 调整自动回复阈值并持久化', async () => {
  await useFreshHome()
  const ctx = makeCtx({ rejection: undefined })
  const service = new DingTalkBridgeService(ctx, { minConfidence: 0.72 })
  const res = makeRes()
  await service.dispatchHttp(
    ctx,
    makeReq({
      method: 'POST',
      url: '/api/dingtalk-bridge/action',
      body: JSON.stringify({ type: 'set-min-confidence', value: 0.9 }),
    }),
    res,
  )
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).state.minConfidence, 0.9)

  const reloaded = new DingTalkBridgeService(ctx, { minConfidence: 0.72 })
  await reloaded.loadState()
  assert.equal(reloaded.config.minConfidence, 0.9)
  assert.equal(reloaded.snapshot().minConfidence, 0.9)
})

test('阈值被限制在 0.3–1 之间', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx({ rejection: undefined }), { minConfidence: 0.72 })
  await service.handleAction(makeCtx(), { type: 'set-min-confidence', value: 0.05 })
  assert.equal(service.snapshot().minConfidence, 0.3)
  await service.handleAction(makeCtx(), { type: 'set-min-confidence', value: 3 })
  assert.equal(service.snapshot().minConfidence, 1)
})

test('GET /action 兜底通道也能设置阈值（POST 被拦时用）', async () => {
  await useFreshHome()
  const ctx = makeCtx({ rejection: undefined })
  const service = new DingTalkBridgeService(ctx, { minConfidence: 0.72 })
  const res = makeRes()
  await service.dispatchHttp(
    ctx,
    makeReq({ method: 'GET', url: '/api/dingtalk-bridge/action?type=set-min-confidence&value=0.55' }),
    res,
  )
  assert.equal(res.statusCode, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.state.minConfidence, 0.55)
  assert.equal(service.snapshot().minConfidence, 0.55)

  const auto = makeRes()
  await service.dispatchHttp(
    ctx,
    makeReq({ method: 'GET', url: '/api/dingtalk-bridge/action?type=set-auto-reply&enabled=false' }),
    auto,
  )
  assert.equal(JSON.parse(auto.body).state.autoReply, false)
})

test('请求被宿主拒绝时记录状态码与请求信息', async () => {
  await useFreshHome()
  const ctx = makeCtx({ rejection: 403 })
  const service = new DingTalkBridgeService(ctx, {})
  const res = makeRes()
  await service.dispatchHttp(
    ctx,
    makeReq({ method: 'POST', url: '/api/dingtalk-bridge/action', body: '{"type":"set-min-confidence"}' }),
    res,
  )
  assert.equal(res.statusCode, 403)
  const state = service.snapshot()
  assert.equal(state.lastError.includes('403'), true)
  assert.equal(state.requests.length, 1)
  assert.equal(state.requests[0].status, 403)
  assert.match(state.requests[0].detail, /site=|origin=|host=/)
})

test('换一条建议只更新建议，不触发自动发送', async () => {
  const llmText = '{"reply":"稍等我看下","confidence":0.99,"needsHuman":false,"reason":"明确"}'
  const service = new DingTalkBridgeService(makeCtx({ llmText }), {
    autoSuggest: false,
    autoReply: true,
    minConfidence: 0.5,
  })
  service.ingest('profile-1', dmEvent({ event_id: 'e-regen' }))
  const id = service.snapshot().messages[0].id

  await service.handleAction(makeCtx(), { type: 'regenerate', id })

  const message = service.snapshot().messages[0]
  assert.equal(message.suggestion.text, '稍等我看下')
  assert.equal(message.reply, null, '换建议不得自动发送')
  assert.equal(message.status, 'suggested')
  assert.equal(message.needsHuman, false)
})

test('普通确认回复识别引用请求和同会话进度，并避免回执循环', () => {
  assert.equal(shouldClassifyAcknowledgement({
    kind: 'group', groupMention: true, text: '@冯帅 Fate Feng(冯帅) 网络连着，晚点我去看看',
    quoted: '冯帅：@李文玲 推送好了，帮忙联网后试试',
  }), true)
  assert.equal(shouldClassifyAcknowledgement({ kind: 'dm', text: '麻烦帮忙检查一下这个版本' }), true)
  assert.equal(shouldClassifyAcknowledgement({ kind: 'dm', text: '收到，谢谢。' }), false)
  assert.equal(shouldClassifyAcknowledgement({ kind: 'group', text: '麻烦帮忙看一下' }), false)
  assert.equal(isAcknowledgementOnly('@冯帅 Fate Feng(冯帅) 收到，谢谢。'), true)
  assert.equal(isAcknowledgementOnly('收到，麻烦继续检查'), false)
  assert.equal(acknowledgementReply('acknowledge-update', '网络连着，晚点去看看'), '好的。')
  assert.equal(acknowledgementReply('acknowledge-understanding', 'I understand'), 'Understood.')
})

test('确认建议只选择受控短句，并把高风险动作转成人工核实', async () => {
  const llm = { async *stream() {
    yield { type: 'text-delta', text: '{"intent":"acknowledge-update","confidence":0.98,"needsHuman":false}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  const result = await generateAcknowledgementSuggestion({
    llm, selection: { provider: 'github-copilot', model: 'gpt-6-luna' },
    record: { kind: 'group', groupMention: true, text: '网络连着，晚点我去看看', quoted: '帮忙联网后试试' },
    history: [], timeoutMs: 1000,
  })
  assert.equal(result.reply, '好的。')
  assert.equal(result.replyKind, 'acknowledgement')
  assert.equal(result.contextEvidence, true)
  assert.equal(result.needsHuman, false)
})

test('只识别完成、授权确认及文件评审群 @ 通知作为固定“收到”回执', () => {
  const base = {
    kind: 'group', groupMention: true, senderId: 'employee-1', conversationId: 'cid123456789', images: [],
    text: '@冯帅 Fate Feng(冯帅) 替换好了，',
  }
  assert.equal(isFixedAutoAckCandidate(base), true)
  assert.equal(isFixedAutoAckCandidate({ ...base, text: '@冯帅 Fate Feng(冯帅) 已授权。默认授权的可以后续做' }), true)
  assert.equal(isFixedAutoAckCandidate({ ...base, text: '@斯嘉权 Jesus Si(斯嘉权) 这是了超的 harness 架构文档，下周评审，你们提前看看，有问题可以提出来' }), true)
  assert.equal(COMPLETION_AUTO_ACK_TEXT, '收到')
  assert.equal(isFixedAutoAckCandidate({ ...base, text: '替换好了？还需要再确认吗？' }), false)
  assert.equal(isFixedAutoAckCandidate({ ...base, text: '还没替换好' }), false)
  assert.equal(isFixedAutoAckCandidate({ ...base, kind: 'dm' }), false)
  assert.equal(isFixedAutoAckCandidate({ ...base, groupMention: false }), false)
  assert.equal(isFixedAutoAckCandidate({ ...base, images: [{ state: 'ready' }] }), false)
})

test('确认类回复先于 FateDocs 检索运行，符合高置信度策略时发送“好的”', async () => {
  let sends = 0
  let sentArgs = []
  const service = new DingTalkBridgeService(makeCtx({ llmText: '{"intent":"acknowledge-update","confidence":0.98,"needsHuman":false}' }), {
    autoSuggest: false, autoReply: true, acknowledgementReplies: true, minConfidence: 0.95,
    knowledgeEnabled: true, knowledgeWholeLibrary: true, knowledgeRoot: '/must-not-be-read-for-ack',
    knowledgeApprovedModel: 'github-copilot/gpt-6-luna', knowledgeAutoReplyCorpId: 'corp-a',
    allowUnverifiedAutoReply: true, remoteContext: false,
  })
  service.state.profiles = [{ profile: 'corp-a:user-1', corpId: 'corp-a', status: 'active' }]
  service.state.autoReply = true
  service.state.autoReplyAt = 0
  service.runReplyCommand = async args => { sends++; sentArgs = args; return { code: 0, stdout: '{}', stderr: '' } }
  service.saveState = async () => {}
  const record = {
    id: 'ack-context-1', kind: 'group', groupMention: true, sender: '李文玲', senderId: 'employee-1',
    conversationId: 'cid-ack-context', profile: 'corp-a:user-1', text: '@冯帅 Fate Feng(冯帅) 网络连着，晚点我去看看',
    quoted: '冯帅：@李文玲 推送好了，帮忙联网后试试', at: Date.now(), receivedAt: Date.now(),
    status: 'received', autoCancelled: false, suggestion: null, reply: null,
  }
  service.state.messages.push(record)

  await service.refreshSuggestion(record.id)

  assert.equal(record.suggestion.text, '好的。')
  assert.equal(record.suggestion.replyKind, 'acknowledgement')
  assert.equal(record.suggestion.knowledgeStatus, undefined)
  assert.equal(record.autoReplyDecision, null)
  assert.equal(record.reply?.text, '好的。')
  assert.equal(record.reply?.auto, true)
  assert.equal(record.status, 'auto-replied')
  assert.equal(sends, 1)
  assert.ok(sentArgs.some(arg => String(arg).includes('好的。')))

  const manuallyRegenerated = {
    ...record, id: 'ack-context-manual', conversationId: 'cid-ack-context-manual',
    at: Date.now() + 1, receivedAt: Date.now() + 1, suggestion: null, reply: null, status: 'received',
  }
  service.state.messages.unshift(manuallyRegenerated)
  await service.refreshSuggestion(manuallyRegenerated.id, { manual: true })
  assert.equal(manuallyRegenerated.suggestion.text, '好的。')
  assert.equal(manuallyRegenerated.autoReplyDecision.code, 'manual')
  assert.equal(manuallyRegenerated.reply, null)
  assert.equal(sends, 1, 'manual regeneration drafts the acknowledgement but never auto-sends it')
})

test('只收到“好的/收到/明白”时不再自动回复，避免确认循环', async () => {
  const service = new DingTalkBridgeService(makeCtx({ llmText: '{"reply":"好的","confidence":1,"needsHuman":false}' }), {
    autoSuggest: false, autoReply: true, acknowledgementReplies: true, knowledgeEnabled: true,
  })
  service.state.autoReply = true
  const record = { ...dmEvent({ event_id: 'ack-loop', content: '收到，谢谢。' }),
    id: 'ack-loop', kind: 'dm', profile: 'org-a:user-1', senderId: 'sender-a', text: '收到，谢谢。', status: 'received', suggestion: null, reply: null }
  service.state.messages.push(record)
  await service.refreshSuggestion(record.id)
  assert.equal(record.suggestion.replyKind, 'no-reply')
  assert.equal(record.autoReplyDecision.code, 'no-reply')
  assert.equal(record.reply, null)
})

test('完成通知仅给组织内核验通过的群 @ 自动发送“收到”，不打开一般自动回复', async () => {
  let modelCalls = 0
  let sends = 0
  let sentArgs = []
  const ctx = { get(name) {
    if (name === 'llm') return {
      async resolveModelInfo() { return {} },
      async *stream() {
        modelCalls++
        yield { type: 'text-delta', text: '{"reply":"模型建议","confidence":0.9,"needsHuman":true}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    return null
  } }
  const service = new DingTalkBridgeService(ctx, {
    autoAckCompletion: true, knowledgeEnabled: true, knowledgeDirectories: ['test-placeholder'], knowledgeAutoReplyCorpId: 'corp-a', replyPrefix: '[AI] ',
  })
  service.state.profiles = [{ profile: 'corp-a:user-1', corpId: 'corp-a', status: 'active' }]
  service.verifyKnowledgeGroup = async () => true
  service.runReplyCommand = async (args) => { sends++; sentArgs = args; return { code: 0, stdout: '{}', stderr: '' } }
  service.saveState = async () => {}
  const message = {
    id: 'ack-1', kind: 'group', groupMention: true, sender: '冯帅', senderId: 'employee-1',
    conversationId: 'cid123456789', profile: 'corp-a:user-1', text: '@冯帅 Fate Feng(冯帅) 替换好了，',
    at: Date.now(), receivedAt: Date.now(), suggestion: null, reply: null, autoCancelled: false,
  }
  service.state.messages.push(message)

  await service.refreshSuggestion(message.id)

  assert.equal(service.state.autoReply, false, 'ordinary model auto-reply remains off')
  assert.equal(modelCalls, 0, 'the deterministic acknowledgement does not call the model')
  assert.equal(sends, 1, 'a verified internal group completion notice gets one reply')
  assert.ok(sentArgs.some((arg) => String(arg).includes('收到')))
  assert.equal(sentArgs.some((arg) => String(arg).includes('[AI]')), false, 'the fixed acknowledgement must contain no extra prefix')
  assert.equal(sentArgs.includes('--at-open-dingtalk-ids'), false, 'the fixed acknowledgement text stays exactly “收到”')
  assert.equal(message.suggestion.text, '收到')
  assert.equal(message.reply.text, '收到')
  assert.equal(message.reply.ok, true)
  assert.equal(message.reply.auto, true)
  assert.equal(message.status, 'auto-replied')

  const manuallyRegenerated = {
    ...message, id: 'ack-manual', conversationId: 'cid555555555', suggestion: null, reply: null,
    text: '@冯帅 Fate Feng(冯帅) 已授权。默认授权的可以后续做', autoCancelled: false,
  }
  service.state.messages.unshift(manuallyRegenerated)
  await service.refreshSuggestion(manuallyRegenerated.id, { manual: true })
  assert.equal(sends, 2, 'manual regenerate applies the explicit acknowledgement rule to an already pending matching message')
  assert.equal(manuallyRegenerated.reply.text, '收到')

  const reviewNotice = {
    ...message, id: 'ack-review', conversationId: 'cid666666666', suggestion: null, reply: null,
    text: '@斯嘉权 Jesus Si(斯嘉权) 这是了超的 harness 架构文档，下周评审，你们提前看看，有问题可以提出来', autoCancelled: false,
  }
  service.state.messages.unshift(reviewNotice)
  await service.refreshSuggestion(reviewNotice.id, { manual: true })
  assert.equal(sends, 3, 'a shared document-review notice also gets the fixed acknowledgement')
  assert.equal(reviewNotice.reply.text, '收到')

  const blocked = {
    ...message, id: 'ack-2', conversationId: 'cid987654321', suggestion: null, reply: null,
    text: '@冯帅 替换好了，', autoCancelled: false,
  }
  service.verifyKnowledgeGroup = async () => false
  service.state.messages.unshift(blocked)
  await service.refreshSuggestion(blocked.id)
  assert.equal(sends, 3, 'failed internal-recipient verification must not auto-send')
  assert.equal(blocked.suggestion.text, '收到', 'the receipt remains available for manual review')
  assert.equal(blocked.autoReplyDecision.code, 'organization-member-unverified')
  assert.equal(blocked.status, 'needs-human')
  assert.equal(modelCalls, 0, 'a matched receipt never falls through to a model call')
})

test('明确授权后，固定“收到”回执可发送给未核验的群成员', async () => {
  let modelCalls = 0
  let verifyCalls = 0
  let sendArgs = []
  const ctx = { get(name) { return name === 'llm' ? {
    async resolveModelInfo() { return {} },
    async *stream() { modelCalls++; yield { type: 'text-delta', text: '{"reply":"should not run"}' } },
  } : null } }
  const service = new DingTalkBridgeService(ctx, {
    autoAckCompletion: true, allowUnverifiedAutoReply: true, knowledgeEnabled: true, knowledgeAutoReplyCorpId: 'corp-a',
  })
  service.state.profiles = [{ profile: 'corp-a:user-1', corpId: 'corp-a', status: 'active' }]
  service.verifyKnowledgeGroup = async () => { verifyCalls++; return false }
  service.runReplyCommand = async args => { sendArgs = args; return { code: 0, stdout: '{}', stderr: '' } }
  service.saveState = async () => {}
  const record = {
    id: 'ack-unverified', kind: 'group', groupMention: true, sender: '外部成员', senderId: 'external-1',
    conversationId: 'cid-external', profile: 'corp-a:user-1', text: '@冯帅 已授权。', at: Date.now(), receivedAt: Date.now(),
    suggestion: null, reply: null, autoCancelled: false,
  }
  service.state.messages.push(record)
  await service.refreshSuggestion(record.id, { manual: true })
  assert.equal(verifyCalls, 0, 'explicitly authorized unverified sends do not require a successful group roster lookup')
  assert.equal(modelCalls, 0, 'fixed receipts still bypass model calls')
  assert.equal(record.reply?.ok, true)
  assert.equal(record.reply?.text, '收到')
  assert.ok(sendArgs.includes('--ai-tag'))
  assert.equal(service.snapshot().messages[0].autoReplyDestinationAllowed, true)
})

test('明确授权未核验对象时仍要求知识证据、批准模型和置信度', async () => {
  let sends = 0
  const service = new DingTalkBridgeService({ get: () => null }, {
    autoReply: true, allowUnverifiedAutoReply: true, minConfidence: 0.95,
    knowledgeEnabled: true, knowledgeAutoReplyCorpId: 'corp-a', knowledgeApprovedModel: 'github-copilot/gpt-6-luna',
  })
  service.state.profiles = [{ profile: 'corp-a:user-1', corpId: 'corp-a', status: 'active' }]
  service.state.autoReply = true
  service.state.autoReplyAt = 0
  service.runReplyCommand = async () => { sends++; return { code: 0, stdout: '{}', stderr: '' } }
  service.saveState = async () => {}
  const record = {
    id: 'knowledge-unverified', kind: 'group', groupMention: true, sender: '外部成员', senderId: 'external-1',
    conversationId: 'cid-external', profile: 'corp-a:user-1', text: '@冯帅 如何配置部署？', at: Date.now(), receivedAt: Date.now(),
    status: 'suggested', autoCancelled: false, reply: null,
    suggestion: { text: '按手册第 2 节的步骤部署。', confidence: 0.96, needsHuman: false, ok: true,
      provider: 'github-copilot', model: 'gpt-6-luna', knowledgeStatus: 'draft', citations: [{ title: '部署手册', section: '2', snippet: '经核验的部署步骤。' }] },
  }
  service.state.messages.push(record)
  assert.equal(service.knowledgeAutoReplyAllowed(record), false, 'recipient remains unverified')
  assert.equal(service.autoReplyBlocker(record), '', 'explicit profile consent allows only the destination check to be bypassed')
  assert.equal(service.snapshot().messages[0].autoReplyDestinationAllowed, true)
  assert.equal(await service.deliver(record, record.suggestion.text, { auto: true, replies: [record.suggestion.text] }), true)
  assert.equal(sends, 1)
  assert.equal(record.reply?.auto, true)

  const noEvidence = { ...record, id: 'no-evidence-external', suggestion: { ...record.suggestion, knowledgeStatus: 'no-evidence', citations: [] }, reply: null }
  assert.equal(service.autoReplyBlocker(noEvidence), 'no-evidence', 'unverified destination consent does not bypass evidence requirements')
  const lowConfidence = { ...record, id: 'low-confidence-external', suggestion: { ...record.suggestion, confidence: 0.94 }, reply: null }
  assert.equal(service.autoReplyBlocker(lowConfidence), 'below-threshold')
})

test('snapshot 暴露当前使用的模型与登录状态', async () => {
  const service = new DingTalkBridgeService(makeCtx({ llmText: '{"reply":"好"}' }), {})
  const snapshot = service.snapshot()
  assert.ok(snapshot.model && typeof snapshot.model === 'object', '应暴露 model 信息')
  assert.equal(snapshot.model.provider, 'github-copilot')
  assert.equal(snapshot.model.model, 'gpt-6-luna')
  assert.equal(snapshot.model.source, 'workhub-fixed')
  assert.ok(snapshot.login && typeof snapshot.login === 'object', '应暴露登录状态')
  assert.equal(snapshot.login.status, 'idle')
})

test('未配置任何模型时 snapshot 不抛错', async () => {
  const service = new DingTalkBridgeService(makeCtx(), {})
  const snapshot = service.snapshot()
  assert.equal(snapshot.model.source, 'workhub-fixed')
  assert.equal(snapshot.model.provider, 'github-copilot')
  assert.equal(snapshot.model.model, 'gpt-6-luna')
})

// ------------------------------------------------------------------ 历史脏时间戳修正

test('读取存档时修正 1970 这类脏时间戳', async () => {
  const dir = await useFreshHome()
  const { mkdir, writeFile } = await import('node:fs/promises')
  const target = join(dir, 'integrations', 'dingtalk-bridge')
  await mkdir(target, { recursive: true })
  const now = Date.now()
  await writeFile(
    join(target, 'state.json'),
    JSON.stringify({
      version: 1,
      messages: [
        { id: 'dirty', text: '改了什么', sender: '李四', at: 2026000, status: 'received' },
        { id: 'future', text: '未来的消息', sender: '李四', at: now + 90 * 86400000, status: 'received' },
        { id: 'clean', text: '正常时间', sender: '李四', at: now, status: 'received' },
      ],
    }),
    'utf8',
  )

  const service = new DingTalkBridgeService(makeCtx(), {})
  await service.loadState()

  const messages = service.snapshot().messages
  const dirty = messages.find((item) => item.id === 'dirty')
  const future = messages.find((item) => item.id === 'future')
  assert.ok(dirty.atText !== '1970-01-01 08:33', `脏时间应被修正，实际 ${dirty.atText}`)
  assert.ok(Math.abs(dirty.at - Date.now()) < 120000, '脏时间应回退到当前时间附近')
  assert.ok(future.at <= Date.now() + 86400000, '超出一天的未来时间应回退到当前时间附近')
  assert.ok(Math.abs(messages.find((item) => item.id === 'clean').at - now) < 1000, '正常时间应原样保留')
})

test('读取存档后正文与状态不受时间修正影响', async () => {
  const dir = await useFreshHome()
  const { mkdir, writeFile } = await import('node:fs/promises')
  const target = join(dir, 'integrations', 'dingtalk-bridge')
  await mkdir(target, { recursive: true })
  await writeFile(
    join(target, 'state.json'),
    JSON.stringify({
      messages: [
        {
          id: 'keep',
          text: '有没有配置可以不检验交易日',
          sender: '李四',
          senderId: 'openIdLiSi0000000000000000000000',
          conversationId: 'cid-1',
          kind: 'dm',
          status: 'needs-human',
          needsHuman: true,
          at: 2026000,
        },
      ],
    }),
    'utf8',
  )

  const service = new DingTalkBridgeService(makeCtx(), {})
  await service.loadState()
  const message = service.snapshot().messages[0]
  assert.equal(message.text, '有没有配置可以不检验交易日')
  assert.equal(message.status, 'needs-human')
  assert.equal(message.needsHuman, true)
  assert.equal(message.senderId, 'openIdLiSi0000000000000000000000')
  assert.equal(service.snapshot().pendingCount, 1)
})

// ------------------------------------------------------------------ 旧失败记录自愈

test('读取存档时清理旧版 confirmation_required 失败记录', async () => {
  const dir = await useFreshHome()
  const { mkdir, writeFile } = await import('node:fs/promises')
  const target = join(dir, 'integrations', 'dingtalk-bridge')
  await mkdir(target, { recursive: true })
  await writeFile(
    join(target, 'state.json'),
    JSON.stringify({
      messages: [
        {
          id: 'legacy-fail',
          text: 'ok',
          sender: '李四',
          kind: 'dm',
          status: 'failed',
          at: Date.now(),
          suggestion: { text: '好的，有问题随时找我。', confidence: 0.82, needsHuman: false, reason: '简单回应' },
          reply: { text: '好的', at: Date.now(), ok: false, error: 'dws chat +messages-send 需要用户确认，当前环境无法交互；加 --dry-run 预览，或确认后加 --yes 执行', auto: false },
          error: 'dws chat +messages-send 需要用户确认',
        },
        {
          id: 'real-fail',
          text: '真实失败',
          sender: '李四',
          kind: 'dm',
          status: 'failed',
          at: Date.now(),
          reply: { text: 'x', at: Date.now(), ok: false, error: 'OPEN_CID_INVALID', auto: false },
        },
      ],
    }),
    'utf8',
  )

  const service = new DingTalkBridgeService(makeCtx(), {})
  await service.loadState()
  const messages = service.snapshot().messages
  const healed = messages.find((item) => item.id === 'legacy-fail')
  assert.equal(healed.reply, null, '旧版确认失败应被清除')
  assert.equal(healed.error, '')
  assert.equal(healed.status, 'suggested')
  const real = messages.find((item) => item.id === 'real-fail')
  assert.ok(real.reply && real.reply.ok === false, '真实失败记录应保留，便于排查')
})

// ------------------------------------------------------------------ 图片消息

test('extractImageRefs 从正文里抠出 mediaId 并去重', () => {
  const refs = extractImageRefs({
    content: '[图片消息](mediaId=@lXLaaaBBB111)\n这是说明文字\n[图片消息](mediaId=@lXLaaaBBB111)',
  })
  assert.equal(refs.length, 1)
  assert.equal(refs[0].mediaId, '@lXLaaaBBB111')
  assert.deepEqual(extractImageRefs({ content: '纯文本，没有图片' }), [])
})

test('stripImageMarkers 把图片标记替换成 [图片] 并压掉多余空白', () => {
  assert.equal(stripImageMarkers('[图片消息](mediaId=@abc)\n看看这个'), '[图片]\n看看这个'.replace(/\s+/g, ' '))
  assert.equal(stripImageMarkers('没有图片'), '没有图片')
  assert.equal(stripImageMarkers(''), '')
})

test('sniffImageMediaType 按文件头判断真实图片类型', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])
  const gif = Buffer.from('GIF89a0000000000', 'ascii')
  const webp = Buffer.from('RIFF0000WEBPVP8 ', 'ascii')
  assert.equal(sniffImageMediaType(png), 'image/png')
  assert.equal(sniffImageMediaType(jpeg), 'image/jpeg')
  assert.equal(sniffImageMediaType(gif), 'image/gif')
  assert.equal(sniffImageMediaType(webp), 'image/webp')
  assert.equal(sniffImageMediaType(Buffer.from('not an image at all', 'ascii')), '')
  assert.equal(sniffImageMediaType(Buffer.alloc(0)), '')
})

test('图片消息只含图片时也会入箱并记下 images', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { imageRecognition: true, imageMax: 2 })
  // 不带 message_id：下载会立刻失败退出，用例不留下后台任务与临时文件。
  await service.ingest('ding:1', {
    type: 'user_im_message_receive_o2o_all',
    event_id: 'evt-img-1',
    sender: '李四',
    sender_open_dingtalk_id: 'openIdLiSi0000000000000000000000',
    conversation_id: 'cid-1',
    content: '[图片消息](mediaId=@mediaAAA)\n[图片消息](mediaId=@mediaBBB)',
    create_time: '2026-11-14 11:31:27',
  })
  await new Promise((resolve) => setTimeout(resolve, 30))
  const message = service.snapshot().messages[0]
  assert.equal(message.text, '[图片] [图片]')
  assert.equal(message.images.length, 2)
  assert.equal(message.images[0].state, 'failed')
  assert.match(message.images[0].error, /message_id/)
  assert.ok(Number.isFinite(message.at) && message.at > Date.parse('2026-01-01'), '时间应被正确解析')
})

test('imageRecognition 关闭时不登记图片', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { imageRecognition: false })
  await service.ingest('ding:1', {
    type: 'user_im_message_receive_o2o_all',
    event_id: 'evt-img-2',
    sender: '李四',
    content: '[图片消息](mediaId=@mediaCCC)',
  })
  const message = service.snapshot().messages[0]
  assert.deepEqual(message.images, [])
  assert.equal(message.text, '[图片]')
})

// ------------------------------------------------------------------ 上下文与多模态

test('buildSuggestPrompt 在带图片时提示模型直接看图', () => {
  const prompt = buildSuggestPrompt({
    record: { kind: 'dm', sender: '李四', text: '看下这个报错', at: Date.now() },
    imageCount: 2,
  })
  assert.match(prompt.user, /附带 2 张图片/)
  const fallback = buildSuggestPrompt({
    record: { kind: 'dm', sender: '李四', text: '看下这个报错', at: Date.now() },
    imageNote: '（消息含图片，但当前模型不支持图片输入，已忽略图片内容）',
  })
  assert.match(fallback.user, /不支持图片输入/)
})

test('buildStreamOptions 把图片块拼进 content', () => {
  const options = buildStreamOptions({
    selection: { provider: 'p', model: 'm' },
    system: 's',
    user: 'u',
    images: [{ type: 'image', attachment: { attachmentId: 'a', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }],
  })
  assert.equal(options.messages[0].content.length, 2)
  assert.equal(options.messages[0].content[1].type, 'image')
})

test('snapshot 暴露远程上下文与图片相关配置', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), {})
  const snapshot = service.snapshot()
  assert.equal(snapshot.remoteContext, true)
  assert.equal(snapshot.remoteContextLimit, 10)
  assert.equal(snapshot.imageRecognition, true)
  assert.equal(snapshot.imageMax, 2)
})

// ------------------------------------------------------------------ 多模态交给模型

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

async function readyImageRecord() {
  const dir = await useFreshHome()
  const { mkdir, writeFile } = await import('node:fs/promises')
  const media = join(dir, 'integrations', 'dingtalk-bridge', 'media')
  await mkdir(media, { recursive: true })
  await writeFile(join(media, 'shot.png'), PNG_BYTES)
  return {
    id: 'evt-img-9',
    messageId: 'msg-img-9',
    kind: 'dm',
    sender: '李四',
    senderId: 'openIdLiSi0000000000000000000000',
    conversationId: 'cid-1',
    text: '[图片]',
    at: Date.now(),
    images: [{ mediaId: '@m1', file: 'media/shot.png', mediaType: 'image/png', bytes: PNG_BYTES.length, state: 'ready' }],
  }
}

function imageCtx({ modalities = ['text', 'image'], withAttachments = true, saved = [] } = {}) {
  return {
    get(name) {
      if (name === 'attachments') {
        if (!withAttachments) return null
        return {
          async saveImage(input) {
            saved.push(input)
            return {
              attachmentId: `att-${saved.length}`,
              mediaType: input.mediaType,
              bytes: input.data.length,
              width: 640,
              height: 480,
              name: input.name,
            }
          },
        }
      }
      if (name === 'llm') {
        return {
          async resolveModelInfo() {
            return { inputModalities: modalities }
          },
        }
      }
      return null
    },
  }
}

const SELECTION = { provider: 'p', model: 'm' }

test('模型支持视觉时把图片转成 image block', async () => {
  const record = await readyImageRecord()
  const saved = []
  const service = new DingTalkBridgeService(imageCtx({ saved }), {})
  const result = await service.buildImageBlocks(record, SELECTION, service.ctx.get('llm'))
  assert.equal(result.blocks.length, 1)
  assert.equal(result.blocks[0].type, 'image')
  assert.equal(result.blocks[0].attachment.attachmentId, 'att-1')
  assert.equal(result.note, '')
  assert.equal(saved.length, 1)
  assert.equal(saved[0].mediaType, 'image/png')
  assert.equal(saved[0].data.length, PNG_BYTES.length)
})

test('模型不支持图片输入时降级为文字说明', async () => {
  const record = await readyImageRecord()
  const service = new DingTalkBridgeService(imageCtx({ modalities: ['text'] }), {})
  const result = await service.buildImageBlocks(record, SELECTION, service.ctx.get('llm'))
  assert.equal(result.blocks.length, 0)
  assert.match(result.note, /不支持图片输入/)
})

test('缺少附件服务时降级为文字说明', async () => {
  const record = await readyImageRecord()
  const service = new DingTalkBridgeService(imageCtx({ withAttachments: false }), {})
  const result = await service.buildImageBlocks(record, SELECTION, service.ctx.get('llm'))
  assert.equal(result.blocks.length, 0)
  assert.match(result.note, /无法读取图片内容/)
})

// ------------------------------------------------------------------ 授权方式

test('授权默认走 loopback（无需授权码），可切到 device', async () => {
  await useFreshHome()
  const def = new DingTalkBridgeService(makeCtx(), {})
  assert.equal(def.config.loginMode, 'loopback')

  const device = new DingTalkBridgeService(makeCtx(), { loginMode: 'device' })
  assert.equal(device.config.loginMode, 'device')

  const bogus = new DingTalkBridgeService(makeCtx(), { loginMode: 'whatever' })
  assert.equal(bogus.config.loginMode, 'loopback')
})

test('loopback 授权流程只在 device 模式才生成二维码', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), {})
  service.login = { ...service.login, status: 'pending', mode: 'loopback' }
  service.handleLoginLine('请在浏览器中完成扫码授权。')
  service.handleLoginLine('https://login.dingtalk.com/oauth2/auth?client_id=x&redirect_uri=http%3A%2F%2F127.0.0.1%3A59366%2Fcallback')
  assert.match(service.login.url, /login\.dingtalk\.com\/oauth2\/auth/)
  assert.equal(service.login.qr, '')
  assert.match(service.login.message, /打开钉钉授权页面/)

  service.login = { ...service.login, status: 'pending', mode: 'device', qr: '' }
  service.handleLoginLine('授权码: ABCD-EFGH')
  service.handleLoginLine('https://login.dingtalk.com/oauth2/device/verify.htm?user_code=ABCD-EFGH')
  assert.equal(service.login.code, 'ABCD-EFGH')
  // 二维码是异步生成的，等一拍再断言。
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.ok(service.login.qr.startsWith('data:image/png;base64,'))
})

// ------------------------------------------------------------------ 重新授权 / 退出登录

const FAKE_DWS = 'dws-not-installed-for-test'

test('loginReset 默认开启：重新授权会先退出旧组织', async () => {
  await useFreshHome()
  assert.equal(new DingTalkBridgeService(makeCtx(), {}).config.loginReset, true)
  assert.equal(new DingTalkBridgeService(makeCtx(), { loginReset: false }).config.loginReset, false)
})

test('targetProfiles 跳过登录态过期的组织', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), {})
  service.state.profiles = [
    { profile: 'corp-a:user', corpName: 'A', userId: 'user', userName: '甲', status: 'active' },
    { profile: 'corp-b:user', corpName: 'B', userId: 'user', userName: '乙', status: 'expired' },
  ]
  service.state.currentProfile = 'corp-b:user'
  // 当前组织已过期 → 只监听仍然有效的组织，避免监听进程反复报鉴权失败。
  assert.deepEqual(service.targetProfiles(), ['corp-a:user'])
  assert.equal(service.expiredProfiles().length, 1)

  service.state.currentProfile = 'corp-a:user'
  assert.deepEqual(service.targetProfiles(), ['corp-a:user'])
})

test('logoutAll 会清空组织缓存并停止监听', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { dwsPath: FAKE_DWS })
  service.state.profiles = [{ profile: 'corp-a:user', corpName: 'A', userId: 'user', userName: '甲', status: 'active' }]
  service.state.currentProfile = 'corp-a:user'
  service.state.selfName = '甲'
  // dws 本身是好的，只是这次 logout 命令会失败（假命令）。
  service.tool = { ok: true, version: '1.0.68', error: '', checkedAt: Date.now() }

  const result = await service.logoutAll()
  // 假命令必然失败，但本地状态一定要先清干净，界面才不会继续显示旧组织。
  assert.equal(result.ok, false)
  assert.deepEqual(service.state.profiles, [])
  assert.equal(service.state.currentProfile, '')
  assert.equal(service.state.selfName, '')
  // 退出登录不是 dws 故障：tool.ok 必须保持不变，否则界面会误报「未检测到 dws 命令」。
  assert.equal(service.tool.ok, true)
  assert.match(service.snapshot().loginNotice, /退出登录/)
  assert.equal(service.snapshot().profiles.length, 0)
  assert.equal(service.snapshot().loginReset, true)
})

test('已知登录态时 startLogin 会先退出旧组织再申请授权', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { dwsPath: FAKE_DWS })
  // 这个用例只验证「重新授权前先退出旧组织」，所以假装 dws 可用，
  // 否则会先被「dws 未就绪，请先安装」的护栏挡住。
  service.tool = { ok: true, version: '1.0.0', error: '' }
  service.state.profiles = [{ profile: 'corp-a:user', corpName: 'A', userId: 'user', userName: '甲', status: 'active' }]
  service.state.currentProfile = 'corp-a:user'
  assert.equal(service.hasLogin(), true)

  await service.startLogin()
  // logoutAll 先跑，组织被清空；随后 startLogin 才把 login 置为 pending。
  assert.deepEqual(service.state.profiles, [])
  assert.equal(service.login.status, 'pending')
  service.cancelLogin()
  assert.equal(service.login.status, 'idle')
})




// ------------------------------------------------------------------ 自动回复开关时序 / 收件箱清空

test('stripImageMarkers 去掉钉钉图片下载提示', () => {
  assert.equal(
    stripImageMarkers('[图片] 注意：如需下载使用dws chat message download-media命令下载'),
    '[图片]',
  )
  assert.equal(stripImageMarkers('看这个 [图片消息](mediaId=@abc) 效果'), '看这个 [图片] 效果')
})

test('canAutoReply 只放行「本次开启之后」到达的消息', () => {
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false })
  service.state.autoReply = true
  service.state.autoReplyAt = 5000
  const identity = { profile: 'org-a', senderId: 'user-a' }
  assert.equal(service.canAutoReply({ at: 6000 }), false)
  assert.equal(service.canAutoReply({ ...identity, at: 1000 }), false)
  assert.equal(service.canAutoReply({ ...identity, at: 6000 }), true)
  service.state.autoReply = false
  assert.equal(service.canAutoReply({ ...identity, at: 6000 }), false)
})

test('关闭自动回复会取消生成中的自动回复，重新开启也不补发', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: true })
  service.ingest('profile-1', dmEvent({ event_id: 'e-old', create_time: Date.now() - 60_000 }))
  const message = service.state.messages[0]
  message.at = Date.now() - 60_000
  message.status = 'suggesting'

  await service.handleAction(makeCtx(), { type: 'set-auto-reply', enabled: false })
  assert.equal(message.autoCancelled, true)

  await service.handleAction(makeCtx(), { type: 'set-auto-reply', enabled: true })
  assert.equal(service.snapshot().autoReply, true)
  // 消息早于本次开启时间，因此重新开启后不会被自动回复。
  assert.equal(service.canAutoReply(message), false)
})

test('私信、邮箱助手和群 @ 到达均可弹窗，来源静默与自动回复独立且持久化', async () => {
  await useFreshHome()
  const ctx = makeCtx()
  const service = new DingTalkBridgeService(ctx, { autoReply: false, autoSuggest: false })
  service.resolveTitle = async () => ''
  const add = (id, options = {}, profile = 'a') => {
    service.ingest(profile, dmEvent({ event_id: id, message_id: id, ...options }))
    return service.snapshot().messages.find(item => item.id === id)
  }
  const mail = { sender: '邮箱助手', sender_open_dingtalk_id: 'mail' }
  const group = { type: 'fake_at', conversation_id: 'group-id' }
  assert.equal(add('dm').popupPending, true)
  assert.equal(add('mail', mail).popupPending, true)
  assert.equal(add('group', group).popupPending, true)
  assert.equal(service.snapshot().sources.find(item => item.key === 'group:group-id').popupMessageId, 'group')
  const action = (type, id, enabled) => service.handleAction(ctx, { type, id, enabled })
  await action('dismiss-popup', 'dm')
  assert.equal(service.findMessage('dm').dismissed, false)
  assert.equal(add('dm').popupPending, false)
  await action('set-sender-auto-reply', 'mail', false)
  assert.equal(add('mail-2', mail).popupPending, true)
  await action('set-source-popup', 'group', false)
  assert.equal(add('group').popupPending, false)
  assert.equal(add('group-2', { ...group, sender_open_dingtalk_id: 'different-speaker' }).popupPending, false)
  assert.equal(add('other-group', { ...group, conversation_id: 'other-group' }).popupPending, true)
  assert.equal(add('other-org', group, 'b').popupPending, true)
  const reloaded = new DingTalkBridgeService(ctx, { autoReply: false, autoSuggest: false })
  reloaded.resolveTitle = async () => ''
  await reloaded.loadState()
  assert.equal(reloaded.snapshot().messages.some(m => m.popupPending), false)
  assert.equal(reloaded.snapshot().messages.find(m => m.id === 'group').popupEnabled, false)
  await action('set-source-popup', 'group', true)
  assert.equal(add('group-2').popupPending, false)
  assert.equal(add('group-3', group).popupPending, true)
  const record = service.findMessage('group-3')
  service.sendingReplies.add(record)
  assert.equal((await action('send-popup-reply', record.id)).ok, false)
  service.sendingReplies.delete(record)
  record.reply = { ok: true }
  assert.equal((await action('send-popup-reply', record.id)).ok, false)
  assert.equal(service.snapshot().messages.find(m => m.id === record.id).popupPending, true)
  await service.saveState()
})

test('自动回复从弹窗实际显示起等待两秒；提前关闭弹窗不取消自动发送', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx({ llmText: '{"reply":"确认收到","confidence":0.99,"needsHuman":false}' }), {
    autoReply: true, autoSuggest: false, minConfidence: 0.5, notifyModal: true,
  })
  service.state.autoReplyAt = 0
  service.saveState = async () => {}
  let sends = 0
  service.runReplyCommand = async () => { sends += 1; return { code: 0, stdout: '{}', stderr: '' } }
  service.ingest('profile-1', dmEvent({ event_id: 'popup-delay', create_time: Date.now() }))
  const record = service.findMessage('popup-delay')
  await service.refreshSuggestion(record.id)
  assert.equal(record.status, 'suggested')
  assert.equal(record.autoReplyDecision.code, 'popup-delay')
  assert.equal(sends, 0, '尚未向宿主确认弹窗显示时不能自动发送')

  await service.handleAction(makeCtx(), { type: 'popup-shown', id: record.id })
  assert.equal(sends, 0, '弹窗显示后仍必须等满两秒')
  await service.handleAction(makeCtx(), { type: 'dismiss-popup', id: record.id })
  assert.equal(service.snapshot().messages.find(item => item.id === record.id).popupPending, false)
  await new Promise(resolve => setTimeout(resolve, 2100))
  assert.equal(sends, 1, '关闭只隐藏弹窗，不取消已开始的两秒等待')
  assert.equal(record.status, 'auto-replied')
})

test('人工介入中止建议生成、取消自动发送并允许弹窗内直接手动发送', async () => {
  await useFreshHome()
  const { promise: started, resolve: enterModel } = Promise.withResolvers()
  const ctx = { get(name) {
    if (name === 'llm') return { async *stream(options) {
      enterModel()
      await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
      yield { type: 'finish', reason: { kind: 'aborted' } }
    } }
    return null
  } }
  const service = new DingTalkBridgeService(ctx, { autoReply: true, autoSuggest: false, notifyModal: true })
  service.state.autoReplyAt = 0
  service.saveState = async () => {}
  let sends = 0
  service.runReplyCommand = async args => {
    sends += 1
    assert.ok(args.some(value => value.includes('人工回复内容')))
    return { code: 0, stdout: '{}', stderr: '' }
  }
  service.ingest('profile-1', dmEvent({ event_id: 'manual-takeover' }))
  const record = service.findMessage('manual-takeover')
  const generating = service.refreshSuggestion(record.id)
  await started
  assert.equal(record.status, 'suggesting')

  const action = await service.handleAction(makeCtx(), { type: 'manual-intervention', id: record.id })
  assert.equal(action.ok, true)
  assert.equal(record.manualIntervention, true)
  assert.equal(record.autoCancelled, true)
  assert.equal(service.snapshot().messages.find(item => item.id === record.id).popupPending, true)
  await generating
  assert.equal(record.suggestion, null, '已取消的模型结果不得覆盖人工介入状态')

  const sent = await service.handleAction(makeCtx(), { type: 'send-popup-reply', id: record.id, text: '人工回复内容' })
  assert.equal(sent.ok, true)
  assert.equal(sends, 1)
  assert.equal(record.reply.auto, false)
  assert.equal(record.status, 'replied')

  const ready = { ...record, id: 'manual-cancels-ready-auto', reply: null, status: 'suggested', autoCancelled: false,
    manualIntervention: false, suggestion: { text: '自动回复', ok: true, confidence: 1, needsHuman: false } }
  service.state.messages.unshift(ready)
  service.pendingPopups.add(ready)
  service.popupEligible.add(ready)
  await service.handleAction(makeCtx(), { type: 'popup-shown', id: ready.id })
  service.scheduleAutomaticReply(ready, { text: ready.suggestion.text, replies: [], imageCount: 0 })
  assert.equal(service.automaticReplyTimerSet.size, 1)
  assert.equal((await service.handleAction(makeCtx(), { type: 'manual-intervention', id: ready.id })).ok, true)
  assert.equal(service.automaticReplyTimerSet.size, 0, '人工介入清除已排队的自动发送计时器')
  assert.equal(sends, 1, '取消排队自动发送不能额外发送')
})

test('固定“收到”回执也必须等待弹窗显示满两秒', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), {
    autoAckCompletion: true, knowledgeEnabled: true, knowledgeDirectories: ['fixture'],
    knowledgeAutoReplyCorpId: 'corp-a', allowUnverifiedAutoReply: true, autoReply: false,
  })
  service.state.profiles = [{ profile: 'corp-a:user-1', corpId: 'corp-a', status: 'active' }]
  service.verifyKnowledgeGroup = async () => true
  service.saveState = async () => {}
  let sends = 0
  service.runReplyCommand = async () => { sends += 1; return { code: 0, stdout: '{}', stderr: '' } }
  const record = {
    id: 'fixed-ack-popup-delay', kind: 'group', groupMention: true, sender: '冯帅', senderId: 'employee-1',
    conversationId: 'cid-auto-ack-delay', profile: 'corp-a:user-1', text: '@冯帅 已授权',
    at: Date.now(), receivedAt: Date.now(), status: 'received', autoCancelled: false, suggestion: null, reply: null,
  }
  service.state.messages.push(record)
  service.pendingPopups.add(record)
  service.popupEligible.add(record)
  await service.refreshSuggestion(record.id)
  assert.equal(record.suggestion.text, '收到')
  assert.equal(sends, 0)
  await service.handleAction(makeCtx(), { type: 'popup-shown', id: record.id })
  await new Promise(resolve => setTimeout(resolve, 2100))
  assert.equal(sends, 1)
  assert.equal(record.reply.text, '收到')
  assert.equal(record.reply.auto, true)
})

test('发件人例外跨私聊和群，隔离同名与登录组织，恢复后不补发且重启保留', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { autoReply: true, autoSuggest: false })
  const build = (id, fields = {}) => ({ id, kind: 'dm', sender: '同名', senderId: 'u1', profile: 'p1', text: 'test', at: Date.now() + 1000, receivedAt: Date.now() - 1, ...fields })
  const dm = build('dm')
  const group = build('group', { kind: 'group', conversationId: 'group-id', status: 'suggesting' })
  const otherUser = build('other', { senderId: 'u2' })
  const otherOrg = build('org', { profile: 'p2' })
  service.state.messages.push(dm, group, otherUser, otherOrg)
  const toggle = (enabled) => service.handleAction(makeCtx(), { type: 'set-sender-auto-reply', id: dm.id, enabled })
  assert.equal((await toggle('false')).ok, false)
  assert.equal((await toggle(false)).ok, true)
  assert.equal(group.autoCancelled, true)
  assert.equal(service.canAutoReply(group), false)
  assert.equal(service.canAutoReply(otherUser), true)
  assert.equal(service.canAutoReply(otherOrg), true)
  assert.equal(service.snapshot().messages.find(m => m.id === 'group').senderAutoReplyBlocked, true)
  const sources = service.snapshot().sources
  assert.equal(sources.find(s => s.key === 'dm:u1').senderAutoReplyAvailable, false, '跨登录组织的来源不应指向任意一个人')
  assert.equal(sources.find(s => s.key === 'group:group-id').senderAutoReplyAvailable, false)
  assert.equal(sources.find(s => s.key === 'dm:u2').senderAutoReplyMessageId, 'other')
  assert.equal(service.autoReplyBlocker(group), 'sender-blocked')
  const reloaded = new DingTalkBridgeService(makeCtx(), {})
  await reloaded.loadState()
  assert.equal(reloaded.snapshot().messages.find(m => m.id === 'dm').senderAutoReplyBlocked, true)
  const receivedBeforeResume = Date.now() - 1
  assert.equal((await toggle(true)).ok, true)
  assert.equal(service.canAutoReply(group), false)
  assert.equal(service.canAutoReply(build('never-seen', { receivedAt: receivedBeforeResume })), false)
  assert.equal(service.canAutoReply(build('fresh', { receivedAt: Date.now() + 1 })), true)
})

test('发到第一段后拉黑，剩余段落不发送，也不跨账号重试', async () => {
  const ctx = makeCtx()
  const service = new DingTalkBridgeService(ctx, { autoReply: true, multiSendDelayMs: 100 })
  service.saveState = async () => {}
  const message = { id: 'multi', kind: 'dm', text: 'test', senderId: 'u1', profile: 'p1', at: Date.now() + 1000,
    suggestion: { text: '一', ok: true, confidence: 0.95, needsHuman: false, contextCount: 4, imageCount: 1 } }
  service.state.messages.push(message)
  let sent = 0
  service.runReplyCommand = async (args) => {
    assert.ok(args.includes('p1'))
    sent++
    await service.handleAction(ctx, { type: 'set-sender-auto-reply', id: message.id, enabled: false })
    return { code: 0, stdout: '{}', stderr: '' }
  }
  await service.deliver(message, '一', { auto: true, replies: ['一', '二'] })
  assert.equal(sent, 1)
  assert.equal(message.reply.text, '一')
  assert.equal(message.autoReplyDecision.code, 'sender-blocked')
  assert.deepEqual(message.reply.analysisSource, { kind: 'conversation', contextCount: 4, imageCount: 1, citations: [] })
  assert.equal(message.autoCancelled, true)
  assert.equal(message.reply.ok, false)
  const another = { ...message, id: 'another', senderId: 'u2', autoCancelled: false }
  sent = 0
  service.runReplyCommand = async () => { sent++; return { code: 1, stdout: '', stderr: 'profile not found' } }
  await service.deliver(another, '一', { auto: true })
  assert.equal(sent, 1)
})

test('resetInbox 清空收件箱并记下原因', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false })
  service.ingest('profile-1', dmEvent({ event_id: 'e-a' }))
  service.ingest('profile-1', dmEvent({ event_id: 'e-b' }))
  assert.equal(service.snapshot().messages.length, 2)

  service.resetInbox('重新授权成功，已清空旧消息')
  const snapshot = service.snapshot()
  assert.equal(snapshot.messages.length, 0)
  assert.equal(snapshot.sources.length, 0)
  assert.match(snapshot.inboxNotice, /重新授权/)
})

test('snapshot 暴露 autoReplyAt / autoCancelled / inboxNotice', () => {
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: true })
  service.ingest('profile-1', dmEvent({ event_id: 'e-c' }))
  service.state.messages[0].autoCancelled = true
  const snapshot = service.snapshot()
  assert.equal(typeof snapshot.autoReplyAt, 'number')
  assert.ok(snapshot.autoReplyAt > 0)
  assert.equal(snapshot.messages[0].autoCancelled, true)
  assert.equal(typeof snapshot.inboxNotice, 'string')
})

test('GET /media 返回图片字节流', async () => {
  const home = await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false })
  const id = 'msg-media-1'
  const file = join(home, 'integrations', 'dingtalk-bridge', 'media', 'shot.png')
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]))
  service.state.messages = [
    {
      id,
      kind: 'dm',
      sender: '张三',
      senderId: 'open-zhangsan',
      text: '[图片]',
      at: Date.now(),
      status: 'suggested',
      images: [{ mediaId: '@m', file: 'media/shot.png', mediaType: 'image/png', bytes: 12, state: 'ready' }],
    },
  ]

  const res = makeRes()
  await service.dispatchHttp(
    makeCtx(),
    makeReq({ method: 'GET', url: `/api/dingtalk-bridge/media?id=${encodeURIComponent(id)}&i=0` }),
    res,
  )
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'image/png')
  assert.equal(String(res.headers['content-length']), '12')

  const missing = makeRes()
  await service.dispatchHttp(makeCtx(), makeReq({ method: 'GET', url: '/api/dingtalk-bridge/media?id=nope&i=0' }), missing)
  assert.equal(missing.statusCode, 404)
})

test('GET /icon 返回插件图标 PNG', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false })
  const captured = { statusCode: 0, headers: null, bytes: null }
  const res = {
    statusCode: 0,
    headers: null,
    writeHead(status, headers) {
      captured.statusCode = status
      captured.headers = headers
      this.statusCode = status
      this.headers = headers
      return this
    },
    write() {
      return true
    },
    end(chunk) {
      captured.bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''))
      return this
    },
    on() {
      return this
    },
  }
  await service.dispatchHttp(makeCtx(), makeReq({ method: 'GET', url: '/api/dingtalk-bridge/icon' }), res)
  assert.equal(captured.statusCode, 200)
  assert.equal(captured.headers['content-type'], 'image/png')
  assert.ok(captured.bytes.length > 1000, `icon bytes ${captured.bytes.length}`)
  assert.equal(captured.bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
})

test('buildSendArgs 重试时换新的幂等键，避免钉钉判重复', () => {
  const record = { id: 'evt-9', kind: 'dm', senderId: 'open-a' }
  const first = buildSendArgs({ record, body: '你好' })
  const second = buildSendArgs({ record, body: '你好', attempt: 1 })
  const third = buildSendArgs({ record, body: '你好', attempt: 2 })
  const keyOf = (args) => args[args.indexOf('--idempotency-key') + 1]
  assert.equal(keyOf(first), 'dsh-dingtalk-evt-9')
  assert.equal(keyOf(second), 'dsh-dingtalk-evt-9-r2')
  assert.equal(keyOf(third), 'dsh-dingtalk-evt-9-r3')
  assert.notEqual(keyOf(first), keyOf(second))
})

test('isDuplicateSendFailure 识别钉钉幂等键重复报错', () => {
  assert.equal(
    isDuplicateSendFailure(
      "sendPersonalMessageByServerPush error: Request is repeated with uuid 'dsh-dingtalk-dbd370157d19431a8dbac6166ceaab98'.",
    ),
    true,
  )
  assert.equal(isDuplicateSendFailure('confirmation_required'), false)
  assert.equal(isDuplicateSendFailure(''), false)
})

test('撞过幂等键的历史记录重发时直接从 -r2 起', () => {
  // 单独验证「重试计数」规则：attempt 从 0 开始，撞键后至少从 1 起
  const record = { id: 'evt-old', kind: 'dm', senderId: 'open-a' }
  const burned = { reply: { ok: false, duplicate: true }, sendAttempts: 0 }
  const attempt = Math.max(0, Number(burned.sendAttempts) || 0, burned.reply.duplicate ? 1 : 0)
  const args = buildSendArgs({ record, body: '重发一次', attempt })
  const key = args[args.indexOf('--idempotency-key') + 1]
  assert.equal(key, 'dsh-dingtalk-evt-old-r2')
})

test('composeReplyBody 群消息先 @ 发送人，私信不 @', () => {
  const group = { id: 'e1', kind: 'group', senderId: 'open-zhangsan', conversationId: 'cid-1' }
  const dm = { id: 'e2', kind: 'dm', senderId: 'open-zhangsan', conversationId: 'cid-2' }

  assert.equal(composeReplyBody({ record: group, text: '收到', atSender: true }), '<@open-zhangsan> 收到')
  assert.equal(composeReplyBody({ record: group, text: '收到', atSender: false }), '收到')
  assert.equal(composeReplyBody({ record: dm, text: '收到', atSender: true }), '收到')
  assert.equal(
    composeReplyBody({ record: group, text: '收到', replyPrefix: '[AI] ', atSender: true }),
    '<@open-zhangsan> [AI] 收到',
  )
  // 群消息缺少 openDingTalkId 时不能拼出半截占位符。
  assert.equal(composeReplyBody({ record: { ...group, senderId: '' }, text: '收到', atSender: true }), '收到')
})

test('buildSendArgs 群 @ 回复带 --at-open-dingtalk-ids，私信不带', () => {
  const group = { id: 'e1', kind: 'group', senderId: 'open-zhangsan', conversationId: 'cid-1' }
  const dm = { id: 'e2', kind: 'dm', senderId: 'open-zhangsan', conversationId: 'cid-2' }

  const groupArgs = buildSendArgs({ record: group, body: '<@open-zhangsan> 收到', atSender: true })
  assert.ok(groupArgs.includes('--at-open-dingtalk-ids'))
  assert.equal(groupArgs[groupArgs.indexOf('--at-open-dingtalk-ids') + 1], 'open-zhangsan')

  const groupOff = buildSendArgs({ record: group, body: '收到', atSender: false })
  assert.ok(!groupOff.includes('--at-open-dingtalk-ids'))

  const dmArgs = buildSendArgs({ record: dm, body: '收到', atSender: true })
  assert.ok(!dmArgs.includes('--at-open-dingtalk-ids'))
})

test('shouldAtSender 只在群消息 + 有 openDingTalkId 时成立，可被配置关掉', () => {
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false })
  assert.equal(service.shouldAtSender({ kind: 'group', senderId: 'u1', conversationId: 'c1' }), true)
  assert.equal(service.shouldAtSender({ kind: 'dm', senderId: 'u1', conversationId: 'c1' }), false)
  assert.equal(service.shouldAtSender({ kind: 'group', senderId: '', conversationId: 'c1' }), false)
  assert.equal(service.shouldAtSender(null), false)

  const off = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false, groupReplyAt: false })
  assert.equal(off.shouldAtSender({ kind: 'group', senderId: 'u1', conversationId: 'c1' }), false)
  assert.equal(off.snapshot().groupReplyAt, false)
})

test('每个来源的滑动窗口只保留最近 N 条', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, windowMessages: 3 })
  const base = Date.now() - 10_000
  for (let index = 0; index < 5; index += 1) {
    service.ingest(
      'profile-1',
      dmEvent({ event_id: `e-w${index}`, message_id: `m-w${index}`, content: `第 ${index} 条`, create_time: base + index * 1000 }),
    )
  }
  const list = service.windows.get('dm:open-zhangsan')
  assert.equal(list.length, 3)
  assert.deepEqual(
    list.map((item) => item.text),
    ['第 2 条', '第 3 条', '第 4 条'],
  )
  assert.equal(service.snapshot().windowMessages, 3)
  assert.equal(service.snapshot().windowCount, 1)
})

test('不同来源各自维护独立的窗口，互不串味', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, windowMessages: 5 })
  const base = Date.now() - 10_000
  service.ingest('profile-1', dmEvent({ event_id: 'a1', message_id: 'a1', content: '张三的第一句', create_time: base }))
  service.ingest(
    'profile-1',
    dmEvent({
      event_id: 'b1',
      message_id: 'b1',
      sender: '李四',
      sender_open_dingtalk_id: 'open-lisi',
      conversation_id: 'cid-dm-2',
      content: '李四的第一句',
      create_time: base + 500,
    }),
  )
  service.ingest('profile-1', dmEvent({ event_id: 'a2', message_id: 'a2', content: '张三的第二句', create_time: base + 1000 }))

  const zhangsan = service.windows.get('dm:open-zhangsan')
  const lisi = service.windows.get('dm:open-lisi')
  assert.deepEqual(zhangsan.map((item) => item.text), ['张三的第一句', '张三的第二句'])
  assert.deepEqual(lisi.map((item) => item.text), ['李四的第一句'])
  assert.equal(service.snapshot().windowCount, 2)
})

test('buildHistory 只取本来源窗口里的消息', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, windowMessages: 4, remoteContext: false })
  const base = Date.now() - 20_000
  service.ingest('profile-1', dmEvent({ event_id: 'x1', message_id: 'x1', content: '张三问：报表好了吗', create_time: base }))
  service.ingest(
    'profile-1',
    dmEvent({
      event_id: 'y1',
      message_id: 'y1',
      sender: '李四',
      sender_open_dingtalk_id: 'open-lisi',
      conversation_id: 'cid-dm-2',
      content: '李四问：合同签了吗',
      create_time: base + 1000,
    }),
  )
  service.ingest('profile-1', dmEvent({ event_id: 'x2', message_id: 'x2', content: '张三又说：尽快', create_time: base + 2000 }))
  const record = service.state.messages.find((item) => item.messageId === 'x2')
  const history = await service.buildHistory(record)
  assert.deepEqual(
    history.map((item) => item.text),
    ['张三问：报表好了吗'],
  )
  assert.ok(history.every((item) => !item.text.includes('李四')))
})

test('滑动窗口会持久化，重启后上下文不丢', async () => {
  const dir = await useFreshHome()
  const first = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, windowMessages: 3 })
  const base = Date.now() - 5_000
  first.ingest('profile-1', dmEvent({ event_id: 'p1', message_id: 'p1', content: '持久化一', create_time: base }))
  first.ingest('profile-1', dmEvent({ event_id: 'p2', message_id: 'p2', content: '持久化二', create_time: base + 1000 }))
  await first.saveState()

  const second = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, windowMessages: 3 })
  await second.loadState()
  const restored = second.windows.get('dm:open-zhangsan')
  assert.ok(Array.isArray(restored))
  assert.deepEqual(restored.map((item) => item.text), ['持久化一', '持久化二'])
  assert.equal(second.snapshot().windowCount, 1)
  assert.ok(dir.length > 0)
})

test('清空收件箱会同时清掉所有滑动窗口', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false })
  service.ingest('profile-1', dmEvent({ event_id: 'c1', message_id: 'c1', content: '清空前的消息' }))
  assert.equal(service.windows.size, 1)
  service.resetInbox('收件箱已清空')
  assert.equal(service.windows.size, 0)
  assert.equal(service.snapshot().windowCount, 0)
})

test('HTTP /action 可以调整上下文窗口并持久化', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false })

  const res = makeRes()
  await service.dispatchHttp(
    makeCtx(),
    makeReq({ method: 'POST', url: '/api/dingtalk-bridge/action', body: JSON.stringify({ type: 'set-window-messages', value: 9 }) }),
    res,
  )
  assert.equal(res.statusCode, 200)
  assert.equal(service.snapshot().windowMessages, 9)
  assert.equal(service.config.windowMessages, 9)

  // 落盘后新实例读回来还是 9
  const reloaded = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false })
  await reloaded.loadState()
  assert.equal(reloaded.config.windowMessages, 9)

  // 越界值会被夹到 2–20
  const clampHigh = makeRes()
  await service.dispatchHttp(
    makeCtx(),
    makeReq({ method: 'POST', url: '/api/dingtalk-bridge/action', body: JSON.stringify({ type: 'set-window-messages', value: 99 }) }),
    clampHigh,
  )
  assert.equal(service.config.windowMessages, 20)

  const clampLow = makeRes()
  await service.dispatchHttp(
    makeCtx(),
    makeReq({ method: 'POST', url: '/api/dingtalk-bridge/action', body: JSON.stringify({ type: 'set-window-messages', value: 1 }) }),
    clampLow,
  )
  assert.equal(service.config.windowMessages, 2)

  // 调小窗口会立刻裁剪已有窗口
  service.windows.set('dm:x', [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ direction: 'in', sender: 'x', text: `m${n}`, at: n, key: `k${n}` })))
  const shrink = makeRes()
  await service.dispatchHttp(
    makeCtx(),
    makeReq({ method: 'POST', url: '/api/dingtalk-bridge/action', body: JSON.stringify({ type: 'set-window-messages', value: 3 }) }),
    shrink,
  )
  assert.deepEqual(
    service.windows.get('dm:x').map((item) => item.text),
    ['m6', 'm7', 'm8'],
  )
})

test('parseSuggestion 支持模型返回多条 replies', () => {
  const parsed = parseSuggestion('{"reply":"第一条","replies":["第一条","第二条","第二条","第三条"],"confidence":0.9,"reason":"对方要求连发"}')
  assert.equal(parsed.ok, true)
  assert.equal(parsed.reply, '第一条')
  assert.deepEqual(parsed.replies, ['第一条', '第二条', '第三条'])
  assert.equal(parsed.confidence, 0.9)
})

test('parseSuggestion 没有 replies 时 replies 就是单条', () => {
  const parsed = parseSuggestion('{"reply":"收到","confidence":0.8}')
  assert.deepEqual(parsed.replies, ['收到'])
  const plain = parseSuggestion('好的，我看一下')
  assert.deepEqual(plain.replies, ['好的，我看一下'])
})

test('planReplyParts 按配置决定单条还是多条', () => {
  // multiSend 关闭：永远一条（换行保留在正文里）
  assert.deepEqual(planReplyParts({ text: '第一行\n第二行', multiSend: false }), ['第一行\n第二行'])
  // 模型给了多条：按顺序拆开
  assert.deepEqual(planReplyParts({ text: '第一行', replies: ['一', '二'], max: 5 }), ['一', '二'])
  // 超过上限：截断
  assert.deepEqual(planReplyParts({ text: 'x', replies: ['1', '2', '3', '4'], max: 2 }), ['1', '2'])
  // 人工输入按换行拆
  assert.deepEqual(planReplyParts({ text: '好的\n马上办\n\n已经处理了' }), ['好的', '马上办', '已经处理了'])
  // 相邻重复与空行会被丢掉
  assert.deepEqual(planReplyParts({ text: '收到\n收到\n\n' }), ['收到'])
  // 完全没有内容
  assert.deepEqual(planReplyParts({ text: '   ' }), [])
})

test('buildSendArgs 连续多条时每条用不同的幂等键', () => {
  const record = { id: 'evt-multi', kind: 'dm', senderId: 'open-x', conversationId: 'cid-1' }
  const first = buildSendArgs({ record, body: '一' })
  const second = buildSendArgs({ record, body: '二', partIndex: 2 })
  const third = buildSendArgs({ record, body: '三', partIndex: 3, attempt: 1 })
  const keyOf = (args) => args[args.indexOf('--idempotency-key') + 1]
  assert.equal(keyOf(first), 'dsh-dingtalk-evt-multi')
  assert.equal(keyOf(second), 'dsh-dingtalk-evt-multi-p2')
  assert.equal(keyOf(third), 'dsh-dingtalk-evt-multi-p3-r2')
})

test('buildInstallArgs 拼出 npm 全局安装命令（可指定版本与源）', () => {
  assert.deepEqual(buildInstallArgs({ target: '1.0.68', registry: 'https://registry.npmmirror.com/' }), [
    'install',
    '-g',
    'dingtalk-workspace-cli@1.0.68',
    '--no-fund',
    '--no-audit',
    '--registry=https://registry.npmmirror.com/',
  ])
  // 不带版本号时安装 latest，`v` 前缀会被去掉，源为空时回退官方源。
  assert.deepEqual(buildInstallArgs({ target: 'v1.0.70', registry: '  ' }), [
    'install',
    '-g',
    'dingtalk-workspace-cli@1.0.70',
    '--no-fund',
    '--no-audit',
    '--registry=https://registry.npmjs.org/',
  ])
  assert.equal(buildInstallArgs({})[2], 'dingtalk-workspace-cli')
})

test('looksLikeMissingCommand 能识别各平台的「命令不存在」提示', () => {
  assert.equal(looksLikeMissingCommand("'dws' 不是内部或外部命令，也不是可运行的程序或批处理文件。"), true)
  assert.equal(looksLikeMissingCommand('spawn dws ENOENT'), true)
  assert.equal(looksLikeMissingCommand('bash: dws: command not found'), true)
  assert.equal(looksLikeMissingCommand('无法将“dws”项识别为 cmdlet'), true)
  // 业务错误不能被误判成「没装」。
  assert.equal(looksLikeMissingCommand('未找到已登录的钉钉组织'), false)
  assert.equal(looksLikeMissingCommand(''), false)
})

test('dws 缺失时 checkTool 把安装状态标成 missing，并给出安装提示', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), {
    dwsPath: 'dws-command-that-does-not-exist-xyz',
    autoSuggest: false,
    autoReply: false,
    dwsRegistry: 'https://registry.npmmirror.com/',
  })
  // discover:false —— 这台机器上可能真的装了 dws，这里只验「配置的路径不可用」时的判定。
  const tool = await service.checkTool({ discover: false })
  assert.equal(tool.ok, false)
  assert.equal(service.install.status, 'missing')
  assert.match(service.install.log, /未检测到 dws/)
  assert.match(service.install.log, /安装 dws/)
  assert.match(service.install.log, /registry\.npmmirror\.com/)

  const snap = service.snapshot()
  assert.equal(snap.install.status, 'missing')
  assert.equal(snap.install.currentVersion, '')
  assert.equal(snap.tool.ok, false)
})

test('自动安装记下的 dws 路径会持久化，重启后不再退回「未安装」', async () => {
  const home = await useFreshHome()
  const fakeDws = join(home, 'vendor-dws.exe')
  await writeFile(fakeDws, 'stub', 'utf8')

  const first = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false })
  first.config.dwsPath = fakeDws
  await first.saveState()

  const second = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false })
  assert.equal(second.config.dwsPath, 'dws')
  await second.loadState()
  assert.equal(second.config.dwsPath, fakeDws)

  // 用户显式配置了 dwsPath 时，存档不能覆盖它。
  const third = new DingTalkBridgeService(makeCtx(), { dwsPath: 'dws-custom-path', autoSuggest: false, autoReply: false })
  await third.loadState()
  assert.equal(third.config.dwsPath, 'dws-custom-path')
})

// ---- 免 npm 安装链路 ----

function makeTarEntry(name, content, mode = 0o644) {
  const body = Buffer.from(content, 'utf8')
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'utf8')
  header.write('0000000\0', 108, 8, 'utf8')
  header.write('0000000\0', 116, 8, 'utf8')
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8')
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'utf8')
  header.write('        ', 148, 8, 'utf8')
  header.write('0', 156, 1, 'utf8')
  header.write('ustar\0', 257, 6, 'utf8')
  header.write('00', 263, 2, 'utf8')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8')
  const padding = Buffer.alloc((512 - (body.length % 512)) % 512)
  return Buffer.concat([header, body, padding])
}

function makeTarball(entries) {
  const blocks = entries.map(([name, content, mode]) => makeTarEntry(name, content, mode))
  const end = Buffer.alloc(1024)
  return gzipSync(Buffer.concat([...blocks, end]))
}

test('tarballUrl 优先用元数据里的地址，缺失时按包名拼', () => {
  assert.equal(
    tarballUrl({ version: '1.0.68', dist: { tarball: 'https://example.com/x.tgz' } }),
    'https://example.com/x.tgz',
  )
  assert.equal(
    tarballUrl({ version: '1.0.68' }),
    'https://registry.npmjs.org/dingtalk-workspace-cli/-/dingtalk-workspace-cli-1.0.68.tgz',
  )
})

test('extractTarGz 解出文件并剥掉 npm 的 package/ 前缀', async () => {
  const dir = await mkdtemp(join(home, 'tar-'))
  const buffer = makeTarball([
    ['package/package.json', '{"name":"demo"}'],
    ['package/bin/run.js', 'console.log(1)', 0o755],
  ])
  const files = await extractTarGz(buffer, dir)
  assert.equal(files.length, 2)
  const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'demo')
  assert.ok(existsSync(join(dir, 'bin', 'run.js')))
})

test('extractTarGz 拒绝跳出目标目录的路径', async () => {
  const dir = await mkdtemp(join(home, 'tar-'))
  const buffer = makeTarball([['package/../evil.txt', 'x']])
  await assert.rejects(() => extractTarGz(buffer, dir), /路径/)
  assert.equal(existsSync(join(dirname(dir), 'evil.txt')), false)
})

test('findNode 能找到可执行的 node，安装目录落在插件数据目录下', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false })
  const node = await service.findNode()
  assert.notEqual(node, '')
  const dir = service.runtimePackageDir()
  assert.ok(dir.endsWith(join('dws-runtime', 'node_modules', 'dingtalk-workspace-cli')))
})

test('dws 不可用时点授权会先提示安装 dws，而不是直接报命令不存在', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), {
    autoSuggest: false,
    autoReply: false,
    dwsPath: 'dws-not-installed-for-test',
  })
  await service.checkTool({ discover: false })
  const result = await service.startLogin()
  assert.equal(result.ok, false)
  assert.equal(service.snapshot().login.status, 'failed')
  assert.match(service.snapshot().login.message, /安装 dws/)
})

test('没登录钉钉时授权入口不会被「dws 未就绪」挡住', async () => {
  await useFreshHome()
  // dws 二进制可用（tool.ok=true），但还没有任何登录组织——新机器首次使用的正常状态。
  const service = new DingTalkBridgeService(makeCtx(), {
    autoSuggest: false,
    autoReply: false,
    dwsPath: 'dws-not-installed-for-test',
  })
  service.tool = { ok: true, version: '1.0.68', error: '', checkedAt: Date.now() }
  service.state.profiles = []
  service.state.loginNotice = '未找到已登录的钉钉组织，请点击右上角「钉钉授权」登录'

  const snapshot = service.snapshot()
  assert.equal(snapshot.tool.ok, true, '「没登录」不应该把 dws 标成不可用')
  assert.match(String(snapshot.loginNotice), /钉钉授权/)

  const started = await service.startLogin()
  assert.notEqual(started.error, 'dws not ready', '旧实现会在这里永久卡住用户')
  assert.ok(['pending', 'failed'].includes(service.login.status))
  await service.cancelLogin()
  assert.equal(service.login.status, 'idle')
})

test('安装步骤记录状态与耗时，结束时把没走到的步骤标成 skipped', () => {
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false })
  service.beginInstallSteps([
    ['resolve', '读取版本信息'],
    ['download', '下载安装包'],
    ['extract', '解压安装包'],
  ])
  assert.equal(service.install.steps.length, 3)
  assert.equal(service.install.steps[0].status, 'pending')
  assert.ok(service.install.startedAt > 0)

  service.markStep('resolve', 'running', 'v1.0.68')
  service.markStep('resolve', 'done', 'v1.0.68')
  service.markStep('download', 'running', '已下载 1.2 MB')
  const steps = service.install.steps
  assert.equal(steps[0].status, 'done')
  assert.equal(steps[0].detail, 'v1.0.68')
  assert.equal(steps[1].status, 'running')
  assert.equal(steps[1].detail, '已下载 1.2 MB')
  assert.equal(steps[2].status, 'pending')

  service.finishInstallSteps(false)
  assert.equal(service.install.steps[1].status, 'error')
  assert.equal(service.install.steps[2].status, 'skipped')
  assert.ok(service.install.finishedAt > 0)
})

test('extractTarGz 支持解压进度回调', async () => {
  const dir = await mkdtemp(join(home, 'tar-progress-'))
  const seen = []
  const files = await extractTarGz(makeTarball([['package/a.txt', 'aaa']]), dir, (count) => seen.push(count))
  assert.equal(files.length, 1)
  assert.deepEqual(seen, [], '文件数不足 50 时不回调，避免刷屏')
})

test('dws 装在插件数据目录时，即使 dwsPath 丢了也能自己找回来', { skip: process.platform !== 'win32' }, async () => {
  const home = await useFreshHome()
  const vendorDir = join(home, 'integrations', 'dingtalk-bridge', 'dws-runtime', 'node_modules', 'dingtalk-workspace-cli', 'vendor')
  await mkdir(vendorDir, { recursive: true })
  const stub = join(vendorDir, 'dws.cmd')
  await writeFile(stub, '@echo off\r\necho dws version 1.0.68\r\n', 'utf8')

  const service = new DingTalkBridgeService(makeCtx(), { dwsPath: FAKE_DWS, autoSuggest: false, autoReply: false })

  // 候选清单里，插件数据目录排在「全局 node_modules」之前（先找自己装的）。
  const candidates = service.dwsCandidates()
  assert.equal(
    candidates[1],
    join(vendorDir, 'dws.exe'),
  )
  assert.equal(candidates[candidates.length - 1], 'dws')

  // 只看我们自己造的这份候选（避免真的去跑机器上已装的 dws，结果受环境影响）。
  service.dwsCandidates = () => [stub]
  const tool = await service.checkTool()

  assert.equal(tool.ok, true)
  assert.equal(tool.version, '1.0.68')
  assert.equal(service.config.dwsPath, stub)
  assert.equal(service.snapshot().dwsPath, stub)
  assert.ok(service.snapshot().dwsRuntimeDir.endsWith(join('dws-runtime', 'node_modules', 'dingtalk-workspace-cli')))

  // 找回的路径要落盘，重启后不用再找一遍。
  const saved = JSON.parse(await readFile(join(home, 'integrations', 'dingtalk-bridge', 'state.json'), 'utf8'))
  assert.equal(saved.dwsPath, stub)

  const again = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false })
  await again.loadState()
  assert.equal(again.config.dwsPath, stub)
})

test('退出登录只清登录态，不会把 dws 说成未安装', { skip: process.platform !== 'win32' }, async () => {
  const home = await useFreshHome()
  const stub = join(home, 'fake-dws-logout.cmd')
  await writeFile(stub, '@echo off\r\nexit /b 0\r\n', 'utf8')

  const service = new DingTalkBridgeService(makeCtx(), { dwsPath: stub, autoSuggest: false, autoReply: false })
  service.tool = { ok: true, version: '1.0.68', error: '', checkedAt: Date.now() }
  service.install = { ...service.install, status: 'ready', currentVersion: '1.0.68' }
  service.state.profiles = [{ profile: 'p1', status: 'active', corpName: '星海科技', userName: '张三' }]
  service.state.selfName = '张三'
  service.stopAllListeners = async () => {}

  const result = await service.logoutAll({ quiet: true })
  const snap = service.snapshot()

  assert.equal(result.ok, true)
  // 关键：dws 依然可用，界面不该出现「dws 未就绪 / 未检测到 dws 命令」。
  assert.equal(snap.tool.ok, true)
  assert.equal(snap.tool.version, '1.0.68')
  assert.equal(snap.install.status, 'ready')
  // 登录态被清掉，并留下「请重新授权」的提示。
  assert.equal(snap.profiles.length, 0)
  assert.equal(snap.selfName, '')
  assert.match(snap.loginNotice, /已退出钉钉登录/)
})

test('模型返回 reply 为空的 JSON 时，不会把整段 JSON 当成草稿', () => {
  const raw =
    '{"reply":"","confidence":0.0,"needsHuman":true,"reason":"对方发的是图片，无法识别图片内容，缺少判断依据，需要本人查看后回复"}'
  const result = parseSuggestion(raw)
  assert.equal(result.ok, false)
  assert.equal(result.reply, '')
  assert.deepEqual(result.replies, [])
  assert.equal(result.format, 'json-empty')
  assert.equal(result.needsHuman, true)
  assert.match(result.reason, /图片/)
  // 关键：草稿里绝不能出现 JSON 片段
  assert.ok(!result.reply.includes('{'))
})

test('looksLikeJsonEnvelope 只拦「模型原始 JSON」，不误伤正常回复', () => {
  assert.equal(looksLikeJsonEnvelope('{"reply":"","confidence":0}'), true)
  assert.equal(looksLikeJsonEnvelope('  {"replies":["a"],"needsHuman":true}  '), true)
  assert.equal(looksLikeJsonEnvelope('好的，我看一下'), false)
  assert.equal(looksLikeJsonEnvelope('{"a":1}'), false)
  assert.equal(looksLikeJsonEnvelope('{不是 json}'), false)
})

test('deliver 拒绝把模型原始 JSON 发到钉钉，并给出可读错误', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false })
  const record = {
    id: 'msg-json-body',
    kind: 'dm',
    sender: '张三',
    senderId: 'openIdZhangSan000000000000000000',
    text: '你好',
    at: Date.now(),
    status: 'suggested',
    images: [],
  }
  service.state.messages = [record]

  const ok = await service.deliver(record, '{"reply":"","confidence":0.0,"needsHuman":true,"reason":"看不见图"}')
  assert.equal(ok, false)
  assert.equal(record.status, 'failed')
  assert.equal(record.reply.ok, false)
  assert.match(record.reply.error, /原始 JSON/)
})

test('send-reply 在没有建议也没有输入时直接拒绝，不去调用 dws', async () => {
  await useFreshHome()
  const service = new DingTalkBridgeService(makeCtx(), { autoSuggest: false, autoReply: false })
  service.state.messages = [
    {
      id: 'msg-empty-reply',
      kind: 'dm',
      sender: '张三',
      senderId: 'openIdZhangSan000000000000000000',
      text: '你好',
      at: Date.now(),
      status: 'needs-human',
      suggestion: { text: '', replies: [], ok: false, reason: '看不见图' },
    },
  ]
  const result = await service.handleAction(makeCtx(), { type: 'send-reply', id: 'msg-empty-reply', text: '' })
  assert.equal(result.ok, false)
  assert.match(String(result.error), /回复内容为空/)
})

test('喂给模型的条数跟着滑动窗口走，旧的 contextMessages 不再生效', async () => {
  await useFreshHome()
  // 故意把 contextMessages 设成 1：按老逻辑只会喂 1 条，现在应该按窗口大小 4 条走。
  const service = new DingTalkBridgeService(makeCtx(), {
    autoSuggest: false,
    windowMessages: 4,
    contextMessages: 1,
    remoteContext: false,
  })
  assert.equal(service.snapshot().contextMessages, 4)
  assert.equal(service.config.contextMessages, service.config.windowMessages)

  const base = Date.now() - 30_000
  for (let i = 1; i <= 4; i += 1) {
    service.ingest(
      'profile-1',
      dmEvent({ event_id: `w${i}`, message_id: `w${i}`, content: `第 ${i} 句`, create_time: base + i * 1000 }),
    )
  }
  const record = service.state.messages.find((item) => item.messageId === 'w4')
  const history = await service.buildHistory(record)
  assert.deepEqual(
    history.map((item) => item.text),
    ['第 1 句', '第 2 句', '第 3 句'],
  )

  // 改窗口大小后，喂给模型的条数立刻跟着变（不再是两套数字）。
  await service.handleAction(makeCtx(), { type: 'set-window-messages', value: 2 })
  assert.equal(service.snapshot().windowMessages, 2)
  assert.equal(service.snapshot().contextMessages, 2)
  const shrunk = await service.buildHistory(record)
  assert.deepEqual(
    shrunk.map((item) => item.text),
    ['第 3 句'],
  )
})

function archiveFixture(config = {}, ctx = makeCtx()) {
  const service = new DingTalkBridgeService(ctx, { autoSuggest: false, remoteContext: false, ...config })
  const action = (type, rest = {}) => service.handleAction(ctx, { type, ...rest })
  function ingest(id, fields) {
    service.ingest('profile-1', dmEvent({ event_id: id, message_id: id, ...fields }))
  }
  return { service, action, ingest }
}

test('归档整批原子落盘，保留新消息、已读档附件和去重，不允许回复归档', async () => {
  await useFreshHome()
  const { service, action, ingest } = archiveFixture()
  assert.equal(service.snapshot().archiveRetentionDays, 7)
  ingest('a1', { content: '待查的周报' })
  ingest('a2', { sender: '另一人', content: '归档其他来源' })
  const item = service.findMessage('a1')
  item.needsHuman = true
  item.suggestion = { ok: true, text: '请查收' }
  item.reply = { ok: true, text: '收到' }
  item.images = [{ file: 'media/archived.png', state: 'ready', mediaType: 'image/png' }]
  await mkdir(service.mediaDir(), { recursive: true })
  await writeFile(join(service.mediaDir(), 'archived.png'), Buffer.from('archived bytes'))
  assert.equal(service.snapshot().pendingCount, 1)
  await service.saveChain
  const { promise: started, resolve: markStarted } = Promise.withResolvers()
  const { promise: resume, resolve: release } = Promise.withResolvers()
  const write = service.writeState.bind(service)
  service.writeState = async (payload) => {
    if (payload.archives.length && !payload.messages.length) {
      markStarted()
      await resume
    }
    return write(payload)
  }
  const archiving = action('archive-all')
  await started
  assert.equal(service.snapshot().messages.length, 2)
  assert.equal((await action('archive-all')).ok, false)
  assert.equal((await action('send-reply', { id: 'a1', text: '不应发送' })).ok, false)
  ingest('new-arrival')
  release()
  assert.deepEqual(await archiving, { ok: true, count: 2 })
  assert.deepEqual(service.snapshot().messages.map(message => message.id), ['new-arrival'])
  assert.equal(service.snapshot().pendingCount, 0)
  assert.equal(service.pendingPopups.has(item), false)
  await service.saveChain
  const { service: restored, action: restoredAction, ingest: restoredIngest } = archiveFixture()
  await restored.loadState()
  restoredIngest('a1')
  assert.deepEqual(restored.state.messages.map(message => message.id), ['new-arrival'])
  assert.equal(restored.snapshot().archiveCount, 2)
  const page = await restoredAction('list-archives', { query: '周报', sender: '张三' })
  assert.equal(page.total, 1)
  assert.equal(page.records[0].suggestion.text, '请查收')
  assert.equal(page.records[0].reply.text, '收到')
  assert.equal(Object.hasOwn(page.records[0].images[0], 'file'), false)
  const media = makeRes()
  await restored.dispatchHttp(makeCtx(), makeReq({ url: '/api/dingtalk-bridge/media?id=a1&i=0' }), media)
  assert.equal(media.statusCode, 200)
  assert.equal(media.headers['content-length'], String('archived bytes'.length))
  assert.equal(media.headers['cache-control'], 'private, no-store')
})

test('归档落盘失败不丢记录，也不阻塞后续保存', async () => {
  await useFreshHome()
  const { service, action, ingest } = archiveFixture()
  ingest('keep')
  await service.saveChain
  const write = service.writeState.bind(service)
  service.writeState = async payload => {
    if (payload.archives.length) throw Object.assign(new Error('test disk failure'), { code: 'ENOSPC' })
    return write(payload)
  }
  assert.equal((await action('archive-all')).ok, false)
  assert.equal(service.findMessage('keep')?.id, 'keep')
  assert.equal(service.snapshot().archiveCount, 0)
  assert.equal(JSON.parse(await readFile(service.statePath, 'utf8')).messages[0].id, 'keep')
  service.writeState = write
  assert.deepEqual(await action('archive-all'), { ok: true, count: 1 })
})

test('归档拒绝发送中的批次，已在生成的建议完成也不能补发', async () => {
  await useFreshHome()
  const { promise: started, resolve: enterModel } = Promise.withResolvers()
  const { promise: resume, resolve: finishModel } = Promise.withResolvers()
  const ctx = { get(name) {
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock' }) }
    if (name === 'llm') return { async *stream() {
      enterModel()
      await resume
      yield { type: 'text-delta', text: '{"reply":"确认收到","confidence":1,"needsHuman":false}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
    return null
  } }
  const { service, action, ingest } = archiveFixture({ autoReply: true }, ctx)
  let sends = 0
  service.runReplyCommand = async () => { sends++; throw new Error('Unexpected send') }
  ingest('generating', { create_time: Date.now() + 100 })
  const record = service.findMessage('generating')
  service.sendingReplies.add(record)
  assert.equal((await action('archive-all')).ok, false)
  service.sendingReplies.delete(record)
  const suggestion = service.refreshSuggestion('generating')
  await started
  assert.equal((await action('archive-all')).ok, true)
  finishModel()
  await suggestion
  assert.equal(sends, 0)
  assert.equal(service.state.archives[0].suggestion, null)
  assert.equal(service.state.autoReply, true)
})

test('7 天从归档时间计算，期限可即时修改并持久化，只删除到期归档未共享的图片', async () => {
  await useFreshHome()
  const { service, action, ingest } = archiveFixture()
  const day = 86400000
  const now = Date.now()
  ingest('old-a', { create_time: now - 100 * day })
  ingest('fresh-a', { create_time: now - 100 * day })
  ingest('shared-a')
  service.findMessage('old-a').images = ['media/expired.png', 'media/shared.png', '../outside.png'].map(file => ({ file }))
  service.findMessage('shared-a').images = [{ file: 'media/shared.png' }]
  await action('archive-all')
  for (const item of service.state.archives) item.archivedAt = item.id === 'fresh-a' ? now - 7 * day + 1 : now - 7 * day
  ingest('live')
  service.findMessage('live').images = [{ file: 'media/shared.png' }]
  await mkdir(service.mediaDir(), { recursive: true })
  await Promise.all(['expired.png', 'shared.png'].map(name => writeFile(join(service.mediaDir(), name), name)))
  await writeFile(join(dirname(service.dataDir()), 'outside.png'), 'untouched')
  assert.deepEqual(await service.cleanArchives({ now }), { ok: true, removed: 2 })
  assert.deepEqual(service.state.archives.map(item => item.id), ['fresh-a'])
  assert.deepEqual(service.state.messages.map(item => item.id), ['live'])
  assert.equal(existsSync(join(service.mediaDir(), 'expired.png')), false)
  assert.equal(existsSync(join(service.mediaDir(), 'shared.png')), true)
  assert.equal(existsSync(join(dirname(service.dataDir()), 'outside.png')), true)
  assert.equal((await action('archive-retention', { days: '7' })).ok, false)
  assert.equal((await action('archive-retention', { days: 0 })).ok, true)
  assert.equal((await service.cleanArchives({ now: now + 365 * day })).removed, 0)
  const { service: restored, action: restoredAction } = archiveFixture()
  await restored.loadState()
  assert.equal(restored.snapshot().archiveRetentionDays, 0)
  restored.state.archives[0].archivedAt = Date.now() - 8 * day
  assert.deepEqual(await restoredAction('archive-retention', { days: 7 }), { ok: true, removed: 1 })
  assert.equal(restored.snapshot().archiveCount, 0)
})

test('归档分页、归档日期范围和只读接口权限均有边界', async () => {
  await useFreshHome()
  const { service, action } = archiveFixture()
  const start = new Date(2026, 10, 27).getTime()
  const end = new Date(2026, 10, 28).getTime() - 1
  service.state.archives = Array.from({ length: 22 }, (_, n) => ({ id: String(n), archivedAt: end, text: 'test' }))
  service.state.archives.push({ id: 'exclude', archivedAt: end + 1, text: 'test' })
  const page = await action('list-archives', { from: start, to: end, page: 2 })
  assert.equal(page.page, 2)
  assert.equal(page.total, 22)
  assert.equal(page.records.length, 2)
  assert.equal((await action('list-archives', { from: '2026-02-30' })).ok, false)
  assert.equal((await action('list-archives', { from: end, to: start })).ok, false)
  const forMethod = makeRes()
  await service.dispatchHttp(makeCtx(), makeReq({ url: '/api/dingtalk-bridge/action?type=archive-all' }), forMethod)
  assert.equal(forMethod.statusCode, 405)
  const rejected = makeRes()
  const req = makeReq({ method: 'POST', url: '/api/dingtalk-bridge/action', body: JSON.stringify({ type: 'list-archives' }) })
  await service.dispatchHttp(makeCtx({ rejection: 401 }), req, rejected)
  assert.equal(rejected.statusCode, 401)
  const allowed = makeRes()
  await service.dispatchHttp(makeCtx(), req, allowed)
  assert.equal(allowed.statusCode, 200)
  assert.equal(JSON.parse(allowed.body).records.length, 20)
  assert.equal(Object.hasOwn(JSON.parse(allowed.body), 'state'), false)
})

test('旧版状态沿用 7 天默认值，启动时清理到期归档但保留收件箱', async () => {
  await useFreshHome()
  const { service } = archiveFixture()
  const now = Date.now()
  await service.writeState({
    version: 1,
    messages: [{ id: 'still-active', text: 'keep', at: now }],
    archives: [{ id: 'expired-on-start', text: 'expire', archivedAt: now - 8 * 86400000 }],
  })
  service.checkTool = async () => {}
  service.refreshProfiles = async () => {}
  service.startAllListeners = () => {}
  service.refreshVision = async () => {}
  await service.bootstrap()
  assert.equal(service.snapshot().archiveRetentionDays, 7)
  assert.equal(service.snapshot().archiveCount, 0)
  assert.equal(service.findMessage('still-active')?.text, 'keep')
  const disk = JSON.parse(await readFile(service.statePath, 'utf8'))
  assert.deepEqual(disk.archives, [])
  assert.equal(disk.messages.length, 1)
})

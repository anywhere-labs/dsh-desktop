import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkHubRouter } from '../lib/api.js'
import { WorkHubDB } from '../lib/storage/db.js'
import { buildDocumentChunks, buildMessageChunks, collectFateDocsDocuments, normalizeNarrativeSummary } from '../lib/reporting/narrative-report.js'

const tempDir = () => mkdtempSync(join(tmpdir(), 'workhub-narrative-report-'))

function postJson(router, url, body) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter()
    req.url = url
    req.method = 'POST'
    req.headers = { 'content-type': 'application/json', host: 'localhost' }
    const res = {
      writeHead(status) { this.status = status },
      end(text) {
        try { resolve({ status: this.status, body: JSON.parse(text) }) }
        catch (error) { reject(error) }
      },
    }
    router.handler(req, res).catch(reject)
    process.nextTick(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
    })
  })
}

function createFakeLlm(responses) {
  const prompts = []
  return {
    prompts,
    listProviders: () => [{ id: 'github-copilot', name: 'GitHub Copilot' }],
    listModels: async () => [{ id: 'gpt-6-luna', name: 'ChatGPT 6 Luna' }],
    async *stream(options) {
      prompts.push(options)
      assert.equal(options.provider, 'github-copilot')
      assert.equal(options.model, 'gpt-6-luna')
      assert.equal(Object.hasOwn(options, 'temperature'), false)
      const text = responses.shift()
      if (!text) throw new Error('unexpected model call')
      yield { type: 'text-delta', text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

function initDocsRepo(root) {
  mkdirSync(root, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: root })
  const dir = join(root, 'dsh-plugin-workhub', '智能报告')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, '智能报告.进度.md')
  writeFileSync(file, '# 智能报告进度\n\n本期先完成叙事总结。\n', 'utf8')
  const time = new Date('2026-12-01T10:00:00+08:00')
  utimesSync(file, time, time)
  return file
}

test('message chunks combine conversations while preserving every message id', () => {
  const chunks = buildMessageChunks([
    { id: 'chat_message:a', source_type: 'chat_message', chat_id: 'g1', chat_name: '产品群', chat_type: 'group', occurred_at: '2026-12-01T01:00:00Z', content: '讨论设备问题' },
    { id: 'chat_message:b', source_type: 'chat_message', chat_id: 'd1', chat_name: '同事私聊', chat_type: 'direct', occurred_at: '2026-12-01T01:01:00Z', content: '补充验证结果' },
  ], { maxChars: 2000 })
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].messageCount, 2)
  assert.deepEqual(chunks[0].evidenceIds, ['chat_message:a', 'chat_message:b'])
  assert.equal(chunks[0].conversationCount, 2)
  assert.match(chunks[0].text, /产品群/)
  assert.match(chunks[0].text, /同事私聊/)
})

test('summary validator rejects unsupported source ids and status labels', () => {
  const result = normalizeNarrativeSummary({
    overview: '本期围绕设备问题推进排查，仍需补充验证。',
    workstreams: [{ title: '设备排查', narrative: '已有讨论记录，后续需要验证。', status: 'done', evidenceIds: ['valid:1', 'invalid:2'] }],
  }, new Set(['valid:1']))
  assert.equal(result.workstreams[0].status, '待确认')
  assert.deepEqual(result.workstreams[0].evidenceIds, ['valid:1'])
})

test('FateDocs collector includes changed period Markdown and exposes line evidence', async () => {
  const root = tempDir()
  try {
    const file = initDocsRepo(root)
    const committedFile = join(root, 'dsh-plugin-workhub', '智能报告', '已提交调研.md')
    writeFileSync(committedFile, '# 已提交调研\n本期提交版本内容\n', 'utf8')
    const inPeriod = new Date('2026-12-01T10:00:00+08:00')
    utimesSync(committedFile, inPeriod, inPeriod)
    execFileSync('git', ['add', committedFile], { cwd: root })
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'add period doc'], {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_DATE: inPeriod.toISOString(), GIT_COMMITTER_DATE: inPeriod.toISOString() },
      stdio: 'ignore',
    })
    writeFileSync(committedFile, '# 后续修改\n报告期外版本\n', 'utf8')
    const afterPeriod = new Date('2026-12-04T10:00:00+08:00')
    utimesSync(committedFile, afterPeriod, afterPeriod)
    const outside = join(root, 'dsh-plugin-workhub', '智能报告', 'old.md')
    writeFileSync(outside, '# 旧文档\n', 'utf8')
    const old = new Date('2026-11-20T10:00:00+08:00')
    utimesSync(outside, old, old)
    const result = await collectFateDocsDocuments({ root, startDate: '2026-11-30', endDate: '2026-12-02' })
    assert.equal(result.status, 'ok')
    assert.equal(result.candidateDocuments, 2)
    assert.equal(result.includedDocuments, 2)
    const progress = result.documents.find((doc) => doc.path.endsWith('智能报告.进度.md'))
    const committed = result.documents.find((doc) => doc.path.endsWith('已提交调研.md'))
    assert.equal(progress.modifiedVia, 'worktree')
    assert.equal(committed.modifiedVia, 'commit')
    assert.match(committed.content, /本期提交版本内容/)
    assert.doesNotMatch(committed.content, /报告期外版本/)
    const chunks = buildDocumentChunks([progress])
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0].evidenceId, 'fatedocs:dsh-plugin-workhub/智能报告/智能报告.进度.md#L1-L3')
    assert.match(chunks[0].text, /叙事总结/)
    assert.ok(file.endsWith('智能报告.进度.md'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('narrative report requires explicit model consent and saves a summary with full source coverage', async () => {
  const root = tempDir()
  const previousProfile = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = root
  const db = new WorkHubDB(join(root, 'report.db'))
  const docsRoot = join(root, 'FateDocs')
  initDocsRepo(docsRoot)
  const responses = [
    JSON.stringify({
      summary: '群聊和私聊讨论设备问题及验证进展。',
      workstreams: [{ title: '设备排查', narrative: '围绕设备问题交换现象和下一步验证。', status: '推进中', evidenceIds: ['chat_message:group-message-1'] }],
      decisions: [], openItems: ['补充验证'],
    }),
    JSON.stringify({
      overview: '本期主要推进设备问题定位，并整理了报告能力。',
      workstreams: [{
        title: '设备问题定位', narrative: '讨论明确了现象，仍需补充验证。', status: '推进中',
        evidenceIds: ['chat_message:group-message-1', 'chat_message:direct-message-1', 'fatedocs:dsh-plugin-workhub/智能报告/智能报告.进度.md#L1-L3'],
      }],
      decisions: ['问题需在设备侧补充验证。'],
      openItems: ['完成设备验证。'],
      routineSummary: '重复提醒已合并。',
    }),
  ]
  const llm = createFakeLlm(responses)
  const dwsClient = {
    listRecentChats: async () => [
      { conversationId: 'group-1', name: '产品群', type: 'group', latestMessageTime: '2026-12-01 10:01:00' },
      { conversationId: 'direct-1', name: '同事私聊', type: 'direct', latestMessageTime: '2026-12-01 10:02:00' },
    ],
    fetchChatMessages: async ({ conversationId }) => ({
      messages: [{
        messageId: conversationId === 'group-1' ? 'group-message-1' : 'direct-message-1',
        sender: conversationId === 'group-1' ? 'teammate' : 'other',
        text: conversationId === 'group-1' ? '讨论设备问题' : '补充验证结果',
        createTime: conversationId === 'group-1' ? '2026-12-01 10:00:00' : '2026-12-01 10:02:00',
        conversationId,
      }],
      complete: true, hasMore: false, pageFailures: [],
    }),
  }
  const router = createWorkHubRouter({
    db,
    dwsClient,
    llm,
    fateDocsRoot: docsRoot,
    agentDefaultModel: { currentSelection: () => ({ provider: 'github-copilot', model: 'gpt-6-luna' }) },
    dingtalkLogin: { dispose() {} },
  })
  try {
    db.upsertChats([
      { conversation_id: 'group-1', name: '产品群', type: 'group', latest_message_time: '2026-12-01 10:01:00' },
      { conversation_id: 'direct-1', name: '同事私聊', type: 'direct', latest_message_time: '2026-12-01 10:02:00' },
    ])
    const denied = await postJson(router, '/api/workhub/generate/report-draft', {
      start: '2026-11-30', end: '2026-12-02', narrativeSummary: true,
      modelSelection: 'github-copilot/gpt-6-luna',
    })
    assert.equal(denied.status, 403)
    assert.equal(llm.prompts.length, 0)
    const mismatchedModel = await postJson(router, '/api/workhub/generate/report-draft', {
      start: '2026-11-30', end: '2026-12-02', narrativeSummary: true,
      modelConsent: true, modelSelection: 'another-provider/another-model',
    })
    assert.equal(mismatchedModel.status, 409)
    assert.equal(llm.prompts.length, 0)

    db.upsertWorkItems([
      { source_type: 'todo', source_id: 'todo-one', title: 'F3设备排查', actor: null, occurred_at: '2026-12-01T02:00:00.000Z' },
      { source_type: 'calendar_event', source_id: 'event-one', title: '设备进展会', actor: null, occurred_at: '2026-12-01T03:00:00.000Z' },
    ])
    const response = await postJson(router, '/api/workhub/generate/report-draft', {
      start: '2026-11-30', end: '2026-12-02', actors: ['me'], scopeLabel: '我的',
      narrativeSummary: true, modelConsent: true, modelSelection: 'github-copilot/gpt-6-luna',
    })
    assert.equal(response.status, 200, JSON.stringify(response.body))
    const report = response.body.analysis
    assert.equal(report.payload.generatedBy, 'ai-narrative')
    assert.equal(report.payload.chatCoverage.messages, 2)
    assert.equal(report.payload.docsCoverage.includedDocuments, 1)
    assert.equal(report.sources.filter((source) => source.sourceType === 'chat_message').length, 2)
    assert.equal(report.sources.filter((source) => source.sourceType === 'fatedocs_document').length, 1)
    assert.match(report.payload.overview, /设备问题定位/)
    assert.ok(report.payload.sections.some((section) => section.title === '主要工作主线'))
    assert.ok(!report.payload.sections.some((section) => section.title === '群聊与私聊正文（完整标准消息页）'))
    assert.equal(llm.prompts.length, 2)
  } finally {
    router.dispose()
    db.close()
    if (previousProfile === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previousProfile
    rmSync(root, { recursive: true, force: true })
  }
})

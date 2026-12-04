import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DwsClient } from '../lib/dws-client.js'
import { createWorkHubRouter } from '../lib/api.js'
import { WorkHubDB } from '../lib/storage/db.js'
import { formatChatMessages, formatChatCoverage, summarizeWorkItems } from '../lib/reporting/rule-report.js'

const tempDir = () => mkdtempSync(join(tmpdir(), 'workhub-report-draft-'))

test('chat formatter preserves every full message and separates group/direct context', () => {
  const text = '授权排查需要结合网络库版本；'.repeat(20)
  const rendered = formatChatMessages([
    { source_type: 'chat_message', chat_id: 'g1', chat_type: 'group', chat_name: '项目群', local_date: '2026-12-01', occurred_at: '2026-12-01T04:00:00.000Z', actor: '成员甲', content: text },
    { source_type: 'chat_message', chat_id: 'd1', chat_type: 'direct', chat_name: '联系人乙', local_date: '2026-12-01', occurred_at: '2026-12-01T04:01:00.000Z', actor: '成员乙', content: '私聊完整内容' },
  ])
  assert.match(rendered, /群聊：项目群/)
  assert.match(rendered, /私聊：联系人乙/)
  assert.ok(rendered.includes(text), 'long message body must not be truncated')
  assert.ok(rendered.includes('私聊完整内容'))
})

test('coverage summary distinguishes uncollected active chats from empty chats', () => {
  const rendered = formatChatCoverage({
    collection: { candidateConversations: 3, completedConversations: 2, partialConversations: 0, failedConversations: 1, busyConversations: 0 },
    messages: [{ chat_id: 'g1' }],
    registryCandidates: 3,
    uncollectedCandidates: 1,
    registryCounts: { group: 2, direct: 1 },
    collectedCounts: { group: 1, direct: 1 },
    uncollectedCounts: { group: 1 },
  })
  assert.match(rendered, /尚无本地消息记录的活跃会话 1 个/)
  assert.match(rendered, /不能把当前草稿称为全量/)
})

test('work item titles are grouped as topics without claiming completion', () => {
  const rendered = summarizeWorkItems([
    { source_type: 'todo', title: '[BUG] F3设备无法唤醒问题分析' },
    { source_type: 'todo', title: '系统日志二期规划' },
    { source_type: 'todo', title: '资产借用归还提醒通知' },
    { source_type: 'todo', title: '资产借用归还提醒通知' },
    { source_type: 'calendar_event', title: 'Hi Sunmi进展日会', local_date: '2026-12-01' }
  ])
  assert.match(rendered, /设备、故障与 ROM/)
  assert.match(rendered, /系统日志与问题定位/)
  assert.match(rendered, /不代表已完成/)
  assert.match(rendered, /资产借用归还提醒通知 ×2/)
  assert.match(rendered, /Hi Sunmi进展日会/)
})

test('DWS range fetch uses page-all and exposes incomplete-page metadata', async () => {
  let argv
  const client = new DwsClient({ executor: { execute: async (args) => { argv = args; return { messages: [{ messageId: 'm1' }], hasMore: false, complete: true, stopReason: 'source_complete' } } } })
  const result = await client.fetchChatMessages({
    conversationId: 'conversation-1', start: '2026-11-30T00:00:00+08:00', end: '2026-12-03T00:00:00+08:00',
    pageAll: true, pageLimit: 80, maxItems: 10000, order: 'asc',
  })
  assert.ok(argv.includes('--page-all'))
  assert.ok(argv.includes('--page-limit'))
  assert.ok(argv.includes('--max-items'))
  assert.ok(argv.includes('10000'))
  assert.equal(result.complete, true)
  const partialClient = new DwsClient({ executor: { execute: async () => ({ messages: [{ messageId: 'm2' }], hasMore: true, complete: false, stopReason: 'page_limit', pageFailures: ['page-2'] }) } })
  const partial = await partialClient.fetchChatMessages({ conversationId: 'conversation-2', pageAll: true, pageLimit: 80, maxItems: 10000 })
  assert.equal(partial.complete, false)
  assert.equal(partial.hasMore, true)
  assert.deepEqual(partial.pageFailures, ['page-2'])
})

test('rule report collects full group/direct messages independently of actor-filtered work items', async () => {
  const root = tempDir()
  const previousProfile = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = root
  const db = new WorkHubDB(join(root, 'report.db'))
  const calls = []
  const dwsClient = {
    listRecentChats: async () => [
      { conversationId: 'group-1', name: '项目群', type: 'group', latestMessageTime: '2026-12-01 10:01:00' },
      { conversationId: 'direct-1', name: '联系人', type: 'direct', latestMessageTime: '2026-12-01 11:00:00' },
    ],
    fetchChatMessages: async ({ conversationId, start, end, pageAll, maxItems }) => {
      calls.push({ conversationId, start, end, pageAll, maxItems })
      const message = (messageId, sender, text, createTime) => ({
        messageId, sender, text, createTime, conversationId,
      })
      const items = conversationId === 'group-1'
        ? [
          message('group-message-1', 'colleague', '群聊讨论完整内容', '2026-12-01 10:00:00'),
          message('group-message-2', 'me', '群聊行动项完整内容', '2026-12-01 10:01:00'),
        ]
        : [message('direct-message-1', 'other', '私聊上下文完整内容', '2026-12-01 11:00:00')]
      return { messages: items, complete: true, hasMore: false, pageFailures: [] }
    },
  }
  const router = createWorkHubRouter({ db, dwsClient, dingtalkLogin: { dispose() {} } })
  try {
    db.upsertChats([
      { conversation_id: 'group-1', name: '项目群', type: 'group', latest_message_time: '2026-12-01 10:01:00' },
      { conversation_id: 'direct-1', name: '联系人', type: 'direct', latest_message_time: '2026-12-01 11:00:00' },
    ])
    db.upsertWorkItems([
      { source_type: 'todo', source_id: 'mine', title: 'F3设备排查', actor: null, occurred_at: '2026-12-01T02:00:00.000Z' },
      { source_type: 'todo', source_id: 'other', title: '不应进入个人待办', actor: 'other', occurred_at: '2026-12-01T03:00:00.000Z' },
      { source_type: 'calendar_event', source_id: 'event', title: '我的日程会议', actor: null, occurred_at: '2026-12-01T04:00:00.000Z' },
      { source_type: 'minutes', source_id: 'minutes', title: '我的听记纪要', actor: 'colleague', occurred_at: '2026-12-01T05:00:00.000Z' },
    ])
    const response = await postJson(router, '/api/workhub/generate/report-draft', {
      start: '2026-11-30', end: '2026-12-02', actors: ['me'], scopeLabel: '我的',
    })
    assert.equal(response.status, 200)
    assert.equal(calls.length, 2)
    assert.ok(calls.every((call) => call.pageAll === true))
    assert.ok(calls.every((call) => call.start === '2026-11-30T00:00:00+08:00' && call.end === '2026-12-03T00:00:00+08:00'))
    const report = response.body.analysis
    assert.equal(report.payload.sections[1].title, '工作内容归纳')
    const communication = report.payload.sections.find((section) => section.title === '群聊与私聊正文（完整标准消息页）')?.content ?? ''
    assert.ok(communication.includes('群聊讨论完整内容'))
    assert.ok(communication.includes('群聊行动项完整内容'))
    assert.ok(communication.includes('私聊上下文完整内容'))
    const workContent = report.payload.sections.find((section) => section.title === '工作内容归纳')?.content ?? ''
    assert.ok(workContent.includes('F3设备排查'))
    assert.ok(workContent.includes('我的日程会议'))
    assert.ok(workContent.includes('我的听记纪要'))
    assert.ok(!workContent.includes('不应进入个人待办'))
    assert.equal(report.payload.chatCoverage.messages, 3)
    assert.equal(report.payload.chatCoverage.collection.registrySyncStatus, 'ok')
    const coverage = report.payload.sections.find((section) => section.title === '聊天覆盖范围')?.content ?? ''
    assert.match(coverage, /媒体附件未下载/)
    assert.match(coverage, /线程回复未单独补查/)
    assert.equal(report.sources.filter((source) => source.sourceType === 'chat_message').length, 3)
  } finally {
    router.dispose()
    db.close()
    if (previousProfile === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previousProfile
    rmSync(root, { recursive: true, force: true })
  }
})

function postJson(router, url, body) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter()
    req.url = url
    req.method = 'POST'
    req.headers = { 'content-type': 'application/json', host: 'localhost' }
    const res = {
      writeHead(status) { this.status = status },
      end(text) { resolve({ status: this.status, body: JSON.parse(text) }) },
    }
    router.handler(req, res).catch(reject)
    process.nextTick(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
    })
  })
}

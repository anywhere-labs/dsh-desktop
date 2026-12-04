import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createWorkHubRouter } from '../lib/api.js'
import { WorkHubDB } from '../lib/storage/db.js'

const db = new WorkHubDB(':memory:')
const project = db.createProject({ name: '项目测试', keywords: ['项目测试'] })
db.setSetting('ai.model', JSON.stringify({ provider: 'github-copilot', model: 'old-model' }))
db.db.prepare(`
  INSERT INTO work_items
    (id, source_type, source_id, title, content, actor, occurred_at, chat_id, raw_json, fetched_at, local_date, local_hour)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`).run('todo:item-1', 'todo', 'item-1', '完成项目联调', '验证主要流程', '测试用户', '2026-12-02T03:00:00.000Z', null, '{}', '2026-12-02T03:01:00.000Z', '2026-12-02', 11)
db.db.prepare('INSERT INTO entity_links (entity_id, item_id, confidence, reason) VALUES (?, ?, ?, ?)')
  .run(project.id, 'todo:item-1', 1, 'test')

let generation = 0
const llm = {
  listProviders: () => [{ id: 'github-copilot', name: 'github-copilot' }],
  listModels: async (provider) => {
    assert.equal(provider, 'github-copilot')
    return [{ id: 'gpt-6-luna', name: 'OpenAI GPT-6 Luna' }]
  },
  async *stream(options) {
    assert.equal(options.provider, 'github-copilot')
    assert.equal(options.model, 'gpt-6-luna')
    assert.equal(Object.hasOwn(options, 'temperature'), false)
    generation++
    const result = {
      summary: `当天联调推进第 ${generation} 版。`,
      sections: [
        { summary: '联调事项有记录。', details: ['完成项目联调'] },
        { summary: '当前证据未显示明确阻塞。', details: [] },
        { summary: '继续按待办完成验证。', details: ['检查主要流程'] },
      ],
    }
    yield { type: 'text-delta', text: JSON.stringify(result) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}
const router = createWorkHubRouter({ db, dwsClient: {}, dingtalkLogin: { dispose() {} }, llm })

async function postJson(url, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  req.url = url
  req.method = 'POST'
  req.headers = { 'content-type': 'application/json' }
  const chunks = []
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(name, value) { this.headers[name] = value },
    writeHead(status, headers) { this.statusCode = status; this.headers = { ...this.headers, ...headers } },
    end(chunk) { if (chunk) chunks.push(Buffer.from(chunk)) },
  }
  await router.handler(req, res)
  return { status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
}

try {
  const first = await postJson('/api/workhub/generate/project-day-insight', { projectId: project.id, date: '2026-12-02' })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.equal(first.body.ok, true)
  assert.equal(first.body.analysis.kind, 'project_summary')
  assert.equal(first.body.analysis.scope.date, '2026-12-02')
  assert.deepEqual(first.body.analysis.sources.map((source) => source.itemId), ['todo:item-1'])
  assert.deepEqual(first.body.analysis.payload.sections.map((section) => section.title), ['1. 当日进展', '2. 风险与待确认', '3. 下一步'])

  const second = await postJson('/api/workhub/generate/project-day-insight', { projectId: project.id, date: '2026-12-02' })
  assert.equal(second.status, 200)
  assert.equal(second.body.analysis.id, first.body.analysis.id, 'regenerating today should replace, not duplicate, its project insight')
  assert.equal(db.listAnalyses({ projectId: project.id, kind: 'project_summary' }).length, 1)
  assert.match(second.body.analysis.payload.summary, /第 2 版/)

  const english = await postJson('/api/workhub/generate/project-day-insight', { projectId: project.id, date: '2026-12-02', language: 'en' })
  assert.equal(english.body.analysis.id, first.body.analysis.id)
  assert.match(english.body.analysis.payload.title, /Project Insight/)
  assert.equal(english.body.analysis.payload.sections[0].title, '1. Today’s progress')

  const missing = await postJson('/api/workhub/generate/project-day-insight', { projectId: project.id, date: '2026-12-01' })
  assert.equal(missing.status, 409)
  assert.equal(generation, 3, 'empty project-day input must not call the model')

  const individualDelete = await postJson('/api/workhub/analyses/delete', { id: first.body.analysis.id })
  assert.equal(individualDelete.status, 200)
  assert.equal(db.getAnalysis(first.body.analysis.id), null, 'individual analysis deletion removes the selected item')
  const otherProject = db.createProject({ name: '另一个项目' })
  const projectAnalysis = (projectId, title) => db.saveAnalysis({
    kind: 'insight', scope: { projectId }, payload: { title }, sources: [], model: 'github-copilot/gpt-6-luna',
  })
  const clearOne = projectAnalysis(project.id, '清空项一')
  const clearTwo = projectAnalysis(project.id, '清空项二')
  const preserve = projectAnalysis(otherProject.id, '保留项')
  const cleared = await postJson('/api/workhub/analyses/clear-project', { projectId: project.id })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.body.deleted, 2)
  assert.equal(db.getAnalysis(clearOne.id), null)
  assert.equal(db.getAnalysis(clearTwo.id), null)
  assert.ok(db.getAnalysis(preserve.id), 'project clear must not affect another project')

  console.log('project daily insight: fixed-model/no-temperature, evidence, upsert, per-item delete, scoped clear, and empty-day guard passed')
} finally {
  router.dispose()
  db.close()
}

import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createWorkHubRouter } from '../lib/api.js'
import { WorkHubDB } from '../lib/storage/db.js'

const rawEvents = [
  {
    id: 'timed-event',
    title: '定时日程',
    start: { dateTime: '2026-12-03T15:00:00+08:00', timeZone: 'Asia/Shanghai' },
    end: { dateTime: '2026-12-03T16:00:00+08:00', timeZone: 'Asia/Shanghai' },
  },
  {
    id: 'all-day-event',
    title: '全天日程',
    start: { date: '2026-12-03' },
    end: { date: '2026-12-04' },
  },
]
const db = new WorkHubDB(':memory:')
const dws = {
  executor: {
    async runRaw(args) {
      assert.ok(args.includes('calendar') && args.includes('+agenda'))
      return { data: { events: rawEvents } }
    },
  },
}
const router = createWorkHubRouter({ db, dwsClient: dws, dingtalkLogin: { dispose() {} } })

async function getJson(url) {
  const req = Readable.from([])
  req.url = url
  req.method = 'GET'
  req.headers = {}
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
  const response = await getJson('/api/workhub/dt/agenda?start=2026-12-03&end=2026-12-03')
  assert.equal(response.status, 200)
  assert.equal(response.body.events[0].start, '2026-12-03T15:00:00+08:00')
  assert.equal(response.body.events[0].end, '2026-12-03T16:00:00+08:00')
  assert.equal(Number.isNaN(new Date(response.body.events[0].start).getTime()), false)
  assert.equal(response.body.events[1].start, '2026-12-03', 'all-day start must retain its date value')
  assert.equal(response.body.events[1].end, '2026-12-04', 'all-day end must retain its date value')
  console.log('agenda API date-time normalization: passed')
} finally {
  router.dispose()
  db.close()
}

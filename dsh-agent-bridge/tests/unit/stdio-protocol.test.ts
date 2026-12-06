import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { detectStdioProtocol, peekStdioProtocol } from '../../src/stdio-protocol.js'

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
  }
  return Buffer.concat(chunks).toString('utf8')
}

test('detectStdioProtocol distinguishes AAP client frames from ACP JSON-RPC and falls back to ACP', () => {
  assert.equal(detectStdioProtocol('{"t":"req","id":"1","method":"agents.get","params":{}}'), 'aap')
  assert.equal(detectStdioProtocol('{"t":"sub","id":"2","method":"agents.watch","params":{}}'), 'aap')
  assert.equal(detectStdioProtocol('{"t":"cancel","id":"2"}'), 'aap')
  assert.equal(detectStdioProtocol('{"jsonrpc":"2.0","id":0,"method":"initialize","params":{}}'), 'acp')
  assert.equal(detectStdioProtocol('{"jsonrpc":"2.0","t":"req","id":0,"method":"initialize"}'), 'acp')
  assert.equal(detectStdioProtocol('{not json'), 'acp')
  assert.equal(detectStdioProtocol('[]'), 'acp')
  assert.equal(detectStdioProtocol('42'), 'acp')
})

test('peekStdioProtocol skips leading blank lines, handles split UTF-8 chunks, and replays remaining frames losslessly', async () => {
  const input = new PassThrough()
  const peeking = peekStdioProtocol(input)

  const line1 = JSON.stringify({ t: 'req', id: '1', method: 'sessions.create', params: { title: '中文标题' } })
  const line2 = JSON.stringify({ t: 'sub', id: '2', method: 'agents.watch', params: {} })
  const payload = Buffer.from(`\r\n   \n${line1}\n${line2}\n`, 'utf8')
  // Split right in the middle of a multi-byte UTF-8 sequence in `中文标题`
  const splitPoint = payload.indexOf(Buffer.from('中文', 'utf8')) + 2
  input.write(payload.subarray(0, splitPoint))
  input.end(payload.subarray(splitPoint))

  const detected = await peeking
  assert.ok(detected)
  assert.equal(detected.protocol, 'aap')
  const replayed = await readAll(detected.stream)
  assert.equal(replayed, `${line1}\n${line2}\n`)
  detected.stop()
})

test('peekStdioProtocol detects ACP on a single line without trailing newline at EOF', async () => {
  const input = new PassThrough()
  const line = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}'
  const peeking = peekStdioProtocol(input)
  input.end(line)

  const detected = await peeking
  assert.ok(detected)
  assert.equal(detected.protocol, 'acp')
  assert.equal(await readAll(detected.stream), `${line}\n`)
  detected.stop()
})

test('peekStdioProtocol returns undefined on empty EOF or AbortSignal', async () => {
  const empty = new PassThrough()
  const pEmpty = peekStdioProtocol(empty)
  empty.end('\n  \r\n')
  assert.equal(await pEmpty, undefined)

  const idle = new PassThrough()
  const ac = new AbortController()
  const pAborted = peekStdioProtocol(idle, ac.signal)
  ac.abort()
  assert.equal(await pAborted, undefined)
})

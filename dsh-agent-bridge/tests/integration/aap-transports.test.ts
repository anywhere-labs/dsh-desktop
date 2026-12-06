/**
 * End-to-end AAP v0.1 4-transport conformance & local HTTP/WS security tests
 * against a real in-process DSH 0.2.3 Host (`MeshCall`, `stdio` NDJSON via
 * `lib/stdio.js --protocol aap`, local `WebSocket`, and local `HTTP+SSE`).
 *
 * Covers all 8 AAP v0.1 invariants from spec/v0.1/invariants.md across every
 * transport, plus loopback binding, Host DNS-rebinding defense, Origin CSWSH
 * defense, Bearer token enforcement, and opt-in default-OFF behavior.
 */

import {
  applyWatchEvent,
  connectStdio,
  type AapClient,
  type ClientSessionView,
  type WatchEvent,
} from '@anywhere-labs/aap'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import * as http from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import type * as ClientModule from '../../src/client.js'
import { readRecords } from '../../src/endpoint.js'
import { interactionPeer } from '../../src/host/interaction-stream.js'
import { modelValue, OPTION } from '../../src/host/options.js'
import { CONNECTIONS_PATH, MANAGEMENT_PATH, type ConnectionState, type ManagementState } from '../../src/management-contract.js'
import { startHost, type Host } from '../fixtures/host.js'

/** Valid 1x1 red PNG bytes (67 bytes). */
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const STDIO_SCRIPT = fileURLToPath(new URL('../../lib/stdio.js', import.meta.url))

async function loadClient(): Promise<typeof ClientModule> {
  const specifier = '@agents-anywhere/dsh-agent-bridge/client'
  return await import(specifier) as typeof ClientModule
}

async function waitFor(predicate: () => Promise<boolean> | boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

function rawHttpPost(
  port: number,
  path: string,
  headers: Record<string, string>,
  body = '{}',
): Promise<{ status: number, body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
        ...headers,
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

function rawWsStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers })
    ws.once('open', () => { ws.close(); resolve(101) })
    ws.once('unexpected-response', (_req, res) => {
      ws.terminate()
      resolve(res.statusCode ?? 0)
    })
    ws.once('error', (error) => {
      if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return
      reject(error)
    })
  })
}

function isAapErrorCode(err: unknown, code: string): boolean {
  return err instanceof Error && err.name === 'AapError' && (err as { code?: unknown }).code === code
}

interface TransportHandle {
  client: AapClient
  /** Opens a second independent client over the same transport for Invariants #1 and #3. */
  openSecondClient(): Promise<{ client: AapClient, close(): Promise<void> }>
  close(): Promise<void>
}

function spawnStdioAapClient(acpHome: string, protocolArgs: readonly string[] = ['--protocol', 'aap']): { client: AapClient, close(): Promise<void> } {
  const child = spawn(process.execPath, [STDIO_SCRIPT, ...protocolArgs, '--home', acpHome, '--no-start'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  const client = connectStdio({ input: child.stdout, output: child.stdin })
  return {
    client,
    async close() {
      await client.close().catch(() => undefined)
      child.stdin.end()
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) { resolve(); return }
        const timer = setTimeout(() => { child.kill('SIGTERM'); resolve() }, 3_000)
        timer.unref()
        child.once('exit', () => { clearTimeout(timer); resolve() })
      })
      if (child.exitCode && child.exitCode !== 0 && stderr) {
        throw new Error(`stdio AAP child exited ${child.exitCode}: ${stderr}`)
      }
    },
  }
}

/**
 * Runs all 8 AAP v0.1 invariants end to end against a real in-process DSH Host
 * over the provided transport.
 */
async function runEightInvariantConformanceSuite(
  label: string,
  host: Host,
  openTransport: () => Promise<TransportHandle>,
): Promise<void> {
  const transport = await openTransport()
  const { client } = transport
  // Allow subagent approval gates inside this conformance pass so Invariant #6 exercises real child approval bubbling.
  const disposeSubagentPolicy = host.ctx.on('subagent/start', (info) => {
    const child = host.ctx.agents.get(info.id)
    if (child) host.ctx.approval.setPolicy(child, 'ask')
  }, { global: true })

  try {
    // ── Discovery & cascading pre-session context ──────────────────────────
    const { agents } = await client.getAgents()
    assert.equal(agents.length, 1, `${label}: expected single dsh agent`)
    assert.equal(agents[0]?.id, 'dsh')
    assert.equal(agents[0]?.status, 'ready')

    const thinkingModel = modelValue({ provider: 'test', model: 'thinking' })
    const ctxResp = await client.inspectContext({
      cwd: host.workspace,
      draft_selections: { model: thinkingModel },
    })
    assert.ok(
      ctxResp.selections.find(s => s.id === OPTION.effort)?.options?.some(o => o.value === 'high'),
      `${label}: inspectContext must cascade effort options for thinking model`,
    )
    assert.equal(ctxResp.capabilities.input_image.available, false, `${label}: thinking model has no vision`)
    assert.equal(ctxResp.capabilities.input_image.reason, 'model_no_vision')

    // ── Invariants #2 (first-frame snapshot + idempotent upsert), #4 (epoch/pagination), #5 (send idempotency) ──
    const { session } = await client.createSession({ cwd: host.workspace, title: `${label} Conformance` })
    const sid = session.id

    const watchAc = new AbortController()
    const observedEvents: WatchEvent[] = []
    let reducedView: ClientSessionView | undefined
    const watchDone = (async () => {
      for await (const ev of client.watchSession({ session_id: sid, max_turns: 10 }, { signal: watchAc.signal })) {
        observedEvents.push(ev)
        reducedView = applyWatchEvent(reducedView, ev)
      }
    })()

    await waitFor(() => observedEvents.length >= 1, `${label}: first-frame snapshot`)
    assert.equal(observedEvents[0]?.type, 'snapshot', `${label}: Invariant #2 first frame must be snapshot`)

    for (let i = 1; i <= 3; i++) {
      const cmsg = `${label}-turn-${i}`
      const r1 = await client.send({
        session_id: sid,
        client_msg_id: cmsg,
        parts: [{ type: 'text', text: `第 ${i} 轮问候` }],
      })
      // Invariant #5: duplicate retry returns identical SendResult
      const r2 = await client.send({
        session_id: sid,
        client_msg_id: cmsg,
        parts: [{ type: 'text', text: `第 ${i} 轮问候` }],
      })
      assert.deepEqual(r1, r2, `${label}: Invariant #5 send must be idempotent by client_msg_id`)
      await waitFor(
        () => reducedView !== undefined
          && reducedView.turns.length >= i
          && reducedView.turns.every(t => t.status === 'completed')
          && reducedView.session.status === 'idle',
        `${label}: turn ${i} completion`,
      )
    }

    // Verify idempotent re-application of whole-item upserts (Invariant #2)
    const upsertEvents = observedEvents.filter(ev => ev.type === 'item_upsert' || ev.type === 'turn_upsert')
    assert.ok(upsertEvents.length > 0, `${label}: expected live upsert events`)
    const replayOnce = applyWatchEvent(reducedView, upsertEvents.at(-1)!)
    const replayTwice = applyWatchEvent(replayOnce, upsertEvents.at(-1)!)
    assert.ok(replayOnce && replayTwice)
    assert.deepEqual(replayOnce.turns, replayTwice.turns, `${label}: Invariant #2 upsert reduction must be idempotent`)

    // Verify strictly one UserItem per client_msg_id (Invariant #5)
    const fullSnap = await client.getSnapshot({ session_id: sid, max_turns: 10 })
    assert.equal(fullSnap.turns.length, 3)
    for (let i = 1; i <= 3; i++) {
      const matchingUsers = fullSnap.turns.flatMap(t => t.items)
        .filter(item => item.type === 'user' && item.client_msg_id === `${label}-turn-${i}`)
      assert.equal(matchingUsers.length, 1, `${label}: Invariant #5 must emit exactly one UserItem for ${label}-turn-${i}`)
    }
    watchAc.abort()
    await watchDone

    // Invariant #4: bounded pagination & epoch_mismatch rejection
    const pagedSnap = await client.getSnapshot({ session_id: sid, max_turns: 2 })
    assert.equal(pagedSnap.turns.length, 2, `${label}: Invariant #4 snapshot bounded by max_turns`)
    assert.equal(pagedSnap.has_more, true, `${label}: Invariant #4 older turns remain`)

    const earlier = await client.getTimeline({
      session_id: sid,
      epoch: pagedSnap.epoch,
      before_turn_seq: pagedSnap.turns[0]!.seq,
      max_turns: 2,
    })
    assert.equal(earlier.epoch, pagedSnap.epoch)
    assert.ok(earlier.turns.length >= 1 && earlier.turns.length <= 2)
    assert.ok(earlier.turns.every(t => t.seq < pagedSnap.turns[0]!.seq))

    await assert.rejects(
      client.getTimeline({
        session_id: sid,
        epoch: 'epoch_stale_invalid',
        before_turn_seq: pagedSnap.turns[0]!.seq,
        max_turns: 2,
      }),
      (err: unknown) => isAapErrorCode(err, 'epoch_mismatch'),
      `${label}: Invariant #4 stale epoch must return epoch_mismatch`,
    )

    // ── Invariant #8: host-path attachment with zero Base64 on wire ────────
    const pngPath = join(host.workspace, `${label.replace(/[^a-z0-9]/giu, '_')}.png`)
    await writeFile(pngPath, Buffer.from(PNG_1X1_BASE64, 'base64'))
    const attachSend = await client.send({
      session_id: sid,
      client_msg_id: `${label}-img-1`,
      parts: [
        { type: 'text', text: '看看这张图' },
        { type: 'attachment', path: pngPath, media_type: 'image/png', name: 'pixel.png' },
      ],
    })
    assert.equal(attachSend.outcome, 'started')
    await waitFor(async () => {
      const snap = await client.getSnapshot({ session_id: sid, max_turns: 2 })
      return snap.session.status === 'idle' && snap.turns.at(-1)?.status === 'completed'
    }, `${label}: image attachment turn completion`)

    const afterImgSnap = await client.getSnapshot({ session_id: sid, max_turns: 2 })
    const serializedSnap = JSON.stringify(afterImgSnap)
    assert.equal(serializedSnap.includes(PNG_1X1_BASE64), false, `${label}: Invariant #8 wire snapshot must not embed Base64`)
    assert.equal(serializedSnap.includes('data:image'), false, `${label}: Invariant #8 wire snapshot must not embed data URI`)
    const lastUser = afterImgSnap.turns.at(-1)?.items.find(i => i.type === 'user')
    assert.ok(
      lastUser?.type === 'user' && lastUser.parts.some(p => p.type === 'attachment' && p.media_type === 'image/png' && Boolean(p.path)),
      `${label}: Invariant #8 UserItem must reference host filesystem path`,
    )

    // ── Invariants #1 & #3: stateful interaction across clients + atomic concurrent interact ──
    await client.send({
      session_id: sid,
      client_msg_id: `${label}-approval-1`,
      parts: [{ type: 'text', text: '调用工具' }],
    })
    const second = await transport.openSecondClient()
    try {
      let interactionId = ''
      await waitFor(async () => {
        const snap = await second.client.getSnapshot({ session_id: sid, max_turns: 2 })
        const pending = snap.interactions.find(i => i.role === 'permission')
        if (pending) { interactionId = pending.id; return true }
        return false
      }, `${label}: Invariant #1 second client sees pending approval`)

      const results = await Promise.allSettled([
        client.interact({ session_id: sid, interaction_id: interactionId, action_id: 'allow_once' }),
        second.client.interact({ session_id: sid, interaction_id: interactionId, action_id: 'reject' }),
      ])
      const fulfilled = results.filter((r): r is PromiseFulfilledResult<{ resolved: boolean }> => r.status === 'fulfilled')
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      assert.equal(fulfilled.length, 1, `${label}: Invariant #3 exactly one concurrent interact succeeds`)
      assert.equal(fulfilled[0]!.value.resolved, true)
      assert.equal(rejected.length, 1, `${label}: Invariant #3 losing concurrent interact fails`)
      assert.ok(
        isAapErrorCode(rejected[0]!.reason, 'interaction_closed'),
        `${label}: Invariant #3 loser must receive interaction_closed (got ${String(rejected[0]!.reason)})`,
      )
      await waitFor(async () => (await client.getSession(sid)).session.status === 'idle', `${label}: approval turn settled`)
    } finally {
      await second.close()
    }

    // ── Invariant #6: subagent interaction bubbling with slot_id & SlotSummary waiting_interaction ──
    await client.send({
      session_id: sid,
      client_msg_id: `${label}-subagent-approval`,
      parts: [{ type: 'text', text: '派审批助手' }],
    })
    let childSlotId = ''
    let childInteractionId = ''
    await waitFor(async () => {
      const snap = await client.getSnapshot({ session_id: sid, max_turns: 2 })
      const bubbled = snap.interactions.find(i => i.role === 'permission' && Boolean(i.slot_id))
      if (!bubbled?.slot_id) return false
      const summary = snap.slots.find(s => s.id === bubbled.slot_id)
      if (summary?.status !== 'waiting_interaction') return false
      childSlotId = bubbled.slot_id
      childInteractionId = bubbled.id
      return true
    }, `${label}: Invariant #6 bubbled subagent approval with slot_id`)

    const resolvedChild = await client.interact({
      session_id: sid,
      interaction_id: childInteractionId,
      action_id: 'allow_once',
    })
    assert.equal(resolvedChild.resolved, true)

    await waitFor(async () => {
      const snap = await client.getSnapshot({ session_id: sid, max_turns: 2 })
      const slot = snap.slots.find(s => s.id === childSlotId)
      return snap.session.status === 'idle' && slot?.status === 'completed'
    }, `${label}: subagent slot completed after parent interact`)

    const slotSnap = await client.getSlot({ session_id: sid, slot_id: childSlotId })
    assert.equal(slotSnap.kind, 'timeline')
    assert.ok(slotSnap.turns.length >= 1, `${label}: lazy getSlot should load subagent timeline`)

    // ── Invariant #7: cancelling watch stream MUST NOT interrupt running turn; explicit interrupt stops it ──
    const holdWatchAc = new AbortController()
    let sawRunning = false
    const holdWatchDone = (async () => {
      for await (const ev of client.watchSession({ session_id: sid, max_turns: 2 }, { signal: holdWatchAc.signal })) {
        if ((ev.type === 'snapshot' && ev.snapshot.session.status === 'running')
          || (ev.type === 'session_upsert' && ev.session.status === 'running')) {
          sawRunning = true
          holdWatchAc.abort()
        }
      }
    })()

    const holdSend = await client.send({
      session_id: sid,
      client_msg_id: `${label}-hold-1`,
      parts: [{ type: 'text', text: '等待' }],
    })
    assert.equal(holdSend.outcome, 'started')
    await holdWatchDone
    assert.equal(sawRunning, true, `${label}: watch stream should observe running status before abort`)

    // Pause briefly to ensure transport cancel propagates and verify DSH turn is STILL running
    await new Promise(resolve => setTimeout(resolve, 120))
    const stillRunning = await client.getSession(sid)
    assert.equal(stillRunning.session.status, 'running', `${label}: Invariant #7 aborting watch must NOT interrupt turn`)

    await client.interrupt(sid)
    await waitFor(async () => {
      const snap = await client.getSnapshot({ session_id: sid, max_turns: 2 })
      return snap.session.status === 'idle' && snap.turns.at(-1)?.status === 'interrupted'
    }, `${label}: Invariant #7 explicit interrupt stops turn`)
  } finally {
    disposeSubagentPolicy()
    await transport.close()
  }
}

test('local AAP HTTP/WS transports are disabled by default and opt-in exposes loopback URLs without leaking token', { timeout: 60_000 }, async () => {
  const rpc = await loadClient()
  const defaultHost = await startHost()
  try {
    const dsh = await rpc.connectDsh({ home: defaultHost.acpHome })
    try {
      assert.equal(dsh.record.aap?.wsUrl, undefined)
      assert.equal(dsh.record.aap?.httpUrl, undefined)
      assert.equal(dsh.info.aap?.wsUrl, undefined)
      assert.equal(dsh.info.aap?.httpUrl, undefined)
      assert.throws(() => dsh.openAapWebSocket(), /not enabled/u)
      assert.throws(() => dsh.openAapHttpSse(), /not enabled/u)
    } finally {
      await dsh.close()
    }
  } finally {
    await defaultHost.close()
  }

  const enabledHost = await startHost({ aapLocalHttp: true })
  try {
    const dsh = await rpc.connectDsh({ home: enabledHost.acpHome })
    try {
      assert.match(dsh.record.aap?.wsUrl ?? '', /^ws:\/\/127\.0\.0\.1:\d+\/v0\.1\/ws$/u)
      assert.match(dsh.record.aap?.httpUrl ?? '', /^http:\/\/127\.0\.0\.1:\d+\/v0\.1$/u)
      assert.equal(dsh.info.aap?.wsUrl, dsh.record.aap?.wsUrl)
      assert.equal(dsh.info.aap?.httpUrl, dsh.record.aap?.httpUrl)

      // Management API exposes loopback URLs and never leaks endpoint tokens
      const handler = enabledHost.ctx.connection.createSharedFetchHandler('/api')
      const res = await handler.fetch(new Request(`http://localhost${MANAGEMENT_PATH}`), interactionPeer(enabledHost.ctx.connection))
      assert.equal(res.status, 200)
      const state = await res.json() as ManagementState
      assert.equal(state.aap?.localHttpEnabled, true)
      assert.equal(state.aap?.wsUrl, dsh.record.aap?.wsUrl)
      assert.equal(state.aap?.httpUrl, dsh.record.aap?.httpUrl)
      assert.equal(JSON.stringify(state).includes(dsh.record.token), false, 'management snapshot must never leak endpoint token')

      // Live ConnectionState.aap tracks WebSocket connections cleanly
      const readLive = async () => await (await handler.fetch(
        new Request(`http://localhost${CONNECTIONS_PATH}`),
        interactionPeer(enabledHost.ctx.connection),
      )).json() as ConnectionState
      assert.equal((await readLive()).aap?.wsConnections, 0)
      const wsClient = await dsh.openAapWebSocket()
      await waitFor(async () => (await readLive()).aap?.wsConnections === 1, 'ConnectionState.aap.wsConnections === 1')
      await wsClient.close()
      await waitFor(async () => (await readLive()).aap?.wsConnections === 0, 'ConnectionState.aap.wsConnections === 0')
    } finally {
      await dsh.close()
    }
  } finally {
    await enabledHost.close()
  }
})

test('disconnecting stdio AAP process mid-turn does not interrupt the running DSH turn (Invariant #7)', { timeout: 60_000 }, async () => {
  const rpc = await loadClient()
  const host = await startHost()
  const dsh = await rpc.connectDsh({ home: host.acpHome })
  const observer = dsh.openAapClient()
  try {
    const stdio1 = spawnStdioAapClient(host.acpHome)
    const { session } = await stdio1.client.createSession({ cwd: host.workspace, title: 'Disconnect Test' })
    await stdio1.client.send({
      session_id: session.id,
      client_msg_id: 'stdio-disconnect-hold',
      parts: [{ type: 'text', text: '等待' }],
    })
    await waitFor(async () => (await observer.getSession(session.id)).session.status === 'running', 'turn running before stdio disconnect')

    // Close the stdio child completely while the turn is running
    await stdio1.close()
    await new Promise(resolve => setTimeout(resolve, 150))

    // Running turn in DSH must remain unaffected until explicitly interrupted
    assert.equal((await observer.getSession(session.id)).session.status, 'running')
    await observer.interrupt(session.id)
    await waitFor(async () => (await observer.getSession(session.id)).session.status === 'idle', 'explicit interrupt stops turn')
  } finally {
    await observer.close()
    await dsh.close()
    await host.close()
  }
})

test('local AAP WebSocket and HTTP+SSE enforce Bearer token, loopback Host (anti-DNS-rebinding) and non-browser Origin (anti-CSWSH)', { timeout: 60_000 }, async () => {
  const host = await startHost({ aapLocalHttp: true })
  try {
    const [stored] = await readRecords(host.acpHome)
    assert.ok(stored?.record.aap?.httpUrl && stored.record.aap.wsUrl)
    const token = stored.record.token
    const wsUrl = stored.record.aap.wsUrl
    const port = Number(new URL(stored.record.aap.httpUrl).port)

    // 1. Missing token -> 401
    const noTokenHttp = await rawHttpPost(port, '/v0.1/agents.get_agents', { Host: `127.0.0.1:${port}` })
    assert.equal(noTokenHttp.status, 401)
    assert.equal((JSON.parse(noTokenHttp.body) as { error?: { code?: string } }).error?.code, 'unauthenticated')
    assert.equal(await rawWsStatus(wsUrl, {}), 401)

    // 2. Wrong token -> 401
    const badTokenHttp = await rawHttpPost(port, '/v0.1/agents.get_agents', {
      Host: `127.0.0.1:${port}`,
      Authorization: 'Bearer wrong-token-value',
    })
    assert.equal(badTokenHttp.status, 401)
    assert.equal(await rawWsStatus(wsUrl, { Authorization: 'Bearer wrong-token-value' }), 401)

    // 3. Invalid Host header (DNS rebinding) even with valid token -> 403
    const badHostHttp = await rawHttpPost(port, '/v0.1/agents.get_agents', {
      Host: `evil.example:${port}`,
      Authorization: `Bearer ${token}`,
    })
    assert.equal(badHostHttp.status, 403)
    assert.equal(await rawWsStatus(wsUrl, { Host: `evil.example:${port}`, Authorization: `Bearer ${token}` }), 403)

    // 4. Browser Origin header (cross-site fetch / CSWSH) even with valid token -> 403
    for (const origin of ['https://evil.example', 'http://localhost:3000', 'null']) {
      const originHttp = await rawHttpPost(port, '/v0.1/agents.get_agents', {
        Host: `127.0.0.1:${port}`,
        Origin: origin,
        Authorization: `Bearer ${token}`,
      })
      assert.equal(originHttp.status, 403, `HTTP must reject Origin: ${origin}`)
      assert.equal(
        await rawWsStatus(wsUrl, { Origin: origin, Authorization: `Bearer ${token}` }),
        403,
        `WS upgrade must reject Origin: ${origin}`,
      )
    }

    // 5. Valid loopback Host + no Origin + valid Bearer or X-AA-Token -> 200 / 101
    const okBearer = await rawHttpPost(port, '/v0.1/agents.get_agents', {
      Host: `localhost:${port}`,
      Authorization: `Bearer ${token}`,
    })
    assert.equal(okBearer.status, 200)
    const okAlt = await rawHttpPost(port, '/v0.1/agents.get_agents', {
      Host: `127.0.0.1:${port}`,
      'X-AA-Token': token,
    })
    assert.equal(okAlt.status, 200)
    assert.equal(await rawWsStatus(wsUrl, { Authorization: `Bearer ${token}` }), 101)
  } finally {
    await host.close()
  }
})

test('AAP v0.1 8-invariant conformance suite passes across all 4 transports (MeshCall, stdio NDJSON, WebSocket, HTTP+SSE)', { timeout: 180_000 }, async () => {
  const rpc = await loadClient()
  const host = await startHost({ subagents: true, aapLocalHttp: true })
  try {
    // 1. MeshCall
    await runEightInvariantConformanceSuite('MeshCall', host, async () => {
      const dsh = await rpc.connectDsh({ home: host.acpHome })
      const client = dsh.openAapClient()
      return {
        client,
        async openSecondClient() {
          const secondDsh = await rpc.connectDsh({ home: host.acpHome })
          const secondClient = secondDsh.openAapClient()
          return {
            client: secondClient,
            async close() {
              await secondClient.close()
              await secondDsh.close()
            },
          }
        },
        async close() {
          await client.close()
          await dsh.close()
        },
      }
    })

    // 2. stdio NDJSON via real spawned `lib/stdio.js --protocol aap`
    await runEightInvariantConformanceSuite('stdio-NDJSON', host, async () => {
      const first = spawnStdioAapClient(host.acpHome)
      return {
        client: first.client,
        async openSecondClient() {
          return spawnStdioAapClient(host.acpHome)
        },
        async close() {
          await first.close()
        },
      }
    })

    // 3. Local loopback WebSocket
    await runEightInvariantConformanceSuite('WebSocket', host, async () => {
      const dsh = await rpc.connectDsh({ home: host.acpHome })
      const client = await dsh.openAapWebSocket()
      return {
        client,
        async openSecondClient() {
          const secondClient = await dsh.openAapWebSocket()
          return {
            client: secondClient,
            async close() { await secondClient.close() },
          }
        },
        async close() {
          await client.close()
          await dsh.close()
        },
      }
    })

    // 4. Local loopback Streamable HTTP+SSE
    await runEightInvariantConformanceSuite('HTTP+SSE', host, async () => {
      const dsh = await rpc.connectDsh({ home: host.acpHome })
      const client = dsh.openAapHttpSse()
      return {
        client,
        async openSecondClient() {
          const secondClient = dsh.openAapHttpSse()
          return {
            client: secondClient,
            async close() { await secondClient.close() },
          }
        },
        async close() {
          await client.close()
          await dsh.close()
        },
      }
    })
  } finally {
    await host.close()
  }
})

test('stdio launcher defaults to --protocol auto (serving both AAP and ACP) and supports explicit auto/acp/aap flags', async () => {
  const host = await startHost()
  try {
    // 1. Default (no --protocol) auto-detects AAP v0.1 NDJSON
    const aapAuto = spawnStdioAapClient(host.acpHome, [])
    try {
      const { agents } = await aapAuto.client.getAgents()
      assert.equal(agents.length, 1)
      assert.equal(agents[0]?.id, 'dsh')
    } finally {
      await aapAuto.close()
    }

    // 2. Explicit --protocol auto also serves AAP v0.1 NDJSON
    const aapExplicitAuto = spawnStdioAapClient(host.acpHome, ['--protocol', 'auto'])
    try {
      const { agents } = await aapExplicitAuto.client.getAgents()
      assert.equal(agents[0]?.id, 'dsh')
    } finally {
      await aapExplicitAuto.close()
    }

    // 3. Default (no --protocol) and explicit --protocol acp both serve ACP JSON-RPC 2.0
    for (const protocolArgs of [[], ['--protocol', 'acp']]) {
      const child = spawn(process.execPath, [STDIO_SCRIPT, ...protocolArgs, '--home', host.acpHome, '--no-start'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      try {
        const replyLine = await new Promise<string>((resolve, reject) => {
          let buf = ''
          let stderr = ''
          const timer = setTimeout(() => reject(new Error(`Timed out waiting for ACP initialize reply (${stderr})`)), 8_000)
          child.stderr.on('data', chunk => { stderr += String(chunk) })
          child.stdout.on('data', chunk => {
            buf += String(chunk)
            const nl = buf.indexOf('\n')
            if (nl !== -1) {
              clearTimeout(timer)
              resolve(buf.slice(0, nl))
            }
          })
          child.once('exit', code => {
            clearTimeout(timer)
            reject(new Error(`ACP stdio exited early with ${code}: ${stderr}`))
          })
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })}\n`)
        })
        const parsed = JSON.parse(replyLine) as { jsonrpc?: string, id?: number, result?: { protocolVersion?: number } }
        assert.equal(parsed.jsonrpc, '2.0')
        assert.equal(parsed.id, 1)
        assert.equal(typeof parsed.result?.protocolVersion, 'number')
      } finally {
        child.stdin.end()
        await new Promise<void>(resolve => {
          if (child.exitCode !== null || child.signalCode !== null) { resolve(); return }
          const timer = setTimeout(() => { child.kill('SIGTERM'); resolve() }, 3_000)
          timer.unref()
          child.once('exit', () => { clearTimeout(timer); resolve() })
        })
      }
    }

    // 4. Unknown --protocol value fails fast with usage error mentioning auto/acp/aap
    const invalid = await new Promise<{ code: number | null, stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [STDIO_SCRIPT, '--protocol', 'bogus'], { stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      child.once('exit', code => resolve({ code, stderr }))
    })
    assert.equal(invalid.code, 1)
    assert.match(invalid.stderr, /auto.*acp.*aap/u)
  } finally {
    await host.close()
  }
})

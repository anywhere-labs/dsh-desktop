/**
 * Native AAP v0.1 over the plugin's co-hosted MeshCall endpoint (`aap.v1.Agents`
 * and `aap.v1.Sessions`), accessed through `@agents-anywhere/dsh-agent-bridge/client`
 * (`connectDsh` -> `openAapClient()`), including token enforcement and a genuine
 * separate-process client check.
 */

import {
  AapError,
  AAP_PROTOCOL_VERSION,
  AgentDescriptorSchema,
  SnapshotSchema,
  TimelineSliceSchema,
  applyWatchEvent,
  mergeTimelineSlice,
  type ClientSessionView,
} from '@anywhere-labs/aap'
import { AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE } from '@anywhere-labs/aap/meshcall'
import SessionTitle from '@deepseek-ai/dsh-session-title'
import { MeshCallClient, MeshCallError } from 'meshcall'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import type * as Client from '../../src/client.js'
import { readRecords } from '../../src/endpoint.js'
import { modelValue, OPTION } from '../../src/host/options.js'
import { startHost } from '../fixtures/host.js'

const execFileAsync = promisify(execFile)

async function loadClient(): Promise<typeof Client> {
  const specifier = '@agents-anywhere/dsh-agent-bridge/client'
  return await import(specifier) as typeof Client
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`)
}

test('MeshCall co-hosts aap.v1.Agents & aap.v1.Sessions with token auth and openAapClient()', { timeout: 60_000 }, async () => {
  const rpc = await loadClient()
  const host = await startHost()
  await host.ctx.plugin(SessionTitle, { fallbackMaxWords: 10, fallbackMaxBytes: 100, maxTitleBytes: 200 }).await()

  try {
    const [stored] = await readRecords(host.acpHome)
    assert.ok(stored)
    assert.deepEqual(stored.record.aap, {
      protocolVersion: AAP_PROTOCOL_VERSION,
      services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
    })

    // 1. Unauthenticated raw MeshCallClient MUST be rejected on aap.v1.* methods
    const unauth = new MeshCallClient(stored.record.endpoint, undefined, { retry: false, reconnect: { enabled: false } })
    try {
      await assert.rejects(
        () => unauth.unary(AAP_MESHCALL_AGENTS_SERVICE, 'get_agents', {}, { instance: stored.record.instanceId, timeoutMs: 3_000 }),
        (err: unknown) => err instanceof MeshCallError,
        'AAP MeshCall methods must reject calls without valid aa-acp-token',
      )
      await assert.rejects(
        () => unauth.unary(AAP_MESHCALL_SESSIONS_SERVICE, 'get_sessions', {}, {
          instance: stored.record.instanceId,
          metadata: { [rpc.TOKEN_METADATA]: 'wrong-token' },
          timeoutMs: 3_000,
        }),
        (err: unknown) => err instanceof MeshCallError,
        'AAP MeshCall methods must reject calls with wrong aa-acp-token',
      )
    } finally {
      await unauth.close()
    }

    // 2. Connect via public client -> openAapClient() (token injected automatically by ClientInterceptor)
    const dsh = await rpc.connectDsh({ home: host.acpHome })
    assert.deepEqual(dsh.info.aap, {
      protocolVersion: AAP_PROTOCOL_VERSION,
      services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
    })

    const aap = dsh.openAapClient()
    try {
      // Discovery + inspect_context cascade
      const { agents } = await aap.getAgents()
      assert.equal(agents.length, 1)
      AgentDescriptorSchema.parse(agents[0])
      assert.equal(agents[0]!.id, 'dsh')
      assert.equal(agents[0]!.status, 'ready')

      const watchAgentsAc = new AbortController()
      for await (const ev of aap.watchAgents({ signal: watchAgentsAc.signal })) {
        assert.equal(ev.type, 'agents_snapshot')
        watchAgentsAc.abort()
      }

      const ctxThinking = await aap.inspectContext({
        cwd: host.workspace,
        draft_selections: { [OPTION.model]: modelValue({ provider: 'test', model: 'thinking' }) },
      })
      assert.equal(ctxThinking.capabilities.input_image.available, false)
      assert.equal(ctxThinking.capabilities.input_image.reason, 'model_no_vision')

      // Idempotent session creation + rename + multi-turn conversation + backwards pagination
      const created1 = await aap.createSession({ client_request_id: 'mesh-create-1', cwd: host.workspace, title: 'MeshCall 会话' })
      const created2 = await aap.createSession({ client_request_id: 'mesh-create-1', cwd: host.workspace, title: 'MeshCall 会话' })
      assert.equal(created1.session.id, created2.session.id)
      const sid = created1.session.id

      const renamed = await aap.renameSession(sid, 'MeshCall 原生 AAP')
      assert.equal(renamed.session.title, 'MeshCall 原生 AAP')

      for (let i = 1; i <= 3; i++) {
        const s1 = await aap.send({ session_id: sid, client_msg_id: `mesh-msg-${i}`, parts: [{ type: 'text', text: `第 ${i} 轮` }] })
        const s2 = await aap.send({ session_id: sid, client_msg_id: `mesh-msg-${i}`, parts: [{ type: 'text', text: `第 ${i} 轮` }] })
        assert.deepEqual(s1, s2)
        await waitFor(async () => {
          const snap = await aap.getSnapshot({ session_id: sid, max_turns: 10 })
          return snap.turns.length >= i && snap.turns.at(-1)?.status === 'completed' && snap.session.status === 'idle'
        })
      }

      const tail = await aap.getSnapshot({ session_id: sid, max_turns: 2 })
      SnapshotSchema.parse(tail)
      assert.equal(tail.turns.length, 2)
      assert.equal(tail.has_more, true)

      const older = await aap.getTimeline({
        session_id: sid,
        epoch: tail.epoch,
        before_turn_seq: tail.turns[0]!.seq,
        max_turns: 2,
      })
      TimelineSliceSchema.parse(older)
      assert.equal(older.turns.length, 1)
      assert.equal(older.has_more, false)

      let merged = applyWatchEvent(undefined, { type: 'snapshot', snapshot: tail })!
      merged = mergeTimelineSlice(merged, older)
      assert.equal(merged.turns.length, 3)

      await assert.rejects(
        () => aap.getTimeline({ session_id: sid, epoch: 'stale-epoch', before_turn_seq: tail.turns[0]!.seq, max_turns: 2 }),
        (err: unknown) => err instanceof AapError && err.code === 'epoch_mismatch',
      )

      // Invariant #7 over MeshCall: aborting watchSession stream does NOT interrupt running DSH turn
      const watchAc = new AbortController()
      let view: ClientSessionView | undefined
      const watchDone = (async () => {
        for await (const ev of aap.watchSession({ session_id: sid, max_turns: 10 }, { signal: watchAc.signal })) {
          view = applyWatchEvent(view, ev)
          if (view?.session.status === 'running' && view.turns.length >= 4) {
            watchAc.abort()
          }
        }
      })()

      const holdRes = await aap.send({ session_id: sid, client_msg_id: 'mesh-hold', parts: [{ type: 'text', text: '等待' }] })
      assert.equal(holdRes.outcome, 'started')
      await watchDone

      const { session: stillRunning } = await aap.getSession(sid)
      assert.equal(stillRunning.status, 'running')

      await aap.interrupt(sid)
      await waitFor(async () => {
        const snap = await aap.getSnapshot({ session_id: sid, max_turns: 10 })
        return snap.session.status === 'idle' && snap.turns.at(-1)?.status === 'interrupted'
      })

      // Invariants #1 & #3 over MeshCall: approval interaction + concurrent interaction_closed
      await aap.send({ session_id: sid, client_msg_id: 'mesh-tool', parts: [{ type: 'text', text: '调用工具' }] })
      await waitFor(async () => (await aap.getSnapshot({ session_id: sid, max_turns: 10 })).interactions.length === 1)
      const waitSnap = await aap.getSnapshot({ session_id: sid, max_turns: 10 })
      const intId = waitSnap.interactions[0]!.id
      const [firstAct, secondAct] = await Promise.allSettled([
        aap.interact({ session_id: sid, interaction_id: intId, action_id: 'allow_once' }),
        aap.interact({ session_id: sid, interaction_id: intId, action_id: 'reject' }),
      ])
      assert.equal([firstAct, secondAct].filter(r => r.status === 'fulfilled').length, 1)
      const failed = [firstAct, secondAct].find((r): r is PromiseRejectedResult => r.status === 'rejected')
      assert.ok(failed?.reason instanceof AapError && failed.reason.code === 'interaction_closed')
      await waitFor(async () => (await aap.getSession(sid)).session.status === 'idle')

      // Genuine cross-process client check: spawn a separate Node process that imports `@agents-anywhere/dsh-agent-bridge/client`
      const childScript = `
        import { connectDsh } from '@agents-anywhere/dsh-agent-bridge/client';
        const dsh = await connectDsh({ home: process.env.TEST_ACP_HOME });
        try {
          const aap = dsh.openAapClient();
          const { agents } = await aap.getAgents();
          const { sessions } = await aap.getSessions({ cwd: process.env.TEST_WORKSPACE });
          await aap.close();
          // Closing AapClient must not close shared DshConnection:
          const info = await dsh.fetchInfo();
          console.log(JSON.stringify({ agentId: agents[0]?.id, sessionCount: sessions.length, aapVersion: info.aap?.protocolVersion }));
        } finally {
          await dsh.close();
        }
      `
      const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', childScript], {
        env: { ...process.env, TEST_ACP_HOME: host.acpHome, TEST_WORKSPACE: host.workspace },
        timeout: 15_000,
      })
      const parsed = JSON.parse(stdout.trim()) as { agentId?: string, sessionCount?: number, aapVersion?: string }
      assert.equal(parsed.agentId, 'dsh')
      assert.ok((parsed.sessionCount ?? 0) >= 1)
      assert.equal(parsed.aapVersion, AAP_PROTOCOL_VERSION)

      await aap.deleteSession(sid)
    } finally {
      await aap.close()
      await dsh.close()
    }
  } finally {
    await host.close()
  }
})

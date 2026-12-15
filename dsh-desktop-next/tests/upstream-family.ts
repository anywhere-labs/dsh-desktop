/**
 * Test fixtures for upstream APIs that differ between the DSH releases Next and Beta follow.
 * Like src/upstream-family.ts, this file is a declared difference between the variants while
 * Beta tracks a newer upstream prerelease than Next.
 */
import type { Context } from '@deepseek-ai/cordis'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-exec-host'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MemorySessionDataService, createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import { SessionId, type SessionEvent, type SessionHeaderMeta } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjection from '@deepseek-ai/dsh-session-projection'
import { vi } from 'vitest'

export { defineContentToolFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'

/**
 * Load what a test Context needs before its registered tools can execute.
 * @param ctx - test root that already provides the tool runtime.
 */
/** Select the native root registry when the composition has not selected one (Loader-based tests). */
export async function installNativeToolRoot(ctx: Context): Promise<void> {
  const tools = ctx.get('tools')
  try { tools?.getAll() } catch { tools?.setRoot(new NativeToolRegistry()) }
}

/** Mount the sessionData + sessionProjections chain dsh 0.3's agents/systemPrompt/tools entries inject. */
export async function installSessionProjectionDependencies(ctx: Context): Promise<void> {
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjection)
}

export async function installToolExecution(ctx: Context): Promise<void> {
  // dsh 0.3 dispatches every call through the selected exec-host tool plugin.
  await ctx.plugin(NativeToolExecutor)
  // Tool lookups resolve through the scope's selected root; tests have no Agent
  // factory to select the native root the shipped composition loads.
  const tools = ctx.get('tools')
  try { tools?.getAll() } catch { tools?.setRoot(new NativeToolRegistry()) }
}

/** Mount the in-memory Session data service and the Session Store dsh 0.3 splits them into. */
export async function installTestSessionStore(ctx: Context): Promise<void> {
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
}

/** Create and publish one live Session through the testkit's real Store lifecycle. */
export async function createTestSession(ctx: Context, id: SessionId, meta?: SessionHeaderMeta, seed?: readonly SessionEvent[]) {
  return createLiveSession(ctx, { id, ...(meta === undefined ? {} : { meta }), ...(seed === undefined ? {} : { seed }) })
}

/** Enter an Agent, announcing it under its owner when it has one. */
export async function enterTestAgent(ctx: Context, agent: Agent, owner?: Agent): Promise<void> {
  if (owner !== undefined) { ctx.agents.enter(agent); await ctx.agents.announce(agent, 'startup') }
  else await ctx.agents.register(agent)
}

/** Compose one fake Agent over a live test Session, scoped like the shipped agent loop scopes it. */
export async function createAgentInTest(ctx: Context, id: string, options?: { parentSession?: SessionId; owner?: Agent }): Promise<{ agent: Agent; scope: Scope; steer: ReturnType<typeof vi.fn> }> {
  const session = await createTestSession(ctx, SessionId(id), options?.parentSession === undefined ? undefined : { parentSession: options.parentSession })
  const steer = vi.fn()
  let scope!: Scope
  const agent = {
    id: session.id,
    session,
    steer,
    get ctx() {
      return scope.ctx
    },
  } as unknown as Agent
  await ctx.plugin(
    Object.assign(
      (inner: Context) => {
        scope = createScope(inner, agent)
      },
      { inject: ['tools', 'systemPrompt', 'commands', 'sessions', 'agents'] },
    ),
  )
  await enterTestAgent(ctx, agent, options?.owner)
  return { agent, scope, steer }
}

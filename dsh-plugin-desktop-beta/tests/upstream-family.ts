/**
 * Test fixtures for upstream APIs that differ between the DSH releases Next and Beta follow.
 * Like src/upstream-family.ts, this file is a declared difference between the variants while
 * Beta tracks a newer upstream prerelease than Next.
 */
import type { Context } from '@deepseek-ai/cordis'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import SessionStore, { SessionId, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { vi } from 'vitest'

export { defineContentToolFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'

/**
 * Load what a test Context needs before its registered tools can execute.
 * @param ctx - test root that already provides the tool runtime.
 */
/** dsh 0.2.2 tool lookups need no selected root registry. */
export async function installNativeToolRoot(ctx: Context): Promise<void> {
  void ctx
}

/** dsh 0.2.2 agents/systemPrompt entries need no sessionProjections chain. */
export async function installSessionProjectionDependencies(ctx: Context): Promise<void> {
  void ctx
}

export async function installToolExecution(ctx: Context): Promise<void> {
  // dsh 0.2.2 dispatches every call through the selected executor plugin.
  await ctx.plugin(NativeToolExecutor)
}

/** Mount the Session Store plugin dsh 0.2.2 ships inside dsh-session. */
export async function installTestSessionStore(ctx: Context): Promise<void> {
  await ctx.plugin(SessionStore)
}

/** Create one live Session through the Store's own creation call. */
export async function createTestSession(ctx: Context, id: SessionId, meta?: Pick<SessionHeader, 'cwd' | 'parentSession' | 'origin'>, seed?: readonly SessionEvent[]) {
  return ctx.sessions.create(id, { ...(meta === undefined ? {} : { meta }), ...(seed === undefined ? {} : { seed }) })
}

/** Enter an Agent, announcing it under its owner when it has one. */
export async function enterTestAgent(ctx: Context, agent: Agent, owner?: Agent): Promise<void> {
  if (owner !== undefined) { ctx.agents.enter(agent, owner); await ctx.agents.announce(agent, 'startup') }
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

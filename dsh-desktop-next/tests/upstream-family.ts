/**
 * Test fixtures for upstream APIs that differ between the DSH releases Next and Beta follow.
 * Like src/upstream-family.ts, this file is a declared difference between the variants while
 * Beta tracks a newer upstream prerelease than Next.
 */
import type { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'

export { defineContentToolFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'

/**
 * Load what a test Context needs before its registered tools can execute.
 * @param ctx - test root that already provides the tool runtime.
 */
export async function installToolExecution(ctx: Context): Promise<void> {
  // dsh 0.2.3+ dispatches every call through the root tool registry the scope selects.
  await ctx.plugin(NativeToolRegistry)
}

/** dsh 0.3.0 SessionProjectionRegistry injects `sessionData` and ArraySessionData binds to a SessionDataService. */
export async function installSessionData(ctx: Context): Promise<void> {
  await ctx.plugin(MemorySessionDataService)
}

/** Loader module registered for `sessionData` in Loader-based tests on dsh 0.3.0+. */
export const SESSION_DATA_LOADER_MODULE: unknown = MemorySessionDataService

/** Construct an ArraySessionData bound to the test Context's `sessionData` service. */
export function createArraySessionData(
  ctx: Context,
  log: ConstructorParameters<typeof ArraySessionData>[0],
): ArraySessionData {
  return new ArraySessionData(log, ctx.sessionData)
}

/** Skills `@deepseek-ai/dsh-skill-office` registers: dsh 0.2.3+ folds the format guidance into the one `office` skill. */
export const OFFICE_PACKAGE_SKILLS: readonly string[] = ['office']

/** Dispatch a failed LLM request waterfall event using this upstream release's event shape (`agent/request-finish` on 0.4.x). */
export function dispatchAgentRequestFailure(
  dispatch: (...args: any[]) => any,
  input: { readonly agent: { readonly id: string }; readonly turn: number; readonly step: number; readonly provider: string; readonly failure: Record<string, unknown> },
  next: () => Promise<unknown>,
): Promise<unknown> {
  return dispatch('agent/request-finish', {
    agent: input.agent,
    turn: input.turn,
    step: input.step,
    config: { provider: input.provider },
    reason: { kind: 'error', failure: input.failure },
  }, next)
}

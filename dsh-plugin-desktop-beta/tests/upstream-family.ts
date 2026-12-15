/**
 * Test fixtures for upstream APIs that differ between the DSH releases Next and Beta follow.
 * Like src/upstream-family.ts, this file is a declared difference between the variants while
 * Beta tracks a newer upstream prerelease than Next.
 */
import type { Context } from '@deepseek-ai/cordis'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'

export { defineContentToolFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'

/**
 * Load what a test Context needs before its registered tools can execute.
 * @param ctx - test root that already provides the tool runtime.
 */
export async function installToolExecution(ctx: Context): Promise<void> {
  // dsh 0.2.3 dispatches every call through the root tool registry the scope selects.
  await ctx.plugin(NativeToolRegistry)
}

/** dsh 0.2.3 does not require a `sessionData` provider before SessionProjectionRegistry. */
export async function installSessionData(_ctx: Context): Promise<void> {}

/** dsh 0.2.3 needs no Loader `sessionData` module in Loader-based tests. */
export const SESSION_DATA_LOADER_MODULE: unknown = undefined

/** Construct a 1-arg ArraySessionData for dsh 0.2.3. */
export function createArraySessionData(
  _ctx: Context,
  log: ConstructorParameters<typeof ArraySessionData>[0],
): ArraySessionData {
  return new ArraySessionData(log)
}

/** Skills `@deepseek-ai/dsh-skill-office` registers: dsh 0.2.3 folds the format guidance into the one `office` skill. */
export const OFFICE_PACKAGE_SKILLS: readonly string[] = ['office']

import { Context } from '@deepseek-ai/cordis'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { Account } from './upstream-family/platform-session-fixture.ts'
import { expect, it } from 'vitest'
import { installPlatformSessionPublisher } from '../src/host/platform-session.ts'

it('publishes each account provider\'s grant and clears it when the provider goes away', async () => {
  const ctx = new Context()
  const sessions: (PlatformSession | null)[] = []
  let delivered = Promise.withResolvers<undefined>()
  installPlatformSessionPublisher(ctx, (session) => { sessions.push(session); delivered.resolve(undefined) })
  try {
    ctx.provide('authorization', { registerFlow: () => () => {} })
    ctx.provide('credentials', { readRecord: async () => undefined, deleteRecord: async () => {} })
    const first = await ctx.plugin(Account)
    await delivered.promise
    const account = ctx.get('deepseekAccount')
    if (!(account instanceof Account)) throw new Error('missing account fixture')
    // Identity changes must arrive too: the shell keys the page's storage by account ID.
    expect(account.identityChangesRequested).toBe(true)
    expect(sessions.at(-1)?.token).toBe('test')
    await first.dispose()
    expect(sessions.at(-1)).toBeNull()
    delivered = Promise.withResolvers<undefined>()
    await ctx.plugin((scope) => {
      const replacement = new Account(scope)
      replacement.read = async () => ({ origin: 'https://platform.example', userId: null, token: 'replacement' })
    })
    await delivered.promise
    expect(sessions.at(-1)?.token).toBe('replacement')
  } finally {
    await ctx.fiber.dispose()
  }
})

it.each([false, true])('clears the grant when the account stream ends (failure: %s)', async (fail) => {
  const ctx = new Context()
  const cleared = Promise.withResolvers<undefined>()
  installPlatformSessionPublisher(ctx, (session) => { if (session === null) cleared.resolve(undefined) })
  try {
    ctx.provide('authorization', { registerFlow: () => () => {} })
    ctx.provide('credentials', { readRecord: async () => undefined, deleteRecord: async () => {} })
    await ctx.plugin(Account)
    const account = ctx.get('deepseekAccount')
    if (!(account instanceof Account)) throw new Error('missing account fixture')
    await account.reading.promise
    account.fail = fail
    account.ended.resolve(undefined)
    await cleared.promise
    await account.finished.promise
  } finally {
    await ctx.fiber.dispose()
  }
})

it('drops a grant read that completes during provider disposal', async () => {
  const ctx = new Context()
  const pending = Promise.withResolvers<PlatformSession | null>()
  const cleared = Promise.withResolvers<undefined>()
  const sessions: (PlatformSession | null)[] = []
  installPlatformSessionPublisher(ctx, (session) => { sessions.push(session); if (session === null) cleared.resolve(undefined) })
  try {
    ctx.provide('authorization', { registerFlow: () => () => {} })
    ctx.provide('credentials', { readRecord: async () => undefined, deleteRecord: async () => {} })
    const provider = await ctx.plugin((scope) => {
      const account = new Account(scope)
      account.read = () => pending.promise
    })
    const account = ctx.get('deepseekAccount')
    if (!(account instanceof Account)) throw new Error('missing account fixture')
    await account.reading.promise
    const disposed = provider.dispose()
    await cleared.promise
    pending.resolve({ origin: 'https://platform.example', userId: null, token: 'stale' })
    await disposed
    expect(sessions).toEqual([null])
    await account.finished.promise
  } finally {
    pending.resolve(null)
    await ctx.fiber.dispose()
  }
})

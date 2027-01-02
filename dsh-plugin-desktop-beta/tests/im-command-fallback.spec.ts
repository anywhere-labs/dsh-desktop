import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { installImCommandFallback, parseImCommand } from '../src/host/im-command-fallback.ts'

it('parses paragraph-wrapped IM slash commands and backfills them before prepended im/message listeners', async () => {
  const p = (...children: unknown[]) => ({ type: 'p', attrs: {}, children })
  const text = (content: string) => ({ type: 'text', attrs: { content }, children: [] })
  const at = (id: string, name?: string) => ({ type: 'at', attrs: { id, ...(name ? { name } : {}) }, children: [] })
  const msg = (...children: unknown[]) => ({ type: 'message', attrs: {}, children })
  const selfIds = new Set(['bot-self', 'bot-openid'])

  expect(parseImCommand(msg(p(text('/new'))), selfIds)).toEqual({ name: 'new', rawInput: '' })
  expect(parseImCommand(msg(p(text('  /clear'))), selfIds)).toEqual({ name: 'clear', rawInput: '' })
  expect(parseImCommand(msg(p(at('bot-openid'), text(' /compact '), at('u1', 'Alice'), text(' now'))), selfIds))
    .toEqual({ name: 'compact', rawInput: ' @Alice now' })
  expect(parseImCommand(msg(p(text('/compact line 1')), p(text('line 2'))), selfIds))
    .toEqual({ name: 'compact', rawInput: ' line 1\nline 2' })
  expect(parseImCommand(msg(p(text('/Users/xipian/work'))), selfIds)).toBeUndefined()
  expect(parseImCommand(msg(p(at('other'), text(' /new'))), selfIds)).toBeUndefined()
  expect(parseImCommand(msg({ type: 'img', attrs: {}, children: [] }, p(text('/new'))), selfIds)).toBeUndefined()

  const ctx = new Context()
  try {
    installImCommandFallback(ctx)
    ctx.provide('im', {})
    await new Promise<void>(resolve => setImmediate(resolve))
    const seen: unknown[] = []
    ctx.on('im/message' as never, ((event: { message: { command?: unknown } }, next: () => Promise<unknown>) => {
      seen.push(event.message.command)
      return event.message.command ? Promise.resolve({ kind: 'handled', by: 'session-commands' }) : next()
    }) as never, { prepend: true })

    const original = { content: msg(p(text('/clear'))), addressed: true }
    const outcome = await (ctx.waterfall as (...args: unknown[]) => Promise<unknown>)(
      'im/message',
      { message: original, bot: { selfId: 'bot-self', unionOpenid: 'bot-openid' } },
      () => Promise.resolve({ kind: 'handled', by: 'dispatcher' }),
    )
    expect(outcome).toEqual({ kind: 'handled', by: 'session-commands' })
    expect(seen).toEqual([{ name: 'clear', rawInput: '' }])
    expect((original as { command?: unknown }).command).toBeUndefined()

    const preset = { name: 'status', rawInput: '' }
    await (ctx.waterfall as (...args: unknown[]) => Promise<unknown>)(
      'im/message',
      { message: { content: msg(p(text('/new'))), command: preset }, bot: { selfId: 'bot-self' } },
      () => Promise.resolve({ kind: 'ignored' }),
    )
    expect(seen[1]).toBe(preset)
  } finally {
    await ctx.fiber.dispose()
  }
})

/** Process-local resolver marker and the persistent startup activation report. */
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'

const audit = vi.hoisted(() => vi.fn<(ctx: Context, bin: string, sink: (line: string) => void) => Promise<void>>())
vi.mock('@deepseek-ai/dsh-app-boot', () => ({ auditStartupEntries: audit }))

import { retainAsarModuleResolver } from '../src/asar-module-resolver-state.ts'
import { logInactiveStartupEntries } from '../src/startup-audit.ts'

const MARKER = Symbol.for('dsh-plugin-desktop.asar-module-resolver')

describe('asar module resolver state', () => {
  it('is absent until a resolver is retained', () => {
    expect((globalThis as Record<symbol, unknown>)[MARKER]).toBeUndefined()
  })

  it('tracks nested owners and deletes the marker after the last release', () => {
    const first = retainAsarModuleResolver()
    const second = retainAsarModuleResolver()
    expect((globalThis as Record<symbol, unknown>)[MARKER]).toBe(2)
    first()
    expect((globalThis as Record<symbol, unknown>)[MARKER]).toBe(1)
    second()
    expect((globalThis as Record<symbol, unknown>)[MARKER]).toBeUndefined()
  })

  it('makes each release idempotent even out of order', () => {
    const first = retainAsarModuleResolver()
    const second = retainAsarModuleResolver()
    second()
    second()
    expect((globalThis as Record<symbol, unknown>)[MARKER]).toBe(1)
    first()
    first()
    expect((globalThis as Record<symbol, unknown>)[MARKER]).toBeUndefined()
  })
})

describe('startup activation report', () => {
  it('routes every inactive entry through the persistent Host logger', async () => {
    const warn = vi.fn()
    audit.mockResolvedValueOnce(undefined).mockImplementationOnce(async (_ctx, _bin, sink) => {
      sink('optional plugin did not activate  ')
      sink('another entry failed\n')
    })
    await logInactiveStartupEntries({ logger: { warn } } as unknown as Context, 'dsh-desktop')
    await logInactiveStartupEntries({ logger: { warn } } as unknown as Context, 'dsh-desktop')
    expect(audit).toHaveBeenCalledTimes(2)
    expect(audit.mock.calls[0]![1]).toBe('dsh-desktop')
    expect(warn.mock.calls).toEqual([['%s', 'optional plugin did not activate'], ['%s', 'another entry failed']])
  })

  it('records an audit failure instead of propagating it', async () => {
    const warn = vi.fn()
    audit.mockRejectedValueOnce(new Error('loader exploded'))
    await expect(logInactiveStartupEntries({ logger: { warn } } as unknown as Context, 'dsh-desktop')).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith('%s', 'dsh-desktop: startup activation report failed: loader exploded')
  })

  it('stringifies non-Error audit failures', async () => {
    const warn = vi.fn()
    audit.mockRejectedValueOnce('offline')
    await logInactiveStartupEntries({ logger: { warn } } as unknown as Context, 'dsh-desktop')
    expect(warn).toHaveBeenCalledWith('%s', 'dsh-desktop: startup activation report failed: offline')
  })
})

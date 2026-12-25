/** Profile patch editing and failure serialization for the pre-Host setup path. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { retiredSchedulePatch } from '../src/profile-schedule.ts'
import { computerUsePatch } from '../src/profile-computer-use.ts'
import { desktopErrorState } from '../src/startup-error.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const PROVIDER = '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native'

describe('retiredSchedulePatch', () => {
  it('returns undefined when the patch has no time-context override', () => {
    const text = '- id: schedule\n  disabled: true\n'
    expect(retiredSchedulePatch(text)).toBeUndefined()
    expect(retiredSchedulePatch('- id: other\n')).toBeUndefined()
  })

  it('rejects empty and non-sequence patches', () => {
    expect(() => retiredSchedulePatch('')).toThrow('YAML sequence')
  })

  it('drops only the retired time-context override row and keeps the rest verbatim', () => {
    const text = [
      '- id: schedule',
      '  disabled: true',
      '- id: time-context',
      '  name: "@deepseek-ai/dsh-time-context"',
      '  disabled: false',
      '- id: ui-schedule',
      '  insert: true',
    ].join('\n')
    const result = retiredSchedulePatch(text)
    expect(result).toContain('id: schedule')
    expect(result).toContain('id: ui-schedule')
    expect(result).not.toContain('time-context')
  })

  it('keeps a time-context row that names another module', () => {
    const text = '- id: time-context\n  name: some/other-clock\n'
    expect(retiredSchedulePatch(text)).toBeUndefined()
  })

  it('keeps a user insert of the clock module', () => {
    const text = '- insert: true\n  id: time-context\n  name: "@deepseek-ai/dsh-time-context"\n'
    expect(retiredSchedulePatch(text)).toBeUndefined()
  })

  it('rejects non-sequence patches', () => {
    expect(() => retiredSchedulePatch('id: time-context')).toThrow('YAML sequence')
    expect(() => retiredSchedulePatch('!!js/window.alert(1) - x')).toThrow()
  })
})

describe('computerUsePatch', () => {
  it('reports the current state for an absent row as disabled', () => {
    expect(computerUsePatch('- id: other\n', undefined)).toEqual({ enabled: false, text: '- id: other\n' })
  })

  it('rejects an empty patch document', () => {
    expect(() => computerUsePatch('', true)).toThrow('YAML sequence')
  })

  it('enables by adding an override row when none matches', () => {
    const { enabled, text } = computerUsePatch('- id: other\n', true)
    expect(enabled).toBe(true)
    expect(text).toContain(`id: ${'computer-use-cua-driver-native'}`)
    expect(text).toContain('disabled: false')
  })

  it('flips the last matching override and preserves comments', () => {
    const text = [
      '# keep me',
      '- id: computer-use-cua-driver-native',
      `  name: "${PROVIDER}"`,
      '  disabled: false',
    ].join('\n')
    const first = computerUsePatch(text, false)
    expect(first.enabled).toBe(false)
    expect(first.text).toContain('# keep me')
    expect(first.text).toContain('disabled: true')
    const second = computerUsePatch(first.text, true)
    expect(second.enabled).toBe(true)
    expect(second.text).toContain('disabled: false')
  })

  it('reads the current state without editing when the request matches', () => {
    const text = `- id: computer-use-cua-driver-native\n  disabled: false\n`
    expect(computerUsePatch(text, true)).toEqual({ enabled: true, text })
    expect(computerUsePatch(text, false).enabled).toBe(false)
  })

  it('respects a disabled row whose name pins a different module', () => {
    const text = '- id: computer-use-cua-driver-native\n  name: some/other\n  disabled: true\n'
    expect(computerUsePatch(text, true).text).toContain('disabled: false')
  })

  it('rejects non-sequence patches', () => {
    expect(() => computerUsePatch('id: x', true)).toThrow('YAML sequence')
  })
})

describe('desktopErrorState', () => {
  it('projects Error, string and AggregateError nesting', () => {
    expect(desktopErrorState(new Error('boom'))).toEqual({ phase: 'error', message: 'boom' })
    expect(desktopErrorState(42)).toEqual({ phase: 'error', message: '42' })
    const nested = new AggregateError([new Error('a'), new AggregateError([new Error('b')], 'mid')], 'top')
    expect(desktopErrorState(nested).message).toBe('top\na\nmid\nb')
  })
})

import { describe, expect, it } from 'vitest'
import { computerUsePatch } from '../src/profile-computer-use.ts'
import { RETIRED_SCHEDULE_BUNDLE, retiredSchedulePatch } from '../src/profile-schedule.ts'

describe('retiredSchedulePatch', () => {
  it('exports the retired optional bundle name', () => {
    expect(RETIRED_SCHEDULE_BUNDLE).toBe('@deepseek-ai/dsh-experimental-schedule-bundle')
  })

  it('drops time-context overrides, keeps schedule and ui-schedule overrides, and preserves comments', () => {
    const patch = [
      '- id: time-context',
      '  disabled: true',
      '# keep this comment',
      '- id: ui-sidebar-browser',
      '  disabled: false',
      '- id: schedule',
      '  disabled: false',
      '- id: time-context',
      '  name: "@deepseek-ai/dsh-time-context"',
      '  disabled: true',
      '- id: ui-schedule',
      '  disabled: true',
      '',
    ].join('\n')

    const updated = retiredSchedulePatch(patch)
    expect(updated).toBe([
      '# keep this comment',
      '- id: ui-sidebar-browser',
      '  disabled: false',
      '- id: schedule',
      '  disabled: false',
      '- id: ui-schedule',
      '  disabled: true',
      '',
    ].join('\n'))
  })

  it('leaves user-inserted clock rows and rows naming another module alone', () => {
    const patch = [
      '- id: time-context',
      '  insert: after',
      '- id: time-context',
      '  name: custom-time-context',
      '  disabled: true',
      '',
    ].join('\n')
    expect(retiredSchedulePatch(patch)).toBeUndefined()
  })

  it('returns undefined when there is no stale clock override', () => {
    expect(retiredSchedulePatch('- id: schedule\n  disabled: true\n')).toBeUndefined()
    expect(retiredSchedulePatch('[]\n')).toBeUndefined()
  })

  it('keeps the !!js tag spelling on untouched rows', () => {
    const patch = [
      '- id: time-context',
      '  disabled: true',
      '- id: custom-row',
      '  config: !!js "() => 1"',
      '',
    ].join('\n')
    const updated = retiredSchedulePatch(patch)
    expect(updated).toContain('!!js')
    expect(updated).toContain('config: !!js "() => 1"')
    expect(updated).not.toContain('id: time-context')
  })

  it('rejects malformed YAML and non-sequence patches', () => {
    expect(() => retiredSchedulePatch('- id: time-context\n  disabled: [unclosed\n')).toThrow()
    expect(() => retiredSchedulePatch('id: time-context\ndisabled: true\n')).toThrow('Profile patch must be a YAML sequence')
  })
})

describe('computerUsePatch', () => {
  it('reports the current state without rewriting text when enabled is omitted', () => {
    const enabled = '- id: computer-use-cua-driver-native\n  disabled: false\n'
    expect(computerUsePatch(enabled)).toEqual({ enabled: true, text: enabled })
    expect(computerUsePatch('[]\n')).toEqual({ enabled: false, text: '[]\n' })
  })

  it('appends a row when the Profile does not mention the native driver yet', () => {
    const disabled = computerUsePatch('[]\n', false)
    expect(disabled.enabled).toBe(false)
    expect(disabled.text).toContain('id: computer-use-cua-driver-native')
    expect(disabled.text).toContain('disabled: true')

    const enabled = computerUsePatch(disabled.text, true)
    expect(enabled.enabled).toBe(true)
    expect(enabled.text).toContain('disabled: false')
  })

  it('updates the last matching override and leaves insert rows and other modules alone', () => {
    const patch = [
      '- id: computer-use-cua-driver-native',
      '  disabled: true',
      '- id: computer-use-cua-driver-native',
      '  insert: after',
      '- id: computer-use-cua-driver-native',
      '  name: some-other-provider',
      '  disabled: true',
      '- id: computer-use-cua-driver-native',
      '  disabled: true',
      '',
    ].join('\n')

    const result = computerUsePatch(patch, true)
    expect(result.enabled).toBe(true)
    expect(result.text).toBe([
      '- id: computer-use-cua-driver-native',
      '  disabled: true',
      '- id: computer-use-cua-driver-native',
      '  insert: after',
      '- id: computer-use-cua-driver-native',
      '  name: some-other-provider',
      '  disabled: true',
      '- id: computer-use-cua-driver-native',
      '  disabled: false',
      '',
    ].join('\n'))
  })

  it('is a no-op when the last matching row already has the requested value', () => {
    const patch = '- id: computer-use-cua-driver-native\n  disabled: false\n'
    expect(computerUsePatch(patch, true)).toEqual({ enabled: true, text: patch })
  })

  it('accepts the full provider name and preserves !!js content in the document', () => {
    const patch = [
      '- id: custom',
      '  config: !!js "() => 2"',
      '- id: computer-use-cua-driver-native',
      '  name: "@deepseek-ai/dsh-experimental-computer-use-cua-driver-native"',
      '  disabled: false',
      '',
    ].join('\n')
    const disabled = computerUsePatch(patch, false)
    expect(disabled.enabled).toBe(false)
    expect(disabled.text).toContain('!!js')
    expect(disabled.text).toContain('disabled: true')
  })

  it('rejects malformed YAML and non-sequence patches', () => {
    expect(() => computerUsePatch('- id: [unclosed\n', true)).toThrow()
    expect(() => computerUsePatch('id: x\n', true)).toThrow('Profile patch must be a YAML sequence')
  })
})

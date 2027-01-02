import { expect, it } from 'vitest'
import { clientDiagnosticRecord, MAX_CLIENT_NAME_CHARS, MAX_CLIENT_TEXT_CHARS, parseClientDiagnostic } from '../src/client-diagnostic.ts'

const error = { name: 'TypeError', message: 'render failed', stack: 'TypeError: render failed\n    at Panel' }

it('accepts the report kinds within their limits and maps them to Desktop log records', () => {
  const crash = { kind: 'slot-crash', slot: 'sidebar.footer.action', plugin: 'dsh-wallpaper-engine', abdicated: true, error }
  expect(clientDiagnosticRecord(parseClientDiagnostic(crash)!)).toEqual({ source: 'renderer.client', event: 'slot.crashed', level: 'error',
    message: 'TypeError: render failed', fields: { slot: 'sidebar.footer.action', plugin: 'dsh-wallpaper-engine', abdicated: true }, error })
  const log = { kind: 'log', level: 'warn', logger: 'loader', entry: null, message: 'entry failed', sn: 7 }
  expect(clientDiagnosticRecord(parseClientDiagnostic(log)!)).toEqual({ source: 'renderer.client', event: 'log', level: 'warn', message: 'entry failed', fields: { logger: 'loader', entry: null } })
  expect(clientDiagnosticRecord(parseClientDiagnostic({ kind: 'uncaught', rejection: true, error })!)).toMatchObject({ event: 'unhandled-rejection', level: 'error', message: 'TypeError: render failed' })
  expect(clientDiagnosticRecord(parseClientDiagnostic({ kind: 'uncaught', rejection: false, error })!)).toMatchObject({ event: 'uncaught-error' })
  expect(clientDiagnosticRecord(parseClientDiagnostic({ kind: 'dropped', count: 4 })!)).toEqual({ source: 'renderer.client', event: 'reports.dropped', level: 'warn', fields: { count: 4 } })
  expect(clientDiagnosticRecord(parseClientDiagnostic({ kind: 'ready' })!)).toBeUndefined()
})

it('records developer-level reports as developer records under their own sources', () => {
  for (const level of ['info', 'debug'] as const) {
    const log = { kind: 'log', level, logger: 'session', entry: 'dsh-client-ui-chat', message: 'stream opened', sn: 9 }
    expect(clientDiagnosticRecord(parseClientDiagnostic(log)!)).toEqual({ source: 'renderer.client.log', event: 'log', level, developer: true,
      message: 'stream opened', fields: { logger: 'session', entry: 'dsh-client-ui-chat' } })
  }
  expect(clientDiagnosticRecord(parseClientDiagnostic({ kind: 'dropped', count: 3, developer: true })!)).toEqual({ source: 'renderer.client.log',
    event: 'reports.dropped', level: 'warn', developer: true, fields: { count: 3 } })
  const worst = { invoker: 'DOMWindow.onclick', source: 'dsh-app://app/plugins/chat.js', function: 'render', durationMs: 180 }
  const frames = { kind: 'long-frames', windowMs: 30_000, count: 4, totalMs: 520, maxMs: 210, blockingMs: 320, worst }
  expect(clientDiagnosticRecord(parseClientDiagnostic(frames)!)).toEqual({ source: 'renderer.frames', event: 'long-frames', developer: true,
    message: 'Longest script: DOMWindow.onclick (180 ms)', fields: { windowMs: 30_000, frames: 4, totalMs: 520, maxMs: 210, blockingMs: 320,
      scriptSource: 'dsh-app://app/plugins/chat.js', scriptFunction: 'render', scriptMs: 180 } })
  expect(clientDiagnosticRecord(parseClientDiagnostic({ ...frames, worst: null })!)).toMatchObject({ message: '', fields: { frames: 4 } })
})

it('refuses unknown kinds, wrong types and oversized text', () => {
  for (const value of [
    null, 'ready', { kind: 'secret' }, { kind: 'dropped', count: -1 },
    { kind: 'log', level: 'success', logger: 'loader', entry: null, message: 'x', sn: 1 },
    { kind: 'dropped', count: 1, developer: 'yes' },
    { kind: 'long-frames', windowMs: 30_000, count: 1, totalMs: 60.5, maxMs: 60, blockingMs: 10, worst: null },
    { kind: 'long-frames', windowMs: 30_000, count: 1, totalMs: 60, maxMs: 60, blockingMs: 10,
      worst: { invoker: 'x'.repeat(MAX_CLIENT_NAME_CHARS + 1), source: '', function: '', durationMs: 60 } },
    { kind: 'log', level: 'warn', logger: 'loader', entry: null, message: 'x'.repeat(MAX_CLIENT_TEXT_CHARS + 1), sn: 1 },
    { kind: 'slot-crash', slot: 'x'.repeat(MAX_CLIENT_NAME_CHARS + 1), plugin: null, abdicated: false, error },
    { kind: 'slot-crash', slot: 'slot', plugin: 7, abdicated: false, error },
    { kind: 'uncaught', rejection: 'yes', error },
    { kind: 'uncaught', rejection: false, error: { name: 'Error', message: 'no stack' } },
  ]) expect(parseClientDiagnostic(value)).toBeUndefined()
})

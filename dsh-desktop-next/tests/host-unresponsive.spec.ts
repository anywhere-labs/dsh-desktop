import { expect, it } from 'vitest'
import {
  DesktopHostUnresponsiveError,
  HostPluginProblemTracker,
  formatHostUnresponsiveMessage,
  hostUnresponsiveSection,
} from '../src/host-unresponsive.ts'

it('formats heartbeat silence, IPC timeout, unhealthy plugins, and downstream fallback cleanly', () => {
  const withPlugins = formatHostUnresponsiveMessage({
    heartbeatSilenceMs: 83_054,
    pid: 4242,
    controlTimeout: { operation: 'injections', timeoutMs: 10_000, at: 1000, consecutiveCount: 2 },
    downstreamSymptom: 'desktop web: failed to load plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=1',
    problemPlugins: [
      { id: 'openmotion-workspace', kind: 'failed' },
      { id: 'orca-agent-hooks', kind: 'not-loaded' },
      { id: 'extra-1', kind: 'failed' },
      { id: 'extra-2', kind: 'failed' },
      { id: 'extra-3', kind: 'failed' },
      { id: 'extra-4', kind: 'failed' },
      { id: 'extra-5', kind: 'not-loaded' },
    ],
  })
  expect(withPlugins.split('\n')).toEqual([
    'Plugin Host stopped responding (no heartbeat for 83s; control IPC "injections" timed out after 10s).',
    'Unhealthy plugins reported by Host: openmotion-workspace (failed), orca-agent-hooks (not-loaded), extra-1 (failed), extra-2 (failed), extra-3 (failed), extra-4 (failed) and 1 more.',
  ])

  const consecutiveOnly = formatHostUnresponsiveMessage({
    controlTimeout: { operation: 'injections', timeoutMs: 10_000, at: 2000, consecutiveCount: 3 },
    downstreamSymptom: 'desktop web:\nfailed to load   client.js',
    problemPlugins: [],
  })
  expect(consecutiveOnly.split('\n')).toEqual([
    'Plugin Host stopped responding (control IPC "injections" timed out after 10s; 3 consecutive IPC timeouts).',
    'Downstream symptom: desktop web: failed to load client.js',
  ])
})

it('renders the Host unresponsiveness failure-report section and keeps stderr off util.inspect', () => {
  const error = new DesktopHostUnresponsiveError({
    pid: 4242,
    heartbeatSilenceMs: 83_054,
    controlTimeout: { operation: 'injections', timeoutMs: 10_000, at: 2000, consecutiveCount: 4 },
    downstreamSymptom: 'desktop web: failed to load plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=1',
    problemPlugins: [
      { id: 'openmotion-workspace', module: 'openmotion-adapter', kind: 'failed', diagnostic: 'cannot get property\n"root" without inject' },
      { id: 'orca-agent-hooks', module: '@deepseek-ai/dsh-hooks-claude-code', kind: 'not-loaded', diagnostic: 'ModuleNotFoundError: Cannot find package' },
    ],
  }, 'secret-stderr-line')
  expect(error.stderr).toBe('secret-stderr-line')
  expect(hostUnresponsiveSection(error.evidence)).toEqual([
    '--- Host unresponsiveness ---',
    'host pid: 4242',
    'heartbeat silence: 83 s',
    'timed-out control IPC: injections (10s); consecutive timeouts: 4',
    'downstream symptom: desktop web: failed to load plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=1',
    'failed plugins (1):',
    '  openmotion-workspace (openmotion-adapter): cannot get property "root" without inject',
    'not-loaded plugins (1):',
    '  orca-agent-hooks (@deepseek-ai/dsh-hooks-claude-code): ModuleNotFoundError: Cannot find package',
  ])
})

it('tracks failed and not-loaded plugins with recovery, clearing, summary reconciliation, cap, and reset', () => {
  const tracker = new HostPluginProblemTracker()
  tracker.observe({ source: 'other', event: 'plugin.failed', fields: { pluginId: 'ignored' } })
  tracker.observe({ source: 'host.plugins', event: 'plugin.pending', fields: { pluginId: 'waiting' } })
  tracker.observe({ source: 'host.plugins', event: 'plugin.not-loaded', message: 'Cannot find package', fields: { pluginId: 'orca-agent-hooks', module: '@deepseek-ai/dsh-hooks-claude-code' } })
  tracker.observe({ source: 'host.plugins', event: 'plugin.failed', message: 'apply threw', fields: { pluginId: 'openmotion-workspace', module: 'openmotion' } })
  expect(tracker.snapshot()).toEqual([
    { id: 'openmotion-workspace', kind: 'failed', module: 'openmotion', diagnostic: 'apply threw' },
    { id: 'orca-agent-hooks', kind: 'not-loaded', module: '@deepseek-ai/dsh-hooks-claude-code', diagnostic: 'Cannot find package' },
  ])

  tracker.observe({ source: 'host.plugins', event: 'plugin.recovered', fields: { pluginId: 'openmotion-workspace' } })
  expect(tracker.snapshot().map(item => item.id)).toEqual(['orca-agent-hooks'])

  tracker.observe({ source: 'host.plugins', event: 'plugin.failed', fields: { pluginId: 'flaky' } })
  tracker.observe({ source: 'host.plugins', event: 'plugin.cleared', fields: { pluginId: 'orca-agent-hooks' } })
  expect(tracker.snapshot().map(item => item.id)).toEqual(['flaky'])

  tracker.observe({ source: 'host.plugins', event: 'plugin.not-loaded', fields: { pluginId: 'missing' } })
  tracker.observe({ source: 'host.plugins', event: 'plugins.summary', fields: { failed: 0, notLoaded: 1 } })
  expect(tracker.snapshot().map(item => item.id)).toEqual(['missing'])
  tracker.observe({ source: 'host.plugins', event: 'plugins.summary', fields: { failed: 0, notLoaded: 0 } })
  expect(tracker.snapshot()).toEqual([])

  for (let index = 0; index < 60; index++) {
    tracker.observe({ source: 'host.plugins', event: 'plugin.failed', fields: { pluginId: `plugin-${String(index)}` } })
  }
  expect(tracker.snapshot()).toHaveLength(50)
  tracker.reset()
  expect(tracker.snapshot()).toEqual([])
})

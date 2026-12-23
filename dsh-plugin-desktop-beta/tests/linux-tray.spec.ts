import { expect, it, vi } from 'vitest'
import { hasLinuxTrayHost, hasLinuxTrayItem, type LinuxBusExec } from '../src/linux-tray.ts'

it('reports StatusNotifier host registration and fails closed on errors or bad JSON', async () => {
  const registered: LinuxBusExec = async (_file, args) => {
    expect(args).toContain('IsStatusNotifierHostRegistered')
    return { stdout: JSON.stringify({ type: 'b', data: true }) }
  }
  expect(await hasLinuxTrayHost(registered)).toBe(true)

  const missingHost: LinuxBusExec = async () => ({ stdout: JSON.stringify({ type: 'b', data: false }) })
  expect(await hasLinuxTrayHost(missingHost)).toBe(false)

  const brokenJson: LinuxBusExec = async () => ({ stdout: 'not-json' })
  expect(await hasLinuxTrayHost(brokenJson)).toBe(false)

  const enoent: LinuxBusExec = async () => { throw new Error('spawn busctl ENOENT') }
  expect(await hasLinuxTrayHost(enoent)).toBe(false)
})

it('matches GNOME @ and KDE / StatusNotifier item names against the process PID', async () => {
  const exec = vi.fn<LinuxBusExec>(async (_file, args) => {
    if (args.includes('IsStatusNotifierHostRegistered')) return { stdout: JSON.stringify({ data: true }) }
    if (args.includes('RegisteredStatusNotifierItems')) {
      return { stdout: JSON.stringify({ data: [':1.42/StatusNotifierItem', ':1.99@/org/ayatana/NotificationItem/dsh'] }) }
    }
    if (args.includes('GetConnectionUnixProcessID')) {
      const service = args.at(-1)
      return { stdout: JSON.stringify({ data: [service === ':1.99' ? 7777 : 1234] }) }
    }
    return { stdout: '{}' }
  })

  expect(await hasLinuxTrayItem(7777, exec)).toBe(true)
  expect(await hasLinuxTrayItem(1234, exec)).toBe(true)
  expect(await hasLinuxTrayItem(9999, exec)).toBe(false)

  const noHost = vi.fn<LinuxBusExec>(async (_file, args) => {
    if (args.includes('IsStatusNotifierHostRegistered')) return { stdout: JSON.stringify({ data: false }) }
    return { stdout: JSON.stringify({ data: [':1.99/StatusNotifierItem'] }) }
  })
  expect(await hasLinuxTrayItem(7777, noHost)).toBe(false)
})

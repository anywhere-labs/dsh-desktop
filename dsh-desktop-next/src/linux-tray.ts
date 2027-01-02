/** StatusNotifier queries for the session tray host and this process’s registered indicator. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'

const watcher = 'org.kde.StatusNotifierWatcher'

/** Minimal async `busctl` runner injected by unit tests. */
export type LinuxBusExec = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number },
) => Promise<{ stdout: string }>

const defaultExec: LinuxBusExec = (file, args, options) => promisify(execFile)(file, [...args], options)

async function busValue(exec: LinuxBusExec, ...args: string[]): Promise<unknown> {
  const { stdout } = await exec('busctl', ['--user', '--json=short', ...args], { env: scrubbedParentEnv(), timeout: 1500 })
  const reply: unknown = JSON.parse(stdout)
  return typeof reply === 'object' && reply !== null && 'data' in reply ? reply.data : undefined
}

async function trayValue(exec: LinuxBusExec, ...args: string[]): Promise<unknown> {
  try { return await busValue(exec, ...args) } catch {
    // The watcher, busctl, or an individual indicator can disappear before the query completes.
    return undefined
  }
}

/** @returns Whether the session bus has a StatusNotifier watcher with a registered host. */
export async function hasLinuxTrayHost(exec: LinuxBusExec = defaultExec): Promise<boolean> {
  return await trayValue(exec, 'get-property', watcher, '/StatusNotifierWatcher', watcher, 'IsStatusNotifierHostRegistered') === true
}

/**
 * Check the current session's tray host and this Electron process's own registered indicator before hiding the workspace.
 * @returns False when the host, item, or bus query is unavailable.
 */
export async function hasLinuxTrayItem(pid: number = process.pid, exec: LinuxBusExec = defaultExec): Promise<boolean> {
  const property = (name: string) => trayValue(exec, 'get-property', watcher, '/StatusNotifierWatcher', watcher, name)
  const [host, items] = await Promise.all([property('IsStatusNotifierHostRegistered'), property('RegisteredStatusNotifierItems')])
  if (host !== true || !Array.isArray(items)) return false
  for (const item of items) {
    if (typeof item !== 'string') continue
    // GNOME AppIndicator separates a unique bus name from its object path with @.
    const [service] = item.split(/[@/]/u)
    if (!service) continue
    const ownerPid = await trayValue(exec, 'call', 'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetConnectionUnixProcessID', 's', service)
    if (Array.isArray(ownerPid) && ownerPid[0] === pid) return true
  }
  return false
}

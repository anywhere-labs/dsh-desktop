/** Private request/reply bridge. Host plugins cannot synthesize a renderer user gesture. */
import { HostIpcRequester, type HostIpcConnection } from './host/ipc-requester.ts'
import { desktopPermission, type DesktopPermissionAction, type DesktopPermissionSnapshot, type DesktopPermissions } from './permissions.ts'

export class HostPermissions implements DesktopPermissions {
  private readonly requester: HostIpcRequester

  constructor(connection: HostIpcConnection) {
    this.requester = new HostIpcRequester(connection, {
      replyType: 'permission-result',
      unavailableMessage: 'Desktop permissions are unavailable',
      disconnectedMessage: 'Desktop permissions disconnected',
      timeoutMessage: 'Desktop permission request timed out',
    })
  }

  query: DesktopPermissions['query'] = permission => this.call('query', permission)
  request: DesktopPermissions['request'] = permission => this.call('request', permission)
  openSettings: DesktopPermissions['openSettings'] = async permission => { await this.call('open-settings', permission) }

  private async call(action: DesktopPermissionAction, value: unknown): Promise<DesktopPermissionSnapshot> {
    const permission = desktopPermission(value)
    const result = await this.requester.request({ type: 'permission', action, permission }, 5_000)
    if (typeof result.error === 'string') throw new Error(result.error)
    const snapshot = result.snapshot as Partial<DesktopPermissionSnapshot> | null | undefined
    if (!snapshot || snapshot.permission !== permission || !['not-determined', 'granted', 'denied', 'restricted', 'unknown'].includes(snapshot.status ?? '')
      || typeof snapshot.canRequest !== 'boolean' || typeof snapshot.canOpenSettings !== 'boolean') {
      throw new Error('Invalid Desktop permission response')
    }
    return snapshot as DesktopPermissionSnapshot
  }

  dispose = (): void => {
    this.requester.dispose()
  }
}

/** Main-process ownership and fixed isolation policy for Sidebar webview guests. */
import { randomUUID } from 'node:crypto'
import { app, session, type BrowserWindow, type Session, type WebContents } from 'electron'
import type { DesktopBrowserLeaseId, DesktopBrowserOpenRequest, DesktopBrowserReservation } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import { IPC } from './ipc.ts'

interface GuestLease {
  readonly owner: WebContents
  readonly partition: string
  attached: boolean
  guest?: WebContents
  releaseInput?: () => void
}

/** One workspace's process-lifetime partition and the number of leases holding it. */
interface WorkspacePartition {
  readonly partition: string
  active: number
}

/** Distinct workspace identities remembered at once; beyond this, the oldest idle partitions are recycled. */
const WORKSPACE_PARTITION_LIMIT = 16

/** Reserved leases remembered at once; a hostile renderer cannot reserve unbounded sessions through acquire. */
const LEASE_LIMIT = 256

/** Owns workspace storage partitions independently from individual tab guests. */
export class DesktopBrowserGuests {
  private readonly partitions = new Map<string, WorkspacePartition>()
  private readonly leases = new Map<DesktopBrowserLeaseId, GuestLease>()

  /** @param hostOrigins - current authenticated DSH Host origins, which guests cannot request. */
  constructor(private readonly hostOrigins: () => readonly string[]) {}

  /**
   * Reserve one guest in a workspace's process-lifetime partition.
   * @param owner - authenticated primary application WebContents.
   * @param workspace - workspace identity received over IPC.
   * @returns opaque lease and the partition approved for it.
   */
  acquire(owner: WebContents, workspace: unknown): DesktopBrowserReservation {
    if (typeof workspace !== 'string' || workspace.length === 0 || workspace.length > 4096) {
      throw new Error('desktop browser: a workspace storage identity is required')
    }
    let known = this.partitions.get(workspace)
    if (known !== undefined) {
      // Map insertion order is the recency order: refresh the workspace so the
      // partitions the user still revisits survive capacity pressure longest.
      this.partitions.delete(workspace)
    } else {
      // The map must stay bounded: a renderer can send arbitrary distinct identities, and every
      // remembered partition pins an Electron Session with its Chromium storage backend (#1773).
      // Recycle the oldest partitions that no lease holds anymore before remembering a new one.
      while (this.partitions.size >= WORKSPACE_PARTITION_LIMIT) {
        const idle = [...this.partitions.entries()].find(([, known]) => known.active === 0)
        if (idle === undefined) break
        this.forgetPartition(idle[0], idle[1])
      }
      known = { partition: `dsh-sidebar-browser-${randomUUID()}`, active: 0 }
      this.configureSession(session.fromPartition(known.partition))
    }
    this.partitions.set(workspace, known)
    known.active += 1
    const lease = randomUUID() as DesktopBrowserLeaseId
    this.leases.set(lease, { owner, partition: known.partition, attached: false })
    // Reservation requests are renderer-controlled, so the lease record itself must stay
    // bounded too: retire the oldest reserved-but-never-attached leases beyond the limit.
    while (this.leases.size > LEASE_LIMIT) {
      const retired = [...this.leases.entries()].find(([, lease]) => !lease.attached)
      if (retired === undefined) break
      retired[1].releaseInput?.()
      this.retireLease(retired[0], retired[1])
    }
    return { lease, partition: known.partition }
  }

  /** Drop one lease, refresh its workspace's recency, and let its partition go idle. */
  private retireLease(key: DesktopBrowserLeaseId, lease: GuestLease): void {
    // The explicit release path closes the guest, whose destroyed listener also retires
    // the same lease. Ignore the second call so an active partition never goes idle twice.
    if (this.leases.get(key) !== lease) return
    this.leases.delete(key)
    for (const [workspace, known] of this.partitions) {
      if (known.partition !== lease.partition) continue
      known.active -= 1
      this.partitions.delete(workspace)
      this.partitions.set(workspace, known)
      break
    }
  }

  /** Recycle a workspace partition: close its connections and clear the memory-only session storage. */
  private forgetPartition(workspace: string, known: WorkspacePartition): void {
    this.partitions.delete(workspace)
    try {
      const browserSession = session.fromPartition(known.partition)
      void browserSession.closeAllConnections().catch(() => { /* the session dies either way */ })
      void browserSession.clearStorageData().catch(() => { /* the session dies either way */ })
    } catch { /* the session dies either way */ }
  }

  /**
   * Release only a lease issued to this application window; workspace storage survives.
   * @param owner - authenticated IPC sender.
   * @param id - lease received over IPC.
   */
  async release(owner: WebContents, id: unknown): Promise<void> {
    if (typeof id !== 'string') throw new Error('desktop browser: invalid guest lease')
    const key = id as DesktopBrowserLeaseId
    const lease = this.leases.get(key)
    if (lease === undefined) return
    if (lease.owner !== owner) throw new Error('desktop browser: guest belongs to another window')
    this.retireLease(key, lease)
    const guest = lease.guest
    if (guest !== undefined && !guest.isDestroyed()) {
      const destroyed = new Promise<void>((resolve) => { guest.once('destroyed', resolve) })
      guest.close({ waitForBeforeUnload: false })
      await destroyed
    }
  }

  /**
   * Install attachment checks before the application document can create a webview.
   * @param window - primary application window.
   * @param attachInput - attaches native keys to an approved guest and returns its disposer.
   */
  bind(window: BrowserWindow, attachInput: (guest: WebContents, name: DesktopBrowserLeaseId) => () => void): void {
    const owner = window.webContents
    owner.on('will-attach-webview', (event, preferences, params) => {
      const id = typeof params.src === 'string' && params.src.startsWith('about:blank#')
        ? params.src.slice('about:blank#'.length) : ''
      const lease = this.leases.get(id as DesktopBrowserLeaseId)
      if (lease === undefined || lease.owner !== owner || lease.attached || params.partition !== lease.partition) {
        event.preventDefault()
        return
      }
      lease.attached = true
      // Keep Electron's allowpopups dispatch flag; the guest handler still denies native windows.
      for (const key of Object.keys(preferences)) {
        if (key !== 'disablePopups') Reflect.deleteProperty(preferences, key)
      }
      Object.assign(preferences, {
        partition: lease.partition,
        nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
        webviewTag: false, plugins: false, navigateOnDragDrop: false, disableDialogs: true,
        devTools: !app.isPackaged,
      })
      params.httpreferrer = ''
    })
    owner.on('did-attach-webview', (_event, guest) => {
      let attachedLease: DesktopBrowserLeaseId | undefined
      // The first document is an inert about:blank carrying the approved lease.
      // Bind on the main-process event before the renderer can navigate the ready guest.
      guest.once('dom-ready', () => {
        const url = guest.getURL()
        const id = (url.startsWith('about:blank#') ? url.slice('about:blank#'.length) : '') as DesktopBrowserLeaseId
        const lease = this.leases.get(id)
        if (lease === undefined || lease.owner !== owner || lease.guest !== undefined) {
          guest.close({ waitForBeforeUnload: false })
          return
        }
        lease.guest = guest
        attachedLease = id
        lease.releaseInput = attachInput(guest, id)
        guest.once('destroyed', () => { this.retireLease(id, lease) })
      })
      guest.setWindowOpenHandler(({ url, postBody }) => {
        const lease = attachedLease === undefined ? undefined : this.leases.get(attachedLease)
        if (attachedLease !== undefined && lease?.guest === guest && lease.owner === owner && !owner.isDestroyed()
          && postBody === undefined && this.allowedNavigation(url)) {
          const request: DesktopBrowserOpenRequest = { lease: attachedLease, url: new URL(url).href }
          owner.send(IPC.browserOpenRequested, request)
        }
        return { action: 'deny' }
      })
      guest.on('will-frame-navigate', (event) => {
        if (event.isMainFrame && !this.allowedNavigation(event.url)) event.preventDefault()
      })
      guest.on('will-redirect', (event, url, _inPlace, mainFrame) => {
        if (mainFrame && !this.allowedNavigation(url)) event.preventDefault()
      })
      guest.on('will-attach-webview', (event) => { event.preventDefault() })
      guest.on('login', (event, _details, _authInfo, callback) => { event.preventDefault(); callback() })
    })
    const releaseAll = (): void => {
      for (const [id, lease] of this.leases) {
        if (lease.owner === owner) void this.release(owner, id).catch((error: unknown) => { console.error(error) })
      }
    }
    owner.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) releaseAll()
    })
    owner.on('render-process-gone', releaseAll)
    owner.once('destroyed', releaseAll)
  }

  private configureSession(browserSession: Session): void {
    browserSession.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false) })
    browserSession.setPermissionCheckHandler(() => false)
    browserSession.setDevicePermissionHandler(() => false)
    browserSession.setDisplayMediaRequestHandler((_request, callback) => { callback({}) })
    browserSession.on('will-download', (event) => { event.preventDefault() })
    browserSession.webRequest.onBeforeRequest((details, callback) => {
      const url = new URL(details.url)
      const network = ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)
      callback({ cancel: network
        ? url.username !== '' || url.password !== '' || this.isApplicationHost(url)
        : !['about:', 'data:', 'blob:'].includes(url.protocol) })
    })
  }

  private allowedNavigation(value: string): boolean {
    if (!URL.canParse(value)) return false
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && url.username === '' && url.password === ''
      && !this.isApplicationHost(url)
  }

  private isApplicationHost(url: URL): boolean {
    // Next may expose the same Host generation on several origins (loopback plus LAN HTTPS),
    // so every currently published Host origin is withheld from guests, not just one.
    return this.hostOrigins().some((value) => {
      if (!URL.canParse(value)) return false
      const host = new URL(value)
      return url.port === host.port
        && (url.hostname === host.hostname || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    })
  }
}

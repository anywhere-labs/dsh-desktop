/** Shared request/reply helper over the Host child's private Node IPC channel to the Electron main process. */

export type HostIpcConnection = Pick<NodeJS.Process, 'on' | 'off' | 'send' | 'connected'>

export interface HostIpcRequesterOptions {
  readonly replyType: string
  readonly unavailableMessage: string
  readonly disconnectedMessage: string
  readonly timeoutMessage: string
}

/** Tracks in-flight Host → Main IPC requests with monotonic IDs, per-call timeouts, and disconnect cleanup. */
export class HostIpcRequester {
  private nextId = 1
  private disposed = false
  private readonly pending = new Map<number, { resolve(message: Record<string, unknown>): void; reject(error: Error): void }>()

  constructor(
    private readonly connection: HostIpcConnection,
    private readonly options: HostIpcRequesterOptions,
  ) {
    connection.on('message', this.receive)
    connection.on('disconnect', this.dispose)
  }

  request(payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (this.disposed || !this.connection.connected || !this.connection.send) {
      return Promise.reject(new Error(this.options.unavailableMessage))
    }
    const requestId = this.nextId++
    let timer: ReturnType<typeof setTimeout> | undefined
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject })
      timer = setTimeout(() => { reject(new Error(this.options.timeoutMessage)) }, timeoutMs)
      timer.unref()
      this.connection.send!({ ...payload, requestId }, error => { if (error) reject(error) })
    }).finally(() => {
      clearTimeout(timer)
      this.pending.delete(requestId)
    })
  }

  private receive = (message: unknown): void => {
    if (!message || typeof message !== 'object' || !('type' in message) || message.type !== this.options.replyType) return
    const record = message as Record<string, unknown>
    if (typeof record.requestId !== 'number') return
    const entry = this.pending.get(record.requestId)
    if (entry) entry.resolve(record)
  }

  dispose = (): void => {
    this.disposed = true
    this.connection.off('message', this.receive)
    this.connection.off('disconnect', this.dispose)
    for (const entry of this.pending.values()) entry.reject(new Error(this.options.disconnectedMessage))
    this.pending.clear()
  }
}

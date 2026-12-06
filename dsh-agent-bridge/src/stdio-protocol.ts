/**
 * Protocol selection and first-frame detection for the stdio launcher.
 *
 * Both ACP (JSON-RPC 2.0) and AAP v0.1 (6-frame NDJSON) are client-speaks-first
 * newline-delimited JSON protocols with disjoint client frame shapes:
 * - AAP client frames carry `t: "req" | "sub" | "cancel"` (no `jsonrpc` field).
 * - ACP client frames carry `jsonrpc: "2.0"`.
 *
 * In `auto` mode the launcher peeks at the first non-empty line, selects the
 * matching protocol, and replays all buffered bytes losslessly into a
 * PassThrough stream piped from the original input.
 */

import { PassThrough, type Readable } from 'node:stream'

export type ProtocolMode = 'auto' | 'acp' | 'aap'
export type DetectedProtocol = 'acp' | 'aap'

const AAP_CLIENT_FRAME_TYPES: ReadonlySet<string> = new Set(['req', 'sub', 'cancel'])

/**
 * Identify whether the first non-empty NDJSON line belongs to AAP v0.1 or ACP.
 * Unparseable or unrecognized lines fall back to ACP so JSON-RPC error replies
 * stay consistent with existing ACP clients.
 */
export function detectStdioProtocol(firstLine: string): DetectedProtocol {
  let parsed: unknown
  try {
    parsed = JSON.parse(firstLine)
  } catch {
    return 'acp'
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return 'acp'
  const frame = parsed as Record<string, unknown>
  if (frame.jsonrpc === '2.0') return 'acp'
  if (typeof frame.t === 'string' && AAP_CLIENT_FRAME_TYPES.has(frame.t)) return 'aap'
  return 'acp'
}

export interface PeekedStdioInput {
  readonly protocol: DetectedProtocol
  readonly stream: Readable
  /** Detach the live pipe from the original input and destroy the replay stream. */
  stop(): void
}

/**
 * Read from `input` until the first non-empty line arrives (or EOF / abort),
 * detect whether it is AAP or ACP, and return a lossless replay stream starting
 * at that line followed by all remaining bytes from `input`.
 *
 * Returns `undefined` when `input` reaches EOF with no non-empty line or when
 * `signal` aborts before a line arrives.
 */
export function peekStdioProtocol(
  input: NodeJS.ReadableStream,
  signal?: AbortSignal,
): Promise<PeekedStdioInput | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined)

  return new Promise<PeekedStdioInput | undefined>((resolve, reject) => {
    let settled = false
    let pending: Buffer = Buffer.alloc(0)

    const detach = () => {
      input.off('data', onData)
      input.off('end', onEnd)
      input.off('error', onError)
      signal?.removeEventListener('abort', onAbort)
    }

    const finish = (result: PeekedStdioInput | undefined) => {
      if (settled) return
      settled = true
      detach()
      resolve(result)
    }

    const onAbort = () => {
      input.pause()
      finish(undefined)
    }

    const onError = (error: unknown) => {
      if (settled) return
      settled = true
      detach()
      reject(error)
    }

    const onData = (chunk: Buffer | string) => {
      if (settled) return
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      pending = pending.length === 0 ? bytes : Buffer.concat([pending, bytes])

      for (;;) {
        const nl = pending.indexOf(0x0a)
        if (nl === -1) return
        const line = pending.subarray(0, nl).toString('utf8').replace(/\r$/u, '')
        if (line.trim().length === 0) {
          pending = pending.subarray(nl + 1)
          continue
        }
        const protocol = detectStdioProtocol(line)
        detach()
        input.pause()
        const replay = new PassThrough()
        const onInputError = (error: unknown) => {
          replay.destroy(error instanceof Error ? error : new Error(String(error)))
        }
        replay.write(pending)
        input.on('error', onInputError)
        input.pipe(replay)
        settled = true
        resolve({
          protocol,
          stream: replay,
          stop() {
            input.off('error', onInputError)
            input.unpipe(replay)
            input.pause()
            if (!replay.destroyed) replay.destroy()
          },
        })
        return
      }
    }

    const onEnd = () => {
      if (settled) return
      const line = pending.toString('utf8').replace(/\r$/u, '')
      if (line.trim().length === 0) {
        finish(undefined)
        return
      }
      const protocol = detectStdioProtocol(line)
      const replay = new PassThrough()
      replay.end(Buffer.concat([pending, Buffer.from('\n')]))
      finish({
        protocol,
        stream: replay,
        stop() {
          if (!replay.destroyed) replay.destroy()
        },
      })
    }

    signal?.addEventListener('abort', onAbort, { once: true })
    input.on('data', onData)
    input.on('end', onEnd)
    input.on('error', onError)
  })
}

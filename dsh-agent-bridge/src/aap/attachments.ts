/**
 * Converts AAP v0.1 host-path ContentParts into DSH PromptContentParts (Invariant #8).
 * AAP frames carry only host filesystem paths and lightweight metadata — never Base64.
 * Bytes are read locally on the DSH host right before submitting to DSH's attachment
 * or fileUpload services.
 */

import { AapError, type CommandInvocation, type ContentPart } from '@anywhere-labs/aap'
import type { ModelSelection, PromptContentPart } from '@deepseek-ai/dsh-api-session-controller'
import { readFile, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute } from 'node:path'
import { hostMessage, type DshHost } from '../host/dsh-host.js'
import { imageMediaType } from '../host/types.js'

const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024

const EXT_MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
}

export function inferMediaType(path: string, declared?: string): string | undefined {
  if (declared && declared.trim()) return declared.trim()
  const ext = extname(path).toLowerCase()
  return EXT_MEDIA_TYPES[ext]
}

export interface ConvertPartsOptions {
  host: DshHost
  sessionId: string
  model?: ModelSelection | undefined
  signal: AbortSignal
}

/**
 * Convert AAP ContentParts (+ optional turn-execution command) into DSH PromptContentParts.
 * Text, file_ref and snippet blocks coalesce into text blocks; local attachment paths are
 * read on-host and mapped either to DSH image parts (when PNG/JPEG/WebP/GIF) or uploaded
 * via `ctx.fileUploads` to obtain durable file receipts.
 */
export async function convertPartsToDsh(
  parts: readonly ContentPart[],
  command: CommandInvocation | undefined,
  options: ConvertPartsOptions,
): Promise<PromptContentPart[]> {
  const out: PromptContentPart[] = []
  const textChunks: string[] = []
  let checkedVision = false

  const flushText = () => {
    const joined = textChunks.join('\n')
    textChunks.length = 0
    if (joined.trim()) out.push({ type: 'text', text: joined })
  }

  if (command) {
    textChunks.push(command.args?.trim() ? `/${command.name} ${command.args.trim()}` : `/${command.name}`)
  }

  for (const part of parts) {
    switch (part.type) {
      case 'text':
        if (part.text) textChunks.push(part.text)
        break

      case 'file_ref': {
        const range = part.start_line
          ? part.end_line && part.end_line !== part.start_line
            ? `:${part.start_line}-${part.end_line}`
            : `:${part.start_line}`
          : ''
        textChunks.push(`[${part.label ?? part.path}${range}](${part.path})`)
        break
      }

      case 'snippet': {
        const lang = part.language ?? ''
        const header = part.source_path ? `<!-- ${part.source_path} -->\n` : ''
        textChunks.push(`${header}\`\`\`${lang}\n${part.text}\n\`\`\``)
        break
      }

      case 'attachment': {
        flushText()
        if (!isAbsolute(part.path)) {
          throw new AapError('invalid_argument', `Attachment path must be an absolute host path: ${part.path}`)
        }
        let info: Awaited<ReturnType<typeof stat>>
        try {
          info = await stat(part.path)
        } catch (error) {
          throw new AapError('invalid_argument', `Attachment path is not readable: ${part.path} (${hostMessage(error)})`)
        }
        if (!info.isFile()) {
          throw new AapError('invalid_argument', `Attachment path is not a regular file: ${part.path}`)
        }
        if (info.size > MAX_ATTACHMENT_BYTES) {
          throw new AapError('payload_too_large', `Attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes: ${part.path}`)
        }

        const mime = inferMediaType(part.path, part.media_type)
        const imgType = imageMediaType(mime)
        const name = part.name?.trim() || basename(part.path)

        if (imgType) {
          const store = options.host.ctx.get('attachments')
          if (!store) {
            throw new AapError('unsupported_capability', 'DSH attachments service is unavailable')
          }
          if (store.imageLimits?.maxImageBytes && info.size > store.imageLimits.maxImageBytes) {
            throw new AapError('payload_too_large', `Image attachment exceeds DSH limit (${store.imageLimits.maxImageBytes} bytes)`)
          }
          if (!checkedVision) {
            checkedVision = true
            const route = options.model ?? options.host.defaultModel()
            const input = route ? await options.host.imageInput(route, options.signal) : undefined
            if (input?.accepted === false) {
              throw new AapError(
                'unsupported_capability',
                `当前模型「${input.name}」不支持图片输入，请先切换到支持图片输入的模型。`,
              )
            }
          }
          const bytes = await readFile(part.path, { signal: options.signal })
          out.push({
            type: 'image',
            mediaType: imgType,
            data: bytes.toString('base64'),
            name,
          })
        } else {
          const uploads = options.host.ctx.get('fileUploads')
          if (!uploads) {
            throw new AapError('unsupported_capability', 'DSH file upload service is unavailable')
          }
          const bytes = await readFile(part.path, { signal: options.signal })
          const agent = await options.host.agent(options.sessionId)
          try {
            const uploaded = await uploads.upload(agent, { data: bytes.toString('base64'), name }, options.signal)
            out.push({ type: 'file', receiptId: uploaded.receiptId })
          } catch (error) {
            if (options.signal.aborted) throw new AapError('cancelled', 'Attachment upload cancelled')
            throw new AapError('invalid_argument', `DSH failed to accept file attachment '${name}': ${hostMessage(error)}`)
          }
        }
        break
      }
    }
  }

  flushText()
  if (out.length === 0) {
    throw new AapError('invalid_argument', 'Message content must not be empty')
  }
  return out
}

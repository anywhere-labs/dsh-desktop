/** Protocol-agnostic DSH host data shapes and small pure helpers. */

import type { PromptContentPart } from '@deepseek-ai/dsh-api-session-controller'

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type Fields = Record<string, unknown>

export function record(value: unknown): Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {}
}

const IMAGE_TYPES = new Map([
  ['image/png', 'image/png'], ['image/jpeg', 'image/jpeg'], ['image/jpg', 'image/jpeg'],
  ['image/webp', 'image/webp'], ['image/gif', 'image/gif'],
] as const)

export type ImageMediaType = Extract<PromptContentPart, { type: 'image' }>['mediaType']

export function imageMediaType(mimeType: string | null | undefined): ImageMediaType | undefined {
  return IMAGE_TYPES.get((mimeType ?? '').toLowerCase() as never)
}

/** DSH user-questions answer payload shared across ACP and AAP. */
export interface QuestionAnswer {
  answers: { id: string, selected: string[], custom?: string }[]
}

/** A DSH slash command or user-invocable skill exposed to protocol layers. */
export interface HostCommand {
  name: string
  description: string
  source: 'command' | 'skill'
  inputHint?: string
}

/** A stored DSH image attachment loaded as base64 bytes and MIME type. */
export interface HostImage {
  data: string
  mediaType: string
}

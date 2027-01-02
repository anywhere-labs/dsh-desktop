/**
 * Backfill `<p>`-wrapped IM slash commands so QQ and Lark post messages still hit `im-session-commands`.
 * Upstream `@deepseek-ai/dsh-im` `parseCommand` inspects only top-level `text` nodes, whereas `im-core`'s
 * `normalize` wraps adapter text in `<p>` elements.
 */
import type { Context } from '@deepseek-ai/cordis'

interface ImElementLike {
  readonly type?: unknown
  readonly attrs?: Readonly<Record<string, unknown>>
  readonly children?: readonly ImElementLike[]
}

export interface ParsedImCommand {
  name: string
  rawInput: string
}

function isLeadingDecoration(node: ImElementLike, selfIds: ReadonlySet<string>): boolean {
  if (node.type === 'at') {
    const id = node.attrs?.id
    return typeof id === 'string' && selfIds.has(id)
  }
  return node.type === 'text' && typeof node.attrs?.content === 'string' && node.attrs.content.trim() === ''
}

function commandName(text: string): string | undefined {
  const match = /^\/([A-Za-z0-9][A-Za-z0-9_.-]*)(?=$|\s)/.exec(text)
  return match?.[1]
}

function elementText(node: ImElementLike): string {
  if (node.type === 'text') return typeof node.attrs?.content === 'string' ? node.attrs.content : ''
  if (node.type === 'br') return '\n'
  if (node.type === 'at') {
    const name = typeof node.attrs?.name === 'string' && node.attrs.name ? node.attrs.name
      : typeof node.attrs?.id === 'string' ? node.attrs.id : ''
    return name ? `@${name}` : ''
  }
  const children = Array.isArray(node.children) ? node.children : []
  return children.map(elementText).join('')
}

function nodesText(nodes: readonly ImElementLike[]): string {
  const parts: string[] = []
  for (const node of nodes) {
    const text = elementText(node)
    if (node.type === 'p' && parts.length > 0) parts.push('\n')
    parts.push(text)
  }
  return parts.join('')
}

function botSelfIds(bot: unknown): Set<string> {
  const ids = new Set<string>()
  if (!bot || typeof bot !== 'object') return ids
  const candidate = bot as { selfId?: unknown; unionOpenid?: unknown }
  if (typeof candidate.selfId === 'string' && candidate.selfId) ids.add(candidate.selfId)
  if (typeof candidate.unionOpenid === 'string' && candidate.unionOpenid) ids.add(candidate.unionOpenid)
  return ids
}

/**
 * Parse a leading `/command` even when the adapter wrapped inline elements inside `<p>` blocks
 * (as `im-core`'s `normalize` does for QQ and Lark `post` messages), matching upstream `parseCommand` rules.
 */
export function parseImCommand(content: unknown, selfIds: ReadonlySet<string>): ParsedImCommand | undefined {
  if (!content || typeof content !== 'object') return undefined
  const children = (content as ImElementLike).children
  if (!Array.isArray(children) || children.length === 0) return undefined

  let blockIndex = 0
  while (blockIndex < children.length) {
    const child = children[blockIndex]!
    if (isLeadingDecoration(child, selfIds)) { blockIndex++; continue }
    if (child.type === 'p' && Array.isArray(child.children) && child.children.every((item: ImElementLike) => isLeadingDecoration(item, selfIds))) {
      blockIndex++
      continue
    }
    break
  }
  const headBlock = children[blockIndex]
  if (!headBlock) return undefined

  let headText: string
  let trailingInline = ''
  if (headBlock.type === 'text' && typeof headBlock.attrs?.content === 'string') {
    headText = headBlock.attrs.content.replace(/^\s+/, '')
  } else if (headBlock.type === 'p' && Array.isArray(headBlock.children)) {
    const inlineIndex = headBlock.children.findIndex((item: ImElementLike) => !isLeadingDecoration(item, selfIds))
    const head = inlineIndex >= 0 ? headBlock.children[inlineIndex] : undefined
    if (!head || head.type !== 'text' || typeof head.attrs?.content !== 'string') return undefined
    headText = head.attrs.content.replace(/^\s+/, '')
    trailingInline = nodesText(headBlock.children.slice(inlineIndex + 1))
  } else {
    return undefined
  }

  const name = commandName(headText)
  if (name === undefined) return undefined
  const restBlocks = children.slice(blockIndex + 1)
  const trailingBlocks = restBlocks.length > 0
    ? (headBlock.type === 'p' ? '\n' : '') + nodesText(restBlocks)
    : ''
  return { name, rawInput: headText.slice(name.length + 1) + trailingInline + trailingBlocks }
}

/**
 * Backfill `event.message.command` before the `im/message` waterfall runs when upstream `parseCommand`
 * missed a `<p>`-wrapped slash command (e.g. QQ `/clear`, `/new`, `/help`), leaving already-parsed commands intact.
 */
export function installImCommandFallback(ctx: Context): void {
  ctx.inject(['im'], inner => {
    if (typeof inner.on !== 'function') return
    inner.on('internal/dispatch', (type, name, args) => {
      if (type !== 'waterfall' || name !== 'im/message' || !Array.isArray(args)) return
      const event = args[0] as { message?: { command?: unknown; content?: unknown }; bot?: unknown } | undefined
      if (!event || typeof event !== 'object' || !event.message || typeof event.message !== 'object') return
      if (event.message.command !== undefined) return
      const command = parseImCommand(event.message.content, botSelfIds(event.bot))
      if (command !== undefined) {
        args[0] = { ...event, message: { ...event.message, command } }
      }
    }, { global: true })
  })
}

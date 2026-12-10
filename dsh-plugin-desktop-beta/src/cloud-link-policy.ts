/**
 * Browser-safe link, HTML, and CSP policy shared by the Electron main-process cloud
 * client (`cloud-experiments.ts`) and the renderer growth modal (`tokens-anywhere-growth.tsx`).
 */

export const ALLOWED_CLOUD_LINK_HOSTS = [
  'agents-anywhere.com',
  'tokens-anywhere.com',
  'tokens-anywhere.cn',
  'dshdesktop.cn',
] as const

export const MAX_MODAL_HTML_BYTES = 24 * 1024

const FORBIDDEN_MODAL_HTML_SNIPPETS = [
  '<script',
  '<iframe',
  '<object',
  '<embed',
  '<form',
  '<input',
  '<svg',
  '<meta',
  '<link',
  '<base',
  'javascript:',
  'data:text/html',
  '@import',
  'expression(',
  'image-set(',
  '-webkit-image-set(',
  'onerror=',
  'onload=',
  'onclick=',
]

const FORBIDDEN_MODAL_HTML_PATTERN = /<\s*(?:script|iframe|object|embed|form|input|button|textarea|select|svg|math|meta|link|base|a(?:\s|>|\/))|\bon[a-z]+\s*=|\\[0-9a-f]/iu

/** Verify that a cloud button/footer URL targets an official Anywhere/DSH HTTPS host (or loopback in dev). */
export function isAllowedCloudLinkUrl(raw: string, allowLoopback = false): boolean {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 1024) return false
  try {
    const parsed = new URL(trimmed)
    if (parsed.username !== '' || parsed.password !== '') return false
    const host = parsed.hostname.toLowerCase()
    const isLoopback = host === '127.0.0.1' || host === 'localhost'
    if (parsed.protocol === 'http:') {
      return allowLoopback && isLoopback
    }
    if (parsed.protocol !== 'https:') return false
    if (isLoopback) return allowLoopback
    return ALLOWED_CLOUD_LINK_HOSTS.some(suffix => host === suffix || host.endsWith(`.${suffix}`))
  } catch {
    return false
  }
}

/** Check whether a cloud modal HTML fragment passes client-side defense-in-depth filtering. */
export function isSafeCloudModalHtml(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  if (new TextEncoder().encode(raw).byteLength > MAX_MODAL_HTML_BYTES) return false
  const lower = raw.toLowerCase()
  if (FORBIDDEN_MODAL_HTML_SNIPPETS.some(pattern => lower.includes(pattern))) return false
  return !FORBIDDEN_MODAL_HTML_PATTERN.test(raw)
}

/** Build the strict CSP `img-src` directive restricting remote images to official hosts + inline data URLs. */
export function buildCloudModalImgSrcCsp(): string {
  const hostDirectives = ALLOWED_CLOUD_LINK_HOSTS.flatMap(host => [`https://${host}`, `https://*.${host}`])
  return [...hostDirectives, 'data:'].join(' ')
}

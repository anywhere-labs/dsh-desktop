/**
 * Mount the official product icon sprite on a page the official frontend does not render. From dsh 0.2.3-alpha.3 the
 * Client primitives draw each icon as a `<use>` of a `dsw-icon-<glyph>-<weight>` symbol in one document sprite that
 * ui-theme mounts. The Desktop native pages (setup, recovery, startup notices) run no ui-theme, so they mount the
 * sprite of the default artwork here, the way ui-theme does. The primitives these pages render, with their stylesheets,
 * come with the native bundle (`NATIVE_PRIMITIVES` in scripts/upstream-family.ts).
 */
import { ICON_SYMBOLS } from '@deepseek-ai/dsh-client-ui-primitives'

const SVG_NS = 'http://www.w3.org/2000/svg'
/** Root attributes that size or label one rendering, not the reusable artwork, as ui-theme drops them. */
const DROPPED_ATTRIBUTES = new Set(['width', 'height', 'xmlns', 'class', 'aria-hidden'])

/**
 * Add the sprite of every official icon to a document once.
 * @param document - the page document, whose body exists.
 */
export function installPrimitivesIconSprite(document: Document): void {
  if (document.querySelector('svg[data-dsh-icon-sprite]') !== null) return
  const sprite = document.createElementNS(SVG_NS, 'svg')
  sprite.setAttribute('aria-hidden', 'true')
  sprite.setAttribute('data-dsh-icon-sprite', '')
  sprite.style.cssText = 'position: absolute; width: 0; height: 0; overflow: hidden'
  const parser = new DOMParser()
  for (const [id, markup] of Object.entries(ICON_SYMBOLS)) {
    const root = parser.parseFromString(markup, 'image/svg+xml').documentElement
    const symbol = document.createElementNS(SVG_NS, 'symbol')
    for (const { name, value } of root.attributes) if (!DROPPED_ATTRIBUTES.has(name)) symbol.setAttribute(name, value)
    symbol.id = id
    symbol.append(...[...root.childNodes].map(node => document.importNode(node, true)))
    sprite.append(symbol)
  }
  document.body.prepend(sprite)
}

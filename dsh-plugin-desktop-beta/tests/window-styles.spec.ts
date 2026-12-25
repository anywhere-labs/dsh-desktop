import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterEach, expect, it, vi } from 'vitest'
import { installWindowStyles } from '../src/client/styles.ts'

const require = createRequire(import.meta.url)
afterEach(() => { vi.unstubAllGlobals() })

it('keeps window drag and Settings navigation CSS hooks aligned with upstream 0.4.0-alpha.1', () => {
  let text = ''
  vi.stubGlobal('document', {
    createElement: () => ({ dataset: {}, textContent: '', remove: () => {} }),
    head: { append: (node: { textContent: string }) => { text = node.textContent } },
  })
  installWindowStyles()()
  const client = readFileSync(require.resolve('@deepseek-ai/dsh-client-ui-plugin-manager/client'), 'utf8')
  expect(client).toContain('data-plugin-bar')
  expect(text).toContain('data-shell-overlay')
  expect(text).toContain("data-shortcut-modal='settings'")
  expect(text).toContain('-webkit-app-region:no-drag')
})

import { afterEach, expect, it, vi } from 'vitest'
import { LINUX_TITLEBAR_ARGUMENT, syncLinuxTitlebar } from '../src/preload-titlebar.ts'

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const originalArgv = [...process.argv]
afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  process.argv.splice(0, process.argv.length, ...originalArgv)
  vi.unstubAllGlobals()
})

function makeRoot() {
  return { dataset: {} as Record<string, string>, style: { setProperty: vi.fn() } }
}

it('marks a Linux document for the in-app title bar only with its renderer argument', () => {
  const root = makeRoot()
  vi.stubGlobal('document', { documentElement: root })
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' })

  syncLinuxTitlebar()
  expect(root.dataset.linuxTitlebar).toBeUndefined()

  process.argv.push(LINUX_TITLEBAR_ARGUMENT)
  syncLinuxTitlebar()
  expect(root.dataset.linuxTitlebar).toBe('')
  expect(root.style.setProperty).toHaveBeenCalledWith('--dsh-linux-titlebar-height', '40px')
})

it('leaves non-Linux documents unmarked even with the renderer argument', () => {
  const root = makeRoot()
  vi.stubGlobal('document', { documentElement: root })
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  process.argv.push(LINUX_TITLEBAR_ARGUMENT)

  syncLinuxTitlebar()
  expect(root.dataset.linuxTitlebar).toBeUndefined()
  expect(root.style.setProperty).not.toHaveBeenCalled()
})

import { createElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PREFERENCES, type DesktopBridge, type DesktopCommand, type DesktopState } from '../src/desktop-contract.ts'
import { NextSettingsAdapter } from '../src/client/settings-adapter.ts'

const reactState = vi.hoisted(() => ({
  index: 0,
  values: [] as unknown[],
  reset() {
    reactState.index = 0
  },
  clear() {
    reactState.index = 0
    reactState.values = []
  },
}))

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const slot = reactState.index++
      if (!(slot in reactState.values)) {
        reactState.values[slot] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      const setState = (next: T | ((previous: T) => T)) => {
        reactState.values[slot] = typeof next === 'function'
          ? (next as (previous: T) => T)(reactState.values[slot] as T)
          : next
      }
      return [reactState.values[slot] as T, setState] as const
    },
  }
})

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, ...props }: Record<string, unknown>) => createElement('button', props, children as ReactNode),
  Menu: Object.assign(
    ({ anchor }: { anchor: ReactNode }) => createElement('span', null, anchor),
    {
      Trigger: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
      Content: ({ children }: { children?: ReactNode }) => createElement('div', { role: 'menu' }, children),
      Item: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
        createElement('button', { type: 'button', role: 'menuitem', onClick }, children),
    },
  ),
  Switch: ({ checked, disabled, 'aria-label': ariaLabel }: { checked?: boolean; disabled?: boolean; 'aria-label'?: string }) =>
    createElement('button', { type: 'button', role: 'switch', 'aria-checked': Boolean(checked), disabled, 'aria-label': ariaLabel }),
}))

const { NextDataDirectory } = await import('../src/client/settings.tsx')

function createState(home = '/Users/tester/.dsh-beta'): DesktopState {
  return {
    selected: 'desktop',
    profiles: ['desktop'],
    unavailableProfiles: [],
    features: { market: false, remoteControl: false },
    preferences: { ...DEFAULT_PREFERENCES },
    phase: 'ready',
    busy: false,
    failure: '',
    safeMode: false,
    home,
    dataDirectory: { source: 'default', environmentHome: null },
    platform: 'darwin',
    version: '2.0.24-beta.4',
    trayAvailable: true,
    notificationsAvailable: true,
    browserUrl: null,
    lan: null,
    checkpoint: null,
    recovery: {
      bundles: [],
      checkpoints: [],
      profileDirectory: `${home}/profiles/desktop`,
      usingDefaultDirectory: true,
    },
    logs: '',
  }
}

type AnyElement = ReactElement<Record<string, unknown>>

function findElement(node: ReactNode, predicate: (element: AnyElement) => boolean): AnyElement | undefined {
  if (Array.isArray(node)) {
    for (const item of node) {
      const match = findElement(item, predicate)
      if (match) return match
    }
    return undefined
  }
  if (!node || typeof node !== 'object' || !('type' in node)) return undefined
  const element = node as AnyElement
  if (predicate(element)) return element
  return findElement(element.props.children as ReactNode, predicate)
}

function renderStateful(props: Parameters<typeof NextDataDirectory>[0]): { tree: ReactNode; html: string } {
  reactState.reset()
  const tree = NextDataDirectory(props)
  reactState.reset()
  const html = renderToStaticMarkup(createElement(() => tree))
  return { tree, html }
}

afterEach(() => {
  reactState.clear()
})

describe('NextDataDirectory and NextSettingsAdapter.pickDataDirectory', () => {
  it('picks a data directory through the bridge without polluting state', async () => {
    const commands: DesktopCommand[] = []
    const bridge: DesktopBridge = {
      state: async () => createState(),
      browserLinks: async () => ({ localUrl: null, lanUrls: [] }),
      command: async command => {
        commands.push(command)
        return command.type === 'pick-data-directory' ? '/Volumes/External/dsh' : undefined
      },
    }
    const adapter = new NextSettingsAdapter(bridge)
    await expect(adapter.pickDataDirectory()).resolves.toBe('/Volumes/External/dsh')
    expect(commands).toEqual([{ type: 'pick-data-directory' }])
  })

  it('edits the path in place and puts Cancel and Apply on the bottom action row', async () => {
    const run = vi.fn()
    const onApply = vi.fn(async () => false)
    const onBrowse = vi.fn(async () => '/Volumes/External/dsh-home')
    const footerActions = createElement('button', { type: 'button', className: 'dshDesktopSettingsButton dshDesktopSettingsButtonSecondary' }, '打开数据目录')
    const props = { state: createState(), language: 'zh-CN', run, onApply, onBrowse, footerActions }

    const initial = renderStateful(props)
    expect(initial.html).toContain('class="dshDesktopSettingsDataPath"')
    expect(initial.html).not.toContain('data-next-data-directory-editor')
    expect(initial.html).not.toContain('data-next-data-directory-actions')
    expect(initial.html).toContain('打开数据目录')
    const changeButton = findElement(initial.tree, el => el.type === 'button' && el.props.children === '切换')!
    ;(changeButton.props.onClick as () => void)()
    expect(run).not.toHaveBeenCalled()

    const opened = renderStateful(props)
    expect(opened.html).toContain('data-next-data-directory-editor')
    expect(opened.html).toContain('value="/Users/tester/.dsh-beta"')
    expect(opened.html).not.toContain('class="dshDesktopSettingsDataPath"')
    expect(opened.html).not.toContain('新的数据目录')
    expect(opened.html).not.toContain('>切换<')
    expect(opened.html).toContain('data-next-data-directory-actions')
    expect(opened.html).toContain('form="dsh-next-data-directory-form"')
    expect(opened.html).toContain('打开数据目录')

    const browseButton = findElement(opened.tree, el => 'data-next-data-directory-browse' in el.props)!
    ;(browseButton.props.onClick as () => void)()
    await Promise.resolve()

    const browsed = renderStateful(props)
    expect(browsed.html).toContain('value="/Volumes/External/dsh-home"')

    const input = findElement(browsed.tree, el => 'data-next-data-directory-input' in el.props)!
    ;(input.props.onChange as (event: { currentTarget: { value: string } }) => void)({ currentTarget: { value: '  ~/custom-dsh  ' } })

    const edited = renderStateful(props)
    const form = findElement(edited.tree, el => el.type === 'form')!
    await (form.props.onSubmit as (event: { preventDefault(): void }) => Promise<void>)({ preventDefault() {} })
    await Promise.resolve()
    expect(onApply).toHaveBeenCalledWith('~/custom-dsh')

    // Failed apply keeps the inline editor and user draft intact.
    const afterFailure = renderStateful(props)
    expect(afterFailure.html).toContain('data-next-data-directory-editor')
    expect(afterFailure.html).toContain('value="  ~/custom-dsh  "')

    onApply.mockResolvedValueOnce(true)
    const retryForm = findElement(afterFailure.tree, el => el.type === 'form')!
    await (retryForm.props.onSubmit as (event: { preventDefault(): void }) => Promise<void>)({ preventDefault() {} })
    await Promise.resolve()

    const afterSuccess = renderStateful(props)
    expect(afterSuccess.html).not.toContain('data-next-data-directory-editor')
    expect(afterSuccess.html).not.toContain('data-next-data-directory-actions')
    expect(afterSuccess.html).toContain('class="dshDesktopSettingsDataPath"')
    expect(afterSuccess.html).toContain('>切换<')
  })

  it('closes on Escape or Cancel and stays hidden when readOnly', () => {
    const props = { state: createState(), language: 'en-US', onApply: async () => true }

    const closed = renderStateful(props)
    ;(findElement(closed.tree, el => el.type === 'button' && el.props.children === 'Change')!.props.onClick as () => void)()

    const opened = renderStateful(props)
    const input = findElement(opened.tree, el => 'data-next-data-directory-input' in el.props)!
    ;(input.props.onKeyDown as (event: { key: string; preventDefault(): void }) => void)({ key: 'Escape', preventDefault() {} })
    expect(renderStateful(props).html).not.toContain('data-next-data-directory-editor')

    ;(findElement(closed.tree, el => el.type === 'button' && el.props.children === 'Change')!.props.onClick as () => void)()
    const reopened = renderStateful(props)
    const cancel = findElement(reopened.tree, el => el.type === 'button' && el.props.children === 'Cancel')!
    ;(cancel.props.onClick as () => void)()
    expect(renderStateful(props).html).not.toContain('data-next-data-directory-editor')

    const readonlyView = renderStateful({ ...props, readOnly: true })
    expect(readonlyView.html).not.toContain('data-next-data-directory-editor')
    expect(readonlyView.html).not.toContain('<button')
  })

  it('shows restore default only when the data directory is chosen in app and sends the command', () => {
    const run = vi.fn()
    const desktopState = createState()
    desktopState.dataDirectory = { source: 'desktop', environmentHome: null }
    const desktopView = renderStateful({ state: desktopState, language: 'zh-CN', run })
    expect(desktopView.html).toContain('data-next-data-directory-restore')
    const restoreButton = findElement(desktopView.tree, el => 'data-next-data-directory-restore' in el.props)!
    ;(restoreButton.props.onClick as () => void)()
    expect(run).toHaveBeenCalledWith({ type: 'restore-default-data-directory' })

    for (const source of ['default', 'environment'] as const) {
      const other = createState()
      other.dataDirectory = { source, environmentHome: source === 'environment' ? '/tmp/env' : null }
      expect(renderStateful({ state: other, language: 'en-US', run }).html).not.toContain('data-next-data-directory-restore')
    }
    expect(renderStateful({ state: desktopState, language: 'zh-CN', readOnly: true, run }).html).not.toContain('data-next-data-directory-restore')
  })
})

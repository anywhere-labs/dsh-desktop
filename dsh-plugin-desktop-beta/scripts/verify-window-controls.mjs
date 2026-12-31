/** Official Desktop boot in headless Chromium; simulated IPC/platform, no native window or user profile. */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { DesktopHostProcess } from '../lib/host-process.js'
import { desktopKeybindings } from '../lib/keybindings.js'
import { NextProfiles } from '../lib/profiles.js'
import { authenticateWebHost, serveWebDocument } from '../lib/web-document.js'
import { browserFixture, verifySidebarBrowser, verifyWebBrowserFallback } from './verify-sidebar-browser-ui.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
const upstreamVersion = require('@deepseek-ai/dsh/package.json').version
const webRoot = dirname(require.resolve('@deepseek-ai/dsh-web-frontend/dist/index.html'))
const home = mkdtempSync(join(tmpdir(), 'dsh-next-window-controls-'))
const workspace = join(home, 'workspace')
mkdirSync(workspace)
const screenshots = join(root, '.desktop-next', 'verification')
const manager = new NextProfiles(home)
manager.ensure('desktop')
manager.setFeatures('desktop', { market: true, remoteControl: false })
// A running Desktop hands its sampled LAN addresses to the Host as trusted authorities,
// and upstream's adaptive directory-picker row then mounts the in-app browsing panel for
// every browser it serves. Declare one here so the Host resolves `browse` on every
// platform: the picker under test is Next's own Desktop occupant over the injected
// `__DSH_DIRECTORY_PICKER__`, not the official native flow a trust-free Host would mount.
const serviceCommands = []
let serviceHandler = async () => ({ available: false })
const host = new DesktopHostProcess(process.execPath, root, manager.directory('desktop'), undefined,
  { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_NEXT_TRUSTED_HOSTS: JSON.stringify(['192.0.2.10']) },
  undefined, undefined, undefined, join(root, 'lib', 'host.js'),
  undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
  request => serviceHandler(request))
const shortcutPreferences = desktopKeybindings(home, 'macos', () => {})
let browser
let page
let recoveryPage
const diagnostics = []
try {
  const ready = await host.start()
  // The trusted authority above made the Host resolve `browse` (both surface Factories are always
  // registered from dsh 0.2.3+, and the Host advertises the chosen backend through
  // `__DSH_DIRECTORY_PICKER_BACKEND__`); the Desktop document below must still adopt the injected
  // path through Next's own occupant.
  const roster = JSON.stringify(ready.injections)
  assert.ok(roster.includes('@deepseek-ai/dsh-client-ui-directory-picker-browse'), 'the Host registered the browse directory Factory')
  assert.ok(roster.includes('@deepseek-ai/dsh-client-ui-directory-picker-native'), 'the Host registered the native directory Factory')
  const backend = ready.injections.find(entry => entry.kind === 'global' && entry.name === '__DSH_DIRECTORY_PICKER_BACKEND__')
  assert.deepEqual(backend?.value, { kind: 'browse' }, 'the Host advertised the browse directory backend')
  const streamBaseUrl = new URL(ready.url).origin
  const cookie = await authenticateWebHost(ready.url)
  const cookieSeparator = cookie.indexOf('=')
  const documentResponse = await serveWebDocument(new Request('dsh-app://app/'), webRoot)
  assert.equal(documentResponse.status, 200)
  const desktopDocument = await documentResponse.text()
  browser = await chromium.launch({ headless: true,
    ...(process.env.DSH_NEXT_TEST_BROWSER_CHANNEL ? { channel: process.env.DSH_NEXT_TEST_BROWSER_CHANNEL } : {}),
  })
  const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, locale: 'zh-CN', colorScheme: 'dark' })
  const nativeBrowser = await browserFixture(context)
  await context.addInitScript(path => { globalThis.__DSH_DIRECTORY_PICKER__ = { pick: async () => path } }, workspace)
  // Chromium classifies the intercepted document separately from its loopback Host.
  await context.grantPermissions(['local-network-access'], { origin: streamBaseUrl })
  await context.addCookies([{ url: streamBaseUrl, name: cookie.slice(0, cookieSeparator), value: cookie.slice(cookieSeparator + 1) }])
  const controlCommands = []
  const loginToken = 'L'.repeat(43)
  let rejectPreference = false
  const controlState = {
    selected: 'desktop', profiles: ['desktop', 'work', 'broken'], unavailableProfiles: ['broken'], features: { market: true, remoteControl: false },
    preferences: { closeToTray: true, macosMaterial: 'transparent', windowsMaterial: 'off', browserAccess: false,
      networkExposure: 'loopback', port: 0, lanPort: 0, logLevel: 'info', notifications: true,
      turnCompleted: true, turnFailed: true, jobCompleted: false, jobFailed: false, topbarRestart: true },
    phase: 'ready', busy: false, failure: '', safeMode: false, home: '[temporary test home]', platform: 'darwin',
    dataDirectory: { source: 'desktop', environmentHome: '[temporary variable home]' },
    version: '2.0.14-beta.1', updates: { phase: 'idle', installable: true }, trayAvailable: true, notificationsAvailable: true, browserUrl: null, lan: null,
    recovery: { bundles: [{ bundleId: 'fixture-plugin', packageName: 'fixture-plugin', owner: 'profile', status: 'active', action: 'uninstall' }],
      checkpoints: [{ id: 'fixture-checkpoint', created: new Date().toISOString(), fileCount: 3, totalBytes: 128 }],
      profileDirectory: '[temporary profile]', usingDefaultDirectory: true },
    checkpoint: { created: new Date().toISOString() }, logs: 'Headless UI fixture; native actions are recorded only.',
  }
  await context.exposeFunction('__nextTestState', () => structuredClone(controlState))
  const browserLinks = () => ({
    localUrl: controlState.browserUrl ? controlState.browserUrl + '?token=' + loginToken : null,
    lanUrls: controlState.browserUrl && controlState.lan?.state === 'ready'
      ? controlState.lan.addresses.map(address => `https://${address}:${controlState.lan.actualPort}/?token=${loginToken}`) : [],
  })
  await context.exposeFunction('__nextTestBrowserLinks', browserLinks)
  const permissionActions = []
  const permissionStates = { microphone: 'not-determined', screen: 'denied', accessibility: 'unknown' }
  await context.exposeFunction('__nextTestPermission', (action, permission) => {
    permissionActions.push({ action, permission })
    if (action === 'request') permissionStates[permission] = 'granted'
    const status = permissionStates[permission]
    return { permission, status, canRequest: status === 'not-determined' || status === 'unknown', canOpenSettings: true }
  })
  await context.exposeFunction('__nextTestCommand', command => {
    if (command.type === 'preferences' && rejectPreference) { rejectPreference = false; throw new Error('Fixture: preference save rejected') }
    controlCommands.push(command)
    if (command.type === 'recovery-action' && command.action === 'preview-checkpoint') {
      controlState.recovery.notice = { tone: 'success', title: '检查点已恢复', body: '配置和所需插件依赖已恢复。请点击“退出并重启”使恢复生效。' }
    }
    if (command.type === 'preferences') {
      controlState.preferences = command.preferences
      controlState.browserUrl = command.preferences.browserAccess ? streamBaseUrl + '/' : null
      controlState.lan = command.preferences.networkExposure === 'lan'
        ? { state: 'ready', actualPort: 43121, addresses: ['192.168.1.20', '10.0.0.20'], caFingerprint: 'a'.repeat(64), errorCode: null }
        : null
    }
    if (command.type === 'app-icon') controlState.preferences = { ...controlState.preferences, appIcon: command.appIcon }
    if (command.type === 'switch') controlState.selected = command.name
    if (command.type === 'features') controlState.features = command.features
    if (command.type === 'create') controlState.profiles.push(command.name)
  })
  await context.addInitScript(() => {
    window.desktopNext = { state: () => window.__nextTestState(), browserLinks: () => window.__nextTestBrowserLinks(), command: command => window.__nextTestCommand(command) }
    window.desktopNext.renderer = {
      profile: () => 'desktop',
      report: async status => { globalThis.__NEXT_TEST_BOOT__.rendererStatus = status },
      diagnostic: report => { (globalThis.__NEXT_TEST_DIAGNOSTICS__ ??= []).push(report) },
    }
    window.desktopNext.onOpenSettings = listener => {
      window.__nextTestOpenSettings = listener
      return () => { delete window.__nextTestOpenSettings }
    }
    window.desktopNext.permissions = {
      query: permission => window.__nextTestPermission('query', permission),
      request: permission => window.__nextTestPermission('request', permission),
      openSettings: permission => window.__nextTestPermission('openSettings', permission),
    }
  })
  // Serve the Desktop document without the browser Host's inline injections.
  // The published entry must request them through its Desktop boot contract.
  await context.route(streamBaseUrl + '/', route => route.fulfill({ contentType: 'text/html', body: desktopDocument }))
  // Desktop answers this contract from the running Host, not from the table captured at startup:
  // dsh 0.1.7 addresses boot bundles by revision and republishes the table whenever a plugin
  // registers, so a reload that replays the startup table requests bundles that no longer exist.
  await context.exposeFunction('__nextTestBootPayload', async () => ({ injections: await host.collectInjections(), streamBaseUrl }))
  await context.exposeFunction('__nextTestShortcutsGet', async definitions => {
    shortcutPreferences.setDefinitions(definitions)
    return shortcutPreferences.readCurrent()
  })
  await context.exposeFunction('__nextTestShortcutsEdit', (edit, revision) => shortcutPreferences.edit(edit, revision))
  await context.addInitScript(() => {
    globalThis.__NEXT_TEST_BOOT__ = { calls: 0, failures: [] }
    // dsh 0.1.7 reads the native browser transport off this carrier; the bridge comes from
    // `browserFixture`, whose init script already ran.
    const inputListeners = new Set()
    globalThis.__nextTestShortcut = input => { for (const listener of inputListeners) listener({ ...input, revision: globalThis.__nextShortcutRevision }) }
    globalThis.dshDesktop = {
      protocolVersion: 1, browser: globalThis.__nextBrowserBridge,
      keyboard: { subscribe: listener => { inputListeners.add(listener); return () => inputListeners.delete(listener) }, closeWindow: async () => {} },
      shortcuts: {
        get: async definitions => {
          const snapshot = await globalThis.__nextTestShortcutsGet(definitions)
          globalThis.__nextShortcutRevision = snapshot.revision
          return snapshot
        },
        edit: (edit, revision) => globalThis.__nextTestShortcutsEdit(edit, revision),
        subscribe: () => () => {}, recording: async () => {},
      },
    }
    globalThis.dshDesktopBoot = {
      ready: async () => { globalThis.__NEXT_TEST_BOOT__.calls++; return window.__nextTestBootPayload() },
      failed: async message => { globalThis.__NEXT_TEST_BOOT__.failures.push(message) },
    }
    const mark = () => { document.documentElement.dataset.platform = 'darwin' }
    if (document.documentElement) mark()
    else document.addEventListener('DOMContentLoaded', mark, { once: true })
  })
  page = await context.newPage()
  page.setDefaultTimeout(15_000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (['error', 'warning'].includes(message.type())) diagnostics.push(message.text()) })
  page.on('response', response => { if (response.status() >= 400) diagnostics.push(`${response.status()} ${new URL(response.url()).pathname}`) })
  await page.goto(streamBaseUrl)
  // A mounted official shell is healthy without waiting for connection/session probes.
  await page.waitForFunction(() => globalThis.__NEXT_TEST_BOOT__.rendererStatus === 'healthy')
  // The Next client opened its failure reports on the official slot registry and client logger.
  await page.waitForFunction(() => globalThis.__NEXT_TEST_DIAGNOSTICS__?.[0]?.kind === 'ready')
  const collapse = page.getByRole('button', { name: /^(收起侧边栏|Collapse sidebar)$/ })
  const reopen = page.locator('div:has(> [data-sidebar-opener])').getByRole('button', { name: /^(打开侧边栏|Open sidebar)$/ })
  const conversationHeader = page.locator('header[data-window-drag]:has([data-conversation-header-leading])')
  const drag = page.locator('header[data-window-drag]:has([data-conversation-header-leading]), [data-plugin-page-header][data-window-drag]')
  const dragRegion = () => drag.evaluate(element => getComputedStyle(element).getPropertyValue('-webkit-app-region'))
  const checkModalDrag = async () => {
    const modal = page.getByRole('dialog').last()
    assert.notEqual(await modal.evaluate(element => getComputedStyle(element).getPropertyValue('-webkit-app-region')), 'drag')
    assert.equal(await modal.evaluate(element => {
      let portal = element
      while (portal.parentElement !== document.body) portal = portal.parentElement
      return getComputedStyle(portal).getPropertyValue('-webkit-app-region')
    }), 'no-drag', 'The official modal portal subtracts its covering surface')
  }
  await collapse.waitFor({ state: 'visible' })
  assert.deepEqual(await page.evaluate(() => globalThis.__DSH_TRANSPORT__), { ownsHost: true, streamBaseUrl },
    'The official entry must execute its Desktop boot branch')
  assert.equal(await page.evaluate(() => globalThis.__NEXT_TEST_BOOT__.calls), 1)
  // rc.2 moves official Desktop onboarding into its native shell. Older Web
  // notices may still appear when a persisted profile requests them.
  const welcome = page.getByRole('button', { name: /^(继续|Continue)$/ })
  if (await welcome.isVisible()) {
    await checkModalDrag()
    await welcome.click()
  }
  // Dismiss the optional Web credential dialog when present.
  const later = page.getByRole('button', { name: /^(稍后配置|Configure later|添加 API Key|Add API key)$/ })
  await later.click({ timeout: 2_000 }).catch(() => {})
  await page.getByRole('status').filter({ hasText: /^(正在加载设置|Loading settings)/ }).waitFor({ state: 'hidden' })
  await page.locator('[aria-modal=true]').waitFor({ state: 'hidden' })
  await drag.waitFor({ state: 'visible' })
  await page.evaluate(() => globalThis.__nextTestShortcut({ kind: 'keyboard', frameName: '', code: 'KeyB', control: false, alt: false, shift: false, meta: true, repeat: false }))
  await reopen.waitFor({ state: 'visible' })
  await page.evaluate(() => globalThis.__nextTestShortcut({ kind: 'keyboard', frameName: '', code: 'KeyB', control: false, alt: false, shift: false, meta: true, repeat: false }))
  await collapse.waitFor({ state: 'visible' })
  // Simulate multiple extension entries in the official footer seat and check real geometry.
  const footer = page.locator('[data-slot="sidebar.footer.action"]')
  await footer.evaluate(element => {
    for (const label of ['手机连接', '插件市场', '扩展入口']) {
      const button = document.createElement('button')
      button.dataset.nextFooterFixture = ''
      button.textContent = label
      button.style.cssText = 'width:calc(100% + 4px);margin:-2px;padding:12px;text-align:left;border-radius:12px'
      element.appendChild(button)
    }
  })
  const footerEntries = footer.locator('[data-next-footer-fixture]')
  const footerBoxes = await footerEntries.evaluateAll(elements => elements.map(element => {
    const box = element.getBoundingClientRect()
    return { x: box.x, y: box.y, width: box.width, height: box.height }
  }))
  assert.equal(footerBoxes.length, 3)
  for (let i = 1; i < footerBoxes.length; i++) {
    assert.ok(footerBoxes[i].y >= footerBoxes[i - 1].y + footerBoxes[i - 1].height)
    assert.equal(footerBoxes[i].x, footerBoxes[0].x)
    assert.equal(footerBoxes[i].width, footerBoxes[0].width)
  }
  mkdirSync(screenshots, { recursive: true })
  await page.screenshot({ path: join(screenshots, 'sidebar-footer.png'), animations: 'disabled' })
  await footerEntries.evaluateAll(elements => elements.forEach(element => element.remove()))

  const checkDrag = async () => {
    const geometry = await drag.evaluate(element => {
      const frame = document.querySelector('[data-shell-overlay]').parentElement
      const columns = getComputedStyle(frame).gridTemplateColumns.split(' ').map(Number.parseFloat)
      const box = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      return { left: box.left, width: box.width, height: box.height, columns,
        region: style.getPropertyValue('-webkit-app-region') }
    })
    assert.equal(geometry.region, 'drag')
    assert.ok(geometry.left >= geometry.columns[0] - 1, JSON.stringify(geometry))
    assert.ok(geometry.left + geometry.width <= geometry.columns[0] + geometry.columns[1] + 1, JSON.stringify(geometry))
    assert.ok(geometry.width > 300 && geometry.height >= 30, JSON.stringify(geometry))
    assert.equal(await page.locator('[data-next-window-controls]').count(), 0, 'No extra visible titlebar or overlay component')
  }
  // Chromium collects app-region boxes without clipping them, and the window lets the last box containing
  // a point decide it.
  const installDragRegions = () => page.evaluate(() => {
    globalThis.__nextDragRegions = points => {
      const regions = [...document.querySelectorAll('*')].flatMap(element => {
        const style = getComputedStyle(element)
        const region = style.getPropertyValue('-webkit-app-region')
        if (region === 'none' || style.visibility !== 'visible' || ['none', 'contents', 'inline'].includes(style.display)) return []
        const box = element.getBoundingClientRect()
        const collected = [{ region, box }]
        // The one generated box this reads: the part of the Plugins head that does not paint.
        const trim = getComputedStyle(element, '::after')
        if (element.hasAttribute('data-window-drag') && !['none', 'normal'].includes(trim.content)) {
          collected.push({ region: trim.getPropertyValue('-webkit-app-region'),
            box: { left: box.left, right: box.right, top: box.bottom - Number.parseFloat(trim.height), bottom: box.bottom } })
        }
        return collected
      })
      return points.map(([x, y]) => regions.reduce((decided, { region, box }) =>
        x >= box.left && x < box.right && y >= box.top && y < box.bottom ? region : decided, 'none'))
    }
  })
  // A control inside a scroller whose box reaches a chrome row must change nothing about that row: its empty
  // run still drags and its controls stay clickable. rc.2 scopes the official controls to chrome rows,
  // so both the official rules and the remaining Desktop styles must preserve the row.
  const checkRowAboveScroller = async (row, scroller) => {
    await installDragRegions()
    const result = await row.evaluate(async (element, hostSelector) => {
      // While a drag row moves, the official recall pulse marks the body no-drag, and the boxes inheriting
      // it cover the row. The mark also flickers off for single frames as a movement starts, so the
      // surface is read in this task once the mark has stayed off for a dozen frames.
      await new Promise(resolve => {
        let quiet = 0
        const tick = () => {
          quiet = document.body.hasAttribute('data-window-drag-recall') ? 0 : quiet + 1
          if (quiet >= 12) resolve()
          else requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
      const host = document.querySelector(hostSelector)
      if (host === null) return { missing: hostSelector }
      const box = element.getBoundingClientRect()
      const points = []
      for (let y = Math.max(box.top, 0) + 2; y < Math.min(box.bottom, innerHeight); y += 6) {
        for (let x = Math.max(box.left, 0) + 2; x < Math.min(box.right, innerWidth); x += 12) points.push([x, y])
      }
      const before = globalThis.__nextDragRegions(points)
      const control = document.createElement('button')
      control.style.cssText = `position:fixed;left:0;top:0;width:${box.width}px;height:${box.height}px;padding:0;border:0;z-index:-1`
      const content = document.createElement('span')
      content.style.cssText = 'display:block;height:100%'
      control.append(content)
      host.append(control)
      const placed = control.getBoundingClientRect()
      control.style.translate = `${box.left - placed.left}px ${box.top - placed.top}px`
      const own = document.querySelector('style[data-plugin$="/window-controls"]')
      own.disabled = true
      const official = globalThis.__nextDragRegions(points)
      own.disabled = false
      const corrected = globalThis.__nextDragRegions(points)
      control.remove()
      const differs = regions => regions.filter((region, index) => region !== before[index]).length
      return { drags: before.filter(region => region === 'drag').length, punched: differs(official), changed: differs(corrected) }
    }, scroller)
    assert.ok(result.drags > 0, `The row above ${scroller} declares no drag: ${JSON.stringify(result)}`)
    assert.equal(result.punched, 0, `The official scoped no-drag rules must preserve the row above ${scroller}: ${JSON.stringify(result)}`)
    assert.equal(result.changed, 0, `A control in ${scroller} changes the drag surface of the row above it: ${JSON.stringify(result)}`)
  }
  const checkClickableRegion = async locator => {
    await installDragRegions()
    assert.notEqual(await locator.evaluate(element => {
      const box = element.getBoundingClientRect()
      return globalThis.__nextDragRegions([[box.x + box.width / 2, box.y + box.height / 2]])[0]
    }), 'drag', 'The effective region at the control must accept clicks')
  }
  const expand = async () => {
    await reopen.waitFor({ state: 'visible' })
    await checkClickableRegion(reopen)
    await reopen.click()
    await reopen.waitFor({ state: 'hidden' })
    await collapse.waitFor({ state: 'visible' })
  }
  // 0.1.7 added `settings.launcher`, and the account plugin takes that seat, which suppresses
  // the labelled `settings.trigger` fallback button. Settings then lives in the launcher menu,
  // always as its first entry, so the entry is reached positionally rather than by label.
  const openSettingsPanel = async (root = page) => {
    const labelled = root.getByRole('button', { name: /^(设置|Settings)$/ })
    if (await labelled.count() > 0) { await labelled.click(); return }
    await root.locator('[data-slot="settings.launcher"] button').first().click()
    await root.getByRole('menu').getByRole('menuitem').first().click()
  }
  // No Workspace picked yet: reuse the official header frame and both native controls.
  // 0.1.7 always mounts the persistent header and opens on a blank Session, so the frame is
  // identified by its own marker instead of the removed unbound-only empty-header marker.
  assert.equal(await conversationHeader.count(), 1)
  assert.equal(await page.locator('[data-conversation-header-leading]').count(), 1)
  await checkDrag()
  for (const index of [0, 1]) await checkRowAboveScroller(page.locator('[data-window-drag]:not(header)').nth(index), '[role="tree"]')
  await collapse.click()
  await reopen.waitFor({ state: 'visible' })
  assert.equal(await page.locator('div:has(> [data-sidebar-opener]) button').count(), 2,
    'Conversation headers keep both official sidebar and new-session controls')
  await checkRowAboveScroller(conversationHeader, '[data-conversation-scroll]')
  // Transcript descendants declare no region; actual modal portals are checked separately.
  assert.deepEqual(await page.evaluate(() => {
    const plain = document.createElement('button')
    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    const item = menu.appendChild(document.createElement('button'))
    document.querySelector('[data-conversation-scroll]').append(plain, menu)
    const regions = [plain, menu, item].map(element => getComputedStyle(element).getPropertyValue('-webkit-app-region'))
    plain.remove()
    menu.remove()
    return regions
  }), ['none', 'none', 'none'])
  mkdirSync(screenshots, { recursive: true })
  await page.screenshot({ path: join(screenshots, 'new-session-collapsed.png'), animations: 'disabled' })
  // A tray/shortcut request activates the official Settings trigger even with the sidebar collapsed.
  await page.evaluate(() => window.__nextTestOpenSettings('general'))
  await page.getByRole('dialog', { name: /^(设置|Settings)$/ }).waitFor()
  assert.equal(await context.pages().length, 1, 'Settings must stay inside the existing app window')
  await page.evaluate(() => window.__nextTestOpenSettings('general'))
  assert.equal(await page.getByRole('dialog', { name: /^(设置|Settings)$/ }).count(), 1)
  // Simulate many registered Settings sections and verify the left nav scrolls without squishing items.
  const settingsNavScroll = await page.locator('[data-shortcut-modal="settings"] > nav').evaluate(nav => {
    const title = nav.firstElementChild
    const list = nav.lastElementChild
    const template = list.querySelector('button')
    const baseRect = template.getBoundingClientRect()
    const titleTopBefore = title.getBoundingClientRect().top
    const clones = []
    for (let index = 0; index < 20; index++) {
      const clone = template.cloneNode(true)
      clone.classList.remove(...Array.from(clone.classList).filter(name => name.endsWith('_active')))
      clone.removeAttribute('aria-current')
      clone.removeAttribute('data-modal-autofocus')
      clone.dataset.nextNavFixture = String(index)
      list.appendChild(clone)
      clones.push(clone)
    }
    const buttons = Array.from(list.querySelectorAll('button')).map(button => {
      const rect = button.getBoundingClientRect()
      return { width: Math.round(rect.width), height: Math.round(rect.height) }
    })
    const style = getComputedStyle(list)
    const clientHeight = list.clientHeight
    const scrollHeight = list.scrollHeight
    list.scrollTop = scrollHeight
    const scrollTop = list.scrollTop
    const titleTopAfter = title.getBoundingClientRect().top
    for (const clone of clones) clone.remove()
    list.scrollTop = 0
    return {
      baseWidth: Math.round(baseRect.width),
      baseHeight: Math.round(baseRect.height),
      buttons,
      overflowY: style.overflowY,
      overscrollBehaviorY: style.overscrollBehaviorY,
      scrollbarGutter: style.scrollbarGutter,
      paddingBottom: style.paddingBottom,
      clientHeight,
      scrollHeight,
      scrollTop,
      titleTopBefore,
      titleTopAfter,
    }
  })
  assert.equal(settingsNavScroll.overflowY, 'auto')
  assert.equal(settingsNavScroll.overscrollBehaviorY, 'contain')
  assert.equal(settingsNavScroll.scrollbarGutter, 'stable')
  assert.equal(settingsNavScroll.paddingBottom, '12px')
  // Items keep the official geometry while the list scrolls; the official width changes between releases.
  assert.ok(settingsNavScroll.baseWidth > 0)
  assert.equal(settingsNavScroll.baseHeight, 40)
  assert.ok(settingsNavScroll.buttons.every(box => box.width === settingsNavScroll.baseWidth && box.height === 40),
    `Settings nav items must keep their official geometry when overflowing: ${JSON.stringify(settingsNavScroll.buttons)}`)
  assert.ok(settingsNavScroll.scrollHeight > settingsNavScroll.clientHeight,
    `Settings nav list must overflow vertically: ${JSON.stringify(settingsNavScroll)}`)
  assert.ok(settingsNavScroll.scrollTop > 0,
    `Settings nav list must scroll vertically: ${JSON.stringify(settingsNavScroll)}`)
  assert.equal(settingsNavScroll.titleTopAfter, settingsNavScroll.titleTopBefore,
    'Scrolling the Settings nav list must keep the Settings header stationary')
  await page.getByRole('button', { name: /^(关闭|Close)$/ }).click()
  await expand()

  // The official Plugins header owns its own draggable geometry.
  await page.getByRole('button', { name: /^(插件|Plugins)$/ }).click()
  await page.locator('[data-plugin-panel]').waitFor({ state: 'visible' })
  const controls = page.locator('[data-next-plugin-controls]')
  await controls.waitFor({ state: 'visible' })
  for (const name of ['dsh-community-market', 'dshmarket', '@agents-anywhere/dsh-bridge-next', '@agents-anywhere/dsh-agent-bridge']) {
    assert.equal(await page.locator(`[data-plugin-package="${name}"]`).count(), 0)
  }
  assert.equal(await page.locator('[data-plugin-item="desktop-next-computer-use"]').count(), 0)
  const markets = controls.getByRole('radiogroup', { name: /插件市场|Plugin market/ })
  assert.equal(await markets.getByRole('radio').count(), 2)
  const communityChoice = markets.getByRole('radio', { name: /dsh-community-market/ })
  const dshChoice = markets.getByRole('radio', { name: /dsh-market/ })
  const assertMarketStyles = async stage => {
    assert.equal(await page.locator('#dsh-desktop-settings-styles').getAttribute('data-plugin'), 'dsh-plugin-desktop-beta',
      `Shared settings CSS belongs to Next ${stage}, never to whichever optional plugin loads next`)
    const styles = await markets.getByRole('radio').evaluateAll(choices => choices.map(choice => ({
      display: getComputedStyle(choice).display,
      padding: getComputedStyle(choice).padding,
      borderRadius: getComputedStyle(choice).borderRadius,
    })))
    assert.deepEqual(styles, Array(2).fill({ display: 'flex', padding: '13px 14px', borderRadius: '10px' }),
      `Market choices retain their stylesheet ${stage}`)
  }
  await assertMarketStyles('on initial load')
  await communityChoice.getByText('DSH Desktop 内置的开放插件市场，支持添加和选择自定义插件数据源。').waitFor()
  assert.equal(await dshChoice.getByRole('link', { name: 'awesome-dsh-plugin', exact: true }).count(), 1)
  const waitSelected = async choice => {
    await page.waitForFunction(selector => {
      const choice = document.querySelector(selector)
      return choice?.getAttribute('aria-checked') === 'true' && choice.getAttribute('aria-disabled') !== 'true'
    }, choice)
  }
  await communityChoice.click({ position: { x: 10, y: 10 } })
  await waitSelected('[data-next-markets] [role="radio"]:first-child')
  await assertMarketStyles('after enabling Community Market')
  const marketFooter = footer.getByRole('button', { name: /插件市场|Plugin market/ })
  await marketFooter.waitFor()
  // Exercise pointer selection and optional-plugin teardown before AA can load
  // and accidentally claim an untagged settings sheet for its own lifetime.
  await dshChoice.click({ position: { x: 10, y: 10 } })
  await waitSelected('[data-next-markets] [role="radio"]:last-child')
  await assertMarketStyles('after the first pointer switch')
  await communityChoice.click({ position: { x: 10, y: 10 } })
  await waitSelected('[data-next-markets] [role="radio"]:first-child')
  await assertMarketStyles('after unloading the first dsh-market instance')
  await marketFooter.waitFor()
  const remoteControls = controls.locator('[data-next-agent-bridge]')
  const remote = remoteControls.getByRole('switch', { name: /启用远程桌面与连接|Enable Remote Desktop & Connect/ })
  const remoteGear = remoteControls.getByRole('button', { name: /^(打开面板|Open panel)$/ })
  assert.equal(await remote.isChecked(), false)
  assert.equal(await remoteGear.isDisabled(), true)
  await remote.click()
  await waitSelected('[data-next-agent-bridge] [role="switch"]')
  await footer.getByRole('button', { name: /^(远程桌面与连接|Remote Desktop & Connect)$/ }).waitFor()
  await remoteGear.click()
  const remoteDialog = page.getByRole('dialog', { name: /^(Agents Anywhere|远程桌面与连接|Remote Desktop & Connect)$/ })
  await remoteDialog.waitFor()
  assert.equal(await remoteDialog.getByRole('tablist', { name: '连接管理' }).count(), 1)
  assert.equal(await context.pages().length, 1)
  await remoteDialog.getByRole('button', { name: /^(关闭远程桌面与连接|Close Remote Desktop & Connect)$/ }).click()
  await remoteDialog.waitFor({ state: 'hidden' })
  await dshChoice.focus()
  // The Plugins page reloads its bundle list after the Remote Control dialog closes and
  // locks every choice until the Host answers; a keypress inside that window is ignored
  // by design, so wait for the focused choice to be actionable before pressing.
  await page.waitForFunction(() => {
    const choice = document.querySelector('[data-next-markets] [role="radio"]:last-child')
    return document.activeElement === choice && choice.getAttribute('aria-disabled') !== 'true'
  })
  await dshChoice.press('Space')
  await waitSelected('[data-next-markets] [role="radio"]:last-child')
  await assertMarketStyles('after switching to dsh-market')
  assert.equal(await communityChoice.getAttribute('aria-checked'), 'false')
  assert.equal(await remote.isChecked(), true)
  await marketFooter.waitFor({ state: 'hidden' })
  // dshmarket leaves its Settings entry off by default on a Host whose Plugins page
  // takes its tab, so the page is opened from that tab, the way users reach it.
  const pluginViews = page.getByRole('tablist', { name: /^(插件视图|Plugin views)$/ })
  await pluginViews.getByRole('tab', { name: /^(插件市场|Plugin Market)$/ }).click()
  // Exercise the real third-party page, not just its registration or toggle. Older
  // dshmarket bundles reference removed icon exports and crash only when rendered.
  await page.locator('[data-dsh-market-root]').waitFor({ state: 'visible' })
  assert.ok(await page.locator('[data-dsh-market-root] svg').count() > 0)
  assert.deepEqual(errors, [])
  await pluginViews.getByRole('tab', { name: /^(我的|My plugins|已安装|Installed)$/ }).click()
  await controls.waitFor({ state: 'visible' })
  await assertMarketStyles('after opening and closing dsh-market')
  await communityChoice.click({ position: { x: 10, y: 10 } })
  await waitSelected('[data-next-markets] [role="radio"]:first-child')
  await assertMarketStyles('after switching back to Community Market')
  assert.equal(await dshChoice.getAttribute('aria-checked'), 'false')
  assert.equal(await remote.isChecked(), true)
  await marketFooter.waitFor()
  // A failed Host mutation must leave the current market visibly selected.
  await context.route('**/api/pluginManager/setBundleEnabled', async route => {
    const request = route.request().postDataJSON()
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ type: 'server-response', rpcId: request.rpcId,
      result: { ok: true, value: { changed: false, application: 'failed', stage: 'enable', target: 'dshmarket',
        error: { code: 'operation-error', diagnostic: 'Fixture: market change rejected' } } },
    }) })
  }, { times: 1 })
  await dshChoice.click({ position: { x: 10, y: 10 } })
  await controls.getByRole('alert').getByText('Fixture: market change rejected', { exact: false }).waitFor()
  assert.equal(await communityChoice.getAttribute('aria-checked'), 'true')
  await controls.getByRole('button', { name: /^(重试|Retry)$/ }).click()
  await controls.getByRole('alert').waitFor({ state: 'hidden' })
  const cuaSettings = controls.locator('[data-next-computer-use]')
  const pluginNav = page.locator('[data-plugin-panel] nav')
  const workspaceLayout = await page.locator('[data-plugin-panel] [data-mine-group]').count() > 0
  const returnToPluginOverview = async () => {
    const back = page.getByRole('button', { name: /^(返回插件(?:列表)?|Back to plugins)$/ })
    if (await back.isVisible().catch(() => false)) {
      await back.click()
      return
    }
    await pluginNav.getByRole('button', { name: /^(我的|My plugins)$/ }).first().click()
  }
  // The overview now uses compact plugin rows; runtime status lives on the detail page.
  const checkCuaStatus = async status => {
    await controls.getByRole('button', { name: /^Computer Use(（Next）| \(Next\)) — / }).click()
    await page.locator('[data-next-computer-use]').getByRole('status').getByText(status).waitFor()
    await returnToPluginOverview()
    await controls.waitFor({ state: 'visible' })
    await page.waitForFunction(() => {
      const toggle = document.querySelector('[data-next-plugin-controls] [data-next-computer-use] [role="switch"]')
      return toggle instanceof HTMLButtonElement && !toggle.disabled && toggle.getAttribute('aria-disabled') !== 'true'
    })
  }
  await checkCuaStatus(/^(已停用|Disabled)$/)
  const cuaSwitch = cuaSettings.getByRole('switch', { name: /启用 Computer Use（Next）|Enable Computer Use \(Next\)/ })
  assert.equal(await cuaSwitch.isChecked(), false)
  assert.equal(await cuaSwitch.isDisabled(), false)
  if (workspaceLayout) {
    // dsh 0.4 renders Plugins as a two-column workspace: grouped navigation on the left,
    // overview controls and plugin details in the right pane.
    const navBox = await pluginNav.boundingBox()
    const topBox = await controls.boundingBox()
    assert.ok(navBox && topBox && topBox.x >= navBox.x + navBox.width - 1,
      `Overview controls must sit in the detail pane to the right of the plugin navigation rail: ${JSON.stringify({ navBox, topBox })}`)
  } else {
    const firstGroup = page.locator('[data-plugin-group]').first()
    const topBox = await controls.boundingBox()
    const groupBox = await firstGroup.boundingBox()
    assert.ok(topBox.y + topBox.height <= groupBox.y, 'Special controls belong above ordinary plugin groups')
    assert.ok(Math.abs(topBox.x - groupBox.x) < 1 && Math.abs(topBox.width - groupBox.width) < 1,
      'Overview controls must fill the same content width as the official plugin list')
  }
  const cuaCardBox = await controls.locator('[data-next-plugin-card]:has([data-next-computer-use])').boundingBox()
  const remoteCardBox = await controls.locator('[data-next-plugin-card]:has([data-next-agent-bridge])').boundingBox()
  assert.ok(remoteCardBox.y >= cuaCardBox.y + cuaCardBox.height, 'Computer Use and Remote Desktop & Connect must be stacked vertically')
  assert.equal(remoteCardBox.x, cuaCardBox.x)
  assert.equal(remoteCardBox.width, cuaCardBox.width)
  const permissionGear = cuaSettings.getByRole('button', { name: /^(权限设置|Permission settings)$/ })
  assert.match((await permissionGear.textContent()).trim(), /^(权限设置|Permission settings)$/, 'Permissions uses a visible, accessible action label')
  const switchBox = await cuaSwitch.boundingBox()
  const gearBox = await permissionGear.boundingBox()
  assert.ok(Math.abs(gearBox.y + gearBox.height / 2 - switchBox.y - switchBox.height / 2) < 1)
  assert.ok(switchBox.x >= gearBox.x + gearBox.width && switchBox.x - gearBox.x - gearBox.width <= 12,
    'The permission action must sit immediately to the left of the Computer Use switch')
  await page.locator('[data-plugin-panel]').evaluate(element => { for (let node = element; node; node = node.parentElement) node.scrollTop = 0 })
  await page.screenshot({ path: join(screenshots, 'plugin-controls.png'), animations: 'disabled' })
  await permissionGear.click()
  const permissionDialog = page.getByRole('dialog', { name: /^(系统权限|System permissions)$/ })
  await permissionDialog.getByRole('group', { name: /屏幕录制|Screen recording/ }).getByText(/未授权|Not granted/).waitFor()
  assert.equal(await permissionDialog.getByRole('group').count(), 3)
  assert.ok(permissionActions.every(item => item.action === 'query'), 'Opening the dialog must never prompt for permissions')
  await checkModalDrag()
  await page.screenshot({ path: join(screenshots, 'plugin-permissions.png'), animations: 'disabled' })
  await permissionDialog.press('Escape')
  await permissionDialog.waitFor({ state: 'hidden' })
  await page.evaluate(() => window.__nextTestOpenSettings('permissions'))
  await permissionDialog.getByRole('group', { name: /屏幕录制|Screen recording/ }).getByText(/未授权|Not granted/).waitFor()
  await page.evaluate(() => window.__nextTestOpenSettings('permissions'))
  assert.equal(await permissionDialog.count(), 1)
  assert.equal(await context.pages().length, 1)
  assert.ok(permissionActions.every(item => item.action === 'query'))
  await permissionDialog.press('Escape')
  await permissionDialog.waitFor({ state: 'hidden' })
  if (process.argv.includes('--computer-use')) {
    // Explicit native SDK activation in a temporary Profile; no driver tool is called.
    await cuaSwitch.click()
    await checkCuaStatus(/^(运行中|Running)$/)
    assert.equal(await cuaSwitch.isChecked(), true)
    await page.getByRole('button', { name: /^(新建会话|New session)$/i }).last().click()
    await page.getByRole('button', { name: /^(插件|Plugins)$/ }).click()
    await checkCuaStatus(/^(运行中|Running)$/)
    assert.equal(await remote.isChecked(), true)
    assert.equal(await communityChoice.getAttribute('aria-checked'), 'true')
    await cuaSwitch.click()
    await checkCuaStatus(/^(已停用|Disabled)$/)
    assert.equal(await cuaSwitch.isChecked(), false)
    console.log('Cua native provider independently enabled and disabled from the Plugins overview; no input, screenshots or OS permission requests sent.')
  }
  await checkDrag()
  const refresh = page.getByRole('button', { name: /^(刷新|Refresh)$/ })
  await checkClickableRegion(refresh)
  await refresh.click()
  const pluginPanel = page.locator('[data-plugin-panel]')
  // dsh 0.2.2 scrolls the page body under a pinned header bar; earlier releases scroll the whole panel.
  const pluginScroller = page.locator('[data-plugin-panel] [data-plugin-body], [data-plugin-panel]:not(:has([data-plugin-body]))')
  const pluginHeader = page.locator('[data-plugin-page-header="list"]')
  const checkPluginReopen = async () => {
    await reopen.waitFor({ state: 'visible' })
    await page.waitForFunction(() => Number.parseFloat(getComputedStyle(document.querySelector('[data-shell-overlay]').parentElement).gridTemplateColumns) === 0)
    // dsh 0.1.7 moved the occupant out of the per-page `plugins.header.leading` seat into the
    // frame's `shell.leading` seat, which renders both controls whatever page is showing.
    assert.equal(await page.locator('div:has(> [data-sidebar-opener]) button').count(), 2,
      'Plugins reuses the frame window-chrome seat with both sidebar and new-session controls')
    const geometry = await reopen.evaluate(button => {
      const box = button.getBoundingClientRect()
      return { x: box.x, y: box.y, width: box.width, height: box.height,
        inPageHeader: !!button.closest('[data-plugin-page-header]'),
        clickable: button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
        region: globalThis.__nextDragRegions([[box.x + box.width / 2, box.y + box.height / 2]])[0] }
    })
    // 0.1.7 positions that seat itself (`.leadingSeat` at top 11px / left 88px), so the seat's own
    // offset decides the placement without any Next sidebar-control CSS.
    assert.notEqual(geometry.region, 'drag')
    const { region, ...placement } = geometry
    assert.deepEqual(placement, { x: 88, y: 11, width: 28, height: 28,
      inPageHeader: false, clickable: true },
    'The official toggle stays beside the native traffic lights, independently of the centered content and scrolling')
  }
  const checkPluginHeader = async () => {
    const geometry = await drag.evaluate(header => {
      const column = document.querySelector(':has(> [data-shell-overlay]) > :has([data-plugin-panel])')
      const style = getComputedStyle(header)
      const pseudo = getComputedStyle(column, '::before')
      return { headerPosition: style.position, region: style.getPropertyValue('-webkit-app-region'),
        // dsh 0.2.2 positions the head relative to its sticky bar once that bar measured its natural height.
        naturalBar: header.closest('[data-plugin-bar]')?.hasAttribute('data-natural') === true,
        extraCaption: pseudo.content, extraRegion: pseudo.getPropertyValue('-webkit-app-region') }
    })
    assert.equal(geometry.region, 'drag')
    assert.equal(geometry.headerPosition, geometry.naturalBar ? 'relative' : 'static', 'Keep the official header in normal document flow')
    assert.equal(geometry.extraCaption, 'none', 'Next must not add its old fixed caption band')
    assert.notEqual(geometry.extraRegion, 'drag')
  }
  await checkPluginHeader()
  const titleBox = await pluginHeader.getByRole('heading', { level: 1 }).boundingBox()
  if (workspaceLayout) {
    // dsh 0.4 keeps a single 52px sticky workspace bar level with the native macOS chrome row.
    assert.ok(titleBox.y >= 8 && titleBox.y + titleBox.height <= 52,
      `Workspace header title must sit centered in the 52px chrome row: ${JSON.stringify(titleBox)}`)
    const navBox = await pluginNav.boundingBox()
    assert.ok(navBox && titleBox.x <= navBox.x + 24,
      `Workspace header title must lead the two-column workspace: ${JSON.stringify({ titleBox, navBox })}`)
  } else {
    const contentBox = await controls.boundingBox()
    assert.ok(Math.abs(titleBox.x - contentBox.x) < 1, 'The official plugin title stays aligned with its content')
    // 0.1.7 pads the official plugin page head by `--dsh-frame-top-clearance` (48px on darwin),
    // so the title now clears the caption band instead of scrolling underneath it.
    const frameClearance = await page.evaluate(() =>
      Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--dsh-frame-top-clearance')) || 0)
    assert.equal(titleBox.y, 28 + frameClearance, 'The caption must preserve the official title position')
  }
  await page.setViewportSize({ width: 1800, height: 840 })
  await checkPluginHeader()
  if (!workspaceLayout) {
    assert.ok(Math.abs((await pluginHeader.getByRole('heading', { level: 1 }).boundingBox()).x - (await controls.boundingBox()).x) < 1,
      'A wide window keeps the title aligned with the centered content column')
  }
  const addPlugin = page.getByRole('button', { name: /^(添加插件|Add plugin)$/ })
  await checkClickableRegion(addPlugin)
  await addPlugin.click()
  await page.getByRole('dialog').waitFor()
  await page.getByRole('dialog').press('Escape')
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await page.setViewportSize({ width: 1280, height: 480 })
  const beforeScroll = await pluginHeader.boundingBox()
  await pluginScroller.evaluate(element => { element.scrollTop = 220 })
  const scrollTop = await pluginScroller.evaluate(element => element.scrollTop)
  assert.ok(scrollTop > 0)
  const pinnedHeader = await pluginHeader.evaluate(header => header.closest('[data-plugin-bar]') !== null)
  assert.ok(Math.abs((await pluginHeader.boundingBox()).y - (pinnedHeader ? beforeScroll.y : beforeScroll.y - scrollTop)) < 1,
    'The official plugin header keeps its original scrolling behavior')
  await checkPluginHeader()
  await checkRowAboveScroller(pluginHeader, '[data-plugin-body]')
  if (!workspaceLayout) {
    // The collapsed head paints only its top part, so only that part drags.
    const headerTrim = await pluginHeader.evaluate(header => ({
      region: getComputedStyle(header, '::after').getPropertyValue('-webkit-app-region'),
      top: getComputedStyle(header, '::after').top,
      paint: getComputedStyle(header.closest('[data-plugin-bar]')).getPropertyValue('--plugin-header-paint-height'),
    }))
    assert.deepEqual(headerTrim, { region: 'no-drag', top: headerTrim.paint, paint: headerTrim.paint })
  }
  // Controls remain interactive when scrolled near the top bar.
  if (workspaceLayout) {
    await remoteGear.scrollIntoViewIfNeeded()
    const remoteGearBox = await remoteGear.boundingBox()
    assert.notDeepEqual(await page.evaluate(points => globalThis.__nextDragRegions(points),
      [[remoteGearBox.x + remoteGearBox.width / 2, remoteGearBox.y + remoteGearBox.height / 2]]), ['drag'])
  } else {
    const remoteGearY = (await remoteGear.boundingBox()).y
    await pluginScroller.evaluate((element, delta) => { element.scrollTop += delta }, remoteGearY - 16)
    assert.ok((await remoteGear.boundingBox()).y < 52)
    await remoteGear.scrollIntoViewIfNeeded()
    const remoteGearBox = await remoteGear.boundingBox()
    assert.notDeepEqual(await page.evaluate(points => globalThis.__nextDragRegions(points),
      [[remoteGearBox.x + remoteGearBox.width / 2, remoteGearBox.y + remoteGearBox.height / 2]]), ['drag'])
  }
  await remoteGear.click()
  await remoteDialog.waitFor()
  await remoteDialog.getByRole('button', { name: /^(关闭远程桌面与连接|Close Remote Desktop & Connect)$/ }).click()
  await remoteDialog.waitFor({ state: 'hidden' })
  await page.screenshot({ path: join(screenshots, 'plugins-scrolled.png'), animations: 'disabled' })
  await pluginScroller.evaluate(element => { element.scrollTop = 0 })
  await page.setViewportSize({ width: 1280, height: 840 })
  await page.locator('[data-plugin-item]').first().getByRole('button').first().click()
  if (workspaceLayout) {
    // Selecting a plugin in the two-column workspace updates the detail pane while keeping the workspace bar.
    await controls.waitFor({ state: 'hidden' })
    await checkPluginHeader()
    await collapse.click()
    await checkPluginHeader()
    await checkPluginReopen()
    await expand()
    await returnToPluginOverview()
    await controls.waitFor({ state: 'visible' })
  } else {
    const detailHeader = page.locator('[data-plugin-page-header="detail"]')
    await detailHeader.waitFor()
    await checkPluginHeader()
    await collapse.click()
    await checkPluginHeader()
    await checkPluginReopen()
    await expand()
    await detailHeader.click()
    await controls.waitFor({ state: 'visible' })
  }
  await collapse.click()
  for (const width of [1800, 800, 1280]) {
    await page.setViewportSize({ width, height: 840 })
    await checkPluginHeader()
    await checkPluginReopen()
    if (workspaceLayout) {
      assert.ok(await pluginPanel.evaluate(panel => {
        const frame = document.querySelector('[data-shell-overlay]').parentElement
        const clearance = Number.parseFloat(getComputedStyle(frame).getPropertyValue('--dsh-frame-leading-clearance')) || 0
        return panel.querySelector('h1').getBoundingClientRect().x >= clearance
      }), 'Collapsing the sidebar must clear the macOS chrome controls before the workspace title')
    } else {
      assert.ok(await pluginPanel.evaluate(panel => Math.abs(panel.querySelector('h1').getBoundingClientRect().x
        - panel.querySelector('[data-next-plugin-controls]').getBoundingClientRect().x) < 1),
        'Collapsing the sidebar must not shift the official title away from its content')
    }
    if (width === 800) await page.screenshot({ path: join(screenshots, 'plugins-collapsed-narrow.png'), animations: 'disabled' })
  }
  await addPlugin.click()
  await page.getByRole('dialog').waitFor()
  await checkModalDrag()
  assert.equal(await page.locator('[data-plugin-sidebar-control]').count(), 0, 'The obsolete sidebar-control patch must stay removed')
  await page.getByRole('dialog').press('Escape')
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await page.screenshot({ path: join(screenshots, 'plugins-collapsed.png'), animations: 'disabled' })
  await page.setViewportSize({ width: 1280, height: 480 })
  await pluginScroller.evaluate(element => { element.scrollTop = 220 })
  assert.ok(await pluginScroller.evaluate(element => element.scrollTop) > 0)
  await checkPluginReopen()
  await expand()
  await page.setViewportSize({ width: 1280, height: 840 })
  // Re-entering the homepage must retain a working sidebar action after navigation.
  await page.getByRole('button', { name: /^(新建会话|New session)$/i }).last().click()
  await collapse.click()
  await expand()
  // Selecting a real temporary Workspace mounts the normal strict-Session header.
  const emptyHeaderClass = await conversationHeader.getAttribute('class')
  await page.getByRole('button', { name: /^(选择工作区|Select workspace)$/ }).click()
  await conversationHeader.waitFor()
  assert.equal(await conversationHeader.getAttribute('class'), emptyHeaderClass,
    'The unbound and blank Session states share the exact official header frame')
  assert.equal(await conversationHeader.count(), 1)
  await checkDrag()
  await collapse.click()
  await reopen.waitFor({ state: 'visible' })
  await page.screenshot({ path: join(screenshots, 'blank-session-collapsed.png'), animations: 'disabled' })
  await expand()
  // The official layout measures its frame through ResizeObserver + rAF and animates sidebar
  // toggles, so assert only once the grid reflects both the requested width and sidebar state.
  const settleLayout = (width, collapsed) => page.waitForFunction(({ width, collapsed }) => {
    const frame = document.querySelector('[data-shell-overlay]').parentElement
    if (frame.hasAttribute('data-animating') || frame.hasAttribute('data-sidebar-collapsed') !== collapsed) return false
    const columns = getComputedStyle(frame).gridTemplateColumns.split(' ').map(Number.parseFloat)
    return (columns[0] === 0) === collapsed && Math.abs(columns.reduce((sum, column) => sum + column, 0) - width) < 1
  }, { width, collapsed })
  for (const width of [800, 1800, 1280]) {
    await page.setViewportSize({ width, height: 840 })
    // Below 1024px ui-layout auto-collapses the sidebar and its toggle re-expands it beside the
    // squeezed center; wider windows keep the expanded sidebar from the previous step.
    const narrow = width < 1024
    await settleLayout(width, narrow)
    await checkDrag()
    if (narrow) {
      await expand()
      await settleLayout(width, false)
      await checkDrag()
    }
    await collapse.click()
    await reopen.waitFor({ state: 'visible' })
    await settleLayout(width, true)
    await checkDrag()
    await expand()
    await settleLayout(width, false)
  }
  // macOS docks the topbar restart menu inside the expanded sidebar top strip beside the collapse toggle,
  // shifts right of shell.leading when collapsed, and adapts placement and alignment in fullscreen.
  const topbarRestartHost = page.locator('[data-desktop-topbar-restart]')
  const topbarRestart = topbarRestartHost.locator('button[aria-haspopup="menu"]')
  await topbarRestart.waitFor({ state: 'visible' })
  assert.equal(await topbarRestartHost.getAttribute('data-placement'), 'sidebar',
    'macOS expanded topbar restart must dock inside the sidebar top strip')
  await checkClickableRegion(topbarRestart)
  const [collapseBox, macExpandedBox] = await Promise.all([collapse.boundingBox(), topbarRestart.boundingBox()])
  assert.ok(collapseBox && macExpandedBox, 'macOS expanded sidebar controls must be measurable')
  assert.equal(Math.round(macExpandedBox.y), 11, `macOS expanded topbar button must sit at y=11: ${JSON.stringify(macExpandedBox)}`)
  assert.equal(Math.round(collapseBox.y), 11, `macOS sidebar collapse toggle must sit at y=11: ${JSON.stringify(collapseBox)}`)
  assert.ok(macExpandedBox.x > 160, `macOS expanded topbar button must sit clear of traffic lights: ${JSON.stringify(macExpandedBox)}`)
  assert.ok(Math.abs((collapseBox.x - (macExpandedBox.x + macExpandedBox.width)) - 8) <= 1,
    `macOS expanded topbar button must sit 8px to the left of the sidebar collapse toggle: ${JSON.stringify({ macExpandedBox, collapseBox })}`)
  await topbarRestart.click()
  const topbarMenu = page.getByRole('menu')
  await topbarMenu.waitFor({ state: 'visible' })
  assert.deepEqual(await topbarMenu.getByRole('menuitem').allTextContents(), ['热重载', '重启', '重启到恢复模式'])
  const [triggerBox, menuBox] = await Promise.all([topbarRestart.boundingBox(), topbarMenu.boundingBox()])
  assert.ok(triggerBox && menuBox && menuBox.y >= triggerBox.y + triggerBox.height
    && menuBox.y - (triggerBox.y + triggerBox.height) <= 10
    && Math.abs((menuBox.x + menuBox.width) - (triggerBox.x + triggerBox.width)) <= 2,
    `macOS topbar restart menu must open end-aligned directly below the trigger: ${JSON.stringify({ triggerBox, menuBox })}`)
  await page.screenshot({ path: join(screenshots, 'topbar-restart-macos-menu.png'), animations: 'disabled' })
  await topbarMenu.press('Escape')
  await topbarMenu.waitFor({ state: 'detached' })
  assert.equal(await topbarRestart.evaluate(element => element === document.activeElement), true)
  for (const [index, [label, expectedType]] of [
    [/^(热重载|Hot reload)$/, 'reload'],
    [/^(重启|Restart)$/, 'restart-app'],
    [/^(重启到恢复模式|Restart in Recovery Mode)$/, 'restart-recovery'],
  ].entries()) {
    await page.waitForFunction(() => document.querySelector('[data-desktop-topbar-restart] button')?.disabled === false)
    if (index === 0) await topbarRestart.press('ArrowDown')
    else await topbarRestart.click()
    await page.getByRole('menuitem', { name: label }).click()
    assert.equal(controlCommands.at(-1).type, expectedType)
  }
  await page.waitForFunction(() => document.querySelector('[data-desktop-topbar-restart] button')?.disabled === false)

  // Collapsing the sidebar on macOS returns the button to shell.overlay right of shell.leading and expands leading clearance.
  await collapse.click()
  await reopen.waitFor({ state: 'visible' })
  await settleLayout(1280, true)
  assert.equal(await topbarRestartHost.getAttribute('data-placement'), null)
  await checkClickableRegion(topbarRestart)
  const macCollapsedBox = await topbarRestart.boundingBox()
  assert.ok(macCollapsedBox && Math.round(macCollapsedBox.x) === 160 && Math.round(macCollapsedBox.y) === 11,
    `macOS collapsed topbar button must sit at (160, 11) right of shell.leading: ${JSON.stringify(macCollapsedBox)}`)
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('[data-shell-overlay]').parentElement).getPropertyValue('--dsh-frame-leading-clearance').trim()), '196px')
  await page.screenshot({ path: join(screenshots, 'topbar-restart-macos-collapsed.png'), animations: 'disabled' })

  // macOS fullscreen hides traffic lights: collapsed sits at x=84, expanded places it 8px to the right of the toggle at x=48.
  await page.evaluate(() => { document.documentElement.dataset.fullscreen = '' })
  const macFullscreenCollapsedBox = await topbarRestart.boundingBox()
  assert.ok(macFullscreenCollapsedBox && Math.round(macFullscreenCollapsedBox.x) === 84 && Math.round(macFullscreenCollapsedBox.y) === 11,
    `macOS fullscreen collapsed topbar button must sit at (84, 11): ${JSON.stringify(macFullscreenCollapsedBox)}`)
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('[data-shell-overlay]').parentElement).getPropertyValue('--dsh-frame-leading-clearance').trim()), '120px')
  await expand()
  await settleLayout(1280, false)
  assert.equal(await topbarRestartHost.getAttribute('data-placement'), 'sidebar')
  const [fsCollapseBox, macFullscreenExpandedBox] = await Promise.all([collapse.boundingBox(), topbarRestart.boundingBox()])
  assert.ok(fsCollapseBox && macFullscreenExpandedBox && Math.round(macFullscreenExpandedBox.x) === 48
    && Math.abs((macFullscreenExpandedBox.x - (fsCollapseBox.x + fsCollapseBox.width)) - 8) <= 1,
    `macOS fullscreen expanded topbar button must sit at x=48 (8px right of collapse toggle): ${JSON.stringify({ fsCollapseBox, macFullscreenExpandedBox })}`)
  await topbarRestart.click()
  await topbarMenu.waitFor({ state: 'visible' })
  const [fsTriggerBox, fsMenuBox] = await Promise.all([topbarRestart.boundingBox(), topbarMenu.boundingBox()])
  assert.ok(fsTriggerBox && fsMenuBox && Math.abs(fsMenuBox.x - fsTriggerBox.x) <= 2,
    `macOS fullscreen expanded topbar restart menu must open start-aligned: ${JSON.stringify({ fsTriggerBox, fsMenuBox })}`)
  await topbarMenu.press('Escape')
  await topbarMenu.waitFor({ state: 'detached' })
  await page.evaluate(() => { delete document.documentElement.dataset.fullscreen })
  const [afterFsCollapseBox, afterFsBox] = await Promise.all([collapse.boundingBox(), topbarRestart.boundingBox()])
  assert.ok(afterFsCollapseBox && afterFsBox
    && Math.abs((afterFsCollapseBox.x - (afterFsBox.x + afterFsBox.width)) - 8) <= 1,
    `Exiting fullscreen must restore topbar button 8px to the left of the collapse toggle: ${JSON.stringify({ afterFsCollapseBox, afterFsBox })}`)

  const expandRight = page.getByRole('button', { name: /^(打开右侧边栏|Open right sidebar)$/ })
  await expandRight.click()
  const paneStrip = page.locator('[data-dockkit-strip][data-window-drag]')
  await paneStrip.waitFor()
  await checkRowAboveScroller(paneStrip, '[data-dockkit-content][data-dockkit-pane] > :not(:first-child) > *')
  const collapseRight = page.getByRole('button', { name: /^(收起右侧边栏|Collapse right sidebar)$/ })
  await collapseRight.click()
  await verifySidebarBrowser(page, nativeBrowser, screenshots)

  // Other platforms retain their own native chrome; no macOS drag region leaks through.
  for (const platform of ['win32', 'linux']) {
    await page.evaluate(value => { document.documentElement.dataset.platform = value }, platform)
    assert.notEqual(await dragRegion(), 'drag')
    await reopen.waitFor({ state: 'hidden' })
  }
  const linuxTopbarBox = await topbarRestart.boundingBox()
  assert.ok(linuxTopbarBox && linuxTopbarBox.x > 1200 && Math.round(linuxTopbarBox.y) === 11,
    `Linux topbar restart must sit at the top-right corner: ${JSON.stringify(linuxTopbarBox)}`)
  // Simulated Windows titlebar places the topbar restart control inside the 40px caption strip, clear of native caption buttons.
  await page.evaluate(() => {
    document.documentElement.dataset.platform = 'win32'
    document.documentElement.dataset.windowsTitlebar = ''
    document.documentElement.style.setProperty('--dsh-windows-titlebar-height', '40px')
  })
  const windowsTopbarBox = await topbarRestart.boundingBox()
  assert.ok(windowsTopbarBox && windowsTopbarBox.y >= 0 && windowsTopbarBox.y + windowsTopbarBox.height <= 40
    && windowsTopbarBox.x + windowsTopbarBox.width <= 1280 - 138,
    `Windows titlebar restart must stay inside the 40px caption bar before native window controls: ${JSON.stringify(windowsTopbarBox)}`)
  await page.screenshot({ path: join(screenshots, 'topbar-restart-windows.png'), animations: 'disabled' })
  await page.evaluate(() => {
    delete document.documentElement.dataset.windowsTitlebar
    document.documentElement.style.removeProperty('--dsh-windows-titlebar-height')
    document.documentElement.dataset.platform = 'darwin'
  })
  await openSettingsPanel()
  // Native shortcuts appear on every official Settings section, like the original Desktop.
  const actions = page.locator('.dshDesktopNativeActions[data-placement="settings"]')
  await actions.getByRole('button', { name: /^(打开 DSH 终端|Open DSH Terminal)$/ }).click()
  assert.equal(controlCommands.at(-1).type, 'terminal')
  const restartOptions = actions.getByRole('button', { name: /^(重启|Restart)$/ })
  await restartOptions.click()
  await actions.getByRole('menu').press('Escape')
  assert.equal(await actions.getByRole('menu').count(), 0)
  assert.equal(await restartOptions.evaluate(element => element === document.activeElement), true)
  await restartOptions.press('ArrowDown')
  await actions.getByRole('menuitem', { name: /^(重启到恢复模式|Restart in Recovery Mode)$/ }).click()
  assert.equal(controlCommands.at(-1).type, 'restart-recovery')
  // The navigation row shows the Desktop display glyph instead of the settings gear, through the settings shell's
  // icon slot where the release has one and through the shell's Yarn patch otherwise.
  assert.equal(await page.getByRole('button', { name: /^(桌面设置|Desktop settings)$/ }).locator('svg rect[width="13"][height="9"]').count(), 1)
  await page.getByRole('button', { name: /^(桌面设置|Desktop settings)$/ }).click()
  const settings = page.locator('[data-next-desktop-settings]')
  await settings.getByRole('heading', { name: /^(DSH Desktop Beta 设置|DSH Desktop Beta settings)$/ }).waitFor()
  // Four tabs group the page and General opens first; a hidden tab stays mounted, and only one panel shows.
  const settingsTabs = settings.getByRole('tablist', { name: '桌面设置分类' })
  assert.deepEqual(await settingsTabs.getByRole('tab').allTextContents(), ['通用', 'Profile 与数据', '浏览器与局域网', '诊断与恢复'])
  assert.equal(await settingsTabs.getByRole('tab', { selected: true }).textContent(), '通用')
  const openSettingsTab = async name => {
    await settingsTabs.getByRole('tab', { name, exact: true }).click()
    await settings.getByRole('tabpanel', { name, exact: true }).waitFor()
    assert.equal(await settings.getByRole('tabpanel').count(), 1)
  }
  await openSettingsTab('浏览器与局域网')
  assert.equal(await settings.locator('[data-desktop-settings-tab="general"] [data-next-app-icon]').count(), 1)
  const pluginNotice = settings.locator('[data-next-plugin-settings-notice]')
  await pluginNotice.getByText('插件市场和远程桌面与连接设置已移至插件页面。', { exact: true }).waitFor()
  await pluginNotice.scrollIntoViewIfNeeded()
  await page.screenshot({ path: join(screenshots, 'desktop-plugin-settings-notice.png'), animations: 'disabled' })
  await pluginNotice.getByRole('button', { name: /^(前往插件页面|Go to Plugins)$/ }).click()
  await page.getByRole('dialog', { name: /^(设置|Settings)$/ }).waitFor({ state: 'hidden' })
  await page.locator('[data-plugin-panel]').waitFor({ state: 'visible' })
  await controls.waitFor({ state: 'visible' })
  assert.equal(await context.pages().length, 1, 'Leaving Settings for Plugins must reuse the main window')
  await openSettingsPanel()
  await page.getByRole('button', { name: /^(桌面设置|Desktop settings)$/ }).click()
  await settings.getByRole('heading', { name: /^(DSH Desktop Beta 设置|DSH Desktop Beta settings)$/ }).waitFor()
  assert.equal(await settings.locator('nav').count(), 0)
  assert.equal(await settingsTabs.getByRole('tab', { selected: true }).textContent(), '通用')
  // The app icon leads the window appearance rows; a choice is saved and shown at once, by keyboard too.
  const appIcon = settings.locator('[data-next-app-icon]')
  const checkedIcon = () => page.evaluate(() => document.querySelector('[data-next-app-icon] [role="radio"][aria-checked="true"]')?.textContent)
  await appIcon.getByText('应用图标', { exact: true }).waitFor()
  assert.equal(await appIcon.evaluate(row => row.nextElementSibling?.matches('[data-desktop-material-row]')), true)
  assert.equal(await appIcon.locator('img').evaluateAll(images => images.length === 2 && images.every(image => image.complete && image.naturalWidth > 0)), true)
  assert.equal(await checkedIcon(), '默认')
  await appIcon.getByRole('radio', { name: '经典', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('[data-next-app-icon] [role="radio"][aria-checked="true"]')?.textContent === '经典')
  assert.deepEqual(controlCommands.at(-1), { type: 'app-icon', appIcon: 'classic' })
  assert.equal(controlState.preferences.appIcon, 'classic')
  await appIcon.scrollIntoViewIfNeeded()
  await page.screenshot({ path: join(screenshots, 'desktop-app-icon.png'), animations: 'disabled' })
  await appIcon.getByRole('radio', { name: '经典', exact: true }).press('ArrowLeft')
  await page.waitForFunction(() => document.querySelector('[data-next-app-icon] [role="radio"][aria-checked="true"]')?.textContent === '默认')
  assert.deepEqual(controlCommands.at(-1), { type: 'app-icon', appIcon: 'default' })
  controlState.safeMode = true
  await page.waitForFunction(() => [...document.querySelectorAll('[data-next-app-icon] [role="radio"]')].every(button => button.disabled))
  await appIcon.getByText('安全模式固定使用默认图标。', { exact: true }).waitFor()
  controlState.safeMode = false
  await page.waitForFunction(() => [...document.querySelectorAll('[data-next-app-icon] [role="radio"]')].every(button => !button.disabled))
  assert.equal(await checkedIcon(), '默认')
  const updateSection = settings.locator('[data-next-updates]')
  const releaseNotes = updateSection.getByRole('link', { name: /^(更新公告|Release notes)$/ })
  assert.equal(await releaseNotes.getAttribute('href'), `https://github.com/anywhere-labs/dsh-desktop/releases/tag/v${controlState.version}`)
  assert.equal(await releaseNotes.getAttribute('target'), '_blank')
  assert.equal(await releaseNotes.getAttribute('rel'), 'noopener noreferrer')
  await updateSection.getByRole('button', { name: /检查更新|Check for updates/ }).click()
  assert.equal(controlCommands.at(-1).type, 'check-updates')
  controlState.updates = { phase: 'downloading', version: '2.0.20-beta.2', installable: true, received: 50, total: 100 }
  await updateSection.getByText(/正在下载更新 50%|Downloading update 50%/).waitFor()
  assert.equal(await updateSection.locator('progress').getAttribute('value'), '50')
  assert.equal(await releaseNotes.getAttribute('href'), `https://github.com/anywhere-labs/dsh-desktop/releases/tag/v${controlState.updates.version}`)
  await updateSection.scrollIntoViewIfNeeded()
  await page.screenshot({ path: join(screenshots, 'desktop-update-progress.png'), animations: 'disabled' })
  controlState.updates = { phase: 'ready', version: '2.0.20-beta.2', installable: true }
  await updateSection.getByRole('button', { name: /安装并重启|Install and restart/ }).click()
  assert.equal(controlCommands.at(-1).type, 'install-update')
  controlState.updates = { phase: 'idle', installable: true }
  // The setup wizard has its own row in General, between system permissions and app updates.
  const setupWizardRow = settings.locator('[data-next-setup-wizard]')
  const setupWizard = setupWizardRow.getByRole('button', { name: /^(重新打开|Reopen)$/ })
  await setupWizardRow.getByRole('heading', { name: /^(设置向导|Setup wizard)$/ }).waitFor()
  assert.equal(await setupWizardRow.evaluate(row => row.previousElementSibling?.getAttribute('aria-label') === '系统权限'
    && row.nextElementSibling?.matches('[data-next-updates]')), true)
  await setupWizard.click()
  assert.equal(controlCommands.at(-1).type, 'restart-onboarding')
  await page.waitForFunction(() => document.querySelector('[data-next-setup-wizard] button')?.disabled === false)
  controlState.safeMode = true
  await page.waitForFunction(() => document.querySelector('[data-next-setup-wizard] button')?.disabled === true)
  controlState.safeMode = false
  await page.waitForFunction(() => document.querySelector('[data-next-setup-wizard] button')?.disabled === false)
  await setupWizardRow.scrollIntoViewIfNeeded()
  await page.screenshot({ path: join(screenshots, 'desktop-setup-wizard-entry.png'), animations: 'disabled' })
  // Profiles & data: the data directory follows the Profile list, above the folder buttons,
  // with the recovery assistant's switch and a backup before any reset.
  await openSettingsTab('Profile 与数据')
  assert.equal(await settings.getByRole('radio', { name: /^broken/ }).getAttribute('aria-disabled'), 'true')
  // Profile cards use the official settings card material in both themes; the current Profile takes the selected
  // fill and border.
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme })
    await page.waitForFunction(dark => document.body.hasAttribute('data-ds-dark-theme') === dark, colorScheme === 'dark')
    // The cards fade between themes; read their colors once the transitions end.
    await page.waitForFunction(() => [...document.querySelectorAll('[data-desktop-settings-tab="profiles"] .dshDesktopSettingsChoice')]
      .every(card => card.getAnimations().length === 0))
    const profileCards = await settings.locator('[data-desktop-settings-tab="profiles"]').evaluate(panel => {
      const resolve = (property, value) => {
        const probe = document.createElement('span')
        probe.style.setProperty(property, value)
        panel.append(probe)
        const resolved = getComputedStyle(probe).getPropertyValue(property)
        probe.remove()
        return resolved
      }
      const group = panel.querySelector('section[aria-labelledby="dsh-desktop-profile-title"]')
      const card = group.querySelector(':scope > .dshDesktopSettingsCard')
      const style = getComputedStyle(card)
      const cards = [...panel.querySelectorAll('.dshDesktopSettingsChoice')]
      const selected = getComputedStyle(cards.find(card => card.dataset.selected === 'true'))
      const other = getComputedStyle(cards.find(card => card.dataset.selected !== 'true' && card.getAttribute('aria-disabled') !== 'true'))
      return {
        grouped: card.contains(cards[0]) && !card.contains(group.querySelector('h3')),
        groupMaterial: style.backgroundColor === resolve('background-color', 'var(--dsw-alias-settings-card-fill)')
          && style.borderTopStyle === 'solid'
          && style.borderTopColor === resolve('border-top-color', 'var(--dsw-alias-settings-card-stroke)')
          && style.borderTopLeftRadius === resolve('border-top-left-radius', 'var(--dsw-radius-xl)'),
        fill: other.backgroundColor === resolve('background-color', 'var(--dsw-alias-settings-card-fill)'),
        stroke: other.borderTopColor === resolve('border-top-color', 'var(--dsw-alias-settings-card-stroke)'),
        selectedFill: selected.backgroundColor === resolve('background-color', 'var(--dsw-alias-bg-module-platform)'),
        selectedBorder: selected.borderTopColor === resolve('border-top-color', 'var(--dsw-alias-border-selected)'),
        radius: selected.borderTopLeftRadius === resolve('border-top-left-radius', 'var(--dsw-radius-xl)'),
      }
    })
    assert.deepEqual(profileCards, { grouped: true, groupMaterial: true, fill: true, stroke: true, selectedFill: true, selectedBorder: true, radius: true }, colorScheme)
    await settings.locator('#dsh-desktop-profile-title').scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(screenshots, `desktop-profiles-${colorScheme}.png`), animations: 'disabled' })
  }
  const dataDirectory = settings.locator('[data-next-data-directory]')
  await dataDirectory.locator('code').getByText('[temporary test home]', { exact: true }).waitFor()
  await dataDirectory.getByText('应用内选择', { exact: true }).waitFor()
  await dataDirectory.getByText('应用内选择优先于 DSH_DESKTOP_NEXT_HOME。如需重置当前数据目录，请先备份，再到恢复助手中操作。', { exact: true }).waitFor()
  assert.equal(await dataDirectory.evaluate(row => row.closest('section')?.previousElementSibling?.getAttribute('aria-labelledby') === 'dsh-desktop-profile-title'
    && row.nextElementSibling?.classList.contains('dshDesktopSettingsToolActions')), true)
  await dataDirectory.getByRole('button', { name: /^(切换|Change)$/ }).click()
  await dataDirectory.locator('[data-next-data-directory-input]').waitFor()
  await settings.locator('[data-next-data-directory-apply]').click()
  await page.waitForFunction(() => document.querySelector('[data-next-data-directory-editor]') === null)
  assert.deepEqual(controlCommands.at(-1), { type: 'change-data-directory', path: '[temporary test home]' })
  await dataDirectory.getByRole('button', { name: /^(备份|Back up)$/ }).click()
  assert.equal(controlCommands.at(-1).type, 'backup-data-directory')
  await settings.getByRole('button', { name: /^(打开 Profile 目录|Open Profile directory)$/ }).click()
  assert.equal(controlCommands.at(-1).type, 'open-profile')
  await dataDirectory.scrollIntoViewIfNeeded()
  await page.screenshot({ path: join(screenshots, 'desktop-data-directory.png'), animations: 'disabled' })
  controlState.safeMode = true
  await page.waitForFunction(() => [...document.querySelectorAll('[data-next-data-directory] button')].every(button => button.disabled))
  controlState.safeMode = false
  controlState.dataDirectory = { source: 'environment', environmentHome: '[temporary test home]' }
  await dataDirectory.getByText('DSH_DESKTOP_NEXT_HOME', { exact: true }).waitFor()
  assert.equal(await dataDirectory.getByText(/优先于/).count(), 0)
  await page.waitForFunction(() => [...document.querySelectorAll('[data-next-data-directory] button')].every(button => !button.disabled))
  // Diagnostics: logging and developer tools, then the Host startup limit (#1569): the presets,
  // a limit saved outside them, and Safe Mode's fixed one.
  await openSettingsTab('诊断与恢复')
  await settings.getByRole('button', { name: /^(打开日志目录|Open log directory)$/ }).click()
  assert.equal(controlCommands.at(-1).type, 'open-logs')
  const startupLimit = settings.locator('[data-next-startup-limit]')
  const startupLimitValue = () => page.evaluate(() => document.querySelector('[data-next-startup-limit] .dshDesktopSettingsSelect')?.textContent)
  assert.equal(await startupLimitValue(), '120 秒（默认）')
  await startupLimit.getByText('插件服务（Host）启动时限', { exact: true }).waitFor()
  assert.equal(await startupLimit.getByText(/官方/).count(), 0)
  await startupLimit.getByRole('button', { name: /^(插件服务（Host）启动时限|Plugin service \(Host\) startup limit)$/ }).click()
  await page.getByRole('menu').getByRole('menuitem', { name: '不限时', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('[data-next-startup-limit] .dshDesktopSettingsSelect')?.textContent === '不限时')
  await page.waitForFunction(() => !document.querySelector('[data-next-startup-limit] .dshDesktopSettingsSelect')?.disabled)
  assert.equal(controlCommands.filter(command => command.type === 'preferences').at(-1).preferences.hostStartupTimeout, 'none')
  controlState.preferences = { ...controlState.preferences, hostStartupTimeout: 200 }
  await page.waitForFunction(() => document.querySelector('[data-next-startup-limit] .dshDesktopSettingsSelect')?.textContent === '200 秒')
  controlState.safeMode = true
  await page.waitForFunction(() => document.querySelector('[data-next-startup-limit] .dshDesktopSettingsSelect')?.disabled === true)
  await startupLimit.getByText('安全模式固定使用 60 秒。', { exact: true }).waitFor()
  controlState.safeMode = false
  await page.waitForFunction(() => document.querySelector('[data-next-startup-limit] .dshDesktopSettingsSelect')?.disabled === false)
  await startupLimit.scrollIntoViewIfNeeded()
  await page.screenshot({ path: join(screenshots, 'desktop-startup-limit.png'), animations: 'disabled' })
  assert.equal(await settings.getByRole('radio', { name: /增强模式|扩展模式|Advanced mode|Extended mode/ }).count(), 0)
  assert.equal(await settings.locator('#dsh-desktop-market-title, #dsh-desktop-aa-title').count(), 0)
  await openSettingsTab('通用')
  const topbarRestartToggle = settings.getByRole('switch', { name: /在顶部栏显示重载与重启按钮|Show reload and restart button in top bar/ })
  assert.equal(await topbarRestartToggle.isChecked(), true)
  assert.equal(await page.locator('[data-desktop-topbar-restart]').count(), 1)
  await topbarRestartToggle.scrollIntoViewIfNeeded()
  await page.screenshot({ path: join(screenshots, 'desktop-topbar-restart-setting.png'), animations: 'disabled' })
  await topbarRestartToggle.click()
  await settings.getByRole('switch', { name: /在顶部栏显示重载与重启按钮|Show reload and restart button in top bar/, checked: false }).waitFor()
  assert.ok(controlCommands.some(command => command.type === 'preferences' && command.preferences.topbarRestart === false))
  await page.locator('[data-desktop-topbar-restart]').waitFor({ state: 'detached' })
  await topbarRestartToggle.click()
  await settings.getByRole('switch', { name: /在顶部栏显示重载与重启按钮|Show reload and restart button in top bar/, checked: true }).waitFor()
  await page.locator('[data-desktop-topbar-restart]').waitFor({ state: 'visible' })
  assert.equal(await page.locator('[data-desktop-topbar-restart]').getAttribute('data-placement'), 'sidebar',
    'Re-enabling topbar restart on macOS expanded sidebar must restore sidebar top-strip docking')
  const closeToTray = settings.getByRole('switch', { name: /关闭窗口后保持后台运行|Keep running after closing the window/ })
  assert.equal(await closeToTray.isChecked(), true)
  await closeToTray.click()
  await settings.getByRole('switch', { name: /关闭窗口后保持后台运行|Keep running after closing the window/, checked: false }).waitFor()
  assert.ok(controlCommands.some(command => command.type === 'preferences' && !command.preferences.closeToTray))
  assert.equal(await settings.getByRole('heading', { name: /^(端口设置|Port settings)$/ }).count(), 0)
  assert.equal(await settings.getByRole('spinbutton').count(), 0)
  const notifications = settings.getByRole('switch', { name: /启用桌面通知|Enable Desktop notifications/ })
  const notificationsExpander = settings.locator('[aria-labelledby="dsh-desktop-notifications-title"] .dshDesktopSettingsExpander')
  assert.equal(await notificationsExpander.getAttribute('aria-expanded'), 'false')
  assert.equal(await settings.getByRole('switch', { name: /本轮任务完成|Current turn completed/ }).count(), 0)
  await notificationsExpander.click()
  assert.equal(await notificationsExpander.getAttribute('aria-expanded'), 'true')
  assert.equal(await settings.getByRole('switch', { name: /后台任务|Background job/ }).count(), 0)
  const permissions = settings.getByRole('region', { name: /系统权限|System permissions/ })
  await permissions.getByRole('button', { name: /^(授权设置|Permissions)$/ }).click()
  const permissionSettings = page.getByRole('dialog', { name: /^(系统权限|System permissions)$/ })
  const microphone = permissionSettings.getByRole('group', { name: /麦克风|Microphone/ })
  await microphone.getByRole('button', { name: /请求授权|Request access/ }).waitFor()
  await page.screenshot({ path: join(screenshots, 'desktop-permissions.png'), animations: 'disabled' })
  assert.ok(permissionActions.every(item => item.action === 'query'), 'Rendering settings must never prompt for permissions')
  await microphone.getByRole('button', { name: /请求授权|Request access/ }).click()
  await microphone.getByText(/已允许|Allowed/).waitFor()
  const screen = permissionSettings.getByRole('group', { name: /屏幕录制|Screen recording/ })
  await screen.getByRole('button', { name: /打开系统设置|Open system settings/ }).click()
  assert.ok(permissionActions.some(item => item.action === 'openSettings' && item.permission === 'screen'))
  await screen.getByText(/未授权|Not granted/).waitFor()
  await permissionSettings.getByRole('button', { name: /^(关闭|Close)$/ }).click()
  await notifications.click()
  await page.waitForFunction(() => document.querySelector('[aria-labelledby="dsh-desktop-notifications-title"] [role="switch"]')?.getAttribute('aria-checked') === 'false')
  assert.equal(await settings.getByRole('switch', { name: /本轮任务完成|Current turn completed/ }).isDisabled(), true)
  assert.ok(controlCommands.some(command => command.type === 'preferences' && !command.preferences.notifications && !command.preferences.closeToTray))
  rejectPreference = true
  await closeToTray.click()
  await settings.getByText('Fixture: preference save rejected').waitFor()
  assert.equal(await closeToTray.isChecked(), false)
  controlState.platform = 'win32'
  await settings.locator('[data-desktop-material-row]').waitFor({ state: 'detached' })
  // Windows offers no window material, so the material selector disappears entirely.
  assert.equal(await settings.locator('[data-desktop-material-row]').count(), 0)
  controlState.platform = 'linux'
  await actions.getByRole('button', { name: /打开 DSH 终端|Open DSH Terminal/ }).waitFor({ state: 'hidden' })
  controlState.platform = 'darwin'
  await actions.getByRole('button', { name: /打开 DSH 终端|Open DSH Terminal/ }).waitFor({ state: 'visible' })
  // Each local/LAN login link has its own row and native open/copy target.
  await openSettingsTab('浏览器与局域网')
  const webSettings = settings.locator('section[aria-labelledby="dsh-desktop-web-title"]')
  const browserAccess = webSettings.getByRole('switch', { name: /允许在浏览器中打开|Allow opening this Profile in a browser/ })
  const lanAccess = webSettings.getByRole('switch', { name: /局域网访问|Local-network access/ })
  const loginRows = webSettings.locator('.dshDesktopSettingsUrlRow')
  const exportCa = webSettings.getByRole('button', { name: /导出 CA 证书|Export CA certificate/ })
  assert.equal(await loginRows.count(), 0)
  assert.equal(await settings.getByRole('button', { name: /复制本机登录链接|Copy local login link|复制局域网登录链接|Copy LAN login link/ }).count(), 0)
  await browserAccess.click()
  await loginRows.first().waitFor()
  assert.equal(await loginRows.count(), 1)
  assert.equal(await exportCa.count(), 0)
  await lanAccess.click()
  await loginRows.nth(2).waitFor()
  assert.equal(await loginRows.count(), 3)
  for (const [index, url] of [browserLinks().localUrl, ...browserLinks().lanUrls].entries()) {
    const row = loginRows.nth(index)
    const link = row.getByRole('link')
    assert.equal(await link.textContent(), url)
    assert.equal(await link.getAttribute('href'), url)
    await row.getByRole('button', { name: /复制地址|Copy address/ }).click()
    await row.locator('button[title="已复制"], button[title="Copied"]').waitFor()
    assert.deepEqual(controlCommands.at(-1), { type: 'copy-browser-url', url })
    await link.click()
    assert.deepEqual(controlCommands.at(-1), { type: 'open-browser-url', url })
  }
  await exportCa.click()
  assert.deepEqual(controlCommands.at(-1), { type: 'export-ca' })
  await page.waitForFunction(() => !document.querySelector('.dshDesktopSettingsUrlCopy[title="已复制"], .dshDesktopSettingsUrlCopy[title="Copied"]'))
  await settings.getByRole('heading').first().scrollIntoViewIfNeeded()
  await page.screenshot({ path: join(screenshots, 'desktop-settings.png'), animations: 'disabled' })
  await webSettings.evaluate(element => element.scrollIntoView({ block: 'start' }))
  await page.screenshot({ path: join(screenshots, 'desktop-access-settings.png'), animations: 'disabled' })
  await lanAccess.click()
  await loginRows.nth(1).waitFor({ state: 'hidden' })
  assert.equal(await exportCa.count(), 0)
  assert.equal(await loginRows.count(), 1)
  await browserAccess.click()
  await loginRows.first().waitFor({ state: 'hidden' })
  await openSettingsTab('通用')
  await settings.locator('#dsh-desktop-notifications-title').scrollIntoViewIfNeeded()
  await page.screenshot({ path: join(screenshots, 'desktop-notification-settings.png'), animations: 'disabled' })
  await openSettingsTab('Profile 与数据')
  await settings.getByRole('radio', { name: /^work/ }).click()
  await page.waitForFunction(() => [...document.querySelectorAll('[role="radio"]')].some(el => el.textContent.startsWith('work') && el.getAttribute('aria-checked') === 'true'))
  assert.deepEqual(controlCommands.at(-1), { type: 'switch', name: 'work' })

  // Render the existing Desktop Recovery/Profile pages without a Host.
  recoveryPage = await context.newPage()
  const recoveryErrors = []
  recoveryPage.on('pageerror', error => { recoveryErrors.push(error.message); diagnostics.push('Recovery: ' + error.message) })
  recoveryPage.on('console', message => { if (message.type() === 'error') diagnostics.push('Recovery: ' + message.text()) })
  controlState.phase = 'error'; controlState.failure = 'Fixture: invalid Profile manifest <script>unsafe()</script>'
  const failureReport = 'dsh-plugin-desktop-beta-failure-2026-10-29T10-30-00-000Z-host-boot.log'
  controlState.failureReport = { status: 'saved', file: '/fixture/logs/' + failureReport }
  controlState.recovery.repairBackup = { id: 'fixture-repair', created: new Date().toISOString(), fileCount: 2, totalBytes: 96 }
  await recoveryPage.route('http://next-recovery.test/**', async route => {
    const response = await serveWebDocument(new Request(route.request().url()), join(root, 'lib/native-ui'), false)
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) })
  })
  await recoveryPage.goto('http://next-recovery.test/?locale=zh&platform=darwin&frame=true#recovery')
  await recoveryPage.getByRole('tab', { name: '快速恢复' }).waitFor()
  assert.equal(await recoveryPage.getByText(controlState.failure, { exact: true }).textContent(), controlState.failure)
  assert.equal(await recoveryPage.locator('pre script').count(), 0)
  assert.equal(await recoveryPage.getByRole('tab').count(), 6)
  await recoveryPage.getByRole('link', { name: '退出并重启', exact: true }).click()
  assert.deepEqual(controlCommands.at(-1), { type: 'recovery-action', action: 'restart' })
  await recoveryPage.getByRole('link', { name: '进入安全模式', exact: true }).click()
  assert.equal(controlCommands.at(-1).type, 'safe-mode')
  // The quick tab repairs the Profile and reveals the report saved for this failure.
  await recoveryPage.getByText(`本次故障已保存为 ${failureReport}，反馈问题时可作为附件。分享前请检查其中的本机路径和插件输出。`, { exact: true }).waitFor()
  await recoveryPage.locator('a[href*="show-failure-report"]').click()
  assert.deepEqual(controlCommands.at(-1), { type: 'recovery-action', action: 'show-failure-report' })
  await recoveryPage.getByRole('link', { name: '备份并修复', exact: true }).click()
  assert.deepEqual(controlCommands.at(-1), { type: 'recover' })
  // A repair is undone from the same tab by restoring the backup it made.
  await recoveryPage.getByRole('link', { name: '恢复修复前的配置', exact: true }).click()
  assert.deepEqual(controlCommands.at(-1), { type: 'recovery-action', action: 'preview-checkpoint', id: 'fixture-repair' })
  await recoveryPage.screenshot({ path: join(screenshots, 'recovery-assistant.png'), animations: 'disabled', fullPage: true })
  await recoveryPage.getByRole('tab', { name: /插件/ }).click()
  await recoveryPage.locator('a[href*="preview-uninstall"]').click()
  assert.deepEqual(controlCommands.at(-1), { type: 'recovery-action', action: 'preview-uninstall', id: 'fixture-plugin' })
  await recoveryPage.getByRole('tab', { name: /回滚/ }).click()
  await recoveryPage.locator('a[href*="preview-checkpoint"]').click()
  assert.deepEqual(controlCommands.at(-1), { type: 'recovery-action', action: 'preview-checkpoint', id: 'fixture-checkpoint' })
  await recoveryPage.locator('[data-sonner-toast]').getByText('检查点已恢复', { exact: true }).waitFor()
  await recoveryPage.getByText('配置和所需插件依赖已恢复。请点击“退出并重启”使恢复生效。', { exact: true }).waitFor()
  await recoveryPage.getByRole('tab', { name: /数据/ }).click()
  await recoveryPage.locator('a[href*="begin-change-data-directory"]').click()
  await recoveryPage.locator('#data-directory-path').waitFor()
  await recoveryPage.getByRole('button', { name: /^(更改目录并重启|Change and restart)$/ }).click()
  assert.deepEqual(controlCommands.at(-1), { type: 'recovery-action', action: 'apply-data-directory', path: '[temporary test home]' })
  await recoveryPage.getByRole('tab', { name: /诊断/ }).click()
  await recoveryPage.locator('a[href*="open-profile-manifest"]').click()
  assert.deepEqual(controlCommands.at(-1), { type: 'recovery-action', action: 'open-profile-manifest' })
  await recoveryPage.getByRole('link', { name: /保存诊断|导出诊断/ }).click()
  assert.equal(controlCommands.at(-1).type, 'diagnostics')
  // Long text scrolls with the window's own thin scrollbar, not the platform one (the diagnostics log here).
  const fixtureLogs = controlState.logs
  controlState.logs = Array.from({ length: 200 }, (_, index) => `fixture log line ${String(index)}`).join('\n')
  const logView = recoveryPage.getByRole('tabpanel').locator('pre', { hasText: 'fixture log line 199' }).locator('xpath=ancestor::*[@data-slot="scroll-area-viewport"][1]')
  await logView.waitFor()
  assert.deepEqual(await logView.evaluate(view => ({ bounded: view.clientHeight <= 256 && view.scrollHeight > view.clientHeight,
    thumb: view.parentElement?.querySelector('[data-slot="scroll-area-thumb"]') !== null })), { bounded: true, thumb: true })
  await logView.scrollIntoViewIfNeeded()
  await recoveryPage.screenshot({ path: join(screenshots, 'recovery-diagnostics-log.png'), animations: 'disabled' })
  controlState.logs = fixtureLogs
  await recoveryPage.getByRole('tabpanel').locator('pre', { hasText: 'fixture log line 199' }).waitFor({ state: 'detached' })
  assert.equal(await recoveryPage.locator('pre').evaluateAll(blocks => blocks.every(block => block.closest('[data-slot="scroll-area-viewport"]') !== null
    && getComputedStyle(block).overflowY === 'visible')), true)
  // The original environment's Host startup limit sits on the quick recovery tab, after Safe Mode (#1569).
  assert.equal(await recoveryPage.locator('[data-next-startup-limit]').count(), 0)
  controlState.hostStartupTimeout = 200
  await recoveryPage.getByRole('tab', { name: '快速恢复' }).click()
  const recoveryLimit = recoveryPage.locator('[data-next-startup-limit]')
  await recoveryLimit.getByRole('heading', { name: '插件服务（Host）启动时限' }).waitFor()
  await recoveryLimit.getByText('200 秒', { exact: true }).waitFor()
  assert.equal(await recoveryLimit.getByRole('link').count(), 6)
  assert.equal(await recoveryLimit.getByText(/官方/).count(), 0)
  // Screenshots come before the clicks: a click's own state refresh then never overlaps a capture.
  await recoveryLimit.scrollIntoViewIfNeeded()
  await recoveryPage.screenshot({ path: join(screenshots, 'recovery-startup-limit.png'), animations: 'disabled' })
  await recoveryLimit.getByRole('link', { name: '不限时', exact: true }).click()
  assert.deepEqual(controlCommands.at(-1), { type: 'recovery-action', action: 'host-startup-timeout', id: 'none' })
  // A start that ran out of time adds what it was still loading to the same card (#1617).
  controlState.failureTimeout = { seconds: 60, pending: [{ id: 'magpie-mcp-deepwiki', name: '@deepseek-ai/dsh-mcp-client', phase: 'starting', waitedMs: 46_700 }] }
  await recoveryLimit.getByText('这次启动在 60 秒内没有就绪，仍在加载 magpie-mcp-deepwiki。可以延长时限后点击“退出并重启”，也可以在“插件管理”页停用拖慢启动的插件。', { exact: true }).waitFor()
  await recoveryLimit.scrollIntoViewIfNeeded()
  await recoveryPage.screenshot({ path: join(screenshots, 'recovery-startup-timeout.png'), animations: 'disabled' })
  await recoveryLimit.getByRole('link', { name: '180 秒', exact: true }).click()
  assert.deepEqual(controlCommands.at(-1), { type: 'recovery-action', action: 'host-startup-timeout', id: '180' })
  delete controlState.failureTimeout
  await recoveryLimit.locator('[data-next-startup-timeout]').waitFor({ state: 'detached' })
  // An action that failed after the reason, such as from the tray, appears beside it without replacing it.
  controlState.actionFailure = 'Fixture: the terminal could not open'
  await recoveryPage.locator('[data-sonner-toast]').getByText('操作未完成', { exact: true }).waitFor()
  await recoveryPage.getByText(controlState.actionFailure, { exact: true }).waitFor()
  assert.equal(await recoveryPage.getByText(controlState.failure, { exact: true }).textContent(), controlState.failure)
  delete controlState.actionFailure
  assert.deepEqual(recoveryErrors, [])
  await recoveryPage.goto('http://next-recovery.test/?locale=zh&platform=darwin&frame=true#create-profile')
  await recoveryPage.locator('#profile-name').waitFor()
  assert.equal(await recoveryPage.locator('#profile-name').evaluate(element => element === document.activeElement), true)
  await recoveryPage.locator('#profile-name').fill('from-tray')
  await recoveryPage.getByRole('button', { name: /创建/ }).click()
  await recoveryPage.waitForFunction(() => document.querySelector('#profile-name')?.disabled === false)
  assert.deepEqual(controlCommands.slice(-3), [{ type: 'create', name: 'from-tray' }, { type: 'switch', name: 'from-tray' }, { type: 'close-controls' }])
  await recoveryPage.goto('http://next-recovery.test/?locale=zh&platform=darwin&frame=true#profiles')
  await recoveryPage.getByRole('heading', { name: '可用 Profile', exact: true }).first().waitFor()
  await recoveryPage.screenshot({ path: join(screenshots, 'profile-selector.png'), animations: 'disabled' })
  assert.deepEqual(recoveryErrors, [])
  await recoveryPage.close()
  controlState.safeMode = true
  // Real Host HMR reconciliation followed by a document reload must refresh injections cleanly.
  const hotReload = await host.hotReload()
  assert.deepEqual(hotReload, { applied: true, warnings: [], pendingCount: 0 }, `Host HMR reconciliation must succeed cleanly: ${JSON.stringify(hotReload)}`)
  // A reload re-runs the Desktop boot contract, which must pick up the Host's current boot table.
  await page.reload()
  await page.waitForFunction(() => globalThis.__NEXT_TEST_BOOT__.rendererStatus === 'healthy')
  await page.locator('.dshNextSafeModeNotice').waitFor({ state: 'visible' })
  assert.equal(await page.evaluate(() => globalThis.__NEXT_TEST_BOOT__.calls), 1)
  // 0.1.7 ships a default model and remembers the dismissal, so the reloaded document usually has
  // no credential step left; older cores show one again and it has to be cleared before the notice.
  await page.getByRole('button', { name: /^(稍后配置|Configure later)$/ }).click({ timeout: 2_000 }).catch(() => {})
  await page.locator('.dshNextSafeModeNotice').getByRole('button', { name: /打开恢复助手|Open recovery assistant/ }).click()
  assert.deepEqual(controlCommands.at(-1), { type: 'controls', page: 'recovery' })
  await page.locator('.dshNextSafeModeNotice').getByRole('button', { name: /关闭提示|Dismiss notice/ }).click()
  await page.locator('.dshNextSafeModeNotice').waitFor({ state: 'detached' })
  // The marker-free Web frontend must not inherit any native Settings actions,
  // while exposing the browser-safe Service settings section over the Host HTTP bridge.
  let serviceDiagFile = ''
  const serviceState = {
    ...structuredClone(controlState),
    safeMode: false,
    busy: false,
    platform: 'linux',
    trayAvailable: false,
    notificationsAvailable: false,
    browserUrl: `${streamBaseUrl}/`,
    preferences: { ...controlState.preferences, browserAccess: true, networkExposure: 'loopback', developerLogging: false, logLevel: 'info' },
    lan: null,
    updates: { phase: 'available', version: '2.0.99-beta.1', installable: false },
  }
  serviceHandler = async request => {
    if (request.action === 'state') {
      return {
        available: true,
        displayless: true,
        state: structuredClone(serviceState),
        browserLinks: {
          localUrl: `${streamBaseUrl}/?token=${loginToken}`,
          lanUrls: serviceState.lan?.state === 'ready'
            ? serviceState.lan.addresses.map(address => `https://${address}:${serviceState.lan.actualPort}/?token=${loginToken}`)
            : [],
        },
        canExportCa: serviceState.lan?.state === 'ready',
      }
    }
    if (request.action === 'diagnostics') {
      serviceDiagFile = join(home, `web-diagnostics-${Date.now()}.json`)
      writeFileSync(serviceDiagFile, JSON.stringify({ version: serviceState.version, displayless: true }))
      return { file: serviceDiagFile, filename: 'dsh-diagnostics-verify.json' }
    }
    if (request.action === 'ca') {
      return {
        certificate: serviceState.lan?.state === 'ready' ? '-----BEGIN CERTIFICATE-----\nVERIFY\n-----END CERTIFICATE-----\n' : null,
        filename: 'dsh-desktop-ca.crt',
      }
    }
    if (request.action === 'command') {
      serviceCommands.push(request.command)
      if (request.command.type === 'create') {
        serviceState.profiles.push(request.command.name)
      } else if (request.command.type === 'delete') {
        serviceState.profiles = serviceState.profiles.filter(name => name !== request.command.name)
      } else if (request.command.type === 'preferences') {
        serviceState.preferences = { ...serviceState.preferences, ...request.command.preferences, browserAccess: true }
        serviceState.lan = serviceState.preferences.networkExposure === 'lan'
          ? { state: 'ready', actualPort: 43121, addresses: ['192.168.1.20'], caFingerprint: 'b'.repeat(64), errorCode: null }
          : null
      } else if (request.command.type === 'check-updates') {
        serviceState.updates = { phase: 'current', installable: false }
      }
      return {
        ok: true,
        ...(request.command.type === 'switch' || request.command.type === 'restart' || request.command.type === 'restart-app'
          ? { restartRequired: true } : {}),
      }
    }
    return { available: false }
  }
  const webContext = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 840 } })
  await webContext.addCookies([{ url: streamBaseUrl, name: cookie.slice(0, cookieSeparator), value: cookie.slice(cookieSeparator + 1) }])
  const webPage = await webContext.newPage()
  webPage.setDefaultTimeout(15_000)
  await webPage.goto(streamBaseUrl)
  const webWelcome = webPage.getByRole('button', { name: /^(继续|Continue)$/ })
  await webWelcome.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {})
  if (await webWelcome.isVisible()) await webWelcome.click()
  // The rc.2 Web entry can open directly when the default model is available;
  // 0.2.1-rc.2 opens the account sign-in dialog in marker-free Web contexts.
  const webOnboardingDismiss = webPage.getByRole('dialog', { name: /^(开始使用|Get started)$/ }).getByRole('button', { name: /^(关闭|Close)$/ })
    .or(webPage.getByRole('button', { name: /^(稍后配置|Configure later)$/ }))
  await webOnboardingDismiss.first().click({ timeout: 2_000 }).catch(() => {})
  await webPage.locator('[aria-modal=true]').waitFor({ state: 'hidden' })
  await openSettingsPanel(webPage)
  assert.equal(await webPage.locator('.dshDesktopNativeActions').count(), 0)
  assert.equal(await webPage.locator('[data-desktop-topbar-restart]').count(), 0)
  assert.equal(await webPage.getByRole('button', { name: /^(桌面设置|Desktop settings)$/ }).count(), 0)
  assert.equal(await webPage.evaluate(() => window.desktopNext === undefined), true)
  assert.equal(await webPage.evaluate(() => globalThis.__DSH_TRANSPORT__?.ownsHost === true), false)
  assert.equal(await webPage.evaluate(() => window.dshDesktop === undefined), true)
  assert.equal(await webPage.locator('#dsh-desktop-sidebar-footer-styles').count(), 0)
  // Verify the browser-side Service settings section works end-to-end over the Host HTTP routes.
  const serviceNavButton = webPage.getByRole('button', { name: /^(服务设置|Service settings)$/ })
  await serviceNavButton.waitFor({ state: 'visible' })
  assert.equal(await serviceNavButton.locator('svg circle[cx="4.5"]').count(), 2)
  await serviceNavButton.click()
  const serviceSection = webPage.locator('[data-next-service-settings]')
  await serviceSection.waitFor({ state: 'visible' })
  assert.equal(await serviceSection.getByRole('tab').count(), 3)
  assert.equal(await serviceSection.getByRole('tab', { name: /^(通用|General)$/ }).count(), 0)

  // Profiles & data: create profile, verify in-page switch confirmation modal (cancel), and read-only data paths.
  await serviceSection.getByLabel('Profile 名称').fill('server-box')
  await serviceSection.getByRole('button', { name: '创建' }).click()
  await serviceSection.getByRole('radio', { name: /server-box/ }).waitFor({ state: 'visible' })
  await serviceSection.getByRole('radio', { name: /server-box/ }).click()
  const switchDialog = webPage.getByRole('alertdialog')
  await switchDialog.getByText(/切换到 Profile「server-box」/).waitFor({ state: 'visible' })
  await switchDialog.getByRole('button', { name: '取消' }).click()
  await switchDialog.waitFor({ state: 'hidden' })
  assert.equal(await serviceSection.locator('[data-next-data-directory] button').count(), 0)
  await serviceSection.locator('[data-next-profile-directory]').waitFor({ state: 'visible' })
  await webPage.screenshot({ path: join(screenshots, 'service-settings.png'), animations: 'disabled' })

  // Browser & LAN access: browser access toggle is locked ON; LAN toggle opens in-page confirmation modal & reveals CA download.
  await serviceSection.getByRole('tab', { name: '浏览器与局域网' }).click()
  const browserSwitch = serviceSection.getByRole('switch', { name: '允许在浏览器中打开' })
  assert.equal(await browserSwitch.isDisabled(), true)
  assert.equal(await browserSwitch.getAttribute('aria-checked'), 'true')
  const lanSwitch = serviceSection.getByRole('switch', { name: '局域网访问（需要 HTTPS）' })
  await lanSwitch.click()
  await webPage.getByRole('alertdialog').getByRole('button', { name: '开启局域网访问' }).click()
  const caLink = serviceSection.getByRole('link', { name: '导出 CA 证书' })
  await caLink.waitFor({ state: 'visible' })
  assert.ok((await caLink.getAttribute('href') ?? '').endsWith('/api/desktop-next/service-settings/ca'))

  // Diagnostics & service: diagnostic level change, restart confirmation modal (cancel), diagnostics download with temp cleanup, and update badge.
  await serviceSection.getByRole('tab', { name: '诊断与服务' }).click()
  await serviceSection.getByText('无头模式', { exact: true }).waitFor({ state: 'visible' })
  await serviceSection.getByRole('button', { name: '诊断级别' }).click()
  await webPage.getByRole('menu').getByRole('menuitem', { name: '开发者', exact: true }).click()
  await serviceSection.getByRole('button', { name: '诊断级别' }).getByText('开发者', { exact: true }).waitFor()
  assert.deepEqual(serviceCommands.at(-1), { type: 'preferences', preferences: { developerLogging: true, logLevel: 'debug' } })
  await serviceSection.getByRole('button', { name: '重启插件服务' }).click()
  await webPage.getByRole('alertdialog').getByText('重启插件服务？').waitFor({ state: 'visible' })
  await webPage.getByRole('alertdialog').getByRole('button', { name: '取消' }).click()
  const [download] = await Promise.all([
    webPage.waitForEvent('download'),
    serviceSection.getByRole('button', { name: '下载诊断信息' }).click(),
  ])
  assert.equal(download.suggestedFilename(), 'dsh-diagnostics-verify.json')
  await download.delete().catch(() => {})
  assert.equal(existsSync(serviceDiagFile), false)
  await webPage.getByRole('button', { name: /^(关闭|Close)$/ }).click()
  await webPage.getByRole('button', { name: /^(插件|Plugins)$/ }).click()
  await webPage.locator('[data-next-plugin-controls]').waitFor()
  await webPage.locator('[data-next-computer-use]').getByRole('button', { name: /^(权限设置|Permission settings)$/ }).click()
  await webPage.getByRole('dialog', { name: /^(系统权限|System permissions)$/ }).getByText(/请在运行 DSH 的桌面应用中管理系统权限/).waitFor()
  await webPage.getByRole('dialog', { name: /^(系统权限|System permissions)$/ }).press('Escape')
  await verifyWebBrowserFallback(webPage)
  await webContext.close()
  assert.deepEqual(errors, [])
  assert.deepEqual(await page.evaluate(() => globalThis.__NEXT_TEST_BOOT__.failures), [])
  console.log(`Next window controls passed through the official ${upstreamVersion} Desktop boot branch: stacked sidebar extension entries, homepage/plugin collapse and reopen, navigation, caption geometry, drag rows above scrolled content, clickable actions, existing-header and platform isolation, official Settings header shortcuts and keyboard navigation, grouped Desktop Settings and immediate saves, per-address login URL rows with exact open/copy targets, Profile cards and tray creation, the Host-independent recovery artifact, and native Browser toolbar, navigation, pane geometry, overlay isolation, tab lifetime and Web iframe fallback. Chromium simulates the preload contract; native Electron window movement and page loading are not tested here.`)
  console.log(`Screenshots: ${screenshots}`)
} catch (error) {
  console.error(error)
  if (recoveryPage && !recoveryPage.isClosed()) {
    await recoveryPage.screenshot({ path: join(screenshots, 'recovery-failure.png') }).catch(capture => console.error(capture.message))
    console.error(await recoveryPage.locator('body').innerText())
  }
  if (page && !page.isClosed()) {
    console.error(diagnostics)
    mkdirSync(screenshots, { recursive: true })
    await page.screenshot({ path: join(screenshots, 'failure.png') }).catch(capture => console.error(capture.message))
    console.error(await page.evaluate(() => {
      const controls = document.querySelector('header[data-window-drag]:has([data-conversation-header-leading]), [data-plugin-page-header][data-window-drag]')
      const parents = []
      for (let node = controls; node && parents.length < 5; node = node.parentElement) {
        parents.push({ tag: node.tagName, class: node.className, display: getComputedStyle(node).display,
          columns: getComputedStyle(node).gridTemplateColumns, attributes: [...node.attributes].map(a => [a.name, a.value]) })
      }
      return { platform: document.documentElement.dataset.platform,
        headers: document.querySelectorAll('[data-conversation-header-leading]').length,
        dialogs: document.querySelectorAll('[aria-modal=true]').length, parents }
    }))
  }
  throw error
} finally {
  shortcutPreferences.dispose()
  await browser?.close()
  await host.stop()
  rmSync(home, { recursive: true, force: true })
}

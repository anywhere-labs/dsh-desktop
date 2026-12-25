/** Exercise the actual pinned upstream Host, credentials, Market routes and AA manifest without Electron UI. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ACCOUNT_NOTIFICATIONS_INTERVAL_MARKER, CHAT_IMPORT_IN_WEB_APP, HOST_VERIFY_OPTIONAL_BUNDLES, LEGACY_AGENT_TEAM_BUNDLE, OFFICIAL_CUA_DEFAULT_ENABLED } from './upstream-family.ts'
import { CONNECTOR_BUNDLES } from '@deepseek-ai/dsh-official-bundles'
import { DesktopHostProcess } from '../lib/host-process.js'
import { NextRecovery } from '../lib/recovery.js'
import { NEXT_PACKAGE, NextProfiles } from '../lib/profiles.js'
import { bundledPnpmEntry, createPackageRunner } from '../lib/extensions.js'
import { forwardWebRequest } from '../lib/web-document.js'
import { startRecentRegistry } from './fixtures/recent-registry.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const home = mkdtempSync(join(tmpdir(), 'dsh-next-host-'))
const manager = new NextProfiles(home)
const executable = process.argv.includes('--electron') ? createRequire(import.meta.url)('electron') : process.execPath
const upstreamVersion = createRequire(import.meta.url)('@deepseek-ai/dsh/package.json').version
let host
let runner
let registry
/** Every Platform grant the Hosts published to the shell, in order. */
const platformSessions = []
const operationRecords = []
const pnpmInvocation = { command: executable, args: ['--expose-internals', bundledPnpmEntry(NEXT_PACKAGE)], env: {
  ELECTRON_RUN_AS_NODE: '1', DSH_DESKTOP_NODE_EXECUTABLE: executable,
  PATH: `${join(root, 'scripts', 'node-bin')}${delimiter}${process.env.PATH ?? ''}`,
} }
async function boot(name) {
  host = new DesktopHostProcess(executable, root, manager.directory(name), undefined,
    { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' }, undefined, undefined, undefined,
    join(root, 'scripts', 'fixtures', 'isolated-user-host.mjs'), () => {}, undefined, undefined, undefined, undefined,
    session => { platformSessions.push(session) }, undefined, undefined, { operation: message => {
      if (message?.type === 'plugin-operation') operationRecords.push(message.record)
      return message?.type === 'starting' || message?.type === 'plugin-operation'
    } })
  let timer
  const ready = await Promise.race([
    host.start(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Next Host smoke exceeded 60 seconds')), 60_000) }),
  ]).finally(() => clearTimeout(timer))
  const url = new URL(ready.url)
  assert.equal(url.hostname, '127.0.0.1')
  assert.ok(Number(url.port) > 0)
  assert.ok(Array.isArray(ready.injections))
  const login = await fetch(url, { redirect: 'manual' })
  assert.equal(login.status, 303)
  const cookie = login.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)
  await login.body?.cancel()
  return { origin: url.origin, cookie }
}
async function stop() { await host.stop(true); host = undefined }
try {
  const dir = manager.ensure('desktop')
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), `storeDir: ${JSON.stringify(join(home, 'store'))}\n`)
  manager.setFeatures('desktop', { remoteControl: true, market: true, dshMarket: true })
  // Install only a local empty fixture. No catalog, registry or user profile is changed.
  const fixture = join(home, 'fixture-plugin')
  mkdirSync(fixture)
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ name: 'fixture-next-plugin', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(fixture, 'cordis.patch.yml'), '[]\n')
  runner = createPackageRunner(pnpmInvocation, dir)
  const { createDesktopPluginRuntime } = await import(new URL('./lib/dsh-cli.js', pathToFileURL(createRequire(import.meta.url).resolve('dshmarket/package.json'))))
  const marketRuntime = createDesktopPluginRuntime(runner, dir, home)
  const installed = await marketRuntime.runPlugin('desktop', ['add', '--offline', '--ignore-scripts', `file:${fixture.replaceAll('\\', '/')}`])
  assert.equal(installed.exitCode, 0, JSON.stringify(installed))
  const install = runner.run(['list'])
  let output = ''
  install.stdout.on('data', value => { output += value }); install.stderr.on('data', value => { output += value })
  assert.equal((await install.done).exitCode, 0, output)
  await runner.dispose()
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  assert.ok(manifest.dsh.profile.bundles.includes('fixture-next-plugin'), 'Official plugin operations must activate the bundle')
  // A newer optional bundle can hoist another runtime into a shared Profile.
  // Its core package must not replace the desktop's pinned storage service.
  const shadow = join(dir, 'node_modules', '@deepseek-ai', 'dsh-storage-domain')
  mkdirSync(shadow, { recursive: true })
  writeFileSync(join(shadow, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-storage-domain', version: '99.0.0', type: 'module',
    exports: { '.': './index.js', './package.json': './package.json' },
    peerDependencies: { '@deepseek-ai/dsh-storage': '99.0.0' },
  }))
  writeFileSync(join(shadow, 'index.js'), "throw new Error('Profile shadow must never load')\n")
  let { origin, cookie } = await boot('desktop')
  assert.ok(existsSync(join(home, '.agents-anywhere', 'dsh-agent-bridge')),
    'Agent Bridge must resolve its default shared state inside the smoke user home')
  // The real account service drives the embedded Platform page's grant; signed out, it has none to give.
  for (const started = Date.now(); platformSessions.length === 0 && Date.now() - started < 10_000;) await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(platformSessions.length > 0, 'The Host must publish its account Platform grant to the shell')
  assert.ok(platformSessions.every(session => session === null), 'A signed-out account has no Platform grant')
  const rpc = async (method, args = {}, namespace = 'pluginManager') => {
    const rpcId = crypto.randomUUID()
    const response = await fetch(`${origin}/api/${namespace}/${method}`, {
      method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: `${namespace}/${method}`, payload: { args } }),
    })
    const reply = await response.json()
    assert.equal(reply.result.ok, true, JSON.stringify(reply))
    return reply.result.value
  }
  if (host.dragResources !== undefined) {
    // Native file drags borrow a Session's workspace file only after the real Host authorizes it over its IPC channel.
    const { sessionFileAddress } = await import('@deepseek-ai/dsh-util-workspace-path')
    const workspace = realpathSync(mkdtempSync(join(home, 'drag-workspace-')))
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    writeFileSync(join(workspace, 'drag.png'), image)
    const { sessionId } = await rpc('create', { request: { cwd: workspace } }, 'session')
    const lend = address => host.dragResources.resolve(address, AbortSignal.timeout(15_000))
    assert.deepEqual(await lend(sessionFileAddress(sessionId, 'drag.png')),
      { path: join(workspace, 'drag.png'), size: image.length, sha256: createHash('sha256').update(image).digest('hex') })
    assert.equal(await lend(sessionFileAddress(sessionId, '.')), null, 'A directory is not lent')
    for (const address of [join(workspace, 'drag.png'), sessionFileAddress('missing-session', 'drag.png')]) {
      await assert.rejects(lend(address), /File drag resource unavailable/, 'The Host answers a refused reference without a path')
    }
  }
  // The official overview discovers installation-owned bundles from direct
  // dependencies, even when their packages are already present transitively.
  const officialRows = await rpc('listPlugins')
  for (const name of ['@deepseek-ai/dsh-llm-deepseek-api-key', '@deepseek-ai/dsh-llm-deepseek-account',
    '@deepseek-ai/dsh-client-shortcuts', '@deepseek-ai/dsh-client-ui-shortcuts']) {
    assert.ok(officialRows.some(row => row.moduleName === name && row.enabled), `Web composition is missing ${name}`)
  }
  // Upstream retired the Scheduled Tasks bundle: the Web composition mounts
  // Schedule itself and the clock reading belongs to the agent presets.
  const scheduleModules = ['@deepseek-ai/dsh-schedule', '@deepseek-ai/dsh-client-ui-schedule']
  for (const name of scheduleModules) {
    const row = officialRows.find(row => row.moduleName === name)
    assert.equal(row?.enabled, true, `Web composition must mount ${name}: ${JSON.stringify(row)}`)
    assert.equal(row?.fiberPhase, 'active', JSON.stringify(row))
  }
  for (const name of ['@deepseek-ai/dsh-storage-domain', '@deepseek-ai/dsh-workspace',
    '@deepseek-ai/dsh-api-workspace-controller', '@deepseek-ai/dsh-api-session-controller']) {
    const row = officialRows.find(row => row.moduleName === name)
    assert.equal(row?.fiberPhase, 'active', `Core service unavailable: ${JSON.stringify(row)}`)
  }
  // DeepSeek account notifications render in the official account menu: the
  // card plugin reads the account state that account settings publish.
  for (const name of ['@deepseek-ai/dsh-client-ui-settings-account', '@deepseek-ai/dsh-client-ui-account-notifications']) {
    const row = officialRows.find(row => row.moduleName === name)
    assert.equal(row?.enabled, true, `Web composition must mount ${name}: ${JSON.stringify(row)}`)
    assert.equal(row?.fiberPhase, 'active', JSON.stringify(row))
  }
  // The row the shell asks while a profile starts (#1617); a ready Host waits on nothing.
  const startupRow = officialRows.find(row => row.moduleName === 'dsh-plugin-desktop-beta/startup-entries')
  assert.equal(startupRow?.fiberPhase, 'active', `Startup entries row unavailable: ${JSON.stringify(startupRow)}`)
  assert.deepEqual(await host.startupEntries(), [])
  assert.equal(officialRows.some(row => row.moduleName === '@agents-anywhere/dsh-tokens-anywhere'), false)
  assert.equal(JSON.parse(readFileSync(join(shadow, 'package.json'), 'utf8')).version, '99.0.0',
    'Runtime isolation must leave installed Profile packages untouched')
  const translation = await rpc('setBundleEnabled', {
    name: '@deepseek-ai/dsh-experimental-cot-translation-bundle', enabled: true,
  })
  assert.equal(translation.application, 'applied', JSON.stringify(translation))
  assert.ok((await rpc('limits', {}, 'cotTranslation')).maxTextChars > 0,
    'Translation settings must resolve the Host service without sending translation requests')
  const workspacePath = join(home, 'workspace')
  mkdirSync(workspacePath)
  const createdWorkspace = await rpc('create', { request: { path: workspacePath } }, 'workspace')
  const createdSession = await rpc('create', { request: { cwd: workspacePath } }, 'session')
  assert.ok((await rpc('list', { _request: {} }, 'session')).items.some(item => item.sessionId === createdSession.sessionId))
  // The quit confirmation reads the composed task services and the loaded session's activity; an idle session holds neither.
  assert.deepEqual(await host.inspectQuit(), { activeTasks: false, scheduledTasks: false })
  const retiredSchedule = '@deepseek-ai/dsh-experimental-schedule-bundle'
  assert.equal((await rpc('listBundles')).some(bundle => bundle.name === retiredSchedule), false,
    `Official Plugins overview must not offer the retired ${retiredSchedule}`)
  const scheduleRow = officialRows.find(row => row.moduleName === scheduleModules[0])
  const disabledSchedule = await rpc('setPluginEnabled', { id: scheduleRow.entryId, enabled: false })
  assert.equal(disabledSchedule.application, 'applied', JSON.stringify(disabledSchedule))
  const availableBundles = await rpc('listBundles')
  const office = availableBundles.find(row => row.name === '@deepseek-ai/dsh-office-frame-forwarding-bundle')
  assert.ok(office?.official && office.optional && office.availability === 'installation' && !office.enabled && !office.error, JSON.stringify(office))
  const imBundle = availableBundles.find(row => row.name === '@deepseek-ai/dsh-im-bundle')
  assert.ok(imBundle?.official && imBundle.optional && imBundle.availability === 'installation' && !imBundle.enabled && !imBundle.error, JSON.stringify(imBundle))
  const sidechat = availableBundles.find(row => row.name === '@deepseek-ai/dsh-client-ui-sidechat')
  assert.ok(sidechat?.official && !sidechat.installed && !sidechat.enabled && sidechat.availability === 'missing', JSON.stringify(sidechat))
  assert.deepEqual(sidechat.installTarget, { spec: `${sidechat.name}@${upstreamVersion}`, version: upstreamVersion })
  assert.ok(sidechat.meta?.title?.zh && !sidechat.error, JSON.stringify(sidechat))
  const tokensBundle = availableBundles.find(row => row.name === '@agents-anywhere/dsh-tokens-anywhere')
  assert.ok(tokensBundle && tokensBundle.official && tokensBundle.optional && !tokensBundle.installed && !tokensBundle.enabled && !tokensBundle.removable && tokensBundle.availability === 'installation',
    JSON.stringify(tokensBundle))
  assert.equal(tokensBundle.error, undefined, JSON.stringify(tokensBundle))
  assert.equal(tokensBundle.meta?.title?.zh, 'Tokens Anywhere', JSON.stringify(tokensBundle))
  assert.ok(tokensBundle.rows.length > 0, JSON.stringify(tokensBundle))
  const enabledTokens = await rpc('setBundleEnabled', { name: '@agents-anywhere/dsh-tokens-anywhere', enabled: true })
  assert.equal(enabledTokens.application, 'applied', JSON.stringify(enabledTokens))
  const tokensPluginRow = (await rpc('listPlugins')).find(row => row.moduleName === '@agents-anywhere/dsh-tokens-anywhere')
  assert.equal(tokensPluginRow?.enabled, true, JSON.stringify(tokensPluginRow))
  assert.equal(tokensPluginRow?.fiberPhase, 'active', JSON.stringify(tokensPluginRow))
  const tokensPage = await fetch(`${origin}/`, { headers: { cookie } })
  assert.equal(tokensPage.status, 200)
  assert.ok((await tokensPage.text()).includes('@agents-anywhere/dsh-tokens-anywhere'), 'Tokens Anywhere client must appear in the boot manifest when enabled')
  const disabledTokens = await rpc('setBundleEnabled', { name: '@agents-anywhere/dsh-tokens-anywhere', enabled: false })
  assert.equal(disabledTokens.application, 'applied', JSON.stringify(disabledTokens))
  assert.equal((await rpc('listPlugins')).some(row => row.moduleName === '@agents-anywhere/dsh-tokens-anywhere' && row.enabled), false)
  const organizeBundle = availableBundles.find(row => row.name === '@agents-anywhere/dsh-organize')
  assert.ok(organizeBundle && organizeBundle.official && organizeBundle.optional && !organizeBundle.installed && !organizeBundle.enabled && !organizeBundle.removable && organizeBundle.availability === 'installation',
    JSON.stringify(organizeBundle))
  assert.equal(organizeBundle.error, undefined, JSON.stringify(organizeBundle))
  assert.equal(organizeBundle.meta?.title?.zh, '插件整理', JSON.stringify(organizeBundle))
  assert.ok(organizeBundle.rows.length > 0, JSON.stringify(organizeBundle))
  const enabledOrganize = await rpc('setBundleEnabled', { name: '@agents-anywhere/dsh-organize', enabled: true })
  assert.equal(enabledOrganize.application, 'applied', JSON.stringify(enabledOrganize))
  const organizePluginRow = (await rpc('listPlugins')).find(row => row.moduleName === '@agents-anywhere/dsh-organize')
  assert.equal(organizePluginRow?.enabled, true, JSON.stringify(organizePluginRow))
  assert.equal(organizePluginRow?.fiberPhase, 'active', JSON.stringify(organizePluginRow))
  const organizePage = await fetch(`${origin}/`, { headers: { cookie } })
  assert.equal(organizePage.status, 200)
  assert.ok((await organizePage.text()).includes('@agents-anywhere/dsh-organize'), 'Plugin Organize client must appear in the boot manifest when enabled')
  const disabledOrganize = await rpc('setBundleEnabled', { name: '@agents-anywhere/dsh-organize', enabled: false })
  assert.equal(disabledOrganize.application, 'applied', JSON.stringify(disabledOrganize))
  assert.equal((await rpc('listPlugins')).some(row => row.moduleName === '@agents-anywhere/dsh-organize' && row.enabled), false)
  const agentBridgeBundle = availableBundles.find(row => row.name === '@agents-anywhere/dsh-agent-bridge')
  assert.ok(agentBridgeBundle && agentBridgeBundle.official && agentBridgeBundle.optional && !agentBridgeBundle.installed && agentBridgeBundle.enabled && !agentBridgeBundle.removable && agentBridgeBundle.availability === 'installation',
    JSON.stringify(agentBridgeBundle))
  assert.equal(agentBridgeBundle.error, undefined, JSON.stringify(agentBridgeBundle))
  assert.equal(agentBridgeBundle.meta?.title?.zh, '远程桌面与连接', JSON.stringify(agentBridgeBundle))
  assert.ok(agentBridgeBundle.rows.length > 0, JSON.stringify(agentBridgeBundle))
  const agentBridgePluginRow = (await rpc('listPlugins')).find(row => row.moduleName === '@agents-anywhere/dsh-agent-bridge')
  assert.equal(agentBridgePluginRow?.enabled, true, JSON.stringify(agentBridgePluginRow))
  assert.equal(agentBridgePluginRow?.fiberPhase, 'active', JSON.stringify(agentBridgePluginRow))
  const agentBridgePage = await fetch(`${origin}/`, { headers: { cookie } })
  assert.equal(agentBridgePage.status, 200)
  assert.ok((await agentBridgePage.text()).includes('@agents-anywhere/dsh-agent-bridge'), 'Agent Bridge client must appear in the boot manifest when enabled')
  const disabledAgentBridge = await rpc('setBundleEnabled', { name: '@agents-anywhere/dsh-agent-bridge', enabled: false })
  assert.equal(disabledAgentBridge.application, 'applied', JSON.stringify(disabledAgentBridge))
  assert.equal((await rpc('listPlugins')).some(row => row.moduleName === '@agents-anywhere/dsh-agent-bridge' && row.enabled), false)
  const reenabledAgentBridge = await rpc('setBundleEnabled', { name: '@agents-anywhere/dsh-agent-bridge', enabled: true })
  assert.equal(reenabledAgentBridge.application, 'applied', JSON.stringify(reenabledAgentBridge))
  const reenabledAgentBridgeRow = (await rpc('listPlugins')).find(row => row.moduleName === '@agents-anywhere/dsh-agent-bridge')
  assert.equal(reenabledAgentBridgeRow?.enabled, true, JSON.stringify(reenabledAgentBridgeRow))
  assert.equal(reenabledAgentBridgeRow?.fiberPhase, 'active', JSON.stringify(reenabledAgentBridgeRow))
  const connectorsTab = availableBundles.find(row => row.name === '@deepseek-ai/dsh-client-ui-connectors')
  assert.ok(connectorsTab?.optional && !connectorsTab.error, 'The official Connectors tab must be available')
  for (const name of CONNECTOR_BUNDLES) {
    assert.ok(!availableBundles.some(row => row.name === name), `Uninstalled connector ${name} appeared in the ordinary Plugins list`)
  }
  // Older runtimes offer Team as a bundle; rc.2 composes its services into Web.
  for (const [name, rowIds] of [
    ...(LEGACY_AGENT_TEAM_BUNDLE ? [[LEGACY_AGENT_TEAM_BUNDLE, ['agent-team', 'ui-agent-team']]] : []),
  ]) {
    const bundle = availableBundles.find(row => row.name === name)
    assert.ok(bundle, `Official Plugins overview must offer ${name}`)
    assert.equal(bundle.optional, true)
    assert.equal(bundle.enabled, false, 'Team bundles must remain opt-in')
    assert.equal(bundle.removable, false)
    assert.equal(bundle.error, undefined)
    for (const rowId of rowIds) assert.ok(bundle.rows.some(row => row.rowId === rowId), JSON.stringify(bundle))
  }
  if (!LEGACY_AGENT_TEAM_BUNDLE) {
    assert.equal(availableBundles.some(row => row.name === '@deepseek-ai/dsh-experimental-agent-team-profile'), false)
    for (const name of ['@deepseek-ai/dsh-agent-team', '@deepseek-ai/dsh-client-ui-agent-team']) {
      const row = officialRows.find(row => row.moduleName === name)
      assert.equal(row?.enabled, true, `Official Web must compose ${name}`)
      assert.equal(row?.fiberPhase, 'active', JSON.stringify(row))
    }
  }
  // Official packages the installation declares among its optional bundles (Beta's OAR subagents) start switched
  // off, and switching one on starts every row its patch inserts.
  const installation = JSON.parse(readFileSync(NEXT_PACKAGE, 'utf8'))
  for (const name of [...installation.dsh.optionalBundles.filter(name => name.startsWith('@deepseek-ai/')), ...HOST_VERIFY_OPTIONAL_BUNDLES]) {
    const bundle = (await rpc('listBundles')).find(row => row.name === name)
    assert.ok(bundle?.official && bundle.optional && !bundle.enabled && bundle.rows.length > 0, JSON.stringify(bundle))
    assert.equal(bundle.error, undefined, JSON.stringify(bundle))
    const enabled = await rpc('setBundleEnabled', { name, enabled: true })
    assert.equal(enabled.application, 'applied', JSON.stringify(enabled))
    const plugins = await rpc('listPlugins')
    for (const row of (await rpc('listBundles')).find(row => row.name === name).rows) {
      const plugin = plugins.find(plugin => plugin.entryId !== undefined && plugin.entryId === row.entryId)
      assert.equal(plugin?.fiberPhase, 'active', `${name} row ${row.rowId}: ${JSON.stringify(plugin)}`)
    }
    if (!CHAT_IMPORT_IN_WEB_APP && name === '@deepseek-ai/dsh-deepseek-chat-import') assert.ok((await rpc('limits', {}, 'deepseekChatImport')).maxUploadBytes > 0)
    if (name === '@deepseek-ai/dsh-im-bundle') {
      const telegramRow = plugins.find(plugin => plugin.moduleName === 'dsh-plugin-desktop-beta/im-telegram')
      assert.equal(telegramRow?.fiberPhase, 'active', `desktop-im-telegram row: ${JSON.stringify(telegramRow)}`)
      const tryCreateTelegram = async () => {
        const rpcId = crypto.randomUUID()
        const response = await fetch(`${origin}/api/imConnector/create`, {
          method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request', rpcId, method: 'imConnector/create',
            payload: {
              args: {
                request: {
                  platform: 'telegram', label: 'Smoke Telegram', appId: '123456',
                  secret: JSON.stringify({ apiHash: '0123456789abcdef0123456789abcdef', token: '123456:smoke_token' }),
                  options: { apiId: 99999 }, enabled: false,
                  access: { users: ['42'], chats: [], writable: true },
                },
              },
            },
          }),
        })
        return response.json()
      }
      let createdReply = await tryCreateTelegram()
      for (const started = Date.now(); !createdReply.result.ok && createdReply.result.error?.code === 'imConnector/unavailable' && Date.now() - started < 5_000;) {
        await new Promise(resolve => setTimeout(resolve, 50))
        createdReply = await tryCreateTelegram()
      }
      assert.equal(createdReply.result.ok, true, JSON.stringify(createdReply))
      const tgBot = createdReply.result.value
      assert.equal(tgBot.platform, 'telegram')
      assert.equal(tgBot.appId, '123456')
      assert.equal(tgBot.options.apiId, 99999)
      const updatedTg = await rpc('update', {
        id: tgBot.id,
        patch: { label: 'Smoke Telegram Renamed', options: { apiId: 99998 }, access: { users: ['42', '99'], chats: [], writable: true } },
      }, 'imConnector')
      assert.equal(updatedTg.options.apiId, 99998)
      assert.deepEqual(updatedTg.access.users, ['42', '99'])
      await rpc('setSecret', { id: tgBot.id, secret: '123456:rotated_token' }, 'imConnector')
      await rpc('removeBot', { id: tgBot.id }, 'imConnector')
      console.log('verify-host: Telegram IM connector platform create/update/setSecret/remove passed')
    }
    // Rows with launch choices switch through the configuration editor; the shipped choice leaves no Profile override.
    const launchPresets = async (body) => {
      const response = await fetch(`${origin}/api/desktop-next/launch-presets`, body === undefined ? { headers: { cookie, origin } }
        : { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: response.status, body: await response.json() }
    }
    const profilePatch = () => readFileSync(join(manager.directory('desktop'), 'cordis.patch.yml'), 'utf8')
    for (const state of (await launchPresets()).body.rows.filter(state => bundle.rows.some(row => row.rowId === state.row))) {
      assert.ok(state.active && state.preset !== null, `${name} row ${state.row} must start with its shipped choice: ${JSON.stringify(state)}`)
      const other = state.choices.find(choice => choice !== state.preset)
      const switched = await launchPresets({ row: state.row, preset: other })
      assert.equal(switched.status, 200, JSON.stringify(switched.body))
      assert.equal(switched.body.rows.find(item => item.row === state.row).preset, other)
      assert.ok(profilePatch().includes(`id: ${state.row}`), profilePatch())
      const restored = await launchPresets({ row: state.row, preset: state.preset })
      assert.equal(restored.body.rows.find(item => item.row === state.row).preset, state.preset, JSON.stringify(restored.body))
      assert.ok(!profilePatch().includes(`id: ${state.row}`), profilePatch())
      console.log(`verify-host: ${name} row ${state.row} switched to ${other} and back through the configuration editor`)
    }
    const disabled = await rpc('setBundleEnabled', { name, enabled: false })
    assert.equal(disabled.application, 'applied', JSON.stringify(disabled))
    console.log(`verify-host: optional bundle ${name} started its ${String(bundle.rows.length)} rows`)
  }
  if (CHAT_IMPORT_IN_WEB_APP) {
    assert.equal((await rpc('listBundles')).some(row => row.name === '@deepseek-ai/dsh-deepseek-chat-import'), false)
    assert.ok((await rpc('limits', {}, 'deepseekChatImport')).maxUploadBytes > 0)
  }
  const packages = ['dsh-community-market', 'dshmarket', '@agents-anywhere/dsh-agent-bridge']
  for (const name of packages) {
    const bundle = (await rpc('listBundles')).find(row => row.name === name)
    assert.ok(bundle, JSON.stringify(bundle))
    assert.equal(bundle.optional, true)
    assert.equal(bundle.removable, false)
    assert.equal(bundle.error, undefined, JSON.stringify(bundle))
    const result = await rpc('setBundleEnabled', { name, enabled: false })
    assert.equal(result.application, 'applied', JSON.stringify(result))
    assert.equal((await rpc('listBundles')).find(row => row.name === name)?.enabled, false)
    await rpc('setBundleEnabled', { name, enabled: true })
  }
  await rpc('setBundleEnabled', { name: packages[2], enabled: false })
  await stop()
  assert.ok(operationRecords.some(record => record.operation?.phase === 'settled'),
    'Real Host plugin operations must deliver settled records for standard summaries through IPC')
  ;({ origin, cookie } = await boot('desktop'))
  assert.equal((await rpc('create', { request: { path: workspacePath } }, 'workspace')).workspace.id, createdWorkspace.workspace.id)
  assert.ok((await rpc('list', { _request: {} }, 'session')).items.some(item => item.sessionId === createdSession.sessionId),
    'Existing sessions must remain readable after restarting with a mixed-version Profile')

  const restartedSchedule = (await rpc('listPlugins')).find(row => row.moduleName === scheduleModules[0])
  assert.equal(restartedSchedule?.enabled, false, `Schedule switch must survive restart: ${JSON.stringify(restartedSchedule)}`)
  const reenabledSchedule = await rpc('setPluginEnabled', { id: restartedSchedule.entryId, enabled: true })
  assert.equal(reenabledSchedule.application, 'applied', JSON.stringify(reenabledSchedule))
  const activeSchedule = (await rpc('listPlugins')).find(row => row.moduleName === scheduleModules[0])
  assert.equal(activeSchedule?.enabled, true, `Schedule switch must re-enable: ${JSON.stringify(activeSchedule)}`)
  assert.equal(activeSchedule?.fiberPhase, 'active', JSON.stringify(activeSchedule))
  console.log('verify-host: Web-composed Schedule switch and restart persistence passed')
  assert.deepEqual(manager.features('desktop'), { market: false, remoteControl: false, dshMarket: true })
  assert.equal((await rpc('listPlugins')).some(row => row.moduleName === packages[2] && row.enabled), false)
  await rpc('setBundleEnabled', { name: packages[2], enabled: true })
  for (const name of packages.slice(1)) {
    const row = (await rpc('listPlugins')).find(row => row.moduleName === name)
    assert.equal(row?.fiberPhase, 'active', JSON.stringify(row))
    assert.equal(row?.enabled, true, JSON.stringify(row))
  }
  const aaRow = (await rpc('listPlugins')).find(row => row.moduleName === packages[2])
  const disabledRow = await rpc('setPluginEnabled', { id: aaRow.entryId, enabled: false })
  assert.equal(disabledRow.application, 'applied', JSON.stringify(disabledRow))
  assert.equal((await rpc('listPlugins')).find(row => row.moduleName === packages[2])?.enabled, false)
  const enabledRow = await rpc('setPluginEnabled', { id: aaRow.entryId, enabled: true })
  assert.equal(enabledRow.application, 'applied', JSON.stringify(enabledRow))
  const selectedMarket = await rpc('setBundleEnabled', { name: packages[0], enabled: true })
  assert.equal(selectedMarket.application, 'applied', JSON.stringify(selectedMarket))
  assert.deepEqual(manager.features('desktop'), { market: true, remoteControl: true })
  assert.equal((await rpc('listPlugins')).some(row => row.moduleName === packages[1] && row.enabled), false)
  const denied = await fetch(`${origin}/api/community-market/state`)
  assert.equal(denied.status, 401)
  const state = await fetch(`${origin}/api/community-market/state`, { headers: { cookie } })
  assert.equal(state.status, 200, await state.clone().text())
  const stateBody = await state.json()
  assert.ok(Array.isArray(stateBody.sources))
  assert.deepEqual(stateBody.desktopActions, { openTerminal: ['darwin', 'win32'].includes(process.platform) })
  const nativeToken = 'fixture-native-request'
  const call = async (path, body, expected = 200) => {
    // Match an application request without an Origin header.
    const request = new Request(`dsh-app://app/api/community-market/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const response = await forwardWebRequest(request, origin, cookie, nativeToken)
    const result = await response.json()
    assert.equal(response.status, expected, JSON.stringify(result))
    return result
  }
  // Probe the real dshmarket update gate without updating or fetching a package.
  await rpc('setBundleEnabled', { name: packages[1], enabled: true })
  assert.deepEqual(manager.features('desktop'), { market: false, remoteControl: true, dshMarket: true })
  for (const originHeader of [undefined, 'dsh-app://app']) {
    const request = new Request('dsh-app://app/dsh-market/update', {
      method: 'POST', body: JSON.stringify({ name: 'fixture-not-installed' }),
      headers: { 'content-type': 'application/json',
        ...(originHeader ? { origin: originHeader } : {}) },
    })
    const response = await forwardWebRequest(request, origin, cookie, nativeToken)
    const payload = await response.json()
    assert.equal(response.status, 400, JSON.stringify(payload))
    assert.equal(payload.error, 'plugin is not installed')
  }
  const untrustedUpdate = await fetch(`${origin}/dsh-market/update`, {
    method: 'POST', headers: { cookie, origin: 'https://example.invalid', 'content-type': 'application/json' }, body: '{}',
  })
  assert.equal(untrustedUpdate.status, 403)
  await untrustedUpdate.body?.cancel()
  await rpc('setBundleEnabled', { name: packages[0], enabled: true })
  const builtIn = stateBody.builtIns[0]
  assert.ok(builtIn)
  const added = await call('sources', { action: 'add-builtin', key: builtIn.key })
  const source = added.sources.find(item => item.builtInProviderKey === builtIn.key)
  assert.ok(source)
  const selected = await call('sources', { action: 'select', sourceRecordId: source.sourceRecordId })
  assert.equal(selected.sources.find(item => item.sourceRecordId === source.sourceRecordId)?.enabled, true)
  const deleted = await call('sources', { action: 'remove', sourceRecordId: source.sourceRecordId })
  assert.equal(deleted.sources.some(item => item.sourceRecordId === source.sourceRecordId), false)
  const marketInventory = (await call('installations')).installations
  const fixtureInstallation = marketInventory.find(item => item.packageName === 'fixture-next-plugin')
  assert.ok(fixtureInstallation?.enabled && fixtureInstallation.toggleable && fixtureInstallation.removable, JSON.stringify(fixtureInstallation))
  // Official plugins and Desktop's own bundles belong to the official Plugins page; the Market lists community plugins only.
  assert.deepEqual(marketInventory.filter(item => item.packageName !== 'fixture-next-plugin'), [], JSON.stringify(marketInventory))
  // This invalid mutation must reach the existing schema gate, with no installation or external requests.
  const mutation = await fetch(`${origin}/api/community-market/operations/preview`, {
    method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: '{}',
  })
  assert.equal(mutation.status, 400, await mutation.text())
  const crossOrigin = await fetch(`${origin}/api/community-market/operations/preview`, {
    method: 'POST', headers: { cookie, origin: 'https://example.invalid', 'content-type': 'application/json' }, body: '{}',
  })
  assert.equal(crossOrigin.status, 403)
  await crossOrigin.body?.cancel()
  // Market toggles and removals run through the official manager and apply live; no restart request follows.
  const disabledByMarket = await call('installations/enabled', { packageName: 'fixture-next-plugin', enabled: false })
  assert.equal(disabledByMarket.application, 'applied', JSON.stringify(disabledByMarket))
  assert.equal((await rpc('listBundles')).find(row => row.name === 'fixture-next-plugin')?.enabled, false)
  assert.equal((await call('installations')).installations.find(item => item.packageName === 'fixture-next-plugin')?.enabled, false)
  const enabledByMarket = await call('installations/enabled', { packageName: 'fixture-next-plugin', enabled: true })
  assert.equal(enabledByMarket.application, 'applied', JSON.stringify(enabledByMarket))
  await call('installations/enabled', { packageName: 'dsh-community-market', enabled: false }, 400)
  await call('operations/preview', { action: 'uninstall', bundleId: 'fixture-next-plugin' }, 400)
  const preview = await call('operations/preview', { action: 'uninstall', packageName: 'fixture-next-plugin' })
  assert.equal(preview.packageName, 'fixture-next-plugin')
  const removed = await call('operations/execute', { previewId: preview.previewId })
  assert.equal(removed.packageName, 'fixture-next-plugin')
  assert.equal(removed.application, 'applied', JSON.stringify(removed))
  assert.equal(removed.restartToken, undefined)
  assert.equal((await call('installations')).installations.some(item => item.packageName === 'fixture-next-plugin'), false)
  assert.equal((await rpc('listBundles')).some(row => row.name === 'fixture-next-plugin' && row.installed), false)
  const page = await fetch(`${origin}/`, { headers: { cookie } })
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.ok(html.includes('dsh-community-market'), 'Market client must appear in the boot manifest')
  assert.ok(html.includes('"id":"dsh-plugin-desktop-beta"'), 'Next window controls must be a client boot entry')
  assert.ok(html.includes('@agents-anywhere/dsh-agent-bridge'), 'Remote v3 client must appear in the boot manifest')
  assert.ok(html.includes('"id":"@deepseek-ai/dsh-client-ui-account-notifications"'), 'Account notification cards must be a client boot entry')
  assert.ok(html.includes(ACCOUNT_NOTIFICATIONS_INTERVAL_MARKER), 'Account notifications must receive their polling interval')
  assert.equal(html.includes('"id":"dshmarket"'), false, 'The other market client must be unloaded')
  const installedAgain = await rpc('installBundle', { spec: fixture })
  assert.equal(installedAgain.application, 'applied', JSON.stringify(installedAgain))
  assert.ok((await rpc('listBundles')).some(row => row.name === 'fixture-next-plugin' && row.installed && row.enabled && row.removable))
  await rpc('setBundleEnabled', { name: 'fixture-next-plugin', enabled: false })
  assert.equal((await rpc('listBundles')).find(row => row.name === 'fixture-next-plugin')?.enabled, false)
  // A market can install a new release before the official manager removes a different plugin.
  // Keep that release in the lockfile to exercise pnpm's verification, not just resolution.
  registry = await startRecentRegistry(home, executable, bundledPnpmEntry(NEXT_PACKAGE))
  writeFileSync(join(dir, '.npmrc'), `@dsh-next-fixture:registry=${registry.origin}\n`)
  const policyFile = join(dir, 'pnpm-workspace.yaml')
  const policy = `minimumReleaseAge: 1440\nstoreDir: ${JSON.stringify(join(home, 'store'))}\n`
  writeFileSync(policyFile, policy)
  runner = createPackageRunner(pnpmInvocation, dir)
  const recent = await createDesktopPluginRuntime(runner, dir, home)
    .runPlugin('desktop', ['add', '--ignore-scripts', '--save-exact', `${registry.name}@${registry.version}`])
  assert.equal(recent.exitCode, 0, JSON.stringify(recent))
  const uninstalled = await rpc('removeBundle', { name: 'fixture-next-plugin' })
  assert.equal(uninstalled.application, 'applied', JSON.stringify(uninstalled))
  assert.equal((await rpc('listBundles')).some(row => row.name === 'fixture-next-plugin'), false)
  const withRecentDependency = await rpc('installBundle', { spec: fixture })
  assert.equal(withRecentDependency.application, 'applied', JSON.stringify(withRecentDependency))
  const recovery = new NextRecovery(manager)
  recovery.checkpoint('desktop')
  const checkpoint = recovery.checkpoints('desktop')[0]
  const removedAgain = await rpc('removeBundle', { name: 'fixture-next-plugin' })
  assert.equal(removedAgain.application, 'applied', JSON.stringify(removedAgain))
  assert.equal(readFileSync(policyFile, 'utf8'), policy, 'Desktop policy must not rewrite Profile configuration')
  const finalManifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  assert.equal(finalManifest.dependencies[registry.name], registry.version)
  assert.equal(finalManifest.dsh.profile.bundles.includes('fixture-next-plugin'), false)
  await runner.dispose()
  await stop()
  // Reinstall dependencies after restoring a manifest that refers to a removed plugin. The restored
  // manifest is ahead of the lockfile by design, so this repeats the flag the recovery assistant
  // passes: a frozen install, which is pnpm's default under CI, refuses that reconciliation.
  await recovery.restore('desktop', checkpoint.id)
  runner = createPackageRunner(pnpmInvocation, dir)
  const reconcile = runner.runPlugin(['install', '--offline', '--ignore-scripts', '--no-frozen-lockfile'], dir)
  let reconciliationOutput = ''
  reconcile.stdout.on('data', chunk => { reconciliationOutput += chunk })
  reconcile.stderr.on('data', chunk => { reconciliationOutput += chunk })
  assert.equal((await reconcile.done).exitCode, 0, reconciliationOutput)
  await runner.dispose()
  ;({ origin, cookie } = await boot('desktop'))
  assert.ok((await rpc('listBundles')).some(row => row.name === 'fixture-next-plugin' && row.installed), 'Rollback must restore the removed plugin before reboot')
  await stop()
  writeFileSync(join(dir, 'cordis.patch.yml'), ': broken: [yaml')
  await manager.recover('desktop')
  assert.deepEqual(manager.features('desktop'), { remoteControl: false, market: false })
  const recovered = await boot('desktop')
  const recoveredPage = await fetch(`${recovered.origin}/`, { headers: { cookie: recovered.cookie } })
  assert.equal(recoveredPage.status, 200)
  const recoveredHtml = await recoveredPage.text()
  assert.equal(recoveredHtml.includes('dsh-community-market'), false)
  assert.equal(recoveredHtml.includes('@agents-anywhere/dsh-agent-bridge'), false)
  assert.equal(recoveredHtml.includes('@agents-anywhere/dsh-tokens-anywhere'), false)
  assert.ok(recoveredHtml.includes('"id":"dsh-plugin-desktop-beta"'), 'Recovery must retain basic window controls')
  await stop()
  manager.create('work')
  assert.deepEqual(manager.features('work'), { remoteControl: false, market: false }, 'New Profiles must leave markets off')
  manager.select('work')
  const switched = await boot(manager.active)
  ;({ origin, cookie } = switched)
  assert.equal(manager.active, 'work')
  for (const name of ['dsh-community-market', 'dshmarket']) {
    const row = (await rpc('listBundles')).find(bundle => bundle.name === name)
    assert.ok(row && !row.enabled && row.readOnlyReason === undefined, `${name} must remain selectable while off`)
  }
  const enableMarket = await rpc('setBundleEnabled', { name: 'dsh-community-market', enabled: true })
  assert.equal(enableMarket.application, 'applied', JSON.stringify(enableMarket))
  const switchedState = await fetch(`${switched.origin}/api/community-market/state`, { headers: { cookie: switched.cookie } })
  assert.equal(switchedState.status, 200)
  await switchedState.body?.cancel()
  await stop()
  // The official Computer Use bundle mounts a computer-use registry of its own; Computer Use (Next)
  // keeps its registry in a separate realm, so both start. When the upstream release enables `ui-cua`
  // by default, `cua-provider-registry` is already mounted in the root realm, so skip the synthetic row.
  manager.create('computer-use-registries')
  if (!OFFICIAL_CUA_DEFAULT_ENABLED) {
    writeFileSync(join(manager.directory('computer-use-registries'), 'cordis.patch.yml'),
      "- insert:\n    - id: official-computer-use-registry\n      name: '@deepseek-ai/dsh-computer-use'\n")
  }
  ;({ origin, cookie } = await boot('computer-use-registries'))
  const registries = (await rpc('listPlugins')).filter(row => row.moduleName === '@deepseek-ai/dsh-computer-use')
  assert.equal(registries.length, 2, JSON.stringify(registries))
  for (const row of registries) assert.equal(row.fiberPhase, 'active', JSON.stringify(row))
  await stop()
  if (process.argv.includes('--computer-use')) {
    manager.create('computer-use')
    manager.finishOnboarding('computer-use', { features: { remoteControl: false, market: false }, computerUse: true })
    assert.equal(manager.onboardingRequired('computer-use'), false)
    const enabled = await boot('computer-use')
    const rpcId = crypto.randomUUID()
    const response = await fetch(`${enabled.origin}/api/pluginManager/listPlugins`, {
      method: 'POST', headers: { cookie: enabled.cookie, origin: enabled.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: 'pluginManager/listPlugins', payload: { args: {} } }),
    })
    assert.equal(response.status, 200)
    const reply = await response.json()
    assert.equal(reply.rpcId, rpcId)
    assert.equal(reply.result.ok, true, JSON.stringify(reply))
    const provider = reply.result.value.find(row => row.moduleName === '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native')
    assert.equal(provider?.enabled, true)
    assert.equal(provider?.fiberPhase, 'active', JSON.stringify(provider))
    // Onboarding writes a normal Profile row; official settings must remain authoritative.
    ;({ origin, cookie } = enabled)
    const disabled = await rpc('setPluginEnabled', { id: provider.entryId, enabled: false })
    assert.equal(disabled.application, 'applied', JSON.stringify(disabled))
    assert.equal((await rpc('listPlugins')).find(row => row.entryId === provider.entryId)?.enabled, false)
    assert.equal(manager.computerUseEnabled('computer-use'), false)
    await stop()
    console.log('Onboarding Cua native provider activation and teardown passed without capturing screens, sending input or prompting for OS permissions.')
  }
  manager.create('core-disabled')
  writeFileSync(join(manager.directory('core-disabled'), 'cordis.patch.yml'), '- id: storage-domain\n  disabled: true\n')
  await assert.rejects(boot('core-disabled'), /Desktop core services unavailable:.*storageDomain/u,
    'Missing core services must fail startup explicitly instead of showing an empty session list')
  await host.stop()
  host = undefined
  console.log(`Next Host smoke passed (${process.argv.includes('--electron') ? 'Electron Node mode' : 'Node'}): authenticated ${upstreamVersion} Web, mixed-version Profile isolation, persisted workspace/session reads, translation limits, no Tokens entry, official Connectors tab available and uninstalled connectors absent from the ordinary list, exclusive market selection and independent AA persisted, official row toggles, dshmarket offline install and cross-market toggle and removal through the official manager, official install/remove with a freshly published locked dependency, native dshmarket update origin gate, graceful shutdown, recovery boot, profile switch and a second computer-use registry beside Computer Use (Next).`)
} finally {
  await runner?.dispose()
  await host?.stop()
  await registry?.stop()
  rmSync(home, { recursive: true, force: true })
}

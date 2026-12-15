import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(import.meta.dirname, '..')
const nextRoot = join(root, 'dsh-desktop-next')
const betaRoot = join(root, 'dsh-plugin-desktop-beta')

const SYNCED_FILES = [
  'package.json',
  'cordis.patch.yml',
  'host.cordis.patch.yml',
  'tsconfig.json',
  'tsconfig.packaging.json',
  'tsdown.config.ts',
  'vite.client.config.ts',
  'vite.native-ui.config.ts',
  'vitest.config.ts',
]

const SYNCED_DIRECTORIES = [
  'assets',
  'scripts',
  'src',
  'tests',
]

const OBSOLETE_BETA_FILES = [
  'components.json',
  'tsconfig.client.json',
  'tsconfig.native-ui.json',
  'tsconfig.tests.client.json',
  'tsconfig.tests.json',
]

// Beta and Next may follow different upstream releases (the beta and next channels in
// upstream.json). While they do, each keeps its own upstream-family dependency pins in
// package.json, and the official packages it offers among `dsh.optionalBundles` there;
// the API differences live only in these files.
const UPSTREAM_FAMILY_FILES = [
  'src/upstream-family.ts',
  'src/upstream-family-labels.ts',
  'src/upstream-family-preload.ts',
  'src/client/upstream-family.ts',
  'scripts/upstream-family.ts',
  'tests/upstream-family.ts',
]

// Modules, scripts and specs that only a variant whose release offers their upstream APIs carries. While the
// releases differ, a file below these directories may exist in one variant only; the other variant's
// upstream-family files export what its shared code imports in their place.
const UPSTREAM_FAMILY_DIRECTORIES = [
  'src/upstream-family/',
  'scripts/upstream-family/',
  'tests/upstream-family/',
]

function isUpstreamFamilyModule(relativePath) {
  return UPSTREAM_FAMILY_DIRECTORIES.some(directory => relativePath.startsWith(directory))
}

function isUpstreamFamily(relativePath) {
  return UPSTREAM_FAMILY_FILES.includes(relativePath) || isUpstreamFamilyModule(relativePath)
}

const UPSTREAM_FAMILY_DEPENDENCY = /^@deepseek-ai\/(?:dsh|dsh-.+|cordis|cordis-plugin-.+|schemastery|cosmokit)$/u
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']

function withoutUpstreamFamily(manifest) {
  const copy = { ...manifest }
  for (const field of DEPENDENCY_FIELDS) {
    if (copy[field] === undefined) continue
    const rest = Object.entries(copy[field]).filter(([name]) => !UPSTREAM_FAMILY_DEPENDENCY.test(name))
    if (rest.length > 0) copy[field] = Object.fromEntries(rest)
    else delete copy[field]
  }
  if (Array.isArray(copy.dsh?.optionalBundles)) {
    copy.dsh = { ...copy.dsh, optionalBundles: copy.dsh.optionalBundles.filter(name => !UPSTREAM_FAMILY_DEPENDENCY.test(name)) }
  }
  return copy
}

/**
 * Compare two manifests, ignoring upstream-family dependency pins and optional bundles.
 * @param left - one variant's package.json text.
 * @param right - the other variant's package.json text.
 * @returns whether everything but those pins and bundles is identical.
 */
export function sameOutsideUpstreamFamily(left, right) {
  return JSON.stringify(withoutUpstreamFamily(JSON.parse(left))) === JSON.stringify(withoutUpstreamFamily(JSON.parse(right)))
}

/**
 * Keep the target's own upstream-family pins and optional bundles in a manifest synced from the other variant.
 * @param synced - the source manifest after the variant transform.
 * @param target - the target manifest before the sync.
 * @returns the synced manifest text with the target's pins, each dependency map sorted by name, and the target's
 * upstream-family optional bundles after the shared ones.
 */
export function keepUpstreamFamily(synced, target) {
  const manifest = JSON.parse(synced)
  const own = JSON.parse(target)
  for (const field of DEPENDENCY_FIELDS) {
    if (manifest[field] === undefined && own[field] === undefined) continue
    const entries = [
      ...Object.entries(manifest[field] ?? {}).filter(([name]) => !UPSTREAM_FAMILY_DEPENDENCY.test(name)),
      ...Object.entries(own[field] ?? {}).filter(([name]) => UPSTREAM_FAMILY_DEPENDENCY.test(name)),
    ].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    manifest[field] = Object.fromEntries(entries)
  }
  if (Array.isArray(manifest.dsh?.optionalBundles) || Array.isArray(own.dsh?.optionalBundles)) {
    manifest.dsh = { ...manifest.dsh, optionalBundles: [
      ...(manifest.dsh?.optionalBundles ?? []).filter(name => !UPSTREAM_FAMILY_DEPENDENCY.test(name)),
      ...(own.dsh?.optionalBundles ?? []).filter(name => UPSTREAM_FAMILY_DEPENDENCY.test(name)),
    ] }
  }
  return `${JSON.stringify(manifest, null, 2)}\n`
}

const BINARY_EXTENSIONS = new Set(['.png', '.webp', '.ico', '.icns'])

function isBinaryPath(relativePath) {
  return BINARY_EXTENSIONS.has(extname(relativePath).toLowerCase())
}

const FILE_SPECIFIC_PAIRS = {
  'cordis.patch.yml': [
    ["- id: product-analytics\n  disabled: true\n# dsh 0.3 mounts the Office skill in the Web bundle; Next mounts it itself from the bundled payload\n# (see src/host/office.ts), and two providers under one name cannot coexist.\n- id: skill-office\n  disabled: true",
     "- id: product-analytics\n  disabled: true"],
  ],
  'package.json': [
    [
      '"description": "Experimental upstream-inspired DSH Desktop with Profiles, recovery, remote control and Community Market"',
      '"description": "Desktop Beta integration for the DeepSeek Harness"',
    ],
    ['--channel next', '--channel beta'],
    [
      'Agentic coding desktop for the DeepSeek Harness (Next)',
      'Agentic coding desktop for the DeepSeek Harness (Beta)',
    ],
    ['"desktopName": "dsh-desktop-next.desktop"', '"desktopName": "dsh-desktop-beta.desktop"'],
    ['"executableName": "dsh-desktop-next"', '"executableName": "dsh-desktop-beta"'],
    ['"packageName": "dsh-desktop-next"', '"packageName": "dsh-desktop-beta"'],
  ],
  'src/data-directory.ts': [
    ["join(userHome, '.dsh')", "join(userHome, '.dsh-beta')"],
  ],
  'tests/data-directory.spec.ts': [
    ["join(user, '.dsh')", "join(user, '.dsh-beta')"],
  ],
  'src/native-ui/onboarding.tsx': [
    ['<span>NEXT</span>', '<span>BETA</span>'],
  ],
  // dsh 0.3 moves client components to the `/client` entry; Beta (0.2.2) still
  // resolves them from the package root. Next imports the client entry.
  'scripts/verify-frontend.mjs': [
    ["const primitivesSource = readFileSync(require.resolve('@deepseek-ai/dsh-client-ui-primitives/client'), 'utf8')\nconst exported = new Set([\n  ...(primitivesSource.match(/export \\{([^}]+)\\};/s)?.[1]?.split(',').map(name => name.trim().split(/\\s+as\\s+/u).pop()) ?? []),\n  ...[...primitivesSource.matchAll(/exports\\.([A-Za-z_$][\\w$]*)\\s*=/gu)].map(match => match[1]),\n])",
     "const primitivesSource = readFileSync(require.resolve('@deepseek-ai/dsh-client-ui-primitives'), 'utf8')\nconst exported = new Set(primitivesSource.match(/export \\{([^}]+)\\};/s)?.[1]?.split(',').map(name => name.trim()) ?? [])"],
  ],
  'scripts/verify-host.mjs': [
    ["'@deepseek-ai/dsh-agent-team'", "'@deepseek-ai/dsh-experimental-agent-team-profile'"],
    ["  const registries = (await rpc('listPlugins')).filter(row => row.moduleName === '@deepseek-ai/dsh-computer-use')\n  // dsh 0.3 inventories the isolated Next registry as a group entry (skipped), so only the official row lists;\n  // the Next side proves itself through its settings route.\n  assert.equal(registries.length, 1, JSON.stringify(registries))\n  assert.equal(registries[0]?.fiberPhase, 'active', JSON.stringify(registries[0]))\n  const nextComputerUse = await fetch(`${origin}/api/desktop-next/computer-use`, { headers: { cookie } })\n  assert.equal(nextComputerUse.status, 200, await nextComputerUse.clone().text())\n  await nextComputerUse.body?.cancel()",
     "  const registries = (await rpc('listPlugins')).filter(row => row.moduleName === '@deepseek-ai/dsh-computer-use')\n  assert.equal(registries.length, 2, JSON.stringify(registries))\n  for (const row of registries) assert.equal(row.fiberPhase, 'active', JSON.stringify(row))"],
    ["  // dsh 0.3 folds Agent Team into the base bundles, enabled by default.\n  for (const rowId of ['agent-team', 'ui-agent-team']) {\n    const bundle = availableBundles.find(row => row.rows.some(entry => entry.rowId === rowId))\n    assert.ok(bundle, `Official Plugins overview must offer ${rowId}`)\n    assert.equal(bundle.enabled, true, `${rowId} must start enabled in ${bundle.name}`)\n    assert.equal(bundle.error, undefined)\n  }",
     "  // dsh 0.1.7 deleted `-web-profile` and merged its `ui-agent-team` row into `-profile`.\n  for (const [name, rowIds] of [\n    ['@deepseek-ai/dsh-experimental-agent-team-profile', ['agent-team', 'ui-agent-team']],\n  ]) {\n    const bundle = availableBundles.find(row => row.name === name)\n    assert.ok(bundle, `Official Plugins overview must offer ${name}`)\n    assert.equal(bundle.optional, true)\n    assert.equal(bundle.enabled, false, 'Team bundles must remain opt-in')\n    assert.equal(bundle.removable, false)\n    assert.equal(bundle.error, undefined)\n    for (const rowId of rowIds) assert.ok(bundle.rows.some(row => row.rowId === rowId), JSON.stringify(bundle))\n  }"],
  ],
  // dsh 0.3 holds unknown HTTP API routes pending a mux Peer; the native gate
  // probe forwards a real static document instead of an unknown API route.
  'scripts/verify-desktop-runtime.mjs': [
    ["const nativeRequest = new Request('dsh-app://app/index.html', { headers: { 'x-dsh-desktop-renderer': first.token } })",
     "const nativeRequest = new Request('dsh-app://app/api/no-such-route', { headers: { 'x-dsh-desktop-renderer': first.token } })"],
    ["assert.equal(native.status, 200, 'Authenticated Desktop forwarding passes the native gate')",
     "assert.notEqual(native.status, 403, 'Authenticated Desktop forwarding passes the native gate')"],
  ],
  'src/client/DesktopSettingsSection.tsx': [
    ["from '@deepseek-ai/dsh-client-ui-primitives/client'", "from '@deepseek-ai/dsh-client-ui-primitives'"],
  ],
  'src/client/computer-use-command-ui.tsx': [
    ["from '@deepseek-ai/dsh-client-ui-primitives/client'", "from '@deepseek-ai/dsh-client-ui-primitives'"],
  ],
  'src/client/computer-use.tsx': [
    ["from '@deepseek-ai/dsh-client-ui-primitives/client'", "from '@deepseek-ai/dsh-client-ui-primitives'"],
  ],
  'src/client/launch-presets.tsx': [
    ["from '@deepseek-ai/dsh-client-ui-primitives/client'", "from '@deepseek-ai/dsh-client-ui-primitives'"],
  ],
  'src/client/onboarding.tsx': [
    ["from '@deepseek-ai/dsh-client-ui-primitives/client'", "from '@deepseek-ai/dsh-client-ui-primitives'"],
  ],
  'src/client/permissions.tsx': [
    ["from '@deepseek-ai/dsh-client-ui-primitives/client'", "from '@deepseek-ai/dsh-client-ui-primitives'"],
  ],
  'src/client/plugin-controls.tsx': [
    ["from '@deepseek-ai/dsh-client-ui-primitives/client'", "from '@deepseek-ai/dsh-client-ui-primitives'"],
  ],
  'src/client/settings.tsx': [
    ["from '@deepseek-ai/dsh-client-ui-primitives/client'", "from '@deepseek-ai/dsh-client-ui-primitives'"],
  ],
  'src/client/updates.tsx': [
    ["from '@deepseek-ai/dsh-client-ui-primitives/client'", "from '@deepseek-ai/dsh-client-ui-primitives'"],
  ],
  'tests/recovery.spec.ts': [
    ["'@deepseek-ai/dsh-agent-team',", "'@deepseek-ai/dsh-experimental-agent-team-profile',"],
  ],
  'tests/cua-permissions.spec.ts': [
    ["async function mount() {\n  const fiber = ctx.plugin(Provider)\n  await fiber\n  // dsh 0.3 mounts the runtime as a child plugin; driver creation lands after the outer apply.\n  await vi.waitFor(() => expect(native.create).toHaveBeenCalledOnce(), { timeout: 15_000 }) // Never run calls if the native mock was bypassed.\n  return fiber\n}",
     "async function mount() {\n  const fiber = ctx.plugin(Provider)\n  await fiber\n  expect(native.create).toHaveBeenCalledOnce() // Never run calls if the native mock was bypassed.\n  return fiber\n}"],
    ["import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'\nimport * as Provider from '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native'",
     "import * as Provider from '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native'"],
    ["  ctx = new Context()\n  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })\n  await ctx.plugin(ComputerUseRegistry)\n  await installToolExecution(ctx)",
     "  ctx = new Context()\n  await ctx.plugin(ComputerUseRegistry)\n  await ctx.plugin(SystemPrompt)\n  await ctx.plugin(ToolRuntime)\n  await installToolExecution(ctx)"],
  ],
  'tests/plugin-detail-navigation.spec.ts': [
    ["  card.props.onOpen(card.props.pkg)\n  expect(component(app.page(), 'PackageDetail')?.props.pkg.name).toBe('official-team')",
     "  card.props.onOpen()\n  expect(component(app.page(), 'PackageDetail')?.props.pkg.name).toBe('official-team')"],
    ["  card.props.onOpen(card.props.pkg)\n  const detail = render(component(app.page(), 'PackageDetail')!)",
     "  card.props.onOpen()\n  const detail = render(component(app.page(), 'PackageDetail')!)"],
  ],
  'tests/official-diagnostics.spec.ts': [
    ["  expect(readPluginInventory).toHaveBeenCalledExactlyOnceWith(ctx, expect.any(Function))",
     "  expect(readPluginInventory).toHaveBeenCalledExactlyOnceWith(ctx)"],
  ],
  'tests/profiles.spec.ts': [
    ["  const [claude, codex] = ON_DEMAND_BUNDLES as [string, string]\n  // Codex pins an older release.\n  saveOnDemand(dir, { [claude]: release, [codex]: '0.2.1-rc.5' })\n  const pnpm = fakePnpm(manager.home)\n  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)\n  try {\n    const profile = loadNextProfile(dir, manager.home, NEXT_PACKAGE, pnpm.invocation)\n    expect(pnpm.calls()).toEqual([{ args: ['--config.offline=true', 'remove', codex], cwd: realpathSync(dir) }])\n    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))\n    expect(manifest.dependencies).toEqual({ [claude]: release })\n    expect(manifest.dsh.profile.bundles).toContain(claude)\n    expect(manifest.dsh.profile.bundles).not.toContain(codex)\n    expect(existsSync(join(dir, 'node_modules', codex))).toBe(false)\n    expect(profile.layers.map(layer => layer.packageName)).toContain(claude)\n    expect(profile.layers.map(layer => layer.packageName)).not.toContain(codex)\n    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`removed ${codex} from Profile desktop`))",
     "  const [claude, codex, computerUse] = ON_DEMAND_BUNDLES as [string, string, string]\n  // Codex pins an older release; Computer Use was saved for one but never placed.\n  saveOnDemand(dir, { [claude]: release, [codex]: '0.2.1-rc.5', [computerUse]: '0.2.2-alpha.3' }, { [computerUse]: undefined })\n  const pnpm = fakePnpm(manager.home)\n  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)\n  try {\n    const profile = loadNextProfile(dir, manager.home, NEXT_PACKAGE, pnpm.invocation)\n    expect(pnpm.calls()).toEqual([{ args: ['--config.offline=true', 'remove', codex, computerUse], cwd: realpathSync(dir) }])\n    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))\n    expect(manifest.dependencies).toEqual({ [claude]: release })\n    expect(manifest.dsh.profile.bundles).toContain(claude)\n    expect(manifest.dsh.profile.bundles).not.toContain(codex)\n    expect(manifest.dsh.profile.bundles).not.toContain(computerUse)\n    expect(existsSync(join(dir, 'node_modules', codex))).toBe(false)\n    expect(profile.layers.map(layer => layer.packageName)).toContain(claude)\n    expect(profile.layers.map(layer => layer.packageName)).not.toContain(codex)\n    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`removed ${codex}, ${computerUse} from Profile desktop`))"],
  ],
  'tests/window-styles.spec.ts': [
    ["  // dsh 0.3 ships the dock layout as its own client package.\n  const dockkit = client('dsh-client-ui-dockkit')\n  for (const hook of [/\"data-dockkit-content\":/u, /\"data-dockkit-pane\":/u]) expect(dockkit).toMatch(hook)",
     "  // The dock layout ships inside the frontend bundle, not as its own client package.\n  const frontend = frontendAssets('.js')\n  for (const hook of ['\"data-dockkit-content\":', '\"data-dockkit-pane\":']) expect(frontend).toContain(hook)"],
  ],
  'tests/host-office.spec.ts': [
    ["import { globalToolNames } from '../src/upstream-family.ts'\nimport { installNativeToolRoot, installSessionProjectionDependencies } from './upstream-family.ts'\nimport { scopeOf } from '@deepseek-ai/dsh-scope'",
     "import { globalToolNames } from '../src/upstream-family.ts'\nimport { installNativeToolRoot, installSessionProjectionDependencies } from './upstream-family.ts'"],
    ["    const config = join(root, 'cordis.yml')\n    await writeFile(config, [\n      '- name: agents', '- name: systemPrompt', '- name: tools', '- name: skills', '- name: office',\n      '  config:', `    source: ${JSON.stringify(source)}`,\n      `    root: ${JSON.stringify(join(root, 'installed'))}`, '',\n    ].join('\\n'))\n    const pluginFibers = new Set<any>()\n    ctx.on('internal/plugin', (fiber) => { pluginFibers.add(fiber) })\n    await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(config).href } })\n    await ctx.loader.await()\n    for (const entry of ctx.loader.entries()) await entry.fiber?.await()\n    await installNativeToolRoot(ctx)\n    expect((await ctx.skills.list()).map(skill => skill.name)).toEqual(['office'])\n    expect((await ctx.skills.get('office'))?.resourceBase).toEqual({ kind: 'directory', path: join(assets, 'office').split(sep).join('/') })\n    expect((await ctx.skills.get('office'))?.content).toContain('document_render')\n    const workspaceFiber = [...pluginFibers].find(fiber => fiber.name === 'tool-workspace-dependencies')\n    expect(workspaceFiber).toBeDefined()\n    let knownNames: string[] = []\n    await ctx.plugin(Object.assign((probeCtx: Context) => { knownNames = [...(probeCtx.tools as unknown as { names(scope?: unknown): { known: Iterable<string> } }).names(scopeOf(workspaceFiber!.ctx)).known] }, { inject: ['tools'] }))\n    expect(knownNames).toContain('load_workspace_dependencies')",
     "    const config = join(root, 'cordis.yml')\n    await writeFile(config, [\n      '- name: agents', '- name: systemPrompt', '- name: tools', '- name: skills', '- name: office',\n      '  config:', `    source: ${JSON.stringify(source)}`,\n      `    root: ${JSON.stringify(join(root, 'installed'))}`, '',\n    ].join('\\n'))\n    await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(config).href } })\n    await ctx.loader.await()\n    for (const entry of ctx.loader.entries()) await entry.fiber?.await()\n    await installNativeToolRoot(ctx)\n    expect((await ctx.skills.list()).map(skill => skill.name)).toEqual(['office', 'office-docx', 'office-export-pdf', 'office-pptx', 'office-recalculate', 'office-render', 'office-xlsx'])\n    expect((await ctx.skills.get('office-pptx'))?.resourceBase).toEqual({ kind: 'directory', path: join(assets, 'office-pptx').split(sep).join('/') })\n    expect((await ctx.skills.get('office-pptx'))?.content).toContain('office-render')\n    expect((await ctx.skills.get('office-pptx'))?.content).not.toContain(nodeDirectory)\n    const content = (await ctx.skills.get('office-render'))?.content ?? ''\n    expect(content).toContain('libreofficeKit')\n    expect(content).toContain(JSON.stringify(join(nodeDirectory, nodeName)).slice(1, -1))\n    expect(content).toContain(JSON.stringify(join(dirname(require.resolve('@deepseek-ai/libreoffice-kit/package.json')), 'lib', 'cli.js')).slice(1, -1))\n    expect(globalToolNames(ctx)).toEqual(['load_workspace_dependencies'])"],
  ],
  'tests/host-platform-session.spec.ts': [
    ["  try {\n    ctx.provide('authorization', { registerFlow: () => () => {} })\n    ctx.provide('credentials', { readRecord: async () => undefined, deleteRecord: async () => {} })\n    const first = await ctx.plugin(Account)\n    await delivered.promise",
     "  try {\n    const first = await ctx.plugin(Account)\n    await delivered.promise"],
    ["  try {\n    ctx.provide('authorization', { registerFlow: () => () => {} })\n    ctx.provide('credentials', { readRecord: async () => undefined, deleteRecord: async () => {} })\n    await ctx.plugin(Account)\n    const account = ctx.get('deepseekAccount')",
     "  try {\n    await ctx.plugin(Account)\n    const account = ctx.get('deepseekAccount')"],
    ["    ctx.provide('authorization', { registerFlow: () => () => {} })\n    ctx.provide('credentials', { readRecord: async () => undefined, deleteRecord: async () => {} })\n    const provider = await ctx.plugin((scope) => {\n      const account = new Account(scope)\n      account.read = () => pending.promise\n    })",
     "    const provider = await ctx.plugin((scope) => {\n      const account = new Account(scope)\n      account.read = () => pending.promise\n    })"],
  ],
  'src/profiles.ts': [
    ["    overlayPaths: overlays,", "    overlays: overlays.flatMap(path => loadOverlayPatches('dsh-desktop-next', path)),"],
  ],
  'src/webserver.ts': [
    ["        // Replicate admit() here: calling it through the service proxy resolves `connection.authentication`\n        // against this ctx, which has not injected it.\n        const authentication = this.ctx.get('connection.authentication') as { authenticate(request: unknown): { rejection: number } | { peer: unknown } } | undefined\n        const admission = connection === undefined ? { rejection: 503 as const }\n          : !(connection as unknown as { isTrustedRequest(request: unknown): boolean }).isTrustedRequest(request) ? { rejection: 403 as const }\n          : authentication === undefined ? { rejection: 401 as const }\n          : authentication.authenticate(request)\n        if ('rejection' in admission) {\n          response.writeHead(admission.rejection, { 'cache-control': 'no-store' })",
     "        const rejection = connection === undefined ? 503 : connection.requestRejection(request)\n        if (rejection !== undefined) {\n          response.writeHead(rejection, { 'cache-control': 'no-store' })"],
    ["      handler: inner => this.observeHttp(route, async (request, response, peer) => {",
     "      handler: inner => this.observeHttp(route, async (request, response) => {"],
    ["        if (!isMarketRoute(route)) {\n          await inner(request, response, peer); return\n        }",
     "        if (!isMarketRoute(route)) {\n          await inner(request, response); return\n        }"],
    ["        await inner(request, response, peer)\n      }),",
     "        await inner(request, response)\n      }),"],
    ["    return async (request, response, peer) => {",
     "    return async (request, response) => {"],
    ["      try { await handler(request, response, peer) } catch (error) { response.off('finish', finish); response.off('close', finish); end(error); throw error }",
     "      try { await handler(request, response) } catch (error) { response.off('finish', finish); response.off('close', finish); end(error); throw error }"],
    ["    return super.registerUpgrade({ ...route, handler: (request, socket, head, peer) => {",
     "    return super.registerUpgrade({ ...route, handler: (request, socket, head) => {"],
    ["      return route.handler(request, socket, head, peer)",
     "      return route.handler(request, socket, head)"],
  ],
  'src/host/office.ts': [
    ["  await ctx.plugin(officeSkills, {\n    assetRoot: join(dirname(config.source), 'office-skills'),\n  })",
     "  await ctx.plugin(officeSkills, {\n    assetRoot: join(dirname(config.source), 'office-skills'),\n    node: join(config.source, 'dependencies', 'node', 'bin', process.platform === 'win32' ? 'node.exe' : 'node'),\n    cli: join(packageRoot, 'lib', 'cli.js'),\n  })"],
  ],
  'src/host/official-diagnostics.ts': [
    ["await readPluginInventory(ctx, (specifier, parentURL) => ctx.get('pluginPackages')?.metaOf(specifier, parentURL))",
     "await readPluginInventory(ctx)"],
  ],
  'src/platform-view.ts': [
    ["type PlatformHeaders = Pick<typeof import('@deepseek-ai/dsh-deepseek-account/client-metadata'), 'mergePlatformCookies' | 'platformClientHeaders'>",
     "type PlatformHeaders = Pick<typeof import('@deepseek-ai/dsh-deepseek-account'), 'mergePlatformCookies' | 'platformClientHeaders'>"],
    ["import('@deepseek-ai/dsh-deepseek-account/client-metadata')", "import('@deepseek-ai/dsh-deepseek-account')"],
  ],
  'vite.native-ui.config.ts': [
    ["  // dsh 0.3 ships primitives client only as a ModuleLoader bundle; the native UI\n  // bundles statically, so it compiles the shipped TypeScript sources instead.\n  resolve: { dedupe: ['react', 'react-dom'], alias: [{ find: /^@deepseek-ai\\/dsh-client-ui-primitives(\\/client)?$/, replacement: fileURLToPath(new URL('./node_modules/@deepseek-ai/dsh-client-ui-primitives/src/client/index.ts', import.meta.url)) }] },",
     "  resolve: { dedupe: ['react', 'react-dom'] },"],
  ],
}

const GLOBAL_PAIRS = [
  ['linux-unpacked/dsh-desktop-next', 'linux-unpacked/dsh-desktop-beta'],
  ['linux-arm64-unpacked/dsh-desktop-next', 'linux-arm64-unpacked/dsh-desktop-beta'],
  ["'linux-unpacked', 'dsh-desktop-next'", "'linux-unpacked', 'dsh-desktop-beta'"],
  ['ai.deepseek.dsh.desktop.next', 'ai.deepseek.dsh.desktop.beta'],
  ['dsh-desktop-next', 'dsh-plugin-desktop-beta'],
  ['DSH NEXT', 'DSH Desktop Beta'],
  ['DSH-NEXT-', 'DSH-Desktop-Beta-'],
  ["sanitizedName: 'DSH-NEXT'", "sanitizedName: 'DSH-Desktop-Beta'"],
  ['DSH_NEXT_BUILD_VERSION', 'DSH_BETA_BUILD_VERSION'],
  ['-next(?:\\.[0-9]+)?', '-beta(?:\\.[0-9]+)?'],
  ['x.y.z-next or x.y.z-next.N', 'x.y.z-beta or x.y.z-beta.N'],
  ["channel: 'next'", "channel: 'beta'"],
  ["'X-DSH-Desktop-Channel': 'next'", "'X-DSH-Desktop-Channel': 'beta'"],
  ["toBe('next')", "toBe('beta')"],
  [
    "desktopUpdateFilename(platform, result.latestVersion, 'next')",
    "desktopUpdateFilename(platform, result.latestVersion, 'beta')",
  ],
]

// Next and Beta may follow different upstream DSH runtimes. While they do, the runtime version is a
// declared difference, the upstream family above may differ, and lines between `// next-lead:start`
// and `// next-lead:end` exist only in Next. Once both follow one runtime, remove the markers so those
// lines become shared; the upstream-family files must then mirror as well.
const { channels } = JSON.parse(readFileSync(join(root, 'upstream.json'), 'utf8'))
const runtimesDiffer = channels.next.runtimePackageVersion !== channels.beta.runtimePackageVersion
const RUNTIME_PAIRS = runtimesDiffer ? [[channels.next.runtimePackageVersion, channels.beta.runtimePackageVersion]] : []

// While the runtimes differ, Beta may also release on its own, so each variant owns the product version its
// package.json declares and its package spec pins. The pair replaces only that whole version string in these
// files, before the channel suffix mapping below, so fixture versions keep following the shared mapping.
const PRODUCT_VERSION_FILES = new Set(['package.json', 'tests/package.spec.ts'])
const productVersion = directory => JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).version
const PRODUCT_VERSIONS = runtimesDiffer ? { next: productVersion(nextRoot), beta: productVersion(betaRoot) } : undefined

function withProductVersion(relativePath, text, from, to) {
  if (PRODUCT_VERSIONS === undefined || !PRODUCT_VERSION_FILES.has(relativePath)) return text
  const escaped = PRODUCT_VERSIONS[from].replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return text.replace(new RegExp(`(?<![\\w.-])${escaped}(?![\\w.-])`, 'gu'), PRODUCT_VERSIONS[to])
}

// The root check covers Beta through its `check:beta` script. While Beta follows its own upstream
// release, only Beta's full check covers it. While both follow one release, Beta mirrors Next apart
// from declared channel values and the Next suite covers the shared behavior, so Beta only builds,
// checks its frontend and runs the specs related to its channel-specific files.
export const BETA_OWN_RELEASE_CHECK = 'yarn workspace dsh-plugin-desktop-beta check'
export const BETA_MIRROR_CHECK = 'yarn workspace dsh-plugin-desktop-beta build && yarn workspace dsh-plugin-desktop-beta verify:frontend && yarn test:beta-variant'

/**
 * Choose the root `check:beta` script for the recorded upstream channels.
 * @param {{ next: { runtimePackageVersion: string }, beta: { runtimePackageVersion: string } }} [upstreamChannels] - The `upstream.json` channels.
 * @returns {string} The script the root package must declare.
 */
export function expectedBetaCheck(upstreamChannels = channels) {
  return upstreamChannels.next.runtimePackageVersion === upstreamChannels.beta.runtimePackageVersion
    ? BETA_MIRROR_CHECK
    : BETA_OWN_RELEASE_CHECK
}
const NEXT_LEAD_REGION = /^[ \t]*\/\/ next-lead:start\n[\s\S]*?^[ \t]*\/\/ next-lead:end\n/gmu

function withoutNextLead(text) {
  return text.replace(NEXT_LEAD_REGION, '')
}

export function toBetaContent(relativePath, sourceText) {
  let text = withProductVersion(relativePath, withoutNextLead(sourceText), 'next', 'beta')
  for (const [nextStr, betaStr] of FILE_SPECIFIC_PAIRS[relativePath] ?? []) {
    text = text.replaceAll(nextStr, betaStr)
  }
  for (const [nextStr, betaStr] of [...GLOBAL_PAIRS, ...RUNTIME_PAIRS]) {
    text = text.replaceAll(nextStr, betaStr)
  }
  return text
    .replace(
      /(\b\d+\.\d+\.\d+)-next(?:\.(\d+))?\b/gu,
      (_, ver, rev) => `${ver}-beta.${rev ? String(Number(rev) + 1) : '1'}`,
    )
    .replace(
      /(\b\d+\\\.\d+\\\.\d+)-next(?:\\\.(\d+))?\b/gu,
      (_, ver, rev) => `${ver}-beta\\.${rev ? String(Number(rev) + 1) : '1'}`,
    )
    .replace(
      /(\b\d+\\\\\.\d+\\\\\.\d+)-next(?:\\\\\.(\d+))?\b/gu,
      (_, ver, rev) => `${ver}-beta\\\\.${rev ? String(Number(rev) + 1) : '1'}`,
    )
}

export function toNextContent(relativePath, sourceText) {
  let text = withProductVersion(relativePath, sourceText, 'beta', 'next')
    .replace(
      /(\b\d+\\\\\.\d+\\\\\.\d+)-beta\\\\\.(\d+)\b/gu,
      (_, ver, rev) => (Number(rev) <= 1 ? `${ver}-next` : `${ver}-next\\\\.${String(Number(rev) - 1)}`),
    )
    .replace(
      /(\b\d+\\\.\d+\\\.\d+)-beta\\\.(\d+)\b/gu,
      (_, ver, rev) => (Number(rev) <= 1 ? `${ver}-next` : `${ver}-next\\.${String(Number(rev) - 1)}`),
    )
    .replace(
      /(\b\d+\.\d+\.\d+)-beta\.(\d+)\b/gu,
      (_, ver, rev) => (Number(rev) <= 1 ? `${ver}-next` : `${ver}-next.${String(Number(rev) - 1)}`),
    )
  for (const [nextStr, betaStr] of [...GLOBAL_PAIRS, ...RUNTIME_PAIRS].reverse()) {
    text = text.replaceAll(betaStr, nextStr)
  }
  for (const [nextStr, betaStr] of [...(FILE_SPECIFIC_PAIRS[relativePath] ?? [])].reverse()) {
    text = text.replaceAll(betaStr, nextStr)
  }
  return text
}

function listDirectoryFiles(baseDir, subDir) {
  const dir = join(baseDir, subDir)
  if (!existsSync(dir)) return []
  const result = []
  function walk(current) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name)
      if (entry.isDirectory()) walk(fullPath)
      else if (entry.isFile()) result.push(relative(baseDir, fullPath).split(sep).join('/'))
    }
  }
  walk(dir)
  return result
}

function collectSyncedPaths(nextDir = nextRoot, betaDir = betaRoot) {
  const paths = new Set(SYNCED_FILES)
  for (const dir of SYNCED_DIRECTORIES) {
    for (const file of listDirectoryFiles(nextDir, dir)) paths.add(file)
    for (const file of listDirectoryFiles(betaDir, dir)) paths.add(file)
  }
  return [...paths].sort()
}

/**
 * List the Beta files whose bytes differ from Next: the declared channel substitutions, plus any
 * Beta-only file. Shared behavior is already covered by the Next suite, so only these files can
 * make a Beta test behave differently.
 * @param {string} [nextDir] - Next package root.
 * @param {string} [betaDir] - Beta package root.
 * @returns {string[]} Sorted package-relative POSIX paths.
 */
export function variantSpecificFiles(nextDir = nextRoot, betaDir = betaRoot) {
  return collectSyncedPaths(nextDir, betaDir).filter(relPath => {
    const betaFile = join(betaDir, ...relPath.split('/'))
    if (!existsSync(betaFile)) return false
    const nextFile = join(nextDir, ...relPath.split('/'))
    return !existsSync(nextFile) || !readFileSync(nextFile).equals(readFileSync(betaFile))
  })
}

export function syncVariants(direction = 'beta-to-next') {
  for (const obsolete of OBSOLETE_BETA_FILES) {
    rmSync(join(betaRoot, obsolete), { force: true })
    rmSync(join(nextRoot, obsolete), { force: true })
  }
  const isBetaToNext = direction === 'beta-to-next'
  const sourceRoot = isBetaToNext ? betaRoot : nextRoot
  const targetRoot = isBetaToNext ? nextRoot : betaRoot
  const sourceName = isBetaToNext ? 'dsh-plugin-desktop-beta' : 'dsh-desktop-next'
  const targetName = isBetaToNext ? 'dsh-desktop-next' : 'dsh-plugin-desktop-beta'
  const transform = isBetaToNext ? toNextContent : toBetaContent
  const ownedByTarget = relPath => runtimesDiffer && isUpstreamFamily(relPath)

  const sourcePaths = new Set(SYNCED_FILES)
  for (const dir of SYNCED_DIRECTORIES) {
    for (const file of listDirectoryFiles(sourceRoot, dir)) sourcePaths.add(file)
  }
  for (const dir of SYNCED_DIRECTORIES) {
    for (const targetFile of listDirectoryFiles(targetRoot, dir)) {
      if (!sourcePaths.has(targetFile) && !ownedByTarget(targetFile)) {
        rmSync(join(targetRoot, ...targetFile.split('/')), { force: true })
      }
    }
  }
  for (const relPath of [...sourcePaths].sort()) {
    if (ownedByTarget(relPath)) continue
    const sourceFile = join(sourceRoot, ...relPath.split('/'))
    const targetFile = join(targetRoot, ...relPath.split('/'))
    mkdirSync(dirname(targetFile), { recursive: true })
    if (isBinaryPath(relPath)) {
      writeFileSync(targetFile, readFileSync(sourceFile))
    } else {
      const transformed = transform(relPath, readFileSync(sourceFile, 'utf8'))
      const kept = runtimesDiffer && relPath === 'package.json' && existsSync(targetFile)
        ? keepUpstreamFamily(transformed, readFileSync(targetFile, 'utf8'))
        : transformed
      const current = isBetaToNext && existsSync(targetFile) ? readFileSync(targetFile, 'utf8') : undefined
      if (current !== undefined && current !== withoutNextLead(current)) {
        // Beta cannot reproduce Next-lead lines; keep Next's copy when its shared lines already match.
        if (withoutNextLead(current) === kept) continue
        throw new Error(`${relPath} carries Next-lead lines; edit it in Next and sync with --from=next`)
      }
      writeFileSync(targetFile, kept, 'utf8')
    }
    chmodSync(targetFile, statSync(sourceFile).mode)
  }
  process.stdout.write(`verify-desktop-variants: synced ${String(sourcePaths.size)} files from ${sourceName} to ${targetName}${runtimesDiffer ? ', keeping the target\'s upstream family' : ''}\n`)
}

export function verifyVariants() {
  const differences = []
  for (const obsolete of OBSOLETE_BETA_FILES) {
    if (existsSync(join(betaRoot, obsolete))) differences.push(`${obsolete} (obsolete file must be removed)`)
  }
  const allPaths = collectSyncedPaths()
  for (const relPath of [...new Set([...allPaths, ...UPSTREAM_FAMILY_FILES])].sort()) {
    if (runtimesDiffer && isUpstreamFamilyModule(relPath)) continue
    const nextFile = join(nextRoot, ...relPath.split('/'))
    const betaFile = join(betaRoot, ...relPath.split('/'))
    if (!existsSync(nextFile) || !existsSync(betaFile)) {
      differences.push(relPath)
      continue
    }
    if (process.platform !== 'win32') {
      const nextExec = (statSync(nextFile).mode & 0o111) !== 0
      const betaExec = (statSync(betaFile).mode & 0o111) !== 0
      if (nextExec !== betaExec) {
        differences.push(`${relPath} (executable permission mismatch)`)
        continue
      }
    }
    if (runtimesDiffer && UPSTREAM_FAMILY_FILES.includes(relPath)) continue
    if (isBinaryPath(relPath)) {
      if (!readFileSync(nextFile).equals(readFileSync(betaFile))) differences.push(relPath)
    } else {
      const actualNext = readFileSync(nextFile, 'utf8')
      const actualBeta = readFileSync(betaFile, 'utf8')
      const expectedBeta = toBetaContent(relPath, actualNext)
      const expectedNext = toNextContent(relPath, actualBeta)
      const aligned = runtimesDiffer && relPath === 'package.json'
        ? sameOutsideUpstreamFamily(expectedBeta, actualBeta) && sameOutsideUpstreamFamily(expectedNext, actualNext)
        : expectedBeta === actualBeta && expectedNext === withoutNextLead(actualNext)
      if (!aligned) {
        differences.push(relPath)
      } else if (!runtimesDiffer && actualNext !== withoutNextLead(actualNext)) {
        differences.push(`${relPath} (Beta now uses Next's runtime; remove the next-lead markers and share their lines)`)
      }
    }
  }

  if (differences.length > 0) {
    throw new Error(`Desktop variant source drift between Next and Beta is not declared:\n${differences.map(path => `- ${path}`).join('\n')}`)
  }

  const betaCheck = expectedBetaCheck()
  const declaredBetaCheck = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts?.['check:beta']
  if (declaredBetaCheck !== betaCheck) {
    const reason = runtimesDiffer
      ? `Beta follows upstream ${channels.beta.runtimePackageVersion} and Next ${channels.next.runtimePackageVersion}`
      : 'Beta and Next follow one upstream release'
    throw new Error(`The root check:beta script must be ${JSON.stringify(betaCheck)} while ${reason}; it is ${JSON.stringify(declaredBetaCheck)}`)
  }

  const declared = runtimesDiffer
    ? `; Beta follows upstream ${channels.beta.runtimePackageVersion} and Next ${channels.next.runtimePackageVersion}, so their product versions (${PRODUCT_VERSIONS.beta} and ${PRODUCT_VERSIONS.next}), upstream-family pins and optional bundles, ${UPSTREAM_FAMILY_FILES.join(', ')}, the files below ${UPSTREAM_FAMILY_DIRECTORIES.join(' and ')} and Next-lead lines differ`
    : ''
  process.stdout.write(`verify-desktop-variants: ${String(allPaths.length)} files are aligned between Next and Beta${declared}\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2))
  if (args.has('--from=next') || args.has('--sync=beta') || args.has('--next-to-beta')) {
    syncVariants('next-to-beta')
  } else if (args.has('--sync') || args.has('--from=beta') || args.has('--sync=next') || args.has('--beta-to-next')) {
    syncVariants('beta-to-next')
  } else {
    verifyVariants()
  }
}

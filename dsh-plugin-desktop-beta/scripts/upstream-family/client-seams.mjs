/** Reproduce the rc.2 Desktop UI seams from the untouched, vendored official packages.
 * Run with Node from any directory. Every edit must match once; changed upstream bytes fail closed.
 * Existing official views and their controllers remain the owners of onboarding and plugin management.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { BETA_ON_DEMAND, OFFICIAL_OAR_SUBAGENTS } from '../../src/upstream-family-labels.ts'

const root = resolve(import.meta.dirname, '../../..')
const require = createRequire(join(root, 'dsh-plugin-desktop-beta/package.json'))
// The existing Vite toolchain supplies the source-map editor and composer.
const MagicString = require('magic-string')
const remapping = require('@jridgewell/remapping')
const ts = require('typescript')
const version = '0.2.3-alpha.3'

function onboarding() {
  function DesktopOnboardingNavigation({ busy, t, onBack, onSkip }) {
    return react_jsx_runtime.jsxs('footer', {
      className: DesktopOnboarding_module_css_default.navigation,
      style: { position: 'static', transform: 'none', width: 'auto' },
      children: [onBack ? react_jsx_runtime.jsxs('button', {
        type: 'button', disabled: busy, onClick: onBack,
        children: [react_jsx_runtime.jsx('span', {
          className: DesktopOnboarding_module_css_default.backIcon,
          style: { maskImage: `url(${onboarding_back_default})` }, 'aria-hidden': true,
        }), t('onboardingBack')],
      }) : react_jsx_runtime.jsx('span', {}), react_jsx_runtime.jsx('button', {
        type: 'button', disabled: busy, onClick: onSkip, children: t('onboardingSkip'),
      })],
    })
  }
  function DesktopOnboardingContinuationPage({ children, setVisible, useDocumentPortal }) {
    const Portal = useDocumentPortal()
    react.useLayoutEffect(() => {
      setVisible(true)
      globalThis.dshOnboarding?.setActive(true)
      return () => { setVisible(false); globalThis.dshOnboarding?.setActive(false) }
    }, [setVisible])
    // OnboardingSurface makes #root inert. Mount the continuation in the same body portal as the official flow.
    const content = react_jsx_runtime.jsx('div', {
      className: 'dshDesktopOnboardingContent', 'data-desktop-onboarding': 'desktop-extension',
      style: { width: '100%', height: '100%' }, children,
    })
    return react_jsx_runtime.jsx(Portal, { children: react_jsx_runtime.jsx(OnboardingSurface, { children: content }) })
  }
  function DesktopOnboardingEntry(props) {
    const account = props.useAccount(value => value)
    const renderNext = () => react_jsx_runtime.jsx(OfficialDesktopOnboardingEntry, props)
    const renderSurface = children => react_jsx_runtime.jsx(DesktopOnboardingContinuationPage, {
      children, setVisible: props.setVisible, useDocumentPortal: props.useDocumentPortal,
    })
    const renderLoading = () => renderSurface(react_jsx_runtime.jsx('div', {
      role: 'status', children: props.t('onboardingLoading'),
    }))
    return props.renderSlot('onboarding.desktop.before', {
      accountStatus: account.view?.status ?? (account.failed ? 'error' : 'loading'),
      openLogin: props.openDesktopLogin, renderSurface,
      renderNavigation: options => react_jsx_runtime.jsx(DesktopOnboardingNavigation, { ...options, t: props.t }),
      renderLoading, renderNext,
    }, { fallback: globalThis.dshDesktopSetup ? renderLoading() : renderNext() })
  }
}

// The native shell exposes no credential values. Query the official metadata APIs only.
async function readOnboardingApiKeyPresence(ctx) {
  const bridge = globalThis.dshOnboarding
  if (typeof bridge?.hasApiKey === 'function') return bridge.hasApiKey()
  if (!globalThis.dshDesktopSetup) throw new Error('desktop login bridge unavailable')
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  const [settings, providers] = await Promise.all([ctx.remote.settings.describe(), ctx.remote.llm.listConfigurableProviders()])
  if (!settings.ok || !record(settings.value) || !Array.isArray(settings.value.namespaces)
    || !providers.ok || !Array.isArray(providers.value)) throw new Error('desktop onboarding: credential directory unavailable')
  const namespaces = settings.value.namespaces
  const official = namespaces.find(item => record(item) && item.ns === 'llm-deepseek')
  if (official !== undefined && (!record(official.value) || typeof official.value.apiKeyEnv !== 'string')) {
    throw new Error('desktop onboarding: invalid official credential reference')
  }
  const refs = official === undefined ? [] : [official.value.apiKeyEnv]
  for (const provider of providers.value) {
    if (!record(provider) || typeof provider.settingsNs !== 'string' || !Array.isArray(provider.settingsPath)) {
      throw new Error('desktop onboarding: invalid provider address')
    }
    let value = namespaces.find(item => record(item) && item.ns === provider.settingsNs)?.value
    for (const key of provider.settingsPath) {
      if (typeof key !== 'string') throw new Error('desktop onboarding: invalid provider path')
      value = record(value) ? value[key] : undefined
    }
    if (record(value) && typeof value.apiKeyEnv === 'string') refs.push(value.apiKeyEnv)
  }
  const unique = [...new Set(refs)]
  const states = {}
  for (let offset = 0; offset < unique.length; offset += 64) {
    const result = await ctx.remote.credentials.describe(unique.slice(offset, offset + 64))
    if (!result.ok || !record(result.value)) throw new Error('desktop onboarding: credential metadata unavailable')
    Object.assign(states, result.value)
  }
  for (const ref of unique) {
    if (!record(states[ref]) || typeof states[ref].configured !== 'boolean') {
      throw new Error('desktop onboarding: missing credential metadata')
    }
  }
  return unique.some(ref => states[ref].configured)
}

// One body element scrolls every view of the Plugins page, and upstream leaves its position to whatever the last view
// left. Each view's position is recorded as the body scrolls, so a deeper view (a plugin's page, a component row's
// page, a More list) returns to the place its parent view was left at.
function desktopScrollMemory() {
  const positions = new Map()
  let body = null
  let key
  let depth = 0
  const record = () => { if (body !== null && key !== undefined) positions.set(key, body.scrollTop) }
  return {
    ref: element => {
      body?.removeEventListener('scroll', record)
      body = element
      body?.addEventListener('scroll', record, { passive: true })
    },
    view: (next, nextDepth) => {
      const back = key !== undefined && nextDepth < depth
      key = next
      depth = nextDepth
      // A view left before it was ever scrolled was left at its top.
      if (back && body !== null) body.scrollTop = positions.get(next) ?? 0
    },
  }
}

// The official sidebar keeps its pin choices in memory, so every launch shows its entries again. Desktop keeps them
// with the official store's localStorage persistence under a key of its own; a stored value other than a list of
// panel ids is dropped before the store reads it.
function desktopPanelPinsPersistence() {
  if (typeof localStorage === 'undefined') return undefined
  const name = 'dsh-desktop.sidebar.panel-pins'
  try {
    const raw = localStorage.getItem(name)
    const value = raw === null ? null : JSON.parse(raw)
    if (raw !== null && !(Array.isArray(value?.unpinned) && value.unpinned.every(id => typeof id === 'string'))) localStorage.removeItem(name)
  } catch {
    // An unparsable value is dropped as well; storage that refuses even that keeps the choices in memory.
    try { localStorage.removeItem(name) } catch { return undefined }
  }
  return { persist: { name } }
}

function patchPackage(name, edit, entry = () => 'lib/client.js') {
  const temp = mkdtempSync(join(tmpdir(), 'dsh-client-seam-'))
  try {
    execFileSync('tar', ['-xzf', join(root, `vendor/dsh-runtime/${version}/deepseek-ai-${name}-${version}.tgz`), '-C', temp])
    const cwd = join(temp, 'package')
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    git('init', '-q')
    git('add', '.')
    const file = entry(cwd)
    const source = readFileSync(join(cwd, file), 'utf8')
    const code = new MagicString(source)
    const once = (before, after) => {
      const at = source.indexOf(before)
      assert.ok(at >= 0 && source.indexOf(before, at + before.length) === -1, `${name}: expected unique ${before}`)
      code.overwrite(at, at + before.length, after)
    }
    const replaceFunction = (name, replacement) => {
      const nodes = []
      const visit = node => {
        if (ts.isFunctionDeclaration(node) && node.name?.text === name) nodes.push(node)
        ts.forEachChild(node, visit)
      }
      const parsed = ts.createSourceFile('client.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
      visit(parsed)
      assert.equal(nodes.length, 1, name)
      code.overwrite(nodes[0].getStart(parsed), nodes[0].end, replacement)
    }
    const append = (file, text) => writeFileSync(join(cwd, file), `${readFileSync(join(cwd, file), 'utf8')}\n${text}\n`)
    edit({ once, replaceFunction, append, cwd })
    if (existsSync(join(cwd, `${file}.map`))) {
      const map = remapping([JSON.parse(code.generateMap({ file, source: file, hires: true }).toString()),
        JSON.parse(readFileSync(join(cwd, `${file}.map`), 'utf8'))], () => null)
      writeFileSync(join(cwd, `${file}.map`), JSON.stringify(map))
    }
    writeFileSync(join(cwd, file), code.toString())
    const diff = git('diff', '--no-ext-diff', '--binary')
    assert.ok(diff.length > 0)
    writeFileSync(join(root, `patches/${name}@${version}.patch`), diff)
    console.log(`${name}: generated Desktop patch (existing source map composed when present)`)
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

patchPackage('dsh-client-ui-settings-account', ({ once, replaceFunction, append }) => {
  const body = onboarding.toString().slice(onboarding.toString().indexOf('{') + 1, -1)
  once('function DesktopOnboardingEntry(', `${body}\nfunction OfficialDesktopOnboardingEntry(`)
  once('className:OnboardingSurface_module_css_default.onboardingOverlay,',
    'className:OnboardingSurface_module_css_default.onboardingOverlay,"data-desktop-onboarding-surface":"",')
  once('id:`desktop-onboarding`,locale:', 'id:`desktop-onboarding`,children:{"onboarding.desktop.before":{kind:"single",scope:"root"}},locale:')
  once('inject:()=>({hooks:{account:operations.hooks.account,onboarding:',
    'inject:()=>({openDesktopLogin:()=>operations.showLogin(true),hooks:{account:operations.hooks.account,onboarding:')
  replaceFunction('readOnboardingApiKeyPresence', readOnboardingApiKeyPresence.toString())
  once('operations.hooks.account,readOnboardingApiKeyPresence,', 'operations.hooks.account,()=>readOnboardingApiKeyPresence(ctx),')
  append('lib/types/client/index.d.ts', `import type { ReactNode as DesktopNode } from 'react';
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'onboarding.desktop.before': { kind: 'single'; scope: 'root'; owner: {
      accountStatus: 'loading' | 'error' | 'signed-out' | 'credential-stored';
      openLogin(): void;
      renderSurface(children: DesktopNode): DesktopNode;
      renderNavigation(options: { busy: boolean; onBack?: (() => void) | undefined; onSkip(): void }): DesktopNode;
      renderLoading(): DesktopNode;
      renderNext(): DesktopNode;
    } };
  }
}`)
})

// Read localized package metadata from a vendored official package tarball.
function readVendoredMeta(packageName) {
  const short = packageName.replace(/^@deepseek-ai\//u, '')
  const temp = mkdtempSync(join(tmpdir(), 'dsh-meta-'))
  try {
    execFileSync('tar', ['-xzf', join(root, `vendor/dsh-runtime/${version}/deepseek-ai-${short}-${version}.tgz`), '-C', temp])
    const localeDir = join(temp, 'package', 'locale')
    const title = {}
    const description = {}
    for (const file of readdirSync(localeDir).filter(name => name.endsWith('.json')).sort()) {
      const lang = file.slice(0, -'.json'.length)
      const { meta } = JSON.parse(readFileSync(join(localeDir, file), 'utf8'))
      if (typeof meta?.title === 'string') title[lang] = meta.title
      if (typeof meta?.description === 'string') description[lang] = meta.description
    }
    assert.ok(title.zh && title.en && description.zh && description.en, `${packageName}: expected zh/en locale metadata`)
    return { title, description }
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

// IM and sidechat install into the Profile. Office uses the upstream optional bundle and experimental group.
patchPackage('dsh-official-bundles', ({ once }) => {
  const entries = [
    { packageName: BETA_ON_DEMAND.im, meta: {
      title: { zh: 'IM 即时通讯', en: 'Instant messaging' },
      description: { zh: '在已配置的群聊和私聊中向智能体发送任务并接收回复。', en: 'Send tasks and receive agent replies in configured group and direct chats.' },
    } },
    { packageName: BETA_ON_DEMAND.sidechat, meta: readVendoredMeta(BETA_ON_DEMAND.sidechat) },
  ]
  const anchor = 'const OFFICIAL_CONNECTOR_CATALOG ='
  once(anchor, `OFFICIAL_ON_DEMAND_CATALOG.push(...${JSON.stringify(entries, null, '\t')});\nON_DEMAND_BUNDLES.push(...${JSON.stringify(Object.values(BETA_ON_DEMAND))});\n${anchor}`)
}, () => 'lib/index.js')

// Desktop-declared on-demand bundles (e.g. Tokens Anywhere) install into the Profile on demand without sharing the
// DSH runtime version: local checkouts resolve to link:<workspaceDir>, packaged apps resolve to the npm spec.
function desktopOnDemandInstallTarget(entry, installAnchor) {
	if (typeof entry.workspaceDir === "string") {
		try {
			const anchor = realpathSync(installAnchor);
			if (!anchor.includes(".asar")) {
				const candidate = resolve(dirname(anchor), entry.workspaceDir);
				const manifestFile = join(candidate, "package.json");
				if (existsSync(manifestFile)) {
					const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
					const directory = realpathSync(candidate);
					const main = typeof manifest.main === "string" ? resolve(directory, manifest.main) : void 0;
					if (manifest.name === entry.packageName && typeof manifest.version === "string"
						&& manifest.dsh?.bundle !== void 0
						&& main !== void 0 && existsSync(main) && statSync(main).isFile()
						&& bundlePatchPaths(directory, manifest.dsh.bundle).every((patch) => existsSync(patch) && statSync(patch).isFile())) {
						return { spec: `link:${directory}`, version: manifest.version };
					}
				}
			}
		} catch {}
	}
	return { spec: entry.spec, version: typeof entry.version === "string" && entry.version !== "" ? entry.version : "latest" };
}

patchPackage('dsh-plugin-manager', ({ once }) => {
  once('const version = bundle.installTarget?.version;',
    'if (bundle.installTarget?.spec.startsWith("link:")) return localFiles(bundle.installTarget.spec.slice("link:".length), String(bundle.installTarget.version));\n\tconst version = bundle.installTarget?.version;')
  once('const catalog = new Map(OFFICIAL_ON_DEMAND_CATALOG.map((entry) => [entry.packageName, entry]));',
    `${desktopOnDemandInstallTarget}\n\t\t\tconst catalog = new Map(OFFICIAL_ON_DEMAND_CATALOG.map((entry) => [entry.packageName, entry]));\n\t\t\tconst desktopCatalog = new Map((Array.isArray(installation.dsh?.onDemandBundles) ? installation.dsh.onDemandBundles : []).filter((entry) => entry && typeof entry.packageName === "string" && typeof entry.spec === "string" && !catalog.has(entry.packageName)).map((entry) => [entry.packageName, entry]));`)
  once('...Object.keys(installation.dependencies ?? {}),\n\t\t\t\t...catalog.keys()',
    '...Object.keys(installation.dependencies ?? {}),\n\t\t\t\t...catalog.keys(),\n\t\t\t\t...desktopCatalog.keys()')
  once('const optional = OPTIONAL_BUNDLES.includes(name);',
    'const optional = OPTIONAL_BUNDLES.includes(name) || (Array.isArray(installation.dsh?.optionalBundles) && installation.dsh.optionalBundles.includes(name) && Object.hasOwn(installation.dependencies ?? {}, name));')
  once('const offered = catalog.get(name);',
    'const offered = catalog.get(name);\n\t\t\t\tconst desktopOffered = desktopCatalog.get(name);')
  once('const catalogMeta = offered === void 0 ? {} : { meta: offered.meta };',
    'const catalogMeta = offered === void 0 ? (desktopOffered?.meta === void 0 ? {} : { meta: desktopOffered.meta }) : { meta: offered.meta };\n\t\t\t\tif (desktopOffered !== void 0 && !installed && !shipped) {\n\t\t\t\t\tlet platformError;\n\t\t\t\t\ttry {\n\t\t\t\t\t\tassertBundlePlatform(desktopOffered.platforms, process.platform);\n\t\t\t\t\t} catch (error) {\n\t\t\t\t\t\tplatformError = managementError(error);\n\t\t\t\t\t}\n\t\t\t\t\tconst error = platformError ?? (enabled ? { code: "not-bundle" } : void 0);\n\t\t\t\t\tbundles.push({\n\t\t\t\t\t\tname,\n\t\t\t\t\t\tofficial: false,\n\t\t\t\t\t\tavailability: "missing",\n\t\t\t\t\t\t...catalogMeta,\n\t\t\t\t\t\tinstallTarget: desktopOnDemandInstallTarget(desktopOffered, this.profile.installAnchor),\n\t\t\t\t\t\tenabled,\n\t\t\t\t\t\tinstalled,\n\t\t\t\t\t\toptional,\n\t\t\t\t\t\t...platformError?.code === "unsupported-platform" ? { listedByDefault: false } : {},\n\t\t\t\t\t\tremovable: enabled,\n\t\t\t\t\t\trows: [],\n\t\t\t\t\t\toverrides: [],\n\t\t\t\t\t\t...error === void 0 ? {} : { error }\n\t\t\t\t\t});\n\t\t\t\t\tcontinue;\n\t\t\t\t}')
  once('const bundles = enabled ? [...previous, ...previous.includes(name) ? [] : [name]] : previous.filter((item) => item !== name);',
    'const installation = JSON.parse(readFileSync(this.profile.installAnchor, "utf8"));\n\t\t\tconst exclusive = enabled && Array.isArray(installation.dsh?.exclusiveBundles) ? installation.dsh.exclusiveBundles.find((group) => Array.isArray(group) && group.includes(name)) ?? [] : [];\n\t\t\tconst displaced = previous.filter((item) => item !== name && exclusive.includes(item));\n\t\t\tif (displaced.some((item) => this.protectsManager(item))) throw new ManagementFailure("management-required");\n\t\t\tconst bundles = enabled ? [...previous.filter((item) => !displaced.includes(item)), ...previous.includes(name) ? [] : [name]] : previous.filter((item) => item !== name);')
}, () => 'lib/index.js')

patchPackage('dsh-client-ui-plugin-manager', ({ once, append }) => {
  // Floating dist-tags (like `@latest`) resolve their exact version during install; omitting `version` on the
  // pre-install subject avoids a `vlatest` badge and the version-mismatch warning once pnpm finishes.
  once('const subject={status:`accepted`,kind:local?`path`:`registry`,name:pkg.name,version:target.version,bundle:true,',
    'const subject={status:`accepted`,kind:local?`path`:`registry`,name:pkg.name,...target.version===`latest`?{}:{version:target.version},bundle:true,')
  once('catalogSubject={status:`accepted`,kind:local?`path`:`registry`,name:listed.name,version:target.version,bundle:true,',
    'catalogSubject={status:`accepted`,kind:local?`path`:`registry`,name:listed.name,...target.version===`latest`?{}:{version:target.version},bundle:true,')
  // In a Desktop group the outlined install action opens the same dialog as a Connectors row.
  // Shipped and profile-installed members use the ordinary package switch.
  once('function PackageCard({pkg,t,resolveText,busy,highlighted,newer,onOpen,onSetEnabled})',
    'function PackageCard({pkg,t,resolveText,busy,highlighted,newer,onOpen,onSetEnabled,installFrom})')
  once('PackageCard,{pkg,t,resolveText,busy:packageBusy(pkg)', 'PackageCard,{pkg,t,resolveText,installFrom:desktopGroupBundles.has(pkg.name)?props.installFrom:void 0,busy:packageBusy(pkg)')
  once('end:(0,react_jsx_runtime.jsx)(EnableSwitch,{pkg,title,t,busy,onSetEnabled})',
    'end:installFrom&&!pkg.installed&&pkg.availability===`missing`&&pkg.installTarget?(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Button,{variant:`outline`,size:`sm`,disabled:busy||!!pkg.error||!!pkg.readOnlyReason,onClick:()=>installFrom({...pkg.installTarget,title}),children:t(`installRun`)}):(0,react_jsx_runtime.jsx)(EnableSwitch,{pkg,title,t,busy,onSetEnabled})')
  once('const SLOTS=[', 'const SLOTS=[`plugins.group`,`plugins.bundle.hidden`,`plugins.item.hidden`,')
  once('let ledger={items:[],', 'let ledger={items:[],groups:[],hiddenBundles:new Set,hiddenItems:new Set,')
  // A Desktop group names its member bundles, in page order, through the face its registration injects.
  once('bundles:keysOf(`plugins.bundle.config`)', 'groups:ctx.slots.entries(`plugins.group`).map(entry=>({id:entry.options.id??``,label:(0,_deepseek_ai_dsh_client_ui_slots_client.resolveSlotLabel)(entry.options.label)??``,bundles:[...entry.inject?.().bundles??[]]})),hiddenBundles:keysOf(`plugins.bundle.hidden`),hiddenItems:keysOf(`plugins.item.hidden`),bundles:keysOf(`plugins.bundle.config`)')
  once('const listed=state.packages.filter(pkg=>!HIDDEN_BUNDLES', 'const available=state.packages.filter(pkg=>!HIDDEN_BUNDLES')
  once('&&(pkg.installed||pkg.official||pkg.error!==void 0)', '&&(pkg.installed||pkg.official||pkg.installTarget!==void 0||pkg.error!==void 0)')
  once('const mine=listed.filter', 'const desktopGroupBundles=new Set(ledger.groups.flatMap(group=>group.bundles));const listed=available.filter(pkg=>!ledger.hiddenBundles.has(pkg.name));const mine=listed.filter')
  // Group members leave the official groups and More list; a group's own section and More page draw the official cards.
  once('const official=listed.filter(pkg=>pkg.official)', 'const official=listed.filter(pkg=>pkg.official&&!desktopGroupBundles.has(pkg.name))')
  once('?listed.find(pkg=>pkg.name===view.name)', '?available.find(pkg=>pkg.name===view.name)')
  once('const more=ordered;', 'const more=ordered;const desktopGroups=ledger.groups.map(group=>({...group,packages:group.bundles.flatMap(name=>listed.filter(pkg=>pkg.name===name))})).filter(group=>group.packages.length>0);const openGroup=view.group===void 0?void 0:desktopGroups.find(group=>group.id===view.group);')
  // The main list shows a group like the official experimental group: its title, More, and the members the profile enabled.
  once('return(0,react_jsx_runtime.jsxs)(`section`,{className:PluginManagerPage_module_css_default.page,', 'const renderDesktopGroup=group=>{const cards=group.packages.filter(pkg=>pkg.enabled).map(packageCard);return(0,react_jsx_runtime.jsxs)(`section`,{className:PluginManagerPage_module_css_default.group,"data-plugin-scope":`global`,"data-plugin-group":`desktop-${group.id}`,children:[(0,react_jsx_runtime.jsxs)(`div`,{className:PluginManagerPage_module_css_default.groupHead,children:[(0,react_jsx_runtime.jsx)(`h3`,{className:PluginManagerPage_module_css_default.groupTitle,children:group.label}),(0,react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives_client.Button,{size:`sm`,className:PluginManagerPage_module_css_default.groupMore,onClick:()=>{setView({kind:`more`,group:group.id})},children:[t(`moreAction`),(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconChevronRightOutlineRegular,{size:14,"aria-hidden":`true`})]})]}),cards.length>0?(0,react_jsx_runtime.jsx)(`ul`,{className:PluginManagerPage_module_css_default.cards,children:cards}):null]},`desktop-group:${group.id}`)};return(0,react_jsx_runtime.jsxs)(`section`,{className:PluginManagerPage_module_css_default.page,')
  once('renderGroup(`basic`,t(`basicTitle`),basicCards)', 'desktopGroups.map(renderDesktopGroup),renderGroup(`basic`,t(`basicTitle`),basicCards)')
  // A group's More page is the official one with the group's title, its notice and its members.
  once('children:t(`moreTitle`)', 'children:openGroup!==void 0?openGroup.label:t(`moreTitle`)')
  once('children:(0,react_jsx_runtime.jsx)(`ul`,{className:PluginManagerPage_module_css_default.cards,children:more.map(packageCard)})', 'children:(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[openGroup===void 0?null:renderSlot(`plugins.group`,{group:openGroup.id},{only:openGroup.id}),(0,react_jsx_runtime.jsx)(`ul`,{className:PluginManagerPage_module_css_default.cards,children:(openGroup===void 0?more:openGroup.packages).map(packageCard)})]})')
  // A member's page and its rows return to the group's More page, which the breadcrumb names.
  once('name:pkg.name,...showsMoreList?{from:`more`}:{}', 'name:pkg.name,...showsMoreList?{from:`more`,...openGroup===void 0?{}:{group:openGroup.id}}:{}')
  once('name:activated.name,...showsMoreList?{from:`more`}:{}', 'name:activated.name,...showsMoreList?{from:`more`,...openGroup===void 0?{}:{group:openGroup.id}}:{}')
  once('backToMore?{from:`more`}:{}', 'backToMore?{from:`more`,...openGroup===void 0?{}:{group:openGroup.id}}:{}')
  once('setView({kind:backToMore?`more`:`list`})', 'setView({kind:backToMore?`more`:`list`,...backToMore&&openGroup!==void 0?{group:openGroup.id}:{}})')
  once('inMore:backToMore,', 'inMore:backToMore,moreLabel:backToMore&&openGroup!==void 0?openGroup.label:void 0,')
  once('renderFactory,inMore,versions,detail,onBack', 'renderFactory,inMore,moreLabel,versions,detail,onBack')
  once('{name:t(`moreTitle`)}', '{name:moreLabel??t(`moreTitle`)}')
  once('crumbText:t(inMore?`moreTitle`:`crumbRoot`)', 'crumbText:inMore&&moreLabel!==void 0?moreLabel:t(inMore?`moreTitle`:`crumbRoot`)')
  // The OAR subagents Desktop lists among its Beta plugins keep the Experimental tag the official cards draw.
  if (OFFICIAL_OAR_SUBAGENTS !== undefined) once('const EXPERIMENTAL_BUNDLES=new Set([', `const EXPERIMENTAL_BUNDLES=new Set([\`${OFFICIAL_OAR_SUBAGENTS.bundle}\`,`)
  once('const basicCards=ledger.items.map(', 'const basicCards=ledger.items.filter(item=>!ledger.hiddenItems.has(item.id)).map(')
  once('children:{"plugins.add.actions":', 'children:{"plugins.overview":{kind:"list",scope:"root"},"plugins.group":{kind:"list",scope:"root"},"plugins.bundle.hidden":{kind:"keyed",scope:"root"},"plugins.item.hidden":{kind:"keyed",scope:"root"},"plugins.add.actions":')
  once('installedCards&&!loaded?', `onInstalled&&showsMainList&&loaded?renderSlot('plugins.overview', {
    onOpenBundle: name => {
      if (!available.some(pkg => pkg.name === name)) return;
      setActivation(null); setView({kind:'package',name});
    },
    onOpenItem: id => {
      if (!ledger.items.some(item => item.id === id)) return;
      setActivation(null); setView({kind:'item',id});
    },
    onSetBundleEnabled: (name, enabled) => { setBundleEnabled(name, enabled); },
    busyBundles: state.busy
  }):null,installedCards&&!loaded?`)
  // Stable markers keep native titlebar styling independent of upstream's CSS hash.
  once('className:PluginManagerPage_module_css_default.detailTop,', 'className:PluginManagerPage_module_css_default.detailTop,"data-plugin-page-header":"detail",')
  once('className:PluginManagerPage_module_css_default.pageHead,', 'className:PluginManagerPage_module_css_default.pageHead,"data-plugin-page-header":"list",')
  // Returning from a deeper view restores the scroll position of the list, More page or tab it was opened from.
  once('function PluginManagerPage(props){', `${desktopScrollMemory}\nfunction PluginManagerPage(props){`)
  once('const[headerRef]=(0,react.useState)(props.createHeaderRef);', 'const[headerRef]=(0,react.useState)(props.createHeaderRef);const[desktopScroll]=(0,react.useState)(desktopScrollMemory);')
  once('const installedPanel=', 'const desktopScrollView=showsMoreList?[`more:${view.group??``}`,1]:showsMainList?[`list:${tab}`,0]:openRow!==void 0?[`row:${view.name}:${view.rowId}`,3]:openPkg!==void 0?[`package:${view.name}`,2]:[`item:${view.id}`,2];(0,react.useLayoutEffect)(()=>{desktopScroll.view(...desktopScrollView)},desktopScrollView);const installedPanel=')
  once('"data-plugin-body":true,', '"data-plugin-body":true,ref:desktopScroll.ref,')
  append('lib/types/client/slot-contract.d.ts', `declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'plugins.overview': { kind: 'list'; scope: 'root'; owner: {
      onOpenBundle(name: string): void;
      onOpenItem(id: string): void;
      onSetBundleEnabled(name: string, enabled: boolean): void;
      busyBundles: readonly string[];
    } };
    'plugins.bundle.hidden': { kind: 'keyed'; scope: 'root' };
    'plugins.item.hidden': { kind: 'keyed'; scope: 'root' };
    /** A group of bundles with its own section and More page; the entry renders the notice above its cards and injects \`{ bundles }\`, its members in order. */
    'plugins.group': { kind: 'list'; scope: 'root'; owner: { group: string } };
  }
}`)
})

// Pinning or unpinning a sidebar entry survives a restart of the application.
patchPackage('dsh-client-ui-sidebar', ({ once }) => {
  once('function createPanelPins(){', `${desktopPanelPinsPersistence}\nfunction createPanelPins(){`)
  once('createSnapshotStore)({unpinned:NO_PANELS})', 'createSnapshotStore)({unpinned:NO_PANELS},desktopPanelPinsPersistence())')
})

// Plugins can still deliver a damaged in-memory draft to the editor, outside the persisted-draft decoder.
patchPackage('dsh-client-ui-conversation', ({ once }) => {
  once('function resolveDraftInput(input){', `function resolveDraftInput(input){
    if (typeof input !== 'string' && (typeof input !== 'object' || input === null
      || typeof input.text !== 'string' || !Array.isArray(input.references))) {
      return {text: typeof input?.text === 'string' ? input.text : '', references: []};
    }
  `)
  once('setDraft(text,undoable=false){const clean=text.replace(REFERENCE_PLACEHOLDER_RE,',
    'setDraft(text,undoable=false){const clean=(typeof text === "string" ? text : "").replace(REFERENCE_PLACEHOLDER_RE,')
})

// The hosted Chromium inspector still supplies a no-op embedder callback; Reload otherwise never completes.
patchPackage('dsh-experimental-inspector', ({ once }) => {
  once('reattach(e) {}', 'reattach(e) { e(); }')
}, cwd => {
  const folder = 'lib/devtools/chunks'
  const matches = readdirSync(join(cwd, folder)).filter(file => /^legacy-.*\.js$/u.test(file)
    && readFileSync(join(cwd, folder, file), 'utf8').includes('reattach(e) {}'))
  assert.equal(matches.length, 1, 'official inspector embedder chunk')
  return `${folder}/${matches[0]}`
})

// Preserve master’s program-directory protection, owner-grant repair and existing-entry labeling alongside Electron’s console bootstrap.
patchPackage('dsh-sandbox-windows-acl', ({ once, cwd }) => {
  const typesFile = readdirSync(join(cwd, 'lib')).find(file => /^types-.*\.js$/u.test(file))
  assert.ok(typesFile)
  const desktopPatch = readFileSync(join(root, `patches/dsh-sandbox-windows-acl@${version}.patch`), 'utf8')
  const aclPatch = desktopPatch.slice(desktopPatch.indexOf('diff --git a/lib/types-')).replaceAll('types-DXWX0PXB.js', typesFile)
  execFileSync('git', ['apply', '-'], { cwd, input: aclPatch })
  once('import { join } from "node:path";', 'import { join } from "node:path";\nimport { spawn } from "node:child_process";\nimport { createRequire } from "node:module";')
  once('async function main() {', readFileSync(new URL('./windows-console-bootstrap.js', import.meta.url), 'utf8') + '\nasync function main() {')
  once('const api = await win32();', 'await ensureConsoleHost();\n\tconst api = await win32();')
}, () => 'lib/runner.js')

// These master fixes remain necessary in rc.2; upstream has not absorbed them. Each edit only inserts lines.
patchPackage('dsh-sandbox-local', ({ once }) => {
  once('import { join } from "node:path";', 'import { join } from "node:path";\nimport { dirname } from "node:path";')
  once('args.push("--tmpfs", "/tmp");', 'args.push("--tmpfs", "/tmp");\n\t\t// Preserve the read-only AppImage runner mount beneath the masked /tmp.\n\t\tconst executableDir = dirname(process.execPath);\n\t\tif (executableDir.startsWith("/tmp/")) args.push("--ro-bind", executableDir, executableDir);')
  // A removed private temp is recreated rather than handed out again; the upstream line becomes the else branch.
  once('const existing = this.tempCapabilities.get(key);\n\t\tif (existing !== void 0) return existing;',
    'const existing = this.tempCapabilities.get(key);\n\t\tif (existing !== void 0 && !existsSync(existing.dir)) {\n\t\t\tthis.tempCapabilities.delete(key);\n\t\t\tthis.ctx.logger.warn(`sandbox-local: windows-acl private temp ${existing.dir} was removed; creating a new one`);\n\t\t\ttry { existing.grant.dispose(); } catch (error) { this.ctx.logger.warn(error); }\n\t\t} else\n\t\tif (existing !== void 0) return existing;');
}, () => 'lib/index.js')

patchPackage('dsh-experimental-client-ui-cot-translation', ({ once }) => {
  once('if(!initial.ok)throw initial.error;', 'if(!initial.ok&&initial.error?.code===`remote-access/denied`)return;if(!initial.ok)throw initial.error;')
})
// dsh 0.2.3 plugin recommendations inject `pluginNavigation` only for the card body, so a LiveShare reader's page
// activates them without a Desktop patch.
patchPackage('dsh-client-ui-schedule', ({ once }) => {
  once('className:TaskManagerPage_module_css_default.pageHeading,', 'className:TaskManagerPage_module_css_default.pageHeading,"data-window-drag":true,')
})
patchPackage('dsh-client-ui-open-in-app', ({ once }) => {
  once('gnometerminal:`app.gnometerminal`,', 'gnometerminal:`app.gnometerminal`,ptyxis:`app.ptyxis`,gnomeconsole:`app.gnomeconsole`,')
  once('"app.gnometerminal":`GNOME Terminal`,', '"app.gnometerminal":`GNOME Terminal`,"app.ptyxis":`Ptyxis`,"app.gnomeconsole":`GNOME Console`,')
})

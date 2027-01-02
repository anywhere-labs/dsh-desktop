/** Reproduce the rc.4 Desktop UI seams from the untouched, vendored official packages.
 * Run with Node from any directory. Every edit must match once; changed upstream bytes fail closed.
 * Existing official views and their controllers remain the owners of onboarding and plugin management.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { BETA_ON_DEMAND, OFFICIAL_IM_BUNDLE, OFFICIAL_OAR_SUBAGENTS } from '../../src/upstream-family-labels.ts'

const root = resolve(import.meta.dirname, '../../..')
const require = createRequire(join(root, 'dsh-plugin-desktop-beta/package.json'))
// The existing Vite toolchain supplies the source-map editor and composer.
const MagicString = require('magic-string')
const remapping = require('@jridgewell/remapping')
const ts = require('typescript')
const version = '0.4.0-alpha.1'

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
    const editFile = (file, run) => {
      const source = readFileSync(join(cwd, file), 'utf8')
      const code = new MagicString(source)
      const once = (before, after) => {
        const at = source.indexOf(before)
        assert.ok(at >= 0 && source.indexOf(before, at + before.length) === -1, `${name} (${file}): expected unique ${before}`)
        code.overwrite(at, at + before.length, after)
      }
      const replaceFunction = (fnName, replacement) => {
        const nodes = []
        const visit = node => {
          if (ts.isFunctionDeclaration(node) && node.name?.text === fnName) nodes.push(node)
          ts.forEachChild(node, visit)
        }
        const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
        visit(parsed)
        assert.equal(nodes.length, 1, fnName)
        code.overwrite(nodes[0].getStart(parsed), nodes[0].end, replacement)
      }
      run({ once, replaceFunction, source })
      if (existsSync(join(cwd, `${file}.map`))) {
        const map = remapping([JSON.parse(code.generateMap({ file, source: file, hires: true }).toString()),
          JSON.parse(readFileSync(join(cwd, `${file}.map`), 'utf8'))], () => null)
        writeFileSync(join(cwd, `${file}.map`), JSON.stringify(map))
      }
      writeFileSync(join(cwd, file), code.toString())
    }
    const append = (file, text) => writeFileSync(join(cwd, file), `${readFileSync(join(cwd, file), 'utf8')}\n${text}\n`)
    editFile(entry(cwd), ({ once, replaceFunction }) => {
      edit({ once, replaceFunction, append, editFile, cwd })
    })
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

const ICON_MEDIA_TYPES = new Map([
  ['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'],
])

// Read localized package metadata (and icon data URL when declared) from a vendored official package tarball.
function readVendoredMeta(packageName) {
  const short = packageName.replace(/^@deepseek-ai\//u, '')
  const temp = mkdtempSync(join(tmpdir(), 'dsh-meta-'))
  try {
    execFileSync('tar', ['-xzf', join(root, `vendor/dsh-runtime/${version}/deepseek-ai-${short}-${version}.tgz`), '-C', temp])
    const pkgDir = join(temp, 'package')
    const localeDir = join(pkgDir, 'locale')
    const title = {}
    const description = {}
    for (const file of readdirSync(localeDir).filter(name => name.endsWith('.json')).sort()) {
      const lang = file.slice(0, -'.json'.length)
      const { meta } = JSON.parse(readFileSync(join(localeDir, file), 'utf8'))
      if (typeof meta?.title === 'string') title[lang] = meta.title
      if (typeof meta?.description === 'string') description[lang] = meta.description
    }
    assert.ok(title.zh && title.en && description.zh && description.en, `${packageName}: expected zh/en locale metadata`)
    const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
    let icon
    if (typeof manifest.icon === 'string' && manifest.icon.trim() !== '') {
      const iconFile = resolve(pkgDir, manifest.icon)
      const mediaType = ICON_MEDIA_TYPES.get(extname(iconFile).toLowerCase())
      assert.ok(mediaType !== undefined, `${packageName}: unsupported icon media type ${manifest.icon}`)
      icon = `data:${mediaType};base64,${readFileSync(iconFile).toString('base64')}`
    }
    return { title, description, ...icon === undefined ? {} : { icon } }
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

// Sidechat installs into the Profile on demand. IM and Office use bundled optional bundles.
// Beta plugins bundled by Desktop (OAR subagents and IM bots) keep the Experimental tag the official cards draw.
patchPackage('dsh-official-bundles', ({ once }) => {
  const entries = [
    { packageName: BETA_ON_DEMAND.sidechat, meta: readVendoredMeta(BETA_ON_DEMAND.sidechat) },
  ]
  const anchor = 'const OFFICIAL_CONNECTOR_CATALOG ='
  once(anchor, `OFFICIAL_ON_DEMAND_CATALOG.push(...${JSON.stringify(entries, null, '\t')});\nON_DEMAND_BUNDLES.push(...${JSON.stringify(Object.values(BETA_ON_DEMAND))});\n${anchor}`)
  const extraExperimental = [
    ...OFFICIAL_OAR_SUBAGENTS === undefined ? [] : [OFFICIAL_OAR_SUBAGENTS.bundle],
    ...OFFICIAL_IM_BUNDLE === undefined ? [] : [OFFICIAL_IM_BUNDLE],
  ]
  if (extraExperimental.length > 0) {
    once('const EXPERIMENTAL_BUNDLES = new Set([', `const EXPERIMENTAL_BUNDLES = new Set([\n${extraExperimental.map(name => `\t${JSON.stringify(name)},`).join('\n')}`)
  }
}, () => 'lib/index.js')

patchPackage('dsh-plugin-manager', ({ once }) => {
  once(
    'import { existsSync, globSync, readFileSync, realpathSync, statSync } from "node:fs";',
    'import { existsSync, globSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, statSync, unlinkSync } from "node:fs";\nimport { createRequire } from "node:module";',
  )
  once('const optional = OPTIONAL_BUNDLES.some((bundle) => bundle === name);',
    'const optional = OPTIONAL_BUNDLES.some((bundle) => bundle === name) || (Array.isArray(installation.dsh?.optionalBundles) && installation.dsh.optionalBundles.includes(name) && Object.hasOwn(installation.dependencies ?? {}, name));')
  once(
    '\t\t\t\tthis.installedFrom.delete(name);',
    '\t\t\t\tthis.pruneRemovedPackageLink(name);\n\t\t\t\tthis.installedFrom.delete(name);',
  )
  once(
    '\t\t/** The rows a bundle\'s patch inserts and the existing rows it changes; an unreadable patch throws. */',
    `\t\t/** Remove hoisted node_modules symlinks that pnpm remove leaves behind for removed link: dependencies. */
\t\tpruneRemovedPackageLink(name) {
\t\t\ttry {
\t\t\t\tconst manifest = JSON.parse(readFileSync(join(this.profile.dir, "package.json"), "utf8"));
\t\t\t\tif (Object.hasOwn(manifest?.dependencies ?? {}, name) || Object.hasOwn(manifest?.optionalDependencies ?? {}, name) || Object.hasOwn(manifest?.devDependencies ?? {}, name)) return;
\t\t\t} catch {
\t\t\t\treturn;
\t\t\t}
\t\t\tconst entryPath = join(this.profile.dir, "node_modules", ...name.split("/"));
\t\t\tif (!lstatSync(entryPath, { throwIfNoEntry: false })?.isSymbolicLink()) return;
\t\t\tunlinkSync(entryPath);
\t\t\tif (name.includes("/")) {
\t\t\t\ttry {
\t\t\t\t\trmdirSync(dirname(entryPath));
\t\t\t\t} catch {}
\t\t\t}
\t\t\tconst binDir = join(this.profile.dir, "node_modules", ".bin");
\t\t\ttry {
\t\t\t\tfor (const binName of readdirSync(binDir)) {
\t\t\t\t\tconst binPath = join(binDir, binName);
\t\t\t\t\tif (!lstatSync(binPath, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
\t\t\t\t\tconst target = readlinkSync(binPath).replaceAll("\\\\", "/");
\t\t\t\t\tif (target.startsWith(\`../\${name}/\`)) unlinkSync(binPath);
\t\t\t\t}
\t\t\t} catch {}
\t\t}
\t\t/** The rows a bundle's patch inserts and the existing rows it changes; an unreadable patch throws. */`,
  )
  once(
    'const compatibility = evaluatePluginCompatibility(info, exemptions);',
    'const compatibility = availability === "installation" && optional && (() => { try { return JSON.parse(readFileSync(createRequire(this.profile.installAnchor).resolve(`${name}/package.json`), "utf8")).version === info.version; } catch { return false; } })() ? void 0 : evaluatePluginCompatibility(info, exemptions);',
  )
  once(
    'const compatibility = evaluatePluginCompatibility(metadata, readProfileVersionExemptions(this.profile.dir));',
    'const compatibility = (() => { try { const installManifest = JSON.parse(readFileSync(this.profile.installAnchor, "utf8")); if (!Array.isArray(installManifest.dsh?.optionalBundles) || !installManifest.dsh.optionalBundles.includes(name) || !Object.hasOwn(installManifest.dependencies ?? {}, name)) return false; return JSON.parse(readFileSync(createRequire(this.profile.installAnchor).resolve(`${name}/package.json`), "utf8")).version === metadata.version; } catch { return false; } })() ? void 0 : evaluatePluginCompatibility(metadata, readProfileVersionExemptions(this.profile.dir));',
  )
  once('const bundles = enabled ? [...previous, ...previous.includes(name) ? [] : [name]] : previous.filter((item) => item !== name);',
    'const installation = JSON.parse(readFileSync(this.profile.installAnchor, "utf8"));\n\t\t\tconst exclusive = enabled && Array.isArray(installation.dsh?.exclusiveBundles) ? installation.dsh.exclusiveBundles.find((group) => Array.isArray(group) && group.includes(name)) ?? [] : [];\n\t\t\tconst displaced = previous.filter((item) => item !== name && exclusive.includes(item));\n\t\t\tif (displaced.some((item) => this.protectsManager(item))) throw new ManagementFailure("management-required");\n\t\t\tconst bundles = enabled ? [...previous.filter((item) => !displaced.includes(item)), ...previous.includes(name) ? [] : [name]] : previous.filter((item) => item !== name);')
}, () => 'lib/index.js')

patchPackage('dsh-client-ui-plugin-manager', ({ once, append }) => {
  once('const SLOTS=[', 'const SLOTS=[`plugins.overview`,`plugins.group`,`plugins.bundle.hidden`,`plugins.item.hidden`,')
  once('let ledger={items:[],', 'let ledger={items:[],groups:[],hiddenBundles:new Set,hiddenItems:new Set,hasOverview:false,')
  // A Desktop group names its member bundles, in page order, through the face its registration injects.
  once('bundles:keysOf(`plugins.bundle.config`)', 'groups:ctx.slots.entries(`plugins.group`).map(entry=>({id:entry.options.id??``,label:(0,_deepseek_ai_dsh_client_ui_slots_client.resolveSlotLabel)(entry.options.label)??``,bundles:[...entry.inject?.().bundles??[]]})),hiddenBundles:keysOf(`plugins.bundle.hidden`),hiddenItems:keysOf(`plugins.item.hidden`),hasOverview:ctx.slots.entries(`plugins.overview`).length>0,bundles:keysOf(`plugins.bundle.config`)')
  // Desktop-claimed bundles (such as Execution Host) appear even when upstream HIDDEN_BUNDLES excludes them;
  // Desktop-hidden bundles stay addressable via availableByName so plugins.overview can open their detail pages.
  once(
    'const listed=(0,react.useMemo)(()=>state.packages.filter(pkg=>listedInPlugins({...pkg,enabled:pkg.enabled||rowsRunning(pkg)},desktop)),[state.packages,desktop]);const listedByName=(0,react.useMemo)(()=>new Map(listed.map(pkg=>[pkg.name,pkg])),[listed]);',
    'const desktopGroupBundles=(0,react.useMemo)(()=>new Set(ledger.groups.flatMap(group=>group.bundles)),[ledger.groups]);const available=(0,react.useMemo)(()=>state.packages.filter(pkg=>listedInPlugins({...pkg,enabled:pkg.enabled||rowsRunning(pkg)},desktop)||desktopGroupBundles.has(pkg.name)),[state.packages,desktop,desktopGroupBundles]);const availableByName=(0,react.useMemo)(()=>new Map(available.map(pkg=>[pkg.name,pkg])),[available]);const listed=(0,react.useMemo)(()=>available.filter(pkg=>!ledger.hiddenBundles.has(pkg.name)),[available,ledger.hiddenBundles]);const listedByName=(0,react.useMemo)(()=>new Map(listed.map(pkg=>[pkg.name,pkg])),[listed]);',
  )
  // Group members leave the official Installed and Experimental lists; the Desktop group renders them directly.
  once(
    'const mine=(0,react.useMemo)(()=>listed.filter(pkg=>!pkg.official),[listed]);',
    'const mine=(0,react.useMemo)(()=>listed.filter(pkg=>!pkg.official&&!desktopGroupBundles.has(pkg.name)),[listed,desktopGroupBundles]);',
  )
  once(
    'const official=(0,react.useMemo)(()=>listed.filter(pkg=>pkg.official),[listed]);',
    'const official=(0,react.useMemo)(()=>listed.filter(pkg=>pkg.official&&!desktopGroupBundles.has(pkg.name)),[listed,desktopGroupBundles]);',
  )
  once(
    'const activeSectionPkg=activeSectionEntry?.packageName===void 0?void 0:listedByName.get(activeSectionEntry.packageName);const openPkg=view.kind===`package`||view.kind===`row`?listedByName.get(view.name):activeSectionPkg;',
    'const activeSectionPkg=activeSectionEntry?.packageName===void 0?void 0:availableByName.get(activeSectionEntry.packageName);const openPkg=view.kind===`package`||view.kind===`row`?availableByName.get(view.name):activeSectionPkg;',
  )
  // Insert an optional Desktop overview entry and each Desktop group (showing up to 4 collapsed rows, enabled first).
  once(
    'const mineGroups=[{id:`installed`,label:t(`bundlesTitle`),initiallyVisibleCount:10,entries:installedMine.map(pkg=>packageEntry(pkg,`package`))},{id:`builtin`,label:t(`basicTitle`),entries:ledger.items.map(item=>({id:`item:${item.id}`,label:item.label,itemId:item.id,iconSrc:rowIcons.get(item.id),iconKind:item.id}))},',
    'const desktopGroups=ledger.groups.map(group=>({...group,packages:group.bundles.flatMap(name=>listed.filter(pkg=>pkg.name===name))})).filter(group=>group.packages.length>0);const mineGroups=[...ledger.hasOverview?[{id:`desktop-overview`,label:t(`installedTab`),entries:[{id:`desktop-overview`,label:t(`installedTab`)}]}]:[],{id:`installed`,label:t(`bundlesTitle`),initiallyVisibleCount:10,entries:installedMine.map(pkg=>packageEntry(pkg,`package`))},...desktopGroups.map(group=>({id:`desktop-${group.id}`,label:group.label,initiallyVisibleCount:4,pinEnabled:true,entries:group.packages.map(pkg=>packageEntry(pkg,`experimental`))})),{id:`builtin`,label:t(`basicTitle`),entries:ledger.items.filter(item=>!ledger.hiddenItems.has(item.id)).map(item=>({id:`item:${item.id}`,label:item.label,itemId:item.id,iconSrc:rowIcons.get(item.id),iconKind:item.id}))},',
  )
  once(
    'else if(openSection!==void 0)mineSelected=`section:${openSection.sectionId}:${openSection.entryId}`;',
    'else if(openSection!==void 0)mineSelected=`section:${openSection.sectionId}:${openSection.entryId}`;else if(ledger.hasOverview)mineSelected=`desktop-overview`;',
  )
  once(
    'const selectMine=(0,react.useCallback)((id,section=`settings`)=>{if(id.startsWith(`section:`)){',
    'const selectMine=(0,react.useCallback)((id,section=`settings`)=>{if(id===`desktop-overview`){if(mineCompact){mineListScroll.current=pageBody.current.scrollTop;mineFocus.current=`detail`}setMineMobileDetail(true);setActivation(null);setTab(INSTALLED_TAB);setView({kind:`list`});return}if(id.startsWith(`section:`)){',
  )
  once(
    'else if(openPkg!==void 0)workspaceDetail=(0,react_jsx_runtime.jsx)(PackageDetail,{',
    'else if(openPkg!==void 0){const desktopPkgGroup=desktopGroups.find(group=>group.packages.some(pkg=>pkg.name===openPkg.name));const pkgDetail=(0,react_jsx_runtime.jsx)(PackageDetail,{',
  )
  once(
    'onUpdateVersion:onOpenPkgUpdateVersion},openPkg.name);else if(openItem!==void 0)',
    'onUpdateVersion:onOpenPkgUpdateVersion},openPkg.name);workspaceDetail=desktopPkgGroup===void 0?pkgDetail:(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[renderSlot(`plugins.group`,{group:desktopPkgGroup.id},{only:desktopPkgGroup.id}),pkgDetail]})}else if(openItem!==void 0)',
  )
  once(
    'else workspaceDetail=(0,react_jsx_runtime.jsx)(WorkspaceEmptyState,{title:t(hasAnyEntries?`mineSelectTitle`:`mineEmptyTitle`),hint:t(hasAnyEntries?`mineSelectHint`:`mineEmptyHint`),colorScheme});',
    'else workspaceDetail=renderSlot(`plugins.overview`,{onOpenBundle:name=>{if(!availableByName.has(name))return;setActivation(null);setView({kind:`package`,name})},onOpenItem:id=>{if(!ledger.items.some(item=>item.id===id))return;setActivation(null);setView({kind:`item`,id})}},{fallback:(0,react_jsx_runtime.jsx)(WorkspaceEmptyState,{title:t(hasAnyEntries?`mineSelectTitle`:`mineEmptyTitle`),hint:t(hasAnyEntries?`mineSelectHint`:`mineEmptyHint`),colorScheme})});',
  )
  once(
    'const hasAnyEntries=installedMine.length>0||ledger.items.length>0||ordered.length>0||',
    'const hasAnyEntries=ledger.hasOverview||desktopGroups.length>0||installedMine.length>0||ledger.items.length>0||ordered.length>0||',
  )
  once(
    '"data-empty":showPendingLanding||loaded&&openPkg===void 0&&openItem===void 0&&openSection===void 0&&!showEmptyNotice||void 0',
    '"data-empty":showPendingLanding||loaded&&!ledger.hasOverview&&openPkg===void 0&&openItem===void 0&&openSection===void 0&&!showEmptyNotice||void 0',
  )
  once(
    'children:{"plugins.add.actions":',
    'children:{"plugins.overview":{kind:`list`,scope:`root`},"plugins.group":{kind:`list`,scope:`root`},"plugins.bundle.hidden":{kind:`keyed`,scope:`root`},"plugins.item.hidden":{kind:`keyed`,scope:`root`},"plugins.add.actions":',
  )
  // Stable markers keep native titlebar styling independent of upstream's CSS hash.
  once('className:PluginManagerPage_module_css_default.detailTop,', 'className:PluginManagerPage_module_css_default.detailTop,"data-plugin-page-header":"detail",')
  once('className:PluginManagerPage_module_css_default.pageHead,', 'className:PluginManagerPage_module_css_default.pageHead,"data-plugin-page-header":"list",')
  // Installation-shipped optional bundles cannot be uninstalled even if an existing Profile still declares them.
  once('const canUninstall=pkg.removable&&pkg.readOnlyReason===void 0;', 'const canUninstall=pkg.removable&&pkg.availability!==`installation`&&pkg.readOnlyReason===void 0;')
  append('lib/types/client/slot-contract.d.ts', `declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'plugins.overview': { kind: 'list'; scope: 'root'; owner: {
      onOpenBundle(name: string): void;
      onOpenItem(id: string): void;
    } };
    'plugins.bundle.hidden': { kind: 'keyed'; scope: 'root' };
    'plugins.item.hidden': { kind: 'keyed'; scope: 'root' };
    /** A group of bundles with its own section; the entry renders the notice above its details and injects \`{ bundles }\`, its members in order. */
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
  once('import { join } from "node:path";', 'import { join } from "node:path";\nimport { spawn } from "node:child_process";\nimport { createRequire } from "node:module";\nimport { AclWriteGrant } from "./index.js";')
  once('async function main() {', `${readFileSync(new URL('./windows-console-bootstrap.js', import.meta.url), 'utf8')}\n`
    + `async function runGrantWorkspace(raw) {\n`
    + `\tlet workspace;\n`
    + `\tlet writeSid;\n`
    + `\tfor (let index = 0; index < raw.length; index++) {\n`
    + `\t\tconst token = raw[index];\n`
    + `\t\tindex++;\n`
    + `\t\tconst value = raw[index];\n`
    + `\t\tif (value === void 0) fail(\`missing value after \${token}\`);\n`
    + `\t\tswitch (token) {\n`
    + `\t\t\tcase "--grant-workspace":\n`
    + `\t\t\t\tworkspace = value;\n`
    + `\t\t\t\tbreak;\n`
    + `\t\t\tcase "--write-sid":\n`
    + `\t\t\t\twriteSid = value;\n`
    + `\t\t\t\tbreak;\n`
    + `\t\t\tdefault: fail(\`unknown argument: \${token}\`);\n`
    + `\t\t}\n`
    + `\t}\n`
    + `\tif (workspace === void 0) fail("missing --grant-workspace");\n`
    + `\tif (writeSid === void 0) fail("missing --write-sid");\n`
    + `\trequireDirectory("--grant-workspace", workspace);\n`
    + `\tif (writeSid !== workspaceWriteSid(workspace)) fail("--write-sid does not match --grant-workspace");\n`
    + `\tconst grant = AclWriteGrant.create(writeSid);\n`
    + `\ttry {\n`
    + `\t\tgrant.add(workspace, true);\n`
    + `\t} catch (error) {\n`
    + `\t\ttry {\n`
    + `\t\t\tgrant.dispose();\n`
    + `\t\t} catch (cleanupError) {\n`
    + `\t\t\tthrow new AggregateError([error, cleanupError], \`workspace grant failed and cleanup also failed: \${error instanceof Error ? error.message : String(error)}\`);\n`
    + `\t\t}\n`
    + `\t\tthrow error;\n`
    + `\t}\n`
    + `\tgrant.dispose();\n`
    + `\treturn 0;\n`
    + `}\n`
    + `async function runLabelWorkspace(raw) {\n`
    + `\tlet workspace;\n`
    + `\tfor (let index = 0; index < raw.length; index++) {\n`
    + `\t\tconst token = raw[index];\n`
    + `\t\tindex++;\n`
    + `\t\tconst value = raw[index];\n`
    + `\t\tif (value === void 0) fail(\`missing value after \${token}\`);\n`
    + `\t\tif (token === "--label-workspace") workspace = value;\n`
    + `\t\telse fail(\`unknown argument: \${token}\`);\n`
    + `\t}\n`
    + `\tif (workspace === void 0) fail("missing --label-workspace");\n`
    + `\trequireDirectory("--label-workspace", workspace);\n`
    + `\tAclWriteGrant.backfillLabels(workspace);\n`
    + `\treturn 0;\n`
    + `}\n`
    + `async function main() {`)
  once('const parsed = parseArgs(process.argv.slice(2));',
    'const raw = process.argv.slice(2);\n\tif (raw[0] === "--grant-workspace") return await runGrantWorkspace(raw);\n\tif (raw[0] === "--label-workspace") return await runLabelWorkspace(raw);\n\tconst parsed = parseArgs(raw);')
  once('const api = await win32();', 'await ensureConsoleHost();\n\tconst api = await win32();')
}, () => 'lib/runner.js')

// These master fixes remain necessary; upstream has not absorbed them. Each edit only inserts lines.
patchPackage('dsh-util-bwrap', ({ once }) => {
  once('import { workspaceWritableRoots } from "@deepseek-ai/dsh-sandbox";',
    'import { dirname } from "node:path";\nimport { workspaceWritableRoots } from "@deepseek-ai/dsh-sandbox";')
  once('args.push("--tmpfs", "/tmp");',
    'args.push("--tmpfs", "/tmp");\n\t\t// Preserve the read-only AppImage runner mount beneath the masked /tmp.\n\t\tconst executableDir = dirname(process.execPath);\n\t\tif (executableDir.startsWith("/tmp/")) args.push("--ro-bind", executableDir, executableDir);')
}, () => 'lib/index.js')
patchPackage('dsh-sandbox-local', ({ once }) => {
  once('import { spawnSync } from "node:child_process";',
    'import { spawn, spawnSync } from "node:child_process";')
  once('\ttempCapabilities = /* @__PURE__ */ new Map();',
    '\ttempCapabilities = /* @__PURE__ */ new Map();\n\tworkspaceGrantPromises = /* @__PURE__ */ new Map();\n\tworkspaceLabelBackfills = /* @__PURE__ */ new Map();\n\tdisposed = false;')
  once(
    '\t\tconst runnerArgv = this.runnerArgv(selected.runner, policy);\n'
    + '\t\treturn Promise.resolve({\n'
    + '\t\t\targv: [\n'
    + '\t\t\t\t...runnerArgv,\n'
    + '\t\t\t\t"--",\n'
    + '\t\t\t\t...argv\n'
    + '\t\t\t],\n'
    + '\t\t\tenforcement: selected.enforcement,\n'
    + '\t\t\tdenialSignatures: DENIAL_SIGNATURES[selected.runner],\n'
    + '\t\t\trunnerFailureRules: RUNNER_FAILURE_RULES[selected.runner]\n'
    + '\t\t});',
    '\t\tconst runnerArgv = await this.runnerArgv(selected.runner, policy, signal);\n'
    + '\t\tsignal?.throwIfAborted();\n'
    + '\t\treturn {\n'
    + '\t\t\targv: [\n'
    + '\t\t\t\t...runnerArgv,\n'
    + '\t\t\t\t"--",\n'
    + '\t\t\t\t...argv\n'
    + '\t\t\t],\n'
    + '\t\t\tenforcement: selected.enforcement,\n'
    + '\t\t\tdenialSignatures: DENIAL_SIGNATURES[selected.runner],\n'
    + '\t\t\trunnerFailureRules: RUNNER_FAILURE_RULES[selected.runner]\n'
    + '\t\t};',
  )
  once('\trunnerArgv(runner, policy) {', '\tasync runnerArgv(runner, policy, signal) {')
  once('case "windows-acl": return this.windowsAclRunnerArgv(policy);',
    'case "windows-acl": return this.windowsAclRunnerArgv(policy, signal);')
  once('\twindowsAclRunnerArgv(policy) {', '\tasync windowsAclRunnerArgv(policy, signal) {')
  once('const temp = this.materializeAclGrant(sessionId, policy.workspaceRoot);',
    'const temp = await this.materializeAclGrant(sessionId, policy.workspaceRoot, signal);')
  once('\tmaterializeAclGrant(sessionId, workspaceRoot) {', '\tasync materializeAclGrant(sessionId, workspaceRoot, signal) {')
  once(
    '\t\tif (!this.workspaceGrants.has(workspaceRoot)) {\n'
    + '\t\t\tlet grant;\n'
    + '\t\t\ttry {\n'
    + '\t\t\t\tgrant = AclWriteGrant.create(writeSid);\n'
    + '\t\t\t} catch (error) {\n'
    + '\t\t\t\tthrow aclPreparationFailure("workspace grant", error);\n'
    + '\t\t\t}\n'
    + '\t\t\ttry {\n'
    + '\t\t\t\tgrant.add(workspaceRoot, true);\n'
    + '\t\t\t} catch (error) {\n'
    + '\t\t\t\ttry {\n'
    + '\t\t\t\t\tgrant.dispose();\n'
    + '\t\t\t\t} catch (cleanupError) {\n'
    + '\t\t\t\t\tthrow aclPreparationFailure("workspace grant", error, [cleanupError]);\n'
    + '\t\t\t\t}\n'
    + '\t\t\t\tthrow aclPreparationFailure("workspace grant", error);\n'
    + '\t\t\t}\n'
    + '\t\t\tthis.workspaceGrants.set(workspaceRoot, grant);\n'
    + '\t\t}',
    '\t\tif (!this.workspaceGrants.has(workspaceRoot)) await this.materializeWorkspaceAclGrant(workspaceRoot, writeSid, signal);\n'
    + '\t\tsignal?.throwIfAborted();\n'
    + '\t\tif (this.disposed) throw new Error("sandbox-local: provider was disposed during workspace grant");',
  )
  // A removed private temp is recreated rather than handed out again; the upstream line becomes the else branch.
  once('const existing = this.tempCapabilities.get(key);\n\t\tif (existing !== void 0) return existing;',
    'const existing = this.tempCapabilities.get(key);\n\t\tif (existing !== void 0 && !existsSync(existing.dir)) {\n\t\t\tthis.tempCapabilities.delete(key);\n\t\t\tthis.ctx.logger.warn(`sandbox-local: windows-acl private temp ${existing.dir} was removed; creating a new one`);\n\t\t\ttry { existing.grant.dispose(); } catch (error) { this.ctx.logger.warn(error); }\n\t\t} else\n\t\tif (existing !== void 0) return existing;');
  once(
    '\t\tthis.tempCapabilities.set(key, capability);\n'
    + '\t\treturn capability;\n'
    + '\t}',
    '\t\tthis.tempCapabilities.set(key, capability);\n'
    + '\t\treturn capability;\n'
    + '\t}\n'
    + '\tasync materializeWorkspaceAclGrant(workspaceRoot, writeSid, signal) {\n'
    + '\t\tif (this.internals.windowsAclWorkspaceGrant === void 0 && this.internals.windowsAclHasExactGrant === void 0 && (this.internals.windowsAclRunnerArgs !== void 0 || (this.internals.platform ?? process.platform) !== "win32")) {\n'
    + '\t\t\tlet grant;\n'
    + '\t\t\ttry {\n'
    + '\t\t\t\tgrant = AclWriteGrant.create(writeSid);\n'
    + '\t\t\t} catch (error) {\n'
    + '\t\t\t\tthrow aclPreparationFailure("workspace grant", error);\n'
    + '\t\t\t}\n'
    + '\t\t\ttry {\n'
    + '\t\t\t\tgrant.add(workspaceRoot, true);\n'
    + '\t\t\t} catch (error) {\n'
    + '\t\t\t\ttry {\n'
    + '\t\t\t\t\tgrant.dispose();\n'
    + '\t\t\t\t} catch (cleanupError) {\n'
    + '\t\t\t\t\tthrow aclPreparationFailure("workspace grant", error, [cleanupError]);\n'
    + '\t\t\t\t}\n'
    + '\t\t\t\tthrow aclPreparationFailure("workspace grant", error);\n'
    + '\t\t\t}\n'
    + '\t\t\tthis.workspaceGrants.set(workspaceRoot, grant);\n'
    + '\t\t\treturn;\n'
    + '\t\t}\n'
    + '\t\tif (this.internals.windowsAclHasExactGrant !== void 0 || (this.internals.windowsAclWorkspaceGrant === void 0 && process.platform === "win32")) {\n'
    + '\t\t\tlet exact = false;\n'
    + '\t\t\ttry {\n'
    + '\t\t\t\texact = this.internals.windowsAclHasExactGrant !== void 0\n'
    + '\t\t\t\t\t? Boolean(this.internals.windowsAclHasExactGrant(workspaceRoot, writeSid))\n'
    + '\t\t\t\t\t: AclWriteGrant.hasExactGrant(workspaceRoot, writeSid);\n'
    + '\t\t\t} catch (error) {\n'
    + '\t\t\t\tif (error instanceof Error && error.message.includes("program directory")) {\n'
    + '\t\t\t\t\tthrow aclPreparationFailure("workspace grant", error);\n'
    + '\t\t\t\t}\n'
    + '\t\t\t}\n'
    + '\t\t\tif (exact) {\n'
    + '\t\t\t\tif (!this.disposed) {\n'
    + '\t\t\t\t\tthis.workspaceGrants.set(workspaceRoot, { writeSid, dispose() {} });\n'
    + '\t\t\t\t\tthis.scheduleWorkspaceLabelBackfill(workspaceRoot);\n'
    + '\t\t\t\t}\n'
    + '\t\t\t\treturn;\n'
    + '\t\t\t}\n'
    + '\t\t}\n'
    + '\t\tlet pending = this.workspaceGrantPromises.get(workspaceRoot);\n'
    + '\t\tif (pending === void 0) {\n'
    + '\t\t\tpending = this.startWorkspaceAclGrant(workspaceRoot, writeSid);\n'
    + '\t\t\tthis.workspaceGrantPromises.set(workspaceRoot, pending);\n'
    + '\t\t\tpending.promise.catch(() => {});\n'
    + '\t\t}\n'
    + '\t\tawait this.awaitWithSignal(pending.promise, signal);\n'
    + '\t}\n'
    + '\tstartWorkspaceAclGrant(workspaceRoot, writeSid) {\n'
    + '\t\tif (this.internals.windowsAclWorkspaceGrant !== void 0) {\n'
    + '\t\t\tlet cancel = () => {};\n'
    + '\t\t\tconst promise = Promise.resolve().then(() => this.internals.windowsAclWorkspaceGrant(workspaceRoot, writeSid, (fn) => { cancel = fn; })).then(() => {\n'
    + '\t\t\t\tif (this.workspaceGrantPromises.get(workspaceRoot)?.promise === promise) this.workspaceGrantPromises.delete(workspaceRoot);\n'
    + '\t\t\t\tif (!this.disposed) {\n'
    + '\t\t\t\t\tthis.workspaceGrants.set(workspaceRoot, { writeSid, dispose() {} });\n'
    + '\t\t\t\t\tthis.scheduleWorkspaceLabelBackfill(workspaceRoot);\n'
    + '\t\t\t\t}\n'
    + '\t\t\t}, (error) => {\n'
    + '\t\t\t\tif (this.workspaceGrantPromises.get(workspaceRoot)?.promise === promise) this.workspaceGrantPromises.delete(workspaceRoot);\n'
    + '\t\t\t\tthrow error instanceof SandboxPreparationError ? error : aclPreparationFailure("workspace grant", error);\n'
    + '\t\t\t});\n'
    + '\t\t\treturn { promise, kill: () => { try { cancel(); } catch {} } };\n'
    + '\t\t}\n'
    + '\t\tlet child;\n'
    + '\t\tconst promise = new Promise((resolvePromise, rejectPromise) => {\n'
    + '\t\t\tlet invocation;\n'
    + '\t\t\ttry {\n'
    + '\t\t\t\tinvocation = this.windowsAclRunnerInvocation();\n'
    + '\t\t\t} catch (error) {\n'
    + '\t\t\t\tif (this.workspaceGrantPromises.get(workspaceRoot)?.promise === promise) this.workspaceGrantPromises.delete(workspaceRoot);\n'
    + '\t\t\t\trejectPromise(aclPreparationFailure("workspace grant", error));\n'
    + '\t\t\t\treturn;\n'
    + '\t\t\t}\n'
    + '\t\t\tconst [program, ...baseArgs] = invocation;\n'
    + '\t\t\tif (program === void 0) {\n'
    + '\t\t\t\tif (this.workspaceGrantPromises.get(workspaceRoot)?.promise === promise) this.workspaceGrantPromises.delete(workspaceRoot);\n'
    + '\t\t\t\trejectPromise(aclPreparationFailure("workspace grant", new Error("missing windows-acl runner invocation")));\n'
    + '\t\t\t\treturn;\n'
    + '\t\t\t}\n'
    + '\t\t\tlet settled = false;\n'
    + '\t\t\tlet stderr = "";\n'
    + '\t\t\ttry {\n'
    + '\t\t\t\tchild = spawn(program, [...baseArgs, "--grant-workspace", workspaceRoot, "--write-sid", writeSid], {\n'
    + '\t\t\t\t\tstdio: ["ignore", "ignore", "pipe"],\n'
    + '\t\t\t\t\twindowsHide: true,\n'
    + '\t\t\t\t\tenv: {\n'
    + '\t\t\t\t\t\t...process.env,\n'
    + '\t\t\t\t\t\t...process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}\n'
    + '\t\t\t\t\t}\n'
    + '\t\t\t\t});\n'
    + '\t\t\t} catch (error) {\n'
    + '\t\t\t\tif (this.workspaceGrantPromises.get(workspaceRoot)?.promise === promise) this.workspaceGrantPromises.delete(workspaceRoot);\n'
    + '\t\t\t\trejectPromise(aclPreparationFailure("workspace grant", error));\n'
    + '\t\t\t\treturn;\n'
    + '\t\t\t}\n'
    + '\t\t\tconst finish = (error) => {\n'
    + '\t\t\t\tif (settled) return;\n'
    + '\t\t\t\tsettled = true;\n'
    + '\t\t\t\tif (this.workspaceGrantPromises.get(workspaceRoot)?.promise === promise) this.workspaceGrantPromises.delete(workspaceRoot);\n'
    + '\t\t\t\tif (error === void 0) {\n'
    + '\t\t\t\t\tif (!this.disposed) {\n'
    + '\t\t\t\t\t\tthis.workspaceGrants.set(workspaceRoot, { writeSid, dispose() {} });\n'
    + '\t\t\t\t\t\tthis.scheduleWorkspaceLabelBackfill(workspaceRoot);\n'
    + '\t\t\t\t\t}\n'
    + '\t\t\t\t\tresolvePromise(void 0);\n'
    + '\t\t\t\t} else {\n'
    + '\t\t\t\t\trejectPromise(aclPreparationFailure("workspace grant", error));\n'
    + '\t\t\t\t}\n'
    + '\t\t\t};\n'
    + '\t\t\tchild.stderr?.setEncoding("utf8");\n'
    + '\t\t\tchild.stderr?.on("data", (chunk) => {\n'
    + '\t\t\t\tif (stderr.length < 8192) stderr += chunk.slice(0, 8192 - stderr.length);\n'
    + '\t\t\t});\n'
    + '\t\t\tchild.once("error", (error) => finish(error));\n'
    + '\t\t\tchild.once("close", (code, sig) => {\n'
    + '\t\t\t\tif (code === 0) {\n'
    + '\t\t\t\t\tfinish(void 0);\n'
    + '\t\t\t\t\treturn;\n'
    + '\t\t\t\t}\n'
    + '\t\t\t\tconst detail = stderr.trim().replace(/^windows-acl-run:\\s*/u, "");\n'
    + '\t\t\t\tfinish(new Error(detail.length > 0 ? detail : `windows-acl workspace grant exited with ${code === null ? `signal ${String(sig)}` : `code ${String(code)}`}`));\n'
    + '\t\t\t});\n'
    + '\t\t});\n'
    + '\t\treturn { promise, kill: () => { try { child?.kill(); } catch {} } };\n'
    + '\t}\n'
    + '\tscheduleWorkspaceLabelBackfill(workspaceRoot) {\n'
    + '\t\tif (this.disposed || this.workspaceLabelBackfills.has(workspaceRoot)) return;\n'
    + '\t\tif (this.internals.windowsAclWorkspaceGrant !== void 0 && this.internals.windowsAclRunnerEntry === void 0) return;\n'
    + '\t\tlet invocation;\n'
    + '\t\ttry {\n'
    + '\t\t\tinvocation = this.windowsAclRunnerInvocation();\n'
    + '\t\t} catch {\n'
    + '\t\t\treturn;\n'
    + '\t\t}\n'
    + '\t\tconst [program, ...baseArgs] = invocation;\n'
    + '\t\tif (program === void 0) return;\n'
    + '\t\tlet child;\n'
    + '\t\ttry {\n'
    + '\t\t\tchild = spawn(program, [...baseArgs, "--label-workspace", workspaceRoot], {\n'
    + '\t\t\t\tstdio: "ignore",\n'
    + '\t\t\t\twindowsHide: true,\n'
    + '\t\t\t\tenv: {\n'
    + '\t\t\t\t\t...process.env,\n'
    + '\t\t\t\t\t...process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}\n'
    + '\t\t\t\t}\n'
    + '\t\t\t});\n'
    + '\t\t} catch {\n'
    + '\t\t\treturn;\n'
    + '\t\t}\n'
    + '\t\tconst entry = { kill: () => { try { child.kill(); } catch {} } };\n'
    + '\t\tthis.workspaceLabelBackfills.set(workspaceRoot, entry);\n'
    + '\t\tchild.once("error", () => { entry.kill = () => {}; });\n'
    + '\t\tchild.once("close", () => { entry.kill = () => {}; });\n'
    + '\t\tchild.unref?.();\n'
    + '\t}\n'
    + '\tasync awaitWithSignal(promise, signal) {\n'
    + '\t\tif (signal === void 0) return promise;\n'
    + '\t\tsignal.throwIfAborted();\n'
    + '\t\tlet onAbort;\n'
    + '\t\tconst aborted = new Promise((_, rejectPromise) => {\n'
    + '\t\t\tonAbort = () => rejectPromise(signal.reason);\n'
    + '\t\t\tsignal.addEventListener("abort", onAbort, { once: true });\n'
    + '\t\t});\n'
    + '\t\ttry {\n'
    + '\t\t\treturn await Promise.race([promise, aborted]);\n'
    + '\t\t} finally {\n'
    + '\t\t\tif (onAbort !== void 0) signal.removeEventListener("abort", onAbort);\n'
    + '\t\t}\n'
    + '\t}',
  )
  once(
    '\trevokeAclGrants() {\n'
    + '\t\tif (this.workspaceGrants.size === 0 && this.tempCapabilities.size === 0) return;',
    '\trevokeAclGrants() {\n'
    + '\t\tthis.disposed = true;\n'
    + '\t\tfor (const pending of this.workspaceGrantPromises.values()) pending.kill();\n'
    + '\t\tthis.workspaceGrantPromises.clear();\n'
    + '\t\tfor (const backfill of this.workspaceLabelBackfills.values()) backfill.kill();\n'
    + '\t\tthis.workspaceLabelBackfills.clear();\n'
    + '\t\tif (this.workspaceGrants.size === 0 && this.tempCapabilities.size === 0) return;',
  )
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

// Electron 44 ships V8 15.2 (wire format version 16) while standalone Node 24/26
// only deserialize up to version 15. V8 v16 only widens ArrayBuffer/TypedArray
// lengths and offsets from uint32 to size_t LEB128 varints, which are byte-identical
// to v15 for payloads below 4 GiB (enforced by maxMessageBytes). Downgrade the
// version header from 16 to 15 so Electron hosts interoperate with Node 24/26
// remote daemons without modifying lib/daemon.js.
// (Note: dsh-client-ui-environment was renamed to dsh-client-ui-exec-host and its
// remote directory-browse fallback was absorbed upstream by PR #10101.)
patchPackage('dsh-exec-host', ({ once }) => {
  once(
    'import { deserialize, serialize } from "node:v8";',
    `import { deserialize, serialize as v8Serialize } from "node:v8";
const serialize = (value) => {
\tconst bytes = v8Serialize(value);
\tif (bytes.length >= 2 && bytes[0] === 255 && bytes[1] === 16) bytes[1] = 15;
\treturn bytes;
};`,
  )
}, () => 'lib/index.js')

// Make the directory-browser path input auto-search smoothly: follow drafts even from an empty view,
// rank prefix matches ahead of substring matches, support bare relative filtering and Tab completion,
// and resolve unique matches (or preview the parent directory) on Enter instead of requiring exact paths.
patchPackage('dsh-client-ui-directory-picker-browse', ({ once, replaceFunction }) => {
  once('const DRAFT_PREVIEW_DEBOUNCE_MS=250;', 'const DRAFT_PREVIEW_DEBOUNCE_MS=150;')
  replaceFunction(
    'readDraft',
    `function draftDirectoryFallback(draft){const cut=/^[A-Za-z]:[\\\\/]|^\\\\\\\\/.test(draft)?Math.max(draft.lastIndexOf(\`\\\\\`),draft.lastIndexOf(\`/\`)):draft.lastIndexOf(\`/\`);return cut===-1?null:draft.slice(0,cut+1)}function matchingEntries(entries,showHidden,filterPrefix){const needle=filterPrefix===null?\`\`:filterPrefix.toLowerCase();if(needle===\`\`)return[];const displayable=entry=>showHidden||!entry.hidden||needle.startsWith(\`.\`);const prefix=[];const contains=[];for(const entry of entries){if(!displayable(entry))continue;const lower=entry.name.toLowerCase();if(lower.startsWith(needle))prefix.push(entry);else if(lower.includes(needle))contains.push(entry)}return[...prefix,...contains]}function readDraft(listing,draft,scanned){const directory=draftDirectory(listing,draft);if(directory===null){if(draft===\`\`||/^[A-Za-z]:$/.test(draft))return{directory:null,tail:null};return{directory:levelDirectory(listing),tail:draft}}return{directory,tail:directory===levelDirectory(listing)||scanned!==null&&scanned.directory===directory&&scanned.landed===listing.path?draft.slice(directory.length):null}}`,
  )
  replaceFunction(
    'visibleEntries',
    `function visibleEntries(entries,selectedPath,showHidden,filterPrefix){const matched=matchingEntries(entries,showHidden,filterPrefix);if(matched.length>0){if(selectedPath===null||matched.some(entry=>entry.path===selectedPath))return matched;const anchor=entries.find(entry=>entry.path===selectedPath);return anchor===void 0?matched:[anchor,...matched]}return entries.filter(entry=>entry.path===selectedPath||showHidden||!entry.hidden)}`,
  )
  once(
    'const[showHidden,setShowHidden]=(0,react.useState)(false);',
    'const[showHidden,setShowHidden]=(0,react.useState)(false);const showHiddenRef=(0,react.useRef)(false);showHiddenRef.current=showHidden;',
  )
  once(
    '},reason=>{if(seq!==requestSeq.current)return;setLoading(false);if(options.announce)setError(failureText(reason))})},[launchListing,continueScan]);',
    '},reason=>{if(seq!==requestSeq.current)return;const fallbackDir=options.closeEditor&&options.allowFallback!==false&&path!==void 0?draftDirectoryFallback(path):null;const fallbackTail=fallbackDir!==null&&fallbackDir!==path?path.slice(fallbackDir.length):``;if(fallbackDir!==null&&fallbackTail!==``){continueScan(fallbackDir).then(dirLevel=>{if(seq!==requestSeq.current)return;scanned.current={directory:fallbackDir,landed:dirLevel.path};const matched=matchingEntries(dirLevel.entries,showHiddenRef.current,fallbackTail);if(matched.length===1&&matched[0].path!==path){land(matched[0].path,{closeEditor:true,announce:true,allowFallback:false});return}setParent(dirLevel);setSelected(null);setChild(null);setLoading(false);setError(matched.length>0?null:failureText(reason));refocusPathInput.current=true},()=>{if(seq!==requestSeq.current)return;setLoading(false);if(options.announce)setError(failureText(reason))});return}setLoading(false);if(options.announce)setError(failureText(reason))})},[launchListing,continueScan]);',
  )
  once(
    'const current=viewRef.current.child??viewRef.current.parent;if(current===null)return;const{directory,tail}=readDraft(current,pathDraft,scanned.current);if(directory===null||tail!==null)return;previewDraftLevel(directory)',
    'const current=viewRef.current.child??viewRef.current.parent;if(current===null){const directory=draftDirectoryFallback(pathDraft);if(directory!==null)previewDraftLevel(directory);return}const{directory,tail}=readDraft(current,pathDraft,scanned.current);if(directory===null||tail!==null)return;previewDraftLevel(directory)',
  )
  once(
    'onKeyDown:event=>{if(event.key===`Enter`&&!composingRef.current){event.preventDefault();if(pathDraft.trim()!==``){refocusEditZone.current=true;previewSuspended.current=true;navigate(pathDraft)}}}',
    'onKeyDown:event=>{if(event.key===`Tab`&&!event.shiftKey&&!composingRef.current&&crumbSource!==null&&typedPrefix!==null&&typedPrefix!==``){const matched=matchingEntries(crumbSource.entries,showHidden,typedPrefix);if(matched.length>0){event.preventDefault();const sep=separatorOf(crumbSource);const next=matched[0].path.endsWith(sep)?matched[0].path:`${matched[0].path}${sep}`;supersede();setLoading(false);previewSuspended.current=false;setPathDraft(next)}return}if(event.key===`Enter`&&!composingRef.current){event.preventDefault();if(pathDraft.trim()!==``){let target=pathDraft;if(crumbSource!==null&&typedPrefix!==null&&typedPrefix!==``){const sep=separatorOf(crumbSource);const fold=value=>sep===`\\\\`?value.toLowerCase():value;const exact=crumbSource.entries.find(entry=>fold(entry.name)===fold(typedPrefix));if(exact!==void 0){target=exact.path}else{const matched=matchingEntries(crumbSource.entries,showHidden,typedPrefix);if(matched.length===1||draftDirectory(crumbSource,pathDraft)===null&&matched.length>0)target=matched[0].path}}refocusEditZone.current=true;previewSuspended.current=true;navigate(target)}}}',
  )
})

// Advertise Telegram alongside Feishu/Lark and QQ on the IM bundle card in Plugins.
patchPackage('dsh-im-bundle', ({ once, editFile }) => {
  once(
    '"description": "扫码创建飞书/Lark 与 QQ 机器人，每个机器人把收到的消息交给各自的 agent 会话处理。"',
    '"description": "扫码创建飞书/Lark、QQ 机器人，或接入 Telegram 机器人，每个机器人把收到的消息交给各自的 agent 会话处理。"',
  )
  const updates = [
    ['locale/en.json',
      '"description": "Create Feishu/Lark and QQ bots by scanning a QR code, and let each one hand the messages it receives to its own agent session."',
      '"description": "Create Feishu/Lark and QQ bots by scanning a QR code or connect Telegram bots, and let each one hand the messages it receives to its own agent session."'],
    ['locale/ja.json',
      '"description": "QR コードをスキャンして Feishu/Lark と QQ のボットを作成し、各ボットが受け取ったメッセージをそれぞれのエージェントセッションに渡します。"',
      '"description": "QR コードをスキャンして Feishu/Lark と QQ のボットを作成、または Telegram ボットを接続し、各ボットが受け取ったメッセージをそれぞれのエージェントセッションに渡します。"'],
    ['locale/es.json',
      '"description": "Crea bots de Feishu/Lark y QQ escaneando un código QR; cada bot entrega los mensajes que recibe a su propia sesión de agente."',
      '"description": "Crea bots de Feishu/Lark y QQ escaneando un código QR o conecta bots de Telegram; cada bot entrega los mensajes que recibe a su propia sesión de agente."'],
    ['locale/fr.json',
      '"description": "Créez des bots Feishu/Lark et QQ en scannant un code QR ; chaque bot transmet les messages reçus à sa propre session d\'agent."',
      '"description": "Créez des bots Feishu/Lark et QQ en scannant un code QR ou connectez des bots Telegram ; chaque bot transmet les messages reçus à sa propre session d\'agent."'],
    ['locale/de.json',
      '"description": "Feishu/Lark- und QQ-Bots per QR-Code erstellen; jeder Bot übergibt empfangene Nachrichten an seine eigene Agentensitzung."',
      '"description": "Feishu/Lark- und QQ-Bots per QR-Code erstellen oder Telegram-Bots verbinden; jeder Bot übergibt empfangene Nachrichten an seine eigene Agentensitzung."'],
    ['locale/ru.json',
      '"description": "Создавайте ботов Feishu/Lark и QQ по QR-коду; каждый бот передаёт полученные сообщения своей сессии агента."',
      '"description": "Создавайте ботов Feishu/Lark и QQ по QR-коду или подключайте ботов Telegram; каждый бот передаёт полученные сообщения своей сессии агента."'],
    ['locale/pt.json',
      '"description": "Crie bots do Feishu/Lark e do QQ lendo um código QR; cada bot entrega as mensagens que recebe à sua própria sessão de agente."',
      '"description": "Crie bots do Feishu/Lark e do QQ lendo um código QR ou conecte bots do Telegram; cada bot entrega as mensagens que recebe à sua própria sessão de agente."'],
  ]
  for (const [file, before, after] of updates) {
    editFile(file, ({ once: onceLocale }) => { onceLocale(before, after) })
  }
}, () => 'locale/zh.json')

// Native Telegram platform presentation and credential dialogs on the official IM bots page.
patchPackage('dsh-client-ui-im-connector', ({ once, replaceFunction }) => {
  const telegramLocales = {
    en: {
      platformTelegram: 'Telegram',
      issueTelegramMtproto: 'MTProto API ID or API Hash is missing. Obtain both at my.telegram.org/apps and update this bot.',
      telegramBotToken: 'Bot Token',
      telegramBotTokenPlaceholder: '123456789:AAH...',
      telegramApiId: 'MTProto API ID',
      telegramApiIdPlaceholder: '12345678',
      telegramApiHash: 'MTProto API Hash',
      telegramApiHashOptional: 'MTProto API Hash (optional, leave blank to keep current)',
      telegramAllowedUsers: 'Allowed Telegram user IDs (optional)',
      telegramAllowedUsersPlaceholder: 'e.g. 123456789 (leave blank to allow anyone)',
      telegramCredentialsHint: 'Create a Bot Token via @BotFather, and get API ID & API Hash from my.telegram.org/apps.',
      telegramInvalidToken: 'Bot Token must look like <numeric bot ID>:<secret>.',
      telegramInvalidApiId: 'MTProto API ID must be a positive integer.',
      telegramTokenMismatch: 'Bot Token must belong to bot ID {appId}.',
    },
    zh: {
      platformTelegram: 'Telegram',
      issueTelegramMtproto: '缺少 MTProto API ID 或 API Hash。请前往 my.telegram.org/apps 获取后更新此机器人配置。',
      telegramBotToken: 'Bot Token',
      telegramBotTokenPlaceholder: '123456789:AAH...',
      telegramApiId: 'MTProto API ID',
      telegramApiIdPlaceholder: '12345678',
      telegramApiHash: 'MTProto API Hash',
      telegramApiHashOptional: 'MTProto API Hash（可选，留空保持当前配置）',
      telegramAllowedUsers: '允许对话的 Telegram 用户 ID（可选）',
      telegramAllowedUsersPlaceholder: '例如 123456789，多个用逗号分隔（留空则允许所有人）',
      telegramCredentialsHint: '通过 @BotFather 创建 Bot Token，并前往 my.telegram.org/apps 获取 MTProto API ID 与 API Hash。',
      telegramInvalidToken: 'Bot Token 格式应为「数字 Bot ID:密钥」。',
      telegramInvalidApiId: 'MTProto API ID 必须是正整数。',
      telegramTokenMismatch: 'Bot Token 必须对应当前机器人 ID（{appId}）。',
    },
    ja: {
      platformTelegram: 'Telegram',
      issueTelegramMtproto: 'MTProto API ID または API Hash が未設定です。my.telegram.org/apps で取得して更新してください。',
      telegramBotToken: 'Bot Token',
      telegramBotTokenPlaceholder: '123456789:AAH...',
      telegramApiId: 'MTProto API ID',
      telegramApiIdPlaceholder: '12345678',
      telegramApiHash: 'MTProto API Hash',
      telegramApiHashOptional: 'MTProto API Hash（任意・空欄で現在の設定を維持）',
      telegramAllowedUsers: '許可する Telegram ユーザー ID（任意）',
      telegramAllowedUsersPlaceholder: '例: 123456789（空欄で全員を許可）',
      telegramCredentialsHint: '@BotFather で Bot Token を作成し、my.telegram.org/apps で API ID と API Hash を取得してください。',
      telegramInvalidToken: 'Bot Token は「数字の Bot ID:シークレット」の形式で入力してください。',
      telegramInvalidApiId: 'MTProto API ID は正の整数で入力してください。',
      telegramTokenMismatch: 'Bot Token は現在のボット ID（{appId}）と一致する必要があります。',
    },
    es: {
      platformTelegram: 'Telegram',
      issueTelegramMtproto: 'Falta MTProto API ID o API Hash. Obtén ambos en my.telegram.org/apps y actualiza este bot.',
      telegramBotToken: 'Bot Token',
      telegramBotTokenPlaceholder: '123456789:AAH...',
      telegramApiId: 'MTProto API ID',
      telegramApiIdPlaceholder: '12345678',
      telegramApiHash: 'MTProto API Hash',
      telegramApiHashOptional: 'MTProto API Hash (opcional, déjalo vacío para mantener el actual)',
      telegramAllowedUsers: 'IDs de usuario de Telegram permitidos (opcional)',
      telegramAllowedUsersPlaceholder: 'p. ej. 123456789 (vacío para permitir a cualquiera)',
      telegramCredentialsHint: 'Crea un Bot Token con @BotFather y obtén API ID y API Hash en my.telegram.org/apps.',
      telegramInvalidToken: 'El Bot Token debe tener el formato <ID numérico>:<secreto>.',
      telegramInvalidApiId: 'MTProto API ID debe ser un entero positivo.',
      telegramTokenMismatch: 'El Bot Token debe pertenecer al ID de bot {appId}.',
    },
    fr: {
      platformTelegram: 'Telegram',
      issueTelegramMtproto: 'MTProto API ID ou API Hash manquant. Obtenez-les sur my.telegram.org/apps et mettez à jour ce bot.',
      telegramBotToken: 'Bot Token',
      telegramBotTokenPlaceholder: '123456789:AAH...',
      telegramApiId: 'MTProto API ID',
      telegramApiIdPlaceholder: '12345678',
      telegramApiHash: 'MTProto API Hash',
      telegramApiHashOptional: 'MTProto API Hash (facultatif, laisser vide pour conserver)',
      telegramAllowedUsers: 'IDs d’utilisateur Telegram autorisés (facultatif)',
      telegramAllowedUsersPlaceholder: 'ex. 123456789 (vide pour autoriser tout le monde)',
      telegramCredentialsHint: 'Créez un Bot Token via @BotFather et obtenez API ID et API Hash sur my.telegram.org/apps.',
      telegramInvalidToken: 'Le Bot Token doit respecter le format <ID numérique>:<secret>.',
      telegramInvalidApiId: 'MTProto API ID doit être un entier positif.',
      telegramTokenMismatch: 'Le Bot Token doit correspondre à l’ID du bot {appId}.',
    },
    de: {
      platformTelegram: 'Telegram',
      issueTelegramMtproto: 'MTProto API ID oder API Hash fehlt. Holen Sie beides unter my.telegram.org/apps und aktualisieren Sie den Bot.',
      telegramBotToken: 'Bot Token',
      telegramBotTokenPlaceholder: '123456789:AAH...',
      telegramApiId: 'MTProto API ID',
      telegramApiIdPlaceholder: '12345678',
      telegramApiHash: 'MTProto API Hash',
      telegramApiHashOptional: 'MTProto API Hash (optional, leer lassen zum Beibehalten)',
      telegramAllowedUsers: 'Erlaubte Telegram-Benutzer-IDs (optional)',
      telegramAllowedUsersPlaceholder: 'z. B. 123456789 (leer für alle Benutzer)',
      telegramCredentialsHint: 'Erstellen Sie ein Bot Token über @BotFather und holen Sie API ID & API Hash auf my.telegram.org/apps.',
      telegramInvalidToken: 'Das Bot Token muss dem Format <numerische Bot-ID>:<Secret> entsprechen.',
      telegramInvalidApiId: 'MTProto API ID muss eine positive ganze Zahl sein.',
      telegramTokenMismatch: 'Das Bot Token muss zur Bot-ID {appId} gehören.',
    },
    ru: {
      platformTelegram: 'Telegram',
      issueTelegramMtproto: 'Отсутствует MTProto API ID или API Hash. Получите их на my.telegram.org/apps и обновите бота.',
      telegramBotToken: 'Bot Token',
      telegramBotTokenPlaceholder: '123456789:AAH...',
      telegramApiId: 'MTProto API ID',
      telegramApiIdPlaceholder: '12345678',
      telegramApiHash: 'MTProto API Hash',
      telegramApiHashOptional: 'MTProto API Hash (необязательно, оставьте пустым для сохранения)',
      telegramAllowedUsers: 'Разрешённые ID пользователей Telegram (необязательно)',
      telegramAllowedUsersPlaceholder: 'например 123456789 (пусто — разрешить всем)',
      telegramCredentialsHint: 'Создайте Bot Token через @BotFather и получите API ID и API Hash на my.telegram.org/apps.',
      telegramInvalidToken: 'Bot Token должен быть в формате <числовой ID бота>:<секрет>.',
      telegramInvalidApiId: 'MTProto API ID должен быть положительным целым числом.',
      telegramTokenMismatch: 'Bot Token должен принадлежать боту с ID {appId}.',
    },
    pt: {
      platformTelegram: 'Telegram',
      issueTelegramMtproto: 'Faltam MTProto API ID ou API Hash. Obtenha ambos em my.telegram.org/apps e atualize este bot.',
      telegramBotToken: 'Bot Token',
      telegramBotTokenPlaceholder: '123456789:AAH...',
      telegramApiId: 'MTProto API ID',
      telegramApiIdPlaceholder: '12345678',
      telegramApiHash: 'MTProto API Hash',
      telegramApiHashOptional: 'MTProto API Hash (opcional, deixe em branco para manter)',
      telegramAllowedUsers: 'IDs de usuário do Telegram permitidos (opcional)',
      telegramAllowedUsersPlaceholder: 'ex.: 123456789 (em branco para permitir todos)',
      telegramCredentialsHint: 'Crie um Bot Token com @BotFather e obtenha API ID e API Hash em my.telegram.org/apps.',
      telegramInvalidToken: 'O Bot Token deve seguir o formato <ID numérico>:<segredo>.',
      telegramInvalidApiId: 'MTProto API ID deve ser um número inteiro positivo.',
      telegramTokenMismatch: 'O Bot Token deve pertencer ao ID de bot {appId}.',
    },
  }
  const localeAnchors = {
    en: 'platformLark:`Feishu / Lark`,platformQq:`QQ`,stateStopped:`Off`',
    zh: 'platformLark:`飞书 / Lark`,platformQq:`QQ`,stateStopped:`已关闭`',
    ja: 'platformLark:`Feishu / Lark`,platformQq:`QQ`,stateStopped:`オフ`',
    es: 'platformLark:`Feishu / Lark`,platformQq:`QQ`,stateStopped:`Desactivado`',
    fr: 'platformLark:`Feishu / Lark`,platformQq:`QQ`,stateStopped:`Désactivé`',
    de: 'platformLark:`Feishu / Lark`,platformQq:`QQ`,stateStopped:`Aus`',
    ru: 'platformLark:`Feishu / Lark`,platformQq:`QQ`,stateStopped:`Выключен`',
    pt: 'platformLark:`Feishu / Lark`,platformQq:`QQ`,stateStopped:`Desativado`',
  }
  for (const [lang, anchor] of Object.entries(localeAnchors)) {
    const extra = Object.entries(telegramLocales[lang]).map(([k, v]) => `${k}:${JSON.stringify(v)}`).join(',')
    once(anchor, anchor.replace('platformQq:`QQ`,', `platformQq:\`QQ\`,${extra},`))
  }
  once(
    'case`qq`:return t(`platformQq`);default:return platform',
    'case`qq`:return t(`platformQq`);case`telegram`:return t(`platformTelegram`);default:return platform',
  )
  once(
    'case`unreadable`:return t(`issueUnreadable`);default:return issue.message',
    'case`unreadable`:return t(`issueUnreadable`);case`telegram-mtproto`:return t(`issueTelegramMtproto`);default:return issue.message',
  )
  once(
    'function PlatformMark({platform,size}){switch(platform){case`lark`:return(0,react_jsx_runtime.jsx)(LarkMark,{size});case`qq`:return(0,react_jsx_runtime.jsx)(QqMark,{size});default:return(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconPaperPlaneOutlineRegular,{size})}}',
    'function TelegramMark({size}){return(0,react_jsx_runtime.jsxs)(`svg`,{width:size,height:size,viewBox:`0 0 24 24`,fill:`none`,"aria-hidden":`true`,focusable:`false`,children:[(0,react_jsx_runtime.jsx)(`circle`,{cx:12,cy:12,r:12,fill:`#229ED9`}),(0,react_jsx_runtime.jsx)(`path`,{d:`M5.49 11.74c3.5-1.52 5.83-2.53 7-3.02 3.33-1.39 4.02-1.63 4.48-1.64.1 0 .32.02.46.14.12.1.15.23.17.33.02.1.04.31.02.48-.18 1.9-.96 6.5-1.36 8.63-.17.9-.5 1.2-.82 1.23-.7.06-1.22-.46-1.9-.9-1.06-.69-1.65-1.12-2.68-1.8-1.18-.78-.42-1.21.26-1.91.18-.18 3.25-2.98 3.31-3.23.01-.03.01-.15-.06-.21-.07-.06-.17-.04-.25-.02-.11.02-1.79 1.14-5.06 3.35-.48.33-.91.49-1.3.48-.43-.01-1.25-.24-1.87-.44-.75-.24-1.35-.37-1.3-.79.03-.22.33-.44.89-.67z`,fill:`#fff`})]})}'
    + 'function parseTelegramToken(raw){const trimmed=raw.trim();const match=/^(\\d+):([\\w-]+)$/u.exec(trimmed);return match===null?void 0:{botId:match[1],token:trimmed}}'
    + 'function parseTelegramApiId(raw){const trimmed=raw.trim();if(!/^\\d+$/u.test(trimmed))return void 0;const value=Number(trimmed);return Number.isSafeInteger(value)&&value>=1?value:void 0}'
    + 'function parseTelegramUsers(raw){return[...new Set(raw.split(/[\\s,，;；]+/u).map(item=>item.trim()).filter(Boolean))]}'
    + 'function PlatformMark({platform,size}){switch(platform){case`lark`:return(0,react_jsx_runtime.jsx)(LarkMark,{size});case`qq`:return(0,react_jsx_runtime.jsx)(QqMark,{size});case`telegram`:return(0,react_jsx_runtime.jsx)(TelegramMark,{size});default:return(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconPaperPlaneOutlineRegular,{size})}}',
  )
  replaceFunction(
    'AddBotDialog',
    `function AddBotDialog({t,actions,platforms,workspaces,onClose}){`
    + `const productId=(0,react.useId)();`
    + `const[step,setStep]=(0,react.useState)(\`platform\`);`
    + `const[platform,setPlatform]=(0,react.useState)(platforms[0]??\`\`);`
    + `const[name,setName]=(0,react.useState)(\`\`);`
    + `const[product,setProduct]=(0,react.useState)(\`feishu\`);`
    + `const[method,setMethod]=(0,react.useState)(\`scan\`);`
    + `const[admitOwner,setAdmitOwner]=(0,react.useState)(true);`
    + `const[dispatch,setDispatch]=(0,react.useState)(()=>dispatchDraft(void 0));`
    + `const[attempted,setAttempted]=(0,react.useState)(false);`
    + `const[appId,setAppId]=(0,react.useState)(\`\`);`
    + `const[secret,setSecret]=(0,react.useState)(\`\`);`
    + `const[tgToken,setTgToken]=(0,react.useState)(\`\`);`
    + `const[tgApiId,setTgApiId]=(0,react.useState)(\`\`);`
    + `const[tgApiHash,setTgApiHash]=(0,react.useState)(\`\`);`
    + `const[tgUsers,setTgUsers]=(0,react.useState)(\`\`);`
    + `const[notice,setNotice]=(0,react.useState)();`
    + `const[scanError,setScanError]=(0,react.useState)();`
    + `const[creating,setCreating]=(0,react.useState)(false);`
    + `const[createError,setCreateError]=(0,react.useState)();`
    + `const[created,setCreated]=(0,react.useState)();`
    + `const[check,startCheck]=useReadinessCheck(actions.check);`
    + `const run=(0,react.useRef)(void 0);`
    + `const stopScan=(0,react.useCallback)(()=>{const current=run.current;run.current=void 0;current?.cancel()},[]);`
    + `(0,react.useEffect)(()=>stopScan,[stopScan]);`
    + `const isTelegram=platform===\`telegram\`;`
    + `const platformLabel=platformName(platform,t);`
    + `const selectPlatform=(0,react.useCallback)(next=>{setPlatform(next);setCreateError(void 0)},[]);`
    + `const finish=(0,react.useCallback)(bot=>{setCreated(bot);setStep(\`done\`);startCheck(bot.id)},[startCheck]);`
    + `const startScan=(0,react.useCallback)(()=>{stopScan();setNotice(void 0);setScanError(void 0);setStep(\`scan\`);const started=actions.provision({platform,label:name.trim(),options:botOptions(platform,product),admitOwner,access:{users:[],chats:[],writable:true,dispatch:dispatchOf(dispatch)}},next=>{if(run.current===started)setNotice(next)});run.current=started;started.done.then(bot=>{if(run.current!==started)return;run.current=void 0;finish(bot)},error=>{if(run.current!==started)return;run.current=void 0;setScanError(error)})},[actions,admitOwner,dispatch,finish,name,platform,product,stopScan]);`
    + `const submitCredentials=(0,react.useCallback)(async()=>{setCreating(true);setCreateError(void 0);try{if(isTelegram){const parsedToken=parseTelegramToken(tgToken);const parsedApiId=parseTelegramApiId(tgApiId);if(parsedToken===void 0||parsedApiId===void 0||tgApiHash.trim()===\`\`)return;finish(await actions.create({platform,label:name.trim(),appId:parsedToken.botId,secret:JSON.stringify({apiHash:tgApiHash.trim(),token:parsedToken.token}),options:{apiId:parsedApiId},access:{users:parseTelegramUsers(tgUsers),chats:[],writable:true,dispatch:dispatchOf(dispatch)}}))}else{finish(await actions.create({platform,label:name.trim(),appId:appId.trim(),secret,options:botOptions(platform,product),access:{users:[],chats:[],writable:true,dispatch:dispatchOf(dispatch)}}))}}catch(error){setCreateError(error)}finally{setCreating(false)}},[actions,appId,dispatch,finish,isTelegram,name,platform,product,secret,tgApiHash,tgApiId,tgToken,tgUsers]);`
    + `const onSubmitCredentials=(0,react.useCallback)(()=>{submitCredentials()},[submitCredentials]);`
    + `const close=(0,react.useCallback)(()=>{stopScan();onClose()},[onClose,stopScan]);`
    + `const showPlatform=(0,react.useCallback)(()=>{setStep(\`platform\`)},[]);`
    + `const showBasics=(0,react.useCallback)(()=>{setStep(\`basics\`)},[]);`
    + `const continueBasics=(0,react.useCallback)(()=>{setAttempted(true);if(dispatchProblem(dispatch)!==void 0)return;if(!isTelegram&&method===\`scan\`)startScan();else setStep(\`credentials\`)},[dispatch,isTelegram,method,startScan]);`
    + `const leaveScan=(0,react.useCallback)(()=>{stopScan();setStep(\`basics\`)},[stopScan]);`
    + `switch(step){`
    + `case\`platform\`:return(0,react_jsx_runtime.jsx)(DialogFrame,{title:t(\`addTitle\`),description:t(\`addDescription\`),closeLabel:t(\`close\`),onClose:close,footer:(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[(0,react_jsx_runtime.jsx)(SecondaryButton,{onClick:close,children:t(\`cancel\`)}),(0,react_jsx_runtime.jsx)(PrimaryButton,{disabled:platform===\`\`,onClick:showBasics,children:t(\`next\`)})]}),children:(0,react_jsx_runtime.jsx)(ChoiceCards,{label:t(\`platform\`),value:platform,onChange:selectPlatform,autofocus:true,cards:platforms.map(id=>({value:id,title:platformName(id,t),icon:(0,react_jsx_runtime.jsx)(PlatformMark,{platform:id,size:24})}))})});`
    + `case\`basics\`:return(0,react_jsx_runtime.jsxs)(DialogFrame,{title:t(\`basicsTitle\`,{platform:platformLabel}),description:t(\`basicsDescription\`),closeLabel:t(\`close\`),onClose:close,footer:(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[(0,react_jsx_runtime.jsx)(SecondaryButton,{onClick:showPlatform,children:t(\`back\`)}),(0,react_jsx_runtime.jsx)(PrimaryButton,{disabled:name.trim()===\`\`,onClick:continueBasics,children:t(!isTelegram&&method===\`scan\`?\`showQr\`:\`next\`)})]}),children:[(0,react_jsx_runtime.jsx)(TextField,{label:t(\`name\`),value:name,onChange:setName,placeholder:t(\`namePlaceholder\`),autofocus:true}),platform===\`lark\`?(0,react_jsx_runtime.jsxs)(\`div\`,{className:Dialog_module_css_default.field,children:[(0,react_jsx_runtime.jsx)(\`span\`,{className:Dialog_module_css_default.label,children:t(\`product\`)}),(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.SegmentedControl,{id:productId,label:t(\`product\`),value:product,onChange:setProduct,options:[{value:\`feishu\`,label:t(\`productFeishu\`)},{value:\`lark\`,label:t(\`productLark\`)}]})]}):null,(0,react_jsx_runtime.jsx)(DispatchFields,{t,draft:dispatch,onChange:setDispatch,loadChoices:actions.dispatchChoices,workspaces,showProblem:attempted}),isTelegram?null:(0,react_jsx_runtime.jsxs)(\`section\`,{className:Dialog_module_css_default.section,"aria-label":t(\`method\`),children:[(0,react_jsx_runtime.jsx)(\`h3\`,{className:Dialog_module_css_default.sectionTitle,children:t(\`method\`)}),(0,react_jsx_runtime.jsx)(ChoiceCards,{label:t(\`method\`),value:method,onChange:setMethod,cards:[{value:\`scan\`,title:t(\`methodScan\`),description:t(\`methodScanDescription\`)},{value:\`credentials\`,title:t(\`methodCredentials\`),description:t(\`methodCredentialsDescription\`)}]}),method===\`scan\`?(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Checkbox,{label:t(\`admitOwner\`),checked:admitOwner,onChange:setAdmitOwner}):null]})]});`
    + `case\`scan\`:{const expired=provisionReason(scanError)===\`expired\`;return(0,react_jsx_runtime.jsx)(DialogFrame,{title:t(\`scanTitle\`),closeLabel:t(\`close\`),onClose:close,footer:(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[(0,react_jsx_runtime.jsx)(SecondaryButton,{onClick:leaveScan,children:t(\`back\`)}),(0,react_jsx_runtime.jsx)(PrimaryButton,{busy:scanError===void 0,busyLabel:t(\`waiting\`),onClick:startScan,children:t(expired?\`newCode\`:\`retry\`)})]}),children:(0,react_jsx_runtime.jsx)(ScanBody,{t,platform,notice,error:scanError})})}`
    + `case\`credentials\`:{if(isTelegram){const parsedToken=parseTelegramToken(tgToken);const parsedApiId=parseTelegramApiId(tgApiId);const tokenProblem=tgToken.trim()!==\`\`&&parsedToken===void 0?t(\`telegramInvalidToken\`):void 0;const apiIdProblem=tgApiId.trim()!==\`\`&&parsedApiId===void 0?t(\`telegramInvalidApiId\`):void 0;const canSubmit=parsedToken!==void 0&&parsedApiId!==void 0&&tgApiHash.trim()!==\`\`;return(0,react_jsx_runtime.jsxs)(DialogFrame,{title:t(\`credentialsTitle\`),description:t(\`credentialsDescription\`,{platform:platformLabel}),closeLabel:t(\`close\`),onClose:close,footer:(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[(0,react_jsx_runtime.jsx)(SecondaryButton,{disabled:creating,onClick:showBasics,children:t(\`back\`)}),(0,react_jsx_runtime.jsx)(PrimaryButton,{disabled:!canSubmit,busy:creating,busyLabel:t(\`waiting\`),onClick:onSubmitCredentials,children:t(\`addBot\`)})]}),children:[(0,react_jsx_runtime.jsx)(TextField,{label:t(\`telegramBotToken\`),value:tgToken,onChange:setTgToken,placeholder:t(\`telegramBotTokenPlaceholder\`),problem:tokenProblem,disabled:creating,secret:true,autofocus:true}),(0,react_jsx_runtime.jsx)(TextField,{label:t(\`telegramApiId\`),value:tgApiId,onChange:setTgApiId,placeholder:t(\`telegramApiIdPlaceholder\`),problem:apiIdProblem,disabled:creating}),(0,react_jsx_runtime.jsx)(TextField,{label:t(\`telegramApiHash\`),value:tgApiHash,onChange:setTgApiHash,disabled:creating,secret:true}),(0,react_jsx_runtime.jsx)(TextField,{label:t(\`telegramAllowedUsers\`),value:tgUsers,onChange:setTgUsers,placeholder:t(\`telegramAllowedUsersPlaceholder\`),disabled:creating}),(0,react_jsx_runtime.jsx)(\`p\`,{className:Dialog_module_css_default.hint,children:t(\`telegramCredentialsHint\`)}),createError===void 0?null:(0,react_jsx_runtime.jsx)(Failure,{error:createError,t})]})}return(0,react_jsx_runtime.jsxs)(DialogFrame,{title:t(\`credentialsTitle\`),description:t(\`credentialsDescription\`,{platform:platformLabel}),closeLabel:t(\`close\`),onClose:close,footer:(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[(0,react_jsx_runtime.jsx)(SecondaryButton,{disabled:creating,onClick:showBasics,children:t(\`back\`)}),(0,react_jsx_runtime.jsx)(PrimaryButton,{disabled:appId.trim()===\`\`||secret===\`\`,busy:creating,busyLabel:t(\`waiting\`),onClick:onSubmitCredentials,children:t(\`addBot\`)})]}),children:[(0,react_jsx_runtime.jsx)(TextField,{label:t(\`appIdField\`),value:appId,onChange:setAppId,disabled:creating,autofocus:true}),(0,react_jsx_runtime.jsx)(TextField,{label:t(\`secretField\`),value:secret,onChange:setSecret,disabled:creating,secret:true}),(0,react_jsx_runtime.jsx)(\`p\`,{className:Dialog_module_css_default.hint,children:t(\`accessChoiceAnyoneDescription\`)}),createError===void 0?null:(0,react_jsx_runtime.jsx)(Failure,{error:createError,t})]})}`
    + `case\`done\`:if(created===void 0||check===void 0)return null;return(0,react_jsx_runtime.jsxs)(DialogFrame,{title:t(\`doneTitle\`),description:t(\`doneDescription\`,{name:created.label}),closeLabel:t(\`close\`),onClose,footer:(0,react_jsx_runtime.jsx)(PrimaryButton,{onClick:onClose,children:t(\`done\`)}),children:[(0,react_jsx_runtime.jsxs)(\`div\`,{className:Dialog_module_css_default.botCard,children:[(0,react_jsx_runtime.jsxs)(\`span\`,{className:Dialog_module_css_default.botTitle,children:[created.label,(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Tag,{tone:\`neutral\`,className:Dialog_module_css_default.platformTag,children:botPlatformName(created,t)})]}),(0,react_jsx_runtime.jsx)(\`span\`,{className:Dialog_module_css_default.botMeta,children:t(\`appIdValue\`,{appId:created.appId})})]}),(0,react_jsx_runtime.jsx)(Readiness,{check,t})]})}}`,
  )
  replaceFunction(
    'EditBotDialog',
    `function EditBotDialog({t,bot,onClose,save,loadChoices,workspaces}){`
    + `const isTelegram=bot.platform===\`telegram\`;`
    + `const[name,setName]=(0,react.useState)(bot.label);`
    + `const[access,setAccess]=(0,react.useState)(()=>accessKind(bot));`
    + `const[tgApiId,setTgApiId]=(0,react.useState)(()=>typeof bot.options.apiId===\`number\`?String(bot.options.apiId):\`\`);`
    + `const[tgUsers,setTgUsers]=(0,react.useState)(()=>bot.access.users.join(\`, \`));`
    + `const[dispatch,setDispatch]=(0,react.useState)(()=>dispatchDraft(bot.access.dispatch));`
    + `const[attempted,setAttempted]=(0,react.useState)(false);`
    + `const[saving,setSaving]=(0,react.useState)(false);`
    + `const parsedApiId=parseTelegramApiId(tgApiId);`
    + `const apiIdProblem=isTelegram&&tgApiId.trim()!==\`\`&&parsedApiId===void 0?t(\`telegramInvalidApiId\`):void 0;`
    + `const closeUnlessSaving=(0,react.useCallback)(()=>{if(!saving)onClose()},[onClose,saving]);`
    + `const submit=(0,react.useCallback)(async()=>{setAttempted(true);if(dispatchProblem(dispatch)!==void 0)return;if(isTelegram&&parsedApiId===void 0)return;setSaving(true);const patch=isTelegram?{label:name.trim(),access:{users:parseTelegramUsers(tgUsers),chats:bot.access.chats,writable:true,dispatch:dispatchOf(dispatch)},...parsedApiId!==bot.options.apiId?{options:{...bot.options,apiId:parsedApiId}}:{}}: {label:name.trim(),access:{...accessOf(bot,access),dispatch:dispatchOf(dispatch)}};const saved=await save(bot.id,patch);setSaving(false);if(saved)onClose()},[access,bot,dispatch,isTelegram,name,onClose,parsedApiId,save,tgUsers]);`
    + `const saveEdit=(0,react.useCallback)(()=>{submit()},[submit]);`
    + `return(0,react_jsx_runtime.jsxs)(DialogFrame,{title:t(\`editTitle\`),closeLabel:t(\`close\`),onClose:closeUnlessSaving,footer:(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[(0,react_jsx_runtime.jsx)(SecondaryButton,{disabled:saving,onClick:onClose,children:t(\`cancel\`)}),(0,react_jsx_runtime.jsx)(PrimaryButton,{disabled:name.trim()===\`\`||isTelegram&&parsedApiId===void 0,busy:saving,busyLabel:t(\`waiting\`),onClick:saveEdit,children:t(\`save\`)})]}),children:[(0,react_jsx_runtime.jsx)(TextField,{label:t(\`name\`),value:name,onChange:setName,autofocus:true}),isTelegram?(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[(0,react_jsx_runtime.jsx)(TextField,{label:t(\`telegramApiId\`),value:tgApiId,onChange:setTgApiId,placeholder:t(\`telegramApiIdPlaceholder\`),problem:apiIdProblem}),(0,react_jsx_runtime.jsx)(TextField,{label:t(\`telegramAllowedUsers\`),value:tgUsers,onChange:setTgUsers,placeholder:t(\`telegramAllowedUsersPlaceholder\`)})]}):(0,react_jsx_runtime.jsxs)(\`section\`,{className:Dialog_module_css_default.section,"aria-label":t(\`access\`),children:[(0,react_jsx_runtime.jsx)(\`h3\`,{className:Dialog_module_css_default.sectionTitle,children:t(\`access\`)}),(0,react_jsx_runtime.jsx)(ChoiceCards,{label:t(\`access\`),value:access,onChange:setAccess,cards:accessCards(bot,t)})]}),(0,react_jsx_runtime.jsx)(DispatchFields,{t,draft:dispatch,onChange:setDispatch,loadChoices,workspaces,showProblem:attempted})]})}`,
  )
  replaceFunction(
    'SecretDialog',
    `function SecretDialog({t,bot,onClose,replaceSecret}){`
    + `const isTelegram=bot.platform===\`telegram\`;`
    + `const[secret,setSecret]=(0,react.useState)(\`\`);`
    + `const[tgApiHash,setTgApiHash]=(0,react.useState)(\`\`);`
    + `const[saving,setSaving]=(0,react.useState)(false);`
    + `const parsedToken=isTelegram?parseTelegramToken(secret):void 0;`
    + `const tokenProblem=isTelegram&&secret.trim()!==\`\`?(parsedToken===void 0?t(\`telegramInvalidToken\`):parsedToken.botId!==bot.appId?t(\`telegramTokenMismatch\`,{appId:bot.appId}):void 0):void 0;`
    + `const canSave=isTelegram?parsedToken!==void 0&&parsedToken.botId===bot.appId:secret!==\`\`;`
    + `const closeUnlessSaving=(0,react.useCallback)(()=>{if(!saving)onClose()},[onClose,saving]);`
    + `const submit=(0,react.useCallback)(()=>{if(!canSave)return;setSaving(true);const payload=isTelegram?(tgApiHash.trim()!==\`\`?JSON.stringify({apiHash:tgApiHash.trim(),token:parsedToken.token}):parsedToken.token):secret;replaceSecret(bot.id,payload).then(saved=>{setSaving(false);if(saved)onClose()})},[bot.id,canSave,isTelegram,onClose,parsedToken,replaceSecret,secret,tgApiHash]);`
    + `return(0,react_jsx_runtime.jsx)(DialogFrame,{title:t(\`secretTitle\`),description:t(\`secretDescription\`),closeLabel:t(\`close\`),onClose:closeUnlessSaving,footer:(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[(0,react_jsx_runtime.jsx)(SecondaryButton,{disabled:saving,onClick:onClose,children:t(\`cancel\`)}),(0,react_jsx_runtime.jsx)(PrimaryButton,{disabled:!canSave,busy:saving,busyLabel:t(\`waiting\`),onClick:submit,children:t(\`save\`)})]}),children:isTelegram?(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[(0,react_jsx_runtime.jsx)(TextField,{label:t(\`telegramBotToken\`),value:secret,onChange:setSecret,placeholder:t(\`telegramBotTokenPlaceholder\`),problem:tokenProblem,secret:true,autofocus:true}),(0,react_jsx_runtime.jsx)(TextField,{label:t(\`telegramApiHashOptional\`),value:tgApiHash,onChange:setTgApiHash,secret:true})]}):(0,react_jsx_runtime.jsx)(TextField,{label:t(\`secretField\`),value:secret,onChange:setSecret,secret:true,autofocus:true})})}`,
  )
})

// Desktop built-in third-party providers (Fenno, ModelGo, and Qiniu Cloud): curated OpenAI-compatible
// default catalogs that work immediately with an API key, plus live `/v1/models` discovery when fetching models.
const DESKTOP_GATEWAY_PROVIDERS = [
  {
    id: 'fenno',
    displayName: 'Fenno',
    baseUrl: 'https://api.fenno.ai/v1',
    env: ['FENNO_API_KEY'],
    models: [
      { id: 'deepseek-v4-1-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 1_000_000, maxTokens: 393_216, input: ['text', 'image'], reasoning: true, thinking: 'standard', deepseekCompat: true },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', contextWindow: 1_000_000, maxTokens: 393_216, input: ['text'], reasoning: true, thinking: 'standard', deepseekCompat: true },
      { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text'], reasoning: true, thinking: 'standard', deepseekCompat: true },
      { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'gpt-6-astra', name: 'GPT-6 Astra', contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'gpt-6-sol', name: 'GPT-6 Sol', contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'grok-4.7', name: 'Grok 4.7', contextWindow: 500_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'grok-4.7-build-fast', name: 'Grok 4.7 Build Fast', contextWindow: 500_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'grok-4.6', name: 'Grok 4.6', contextWindow: 500_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'grok-4.5', name: 'Grok 4.5', contextWindow: 500_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
    ],
  },
  {
    id: 'modelgo',
    displayName: 'ModelGo',
    baseUrl: 'https://api.modelgo.ai/v1',
    env: ['MODELGO_API_KEY'],
    models: [
      { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 1_000_000, maxTokens: 393_216, input: ['text', 'image'], reasoning: true, thinking: 'standard', deepseekCompat: true },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', contextWindow: 1_000_000, maxTokens: 393_216, input: ['text'], reasoning: true, thinking: 'standard', deepseekCompat: true },
      { id: 'claude-opus-5.5', name: 'Claude Opus 5.5', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'claude-fable-5.2', name: 'Claude Fable 5.2', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'claude-sonnet-4.6', name: 'Claude Sonnet 4.6', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', contextWindow: 1_050_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', contextWindow: 1_048_576, maxTokens: 65_536, input: ['text', 'image'], reasoning: true, thinking: 'gemini4' },
      { id: 'gemini-4-argon', name: 'Gemini 4 Argon', contextWindow: 1_048_576, maxTokens: 65_536, input: ['text', 'image'], reasoning: true, thinking: 'gemini4' },
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', contextWindow: 1_048_576, maxTokens: 65_536, input: ['text', 'image'], reasoning: true, thinking: 'gemini4' },
      { id: 'grok-4.7', name: 'Grok 4.7', contextWindow: 500_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'qwen4-max', name: 'Qwen4-Max', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'glm-5.3', name: 'GLM 5.3', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text'], reasoning: true, thinking: 'standard' },
      { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', contextWindow: 1_048_576, maxTokens: 131_072, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'minimax-m4', name: 'MiniMax-M4', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'kimi-k3.1-pro-highspeed', name: 'Kimi-K3.1-Pro-Highspeed', contextWindow: 1_048_576, maxTokens: 131_072, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
    ],
  },
  {
    id: 'qiniu',
    displayName: 'Qiniu Cloud',
    baseUrl: 'https://api.qnaigc.com/v1',
    env: ['QINIU_API_KEY'],
    models: [
      { id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', contextWindow: 1_000_000, maxTokens: 384_000, input: ['text', 'image'], reasoning: true, thinking: 'standard', deepseekCompat: true },
      { id: 'deepseek/deepseek-v4-pro-0813', name: 'DeepSeek-V4-Pro-0813', contextWindow: 1_000_000, maxTokens: 384_000, input: ['text'], reasoning: true, thinking: 'standard', deepseekCompat: true },
      { id: 'deepseek/deepseek-v4-flash-20260731', name: 'DeepSeek-V4-Flash-20260731', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text'], reasoning: true, thinking: 'standard', deepseekCompat: true },
      { id: 'qiniu/conatus-free', name: 'Conatus Free', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text'], reasoning: true, thinking: 'standard' },
      { id: 'z-ai/glm-5.4', name: 'GLM-5.4', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'z-ai/glm-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text'], reasoning: true, thinking: 'standard' },
      { id: 'z-ai/glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'z-ai/glm-5.2', name: 'GLM-5.2', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text'], reasoning: true, thinking: 'standard' },
      { id: 'moonshotai/kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', contextWindow: 1_048_576, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'moonshotai/kimi-k3', name: 'Kimi-K3', contextWindow: 1_048_576, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'minimax/minimax-m4', name: 'MiniMax-M4', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'minimax/minimax-m3.1-flash', name: 'MiniMax-M3.1-Flash', contextWindow: 1_000_000, maxTokens: 512_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'minimax/minimax-m3', name: 'MiniMax-M3', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'qwen/qwen4-max', name: 'Qwen4-Max', contextWindow: 1_000_000, maxTokens: 393_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'qwen/qwen3.8-flash-next', name: 'Qwen3.8 Flash', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'xiaomi/mimo-v2.6-pro', name: 'Mimo-V2.6-Pro', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'stepfun/step-5', name: 'Step-5', contextWindow: 1_000_000, maxTokens: 65_536, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
      { id: 'bytedance/doubao-seed-2-1-pro', name: 'Doubao-Seed-2.1-pro', contextWindow: 256_000, maxTokens: 128_000, input: ['text', 'image'], reasoning: true, thinking: 'standard' },
    ],
  },
]

const DESKTOP_PI_AI_CATALOG_HELPER = `const DESKTOP_GATEWAY_COMPAT = {
	supportsStore: false,
	supportsDeveloperRole: false
};
const DESKTOP_DEEPSEEK_COMPAT = {
	...DESKTOP_GATEWAY_COMPAT,
	requiresReasoningContentOnAssistantMessages: true
};
const DESKTOP_THINKING_MAPS = {
	standard: {
		minimal: null,
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: null,
		max: null
	},
	gemini4: {
		minimal: null,
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: "xhigh",
		max: null
	}
};
const DESKTOP_CATALOG_SPECS = ${JSON.stringify(DESKTOP_GATEWAY_PROVIDERS, null, '\t')};
const DESKTOP_CATALOG_SPEC_MAP = new Map(DESKTOP_CATALOG_SPECS.map((spec) => [spec.id, spec]));
const DESKTOP_CATALOG_DISPLAY_NAMES = Object.fromEntries(DESKTOP_CATALOG_SPECS.map((spec) => [spec.id, spec.displayName]));
function desktopEnvApiKeyAuth(label, envVars) {
	return {
		name: label,
		login: async (interaction) => {
			interaction.signal.throwIfAborted();
			const key = await interaction.prompt({
				type: "secret",
				message: \`Enter \${label}\`
			});
			interaction.signal.throwIfAborted();
			return {
				type: "api_key",
				key
			};
		},
		resolve: async ({ ctx, credential, signal }) => {
			signal.throwIfAborted();
			if (credential?.key) return {
				auth: { apiKey: credential.key },
				env: credential.env,
				source: "stored credential"
			};
			for (const envVar of envVars) {
				const value = await ctx.env(envVar);
				signal.throwIfAborted();
				if (value) return {
					auth: { apiKey: value },
					source: envVar
				};
			}
			return void 0;
		}
	};
}
function desktopCatalogProvider(spec) {
	const models = spec.models.map((entry) => ({
		type: "chat",
		id: entry.id,
		name: entry.name,
		api: "openai-completions",
		provider: spec.id,
		baseUrl: spec.baseUrl,
		reasoning: entry.reasoning === true,
		...entry.thinking === void 0 ? {} : { thinkingLevelMap: { ...DESKTOP_THINKING_MAPS[entry.thinking] } },
		input: [...entry.input],
		cost: NO_COST,
		contextWindow: entry.contextWindow,
		maxTokens: entry.maxTokens,
		compat: entry.deepseekCompat === true ? { ...DESKTOP_DEEPSEEK_COMPAT } : { ...DESKTOP_GATEWAY_COMPAT }
	}));
	return createProvider({
		id: spec.id,
		name: spec.displayName,
		baseUrl: spec.baseUrl,
		auth: { apiKey: desktopEnvApiKeyAuth(\`\${spec.displayName} API key\`, spec.env) },
		models,
		api: openAICompletionsApi()
	});
}`

function patchDesktopPiAiCatalog(once) {
  once(
    `function catalogProviders() {\n\tproviderIndex ??= new Map(builtinProviders().filter(servesChat).map((provider) => [provider.id, provider]));\n\treturn providerIndex;\n}`,
    `${DESKTOP_PI_AI_CATALOG_HELPER}\nfunction catalogProviders() {\n\tif (providerIndex === void 0) {\n\t\tconst entries = new Map(builtinProviders().filter(servesChat).map((provider) => [provider.id, provider]));\n\t\tfor (const spec of DESKTOP_CATALOG_SPECS) if (!entries.has(spec.id)) entries.set(spec.id, desktopCatalogProvider(spec));\n\t\tproviderIndex = new Map([...entries.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));\n\t}\n\treturn providerIndex;\n}`,
  )
  once(
    `function catalogModels(provider) {\n\tif (!catalogProviders().has(provider)) return /* @__PURE__ */ new Map();\n\tconst models = getBuiltinModels(provider);\n\treturn new Map(models.map((model) => [model.id, model]));\n}`,
    `function catalogModels(provider) {\n\tconst installed = catalogProviders().get(provider);\n\tif (installed === void 0) return /* @__PURE__ */ new Map();\n\tconst builtin = getBuiltinModels(provider);\n\tconst models = builtin.length > 0 ? builtin : installed.getModels();\n\treturn new Map(models.map((model) => [model.id, model]));\n}`,
  )
  once(
    `\tif (Object.keys(configured).length === 0) return {};\n\treturn { compat: {\n\t\t...base?.api === api ? base.compat : void 0,\n\t\t...configured\n\t} };`,
    `\tconst inherited = base?.api === api ? base.compat : base === void 0 && api === "openai-completions" && DESKTOP_CATALOG_SPEC_MAP.has(provider) ? DESKTOP_GATEWAY_COMPAT : void 0;\n\tif (Object.keys(configured).length === 0) return inherited === void 0 ? {} : { compat: { ...inherited } };\n\treturn { compat: {\n\t\t...inherited,\n\t\t...configured\n\t} };`,
  )
  once(
    `\t\tconst displayName = source.displayName ?? provider;`,
    `\t\tconst displayName = source.displayName ?? DESKTOP_CATALOG_DISPLAY_NAMES[provider] ?? provider;`,
  )
}

patchPackage('dsh-llm-pi-ai', ({ once, editFile }) => {
  patchDesktopPiAiCatalog(once)
  const providerDataEntries = DESKTOP_GATEWAY_PROVIDERS.map(
    spec => `\t${JSON.stringify(spec.id)}: {\n\t\tenv: ${JSON.stringify(spec.env)},\n\t\tdefaultBaseURL: ${JSON.stringify(spec.baseUrl)}\n\t},`,
  ).join('\n')
  once('const PROVIDER_DATA = {', `const PROVIDER_DATA = {\n${providerDataEntries}`)
  once(
    '\tfor (const provider of catalogProviderIds()) declare(provider, provider);',
    '\tfor (const provider of catalogProviderIds()) declare(provider, DESKTOP_CATALOG_DISPLAY_NAMES[provider] ?? provider);',
  )
  once(
    `async function discoverModels(request, storedProfile) {\n\tif (request.provider !== void 0) {\n\t\tconst installed = catalogModels(request.provider);\n\t\tif (installed.size > 0) return [...installed.values()].map((model) => ({\n\t\t\tid: model.id,\n\t\t\tname: model.name,\n\t\t\tcontextWindow: model.contextWindow,\n\t\t\tmaxTokens: model.maxTokens,\n\t\t\tinputModalities: [...model.input]\n\t\t}));\n\t}`,
    `async function discoverModels(request, storedProfile) {\n\tconst installed = request.provider !== void 0 ? catalogModels(request.provider) : /* @__PURE__ */ new Map();\n\tconst staticCatalog = () => [...installed.values()].map((model) => ({\n\t\tid: model.id,\n\t\tname: model.name,\n\t\tcontextWindow: model.contextWindow,\n\t\tmaxTokens: model.maxTokens,\n\t\tinputModalities: [...model.input]\n\t}));\n\tconst liveCatalog = request.provider !== void 0 && DESKTOP_CATALOG_SPEC_MAP.has(request.provider);\n\tif (installed.size > 0 && (!liveCatalog || request.baseURL === void 0 || request.baseURL.length === 0)) return staticCatalog();`,
  )
  once(
    '\tconst supplied = request.apiKey ?? await stored?.resolveApiKey();',
    '\tconst supplied = request.apiKey ?? await stored?.resolveApiKey();\n\tif (supplied === void 0 && liveCatalog && installed.size > 0) return staticCatalog();',
  )
  once(
    '\treturn api === "google-generative-ai" ? readGeminiListing(body) : readListing(body);',
    `\tconst discovered = api === "google-generative-ai" ? readGeminiListing(body) : readListing(body);\n\tif (!liveCatalog || installed.size === 0) return discovered;\n\treturn discovered.map((model) => {\n\t\tconst fallback = installed.get(model.id);\n\t\tif (fallback === void 0) return model;\n\t\treturn {\n\t\t\t...model,\n\t\t\tname: model.name !== void 0 && model.name !== model.id ? model.name : fallback.name,\n\t\t\tcontextWindow: model.contextWindow ?? fallback.contextWindow,\n\t\t\tmaxTokens: model.maxTokens ?? fallback.maxTokens,\n\t\t\tinputModalities: model.inputModalities ?? [...fallback.input]\n\t\t};\n\t});`,
  )
  once(
    `\tconst storedDiscoveryProfile = (provider) => {\n\t\tif (provider === void 0) return void 0;\n\t\tconst profile = profiles().get(provider);\n\t\tif (profile === void 0) return void 0;\n\t\treturn {\n\t\t\theaders: profile.headers,\n\t\t\tresolveApiKey: () => resolveApiKey(provider, profile)\n\t\t};\n\t};`,
    `\tconst resolveNativeDiscoveryApiKey = async (provider) => {\n\t\tconst envVars = PROVIDER_DATA[provider]?.env ?? [];\n\t\tconst credentials = ctx.get("credentials");\n\t\tfor (const ref of envVars) {\n\t\t\tconst hit = credentials !== void 0 ? (await credentials.resolve(ref))?.value : launchEnvironmentOf(ctx).get(ref)?.value;\n\t\t\tif (hit !== void 0 && hit.length > 0) return hit;\n\t\t}\n\t\treturn void 0;\n\t};\n\tconst storedDiscoveryProfile = (provider) => {\n\t\tif (provider === void 0) return void 0;\n\t\tconst profile = profiles().get(provider);\n\t\tconst live = DESKTOP_CATALOG_SPEC_MAP.has(provider);\n\t\tif (profile === void 0) return live ? {\n\t\t\theaders: void 0,\n\t\t\tresolveApiKey: () => resolveNativeDiscoveryApiKey(provider)\n\t\t} : void 0;\n\t\treturn {\n\t\t\theaders: profile.headers,\n\t\t\tresolveApiKey: async () => {\n\t\t\t\tconst explicit = await resolveApiKey(provider, profile);\n\t\t\t\treturn explicit !== void 0 ? explicit : live ? resolveNativeDiscoveryApiKey(provider) : void 0;\n\t\t\t}\n\t\t};\n\t};`,
  )
  editFile('lib/provider-row.js', ({ once: rowOnce }) => {
    patchDesktopPiAiCatalog(rowOnce)
  })
}, () => 'lib/index.js')

// Pass catalog defaultBaseURL when clicking Fetch available models (enabling live `/v1/models`
// interrogation for Desktop gateway providers while keeping on-mount lookups offline), and localize
// Qiniu Cloud's display name in Chinese.
patchPackage('dsh-client-ui-settings-models', ({ once }) => {
  once(
    'const probeBaseURL=stringAt(draft,`baseURL`)??stringAt(fallback,`baseURL`);',
    'const probeBaseURL=stringAt(draft,`baseURL`)??stringAt(fallback,`baseURL`)??props.defaultBaseURL;',
  )
  once(
    'const state={...snapshot,rows:snapshot.rows.map(row=>row.entry.provider===`deepseek-account`?{...row,entry:{...row.entry,displayName:t(`deepSeekAccount`)}}:row)};',
    'const state={...snapshot,rows:snapshot.rows.map(row=>row.entry.provider===`deepseek-account`?{...row,entry:{...row.entry,displayName:t(`deepSeekAccount`)}}:row.entry.provider===`qiniu`&&row.entry.displayName===`Qiniu Cloud`?{...row,entry:{...row.entry,displayName:t(`qiniuProvider`)}}:row)};',
  )
  for (const [anchor, label] of [
    ['const en={nav:`Models`,deepSeekAccount:`DeepSeek Account`,', 'Qiniu Cloud'],
    ['const zh={nav:`模型`,deepSeekAccount:`DeepSeek 账号`,', '七牛云'],
    ['const ja={"nav":`モデル`,"deepSeekAccount":`DeepSeekアカウント`,', 'Qiniu Cloud'],
    ['const es={nav:`Modelos`,deepSeekAccount:`Cuenta DeepSeek`,', 'Qiniu Cloud'],
    ['const fr={nav:`Modèles`,deepSeekAccount:`Compte DeepSeek`,', 'Qiniu Cloud'],
    ['const de={nav:`Modelle`,deepSeekAccount:`DeepSeek-Konto`,', 'Qiniu Cloud'],
    ['const ru={nav:`Модели`,deepSeekAccount:`Аккаунт DeepSeek`,', 'Qiniu Cloud'],
    ['const pt={nav:`Modelos`,deepSeekAccount:`DeepSeek Conta`,', 'Qiniu Cloud'],
  ]) {
    once(anchor, `${anchor}qiniuProvider:\`${label}\`,`)
  }
})

// Match Settings → Models' localized display name for Qiniu Cloud in the composer model picker.
patchPackage('dsh-client-ui-model-selection', ({ once }) => {
  for (const [anchor, label] of [
    ['const zh={"provider.account":`DeepSeek 账号`,', '七牛云'],
    ['const en={"provider.account":`DeepSeek Account`,', 'Qiniu Cloud'],
    ['const ja={"provider.account":`DeepSeek アカウント`,', 'Qiniu Cloud'],
    ['const es={"provider.account":`Cuenta DeepSeek`,', 'Qiniu Cloud'],
    ['const fr={"provider.account":`Compte DeepSeek`,', 'Qiniu Cloud'],
    ['const de={"provider.account":`DeepSeek-Konto`,', 'Qiniu Cloud'],
    ['const ru={"provider.account":`Аккаунт DeepSeek`,', 'Qiniu Cloud'],
    ['const pt={"provider.account":`DeepSeek Conta`,', 'Qiniu Cloud'],
  ]) {
    once(anchor, `${anchor}"provider.qiniu":\`${label}\`,`)
  }
  once(
    'function pickerGroups(groups,accountName){return groups.toSorted((a,b)=>priority(a.id)-priority(b.id)).map(group=>group.id===`deepseek-account`?{...group,name:accountName}:group)}',
    'function pickerGroups(groups,accountName,qiniuName){return groups.toSorted((a,b)=>priority(a.id)-priority(b.id)).map(group=>group.id===`deepseek-account`?{...group,name:accountName}:group.id===`qiniu`&&group.name===`Qiniu Cloud`&&qiniuName!==void 0?{...group,name:qiniuName}:group)}',
  )
  once(
    'pickerGroups(groups,this.ctx.locale.bind(`model`)(`provider.account`))',
    'pickerGroups(groups,this.ctx.locale.bind(`model`)(`provider.account`),this.ctx.locale.bind(`model`)(`provider.qiniu`))',
  )
  once(
    'const accountProviderName=t(`provider.account`);const groups=(0,react.useMemo)(()=>pickerGroups(state.groups,accountProviderName).map(group=>({...group,provider:{id:group.id,name:group.name}})),[state.groups,accountProviderName]);',
    'const accountProviderName=t(`provider.account`);const qiniuProviderName=t(`provider.qiniu`);const groups=(0,react.useMemo)(()=>pickerGroups(state.groups,accountProviderName,qiniuProviderName).map(group=>({...group,provider:{id:group.id,name:group.name}})),[state.groups,accountProviderName,qiniuProviderName]);',
  )
  once(
    'pickerGroups(directory.groups,t(`provider.account`))',
    'pickerGroups(directory.groups,t(`provider.account`),t(`provider.qiniu`))',
  )
  once(
    'name:failure.id===`deepseek-account`?t(`provider.account`):failure.name,message:failure.message',
    'name:failure.id===`deepseek-account`?t(`provider.account`):failure.id===`qiniu`&&failure.name===`Qiniu Cloud`?t(`provider.qiniu`):failure.name,message:failure.message',
  )
  once(
    'label:failure.id===`deepseek-account`?t(`provider.account`):failure.name,detail:t(`option.loadError`,{message:failure.message})',
    'label:failure.id===`deepseek-account`?t(`provider.account`):failure.id===`qiniu`&&failure.name===`Qiniu Cloud`?t(`provider.qiniu`):failure.name,detail:t(`option.loadError`,{message:failure.message})',
  )
})

/**
 * Exercise dsh-app-boot directory-URL resolution when ancestor directories hold corrupt package.json files.
 *
 * Regression for a startup failure where Cordis Loader imports plugins from a profile directory URL
 * (`file:///.../profiles/desktop/`): `dirname(parent)` stripped the trailing separator and skipped
 * `profiles/desktop/package.json`, hitting an invalid `package.json` in `.dsh` or `%USERPROFILE%`
 * (`selfReferenceName` returned `null`) and routing non-`@deepseek-ai/*` installation packages back to
 * native resolution (`ERR_MODULE_NOT_FOUND`).
 *
 * Carry the `importerDirectory` hunks in `patches/dsh-app-boot@<version>.patch` to future runtimes until
 * upstream fixes `selfReferenceName`, `packageImportsTarget`, and `routeLinked`.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const BOOT_PACKAGE = '@deepseek-ai/dsh-app-boot'
const WORKER_BOOTSTRAP_SPECIFIER = '@deepseek-ai/dsh-app-boot/worker/profile-resolution-bootstrap'

function resolveWorkspacePackage(workspace, pkg) {
  try {
    return createRequire(resolve(workspace, 'package.json')).resolve(pkg)
  } catch (error) {
    // check:layout also runs in CI jobs that do not install runtime dependencies.
    if (error?.code === 'MODULE_NOT_FOUND' && String(error.message).includes(`'${pkg}'`)) return undefined
    throw error
  }
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

for (const workspace of ['dsh-plugin-desktop', 'dsh-plugin-desktop-beta', 'dsh-desktop-next']) {
  const bootEntry = resolveWorkspacePackage(workspace, BOOT_PACKAGE)
  const workerBootstrapEntry = resolveWorkspacePackage(workspace, WORKER_BOOTSTRAP_SPECIFIER)
  const skipReason = (bootEntry === undefined || workerBootstrapEntry === undefined)
    && 'runtime dependencies are not installed; run corepack yarn install'

  test(`${workspace}: directory-URL importers resolve installation bundles and #imports despite corrupt ancestor manifests`, {
    skip: skipReason,
  }, () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-dir-importer-')))
    try {
      const userRoot = join(root, 'user')
      const home = join(userRoot, '.dsh')
      const profileDir = join(home, 'profiles', 'desktop')
      const appRoot = join(root, 'app')
      const installDir = join(appRoot, 'install')
      const installAnchor = join(installDir, 'package.json')
      const marketDir = join(installDir, 'node_modules', 'bundled-market')

      // Corrupt manifests in ancestor directories above `profiles/desktop/`.
      mkdirSync(userRoot, { recursive: true })
      writeFileSync(join(userRoot, 'package.json'), '\uFEFF{ invalid json')
      mkdirSync(home, { recursive: true })
      writeFileSync(join(home, 'package.json'), '')

      // Installation root package + subpath export + non-@deepseek-ai dependency.
      writeJson(installAnchor, {
        name: workspace,
        version: '0.0.0',
        type: 'module',
        exports: {
          '.': './index.js',
          './webserver': './webserver.js',
        },
        dependencies: {
          'bundled-market': '1.0.0',
        },
      })
      writeFileSync(join(installDir, 'index.js'), 'export const name = "host-self"\nexport function apply(ctx) { ctx.provide("hostSelf", true) }\n')
      writeFileSync(join(installDir, 'webserver.js'), 'export const name = "host-webserver"\nexport function apply(ctx) { ctx.provide("hostWebServer", true) }\n')

      writeJson(join(marketDir, 'package.json'), {
        name: 'bundled-market',
        version: '1.0.0',
        type: 'module',
        main: './index.js',
      })
      writeFileSync(join(marketDir, 'index.js'), 'export const name = "bundled-market"\nexport function apply(ctx) { ctx.provide("bundledMarket", true) }\n')

      // Valid profile directory with #imports pointing at the bundled market package.
      writeJson(join(profileDir, 'package.json'), {
        name: 'dsh-profile-desktop',
        private: true,
        imports: {
          '#market': 'bundled-market',
        },
        dsh: { profile: { bundles: [] } },
      })
      writeFileSync(join(profileDir, 'cordis.yml'), '[]\n')
      writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n')

      const runner = join(appRoot, 'run-dir-importer.mjs')
      writeFileSync(runner, `
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { boot, createRuntimeResolution, loadProfileDirectory, PluginPackages } from ${JSON.stringify(pathToFileURL(bootEntry).href)}

const home = ${JSON.stringify(home)}
const profileDir = ${JSON.stringify(profileDir)}
const installAnchor = ${JSON.stringify(installAnchor)}
const installDir = ${JSON.stringify(installDir)}
const marketDir = ${JSON.stringify(marketDir)}
const workspace = ${JSON.stringify(workspace)}
const workerBootstrapUrl = ${JSON.stringify(pathToFileURL(workerBootstrapEntry).href)}

const profile = loadProfileDirectory('dsh', profileDir, installAnchor)
const resolution = await createRuntimeResolution({ installAnchor, profile, home })

const patches = [{
  insert: [
    { id: 'self', name: workspace },
    { id: 'webserver', name: workspace + '/webserver' },
    { id: 'market', name: 'bundled-market' },
  ],
}]

const ctx = await boot('dsh', join(profileDir, 'cordis.yml'), patches, async (hostCtx) => {
  await hostCtx.plugin(PluginPackages, { resolution })
})

assert.equal(ctx.get('hostSelf'), true)
assert.equal(ctx.get('hostWebServer'), true)
assert.equal(ctx.get('bundledMarket'), true)

const dirParent = profileDir + sep
const dirUrl = pathToFileURL(dirParent).href
assert.equal(import.meta.resolve(workspace, dirUrl), pathToFileURL(join(installDir, 'index.js')).href)
assert.equal(import.meta.resolve(workspace + '/webserver', dirUrl), pathToFileURL(join(installDir, 'webserver.js')).href)
assert.equal(import.meta.resolve('bundled-market', dirUrl), pathToFileURL(join(marketDir, 'index.js')).href)
assert.equal(import.meta.resolve('#market', dirUrl), pathToFileURL(join(marketDir, 'index.js')).href)

const dirRequire = createRequire(dirParent)
assert.equal(dirRequire.resolve(workspace), join(installDir, 'index.js'))
assert.equal(dirRequire.resolve(workspace + '/webserver'), join(installDir, 'webserver.js'))
assert.equal(dirRequire.resolve('bundled-market'), join(marketDir, 'index.js'))
assert.equal(dirRequire.resolve('#market'), join(marketDir, 'index.js'))

const workerResult = await new Promise((resolveWorker, rejectWorker) => {
  const worker = new Worker(\`
    import { createRequire } from 'node:module'
    import { parentPort, workerData } from 'node:worker_threads'
    const { dirParent, dirUrl, workspace } = workerData
    const req = createRequire(dirParent)
    parentPort.postMessage({
      esmSelf: import.meta.resolve(workspace, dirUrl),
      esmWebserver: import.meta.resolve(workspace + '/webserver', dirUrl),
      esmMarket: import.meta.resolve('bundled-market', dirUrl),
      esmImport: import.meta.resolve('#market', dirUrl),
      cjsSelf: req.resolve(workspace),
      cjsWebserver: req.resolve(workspace + '/webserver'),
      cjsMarket: req.resolve('bundled-market'),
      cjsImport: req.resolve('#market'),
    })
  \`, {
    eval: true,
    execArgv: ['--experimental-import-meta-resolve', '--import', workerBootstrapUrl],
    workerData: { dirParent, dirUrl, workspace },
  })
  worker.once('message', resolveWorker)
  worker.once('error', rejectWorker)
  worker.once('exit', (code) => {
    if (code !== 0) rejectWorker(new Error('worker exited with ' + String(code)))
  })
})

assert.equal(workerResult.esmSelf, pathToFileURL(join(installDir, 'index.js')).href)
assert.equal(workerResult.esmWebserver, pathToFileURL(join(installDir, 'webserver.js')).href)
assert.equal(workerResult.esmMarket, pathToFileURL(join(marketDir, 'index.js')).href)
assert.equal(workerResult.esmImport, pathToFileURL(join(marketDir, 'index.js')).href)
assert.equal(workerResult.cjsSelf, join(installDir, 'index.js'))
assert.equal(workerResult.cjsWebserver, join(installDir, 'webserver.js'))
assert.equal(workerResult.cjsMarket, join(marketDir, 'index.js'))
assert.equal(workerResult.cjsImport, join(marketDir, 'index.js'))

await ctx.fiber.dispose()
`)

      const run = spawnSync(process.execPath, ['--expose-internals', '--experimental-import-meta-resolve', runner], {
        encoding: 'utf8',
      })
      assert.equal(run.status, 0, `child exited with ${String(run.status)}:\n${run.stdout}\n${run.stderr}`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

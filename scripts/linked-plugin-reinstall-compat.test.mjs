/** Exercise dsh-app-boot hot-reload relocation and dsh-plugin-manager link cleanup across Beta and Next. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const BOOT_PACKAGE = '@deepseek-ai/dsh-app-boot'
const MANAGER_PACKAGE = '@deepseek-ai/dsh-plugin-manager'
const CORDIS_PACKAGE = '@deepseek-ai/cordis'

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

for (const workspace of ['dsh-plugin-desktop-beta', 'dsh-desktop-next']) {
  const bootEntry = resolveWorkspacePackage(workspace, BOOT_PACKAGE)
  const managerEntry = resolveWorkspacePackage(workspace, MANAGER_PACKAGE)
  const cordisEntry = resolveWorkspacePackage(workspace, CORDIS_PACKAGE)
  const skipReason = (bootEntry === undefined || managerEntry === undefined || cordisEntry === undefined)
    && 'runtime dependencies are not installed; run corepack yarn install'

  test(`${workspace}: dsh-app-boot relocates cached symlink realpath across link -> physical -> link replacements`, {
    skip: skipReason,
  }, () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-linked-reinstall-')))
    try {
      const home = join(root, 'home')
      const profileDir = join(home, 'profiles', 'desktop')
      const installAnchor = join(root, 'install', 'package.json')
      const localRepo1 = join(root, 'local-repo-1')
      const localRepo2 = join(root, 'local-repo-2')
      const pkgName = '@test/linked-bridge'

      writeJson(installAnchor, { name: workspace, version: '0.0.0', dependencies: {} })
      writeJson(join(profileDir, 'package.json'), {
        name: 'dsh-profile-desktop',
        private: true,
        dependencies: { [pkgName]: `link:${localRepo1}` },
        dsh: { profile: { bundles: [pkgName] } },
      })
      writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n')

      // Shared runtime dependency in the profile's node_modules (intentionally absent from localRepo1/2).
      const depDir = join(profileDir, 'node_modules', '@test', 'dep')
      writeJson(join(depDir, 'package.json'), {
        name: '@test/dep',
        version: '1.0.0',
        type: 'module',
        main: './index.js',
      })
      writeFileSync(join(depDir, 'index.js'), "export const dep = 'ok'\n")

      for (const [repoDir, label] of [[localRepo1, 'local-1'], [localRepo2, 'local-2']]) {
        writeJson(join(repoDir, 'package.json'), {
          name: pkgName,
          version: '1.0.0',
          type: 'module',
          main: './index.js',
          dsh: { bundle: { patch: './cordis.patch.yml' } },
        })
        writeFileSync(join(repoDir, 'cordis.patch.yml'), '[]\n')
        writeFileSync(join(repoDir, 'chunk.js'), `export const value = '${label}'\n`)
        writeFileSync(join(repoDir, 'index.js'), "export { value } from './chunk.js'\n")
      }

      const scopeDir = join(profileDir, 'node_modules', '@test')
      mkdirSync(scopeDir, { recursive: true })
      const linkPath = join(scopeDir, 'linked-bridge')
      symlinkSync(localRepo1, linkPath, 'junction')

      for (const suffix of ['1', '2', '3']) {
        writeFileSync(
          join(profileDir, `loader-${suffix}.mjs`),
          `export async function load() { return (await import('${pkgName}')).value }\n`,
        )
      }

      const runner = join(root, 'run-boot-reinstall.mjs')
      writeFileSync(runner, `
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from ${JSON.stringify(pathToFileURL(cordisEntry).href)}
import { createRuntimeResolution, loadProfileDirectory, PluginPackages } from ${JSON.stringify(pathToFileURL(bootEntry).href)}

const home = ${JSON.stringify(home)}
const profileDir = ${JSON.stringify(profileDir)}
const installAnchor = ${JSON.stringify(installAnchor)}
const linkPath = ${JSON.stringify(linkPath)}
const localRepo2 = ${JSON.stringify(localRepo2)}
const pkgName = ${JSON.stringify(pkgName)}

const profile1 = loadProfileDirectory('dsh', profileDir, installAnchor)
const res1 = await createRuntimeResolution({ installAnchor, profile: profile1, home })
const ctx = new Context()
await ctx.plugin(PluginPackages, { resolution: res1 })

const v1 = await (await import(pathToFileURL(join(profileDir, 'loader-1.mjs')).href)).load()
assert.equal(v1, 'local-1')

// Replace the symlink with a physical directory (simulating uninstall + GitHub/npm reinstall in the same process).
rmSync(linkPath, { recursive: true, force: true })
mkdirSync(linkPath, { recursive: true })
writeFileSync(join(linkPath, 'package.json'), JSON.stringify({
  name: pkgName,
  version: '1.0.1',
  type: 'module',
  main: './index.js',
  dependencies: { '@test/dep': '1.0.0' },
  dsh: { bundle: { patch: './cordis.patch.yml' } },
}, null, 2))
writeFileSync(join(linkPath, 'cordis.patch.yml'), '[]\\n')
writeFileSync(join(linkPath, 'chunk.js'), "import { dep } from '@test/dep'\\nexport const value = 'github:' + dep\\n")
writeFileSync(join(linkPath, 'index.js'), "export { value } from './chunk.js'\\n")
writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
  name: 'dsh-profile-desktop',
  private: true,
  dependencies: { [pkgName]: '1.0.1' },
  dsh: { profile: { bundles: [pkgName] } },
}, null, 2))

const profile2 = loadProfileDirectory('dsh', profileDir, installAnchor)
const res2 = await createRuntimeResolution({ installAnchor, profile: profile2, home })
ctx.pluginPackages.replace(res2)

const v2 = await (await import(pathToFileURL(join(profileDir, 'loader-2.mjs')).href)).load()
assert.equal(v2, 'github:ok')

// Switch back from physical directory to another local symlink in the same process.
rmSync(linkPath, { recursive: true, force: true })
symlinkSync(localRepo2, linkPath, 'junction')
writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
  name: 'dsh-profile-desktop',
  private: true,
  dependencies: { [pkgName]: 'link:' + localRepo2 },
  dsh: { profile: { bundles: [pkgName] } },
}, null, 2))

const profile3 = loadProfileDirectory('dsh', profileDir, installAnchor)
const res3 = await createRuntimeResolution({ installAnchor, profile: profile3, home })
ctx.pluginPackages.replace(res3)

const v3 = await (await import(pathToFileURL(join(profileDir, 'loader-3.mjs')).href)).load()
assert.equal(v3, 'local-2')

await ctx.fiber.dispose()
`)

      const run = spawnSync(process.execPath, ['--expose-internals', runner], {
        encoding: 'utf8',
      })
      assert.equal(run.status, 0, `child exited with ${String(run.status)}:\n${run.stdout}\n${run.stderr}`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test(`${workspace}: dsh-plugin-manager prunes hoisted link symlinks after removeBundle`, {
    skip: skipReason,
  }, async () => {
    const managerSource = readFileSync(managerEntry, 'utf8')
    assert.match(managerSource, /this\.pruneRemovedPackageLink\(name\);\s*this\.installedFrom\.delete\(name\);/u)

    const { PluginManager } = await import(pathToFileURL(managerEntry).href)
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pm-prune-link-')))
    try {
      const profileDir = join(root, 'profile')
      const localTarget = join(root, 'local-target')
      mkdirSync(join(localTarget, 'lib'), { recursive: true })
      writeFileSync(join(localTarget, 'lib', 'cli.js'), 'export {}\n')

      const scopeDir = join(profileDir, 'node_modules', '@test')
      const binDir = join(profileDir, 'node_modules', '.bin')
      mkdirSync(scopeDir, { recursive: true })
      mkdirSync(binDir, { recursive: true })
      const pkgLink = join(scopeDir, 'linked-bridge')
      const binLink = join(binDir, 'linked-bridge')
      const otherBinLink = join(binDir, 'unrelated')
      symlinkSync(localTarget, pkgLink, 'junction')
      symlinkSync('../@test/linked-bridge/lib/cli.js', binLink)
      symlinkSync('../other/cli.js', otherBinLink)

      // 1. If package.json still declares the dependency, pruneRemovedPackageLink is a no-op.
      writeJson(join(profileDir, 'package.json'), {
        name: 'dsh-profile-test',
        private: true,
        dependencies: { '@test/linked-bridge': `link:${localTarget}` },
      })
      PluginManager.prototype.pruneRemovedPackageLink.call({ profile: { dir: profileDir } }, '@test/linked-bridge')
      assert.equal(lstatSync(pkgLink).isSymbolicLink(), true)
      assert.equal(lstatSync(binLink).isSymbolicLink(), true)

      // 2. Once pnpm remove drops it from package.json, orphaned symlinks and empty scope dir are pruned.
      writeJson(join(profileDir, 'package.json'), {
        name: 'dsh-profile-test',
        private: true,
        dependencies: {},
      })
      PluginManager.prototype.pruneRemovedPackageLink.call({ profile: { dir: profileDir } }, '@test/linked-bridge')
      assert.equal(lstatSync(pkgLink, { throwIfNoEntry: false }), undefined)
      assert.equal(lstatSync(scopeDir, { throwIfNoEntry: false }), undefined)
      assert.equal(lstatSync(binLink, { throwIfNoEntry: false }), undefined)
      assert.equal(lstatSync(otherBinLink).isSymbolicLink(), true)
      assert.equal(existsSync(join(localTarget, 'lib', 'cli.js')), true)

      // 3. A real directory (not a symlink) is never deleted.
      const realPkgDir = join(profileDir, 'node_modules', 'real-pkg')
      mkdirSync(realPkgDir, { recursive: true })
      writeFileSync(join(realPkgDir, 'package.json'), '{"name":"real-pkg","version":"1.0.0"}\n')
      PluginManager.prototype.pruneRemovedPackageLink.call({ profile: { dir: profileDir } }, 'real-pkg')
      assert.equal(existsSync(join(realPkgDir, 'package.json')), true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

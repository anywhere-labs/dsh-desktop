/** Verify bundled `@agents-anywhere/dsh-agent-bridge` keeps Orches disabled by default in Beta and Next. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'

const PACKAGE = '@agents-anywhere/dsh-agent-bridge'
const notInstalled = 'runtime dependencies are not installed; run corepack yarn install'

function installedManifest(workspace) {
  try {
    return createRequire(resolve(workspace, 'package.json')).resolve(`${PACKAGE}/package.json`)
  } catch (error) {
    // check:layout also runs in CI jobs that do not install runtime dependencies.
    if (error?.code === 'MODULE_NOT_FOUND' && String(error.message).includes(`'${PACKAGE}/package.json'`)) return undefined
    throw error
  }
}

for (const workspace of ['dsh-plugin-desktop-beta', 'dsh-desktop-next']) {
  const manifestPath = installedManifest(workspace)
  test(`${workspace}: bundled ${PACKAGE} defaults Orches to disabled`, {
    skip: manifestPath === undefined && notInstalled,
  }, () => {
    const pkgDir = dirname(manifestPath)
    const indexSource = readFileSync(join(pkgDir, 'lib', 'index.js'), 'utf8')
    const chunkMatch = /from\s+["'](\.\/log-[^"']+\.js)["']/u.exec(indexSource)
    assert.ok(chunkMatch, `Expected ${PACKAGE}/lib/index.js to import its shared log/settings chunk`)
    const sharedSource = readFileSync(join(pkgDir, 'lib', chunkMatch[1]), 'utf8')
    assert.match(sharedSource, /\bconst\s+DEFAULT_ORCHES_SETTINGS\s*=\s*\{\s*enabled:\s*false\s*\}/u)
    assert.doesNotMatch(sharedSource, /\bconst\s+DEFAULT_ORCHES_SETTINGS\s*=\s*\{\s*enabled:\s*true\s*\}/u)

    const panelSource = readFileSync(join(pkgDir, 'lib', 'panel.js'), 'utf8')
    assert.match(panelSource, /\bconst\s+orchesEnabled\s*=\s*orches\?\.enabled\s*\?\?\s*false\b/u)
    assert.doesNotMatch(panelSource, /\bconst\s+orchesEnabled\s*=\s*orches\?\.enabled\s*\?\?\s*true\b/u)
  })
}

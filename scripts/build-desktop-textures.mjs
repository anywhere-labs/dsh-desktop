// Build the pinned Desktop receiver, Host hop and Main ingress using upstream's target toolchain and build records.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifySharedTextureAddons } from '../deepseek-harness/apps/desktop/scripts/verify-shared-texture.mjs'

export async function buildDesktopTextures(desktopRoot, archs) {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return
  const upstream = resolve(import.meta.dirname, '../deepseek-harness')
  const work = join(desktopRoot, '.desktop-build')
  mkdirSync(work, { recursive: true })
  // The upstream builder resolves its sources and output relative to itself. Isolate each invocation so parallel
  // variant builds have their own output, and resolve node-api-headers from the desktop workspace's devDependencies.
  const scratch = mkdtempSync(join(work, 'textures-'))
  try {
    for (const entry of ['apps/desktop/native/shared-texture', 'apps/desktop/scripts/native-package-builds.mjs',
      'packages/experimental/frame-forwarding/native']) {
      const target = join(scratch, entry)
      mkdirSync(dirname(target), { recursive: true })
      cpSync(join(upstream, entry), target, { recursive: true })
    }
    const app = join(scratch, 'apps/desktop')
    for (const arch of archs) {
      execFileSync(process.execPath, [join(app, 'native/shared-texture/scripts/build.ts'), '--arch', arch], { stdio: 'inherit' })
      await verifySharedTextureAddons(app, { platform: process.platform, arch })
      const relative = join('lib/native', `${process.platform}-${arch}`)
      cpSync(join(app, relative), join(desktopRoot, relative), { recursive: true })
      cpSync(join(app, 'native/shared-texture/win-delay-load.LICENSE'), join(desktopRoot, relative, 'win-delay-load.LICENSE'))
    }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildDesktopTextures(process.cwd(), process.argv.slice(2).length ? process.argv.slice(2) : [process.arch])
}

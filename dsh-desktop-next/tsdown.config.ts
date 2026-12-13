import { existsSync, readdirSync } from 'node:fs'
import { textureModules } from './scripts/upstream-family/texture-modules.ts'
import { defineConfig } from 'tsdown'

// Workers of the modules that only a variant following a newer DSH release carries; each runs from its own file in lib/.
const upstreamFamilyWorkers = existsSync('src/upstream-family')
  ? Object.fromEntries(readdirSync('src/upstream-family').filter(name => name.endsWith('-worker.ts'))
    .map(name => [name.slice(0, -'.ts'.length), `src/upstream-family/${name}`]))
  : {}

export default defineConfig([
  {
    entry: { 'diagnostics-export': 'src/diagnostics-export.ts', keybindings: 'src/keybindings.ts', recovery: 'src/recovery.ts', 'browser-guests': 'src/browser-guests.ts', permissions: 'src/permissions.ts', 'desktop-cli': 'src/desktop-cli.ts', 'plugin-cli': 'src/plugin-cli.ts', 'desktop-runtime': 'src/desktop-runtime.ts', main: 'src/main.ts', host: 'src/host/index.ts', 'host-resolution': 'src/host/resolution.ts', profiles: 'src/profiles.ts', extensions: 'src/extensions.ts', 'im-telegram': 'src/host/im-telegram.ts', webserver: 'src/webserver.ts', 'startup-entries': 'src/host/startup-entries.ts', 'host-process': 'src/host-process.ts', 'web-document': 'src/web-document.ts', 'frame-navigation': 'src/frame-navigation.ts', ...upstreamFamilyWorkers },
    alias: textureModules, outDir: 'lib', format: 'esm', platform: 'node', target: 'es2024',
    // The Vite builds write lib/ while tsdown runs; the build script empties it beforehand with scripts/clean.mjs.
    fixedExtension: false, dts: false, clean: false,
    deps: { neverBundle: ['electron', 'zod', '@deepseek-ai/dsh-shared-texture', '@deepseek-ai/dsh-util-values'] },
  },
  ...['preload-app', 'preload-shell', 'preload-platform-account'].map(name => ({
    entry: { [name]: `src/${name}.ts` },
    alias: textureModules, outDir: 'lib', format: 'cjs' as const, platform: 'node' as const, target: 'es2024',
    fixedExtension: false, dts: false, clean: false,
    deps: { neverBundle: ['electron'] },
  })),
])

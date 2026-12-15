import { defineConfig } from 'vitest/config'
import { createRequire } from 'node:module'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Shared Desktop components must resolve the same peer module as Next's tests.
// dsh 0.3 ships client components only as ModuleLoader bundles; tests compile
// the shipped TypeScript sources instead, falling back to the package entry
// for releases that bundle real modules there.
const clientUiAliases = readdirSync(join(import.meta.dirname, 'node_modules', '@deepseek-ai'), { withFileTypes: true })
  .filter(entry => entry.isDirectory() && entry.name.startsWith('dsh-client-ui-'))
  .map(entry => {
    const srcEntry = join(import.meta.dirname, 'node_modules', '@deepseek-ai', entry.name, 'src/client/index.ts')
    return {
      find: new RegExp(`^@deepseek-ai/${entry.name}(/client)?$`),
      replacement: existsSync(srcEntry) ? srcEntry : createRequire(import.meta.url).resolve(`@deepseek-ai/${entry.name}`),
    }
  })
export default defineConfig({
  resolve: {
    alias: [
      { find: /^react$/, replacement: createRequire(import.meta.url).resolve('react') },
      ...clientUiAliases,
    ],
  },
  test: {
    include: ['tests/**/*.spec.ts'],
    // Retry only a failed loopback connect, so a loaded host cannot fail a spec
    // whose request never reached the server it just started.
    setupFiles: ['./tests/fetch-retry.ts'],
    globalSetup: process.platform === 'win32' ? ['../scripts/prepare-test-electron.mjs'] : [],
    // Keep patched packages in Vitest's module graph so mocks reach their
    // fs/promises and undici imports instead of using the live filesystem/network.
    server: {
      deps: {
        inline: ['@deepseek-ai/dsh-experimental-computer-use-cua-driver-native', '@deepseek-ai/dsh-fs-local', '@deepseek-ai/dsh-host-open-in-app', '@deepseek-ai/dsh-host-directory-picker-browse', '@deepseek-ai/dsh-native-command', 'dshmarket'],
      },
    },
    // Profile integration tests create a full package-junction closure; higher
    // Windows file concurrency makes their latency depend on NTFS/Defender load.
    maxWorkers: process.platform === 'win32' ? 2 : undefined,
    // A stalled loopback round trip or a slow handshake can exceed the 5s
    // default on a loaded Windows host, without the behavior under test failing.
    testTimeout: process.platform === 'win32' ? 30_000 : 20_000,
  },
})

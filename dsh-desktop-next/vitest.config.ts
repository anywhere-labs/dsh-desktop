import { textureModules } from './scripts/upstream-family/texture-modules.ts'
import { defineConfig } from 'vitest/config'
import { createRequire } from 'node:module'

// Shared Desktop components must resolve the same peer module as Next's tests.
export default defineConfig({ resolve: { dedupe: ['electron'], alias: [
  ...Object.entries(textureModules).map(([find, replacement]) => ({ find, replacement })),
  { find: /^react$/, replacement: createRequire(import.meta.url).resolve('react') },
  { find: '@deepseek-ai/dsh-client-ui-primitives', replacement: createRequire(import.meta.url).resolve('@deepseek-ai/dsh-client-ui-primitives') },
] }, test: { include: ['tests/**/*.spec.ts'], testTimeout: 20_000,
  // Electron installs lazily; prewarm it before Windows workers extract the same binary concurrently.
  globalSetup: process.platform === 'win32' ? ['../scripts/prepare-test-electron.mjs'] : [],
  server: { deps: { inline: ['@deepseek-ai/dsh-experimental-computer-use-cua-driver-native', '@deepseek-ai/dsh-fs-local', '@deepseek-ai/dsh-host-open-in-app', '@deepseek-ai/dsh-native-command', 'dshmarket'] } },
} })

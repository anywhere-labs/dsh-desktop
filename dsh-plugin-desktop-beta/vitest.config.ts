import { defineConfig } from 'vitest/config'
import { createRequire } from 'node:module'

// Shared Desktop components must resolve the same peer module as Next's tests.
export default defineConfig({
  resolve: {
    alias: [
      { find: /^react$/, replacement: createRequire(import.meta.url).resolve('react') },
      { find: '@deepseek-ai/dsh-client-ui-primitives', replacement: createRequire(import.meta.url).resolve('@deepseek-ai/dsh-client-ui-primitives') },
    ],
  },
  test: {
    include: ['tests/**/*.spec.ts'],
    // Retry only a failed loopback connect, so a loaded host cannot fail a spec
    // whose request never reached the server it just started.
    setupFiles: ['./tests/fetch-retry.ts'],
    // A stalled loopback round trip or a slow handshake can exceed the 5s
    // default on a loaded Windows host, without the behavior under test failing.
    testTimeout: process.platform === 'win32' ? 30_000 : 20_000,
    server: {
      deps: {
        inline: ['@deepseek-ai/dsh-experimental-computer-use-cua-driver-native', '@deepseek-ai/dsh-fs-local', '@deepseek-ai/dsh-host-open-in-app', '@deepseek-ai/dsh-native-command'],
      },
    },
  },
})

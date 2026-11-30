import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, type Plugin } from 'vite'
import { NATIVE_PRIMITIVES } from './scripts/upstream-family.ts'

const PRIMITIVES = '@deepseek-ai/dsh-client-ui-primitives'
const NATIVE_PRIMITIVES_ID = '\0desktop-native-primitives'

// The native pages render a few official primitives without the official module loader; the package root resolves to
// the module that compiles them from their sources (scripts/upstream-family.ts).
function nativePrimitives(source: string): Plugin {
  return {
    name: 'desktop-native-primitives',
    enforce: 'pre',
    resolveId: id => id === PRIMITIVES ? NATIVE_PRIMITIVES_ID : undefined,
    load: id => id === NATIVE_PRIMITIVES_ID ? source : undefined,
  }
}

export default defineConfig({
  root: fileURLToPath(new URL('./src/native-ui', import.meta.url)),
  base: './',
  plugins: [react(), tailwindcss(), ...NATIVE_PRIMITIVES === undefined ? [] : [nativePrimitives(NATIVE_PRIMITIVES)]],
  // Shared components live in another workspace; hooks must use this renderer's React.
  resolve: { dedupe: ['react', 'react-dom'] },
  // Native documents allow only same-origin assets, including fonts from official UI atoms.
  build: { outDir: fileURLToPath(new URL('./lib/native-ui', import.meta.url)), emptyOutDir: true, assetsInlineLimit: 0 },
})

import { builtinModules } from 'node:module'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import { createBuildDefines } from './vite.config.ts'

// Runtime dependencies staged as loose files under `runtime/node_modules` (`asar: false` equivalent).
// `ws` must stay external so bundling never stubs its optional `bufferutil` peer.
const RUNTIME_EXTERNALS: Array<string | RegExp> = [
  ...builtinModules,
  /^node:.+/,
  '@lydell/node-pty',
  /^@lydell\/node-pty\/.+/,
  '@xterm/headless',
  '@xterm/addon-serialize',
  'ws',
  /^ws\/.+/,
]

export default defineConfig(({ mode }) => ({
  define: createBuildDefines(mode),
  build: {
    ssr: true,
    target: 'node24',
    outDir: resolve(import.meta.dirname, 'out/main'),
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    rollupOptions: {
      input: {
        'kernel/index': resolve(import.meta.dirname, 'src/kernel/index.ts'),
        'cli/studio': resolve(import.meta.dirname, 'src/cli/studio.ts'),
      },
      external: RUNTIME_EXTERNALS,
      output: {
        format: 'es',
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
      },
    },
  },
}))

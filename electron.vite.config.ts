import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

export default defineConfig(({ mode }) => {
  const nodeEnv = mode === 'production' ? 'production' : 'development'
  return {
    main: {
      plugins: [externalizeDepsPlugin({ exclude: ['ws'] })],
      define: {
        'process.env.NODE_ENV': JSON.stringify(nodeEnv),
      },
      build: {
        outDir: 'out/main',
        rollupOptions: {
          input: {
            index: resolve(import.meta.dirname, 'src/main/index.ts'),
            'kernel/index': resolve(import.meta.dirname, 'src/kernel/index.ts'),
            'cli/studio': resolve(import.meta.dirname, 'src/cli/studio.ts'),
          },
          output: {
            entryFileNames: '[name].js',
          },
        },
      },
    },
    preload: {
      plugins: [externalizeDepsPlugin()],
      define: {
        'process.env.NODE_ENV': JSON.stringify(nodeEnv),
      },
      build: {
        outDir: 'out/preload',
        rollupOptions: {
          input: {
            index: resolve(import.meta.dirname, 'src/preload/index.ts'),
          },
          output: {
            format: 'cjs',
            entryFileNames: '[name].cjs',
          },
        },
      },
    },
    renderer: {
      root: resolve(import.meta.dirname, 'src/renderer'),
      resolve: {
        alias: {
          '@/ui': resolve(import.meta.dirname, 'src/ui'),
        },
      },
      plugins: [react(), tailwindcss()],
      build: {
        outDir: resolve(import.meta.dirname, 'out/renderer'),
        rollupOptions: {
          input: resolve(import.meta.dirname, 'src/renderer/index.html'),
        },
      },
    },
  }
})

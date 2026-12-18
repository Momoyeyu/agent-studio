import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { resolveReleaseChannel } from './src/shared/release-channel.ts'

export default defineConfig(({ mode }) => {
  const nodeEnv = mode === 'production' ? 'production' : 'development'
  const buildDefines = {
    'process.env.NODE_ENV': JSON.stringify(nodeEnv),
    __AGENT_STUDIO_CHANNEL__: JSON.stringify(
      resolveReleaseChannel(process.env.AGENT_STUDIO_CHANNEL)
    ),
    __AGENT_STUDIO_BUILD_SHA__: JSON.stringify(process.env.AGENT_STUDIO_BUILD_SHA?.trim() ?? ''),
  }
  return {
    main: {
      plugins: [externalizeDepsPlugin()],
      define: buildDefines,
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
      define: buildDefines,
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
      define: buildDefines,
      build: {
        outDir: resolve(import.meta.dirname, 'out/renderer'),
        rollupOptions: {
          input: resolve(import.meta.dirname, 'src/renderer/index.html'),
        },
      },
    },
  }
})

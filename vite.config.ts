import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { resolveReleaseChannel } from './src/shared/release-channel.ts'

// Shared by renderer and Node (kernel/cli) builds so channel identity matches the Rust shell
// (`src-tauri/build.rs`) and `scripts/package-tauri.mjs`.
export const createBuildDefines = (mode: string): Record<string, string> => ({
  'process.env.NODE_ENV': JSON.stringify(mode === 'production' ? 'production' : 'development'),
  __AGENT_STUDIO_CHANNEL__: JSON.stringify(resolveReleaseChannel(process.env.AGENT_STUDIO_CHANNEL)),
  __AGENT_STUDIO_BUILD_SHA__: JSON.stringify(process.env.AGENT_STUDIO_BUILD_SHA?.trim() ?? ''),
})

export default defineConfig(({ mode }) => ({
  root: resolve(import.meta.dirname, 'src/renderer'),
  resolve: {
    alias: {
      '@/ui': resolve(import.meta.dirname, 'src/ui'),
    },
  },
  plugins: [react(), tailwindcss()],
  define: createBuildDefines(mode),
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: resolve(import.meta.dirname, 'out/renderer'),
    emptyOutDir: true,
    rollupOptions: {
      input: resolve(import.meta.dirname, 'src/renderer/index.html'),
    },
  },
}))

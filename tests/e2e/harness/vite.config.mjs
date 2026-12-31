import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const ROOT = resolve(import.meta.dirname, '../../..')
const PORT = Number(process.env.E2E_PORT ?? 5196)

export default defineConfig({
  root: import.meta.dirname,
  cacheDir: resolve(ROOT, 'coverage/playwright/vite-cache'),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      { find: '@/ui', replacement: resolve(ROOT, 'src/ui') },
      {
        find: /^@\/ui\/(.*)$/,
        replacement: `${resolve(ROOT, 'src/ui')}/$1`,
      },
    ],
  },
  define: {
    __AGENT_STUDIO_CHANNEL__: JSON.stringify('dev'),
    __AGENT_STUDIO_BUILD_SHA__: JSON.stringify('e2e'),
  },
  server: {
    host: '127.0.0.1',
    port: PORT,
    strictPort: true,
    fs: { allow: [ROOT] },
  },
  clearScreen: false,
})

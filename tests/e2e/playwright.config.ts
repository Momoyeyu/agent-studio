import { resolve } from 'node:path'
import { defineConfig } from '@playwright/test'

const PORT = Number(process.env.E2E_PORT ?? 5196)
const BASE_URL = `http://127.0.0.1:${PORT}`
const REPO_ROOT = resolve(import.meta.dirname, '../..')

// Strictly bounded browser suite (kept OUT of test:ci): per-test + global caps, no retries, no
// video/trace downloads, single worker by default for determinism, guaranteed webServer teardown.
export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: Number(process.env.E2E_WORKERS ?? 1),
  retries: 0,
  timeout: 25_000,
  globalTimeout: Number(process.env.E2E_GLOBAL_TIMEOUT_MS ?? 10 * 60_000),
  expect: { timeout: 4_000 },
  reporter: [['list']],
  outputDir: '../../coverage/playwright/test-results',
  forbidOnly: true,
  use: {
    baseURL: BASE_URL,
    viewport: { width: 960, height: 760 },
    trace: 'off',
    video: 'off',
    screenshot: 'only-on-failure',
    actionTimeout: 5_000,
    navigationTimeout: 10_000,
  },
  projects: [
    { name: 'webkit', use: { browserName: 'webkit' } },
    { name: 'chromium', use: { browserName: 'chromium' } },
  ],
  webServer: {
    command: 'pnpm exec vite --config tests/e2e/harness/vite.config.mjs',
    cwd: REPO_ROOT,
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 30_000,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { E2E_PORT: String(PORT) },
  },
})

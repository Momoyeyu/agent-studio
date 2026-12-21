import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/fixtures/isolated-studio-home.ts'],
    testTimeout: 15000,
    hookTimeout: 15000,
  },
})

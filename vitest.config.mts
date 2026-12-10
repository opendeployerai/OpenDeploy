import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('.', import.meta.url)) },
  },
  test: {
    environment: 'node',
    include: ['**/*.test.ts'],
    // Multi-process tests run with `pnpm test:integration` (vitest.integration.config.ts).
    exclude: ['node_modules/**', '.next/**', 'dist/**', '**/*.integration.test.ts'],
    // Real-git tests spawn many processes; Windows is slow under parallel load.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})

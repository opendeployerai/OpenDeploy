import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('.', import.meta.url)) },
  },
  test: {
    environment: 'node',
    // Skip per-commit fsync in SQLite test databases (see applyTestSynchronous in migrate.ts).
    env: { OPENDEPLOY_SQLITE_SYNCHRONOUS: 'OFF' },
    // `.test.tsx` files render in a DOM; each opts in with `// @vitest-environment jsdom`.
    include: ['**/*.test.ts', '**/*.test.tsx'],
    // Multi-process tests run with `pnpm test:integration` (vitest.integration.config.ts).
    exclude: ['node_modules/**', '.next/**', 'dist/**', '**/*.integration.test.ts'],
    // Real-git tests spawn many processes; Windows is slow under parallel load.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})

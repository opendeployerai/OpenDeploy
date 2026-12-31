import { defineConfig, globalIgnores } from 'eslint/config'
import nextVitals from 'eslint-config-next/core-web-vitals'
import nextTs from 'eslint-config-next/typescript'

// Requirement 3.2: only lib/storage/sqlite/** talks to SQLite, and only
// lib/storage/index.ts (plus tests) picks a storage implementation.
const sqliteLibraryPaths = ['node:sqlite', 'sqlite', 'sqlite3', 'better-sqlite3'].map((name) => ({
  name,
  message: 'Only lib/storage/sqlite/** may import the SQLite library. Use getStorage() from @/lib/storage.',
}))
const storageImplementationPattern = {
  regex: '(^|/)storage/(sqlite|memory)(/.*)?$|^\\.{1,2}/(.*/)?(sqlite|memory)(/index)?$',
  message: 'Import getStorage() from @/lib/storage instead of a storage implementation.',
}

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'],
    ignores: ['lib/storage/sqlite/**', 'lib/storage/index.ts', '**/*.test.ts', 'mcp/testing/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: sqliteLibraryPaths, patterns: [storageImplementationPattern] },
      ],
    },
  },
  {
    // The composition root and tests (including test-only helpers under mcp/testing/)
    // may pick an implementation, but still not SQLite directly.
    files: ['lib/storage/index.ts', '**/*.test.ts', 'mcp/testing/**'],
    ignores: ['lib/storage/sqlite/**'],
    rules: {
      'no-restricted-imports': ['error', { paths: sqliteLibraryPaths }],
    },
  },
  globalIgnores(['.next/**', 'out/**', 'build/**', 'dist/**', 'next-env.d.ts', 'launch-video/**']),
])

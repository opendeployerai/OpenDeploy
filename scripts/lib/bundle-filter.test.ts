import { describe, expect, it } from 'vitest'
import { includeInServerBundle } from './bundle-filter.mjs'

describe('includeInServerBundle', () => {
  it.each([
    'server.js',
    'package.json',
    'README.md',
    'LICENSE',
    '.next/BUILD_ID',
    '.next/static/css/app.css',
    'public/styles.css',
    'node_modules/pkg/dist/style.css',
    'node_modules/pkg/data.db',
    'lib/scripts/helper.js',
    '.next/required-server-files.json',
    '.next/server/app/page.js',
    '.next/server/app/test/page.js',
    '.next/server/instrumentation.js',
    '.next/static/chunks/main.js',
    'public/favicon.ico',
    'node_modules/next/dist/server/next-server.js',
    'node_modules/zod/index.d.ts',
    'node_modules/some-pkg/test/helper.js',
    'bin/opendeploy.mjs',
    'dist/cli/main.mjs',
    '',
    '.',
  ])('includes runtime path %j', (p) => {
    expect(includeInServerBundle(p)).toBe(true)
  })

  it.each([
    '.env',
    '.env.local',
    '.env.production.local',
    'sub/.env',
    '.next/cache',
    '.next/cache/images/x.webp',
    '.opendeploy',
    '.opendeploy/opendeploy.db',
    'data/.opendeploy/logs/x.log',
    '.git',
    '.git/HEAD',
    '.kiro/specs/x/design.md',
    '.github/workflows/release.yml',
    'app/api/projects.routes.test.ts',
    'app/mcp/route.next.integration.test.ts',
    'lib/salesforce/sample-cancellation.property.test.ts',
    'cli/main.test.ts',
    'node_modules/pkg/index.test.js',
    'lib/foo.spec.js',
    'test/fixtures/a.json',
    'lib/__snapshots__/x.ts.snap',
    'lib/foo.ts',
    'app/page.tsx',
    'instrumentation.ts',
    'tsconfig.json',
    'tsconfig.tsbuildinfo',
    'eslint.config.mjs',
    'electron-builder.yml',
    'build-desktop.log',
    'build/node/node.exe',
    'desktop/installer.nsh',
    'vitest.config.mts',
    'vitest.integration.config.ts',
    'postcss.config.mjs',
    'components.json',
    'next.config.mjs',
    'next.config.ts',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'scripts/build-cli.mjs',
    'scripts/start-standalone.mjs',
    'app/globals.css',
    'mcp/catalog.snapshot.json',
    'opendeploy.db',
    'opendeploy.db-wal',
    'data/opendeploy.sqlite',
  ])('excludes dev-only path %j', (p) => {
    expect(includeInServerBundle(p)).toBe(false)
  })

  it('treats backslash and forward slash the same', () => {
    expect(includeInServerBundle('.next\\cache\\fetch\\x')).toBe(false)
    expect(includeInServerBundle('app\\api\\chats\\route.test.ts')).toBe(false)
    expect(includeInServerBundle('.next\\server\\app\\page.js')).toBe(true)
    expect(includeInServerBundle('.\\node_modules\\next\\package.json')).toBe(true)
  })

  it('does not treat similarly named paths as excluded', () => {
    expect(includeInServerBundle('.next/cache-manifest.json')).toBe(true)
    expect(includeInServerBundle('node_modules/@next/env/dist/index.js')).toBe(true)
    expect(includeInServerBundle('public/contest.png')).toBe(true)
  })
})

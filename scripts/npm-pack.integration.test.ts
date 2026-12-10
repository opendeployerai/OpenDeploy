// The Npm_Package file list from `npm pack --dry-run --json` (task 3.2; R2.2,
// R2.3). Runs with `pnpm test:integration`, outside the default `vitest run`.
//
// Needs `pnpm build:server` and `node scripts/build-npm.mjs` first; when
// `dist/pkg/package.json` is missing the test is skipped with the reason.
// Paths inside `node_modules/` are bundled dependencies and are checked only
// for the rules that apply everywhere (`.env*`, repository metadata, data).

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'

const ROOT = path.resolve(__dirname, '..')
const PKG_DIR = path.join(ROOT, 'dist', 'pkg')

let skipReason: string | null = null
let files: string[] = []

beforeAll(() => {
  if (!existsSync(path.join(PKG_DIR, 'package.json'))) {
    skipReason = `no ${path.relative(ROOT, PKG_DIR)}/package.json; run \`pnpm build:server\` and \`node scripts/build-npm.mjs\` first`
    return
  }
  // Through a shell because npm is npm.cmd on Windows. --ignore-scripts: listing must not run lifecycle scripts.
  // A fixed command string, so the shell sees no interpolated input.
  const result = spawnSync('npm pack --dry-run --json --ignore-scripts', {
    cwd: PKG_DIR,
    encoding: 'utf8',
    shell: true,
    maxBuffer: 512 * 1024 * 1024,
  })
  if (result.status !== 0) throw new Error(`npm pack --dry-run failed (${result.status}):\n${result.stderr}`)
  const report = JSON.parse(result.stdout) as { files: { path: string }[] }[]
  files = report[0].files.map((f) => f.path.replace(/\\/g, '/'))
}, 300_000)

function guard(ctx: { skip: (note?: string) => void }): boolean {
  if (!skipReason) return false
  process.stderr.write(`skipping the npm pack test: ${skipReason}\n`)
  ctx.skip(skipReason)
  return true
}

/** True for a path outside the bundled `node_modules/`. */
const own = (p: string) => !p.split('/').includes('node_modules')

describe('Npm_Package contents (npm pack --dry-run)', () => {
  it('contains the Server_Bundle, the CLI_Bundle, the README and the license (R2.2)', (ctx) => {
    if (guard(ctx)) return
    for (const required of [
      'package.json',
      'README.md',
      'LICENSE',
      'bin/opendeploy.mjs',
      'server/server.js',
      'server/bin/opendeploy.mjs',
      'server/dist/cli/opendeploy.mjs',
      'server/.next/BUILD_ID',
      'server/.next/required-server-files.json',
    ]) {
      expect(files, required).toContain(required)
    }
    expect(files.some((p) => p.startsWith('server/.next/server/'))).toBe(true)
    expect(files.some((p) => p.startsWith('server/.next/static/'))).toBe(true)
    expect(files.some((p) => p.startsWith('node_modules/next/'))).toBe(true)
  })

  it('excludes sources, tests, env files, repository metadata and data (R2.3)', (ctx) => {
    if (guard(ctx)) return
    const forbidden = files.filter((p) => {
      const segments = p.split('/')
      const name = segments[segments.length - 1]
      if (segments.some((s) => s.startsWith('.env'))) return true
      if (segments.some((s) => ['.kiro', '.github', '.git', '.opendeploy'].includes(s))) return true
      if (p.includes('.next/cache/')) return true
      if (!own(p)) return false
      if (/\.(ts|tsx|mts|cts)$/.test(name)) return true
      if (/\.(test|spec)\.[^/]+$/.test(name)) return true
      if (/\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/.test(name)) return true
      return false
    })
    expect(forbidden).toEqual([])
  })

  it('leaves out traced build-only files of the repository', (ctx) => {
    if (guard(ctx)) return
    const leftovers = files.filter(
      (p) =>
        /^server\/(pnpm-lock\.yaml|pnpm-workspace\.yaml|next\.config\.[cm]?[jt]s)$/.test(p) ||
        p.startsWith('server/scripts/') ||
        p === 'server/app/globals.css' ||
        p === 'server/mcp/catalog.snapshot.json',
    )
    expect(leftovers).toEqual([])
  })
})

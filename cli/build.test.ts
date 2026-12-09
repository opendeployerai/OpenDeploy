// Build checks for the stdio bundle (R1.1, R1.6; design, Key decision 4):
// the CLI module graph stays free of the Next.js route layer, and the built
// bundle runs through the `bin/opendeploy.mjs` launcher.

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildCli } from '../scripts/build-cli.mjs'

const root = path.resolve(__dirname, '..')

// `lib/api/*` imports `next/server`; the CLI must run with no Web_App code.
const FORBIDDEN_INPUT = /(^|\/)lib\/api\/|(^|\/)node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?next\//

describe('CLI bundle', () => {
  it('reaches no lib/api module and no next/server from cli/main.ts', async () => {
    const result = await buildCli({ write: false, metafile: true, logLevel: 'silent' })
    const inputs = Object.keys(result.metafile!.inputs).map((p) => p.replaceAll('\\', '/'))
    expect(inputs).toContain('cli/main.ts')
    expect(inputs.filter((p) => FORBIDDEN_INPUT.test(p))).toEqual([])

    const externalImports = Object.values(result.metafile!.inputs).flatMap((input) =>
      input.imports.filter((i) => i.external).map((i) => i.path),
    )
    expect(externalImports.filter((p) => p === 'next' || p.startsWith('next/'))).toEqual([])
  })

  it('builds dist/cli/opendeploy.mjs and runs it through the launcher', async () => {
    await buildCli({ logLevel: 'silent' })
    const launcher = path.join(root, 'bin', 'opendeploy.mjs')

    const help = spawnSync(process.execPath, [launcher, '--help'], { cwd: root, encoding: 'utf8' })
    expect(help.status).toBe(0)
    expect(help.stdout).toBe('')
    expect(help.stderr).toContain('Usage:')

    const bad = spawnSync(process.execPath, [launcher, 'nonsense'], { cwd: root, encoding: 'utf8' })
    expect(bad.status).toBe(2)
    expect(bad.stderr).toContain('Unknown command "nonsense"')
  })
})

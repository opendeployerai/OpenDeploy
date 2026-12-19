import { realpath as fsRealpath, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { resetSfLocationForTests } from './cli-locate'
import { interpretRawOutput, MAX_CONCURRENT_SF, runSf } from './cli-runner'
import { REDACTED } from './redact'

const FAKE_SF = path.resolve(__dirname, '../../test/fixtures/fake-sf.mjs')
const savedSfPath = process.env.OPENDEPLOY_SF_PATH

function useSfPath(value: string): void {
  process.env.OPENDEPLOY_SF_PATH = value
  resetConfigForTests()
  resetSfLocationForTests()
}

beforeEach(() => useSfPath(FAKE_SF))

afterAll(() => {
  if (savedSfPath === undefined) delete process.env.OPENDEPLOY_SF_PATH
  else process.env.OPENDEPLOY_SF_PATH = savedSfPath
  resetConfigForTests()
  resetSfLocationForTests()
})

type Echo = { argv: string[]; env: Record<string, string | null>; cwd: string }

describe('runSf with rawJson (org-metadata-cache R4.4)', () => {
  it('does not append --json and returns the whole stdout document', async () => {
    const res = await runSf<{ status: number; result: Echo }>({ class: 'interactive', args: ['echo', 'x'], timeoutMs: 10_000, rawJson: true })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.result.status).toBe(0)
    expect(res.result.result.argv).toEqual(['echo', 'x'])
    expect(res.warnings).toEqual([])
  })

  it('fails with bad_output and the first line of unparsable output', async () => {
    const res = await runSf({ class: 'interactive', args: ['garbage'], timeoutMs: 10_000, rawJson: true })
    expect(res).toEqual({
      ok: false,
      error: { kind: 'bad_output', name: 'SfBadOutput', message: 'The Salesforce CLI did not return JSON output: this is not json' },
    })
  })

  it('fails with the stderr line on a non-zero exit, preferring a "not a sf command" line', () => {
    expect(interpretRawOutput(2, '', 'Error: something exploded\n    at somewhere\n')).toMatchObject({
      ok: false,
      error: { kind: 'command_failed', message: 'Error: something exploded' },
    })
    expect(interpretRawOutput(127, '', ' ›   Warning: update available\n ›   Warning: api request rest is not a sf command.\n')).toMatchObject({
      ok: false,
      error: { kind: 'command_failed', message: '›   Warning: api request rest is not a sf command.' },
    })
  })

  it('redacts the parsed document', () => {
    const res = interpretRawOutput<{ accessToken: string }>(0, JSON.stringify({ accessToken: '00Dxx!secret' }), '')
    expect(res.ok && res.result.accessToken).toBe(REDACTED)
  })
})

describe('runSf', () => {
  it('passes arguments without a shell and appends --json', async () => {
    const args = ['echo', 'a b', 'x&y', '"quoted"', '$HOME', '%PATH%']
    const res = await runSf<Echo>({ class: 'interactive', args, timeoutMs: 10_000 })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.result.argv).toEqual([...args, '--json'])
    expect(res.warnings).toEqual(['a warning'])
  })

  it('sets the telemetry, auto-update, version-check, and colour variables', async () => {
    const res = await runSf<Echo>({ class: 'interactive', args: ['echo'], timeoutMs: 10_000 })
    expect(res.ok && res.result.env).toEqual({
      SF_DISABLE_TELEMETRY: 'true',
      SF_AUTOUPDATE_DISABLE: 'true',
      SF_SKIP_NEW_VERSION_CHECK: 'true',
      FORCE_COLOR: '0',
    })
  })

  it('runs in the given cwd', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-cli-'))
    try {
      const res = await runSf<Echo>({ class: 'interactive', args: ['echo'], timeoutMs: 10_000, cwd: dir })
      expect(res.ok && (await realpath(res.result.cwd))).toBe(await realpath(dir))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns the CLI error name and message on a non-zero exit', async () => {
    const res = await runSf({ class: 'interactive', args: ['fail'], timeoutMs: 10_000 })
    expect(res).toEqual({
      ok: false,
      error: { kind: 'command_failed', name: 'INVALID_TYPE', message: 'Unknown metadata type Foo' },
    })
  })

  it('treats a non-zero JSON status as a failure', async () => {
    const res = await runSf({ class: 'interactive', args: ['fail-status-only'], timeoutMs: 10_000 })
    expect(!res.ok && res.error).toMatchObject({ kind: 'command_failed', name: 'NoOrgFound' })
  })

  it('uses stderr when a failing command prints no JSON', async () => {
    const res = await runSf({ class: 'interactive', args: ['crash'], timeoutMs: 10_000 })
    expect(!res.ok && res.error).toEqual({
      kind: 'command_failed',
      name: 'SfCommandFailed',
      message: 'Error: something exploded',
    })
  })

  it('reports bad_output when a successful command prints non-JSON', async () => {
    const res = await runSf({ class: 'interactive', args: ['garbage'], timeoutMs: 10_000 })
    expect(!res.ok && res.error.kind).toBe('bad_output')
  })

  it('redacts tokens and auth URLs from results and error messages', async () => {
    const res = await runSf<Record<string, string>>({ class: 'interactive', args: ['secret'], timeoutMs: 10_000 })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.result).toEqual({
      username: 'admin@example.com',
      accessToken: REDACTED,
      sfdxAuthUrl: REDACTED,
      note: `url ${REDACTED} end`,
    })

    const failed = await runSf({ class: 'interactive', args: ['secret-fail'], timeoutMs: 10_000 })
    expect(!failed.ok && failed.error.message).toBe(`bad token ${REDACTED}`)
  })

  it('kills a command that runs past its timeout', async () => {
    const started = Date.now()
    const res = await runSf({ class: 'interactive', args: ['hang'], timeoutMs: 500 })
    expect(!res.ok && res.error.kind).toBe('timeout')
    expect(Date.now() - started).toBeLessThan(8_000)
  }, 15_000)

  it('returns not_installed when the CLI cannot be found', async () => {
    useSfPath(path.join(os.tmpdir(), 'opendeploy-no-such-sf', 'sf.cmd'))
    const res = await runSf({ class: 'interactive', args: ['org', 'list'], timeoutMs: 10_000 })
    expect(!res.ok && res.error.kind).toBe('not_installed')
    expect(!res.ok && res.error.message).toContain('https://developer.salesforce.com/tools/salesforcecli')
  })

  describe('concurrency', () => {
    let logDir: string
    beforeEach(async () => {
      logDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-sem-'))
    })
    afterEach(async () => {
      await rm(logDir, { recursive: true, force: true })
    })

    it(`runs at most ${MAX_CONCURRENT_SF} processes at once`, async () => {
      const results = await Promise.all(
        Array.from({ length: 6 }, () => runSf({ class: 'interactive', args: ['sleep', '700', logDir], timeoutMs: 20_000 })),
      )
      expect(results.every((r) => r.ok)).toBe(true)

      const spans = await Promise.all(
        (await readdir(logDir)).map(
          async (f) => JSON.parse(await readFile(path.join(logDir, f), 'utf8')) as { start: number; end: number },
        ),
      )
      expect(spans).toHaveLength(6)
      const maxOverlap = Math.max(...spans.map((s) => spans.filter((o) => o.start <= s.start && o.end > s.start).length))
      expect(maxOverlap).toBeLessThanOrEqual(MAX_CONCURRENT_SF)
    }, 30_000)
  })
})

/** Canonical, case-folded path (temp dirs may be 8.3 short names on Windows). */
async function realpath(p: string): Promise<string> {
  return (await fsRealpath(p)).toLowerCase()
}

describe('interpretOutput failure payload', () => {
  const failed = JSON.stringify({
    status: 1,
    name: 'SourceConflictError',
    message: 'Conflicts found.',
    data: [{ type: 'ApexClass', fullName: 'A' }],
    result: { files: [], refreshToken: 'secret' },
  })

  it('omits the payload unless the command asks for it', async () => {
    const { interpretOutput } = await import('./cli-runner')
    const res = interpretOutput(1, failed, '')
    expect(res).toEqual({ ok: false, error: { kind: 'command_failed', name: 'SourceConflictError', message: 'Conflicts found.' } })
  })

  it('keeps the redacted result and data when asked', async () => {
    const { interpretOutput } = await import('./cli-runner')
    const res = interpretOutput(1, failed, '', true)
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.error.payload).toEqual({
      data: [{ type: 'ApexClass', fullName: 'A' }],
      result: { files: [], refreshToken: REDACTED },
    })
  })
})

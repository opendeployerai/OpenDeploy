// Feature: local-projects-and-version-control, Property 27
// Pipeline-run logs are redacted and capped.
// **Validates: Requirements 15.3, 8.7**
//
// Generated log lines (credential-bearing Remote URLs, SFDX auth URLs, session
// ids, messages around LOG_MESSAGE_MAX including astral characters, and runs
// that cross LOG_LINES_MAX) are appended through the run recorder's `log` to
// MemoryStorage and SqliteStorage(':memory:'). For both storages the stored
// lines must equal the model: each message is `redactGitText` of the input cut
// to at most LOG_MESSAGE_MAX UTF-16 code units without splitting a surrogate
// pair, only the newest LOG_LINES_MAX lines are kept, and line numbers increase.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { redactGitText } from '@/lib/git/redact'
import { MemoryStorage } from '@/lib/storage/memory'
import { SqliteStorage } from '@/lib/storage/sqlite'
import type { Storage } from '@/lib/storage/types'
import { createRunRecorder, type LogLevel } from './runs'
import { LOG_LINES_MAX, LOG_MESSAGE_MAX, capLogMessage } from './types'

// --- Generators -------------------------------------------------------------

/** Secret parts start with `Zq` so the surrounding text (lowercase filler, fixed hosts) never contains one. */
const secret = fc.stringMatching(/^[A-Za-z0-9]{0,8}$/).map((s) => `Zq${s}`)
const filler = fc.stringMatching(/^[a-z .:/\n]{0,30}$/)

type Secretful = { text: string; secrets: string[] }

const remoteUrl: fc.Arbitrary<Secretful> = fc
  .record({ user: fc.stringMatching(/^[a-z]{1,6}$/), token: secret, scheme: fc.constantFrom('https', 'http', 'ssh') })
  .map(({ user, token, scheme }) => ({
    text: `fatal: unable to access '${scheme}://${user}:${token}@github.com/acme/r.git/'`,
    secrets: [token],
  }))

const sfdxAuthUrl: fc.Arbitrary<Secretful> = fc
  .record({ client: secret, token: secret })
  .map(({ client, token }) => ({
    text: `auth force://PlatformCLI:${client}:${token}@acme.my.salesforce.com`,
    secrets: [client, token],
  }))

const sessionId: fc.Arbitrary<Secretful> = fc
  .record({ org: fc.stringMatching(/^[A-Za-z0-9]{12,15}$/), rest: fc.stringMatching(/^[A-Za-z0-9._-]{38,50}$/) })
  .map(({ org, rest }) => {
    const token = `Zq${rest}`
    return { text: `session 00D${org}!${token}`, secrets: [token] }
  })

const secretful = fc
  .record({
    before: filler,
    parts: fc.array(fc.oneof(remoteUrl, sfdxAuthUrl, sessionId), { minLength: 1, maxLength: 3 }),
    after: filler,
  })
  .map(({ before, parts, after }) => ({
    text: [before, ...parts.map((p) => p.text), after].join(' '),
    secrets: parts.flatMap((p) => p.secrets),
  }))

/** Messages around the cap, optionally starting with a secret so redaction shifts the cut. */
const nearCap: fc.Arbitrary<Secretful> = fc
  .record({
    head: fc.option(fc.oneof(remoteUrl, sfdxAuthUrl, sessionId), { nil: undefined }),
    length: fc.integer({ min: LOG_MESSAGE_MAX - 20, max: LOG_MESSAGE_MAX + 40 }),
    ch: fc.constantFrom('x', 'é', '—', '😀'),
  })
  .map(({ head, length, ch }) => ({
    text: (head ? head.text + ' ' : '') + ch.repeat(Math.ceil(length / ch.length)),
    secrets: head?.secrets ?? [],
  }))

const plain: fc.Arbitrary<Secretful> = fc.oneof(
  fc.string({ maxLength: 40 }),
  fc.constantFrom('', 'pushed 🚀 to origin', 'multi\nline\noutput'),
).map((text) => ({ text, secrets: [] }))

const message = fc.oneof(plain, secretful, nearCap)

const level = fc.constantFrom<LogLevel>('info', 'warn', 'error')
const logLine = fc.record({ step: fc.constantFrom('merge feature/US-0001', 'validate', 'push'), level, message })

/** Extra short lines appended after the generated ones; sometimes enough to cross LOG_LINES_MAX. */
const fillerCount = fc.oneof(
  { weight: 3, arbitrary: fc.integer({ min: 0, max: 5 }) },
  { weight: 1, arbitrary: fc.integer({ min: LOG_LINES_MAX - 10, max: LOG_LINES_MAX + 5 }) },
)

// --- Harness ----------------------------------------------------------------

const factories: [string, () => Storage & { close?: () => void }][] = [
  ['MemoryStorage', () => new MemoryStorage()],
  ['SqliteStorage', () => new SqliteStorage({ path: ':memory:' })],
]

async function startRun(storage: Storage) {
  const project = await storage.projects.create({
    mode: 'cli',
    label: 'App',
    root: '/work/app',
    defaultPackageDir: 'force-app',
  })
  const pipeline = await storage.pipelines.save({
    projectId: project.id,
    mainBranch: 'main',
    stages: [
      { environmentId: 'env-int', envBranch: 'int' },
      { environmentId: 'env-uat', envBranch: 'uat' },
    ],
  })
  const promotion = await storage.promotions.create({
    projectId: project.id,
    sourceStageId: pipeline.stages[0].id,
    destStageId: pipeline.stages[1].id,
    storyIds: ['US-0001'],
    isBackPromotion: false,
    destEnvBranch: 'uat',
  })
  const recorder = createRunRecorder({ storage: () => storage })
  const run = await recorder.start(promotion)
  return { recorder, run }
}

/** Independent model of the cap: whole code points, at most LOG_MESSAGE_MAX code units. */
function model(text: string): string {
  let out = ''
  for (const cp of redactGitText(text)) {
    if (out.length + cp.length > LOG_MESSAGE_MAX) break
    out += cp
  }
  return out
}

describe('Property 27: Pipeline-run logs are redacted and capped', () => {
  for (const [name, create] of factories) {
    it(`stores redacted, length-capped, line-capped logs in ${name}`, async () => {
      await fc.assert(
        fc.asyncProperty(fc.array(logLine, { maxLength: 8 }), fillerCount, async (lines, extra) => {
          const storage = create()
          try {
            const { recorder, run } = await startRun(storage)
            const before = await storage.pipelineRuns.logs(run.id)
            expect(before).toHaveLength(1) // the recorder's own start line

            const expected = before.map((l) => ({ step: l.step, level: l.level, message: l.message }))
            const secrets: string[][] = before.map(() => [])
            for (const line of lines) {
              await recorder.log(run.id, line.step, line.level, line.message.text)
              expected.push({ step: line.step, level: line.level, message: model(line.message.text) })
              secrets.push(line.message.secrets)
            }
            for (let i = 0; i < extra; i++) {
              await recorder.log(run.id, 'deploy', 'info', `m${i}`)
              expected.push({ step: 'deploy', level: 'info', message: `m${i}` })
              secrets.push([])
            }
            const keptSecrets = secrets.slice(-LOG_LINES_MAX)

            const logs = await storage.pipelineRuns.logs(run.id)
            const total = expected.length
            expect(logs.length).toBe(Math.min(total, LOG_LINES_MAX))
            expect(logs.map((l) => ({ step: l.step, level: l.level, message: l.message }))).toEqual(
              expected.slice(-LOG_LINES_MAX),
            )

            for (let i = 0; i < logs.length; i++) {
              const stored = logs[i].message
              expect(stored.length).toBeLessThanOrEqual(LOG_MESSAGE_MAX)
              for (const s of keptSecrets[i]) expect(stored).not.toContain(s)
              expect(logs[i].runId).toBe(run.id)
              if (i > 0) expect(logs[i].seq).toBeGreaterThan(logs[i - 1].seq)
            }
            expect(logs[logs.length - 1].seq).toBe(total)
          } finally {
            storage.close?.()
          }
        }),
        { numRuns: 100 },
      )
    }, 120_000)
  }
})

describe('capLogMessage', () => {
  it('keeps short messages, cuts long ones, and never leaves a lone surrogate', () => {
    expect(capLogMessage('short')).toBe('short')
    expect(capLogMessage('x'.repeat(LOG_MESSAGE_MAX + 5))).toBe('x'.repeat(LOG_MESSAGE_MAX))
    // The pair straddles the cut: code units LOG_MESSAGE_MAX-1 and LOG_MESSAGE_MAX.
    const straddling = 'x'.repeat(LOG_MESSAGE_MAX - 1) + '😀' + 'y'
    expect(capLogMessage(straddling)).toBe('x'.repeat(LOG_MESSAGE_MAX - 1))
    const fitting = 'x'.repeat(LOG_MESSAGE_MAX - 2) + '😀' + 'y'
    expect(capLogMessage(fitting)).toBe('x'.repeat(LOG_MESSAGE_MAX - 2) + '😀')
  })
})

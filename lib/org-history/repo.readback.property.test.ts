/**
 * Property 20: History reads equal the retrieve they came from (R11.6).
 *
 * A generated retrieve output folder (retrieve-relative paths with byte
 * contents: LF, CRLF, lone CR, non-ASCII, a BOM, and arbitrary bytes) is
 * copied into a fresh History_Branch with `copyFiles` and committed. A live
 * retrieve is read with `readFile(<outputDir>/<path>, 'utf8')` (see
 * `retrieveSide` in lib/salesforce/compare.ts), so that is the reference:
 * - `readWorking` returns that exact string for every path, and the stored
 *   file holds the exact source bytes;
 * - `compareChange` on the read-back map gives the same result as on the
 *   original map, against a generated target and against the original.
 *
 * Committed versions are read with `show`, whose stdout passes through the
 * Git_Runner's redaction (URL userinfo, SFDX auth URLs, session ids, bearer
 * values, MCP tokens). The `show` property therefore uses valid UTF-8 text
 * only and keeps a content only when `redactGitText` leaves it unchanged, so
 * any difference would come from storage, not redaction. Redaction-trigger
 * content is covered for the current version by the `readWorking` property.
 *
 * One repository is shared by all runs; each run gets its own History_Branch,
 * so runs do not see each other's files. Git's global and system config are
 * isolated, as in repo.test.ts.
 *
 * **Validates: Requirements 11.6**
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { redactGitText } from '@/lib/git/redact'
import { compareChange } from '@/lib/salesforce/compare'
import { HISTORY_FILES_DIR, createHistoryRepository, type HistoryRepository } from './repo'

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'VSCODE_GIT_ASKPASS_MAIN',
  'VSCODE_GIT_ASKPASS_NODE',
  'VSCODE_GIT_ASKPASS_EXTRA_ARGS',
  'VSCODE_GIT_IPC_HANDLE',
] as const
const savedEnv: Record<string, string | undefined> = {}
let tmp: string
let repo: HistoryRepository
let counter = 0

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'od-org-history-readback-'))
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  const home = path.join(tmp, 'home')
  await mkdir(home)
  const globalConfig = path.join(home, '.gitconfig')
  await writeFile(globalConfig, '')
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  for (const k of ENV_KEYS.slice(4)) delete process.env[k]
  repo = createHistoryRepository({ baseDir: path.join(tmp, 'data', 'org-history') })
  await repo.ensureRepo()
}, 60_000)

afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  await rm(tmp, { recursive: true, force: true, maxRetries: 3 })
}, 60_000)

/* -------------------------------------------------------------- generators */

const FOLDERS = [
  'main/default/classes',
  'main/default/objects/Account/fields',
  'main/default/lwc/myCmp',
  'main/default/layouts',
  'main/default/staticresources/ünïcode',
] as const
const EXTS = ['.cls', '.cls-meta.xml', '.field-meta.xml', '.js', '.html', '.layout-meta.xml', ''] as const
const NAME_CHARS = 'abcdefghijKLMNOPQRxyz0189_-éüßÅ日本' as const
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i

/** A Salesforce-like retrieve-relative path; safe on Windows (no reserved names, no trailing dot or space). */
const relPathArb = fc
  .tuple(
    fc.constantFrom(...FOLDERS),
    fc.string({ unit: fc.constantFrom(...NAME_CHARS), minLength: 1, maxLength: 12 }),
    fc.constantFrom(...EXTS),
  )
  .filter(([, name]) => /^[a-zA-Z]/.test(name) && !WINDOWS_RESERVED.test(name))
  .map(([folder, name, ext]) => `${folder}/${name}${ext}`)

const LINE_ENDS = ['\n', '\r\n', '\r'] as const

/** Text with mixed line endings, non-ASCII graphemes, and an optional BOM. */
const textArb = fc
  .tuple(
    fc.boolean(),
    fc.array(
      fc.tuple(
        fc.oneof(
          fc.string({ unit: 'grapheme', maxLength: 20 }),
          fc.constantFrom('<?xml version="1.0" encoding="UTF-8"?>', 'public class A {}', 'Café — 日本語 ✓ 🚀', '\t  '),
        ),
        fc.constantFrom(...LINE_ENDS),
      ),
      { maxLength: 8 },
    ),
    fc.boolean(),
  )
  .map(([bom, lines, trailingEnd]) => {
    const body = lines.map(([text, end]) => text + end).join('')
    return (bom ? '\uFEFF' : '') + (trailingEnd ? body : body.replace(/(\r\n|\r|\n)$/, ''))
  })

/** Redaction triggers, to show `readWorking` is not redacted. */
const secretTextArb = fc.constantFrom(
  'https://user:tok3n@example.com/repo.git\r\n',
  `00D${'A'.repeat(15)}!${'x'.repeat(40)}\n`,
  'Authorization: Bearer abc.def\n',
)

const bytesArb = fc.oneof(
  { weight: 4, arbitrary: textArb.map((s) => Buffer.from(s, 'utf8')) },
  { weight: 1, arbitrary: secretTextArb.map((s) => Buffer.from(s, 'utf8')) },
  { weight: 1, arbitrary: fc.uint8Array({ maxLength: 64 }).map((b) => Buffer.from(b)) },
)

/** Distinct case-insensitively, so the files do not collide on Windows or macOS. */
function filesArb<T>(content: fc.Arbitrary<T>): fc.Arbitrary<Array<[string, T]>> {
  return fc.uniqueArray(fc.tuple(relPathArb, content), {
    minLength: 1,
    maxLength: 5,
    selector: ([rel]) => rel.toLowerCase(),
  })
}

/* ----------------------------------------------------------------- helpers */

async function writeRetrieveOutput(files: ReadonlyArray<[string, Buffer]>): Promise<string> {
  const dir = path.join(tmp, `out-${++counter}`)
  for (const [rel, bytes] of files) {
    const file = path.join(dir, ...rel.split('/'))
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, bytes)
  }
  return dir
}

/** What a live retrieve gives `compareChange`: each file read as UTF-8 from the output folder. */
async function liveRead(dir: string, rels: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const rel of rels) out.set(rel, await readFile(path.join(dir, ...rel.split('/')), 'utf8'))
  return out
}

/** Stores the files on a fresh History_Branch and commits them. */
async function storeAndCommit(files: ReadonlyArray<[string, Buffer]>): Promise<{ envId: string; dir: string; sha: string }> {
  const dir = await writeRetrieveOutput(files)
  const envId = `env_${++counter}`
  await repo.ensureBranch(envId)
  await repo.copyFiles(envId, dir, files.map(([rel]) => rel))
  const sha = await repo.commit(envId, `Sync ${envId}`)
  expect(sha).toMatch(/^[0-9a-f]{40}/)
  return { envId, dir, sha: sha! }
}

/* -------------------------------------------------------------- properties */

describe('Property 20: History reads equal the retrieve they came from', () => {
  it('readWorking returns the live-retrieve contents and compareChange gives the same result', async () => {
    const targetArb = fc.record({
      keep: fc.array(fc.constantFrom('same', 'changed', 'absent'), { minLength: 5, maxLength: 5 }),
      changed: fc.array(textArb, { minLength: 5, maxLength: 5 }),
      extra: fc.array(fc.tuple(relPathArb, textArb), { maxLength: 2 }),
    })

    await fc.assert(
      fc.asyncProperty(filesArb(bytesArb), targetArb, async (files, t) => {
        const { envId, dir } = await storeAndCommit(files)
        const rels = files.map(([rel]) => rel)
        const original = await liveRead(dir, rels)

        const readBack = new Map<string, string>()
        for (const [rel, bytes] of files) {
          const text = await repo.readWorking(envId, rel)
          expect(text).toBe(original.get(rel))
          readBack.set(rel, text!)
          const stored = await readFile(path.join(repo.baseDir, 'worktrees', envId, HISTORY_FILES_DIR, ...rel.split('/')))
          expect(stored.equals(bytes)).toBe(true)
        }

        const target = new Map<string, string>()
        files.forEach(([rel], i) => {
          if (t.keep[i] === 'same') target.set(rel, original.get(rel)!)
          else if (t.keep[i] === 'changed') target.set(rel, t.changed[i])
        })
        for (const [rel, text] of t.extra) if (!original.has(rel)) target.set(rel, text)

        expect(compareChange(readBack, target)).toEqual(compareChange(original, target))
        expect(compareChange(target, readBack)).toEqual(compareChange(target, original))
        expect(compareChange(readBack, original).status).toBe('unchanged')
      }),
      { numRuns: 60 },
    )
  }, 600_000)

  it('show returns the committed contents for redaction-free text', async () => {
    const plainTextArb = textArb.filter((s) => redactGitText(s) === s)

    await fc.assert(
      fc.asyncProperty(filesArb(plainTextArb), async (texts) => {
        const files = texts.map(([rel, s]): [string, Buffer] => [rel, Buffer.from(s, 'utf8')])
        const { envId, dir, sha } = await storeAndCommit(files)
        const original = await liveRead(dir, files.map(([rel]) => rel))

        const readBack = new Map<string, string>()
        for (const [rel] of files) {
          const text = await repo.show(envId, sha, rel)
          expect(text).toBe(original.get(rel))
          readBack.set(rel, text!)
        }
        expect(compareChange(readBack, original).status).toBe('unchanged')
      }),
      { numRuns: 40 },
    )
  }, 600_000)
})

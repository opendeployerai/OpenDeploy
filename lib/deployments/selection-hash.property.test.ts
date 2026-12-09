import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashSelectionFiles } from '../projects/project-source'
import type { PackageDirectory } from '../projects/sfdx-project'
import { checkRunGate, fileSelectionHash, type RunGateInput, type SelectionFile } from './run-gate'

// Feature: local-projects-and-version-control, Property 9
// The selection hash changes when selected file content changes.
// **Validates: Requirements 6.4**

const sha256 = (content: string) => createHash('sha256').update(content).digest('hex')

/** A selected file before hashing: its Change, root-relative path, and content. */
type RawFile = { changeId: string; path: string; content: string }

/** Lowercase names, unique, so paths never collide (also on case-insensitive file systems). */
const classNames = fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/), { minLength: 1, maxLength: 6 })
const content = fc.string({ maxLength: 40 })

/** Selections of ApexClass Changes, each with its `.cls` and `-meta.xml` files. */
const selection = classNames.chain((names) =>
  fc
    .tuple(...names.map(() => fc.tuple(content, content)))
    .map((contents) =>
      names.flatMap((name, i): RawFile[] => [
        { changeId: `ApexClass:${name}`, path: `force-app/main/default/classes/${name}.cls`, content: contents[i][0] },
        {
          changeId: `ApexClass:${name}`,
          path: `force-app/main/default/classes/${name}.cls-meta.xml`,
          content: contents[i][1],
        },
      ]),
    ),
)

/** A selection, the index of a file to edit, and new content that differs from the old. */
const edit = selection.chain((files) =>
  fc
    .tuple(fc.nat({ max: files.length - 1 }), content)
    .filter(([index, next]) => next !== files[index].content)
    .map(([index, next]) => ({ files, index, next })),
)

const toSelection = (files: RawFile[]): SelectionFile[] =>
  files.map((f) => ({ changeId: f.changeId, path: f.path, sha256: sha256(f.content) }))

const withEdit = (files: RawFile[], index: number, next: string): RawFile[] =>
  files.map((f, i) => (i === index ? { ...f, content: next } : f))

/** A production start whose only possible blocker is the validation's selection hash. */
function productionStart(validatedHash: string, currentHash: string): RunGateInput {
  return {
    status: 'queued',
    source: { available: true },
    target: { available: true },
    targetBusy: false,
    targetOrgType: 'production',
    targetLabel: 'Prod',
    validation: { status: 'succeeded', selectionHash: validatedHash, quickDeployEligible: true },
    currentSelectionHash: currentHash,
    typedLabel: 'Prod',
  }
}

describe('Property 9: selection hash changes when selected file content changes', () => {
  it('editing any selected file changes the hash and makes the run gate report validation_stale', () => {
    fc.assert(
      fc.property(edit, ({ files, index, next }) => {
        const before = fileSelectionHash(toSelection(files))
        const after = fileSelectionHash(toSelection(withEdit(files, index, next)))
        expect(after).not.toBe(before)

        // Unchanged content and a different file order keep the hash, so the gate passes.
        expect(fileSelectionHash(toSelection([...files].reverse()))).toBe(before)
        expect(checkRunGate(productionStart(before, before))).toEqual({ ok: true, plan: 'quick' })

        expect(checkRunGate(productionStart(before, after))).toEqual({ ok: false, reasons: ['validation_stale'] })
      }),
      { numRuns: 100 },
    )
  })

  describe('with files on disk', () => {
    let base: string
    const packageDirs: PackageDirectory[] = [{ path: 'force-app', default: true }]

    beforeAll(async () => {
      base = await mkdtemp(path.join(tmpdir(), 'od-selection-hash-'))
    })
    afterAll(async () => {
      await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    })

    async function writeAll(root: string, files: RawFile[]): Promise<void> {
      for (const f of files) {
        const abs = path.join(root, ...f.path.split('/'))
        await mkdir(path.dirname(abs), { recursive: true })
        await writeFile(abs, f.content)
      }
    }

    it('hashSelectionFiles + fileSelectionHash change after a selected file is edited on disk', async () => {
      let run = 0
      await fc.assert(
        fc.asyncProperty(edit, async ({ files, index, next }) => {
          const root = path.join(base, String(run++))
          await writeAll(root, files)
          const changeIds = [...new Set(files.map((f) => f.changeId))]

          const before = await hashSelectionFiles(root, packageDirs, changeIds)
          expect(before.missing).toEqual([])
          expect(fileSelectionHash(before.files)).toBe(fileSelectionHash(toSelection(files)))

          await writeAll(root, [{ ...files[index], content: next }])
          const after = await hashSelectionFiles(root, packageDirs, changeIds)
          expect(after.missing).toEqual([])

          const validated = fileSelectionHash(before.files)
          const current = fileSelectionHash(after.files)
          expect(current).not.toBe(validated)
          expect(checkRunGate(productionStart(validated, current))).toEqual({
            ok: false,
            reasons: ['validation_stale'],
          })
        }),
        { numRuns: 100 },
      )
      // 100 runs of real file I/O: ~5 s alone, but over 120 s under full-suite load on Windows.
    }, 600_000)
  })
})

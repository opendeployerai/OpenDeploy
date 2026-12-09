/**
 * Property 8: Project-source comparison matches the shared comparison.
 *
 * **Validates: Requirements 5.2**
 *
 * For generated project files on disk and generated target files, comparing
 * through `compareChanges` with `readProjectChangeFiles` as the source gives,
 * per Change, the same status and per-file result as `compareChange` applied
 * directly to the project's files and the target's files.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { readProjectChangeFiles } from '../projects/project-source'
import type { PackageDirectory } from '../projects/sfdx-project'
import { compareChange, compareChanges } from './compare'
import type { OrgGateway, RetrieveResult } from './gateway'

const UUID = '11111111-2222-4333-8444-555555555555'

const PACKAGE_DIRS: PackageDirectory[] = [
  { path: 'force-app', default: true },
  { path: 'extra', default: false },
]

/** File content: a few lines of plain text joined with `\n` (may be empty). */
const content = fc
  .array(fc.stringMatching(/^[a-z0-9 ]{0,8}$/), { minLength: 0, maxLength: 5 })
  .map((lines) => lines.join('\n'))

/** One side of one file: absent, or present with content. */
const maybeContent = fc.option(content, { nil: undefined })

/** Target side of a file relative to the project's copy. */
const targetFile = fc.oneof(
  fc.constant<{ kind: 'absent' }>({ kind: 'absent' }),
  fc.constant<{ kind: 'same' }>({ kind: 'same' }),
  content.map((body) => ({ kind: 'other' as const, body })),
)

/** An ApexClass Change: its package dir, project files (at least one), and target files. */
const changeSpec = fc
  .record({
    pkg: fc.integer({ min: 0, max: PACKAGE_DIRS.length - 1 }),
    cls: maybeContent,
    meta: maybeContent,
    targetCls: targetFile,
    targetMeta: targetFile,
  })
  .filter((spec) => spec.cls !== undefined || spec.meta !== undefined)

type ChangeSpec = typeof changeSpec extends fc.Arbitrary<infer T> ? T : never

type Built = {
  changeId: string
  /** Package-relative path → content, as it is written into the project. */
  project: Map<string, string>
  /** Retrieve-folder-relative path → content, as the target retrieve returns it. */
  target: Map<string, string>
}

function build(spec: ChangeSpec, index: number): Built {
  const name = `C${index}`
  const project = new Map<string, string>()
  const target = new Map<string, string>()
  const entries: [string, string | undefined, ChangeSpec['targetCls']][] = [
    [`main/default/classes/${name}.cls`, spec.cls, spec.targetCls],
    [`main/default/classes/${name}.cls-meta.xml`, spec.meta, spec.targetMeta],
  ]
  for (const [rel, projectBody, targetSide] of entries) {
    if (projectBody !== undefined) project.set(rel, projectBody)
    if (targetSide.kind === 'other') target.set(rel, targetSide.body)
    else if (targetSide.kind === 'same' && projectBody !== undefined) target.set(rel, projectBody)
  }
  return { changeId: `ApexClass:${name}`, project, target }
}

/** A gateway whose only working method is `retrieve`, which writes the given target files. */
function targetGateway(targets: Map<string, Map<string, string>>): OrgGateway {
  const unused = async (): Promise<never> => {
    throw new Error('not used')
  }
  return {
    mode: 'cli',
    listOrgs: unused,
    listChanges: unused,
    startValidation: unused,
    startDeploy: unused,
    quickDeploy: unused,
    report: unused,
    cancel: unused,
    async retrieve(_org, changeIds, outputDir): Promise<RetrieveResult> {
      const result: RetrieveResult = { files: [], problems: [] }
      for (const changeId of changeIds) {
        const [type, fullName] = changeId.split(':')
        for (const [fileName, body] of targets.get(changeId) ?? []) {
          const file = path.join(outputDir, ...fileName.split('/'))
          await mkdir(path.dirname(file), { recursive: true })
          await writeFile(file, body, 'utf8')
          result.files.push({ changeId, type, fullName, fileName })
        }
      }
      return result
    },
  }
}

describe('Property 8: project-source comparison matches the shared comparison', () => {
  it('gives the same status and per-file result as compareChange on the project and target files', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(changeSpec, { minLength: 1, maxLength: 4 }), async (specs) => {
        const dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-p8-'))
        try {
          const projectRoot = path.join(dataDir, 'project')
          const built = specs.map(build)
          for (const [index, change] of built.entries()) {
            const pkg = PACKAGE_DIRS[specs[index].pkg].path
            for (const [rel, body] of change.project) {
              const file = path.join(projectRoot, pkg, ...rel.split('/'))
              await mkdir(path.dirname(file), { recursive: true })
              await writeFile(file, body, 'utf8')
            }
          }

          const gateway = targetGateway(new Map(built.map((change) => [change.changeId, change.target])))
          const results = await compareChanges(
            { sourceOrg: 'unused', targetOrg: 'tgt', changeIds: built.map((change) => change.changeId) },
            {
              gateway,
              dataDir,
              uuid: () => UUID,
              source: (changeIds) => readProjectChangeFiles(projectRoot, PACKAGE_DIRS, changeIds),
            },
          )

          expect(results).toHaveLength(built.length)
          for (const [index, change] of built.entries()) {
            const expected = compareChange(change.project, change.target)
            const { status, files } = results[index]
            expect(results[index].changeId).toBe(change.changeId)
            expect({ status, files }).toEqual(expected)
          }
        } finally {
          await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
        }
      }),
      { numRuns: 100 },
    )
    // 100 runs of real file I/O: a few seconds alone, but over 120 s under full-suite load on Windows.
  }, 600_000)
})

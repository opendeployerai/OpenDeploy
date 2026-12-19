/**
 * Feature: compare-retrieve-errors, Property 5: The Project_Root is never written
 *
 * Preservation test (passes on the unfixed code and must keep passing after the fix).
 * For all Project_Retrieves of generated Change sets, on either side of the Windows command
 * line budget, run against a fake runner, the file listing and contents of the Project_Root
 * are the same after the call as before, apart from the files the fake retrieve writes.
 * Every `--manifest` path the gateway passes is inside the staging root, and its
 * Staging_Project folder is gone after the call.
 *
 * On the unfixed code no `--manifest` is passed for `changes` selections, so the manifest
 * checks hold vacuously. After task 4.6 the over-budget selections take the Manifest_Fallback
 * and the same property checks where the manifest lives and that it is cleaned up.
 *
 * **Validates: Requirements 3.5, 3.6, 2.2**
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { CliCommand, CliResult } from './cli-runner'
import { CliOrgGateway } from './cli-gateway'
import { memoryOrgDetailService } from '../org-details/testing'

type RetrieveObservation = {
  cwd: string | undefined
  /** Absolute paths the fake retrieve wrote. */
  written: string[]
  /** The `--manifest` argument, if any. */
  manifest: string | undefined
  /** Whether the manifest file existed when the command ran. */
  manifestExisted: boolean
}

const observations: RetrieveObservation[] = []

// Fake runner: answers `org list`, and for `project retrieve start` writes source files under
// the working directory (as a real retrieve into the Project_Root would) and records any manifest.
vi.mock('./cli-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./cli-runner')>()
  const fs = await import('node:fs')
  const p = await import('node:path')
  return {
    ...actual,
    runSf: vi.fn(async (command: CliCommand): Promise<CliResult<unknown>> => {
      if (command.args[0] === 'org' && command.args[1] === 'list') {
        return {
          ok: true,
          warnings: [],
          result: { nonScratchOrgs: [{ username: 'dev@example.com', alias: 'dev', orgId: '00D000000000001' }] },
        }
      }
      const index = command.args.indexOf('--manifest')
      const manifest = index >= 0 ? command.args[index + 1] : undefined
      const written: string[] = []
      if (command.cwd) {
        const folder = p.join(command.cwd, 'force-app', 'main', 'default', 'retrieved')
        fs.mkdirSync(folder, { recursive: true })
        const file = p.join(folder, `Retrieved_${observations.length}.flow-meta.xml`)
        fs.writeFileSync(file, '<Flow/>')
        written.push(p.resolve(file))
      }
      observations.push({
        cwd: command.cwd,
        written,
        manifest,
        manifestExisted: manifest !== undefined && fs.existsSync(manifest),
      })
      return { ok: true, warnings: [], result: { files: [], fileProperties: [], messages: [] } }
    }),
  }
})

/* ---------------------------------------------------------- generators */

/** `count` distinct valid ids with full names of about `nameLength` characters. */
function manyIds(count: number, nameLength: number): string[] {
  const pad = 'X'.repeat(Math.max(0, nameLength - 12))
  return Array.from({ length: count }, (_, i) => `CustomField:Account.${pad}F${i}__c`)
}

/** Short selections stay far under the 24,000 budget; long ones go well over it. */
const selectionArb = fc.oneof(
  fc.record({ count: fc.integer({ min: 1, max: 50 }), nameLength: fc.integer({ min: 12, max: 60 }) }),
  fc.record({ count: fc.integer({ min: 700, max: 1200 }), nameLength: fc.integer({ min: 30, max: 80 }) }),
)

const segmentArb = fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/)
/** Pre-existing files of the Project_Root: relative paths and contents. */
const projectFilesArb = fc.uniqueArray(
  fc.tuple(fc.array(segmentArb, { minLength: 1, maxLength: 3 }), fc.string({ maxLength: 40 })),
  { minLength: 0, maxLength: 8, selector: ([segments]) => segments.join('/').toLowerCase() },
)

/* ---------------------------------------------------------------- helpers */

/** Every file under `root` mapped to its contents, keyed by relative path. */
async function snapshot(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>()
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else files.set(path.relative(root, full), await readFile(full, 'utf8'))
    }
  }
  await walk(root)
  return files
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/* ---------------------------------------------------------------- setup */

let workDir: string
let stagingRoot: string

beforeAll(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-root-'))
  stagingRoot = path.join(workDir, 'staging')
  await mkdir(stagingRoot, { recursive: true })
})

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true })
})

const windowsGateway = () =>
  new CliOrgGateway({ stagingRoot, platform: 'win32', orgDetails: memoryOrgDetailService() })

let run = 0

describe('Feature: compare-retrieve-errors, Property 5: The Project_Root is never written', () => {
  it('a changes Project_Retrieve leaves the Project_Root untouched apart from retrieved files', async () => {
    await fc.assert(
      fc.asyncProperty(selectionArb, projectFilesArb, async ({ count, nameLength }, seedFiles) => {
        const projectRoot = path.join(workDir, `project-${run++}`)
        await mkdir(projectRoot, { recursive: true })
        await writeFile(path.join(projectRoot, 'sfdx-project.json'), '{"packageDirectories":[{"path":"force-app"}]}')
        for (const [segments, contents] of seedFiles) {
          const file = path.join(projectRoot, 'seed', ...segments) + '.txt'
          await mkdir(path.dirname(file), { recursive: true })
          await writeFile(file, contents)
        }
        const before = await snapshot(projectRoot)
        const stagingBefore = (await readdir(stagingRoot)).sort()

        observations.length = 0
        await windowsGateway().retrieveToProject({
          org: 'dev',
          projectRoot,
          defaultPackageDir: 'force-app',
          selection: { kind: 'changes', changeIds: manyIds(count, nameLength) },
        })

        expect(observations).toHaveLength(1)
        const [observed] = observations
        // The CLI still runs in the Project_Root (3.5).
        expect(path.resolve(observed.cwd!)).toBe(path.resolve(projectRoot))

        // Same listing and contents, apart from what the fake retrieve wrote (3.5).
        const after = await snapshot(projectRoot)
        for (const file of observed.written) after.delete(path.relative(projectRoot, file))
        expect(after).toEqual(before)

        if (observed.manifest !== undefined) {
          // The generated manifest lives in a Staging_Project, outside the Project_Root (2.2, 3.6).
          expect(observed.manifestExisted).toBe(true)
          expect(isInside(stagingRoot, observed.manifest)).toBe(true)
          expect(isInside(projectRoot, observed.manifest)).toBe(false)
          const stagingProject = path.join(stagingRoot, path.relative(stagingRoot, observed.manifest).split(path.sep)[0])
          expect(existsSync(stagingProject)).toBe(false)
        }
        // No Staging_Project is left behind (3.6).
        expect((await readdir(stagingRoot)).sort()).toEqual(stagingBefore)

        await rm(projectRoot, { recursive: true, force: true })
      }),
      { numRuns: 100 },
    )
    // 100 runs of real file I/O: ~5 s alone, but over 60 s under full-suite load on Windows.
  }, 300_000)
})

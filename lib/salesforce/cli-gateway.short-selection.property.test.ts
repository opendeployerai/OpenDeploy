/**
 * Feature: compare-retrieve-errors, Property 3: Short selections keep their arguments
 *
 * Preservation test (passes on the unfixed code and must keep passing after the fix).
 * For all sets of valid Change ids whose `--metadata` form fits the Windows command line
 * budget, `retrieve` and `retrieveToProject` call the runner with exactly the argument list
 * the unfixed code builds. `types` and user `manifest` selections are unchanged for all inputs.
 *
 * **Validates: Requirements 3.1, 3.7**
 */

import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { CliCommand, CliResult } from './cli-runner'
import { CliOrgGateway } from './cli-gateway'
import { SUPPORTED_METADATA_TYPES } from './metadata-types'
import { memoryOrgDetailService } from '../org-details/testing'

const calls: CliCommand[] = []

// Fake runner: records each command and answers without spawning a process.
vi.mock('./cli-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./cli-runner')>()
  return {
    ...actual,
    runSf: vi.fn(async (command: CliCommand): Promise<CliResult<unknown>> => {
      calls.push(command)
      if (command.args[0] === 'org' && command.args[1] === 'list') {
        return {
          ok: true,
          warnings: [],
          result: { nonScratchOrgs: [{ username: 'dev@example.com', alias: 'dev', orgId: '00D000000000001' }] },
        }
      }
      return { ok: true, warnings: [], result: { files: [], fileProperties: [], messages: [] } }
    }),
  }
})

/* ---------------------------------------------- reference (unfixed) builders */

/** Copy of the unfixed `retrieve` argument list. */
function referenceRetrieveArgs(target: string, changeIds: string[], dir: string): string[] {
  const ids = [...new Set(changeIds)]
  return ['project', 'retrieve', 'start', '--target-org', target, ...ids.flatMap((id) => ['--metadata', id]), '--output-dir', dir]
}

type Selection =
  | { kind: 'changes'; changeIds: string[] }
  | { kind: 'types'; metadataTypes: string[] }
  | { kind: 'manifest'; manifestPath: string }

/** Copy of the unfixed `buildProjectRetrieveArgs`. */
function referenceProjectRetrieveArgs(target: string, selection: Selection, manifest?: string): string[] {
  const base = ['project', 'retrieve', 'start', '--target-org', target]
  switch (selection.kind) {
    case 'changes':
      return [...base, ...[...new Set(selection.changeIds)].flatMap((id) => ['--metadata', id])]
    case 'types':
      return [...base, ...[...new Set(selection.metadataTypes)].flatMap((type) => ['--metadata', type])]
    case 'manifest':
      return [...base, '--manifest', manifest!]
  }
}

/* ------------------------------------------------------------- budget */

const WINDOWS_BUDGET = 24_000
/** Pessimistic length of `[executable, ...prefixArgs]` (node path plus run.js path). */
const LOCATION_ALLOWANCE = 1_000

/** Same measure as the design's `commandLineLength`: each part plus quotes and a separator. */
function commandLineLength(parts: readonly string[]): number {
  return parts.reduce((sum, part) => sum + part.length + 3, 0)
}

function fitsWindowsBudget(args: readonly string[]): boolean {
  return LOCATION_ALLOWANCE + commandLineLength([...args, '--json']) <= WINDOWS_BUDGET
}

/* ---------------------------------------------------------- generators */

const typeArb = fc.constantFrom(...SUPPORTED_METADATA_TYPES)
const fullNameArb = fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_.\/-]{0,59}$/)
const changeIdArb = fc.tuple(typeArb, fullNameArb).map(([type, name]) => `${type}:${name}`)
/** Up to 150 ids of at most ~90 characters: always well inside the 24,000 budget. */
const shortSelectionArb = fc.array(changeIdArb, { minLength: 1, maxLength: 150 })
const orgArb = fc.constantFrom('dev', 'dev@example.com')

/* ---------------------------------------------------------------- setup */

let workDir: string
let stagingRoot: string
let projectRoot: string

beforeAll(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-preserve-'))
  stagingRoot = path.join(workDir, 'staging')
  projectRoot = path.join(workDir, 'project')
  await mkdir(stagingRoot, { recursive: true })
  await mkdir(path.join(projectRoot, 'manifest'), { recursive: true })
})

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true })
})

const windowsGateway = () =>
  new CliOrgGateway({ stagingRoot, platform: 'win32', orgDetails: memoryOrgDetailService() })

function retrieveCall(): CliCommand {
  const call = calls.find((c) => c.args[0] === 'project' && c.args[1] === 'retrieve')
  if (!call) throw new Error('No `project retrieve start` command was run.')
  return call
}

describe('Feature: compare-retrieve-errors, Property 3: Short selections keep their arguments', () => {
  it('retrieve passes the same --metadata argument list as the unfixed code', async () => {
    await fc.assert(
      fc.asyncProperty(orgArb, shortSelectionArb, async (org, ids) => {
        const project = path.join(stagingRoot, randomUUID())
        const outputDir = path.join(project, 'source')
        const expected = referenceRetrieveArgs(org, ids, path.resolve(outputDir))
        fc.pre(fitsWindowsBudget(expected))
        calls.length = 0
        await windowsGateway().retrieve(org, ids, outputDir)
        const call = retrieveCall()
        expect(call.args).toEqual(expected)
        expect(path.resolve(call.cwd!)).toBe(path.resolve(project))
      }),
      { numRuns: 100 },
    )
  })

  it('retrieveToProject with a changes selection passes the same argument list as the unfixed code', async () => {
    await fc.assert(
      fc.asyncProperty(orgArb, shortSelectionArb, async (org, ids) => {
        const selection: Selection = { kind: 'changes', changeIds: ids }
        const expected = referenceProjectRetrieveArgs(org, selection)
        fc.pre(fitsWindowsBudget(expected))
        calls.length = 0
        await windowsGateway().retrieveToProject({ org, projectRoot, defaultPackageDir: 'force-app', selection })
        const call = retrieveCall()
        expect(call.args).toEqual(expected)
        expect(path.resolve(call.cwd!)).toBe(path.resolve(projectRoot))
      }),
      { numRuns: 100 },
    )
  })

  it('retrieveToProject with a types selection is unchanged for all inputs', async () => {
    await fc.assert(
      fc.asyncProperty(orgArb, fc.array(typeArb, { minLength: 1, maxLength: 40 }), async (org, metadataTypes) => {
        const selection: Selection = { kind: 'types', metadataTypes }
        calls.length = 0
        await windowsGateway().retrieveToProject({ org, projectRoot, defaultPackageDir: 'force-app', selection })
        expect(retrieveCall().args).toEqual(referenceProjectRetrieveArgs(org, selection))
      }),
      { numRuns: 100 },
    )
  })

  it('retrieveToProject with a user manifest selection is unchanged for all inputs', async () => {
    await fc.assert(
      fc.asyncProperty(orgArb, fc.stringMatching(/^[A-Za-z0-9_-]{1,30}$/), async (org, name) => {
        const relative = path.join('manifest', `${name}.xml`)
        const absolute = path.join(projectRoot, relative)
        await writeFile(absolute, '<Package/>')
        const selection: Selection = { kind: 'manifest', manifestPath: relative }
        calls.length = 0
        await windowsGateway().retrieveToProject({ org, projectRoot, defaultPackageDir: 'force-app', selection })
        const call = retrieveCall()
        const manifestArg = call.args[call.args.indexOf('--manifest') + 1]
        // The unfixed gateway passes the manifest as its absolute path inside the Project_Root.
        expect([path.resolve(absolute), await realpath(absolute)]).toContain(manifestArg)
        expect(call.args).toEqual(referenceProjectRetrieveArgs(org, selection, manifestArg))
      }),
      { numRuns: 100 },
    )
  })
})

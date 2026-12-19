/**
 * Feature: compare-retrieve-errors, Property 1: The command line stays within the budget
 *
 * For all sets of valid Change ids (1 to 5,000, full names up to 200 characters), executable
 * paths, and platforms, the argument list the gateway passes to `runSf` keeps the full command
 * line (`[executable, ...prefixArgs, ...args, '--json']`) within the platform's
 * Command_Line_Budget. The gateway uses `--manifest` if and only if the `--metadata` form would
 * exceed that budget. `changeSelectionArgs` is private, so it is exercised through `retrieve`
 * and `retrieveToProject` with a fake runner.
 *
 * **Validates: Requirements 2.1, 2.2**
 */

import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { METADATA_ID } from './args'
import type { SfLocation } from './cli-locate'
import type { CliCommand, CliResult } from './cli-runner'
import { CliOrgGateway } from './cli-gateway'
import { COMMAND_LINE_BUDGET, commandLineLength } from './command-line'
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

/* ---------------------------------------------------------- generators */

const TYPES = ['CustomField', 'Flow', 'ApexClass', 'Layout', 'Report', 'CustomObject', 'PermissionSet']

/** Characters a full name may contain after its first character (see METADATA_ID). */
const stemArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_./-]{0,40}$/)

/**
 * `count` distinct valid ids. Each full name is the stem repeated and cut so that, with a
 * unique `_<index>` suffix, it is at most `maxNameLength` characters.
 */
const idsArb = fc
  .record({
    // Size biasing: most runs stay small, some cross the Windows budget, some go to 5,000.
    count: fc.oneof(
      { weight: 3, arbitrary: fc.integer({ min: 1, max: 150 }) },
      { weight: 3, arbitrary: fc.integer({ min: 150, max: 1500 }) },
      { weight: 1, arbitrary: fc.integer({ min: 1500, max: 5000 }) },
    ),
    maxNameLength: fc.integer({ min: 6, max: 200 }),
    stem: stemArb,
    lengths: fc.array(fc.nat(), { minLength: 1, maxLength: 16 }),
    types: fc.array(fc.constantFrom(...TYPES), { minLength: 1, maxLength: 4 }),
  })
  .map(({ count, maxNameLength, stem, lengths, types }) => {
    const long = stem.repeat(Math.ceil(200 / stem.length))
    return Array.from({ length: count }, (_, i) => {
      const suffix = `_${i}`
      const room = Math.max(1, maxNameLength - suffix.length)
      const length = 1 + (lengths[i % lengths.length] % room)
      return `${types[i % types.length]}:${long.slice(0, length)}${suffix}`
    })
  })

/** Executable paths and prefix arguments of realistic length (Windows MAX_PATH is 260). */
const pathArb = fc.string({ minLength: 1, maxLength: 260 })
const locationArb: fc.Arbitrary<SfLocation> = fc.record({
  executable: pathArb,
  prefixArgs: fc.array(pathArb, { maxLength: 2 }),
})

const platformArb = fc.constantFrom<NodeJS.Platform>('win32', 'linux', 'darwin')

/* ---------------------------------------------------------------- helpers */

const budgetOf = (platform: NodeJS.Platform) => (platform === 'win32' ? COMMAND_LINE_BUDGET.win32 : COMMAND_LINE_BUDGET.other)

const fullLine = (location: SfLocation, args: readonly string[]) => [location.executable, ...location.prefixArgs, ...args, '--json']

function retrieveCall(): CliCommand {
  const call = calls.find((c) => c.args[0] === 'project' && c.args[1] === 'retrieve')
  if (!call) throw new Error('No `project retrieve start` command was run.')
  return call
}

/** Checks the budget and the iff for one captured argument list against its `--metadata` form. */
function expectWithinBudget(args: readonly string[], metadataForm: readonly string[], location: SfLocation, platform: NodeJS.Platform) {
  const budget = budgetOf(platform)
  const overBudget = commandLineLength(fullLine(location, metadataForm)) > budget
  const usesManifest = args.includes('--manifest')
  expect(commandLineLength(fullLine(location, args))).toBeLessThanOrEqual(budget)
  expect(usesManifest).toBe(overBudget)
  if (usesManifest) expect(args.includes('--metadata')).toBe(false)
  else expect(args).toEqual(metadataForm)
}

/* ---------------------------------------------------------------- setup */

let workDir: string
let stagingRoot: string
let projectRoot: string

beforeAll(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-budget-'))
  stagingRoot = path.join(workDir, 'staging')
  projectRoot = path.join(workDir, 'project')
  await mkdir(stagingRoot, { recursive: true })
  await mkdir(projectRoot, { recursive: true })
})

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true })
})

describe('Feature: compare-retrieve-errors, Property 1: The command line stays within the budget', () => {
  it('the generator only produces valid, distinct ids within the stated sizes', () => {
    fc.assert(
      fc.property(idsArb, (ids) => {
        expect(ids.length).toBeGreaterThanOrEqual(1)
        expect(ids.length).toBeLessThanOrEqual(5000)
        expect(new Set(ids).size).toBe(ids.length)
        for (const id of ids) {
          expect(id).toMatch(METADATA_ID)
          expect(id.slice(id.indexOf(':') + 1).length).toBeLessThanOrEqual(200)
        }
      }),
      { numRuns: 50 },
    )
  })

  it('retrieve and retrieveToProject stay within the budget and use --manifest only when needed', async () => {
    await fc.assert(
      fc.asyncProperty(idsArb, locationArb, platformArb, async (ids, sfLocation, platform) => {
        const gateway = new CliOrgGateway({ stagingRoot, platform, sfLocation, orgDetails: memoryOrgDetailService() })
        const baseOf = (args: readonly string[]) => {
          expect(args.slice(0, 4)).toEqual(['project', 'retrieve', 'start', '--target-org'])
          return args.slice(0, 5)
        }
        const metadata = ids.flatMap((id) => ['--metadata', id])

        // retrieve: the --metadata form ends with --output-dir.
        const project = path.join(stagingRoot, randomUUID())
        const outputDir = path.join(project, 'source')
        try {
          calls.length = 0
          await gateway.retrieve('dev', ids, outputDir)
          const args = retrieveCall().args
          const dirIndex = args.indexOf('--output-dir')
          expect(dirIndex).toBeGreaterThan(0)
          const tail = args.slice(dirIndex, dirIndex + 2)
          expectWithinBudget(args, [...baseOf(args), ...metadata, ...tail], sfLocation, platform)
        } finally {
          await rm(project, { recursive: true, force: true })
        }

        // retrieveToProject: the --metadata form has no tail.
        calls.length = 0
        await gateway.retrieveToProject({
          org: 'dev',
          projectRoot,
          defaultPackageDir: 'force-app',
          selection: { kind: 'changes', changeIds: ids },
        })
        const projectArgs = retrieveCall().args
        expectWithinBudget(projectArgs, [...baseOf(projectArgs), ...metadata], sfLocation, platform)
      }),
      { numRuns: 100 },
    )
  }, 120_000)
})

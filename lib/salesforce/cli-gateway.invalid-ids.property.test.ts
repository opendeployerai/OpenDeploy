/**
 * Feature: compare-retrieve-errors, Property 6: Invalid ids are still rejected first
 *
 * Preservation test (passes on the unfixed code and must keep passing after the fix).
 * For all id lists that contain at least one string that is not a valid `Type:FullName`
 * id, `retrieve` and `retrieveToProject` throw `InvalidGatewayArgumentError` without
 * calling the runner or writing a manifest. Lists run from a few ids to ~1,500, so on
 * the forced Windows budget they fall on both sides of the Manifest_Fallback threshold.
 *
 * **Validates: Requirements 3.3**
 */

import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { METADATA_ID } from './args'
import type { CliCommand, CliResult } from './cli-runner'
import { CliOrgGateway, InvalidGatewayArgumentError } from './cli-gateway'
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

/* ---------------------------------------------------------- generators */

const typeArb = fc.constantFrom(...SUPPORTED_METADATA_TYPES)
const fullNameArb = fc.stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_.\/-]{0,59}$/)
const validIdArb = fc.tuple(typeArb, fullNameArb).map(([type, name]) => `${type}:${name}`)

/** Strings that are not valid `Type:FullName` ids: known-bad shapes plus random strings. */
const invalidIdArb = fc.oneof(
  fc.constantFrom(
    '',
    'Account',
    ':Account',
    'ApexClass:',
    '--metadata',
    'ApexClass:-rf',
    'ApexClass:--target-org',
    'Apex Class:Foo',
    'ApexClass:Foo Bar',
    'ApexClass:Foo;rm -rf /',
    'ApexClass:Foo&Bar',
    'ApexClass:Foo:Bar',
    '1Type:Foo',
    'ApexClass:Foo\0',
    'ApexClass:Foo\nBar',
    'ApexClass:"Foo"',
  ),
  fc.tuple(typeArb, fc.string({ minLength: 1, maxLength: 30 })).map(([type, name]) => `${type}:${name}`),
  fc.string({ maxLength: 40 }),
).filter((s) => !METADATA_ID.test(s))

/** A list of valid ids (0 to 1,500) with one to three invalid ids inserted at random positions. */
const mixedListArb = fc
  .tuple(
    fc.array(validIdArb, { minLength: 0, maxLength: 1500 }),
    fc.array(fc.tuple(invalidIdArb, fc.nat()), { minLength: 1, maxLength: 3 }),
  )
  .map(([valid, invalid]) => {
    const ids = [...valid]
    for (const [bad, at] of invalid) ids.splice(at % (ids.length + 1), 0, bad)
    return ids
  })

const orgArb = fc.constantFrom('dev', 'dev@example.com')

/* ---------------------------------------------------------------- setup */

let workDir: string
let stagingRoot: string
let projectRoot: string

beforeAll(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-invalid-ids-'))
  stagingRoot = path.join(workDir, 'staging')
  projectRoot = path.join(workDir, 'project')
  await mkdir(stagingRoot, { recursive: true })
  await mkdir(projectRoot, { recursive: true })
})

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true })
})

const windowsGateway = () =>
  new CliOrgGateway({ stagingRoot, platform: 'win32', orgDetails: memoryOrgDetailService() })

/** Every file and folder under `dir`, relative to it. */
async function listTree(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true })
  return entries.map(String).sort()
}

async function expectNothingWritten(before: string[]): Promise<void> {
  const after = await listTree(workDir)
  expect(after).toEqual(before)
  expect(after.filter((p) => p.toLowerCase().endsWith('.xml') || p.split(/[\\/]/).includes('manifests'))).toEqual([])
}

describe('Feature: compare-retrieve-errors, Property 6: Invalid ids are still rejected first', () => {
  it('retrieve throws InvalidGatewayArgumentError without running a command or writing a manifest', async () => {
    await fc.assert(
      fc.asyncProperty(orgArb, mixedListArb, async (org, ids) => {
        const before = await listTree(workDir)
        calls.length = 0
        const outputDir = path.join(stagingRoot, randomUUID(), 'source')
        const error = await windowsGateway()
          .retrieve(org, ids, outputDir)
          .then(() => null, (e: unknown) => e)
        expect(error).toBeInstanceOf(InvalidGatewayArgumentError)
        expect((error as InvalidGatewayArgumentError).argument).toBe('changeIds')
        expect(calls).toEqual([])
        await expectNothingWritten(before)
      }),
      { numRuns: 100 },
    )
  })

  it('retrieveToProject with a changes selection throws InvalidGatewayArgumentError without running a command or writing a manifest', async () => {
    await fc.assert(
      fc.asyncProperty(orgArb, mixedListArb, async (org, changeIds) => {
        const before = await listTree(workDir)
        calls.length = 0
        const error = await windowsGateway()
          .retrieveToProject({ org, projectRoot, defaultPackageDir: 'force-app', selection: { kind: 'changes', changeIds } })
          .then(() => null, (e: unknown) => e)
        expect(error).toBeInstanceOf(InvalidGatewayArgumentError)
        expect((error as InvalidGatewayArgumentError).argument).toBe('changeIds')
        expect(calls).toEqual([])
        await expectNothingWritten(before)
      }),
      { numRuns: 100 },
    )
  })
})

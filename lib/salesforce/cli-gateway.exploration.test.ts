/**
 * Bug condition exploration (compare-retrieve-errors, task 1.1).
 *
 * A retrieve of many Changes must not pass one `--metadata` pair per Change,
 * because on Windows the command line then exceeds the 32,767 character limit
 * and `spawn` fails with ENAMETOOLONG. Once the command line would go over the
 * budget, the gateway must pass a generated manifest with `--manifest` instead.
 *
 * These tests are expected to FAIL on the unfixed code: it passes 2,000
 * `--metadata` arguments for 1,000 Changes.
 *
 * _Bugfix: 1.1, 1.2, 2.1, 2.2_
 */

import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CliCommand, CliResult } from './cli-runner'
import { CliOrgGateway } from './cli-gateway'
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

/** `count` distinct valid `Type:FullName` ids, with full names of about `nameLength` characters. */
function manyIds(count: number, nameLength: number): string[] {
  const pad = 'X'.repeat(Math.max(0, nameLength - 12))
  return Array.from({ length: count }, (_, i) => `CustomField:Account.${pad}F${i}__c`)
}

let workDir: string
let stagingRoot: string
let projectRoot: string

beforeEach(async () => {
  calls.length = 0
  workDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-explore-'))
  stagingRoot = path.join(workDir, 'staging')
  projectRoot = path.join(workDir, 'project')
  await mkdir(stagingRoot, { recursive: true })
  await mkdir(projectRoot, { recursive: true })
  return () => rm(workDir, { recursive: true, force: true })
})

const windowsGateway = () =>
  new CliOrgGateway({ stagingRoot, platform: 'win32', orgDetails: memoryOrgDetailService() })

function retrieveCall(): CliCommand {
  const call = calls.find((c) => c.args[0] === 'project' && c.args[1] === 'retrieve')
  if (!call) throw new Error('No `project retrieve start` command was run.')
  return call
}

function expectManifestArgs(args: readonly string[]): void {
  const metadataCount = args.filter((a) => a === '--metadata').length
  expect({ metadataCount, hasManifest: args.includes('--manifest') }).toEqual({ metadataCount: 0, hasManifest: true })
}

describe('Feature: compare-retrieve-errors, bug condition 1.1/1.2: long selections on Windows', () => {
  it('retrieve with 1,000 Changes passes a manifest instead of --metadata pairs', async () => {
    const outputDir = path.join(stagingRoot, randomUUID(), 'source')
    await windowsGateway().retrieve('dev', manyIds(1000, 40), outputDir)
    expectManifestArgs(retrieveCall().args)
  })

  it('retrieveToProject with 1,000 Changes passes a manifest instead of --metadata pairs', async () => {
    await windowsGateway().retrieveToProject({
      org: 'dev',
      projectRoot,
      defaultPackageDir: 'force-app',
      selection: { kind: 'changes', changeIds: manyIds(1000, 40) },
    })
    expectManifestArgs(retrieveCall().args)
  })

  it('any selection of 1,000 or more Changes uses a manifest for both methods', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1000, max: 1500 }), fc.integer({ min: 20, max: 80 }), async (count, nameLength) => {
        const ids = manyIds(count, nameLength)
        calls.length = 0
        await windowsGateway().retrieve('dev', ids, path.join(stagingRoot, randomUUID(), 'source'))
        expectManifestArgs(retrieveCall().args)
        calls.length = 0
        await windowsGateway().retrieveToProject({ org: 'dev', projectRoot, defaultPackageDir: 'force-app', selection: { kind: 'changes', changeIds: ids } })
        expectManifestArgs(retrieveCall().args)
      }),
      { numRuns: 20 },
    )
  })
})

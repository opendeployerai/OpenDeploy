/**
 * Integration tests for the compare-retrieve-errors fix (task 5.2).
 *
 * A fake Salesforce CLI stands in for `runSf`. Like current CLI versions, it rejects a retrieve
 * when a package directory declared in `<cwd>/sfdx-project.json` is missing (Bugfix 1.4). For a
 * retrieve it reads the requested ids from the `--metadata` pairs or from the `--manifest`
 * package.xml, writes one file per id into `--output-dir`, and answers with `files` entries the
 * way `sf project retrieve start --json` does.
 *
 * _Bugfix: 2.1, 2.4, 3.2, 3.6_
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as sourceRoute from '@/app/api/environments/[id]/changes/[changeId]/source/route'
import { resetConfigForTests } from '@/lib/config'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import type { NewEnvironment } from '@/lib/storage/types'
import { CliOrgGateway } from './cli-gateway'
import type { CliCommand, CliResult } from './cli-runner'
import { compareChanges, COULD_NOT_COMPARE_LABEL } from './compare'
import { setOrgGatewayForTests } from './index'
import { parsePackageXml } from './manifest'
import { memoryOrgDetailService } from '../org-details/testing'

const SOURCE = 'source@example.com'
const TARGET = 'target@example.com'

const MISSING_PACKAGE_DIR = (dir: string) =>
  `The path "${dir}", specified in sfdx-project.json, does not exist. Be sure this directory is included in your project root.`

/** Shared state between the tests and the fake CLI below. */
const fake = {
  calls: [] as CliCommand[],
  /** Every manifest path a retrieve was given. */
  manifests: [] as string[],
  /** When set, a retrieve against this org throws instead of answering. */
  throwFor: null as string | null,
}

function argValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}

/** Fails like current CLI versions when a declared package directory is missing in `cwd`. */
async function missingPackageDir(cwd: string | undefined): Promise<string | null> {
  if (!cwd) return null
  const project = JSON.parse(await readFile(path.join(cwd, 'sfdx-project.json'), 'utf8')) as {
    packageDirectories: { path: string }[]
  }
  for (const pkg of project.packageDirectories) {
    const info = await stat(path.join(cwd, pkg.path)).catch(() => null)
    if (!info?.isDirectory()) return pkg.path
  }
  return null
}

/** The file a retrieve writes for one id, relative to the output folder. */
function fileFor(id: string): { relative: string; type: string; fullName: string } {
  const separator = id.indexOf(':')
  const type = id.slice(0, separator)
  const fullName = id.slice(separator + 1)
  if (type === 'Flow') return { relative: `flows/${fullName}.flow-meta.xml`, type, fullName }
  if (type === 'CustomField') {
    const [object, field] = fullName.split('.')
    return { relative: `objects/${object}/fields/${field}.field-meta.xml`, type, fullName }
  }
  return { relative: `${type}/${fullName.replace(/[\\/]/g, '_')}.xml`, type, fullName }
}

/** Source content differs from the target for ids whose number is even, so both statuses occur. */
function contentFor(org: string, id: string): string {
  const n = Number(/(\d+)/.exec(id)?.[1] ?? '1')
  const version = org === SOURCE && n % 2 === 0 ? 'v2' : 'v1'
  return `<item id="${id}">${version}</item>\n`
}

async function fakeRetrieve(command: CliCommand): Promise<CliResult<unknown>> {
  const org = argValue(command.args, '--target-org') ?? ''
  if (fake.throwFor === org) throw new Error(`The fake retrieve from ${org} failed.`)

  const missing = await missingPackageDir(command.cwd)
  if (missing !== null) {
    return { ok: false, error: { kind: 'command_failed', name: 'InvalidProjectWorkspaceError', message: MISSING_PACKAGE_DIR(missing) } }
  }

  let ids: string[] = []
  const manifest = argValue(command.args, '--manifest')
  if (manifest) {
    fake.manifests.push(manifest)
    ids = parsePackageXml(await readFile(manifest, 'utf8'))
  } else {
    command.args.forEach((arg, i) => {
      if (arg === '--metadata') ids.push(command.args[i + 1])
    })
  }

  const outputDir = argValue(command.args, '--output-dir') ?? command.cwd ?? ''
  const files = []
  for (const id of ids) {
    const { relative, type, fullName } = fileFor(id)
    const filePath = path.join(outputDir, ...relative.split('/'))
    await mkdir(path.dirname(filePath), { recursive: true })
    await writeFile(filePath, contentFor(org, id), 'utf8')
    files.push({ type, fullName, filePath, state: 'Changed' })
  }
  return { ok: true, warnings: [], result: { files, fileProperties: [], messages: [] } }
}

vi.mock('./cli-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./cli-runner')>()
  return {
    ...actual,
    runSf: vi.fn(async (command: CliCommand): Promise<CliResult<unknown>> => {
      fake.calls.push(command)
      if (command.args[0] === 'org' && command.args[1] === 'list') {
        return {
          ok: true,
          warnings: [],
          result: {
            nonScratchOrgs: [
              { username: SOURCE, alias: 'src', orgId: '00D000000000001', connectedStatus: 'Connected' },
              { username: TARGET, alias: 'tgt', orgId: '00D000000000002', connectedStatus: 'Connected' },
            ],
          },
        }
      }
      if (command.args[0] === 'project' && command.args[1] === 'retrieve') return fakeRetrieve(command)
      return { ok: false, error: { kind: 'command_failed', name: 'Unexpected', message: command.args.join(' ') } }
    }),
  }
})

/** Where `cli-locate` resolves the CLI on Windows: node.exe running the CLI's run.js. */
const WINDOWS_SF = {
  executable: 'C:\\Program Files\\sf\\client\\bin\\node.exe',
  prefixArgs: ['C:\\Program Files\\sf\\client\\bin\\run.js'],
}

function manyIds(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `CustomField:Account.Field${String(i).padStart(4, '0')}__c`)
}

function retrieveCalls(): CliCommand[] {
  return fake.calls.filter((c) => c.args[0] === 'project' && c.args[1] === 'retrieve')
}

let workDir: string
let stagingRoot: string

beforeEach(async () => {
  fake.calls.length = 0
  fake.manifests.length = 0
  fake.throwFor = null
  workDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-compare-fallback-'))
  stagingRoot = path.join(workDir, 'staging')
  await mkdir(stagingRoot, { recursive: true })
})

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const windowsGateway = () => new CliOrgGateway({ stagingRoot, platform: 'win32', sfLocation: WINDOWS_SF, orgDetails: memoryOrgDetailService() })

describe('Feature: compare-retrieve-errors, compareChanges with 800 Changes on the Windows budget', () => {
  it('retrieves both sides through a manifest and compares every Change', async () => {
    const ids = manyIds(800)
    const results = await compareChanges(
      { sourceOrg: SOURCE, targetOrg: TARGET, changeIds: ids },
      { gateway: windowsGateway(), stagingRoot },
    )

    // Both retrieves used the Manifest_Fallback, with every id in the manifest (2.1).
    const retrieves = retrieveCalls()
    expect(retrieves).toHaveLength(2)
    for (const call of retrieves) {
      expect(call.args).toContain('--manifest')
      expect(call.args).not.toContain('--metadata')
    }
    expect(fake.manifests).toHaveLength(2)

    // Every Change is compared, none is "Could not compare" (2.1, 2.4, 3.2).
    expect(results.map((r) => r.changeId)).toEqual(ids)
    const couldNot = results.filter((r) => r.status === 'could-not-compare')
    expect(couldNot, JSON.stringify(couldNot.slice(0, 3))).toEqual([])
    for (const [i, r] of results.entries()) {
      expect(r.status).toBe(i % 2 === 0 ? 'modified' : 'unchanged')
      expect(r.files.map((f) => f.path)).toEqual([fileFor(r.changeId).relative])
    }

    // The manifests and the comparison Staging_Project are gone (3.6).
    for (const manifest of fake.manifests) expect(existsSync(path.dirname(manifest))).toBe(false)
    expect(await readdir(stagingRoot)).toEqual([])
  }, 180_000)

  it('removes the manifests and the Staging_Project when the target retrieve throws', async () => {
    fake.throwFor = TARGET
    const ids = manyIds(800)
    const results = await compareChanges(
      { sourceOrg: SOURCE, targetOrg: TARGET, changeIds: ids },
      { gateway: windowsGateway(), stagingRoot },
    )

    expect(retrieveCalls()).toHaveLength(2)
    // The target's manifest was written before the fake retrieve threw.
    expect(retrieveCalls()[1].args).toContain('--manifest')
    expect(results.every((r) => r.status === 'could-not-compare')).toBe(true)
    expect(results[0]).toMatchObject({ message: `The fake retrieve from ${TARGET} failed.` })

    for (const call of retrieveCalls()) {
      const manifest = argValue(call.args, '--manifest')!
      expect(existsSync(path.dirname(manifest))).toBe(false)
    }
    expect(await readdir(stagingRoot)).toEqual([])
  }, 180_000)
})

describe('Feature: compare-retrieve-errors, change source route with a CLI that checks package directories', () => {
  let previousEnv: Record<string, string | undefined>
  let storage: MemoryStorage

  const env = (label: string, username: string): NewEnvironment => ({
    label,
    username,
    mode: 'cli',
    alias: null,
    orgType: 'sandbox',
    instanceUrl: null,
  })

  beforeEach(() => {
    previousEnv = {
      OPENDEPLOY_ORG_SOURCE: process.env.OPENDEPLOY_ORG_SOURCE,
      OPENDEPLOY_DATA_DIR: process.env.OPENDEPLOY_DATA_DIR,
    }
    process.env.OPENDEPLOY_ORG_SOURCE = 'cli'
    process.env.OPENDEPLOY_DATA_DIR = workDir
    resetConfigForTests()
    storage = new MemoryStorage()
    setStorageForTests(storage)
    // The route's default staging folder is `<dataDir>/staging`, the same `stagingRoot`.
    setOrgGatewayForTests(new CliOrgGateway({ stagingRoot, sfLocation: WINDOWS_SF, orgDetails: memoryOrgDetailService() }))
  })

  afterEach(() => {
    setOrgGatewayForTests(null)
    resetStorageForTests()
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    resetConfigForTests()
  })

  async function getSource(changeId: string) {
    const source = await storage.environments.create(env('Dev', SOURCE))
    const target = await storage.environments.create(env('QA', TARGET))
    const response = await sourceRoute.GET(
      new Request(`http://127.0.0.1:3000/api/environments/${source.id}/changes/${encodeURIComponent(changeId)}/source?target=${target.id}`),
      { params: Promise.resolve({ id: source.id, changeId: encodeURIComponent(changeId) }) },
    )
    return { status: response.status, body: await response.json() }
  }

  it('returns a comparison for one Flow', async () => {
    const changeId = 'Flow:Order_Approval2'
    const { status, body } = await getSource(changeId)

    expect(status).toBe(200)
    expect(body.comparison).toMatchObject({ changeId, type: 'Flow', fullName: 'Order_Approval2', status: 'modified' })
    expect(body.comparison.files.map((f: { path: string }) => f.path)).toEqual(['flows/Order_Approval2.flow-meta.xml'])
    expect(JSON.stringify(body)).not.toContain('sfdx-project.json')
    expect(JSON.stringify(body)).not.toContain(COULD_NOT_COMPARE_LABEL)

    // One Flow fits the budget, so the retrieves keep their `--metadata` form (3.1).
    for (const call of retrieveCalls()) expect(call.args).toEqual(expect.arrayContaining(['--metadata', changeId]))
    expect(fake.manifests).toEqual([])
    expect(await readdir(stagingRoot)).toEqual([])
  })

  it('removes the Staging_Project when the fake retrieve throws', async () => {
    fake.throwFor = SOURCE
    const { status, body } = await getSource('Flow:Order_Approval2')

    expect(status).toBe(200)
    expect(body.comparison).toMatchObject({ status: 'could-not-compare', message: `The fake retrieve from ${SOURCE} failed.` })
    expect(await readdir(stagingRoot)).toEqual([])
  })
})

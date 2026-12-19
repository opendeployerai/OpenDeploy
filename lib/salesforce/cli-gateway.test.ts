import { FRESHNESS_MS } from '../org-details/kinds'
import { memoryOrgDetailService } from '../org-details/testing'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { UnknownOrgError } from './args'
import {
  CliOrgGateway,
  InvalidGatewayArgumentError,
  ORG_NAMESPACE_QUERY,
  parseOrgList,
  SOURCE_MEMBER_QUERY,
} from './cli-gateway'
import { resetSfLocationForTests } from './cli-locate'
import { OrgGatewayError } from './gateway'
import { SUPPORTED_METADATA_TYPES } from './metadata-types'

// The gateway runs against test/fixtures/fake-sf-gateway.mjs, which answers
// each command line from a scenario built out of recorded, redacted CLI
// output in test/fixtures/sf-gateway/.
const FAKE_SF = path.resolve(__dirname, '../../test/fixtures/fake-sf-gateway.mjs')
const saved = {
  sfPath: process.env.OPENDEPLOY_SF_PATH,
  scenario: process.env.FAKE_SF_SCENARIO,
  log: process.env.FAKE_SF_LOG,
}

type Response = { fixture?: string; json?: unknown; exitCode?: number; delayMs?: number }
type LogRecord = { argv: string[]; cwd: string; start: number; end: number }

const ORG_LIST: Response = { fixture: 'org-list.json' }
const NOW = new Date('2026-05-04T17:00:00.000Z')

let workDir: string
let logDir: string
let root: string
let project: string

async function useScenario(scenario: Record<string, Response>): Promise<void> {
  const file = path.join(workDir, 'scenario.json')
  await writeFile(file, JSON.stringify({ 'org list': ORG_LIST, ...scenario }))
  process.env.FAKE_SF_SCENARIO = file
}

async function readLog(): Promise<LogRecord[]> {
  const names = await readdir(logDir)
  const records = await Promise.all(
    names.map(async (name) => JSON.parse(await readFile(path.join(logDir, name), 'utf8')) as LogRecord),
  )
  return records.sort((a, b) => a.start - b.start)
}

const commandsRun = async () => (await readLog()).map((r) => r.argv.filter((a) => !a.startsWith('-'))[0] + ' ' + r.argv[1])

beforeEach(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-gw-'))
  logDir = path.join(workDir, 'log')
  root = path.join(workDir, 'staging')
  project = path.join(root, randomUUID())
  await mkdir(logDir)
  await mkdir(project, { recursive: true })
  process.env.FAKE_SF_LOG = logDir
  process.env.OPENDEPLOY_SF_PATH = FAKE_SF
  resetConfigForTests()
  resetSfLocationForTests()
  return () => rm(workDir, { recursive: true, force: true })
})

afterAll(() => {
  for (const [key, value] of [
    ['OPENDEPLOY_SF_PATH', saved.sfPath],
    ['FAKE_SF_SCENARIO', saved.scenario],
    ['FAKE_SF_LOG', saved.log],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetConfigForTests()
  resetSfLocationForTests()
})

const gateway = () => new CliOrgGateway({ stagingRoot: root, orgDetails: memoryOrgDetailService() })

describe('listOrgs', () => {
  it('flattens every group and deduplicates by username', async () => {
    await useScenario({})
    const orgs = await gateway().listOrgs()

    expect(orgs).toEqual([
      {
        username: 'admin@acme.example',
        alias: 'acme-prod',
        orgId: '00D000000000001AAA',
        instanceUrl: 'https://acme.my.salesforce.com',
        isSandbox: false,
        isScratch: false,
        connectedStatus: 'Connected',
        isDevHub: true,
        isExpired: false,
        expirationDate: null,
      },
      {
        username: 'uat@acme.example.uat',
        alias: null,
        orgId: '00D000000000003AAA',
        instanceUrl: 'https://acme--uat.sandbox.my.salesforce.com',
        isSandbox: true,
        isScratch: false,
        connectedStatus: 'RefreshTokenAuthError',
        isDevHub: false,
        isExpired: false,
        expirationDate: null,
      },
      {
        username: 'dev@acme.example.sandbox',
        alias: 'acme-dev',
        orgId: '00D000000000002AAA',
        instanceUrl: 'https://acme--dev.sandbox.my.salesforce.com',
        isSandbox: true,
        isScratch: false,
        connectedStatus: 'Connected',
        isDevHub: false,
        isExpired: false,
        expirationDate: null,
      },
      {
        username: 'test-abc123@example.com',
        alias: 'feature-scratch',
        orgId: '00D000000000004AAA',
        instanceUrl: 'https://power-dream-1234-dev-ed.scratch.my.salesforce.com',
        isSandbox: false,
        isScratch: true,
        connectedStatus: 'Connected',
        isDevHub: false,
        isExpired: false,
        expirationDate: '2026-06-01',
      },
      {
        username: 'test-old999@example.com',
        alias: 'old-scratch',
        orgId: '00D000000000005AAA',
        instanceUrl: 'https://old-scratch-5678-dev-ed.scratch.my.salesforce.com',
        isSandbox: false,
        isScratch: true,
        connectedStatus: 'Expired',
        isDevHub: false,
        isExpired: true,
        expirationDate: '2026-04-01',
      },
    ])
    expect((await readLog())[0].argv).toEqual(['org', 'list', '--json'])
  })
})

describe('parseOrgList', () => {
  it('marks an org listed only under devHubs as a Dev Hub', () => {
    const [hub] = parseOrgList({
      nonScratchOrgs: [{ username: 'hub@acme.example', connectedStatus: 'Connected' }],
      devHubs: [{ username: 'hub@acme.example', connectedStatus: 'Connected' }],
    })
    expect(hub).toMatchObject({ username: 'hub@acme.example', isDevHub: true, isExpired: false })
  })

  it('treats a Deleted scratch org status as expired', () => {
    const [org] = parseOrgList({
      scratchOrgs: [{ username: 'gone@example.com', status: 'Deleted', expirationDate: '2026-01-02' }],
    })
    expect(org).toMatchObject({ isScratch: true, isExpired: true, expirationDate: '2026-01-02' })
  })

  it('keeps the instanceApiVersion when the CLI reports a plain API version', () => {
    const orgs = parseOrgList({
      nonScratchOrgs: [
        { username: 'a@example.com', instanceApiVersion: '62.0' },
        { username: 'b@example.com' },
        { username: 'c@example.com', instanceApiVersion: '62.0/../x' },
      ],
      devHubs: [{ username: 'b@example.com', instanceApiVersion: '61.0' }],
    })
    expect(orgs.map((o) => o.instanceApiVersion)).toEqual(['62.0', '61.0', undefined])
    expect('instanceApiVersion' in orgs[2]).toBe(false)
  })
})

describe('listChanges', () => {
  it('reads SourceMember and keeps the newest row per supported change', async () => {
    await useScenario({ 'data query': { fixture: 'source-member-query.json' } })
    const listing = await gateway().listChanges('acme-dev', { windowDays: 30, now: NOW })

    expect(listing.tracking).toBe(true)
    expect(listing.changes).toEqual([
      {
        id: 'ApexClass:AccountService',
        type: 'ApexClass',
        name: 'AccountService',
        modifiedBy: 'Grace Hopper',
        lastModified: '2026-05-03T09:30:00.000+0000',
        kind: 'changed',
        namespace: null,
        displayName: 'AccountService',
        installed: false,
      },
      {
        id: 'CustomField:Account.Region__c',
        type: 'CustomField',
        name: 'Account.Region__c',
        modifiedBy: 'Ada Lovelace',
        lastModified: '2026-05-02T08:00:00.000+0000',
        kind: 'changed',
        namespace: null,
        displayName: 'Account.Region__c',
        installed: false,
      },
      {
        id: 'ApexTrigger:LegacyTrigger',
        type: 'ApexTrigger',
        name: 'LegacyTrigger',
        modifiedBy: 'Grace Hopper',
        lastModified: '2026-05-02T12:00:00.000+0000',
        kind: 'deleted',
        namespace: null,
        displayName: 'LegacyTrigger',
        installed: false,
      },
      {
        id: 'LightningComponentBundle:accountCard',
        type: 'LightningComponentBundle',
        name: 'accountCard',
        modifiedBy: '',
        lastModified: '2026-05-04T15:45:00.000+0000',
        kind: 'changed',
        namespace: null,
        displayName: 'accountCard',
        installed: false,
      },
    ])
    const query = (await readLog()).find((r) => r.argv.includes(SOURCE_MEMBER_QUERY))
    expect(query?.argv).toEqual([
      'data', 'query', '--use-tooling-api', '--target-org', 'acme-dev', '--query', SOURCE_MEMBER_QUERY, '--json',
    ])
  })

  it('falls back to org list metadata when SourceMember is not supported, and caches that per org', async () => {
    await useScenario({
      'data query': { fixture: 'source-member-invalid-type.json' },
      'org list metadata ApexClass': { fixture: 'list-metadata-apexclass.json', delayMs: 150 },
      'org list metadata Flow': { fixture: 'list-metadata-flow.json', delayMs: 150 },
      'org list metadata': { json: { status: 0, result: [] }, delayMs: 150 },
    })
    const orgDetails = memoryOrgDetailService()
    const gw = new CliOrgGateway({ stagingRoot: root, orgDetails })
    const listing = await gw.listChanges('acme-prod', { windowDays: 30, now: NOW })

    expect(listing.tracking).toBe(false)
    expect((await orgDetails.peek('tracking_support', 'admin@acme.example', ''))?.value).toEqual({ supported: false })
    expect(listing.changes).toEqual([
      {
        id: 'ApexClass:AccountService',
        type: 'ApexClass',
        name: 'AccountService',
        modifiedBy: 'Grace Hopper',
        lastModified: '2026-05-03T09:30:00.000Z',
        kind: 'changed',
        namespace: null,
        displayName: 'AccountService',
        installed: false,
      },
      {
        id: 'Flow:Lead_Routing',
        type: 'Flow',
        name: 'Lead_Routing',
        modifiedBy: 'Ada Lovelace',
        lastModified: '2026-04-28T16:00:00.000Z',
        kind: 'changed',
        namespace: null,
        displayName: 'Lead_Routing',
        installed: false,
      },
    ])

    const listings = (await readLog()).filter((r) => r.argv[2] === 'metadata')
    expect(listings.map((r) => r.argv[4]).sort()).toEqual([...SUPPORTED_METADATA_TYPES].sort())
    for (const r of listings) expect(r.argv.slice(5)).toEqual(['--target-org', 'acme-prod', '--json'])
    // Calls in flight at the moment each call starts; the peak is always at some call's start.
    // (Counting every call that overlaps a call's span would also count calls that ran one
    // after another inside a long call, which overstates concurrency under CI load.)
    const maxInFlight = Math.max(...listings.map((a) => listings.filter((b) => b.start <= a.start && a.start < b.end).length))
    expect(maxInFlight).toBeLessThanOrEqual(3)

    // The username of the same org shares the stored tracking_support detail.
    await gw.listChanges('admin@acme.example', { windowDays: 30, now: NOW })
    expect((await readLog()).filter((r) => r.argv.includes(SOURCE_MEMBER_QUERY))).toHaveLength(1)
  }, 30_000)

  it('detects namespaces on SourceMember rows and reuses the stored org namespaces while fresh', async () => {
    const row = (type: string, name: string) => ({
      MemberType: type,
      MemberName: name,
      IsNameObsolete: false,
      LastModifiedDate: '2026-05-03T09:30:00.000+0000',
      LastModifiedBy: { Name: 'Ada Lovelace' },
    })
    await useScenario({
      [`data query ${SOURCE_MEMBER_QUERY}`]: {
        json: {
          status: 0,
          result: {
            records: [
              row('ApexClass', 'CHANNEL_ORDERS__OrderService'),
              row('CustomField', 'Account.myns__Tier__c'),
              row('ApexClass', 'AccountService'),
            ],
          },
        },
      },
      [`data query ${ORG_NAMESPACE_QUERY}`]: { json: { status: 0, result: { records: [{ NamespacePrefix: 'myns' }] } } },
      'package installed list': {
        json: { status: 0, result: [{ SubscriberPackageName: 'Channel Orders', SubscriberPackageNamespace: 'CHANNEL_ORDERS' }] },
      },
    })
    let clock = 0
    const orgDetails = memoryOrgDetailService({ now: () => new Date(clock) })
    const gw = new CliOrgGateway({ stagingRoot: root, orgDetails })
    const listing = await gw.listChanges('acme-dev', { windowDays: 30, now: NOW })

    expect(listing.changes.map(({ id, namespace, displayName, installed }) => ({ id, namespace, displayName, installed }))).toEqual([
      { id: 'ApexClass:CHANNEL_ORDERS__OrderService', namespace: 'CHANNEL_ORDERS', displayName: 'OrderService', installed: true },
      { id: 'CustomField:Account.myns__Tier__c', namespace: 'myns', displayName: 'Account.Tier__c', installed: false },
      { id: 'ApexClass:AccountService', namespace: null, displayName: 'AccountService', installed: false },
    ])
    const packageList = (await readLog()).find((r) => r.argv[0] === 'package')
    expect(packageList?.argv).toEqual(['package', 'installed', 'list', '--target-org', 'acme-dev', '--json'])

    const lookups = async () => (await readLog()).filter((r) => r.argv[0] === 'package' || r.argv.includes(ORG_NAMESPACE_QUERY))
    const stored = await orgDetails.peek('namespace_context', 'dev@acme.example.sandbox', '')
    expect(stored?.value).toEqual({ installed: ['CHANNEL_ORDERS'], own: 'myns' })

    clock = FRESHNESS_MS.namespace_context - 1
    await gw.listChanges('acme-dev', { windowDays: 30, now: NOW })
    expect(await lookups()).toHaveLength(2)
    // Stale: the stored copy is used and a Background_Refresh reads the namespaces again.
    clock = FRESHNESS_MS.namespace_context
    await gw.listChanges('acme-dev', { windowDays: 30, now: NOW })
    await vi.waitFor(async () => expect(await lookups()).toHaveLength(4), { timeout: 10_000 })
  })

  it('reads namespacePrefix and manageableState from org list metadata when the namespace lookup fails', async () => {
    await useScenario({
      [`data query ${SOURCE_MEMBER_QUERY}`]: { fixture: 'source-member-invalid-type.json' },
      'org list metadata ApexClass': {
        json: {
          status: 0,
          result: [
            {
              fullName: 'pkg__Helper',
              type: 'ApexClass',
              namespacePrefix: 'pkg',
              manageableState: 'installed',
              lastModifiedByName: 'Ada Lovelace',
              lastModifiedDate: '2026-05-03T09:30:00.000Z',
            },
          ],
        },
      },
      'org list metadata': { json: { status: 0, result: [] } },
    })
    const listing = await gateway().listChanges('acme-prod', { windowDays: 30, now: NOW })

    expect(listing.changes).toEqual([
      {
        id: 'ApexClass:pkg__Helper',
        type: 'ApexClass',
        name: 'pkg__Helper',
        modifiedBy: 'Ada Lovelace',
        lastModified: '2026-05-03T09:30:00.000Z',
        kind: 'changed',
        namespace: 'pkg',
        displayName: 'Helper',
        installed: true,
      },
    ])
  }, 30_000)

  it('reports other query errors instead of treating the org as untracked', async () => {
    await useScenario({
      'data query': { json: { status: 1, name: 'INVALID_SESSION_ID', message: 'Session expired or invalid' } },
      'org list metadata': { json: { status: 0, result: [] } },
    })
    const error = await gateway().listChanges('acme-dev', { windowDays: 30, now: NOW }).catch((e) => e)

    expect(error).toBeInstanceOf(OrgGatewayError)
    expect(error.error).toMatchObject({ kind: 'command_failed', name: 'INVALID_SESSION_ID' })
    expect((await readLog()).some((r) => r.argv[2] === 'metadata')).toBe(false)
  })

  it('rejects an org that is not in the latest org list before running a command for it', async () => {
    await useScenario({ 'data query': { fixture: 'source-member-query.json' } })
    await expect(gateway().listChanges('--target-org=evil', { windowDays: 30, now: NOW })).rejects.toBeInstanceOf(
      UnknownOrgError,
    )
    expect((await readLog()).every((r) => r.argv[0] === 'org' && r.argv[1] === 'list')).toBe(true)
  })
})

describe('retrieve', () => {
  it('retrieves into the staging project and groups files by change', async () => {
    await useScenario({ 'project retrieve start': { fixture: 'retrieve-start.json' } })
    const outputDir = path.join(project, 'source')
    const ids = ['ApexClass:AccountService', 'LightningComponentBundle:accountCard', 'ApexClass:MissingInTarget']
    const result = await gateway().retrieve('acme-dev', ids, outputDir)

    expect(result.problems).toEqual([])
    expect(result.files).toEqual([
      { changeId: 'ApexClass:AccountService', type: 'ApexClass', fullName: 'AccountService', fileName: 'main/default/classes/AccountService.cls' },
      { changeId: 'ApexClass:AccountService', type: 'ApexClass', fullName: 'AccountService', fileName: 'main/default/classes/AccountService.cls-meta.xml' },
      { changeId: 'LightningComponentBundle:accountCard', type: 'LightningComponentBundle', fullName: 'accountCard', fileName: 'main/default/lwc/accountCard/accountCard.js' },
      { changeId: 'LightningComponentBundle:accountCard', type: 'LightningComponentBundle', fullName: 'accountCard', fileName: 'main/default/lwc/accountCard/accountCard.html' },
      { changeId: 'LightningComponentBundle:accountCard', type: 'LightningComponentBundle', fullName: 'accountCard', fileName: 'main/default/lwc/accountCard/accountCard.js-meta.xml' },
    ])

    const run = (await readLog()).find((r) => r.argv[0] === 'project')
    expect(run?.argv).toEqual([
      'project', 'retrieve', 'start', '--target-org', 'acme-dev',
      '--metadata', ids[0], '--metadata', ids[1], '--metadata', ids[2],
      '--output-dir', outputDir, '--json',
    ])
    expect(await realpath(run!.cwd)).toBe(await realpath(project))
  })

  it('rejects unsafe change ids and folders outside a staging project without running the CLI', async () => {
    await useScenario({ 'project retrieve start': { fixture: 'retrieve-start.json' } })
    const gw = gateway()
    await expect(gw.retrieve('acme-dev', ['ApexClass:Foo;rm -rf'], path.join(project, 'source'))).rejects.toBeInstanceOf(
      InvalidGatewayArgumentError,
    )
    await expect(gw.retrieve('acme-dev', ['--metadata'], path.join(project, 'source'))).rejects.toBeInstanceOf(
      InvalidGatewayArgumentError,
    )
    await expect(gw.retrieve('acme-dev', ['ApexClass:Foo'], path.join(workDir, 'elsewhere'))).rejects.toBeInstanceOf(
      InvalidGatewayArgumentError,
    )
    await expect(gw.retrieve('acme-dev', ['ApexClass:Foo'], path.join(root, 'not-a-uuid', 'source'))).rejects.toBeInstanceOf(
      InvalidGatewayArgumentError,
    )
    expect(await readLog()).toEqual([])
  })
})

describe('retrieveToProject', () => {
  let projectRoot: string

  beforeEach(async () => {
    projectRoot = path.join(workDir, 'my-project')
    await mkdir(path.join(projectRoot, 'manifest'), { recursive: true })
    await writeFile(path.join(projectRoot, 'manifest', 'package.xml'), '<Package/>')
  })

  const retrieveResult = (filePath: string) => ({
    json: {
      status: 0,
      result: {
        status: 'Succeeded',
        success: true,
        files: [{ fullName: 'AccountService', type: 'ApexClass', state: 'Changed', filePath }],
      },
    },
  })

  const projectRun = async () => (await readLog()).find((r) => r.argv[0] === 'project')!

  it('retrieves Changes in place with cwd set to the Project_Root and no --output-dir', async () => {
    const abs = path.join(projectRoot, 'force-app', 'main', 'default', 'classes', 'AccountService.cls')
    await useScenario({ 'project retrieve start': retrieveResult(abs) })
    const ids = ['ApexClass:AccountService', 'Flow:Onboarding']
    const result = await gateway().retrieveToProject({
      org: 'acme-dev',
      projectRoot,
      defaultPackageDir: 'force-app',
      selection: { kind: 'changes', changeIds: ids },
    })

    expect(result).toEqual({
      files: [
        {
          changeId: 'ApexClass:AccountService',
          type: 'ApexClass',
          fullName: 'AccountService',
          fileName: 'force-app/main/default/classes/AccountService.cls',
        },
      ],
      problems: [],
    })
    const run = await projectRun()
    expect(run.argv).toEqual([
      'project', 'retrieve', 'start', '--target-org', 'acme-dev',
      '--metadata', ids[0], '--metadata', ids[1], '--json',
    ])
    expect(await realpath(run.cwd)).toBe(await realpath(projectRoot))
  })

  it('passes metadata types as --metadata and a manifest as --manifest', async () => {
    await useScenario({ 'project retrieve start': retrieveResult('force-app/main/default/classes/AccountService.cls') })
    const gw = gateway()
    await gw.retrieveToProject({
      org: 'acme-dev',
      projectRoot,
      defaultPackageDir: 'force-app',
      selection: { kind: 'types', metadataTypes: ['ApexClass', 'Flow'] },
    })
    await gw.retrieveToProject({
      org: 'acme-dev',
      projectRoot,
      defaultPackageDir: 'force-app',
      selection: { kind: 'manifest', manifestPath: 'manifest/package.xml' },
    })

    const runs = (await readLog()).filter((r) => r.argv[0] === 'project')
    expect(runs.map((r) => r.argv)).toEqual([
      ['project', 'retrieve', 'start', '--target-org', 'acme-dev', '--metadata', 'ApexClass', '--metadata', 'Flow', '--json'],
      ['project', 'retrieve', 'start', '--target-org', 'acme-dev', '--manifest', path.join(projectRoot, 'manifest', 'package.xml'), '--json'],
    ])
    for (const run of runs) expect(await realpath(run.cwd)).toBe(await realpath(projectRoot))
  })

  it('rejects unsafe input without running the CLI', async () => {
    await useScenario({ 'project retrieve start': retrieveResult('x') })
    const gw = gateway()
    const base = { org: 'acme-dev', projectRoot, defaultPackageDir: 'force-app' }
    const cases = [
      { ...base, selection: { kind: 'changes' as const, changeIds: ['--metadata'] } },
      { ...base, selection: { kind: 'changes' as const, changeIds: [] } },
      { ...base, selection: { kind: 'types' as const, metadataTypes: ['--manifest'] } },
      { ...base, selection: { kind: 'manifest' as const, manifestPath: '../outside.xml' } },
      { ...base, selection: { kind: 'manifest' as const, manifestPath: 'manifest/missing.xml' } },
      { ...base, projectRoot: 'relative/path', selection: { kind: 'types' as const, metadataTypes: ['ApexClass'] } },
      { ...base, projectRoot: project, selection: { kind: 'types' as const, metadataTypes: ['ApexClass'] } },
    ]
    for (const input of cases) {
      await expect(gw.retrieveToProject(input)).rejects.toBeInstanceOf(InvalidGatewayArgumentError)
    }
    expect(await readLog()).toEqual([])
  })
})

describe('deploy jobs', () => {
  const sourceDir = () => path.join(project, 'source')

  it('starts an async deploy in the staging project and returns the job id', async () => {
    await useScenario({ 'project deploy start': { fixture: 'deploy-async.json' } })
    const result = await gateway().startDeploy({ targetOrg: 'acme-dev', sourceDir: sourceDir(), testLevel: 'RunLocalTests' })

    expect(result).toEqual({ jobId: '0Af000000000124AAA' })
    const run = (await readLog()).find((r) => r.argv[0] === 'project')!
    expect(run.argv).toEqual([
      'project', 'deploy', 'start', '--source-dir', sourceDir(), '--target-org', 'acme-dev',
      '--test-level', 'RunLocalTests', '--async', '--json',
    ])
    expect(await realpath(run.cwd)).toBe(await realpath(project))
  })

  it('validates with project deploy validate, or a dry run when no tests are requested', async () => {
    await useScenario({
      'project deploy validate': { fixture: 'deploy-async.json' },
      'project deploy start': { fixture: 'deploy-async.json' },
    })
    const gw = gateway()
    await gw.startValidation({ targetOrg: 'acme-prod', sourceDir: sourceDir(), testLevel: 'RunLocalTests' })
    await gw.startValidation({ targetOrg: 'acme-dev', sourceDir: sourceDir(), testLevel: 'NoTestRun' })

    const runs = (await readLog()).filter((r) => r.argv[0] === 'project').map((r) => r.argv)
    expect(runs).toEqual([
      ['project', 'deploy', 'validate', '--source-dir', sourceDir(), '--target-org', 'acme-prod', '--test-level', 'RunLocalTests', '--async', '--json'],
      ['project', 'deploy', 'start', '--dry-run', '--source-dir', sourceDir(), '--target-org', 'acme-dev', '--test-level', 'NoTestRun', '--async', '--json'],
    ])
  })

  it('quick deploys, reports, and cancels by job id', async () => {
    await useScenario({
      'project deploy quick': { fixture: 'deploy-async.json' },
      'project deploy report': { fixture: 'deploy-report-in-progress.json' },
      'project deploy cancel': { fixture: 'deploy-cancel.json' },
    })
    const gw = gateway()
    expect(await gw.quickDeploy({ targetOrg: 'acme-prod', validationJobId: '0Af000000000123AAA' })).toEqual({
      jobId: '0Af000000000124AAA',
    })
    expect(await gw.report({ targetOrg: 'acme-prod', jobId: '0Af000000000124AAA' })).toEqual({
      status: 'InProgress',
      numberComponentsTotal: 3,
      numberComponentsDeployed: 1,
      numberComponentErrors: 0,
      numberTestsTotal: 0,
      numberTestsCompleted: 0,
      numberTestErrors: 0,
      checkOnly: false,
      componentFailures: [],
      testFailures: [],
    })
    await gw.cancel({ targetOrg: 'acme-prod', jobId: '0Af000000000124AAA' })

    const runs = (await readLog()).filter((r) => r.argv[0] === 'project').map((r) => r.argv)
    expect(runs).toEqual([
      ['project', 'deploy', 'quick', '--job-id', '0Af000000000123AAA', '--target-org', 'acme-prod', '--async', '--json'],
      ['project', 'deploy', 'report', '--job-id', '0Af000000000124AAA', '--target-org', 'acme-prod', '--json'],
      ['project', 'deploy', 'cancel', '--job-id', '0Af000000000124AAA', '--target-org', 'acme-prod', '--async', '--json'],
    ])
  })

  it('maps a failed report into component errors and test failures', async () => {
    await useScenario({ 'project deploy report': { fixture: 'deploy-report-failed.json' } })
    const report = await gateway().report({ targetOrg: 'acme-prod', jobId: '0Af000000000123AAA' })

    expect(report).toEqual({
      status: 'Failed',
      numberComponentsTotal: 3,
      numberComponentsDeployed: 2,
      numberComponentErrors: 1,
      numberTestsTotal: 5,
      numberTestsCompleted: 4,
      numberTestErrors: 1,
      checkOnly: true,
      componentFailures: [
        {
          component: 'AccountService',
          type: 'ApexClass',
          fileName: 'classes/AccountService.cls',
          line: 12,
          column: 5,
          problem: 'Variable does not exist: acct',
        },
      ],
      testFailures: [
        {
          className: 'AccountServiceTest',
          methodName: 'testRegionAssignment',
          message: 'System.AssertException: Assertion Failed: Expected: EMEA, Actual: null',
          stackTrace: 'Class.AccountServiceTest.testRegionAssignment: line 27, column 1',
        },
      ],
    })
  })

  it('rejects invalid job ids, test levels, and folders before running the CLI', async () => {
    await useScenario({})
    const gw = gateway()
    await expect(gw.report({ targetOrg: 'acme-prod', jobId: '--use-most-recent' })).rejects.toBeInstanceOf(
      InvalidGatewayArgumentError,
    )
    await expect(gw.cancel({ targetOrg: 'acme-prod', jobId: '0Af0000;00000124' })).rejects.toBeInstanceOf(
      InvalidGatewayArgumentError,
    )
    await expect(
      gw.startDeploy({ targetOrg: 'acme-dev', sourceDir: sourceDir(), testLevel: 'RunSpecifiedTests' as never }),
    ).rejects.toBeInstanceOf(InvalidGatewayArgumentError)
    await expect(
      gw.startDeploy({ targetOrg: 'acme-dev', sourceDir: path.join(project, '..', '..'), testLevel: 'NoTestRun' }),
    ).rejects.toBeInstanceOf(InvalidGatewayArgumentError)
    expect(await commandsRun()).toEqual([])
  })
})

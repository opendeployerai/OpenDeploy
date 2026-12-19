import { memoryOrgDetailService } from '../org-details/testing'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { resetConfigForTests } from '@/lib/config'
import { UnknownOrgError } from '../salesforce/args'
import { resetSfLocationForTests } from '../salesforce/cli-locate'
import { interpretOutput, type CliCommand, type CliResult } from '../salesforce/cli-runner'
import { OrgGatewayError } from '../salesforce/gateway'
import { redactText } from '../salesforce/redact'
import {
  ACTIVE_SCRATCH_ORG_QUERY,
  InvalidOrgArgumentError,
  ORG_TIMEOUTS_MS,
  SANDBOX_INFO_QUERY,
  SANDBOX_PROCESS_LIST_QUERY,
  sandboxProcessQuery,
  scratchInfoQuery,
  testProgressQuery,
} from './args'
import {
  CliLifecycleGateway,
  parseActiveScratchOrgs,
  parseConflicts,
  parseDeployed,
  parseDeployErrors,
  parseLoginResult,
  parseQuota,
  parseRetrieved,
  parseSandboxInfos,
  parseSandboxProcesses,
  parseSandboxResume,
  parseScratchCreate,
  parseScratchInfo,
  parseScratchResume,
  parseTestProgress,
  parseTestResult,
  parseTestRunStart,
  relativeToRoot,
} from './cli-gateway'

const FIXTURES = path.resolve(__dirname, '../../test/fixtures/org-lifecycle')
const ORG_LIST_FIXTURE = path.resolve(__dirname, '../../test/fixtures/sf-gateway/org-list.json')
const ROOT = path.resolve(os.tmpdir(), 'opendeploy-project')

/** A recorded CLI JSON document; `__PROJECT_ROOT__` becomes `root`. */
function fixtureText(name: string, root = ROOT): string {
  const text = readFileSync(path.join(FIXTURES, name), 'utf8')
  return text.replaceAll('__PROJECT_ROOT__', JSON.stringify(root).slice(1, -1).replaceAll('\\\\', '/'))
}

function fixture(name: string, root = ROOT): { status: number; result?: unknown; data?: unknown } {
  return JSON.parse(fixtureText(name, root))
}

// ---------------------------------------------------------------------------
// Parsers

describe('parsers', () => {
  it('keeps only username, org id, and instance URL from a login', () => {
    const login = parseLoginResult(fixture('login-web.json').result)
    expect(login).toEqual({
      username: 'hub@acme.example',
      orgId: '00D000000000006AAA',
      instanceUrl: 'https://acme-dev-hub.my.salesforce.com',
    })
    expect(() => parseLoginResult({ username: 'x' })).toThrow(OrgGatewayError)
  })

  it('reads the active and daily scratch org limits', () => {
    expect(parseQuota(fixture('org-list-limits.json').result)).toEqual({
      active: { max: 40, remaining: 37 },
      daily: { max: 80, remaining: 0 },
    })
    expect(() => parseQuota(fixture('limits-not-dev-hub.json').result)).toThrow(/ActiveScratchOrgs/)
  })

  it('maps ActiveScratchOrg records', () => {
    expect(parseActiveScratchOrgs(fixture('active-scratch-orgs.json').result)).toEqual([
      {
        id: '2AS000000000001AAA',
        username: 'test-abc123@example.com',
        orgId: '00D000000000004',
        edition: 'Developer',
        createdBy: 'Ada Lovelace',
        createdDate: '2026-12-10T09:15:00.000+0000',
        expirationDate: '2026-12-17',
      },
      {
        id: '2AS000000000002AAA',
        username: 'test-xyz789@example.com',
        orgId: '00D000000000007',
        edition: 'Enterprise',
        createdBy: '',
        createdDate: '2026-12-01T12:00:00.000+0000',
        expirationDate: '2026-12-31',
      },
    ])
  })

  it('reads the ScratchOrgInfo id from an async creation', () => {
    expect(parseScratchCreate(fixture('scratch-create-async.json').result)).toEqual({ jobId: '2SR000000000001AAA' })
    expect(() => parseScratchCreate({ scratchOrgInfo: { Id: "bad'id" } })).toThrow(OrgGatewayError)
  })

  it('reads ScratchOrgInfo status records', () => {
    expect(parseScratchInfo(fixture('scratch-info-creating.json').result)).toEqual({
      status: 'Creating',
      errorCode: null,
      username: 'test-new456@example.com',
      orgId: null,
      expirationDate: null,
    })
    expect(parseScratchInfo(fixture('scratch-info-active.json').result)).toMatchObject({
      status: 'Active',
      orgId: '00D000000000008',
      expirationDate: '2026-12-21',
    })
    expect(parseScratchInfo(fixture('scratch-info-error.json').result)).toMatchObject({ status: 'Error', errorCode: 'C-1033' })
    expect(() => parseScratchInfo({ records: [] })).toThrow(OrgGatewayError)
    expect(() => parseScratchInfo({ records: [{ Status: 'Weird' }] })).toThrow(/unknown status/)
  })

  it('reads the new org from a scratch resume and drops auth fields', () => {
    const ready = parseScratchResume(fixture('scratch-resume.json').result)
    expect(ready).toEqual({ username: 'test-new456@example.com', orgId: '00D000000000008AAA', expirationDate: '2026-12-21' })
  })

  it('maps deployed files relative to the Project_Root', () => {
    expect(parseDeployed(fixture('deploy-start-succeeded.json').result, ROOT)).toEqual([
      { type: 'ApexClass', fullName: 'AccountService', filePath: 'force-app/main/default/classes/AccountService.cls', state: 'Created' },
      {
        type: 'ApexClass',
        fullName: 'AccountService',
        filePath: 'force-app/main/default/classes/AccountService.cls-meta.xml',
        state: 'Created',
      },
      { type: 'Flow', fullName: 'Lead_Routing', filePath: 'force-app/main/default/flows/Lead_Routing.flow-meta.xml', state: 'Changed' },
    ])
  })

  it('maps component errors of a failed deploy with file, line, and problem', () => {
    const result = fixture('deploy-start-failed.json').result
    expect(parseDeployErrors(result, ROOT)).toEqual([
      {
        component: 'AccountService',
        type: 'ApexClass',
        fileName: 'force-app/main/default/classes/AccountService.cls',
        line: 14,
        column: 9,
        problem: 'Variable does not exist: acct (14:9)',
      },
    ])
    // Without file entries, the Metadata API component failures are used.
    const detailsOnly = { ...(result as Record<string, unknown>), files: [] }
    expect(parseDeployErrors(detailsOnly, ROOT)).toEqual([
      {
        component: 'AccountService',
        type: 'ApexClass',
        fileName: 'classes/AccountService.cls',
        line: 14,
        column: 9,
        problem: 'Variable does not exist: acct',
      },
    ])
  })

  it('lists conflicts once each, relative to the Project_Root', () => {
    expect(parseConflicts(fixture('deploy-start-conflicts.json').data, ROOT)).toEqual([
      { type: 'ApexClass', fullName: 'AccountService', filePath: 'force-app/main/default/classes/AccountService.cls' },
      {
        type: 'CustomField',
        fullName: 'Account.Region__c',
        filePath: 'force-app/main/default/objects/Account/fields/Region__c.field-meta.xml',
      },
    ])
  })

  it('maps retrieved files relative to the Project_Root without duplicates', () => {
    expect(parseRetrieved(fixture('retrieve-start-succeeded.json').result, ROOT)).toEqual([
      {
        filePath: 'force-app/main/default/objects/Account/fields/Region__c.field-meta.xml',
        type: 'CustomField',
        fullName: 'Account.Region__c',
      },
      { filePath: 'force-app/main/default/layouts/Account-Account Layout.layout-meta.xml', type: 'Layout', fullName: 'Account_Layout' },
    ])
  })

  it('keeps paths outside the Project_Root as given', () => {
    const outside = path.resolve(ROOT, '..', 'elsewhere', 'x.cls')
    expect(relativeToRoot(ROOT, outside)).toBe(outside)
    expect(relativeToRoot(ROOT, 'force-app/x.cls')).toBe('force-app/x.cls')
  })

  it('reads the test run id and ApexTestRunResult progress', () => {
    expect(parseTestRunStart(fixture('apex-run-test-async.json').result)).toEqual({ testRunId: '707000000000401AAA' })
    expect(parseTestProgress(fixture('apex-test-run-result.json').result)).toEqual({
      status: 'Processing',
      completed: 12,
      enqueued: 30,
      failed: 2,
    })
    expect(parseTestProgress({ records: [] })).toEqual({ status: 'Queued', completed: 0, enqueued: 0, failed: 0 })
  })

  it('reads counts, coverage, and failures from apex get test', () => {
    expect(parseTestResult(fixture('apex-get-test-failed.json').result)).toEqual({
      passed: 2,
      failed: 1,
      skipped: 0,
      coveragePercent: 82,
      failures: [
        {
          className: 'AccountServiceTest',
          methodName: 'testRegionAssignment',
          message: 'System.AssertException: Assertion Failed: Expected: EMEA, Actual: null',
          stackTrace: 'Class.AccountServiceTest.testRegionAssignment: line 27, column 1',
        },
      ],
    })
    expect(parseTestResult(fixture('apex-get-test-passed.json').result)).toEqual({
      passed: 4,
      failed: 0,
      skipped: 1,
      coveragePercent: 91.5,
      failures: [],
    })
  })

  it('maps SandboxInfo license types and SandboxProcess rows', () => {
    expect(parseSandboxInfos(fixture('sandbox-info.json').result)).toEqual([
      { id: '0GQ000000000701AAA', name: 'dev', licenseType: 'DEVELOPER', description: 'Feature work' },
      { id: '0GQ000000000702AAA', name: 'uat', licenseType: 'DEVELOPER_PRO', description: null },
      { id: '0GQ000000000703AAA', name: 'Full1', licenseType: 'FULL', description: 'Staging copy' },
    ])
    expect(parseSandboxProcesses(fixture('sandbox-process-list.json').result)).toEqual([
      { name: 'Full1', status: 'Processing', copyProgress: 42, createdDate: '2026-12-14T08:00:00.000+0000' },
      { name: 'dev', status: 'Completed', copyProgress: 100, createdDate: '2026-11-02T08:00:00.000+0000' },
      { name: 'uat', status: 'Completed', copyProgress: 0, createdDate: '2026-10-01T08:00:00.000+0000' },
    ])
  })

  it('builds the sandbox username when resume does not return one', () => {
    expect(parseSandboxResume(fixture('sandbox-resume.json').result, 'admin@acme.example', 'QA2')).toEqual({
      username: 'admin@acme.example.qa2',
    })
    expect(parseSandboxResume({ username: 'x@y.qa2' }, null, 'qa2')).toEqual({ username: 'x@y.qa2' })
    expect(() => parseSandboxResume({}, null, 'qa2')).toThrow(OrgGatewayError)
  })
})

// ---------------------------------------------------------------------------
// Gateway over a recording runner fed with recorded output

type Response = { fixture: string } | { json: unknown }
type Call = CliCommand

/** Command words before the first flag; `data query` adds its SOQL, like fake-sf-gateway.mjs. */
function keyOf(args: string[]): string[] {
  const words: string[] = []
  for (const arg of args) {
    if (arg.startsWith('-')) break
    words.push(arg)
  }
  const base = words.join(' ')
  if (base === 'data query') {
    const index = args.indexOf('--query')
    return [`${base} ${args[index + 1]}`, base]
  }
  return [base]
}

function recordingGateway(responses: Record<string, Response>) {
  const calls: Call[] = []
  const all: Record<string, Response> = { 'org list': { json: JSON.parse(readFileSync(ORG_LIST_FIXTURE, 'utf8')) }, ...responses }
  const run = async <T,>(command: CliCommand): Promise<CliResult<T>> => {
    calls.push(command)
    const entry = keyOf(command.args)
      .map((key) => all[key])
      .find((value) => value !== undefined)
    const text =
      entry === undefined
        ? JSON.stringify({ status: 1, name: 'NoScenario', message: `no response for ${command.args.join(' ')}` })
        : 'fixture' in entry
          ? fixtureText(entry.fixture)
          : JSON.stringify(entry.json)
    const status = (JSON.parse(text) as { status?: number }).status ?? 0
    // The same parsing and redaction the CLI_Runner applies to real stdout.
    return interpretOutput<T>(status === 0 ? 0 : 1, redactText(text), '', command.keepFailurePayload === true)
  }
  return { gateway: new CliLifecycleGateway({ run, orgDetails: memoryOrgDetailService() }), calls, commands: () => calls.filter((c) => c.args.join(' ') !== 'org list') }
}

describe('CliLifecycleGateway', () => {
  it('logs in with the builder arguments, the 300 s timeout, and the signal, returning only three fields', async () => {
    const { gateway, calls } = recordingGateway({ 'org login web': { fixture: 'login-web.json' } })
    const controller = new AbortController()
    const result = await gateway.login({ alias: 'acme-hub', instanceUrl: 'https://login.salesforce.com', signal: controller.signal })
    expect(result).toEqual({
      username: 'hub@acme.example',
      orgId: '00D000000000006AAA',
      instanceUrl: 'https://acme-dev-hub.my.salesforce.com',
    })
    expect(Object.keys(result).sort()).toEqual(['instanceUrl', 'orgId', 'username'])
    expect(calls).toHaveLength(1)
    expect(calls[0].args).toEqual(['org', 'login', 'web', '--alias', 'acme-hub', '--instance-url', 'https://login.salesforce.com'])
    expect(calls[0].timeoutMs).toBe(ORG_TIMEOUTS_MS.login)
    expect(calls[0].signal).toBe(controller.signal)
  })

  it('rejects an invalid login alias before running anything', async () => {
    const { gateway, calls } = recordingGateway({})
    await expect(gateway.login({ alias: '-x', instanceUrl: 'https://login.salesforce.com' })).rejects.toThrow(InvalidOrgArgumentError)
    expect(calls).toHaveLength(0)
  })

  it('reports the CLI error message of a failed login (Req 1.14)', async () => {
    const { gateway } = recordingGateway({
      'org login web': { json: { status: 1, name: 'AuthCodeExchangeError', message: 'Error authenticating with auth code.' } },
    })
    const error = await gateway.login({ alias: 'acme-hub', instanceUrl: 'https://login.salesforce.com' }).catch((e) => e)
    expect(error).toBeInstanceOf(OrgGatewayError)
    expect((error as OrgGatewayError).error).toEqual({
      kind: 'command_failed',
      name: 'AuthCodeExchangeError',
      message: 'Error authenticating with auth code.',
    })
  })

  it('opens a known org and returns nothing from the frontdoor result', async () => {
    const { gateway, commands } = recordingGateway({ 'org open': { fixture: 'org-open.json' } })
    await expect(gateway.openOrg('feature-scratch')).resolves.toBeUndefined()
    expect(commands()[0].args).toEqual(['org', 'open', '--target-org', 'feature-scratch'])
    expect(commands()[0].timeoutMs).toBe(ORG_TIMEOUTS_MS.openOrg)
  })

  it('refuses an org that is not in sf org list, re-reading the list once (Req 14.3)', async () => {
    const { gateway, calls } = recordingGateway({})
    await expect(gateway.openOrg('someone@else.example')).rejects.toThrow(UnknownOrgError)
    expect(calls.map((c) => c.args.join(' '))).toEqual(['org list'])
    await expect(gateway.readQuota('nobody')).rejects.toThrow(UnknownOrgError)
    // The cached list missed, so it was refreshed once more, and still no command ran.
    expect(calls.map((c) => c.args.join(' '))).toEqual(['org list', 'org list'])
  })

  it('reads quota and the ActiveScratchOrg list from the Dev Hub', async () => {
    const { gateway, commands } = recordingGateway({
      'org list limits': { fixture: 'org-list-limits.json' },
      [`data query ${ACTIVE_SCRATCH_ORG_QUERY}`]: { fixture: 'active-scratch-orgs.json' },
    })
    expect(await gateway.readQuota('acme-prod')).toEqual({ active: { max: 40, remaining: 37 }, daily: { max: 80, remaining: 0 } })
    expect(await gateway.listActiveScratchOrgs('admin@acme.example')).toHaveLength(2)
    expect(commands().map((c) => [c.args, c.timeoutMs])).toEqual([
      [['org', 'list', 'limits', '--target-org', 'acme-prod'], ORG_TIMEOUTS_MS.quota],
      [['data', 'query', '--target-org', 'admin@acme.example', '--query', ACTIVE_SCRATCH_ORG_QUERY], ORG_TIMEOUTS_MS.listScratchOrgs],
    ])
  })

  it('starts, polls, and resumes a scratch org creation', async () => {
    const { gateway, commands } = recordingGateway({
      'org create scratch': { fixture: 'scratch-create-async.json' },
      [`data query ${scratchInfoQuery('2SR000000000001AAA')}`]: { fixture: 'scratch-info-active.json' },
      'org resume scratch': { fixture: 'scratch-resume.json' },
    })
    const { jobId } = await gateway.startScratchCreate({
      devHub: 'acme-prod',
      alias: 'feature-1',
      definitionFile: path.join(ROOT, 'config', 'project-scratch-def.json'),
      durationDays: 7,
    })
    expect(jobId).toBe('2SR000000000001AAA')
    expect((await gateway.readScratchInfo('acme-prod', jobId)).status).toBe('Active')
    expect(await gateway.resumeScratch(jobId)).toEqual({
      username: 'test-new456@example.com',
      orgId: '00D000000000008AAA',
      expirationDate: '2026-12-21',
    })
    const [create, status, resume] = commands()
    expect(create.args).toContain('--async')
    expect(create.timeoutMs).toBe(ORG_TIMEOUTS_MS.createScratch)
    expect(status.timeoutMs).toBe(ORG_TIMEOUTS_MS.scratchStatus)
    expect(resume.args).toEqual(['org', 'resume', 'scratch', '--job-id', jobId, '--wait', '10'])
    expect(resume.timeoutMs).toBe(ORG_TIMEOUTS_MS.resumeScratch)
  })

  it('deletes a scratch org, an ActiveScratchOrg record, and cleans expired orgs', async () => {
    const ok = { json: { status: 0, result: {}, warnings: [] } }
    const { gateway, commands } = recordingGateway({
      'org delete scratch': ok,
      'data delete record': ok,
    })
    await gateway.deleteScratch('feature-scratch')
    await gateway.deleteActiveScratchOrgRecord('acme-prod', '2AS000000000002AAA')
    await gateway.cleanExpired()
    expect(commands().map((c) => [c.args, c.timeoutMs])).toEqual([
      [['org', 'delete', 'scratch', '--target-org', 'feature-scratch', '--no-prompt'], ORG_TIMEOUTS_MS.deleteScratch],
      [
        ['data', 'delete', 'record', '--sobject', 'ActiveScratchOrg', '--record-id', '2AS000000000002AAA', '--target-org', 'acme-prod'],
        ORG_TIMEOUTS_MS.deleteRecord,
      ],
      [['org', 'list', '--clean', '--no-prompt'], ORG_TIMEOUTS_MS.cleanExpired],
    ])
  })

  it('pushes in the Project_Root and returns deployed files, component errors, or conflicts', async () => {
    const succeeded = recordingGateway({ 'project deploy start': { fixture: 'deploy-start-succeeded.json' } })
    const result = await succeeded.gateway.push({ org: 'feature-scratch', projectRoot: ROOT, ignoreConflicts: true })
    expect(result.ok && result.deployed).toHaveLength(3)
    const [push] = succeeded.commands()
    expect(push.args).toEqual(['project', 'deploy', 'start', '--target-org', 'feature-scratch', '--ignore-conflicts'])
    expect(push.cwd).toBe(ROOT)
    expect(push.timeoutMs).toBe(ORG_TIMEOUTS_MS.push)

    const failed = recordingGateway({ 'project deploy start': { fixture: 'deploy-start-failed.json' } })
    expect(await failed.gateway.push({ org: 'feature-scratch', projectRoot: ROOT, ignoreConflicts: false })).toEqual({
      ok: false,
      errors: [expect.objectContaining({ component: 'AccountService', line: 14, problem: 'Variable does not exist: acct (14:9)' })],
    })

    const conflicted = recordingGateway({ 'project deploy start': { fixture: 'deploy-start-conflicts.json' } })
    const conflict = await conflicted.gateway.push({ org: 'feature-scratch', projectRoot: ROOT, ignoreConflicts: false })
    expect(conflict).toEqual({ ok: false, conflicts: expect.arrayContaining([expect.objectContaining({ type: 'CustomField' })]) })
    expect(conflicted.commands()[0].args).not.toContain('--ignore-conflicts')
  })

  it('throws the CLI error of a push that failed without component details', async () => {
    const { gateway } = recordingGateway({
      'project deploy start': { json: { status: 1, name: 'NoSourceTracking', message: 'This org does not track source.' } },
    })
    const error = await gateway.push({ org: 'feature-scratch', projectRoot: ROOT, ignoreConflicts: false }).catch((e) => e)
    expect(error).toBeInstanceOf(OrgGatewayError)
    expect((error as OrgGatewayError).error).toEqual({
      kind: 'command_failed',
      name: 'NoSourceTracking',
      message: 'This org does not track source.',
    })
  })

  it('pulls in the Project_Root and returns files or conflicts', async () => {
    const ok = recordingGateway({ 'project retrieve start': { fixture: 'retrieve-start-succeeded.json' } })
    expect(await ok.gateway.pull({ org: 'feature-scratch', projectRoot: ROOT, ignoreConflicts: false })).toEqual({
      ok: true,
      files: expect.arrayContaining([expect.objectContaining({ type: 'Layout' })]),
    })
    expect(ok.commands()[0].cwd).toBe(ROOT)
    expect(ok.commands()[0].timeoutMs).toBe(ORG_TIMEOUTS_MS.pull)

    const conflicted = recordingGateway({ 'project retrieve start': { fixture: 'retrieve-start-conflicts.json' } })
    expect(await conflicted.gateway.pull({ org: 'feature-scratch', projectRoot: ROOT, ignoreConflicts: false })).toEqual({
      ok: false,
      conflicts: [
        {
          type: 'CustomField',
          fullName: 'Account.Region__c',
          filePath: 'force-app/main/default/objects/Account/fields/Region__c.field-meta.xml',
        },
      ],
    })
  })

  it('refuses a relative Project_Root', async () => {
    const { gateway, calls } = recordingGateway({})
    await expect(gateway.push({ org: 'feature-scratch', projectRoot: 'relative/dir', ignoreConflicts: false })).rejects.toThrow(
      InvalidOrgArgumentError,
    )
    expect(calls).toHaveLength(0)
  })

  it('starts a test run, reads progress, and reads results even when tests failed (exit code 100)', async () => {
    const id = '707000000000401AAA'
    const { gateway, commands } = recordingGateway({
      'apex run test': { fixture: 'apex-run-test-async.json' },
      [`data query ${testProgressQuery(id)}`]: { fixture: 'apex-test-run-result.json' },
      'apex get test': { fixture: 'apex-get-test-failed.json' },
    })
    expect(await gateway.startTests({ org: 'acme-dev', classNames: ['AccountServiceTest'] })).toEqual({ testRunId: id })
    expect((await gateway.readTestProgress('acme-dev', id)).status).toBe('Processing')
    const result = await gateway.readTestResult('acme-dev', id)
    expect(result.failed).toBe(1)
    expect(result.failures[0].methodName).toBe('testRegionAssignment')
    expect(commands().map((c) => c.timeoutMs)).toEqual([
      ORG_TIMEOUTS_MS.startTests,
      ORG_TIMEOUTS_MS.testProgress,
      ORG_TIMEOUTS_MS.testResult,
    ])
    expect(commands()[0].args).toEqual([
      'apex', 'run', 'test', '--target-org', 'acme-dev', '--class-names', 'AccountServiceTest', '--code-coverage',
    ])
  })

  it('lists sandboxes with two Tooling API queries', async () => {
    const { gateway, commands } = recordingGateway({
      [`data query ${SANDBOX_INFO_QUERY}`]: { fixture: 'sandbox-info.json' },
      [`data query ${SANDBOX_PROCESS_LIST_QUERY}`]: { fixture: 'sandbox-process-list.json' },
    })
    const { infos, processes } = await gateway.listSandboxes('acme-prod')
    expect(infos).toHaveLength(3)
    expect(processes).toHaveLength(3)
    expect(commands().every((c) => c.args.includes('--use-tooling-api') && c.timeoutMs === ORG_TIMEOUTS_MS.listSandboxes)).toBe(true)
  })

  it('creates, polls, resumes, refreshes, and deletes sandboxes', async () => {
    const ok = { json: { status: 0, result: {}, warnings: [] } }
    const { gateway, commands } = recordingGateway({
      'org create sandbox': ok,
      'org refresh sandbox': ok,
      'org delete sandbox': ok,
      [`data query ${sandboxProcessQuery('qa2')}`]: { fixture: 'sandbox-process-one.json' },
      'org resume sandbox': { fixture: 'sandbox-resume.json' },
    })
    await gateway.startSandboxCreate({
      productionOrg: 'acme-prod',
      name: 'qa2',
      licenseType: 'DEVELOPER',
      description: null,
      alias: 'acme-qa2',
      sourceSandboxName: null,
    })
    expect(await gateway.readSandboxProcess('acme-prod', 'qa2')).toEqual({
      name: 'qa2',
      status: 'Processing',
      copyProgress: 15,
      createdDate: '2026-12-14T09:30:00.000+0000',
    })
    expect(await gateway.resumeSandbox({ productionOrg: 'acme-prod', name: 'qa2' })).toEqual({ username: 'admin@acme.example.qa2' })
    await gateway.startSandboxRefresh({ productionOrg: 'acme-prod', name: 'dev' })
    await gateway.deleteSandbox('acme-dev')
    expect(commands().map((c) => [c.args.slice(0, 3).join(' '), c.timeoutMs])).toEqual([
      ['org create sandbox', ORG_TIMEOUTS_MS.createSandbox],
      ['data query --use-tooling-api', ORG_TIMEOUTS_MS.sandboxStatus],
      ['org resume sandbox', ORG_TIMEOUTS_MS.resumeSandbox],
      ['org refresh sandbox', ORG_TIMEOUTS_MS.refreshSandbox],
      ['org delete sandbox', ORG_TIMEOUTS_MS.deleteSandbox],
    ])
    expect(commands()[0].args).toEqual([
      'org', 'create', 'sandbox', '--target-org', 'acme-prod', '--name', 'qa2', '--license-type', 'DEVELOPER',
      '--alias', 'acme-qa2', '--async', '--no-prompt',
    ])
  })

  it('returns null when no SandboxProcess matches', async () => {
    const { gateway } = recordingGateway({
      [`data query ${sandboxProcessQuery('qa3')}`]: { json: { status: 0, result: { records: [], totalSize: 0, done: true } } },
    })
    expect(await gateway.readSandboxProcess('acme-prod', 'qa3')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// End to end through the real CLI_Runner and a fake `sf` process

describe('CliLifecycleGateway with runSf', () => {
  const FAKE_SF = path.resolve(__dirname, '../../test/fixtures/fake-sf-gateway.mjs')
  const saved = { sfPath: process.env.OPENDEPLOY_SF_PATH, scenario: process.env.FAKE_SF_SCENARIO, log: process.env.FAKE_SF_LOG }
  let workDir: string
  let logDir: string
  let projectRoot: string

  beforeEach(async () => {
    workDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-orgs-gw-'))
    logDir = path.join(workDir, 'log')
    projectRoot = path.join(workDir, 'project')
    await mkdir(logDir)
    await mkdir(projectRoot)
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

  it('runs a conflicting push in the Project_Root and returns the conflicts', async () => {
    const scenario = path.join(workDir, 'scenario.json')
    await writeFile(
      scenario,
      JSON.stringify({
        'org list': { fixture: 'org-list.json' },
        'project deploy start': { json: JSON.parse(fixtureText('deploy-start-conflicts.json', projectRoot)) },
      }),
    )
    process.env.FAKE_SF_SCENARIO = scenario
    const gateway = new CliLifecycleGateway({ orgDetails: memoryOrgDetailService() })
    const result = await gateway.push({ org: 'feature-scratch', projectRoot, ignoreConflicts: false })
    expect(result).toEqual({
      ok: false,
      conflicts: [
        { type: 'ApexClass', fullName: 'AccountService', filePath: 'force-app/main/default/classes/AccountService.cls' },
        {
          type: 'CustomField',
          fullName: 'Account.Region__c',
          filePath: 'force-app/main/default/objects/Account/fields/Region__c.field-meta.xml',
        },
      ],
    })
    const logs = await Promise.all(
      (await readdir(logDir)).map(async (name) => JSON.parse(await readFile(path.join(logDir, name), 'utf8')) as { argv: string[]; cwd: string }),
    )
    const push = logs.find((l) => l.argv[0] === 'project')
    expect(push?.argv).toEqual(['project', 'deploy', 'start', '--target-org', 'feature-scratch', '--json'])
    expect(path.resolve(push?.cwd ?? '')).toBe(path.resolve(projectRoot))
  })
})

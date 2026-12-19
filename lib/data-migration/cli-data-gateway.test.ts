import { memoryOrgDetailService } from '../org-details/testing'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { UnknownOrgError } from '../salesforce/args'
import { InvalidGatewayArgumentError } from '../salesforce/cli-gateway'
import type { CliCommand, CliError, CliResult } from '../salesforce/cli-runner'
import { OrgGatewayError } from '../salesforce/gateway'
import {
  CliDataGateway,
  DATA_TIMEOUTS,
  DESCRIBE_GLOBAL_API_VERSION,
  isIngestFinished,
  isStillRunning,
  resetDescribeGlobalSupportForTests,
} from './cli-data-gateway'
import { parseDescribeGlobal } from './describe'
import { buildCountQuery, buildExportQuery } from './filter'
import { migrationWorkspace, WorkspacePathError } from './workspace'

const RUN_ID = '11111111-2222-4333-8444-555555555555'
const JOB_ID = '7505g00000AbCdEFGH'

/* ------------------------------------------------------------- fixtures */

const ORG_LIST = {
  nonScratchOrgs: [{ username: 'src@acme.example', alias: 'src', orgId: '00D000000000001', instanceApiVersion: '61.0' }],
  sandboxes: [{ username: 'tgt@acme.example.dev', alias: 'tgt', orgId: '00D000000000002', isSandbox: true }],
}

const SOBJECT_LIST = ['Account', 'Contact', 'User', 'AccountHistory', 'Broken__c']

/** The describe-global body: the same objects and flags as SOBJECT_LIST and DESCRIBES. */
const DESCRIBE_GLOBAL = {
  encoding: 'UTF-8',
  maxBatchSize: 200,
  sobjects: [
    { name: 'Account', label: 'Account', custom: false, createable: true, queryable: true },
    { name: 'Contact', label: 'Contact', custom: false, createable: true, queryable: true },
    { name: 'User', label: 'User', custom: false, createable: true, queryable: true },
    { name: 'AccountHistory', label: 'Account History', custom: false, createable: false, queryable: true },
    { name: 'Broken__c', label: 'Broken', custom: true, createable: true, queryable: true },
  ],
}

const NOT_A_COMMAND = ' ›   Warning: api request rest is not a sf command.'

const DESCRIBES: Record<string, unknown> = {
  Account: {
    name: 'Account',
    label: 'Account',
    createable: true,
    queryable: true,
    fields: [
      { name: 'Id', type: 'id', length: 18, createable: false, updateable: false, nillable: false, externalId: false, referenceTo: [] },
      { name: 'Name', type: 'string', length: 255, createable: true, updateable: true, nillable: false, externalId: false, referenceTo: [] },
      { name: 'Ext__c', type: 'string', length: 40, createable: true, updateable: true, nillable: true, externalId: true, referenceTo: [] },
      { name: 'ParentId', type: 'reference', length: 18, createable: true, updateable: true, nillable: true, externalId: false, referenceTo: ['Account'], relationshipOrder: null },
    ],
  },
  Contact: {
    name: 'Contact',
    label: 'Contact',
    createable: true,
    queryable: true,
    fields: [{ name: 'Id', type: 'id' }, { name: 'LastName', type: 'string', createable: true }],
  },
}

const ok = (result: unknown): CliResult<unknown> => ({ ok: true, result, warnings: [] })
const fail = (error: Partial<CliError>): CliResult<unknown> => ({
  ok: false,
  error: { kind: 'command_failed', name: 'SfCommandFailed', message: 'failed', ...error },
})

type Handler = (command: CliCommand) => CliResult<unknown> | undefined

/** A fake runner: answers the org list, object list, and describes, then defers to `handler`. */
function fakeRunner(handler: Handler = () => undefined) {
  const calls: CliCommand[] = []
  const run = async <T,>(command: CliCommand): Promise<CliResult<T>> => {
    calls.push(command)
    const custom = handler(command)
    if (custom) return custom as CliResult<T>
    const a = command.args
    if (a[0] === 'org' && a[1] === 'list') return ok(ORG_LIST) as CliResult<T>
    if (a[0] === 'api' && a[1] === 'request' && a[2] === 'rest') return ok(DESCRIBE_GLOBAL) as CliResult<T>
    if (a[0] === 'sobject' && a[1] === 'list') return ok(SOBJECT_LIST) as CliResult<T>
    if (a[0] === 'sobject' && a[1] === 'describe') {
      const name = a[a.indexOf('--sobject') + 1]
      const describe = DESCRIBES[name]
      return (describe ? ok(describe) : fail({ name: 'NOT_FOUND', message: 'The requested resource does not exist' })) as CliResult<T>
    }
    return fail({ message: `unexpected command: ${a.join(' ')}` }) as CliResult<T>
  }
  return { run, calls }
}

const accountDescribe = {
  name: 'Account',
  fields: [{ name: 'Id' }, { name: 'Name' }, { name: 'Ext__c' }, { name: 'ParentId' }],
}

function exportQuery(fields: string[], condition: string | null = null, limit: number | null = null): string {
  const built = buildExportQuery('Account', fields, { condition, limit }, accountDescribe)
  if (!built.ok) throw new Error(built.error.message)
  return built.value
}

let dataDir: string

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-cli-data-'))
  resetDescribeGlobalSupportForTests()
})

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true })
  resetDescribeGlobalSupportForTests()
  vi.restoreAllMocks()
})

function gateway(handler?: Handler, orgDetails = memoryOrgDetailService()) {
  const fake = fakeRunner(handler)
  return { gw: new CliDataGateway({ run: fake.run, dataDir, orgDetails }), calls: fake.calls, orgDetails }
}

const isRest = (c: CliCommand) => c.args[0] === 'api' && c.args[1] === 'request' && c.args[2] === 'rest'
const isDescribe = (c: CliCommand) => c.args[0] === 'sobject' && c.args[1] === 'describe'
const describedName = (c: CliCommand) => c.args[c.args.indexOf('--sobject') + 1]
const orgCommands = (calls: CliCommand[]) => calls.filter((c) => !(c.args[0] === 'org' && c.args[1] === 'list'))

const wsFile = (...parts: string[]) => path.join(migrationWorkspace(RUN_ID, dataDir).dir, ...parts)

/* ---------------------------------------------------------------- tests */

describe('CliDataGateway: construction and orgs', () => {
  it('can be constructed without arguments', () => {
    expect(new CliDataGateway().mode).toBe('cli')
  })

  it('refuses an org that is not in `sf org list`, after refreshing once', async () => {
    const { gw, calls } = gateway()
    await expect(gw.describe('nobody@example.com', 'Account')).rejects.toBeInstanceOf(UnknownOrgError)
    await expect(gw.describe('nobody@example.com', 'Account')).rejects.toBeInstanceOf(UnknownOrgError)
    expect(calls.every((c) => c.args[0] === 'org' && c.args[1] === 'list')).toBe(true)
  })
})

describe('CliDataGateway: describe and list', () => {
  it('lists objects with one describe-global command and no describes, leaving out excluded objects (R4.1, R4.2)', async () => {
    const { gw, calls } = gateway()
    const objects = await gw.listObjects('src')
    expect(objects).toEqual([
      { name: 'Account', label: 'Account', custom: false, createable: true, queryable: true },
      { name: 'Contact', label: 'Contact', custom: false, createable: true, queryable: true },
      { name: 'Broken__c', label: 'Broken', custom: true, createable: true, queryable: true },
    ])
    expect(orgCommands(calls)).toHaveLength(1)
    const [rest] = orgCommands(calls)
    expect(rest.args).toEqual(['api', 'request', 'rest', '/services/data/v61.0/sobjects', '--target-org', 'src'])
    expect(rest).toMatchObject({ class: 'interactive', rawJson: true, timeoutMs: DATA_TIMEOUTS.list })

    // The Stored_Copy serves the next list and the object check of a describe.
    await gw.listObjects('src@acme.example')
    await gw.describe('src', 'Account')
    expect(orgCommands(calls).filter(isRest)).toHaveLength(1)
    expect(orgCommands(calls).filter(isDescribe).map(describedName)).toEqual(['Account'])
  })

  it('uses DESCRIBE_GLOBAL_API_VERSION when the Org_List has no API version for the org', async () => {
    const { gw, calls } = gateway()
    await gw.listObjects('tgt')
    expect(calls.find(isRest)?.args[3]).toBe(`/services/data/v${DESCRIBE_GLOBAL_API_VERSION}/sobjects`)
  })

  it('fails with bad_output on unparsable output and keeps the Stored_Copy (R4.4)', async () => {
    let answer: CliResult<unknown> | undefined
    const { gw } = gateway((c) => (isRest(c) ? answer : undefined))
    const before = await gw.listObjects('src')

    answer = fail({ kind: 'bad_output', name: 'SfBadOutput', message: 'The Salesforce CLI did not return JSON output: <html>' })
    await expect(gw.listObjects('src', { refresh: true })).rejects.toMatchObject({
      error: { kind: 'bad_output', message: 'The Salesforce CLI did not return JSON output: <html>' },
    })
    answer = ok({ unexpected: true })
    await expect(gw.listObjects('src', { refresh: true })).rejects.toMatchObject({ error: { kind: 'bad_output' } })
    answer = ok([{ errorCode: 'INVALID_SESSION_ID', message: 'Session expired or invalid' }])
    await expect(gw.listObjects('src', { refresh: true })).rejects.toMatchObject({
      error: { kind: 'command_failed', name: 'INVALID_SESSION_ID', message: 'Session expired or invalid' },
    })

    expect(await gw.listObjects('src')).toEqual(before)
  })

  it('falls back to per-object batch describes when `api request rest` is not a sf command, logging once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { gw, calls } = gateway((c) => (isRest(c) ? fail({ message: NOT_A_COMMAND }) : undefined))
    const objects = await gw.listObjects('src')
    expect(objects).toEqual([
      { name: 'Account', label: 'Account', createable: true, queryable: true },
      { name: 'Contact', label: 'Contact', createable: true, queryable: true },
    ])
    const describes = calls.filter(isDescribe)
    expect(describes.map(describedName).sort()).toEqual(['Account', 'Broken__c', 'Contact'])
    expect(describes.every((c) => c.class === 'batch')).toBe(true)
    const list = calls.find((c) => c.args[0] === 'sobject' && c.args[1] === 'list') as CliCommand
    expect(list.args).toEqual(['sobject', 'list', '--sobject', 'all', '--target-org', 'src'])

    // The CLI stays marked as lacking the command: the next org skips it.
    await gw.listObjects('tgt')
    expect(calls.filter(isRest)).toHaveLength(1)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('reports other describe-global failures without falling back', async () => {
    const { gw, calls } = gateway((c) => (isRest(c) ? fail({ name: 'INVALID_SESSION_ID', message: 'Session expired' }) : undefined))
    await expect(gw.listObjects('src')).rejects.toMatchObject({ error: { name: 'INVALID_SESSION_ID' } })
    expect(calls.some(isDescribe)).toBe(false)
  })

  it('updates the object flags in the stored Object_List after a describe (R4.5)', async () => {
    const stale = {
      ...DESCRIBE_GLOBAL,
      sobjects: DESCRIBE_GLOBAL.sobjects.map((o) => (o.name === 'Account' ? { ...o, queryable: false, createable: false } : o)),
    }
    const { gw } = gateway((c) => (isRest(c) ? ok(stale) : undefined))
    expect((await gw.listObjects('src')).find((o) => o.name === 'Account')).toMatchObject({ queryable: false, createable: false })
    await gw.describe('src', 'Account')
    expect((await gw.listObjects('src')).find((o) => o.name === 'Account')).toMatchObject({ queryable: true, createable: true })
  })

  it('stores describes and reads again only on refresh', async () => {
    const { gw, calls } = gateway()
    await gw.describe('src', 'Account')
    await gw.describe('src', 'Account')
    expect(calls.filter(isDescribe)).toHaveLength(1)
    await gw.describe('src', 'Account', { refresh: true })
    expect(calls.filter(isDescribe)).toHaveLength(2)
    expect(calls.filter(isDescribe).every((c) => c.class === 'interactive')).toBe(true)
  })

  it('describes an object in the org and parses its fields', async () => {
    const { gw } = gateway()
    const fields = await gw.describe('tgt', 'account')
    expect(fields.map((f) => f.name)).toEqual(['Id', 'Name', 'Ext__c', 'ParentId'])
    expect(fields.find((f) => f.name === 'ParentId')).toMatchObject({ type: 'reference', referenceTo: ['Account'], nillable: true })
  })

  it('refuses an object that is not in the org or not an API name', async () => {
    const { gw, calls } = gateway()
    await expect(gw.describe('src', 'Opportunity')).rejects.toBeInstanceOf(InvalidGatewayArgumentError)
    await expect(gw.describe('src', '--help')).rejects.toBeInstanceOf(InvalidGatewayArgumentError)
    expect(calls.some((c) => c.args.includes('Opportunity') && c.args[1] === 'describe')).toBe(false)
  })

  it('maps an unexpected describe result to a bad_output gateway error', async () => {
    const { gw } = gateway((c) => (c.args[1] === 'describe' ? ok({ name: 'Account' }) : undefined))
    await expect(gw.describe('src', 'Account')).rejects.toMatchObject({ error: { kind: 'bad_output' } })
  })
})

describe('CliDataGateway: count and running user', () => {
  it('runs a built COUNT() query and returns totalSize', async () => {
    const built = buildCountQuery('Account', { condition: "Name LIKE 'A%'", limit: null }, accountDescribe)
    if (!built.ok) throw new Error('setup')
    const { gw, calls } = gateway((c) => (c.args[1] === 'query' ? ok({ records: [], totalSize: 42, done: true }) : undefined))
    expect(await gw.count('src', built.value)).toBe(42)
    const query = calls.find((c) => c.args[1] === 'query') as CliCommand
    expect(query.args).toEqual(['data', 'query', '--query', built.value, '--target-org', 'src'])
    expect(query.timeoutMs).toBe(DATA_TIMEOUTS.count)
  })

  it('refuses queries that are not what the query builders produce', async () => {
    const { gw, calls } = gateway()
    const bad = [
      "SELECT COUNT() FROM Account WHERE (Name = 'a') OR (Name = 'b')",
      'SELECT COUNT() FROM Account WHERE (Id IN (SELECT AccountId FROM Contact))',
      'SELECT COUNT() FROM Account LIMIT 5',
      'SELECT COUNT() FROM Opportunity',
      'SELECT Id FROM Account',
    ]
    for (const q of bad) await expect(gw.count('src', q)).rejects.toBeInstanceOf(InvalidGatewayArgumentError)
    expect(calls.some((c) => c.args[1] === 'query')).toBe(false)
  })

  it('looks up the running user by a username from `sf org list`', async () => {
    const { gw, calls } = gateway((c) => (c.args[1] === 'query' ? ok({ records: [{ Id: '005000000000001AAA' }], totalSize: 1 }) : undefined))
    expect(await gw.userId('tgt', 'tgt@acme.example.dev')).toBe('005000000000001AAA')
    const query = calls.find((c) => c.args[1] === 'query') as CliCommand
    expect(query.args[3]).toBe("SELECT Id FROM User WHERE Username = 'tgt@acme.example.dev'")
  })

  it('refuses usernames with quotes, backslashes, or spaces, or not in the org list', async () => {
    const { gw } = gateway()
    for (const u of ["x'@a.b", 'x\\@a.b', 'x @a.b', 'other@acme.example']) {
      await expect(gw.userId('tgt', u)).rejects.toBeInstanceOf(InvalidGatewayArgumentError)
    }
  })
})

describe('CliDataGateway: export jobs', () => {
  it('starts an export without waiting, inside the workspace', async () => {
    const query = exportQuery(['Name', 'ParentId'], "Name != null", 100)
    const { gw, calls } = gateway((c) => (c.args[1] === 'export' && c.args[2] === 'bulk' ? ok({ jobId: JOB_ID, filePath: 'x' }) : undefined))
    const out = wsFile('export', 'Account.csv')
    expect(await gw.startExport({ org: 'src', query, outputFile: out })).toEqual({ jobId: JOB_ID })
    const start = calls.find((c) => c.args[1] === 'export') as CliCommand
    const outArg = start.args[start.args.indexOf('--output-file') + 1]
    expect(path.isAbsolute(outArg)).toBe(true)
    expect(path.basename(outArg)).toBe('Account.csv')
    expect(start.args).toEqual([
      'data', 'export', 'bulk', '--query', query, '--output-file', outArg, '--result-format', 'csv',
      '--column-delimiter', 'COMMA', '--line-ending', 'LF', '--wait', '0', '--target-org', 'src',
    ])
    expect(start.timeoutMs).toBe(DATA_TIMEOUTS.exportStart)
  })

  it('refuses output files outside a workspace and fields not in the describe', async () => {
    const { gw, calls } = gateway()
    const query = exportQuery(['Name'])
    for (const outputFile of [path.join(dataDir, 'a.csv'), 'relative.csv', path.join(dataDir, 'migrations', 'not-a-uuid', 'a.csv')]) {
      await expect(gw.startExport({ org: 'src', query, outputFile })).rejects.toBeInstanceOf(WorkspacePathError)
    }
    await expect(gw.startExport({ org: 'src', query: 'SELECT Id, Bogus__c FROM Account', outputFile: wsFile('a.csv') }))
      .rejects.toBeInstanceOf(InvalidGatewayArgumentError)
    expect(calls.some((c) => c.args[1] === 'export')).toBe(false)
  })

  it('reports an expired CLI wait as still running, and a finished export as done', async () => {
    let answer: CliResult<unknown> = fail({ name: 'JobPollingTimeout', message: 'Polling timed out after 30000ms. Job Id = x' })
    const { gw, calls } = gateway((c) => (c.args[1] === 'export' && c.args[2] === 'resume' ? answer : undefined))
    expect(await gw.waitExport({ org: 'src', jobId: JOB_ID })).toEqual({ done: false })
    answer = ok({ totalSize: 3, filePath: wsFile('export', 'Account.csv') })
    expect(await gw.waitExport({ org: 'src', jobId: JOB_ID })).toEqual({ done: true })
    const resume = calls.filter((c) => c.args[2] === 'resume')
    expect(resume[0].args).toEqual(['data', 'export', 'resume', '--job-id', JOB_ID])
    expect(resume[0].timeoutMs).toBe(DATA_TIMEOUTS.exportWait)
  })

  it('throws for a failed export and for an invalid job id', async () => {
    const { gw } = gateway((c) => (c.args[2] === 'resume' ? fail({ name: 'MALFORMED_QUERY', message: 'bad' }) : undefined))
    await expect(gw.waitExport({ org: 'src', jobId: JOB_ID })).rejects.toBeInstanceOf(OrgGatewayError)
    await expect(gw.waitExport({ org: 'src', jobId: '--use-most-recent' })).rejects.toBeInstanceOf(InvalidGatewayArgumentError)
  })
})

describe('CliDataGateway: ingest jobs', () => {
  const startHandler: Handler = (c) => (c.args[2] === 'bulk' ? ok({ jobId: JOB_ID }) : undefined)

  it('starts each operation with the matching bulk command', async () => {
    const { gw, calls } = gateway(startHandler)
    const file = wsFile('transformed', 'Account-1.csv')
    await gw.startIngest({ org: 'tgt', sobject: 'Account', file, op: 'insert' })
    await gw.startIngest({ org: 'tgt', sobject: 'Account', file, op: 'upsert', externalId: 'ext__c' })
    await gw.startIngest({ org: 'tgt', sobject: 'Account', file, op: 'update' })
    await gw.startIngest({ org: 'tgt', sobject: 'Account', file, op: 'delete' })
    const starts = calls.filter((c) => c.args[2] === 'bulk')
    expect(starts.map((c) => c.args[1])).toEqual(['import', 'upsert', 'update', 'delete'])
    const upsert = starts[1]
    const fileArg = upsert.args[upsert.args.indexOf('--file') + 1]
    expect(upsert.args).toEqual([
      'data', 'upsert', 'bulk', '--file', fileArg, '--sobject', 'Account', '--external-id', 'Ext__c',
      '--line-ending', 'LF', '--wait', '0', '--target-org', 'tgt',
    ])
    expect(starts.every((c) => c.timeoutMs === DATA_TIMEOUTS.ingestStart)).toBe(true)
  })

  it('refuses a non-External ID upsert key, an External ID on insert, and an unknown operation', async () => {
    const { gw, calls } = gateway(startHandler)
    const file = wsFile('t.csv')
    await expect(gw.startIngest({ org: 'tgt', sobject: 'Account', file, op: 'upsert', externalId: 'Name' })).rejects.toBeInstanceOf(InvalidGatewayArgumentError)
    await expect(gw.startIngest({ org: 'tgt', sobject: 'Account', file, op: 'upsert' })).rejects.toBeInstanceOf(InvalidGatewayArgumentError)
    await expect(gw.startIngest({ org: 'tgt', sobject: 'Account', file, op: 'insert', externalId: 'Ext__c' })).rejects.toBeInstanceOf(InvalidGatewayArgumentError)
    await expect(gw.startIngest({ org: 'tgt', sobject: 'Account', file, op: 'hardDelete' as never })).rejects.toBeInstanceOf(InvalidGatewayArgumentError)
    expect(calls.some((c) => c.args[2] === 'bulk')).toBe(false)
  })

  it('maps resume outcomes: expired wait, finished with failures, done, and errors', async () => {
    let answer: CliResult<unknown> = fail({ name: 'TimeoutError', message: 'The operation timed out after 30 minutes.' })
    const { gw, calls } = gateway((c) => (c.args[2] === 'resume' ? answer : undefined))
    expect(await gw.waitIngest({ org: 'tgt', jobId: JOB_ID, op: 'insert' })).toEqual({ done: false })
    answer = fail({ name: 'FailedRecordDetailsError', message: 'Job finished being processed but failed to process 2 records.' })
    expect(await gw.waitIngest({ org: 'tgt', jobId: JOB_ID, op: 'insert' })).toEqual({ done: true })
    answer = ok({ jobId: JOB_ID, processedRecords: 2, failedRecords: 0 })
    expect(await gw.waitIngest({ org: 'tgt', jobId: JOB_ID, op: 'delete' })).toEqual({ done: true })
    answer = fail({ name: 'INVALID_SESSION_ID', message: 'Session expired' })
    await expect(gw.waitIngest({ org: 'tgt', jobId: JOB_ID, op: 'update' })).rejects.toBeInstanceOf(OrgGatewayError)
    const resumes = calls.filter((c) => c.args[2] === 'resume')
    expect(resumes[0].args).toEqual(['data', 'import', 'resume', '--job-id', JOB_ID, '--wait', '30'])
    expect(resumes[2].args[1]).toBe('delete')
    expect(resumes[0].timeoutMs).toBe(DATA_TIMEOUTS.ingestWait)
  })

  it('writes `bulk results` into a created workspace folder and returns contained file paths', async () => {
    const { gw, calls } = gateway((c) =>
      c.args[1] === 'bulk' && c.args[2] === 'results'
        ? ok({
            status: 'JobComplete',
            processedRecords: 5,
            successfulRecords: 3,
            failedRecords: 2,
            successFilePath: `${JOB_ID}-success-records.csv`,
            failedFilePath: `${JOB_ID}-failed-records.csv`,
          })
        : undefined,
    )
    const dir = wsFile('results')
    const files = await gw.ingestResults({ org: 'tgt', jobId: JOB_ID, dir })
    expect((await stat(dir)).isDirectory()).toBe(true)
    const call = calls.find((c) => c.args[2] === 'results') as CliCommand
    expect(call.args).toEqual(['data', 'bulk', 'results', '--job-id', JOB_ID, '--target-org', 'tgt'])
    expect(call.cwd && path.basename(call.cwd)).toBe('results')
    expect(path.basename(files.success as string)).toBe(`${JOB_ID}-success-records.csv`)
    expect(path.basename(files.failed as string)).toBe(`${JOB_ID}-failed-records.csv`)
    expect(files).toMatchObject({ unprocessed: null, processed: 5, failedCount: 2 })
  })

  it('returns no files for a job that processed no records, and refuses results outside the workspace', async () => {
    let answer: CliResult<unknown> = fail({ name: 'NoRecordsError', message: 'Unable to get results because the job processed 0 records.' })
    const { gw } = gateway((c) => (c.args[2] === 'results' ? answer : undefined))
    expect(await gw.ingestResults({ org: 'tgt', jobId: JOB_ID, dir: wsFile('results') })).toEqual({
      success: null, failed: null, unprocessed: null, processed: 0, failedCount: 0,
    })
    answer = ok({ processedRecords: 1, successFilePath: '../../../escape.csv' })
    await expect(gw.ingestResults({ org: 'tgt', jobId: JOB_ID, dir: wsFile('results') })).rejects.toBeInstanceOf(WorkspacePathError)
    await expect(gw.ingestResults({ org: 'tgt', jobId: JOB_ID, dir: dataDir })).rejects.toBeInstanceOf(WorkspacePathError)
  })
})

describe('parseDescribeGlobal', () => {
  it('keeps name, label, and flags (custom only when reported), dropping invalid names and duplicates', () => {
    expect(
      parseDescribeGlobal({
        sobjects: [
          { name: 'Account', label: 'Account', custom: false, createable: true, queryable: true },
          { name: 'Account', label: 'Again', createable: false, queryable: false },
          { name: 'Bad Name', label: 'x' },
          { name: 'Thing__c', createable: 'true' },
          { name: 'Widget__c', label: 'Widget', custom: 'true', queryable: true },
          'not an object',
        ],
      }),
    ).toEqual([
      { name: 'Account', label: 'Account', custom: false, createable: true, queryable: true },
      { name: 'Thing__c', label: 'Thing__c', createable: true, queryable: false },
      { name: 'Widget__c', label: 'Widget', custom: true, createable: false, queryable: true },
    ])
  })

  it('throws for a body without an object list', () => {
    for (const raw of [null, [], {}, { sobjects: 'x' }]) expect(() => parseDescribeGlobal(raw)).toThrow(/no object list/)
  })
})

describe('isStillRunning and isIngestFinished fixtures', () => {
  const err = (e: Partial<CliError>): CliError => ({ kind: 'command_failed', name: 'SfCommandFailed', message: '', ...e })

  it('recognizes expired CLI waits', () => {
    expect(isStillRunning(err({ name: 'JobPollingTimeout', message: 'Polling timed out after 30000ms. Job Id = 750' }))).toBe(true)
    expect(isStillRunning(err({ name: 'TimeoutError', message: 'The operation timed out after 30 minutes.' }))).toBe(true)
    expect(isStillRunning(err({ name: 'SfError', message: 'The operation timed out after 30 minutes.\n\nRun "sf data import resume"' }))).toBe(true)
    expect(isStillRunning({ kind: 'timeout', name: 'SfTimeout', message: 'The Salesforce CLI command timed out after 1920 s.' })).toBe(true)
    expect(isStillRunning(err({ name: 'JobFailedError', message: 'Job failed to be processed due to:\n\nInvalidBatch' }))).toBe(false)
    expect(isStillRunning({ kind: 'not_installed', name: 'SfNotInstalled', message: 'x' })).toBe(false)
  })

  it('recognizes finished ingest jobs reported as failures', () => {
    expect(isIngestFinished(err({ name: 'NoProcessedRecordsError', message: "Job finished successfully but it didn't process any record." }))).toBe(true)
    expect(isIngestFinished(err({ name: 'SfError', message: 'Job has been aborted.' }))).toBe(true)
    expect(isIngestFinished(err({ name: 'INVALID_SESSION_ID', message: 'Session expired or invalid' }))).toBe(false)
  })
})

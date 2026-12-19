/**
 * CliDataGateway: the DataGateway backed by the local Salesforce CLI
 * (design: "DataGateway" and "CLI commands").
 *
 * Every command goes through `runSf` (R13.12), which spawns `sf` without a
 * shell, with an argument list, `--json`, the telemetry-off environment, a
 * timeout, and redacted output. Before an argument list is built:
 *
 * - every `org` must be the username or alias of an org in the shared
 *   Org_List (`resolveKnownOrg`, org-metadata-cache R8);
 * - every object name must be in the org's Object_List, and every field
 *   name in the object's describe (`isDescribedName`, R13.10);
 * - a query must be exactly what `buildExportQuery` or `buildCountQuery`
 *   rebuilds from its parts, so its condition passed the SOQL_Filter guard
 *   (R13.11);
 * - every file path must resolve inside a Migration_Workspace or
 *   Comparison_Workspace (`assertInWorkspace`, R13.6, R15.17);
 * - job ids must be Bulk API 2.0 job ids (18 characters starting with 750).
 *
 * Jobs start without waiting (`--wait 0`, which is how current `sf data ...
 * bulk` commands run asynchronously; there is no `--async` flag). A waiter then
 * calls `waitExport` or `waitIngest`, which return `{ done: false }` when the
 * CLI's own wait expired (`isStillRunning`), so the caller can call again
 * (R7.4, R8.5).
 *
 * The Org_List, Object_Lists, and Object_Describes are Org_Details read
 * through the OrgDetailService (org-metadata-cache). An Object_List comes from
 * one describe-global call per org (`sf api request rest .../sobjects`, R4.1);
 * `sf sobject describe` runs only when an object's fields are needed (R4.2),
 * and each describe read from the org updates the object's flags in the
 * stored Object_List (R4.5). A CLI without `sf api request rest` falls back
 * to per-object describes, run as batch commands.
 *
 * The only log line is the one-time notice of that fallback. Record values
 * only ever pass through files in the workspace; CLI messages are already
 * redacted by the CLI_Runner.
 */

import path from 'node:path'

import { getConfig } from '../config'
import { detailKeys, type DetailKind, type DetailValue, type ObjectDescribe } from '../org-details/kinds'
import { getOrgList, resolveKnownOrg, type KnownOrgMatch } from '../org-details/org-list'
import { getOrgDetailService, type GetOptions, type Loader, type OrgDetailService } from '../org-details/service'
import { readDetail, type DetailCollector } from '../org-details/detail-meta'
import { API_VERSION_PATTERN } from '../salesforce/args'
import { InvalidGatewayArgumentError, readCliOrgList } from '../salesforce/cli-gateway'
import { runSf, type CliCommand, type CliError, type CliResult, type CommandClass } from '../salesforce/cli-runner'
import { OrgGatewayError, type AuthorizedOrg } from '../salesforce/gateway'
import {
  DescribeParseError,
  isApiName,
  isExcludedObject,
  parseDescribeGlobal,
  parseFieldDescribe,
  parseSObjectList,
  parseSObjectSummary,
} from './describe'
import { buildCountQuery, buildExportQuery, isDescribedName } from './filter'
import type {
  DataGateway,
  DetailReadOptions,
  FieldInfo,
  IngestOp,
  IngestResultFiles,
  IngestStart,
  JobOutcome,
  SObjectSummary,
} from './gateway'
import {
  assertInWorkspace,
  comparisonsRoot,
  comparisonWorkspace,
  ensureWorkspace,
  isWorkspaceName,
  migrationsRoot,
  migrationWorkspace,
  restrictWorkspaceModes,
  WorkspacePathError,
  type Workspace,
} from './workspace'

/** Per-command timeouts from the design's "CLI commands" table. */
export const DATA_TIMEOUTS = {
  orgList: 30_000,
  list: 60_000,
  describe: 60_000,
  count: 120_000,
  user: 60_000,
  exportStart: 120_000,
  /** `data export resume` polls for up to 30 s, then downloads the records. */
  exportWait: 32 * 60_000,
  ingestStart: 300_000,
  ingestWait: 32 * 60_000,
  results: 300_000,
} as const

/** Minutes passed to `data <op> resume --wait`. */
export const INGEST_WAIT_MINUTES = 30

/**
 * Describes of the fallback Object_List run at most this many at a time. They
 * are batch commands, so the CLI_Runner holds them to MAX_BATCH_SF slots.
 */
export const DESCRIBE_PARALLELISM = 3

/** API version of the describe-global call when the Org_List does not report the org's (R4.1). */
export const DESCRIBE_GLOBAL_API_VERSION = '62.0'

/**
 * Set for the rest of the process once `sf api request rest` turned out not
 * to be a command of the installed CLI; Object_Lists then come from
 * per-object describes.
 */
let describeGlobalMissing = false

function markDescribeGlobalMissing(): void {
  if (describeGlobalMissing) return
  describeGlobalMissing = true
  console.warn(
    'The installed Salesforce CLI has no `sf api request rest` command, so object lists are read with one ' +
      '`sf sobject describe` per object. Update the Salesforce CLI to read them in one call.',
  )
}

/** Test hook: forget that the installed CLI lacks `sf api request rest`. */
export function resetDescribeGlobalSupportForTests(): void {
  describeGlobalMissing = false
}

/** True when the CLI reported that a command does not exist ("... is not a sf command."). */
function isNotACommand(error: CliError): boolean {
  return error.kind === 'command_failed' && /\bis not a sf command\b|\bcommand [\w:-]+ not found\b/i.test(error.message)
}

/**
 * A Salesforce REST error body (`[{ errorCode, message }]`) as a
 * `command_failed` CliError, or null for any other body.
 */
function restError(body: unknown): CliError | null {
  if (!Array.isArray(body) || body.length === 0) return null
  const first: unknown = body[0]
  if (typeof first !== 'object' || first === null) return null
  const { errorCode, message } = first as Record<string, unknown>
  if (typeof errorCode !== 'string' && typeof message !== 'string') return null
  return {
    kind: 'command_failed',
    name: typeof errorCode === 'string' && errorCode !== '' ? errorCode : 'SfCommandFailed',
    message: typeof message === 'string' && message !== '' ? message : 'The describe-global request failed.',
  }
}

/** A Bulk API 2.0 job id, as the `resume` and `bulk results` commands require. */
const BULK_JOB_ID = /^750[A-Za-z0-9]{15}$/

/** A 15- or 18-character Salesforce record id. */
const SALESFORCE_ID = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/

/** The `sf data <command> resume` and `sf data <command> bulk` names of each ingest operation. */
const INGEST_COMMAND: Readonly<Record<IngestOp, string>> = {
  insert: 'import',
  upsert: 'upsert',
  update: 'update',
  delete: 'delete',
}

/** Error names `sf` gives when its own wait expired while the job is still running. */
const STILL_RUNNING_NAMES: ReadonlySet<string> = new Set(['TimeoutError', 'JobPollingTimeout', 'JobPollingTimeoutError'])

/**
 * Error names of `data <op> resume` that mean the job finished, with failed
 * rows, no processed rows, a failed state, or an aborted state. The rows are
 * then read with `bulk results`.
 */
const INGEST_FINISHED_NAMES: ReadonlySet<string> = new Set([
  'FailedRecordDetailsError',
  'NoProcessedRecordsError',
  'JobFailedError',
  'JobAbortedError',
])

const INGEST_FINISHED_MESSAGES: readonly RegExp[] = [
  /^Job finished being processed but failed to process/i,
  /^Job finished successfully but it didn't process any record/i,
  /^Job failed to be processed due to/i,
  /^Job has been aborted/i,
]

/**
 * True when a failed `resume` means only that the CLI stopped waiting and the
 * job is still running, so the wait should be called again (design key
 * decision 2). A CLI_Runner timeout of the wait command counts too: the job
 * keeps running in the org, and calling `resume` again is safe.
 */
export function isStillRunning(error: CliError): boolean {
  if (error.kind === 'timeout') return true
  if (error.kind !== 'command_failed') return false
  if (STILL_RUNNING_NAMES.has(error.name)) return true
  return /\btimed out after\b/i.test(error.message) || /\bpolling time(?:d)? ?out\b/i.test(error.message)
}

/** True when a failed `data <op> resume` reports a job that has finished (R8.5, R10.4). */
export function isIngestFinished(error: CliError): boolean {
  if (error.kind !== 'command_failed') return false
  if (INGEST_FINISHED_NAMES.has(error.name)) return true
  const message = error.message.trim()
  return INGEST_FINISHED_MESSAGES.some((pattern) => pattern.test(message))
}

/** True when `bulk results` refused because the job processed no records. */
function isNoRecords(error: CliError): boolean {
  if (error.kind !== 'command_failed') return false
  return error.name === 'NoRecordsError' || /processed 0 records/i.test(error.message)
}

/* ----------------------------------------------------------------- helpers */

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function badOutput(message: string): OrgGatewayError {
  return new OrgGatewayError({ kind: 'bad_output', name: 'SfBadOutput', message })
}

function unwrap<T>(res: CliResult<T>): T {
  if (!res.ok) throw new OrgGatewayError(res.error)
  return res.result
}

/** Runs a describe parser and turns its parse errors into a `bad_output` gateway error. */
function parsed<T>(fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    if (error instanceof DescribeParseError) throw badOutput(error.message)
    throw error
  }
}

function count(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : null
}

function assertJobId(jobId: unknown): string {
  if (typeof jobId !== 'string' || !BULK_JOB_ID.test(jobId)) {
    throw new InvalidGatewayArgumentError('jobId', 'Not a Bulk API 2.0 job id.')
  }
  return jobId
}

function jobIdOf(result: unknown, command: string): string {
  const jobId = isRecord(result) ? result.jobId : undefined
  if (typeof jobId !== 'string' || !BULK_JOB_ID.test(jobId)) throw badOutput(`\`sf ${command}\` returned no job id.`)
  return jobId
}

/** Runs `fn` over `items` with at most `limit` calls in flight; results keep input order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  let failure: { error: unknown } | null = null
  const worker = async () => {
    while (failure === null && next < items.length) {
      const index = next++
      try {
        results[index] = await fn(items[index])
      } catch (error) {
        failure ??= { error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  if (failure !== null) throw (failure as { error: unknown }).error
  return results
}

/* ------------------------------------------------------------ query forms */

const NAME = '[A-Za-z][A-Za-z0-9_]*'
const EXPORT_QUERY = new RegExp(`^SELECT (Id(?:, ${NAME})*) FROM (${NAME})(?: WHERE \\(([\\s\\S]*)\\))?(?: LIMIT ([1-9][0-9]*))?$`)
const COUNT_QUERY = new RegExp(`^SELECT COUNT\\(\\) FROM (${NAME})(?: WHERE \\(([\\s\\S]*)\\))?$`)

/** The running user's username goes into a quoted SOQL literal, so it may not contain these. */
const UNSAFE_USERNAME = /['\\\s]/

/* ------------------------------------------------------------------ gateway */

type Runner = <T>(command: CliCommand) => Promise<CliResult<T>>

export type CliDataGatewayOptions = {
  /** Runs one `sf` command. Defaults to `runSf`; tests inject a fake. */
  run?: Runner
  /** Data_Directory holding the workspace roots. Defaults to `getConfig().dataDir`. */
  dataDir?: string
  /** Where the Org_List, Object_Lists, and Object_Describes are stored. Defaults to `getOrgDetailService()`. */
  orgDetails?: OrgDetailService
}

export class CliDataGateway implements DataGateway {
  readonly mode = 'cli' as const
  private readonly run: Runner
  private readonly dataDirOverride: string | undefined
  private readonly orgDetails: OrgDetailService | undefined

  constructor(options: CliDataGatewayOptions = {}) {
    this.run = options.run ?? (<T>(command: CliCommand) => runSf<T>(command))
    this.dataDirOverride = options.dataDir
    this.orgDetails = options.orgDetails
  }

  /* ------------------------------------------------------------ describe */

  /**
   * The org's Object_List without the excluded objects (R2.2): the stored
   * `object_list` detail, read with one describe-global call per org
   * (org-metadata-cache R4.1).
   */
  async listObjects(org: string, options: DetailReadOptions = {}): Promise<SObjectSummary[]> {
    const known = await this.knownOrg(org)
    const list = await this.objectList(known, options)
    return list.filter((s) => !isExcludedObject(s.name)).map((s) => ({ ...s }))
  }

  /** The object's Field_Describe, from the stored `object_describe` detail (R4.2). */
  async describe(org: string, sobject: string, options: DetailReadOptions = {}): Promise<FieldInfo[]> {
    const known = await this.knownOrg(org)
    const name = await this.knownObject(known, sobject)
    const { fields } = await this.describeObject(known, name, { read: options })
    return fields.map((f) => ({ ...f, referenceTo: [...f.referenceTo] }))
  }

  async count(org: string, query: string): Promise<number> {
    const known = await this.knownOrg(org)
    const target = known.target
    const checked = await this.checkedQuery(known, query, 'count')
    const result = unwrap(
      await this.run<unknown>({ args: ['data', 'query', '--query', checked, '--target-org', target], timeoutMs: DATA_TIMEOUTS.count, class: 'interactive' }),
    )
    const total = isRecord(result) ? count(result.totalSize) : null
    if (total === null) throw badOutput('`sf data query` returned no record count.')
    return total
  }

  async userId(org: string, username: string): Promise<string> {
    const { target } = await this.knownOrg(org)
    if (typeof username !== 'string' || username === '' || UNSAFE_USERNAME.test(username)) {
      throw new InvalidGatewayArgumentError('username', 'The username cannot contain quotes, backslashes, or spaces.')
    }
    if (!(await this.orgs()).some((o) => o.username === username)) {
      throw new InvalidGatewayArgumentError('username', 'The username is not in the list of orgs authorized in the Salesforce CLI.')
    }
    const query = `SELECT Id FROM User WHERE Username = '${username}'`
    const result = unwrap(
      await this.run<unknown>({ args: ['data', 'query', '--query', query, '--target-org', target], timeoutMs: DATA_TIMEOUTS.user, class: 'interactive' }),
    )
    const records = isRecord(result) && Array.isArray(result.records) ? result.records : null
    if (records === null) throw badOutput('`sf data query` returned an unexpected result.')
    const id = isRecord(records[0]) ? records[0].Id : undefined
    if (typeof id !== 'string' || !SALESFORCE_ID.test(id)) {
      throw new OrgGatewayError({
        kind: 'command_failed',
        name: 'UserNotFound',
        message: 'The running user was not found in the org.',
      })
    }
    return id
  }

  /* -------------------------------------------------------------- export */

  async startExport(input: { org: string; query: string; outputFile: string }): Promise<{ jobId: string }> {
    const known = await this.knownOrg(input.org)
    const target = known.target
    const query = await this.checkedQuery(known, input.query, 'export')
    const { real } = await this.inWorkspace(input.outputFile)
    const result = unwrap(
      await this.run<unknown>({
        args: [
          'data', 'export', 'bulk',
          '--query', query,
          '--output-file', real,
          '--result-format', 'csv',
          '--column-delimiter', 'COMMA',
          '--line-ending', 'LF',
          '--wait', '0',
          '--target-org', target,
        ],
        timeoutMs: DATA_TIMEOUTS.exportStart,
        class: 'batch',
      }),
    )
    return { jobId: jobIdOf(result, 'data export bulk') }
  }

  async waitExport(input: { org: string; jobId: string }): Promise<JobOutcome> {
    await this.knownOrg(input.org)
    const jobId = assertJobId(input.jobId)
    // `data export resume` takes no org or wait flag: the CLI's cache knows the org and the output file.
    const res = await this.run<unknown>({ args: ['data', 'export', 'resume', '--job-id', jobId], timeoutMs: DATA_TIMEOUTS.exportWait, class: 'batch' })
    if (!res.ok) {
      if (isStillRunning(res.error)) return { done: false }
      throw new OrgGatewayError(res.error)
    }
    const filePath = isRecord(res.result) ? res.result.filePath : undefined
    if (typeof filePath === 'string' && filePath !== '') {
      // The CLI wrote the file; give it the workspace file mode (R13.7).
      const { ws } = await this.inWorkspace(filePath)
      await restrictWorkspaceModes(ws)
    }
    return { done: true }
  }

  /* -------------------------------------------------------------- ingest */

  async startIngest(input: IngestStart): Promise<{ jobId: string }> {
    const known = await this.knownOrg(input.org)
    const target = known.target
    const op = input.op
    if (!Object.prototype.hasOwnProperty.call(INGEST_COMMAND, op)) {
      throw new InvalidGatewayArgumentError('op', 'Not a supported ingest operation.')
    }
    const sobject = await this.knownObject(known, input.sobject)
    const { fields } = await this.describeObject(known, sobject)
    const described = { name: sobject, fields }

    let externalId: string | null = null
    if (op === 'upsert') {
      const name = input.externalId
      if (typeof name !== 'string' || !isDescribedName(name, described)) {
        throw new InvalidGatewayArgumentError('externalId', `The External_Id_Field is not a field of ${sobject} in the org.`)
      }
      const field = fields.find((f) => f.name.toLowerCase() === name.toLowerCase()) as FieldInfo
      if (!field.externalId && field.name !== 'Id') {
        throw new InvalidGatewayArgumentError('externalId', `${sobject}.${field.name} is not an External ID field in the org.`)
      }
      externalId = field.name
    } else if (input.externalId !== undefined) {
      throw new InvalidGatewayArgumentError('externalId', 'An External_Id_Field is only used by upsert.')
    }

    const { real } = await this.inWorkspace(input.file)
    const command = INGEST_COMMAND[op]
    const args = ['data', command, 'bulk', '--file', real, '--sobject', sobject]
    if (externalId !== null) args.push('--external-id', externalId)
    args.push('--line-ending', 'LF', '--wait', '0', '--target-org', target)
    const result = unwrap(await this.run<unknown>({ args, timeoutMs: DATA_TIMEOUTS.ingestStart, class: 'batch' }))
    return { jobId: jobIdOf(result, `data ${command} bulk`) }
  }

  async waitIngest(input: { org: string; jobId: string; op: IngestOp }): Promise<JobOutcome> {
    await this.knownOrg(input.org)
    const jobId = assertJobId(input.jobId)
    if (!Object.prototype.hasOwnProperty.call(INGEST_COMMAND, input.op)) {
      throw new InvalidGatewayArgumentError('op', 'Not a supported ingest operation.')
    }
    const res = await this.run<unknown>({
      args: ['data', INGEST_COMMAND[input.op], 'resume', '--job-id', jobId, '--wait', String(INGEST_WAIT_MINUTES)],
      timeoutMs: DATA_TIMEOUTS.ingestWait, class: 'batch',
    })
    if (res.ok) return { done: true }
    if (isStillRunning(res.error)) return { done: false }
    // Row failures, no processed rows, and failed or aborted jobs are finished jobs; `bulk results` has the rows.
    if (isIngestFinished(res.error)) return { done: true }
    throw new OrgGatewayError(res.error)
  }

  async ingestResults(input: { org: string; jobId: string; dir: string }): Promise<IngestResultFiles> {
    const { target } = await this.knownOrg(input.org)
    const jobId = assertJobId(input.jobId)
    const { ws, real } = await this.inWorkspace(input.dir)
    // `bulk results` writes into its working folder, which must exist (a missing cwd looks like a missing CLI).
    const relative = path.relative(await assertInWorkspace(ws, ws.dir), real)
    await ensureWorkspace(ws, ...(relative === '' ? [] : [relative]))
    const dir = await assertInWorkspace(ws, real)

    const res = await this.run<unknown>({
      args: ['data', 'bulk', 'results', '--job-id', jobId, '--target-org', target],
      timeoutMs: DATA_TIMEOUTS.results, class: 'batch',
      cwd: dir,
    })
    if (!res.ok) {
      if (isNoRecords(res.error)) return { success: null, failed: null, unprocessed: null, processed: 0, failedCount: 0 }
      throw new OrgGatewayError(res.error)
    }
    if (!isRecord(res.result)) throw badOutput('`sf data bulk results` returned an unexpected result.')
    const result = res.result
    const processed = count(result.processedRecords)
    if (processed === null) throw badOutput('`sf data bulk results` returned no processed record count.')

    const fileOf = async (value: unknown): Promise<string | null> => {
      if (value === undefined || value === null || value === '') return null
      if (typeof value !== 'string') throw badOutput('`sf data bulk results` returned an unexpected file path.')
      return assertInWorkspace(ws, path.resolve(dir, value))
    }
    const files: IngestResultFiles = {
      success: await fileOf(result.successFilePath),
      failed: await fileOf(result.failedFilePath),
      unprocessed: await fileOf(result.unprocessedFilePath),
      processed,
      failedCount: count(result.failedRecords) ?? 0,
    }
    await restrictWorkspaceModes(ws)
    return files
  }

  /* ------------------------------------------------------------- checks */

  /** `sf org list` through this gateway's runner: the loader of the shared Org_List. */
  private readonly loadOrgList = () => readCliOrgList(this.run, DATA_TIMEOUTS.orgList)

  /** The shared Org_List (org-metadata-cache R8.1). */
  private async orgs(): Promise<AuthorizedOrg[]> {
    return (await getOrgList(this.loadOrgList, { service: this.orgDetails, timeoutMs: DATA_TIMEOUTS.orgList })).value
  }

  /** Checks `org` against the shared Org_List, refreshing it once if the org is not in it (R13.12, Req 4.2, R8.4). */
  private async knownOrg(org: string): Promise<KnownOrgMatch> {
    return resolveKnownOrg(org, this.loadOrgList, { service: this.orgDetails, timeoutMs: DATA_TIMEOUTS.orgList })
  }

  private details(): OrgDetailService {
    return this.orgDetails ?? getOrgDetailService()
  }

  /**
   * One stored Org_Detail. A failed read with a Stored_Copy returns the copy
   * when `options.detail` is given (routes, R3.8) and otherwise rethrows the
   * gateway's own error, so internal callers keep their current errors; the
   * copy itself is unchanged (R1.3, R4.4).
   */
  private async detail<K extends DetailKind>(
    kind: K,
    scope: string,
    key: string,
    load: Loader<K>,
    options: GetOptions & { detail?: DetailCollector },
  ): Promise<DetailValue[K]> {
    const { detail: collector, ...get } = options
    return (await readDetail(kind, () => this.details().get(kind, scope, key, load, get), collector)).value
  }

  /** The stored Object_List of the org, every object included (R4.1). */
  private objectList(org: KnownOrgMatch, options: DetailReadOptions = {}): Promise<SObjectSummary[]> {
    const { kind, scope, key } = detailKeys.objectList(org.username)
    return this.detail(kind, scope, key, () => this.loadObjectList(org), { ...options, timeoutMs: DATA_TIMEOUTS.list })
  }

  /**
   * Reads the Object_List with one describe-global call (R4.1). When the
   * installed CLI has no `sf api request rest`, falls back to the per-object
   * describes for the rest of the process.
   */
  private async loadObjectList(org: KnownOrgMatch): Promise<SObjectSummary[]> {
    if (!describeGlobalMissing) {
      const version = await this.apiVersion(org.username)
      const res = await this.run<unknown>({
        args: ['api', 'request', 'rest', `/services/data/v${version}/sobjects`, '--target-org', org.target],
        timeoutMs: DATA_TIMEOUTS.list,
        class: 'interactive',
        rawJson: true,
      })
      if (res.ok) {
        const error = restError(res.result)
        if (error !== null) throw new OrgGatewayError(error)
        return parsed(() => parseDescribeGlobal(res.result))
      }
      if (!isNotACommand(res.error)) throw new OrgGatewayError(res.error)
      markDescribeGlobalMissing()
    }
    return this.describeEach(org)
  }

  /** The org's `instanceApiVersion` from the Org_List, else DESCRIBE_GLOBAL_API_VERSION. */
  private async apiVersion(username: string): Promise<string> {
    const version = (await this.orgs()).find((o) => o.username === username)?.instanceApiVersion
    return typeof version === 'string' && API_VERSION_PATTERN.test(version) ? version : DESCRIBE_GLOBAL_API_VERSION
  }

  /**
   * The fallback Object_List: `sf sobject list`, then one describe of each
   * candidate as a batch command (CLI_Runner R6). Objects the user cannot
   * describe and excluded objects are left out.
   */
  private async describeEach(org: KnownOrgMatch): Promise<SObjectSummary[]> {
    const result = unwrap(
      await this.run<unknown>({
        args: ['sobject', 'list', '--sobject', 'all', '--target-org', org.target],
        timeoutMs: DATA_TIMEOUTS.list,
        class: 'interactive',
      }),
    )
    const names = parsed(() => parseSObjectList(result)).filter((name) => !isExcludedObject(name))
    const summaries = await mapLimit(names, DESCRIBE_PARALLELISM, async (name) => {
      try {
        // No merge: this list is being read, and each summary goes into it.
        return (await this.describeObject(org, name, { cls: 'batch', merge: false })).summary
      } catch (error) {
        // Some objects cannot be described by every user; leave them out of the list.
        if (error instanceof OrgGatewayError && error.error.kind === 'command_failed') return null
        throw error
      }
    })
    return summaries.filter((s): s is SObjectSummary => s !== null)
  }

  /** The org's spelling of `sobject` when it is in the org's Object_List (R13.10). Refreshes a stored list once. */
  private async knownObject(org: KnownOrgMatch, sobject: string): Promise<string> {
    if (typeof sobject !== 'string' || !isApiName(sobject)) {
      throw new InvalidGatewayArgumentError('sobject', 'Not a valid object API name.')
    }
    const lower = sobject.toLowerCase()
    const find = (list: SObjectSummary[]) => list.find((s) => s.name.toLowerCase() === lower)?.name
    const { kind, scope, key } = detailKeys.objectList(org.username)
    const hadCopy = (await this.details().peek(kind, scope, key)) !== null
    let found = find(await this.objectList(org))
    if (found === undefined && hadCopy) found = find(await this.objectList(org, { refresh: true }))
    if (found === undefined) throw new InvalidGatewayArgumentError('sobject', `The object "${sobject}" is not in the org.`)
    return found
  }

  /**
   * The stored Object_Describe of a name already checked against the
   * Object_List. Each describe read from the org updates the object's flags
   * in the stored Object_List (R4.5), unless `merge` is false.
   */
  private describeObject(
    org: KnownOrgMatch,
    sobject: string,
    opts: { cls?: CommandClass; merge?: boolean; read?: DetailReadOptions } = {},
  ): Promise<ObjectDescribe> {
    const load = async (): Promise<ObjectDescribe> => {
      const result = unwrap(
        await this.run<unknown>({
          args: ['sobject', 'describe', '--sobject', sobject, '--target-org', org.target],
          timeoutMs: DATA_TIMEOUTS.describe,
          class: opts.cls ?? 'interactive',
        }),
      )
      const value = parsed(() => ({ summary: parseSObjectSummary(result), fields: parseFieldDescribe(result) }))
      // A failed merge leaves the list as it was; it never fails the describe.
      if (opts.merge !== false) await this.details().mergeObjectFlags(org.username, value.summary).catch(() => undefined)
      return value
    }
    const { kind, scope, key } = detailKeys.objectDescribe(org.username, sobject)
    return this.detail(kind, scope, key, load, { ...opts.read, timeoutMs: DATA_TIMEOUTS.describe })
  }

  /**
   * Returns `query` when it is exactly what `buildExportQuery` or
   * `buildCountQuery` builds from its own parts against the org's describe:
   * the object is in the org, every field is in the describe (R13.10), and
   * the condition passes the SOQL_Filter guard (R13.11).
   */
  private async checkedQuery(org: KnownOrgMatch, query: string, kind: 'export' | 'count'): Promise<string> {
    const invalid = (message: string) => new InvalidGatewayArgumentError('query', message)
    if (typeof query !== 'string') throw invalid('The query must be text.')
    const match = (kind === 'export' ? EXPORT_QUERY : COUNT_QUERY).exec(query)
    if (!match) throw invalid('The query is not in the form the Data_Migrator builds.')

    const object = await this.knownObject(org, kind === 'export' ? match[2] : match[1])
    const { fields } = await this.describeObject(org, object)
    const described = { name: object, fields }
    const condition = (kind === 'export' ? match[3] : match[2]) ?? null
    const limit = kind === 'export' && match[4] !== undefined ? Number(match[4]) : null
    const filter = { condition, limit }
    const built =
      kind === 'export'
        ? buildExportQuery(object, match[1].split(', ').slice(1), filter, described)
        : buildCountQuery(object, filter, described)
    if (!built.ok) throw invalid(built.error.message)
    if (built.value !== query) throw invalid('The query is not in the form the Data_Migrator builds.')
    return query
  }

  private dataDir(): string {
    return this.dataDirOverride ?? getConfig().dataDir
  }

  /**
   * The workspace that holds `p` and the real path of `p`. `p` must be an
   * absolute path inside a Migration_Workspace or Comparison_Workspace
   * (R13.6, R15.17).
   */
  private async inWorkspace(p: string): Promise<{ ws: Workspace; real: string }> {
    if (typeof p !== 'string' || p === '' || p.includes('\0') || !path.isAbsolute(p)) {
      throw new WorkspacePathError('The file path must be an absolute path inside a workspace folder.')
    }
    const dataDir = this.dataDir()
    const resolved = path.resolve(p)
    const roots: Array<[string, (id: string) => Workspace]> = [
      [migrationsRoot(dataDir), (id) => migrationWorkspace(id, dataDir)],
      [comparisonsRoot(dataDir), (id) => comparisonWorkspace(id, dataDir)],
    ]
    for (const [root, make] of roots) {
      const relative = path.relative(root, resolved)
      if (relative === '' || path.isAbsolute(relative)) continue
      const first = relative.split(/[\\/]+/)[0]
      if (first === '..' || !isWorkspaceName(first)) continue
      const ws = make(first)
      return { ws, real: await assertInWorkspace(ws, resolved) }
    }
    throw new WorkspacePathError('The file path is outside the workspace folders.')
  }
}

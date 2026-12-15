/**
 * CliDataGateway: the DataGateway backed by the local Salesforce CLI
 * (design: "DataGateway" and "CLI commands").
 *
 * Every command goes through `runSf` (R13.12), which spawns `sf` without a
 * shell, with an argument list, `--json`, the telemetry-off environment, a
 * timeout, and redacted output. Before an argument list is built:
 *
 * - every `org` must be the username or alias of an org in the latest
 *   `sf org list` (`assertKnownOrg`);
 * - every object name must be in the org's `sf sobject list`, and every field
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
 * Nothing here logs. Record values only ever pass through files in the
 * workspace; CLI messages are already redacted by the CLI_Runner.
 */

import path from 'node:path'

import { getConfig } from '../config'
import { assertKnownOrg, UnknownOrgError } from '../salesforce/args'
import { InvalidGatewayArgumentError, parseOrgList } from '../salesforce/cli-gateway'
import { runSf, type CliCommand, type CliError, type CliResult } from '../salesforce/cli-runner'
import { OrgGatewayError, type AuthorizedOrg } from '../salesforce/gateway'
import {
  DescribeParseError,
  isApiName,
  isExcludedObject,
  parseFieldDescribe,
  parseSObjectList,
  parseSObjectSummary,
} from './describe'
import { buildCountQuery, buildExportQuery, isDescribedName } from './filter'
import type {
  DataGateway,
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

/** Describes of `listObjects` candidates run at most this many at a time (the CLI_Runner allows 3). */
export const DESCRIBE_PARALLELISM = 3

/** How long an org list, object list, or describe is reused. */
export const DESCRIBE_CACHE_TTL_MS = 10 * 60_000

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
  /** Clock for the describe caches, in milliseconds. Defaults to `Date.now`. */
  now?: () => number
}

type Cached<T> = { value: T; at: number }

export class CliDataGateway implements DataGateway {
  readonly mode = 'cli' as const
  private readonly run: Runner
  private readonly dataDirOverride: string | undefined
  private readonly now: () => number
  private latestOrgs: AuthorizedOrg[] | null = null
  private readonly objectLists = new Map<string, Cached<string[]>>()
  private readonly describes = new Map<string, Cached<{ summary: SObjectSummary; fields: FieldInfo[] }>>()

  constructor(options: CliDataGatewayOptions = {}) {
    this.run = options.run ?? (<T>(command: CliCommand) => runSf<T>(command))
    this.dataDirOverride = options.dataDir
    this.now = options.now ?? Date.now
  }

  /* ------------------------------------------------------------ describe */

  async listObjects(org: string): Promise<SObjectSummary[]> {
    const target = await this.knownOrg(org)
    const names = (await this.objectNames(target)).filter((name) => !isExcludedObject(name))
    const summaries = await mapLimit(names, DESCRIBE_PARALLELISM, async (name) => {
      try {
        return (await this.describeObject(target, name)).summary
      } catch (error) {
        // Some objects cannot be described by every user; leave them out of the list.
        if (error instanceof OrgGatewayError && error.error.kind === 'command_failed') return null
        throw error
      }
    })
    return summaries.filter((s): s is SObjectSummary => s !== null)
  }

  async describe(org: string, sobject: string): Promise<FieldInfo[]> {
    const target = await this.knownOrg(org)
    const name = await this.knownObject(target, sobject)
    return (await this.describeObject(target, name)).fields.map((f) => ({ ...f, referenceTo: [...f.referenceTo] }))
  }

  async count(org: string, query: string): Promise<number> {
    const target = await this.knownOrg(org)
    const checked = await this.checkedQuery(target, query, 'count')
    const result = unwrap(
      await this.run<unknown>({ args: ['data', 'query', '--query', checked, '--target-org', target], timeoutMs: DATA_TIMEOUTS.count }),
    )
    const total = isRecord(result) ? count(result.totalSize) : null
    if (total === null) throw badOutput('`sf data query` returned no record count.')
    return total
  }

  async userId(org: string, username: string): Promise<string> {
    const target = await this.knownOrg(org)
    if (typeof username !== 'string' || username === '' || UNSAFE_USERNAME.test(username)) {
      throw new InvalidGatewayArgumentError('username', 'The username cannot contain quotes, backslashes, or spaces.')
    }
    if (!(await this.orgs()).some((o) => o.username === username)) {
      throw new InvalidGatewayArgumentError('username', 'The username is not in the list of orgs authorized in the Salesforce CLI.')
    }
    const query = `SELECT Id FROM User WHERE Username = '${username}'`
    const result = unwrap(
      await this.run<unknown>({ args: ['data', 'query', '--query', query, '--target-org', target], timeoutMs: DATA_TIMEOUTS.user }),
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
    const target = await this.knownOrg(input.org)
    const query = await this.checkedQuery(target, input.query, 'export')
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
      }),
    )
    return { jobId: jobIdOf(result, 'data export bulk') }
  }

  async waitExport(input: { org: string; jobId: string }): Promise<JobOutcome> {
    await this.knownOrg(input.org)
    const jobId = assertJobId(input.jobId)
    // `data export resume` takes no org or wait flag: the CLI's cache knows the org and the output file.
    const res = await this.run<unknown>({ args: ['data', 'export', 'resume', '--job-id', jobId], timeoutMs: DATA_TIMEOUTS.exportWait })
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
    const target = await this.knownOrg(input.org)
    const op = input.op
    if (!Object.prototype.hasOwnProperty.call(INGEST_COMMAND, op)) {
      throw new InvalidGatewayArgumentError('op', 'Not a supported ingest operation.')
    }
    const sobject = await this.knownObject(target, input.sobject)
    const { fields } = await this.describeObject(target, sobject)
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
    const result = unwrap(await this.run<unknown>({ args, timeoutMs: DATA_TIMEOUTS.ingestStart }))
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
      timeoutMs: DATA_TIMEOUTS.ingestWait,
    })
    if (res.ok) return { done: true }
    if (isStillRunning(res.error)) return { done: false }
    // Row failures, no processed rows, and failed or aborted jobs are finished jobs; `bulk results` has the rows.
    if (isIngestFinished(res.error)) return { done: true }
    throw new OrgGatewayError(res.error)
  }

  async ingestResults(input: { org: string; jobId: string; dir: string }): Promise<IngestResultFiles> {
    const target = await this.knownOrg(input.org)
    const jobId = assertJobId(input.jobId)
    const { ws, real } = await this.inWorkspace(input.dir)
    // `bulk results` writes into its working folder, which must exist (a missing cwd looks like a missing CLI).
    const relative = path.relative(await assertInWorkspace(ws, ws.dir), real)
    await ensureWorkspace(ws, ...(relative === '' ? [] : [relative]))
    const dir = await assertInWorkspace(ws, real)

    const res = await this.run<unknown>({
      args: ['data', 'bulk', 'results', '--job-id', jobId, '--target-org', target],
      timeoutMs: DATA_TIMEOUTS.results,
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

  private async orgs(): Promise<AuthorizedOrg[]> {
    if (this.latestOrgs) return this.latestOrgs
    return this.refreshOrgs()
  }

  private async refreshOrgs(): Promise<AuthorizedOrg[]> {
    const result = unwrap(await this.run<unknown>({ args: ['org', 'list'], timeoutMs: DATA_TIMEOUTS.orgList }))
    this.latestOrgs = parseOrgList(result)
    return this.latestOrgs
  }

  /** Checks `org` against the latest org list, refreshing it once if the org is not in it (R13.12, Req 4.2). */
  private async knownOrg(org: string): Promise<string> {
    if (this.latestOrgs) {
      try {
        return assertKnownOrg(org, this.latestOrgs)
      } catch (error) {
        if (!(error instanceof UnknownOrgError)) throw error
      }
    }
    return assertKnownOrg(org, await this.refreshOrgs())
  }

  private fresh<T>(entry: Cached<T> | undefined): entry is Cached<T> {
    return entry !== undefined && this.now() - entry.at < DESCRIBE_CACHE_TTL_MS
  }

  /** `sf sobject list --sobject all` for `target`, cached. */
  private async objectNames(target: string): Promise<string[]> {
    const cached = this.objectLists.get(target)
    if (this.fresh(cached)) return cached.value
    const result = unwrap(
      await this.run<unknown>({ args: ['sobject', 'list', '--sobject', 'all', '--target-org', target], timeoutMs: DATA_TIMEOUTS.list }),
    )
    const names = parsed(() => parseSObjectList(result))
    this.objectLists.set(target, { value: names, at: this.now() })
    return names
  }

  /** The org's spelling of `sobject` when it is in the org's object list (R13.10). Refreshes the list once. */
  private async knownObject(target: string, sobject: string): Promise<string> {
    if (typeof sobject !== 'string' || !isApiName(sobject)) {
      throw new InvalidGatewayArgumentError('sobject', 'Not a valid object API name.')
    }
    const lower = sobject.toLowerCase()
    const find = (names: string[]) => names.find((n) => n.toLowerCase() === lower)
    let found = find(await this.objectNames(target))
    if (found === undefined) {
      this.objectLists.delete(target)
      found = find(await this.objectNames(target))
    }
    if (found === undefined) throw new InvalidGatewayArgumentError('sobject', `The object "${sobject}" is not in the org.`)
    return found
  }

  /** `sf sobject describe` of a name already checked against the object list, cached. */
  private async describeObject(target: string, sobject: string): Promise<{ summary: SObjectSummary; fields: FieldInfo[] }> {
    const key = `${target}\u0000${sobject}`
    const cached = this.describes.get(key)
    if (this.fresh(cached)) return cached.value
    const result = unwrap(
      await this.run<unknown>({
        args: ['sobject', 'describe', '--sobject', sobject, '--target-org', target],
        timeoutMs: DATA_TIMEOUTS.describe,
      }),
    )
    const value = parsed(() => ({ summary: parseSObjectSummary(result), fields: parseFieldDescribe(result) }))
    this.describes.set(key, { value, at: this.now() })
    return value
  }

  /**
   * Returns `query` when it is exactly what `buildExportQuery` or
   * `buildCountQuery` builds from its own parts against the org's describe:
   * the object is in the org, every field is in the describe (R13.10), and
   * the condition passes the SOQL_Filter guard (R13.11).
   */
  private async checkedQuery(target: string, query: string, kind: 'export' | 'count'): Promise<string> {
    const invalid = (message: string) => new InvalidGatewayArgumentError('query', message)
    if (typeof query !== 'string') throw invalid('The query must be text.')
    const match = (kind === 'export' ? EXPORT_QUERY : COUNT_QUERY).exec(query)
    if (!match) throw invalid('The query is not in the form the Data_Migrator builds.')

    const object = await this.knownObject(target, kind === 'export' ? match[2] : match[1])
    const { fields } = await this.describeObject(target, object)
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

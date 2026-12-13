/**
 * CliOrgGateway: the Org_Gateway backed by the local Salesforce CLI.
 *
 * Every method validates its inputs before building an argument list
 * (Req 4.2, 4.3): org arguments must name an org from the latest `sf org list`,
 * change ids must be safe `Type:FullName` identifiers, job ids must be
 * Salesforce ids, and folders must sit inside a Staging_Project.
 */

import { randomUUID } from 'node:crypto'
import { rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { getConfig } from '@/lib/config'
import { ProjectPathError, resolveProjectPath } from '@/lib/projects/path'
import { filterRecent } from '../changes/filter'
import type { ComponentError, OrgSourceMode, TestFailure, TestLevel } from '../storage/types'
import { assertKnownOrg, formatChangeId, isValidMetadataId, parseChangeId, UnknownOrgError } from './args'
import { getSfLocation, type SfLocation } from './cli-locate'
import { runSf, type CliError, type CliResult } from './cli-runner'
import { fitsCommandLine } from './command-line'
import {
  OrgGatewayError,
  type AuthorizedOrg,
  type ChangeListing,
  type DeployReport,
  type DeployReportStatus,
  type JobInput,
  type OrgChange,
  type OrgGateway,
  type ProjectRetrieveInput,
  type ProjectRetrieveSelection,
  type RetrievedFile,
  type RetrieveProblem,
  type RetrieveResult,
} from './gateway'
import { isSupportedMetadataType, SUPPORTED_METADATA_TYPES } from './metadata-types'
import { writeManifest } from './manifest'
import { createStagingProject, isStagingName, stagingRoot } from './staging'

/** Per-command timeouts from the design's CLI_Runner section. */
export const TIMEOUTS = {
  orgList: 30_000,
  query: 60_000,
  listMetadata: 60_000,
  retrieve: 300_000,
  job: 60_000,
} as const

/** At most this many `org list metadata` commands run at once for one listing. */
export const LIST_METADATA_PARALLELISM = 3

export const SOURCE_MEMBER_QUERY =
  'SELECT MemberType, MemberName, IsNameObsolete, LastModifiedDate, LastModifiedBy.Name FROM SourceMember'

const TEST_LEVELS: ReadonlySet<TestLevel> = new Set(['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg'])

/** A 15- or 18-character Salesforce record id (deploy job ids start with 0Af). */
const SALESFORCE_ID = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/

const REPORT_STATUSES: ReadonlySet<DeployReportStatus> = new Set([
  'Pending',
  'InProgress',
  'Canceling',
  'Succeeded',
  'SucceededPartial',
  'Failed',
  'Canceled',
])

/** Thrown when a non-org argument (change id, job id, folder, test level) is not allowed. */
export class InvalidGatewayArgumentError extends Error {
  readonly code = 'invalid_argument' as const
  readonly argument: string

  constructor(argument: string, message: string) {
    super(message)
    this.name = 'InvalidGatewayArgumentError'
    this.argument = argument
  }
}

export type CliOrgGatewayOptions = {
  /** Root of the Staging_Projects. Defaults to `<dataDir>/staging`. */
  stagingRoot?: string
  /** Platform whose Command_Line_Budget applies. Defaults to `process.platform`. */
  platform?: NodeJS.Platform
  /** How the CLI is started, used to measure the command line. Defaults to `getSfLocation()`. */
  sfLocation?: SfLocation | null
}

/* ----------------------------------------------------------------- helpers */

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The Metadata API returns a single object where a list has one entry. */
function toArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  return value === undefined || value === null ? [] : [value]
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/** Accepts numbers and numeric strings (the Metadata API sometimes sends strings). */
function num(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function numOrNull(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

function bool(value: unknown): boolean {
  return value === true || value === 'true'
}

function badOutput(message: string): OrgGatewayError {
  return new OrgGatewayError({ kind: 'bad_output', name: 'SfBadOutput', message })
}

function unwrap<T>(res: CliResult<T>): T {
  if (!res.ok) throw new OrgGatewayError(res.error)
  return res.result
}

/** True when a SourceMember query error means the org has no Source_Tracking (Req 7.12). */
export function isTrackingUnsupported(error: CliError): boolean {
  if (error.kind !== 'command_failed') return false
  return (
    error.name === 'INVALID_TYPE' ||
    /\bINVALID_TYPE\b/.test(error.message) ||
    /not supported/i.test(error.message)
  )
}

/** Runs `fn` over `items` with at most `limit` calls in flight; results keep input order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  let failed = false
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++
      try {
        results[index] = await fn(items[index])
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/* ------------------------------------------------------------ org list */

const ORG_GROUPS = ['nonScratchOrgs', 'sandboxes', 'scratchOrgs', 'other'] as const

function connectedStatusOf(raw: JsonRecord): string {
  const connected = str(raw.connectedStatus)
  if (connected) return connected
  // Scratch org entries report `status` (Active, Expired) instead.
  if (bool(raw.isExpired)) return 'Expired'
  const status = str(raw.status)
  if (status === 'Active') return 'Connected'
  return status ?? 'Unknown'
}

/** Flattens the `org list` groups into one list, deduplicated by username (first entry wins). */
export function parseOrgList(result: unknown): AuthorizedOrg[] {
  if (!isRecord(result)) throw badOutput('`sf org list` returned an unexpected result.')
  const byUsername = new Map<string, AuthorizedOrg>()
  for (const group of ORG_GROUPS) {
    for (const raw of toArray(result[group])) {
      if (!isRecord(raw)) continue
      const username = str(raw.username)
      if (!username) continue
      const isScratch = group === 'scratchOrgs' || bool(raw.isScratch)
      const existing = byUsername.get(username)
      if (existing) {
        existing.isScratch ||= isScratch
        existing.isSandbox ||= bool(raw.isSandbox)
        existing.alias ??= str(raw.alias)
        existing.orgId ??= str(raw.orgId)
        existing.instanceUrl ??= str(raw.instanceUrl)
        continue
      }
      byUsername.set(username, {
        username,
        alias: str(raw.alias),
        orgId: str(raw.orgId),
        instanceUrl: str(raw.instanceUrl),
        isSandbox: bool(raw.isSandbox),
        isScratch,
        connectedStatus: connectedStatusOf(raw),
      })
    }
  }
  return [...byUsername.values()]
}

/* ------------------------------------------------------------- changes */

/** Maps SourceMember rows: supported types only, safe ids only, newest row per id. */
export function parseSourceMembers(result: unknown): OrgChange[] {
  const records = isRecord(result) ? toArray(result.records) : []
  const newest = new Map<string, { change: OrgChange; time: number }>()
  for (const row of records) {
    if (!isRecord(row)) continue
    const type = str(row.MemberType)
    const name = str(row.MemberName)
    if (!type || !name || !isSupportedMetadataType(type)) continue
    const id = formatChangeId(type, name)
    if (!isValidMetadataId(id)) continue
    const lastModified = str(row.LastModifiedDate) ?? ''
    const time = Date.parse(lastModified)
    const change: OrgChange = {
      id,
      type,
      name,
      modifiedBy: (isRecord(row.LastModifiedBy) ? str(row.LastModifiedBy.Name) : null) ?? '',
      lastModified,
      kind: bool(row.IsNameObsolete) ? 'deleted' : 'changed',
    }
    const previous = newest.get(id)
    const rank = Number.isFinite(time) ? time : -Infinity
    if (!previous || rank > previous.time) newest.set(id, { change, time: rank })
  }
  return [...newest.values()].map((entry) => entry.change)
}

/** Maps `org list metadata` file properties for one type. */
export function parseMetadataList(result: unknown, type: string): OrgChange[] {
  const changes: OrgChange[] = []
  for (const row of toArray(result)) {
    if (!isRecord(row)) continue
    const fullName = str(row.fullName)
    const rowType = str(row.type) ?? type
    if (!fullName || rowType !== type) continue
    const id = formatChangeId(rowType, fullName)
    if (!isValidMetadataId(id)) continue
    changes.push({
      id,
      type: rowType,
      name: fullName,
      modifiedBy: str(row.lastModifiedByName) ?? '',
      lastModified: str(row.lastModifiedDate) ?? '',
      kind: 'changed',
    })
  }
  return changes
}

/* ------------------------------------------------------------ retrieve */

const NOT_FOUND = /Entity of type '([^']+)' named '([^']+)' cannot be found/i
const ENTITY = /Entity of type '([^']+)' named '([^']+)'/i

/**
 * Maps a `project retrieve start` result to the files written per change and
 * the problems reported. Uses `files` (source-format paths on disk) and falls
 * back to `fileProperties`. Components the org does not have ("cannot be
 * found") are not problems: the comparison treats them as absent.
 */
export function parseRetrieveResult(
  result: unknown,
  /** The requested change ids, or null to accept every component (type and manifest retrieves). */
  requested: readonly string[] | null,
  outputDir: string,
): RetrieveResult {
  if (!isRecord(result)) throw badOutput('`sf project retrieve start` returned an unexpected result.')
  const wanted = requested === null ? null : new Set(requested)
  const isWanted = (changeId: string) => wanted === null || wanted.has(changeId)
  const files: RetrievedFile[] = []
  const problems: RetrieveProblem[] = []
  const seen = new Set<string>()
  const addProblem = (changeId: string, problem: string) => {
    if (isWanted(changeId)) problems.push({ changeId, problem })
  }

  const fileEntries = toArray(result.files).filter(isRecord)
  for (const entry of fileEntries) {
    const type = str(entry.type)
    const fullName = str(entry.fullName)
    if (!type || !fullName) continue
    const changeId = formatChangeId(type, fullName)
    if (entry.state === 'Failed') {
      const problem = str(entry.error) ?? 'The component could not be retrieved.'
      if (!NOT_FOUND.test(problem)) addProblem(changeId, problem)
      continue
    }
    const filePath = str(entry.filePath)
    if (!filePath || !isWanted(changeId)) continue
    const relative = path.relative(outputDir, path.resolve(outputDir, filePath))
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) continue
    const fileName = relative.split(path.sep).join('/')
    const key = `${changeId}\n${fileName}`
    if (seen.has(key)) continue
    seen.add(key)
    files.push({ changeId, type, fullName, fileName })
  }

  if (fileEntries.length === 0) {
    for (const entry of toArray(result.fileProperties)) {
      if (!isRecord(entry)) continue
      const type = str(entry.type)
      const fullName = str(entry.fullName)
      const fileName = str(entry.fileName)
      if (!type || !fullName || !fileName || type === 'Package') continue
      const changeId = formatChangeId(type, fullName)
      if (!isWanted(changeId) || seen.has(`${changeId}\n${fileName}`)) continue
      seen.add(`${changeId}\n${fileName}`)
      files.push({ changeId, type, fullName, fileName })
    }
  }

  for (const message of toArray(result.messages)) {
    if (!isRecord(message)) continue
    const problem = str(message.problem)
    if (!problem || NOT_FOUND.test(problem)) continue
    const match = ENTITY.exec(problem)
    if (match) addProblem(formatChangeId(match[1], match[2]), problem)
  }

  return { files, problems }
}

/**
 * Arguments for a Project_Retrieve (R3.2, R3.3). There is no `--output-dir`: the command runs
 * with `cwd` set to the Project_Root, so the CLI places new components in the default
 * Package_Directory itself (design key decision 3). `manifest` is the absolute, already
 * contained manifest path. Inputs must already be validated.
 */
export function buildProjectRetrieveArgs(
  target: string,
  selection: ProjectRetrieveSelection,
  manifest?: string,
): string[] {
  const base = ['project', 'retrieve', 'start', '--target-org', target]
  switch (selection.kind) {
    case 'changes':
      return [...base, ...[...new Set(selection.changeIds)].flatMap((id) => ['--metadata', id])]
    case 'types':
      return [...base, ...[...new Set(selection.metadataTypes)].flatMap((type) => ['--metadata', type])]
    case 'manifest':
      if (!manifest) throw new InvalidGatewayArgumentError('manifestPath', 'A manifest path is required.')
      return [...base, '--manifest', manifest]
  }
}

/* -------------------------------------------------------------- report */

function toComponentError(raw: JsonRecord): ComponentError {
  return {
    component: str(raw.fullName) ?? '',
    type: str(raw.componentType) ?? str(raw.type) ?? '',
    fileName: str(raw.fileName) ?? '',
    line: numOrNull(raw.lineNumber),
    column: numOrNull(raw.columnNumber),
    problem: str(raw.problem) ?? '',
  }
}

function toTestFailure(raw: JsonRecord): TestFailure {
  const namespace = str(raw.namespace)
  const name = str(raw.name) ?? ''
  return {
    className: namespace ? `${namespace}.${name}` : name,
    methodName: str(raw.methodName) ?? '',
    message: str(raw.message) ?? '',
    stackTrace: str(raw.stackTrace),
  }
}

/** Maps the `project deploy report` JSON (a Metadata API deploy status) into a DeployReport. */
export function parseDeployReport(result: unknown): DeployReport {
  if (!isRecord(result)) throw badOutput('`sf project deploy report` returned an unexpected result.')
  const rawStatus = str(result.status)
  const status: DeployReportStatus =
    rawStatus && REPORT_STATUSES.has(rawStatus as DeployReportStatus) ? (rawStatus as DeployReportStatus) : 'Pending'
  const details = isRecord(result.details) ? result.details : {}
  const runTestResult = isRecord(details.runTestResult) ? details.runTestResult : {}
  return {
    status,
    numberComponentsTotal: num(result.numberComponentsTotal),
    numberComponentsDeployed: num(result.numberComponentsDeployed),
    numberComponentErrors: num(result.numberComponentErrors),
    numberTestsTotal: num(result.numberTestsTotal),
    numberTestsCompleted: num(result.numberTestsCompleted),
    numberTestErrors: num(result.numberTestErrors),
    checkOnly: bool(result.checkOnly),
    componentFailures: toArray(details.componentFailures)
      .filter(isRecord)
      .filter((failure) => failure.problemType !== 'Warning')
      .map(toComponentError),
    testFailures: toArray(runTestResult.failures).filter(isRecord).map(toTestFailure),
  }
}

function parseJobId(result: unknown, command: string): { jobId: string } {
  const id = isRecord(result) ? str(result.id) : null
  if (!id || !SALESFORCE_ID.test(id)) throw badOutput(`\`sf ${command}\` did not return a job id.`)
  return { jobId: id }
}

/* ------------------------------------------------------------- gateway */

export class CliOrgGateway implements OrgGateway {
  readonly mode: OrgSourceMode = 'cli'
  private latestOrgs: AuthorizedOrg[] | null = null
  /** Orgs whose SourceMember query was rejected; kept for the server's lifetime. */
  private readonly untracked = new Set<string>()
  private readonly stagingRootOverride: string | undefined
  private readonly platform: NodeJS.Platform
  private readonly sfLocationOverride: SfLocation | null | undefined

  constructor(options: CliOrgGatewayOptions = {}) {
    this.stagingRootOverride = options.stagingRoot
    this.platform = options.platform ?? process.platform
    this.sfLocationOverride = options.sfLocation
  }

  /**
   * The CLI start parts counted toward the command line. When the CLI cannot be located, `runSf`
   * reports it as not installed anyway, so a conservative placeholder (a long Windows path) is
   * enough to decide between `--metadata` and the Manifest_Fallback.
   */
  private sfStartParts(): string[] {
    const location = this.sfLocationOverride === undefined ? getSfLocation() : this.sfLocationOverride
    if (location === null) return ['x'.repeat(260)]
    return [location.executable, ...location.prefixArgs]
  }

  /**
   * Selection arguments for a retrieve of `ids` (already validated and deduplicated). Returns the
   * `--metadata` form when it fits the Command_Line_Budget (R3.1); otherwise writes a manifest in
   * `manifestHome()` and returns the `--manifest` form (R2.1, R2.2).
   */
  private async changeSelectionArgs(
    base: string[],
    ids: string[],
    tail: string[],
    manifestHome: () => Promise<string>,
  ): Promise<string[]> {
    const candidate = [...base, ...ids.flatMap((id) => ['--metadata', id]), ...tail]
    if (fitsCommandLine([...this.sfStartParts(), ...candidate, '--json'], this.platform)) return candidate
    const manifestPath = await writeManifest(await manifestHome(), ids)
    return [...base, '--manifest', manifestPath, ...tail]
  }

  private get stagingRoot(): string {
    return path.resolve(this.stagingRootOverride ?? stagingRoot(getConfig().dataDir))
  }

  async listOrgs(): Promise<AuthorizedOrg[]> {
    const result = unwrap(await runSf<unknown>({ args: ['org', 'list'], timeoutMs: TIMEOUTS.orgList }))
    const orgs = parseOrgList(result)
    this.latestOrgs = orgs
    return orgs.map((org) => ({ ...org }))
  }

  /** Checks `org` against the latest org list, refreshing it once if the org is not in it (Req 4.2). */
  private async knownOrg(org: string): Promise<string> {
    if (this.latestOrgs) {
      try {
        return assertKnownOrg(org, this.latestOrgs)
      } catch (error) {
        if (!(error instanceof UnknownOrgError)) throw error
      }
    }
    await this.listOrgs()
    return assertKnownOrg(org, this.latestOrgs ?? [])
  }

  async listChanges(org: string, options: { windowDays: number; now: Date }): Promise<ChangeListing> {
    const target = await this.knownOrg(org)
    // Key the tracking cache by username so an alias and its username share it.
    const cacheKey = this.latestOrgs?.find((o) => o.username === target || o.alias === target)?.username ?? target

    if (!this.untracked.has(cacheKey)) {
      const res = await runSf<unknown>({
        args: ['data', 'query', '--use-tooling-api', '--target-org', target, '--query', SOURCE_MEMBER_QUERY],
        timeoutMs: TIMEOUTS.query,
      })
      if (res.ok) return { tracking: true, changes: parseSourceMembers(res.result) }
      if (!isTrackingUnsupported(res.error)) throw new OrgGatewayError(res.error)
      this.untracked.add(cacheKey)
    }

    const lists = await mapLimit(SUPPORTED_METADATA_TYPES, LIST_METADATA_PARALLELISM, async (type) => {
      const result = unwrap(
        await runSf<unknown>({
          args: ['org', 'list', 'metadata', '--metadata-type', type, '--target-org', target],
          timeoutMs: TIMEOUTS.listMetadata,
        }),
      )
      return parseMetadataList(result, type)
    })
    return { tracking: false, changes: filterRecent(lists.flat(), options.windowDays, options.now) }
  }

  async retrieve(org: string, changeIds: string[], outputDir: string): Promise<RetrieveResult> {
    if (changeIds.length === 0) throw new InvalidGatewayArgumentError('changeIds', 'Choose at least one change to retrieve.')
    for (const id of changeIds) {
      if (!parseChangeId(id)) throw new InvalidGatewayArgumentError('changeIds', `Not a valid change id: ${JSON.stringify(id)}.`)
    }
    const { project, dir } = this.stagingFolder(outputDir, 'outputDir')
    const target = await this.knownOrg(org)
    const ids = [...new Set(changeIds)]
    // An oversized selection goes in `<Staging_Project>/manifests/`, deleted with the project (R3.6).
    const args = await this.changeSelectionArgs(
      ['project', 'retrieve', 'start', '--target-org', target],
      ids,
      ['--output-dir', dir],
      async () => project,
    )
    const result = unwrap(
      await runSf<unknown>({
        args,
        timeoutMs: TIMEOUTS.retrieve,
        cwd: project,
      }),
    )
    return parseRetrieveResult(result, ids, dir)
  }

  /**
   * Runs `sf project retrieve start` in place, with `cwd` set to the Project_Root (R3.2, R3.3,
   * R3.7). File names in the result are relative to the Project_Root.
   */
  async retrieveToProject(input: ProjectRetrieveInput): Promise<RetrieveResult> {
    const { selection } = input
    const root = this.projectRootOf(input.projectRoot)
    let manifest: string | undefined
    let requested: string[] | null = null
    switch (selection.kind) {
      case 'changes':
        if (!Array.isArray(selection.changeIds) || selection.changeIds.length === 0) {
          throw new InvalidGatewayArgumentError('changeIds', 'Choose at least one change to retrieve.')
        }
        for (const id of selection.changeIds) {
          if (!parseChangeId(id)) throw new InvalidGatewayArgumentError('changeIds', `Not a valid change id: ${JSON.stringify(id)}.`)
        }
        requested = [...new Set(selection.changeIds)]
        break
      case 'types':
        if (!Array.isArray(selection.metadataTypes) || selection.metadataTypes.length === 0) {
          throw new InvalidGatewayArgumentError('metadataTypes', 'Choose at least one metadata type to retrieve.')
        }
        for (const type of selection.metadataTypes) {
          if (typeof type !== 'string' || !isSupportedMetadataType(type)) {
            throw new InvalidGatewayArgumentError('metadataTypes', `Not a supported metadata type: ${JSON.stringify(type)}.`)
          }
        }
        break
      case 'manifest':
        manifest = await this.manifestIn(root, selection.manifestPath)
        break
      default:
        throw new InvalidGatewayArgumentError('selection', 'Choose changes, metadata types, or a manifest to retrieve.')
    }
    const target = await this.knownOrg(input.org)
    // A generated manifest never goes in the Project_Root (R3.5): it lives in a temporary
    // Staging_Project, created only when the Manifest_Fallback is needed and removed afterwards.
    // Typed via `as` so the assignment inside the callback is not narrowed away.
    let tempProject = null as string | null
    try {
      const args =
        selection.kind === 'changes' && requested !== null
          ? await this.changeSelectionArgs(['project', 'retrieve', 'start', '--target-org', target], requested, [], async () => {
              tempProject = await createStagingProject(this.stagingRoot, randomUUID())
              return tempProject
            })
          : buildProjectRetrieveArgs(target, selection, manifest)
      const result = unwrap(
        await runSf<unknown>({
          args,
          timeoutMs: TIMEOUTS.retrieve,
          cwd: root,
        }),
      )
      return parseRetrieveResult(result, requested, root)
    } finally {
      if (tempProject !== null) await rm(tempProject, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }

  /** An absolute Project_Root that is not inside the staging folder. */
  private projectRootOf(value: string): string {
    if (typeof value !== 'string' || value === '' || value.includes('\0') || !path.isAbsolute(value)) {
      throw new InvalidGatewayArgumentError('projectRoot', 'The project folder must be an absolute path.')
    }
    const root = path.resolve(value)
    const relative = path.relative(this.stagingRoot, root)
    if (relative === '' || !(relative.startsWith('..') || path.isAbsolute(relative))) {
      throw new InvalidGatewayArgumentError('projectRoot', 'A project cannot live inside the staging folder.')
    }
    return root
  }

  /** The manifest as an absolute path to an existing `.xml` file inside the Project_Root (R2.2). */
  private async manifestIn(root: string, manifestPath: string): Promise<string> {
    if (typeof manifestPath !== 'string' || manifestPath.trim() === '' || !/\.xml$/i.test(manifestPath)) {
      throw new InvalidGatewayArgumentError('manifestPath', 'The manifest must be an .xml file inside the project.')
    }
    let file: string
    try {
      file = await resolveProjectPath(root, manifestPath)
    } catch (error) {
      if (error instanceof ProjectPathError) {
        throw new InvalidGatewayArgumentError('manifestPath', 'The manifest must be inside the project folder.')
      }
      throw error
    }
    const info = await stat(file).catch(() => null)
    if (!info?.isFile()) throw new InvalidGatewayArgumentError('manifestPath', 'The manifest file does not exist.')
    return file
  }

  async startValidation(input: JobInput): Promise<{ jobId: string }> {
    const { project, dir, target, testLevel } = await this.jobArgs(input)
    // `project deploy validate` does not accept NoTestRun, so a check-only run
    // without tests uses `project deploy start --dry-run` instead.
    const args =
      testLevel === 'NoTestRun'
        ? ['project', 'deploy', 'start', '--dry-run']
        : ['project', 'deploy', 'validate']
    const result = unwrap(
      await runSf<unknown>({
        args: [...args, '--source-dir', dir, '--target-org', target, '--test-level', testLevel, '--async'],
        timeoutMs: TIMEOUTS.job,
        cwd: project,
      }),
    )
    return parseJobId(result, args.join(' '))
  }

  async startDeploy(input: JobInput): Promise<{ jobId: string }> {
    const { project, dir, target, testLevel } = await this.jobArgs(input)
    const result = unwrap(
      await runSf<unknown>({
        args: ['project', 'deploy', 'start', '--source-dir', dir, '--target-org', target, '--test-level', testLevel, '--async'],
        timeoutMs: TIMEOUTS.job,
        cwd: project,
      }),
    )
    return parseJobId(result, 'project deploy start')
  }

  async quickDeploy(input: { targetOrg: string; validationJobId: string }): Promise<{ jobId: string }> {
    const jobId = this.jobId(input.validationJobId)
    const target = await this.knownOrg(input.targetOrg)
    const result = unwrap(
      await runSf<unknown>({
        args: ['project', 'deploy', 'quick', '--job-id', jobId, '--target-org', target, '--async'],
        timeoutMs: TIMEOUTS.job,
      }),
    )
    return parseJobId(result, 'project deploy quick')
  }

  async report(input: { targetOrg: string; jobId: string }): Promise<DeployReport> {
    const jobId = this.jobId(input.jobId)
    const target = await this.knownOrg(input.targetOrg)
    const result = unwrap(
      await runSf<unknown>({
        args: ['project', 'deploy', 'report', '--job-id', jobId, '--target-org', target],
        timeoutMs: TIMEOUTS.job,
      }),
    )
    return parseDeployReport(result)
  }

  async cancel(input: { targetOrg: string; jobId: string }): Promise<void> {
    const jobId = this.jobId(input.jobId)
    const target = await this.knownOrg(input.targetOrg)
    unwrap(
      await runSf<unknown>({
        args: ['project', 'deploy', 'cancel', '--job-id', jobId, '--target-org', target, '--async'],
        timeoutMs: TIMEOUTS.job,
      }),
    )
  }

  /* ------------------------------------------------------------ validation */

  private jobId(value: string): string {
    if (typeof value !== 'string' || !SALESFORCE_ID.test(value)) {
      throw new InvalidGatewayArgumentError('jobId', 'Not a valid deploy job id.')
    }
    return value
  }

  private async jobArgs(input: JobInput) {
    if (!TEST_LEVELS.has(input.testLevel)) {
      throw new InvalidGatewayArgumentError('testLevel', `Not a supported test level: ${JSON.stringify(input.testLevel)}.`)
    }
    const { project, dir } = this.stagingFolder(input.sourceDir, 'sourceDir')
    const target = await this.knownOrg(input.targetOrg)
    return { project, dir, target, testLevel: input.testLevel }
  }

  /**
   * Requires `folder` to be strictly inside a Staging_Project
   * (`<stagingRoot>/<uuid>/...`). Returns the project folder, used as the
   * command's working directory, and the resolved folder.
   */
  private stagingFolder(folder: string, argument: string): { project: string; dir: string } {
    const root = this.stagingRoot
    if (typeof folder !== 'string' || folder === '') {
      throw new InvalidGatewayArgumentError(argument, 'A staging folder is required.')
    }
    const dir = path.resolve(root, folder)
    const segments = path.relative(root, dir).split(path.sep)
    const insideRoot = !path.isAbsolute(path.relative(root, dir)) && segments[0] !== '..'
    if (!insideRoot || segments.length < 2 || !isStagingName(segments[0]) || segments.some((s) => s === '' || s === '..')) {
      throw new InvalidGatewayArgumentError(argument, 'The folder must be inside a staging project.')
    }
    return { project: path.join(root, segments[0]), dir }
  }
}

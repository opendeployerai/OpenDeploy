/**
 * CliLifecycleGateway: the Org_Lifecycle_Gateway backed by the local
 * Salesforce CLI (design "CLI commands and timeouts").
 *
 * - Every command runs through `runSf` (Req 14.1) with the argument builders
 *   from `./args` and the timeouts in `ORG_TIMEOUTS_MS` (Req 14.6).
 * - Every existing-org argument must equal the username or alias of an org in
 *   the shared Org_List (`resolveKnownOrg`, Req 14.3, org-metadata-cache R8):
 *   the stored copy is used, and refreshed once when an org is missing from
 *   it. The login alias is
 *   a new name and passes `validateOrgAlias` in the builder instead.
 * - CLI failures are thrown as `OrgGatewayError` with the CLI's (redacted)
 *   message (Req 1.14). Source_Conflicts and component errors of a push are
 *   returned as results, not thrown (Req 8.3, 8.6).
 * - `login` and `openOrg` return only the fields named in the design; tokens,
 *   auth URLs, and frontdoor URLs never leave this module (Req 1.15, 5.7).
 *
 * The parsers are exported so they can be tested against recorded CLI output.
 */

import path from 'node:path'
import { detailKeys } from '../org-details/kinds'
import { resolveKnownOrg, type KnownOrgMatch } from '../org-details/org-list'
import { getOrgDetailService, type OrgDetailService } from '../org-details/service'
import { readCliOrgList } from '../salesforce/cli-gateway'
import { runSf, type CliCommand, type CliError, type CliResult } from '../salesforce/cli-runner'
import { OrgGatewayError, type AuthorizedOrg } from '../salesforce/gateway'
import type { ComponentError } from '../storage/types'
import {
  cleanExpiredArgs,
  createSandboxArgs,
  createScratchArgs,
  deleteActiveScratchOrgRecordArgs,
  deleteSandboxArgs,
  deleteScratchArgs,
  InvalidOrgArgumentError,
  listSandboxesArgs,
  listScratchOrgsArgs,
  loginArgs,
  openOrgArgs,
  ORG_TIMEOUTS_MS,
  pullArgs,
  pushArgs,
  quotaArgs,
  refreshSandboxArgs,
  resumeSandboxArgs,
  resumeScratchArgs,
  SANDBOX_LICENSE_TYPES,
  sandboxStatusArgs,
  scratchStatusArgs,
  startTestsArgs,
  testProgressArgs,
  testResultArgs,
  type SandboxLicenseType,
} from './args'
import type {
  ActiveScratchOrgRecord,
  LoginInput,
  LoginResult,
  OrgLifecycleGateway,
  PullResult,
  PushPullInput,
  PushResult,
  SandboxCreateInput,
  SandboxInfoRecord,
  SandboxProcessRecord,
  SandboxRef,
  ScratchCreateInput,
  ScratchInfo,
  ScratchInfoStatus,
  ScratchOrgReady,
  ScratchQuota,
  SourceConflict,
  TestRunFailure,
  TestRunInput,
  TestRunProgress,
  TestRunResult,
} from './gateway'
import { isSalesforceId } from './validate'

// ---------------------------------------------------------------------------
// Helpers

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  return value === undefined || value === null ? [] : [value]
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/** A non-negative integer from a number or numeric string, or 0. */
function count(value: unknown): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

function numOrNull(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

function records(result: unknown): JsonRecord[] {
  return isRecord(result) ? toArray(result.records).filter(isRecord) : []
}

function badOutput(message: string): OrgGatewayError {
  return new OrgGatewayError({ kind: 'bad_output', name: 'SfBadOutput', message })
}

/** The CliError without its raw payload, so callers never hold the CLI's JSON. */
function withoutPayload(error: CliError): CliError {
  return { kind: error.kind, name: error.name, message: error.message }
}

function failure(error: CliError): OrgGatewayError {
  return new OrgGatewayError(withoutPayload(error))
}

function unwrap<T>(res: CliResult<T>): T {
  if (!res.ok) throw failure(res.error)
  return res.result
}

/** `filePath` relative to `root`, with forward slashes. Paths outside `root` are kept as given. */
export function relativeToRoot(root: string, filePath: string): string {
  const absolute = path.resolve(root, filePath)
  const relative = path.relative(root, absolute)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return filePath
  return relative.split(path.sep).join('/')
}

// ---------------------------------------------------------------------------
// Login and open

/** Keeps only `username`, `orgId`, and `instanceUrl` from `sf org login web` (Req 1.15). */
export function parseLoginResult(result: unknown): LoginResult {
  const username = isRecord(result) ? str(result.username) : null
  const orgId = isRecord(result) ? str(result.orgId) : null
  const instanceUrl = isRecord(result) ? str(result.instanceUrl) : null
  if (!username || !orgId || !instanceUrl) throw badOutput('`sf org login web` did not return the org it authorized.')
  return { username, orgId, instanceUrl }
}

// ---------------------------------------------------------------------------
// Dev Hub and scratch orgs

/** Picks `ActiveScratchOrgs` and `DailyScratchOrgs` from `sf org list limits` (Req 4.1). */
export function parseQuota(result: unknown): ScratchQuota {
  const limits = new Map<string, { max: number; remaining: number }>()
  for (const raw of toArray(result)) {
    if (!isRecord(raw)) continue
    const name = str(raw.name)
    if (name) limits.set(name, { max: count(raw.max), remaining: count(raw.remaining) })
  }
  const active = limits.get('ActiveScratchOrgs')
  const daily = limits.get('DailyScratchOrgs')
  if (!active || !daily) {
    throw badOutput('`sf org list limits` did not report the ActiveScratchOrgs and DailyScratchOrgs limits. Is Dev Hub enabled in this org?')
  }
  return { active, daily }
}

/** The YYYY-MM-DD part of a date or date-time string. */
function datePart(value: string): string {
  return /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : value
}

/** Maps `ActiveScratchOrg` rows; rows without an id or username are skipped (Req 5.1). */
export function parseActiveScratchOrgs(result: unknown): ActiveScratchOrgRecord[] {
  const rows: ActiveScratchOrgRecord[] = []
  for (const raw of records(result)) {
    const id = str(raw.Id)
    const username = str(raw.SignupUsername)
    if (!id || !username) continue
    const createdBy = isRecord(raw.CreatedBy) ? str(raw.CreatedBy.Name) : null
    rows.push({
      id,
      username,
      orgId: str(raw.ScratchOrg) ?? '',
      edition: str(raw.Edition) ?? '',
      createdBy: createdBy ?? '',
      createdDate: str(raw.CreatedDate) ?? '',
      expirationDate: datePart(str(raw.ExpirationDate) ?? ''),
    })
  }
  return rows
}

function checkedId(value: string | null, command: string, what: string): string {
  if (value === null || !isSalesforceId(value).ok) throw badOutput(`\`sf ${command}\` did not return ${what}.`)
  return value
}

/** The ScratchOrgInfo id (2SR...) from `sf org create scratch --async` (Req 6.10). */
export function parseScratchCreate(result: unknown): { jobId: string } {
  const info = isRecord(result) && isRecord(result.scratchOrgInfo) ? result.scratchOrgInfo : null
  const id = (info ? str(info.Id) : null) ?? (isRecord(result) ? (str(result.jobId) ?? str(result.id)) : null)
  return { jobId: checkedId(id, 'org create scratch', 'a job id') }
}

const SCRATCH_STATUSES: ReadonlySet<ScratchInfoStatus> = new Set(['New', 'Creating', 'Active', 'Error', 'Deleted'])

/** The status of one `ScratchOrgInfo` record (Req 6.11, 6.16). */
export function parseScratchInfo(result: unknown): ScratchInfo {
  const row = records(result)[0]
  if (!row) throw badOutput('The scratch org creation request was not found in the Dev Hub.')
  const status = str(row.Status)
  if (!status || !SCRATCH_STATUSES.has(status as ScratchInfoStatus)) {
    throw badOutput(`The scratch org creation request has an unknown status: ${JSON.stringify(status)}.`)
  }
  const expiration = str(row.ExpirationDate)
  return {
    status: status as ScratchInfoStatus,
    errorCode: str(row.ErrorCode),
    username: str(row.SignupUsername),
    orgId: str(row.ScratchOrg),
    expirationDate: expiration ? datePart(expiration) : null,
  }
}

/** The new org from `sf org resume scratch` (Req 6.12). Auth fields other than these are dropped. */
export function parseScratchResume(result: unknown): ScratchOrgReady {
  const root = isRecord(result) ? result : {}
  const info = isRecord(root.scratchOrgInfo) ? root.scratchOrgInfo : {}
  const auth = isRecord(root.authFields) ? root.authFields : {}
  const username = str(root.username) ?? str(info.SignupUsername) ?? str(auth.username)
  const orgId = str(root.orgId) ?? str(auth.orgId) ?? str(info.ScratchOrg)
  const expiration = str(info.ExpirationDate) ?? str(auth.expirationDate)
  if (!username || !orgId || !expiration) {
    throw badOutput('`sf org resume scratch` did not return the new org\'s username, org id, and expiration date.')
  }
  return { username, orgId, expirationDate: datePart(expiration) }
}

// ---------------------------------------------------------------------------
// Push and pull

function fileEntries(result: unknown): JsonRecord[] {
  return isRecord(result) ? toArray(result.files).filter(isRecord) : []
}

/** True when a failed push or pull reports Source_Conflicts (Req 8.6). */
export function isConflictError(error: CliError): boolean {
  return error.kind === 'command_failed' && /conflict/i.test(error.name) && Array.isArray(error.payload?.data)
}

/** The conflicting components of a `SourceConflictError`, deduplicated, paths relative to the root. */
export function parseConflicts(data: unknown, projectRoot: string): SourceConflict[] {
  const seen = new Set<string>()
  const conflicts: SourceConflict[] = []
  for (const raw of toArray(data)) {
    if (!isRecord(raw)) continue
    const type = str(raw.type)
    const fullName = str(raw.fullName)
    if (!type || !fullName) continue
    const filePath = str(raw.filePath)
    const entry = { type, fullName, filePath: filePath ? relativeToRoot(projectRoot, filePath) : '' }
    const key = `${entry.type}\n${entry.fullName}\n${entry.filePath}`
    if (seen.has(key)) continue
    seen.add(key)
    conflicts.push(entry)
  }
  return conflicts
}

/** The deployed files of a successful `sf project deploy start` (Req 8.3). */
export function parseDeployed(result: unknown, projectRoot: string): Extract<PushResult, { ok: true }>['deployed'] {
  const deployed: Extract<PushResult, { ok: true }>['deployed'] = []
  for (const raw of fileEntries(result)) {
    const type = str(raw.type)
    const fullName = str(raw.fullName)
    const state = str(raw.state) ?? ''
    if (!type || !fullName || state === 'Failed') continue
    const filePath = str(raw.filePath)
    deployed.push({ type, fullName, filePath: filePath ? relativeToRoot(projectRoot, filePath) : '', state })
  }
  return deployed
}

/**
 * The component errors of a failed `sf project deploy start` (Req 8.3). Uses the
 * failed `files` entries (source paths) and falls back to the Metadata API
 * `details.componentFailures`. Warnings are not errors.
 */
export function parseDeployErrors(result: unknown, projectRoot: string): ComponentError[] {
  const errors: ComponentError[] = []
  for (const raw of fileEntries(result)) {
    if (raw.state !== 'Failed' || raw.problemType === 'Warning') continue
    const filePath = str(raw.filePath)
    errors.push({
      component: str(raw.fullName) ?? '',
      type: str(raw.type) ?? '',
      fileName: filePath ? relativeToRoot(projectRoot, filePath) : '',
      line: numOrNull(raw.lineNumber),
      column: numOrNull(raw.columnNumber),
      problem: str(raw.error) ?? str(raw.problem) ?? 'The component could not be deployed.',
    })
  }
  if (errors.length > 0) return errors
  const details = isRecord(result) && isRecord(result.details) ? result.details : {}
  for (const raw of toArray(details.componentFailures)) {
    if (!isRecord(raw) || raw.problemType === 'Warning') continue
    errors.push({
      component: str(raw.fullName) ?? '',
      type: str(raw.componentType) ?? str(raw.type) ?? '',
      fileName: str(raw.fileName) ?? '',
      line: numOrNull(raw.lineNumber),
      column: numOrNull(raw.columnNumber),
      problem: str(raw.problem) ?? 'The component could not be deployed.',
    })
  }
  return errors
}

/** The retrieved files of `sf project retrieve start`, relative to the Project_Root (Req 8.5). */
export function parseRetrieved(result: unknown, projectRoot: string): Extract<PullResult, { ok: true }>['files'] {
  const files: Extract<PullResult, { ok: true }>['files'] = []
  const seen = new Set<string>()
  for (const raw of fileEntries(result)) {
    const type = str(raw.type)
    const fullName = str(raw.fullName)
    const filePath = str(raw.filePath)
    if (!type || !fullName || !filePath || raw.state === 'Failed') continue
    const relative = relativeToRoot(projectRoot, filePath)
    if (seen.has(relative)) continue
    seen.add(relative)
    files.push({ filePath: relative, type, fullName })
  }
  return files
}

/** The first problem of a failed retrieve, for the error message. */
function retrieveProblem(result: unknown): string | null {
  for (const raw of fileEntries(result)) {
    if (raw.state === 'Failed') {
      const problem = str(raw.error) ?? str(raw.problem)
      if (problem) return `${str(raw.type) ?? ''}:${str(raw.fullName) ?? ''}: ${problem}`
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Apex tests

/** The test run id (707...) from `sf apex run test` without `--wait` (Req 9.4). */
export function parseTestRunStart(result: unknown): { testRunId: string } {
  const id = isRecord(result) ? str(result.testRunId) : null
  return { testRunId: checkedId(id, 'apex run test', 'a test run id') }
}

const TEST_RUN_STATUSES: ReadonlySet<TestRunProgress['status']> = new Set([
  'Queued',
  'Processing',
  'Completed',
  'Failed',
  'Aborted',
])

/**
 * The progress of one `ApexTestRunResult` (Req 9.5). The record appears a
 * moment after the run is enqueued, so a missing record reads as Queued.
 */
export function parseTestProgress(result: unknown): TestRunProgress {
  const row = records(result)[0]
  if (!row) return { status: 'Queued', completed: 0, enqueued: 0, failed: 0 }
  const status = str(row.Status)
  if (!status || !TEST_RUN_STATUSES.has(status as TestRunProgress['status'])) {
    throw badOutput(`The Apex test run has an unknown status: ${JSON.stringify(status)}.`)
  }
  return {
    status: status as TestRunProgress['status'],
    completed: count(row.MethodsCompleted),
    enqueued: count(row.MethodsEnqueued),
    failed: count(row.MethodsFailed),
  }
}

/** `"87%"`, `"87.5"`, or 87 as a number; anything else as null. */
function percent(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const match = /^\s*(\d+(?:\.\d+)?)\s*%?\s*$/.exec(value)
  return match ? Number(match[1]) : null
}

const FAILED_OUTCOMES = new Set(['Fail', 'CompileFail'])

/** Counts, coverage, and failures from `sf apex get test --code-coverage` (Req 9.6, 9.7, 9.8). */
export function parseTestResult(result: unknown): TestRunResult {
  if (!isRecord(result) || !isRecord(result.summary)) {
    throw badOutput('`sf apex get test` returned an unexpected result.')
  }
  const summary = result.summary
  const failures: TestRunFailure[] = []
  for (const raw of toArray(result.tests)) {
    if (!isRecord(raw) || !FAILED_OUTCOMES.has(str(raw.Outcome) ?? '')) continue
    const apexClass = isRecord(raw.ApexClass) ? raw.ApexClass : {}
    const name = str(apexClass.Name) ?? str(raw.FullName)?.split('.')[0] ?? ''
    const namespace = str(apexClass.NamespacePrefix)
    failures.push({
      className: namespace ? `${namespace}.${name}` : name,
      methodName: str(raw.MethodName) ?? '',
      message: str(raw.Message) ?? '',
      stackTrace: str(raw.StackTrace),
    })
  }
  return {
    passed: count(summary.passing),
    failed: count(summary.failing),
    skipped: count(summary.skipped),
    coveragePercent: percent(summary.testRunCoverage) ?? percent(summary.orgWideCoverage),
    failures,
  }
}

// ---------------------------------------------------------------------------
// Sandboxes

/** Tooling API license names ("DEVELOPER PRO") mapped to the CLI's (`DEVELOPER_PRO`). */
function licenseTypeOf(value: string | null): SandboxLicenseType | null {
  if (!value) return null
  const normalized = value.trim().toUpperCase().replace(/[\s-]+/g, '_')
  return (SANDBOX_LICENSE_TYPES as readonly string[]).includes(normalized) ? (normalized as SandboxLicenseType) : null
}

/** `SandboxInfo` rows (Req 10.1). Rows without a name or with an unknown license type are skipped. */
export function parseSandboxInfos(result: unknown): SandboxInfoRecord[] {
  const infos: SandboxInfoRecord[] = []
  for (const raw of records(result)) {
    const id = str(raw.Id)
    const name = str(raw.SandboxName)
    const licenseType = licenseTypeOf(str(raw.LicenseType))
    if (!id || !name || !licenseType) continue
    infos.push({ id, name, licenseType, description: str(raw.Description) })
  }
  return infos
}

function toSandboxProcess(raw: JsonRecord): SandboxProcessRecord | null {
  const name = str(raw.SandboxName)
  const status = str(raw.Status)
  if (!name || !status) return null
  const progress = numOrNull(raw.CopyProgress)
  return {
    name,
    status,
    copyProgress: progress === null ? 0 : Math.min(100, Math.max(0, progress)),
    createdDate: str(raw.CreatedDate) ?? '',
  }
}

/** `SandboxProcess` rows (Req 10.2, 10.7, 11.3). */
export function parseSandboxProcesses(result: unknown): SandboxProcessRecord[] {
  return records(result)
    .map(toSandboxProcess)
    .filter((p): p is SandboxProcessRecord => p !== null)
}

/**
 * The sandbox username from `sf org resume sandbox` (Req 10.8, 11.4). The CLI
 * returns the SandboxProcess, which has no username, so when none is present
 * the username is built the way Salesforce names sandbox users:
 * `<production username>.<sandbox name lowercased>`.
 */
export function parseSandboxResume(result: unknown, productionUsername: string | null, name: string): { username: string } {
  const root = isRecord(result) ? result : {}
  const username = str(root.username) ?? str(root.SandboxUsername) ?? str(root.sandboxUsername)
  if (username) return { username }
  if (!productionUsername) throw badOutput('`sf org resume sandbox` did not return the sandbox username.')
  return { username: `${productionUsername}.${name.toLowerCase()}` }
}

// ---------------------------------------------------------------------------
// Gateway

/** Timeout of the gateway's own `sf org list` read. */
const ORG_LIST_TIMEOUT_MS = 30_000

export type RunSf = <T>(command: CliCommand) => Promise<CliResult<T>>

export type CliLifecycleGatewayOptions = {
  /** Runs one `sf` command. Defaults to the CLI_Runner's `runSf`. */
  run?: RunSf
  /** Reads `sf org list`. Defaults to `org list` through `run`, parsed by `parseOrgList`. */
  listOrgs?: () => Promise<AuthorizedOrg[]>
  /** Where the shared Org_List is stored. Defaults to `getOrgDetailService()`. */
  orgDetails?: OrgDetailService
}

export class CliLifecycleGateway implements OrgLifecycleGateway {
  readonly mode = 'cli' as const
  private readonly run: RunSf
  private readonly readOrgList: () => Promise<AuthorizedOrg[]>
  private readonly orgDetails: OrgDetailService | undefined

  constructor(options: CliLifecycleGatewayOptions = {}) {
    this.run = options.run ?? ((command) => runSf(command))
    this.readOrgList = options.listOrgs ?? (() => readCliOrgList(this.run, ORG_LIST_TIMEOUT_MS))
    this.orgDetails = options.orgDetails
  }

  /**
   * Commands that add or remove authorizations mark the shared Org_List
   * stale, so the next read starts a refresh. Never throws.
   */
  private async forgetOrgs(): Promise<void> {
    const { kind, scope, key } = detailKeys.orgList()
    await (this.orgDetails ?? getOrgDetailService()).invalidate(kind, scope, key).catch(() => undefined)
  }

  /** `org` checked against the shared Org_List, refreshing it once on a miss (Req 14.3, R8.4). */
  private async resolveOrg(org: string): Promise<KnownOrgMatch> {
    return resolveKnownOrg(org, this.readOrgList, { service: this.orgDetails, timeoutMs: ORG_LIST_TIMEOUT_MS })
  }

  private async knownOrg(org: string): Promise<string> {
    return (await this.resolveOrg(org)).target
  }

  private async exec<T>(command: CliCommand): Promise<T> {
    return unwrap(await this.run<T>(command))
  }

  async login(input: LoginInput): Promise<LoginResult> {
    const args = loginArgs({ alias: input.alias, instanceUrl: input.instanceUrl })
    try {
      return parseLoginResult(await this.exec({ args, timeoutMs: ORG_TIMEOUTS_MS.login, class: 'batch', signal: input.signal }))
    } finally {
      await this.forgetOrgs()
    }
  }

  async openOrg(org: string): Promise<void> {
    const target = await this.knownOrg(org)
    // The result holds a frontdoor URL with a session id; it is discarded (Req 5.7).
    await this.exec({ args: openOrgArgs(target), timeoutMs: ORG_TIMEOUTS_MS.openOrg, class: 'interactive' })
  }

  async readQuota(devHub: string): Promise<ScratchQuota> {
    const hub = await this.knownOrg(devHub)
    return parseQuota(await this.exec({ args: quotaArgs(hub), timeoutMs: ORG_TIMEOUTS_MS.quota, class: 'interactive' }))
  }

  async listActiveScratchOrgs(devHub: string): Promise<ActiveScratchOrgRecord[]> {
    const hub = await this.knownOrg(devHub)
    return parseActiveScratchOrgs(
      await this.exec({ args: listScratchOrgsArgs(hub), timeoutMs: ORG_TIMEOUTS_MS.listScratchOrgs, class: 'interactive' }),
    )
  }

  async startScratchCreate(input: ScratchCreateInput): Promise<{ jobId: string }> {
    const hub = await this.knownOrg(input.devHub)
    const args = createScratchArgs({ ...input, devHub: hub })
    return parseScratchCreate(await this.exec({ args, timeoutMs: ORG_TIMEOUTS_MS.createScratch, class: 'batch' }))
  }

  async readScratchInfo(devHub: string, jobId: string): Promise<ScratchInfo> {
    const hub = await this.knownOrg(devHub)
    return parseScratchInfo(
      await this.exec({ args: scratchStatusArgs(hub, jobId), timeoutMs: ORG_TIMEOUTS_MS.scratchStatus, class: 'interactive' }),
    )
  }

  async resumeScratch(jobId: string): Promise<ScratchOrgReady> {
    const args = resumeScratchArgs(jobId)
    try {
      return parseScratchResume(await this.exec({ args, timeoutMs: ORG_TIMEOUTS_MS.resumeScratch, class: 'batch' }))
    } finally {
      await this.forgetOrgs()
    }
  }

  async deleteScratch(org: string): Promise<void> {
    const target = await this.knownOrg(org)
    try {
      await this.exec({ args: deleteScratchArgs(target), timeoutMs: ORG_TIMEOUTS_MS.deleteScratch, class: 'batch' })
    } finally {
      await this.forgetOrgs()
    }
  }

  async deleteActiveScratchOrgRecord(devHub: string, recordId: string): Promise<void> {
    const hub = await this.knownOrg(devHub)
    await this.exec({ args: deleteActiveScratchOrgRecordArgs(hub, recordId), timeoutMs: ORG_TIMEOUTS_MS.deleteRecord, class: 'batch' })
  }

  async cleanExpired(): Promise<void> {
    try {
      await this.exec({ args: cleanExpiredArgs(), timeoutMs: ORG_TIMEOUTS_MS.cleanExpired, class: 'batch' })
    } finally {
      await this.forgetOrgs()
    }
  }

  async push(input: PushPullInput): Promise<PushResult> {
    const root = projectRootOf(input.projectRoot)
    const target = await this.knownOrg(input.org)
    const res = await this.run<unknown>({
      args: pushArgs({ org: target, ignoreConflicts: input.ignoreConflicts }),
      timeoutMs: ORG_TIMEOUTS_MS.push, class: 'batch',
      cwd: root,
      keepFailurePayload: true,
    })
    if (res.ok) return { ok: true, deployed: parseDeployed(res.result, root) }
    if (isConflictError(res.error)) {
      const conflicts = parseConflicts(res.error.payload?.data, root)
      if (conflicts.length > 0) return { ok: false, conflicts }
    }
    if (res.error.kind === 'command_failed') {
      const errors = parseDeployErrors(res.error.payload?.result, root)
      if (errors.length > 0) return { ok: false, errors }
    }
    throw failure(res.error)
  }

  async pull(input: PushPullInput): Promise<PullResult> {
    const root = projectRootOf(input.projectRoot)
    const target = await this.knownOrg(input.org)
    const res = await this.run<unknown>({
      args: pullArgs({ org: target, ignoreConflicts: input.ignoreConflicts }),
      timeoutMs: ORG_TIMEOUTS_MS.pull, class: 'batch',
      cwd: root,
      keepFailurePayload: true,
    })
    if (res.ok) return { ok: true, files: parseRetrieved(res.result, root) }
    if (isConflictError(res.error)) {
      const conflicts = parseConflicts(res.error.payload?.data, root)
      if (conflicts.length > 0) return { ok: false, conflicts }
    }
    const problem = res.error.kind === 'command_failed' ? retrieveProblem(res.error.payload?.result) : null
    throw failure(problem ? { ...res.error, message: `${res.error.message} ${problem}`.trim() } : res.error)
  }

  async startTests(input: TestRunInput): Promise<{ testRunId: string }> {
    const target = await this.knownOrg(input.org)
    const args = startTestsArgs({ ...input, org: target })
    return parseTestRunStart(await this.exec({ args, timeoutMs: ORG_TIMEOUTS_MS.startTests, class: 'batch' }))
  }

  async readTestProgress(org: string, testRunId: string): Promise<TestRunProgress> {
    const target = await this.knownOrg(org)
    return parseTestProgress(
      await this.exec({ args: testProgressArgs(target, testRunId), timeoutMs: ORG_TIMEOUTS_MS.testProgress, class: 'interactive' }),
    )
  }

  async readTestResult(org: string, testRunId: string): Promise<TestRunResult> {
    const target = await this.knownOrg(org)
    const res = await this.run<unknown>({
      args: testResultArgs(target, testRunId),
      timeoutMs: ORG_TIMEOUTS_MS.testResult, class: 'batch',
      keepFailurePayload: true,
    })
    if (res.ok) return parseTestResult(res.result)
    // The CLI exits with code 100 when tests failed but still prints the full result.
    const payload = res.error.kind === 'command_failed' ? res.error.payload?.result : undefined
    if (isRecord(payload) && isRecord(payload.summary)) return parseTestResult(payload)
    throw failure(res.error)
  }

  async listSandboxes(productionOrg: string): Promise<{ infos: SandboxInfoRecord[]; processes: SandboxProcessRecord[] }> {
    const prod = await this.knownOrg(productionOrg)
    const args = listSandboxesArgs(prod)
    const [infos, processes] = await Promise.all([
      this.exec({ args: args.infos, timeoutMs: ORG_TIMEOUTS_MS.listSandboxes, class: 'interactive' }),
      this.exec({ args: args.processes, timeoutMs: ORG_TIMEOUTS_MS.listSandboxes, class: 'interactive' }),
    ])
    return { infos: parseSandboxInfos(infos), processes: parseSandboxProcesses(processes) }
  }

  async startSandboxCreate(input: SandboxCreateInput): Promise<void> {
    const prod = await this.knownOrg(input.productionOrg)
    await this.exec({ args: createSandboxArgs({ ...input, productionOrg: prod }), timeoutMs: ORG_TIMEOUTS_MS.createSandbox, class: 'batch' })
  }

  async startSandboxRefresh(input: SandboxRef): Promise<void> {
    const prod = await this.knownOrg(input.productionOrg)
    await this.exec({
      args: refreshSandboxArgs({ productionOrg: prod, name: input.name }),
      timeoutMs: ORG_TIMEOUTS_MS.refreshSandbox, class: 'batch',
    })
  }

  async readSandboxProcess(productionOrg: string, name: string): Promise<SandboxProcessRecord | null> {
    const prod = await this.knownOrg(productionOrg)
    const result = await this.exec({ args: sandboxStatusArgs(prod, name), timeoutMs: ORG_TIMEOUTS_MS.sandboxStatus, class: 'interactive' })
    return parseSandboxProcesses(result)[0] ?? null
  }

  async resumeSandbox(input: SandboxRef): Promise<{ username: string }> {
    const { target: prod, username: productionUsername } = await this.resolveOrg(input.productionOrg)
    try {
      const result = await this.exec({
        args: resumeSandboxArgs({ productionOrg: prod, name: input.name }),
        timeoutMs: ORG_TIMEOUTS_MS.resumeSandbox, class: 'batch',
      })
      return parseSandboxResume(result, productionUsername, input.name)
    } finally {
      await this.forgetOrgs()
    }
  }

  async deleteSandbox(org: string): Promise<void> {
    const target = await this.knownOrg(org)
    try {
      await this.exec({ args: deleteSandboxArgs(target), timeoutMs: ORG_TIMEOUTS_MS.deleteSandbox, class: 'batch' })
    } finally {
      await this.forgetOrgs()
    }
  }
}

/** An absolute Project_Root for push and pull; the service has already resolved it. */
function projectRootOf(value: string): string {
  if (typeof value !== 'string' || value === '' || value.includes('\0') || !path.isAbsolute(value)) {
    throw new InvalidOrgArgumentError('projectRoot', 'The project folder must be an absolute path.')
  }
  return path.resolve(value)
}

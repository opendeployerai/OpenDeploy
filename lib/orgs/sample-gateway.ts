/**
 * SampleLifecycleGateway: the Org_Lifecycle_Gateway used when the
 * Org_Data_Source is `sample` (Req 15.1).
 *
 * It keeps an in-memory sample Dev_Hub with a Scratch_Org_Quota and
 * `ActiveScratchOrg` records, and a sample Production_Org with sandboxes. Both
 * are `sample-prod` from the sample org list. Long operations advance by reads,
 * so the OrgOperationMonitor sees them progress:
 *
 * - a scratch org creation is `New`, then `Creating`, then `Active` on the 3rd
 *   `readScratchInfo`;
 * - a Test_Run is `Processing`, then `Completed` on the 2nd `readTestProgress`;
 * - a sandbox creation or refresh is `Processing`, then `Completed` on the 3rd
 *   `readSandboxProcess`.
 *
 * Each scratch org creation lowers the remaining active and daily quota by one
 * (Req 15.2). Simulated logins, scratch orgs, and sandboxes are added to the
 * sample org list in `lib/salesforce/sample-orgs.ts`, which `SampleOrgGateway`
 * reports from `listOrgs`.
 *
 * This module never starts a Salesforce CLI process. It imports only the pure
 * argument builders (for input checks), type modules, the sample org list, and
 * `node:fs/promises`, so its module graph never loads `child_process`.
 */

import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { UnknownOrgError } from '../salesforce/args'
import { OrgGatewayError, type AuthorizedOrg } from '../salesforce/gateway'
import type { CliErrorKind } from '../salesforce/cli-runner'
import {
  findSimulatedOrg,
  putSimulatedOrg,
  removeSimulatedOrg,
  listSimulatedOrgs,
  SAMPLE_DEV_HUB_USERNAME,
  SAMPLE_ORGS,
  toAuthorizedOrg,
} from '../salesforce/sample-orgs'
import {
  createSandboxArgs,
  createScratchArgs,
  deleteActiveScratchOrgRecordArgs,
  LOGIN_URLS,
  loginArgs,
  refreshSandboxArgs,
  startTestsArgs,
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
  ScratchOrgReady,
  ScratchQuota,
  TestRunInput,
  TestRunProgress,
  TestRunResult,
} from './gateway'

// ---------------------------------------------------------------------------
// Timing and defaults

/** `readScratchInfo` reports Active on this read. */
export const SAMPLE_SCRATCH_READS_TO_ACTIVE = 3
/** `readTestProgress` reports Completed on this read. */
export const SAMPLE_TEST_READS_TO_COMPLETE = 2
/** `readSandboxProcess` reports Completed on this read. */
export const SAMPLE_SANDBOX_READS_TO_COMPLETE = 3

/** The starting quota: one active scratch org (the seeded record) is already in use. */
export const SAMPLE_DEFAULT_QUOTA: ScratchQuota = {
  active: { max: 5, remaining: 4 },
  daily: { max: 10, remaining: 10 },
}

/** Apex tests a RunLocalTests run reports, and tests per named class. */
export const SAMPLE_LOCAL_TEST_COUNT = 4
export const SAMPLE_TESTS_PER_CLASS = 2
/** The code coverage every sample Test_Run reports. */
export const SAMPLE_COVERAGE_PERCENT = 82

const DAY_MS = 24 * 60 * 60 * 1000

// ---------------------------------------------------------------------------
// Helpers

function gatewayError(name: string, message: string, kind: CliErrorKind = 'command_failed'): OrgGatewayError {
  return new OrgGatewayError({ kind, name, message })
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/** An 18-character alphanumeric id with a Salesforce key prefix, so it passes `isSalesforceId`. */
function newId(prefix: string): string {
  const random = globalThis.crypto.randomUUID().replace(/-/g, '').toUpperCase()
  return (prefix + random).slice(0, 18)
}

function copyQuota(quota: ScratchQuota): ScratchQuota {
  return { active: { ...quota.active }, daily: { ...quota.daily } }
}

/** Metadata types by source-format file suffix, for the simulated Scratch_Push result. */
const META_SUFFIXES: readonly [suffix: string, type: string][] = [
  ['.cls-meta.xml', 'ApexClass'],
  ['.trigger-meta.xml', 'ApexTrigger'],
  ['.page-meta.xml', 'ApexPage'],
  ['.js-meta.xml', 'LightningComponentBundle'],
  ['.flow-meta.xml', 'Flow'],
  ['.object-meta.xml', 'CustomObject'],
  ['.field-meta.xml', 'CustomField'],
  ['.validationRule-meta.xml', 'ValidationRule'],
  ['.permissionset-meta.xml', 'PermissionSet'],
  ['.layout-meta.xml', 'Layout'],
]

const SKIPPED_FOLDERS = new Set(['node_modules', '.git', '.sf', '.sfdx'])

/** Source-format components under `projectRoot`, one per `-meta.xml` file of a known type. */
async function projectComponents(projectRoot: string): Promise<{ type: string; fullName: string; filePath: string }[]> {
  let entries: string[]
  try {
    entries = await readdir(projectRoot, { recursive: true })
  } catch {
    throw gatewayError('SfProjectNotFound', `The project folder ${projectRoot} cannot be read.`)
  }
  const components: { type: string; fullName: string; filePath: string }[] = []
  for (const entry of entries) {
    const filePath = entry.split(path.sep).join('/')
    if (filePath.split('/').some((part) => SKIPPED_FOLDERS.has(part))) continue
    const baseName = filePath.slice(filePath.lastIndexOf('/') + 1)
    const match = META_SUFFIXES.find(([suffix]) => baseName.endsWith(suffix))
    if (!match) continue
    const [suffix, type] = match
    components.push({ type, fullName: baseName.slice(0, -suffix.length), filePath })
  }
  return components.sort((a, b) => a.filePath.localeCompare(b.filePath))
}

// ---------------------------------------------------------------------------
// State types

type ScratchJob = {
  jobId: string
  devHub: string
  alias: string
  username: string
  orgId: string
  createdAt: number
  expirationDate: string
  reads: number
  /** Set once the ActiveScratchOrg record exists. */
  recordId: string | null
}

type TestRun = { org: string; reads: number; classNames: string[] | null }

type SimProcess = { status: string; copyProgress: number; createdDate: string; reads: number }

type SandboxEntry = {
  id: string
  name: string
  licenseType: SandboxLicenseType
  description: string | null
  alias: string | null
  /** The sandbox org's username once it is known. */
  username: string
  orgId: string
  /** True for the built-in sample sandboxes (dev, qa, uat, hotfix), which cannot be deleted. */
  builtIn: boolean
  /** Oldest first. */
  processes: SimProcess[]
}

export type SampleLifecycleGatewayOptions = {
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number
  /** The starting Scratch_Org_Quota of the sample Dev_Hub. Defaults to `SAMPLE_DEFAULT_QUOTA`. */
  quota?: ScratchQuota
}

// ---------------------------------------------------------------------------
// Gateway

export class SampleLifecycleGateway implements OrgLifecycleGateway {
  readonly mode = 'sample' as const
  private readonly now: () => number
  private quota: ScratchQuota
  private readonly scratchRecords: ActiveScratchOrgRecord[] = []
  private readonly scratchJobs = new Map<string, ScratchJob>()
  private readonly testRuns = new Map<string, TestRun>()
  /** Sandboxes by Production_Org username. */
  private readonly sandboxes = new Map<string, SandboxEntry[]>()

  constructor(options: SampleLifecycleGatewayOptions = {}) {
    this.now = options.now ?? Date.now
    this.quota = copyQuota(options.quota ?? SAMPLE_DEFAULT_QUOTA)
    this.seed()
  }

  // -- Login --------------------------------------------------------------

  async login(input: LoginInput): Promise<LoginResult> {
    if (input.signal?.aborted) throw gatewayError('Canceled', 'The login was canceled.', 'canceled')
    // Same alias and instance URL checks as the CLI command.
    loginArgs({ alias: input.alias, instanceUrl: input.instanceUrl })

    // Reconnecting a known org reuses it.
    const existing = this.findOrg(input.alias)
    if (existing) {
      return { username: existing.username, orgId: existing.orgId ?? newId('00D'), instanceUrl: input.instanceUrl }
    }

    const host = new URL(input.instanceUrl).hostname
    const isSandbox = input.instanceUrl === LOGIN_URLS.sandbox || host.includes('--') || host.includes('.sandbox.')
    const org: AuthorizedOrg = {
      username: `${input.alias.toLowerCase()}@opendeploy.sample`,
      alias: input.alias,
      orgId: newId('00D'),
      instanceUrl: input.instanceUrl,
      isSandbox,
      isScratch: false,
      connectedStatus: 'Connected',
      isDevHub: false,
      isExpired: false,
      expirationDate: null,
    }
    putSimulatedOrg(org)
    return { username: org.username, orgId: org.orgId!, instanceUrl: input.instanceUrl }
  }

  async openOrg(org: string): Promise<void> {
    // Nothing to open in sample mode; only the org check applies.
    this.resolveOrg(org)
  }

  // -- Dev Hub and scratch orgs -------------------------------------------

  async readQuota(devHub: string): Promise<ScratchQuota> {
    this.resolveDevHub(devHub)
    return copyQuota(this.quota)
  }

  async listActiveScratchOrgs(devHub: string): Promise<ActiveScratchOrgRecord[]> {
    this.resolveDevHub(devHub)
    const today = isoDate(this.now())
    return this.scratchRecords
      .filter((record) => record.expirationDate >= today)
      .map((record) => ({ ...record }))
      .sort((a, b) => b.createdDate.localeCompare(a.createdDate))
  }

  async startScratchCreate(input: ScratchCreateInput): Promise<{ jobId: string }> {
    const hub = this.resolveDevHub(input.devHub)
    // Same alias, duration, and definition path checks as the CLI command.
    createScratchArgs(input)
    const exhausted = [
      ...(this.quota.active.remaining <= 0 ? ['active'] : []),
      ...(this.quota.daily.remaining <= 0 ? ['daily'] : []),
    ]
    if (exhausted.length > 0) {
      throw gatewayError(
        'quota_exhausted',
        `The sample Dev Hub has no ${exhausted.join(' or ')} scratch orgs left.`,
      )
    }
    this.quota.active.remaining -= 1
    this.quota.daily.remaining -= 1

    const createdAt = this.now()
    const jobId = newId('2SR')
    const suffix = jobId.slice(-8).toLowerCase()
    this.scratchJobs.set(jobId, {
      jobId,
      devHub: hub.username,
      alias: input.alias,
      username: `test-${suffix}@opendeploy-scratch.sample`,
      orgId: newId('00D'),
      createdAt,
      expirationDate: isoDate(createdAt + input.durationDays * DAY_MS),
      reads: 0,
      recordId: null,
    })
    return { jobId }
  }

  async readScratchInfo(devHub: string, jobId: string): Promise<ScratchInfo> {
    this.resolveDevHub(devHub)
    const job = this.scratchJob(jobId)
    job.reads += 1
    if (job.reads >= SAMPLE_SCRATCH_READS_TO_ACTIVE) {
      this.activate(job)
      const deleted = !this.scratchRecords.some((record) => record.id === job.recordId)
      return {
        status: deleted ? 'Deleted' : 'Active',
        errorCode: null,
        username: job.username,
        orgId: job.orgId,
        expirationDate: job.expirationDate,
      }
    }
    return {
      status: job.reads === 1 ? 'New' : 'Creating',
      errorCode: null,
      username: job.username,
      orgId: null,
      expirationDate: job.expirationDate,
    }
  }

  async resumeScratch(jobId: string): Promise<ScratchOrgReady> {
    const job = this.scratchJob(jobId)
    // `sf org resume scratch` waits until the org is ready, so resuming completes the creation.
    this.activate(job)
    putSimulatedOrg({
      username: job.username,
      alias: job.alias,
      orgId: job.orgId,
      instanceUrl: null,
      isSandbox: false,
      isScratch: true,
      connectedStatus: 'Connected',
      isDevHub: false,
      isExpired: false,
      expirationDate: job.expirationDate,
    })
    return { username: job.username, orgId: job.orgId, expirationDate: job.expirationDate }
  }

  async deleteScratch(org: string): Promise<void> {
    const target = this.resolveOrg(org)
    if (!target.isScratch || !findSimulatedOrg(target.username)) {
      throw gatewayError('NotScratchOrg', `${org} is not a scratch org.`)
    }
    removeSimulatedOrg(target.username)
    const index = this.scratchRecords.findIndex((record) => record.username === target.username)
    if (index >= 0) {
      this.scratchRecords.splice(index, 1)
      this.freeActiveSlot()
    }
  }

  async deleteActiveScratchOrgRecord(devHub: string, recordId: string): Promise<void> {
    // Same record id check as the CLI command.
    deleteActiveScratchOrgRecordArgs(devHub, recordId)
    this.resolveDevHub(devHub)
    const index = this.scratchRecords.findIndex((record) => record.id === recordId)
    if (index < 0) throw gatewayError('INVALID_CROSS_REFERENCE_KEY', `No ActiveScratchOrg record has the id ${recordId}.`)
    const [record] = this.scratchRecords.splice(index, 1)
    this.freeActiveSlot()
    // A local authorization that remains now reports the org as deleted, as `sf org list` does.
    const local = findSimulatedOrg(record.username)
    if (local) putSimulatedOrg({ ...local, isExpired: true, connectedStatus: 'Deleted' })
  }

  async cleanExpired(): Promise<void> {
    const today = isoDate(this.now())
    for (const org of listSimulatedOrgs()) {
      if (!org.isScratch) continue
      if (org.isExpired || (org.expirationDate !== null && org.expirationDate < today)) {
        removeSimulatedOrg(org.username)
      }
    }
  }

  // -- Push and pull ------------------------------------------------------

  async push(input: PushPullInput): Promise<PushResult> {
    this.resolveScratchOrg(input.org)
    const components = await projectComponents(input.projectRoot)
    return { ok: true, deployed: components.map((component) => ({ ...component, state: 'Created' })) }
  }

  async pull(input: PushPullInput): Promise<PullResult> {
    this.resolveScratchOrg(input.org)
    // Await the folder check so a missing project fails like the CLI does. Nothing changed in the sample org.
    await projectComponents(input.projectRoot)
    return { ok: true, files: [] }
  }

  // -- Apex tests ---------------------------------------------------------

  async startTests(input: TestRunInput): Promise<{ testRunId: string }> {
    // Same level and class name checks as the CLI command.
    startTestsArgs(input)
    const target = this.resolveOrg(input.org)
    if (!target.isScratch && !target.isSandbox) {
      throw gatewayError('NotTestableOrg', `${input.org} is not a scratch org or sandbox.`)
    }
    const testRunId = newId('707')
    this.testRuns.set(testRunId, {
      org: target.username,
      reads: 0,
      classNames: 'classNames' in input ? [...input.classNames] : null,
    })
    return { testRunId }
  }

  async readTestProgress(org: string, testRunId: string): Promise<TestRunProgress> {
    const run = this.testRun(org, testRunId)
    run.reads += 1
    const tests = this.testsOf(run)
    if (run.reads >= SAMPLE_TEST_READS_TO_COMPLETE) {
      return { status: 'Completed', completed: tests.length, enqueued: tests.length, failed: tests.filter((t) => t.fails).length }
    }
    const completed = Math.floor(tests.length / 2)
    return {
      status: 'Processing',
      completed,
      enqueued: tests.length,
      failed: tests.slice(0, completed).filter((t) => t.fails).length,
    }
  }

  async readTestResult(org: string, testRunId: string): Promise<TestRunResult> {
    const run = this.testRun(org, testRunId)
    const tests = this.testsOf(run)
    const failures = tests
      .filter((test) => test.fails)
      .map((test) => ({
        className: test.className,
        methodName: test.methodName,
        message: 'System.AssertException: Assertion Failed: Expected: 1, Actual: 0',
        stackTrace: `Class.${test.className}.${test.methodName}: line 12, column 1`,
      }))
    return {
      passed: tests.length - failures.length,
      failed: failures.length,
      skipped: 0,
      coveragePercent: SAMPLE_COVERAGE_PERCENT,
      failures,
    }
  }

  // -- Sandboxes ----------------------------------------------------------

  async listSandboxes(productionOrg: string): Promise<{ infos: SandboxInfoRecord[]; processes: SandboxProcessRecord[] }> {
    const entries = this.sandboxesOf(productionOrg)
    const infos = entries.map((entry) => ({
      id: entry.id,
      name: entry.name,
      licenseType: entry.licenseType,
      description: entry.description,
    }))
    const processes = entries
      .flatMap((entry) => entry.processes.map((process) => toProcessRecord(entry, process)))
      .sort((a, b) => b.createdDate.localeCompare(a.createdDate))
    return { infos, processes }
  }

  async startSandboxCreate(input: SandboxCreateInput): Promise<void> {
    // Same name, license type, alias, and description checks as the CLI command.
    createSandboxArgs(input)
    const prod = this.resolveProductionOrg(input.productionOrg)
    const entries = this.sandboxesOf(prod.username)
    if (entries.some((entry) => entry.name.toLowerCase() === input.name.toLowerCase())) {
      throw gatewayError('DUPLICATE_VALUE', `A sandbox named ${input.name} already exists.`)
    }
    if (input.sourceSandboxName !== null && !this.findSandbox(entries, input.sourceSandboxName)) {
      throw gatewayError('INVALID_CROSS_REFERENCE_KEY', `No sandbox named ${input.sourceSandboxName} exists to clone.`)
    }
    entries.push({
      id: newId('0GQ'),
      name: input.name,
      licenseType: input.licenseType,
      description: input.description,
      alias: input.alias,
      username: `${prod.username}.${input.name.toLowerCase()}`,
      orgId: newId('00D'),
      builtIn: false,
      processes: [this.newProcess()],
    })
  }

  async startSandboxRefresh(input: SandboxRef): Promise<void> {
    refreshSandboxArgs(input)
    const entry = this.sandboxEntry(input)
    const latest = entry.processes.at(-1)
    if (latest && latest.status !== 'Completed') {
      throw gatewayError('SandboxInProgress', `The sandbox ${entry.name} is still being copied.`)
    }
    entry.processes.push(this.newProcess())
  }

  async readSandboxProcess(productionOrg: string, name: string): Promise<SandboxProcessRecord | null> {
    const entries = this.sandboxesOf(productionOrg)
    const entry = this.findSandbox(entries, name)
    const latest = entry?.processes.at(-1)
    if (!entry || !latest) return null
    if (latest.status !== 'Completed') {
      latest.reads += 1
      if (latest.reads >= SAMPLE_SANDBOX_READS_TO_COMPLETE) {
        latest.status = 'Completed'
        latest.copyProgress = 100
      } else {
        latest.status = 'Processing'
        latest.copyProgress = latest.reads === 1 ? 30 : 70
      }
    }
    return toProcessRecord(entry, latest)
  }

  async resumeSandbox(input: SandboxRef): Promise<{ username: string }> {
    const entry = this.sandboxEntry(input)
    const latest = entry.processes.at(-1)
    // `sf org resume sandbox` waits until the copy is done, so resuming completes it.
    if (latest && latest.status !== 'Completed') {
      latest.status = 'Completed'
      latest.copyProgress = 100
    }
    if (!entry.builtIn) {
      putSimulatedOrg({
        username: entry.username,
        alias: entry.alias,
        orgId: entry.orgId,
        instanceUrl: null,
        isSandbox: true,
        isScratch: false,
        connectedStatus: 'Connected',
        isDevHub: false,
        isExpired: false,
        expirationDate: null,
      })
    }
    return { username: entry.username }
  }

  async deleteSandbox(org: string): Promise<void> {
    const target = this.resolveOrg(org)
    if (!target.isSandbox) throw gatewayError('NotSandbox', `${org} is not a sandbox.`)
    for (const entries of this.sandboxes.values()) {
      const index = entries.findIndex((entry) => entry.username === target.username)
      if (index < 0) continue
      if (entries[index].builtIn) {
        throw gatewayError('SampleSandboxProtected', `The built-in sample sandbox ${entries[index].name} cannot be deleted.`)
      }
      entries.splice(index, 1)
      removeSimulatedOrg(target.username)
      return
    }
    throw gatewayError('SandboxNotFound', `No sandbox of a sample production org matches ${org}.`)
  }

  // -- Internals ----------------------------------------------------------

  private seed(): void {
    const now = this.now()
    // A scratch org created by a teammate and not authorized here; it expires within a day.
    this.scratchRecords.push({
      id: newId('2AS'),
      username: 'teammate-scratch@opendeploy-scratch.sample',
      orgId: newId('00D'),
      edition: 'Developer',
      createdBy: 'Sample Teammate',
      createdDate: new Date(now - 6 * DAY_MS - 12 * 60 * 60 * 1000).toISOString(),
      expirationDate: isoDate(now + 12 * 60 * 60 * 1000),
    })

    // The built-in sample sandboxes of the sample Production_Org.
    const builtIn: [name: string, environment: string, licenseType: SandboxLicenseType, daysAgo: number][] = [
      ['Dev', 'dev', 'DEVELOPER', 30],
      ['QA', 'qa', 'DEVELOPER_PRO', 21],
      ['UAT', 'uat', 'PARTIAL', 14],
      ['Hotfix', 'hotfix', 'DEVELOPER', 7],
    ]
    this.sandboxes.set(
      SAMPLE_DEV_HUB_USERNAME,
      builtIn.map(([name, environment, licenseType, daysAgo]) => {
        const org = SAMPLE_ORGS.find((candidate) => candidate.environment === environment)!
        return {
          id: newId('0GQ'),
          name,
          licenseType,
          description: `Sample ${name} sandbox`,
          alias: org.alias,
          username: org.username,
          orgId: org.orgId ?? newId('00D'),
          builtIn: true,
          processes: [
            { status: 'Completed', copyProgress: 100, createdDate: new Date(now - daysAgo * DAY_MS).toISOString(), reads: 0 },
          ],
        }
      }),
    )
  }

  private newProcess(): SimProcess {
    return { status: 'Pending', copyProgress: 0, createdDate: new Date(this.now()).toISOString(), reads: 0 }
  }

  /** A built-in sample org or a simulated one, by username or alias. */
  private findOrg(value: string): AuthorizedOrg | null {
    if (typeof value !== 'string' || value === '') return null
    const base = SAMPLE_ORGS.find((org) => org.username === value || org.alias === value)
    return base ? toAuthorizedOrg(base) : findSimulatedOrg(value)
  }

  /** Like `assertKnownOrg` against `sf org list`. */
  private resolveOrg(value: string): AuthorizedOrg {
    const org = this.findOrg(value)
    if (!org) throw new UnknownOrgError(String(value))
    return org
  }

  private resolveDevHub(value: string): AuthorizedOrg {
    const org = this.resolveOrg(value)
    if (!org.isDevHub) throw gatewayError('NotADevHub', `${value} is not a Dev Hub org.`)
    return org
  }

  private resolveProductionOrg(value: string): AuthorizedOrg {
    const org = this.resolveOrg(value)
    if (org.isSandbox || org.isScratch) throw gatewayError('NotProductionOrg', `${value} is not a production org.`)
    return org
  }

  private resolveScratchOrg(value: string): AuthorizedOrg {
    const org = this.resolveOrg(value)
    if (!org.isScratch) throw gatewayError('NotScratchOrg', `${value} is not a scratch org.`)
    return org
  }

  private scratchJob(jobId: string): ScratchJob {
    const job = this.scratchJobs.get(jobId)
    if (!job) throw gatewayError('ScratchOrgInfoNotFound', `No scratch org creation has the job id ${jobId}.`)
    return job
  }

  /** Creates the ActiveScratchOrg record of a creation, once. */
  private activate(job: ScratchJob): void {
    if (job.recordId !== null) return
    job.reads = Math.max(job.reads, SAMPLE_SCRATCH_READS_TO_ACTIVE)
    job.recordId = newId('2AS')
    this.scratchRecords.push({
      id: job.recordId,
      username: job.username,
      orgId: job.orgId,
      edition: 'Developer',
      createdBy: 'Sample User',
      createdDate: new Date(job.createdAt).toISOString(),
      expirationDate: job.expirationDate,
    })
  }

  /** Deleting an active scratch org frees an active slot; the daily count is not given back. */
  private freeActiveSlot(): void {
    this.quota.active.remaining = Math.min(this.quota.active.max, this.quota.active.remaining + 1)
  }

  private testRun(org: string, testRunId: string): TestRun {
    const target = this.resolveOrg(org)
    const run = this.testRuns.get(testRunId)
    if (!run || run.org !== target.username) {
      throw gatewayError('TestRunNotFound', `No Apex test run has the id ${testRunId} in ${org}.`)
    }
    return run
  }

  /** The tests of a run. Classes whose name contains "fail" fail, so failures can be explored. */
  private testsOf(run: TestRun): { className: string; methodName: string; fails: boolean }[] {
    if (run.classNames === null) {
      return Array.from({ length: SAMPLE_LOCAL_TEST_COUNT }, (_, i) => ({
        className: 'SampleTests',
        methodName: `testCase${i + 1}`,
        fails: false,
      }))
    }
    return run.classNames.flatMap((className) =>
      Array.from({ length: SAMPLE_TESTS_PER_CLASS }, (_, i) => ({
        className,
        methodName: `testMethod${i + 1}`,
        fails: /fail/i.test(className),
      })),
    )
  }

  private sandboxesOf(productionOrg: string): SandboxEntry[] {
    const prod = this.resolveProductionOrg(productionOrg)
    let entries = this.sandboxes.get(prod.username)
    if (!entries) {
      entries = []
      this.sandboxes.set(prod.username, entries)
    }
    return entries
  }

  /** SOQL compares strings ignoring case, so sandbox names match ignoring case. */
  private findSandbox(entries: SandboxEntry[], name: string): SandboxEntry | undefined {
    return entries.find((entry) => entry.name.toLowerCase() === String(name).toLowerCase())
  }

  private sandboxEntry(input: SandboxRef): SandboxEntry {
    const entry = this.findSandbox(this.sandboxesOf(input.productionOrg), input.name)
    if (!entry) throw gatewayError('SandboxNotFound', `No sandbox named ${input.name} exists in ${input.productionOrg}.`)
    return entry
  }
}

function toProcessRecord(entry: SandboxEntry, process: SimProcess): SandboxProcessRecord {
  return { name: entry.name, status: process.status, copyProgress: process.copyProgress, createdDate: process.createdDate }
}

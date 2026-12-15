/**
 * Pure argument builders for every org lifecycle command (design "CLI commands
 * and timeouts"). Each builder returns the `sf` argument list without `--json`,
 * which the CLI_Runner appends itself.
 *
 * Org arguments (usernames and aliases) must already have passed
 * `assertKnownOrg` against the latest `sf org list` (Req 14.3); the builders
 * only refuse values that are empty or look like a flag. Every other
 * user-supplied value (login alias, instance URL, record id, Sandbox_Name, Apex
 * class name, duration, license type, description) is re-checked here with the
 * validators from `validate.ts` before it is placed in an argument or a SOQL
 * string (Req 14.2, 14.4). No builder ever emits `config set` (Req 3.5).
 *
 * This module has no runtime imports of CLI modules, so the sample gateway and
 * the browser bundle may import it.
 */

import {
  isSalesforceId,
  validateApexClassName,
  validateCustomDomain,
  validateDuration,
  validateOrgAlias,
  validateSandboxName,
} from './validate'

// ---------------------------------------------------------------------------
// Errors

/** Thrown when a builder receives a value that is not allowed in a command. */
export class InvalidOrgArgumentError extends Error {
  readonly code = 'invalid_argument' as const
  readonly argument: string

  constructor(argument: string, message: string) {
    super(message)
    this.name = 'InvalidOrgArgumentError'
    this.argument = argument
  }
}

function fail(argument: string, message: string): never {
  throw new InvalidOrgArgumentError(argument, message)
}

// ---------------------------------------------------------------------------
// Timeouts (milliseconds), one per row of the design table

export const ORG_TIMEOUTS_MS = {
  login: 300_000,
  openOrg: 60_000,
  quota: 60_000,
  listScratchOrgs: 60_000,
  createScratch: 120_000,
  scratchStatus: 60_000,
  resumeScratch: 660_000,
  deleteScratch: 120_000,
  deleteRecord: 60_000,
  cleanExpired: 120_000,
  push: 1_800_000,
  pull: 1_800_000,
  startTests: 120_000,
  testProgress: 60_000,
  testResult: 120_000,
  listSandboxes: 60_000,
  createSandbox: 120_000,
  sandboxStatus: 60_000,
  resumeSandbox: 660_000,
  refreshSandbox: 120_000,
  deleteSandbox: 300_000,
} as const

export type OrgOperationTimeout = keyof typeof ORG_TIMEOUTS_MS

/** Minutes passed to `--wait` on the resume commands. The timeouts above leave 60 s of slack. */
export const RESUME_WAIT_MINUTES = 10

// ---------------------------------------------------------------------------
// Shared checks

/** An org that already passed `assertKnownOrg`. Refuses only empty or flag-like values. */
function org(value: string, argument = 'org'): string {
  if (typeof value !== 'string' || value.length === 0) fail(argument, 'An org username or alias is required.')
  if (value.startsWith('-')) fail(argument, 'An org username or alias must not start with "-".')
  return value
}

function recordId(value: string, argument: string): string {
  const check = isSalesforceId(value)
  if (!check.ok) fail(argument, check.message)
  return check.value
}

function sandboxName(value: string, argument = 'name'): string {
  // Duplicate checks belong to the service; here only the format matters.
  const check = validateSandboxName(value, [])
  if (!check.ok) fail(argument, check.message)
  return check.value
}

function path(value: string, argument: string): string {
  if (typeof value !== 'string' || value.length === 0) fail(argument, 'A file path is required.')
  if (value.startsWith('-')) fail(argument, 'A file path must not start with "-".')
  return value
}

// ---------------------------------------------------------------------------
// Login (Req 1.3, 1.4)

export type LoginType = 'production' | 'sandbox' | 'custom'

export const LOGIN_URLS = {
  production: 'https://login.salesforce.com',
  sandbox: 'https://test.salesforce.com',
} as const

/**
 * Returns the instance URL for a Login_Type. A `custom` login uses the
 * normalized origin from `validateCustomDomain`.
 */
export function loginInstanceUrl(loginType: LoginType, customUrl?: string | null): string {
  if (loginType === 'production' || loginType === 'sandbox') return LOGIN_URLS[loginType]
  if (loginType !== 'custom') fail('loginType', 'The login type must be production, sandbox, or custom.')
  const check = validateCustomDomain(customUrl ?? '')
  if (!check.ok) fail('instanceUrl', check.message)
  return check.value
}

function instanceUrl(value: string): string {
  if (value === LOGIN_URLS.production || value === LOGIN_URLS.sandbox) return value
  const check = validateCustomDomain(value)
  if (!check.ok) fail('instanceUrl', check.message)
  return check.value
}

/**
 * `org login web --alias <alias> --instance-url <url>`. The alias is a new
 * name, so it passes the Org_Alias format rules instead of `assertKnownOrg`.
 * Uniqueness against other Authorized_Orgs is checked by the LoginManager.
 */
export function loginArgs(input: { alias: string; instanceUrl: string }): string[] {
  const alias = validateOrgAlias(input.alias, [])
  if (!alias.ok) fail('alias', alias.message)
  return ['org', 'login', 'web', '--alias', alias.value, '--instance-url', instanceUrl(input.instanceUrl)]
}

// ---------------------------------------------------------------------------
// Dev Hub and scratch orgs

export function openOrgArgs(target: string): string[] {
  return ['org', 'open', '--target-org', org(target)]
}

/** The output keeps `ActiveScratchOrgs` and `DailyScratchOrgs`; the parser drops the rest. */
export function quotaArgs(devHub: string): string[] {
  return ['org', 'list', 'limits', '--target-org', org(devHub, 'devHub')]
}

export const ACTIVE_SCRATCH_ORG_QUERY =
  'SELECT Id, SignupUsername, ScratchOrg, Edition, CreatedBy.Name, CreatedDate, ExpirationDate FROM ActiveScratchOrg ORDER BY CreatedDate DESC'

export function listScratchOrgsArgs(devHub: string): string[] {
  return ['data', 'query', '--target-org', org(devHub, 'devHub'), '--query', ACTIVE_SCRATCH_ORG_QUERY]
}

export function createScratchArgs(input: {
  devHub: string
  alias: string
  definitionFile: string
  durationDays: number
}): string[] {
  const alias = validateOrgAlias(input.alias, [])
  if (!alias.ok) fail('alias', alias.message)
  const days = validateDuration(input.durationDays)
  if (!days.ok) fail('durationDays', days.message)
  return [
    'org',
    'create',
    'scratch',
    '--target-dev-hub',
    org(input.devHub, 'devHub'),
    '--definition-file',
    path(input.definitionFile, 'definitionFile'),
    '--alias',
    alias.value,
    '--duration-days',
    String(days.value),
    '--async',
  ]
}

export function scratchInfoQuery(jobId: string): string {
  const id = recordId(jobId, 'jobId')
  return `SELECT Status, ErrorCode, SignupUsername, ScratchOrg, ExpirationDate FROM ScratchOrgInfo WHERE Id = '${id}'`
}

export function scratchStatusArgs(devHub: string, jobId: string): string[] {
  return ['data', 'query', '--target-org', org(devHub, 'devHub'), '--query', scratchInfoQuery(jobId)]
}

export function resumeScratchArgs(jobId: string): string[] {
  return ['org', 'resume', 'scratch', '--job-id', recordId(jobId, 'jobId'), '--wait', String(RESUME_WAIT_MINUTES)]
}

export function deleteScratchArgs(target: string): string[] {
  return ['org', 'delete', 'scratch', '--target-org', org(target), '--no-prompt']
}

export function deleteActiveScratchOrgRecordArgs(devHub: string, id: string): string[] {
  return [
    'data',
    'delete',
    'record',
    '--sobject',
    'ActiveScratchOrg',
    '--record-id',
    recordId(id, 'recordId'),
    '--target-org',
    org(devHub, 'devHub'),
  ]
}

export function cleanExpiredArgs(): string[] {
  return ['org', 'list', '--clean', '--no-prompt']
}

// ---------------------------------------------------------------------------
// Push and pull (cwd = Project_Root, set by the caller)

export function pushArgs(input: { org: string; ignoreConflicts: boolean }): string[] {
  const args = ['project', 'deploy', 'start', '--target-org', org(input.org)]
  if (input.ignoreConflicts) args.push('--ignore-conflicts')
  return args
}

export function pullArgs(input: { org: string; ignoreConflicts: boolean }): string[] {
  const args = ['project', 'retrieve', 'start', '--target-org', org(input.org)]
  if (input.ignoreConflicts) args.push('--ignore-conflicts')
  return args
}

// ---------------------------------------------------------------------------
// Apex tests

export type TestRunArgsInput = { org: string } & ({ level: 'RunLocalTests' } | { classNames: string[] })

export function startTestsArgs(input: TestRunArgsInput): string[] {
  const args = ['apex', 'run', 'test', '--target-org', org(input.org)]
  if ('classNames' in input) {
    if (!Array.isArray(input.classNames) || input.classNames.length === 0) {
      fail('classNames', 'Choose at least one Apex test class.')
    }
    for (const name of input.classNames) {
      const check = validateApexClassName(name)
      if (!check.ok) fail('classNames', check.message)
      args.push('--class-names', check.value)
    }
  } else if (input.level === 'RunLocalTests') {
    args.push('--test-level', 'RunLocalTests')
  } else {
    fail('level', 'The test level must be RunLocalTests.')
  }
  args.push('--code-coverage')
  return args
}

export function testProgressQuery(testRunId: string): string {
  const id = recordId(testRunId, 'testRunId')
  return `SELECT Status, MethodsCompleted, MethodsEnqueued, MethodsFailed FROM ApexTestRunResult WHERE AsyncApexJobId = '${id}'`
}

export function testProgressArgs(target: string, testRunId: string): string[] {
  return ['data', 'query', '--target-org', org(target), '--query', testProgressQuery(testRunId)]
}

export function testResultArgs(target: string, testRunId: string): string[] {
  return [
    'apex',
    'get',
    'test',
    '--test-run-id',
    recordId(testRunId, 'testRunId'),
    '--target-org',
    org(target),
    '--code-coverage',
  ]
}

// ---------------------------------------------------------------------------
// Sandboxes

export const SANDBOX_LICENSE_TYPES = ['DEVELOPER', 'DEVELOPER_PRO', 'PARTIAL', 'FULL'] as const
export type SandboxLicenseType = (typeof SANDBOX_LICENSE_TYPES)[number]

export const SANDBOX_DESCRIPTION_MAX_LENGTH = 255

// C0 controls, DEL, and C1 controls.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/

export type SandboxDescriptionRule = 'dash' | 'too_long' | 'control'

/**
 * Checks a sandbox description. `null`, `undefined`, and the empty string mean
 * "no description" and resolve to `null`.
 */
export function validateSandboxDescription(
  description: string | null | undefined,
):
  | { ok: true; value: string | null }
  | { ok: false; rule: SandboxDescriptionRule; message: string } {
  if (description === null || description === undefined || description === '') return { ok: true, value: null }
  if (description.startsWith('-')) {
    return { ok: false, rule: 'dash', message: 'The description must not start with "-".' }
  }
  if (description.length > SANDBOX_DESCRIPTION_MAX_LENGTH) {
    return {
      ok: false,
      rule: 'too_long',
      message: `The description can be at most ${SANDBOX_DESCRIPTION_MAX_LENGTH} characters; this one has ${description.length}.`,
    }
  }
  if (CONTROL_CHARACTERS.test(description)) {
    return { ok: false, rule: 'control', message: 'The description must not contain line breaks, tabs, or other control characters.' }
  }
  return { ok: true, value: description }
}

export const SANDBOX_INFO_QUERY = 'SELECT Id, SandboxName, LicenseType, Description FROM SandboxInfo'
export const SANDBOX_PROCESS_LIST_QUERY =
  'SELECT SandboxName, Status, CopyProgress, CreatedDate FROM SandboxProcess ORDER BY CreatedDate DESC'

/** The two Tooling API queries behind the sandbox list, run separately. */
export function listSandboxesArgs(productionOrg: string): { infos: string[]; processes: string[] } {
  const prod = org(productionOrg, 'productionOrg')
  return {
    infos: ['data', 'query', '--use-tooling-api', '--target-org', prod, '--query', SANDBOX_INFO_QUERY],
    processes: ['data', 'query', '--use-tooling-api', '--target-org', prod, '--query', SANDBOX_PROCESS_LIST_QUERY],
  }
}

export function createSandboxArgs(input: {
  productionOrg: string
  name: string
  licenseType: SandboxLicenseType
  description?: string | null
  alias?: string | null
  sourceSandboxName?: string | null
}): string[] {
  const prod = org(input.productionOrg, 'productionOrg')
  const name = sandboxName(input.name)
  if (!(SANDBOX_LICENSE_TYPES as readonly string[]).includes(input.licenseType)) {
    fail('licenseType', 'The license type must be DEVELOPER, DEVELOPER_PRO, PARTIAL, or FULL.')
  }
  const args = ['org', 'create', 'sandbox', '--target-org', prod, '--name', name, '--license-type', input.licenseType]
  if (input.alias !== null && input.alias !== undefined) {
    const alias = validateOrgAlias(input.alias, [])
    if (!alias.ok) fail('alias', alias.message)
    args.push('--alias', alias.value)
  }
  const description = validateSandboxDescription(input.description)
  if (!description.ok) fail('description', description.message)
  if (description.value !== null) args.push('--description', description.value)
  if (input.sourceSandboxName !== null && input.sourceSandboxName !== undefined) {
    args.push('--source-sandbox-name', sandboxName(input.sourceSandboxName, 'sourceSandboxName'))
  }
  args.push('--async', '--no-prompt')
  return args
}

export function sandboxProcessQuery(name: string): string {
  const n = sandboxName(name)
  return `SELECT SandboxName, Status, CopyProgress, CreatedDate FROM SandboxProcess WHERE SandboxName = '${n}' ORDER BY CreatedDate DESC LIMIT 1`
}

export function sandboxStatusArgs(productionOrg: string, name: string): string[] {
  return [
    'data',
    'query',
    '--use-tooling-api',
    '--target-org',
    org(productionOrg, 'productionOrg'),
    '--query',
    sandboxProcessQuery(name),
  ]
}

export function resumeSandboxArgs(input: { productionOrg: string; name: string }): string[] {
  return [
    'org',
    'resume',
    'sandbox',
    '--name',
    sandboxName(input.name),
    '--target-org',
    org(input.productionOrg, 'productionOrg'),
    '--wait',
    String(RESUME_WAIT_MINUTES),
  ]
}

export function refreshSandboxArgs(input: { productionOrg: string; name: string }): string[] {
  return [
    'org',
    'refresh',
    'sandbox',
    '--name',
    sandboxName(input.name),
    '--target-org',
    org(input.productionOrg, 'productionOrg'),
    '--async',
    '--no-prompt',
  ]
}

export function deleteSandboxArgs(sandboxOrg: string): string[] {
  return ['org', 'delete', 'sandbox', '--target-org', org(sandboxOrg, 'sandboxOrg'), '--no-prompt']
}

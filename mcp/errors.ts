// Error_Codes returned by MCP tools and the mapping from every failure
// source to exactly one of them (R17).
//
// `ERROR_CODES` is in the order of the design's table and is the single source
// for the output schema enum (`ToolErrorShape`), `toToolError`, and the README
// table (`ERROR_CODE_DOCS`, read by `scripts/gen-mcp-docs.mjs`).
//
// `toToolError` is total: every `ErrorSource` yields one code, a non-empty
// message, and a non-empty next action. Each `switch` ends in a `never` check,
// so a new failure reason without a mapping is a compile error; at run time an
// unmapped value still becomes `internal_error`. Messages are redacted again
// by `redactResult` in the dispatch pipeline.
import { classifyCliError, classifyKnownError, type KnownError, SF_CLI_INSTALL_URL } from '@/lib/errors/domain'
import type { RegistryError } from '@/lib/environments/registry'
import { describeGateReason, type LoginCommands, type ServiceFailure, type Side } from '@/lib/deployments/service'
import type { RunGateReason } from '@/lib/deployments/run-gate'
import type { RepoError } from '@/lib/git/repo'
import { redactGitText } from '@/lib/git/redact'
import type { GitError } from '@/lib/git/runner'
import type { CommitStoryFailure, CreateStoryFailure } from '@/lib/pipeline/stories'
import type {
  ConfirmResult,
  PromotionConflict,
  PromotionStepResult,
  RetryResult,
  StartFailure,
} from '@/lib/pipeline/promotion-runner'
import { stripValues } from '@/lib/data-migration/agent-views'
import type { DataMigrationError } from '@/lib/data-migration/types'
import type { OrgLifecycleError } from '@/lib/orgs/service'
import type { RetrieveRefusal } from '@/lib/projects/retrieve'
import type { ProjectBusy } from '@/lib/projects/lock'
import type { CliError } from '@/lib/salesforce/cli-runner'
import { redactText } from '@/lib/salesforce/redact'
import type { Denial, TargetLookupFailure } from './access/authorize'
import type { PathDecision } from './access/file-allow-list'
import type { ApprovalInvalidation } from './approvals/binding'
import type { LimitKind } from './rate-limit'
import { redactResult } from './redact'
import type { CursorFailure } from './results'
import type { ServiceArea } from './tool'

export const ERROR_CODES = [
  'agent_access_off',
  'permission_denied',
  'invalid_input',
  'not_found',
  'not_available',
  'validation_required',
  'awaiting_approval',
  'approval_rejected',
  'approval_expired',
  'approval_invalidated',
  'environment_unavailable',
  'devhub_not_saved',
  'not_managed_scratch_org',
  'production_migration_ui_only',
  'target_busy',
  'project_busy',
  'working_tree_dirty',
  'merge_conflict',
  'protected_branch',
  'path_not_allowed',
  'git_identity_missing',
  'git_auth_failed',
  'git_failed',
  'cli_not_installed',
  'cli_timeout',
  'cli_failed',
  'idempotency_conflict',
  'rate_limited',
  'result_too_large',
  'internal_error',
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]

/** The error branch of every tool's structured content (R17.1). */
export type ToolFailure = { errorCode: ErrorCode; message: string; nextAction: string; details?: Record<string, unknown> }

/** The design's table: message pattern and next action of each Error_Code, for the README (R17.4). */
export const ERROR_CODE_DOCS: Readonly<Record<ErrorCode, { message: string; nextAction: string }>> = {
  agent_access_off: {
    message: 'Agent access is off in OpenDeployer.',
    nextAction: 'ask the Local_User to turn on Agent access at `<settings address>`',
  },
  permission_denied: {
    message: '<label> is at level <level>; this tool needs <needs>.',
    nextAction: 'only the Local_User can raise the level for `<label>` in Settings → Agent access',
  },
  invalid_input: { message: 'Invalid input: <field>: <reason>.', nextAction: 'fix the named fields and call again' },
  not_found: {
    message: '<kind> "<label or id>" was not found. Valid labels: <list>.',
    nextAction: 'call `list_environments`, `list_projects`, or the matching list tool',
  },
  not_available: {
    message: '<area> tools need local-projects-and-version-control, which is not set up.',
    nextAction: 'use the org-to-org flow in `get_workflow_guide`',
  },
  validation_required: {
    message: 'No successful Check_Only_Validation of the current selection.',
    nextAction: 'call `validate_deployment`',
  },
  awaiting_approval: {
    message: 'Waiting for the Local_User to approve <action> on <target>.',
    nextAction: 'ask the user to approve in OpenDeployer at `<approval address>`',
  },
  approval_rejected: {
    message: 'The Local_User rejected approval <id>.',
    nextAction: 'ask the Local_User, or change the selection and call `deploy` again',
  },
  approval_expired: {
    message: 'Approval <id> expired after 24 hours.',
    nextAction: 'call `validate_deployment`, then `deploy` again',
  },
  approval_invalidated: {
    message: 'Approval <id> no longer matches the deployment (<field> changed).',
    nextAction: 'call `validate_deployment`, then `deploy` again',
  },
  environment_unavailable: {
    message: 'Environment "<label>" is not available: <removed, not authorized, or disconnected>.',
    nextAction: 'ask the Local_User to run `<login command>` (omitted for a removed Environment)',
  },
  devhub_not_saved: {
    message: 'The Dev Hub must be saved as an Environment before agents can use scratch org tools.',
    nextAction: 'ask the Local_User to designate a Dev Hub and save it as an Environment in OpenDeployer',
  },
  not_managed_scratch_org: {
    message: 'Scratch org "<org>" was not created by OpenDeployer; agents can delete, push to, or test only those.',
    nextAction: 'call `list_scratch_orgs` and use a scratch org marked as managed, or `create_scratch_org`',
  },
  production_migration_ui_only: {
    message: 'Environment "<label>" is a production org; production data migrations must be started on the Data_Migration_Screen.',
    nextAction: 'ask the Local_User to start the run on the Data_Migration_Screen at `<data address>`, or pick a non-production target',
  },
  target_busy: {
    message: 'Deployment "<name>" is already running on <target>.',
    nextAction: "call `wait_for_job` on that deployment's job, or `cancel_deployment`",
  },
  project_busy: { message: 'Project <label> is busy with <operation>.', nextAction: 'call `wait_for_job`, then try again' },
  working_tree_dirty: {
    message: 'Uncommitted changes would be overwritten: <files>.',
    nextAction: 'commit or discard those files with your own tools, then call again',
  },
  merge_conflict: {
    message: 'Merge conflict in <files> for stories <ids>.',
    nextAction:
      'for promotions: resolve the conflict on the Promotion_Branch, commit, then call `retry_promotion`; otherwise: resolve the conflict, commit, then call `pull_branch` again',
  },
  protected_branch: {
    message: '<branch> is an Environment_Branch; agents cannot <action> on it.',
    nextAction: "use a User_Story's Feature_Branch, or `promote_user_stories`",
  },
  path_not_allowed: {
    message: '<path> is outside the project or is a protected file.',
    nextAction: "read a path inside the project's package directories",
  },
  git_identity_missing: {
    message: 'Git user name or email is not set for project <label>.',
    nextAction: 'ask the Local_User to set the Git identity in OpenDeployer, then call again',
  },
  git_auth_failed: {
    message: 'The Remote rejected the credentials.',
    nextAction: 'ask the Local_User to fix Git credentials for `<remote>`',
  },
  git_failed: {
    message: 'Git <operation> failed: <redacted message>.',
    nextAction:
      'per `details.kind`: install Git (`not_installed`), call `pull_branch`, then retry (`non_fast_forward`), add a Remote in OpenDeployer (`no_remote`), set an upstream with `push_branch` and `remote` (`no_upstream`), retry (`timeout`), otherwise read the message and fix the cause',
  },
  cli_not_installed: {
    message: 'The Salesforce CLI is not installed or could not be found.',
    nextAction: 'ask the Local_User to install it (`<install url>`) or set `OPENDEPLOY_SF_PATH`',
  },
  cli_timeout: {
    message: 'The Salesforce CLI did not respond in time.',
    nextAction: 'retry once; if it repeats, tell the Local_User',
  },
  cli_failed: {
    message: 'The Salesforce CLI command failed: <redacted message>.',
    nextAction: 'read the message; fix the input or tell the Local_User',
  },
  idempotency_conflict: {
    message: 'Idempotency key <key> was used with different arguments or another tool.',
    nextAction: 'use a new idempotencyKey for a different call',
  },
  rate_limited: {
    message: 'Limit reached: <4 calls at a time, 2 waits, 30 changes a minute, or 8 HTTP sessions>.',
    nextAction: 'wait `<retryAfterSeconds>` seconds, then call again',
  },
  result_too_large: { message: 'The result is <n> KB; the limit is 64 KB.', nextAction: 'read it in pages with `<fullAt>`' },
  internal_error: {
    message: 'Something went wrong in OpenDeployer: <redacted message>.',
    nextAction: 'retry once; if it repeats, tell the Local_User and check the OpenDeployer log',
  },
}

// --- Failure sources -------------------------------------------------------------

type Fail<R extends string> = { ok: false; reason: R; message: string }

/** `lib/pipeline/stories.ts` failures (create and commit). */
export type StoryFailure = CreateStoryFailure | CommitStoryFailure

/**
 * `lib/pipeline/promotion-runner.ts` failures, plus the `ok: true` outcomes a
 * tool reports as errors: a Feature_Branch conflict (`conflict`), an
 * Environment_Branch conflict after the deploy (`blocked_merge`), and a
 * diverged Promotion_Branch on retry (`branches_diverged`).
 */
export type PromotionFailure =
  | StartFailure
  | Exclude<RetryResult | PromotionStepResult | ConfirmResult, { ok: true }>
  | (Fail<'conflict' | 'blocked_merge'> & { conflicts: PromotionConflict[]; promotionId?: string })
  | (Fail<'branches_diverged'> & { promotionId?: string })

/** A Project_Retrieve refusal, the Project_Lock, or the dirty-tree refusal of R12.4. */
export type RetrieveFailure = RetrieveRefusal | ProjectBusy | (Fail<'dirty_tree'> & { files: string[] })

/**
 * Why an Approval_Gated_Action did not go ahead. `reason` matches the
 * approval service's result reasons and the request statuses; `pending` is
 * continuing an action whose Approval_Request is still pending (R7.14).
 */
export type ApprovalFailure =
  | { reason: 'validation_required' }
  | { reason: 'pending'; approvalId: string; action: string; target: string; approvalAddress: string }
  | { reason: 'rejected'; approvalId: string }
  | { reason: 'expired'; approvalId: string }
  | { reason: 'invalidated'; approvalId: string; invalidatedBy: ApprovalInvalidation }
  | { reason: 'canceled'; approvalId: string }
  | { reason: 'not_found'; approvalId?: string }
  | { reason: 'not_pending'; approvalId: string; status?: string }
  | { reason: 'wrong_status' }
  /** The service was asked to gate a non-production target: a caller bug. */
  | { reason: 'target_not_production' }
  /** The approval path passes the stored label, so a mismatch is a bug, like `confirmation_mismatch`. */
  | { reason: 'label_mismatch'; approvalId?: string }
  | {
      reason: 'failed_to_start'
      approvalId: string
      gateReasons: RunGateReason[]
      labels?: { source: string; target: string }
      loginCommands?: LoginCommands
    }

/** One schema validation problem; `path` is the zod issue path. */
export type InputIssue = { path: readonly PropertyKey[]; message: string }

export type ErrorSource =
  /** `deploymentId` names the deployment in `not_found`; `labels` fill run-gate messages. */
  | { from: 'service'; failure: ServiceFailure; labels?: { source: string; target: string }; deploymentId?: string }
  | { from: 'registry'; error: RegistryError; label?: string }
  | { from: 'cli'; error: CliError }
  /** `stories` and `promotion` shape a `merge_conflict`; `operation` and `remote` fill the messages. */
  | {
      from: 'git'
      error: GitError | RepoError
      operation?: string
      remote?: string
      stories?: string[]
      promotion?: boolean
    }
  | { from: 'git_identity'; projectLabel: string; missing?: readonly ('name' | 'email')[] }
  | { from: 'story'; failure: StoryFailure; projectLabel?: string; storyId?: string }
  | { from: 'promotion'; failure: PromotionFailure; projectLabel?: string; promotionId?: string; gateReasons?: RunGateReason[] }
  | { from: 'retrieve'; failure: RetrieveFailure; projectLabel?: string }
  | { from: 'project_busy'; busy: ProjectBusy; projectLabel?: string }
  /** An OrgLifecycleService refusal from a scratch org tool (org-lifecycle R13). `projectLabel` names the project in `project_busy`. */
  | { from: 'org_lifecycle'; error: OrgLifecycleError | OrgOperationMissing; projectLabel?: string }
  /**
   * A DataMigrationService refusal from a migration tool (bulk-data-migration
   * R14). `kind` names the record in `not_found` ("migration plan"), and
   * `targetLabel` the target in `production_migration_ui_only`.
   */
  | { from: 'data_migration'; error: DataMigrationError; kind?: string; targetLabel?: string }
  | { from: 'approval'; result: ApprovalFailure }
  /** `action` fills the `protected_branch` message, such as "commit" or "push". */
  | { from: 'denial'; denial: Denial; action?: string }
  | { from: 'lookup'; failure: TargetLookupFailure }
  | { from: 'path'; decision: PathDecision & { ok: false }; path?: string }
  | { from: 'input'; issues: readonly InputIssue[] }
  | { from: 'cursor'; failure: CursorFailure }
  /** `http_sessions` is the HTTP session cap (R20.4). */
  | { from: 'limit'; limit: LimitKind | 'http_sessions'; retryAfterSeconds: number }
  | { from: 'idempotency'; kind: 'conflict'; key: string }
  /** An idempotent call still in flight past 45 s (R18.4). */
  | { from: 'idempotency'; kind: 'in_flight_timeout'; key: string; retryAfterSeconds?: number }
  | { from: 'size'; sizeBytes: number; fullAt: string; capBytes?: number }
  | { from: 'unavailable'; area: ServiceArea }
  | { from: 'thrown'; error: unknown }

export type ToToolErrorOptions = {
  /** Receives the redacted stack of an unrecognized thrown error. Defaults to process.stderr. */
  stderr?: (line: string) => void
}

const RESULT_CAP_KB = 64
const IN_FLIGHT_RETRY_SECONDS = 5

// --- Builders: one per Error_Code, so each code keeps one message pattern ---------

function fail(errorCode: ErrorCode, message: string, nextAction: string, details?: Record<string, unknown>): ToolFailure {
  const failure: ToolFailure = { errorCode, message, nextAction }
  if (details && Object.keys(details).length > 0) failure.details = details
  return failure
}

/** Text without a final period, so it can be placed inside a sentence. */
function clause(text: string | undefined | null, fallback: string): string {
  const trimmed = (text ?? '').trim().replace(/[.\s]+$/, '')
  return trimmed === '' ? fallback : trimmed
}

function list(items: readonly string[], empty: string): string {
  return items.length > 0 ? items.join(', ') : empty
}

function agentAccessOff(settingsAddress: string): ToolFailure {
  return fail(
    'agent_access_off',
    'Agent access is off in OpenDeployer.',
    `ask the Local_User to turn on Agent access at \`${settingsAddress}\``,
    { settingsAddress },
  )
}

function permissionDenied(label: string, level: string, needs: string, scope: string): ToolFailure {
  return fail(
    'permission_denied',
    `${label} is at level ${level}; this tool needs ${needs}.`,
    `only the Local_User can raise the level for \`${label}\` in Settings → Agent access`,
    { scope, label, level, needs },
  )
}

const INVALID_INPUT_NEXT = 'fix the named fields and call again'

function invalidInput(
  reason: string,
  opts: { field?: string; nextAction?: string; details?: Record<string, unknown> } = {},
): ToolFailure {
  const field = opts.field ? `${opts.field}: ` : ''
  return fail(
    'invalid_input',
    `Invalid input: ${field}${clause(reason, 'the input is not valid')}.`,
    opts.nextAction ?? INVALID_INPUT_NEXT,
    opts.details,
  )
}

/** The list tool that names records of each kind. */
const LIST_TOOL: Record<string, string> = {
  environment: 'call `list_environments`',
  project: 'call `list_projects`',
  deployment: 'call `list_deployments`',
  job: 'use the job id returned by the tool that started the job',
  approval: 'call `list_approval_requests`',
  promotion: 'call `get_pipeline` to find the promotion',
  story: 'call `list_user_stories`',
  stage: 'call `get_pipeline` to see the stage names',
  file: 'call `list_local_changes` to see the project files',
  'scratch org': 'call `list_scratch_orgs`',
  'org operation': 'use the operationId returned by the scratch org tool that started the operation',
  'migration plan': 'call `list_migration_plans`',
  'migration run': 'use the runId returned by `start_migration_run` or `start_migration_dry_run`, or the latest run from `list_migration_plans`',
  'data comparison': 'use the comparisonId returned by `start_data_comparison`',
  object: 'call `get_migration_plan` to see the objects of the plan',
}
const DEFAULT_NOT_FOUND_NEXT = 'call `list_environments`, `list_projects`, or the matching list tool'

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function notFound(kind: string, label: string | undefined, opts: { validLabels?: string[]; message?: string } = {}): ToolFailure {
  const valid = opts.validLabels ? ` Valid labels: ${list(opts.validLabels, 'none')}.` : ''
  const message =
    label !== undefined && label !== ''
      ? `${capitalize(kind)} "${label}" was not found.${valid}`
      : `${clause(opts.message, `${capitalize(kind)} was not found`)}.${valid}`
  const details: Record<string, unknown> = { kind }
  if (label) details.label = label
  if (opts.validLabels) details.validLabels = opts.validLabels
  return fail('not_found', message, LIST_TOOL[kind] ?? DEFAULT_NOT_FOUND_NEXT, details)
}

const AREA_NAME: Record<ServiceArea, string> = { projects: 'Project', git: 'Git', pipeline: 'Pipeline' }

function notAvailable(area: ServiceArea): ToolFailure {
  return fail(
    'not_available',
    `${AREA_NAME[area]} tools need local-projects-and-version-control, which is not set up.`,
    'use the org-to-org flow in `get_workflow_guide`',
    { area },
  )
}

function validationRequired(details?: Record<string, unknown>): ToolFailure {
  return fail(
    'validation_required',
    'No successful Check_Only_Validation of the current selection.',
    'call `validate_deployment`',
    details,
  )
}

type Unavailability = 'removed' | 'not authorized' | 'disconnected' | 'not authorized or disconnected'

function environmentUnavailable(
  label: string | undefined,
  why: Unavailability,
  loginCommand: string | null | undefined,
  details: Record<string, unknown> = {},
): ToolFailure {
  const subject = label ? `Environment "${label}"` : 'The Environment'
  const nextAction =
    why === 'removed'
      ? 'pick a saved Environment from `list_environments`'
      : loginCommand
        ? `ask the Local_User to run \`${loginCommand}\``
        : 'ask the Local_User to authorize the org again in OpenDeployer'
  const extra: Record<string, unknown> = { ...details, unavailable: why }
  if (label) extra.label = label
  if (loginCommand) extra.loginCommand = loginCommand
  return fail('environment_unavailable', `${subject} is not available: ${why}.`, nextAction, extra)
}

function devhubNotSaved(): ToolFailure {
  return fail(
    'devhub_not_saved',
    'The Dev Hub must be saved as an Environment before agents can use scratch org tools.',
    'ask the Local_User to designate a Dev Hub and save it as an Environment in OpenDeployer',
  )
}

function notManagedScratchOrg(org: string): ToolFailure {
  return fail(
    'not_managed_scratch_org',
    `Scratch org "${org}" was not created by OpenDeployer; agents can delete, push to, or test only those.`,
    'call `list_scratch_orgs` and use a scratch org marked as managed, or `create_scratch_org`',
    { org },
  )
}

/** Address of the Data_Migration_Screen, named in `production_migration_ui_only`. */
const DATA_MIGRATION_PATH = '/data'

function productionMigrationUiOnly(label: string): ToolFailure {
  return fail(
    'production_migration_ui_only',
    `Environment "${label}" is a production org; production data migrations must be started on the Data_Migration_Screen.`,
    `ask the Local_User to start the run on the Data_Migration_Screen at \`${DATA_MIGRATION_PATH}\`, or pick a non-production target`,
    { label, dataAddress: DATA_MIGRATION_PATH },
  )
}

function targetBusy(name: string | null | undefined, target: string, details: Record<string, unknown> = {}): ToolFailure {
  const message = name
    ? `Deployment "${name}" is already running on ${target}.`
    : `A deployment is already running on ${target}.`
  return fail('target_busy', message, "call `wait_for_job` on that deployment's job, or `cancel_deployment`", details)
}

function projectBusy(label: string, operation: string, details: Record<string, unknown> = {}): ToolFailure {
  return fail('project_busy', `Project ${label} is busy with ${operation}.`, 'call `wait_for_job`, then try again', details)
}

function workingTreeDirty(files: readonly string[], details: Record<string, unknown> = {}): ToolFailure {
  return fail(
    'working_tree_dirty',
    `Uncommitted changes would be overwritten: ${list(files, 'files in the working tree')}.`,
    'commit or discard those files with your own tools, then call again',
    { ...details, files: [...files] },
  )
}

const PROMOTION_CONFLICT_NEXT = 'resolve the conflict on the Promotion_Branch, commit, then call `retry_promotion`'

function mergeConflict(
  files: readonly string[],
  stories: readonly string[],
  promotion: boolean,
  details: Record<string, unknown> = {},
): ToolFailure {
  const forStories = stories.length > 0 ? ` for stories ${stories.join(', ')}` : ''
  return fail(
    'merge_conflict',
    `Merge conflict in ${list(files, 'the merged files')}${forStories}.`,
    promotion ? PROMOTION_CONFLICT_NEXT : 'resolve the conflict, commit, then call `pull_branch` again',
    { ...details, files: [...files], stories: [...stories] },
  )
}

function protectedBranch(branch: string, action: string): ToolFailure {
  return fail(
    'protected_branch',
    `${branch} is an Environment_Branch; agents cannot ${action} on it.`,
    "use a User_Story's Feature_Branch, or `promote_user_stories`",
    { branch },
  )
}

function pathNotAllowed(path: string | undefined, details: Record<string, unknown> = {}): ToolFailure {
  return fail(
    'path_not_allowed',
    `${path ? path : 'The path'} is outside the project or is a protected file.`,
    "read a path inside the project's package directories",
    path ? { ...details, path } : details,
  )
}

function gitIdentityMissing(projectLabel: string | undefined, missing?: readonly string[]): ToolFailure {
  const project = projectLabel ? ` for project ${projectLabel}` : ''
  return fail(
    'git_identity_missing',
    `Git user name or email is not set${project}.`,
    'ask the Local_User to set the Git identity in OpenDeployer, then call again',
    missing && missing.length > 0 ? { missing: [...missing] } : undefined,
  )
}

function gitAuthFailed(remote: string | undefined, message: string): ToolFailure {
  return fail(
    'git_auth_failed',
    'The Remote rejected the credentials.',
    `ask the Local_User to fix Git credentials for \`${remote ?? 'the Remote'}\``,
    { gitMessage: redactGitText(message), ...(remote ? { remote } : {}) },
  )
}

const GIT_NEXT: Record<string, string> = {
  not_installed: 'install Git',
  non_fast_forward: 'call `pull_branch`, then retry',
  no_remote: 'add a Remote in OpenDeployer',
  no_upstream: 'set an upstream with `push_branch` and `remote`',
  timeout: 'retry',
}

function gitFailed(kind: string, operation: string | undefined, message: string, details: Record<string, unknown> = {}): ToolFailure {
  return fail(
    'git_failed',
    `Git ${operation ?? 'command'} failed: ${clause(redactGitText(message), kind)}.`,
    GIT_NEXT[kind] ?? 'read the message and fix the cause',
    { ...details, kind },
  )
}

function cliNotInstalled(): ToolFailure {
  return fail(
    'cli_not_installed',
    'The Salesforce CLI is not installed or could not be found.',
    `ask the Local_User to install it (\`${SF_CLI_INSTALL_URL}\`) or set \`OPENDEPLOY_SF_PATH\``,
    { installUrl: SF_CLI_INSTALL_URL },
  )
}

function cliTimeout(): ToolFailure {
  return fail('cli_timeout', 'The Salesforce CLI did not respond in time.', 'retry once; if it repeats, tell the Local_User')
}

/** Seconds an agent should wait before retrying a `busy` CLI failure. */
const CLI_BUSY_RETRY_SECONDS = 5

/**
 * Every Salesforce CLI slot was taken for 30 s (org-metadata-cache R6.5).
 * Reported as `cli_failed` with `details.kind: 'busy'` and a retry hint.
 */
function cliBusy(message: string): ToolFailure {
  return fail(
    'cli_failed',
    clause(redactText(message), 'The Salesforce CLI is busy') + '.',
    `wait ${CLI_BUSY_RETRY_SECONDS} seconds, then call again`,
    { kind: 'busy', retryAfterSeconds: CLI_BUSY_RETRY_SECONDS },
  )
}

function cliFailed(message: string, details: Record<string, unknown> = {}): ToolFailure {
  return fail(
    'cli_failed',
    `The Salesforce CLI command failed: ${clause(redactText(message), 'no message')}.`,
    'read the message; fix the input or tell the Local_User',
    details,
  )
}

const LIMIT_TEXT: Record<LimitKind | 'http_sessions', string> = {
  calls: '4 calls at a time',
  waits: '2 waits',
  mutations: '30 changes a minute',
  http_sessions: '8 HTTP sessions',
}

function rateLimited(limitText: string, limit: string, retryAfterSeconds: number): ToolFailure {
  const seconds = Number.isFinite(retryAfterSeconds) ? Math.max(1, Math.ceil(retryAfterSeconds)) : 1
  return fail('rate_limited', `Limit reached: ${limitText}.`, `wait ${seconds} seconds, then call again`, {
    retryAfterSeconds: seconds,
    limit,
  })
}

function resultTooLarge(sizeBytes: number, fullAt: string, capBytes: number | undefined): ToolFailure {
  const kb = Math.ceil(sizeBytes / 1024)
  const capKb = capBytes ? Math.round(capBytes / 1024) : RESULT_CAP_KB
  return fail('result_too_large', `The result is ${kb} KB; the limit is ${capKb} KB.`, `read it in pages with \`${fullAt}\``, {
    sizeBytes,
    capBytes: capBytes ?? RESULT_CAP_KB * 1024,
    fullAt,
  })
}

function internalError(message: string, details?: Record<string, unknown>): ToolFailure {
  return fail(
    'internal_error',
    `Something went wrong in OpenDeployer: ${clause(redactText(message), 'unexpected error')}.`,
    'retry once; if it repeats, tell the Local_User and check the OpenDeployer log',
    details,
  )
}

/** Compile-time exhaustiveness; at run time an unmapped value becomes `internal_error`. */
function unmapped(value: never, what: string): ToolFailure {
  const reason = (value as { reason?: unknown; kind?: unknown; code?: unknown; from?: unknown } | null) ?? {}
  const name = String(reason.reason ?? reason.kind ?? reason.code ?? reason.from ?? 'unknown')
  return internalError(`unmapped ${what} ${name}`)
}

// --- Run gate -------------------------------------------------------------------

type GateContext = {
  sourceLabel: string
  targetLabel: string
  runningName?: string | null
  loginCommands?: LoginCommands
}

const ENVIRONMENT_GATE_REASONS: readonly RunGateReason[] = [
  'source_removed',
  'source_unavailable',
  'target_removed',
  'target_unavailable',
]

/**
 * The one code for a set of run-gate reasons, by the design's priority:
 * `not_queued`, then a removed or unavailable Environment, then `target_busy`,
 * then a missing or stale validation; `confirmation_mismatch` alone (or no
 * reason at all) is a bug and gives `internal_error`.
 */
export function gateErrorCode(reasons: readonly RunGateReason[]): ErrorCode {
  if (reasons.includes('not_queued')) return 'invalid_input'
  if (reasons.some((r) => ENVIRONMENT_GATE_REASONS.includes(r))) return 'environment_unavailable'
  if (reasons.includes('target_busy')) return 'target_busy'
  if (reasons.includes('validation_required') || reasons.includes('validation_stale')) return 'validation_required'
  return 'internal_error'
}

function gateFailure(reasons: readonly RunGateReason[], ctx: GateContext, extra: Record<string, unknown> = {}): ToolFailure {
  const views = reasons.map((code) => ({ code, message: describeGateReason(code, ctx) }))
  const details = { ...extra, reasons: views }
  const code = gateErrorCode(reasons)
  switch (code) {
    case 'invalid_input':
      return invalidInput(describeGateReason('not_queued', ctx), {
        nextAction: 'call `get_deployment` to read its status; create a new deployment to deploy again',
        details,
      })
    case 'environment_unavailable': {
      const first = reasons.find((r) => ENVIRONMENT_GATE_REASONS.includes(r)) as RunGateReason
      const side: Side = first.startsWith('source') ? 'source' : 'target'
      const label = side === 'source' ? ctx.sourceLabel : ctx.targetLabel
      const why: Unavailability = first.endsWith('removed') ? 'removed' : 'not authorized or disconnected'
      return environmentUnavailable(label, why, ctx.loginCommands?.[side], { ...details, side })
    }
    case 'target_busy':
      return targetBusy(ctx.runningName, ctx.targetLabel, details)
    case 'validation_required':
      return validationRequired(details)
    default:
      return internalError(
        reasons.includes('confirmation_mismatch')
          ? 'the confirmation label did not match the target'
          : 'the run gate refused without a reason',
        details,
      )
  }
}

// --- Mappers per source ----------------------------------------------------------

function fromCli(error: CliError, details: Record<string, unknown> = {}): ToolFailure {
  const known = classifyCliError(error)
  switch (known.class) {
    case 'cli_not_installed':
      return cliNotInstalled()
    case 'cli_timeout':
      return cliTimeout()
    case 'cli_busy':
      return cliBusy(known.message)
    default:
      return cliFailed(known.message, { ...details, ...known.details, kind: error.kind })
  }
}

function fromService(source: Extract<ErrorSource, { from: 'service' }>): ToolFailure {
  const { failure } = source
  const ctx: GateContext = { sourceLabel: source.labels?.source ?? 'source', targetLabel: source.labels?.target ?? 'target' }
  switch (failure.reason) {
    case 'not_found':
      return notFound('deployment', source.deploymentId, { message: failure.message })
    case 'wrong_status':
      return invalidInput(failure.message, {
        nextAction: 'call `get_deployment` to read its status, then call the tool that fits it',
        details: { status: failure.status },
      })
    case 'invalid_name':
      return invalidInput(failure.message, { field: 'name' })
    case 'same_environment':
      return invalidInput(failure.message, { field: 'target' })
    case 'no_changes':
      return invalidInput(failure.message, { nextAction: 'call `select_changes` with at least one change, then call again' })
    case 'unknown_changes':
    case 'deleted_changes':
    case 'missing_changes':
      return invalidInput(failure.message, {
        field: 'changes',
        nextAction: 'call `list_changes` or `list_local_changes` and select changes that exist',
        details: { ids: failure.ids },
      })
    case 'source_not_supported':
      return invalidInput(failure.message, { field: 'source' })
    case 'no_job':
      return invalidInput(failure.message, { nextAction: 'call `get_deployment` again in a few seconds' })
    case 'environment_not_saved':
      return notFound('environment', source.labels?.[failure.side], { message: failure.message })
    case 'environment_removed':
      return environmentUnavailable(source.labels?.[failure.side], 'removed', null, { side: failure.side })
    case 'environment_unavailable':
      return gateFailure(failure.reasons, { ...ctx, loginCommands: failure.loginCommands })
    case 'gate_failed':
      return gateFailure(
        failure.reasons,
        { ...ctx, runningName: failure.runningDeployment?.name ?? null, loginCommands: failure.loginCommands },
        failure.runningDeployment ? { runningDeployment: failure.runningDeployment } : {},
      )
    case 'target_busy':
      return targetBusy(failure.runningDeployment.name, ctx.targetLabel, { runningDeployment: failure.runningDeployment })
    case 'checks_failed': {
      const failed = failure.checks.filter((c) => !c.passed)
      const checks = failure.checks.map((c) => ({ id: c.id, label: c.label, passed: c.passed, detail: c.detail }))
      const envCheck = failed.find((c) => c.id === 'source' || c.id === 'target')
      if (envCheck) {
        const label = envCheck.id === 'source' ? source.labels?.source : source.labels?.target
        return environmentUnavailable(label, 'not authorized or disconnected', null, { checks, side: envCheck.id })
      }
      return invalidInput(failed[0]?.detail || failure.message, {
        field: failed[0]?.id,
        nextAction: 'fix the failed checks, then call `validate_deployment` again',
        details: { checks },
      })
    }
    case 'listing_failed':
      return failure.error ? fromCli(failure.error) : cliFailed(failure.message)
    case 'cli_error':
    case 'job_start_failed':
      return fromCli(failure.error)
    case 'retrieve_failed':
      return cliFailed(failure.message, { deploymentId: failure.deployment.id })
    case 'project_unavailable':
      if (failure.cause === 'removed') return notFound('project', undefined, { message: failure.message })
      return invalidInput(failure.message, {
        nextAction: "ask the Local_User to restore the project's folder or register it again",
        details: { cause: failure.cause },
      })
    default:
      return unmapped(failure, 'service failure')
  }
}

function fromRegistry(source: Extract<ErrorSource, { from: 'registry' }>): ToolFailure {
  const { error } = source
  switch (error.code) {
    case 'invalid_label':
      return invalidInput(error.message, { field: 'label', details: error.rule ? { rule: error.rule } : undefined })
    case 'invalid_order':
      return invalidInput(error.message, { field: 'order' })
    case 'org_already_saved':
      return invalidInput(error.message, { field: 'org', nextAction: 'call `list_environments` to find the saved Environment' })
    case 'org_not_authorized':
      return environmentUnavailable(source.label, 'not authorized', null)
    case 'not_found':
      return notFound('environment', source.label, { message: error.message })
    default:
      return unmapped(error.code, 'registry error')
  }
}

function fromGit(source: Extract<ErrorSource, { from: 'git' }>): ToolFailure {
  const { error } = source
  const files = 'files' in error && Array.isArray(error.files) ? error.files : []
  const gitMessage = redactGitText(error.message)
  switch (error.kind) {
    case 'auth_failed':
      return gitAuthFailed(source.remote, error.message)
    case 'conflict':
      return mergeConflict(files, source.stories ?? [], source.promotion === true, { gitMessage })
    case 'dirty_tree':
      return workingTreeDirty(files, { gitMessage })
    case 'invalid_path':
    case 'bad_cwd':
      return pathNotAllowed(undefined, { kind: error.kind, gitMessage })
    case 'invalid_branch':
      return invalidInput(error.message, { field: 'branch' })
    case 'invalid_remote':
      return invalidInput(error.message, { field: 'remote' })
    case 'invalid_ref':
      return invalidInput(error.message, { field: 'ref' })
    case 'empty_message':
      return invalidInput(error.message, { field: 'message' })
    case 'nothing_staged':
      return invalidInput(error.message, { field: 'paths', nextAction: 'pass paths that have changes, then call again' })
    case 'not_installed':
    case 'not_allowed':
    case 'timeout':
    case 'not_a_repo':
    case 'non_fast_forward':
    case 'no_remote':
    case 'no_upstream':
    case 'no_commits':
    case 'detached_head':
    case 'command_failed':
      return gitFailed(error.kind, source.operation, error.message)
    default:
      return unmapped(error, 'git error')
  }
}

function fromProjectBusy(busy: ProjectBusy, projectLabel: string | undefined): ToolFailure {
  return projectBusy(projectLabel ?? busy.projectId, busy.heldBy.operation, { heldBy: busy.heldBy })
}

const VC_OFF_NEXT = 'ask the Local_User to turn on version control for the project in OpenDeployer'
const NO_PIPELINE_NEXT = 'ask the Local_User to set up a pipeline for the project in OpenDeployer'

function fromStory(source: Extract<ErrorSource, { from: 'story' }>): ToolFailure {
  const { failure } = source
  switch (failure.reason) {
    case 'invalid_title':
      return invalidInput(failure.message, { field: 'title', details: { rule: failure.rule } })
    case 'deleted_selected':
      return invalidInput(failure.message, {
        field: 'changes',
        nextAction: 'remove the deleted components from the selection, then call again',
        details: { ids: failure.ids },
      })
    case 'empty_message':
      return invalidInput(failure.message, { field: 'message' })
    case 'nothing_selected':
      return invalidInput(failure.message, { field: 'changes' })
    case 'invalid_stage':
      return invalidInput(failure.message, { field: 'stage', nextAction: 'call `get_pipeline` to see the stage names' })
    case 'no_pipeline':
      return invalidInput(failure.message, { nextAction: NO_PIPELINE_NEXT })
    case 'vc_off':
      return invalidInput(failure.message, { nextAction: VC_OFF_NEXT })
    case 'main_missing_commit':
      return invalidInput(failure.message, { nextAction: 'commit at least once on the main branch, then call again' })
    case 'branch_exists':
      return invalidInput(failure.message, {
        nextAction: 'ask the Local_User to rename or delete the existing feature branch, then call again',
      })
    case 'project_unavailable':
      return invalidInput(failure.message, {
        nextAction: "ask the Local_User to restore the project's folder or register it again",
      })
    case 'project_unknown':
      return notFound('project', source.projectLabel, { message: failure.message })
    case 'story_unknown':
      return notFound('story', source.storyId, { message: failure.message })
    case 'dirty_conflict':
      return workingTreeDirty(failure.files)
    case 'identity_required':
      return gitIdentityMissing(source.projectLabel, failure.missing)
    case 'retrieve_failed':
      return cliFailed(failure.message, { retrieveReason: failure.retrieveReason })
    case 'git_error':
      // A Git error keeps the code its kind maps to, so one Git error never gets two codes (R17.3).
      return failure.gitError
        ? fromGit({ from: 'git', error: failure.gitError, operation: 'commit' })
        : gitFailed('command_failed', undefined, failure.message)
    case 'project_busy':
      return fromProjectBusy(failure, source.projectLabel)
    default:
      return unmapped(failure, 'story failure')
  }
}

function fromPromotion(source: Extract<ErrorSource, { from: 'promotion' }>): ToolFailure {
  const { failure } = source
  const promotionId = ('promotionId' in failure ? failure.promotionId : undefined) ?? source.promotionId
  const withId = promotionId ? { promotionId } : {}
  switch (failure.reason) {
    case 'no_stories':
    case 'story_empty':
    case 'story_not_in_source':
    case 'story_already_present':
    case 'story_not_missing':
      return invalidInput(failure.message, {
        field: 'stories',
        nextAction: 'call `list_missing_stories` or `get_pipeline` and pick stories that can move',
        details: failure.storyId ? { storyId: failure.storyId } : undefined,
      })
    case 'invalid_stage':
      return invalidInput(failure.message, { field: 'stage', nextAction: 'call `get_pipeline` to see the stage names' })
    case 'stage_not_runnable':
      return invalidInput(failure.message, {
        nextAction: 'call `get_pipeline` to see which stages can run',
        details: failure.stageId ? { stageId: failure.stageId } : undefined,
      })
    case 'feature_branch_missing':
      return invalidInput(failure.message, {
        nextAction: "ask the Local_User to restore the story's feature branch, then call again",
        details: failure.storyId ? { storyId: failure.storyId } : undefined,
      })
    case 'wrong_state':
      return invalidInput(failure.message, {
        nextAction: 'call `get_promotion` to read its state, then call the tool that fits it',
        details: failure.state ? { ...withId, state: failure.state } : withId,
      })
    case 'no_pipeline':
      return invalidInput(failure.message, { nextAction: NO_PIPELINE_NEXT })
    case 'vc_off':
      return invalidInput(failure.message, { nextAction: VC_OFF_NEXT })
    case 'project_unknown':
      return notFound('project', source.projectLabel, { message: failure.message })
    case 'story_unknown':
      return notFound('story', failure.storyId, { message: failure.message })
    case 'promotion_unknown':
      return notFound('promotion', promotionId, { message: failure.message })
    case 'promotion_active':
      return projectBusy(source.projectLabel ?? 'the project', 'another promotion', withId)
    case 'project_busy':
      return fromProjectBusy(failure, source.projectLabel)
    case 'dirty_tree':
      return workingTreeDirty([], { gitMessage: redactGitText(failure.message) })
    case 'conflict':
    case 'blocked_merge': {
      const files = [...new Set(failure.conflicts.flatMap((c) => c.files))]
      const stories = failure.conflicts.map((c) => c.storyId)
      return mergeConflict(files, stories, true, { ...withId, conflicts: failure.conflicts, state: failure.reason })
    }
    case 'branches_diverged':
      return fail(
        'git_failed',
        `Git push failed: ${clause(redactGitText(failure.message), 'the local and Remote Promotion_Branch diverged')}.`,
        'ask the Local_User to reconcile the local and Remote Promotion_Branch, then call `retry_promotion`',
        { ...withId, kind: 'diverged' },
      )
    case 'run_failed':
      return gitFailed('command_failed', 'promotion step', failure.message, withId)
    case 'confirmation_mismatch':
      return internalError('the confirmation label did not match the destination', withId)
    case 'start_blocked':
      // The runner keeps only the message; callers that still have the gate reasons pass them.
      if (source.gateReasons && source.gateReasons.length > 0) {
        return gateFailure(source.gateReasons, { sourceLabel: 'source', targetLabel: 'the destination' }, withId)
      }
      return targetBusy(null, 'the destination', { ...withId, reason: redactText(failure.message) })
    default:
      return unmapped(failure, 'promotion failure')
  }
}

function fromRetrieve(source: Extract<ErrorSource, { from: 'retrieve' }>): ToolFailure {
  const { failure } = source
  switch (failure.reason) {
    case 'project_not_found':
      return notFound('project', source.projectLabel, { message: failure.message })
    case 'project_unavailable':
      return invalidInput(failure.message, {
        nextAction: "ask the Local_User to restore the project's folder or register it again",
        details: { cause: failure.availability },
      })
    case 'environment_not_found':
      return notFound('environment', undefined, { message: failure.message })
    case 'environment_removed':
      return environmentUnavailable(undefined, 'removed', null, { reason: failure.message })
    case 'environment_unavailable':
      return environmentUnavailable(undefined, 'not authorized or disconnected', failure.loginCommand)
    case 'cli_error':
      return failure.error ? fromCli(failure.error) : cliFailed(failure.message)
    case 'invalid_selection':
      return invalidInput(failure.message, { field: 'selection' })
    case 'unknown_changes':
    case 'deleted_changes':
      return invalidInput(failure.message, {
        field: 'changes',
        nextAction: 'call `list_changes` and select changes that exist',
        details: { ids: failure.ids },
      })
    case 'retrieve_running':
      return projectBusy(source.projectLabel ?? 'the project', 'a retrieve')
    case 'project_busy':
      return fromProjectBusy(failure, source.projectLabel)
    case 'dirty_tree':
      return workingTreeDirty(failure.files)
    case 'unsupported':
      return internalError(failure.message)
    default:
      return unmapped(failure, 'retrieve failure')
  }
}

/** `get_org_operation` with an id that is not a scratch org Org_Operation of this mode. */
export type OrgOperationMissing = { code: 'unknown_operation'; operationId: string; message: string }

/** The tool input field each org lifecycle validator code is about. */
const ORG_LIFECYCLE_FIELD: Partial<Record<OrgLifecycleError['code'], string>> = {
  invalid_alias: 'alias',
  invalid_duration: 'durationDays',
  invalid_definition: 'definition',
  invalid_label: 'label',
  invalid_class_name: 'classNames',
  not_scratch_org: 'org',
  not_test_org: 'org',
}

/**
 * OrgLifecycleService codes (design "Error Handling") to Error_Codes. Codes of
 * the sandbox and login operations cannot come from an agent tool (R13.9);
 * they still map, to `invalid_input`, so the switch stays exhaustive.
 */
function fromOrgLifecycle(source: Extract<ErrorSource, { from: 'org_lifecycle' }>): ToolFailure {
  if (source.error.code === 'unknown_operation') return notFound('org operation', source.error.operationId)
  const error = source.error as OrgLifecycleError
  const rule = error.rule !== undefined ? { rule: error.rule } : {}
  const operation = error.operationId ? { operationId: error.operationId } : {}
  switch (error.code) {
    case 'invalid_alias':
    case 'invalid_duration':
    case 'invalid_definition':
    case 'invalid_label':
    case 'invalid_class_name':
    case 'not_scratch_org':
    case 'not_test_org':
    case 'not_dev_hub':
    case 'not_production_org':
    case 'invalid_sandbox_name':
    case 'invalid_license_type':
    case 'invalid_description':
    case 'confirmation_required':
    case 'confirmation_mismatch':
      return invalidInput(error.message, { field: ORG_LIFECYCLE_FIELD[error.code], details: { code: error.code, ...rule, ...operation } })
    case 'unknown_org':
      return notFound('scratch org', undefined, { message: error.message })
    case 'unknown_project':
      return notFound('project', undefined, { message: error.message })
    case 'devhub_missing':
      return devhubNotSaved()
    case 'devhub_unavailable':
    case 'org_unavailable':
    case 'sandbox_not_authorized':
      return environmentUnavailable(undefined, 'not authorized or disconnected', null, {
        reason: error.message,
        ...(error.reconnect ? { reconnect: error.reconnect } : {}),
      })
    case 'quota_exhausted':
      // The Dev Hub's own limit: the same refusal `sf org create scratch` gives.
      return cliFailed(error.message, { code: error.code, exhausted: [...(error.exhausted ?? [])], ...operation })
    case 'org_busy': {
      const blocker = error.blocker
      const nextAction =
        blocker?.kind === 'deployment'
          ? "call `wait_for_job` on that deployment's job, or `cancel_deployment`"
          : 'call `get_org_operation` on the running operation until it finishes, then try again'
      return fail('target_busy', error.message, nextAction, blocker ? { blocker } : undefined)
    }
    case 'project_busy':
      return projectBusy(source.projectLabel ?? 'the project', error.heldBy?.operation ?? 'another operation', error.heldBy ? { heldBy: error.heldBy } : {})
    case 'cli_error':
      return error.cliError ? fromCli(error.cliError, operation) : cliFailed(error.message, operation)
    default:
      return unmapped(error.code, 'org lifecycle error')
  }
}

const MIGRATION_BUSY_NEXT = 'call `get_migration_run` on the running run until it finishes, then try again'

/**
 * DataMigrationService codes (bulk-data-migration design "Error Handling") to
 * Error_Codes. Messages pass through the `stripValues` allowlist, keeping
 * only OpenDeploy's value-free messages, or a status code and the error's
 * object and field names, so a filter or row error never carries a record
 * value to the Agent (R14.6). Codes of the plan
 * editing, retry, rollback, and copy operations cannot come from an agent tool
 * (R14.7); they still map, to `invalid_input`, so the switch stays exhaustive.
 */
function fromDataMigration(source: Extract<ErrorSource, { from: 'data_migration' }>): ToolFailure {
  const { error } = source
  const message = stripValues(error.message, [error.object, error.field])
  const details: Record<string, unknown> = { code: error.code }
  if (error.rule !== undefined) details.rule = error.rule
  if (error.object !== undefined) details.object = error.object
  if (error.field !== undefined) details.field = error.field
  switch (error.code) {
    case 'invalid_plan':
    case 'invalid_plan_name':
    case 'same_environment':
    case 'invalid_filter':
    case 'invalid_operation':
    case 'invalid_lookup_rule':
    case 'invalid_masking_rule':
    case 'unknown_field':
    case 'plan_cycle':
    case 'confirmation_mismatch':
    case 'rollback_expired':
    case 'comparison_stale':
    case 'nothing_to_retry':
    case 'nothing_to_copy':
      return invalidInput(message, { details })
    case 'unknown_object':
      return notFound('object', undefined, { message })
    case 'not_found':
      return notFound(source.kind ?? 'record', undefined, { message })
    case 'environment_unavailable':
      return environmentUnavailable(undefined, 'not authorized or disconnected', null, { ...details, reason: message })
    case 'target_busy':
    case 'plan_locked':
      return fail('target_busy', message, MIGRATION_BUSY_NEXT, details)
    case 'production_migration_ui_only':
      return productionMigrationUiOnly(source.targetLabel ?? 'target')
    case 'cli_error':
      return error.cliError ? fromCli(error.cliError, details) : cliFailed(message, details)
    default:
      return unmapped(error.code, 'data migration error')
  }
}

const INVALIDATED_FIELD: Record<ApprovalInvalidation, string> = {
  selection: 'selection',
  validation: 'validation',
  target: 'target',
  test_level: 'test level',
  branch_commit: 'branch commit',
  deployment_gone: 'deployment',
}

const REVALIDATE_NEXT = 'call `validate_deployment`, then `deploy` again'

function fromApproval(result: ApprovalFailure): ToolFailure {
  switch (result.reason) {
    case 'validation_required':
      return validationRequired()
    case 'pending':
      return fail(
        'awaiting_approval',
        `Waiting for the Local_User to approve ${result.action} on ${result.target}.`,
        `ask the user to approve in OpenDeployer at \`${result.approvalAddress}\``,
        { approvalId: result.approvalId, approvalAddress: result.approvalAddress },
      )
    case 'rejected':
      return fail(
        'approval_rejected',
        `The Local_User rejected approval ${result.approvalId}.`,
        'ask the Local_User, or change the selection and call `deploy` again',
        { approvalId: result.approvalId },
      )
    case 'expired':
      return fail('approval_expired', `Approval ${result.approvalId} expired after 24 hours.`, REVALIDATE_NEXT, {
        approvalId: result.approvalId,
      })
    case 'invalidated':
      return fail(
        'approval_invalidated',
        `Approval ${result.approvalId} no longer matches the deployment (${INVALIDATED_FIELD[result.invalidatedBy] ?? result.invalidatedBy} changed).`,
        REVALIDATE_NEXT,
        { approvalId: result.approvalId, invalidatedBy: result.invalidatedBy },
      )
    case 'canceled':
      return invalidInput(`approval ${result.approvalId} was canceled`, {
        nextAction: 'call `deploy` again to request a new approval',
        details: { approvalId: result.approvalId },
      })
    case 'not_found':
      return notFound('approval', result.approvalId)
    case 'not_pending':
      return invalidInput(`approval ${result.approvalId} is not pending${result.status ? ` (it is ${result.status})` : ''}`, {
        nextAction: 'call `get_approval_request` to read its status',
        details: { approvalId: result.approvalId, ...(result.status ? { status: result.status } : {}) },
      })
    case 'wrong_status':
      return invalidInput('the deployment is not in a status that can be approved', {
        nextAction: 'call `get_deployment` to read its status',
      })
    case 'target_not_production':
      return internalError('an approval was requested for a non-production target')
    case 'label_mismatch':
      return internalError('the approval label did not match the target', result.approvalId ? { approvalId: result.approvalId } : undefined)
    case 'failed_to_start':
      return gateFailure(
        result.gateReasons,
        {
          sourceLabel: result.labels?.source ?? 'source',
          targetLabel: result.labels?.target ?? 'target',
          loginCommands: result.loginCommands,
        },
        { approvalId: result.approvalId },
      )
    default:
      return unmapped(result, 'approval failure')
  }
}

function fromDenial(denial: Denial, action: string | undefined): ToolFailure {
  switch (denial.code) {
    case 'not_enabled':
      return agentAccessOff(denial.settingsAddress)
    case 'not_found':
      return notFound(denial.scope, denial.label)
    case 'access_denied':
      return permissionDenied(denial.label, denial.level, denial.needs, denial.scope)
    case 'protected_branch':
      return protectedBranch(denial.branch, action ?? 'commit, switch, or push')
    case 'devhub_not_saved':
      return devhubNotSaved()
    case 'not_managed_scratch_org':
      return notManagedScratchOrg(denial.org)
    case 'production_migration_ui_only':
      return productionMigrationUiOnly(denial.label)
    default:
      return unmapped(denial, 'access denial')
  }
}

function fromInput(issues: readonly InputIssue[]): ToolFailure {
  const views = issues.map((issue) => ({ path: issue.path.map(String).join('.'), message: issue.message }))
  const first = views[0]
  // The failing field paths, once each, for agents that only read the names (R10.4).
  const fields = [...new Set(views.map((view) => view.path).filter((path) => path !== ''))]
  return invalidInput(first?.message ?? 'the arguments do not match the input schema', {
    field: first?.path || undefined,
    details: { fields, issues: views },
  })
}

function fromKnown(known: KnownError): ToolFailure {
  switch (known.class) {
    case 'cli_not_installed':
      return cliNotInstalled()
    case 'cli_timeout':
      return cliTimeout()
    case 'cli_busy':
      return cliBusy(known.message)
    case 'cli_failed':
      return cliFailed(known.message, { ...known.details, code: known.code })
    case 'org_not_authorized':
      return environmentUnavailable(undefined, 'not authorized', 'sf org login web')
    case 'invalid_path':
      return pathNotAllowed(undefined, { reason: known.message })
    case 'not_found':
      return notFound('record', undefined, { message: known.message })
    case 'constraint':
      return invalidInput(known.message, { details: { constraint: known.code } })
    case 'environment_removed':
      return environmentUnavailable(undefined, 'removed', null, { reason: known.message })
    default:
      return unmapped(known.class, 'known error')
  }
}

/**
 * Describes a thrown value as redacted text. A non-Error value is redacted
 * structurally first (secret-named keys and raw string values) and only then
 * stringified: JSON escaping turns a tab or newline into `\t` or `\n`, which
 * the text patterns would no longer match, and key-based redaction cannot
 * apply to text. The final text is redacted again.
 */
function describeThrown(error: unknown): { message: string; stack: string } {
  try {
    if (error instanceof Error) {
      return {
        message: redactGitText(error.message),
        stack: redactGitText(error.stack ?? `${error.name}: ${error.message}`),
      }
    }
    const text = redactGitText(typeof error === 'string' ? error : JSON.stringify(redactResult(error)) ?? String(error))
    return { message: text, stack: text }
  } catch {
    return { message: 'a value that cannot be described was thrown', stack: 'unprintable thrown value' }
  }
}

function defaultStderr(line: string): void {
  process.stderr.write(`${line}\n`)
}

function fromThrown(error: unknown, options: ToToolErrorOptions): ToolFailure {
  const known = classifyKnownError(error)
  if (known) return fromKnown(known)
  const { message, stack } = describeThrown(error)
  try {
    ;(options.stderr ?? defaultStderr)(`[opendeploy-mcp] internal_error: ${redactText(stack)}`)
  } catch {
    // Logging must never turn a mapped failure into a thrown one (R17.6).
  }
  return internalError(message)
}

/** Maps any failure source to exactly one Error_Code with a message and a next action (R17.1 to R17.3, R17.6). */
export function toToolError(source: ErrorSource, options: ToToolErrorOptions = {}): ToolFailure {
  switch (source.from) {
    case 'service':
      return fromService(source)
    case 'registry':
      return fromRegistry(source)
    case 'cli':
      return fromCli(source.error)
    case 'git':
      return fromGit(source)
    case 'git_identity':
      return gitIdentityMissing(source.projectLabel, source.missing)
    case 'story':
      return fromStory(source)
    case 'promotion':
      return fromPromotion(source)
    case 'retrieve':
      return fromRetrieve(source)
    case 'project_busy':
      return fromProjectBusy(source.busy, source.projectLabel)
    case 'org_lifecycle':
      return fromOrgLifecycle(source)
    case 'approval':
      return fromApproval(source.result)
    case 'denial':
      return fromDenial(source.denial, source.action)
    case 'lookup':
      // `migration_plan` reads as "Migration plan".
      return notFound(source.failure.scope.replace(/_/g, ' '), source.failure.label, { validLabels: source.failure.validLabels })
    case 'data_migration':
      return fromDataMigration(source)
    case 'path':
      return source.decision.reason === 'not_found'
        ? notFound('file', source.path, { message: 'The file was not found' })
        : pathNotAllowed(source.path)
    case 'input':
      return fromInput(source.issues)
    case 'cursor':
      return fail(source.failure.errorCode, source.failure.message, source.failure.nextAction, source.failure.details)
    case 'limit':
      return rateLimited(LIMIT_TEXT[source.limit] ?? source.limit, source.limit, source.retryAfterSeconds)
    case 'idempotency':
      if (source.kind === 'conflict') {
        return fail(
          'idempotency_conflict',
          `Idempotency key ${source.key} was used with different arguments or another tool.`,
          'use a new idempotencyKey for a different call',
          { idempotencyKey: source.key },
        )
      }
      return rateLimited(
        `the first call with idempotency key ${source.key} is still running after 45 seconds`,
        'idempotency_in_flight',
        source.retryAfterSeconds ?? IN_FLIGHT_RETRY_SECONDS,
      )
    case 'size':
      return resultTooLarge(source.sizeBytes, source.fullAt, source.capBytes)
    case 'unavailable':
      return notAvailable(source.area)
    case 'thrown':
      return fromThrown(source.error, options)
    default:
      return unmapped(source, 'error source')
  }
}

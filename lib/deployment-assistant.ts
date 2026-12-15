/**
 * Deployment_Assistant: an agent whose tools call the same Org_Registry,
 * Change_Finder, and deployment service as the screens (Req 13.1).
 *
 * Tools name Environments by their saved labels (Req 13.2), never start a
 * deployment to a production target (Req 13.3), describe component errors and
 * test failures in plain language (Req 13.4), and pass every result through
 * `redact` before it reaches the model (Req 12.6).
 *
 * The data migration tools (bulk-data-migration R14.1, R14.6, R14.7) call the
 * DataMigrationService with the `agent` actor behind the MCP_Server's
 * `migrationToolGate`, and return no record field values.
 */

import { tool, ToolLoopAgent, type InferAgentUIMessage, type LanguageModel } from 'ai'
import { z } from 'zod'

import { AGENT_ACCESS_SETTINGS_PATH, loadTargetFacts } from '../mcp/access/authorize'
import { rank } from '../mcp/access/levels'
import { MIGRATION_WRITE_TOOL, migrationToolGate, type MigrationDenial, type MigrationToolName } from '../mcp/access/migration-gate'
import { scratchToolGate, type ScratchDenial } from '../mcp/access/scratch-gate'
import type { TargetRef } from '../mcp/tool'
import { createModel } from './ai/model'
import { listChanges as defaultListChanges, type FinderListing } from './changes/finder'
import { getConfig, type AiSettings } from './config'
import { agentComparisonView, agentPlanView, agentRunView, stripValues } from './data-migration/agent-views'
import { getDataMigrationService, type DataMigrationService } from './data-migration/service'
import type { ComparisonObjectInput } from './data-migration/service-comparisons'
import type { RunView } from './data-migration/service-runs'
import { FINAL_RUN_STATUSES, type DataMigrationError, type DataResult, type MatchKey, type MigrationRun } from './data-migration/types'
import { getDeploymentService, type DeploymentService, type ServiceFailure, type ValidationCheck } from './deployments/service'
import { getOrgRegistry, type EnvironmentWithStatus } from './environments/registry'
import { redactGitText } from './git/redact'
import { listBranches, listRemotes, readStatus } from './git/repo'
import { featureBranchName } from './git/refs'
import { isExpiringSoon, type ScratchOrgRow } from './orgs/dev-hub'
import { getOrgLifecycleService, type Actor, type OrgLifecycleError, type OrgLifecycleService } from './orgs/service'
import { getPipelineService, type PipelineService } from './pipeline/pipelines'
import { createRunRecorder, type RunRecorder } from './pipeline/runs'
import { createStageStatusService, statusFor, type StageStatusService } from './pipeline/status'
import { getStoryService, type StoryService } from './pipeline/stories'
import { getLocalChanges, type LocalChangesService } from './projects/local-changes'
import { getProjectRegistry, type LocalProjectView, type ProjectRegistry } from './projects/registry'
import { redact } from './salesforce/redact'
import {
  getStorage,
  type ComponentError,
  type Deployment,
  type OrgOperation,
  type OrgSourceMode,
  type Storage,
  type TestFailure,
} from './storage'

/** Most changes returned by one listChanges call, so a large org does not flood the model. */
const CHANGE_LIMIT = 200

const NOT_FOUND_MESSAGE = 'Deployment not found.'

const INSTRUCTIONS = `You are the OpenDeployer deployment assistant. You create deployments, choose changes, validate them, and deploy them for the user through tools.

Environments are the Salesforce orgs the user saved in OpenDeployer. Refer to them only by their saved labels, which you get from listEnvironments. A deployment moves changes from a source environment to a different target environment.

Workflow:
1. If the user asks for a deployment, find or create a draft deployment with createDeployment. Ask only when the source, target, or the changes to include are unclear. If a label is not recognized, tell the user which labels are valid.
2. Use listChanges to find the changes the user described (by name, type, or modifier), then selectChanges with the matching ids. Report how many changes were selected and which ones. Deleted components cannot be selected.
3. Use validateAndDeploy to deploy.
   - For a target that is not production, it queues the deployment and starts the deploy job.
   - For a production target, it only starts a check-only validation and never deploys. Tell the user the validation was started and that they must confirm the deployment themselves on the review screen at the returned reviewUrl.
   - If it fails, explain why in plain language. Never try to work around a failed check.
4. Deploy jobs and validations run in the background. Use getDeploymentStatus to report progress or the final result when the user asks.

Outcomes:
- running: the job is in progress; report the current step.
- succeeded: every component was deployed.
- failed: the deployment stopped. Report each component error (component, file, line, and problem) and each test failure (test class, method, and message) in plain language, one per line. If there is a failure message, report it too.
- canceled: the deploy job was canceled before it finished. Say so plainly.
- A validation can be running, succeeded, or failed; report its component errors and test failures the same way.

Projects and pipelines:
- Projects are local Salesforce DX folders, named by their saved labels from listProjects. Use showLocalChanges, showGit, listUserStories, listPipelineStages, and showPromotionStatus to answer questions about them.
- To deploy from a project, use createDeployment with sourceProject, select ids from showLocalChanges, and call validateAndDeploy. For a project source it only starts a check-only validation, whatever the target. Tell the user to start the deployment themselves on the review screen at the returned reviewUrl.
- createUserStory is the only thing you can create in a pipeline. You cannot commit, merge, Git push, start a promotion or back-promotion, create or delete other branches, or turn version control on or off. Tell the user to do those on the screens.

Scratch orgs:
- Use showDevHub and listScratchOrgs to report the Dev Hub, its quota, and its scratch orgs. createScratchOrg, pushToScratchOrg, and runApexTests start an org operation and return at once; use getOrgOperation to report its progress and result when the user asks.
- You can delete, push to, and run tests in only the scratch orgs OpenDeployer created (managed true). deleteScratchOrg deletes one org; only use it when the user asked for that org to be deleted.
- These tools follow the user's agent access settings. If one is refused, explain the reason it gives. You cannot log in to orgs, designate a Dev Hub, save a scratch org as an environment, or create, refresh, or delete sandboxes; tell the user to do those on the Orgs screen.

Data migration:
- Use listMigrationPlans and getMigrationPlan to find the saved Migration_Plans. startMigrationDryRun, startMigrationRun, and startDataComparison return at once; use getMigrationRun and getDataComparison to report progress and counts when the user asks.
- Suggest a dry run before a run. Only start a run when the user asked for records to be copied. A run into a production org is refused; tell the user to start it on the Data screen.
- You see counts, statuses, and error messages, never record values. You cannot create, edit, or delete plans, retry a run, roll back a run, or copy missing records; tell the user to do those on the Data screen.
- These tools follow the user's agent access settings. If one is refused, explain the reason it gives.

Rules:
- Never invent environment labels, change ids, or deployment ids. Use only values returned by tools.
- Only deploy when the user has asked for a deployment in this conversation.
- Never claim a production deployment happened; production deployments are confirmed by the user on the review screen.
- Keep replies short and specific. Use plain language, not tool names.`

// --- Dependencies ----------------------------------------------------------

export type AssistantRegistry = { listEnvironments(): Promise<EnvironmentWithStatus[]> }

export type AssistantFinder = {
  listChanges(envId: string, options?: { refresh?: boolean }): Promise<FinderListing>
}

export type AssistantService = Pick<DeploymentService, 'create' | 'saveSelection' | 'queue' | 'validate' | 'start'> &
  /** Optional: project sources are compared with the files on disk (R6.4). Without it the stored hash is used. */
  Partial<Pick<DeploymentService, 'currentSelectionHash'>>

export type AssistantProjects = Pick<ProjectRegistry, 'list'>
export type AssistantLocalChanges = Pick<LocalChangesService, 'getLocalChanges'>
/** Read-only Git queries; the assistant has no commit, merge, push, or branch operation. */
export type AssistantGit = { listBranches: typeof listBranches; readStatus: typeof readStatus; listRemotes: typeof listRemotes }
/** `create` is the only mutating pipeline service the assistant can reach (Req 17.3). */
export type AssistantStories = Pick<StoryService, 'list' | 'create'>
export type AssistantPipelines = Pick<PipelineService, 'describe'>
export type AssistantStatuses = Pick<StageStatusService, 'forProject'>
export type AssistantRuns = Pick<RunRecorder, 'listPromotions'>
/**
 * The Org_Lifecycle_Manager operations the scratch org tools call: the same ones the Orgs_Screen
 * uses (org-lifecycle R13.2). No login, Dev Hub designation, or sandbox operation (R13.9).
 */
export type AssistantOrgs = Pick<
  OrgLifecycleService,
  'getDevHub' | 'readQuota' | 'createScratchOrg' | 'deleteScratchOrgs' | 'push' | 'startTests'
>

/**
 * The Data_Migrator operations the data migration tools call: the same ones the
 * Data_Migration_Screen uses (bulk-data-migration R14.1). No plan editing, retry,
 * rollback, or copy operation (R14.7).
 */
export type AssistantDataMigration = Pick<
  DataMigrationService,
  'listPlans' | 'getPlan' | 'startDryRun' | 'startRun' | 'getRun' | 'startComparison' | 'getComparison'
>

export type DeploymentAssistantDeps = {
  /** Defaults to `getDataMigrationService()`. */
  dataMigration?: AssistantDataMigration
  service?: AssistantService
  projects?: AssistantProjects
  localChanges?: AssistantLocalChanges
  git?: AssistantGit
  stories?: AssistantStories
  pipelines?: AssistantPipelines
  statuses?: AssistantStatuses
  runs?: AssistantRuns
  /** Defaults to `getOrgLifecycleService()`. */
  orgs?: AssistantOrgs
  /** Recorded as the `agent` actor's session id on Org_Operations it starts. Defaults to `deployment-assistant`. */
  sessionId?: string
  registry?: AssistantRegistry
  finder?: AssistantFinder
  storage?: () => Storage
  /** Which mode's deployments to show. Defaults to `config.orgSource`. */
  mode?: () => OrgSourceMode
  /** A ready model, or settings for `createModel`. Defaults to `config.ai`. */
  model?: LanguageModel | AiSettings
}

/** Thrown when no model is given and no Model_Provider_Settings are configured. */
export class AssistantNotConfiguredError extends Error {
  constructor() {
    super('The assistant is not configured. Set OPENDEPLOY_AI_PROVIDER and OPENDEPLOY_AI_MODEL.')
    this.name = 'AssistantNotConfiguredError'
  }
}

// --- Plain-language results ------------------------------------------------

/** The review screen where the user confirms a production deployment. */
export function reviewUrlFor(deploymentId: string): string {
  return `/deployments/${encodeURIComponent(deploymentId)}/review`
}

export function describeComponentError(error: ComponentError): string {
  const name = [error.type, error.component].filter(Boolean).join(' ')
  const location = [
    error.fileName ? `in ${error.fileName}` : '',
    error.line !== null ? `line ${error.line}${error.column !== null ? `, column ${error.column}` : ''}` : '',
  ]
    .filter(Boolean)
    .join(' at ')
  const subject = [name, location].filter(Boolean).join(' ')
  return subject ? `${subject}: ${error.problem}` : error.problem
}

export function describeTestFailure(failure: TestFailure): string {
  const method = [failure.className, failure.methodName].filter(Boolean).join('.')
  return method ? `Test ${method} failed: ${failure.message}` : `A test failed: ${failure.message}`
}

function summarize(deployment: Deployment) {
  return {
    id: deployment.id,
    name: deployment.name,
    source: deployment.sourceLabel,
    target: deployment.targetLabel,
    targetIsProduction: deployment.targetOrgType === 'production',
    sourceKind: deployment.source.kind,
    status: deployment.status,
    selectedChangeCount: deployment.changes.length,
    validationStatus: deployment.validation.status,
  }
}

function details(deployment: Deployment, currentHash: string = deployment.selectionHash) {
  return {
    ...summarize(deployment),
    selectedChanges: deployment.changes.map((change) => change.id),
    steps: deployment.progress?.map((step) => `${step.label}: ${step.state}`) ?? [],
    failureMessage: deployment.failureMessage,
    componentErrors: deployment.errors.map(describeComponentError),
    testFailures: deployment.testFailures.map(describeTestFailure),
    validation: {
      status: deployment.validation.status,
      testLevel: deployment.validation.testLevel,
      upToDate:
        deployment.validation.selectionHash !== null &&
        deployment.validation.selectionHash === currentHash,
      componentErrors: deployment.validation.errors.map(describeComponentError),
      testFailures: deployment.validation.testFailures.map(describeTestFailure),
      finishedAt: deployment.validation.finishedAt,
    },
    ...(deployment.targetOrgType === 'production' || deployment.source.kind !== 'org' ? { reviewUrl: reviewUrlFor(deployment.id) } : {}),
  }
}

/** Applies `redactGitText` (Remote URL credentials, Git output) to every string in a JSON-safe value. */
function redactGitStrings<T>(value: T): T {
  if (typeof value === 'string') return redactGitText(value) as T
  if (Array.isArray(value)) return value.map(redactGitStrings) as T
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactGitStrings(item)])) as T
  }
  return value
}

function describeChecks(checks: ValidationCheck[]) {
  return checks.map((check) => ({ check: check.label, passed: check.passed, detail: check.detail }))
}

/** A service failure as a tool result: its message plus whatever the model needs to explain it. */
function failureResult(failure: ServiceFailure) {
  return {
    error: failure.message,
    reason: failure.reason,
    ...('checks' in failure ? { checks: describeChecks(failure.checks) } : {}),
    ...('ids' in failure ? { changeIds: failure.ids } : {}),
    ...('deployment' in failure ? { deployment: details(failure.deployment) } : {}),
  }
}

// --- Scratch org results (org-lifecycle R13) --------------------------------

/** The Org_Operation kinds the assistant can read: everything but the sandbox kinds (R13.9). */
const SCRATCH_OPERATION_KINDS: readonly OrgOperation['kind'][] = ['scratch_create', 'scratch_delete', 'push', 'pull', 'test_run']

const ASSISTANT_SESSION_ID = 'deployment-assistant'

const OPERATION_NOT_FOUND = 'Org operation not found.'

/** An Org_Operation for the model. `params` stay out: they hold internal ids. */
function operationView(op: OrgOperation) {
  return {
    id: op.id,
    kind: op.kind,
    status: op.status,
    target: op.targetLabel,
    devHub: op.parentOrg,
    startedBy: op.actor,
    progress: op.progress ?? null,
    result: op.result ?? null,
    error: op.errorMessage,
    startedAt: op.startedAt,
    finishedAt: op.finishedAt,
    final: op.status !== 'pending' && op.status !== 'running',
  }
}

function scratchOrgView(row: ScratchOrgRow, now: number) {
  return {
    username: row.username,
    alias: row.alias,
    edition: row.edition,
    createdBy: row.createdBy,
    createdDate: row.createdDate,
    expirationDate: row.expirationDate,
    expiringSoon: !row.expired && isExpiringSoon(row.expirationDate, now),
    expired: row.expired,
    managed: row.managed,
    authorized: row.authorized,
    saved: row.environment,
  }
}

/** A failed Org_Lifecycle_Manager call as a tool result. */
function orgFailure(error: OrgLifecycleError) {
  return {
    error: error.message,
    code: error.code,
    ...(error.exhausted ? { exhausted: [...error.exhausted] } : {}),
    ...(error.operationId ? { operationId: error.operationId } : {}),
    ...(error.reconnect ? { reconnect: error.reconnect } : {}),
  }
}

/** A `scratchToolGate` refusal in plain language, with the same Error_Code the MCP_Server returns. */
function gateFailure(denial: ScratchDenial) {
  switch (denial.code) {
    case 'not_enabled':
      return {
        error: `Agent access is off, so scratch org tools are not available. The user can turn it on at ${denial.settingsAddress}.`,
        code: denial.errorCode,
      }
    case 'devhub_not_saved':
      return {
        error: 'The Dev Hub must be saved as an environment before scratch org tools can be used. Ask the user to designate a Dev Hub on the Orgs screen and save it as an environment.',
        code: denial.errorCode,
      }
    case 'access_denied':
      return {
        error: `The ${denial.scope} ${denial.label} has agent access ${denial.level}; this needs ${denial.needs} or higher. The user can change it in the agent access settings.`,
        code: denial.errorCode,
      }
    case 'not_managed_scratch_org':
      return {
        error: `${denial.org} was not created by OpenDeployer. Only scratch orgs OpenDeployer created can be deleted, pushed to, or tested from here.`,
        code: denial.errorCode,
      }
  }
}

// --- Data migration results (bulk-data-migration R14) -----------------------

/** Address of the Data_Migration_Screen. */
const DATA_MIGRATION_PATH = '/data'

/** A `migrationToolGate` refusal in plain language, with the same Error_Code the MCP_Server returns. */
function migrationGateFailure(denial: MigrationDenial) {
  switch (denial.code) {
    case 'production_migration_ui_only':
      return {
        error: `${denial.label} is a production org. Production data migrations must be started by the user on the Data screen at ${DATA_MIGRATION_PATH}; pick a non-production target or ask the user.`,
        code: denial.errorCode,
      }
    case 'access_denied':
      return {
        error: `The ${denial.side} environment ${denial.label} has agent access ${denial.level}; this needs ${denial.needs} or higher. The user can change it in the agent access settings.`,
        code: denial.errorCode,
      }
  }
}

/** A failed Data_Migrator call as a tool result; the message is value-stripped (R14.6). */
function migrationFailure(error: DataMigrationError) {
  return {
    error: stripValues(error.message, [error.object, error.field]),
    code: error.code,
    ...(error.object ? { object: error.object } : {}),
    ...(error.field ? { field: error.field } : {}),
  }
}

function isFinalRun(run: Pick<MigrationRun, 'status'>): boolean {
  return FINAL_RUN_STATUSES.includes(run.status)
}

/** Choices for one compared object, as the model gives them. */
type ComparisonChoice = {
  object: string
  comparedFields?: string[]
  matchKey?: MatchKey
  filter?: { condition?: string; maxRows?: number }
}

function toComparisonObject(choice: ComparisonChoice): ComparisonObjectInput {
  const out: ComparisonObjectInput = { object: choice.object }
  if (choice.comparedFields) out.comparedFields = [...choice.comparedFields]
  if (choice.matchKey) out.matchKey = choice.matchKey
  if (choice.filter) out.sourceFilter = { condition: choice.filter.condition ?? null, limit: choice.filter.maxRows ?? null }
  return out
}

// --- Actions ---------------------------------------------------------------

type EnvironmentLookup =
  | { ok: true; environment: EnvironmentWithStatus }
  | { ok: false; error: string; validLabels: string[] }

/**
 * The tool actions without the model. Each returns a redacted, JSON-safe value
 * and never throws: unexpected errors come back as `{ error }`.
 */
export function createAssistantActions(deps: Omit<DeploymentAssistantDeps, 'model'> = {}) {
  const service = deps.service ?? getDeploymentService()
  const registry = deps.registry ?? getOrgRegistry()
  const finder: AssistantFinder = deps.finder ?? { listChanges: (envId, options) => defaultListChanges(envId, options) }
  const storage = deps.storage ?? getStorage
  const mode = deps.mode ?? (() => getConfig().orgSource)

  async function load(id: string): Promise<Deployment | null> {
    const deployment = await storage().deployments.get(id)
    return deployment && deployment.mode === mode() ? deployment : null
  }

  /**
   * The hash a validation is compared against now. A project or promotion source hashes the
   * selected files on disk, so it is not the hash stored at selection time (R6.4).
   */
  async function currentHash(deployment: Deployment): Promise<string> {
    if (deployment.source.kind === 'org' || !service.currentSelectionHash) return deployment.selectionHash
    const result = await service.currentSelectionHash(deployment.id)
    return result.ok ? result.hash : deployment.selectionHash
  }

  /** Finds a saved Environment by label, ignoring case and surrounding spaces (Req 13.2). */
  async function resolveEnvironment(label: string): Promise<EnvironmentLookup> {
    const environments = await registry.listEnvironments()
    const wanted = label.trim().toLowerCase()
    const environment = environments.find((env) => env.label.toLowerCase() === wanted)
    if (environment) return { ok: true, environment }
    const validLabels = environments.map((env) => env.label)
    return {
      ok: false,
      validLabels,
      error:
        validLabels.length === 0
          ? `No environment is labeled "${label}". No environments are saved yet; save one in environment settings first.`
          : `No environment is labeled "${label}". Valid labels: ${validLabels.join(', ')}.`,
    }
  }

  const projects = () => deps.projects ?? getProjectRegistry()
  const localChanges = () => deps.localChanges ?? { getLocalChanges }
  const git = () => deps.git ?? { listBranches, readStatus, listRemotes }
  const stories = () => deps.stories ?? getStoryService()
  const pipelines = () => deps.pipelines ?? getPipelineService()
  const statuses = () => deps.statuses ?? createStageStatusService()
  const runs = () => deps.runs ?? createRunRecorder()
  const orgs = () => deps.orgs ?? getOrgLifecycleService()
  const agent: Actor = { kind: 'agent', sessionId: deps.sessionId ?? ASSISTANT_SESSION_ID }

  /**
   * The MCP_Server's scratch org gate, with facts read the same way (org-lifecycle R13.3 to R13.7):
   * Agent_Access, the Designated_Dev_Hub's Environment, and the named projects and scratch org with
   * their current Agent_Access_Levels. Returns a refusal result, or null when the call may go ahead.
   */
  async function scratchGate(category: 'read' | 'scratch-org-write', refs: TargetRef[]) {
    const settings = await storage().agentSettings.get()
    const loaded = await loadTargetFacts({ targets: () => refs }, undefined, { storage, mode })
    if (!loaded.ok) {
      const { scope, label, validLabels } = loaded.failure
      return { error: `No ${scope} named "${label}" is available.`, code: 'not_found', ...(validLabels ? { validLabels } : {}) }
    }
    const scratch = loaded.facts.scratch
    const decision = scratchToolGate({
      settings: { enabled: settings.enabled },
      category,
      devHub: scratch?.devHub ?? null,
      projects: loaded.facts.projects,
      scratchOrg: scratch?.scratchOrg,
    })
    return decision.allow ? null : gateFailure(decision.denial)
  }

  const dataMigration = () => deps.dataMigration ?? getDataMigrationService()

  /** Refusal while Agent_Access is off, as the MCP_Server gives it (mcp-server R6.2). */
  async function agentAccessOff() {
    const settings = await storage().agentSettings.get()
    if (settings.enabled) return null
    return {
      error: `Agent access is off, so data migration tools are not available. The user can turn it on at ${AGENT_ACCESS_SETTINGS_PATH}.`,
      code: 'agent_access_off',
    }
  }

  /**
   * The MCP_Server's data migration gate, with facts read the same way (bulk-data-migration
   * R14.2 to R14.4): the source and target Environments of the named plan, run, or comparison,
   * or the two named Environments, with their current Agent_Access_Levels. Returns a refusal
   * result, or null when the call may go ahead.
   */
  async function migrationGate(tool: MigrationToolName, refs: TargetRef[]) {
    const off = await agentAccessOff()
    if (off) return off
    const loaded = await loadTargetFacts({ targets: () => refs }, undefined, { storage, mode })
    if (!loaded.ok) {
      const { scope, label, validLabels } = loaded.failure
      return { error: `No ${scope.replace(/_/g, ' ')} "${label}" is available.`, code: 'not_found', ...(validLabels ? { validLabels } : {}) }
    }
    const envs = loaded.facts.environments
    // An Environment at `off` looks absent, as on the MCP_Server (mcp-server R6.7).
    const hidden = envs.find((env) => env.level === 'off')
    if (hidden) return { error: `No environment "${hidden.label}" is available.`, code: 'not_found' }
    const write = tool === MIGRATION_WRITE_TOOL
    // The source is added first and only read; a run changes the target. A removed
    // Environment is skipped, so the other one stands for both, as `authorize` does.
    const target = write ? envs.find((env) => env.role !== 'read') : (envs[1] ?? envs[0])
    if (!target) {
      return write
        ? { error: 'The target environment of this plan is not available, so no run can start.', code: 'permission_denied' }
        : null
    }
    const source = (write ? envs.find((env) => env.role === 'read') : envs[0]) ?? target
    const decision = migrationToolGate({ tool, source, target })
    return decision.allow ? null : migrationGateFailure(decision.denial)
  }

  async function envLabel(envId: string): Promise<string | null> {
    return (await storage().environments.get(envId))?.label ?? null
  }

  /** A run with its steps for the model: counts, statuses, and value-stripped messages (R14.6). */
  async function runResult(view: Pick<RunView, 'run' | 'steps'>) {
    const run = agentRunView(view.run, view.steps)
    const [source, target] = await Promise.all([envLabel(run.sourceEnvId), envLabel(run.targetEnvId)])
    return { run, source, target, final: isFinalRun(run) }
  }

  async function startedRun(started: DataResult<MigrationRun>) {
    if (!started.ok) return migrationFailure(started.error)
    const view = await dataMigration().getRun(started.value.id)
    if (!view) return { error: `No migration run with id ${started.value.id} exists.`, code: 'not_found' }
    return { started: true, ...(await runResult(view)) }
  }

  /** The saved, not removed Environment of this mode with this label, ignoring case, or id. */
  async function migrationEnvironment(label: string) {
    const envs = (await storage().environments.list()).filter((env) => env.mode === mode() && env.removedAt === null)
    const wanted = label.trim().toLowerCase()
    return envs.find((env) => env.label.toLowerCase() === wanted) ?? envs.find((env) => env.id === label.trim()) ?? null
  }

  /** Finds a registered project by label (ignoring case and spaces) or by id. */
  async function resolveProject(ref: string): Promise<{ ok: true; project: LocalProjectView } | { ok: false; error: string; validLabels: string[] }> {
    const all = await projects().list()
    const wanted = ref.trim().toLowerCase()
    const project = all.find((p) => p.label.toLowerCase() === wanted) ?? all.find((p) => p.id === ref.trim())
    if (project) return { ok: true, project }
    const validLabels = all.map((p) => p.label)
    return {
      ok: false,
      validLabels,
      error:
        validLabels.length === 0
          ? `No project is labeled "${ref}". No projects are registered yet.`
          : `No project is labeled "${ref}". Valid labels: ${validLabels.join(', ')}.`,
    }
  }

  /** A project that is available and has Version_Control on, as the pipeline views require. */
  async function resolvePipelineProject(ref: string) {
    const found = await resolveProject(ref)
    if (!found.ok) return found
    if (!found.project.availability.available) {
      return { ok: false as const, error: `The folder of the project ${found.project.label} is missing or is no longer a Salesforce DX project.`, validLabels: [] }
    }
    if (!found.project.versionControl) {
      return { ok: false as const, error: `Version control is off for the project ${found.project.label}, so it has no Git data, stories, or pipeline.`, validLabels: [] }
    }
    return found
  }

  async function safely<T>(run: () => Promise<T>): Promise<T | { error: string }> {
    try {
      return redactGitStrings(redact(await run()))
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : String(error)
      return redactGitStrings(redact({ error: message }))
    }
  }

  return {
    listEnvironments: () =>
      safely(async () => ({
        environments: (await registry.listEnvironments()).map((env) => ({
          label: env.label,
          orgType: env.orgType,
          available: env.availability.available,
          ...(env.availability.available
            ? {}
            : { unavailableReason: env.availability.reason, loginCommand: env.availability.loginCommand }),
        })),
      })),

    listDeployments: () =>
      safely(async () => ({
        deployments: (await storage().deployments.list({ mode: mode() })).map(summarize),
      })),

    getDeploymentStatus: ({ deploymentId }: { deploymentId: string }) =>
      safely(async () => {
        const deployment = await load(deploymentId)
        if (!deployment) return { error: NOT_FOUND_MESSAGE }
        return { deployment: details(deployment, await currentHash(deployment)) }
      }),

    createDeployment: (input: { name: string; source?: string; sourceProject?: string; target: string }) =>
      safely(async () => {
        if (input.sourceProject !== undefined && input.source !== undefined) {
          return { error: 'Give either a source environment or a source project, not both.' }
        }
        if (input.sourceProject === undefined && input.source === undefined) {
          return { error: 'Give a source environment or a source project.' }
        }
        let sourceInput: { sourceEnvId: string } | { source: { kind: 'project'; projectId: string } }
        if (input.sourceProject !== undefined) {
          const project = await resolveProject(input.sourceProject)
          if (!project.ok) return { error: project.error, validLabels: project.validLabels }
          sourceInput = { source: { kind: 'project', projectId: project.project.id } }
        } else {
          const source = await resolveEnvironment(input.source as string)
          if (!source.ok) return { error: source.error, validLabels: source.validLabels }
          sourceInput = { sourceEnvId: source.environment.id }
        }
        const target = await resolveEnvironment(input.target)
        if (!target.ok) return { error: target.error, validLabels: target.validLabels }
        const created = await service.create({
          name: input.name,
          targetEnvId: target.environment.id,
          ...sourceInput,
        } as Parameters<AssistantService['create']>[0])
        if (!created.ok) return failureResult(created)
        return { deployment: summarize(created.deployment) }
      }),

    listChanges: (input: { environment: string; search?: string; type?: string; modifiedBy?: string; refresh?: boolean }) =>
      safely(async () => {
        const env = await resolveEnvironment(input.environment)
        if (!env.ok) return { error: env.error, validLabels: env.validLabels }
        const listing = await finder.listChanges(env.environment.id, { refresh: input.refresh })
        const needle = input.search?.trim().toLowerCase()
        const type = input.type?.trim().toLowerCase()
        const author = input.modifiedBy?.trim().toLowerCase()
        const matches = listing.changes.filter(
          (change) =>
            (!needle || change.name.toLowerCase().includes(needle) || change.id.toLowerCase().includes(needle)) &&
            (!type || change.type.toLowerCase() === type) &&
            (!author || change.modifiedBy.toLowerCase().includes(author)),
        )
        return {
          environment: env.environment.label,
          total: matches.length,
          truncated: matches.length > CHANGE_LIMIT,
          listedAt: listing.fetchedAt,
          windowDays: listing.windowDays,
          changes: matches.slice(0, CHANGE_LIMIT),
        }
      }),

    selectChanges: ({ deploymentId, changeIds }: { deploymentId: string; changeIds: string[] }) =>
      safely(async () => {
        const result = await service.saveSelection(deploymentId, changeIds)
        if (!result.ok) return failureResult(result)
        return { deployment: summarize(result.deployment), selectedChanges: result.deployment.changes.map((c) => c.id) }
      }),

    validateDeployment: ({ deploymentId }: { deploymentId: string }) =>
      safely(async () => {
        const result = await service.validate(deploymentId)
        if (!result.ok) return { validationStarted: false, ...failureResult(result) }
        return {
          validationStarted: true,
          checks: describeChecks(result.checks),
          deployment: summarize(result.deployment),
        }
      }),

    /**
     * Queues a draft, then starts it — except for production targets, which get
     * a Check_Only_Validation and a link to the review screen instead (Req 13.3).
     */
    validateAndDeploy: ({ deploymentId }: { deploymentId: string }) =>
      safely(async () => {
        let deployment = await load(deploymentId)
        if (!deployment) return { started: false, deployed: false, error: NOT_FOUND_MESSAGE }

        if (deployment.status === 'draft') {
          const queued = await service.queue(deployment.id)
          if (!queued.ok) return { started: false, deployed: false, ...failureResult(queued) }
          deployment = queued.deployment
        }

        // A deployment from a Local_Project is never started here, whatever the target: only the
        // Check_Only_Validation runs and the user starts it on the review screen (Req 17.4).
        if (deployment.targetOrgType === 'production' || deployment.source.kind !== 'org') {
          const reviewUrl = reviewUrlFor(deployment.id)
          const validation = deployment.validation
          const current = validation.selectionHash === (await currentHash(deployment))
          // A running or still-current successful validation is reused instead of starting another job.
          if (current && (validation.status === 'running' || validation.status === 'succeeded')) {
            return {
              started: false,
              deployed: false,
              needsConfirmation: true,
              reviewUrl,
              validationStatus: validation.status,
              deployment: summarize(deployment),
            }
          }
          const validated = await service.validate(deployment.id)
          if (!validated.ok) {
            return { started: false, deployed: false, needsConfirmation: false, ...failureResult(validated) }
          }
          return {
            started: false,
            deployed: false,
            needsConfirmation: true,
            reviewUrl,
            validationStatus: validated.deployment.validation.status,
            checks: describeChecks(validated.checks),
            deployment: summarize(validated.deployment),
          }
        }

        const started = await service.start(deployment.id)
        if (!started.ok) return { started: false, deployed: false, ...failureResult(started) }
        return { started: true, deployment: summarize(started.deployment), plan: started.plan }
      }),

    listProjects: () =>
      safely(async () => ({
        projects: (await projects().list()).map((project) => ({
          label: project.label,
          root: project.root,
          defaultPackageDir: project.defaultPackageDir,
          versionControl: project.versionControl,
          available: project.availability.available,
          ...(project.availability.available ? {} : { unavailableReason: project.availability.reason }),
        })),
      })),

    showLocalChanges: ({ project: ref }: { project: string }) =>
      safely(async () => {
        const found = await resolveProject(ref)
        if (!found.ok) return { error: found.error, validLabels: found.validLabels }
        const result = await localChanges().getLocalChanges(found.project.id)
        if (result.status !== 'ok') return { project: found.project.label, ...result }
        return {
          project: found.project.label,
          baseline: result.baseline,
          computedAt: result.computedAt,
          total: result.changes.length,
          truncated: result.changes.length > CHANGE_LIMIT,
          changes: result.changes.slice(0, CHANGE_LIMIT),
        }
      }),

    showGit: ({ project: ref }: { project: string }) =>
      safely(async () => {
        const found = await resolvePipelineProject(ref)
        if (!found.ok) return { error: found.error, validLabels: found.validLabels }
        const root = found.project.root
        const [branches, status, remotes] = await Promise.all([
          git().listBranches(root),
          git().readStatus(root),
          git().listRemotes(root),
        ])
        if (!branches.ok) return { error: branches.error.message }
        if (!status.ok) return { error: status.error.message }
        const files = (list: { path: string; index: string; worktree: string }[]) =>
          list.slice(0, CHANGE_LIMIT).map((file) => ({ path: file.path, index: file.index, worktree: file.worktree }))
        return {
          project: found.project.label,
          branches: branches.value,
          remotes: remotes.ok
            ? remotes.value.map((remote) => ({ name: remote.name, fetchUrl: remote.fetchUrl, pushUrl: remote.pushUrl }))
            : [],
          status: {
            currentBranch: status.value.currentBranch,
            upstream: status.value.upstream,
            ahead: status.value.ahead,
            behind: status.value.behind,
            hasCommits: status.value.hasCommits,
            staged: files(status.value.staged),
            changed: files(status.value.changed),
            untracked: files(status.value.untracked),
          },
        }
      }),

    listUserStories: ({ project: ref }: { project: string }) =>
      safely(async () => {
        const found = await resolvePipelineProject(ref)
        if (!found.ok) return { error: found.error, validLabels: found.validLabels }
        return { project: found.project.label, stories: await stories().list(found.project.id) }
      }),

    listPipelineStages: ({ project: ref }: { project: string }) =>
      safely(async () => {
        const found = await resolvePipelineProject(ref)
        if (!found.ok) return { error: found.error, validLabels: found.validLabels }
        const stages = await pipelines().describe(found.project.id)
        if (!stages || stages.length === 0) return { project: found.project.label, error: 'This project has no pipeline yet.' }
        const [list, stored] = await Promise.all([stories().list(found.project.id), statuses().forProject(found.project.id)])
        return {
          project: found.project.label,
          stages: stages.map((stage) => ({
            id: stage.id,
            position: stage.position,
            environment: stage.environmentLabel,
            branch: stage.envBranch,
            runnable: stage.runnability.runnable,
            ...(stage.runnability.runnable ? {} : { notRunnableReason: stage.runnability.message }),
            stories: list.map((story) => {
              const status = statusFor(stored, story.id, stage.id)
              return { id: story.id, title: story.title, status: status.value, startStage: story.startStageId === stage.id }
            }),
          })),
        }
      }),

    showPromotionStatus: ({ project: ref }: { project: string }) =>
      safely(async () => {
        const found = await resolvePipelineProject(ref)
        if (!found.ok) return { error: found.error, validLabels: found.validLabels }
        return { project: found.project.label, promotions: await runs().listPromotions(found.project.id) }
      }),

    /** The only mutating pipeline action: the same rules as the screen (Req 17.3). */
    createUserStory: ({ project: ref, title, startStageId }: { project: string; title: string; startStageId?: string }) =>
      safely(async () => {
        const found = await resolvePipelineProject(ref)
        if (!found.ok) return { error: found.error, validLabels: found.validLabels }
        const created = await stories().create({ projectId: found.project.id, title, startStageId })
        if (!created.ok) return { created: false, reason: created.reason, error: 'message' in created ? created.message : 'The project is busy with another operation. Try again shortly.' }
        return { created: true, story: created.story, featureBranch: featureBranchName(created.story.id) }
      }),

    // --- Scratch orgs (org-lifecycle R13): the Orgs_Screen's operations behind the MCP gate ---

    showDevHub: ({ refreshQuota }: { refreshQuota?: boolean } = {}) =>
      safely(async () => {
        const denied = await scratchGate('read', [{ scope: 'dev_hub' }])
        if (denied) return denied
        const view = await orgs().getDevHub()
        if (!view.designation) return { error: 'No Dev Hub is designated.', code: 'devhub_missing' }
        const environmentId = view.designation.environmentId
        const label = environmentId ? (await storage().environments.get(environmentId))?.label ?? null : null
        const available = view.availability?.available === true
        let section = view.quota
        if (available && refreshQuota) {
          const fresh = await orgs().readQuota({ refresh: true })
          section = fresh.ok ? { ok: true, value: fresh.value } : { ok: false, error: fresh.error }
        }
        return {
          devHub: { username: view.designation.username, alias: view.designation.alias, label },
          available,
          unavailableReason: view.availability && !view.availability.available ? view.availability.message : null,
          quota:
            section && section.ok
              ? {
                  active: section.value.active,
                  daily: section.value.daily,
                  canCreate: section.value.gate.allowed,
                  exhausted: section.value.gate.allowed ? [] : [...section.value.gate.exhausted],
                  readAt: section.value.readAt,
                }
              : null,
          quotaError: section && !section.ok ? section.error.message : null,
        }
      }),

    listScratchOrgs: () =>
      safely(async () => {
        const denied = await scratchGate('read', [{ scope: 'dev_hub' }])
        if (denied) return denied
        const view = await orgs().getDevHub()
        if (!view.designation) return { error: 'No Dev Hub is designated.', code: 'devhub_missing' }
        if (view.availability && !view.availability.available) {
          return orgFailure({ code: 'devhub_unavailable', message: view.availability.message, ...(view.reconnect ? { reconnect: view.reconnect } : {}) })
        }
        if (!view.scratchOrgs) return { error: 'The Dev Hub is not available.', code: 'devhub_unavailable' }
        if (!view.scratchOrgs.ok) return orgFailure(view.scratchOrgs.error)
        const now = Date.now()
        const scratchOrgs = view.scratchOrgs.value.map((row) => scratchOrgView(row, now))
        return {
          devHub: view.designation.alias ?? view.designation.username,
          total: scratchOrgs.length,
          managed: scratchOrgs.filter((org) => org.managed).length,
          scratchOrgs,
        }
      }),

    createScratchOrg: (input: {
      alias: string
      durationDays?: number
      definition?: { project: string; path: string }
      pushProject?: string
    }) =>
      safely(async () => {
        const definitionProject = input.definition ? await resolveProject(input.definition.project) : null
        if (definitionProject && !definitionProject.ok) return { error: definitionProject.error, validLabels: definitionProject.validLabels }
        const pushProject = input.pushProject !== undefined ? await resolveProject(input.pushProject) : null
        if (pushProject && !pushProject.ok) return { error: pushProject.error, validLabels: pushProject.validLabels }
        const refs: TargetRef[] = [{ scope: 'dev_hub' }]
        for (const found of new Set([definitionProject, pushProject].map((p) => (p?.ok ? p.project.label : null)))) {
          if (found !== null) refs.push({ scope: 'project', label: found })
        }
        const denied = await scratchGate('scratch-org-write', refs)
        if (denied) return denied
        const result = await orgs().createScratchOrg(
          {
            alias: input.alias,
            definition:
              definitionProject?.ok && input.definition
                ? { kind: 'project', projectId: definitionProject.project.id, path: input.definition.path }
                : { kind: 'default' },
            durationDays: input.durationDays ?? null,
            // Only the Local_User saves a scratch org as an Environment.
            saveAsEnvironment: null,
            pushProjectId: pushProject?.ok ? pushProject.project.id : null,
          },
          agent,
        )
        if (!result.ok) return orgFailure(result.error)
        return { started: true, operation: operationView(result.value) }
      }),

    deleteScratchOrg: ({ org }: { org: string }) =>
      safely(async () => {
        const denied = await scratchGate('scratch-org-write', [{ scope: 'scratch_org', org }])
        if (denied) return denied
        const result = await orgs().deleteScratchOrgs([org], agent)
        if (!result.ok) return orgFailure(result.error)
        const outcome = result.value[0]
        if (!outcome) return { error: `${org} is not an authorized org.`, code: 'unknown_org' }
        if (!outcome.ok) return orgFailure(outcome.error)
        return {
          deleted: true,
          org,
          username: outcome.username,
          method: outcome.method,
          operationId: outcome.operationId,
          savedEnvironmentRemoved: outcome.environmentId !== null,
        }
      }),

    pushToScratchOrg: (input: { project: string; org: string; ignoreConflicts?: boolean }) =>
      safely(async () => {
        const found = await resolveProject(input.project)
        if (!found.ok) return { error: found.error, validLabels: found.validLabels }
        const denied = await scratchGate('scratch-org-write', [
          { scope: 'scratch_org', org: input.org },
          { scope: 'project', label: found.project.label },
        ])
        if (denied) return denied
        const result = await orgs().push(
          { projectId: found.project.id, org: input.org, ignoreConflicts: input.ignoreConflicts === true },
          agent,
        )
        if (!result.ok) return orgFailure(result.error)
        return { started: true, operation: operationView(result.value) }
      }),

    runApexTests: (input: { org: string; classNames?: string[] }) =>
      safely(async () => {
        const denied = await scratchGate('scratch-org-write', [{ scope: 'scratch_org', org: input.org }])
        if (denied) return denied
        const result = await orgs().startTests(
          input.classNames && input.classNames.length > 0
            ? { org: input.org, classNames: input.classNames }
            : { org: input.org, level: 'RunLocalTests' },
          agent,
        )
        if (!result.ok) return orgFailure(result.error)
        return { started: true, operation: operationView(result.value) }
      }),

    getOrgOperation: ({ operationId }: { operationId: string }) =>
      safely(async () => {
        const denied = await scratchGate('read', [{ scope: 'dev_hub' }])
        if (denied) return denied
        const op = await storage().orgOperations.get(operationId)
        if (!op || op.mode !== mode() || !SCRATCH_OPERATION_KINDS.includes(op.kind)) {
          return { error: OPERATION_NOT_FOUND, code: 'unknown_operation' }
        }
        return { operation: operationView(op) }
      }),

    // --- Data migration (bulk-data-migration R14): the Data_Migration_Screen's operations behind
    // the MCP gate, with the `agent` actor. Results carry ids, labels, names, counts, statuses,
    // and value-stripped messages, never record field values (R14.6).

    listMigrationPlans: () =>
      safely(async () => {
        const off = await agentAccessOff()
        if (off) return off
        const [plans, levelRows] = await Promise.all([dataMigration().listPlans(), storage().accessLevels.list('environment')])
        const levels = new Map(levelRows.map((row) => [row.scopeId, row.level] as const))
        // A plan is listed only when both its Environments are `read-only` or higher (R14.2).
        const readable = (envId: string) => rank(levels.get(envId) ?? 'off') >= rank('read-only')
        const visible = plans
          .filter((plan) => readable(plan.sourceEnvId) && readable(plan.targetEnvId))
          .map((plan) => ({
            id: plan.id,
            name: plan.name,
            source: plan.sourceLabel,
            target: plan.targetLabel,
            objectCount: plan.objectCount,
            latestRun: plan.latestRun
              ? { id: plan.latestRun.id, status: plan.latestRun.status, finishedAt: plan.latestRun.finishedAt }
              : null,
          }))
        return { total: visible.length, plans: visible }
      }),

    getMigrationPlan: ({ planId }: { planId: string }) =>
      safely(async () => {
        const denied = await migrationGate('get_migration_plan', [{ scope: 'migration_plan', id: planId }])
        if (denied) return denied
        const plan = await dataMigration().getPlan(planId)
        if (!plan) return { error: `No migration plan with id ${planId} exists.`, code: 'not_found' }
        const [source, target] = await Promise.all([envLabel(plan.sourceEnvId), envLabel(plan.targetEnvId)])
        return { plan: agentPlanView(plan), source, target }
      }),

    startMigrationDryRun: ({ planId }: { planId: string }) =>
      safely(async () => {
        const denied = await migrationGate('start_migration_dry_run', [{ scope: 'migration_plan', id: planId }])
        if (denied) return denied
        return startedRun(await dataMigration().startDryRun(planId, 'agent'))
      }),

    startMigrationRun: ({ planId }: { planId: string }) =>
      safely(async () => {
        const denied = await migrationGate('start_migration_run', [{ scope: 'migration_plan', id: planId, targetRole: 'change' }])
        if (denied) return denied
        return startedRun(await dataMigration().startRun(planId, {}, 'agent'))
      }),

    getMigrationRun: ({ runId }: { runId: string }) =>
      safely(async () => {
        const denied = await migrationGate('get_migration_run', [{ scope: 'migration_run', id: runId }])
        if (denied) return denied
        const view = await dataMigration().getRun(runId)
        if (!view) return { error: `No migration run with id ${runId} exists.`, code: 'not_found' }
        const children = view.children.map((c) => ({ id: c.id, kind: c.kind, status: c.status, startedAt: c.startedAt, finishedAt: c.finishedAt }))
        return { ...(await runResult(view)), children }
      }),

    startDataComparison: (input: { planId?: string; source?: string; target?: string; object?: ComparisonChoice }) =>
      safely(async () => {
        let started: DataResult<{ id: string }>
        if (input.planId !== undefined) {
          if (input.source !== undefined || input.target !== undefined || input.object !== undefined) {
            return { error: 'Give either a plan id, or a source, a target, and an object, not both.' }
          }
          const denied = await migrationGate('start_data_comparison', [{ scope: 'migration_plan', id: input.planId }])
          if (denied) return denied
          started = await dataMigration().startComparison({ planId: input.planId }, 'agent')
        } else {
          if (input.source === undefined || input.target === undefined || input.object === undefined) {
            return { error: 'Give a plan id, or a source, a target, and an object.' }
          }
          const off = await agentAccessOff()
          if (off) return off
          const [source, target] = await Promise.all([migrationEnvironment(input.source), migrationEnvironment(input.target)])
          const unknown = !source ? input.source : !target ? input.target : null
          if (unknown !== null || !source || !target) return { error: `No environment "${unknown}" is available.`, code: 'not_found' }
          const denied = await migrationGate('start_data_comparison', [
            { scope: 'environment', label: source.label, role: 'read' },
            { scope: 'environment', label: target.label, role: 'read' },
          ])
          if (denied) return denied
          started = await dataMigration().startComparison(
            { sourceEnvId: source.id, targetEnvId: target.id, object: toComparisonObject(input.object) },
            'agent',
          )
        }
        if (!started.ok) return migrationFailure(started.error)
        const view = await dataMigration().getComparison(started.value.id)
        if (!view) return { error: `No data comparison with id ${started.value.id} exists.`, code: 'not_found' }
        const comparison = agentComparisonView(view)
        return { started: true, comparison, final: comparison.status !== 'pending' && comparison.status !== 'running' }
      }),

    getDataComparison: ({ comparisonId }: { comparisonId: string }) =>
      safely(async () => {
        const denied = await migrationGate('get_data_comparison', [{ scope: 'data_comparison', id: comparisonId }])
        if (denied) return denied
        const view = await dataMigration().getComparison(comparisonId)
        if (!view) return { error: `No data comparison with id ${comparisonId} exists.`, code: 'not_found' }
        // `agentComparisonView` keeps the category counts and drops the differing records (R14.6).
        const comparison = agentComparisonView(view)
        return { comparison, final: comparison.status !== 'pending' && comparison.status !== 'running' }
      }),
  }
}

export type AssistantActions = ReturnType<typeof createAssistantActions>

// --- Tools and agent -------------------------------------------------------

const deploymentIdInput = z.object({ deploymentId: z.string().min(1) })
const projectInput = z.object({ project: z.string().min(1).describe('Label of the project') })
const migrationPlanInput = z.object({ planId: z.string().min(1).max(200).describe('Migration_Plan id, from listMigrationPlans') })

function createTools(actions: AssistantActions) {
  return {
    listEnvironments: tool({
      description:
        'List the saved environments in pipeline order with their label, org type (production, sandbox, or scratch), and whether they are available.',
      inputSchema: z.object({}),
      execute: () => actions.listEnvironments(),
    }),

    listDeployments: tool({
      description:
        'List all deployments with their id, name, source and target environment labels, status, validation status, and number of selected changes.',
      inputSchema: z.object({}),
      execute: () => actions.listDeployments(),
    }),

    getDeploymentStatus: tool({
      description:
        'Get one deployment with its status, current step, failure message, component errors, test failures, and its latest validation result.',
      inputSchema: deploymentIdInput,
      execute: (input) => actions.getDeploymentStatus(input),
    }),

    createDeployment: tool({
      description:
        'Create a new draft deployment from one saved environment to another, named by their labels. Source and target must differ.',
      inputSchema: z.object({
        name: z.string().describe('Short name for the deployment'),
        source: z.string().optional().describe('Label of the source environment'),
        sourceProject: z.string().optional().describe('Label of a local project to deploy from, instead of a source environment'),
        target: z.string().describe('Label of the target environment'),
      }),
      execute: (input) => actions.createDeployment(input),
    }),

    listChanges: tool({
      description:
        'List changes in an environment, named by its label. Filter by a name search, change type (for example ApexClass, LightningComponentBundle, Flow, CustomField), or who modified it. Use the returned ids to select changes.',
      inputSchema: z.object({
        environment: z.string().describe('Label of the environment'),
        search: z.string().optional().describe('Case-insensitive text to match in the change name'),
        type: z.string().optional().describe('Change type, for example ApexClass'),
        modifiedBy: z.string().optional().describe('Case-insensitive text to match the modifier name'),
        refresh: z.boolean().optional().describe('Query the org again instead of using the last minute of results'),
      }),
      execute: (input) => actions.listChanges(input),
    }),

    selectChanges: tool({
      description: 'Set the changes included in a draft deployment. Replaces any previous selection.',
      inputSchema: z.object({
        deploymentId: z.string().min(1),
        changeIds: z.array(z.string()).min(1),
      }),
      execute: (input) => actions.selectChanges(input),
    }),

    validateDeployment: tool({
      description:
        'Run the pre-deployment checks and start a check-only validation in the target org. Nothing is deployed. The validation runs in the background; read its result with getDeploymentStatus.',
      inputSchema: deploymentIdInput,
      execute: (input) => actions.validateDeployment(input),
    }),

    validateAndDeploy: tool({
      description:
        'Queue a draft deployment and start deploying it. For a production target it only starts a check-only validation and returns needsConfirmation with a reviewUrl where the user must confirm the deployment.',
      inputSchema: deploymentIdInput,
      execute: (input) => actions.validateAndDeploy(input),
    }),

    listProjects: tool({
      description: 'List the registered local projects with their label, folder, whether version control is on, and whether the folder is available.',
      inputSchema: z.object({}),
      execute: () => actions.listProjects(),
    }),

    showLocalChanges: tool({
      description: 'Show the local changes of a project, named by its label: components added, modified, or deleted since the baseline. The returned ids can be selected for a deployment from the project.',
      inputSchema: projectInput,
      execute: (input) => actions.showLocalChanges(input),
    }),

    showGit: tool({
      description: 'Show the Git branches, remotes, and working tree status (staged, changed, and untracked files) of a project that has version control on.',
      inputSchema: projectInput,
      execute: (input) => actions.showGit(input),
    }),

    listUserStories: tool({
      description: 'List the user stories of a project with their ids, titles, start stages, and committed components.',
      inputSchema: projectInput,
      execute: (input) => actions.listUserStories(input),
    }),

    listPipelineStages: tool({
      description: 'List the pipeline stages of a project in order, with each stage\'s environment, branch, and each story\'s status there (not_present, in_promotion, or deployed).',
      inputSchema: projectInput,
      execute: (input) => actions.listPipelineStages(input),
    }),

    showPromotionStatus: tool({
      description: 'List the promotions of a project with their state and the status of their latest pipeline run. This only reports; promotions are started by the user on the pipeline screen.',
      inputSchema: projectInput,
      execute: (input) => actions.showPromotionStatus(input),
    }),

    createUserStory: tool({
      description: 'Create a user story and its feature branch in a project that has a pipeline. This creates nothing else.',
      inputSchema: z.object({
        project: z.string().describe('Label of the project'),
        title: z.string().describe('Story title, 1 to 80 characters'),
        startStageId: z.string().optional().describe('Stage id to start in; defaults to the first non-production stage'),
      }),
      execute: (input) => actions.createUserStory(input),
    }),

    showDevHub: tool({
      description:
        'Show the designated Dev Hub, whether it is connected, and its scratch org quota: used, remaining, and max active and daily scratch orgs, and whether a creation is allowed now. Changes nothing.',
      inputSchema: z.object({
        refreshQuota: z.boolean().optional().describe('Read the quota from the Dev Hub now instead of the 60 second cache'),
      }),
      execute: (input) => actions.showDevHub(input),
    }),

    listScratchOrgs: tool({
      description:
        'List the scratch orgs of the Dev Hub with alias, username, expiration date, expiringSoon, and managed (true for the scratch orgs OpenDeployer created). Only managed scratch orgs can be deleted, pushed to, or tested. Changes nothing.',
      inputSchema: z.object({}),
      execute: () => actions.listScratchOrgs(),
    }),

    createScratchOrg: tool({
      description:
        'Start creating a scratch org in the Dev Hub from the default definition or a definition JSON file inside a project. Returns an org operation at once; read its progress with getOrgOperation. With pushProject, that project is pushed to the new org when it is ready. Uses one active and one daily scratch org of the quota.',
      inputSchema: z.object({
        alias: z.string().min(1).max(80).describe('Alias for the new org: a letter or digit, then letters, digits, _, ., or -'),
        durationDays: z.number().int().min(1).max(30).optional().describe('Days until the org expires, 1 to 30; default 7'),
        definition: z
          .object({
            project: z.string().min(1).describe('Label of the project that holds the definition file'),
            path: z.string().min(1).max(1024).describe("Path of the definition JSON file inside the project's folder"),
          })
          .optional()
          .describe("A definition file inside a project; omitted means OpenDeployer's default definition"),
        pushProject: z.string().min(1).optional().describe('Label of a project to push to the new org when it is ready'),
      }),
      execute: (input) => actions.createScratchOrg(input),
    }),

    deleteScratchOrg: tool({
      description:
        'Delete one scratch org that OpenDeployer created, named by its alias or username from listScratchOrgs. Its saved environment, if any, is removed too.',
      inputSchema: z.object({ org: z.string().min(1).max(255).describe('Alias or username of a managed scratch org') }),
      execute: (input) => actions.deleteScratchOrg(input),
    }),

    pushToScratchOrg: tool({
      description:
        "Start deploying a project's source to a scratch org that OpenDeployer created (a scratch push, not a Git push). Returns an org operation at once; read it with getOrgOperation. If it fails on source conflicts, call again with ignoreConflicts true only when the user agrees to overwrite them.",
      inputSchema: z.object({
        project: z.string().min(1).describe('Label of the project'),
        org: z.string().min(1).max(255).describe('Alias or username of a managed scratch org'),
        ignoreConflicts: z.boolean().optional().describe('Overwrite source conflicts in the scratch org; default false'),
      }),
      execute: (input) => actions.pushToScratchOrg(input),
    }),

    runApexTests: tool({
      description:
        'Start an Apex test run in a scratch org that OpenDeployer created: all local tests, or the named test classes. Returns an org operation at once; read the counts, failures, and coverage with getOrgOperation.',
      inputSchema: z.object({
        org: z.string().min(1).max(255).describe('Alias or username of a managed scratch org'),
        classNames: z.array(z.string().min(1).max(255)).min(1).max(100).optional().describe('Apex test class names; omitted runs all local tests'),
      }),
      execute: (input) => actions.runApexTests(input),
    }),

    getOrgOperation: tool({
      description:
        'Get one scratch org operation (creation, deletion, push, pull, or test run) by id: its status, progress, result, and error. final is true once it succeeded, failed, or was canceled.',
      inputSchema: z.object({ operationId: z.string().min(1).max(200) }),
      execute: (input) => actions.getOrgOperation(input),
    }),

    listMigrationPlans: tool({
      description:
        'List the saved data Migration_Plans with id, name, source and target environment labels, object count, and the status of the latest run. Plans are created and edited by the user on the Data screen. Changes nothing.',
      inputSchema: z.object({}),
      execute: () => actions.listMigrationPlans(),
    }),

    getMigrationPlan: tool({
      description:
        'Get one Migration_Plan: for each object the fields, insert or upsert, whether a filter applies, the row limit, and the lookup and masking rule kinds. Filter conditions and masking values are not returned. Changes nothing.',
      inputSchema: migrationPlanInput,
      execute: (input) => actions.getMigrationPlan(input),
    }),

    startMigrationDryRun: tool({
      description:
        'Start a dry run of a Migration_Plan: reads the source org and reports per object how many rows would load or fail and the problems found, without writing to the target org. Returns at once; read the result with getMigrationRun.',
      inputSchema: migrationPlanInput,
      execute: (input) => actions.startMigrationDryRun(input),
    }),

    startMigrationRun: tool({
      description:
        'Start a data Migration_Run of a Migration_Plan: copies the records from the source org into the target org. Returns at once; read the counts with getMigrationRun. A production target is refused; the user starts those on the Data screen.',
      inputSchema: migrationPlanInput,
      execute: (input) => actions.startMigrationRun(input),
    }),

    getMigrationRun: tool({
      description:
        'Get one Migration_Run or dry run by id: status, totals, and for each step the object, status, and exported, succeeded, failed, and skipped counts with error messages. Record values are not returned. final is true once it finished.',
      inputSchema: z.object({ runId: z.string().min(1).max(200).describe('Run id, from startMigrationRun or startMigrationDryRun') }),
      execute: (input) => actions.getMigrationRun(input),
    }),

    startDataComparison: tool({
      description:
        'Start a Data_Comparison: counts records only in the source, only in the target, identical, different, and with a duplicate key. Give planId to compare every object of a plan, or source, target, and object to compare one object. Changes nothing in either org. Returns at once; read it with getDataComparison.',
      inputSchema: z.object({
        planId: z.string().min(1).max(200).optional().describe('Migration_Plan id, from listMigrationPlans'),
        source: z.string().min(1).max(200).optional().describe('Without planId: label of the source environment'),
        target: z.string().min(1).max(200).optional().describe('Without planId: label of the target environment'),
        object: z
          .object({
            object: z.string().min(1).max(255).describe('Object API name, such as Account'),
            comparedFields: z.array(z.string().min(1).max(255)).min(1).max(500).optional().describe('Field API names to compare; default: every compatible field'),
            matchKey: z
              .union([
                z.object({ kind: z.literal('id_map') }),
                z.object({ kind: z.literal('external_id'), field: z.string().min(1).max(255) }),
                z.object({ kind: z.literal('composite'), fields: z.array(z.string().min(1).max(255)).min(1).max(3) }),
              ])
              .optional()
              .describe('How records are paired; required when the object has no default'),
            filter: z
              .object({
                condition: z.string().min(1).max(4000).optional().describe('SOQL WHERE condition without the WHERE keyword'),
                maxRows: z.number().int().min(1).max(50_000_000).optional(),
              })
              .optional()
              .describe('Filter used in both orgs'),
          })
          .optional()
          .describe('Without planId: the one object to compare'),
      }),
      execute: (input) => actions.startDataComparison(input),
    }),

    getDataComparison: tool({
      description:
        "Get one Data_Comparison by id: its status and each object's counts of records only in the source, only in the target, identical, different, and with a duplicate key. The differing records are shown to the user on the Data screen only.",
      inputSchema: z.object({ comparisonId: z.string().min(1).max(200).describe('Data_Comparison id, from startDataComparison') }),
      execute: (input) => actions.getDataComparison(input),
    }),
  }
}

function isAiSettings(value: LanguageModel | AiSettings): value is AiSettings {
  return (
    typeof value === 'object' &&
    value !== null &&
    !('specificationVersion' in value) &&
    'provider' in value &&
    'model' in value
  )
}

function resolveModel(model: LanguageModel | AiSettings | undefined): LanguageModel {
  if (model === undefined) {
    const settings = getConfig().ai
    if (!settings) throw new AssistantNotConfiguredError()
    return createModel(settings)
  }
  return isAiSettings(model) ? createModel(model) : model
}

/**
 * Builds the agent. Throws `AssistantNotConfiguredError` when no model is
 * given and `config.ai` is null.
 */
export function createDeploymentAssistant(deps: DeploymentAssistantDeps = {}) {
  const { model, ...rest } = deps
  return new ToolLoopAgent({
    model: resolveModel(model),
    instructions: INSTRUCTIONS,
    tools: createTools(createAssistantActions(rest)),
  })
}

export type DeploymentAssistantUIMessage = InferAgentUIMessage<
  ReturnType<typeof createDeploymentAssistant>
>

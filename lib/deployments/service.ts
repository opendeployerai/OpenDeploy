/**
 * Deployment service: create, select, queue, validate, start, and cancel
 * (Requirements 6.5, 9.1, 9.2, 9.7, 10.1–10.3, 10.8, 10.11, 14.1).
 *
 * Routes and the Deployment_Assistant call this module instead of storage or
 * the Org_Gateway directly, so both apply the same rules. Expected failures
 * come back as typed results (`{ ok: false, reason, message, ... }`); only
 * programming errors and storage faults throw.
 *
 * Job results are not written here: the Job_Monitor polls the job ids this
 * service records and finishes deployments and validations.
 */

import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'

import { notifyDeploymentChanged } from '../approvals/hooks'
import { getConfig } from '../config'
import {
  listChanges as defaultListChanges,
  resolveSelection as defaultResolveSelection,
  type FinderListing,
  type ResolveSelectionResult,
} from '../changes/finder'
import {
  DEPLOY_STEPS,
  formatChangeCount,
  VALIDATION_CANCELED_MESSAGE,
  type DeploymentStatus,
  type StepView,
} from '../deployment-types'
import { availability, getOrgRegistry, type Availability } from '../environments/registry'
import { getOrgGateway, OrgGatewayError, type AuthorizedOrg, type CliError, type OrgGateway, type RetrieveResult } from '../salesforce'
import {
  copySelectionIntoStaging,
  hashSelectionFiles,
  NOT_IN_PROJECT_MESSAGE,
  readProjectChangeFiles,
} from '../projects/project-source'
import type { CompareSourceProvider } from '../salesforce/compare'
import { createProjectRegistry, type ProjectRegistry } from '../projects/registry'
import { readSfdxProject, type PackageDirectory } from '../projects/sfdx-project'
import type { LocalProject } from '../projects/types'
import { promotionWorktreeDir } from '../pipeline/worktree-paths'
import { parseChangeId } from '../salesforce/args'
import { createStagingProject, removeStagingProject, stagingRoot } from '../salesforce/staging'
import {
  getStorage,
  StorageConstraintError,
  type ComponentError,
  type Deployment,
  type Environment,
  type OrgSourceMode,
  type SelectedChange,
  type Storage,
  type TestLevel,
} from '../storage'
import {
  checkRunGate,
  checkValidationGate,
  fileSelectionHash,
  selectionHash,
  selectTestLevel,
  type GateAvailability,
  type RunGateReason,
} from './run-gate'

const NAME_MAX_LENGTH = 80

/** Sub-folders of the deployment's Staging_Project (`staging/<deploymentId>/...`). */
const VALIDATION_FOLDER = 'validation'
const SOURCE_FOLDER = 'source'

// --- Results ---------------------------------------------------------------

export type Side = 'source' | 'target'

export type RunningDeploymentRef = { id: string; name: string }

export type LoginCommands = { source: string | null; target: string | null }

/** Every expected failure the service can return. Each carries a message for display. */
export type ServiceFailure =
  | { ok: false; reason: 'not_found'; message: string }
  | { ok: false; reason: 'wrong_status'; status: DeploymentStatus; message: string }
  | { ok: false; reason: 'invalid_name'; message: string }
  | { ok: false; reason: 'same_environment'; message: string }
  /** Only saved, active Environments of the current mode can be used (Req 6.5). */
  | { ok: false; reason: 'environment_not_saved'; side: Side; message: string }
  /** A deployment that references a removed Environment cannot proceed (Req 6.11). */
  | { ok: false; reason: 'environment_removed'; side: Side; message: string }
  | { ok: false; reason: 'no_changes'; message: string }
  | { ok: false; reason: 'unknown_changes'; ids: string[]; message: string }
  | { ok: false; reason: 'deleted_changes'; ids: string[]; message: string }
  /** The source org could not be listed; the saved selection is unchanged (Req 7.11). */
  | { ok: false; reason: 'listing_failed'; error: CliError | null; message: string }
  | { ok: false; reason: 'cli_error'; error: CliError; message: string }
  /** An Environment is removed or its org is unavailable (Req 6.8, 6.9, 6.11). */
  | {
      ok: false
      reason: 'environment_unavailable'
      reasons: RunGateReason[]
      loginCommands: LoginCommands
      message: string
    }
  /** One of the four validation checks did not pass (Req 9.1). */
  | { ok: false; reason: 'checks_failed'; checks: ValidationCheck[]; message: string }
  /** The run gate refused the start; the deployment stays queued (Req 11.1, 11.4, 11.5). */
  | {
      ok: false
      reason: 'gate_failed'
      reasons: RunGateReason[]
      runningDeployment: RunningDeploymentRef | null
      loginCommands: LoginCommands
      message: string
    }
  /** Another deployment to the same target is running (Req 10.11). */
  | { ok: false; reason: 'target_busy'; runningDeployment: RunningDeploymentRef; message: string }
  /** The retrieve failed: the deployment is failed or the validation is failed (Req 10.3). */
  | { ok: false; reason: 'retrieve_failed'; deployment: Deployment; message: string }
  /** The CLI refused to start the job: the deployment or validation is marked failed. */
  | { ok: false; reason: 'job_start_failed'; error: CliError; deployment: Deployment; message: string }
  /** The deployment is running but has no job id yet, so there is nothing to cancel. */
  | { ok: false; reason: 'no_job'; message: string }
  /** The source Local_Project was removed, its folder is missing, or it is no longer a DX project (R1.7, R6.5). */
  | { ok: false; reason: 'project_unavailable'; cause: 'removed' | 'missing_root' | 'not_a_project'; message: string }
  /** Selected Changes have no files left in the Local_Project; the deployment is not validated or started (R6.5). */
  | { ok: false; reason: 'missing_changes'; ids: string[]; message: string }
  /** A Deployment_Source kind the service cannot create. Every current kind is supported; kept for the API error map. */
  | { ok: false; reason: 'source_not_supported'; message: string }

export type FailureReason = ServiceFailure['reason']

type Fail<R extends FailureReason> = Extract<ServiceFailure, { reason: R }>

export type ValidationCheck = {
  id: 'selection' | 'source' | 'state' | 'target'
  label: string
  passed: boolean
  detail: string
}

/**
 * Where a new deployment's files come from (R6.1). `promotion` is created by the
 * Promotion_Runner; its files are read from the Promotion_Worktree, whose path
 * the service derives from the Data_Directory (the `worktree` field is informational).
 */
export type DeploymentSourceInput =
  | { kind: 'org'; sourceEnvId: string }
  | { kind: 'project'; projectId: string }
  /** Files come from a worktree at the promotion branch tip, not the live checkout. */
  | { kind: 'promotion'; projectId: string; promotionId: string; worktree: string }

/** `sourceEnvId` alone is the org-to-org shape existing callers use; `source` accepts every kind. */
export type CreateDeploymentInput =
  | { name: string; targetEnvId: string; sourceEnvId: string; source?: undefined }
  | { name: string; targetEnvId: string; source: DeploymentSourceInput; sourceEnvId?: undefined }

export type CreateResult =
  | { ok: true; deployment: Deployment }
  | Fail<'invalid_name' | 'same_environment' | 'environment_not_saved' | 'project_unavailable' | 'source_not_supported'>

export type SaveSelectionResult =
  | { ok: true; deployment: Deployment }
  | Fail<
      | 'not_found'
      | 'wrong_status'
      | 'environment_removed'
      | 'unknown_changes'
      | 'deleted_changes'
      | 'listing_failed'
      | 'project_unavailable'
    >

export type CompareSourceResult =
  | { ok: true; deployment: Deployment; provider: CompareSourceProvider | null }
  | Fail<'not_found' | 'project_unavailable'>

export type CurrentHashResult = { ok: true; hash: string } | Fail<'not_found' | 'project_unavailable'>

export type QueueResult =
  | { ok: true; deployment: Deployment }
  | Fail<'not_found' | 'wrong_status' | 'environment_removed' | 'no_changes' | 'project_unavailable'>

export type ValidateResult =
  | { ok: true; deployment: Deployment; checks: ValidationCheck[] }
  | Fail<
      | 'not_found'
      | 'wrong_status'
      | 'cli_error'
      | 'environment_unavailable'
      | 'checks_failed'
      | 'retrieve_failed'
      | 'job_start_failed'
      | 'project_unavailable'
      | 'missing_changes'
    >

export type StartResult =
  | { ok: true; deployment: Deployment; plan: 'deploy' | 'quick' }
  | Fail<
      | 'not_found'
      | 'wrong_status'
      | 'cli_error'
      | 'gate_failed'
      | 'target_busy'
      | 'retrieve_failed'
      | 'job_start_failed'
      | 'project_unavailable'
      | 'missing_changes'
    >

export type CancelResult =
  | { ok: true; deployment: Deployment }
  | Fail<'not_found' | 'wrong_status' | 'no_job' | 'cli_error'>

/** `wrong_status` here means no validation is running; `status` is the deployment's. */
export type CancelValidationResult = CancelResult

// --- Dependencies ----------------------------------------------------------

export type DeploymentFinder = {
  listChanges(envId: string, options: { refresh?: boolean; now?: () => Date }): Promise<FinderListing>
  resolveSelection(envId: string, ids: readonly string[], options: { now?: () => Date }): Promise<ResolveSelectionResult>
}

export type DeploymentServiceDeps = {
  storage?: () => Storage
  gateway?: () => Promise<OrgGateway>
  /** Only `listOrgs` is needed: availability is computed from the stored Environment. */
  registry?: () => { listOrgs(options?: { refresh?: boolean }): Promise<{ orgs: AuthorizedOrg[] }> }
  finder?: DeploymentFinder
  /** Which mode's Environments and deployments to use. Defaults to `config.orgSource`. */
  mode?: () => OrgSourceMode
  now?: () => Date
  /** Data_Directory holding the `staging` folder. Defaults to `config.dataDir`. */
  dataDir?: () => string
  /** Looks up Local_Projects for a project source. Defaults to a Project_Registry on the same storage and mode. */
  projects?: () => Pick<ProjectRegistry, 'get' | 'availability'>
}

export type DeploymentService = ReturnType<typeof createDeploymentService>

/**
 * An available Local_Project with its parsed Package_Directories. `root` is the
 * folder the files are read from: the Project_Root for a project source, the
 * Promotion_Worktree for a promotion source.
 */
type ProjectSource = { ok: true; project: LocalProject; packageDirs: PackageDirectory[]; root: string }

// --- Helpers ---------------------------------------------------------------

function toCliError(error: unknown): CliError {
  if (error instanceof OrgGatewayError) return error.error
  const message = error instanceof Error && error.message ? error.message : String(error)
  const name = error instanceof Error ? error.name : 'Error'
  return { kind: 'command_failed', name, message }
}

/** The four steps with the first one marked failed, for a run that stopped before its job started. */
function failedSteps(): StepView[] {
  return DEPLOY_STEPS.map((label, index) => ({ label, state: index === 0 ? 'failed' : 'pending' }))
}

/** A retrieve that threw, reported problems, or returned no files is a failure. */
function retrieveFailure(result: RetrieveResult): string | null {
  if (result.problems.length > 0) {
    return result.problems.map((problem) => `${problem.changeId}: ${problem.problem}`).join('\n')
  }
  if (result.files.length === 0) return 'The retrieve returned no files.'
  return null
}

/** Registry availability in the run gate's shape (`loginCommand` optional instead of nullable). */
function gateAvailability(value: Availability): GateAvailability {
  if (value.available) return value
  return value.loginCommand === null
    ? { available: false, reason: value.reason }
    : { available: false, reason: value.reason, loginCommand: value.loginCommand }
}

function loginCommandOf(value: Availability): string | null {
  return value.available ? null : value.loginCommand
}

function statusMessage(action: string, status: DeploymentStatus): string {
  return `This deployment is ${status}, so it cannot be ${action}.`
}

/** Plain-language text for each run gate reason. */
export function describeGateReason(
  reason: RunGateReason,
  context: {
    sourceLabel: string
    targetLabel: string
    runningName?: string | null
    loginCommands?: LoginCommands
  },
): string {
  const login = (side: Side) => {
    const command = context.loginCommands?.[side]
    return command ? ` Run \`${command}\` to authorize it again.` : ''
  }
  switch (reason) {
    case 'not_queued':
      return 'Only queued deployments can be started.'
    case 'source_removed':
      return `The source environment (${context.sourceLabel}) was removed.`
    case 'source_unavailable':
      return `The source environment (${context.sourceLabel}) is not available.${login('source')}`
    case 'target_removed':
      return `The target environment (${context.targetLabel}) was removed.`
    case 'target_unavailable':
      return `The target environment (${context.targetLabel}) is not available.${login('target')}`
    case 'target_busy':
      return context.runningName
        ? `Another deployment (${context.runningName}) is running on ${context.targetLabel}.`
        : `Another deployment is running on ${context.targetLabel}.`
    case 'validation_required':
      return `Deployments to ${context.targetLabel} need a successful validation first.`
    case 'validation_stale':
      return 'The selected changes changed after the last validation. Validate again.'
    case 'confirmation_mismatch':
      return `Type ${context.targetLabel} exactly to confirm the deployment.`
  }
}

// --- Service ---------------------------------------------------------------

export function createDeploymentService(deps: DeploymentServiceDeps = {}) {
  const storage = deps.storage ?? getStorage
  const gateway = deps.gateway ?? getOrgGateway
  const registry = deps.registry ?? getOrgRegistry
  const finder: DeploymentFinder = deps.finder ?? {
    listChanges: defaultListChanges,
    resolveSelection: defaultResolveSelection,
  }
  const mode = deps.mode ?? (() => getConfig().orgSource)
  const now = deps.now ?? (() => new Date())
  const dataDir = deps.dataDir ?? (() => getConfig().dataDir)

  const root = () => stagingRoot(dataDir())

  /** A deployment of the current mode, or null. */
  async function load(id: string): Promise<Deployment | null> {
    const deployment = await storage().deployments.get(id)
    if (!deployment || deployment.mode !== mode()) return null
    return deployment
  }

  function notFound(): Fail<'not_found'> {
    return { ok: false, reason: 'not_found', message: 'Deployment not found.' }
  }

  /** The stored Environment, even when removed; a missing row is treated as removed. */
  async function environmentOf(id: string): Promise<Environment | null> {
    return storage().environments.get(id)
  }

  /**
   * Availability of both Environments at validation or deployment start. The
   * Org_List is read from the CLI, not the Stored_Copy, and the read replaces
   * the copy (org-metadata-cache R5.2, R5.3).
   */
  async function availabilities(
    deployment: Deployment,
  ): Promise<{ ok: true; source: Availability; target: Availability; sourceEnv: Environment | null; targetEnv: Environment | null } | Fail<'cli_error'>> {
    // A project source reads files from disk, so its display-only source Environment is not checked.
    const fromProject = deployment.source.kind !== 'org'
    const [sourceEnv, targetEnv] = await Promise.all([
      fromProject ? Promise.resolve(null) : environmentOf(deployment.sourceEnvId),
      environmentOf(deployment.targetEnvId),
    ])
    const removed: Availability = { available: false, reason: 'removed', loginCommand: null }
    // A removed Environment does not need the org list.
    let orgs: AuthorizedOrg[] = []
    if (sourceEnv?.removedAt === null || targetEnv?.removedAt === null) {
      try {
        orgs = (await registry().listOrgs({ refresh: true })).orgs
      } catch (error) {
        const cliError = toCliError(error)
        return { ok: false, reason: 'cli_error', error: cliError, message: cliError.message }
      }
    }
    return {
      ok: true,
      source: fromProject ? { available: true } : sourceEnv ? availability(sourceEnv, orgs) : removed,
      target: targetEnv ? availability(targetEnv, orgs) : removed,
      sourceEnv,
      targetEnv,
    }
  }

  async function runningOnTarget(deployment: Deployment): Promise<Deployment | null> {
    const running = await storage().deployments.listRunning()
    return (
      running.find(
        (other) => other.id !== deployment.id && other.status === 'running' && other.targetEnvId === deployment.targetEnvId,
      ) ?? null
    )
  }

  /** Marks a running deployment failed before its job started, and deletes its staging folder (Req 10.3, 10.12). */
  async function failRun(id: string, message: string): Promise<Deployment> {
    await storage().deployments.finish(id, {
      status: 'failed',
      finishedAt: now().toISOString(),
      steps: failedSteps(),
      errors: [],
      testFailures: [],
      failureMessage: message,
    })
    await removeStagingProject(root(), id).catch(() => undefined)
    return (await storage().deployments.get(id))!
  }

  /** Marks a running validation failed, storing the message as a component error. */
  async function failValidation(id: string, errors: ComponentError[]): Promise<Deployment> {
    await storage().deployments.finishValidation(id, {
      status: 'failed',
      finishedAt: now().toISOString(),
      quickDeployEligible: false,
      errors,
      testFailures: [],
    })
    return (await storage().deployments.get(id))!
  }

  /** Creates `staging/<id>` and an empty `<folder>` inside it, then retrieves the selection into it. */
  async function retrieveInto(
    deployment: Deployment,
    folder: string,
  ): Promise<{ ok: true; dir: string } | { ok: false; message: string; problems: RetrieveResult['problems'] }> {
    try {
      const project = await createStagingProject(root(), deployment.id)
      const dir = path.join(project, folder)
      await rm(dir, { recursive: true, force: true })
      const result = await (await gateway()).retrieve(
        deployment.sourceUsername,
        deployment.changes.map((change) => change.id),
        dir,
      )
      const failure = retrieveFailure(result)
      if (failure !== null) return { ok: false, message: failure, problems: result.problems }
      return { ok: true, dir }
    } catch (error) {
      return { ok: false, message: toCliError(error).message, problems: [] }
    }
  }

  // --- Project source (R6) --------------------------------------------------

  let projectRegistry: Pick<ProjectRegistry, 'get' | 'availability'> | null = null
  const projects = deps.projects ?? (() => (projectRegistry ??= createProjectRegistry({ storage, mode, dataDir })))

  /** Resolves an available Local_Project and its Package_Directories; anything else blocks the action (R1.7, R6.5). */
  async function resolveProject(projectId: string, label: string): Promise<ProjectSource | Fail<'project_unavailable'>> {
    const project = projectId === '' ? null : await projects().get(projectId)
    if (!project) {
      return { ok: false, reason: 'project_unavailable', cause: 'removed', message: `The project ${label} was removed.` }
    }
    const state = await projects().availability(project)
    const parsed = state.available ? await readSfdxProject(project.root) : null
    if (!state.available || !parsed?.ok) {
      const cause = state.available ? 'not_a_project' : state.reason
      return {
        ok: false,
        reason: 'project_unavailable',
        cause,
        message:
          cause === 'missing_root'
            ? `The folder of the project ${project.label} cannot be found: ${project.root}.`
            : `The folder of the project ${project.label} is no longer a Salesforce DX project.`,
      }
    }
    return { ok: true, project, packageDirs: parsed.project.packageDirectories, root: project.root }
  }

  /**
   * The Promotion_Worktree path of a promotion source, derived from the
   * Data_Directory (storage keeps only the promotion id), or null when the ids
   * are not valid folder names.
   */
  function worktreeOf(projectId: string, promotionId: string): string | null {
    try {
      return promotionWorktreeDir(dataDir(), projectId, promotionId)
    } catch {
      return null
    }
  }

  /**
   * A promotion source: the project must be available and the promotion's
   * worktree must hold a DX project. Files are read from the worktree at the
   * Promotion_Branch tip, never from the live checkout (R14.4).
   */
  async function resolvePromotion(projectId: string, promotionId: string, label: string): Promise<ProjectSource | Fail<'project_unavailable'>> {
    const resolved = await resolveProject(projectId, label)
    if (!resolved.ok) return resolved
    const worktree = worktreeOf(projectId, promotionId)
    const parsed = worktree !== null && existsSync(worktree) ? await readSfdxProject(worktree) : null
    if (worktree === null || !parsed?.ok) {
      return {
        ok: false,
        reason: 'project_unavailable',
        cause: 'missing_root',
        message: `The worktree of promotion ${promotionId || '(unknown)'} cannot be found or is no longer a Salesforce DX project.`,
      }
    }
    return { ok: true, project: resolved.project, packageDirs: parsed.project.packageDirectories, root: worktree }
  }

  /** The files behind a project or promotion deployment, or null for an org source. */
  async function projectSourceOf(deployment: Deployment): Promise<ProjectSource | Fail<'project_unavailable'> | null> {
    const { source } = deployment
    if (source.kind === 'project') return resolveProject(source.projectId, source.projectLabel)
    if (source.kind === 'promotion') return resolvePromotion(source.projectId, source.promotionId, source.projectLabel)
    return null
  }

  function missingMessage(ids: string[], label: string): string {
    return `${formatChangeCount(ids.length)} no longer exist in the files of ${label}: ${ids.join(', ')}.`
  }

  /** Selection hash over the selected files as they are on disk now (decision 7), plus the ids with no files. */
  async function projectHash(source: ProjectSource, changeIds: string[]): Promise<{ hash: string; missing: string[] }> {
    const { files, missing } = await hashSelectionFiles(source.root, source.packageDirs, changeIds)
    return { hash: fileSelectionHash(files), missing }
  }

  /**
   * The project-source counterpart of `retrieveInto`: copies the selected
   * files into `staging/<id>/<folder>` so the live working tree is never
   * deployed (decision 7, R6.2).
   */
  async function copyInto(
    deployment: Deployment,
    folder: string,
    source: ProjectSource,
  ): Promise<{ ok: true; dir: string } | { ok: false; message: string; problems: RetrieveResult['problems'] }> {
    try {
      const project = await createStagingProject(root(), deployment.id)
      const dir = path.join(project, folder)
      await rm(dir, { recursive: true, force: true })
      const ids = deployment.changes.map((change) => change.id)
      const { missing } = await copySelectionIntoStaging(source.root, source.packageDirs, ids, dir)
      if (missing.length > 0) {
        return {
          ok: false,
          message: missingMessage(missing, source.project.label),
          problems: missing.map((changeId) => ({ changeId, problem: NOT_IN_PROJECT_MESSAGE })),
        }
      }
      return { ok: true, dir }
    } catch (error) {
      return { ok: false, message: toCliError(error).message, problems: [] }
    }
  }

  /** Builds the run's Staging_Project from the project files or the source org. */
  function stageSelection(deployment: Deployment, folder: string, source: ProjectSource | null) {
    return source ? copyInto(deployment, folder, source) : retrieveInto(deployment, folder)
  }

  /**
   * The Environment stored as `sourceEnvId` of a project-source deployment, for
   * display only (the row requires one): the project's last retrieve
   * Environment when saved and not the target, else another Environment of the
   * mode, preferring active ones. Null when the mode has no other Environment.
   */
  async function displayEnvironmentFor(project: LocalProject, targetEnvId: string): Promise<Environment | null> {
    const [snapshot, all] = await Promise.all([storage().retrieveSnapshots.get(project.id), storage().environments.list()])
    const candidates = all.filter((env) => env.mode === mode() && env.id !== targetEnvId)
    const retrieved = candidates.find((env) => env.id === snapshot?.sourceEnvId)
    return retrieved ?? candidates.find((env) => env.removedAt === null) ?? candidates[0] ?? null
  }

  /** Stores a resolved selection with its hash, which clears the stored validation (Req 9.8). */
  async function saveResolved(
    deployment: Deployment,
    changes: SelectedChange[],
    hash: string,
  ): Promise<SaveSelectionResult> {
    const saved = await storage().deployments.saveSelection(deployment.id, changes, hash)
    if (saved.ok) {
      await notifyDeploymentChanged(deployment.id)
      return saved
    }
    if (saved.reason === 'not_found') return notFound()
    const latest = await load(deployment.id)
    return { ok: false, reason: 'wrong_status', status: latest?.status ?? deployment.status, message: 'Only draft deployments can change their selection.' }
  }

  async function createRecord(
    record: Parameters<Storage['deployments']['create']>[0],
  ): Promise<CreateResult> {
    try {
      return { ok: true, deployment: await storage().deployments.create(record) }
    } catch (error) {
      if (error instanceof StorageConstraintError) {
        if (error.constraint === 'project_unknown') {
          return { ok: false, reason: 'project_unavailable', cause: 'removed', message: 'The project was removed.' }
        }
        return { ok: false, reason: 'invalid_name', message: error.message }
      }
      throw error
    }
  }

  return {
    /**
     * Creates a draft between two saved, active Environments of the current
     * mode (Req 6.5), with the usernames and labels snapshotted (Req 14.1).
     */
    async create(input: CreateDeploymentInput): Promise<CreateResult> {
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      if (name.length === 0 || name.length > NAME_MAX_LENGTH) {
        return { ok: false, reason: 'invalid_name', message: `Name must be 1–${NAME_MAX_LENGTH} characters.` }
      }
      const sourceInput: DeploymentSourceInput = input.source ?? { kind: 'org', sourceEnvId: input.sourceEnvId }
      const current = mode()

      if (sourceInput.kind === 'project' || sourceInput.kind === 'promotion') {
        // R6.1: the project label is snapshotted as the source username and label.
        const target = await environmentOf(input.targetEnvId)
        if (!target || target.mode !== current || target.removedAt !== null) {
          return { ok: false, reason: 'environment_not_saved', side: 'target', message: 'Choose a saved target environment.' }
        }
        let promotionId: string | null = null
        let resolved: ProjectSource | Fail<'project_unavailable'>
        if (sourceInput.kind === 'promotion') {
          // R14.4, R12.4: the files come from the promotion's worktree (its path is derived, `worktree` is not trusted).
          const promotion = await storage().promotions.get(sourceInput.projectId, sourceInput.promotionId)
          if (!promotion) {
            return {
              ok: false,
              reason: 'project_unavailable',
              cause: 'removed',
              message: `Promotion ${sourceInput.promotionId} does not exist in this project.`,
            }
          }
          promotionId = promotion.id
          resolved = await resolvePromotion(promotion.projectId, promotion.id, 'you chose')
        } else {
          resolved = await resolveProject(sourceInput.projectId, 'you chose')
        }
        if (!resolved.ok) return resolved
        const { project } = resolved
        const label = promotionId === null ? project.label : `${project.label} (${promotionId})`
        const display = await displayEnvironmentFor(project, target.id)
        if (!display) {
          return {
            ok: false,
            reason: 'environment_not_saved',
            side: 'source',
            message: 'Save at least one environment besides the target before deploying from a project.',
          }
        }
        return createRecord({
          mode: current,
          name,
          source:
            promotionId === null
              ? { kind: 'project', projectId: project.id, projectLabel: project.label }
              : {
                  kind: 'promotion',
                  projectId: project.id,
                  projectLabel: project.label,
                  promotionId,
                  worktree: resolved.root,
                },
          sourceEnvId: display.id,
          targetEnvId: target.id,
          sourceUsername: label,
          targetUsername: target.username,
          sourceLabel: label,
          targetLabel: target.label,
          targetOrgType: target.orgType,
          selectionHash: fileSelectionHash([]),
        })
      }

      if (sourceInput.sourceEnvId === input.targetEnvId) {
        return { ok: false, reason: 'same_environment', message: 'Source and target environments must be different.' }
      }
      const [source, target] = await Promise.all([
        environmentOf(sourceInput.sourceEnvId),
        environmentOf(input.targetEnvId),
      ])
      for (const [side, env] of [['source', source], ['target', target]] as const) {
        if (!env || env.mode !== current || env.removedAt !== null) {
          return {
            ok: false,
            reason: 'environment_not_saved',
            side,
            message: `Choose a saved ${side} environment.`,
          }
        }
      }
      return createRecord({
        mode: current,
        name,
        sourceEnvId: source!.id,
        targetEnvId: target!.id,
        sourceUsername: source!.username,
        targetUsername: target!.username,
        sourceLabel: source!.label,
        targetLabel: target!.label,
        targetOrgType: target!.orgType,
        selectionHash: selectionHash([]),
      })
    },

    /**
     * Resolves the ids against the source's current listing and saves them with
     * their selection hash, which clears the stored validation (Req 9.8). When
     * the listing fails, the saved selection stays as it was (Req 7.11).
     */
    async saveSelection(id: string, changeIds: readonly string[]): Promise<SaveSelectionResult> {
      const deployment = await load(id)
      if (!deployment) return notFound()
      if (deployment.status !== 'draft') {
        return { ok: false, reason: 'wrong_status', status: deployment.status, message: 'Only draft deployments can change their selection.' }
      }
      const project = await projectSourceOf(deployment)
      if (project && !project.ok) return project
      if (project) {
        // R6.5, R6.7: every selected Change must have files in some Package_Directory.
        const ids = [...new Set(changeIds)]
        const invalid = ids.filter((changeId) => parseChangeId(changeId) === null)
        const { hash, missing } = await projectHash(project, ids.filter((changeId) => !invalid.includes(changeId)))
        const unknown = [...invalid, ...missing]
        if (unknown.length > 0) {
          return {
            ok: false,
            reason: 'unknown_changes',
            ids: unknown,
            message: `${formatChangeCount(unknown.length)} not found in the files of ${project.project.label}: ${unknown.join(', ')}.`,
          }
        }
        const selectedAt = now().toISOString()
        const changes = ids.map((changeId) => {
          const parsed = parseChangeId(changeId)!
          return { id: changeId, type: parsed.type, name: parsed.fullName, modifiedBy: '', lastModified: selectedAt, kind: 'changed' as const }
        })
        return saveResolved(deployment, changes, hash)
      }
      const resolved = await finder.resolveSelection(deployment.sourceEnvId, changeIds, { now })
      if (!resolved.ok) {
        switch (resolved.reason) {
          case 'environment_not_found':
          case 'environment_removed':
            return { ok: false, reason: 'environment_removed', side: 'source', message: `The source environment (${deployment.sourceLabel}) was removed.` }
          case 'listing_failed':
            return { ok: false, reason: 'listing_failed', error: resolved.error, message: resolved.message }
          case 'unknown_changes':
            return {
              ok: false,
              reason: 'unknown_changes',
              ids: resolved.ids,
              message: `${formatChangeCount(resolved.ids.length)} no longer exist in ${deployment.sourceLabel}: ${resolved.ids.join(', ')}.`,
            }
          case 'deleted_changes':
            return {
              ok: false,
              reason: 'deleted_changes',
              ids: resolved.ids,
              message: `Deleted components cannot be deployed: ${resolved.ids.join(', ')}.`,
            }
        }
      }
      const hash = selectionHash(resolved.changes.map((change) => change.id))
      return saveResolved(deployment, resolved.changes, hash)
    },

    /** Moves a draft with at least one change to queued, unless an Environment was removed (Req 6.11). */
    async queue(id: string): Promise<QueueResult> {
      const deployment = await load(id)
      if (!deployment) return notFound()
      if (deployment.status !== 'draft') {
        return { ok: false, reason: 'wrong_status', status: deployment.status, message: 'Only draft deployments can be queued.' }
      }
      // A project source has no source Environment to check, but its project must still be registered.
      const fromProject = deployment.source.kind !== 'org'
      if (deployment.source.kind !== 'org') {
        const { projectId, projectLabel } = deployment.source
        if (projectId === '' || !(await projects().get(projectId))) {
          return { ok: false, reason: 'project_unavailable', cause: 'removed', message: `The project ${projectLabel} was removed.` }
        }
      }
      const sides = [
        ['source', deployment.sourceEnvId, deployment.sourceLabel],
        ['target', deployment.targetEnvId, deployment.targetLabel],
      ] as const
      for (const [side, envId, label] of sides.filter(([side]) => !(fromProject && side === 'source'))) {
        const env = await environmentOf(envId)
        if (!env || env.removedAt !== null) {
          return { ok: false, reason: 'environment_removed', side, message: `The ${side} environment (${label}) was removed.` }
        }
      }
      if (deployment.changes.length === 0) {
        return { ok: false, reason: 'no_changes', message: 'Select at least one change before queueing.' }
      }
      const result = await storage().deployments.queue(id)
      if (result.ok) {
        await notifyDeploymentChanged(id)
        return result
      }
      if (result.reason === 'not_found') return notFound()
      return { ok: false, reason: 'wrong_status', status: (await load(id))?.status ?? deployment.status, message: 'Only draft deployments can be queued.' }
    },

    /**
     * Runs the four checks with live data (Req 9.1), then retrieves the
     * selection into `staging/<id>/validation` and starts a Check_Only_Validation
     * with the selected test level (Req 9.2–9.4). The job id is recorded; the
     * Job_Monitor stores the result (Req 9.7).
     */
    async validate(id: string, options: { testLevel?: TestLevel } = {}): Promise<ValidateResult> {
      const deployment = await load(id)
      if (!deployment) return notFound()
      // R6.5: an unavailable project blocks the validation.
      const project = await projectSourceOf(deployment)
      if (project && !project.ok) return project

      const envs = await availabilities(deployment)
      if (!envs.ok) return envs
      // Status is reported by the "Deployment can run" check, which also allows drafts.
      const gate = checkValidationGate({
        status: 'queued',
        source: gateAvailability(envs.source),
        target: gateAvailability(envs.target),
      })
      if (!gate.ok) {
        const loginCommands = { source: loginCommandOf(envs.source), target: loginCommandOf(envs.target) }
        return {
          ok: false,
          reason: 'environment_unavailable',
          reasons: gate.reasons,
          loginCommands,
          message: gate.reasons
            .map((reason) => describeGateReason(reason, { ...deployment, loginCommands }))
            .join(' '),
        }
      }

      const selected = deployment.changes
      const checks: ValidationCheck[] = []
      checks.push({
        id: 'selection',
        label: 'Changes selected',
        passed: selected.length > 0,
        detail:
          selected.length > 0
            ? `${formatChangeCount(selected.length)} selected from ${deployment.sourceLabel}.`
            : 'Select at least one change.',
      })

      /** For a project source: the hash of the files validated now (decision 7) and the ids with no files (R6.5). */
      let projectFiles: { hash: string; missing: string[] } | null = null
      if (selected.length === 0) {
        checks.push({ id: 'source', label: `Changes exist in ${deployment.sourceLabel}`, passed: false, detail: 'Nothing to check yet.' })
      } else if (project) {
        projectFiles = await projectHash(project, selected.map((change) => change.id))
        const { missing } = projectFiles
        checks.push({
          id: 'source',
          label: `Changes exist in ${deployment.sourceLabel}`,
          passed: missing.length === 0,
          detail:
            missing.length === 0
              ? `All selected changes are in the files of ${deployment.sourceLabel}.`
              : missingMessage(missing, deployment.sourceLabel),
        })
      } else {
        try {
          const listing = await finder.listChanges(deployment.sourceEnvId, { refresh: true, now })
          const present = new Set(listing.changes.filter((change) => change.kind !== 'deleted').map((change) => change.id))
          const missing = selected.filter((change) => !present.has(change.id))
          checks.push({
            id: 'source',
            label: `Changes exist in ${deployment.sourceLabel}`,
            passed: missing.length === 0,
            detail:
              missing.length === 0
                ? `All selected changes are still in ${deployment.sourceLabel}.`
                : `${formatChangeCount(missing.length)} no longer exist in ${deployment.sourceLabel}: ${missing.map((change) => change.id).join(', ')}.`,
          })
        } catch (error) {
          checks.push({
            id: 'source',
            label: `Changes exist in ${deployment.sourceLabel}`,
            passed: false,
            detail: `Could not list the changes in ${deployment.sourceLabel}: ${toCliError(error).message}`,
          })
        }
      }

      const runnable = (deployment.status === 'draft' || deployment.status === 'queued') && deployment.validation.status !== 'running'
      checks.push({
        id: 'state',
        label: 'Deployment can run',
        passed: runnable,
        detail: runnable
          ? 'This deployment has not started yet.'
          : deployment.validation.status === 'running'
            ? 'A validation is already running for this deployment.'
            : `This deployment is already ${deployment.status}.`,
      })

      const busy = await runningOnTarget(deployment)
      checks.push({
        id: 'target',
        label: `${deployment.targetLabel} is available`,
        passed: busy === null,
        detail: busy
          ? `Another deployment (${busy.name}) is running on ${deployment.targetLabel}.`
          : `No deployment is running on ${deployment.targetLabel}.`,
      })

      const failing = checks.filter((check) => !check.passed)
      if (failing.length > 0) {
        const message = failing.map((check) => check.detail).join(' ')
        if (projectFiles && projectFiles.missing.length > 0) {
          return { ok: false, reason: 'missing_changes', ids: projectFiles.missing, message }
        }
        return { ok: false, reason: 'checks_failed', checks, message }
      }

      const testLevel = selectTestLevel(deployment.targetOrgType, options.testLevel)
      // A project validation records the file-content hash, so a later edit makes it stale (R6.4).
      const validatedHash = projectFiles?.hash ?? deployment.selectionHash
      const started = await storage().deployments.startValidation(id, { testLevel, selectionHash: validatedHash })
      if (!started.ok) {
        if (started.reason === 'not_found') return notFound()
        return { ok: false, reason: 'wrong_status', status: deployment.status, message: statusMessage('validated', deployment.status) }
      }
      // The earlier validation is replaced, so a request bound to it no longer matches (R7.12).
      await notifyDeploymentChanged(id)

      const retrieved = await stageSelection(deployment, VALIDATION_FOLDER, project)
      if (!retrieved.ok) {
        const errors: ComponentError[] =
          retrieved.problems.length > 0
            ? retrieved.problems.map((problem) => ({
                component: problem.changeId,
                type: problem.changeId.split(':', 1)[0] ?? '',
                fileName: '',
                line: null,
                column: null,
                problem: problem.problem,
              }))
            : [{ component: '', type: '', fileName: '', line: null, column: null, problem: retrieved.message }]
        return { ok: false, reason: 'retrieve_failed', deployment: await failValidation(id, errors), message: retrieved.message }
      }

      let jobId: string
      try {
        ;({ jobId } = await (await gateway()).startValidation({
          targetOrg: deployment.targetUsername,
          sourceDir: retrieved.dir,
          testLevel,
        }))
      } catch (error) {
        const cliError = toCliError(error)
        const failed = await failValidation(id, [
          { component: '', type: '', fileName: '', line: null, column: null, problem: cliError.message },
        ])
        return { ok: false, reason: 'job_start_failed', error: cliError, deployment: failed, message: cliError.message }
      }
      await storage().deployments.recordJob(id, 'validation', jobId)
      return { ok: true, deployment: (await storage().deployments.get(id))!, checks }
    },

    /**
     * Starts a queued deployment (Req 10.1–10.3, 10.11, 11.1–11.5): run gate,
     * `markRunning`, then a quick deploy of the validation or a retrieve into
     * `staging/<id>/source` followed by `startDeploy`, and records the job id.
     */
    async start(
      id: string,
      options: { typedLabel?: string | null; testLevel?: TestLevel } = {},
    ): Promise<StartResult> {
      const deployment = await load(id)
      if (!deployment) return notFound()

      // R6.4, R6.5: a project source must be available with every selected Change on disk,
      // and the gate compares the validation against the files as they are now.
      const project = await projectSourceOf(deployment)
      if (project && !project.ok) return project
      let currentHash = deployment.selectionHash
      if (project) {
        const files = await projectHash(project, deployment.changes.map((change) => change.id))
        if (files.missing.length > 0) {
          return { ok: false, reason: 'missing_changes', ids: files.missing, message: missingMessage(files.missing, project.project.label) }
        }
        currentHash = files.hash
      }

      const envs = await availabilities(deployment)
      if (!envs.ok) return envs
      const busy = await runningOnTarget(deployment)
      const gate = checkRunGate({
        status: deployment.status,
        source: gateAvailability(envs.source),
        target: gateAvailability(envs.target),
        targetBusy: busy !== null,
        targetOrgType: deployment.targetOrgType,
        targetLabel: deployment.targetLabel,
        validation: deployment.validation,
        currentSelectionHash: currentHash,
        typedLabel: options.typedLabel,
      })
      if (!gate.ok) {
        const loginCommands = { source: loginCommandOf(envs.source), target: loginCommandOf(envs.target) }
        return {
          ok: false,
          reason: 'gate_failed',
          reasons: gate.reasons,
          runningDeployment: busy ? { id: busy.id, name: busy.name } : null,
          loginCommands,
          message: gate.reasons
            .map((reason) => describeGateReason(reason, { ...deployment, runningName: busy?.name, loginCommands }))
            .join(' '),
        }
      }

      const marked = await storage().deployments.markRunning(id, now().toISOString())
      if (!marked.ok) {
        if (marked.reason === 'not_found') return notFound()
        if (marked.reason === 'target_busy') {
          const running = await storage().deployments.get(marked.runningId)
          const name = running?.name ?? 'another deployment'
          return {
            ok: false,
            reason: 'target_busy',
            runningDeployment: { id: marked.runningId, name },
            message: `Another deployment (${name}) is running on ${deployment.targetLabel}.`,
          }
        }
        const latest = await load(id)
        return { ok: false, reason: 'wrong_status', status: latest?.status ?? deployment.status, message: 'Only queued deployments can be started.' }
      }
      // R7.16: a start from the screens ends any pending agent request for this deployment.
      await notifyDeploymentChanged(id)

      let jobId: string
      if (gate.plan === 'quick') {
        try {
          ;({ jobId } = await (await gateway()).quickDeploy({
            targetOrg: deployment.targetUsername,
            validationJobId: deployment.validation.jobId ?? '',
          }))
        } catch (error) {
          const cliError = toCliError(error)
          return { ok: false, reason: 'job_start_failed', error: cliError, deployment: await failRun(id, cliError.message), message: cliError.message }
        }
      } else {
        const retrieved = await stageSelection(deployment, SOURCE_FOLDER, project)
        if (!retrieved.ok) {
          return { ok: false, reason: 'retrieve_failed', deployment: await failRun(id, retrieved.message), message: retrieved.message }
        }
        try {
          ;({ jobId } = await (await gateway()).startDeploy({
            targetOrg: deployment.targetUsername,
            sourceDir: retrieved.dir,
            testLevel: selectTestLevel(deployment.targetOrgType, options.testLevel),
          }))
        } catch (error) {
          const cliError = toCliError(error)
          return { ok: false, reason: 'job_start_failed', error: cliError, deployment: await failRun(id, cliError.message), message: cliError.message }
        }
      }

      await storage().deployments.recordJob(id, 'deploy', jobId)
      return { ok: true, deployment: (await storage().deployments.get(id))!, plan: gate.plan }
    },

    /**
     * Requests cancellation of a running Deploy_Job (Req 10.8). The status
     * stays running until a later report says the job was canceled (Req 10.9).
     */
    async cancel(id: string): Promise<CancelResult> {
      const deployment = await load(id)
      if (!deployment) return notFound()
      if (deployment.status !== 'running') {
        return { ok: false, reason: 'wrong_status', status: deployment.status, message: 'Only running deployments can be canceled.' }
      }
      if (!deployment.deployJobId) {
        return { ok: false, reason: 'no_job', message: 'The deployment job has not started yet. Try again in a moment.' }
      }
      try {
        await (await gateway()).cancel({ targetOrg: deployment.targetUsername, jobId: deployment.deployJobId })
      } catch (error) {
        const cliError = toCliError(error)
        return { ok: false, reason: 'cli_error', error: cliError, message: cliError.message }
      }
      await notifyDeploymentChanged(id)
      return { ok: true, deployment: (await storage().deployments.get(id))! }
    },

    /**
     * Cancels a running Check_Only_Validation. The deployment is `draft` or
     * `queued` while it validates, so `cancel` does not apply. The org job is
     * canceled the way `PromotionRunner.cancel` does it, then the validation is
     * stored `failed` with VALIDATION_CANCELED_MESSAGE, the record the
     * Job_Monitor writes when the org reports a cancel (a validation has no
     * `canceled` status). A later report finds the validation finished and
     * changes nothing.
     */
    async cancelValidation(id: string): Promise<CancelValidationResult> {
      const deployment = await load(id)
      if (!deployment) return notFound()
      if (deployment.validation.status !== 'running') {
        return { ok: false, reason: 'wrong_status', status: deployment.status, message: 'No validation is running for this deployment.' }
      }
      if (!deployment.validation.jobId) {
        return { ok: false, reason: 'no_job', message: 'The validation job has not started yet. Try again in a moment.' }
      }
      try {
        await (await gateway()).cancel({ targetOrg: deployment.targetUsername, jobId: deployment.validation.jobId })
      } catch (error) {
        const cliError = toCliError(error)
        return { ok: false, reason: 'cli_error', error: cliError, message: cliError.message }
      }
      await failValidation(id, [
        { component: '', type: '', fileName: '', line: null, column: null, problem: VALIDATION_CANCELED_MESSAGE },
      ])
      // A request bound to this validation no longer matches (R7.12).
      await notifyDeploymentChanged(id)
      const after = (await storage().deployments.get(id))!
      if (after.status !== 'running') await removeStagingProject(root(), id).catch(() => undefined)
      return { ok: true, deployment: after }
    },

    /**
     * The source side of a comparison (R5.1): a provider reading the selected
     * files off disk for a project or promotion source, or `null` for an org
     * source, whose side the compare retrieves itself.
     */
    async compareSource(id: string): Promise<CompareSourceResult> {
      const deployment = await load(id)
      if (!deployment) return notFound()
      const project = await projectSourceOf(deployment)
      if (project === null) return { ok: true, deployment, provider: null }
      if (!project.ok) return project
      const provider: CompareSourceProvider = (changeIds) =>
        readProjectChangeFiles(project.root, project.packageDirs, changeIds)
      return { ok: true, deployment, provider }
    },

    /**
     * The selection hash the run gate compares a validation against right now.
     * Project and promotion sources hash the selected files as they are on
     * disk (R6.4); an org source uses the hash stored at selection time.
     */
    async currentSelectionHash(id: string): Promise<CurrentHashResult> {
      const deployment = await load(id)
      if (!deployment) return notFound()
      const project = await projectSourceOf(deployment)
      if (project === null) return { ok: true, hash: deployment.selectionHash }
      if (!project.ok) return project
      const files = await projectHash(project, deployment.changes.map((change) => change.id))
      return { ok: true, hash: files.hash }
    },
  }
}

// --- Process-wide service --------------------------------------------------

const SERVICE_KEY = Symbol.for('opendeploy.deploymentService')
type ServiceHolder = { [SERVICE_KEY]?: DeploymentService }
const holder = globalThis as ServiceHolder

/** The process-wide deployment service, using the process-wide storage, gateway, registry, and finder. */
export function getDeploymentService(): DeploymentService {
  holder[SERVICE_KEY] ??= createDeploymentService()
  return holder[SERVICE_KEY]
}

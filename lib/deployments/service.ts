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

import { rm } from 'node:fs/promises'
import path from 'node:path'

import { getConfig } from '../config'
import {
  listChanges as defaultListChanges,
  resolveSelection as defaultResolveSelection,
  type FinderListing,
  type ResolveSelectionResult,
} from '../changes/finder'
import { DEPLOY_STEPS, formatChangeCount, type DeploymentStatus, type StepView } from '../deployment-types'
import { availability, getOrgRegistry, type Availability } from '../environments/registry'
import { getOrgGateway, OrgGatewayError, type AuthorizedOrg, type CliError, type OrgGateway, type RetrieveResult } from '../salesforce'
import { createStagingProject, removeStagingProject, stagingRoot } from '../salesforce/staging'
import {
  getStorage,
  StorageConstraintError,
  type ComponentError,
  type Deployment,
  type Environment,
  type OrgSourceMode,
  type Storage,
  type TestLevel,
} from '../storage'
import {
  checkRunGate,
  checkValidationGate,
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

export type FailureReason = ServiceFailure['reason']

type Fail<R extends FailureReason> = Extract<ServiceFailure, { reason: R }>

export type ValidationCheck = {
  id: 'selection' | 'source' | 'state' | 'target'
  label: string
  passed: boolean
  detail: string
}

export type CreateResult =
  | { ok: true; deployment: Deployment }
  | Fail<'invalid_name' | 'same_environment' | 'environment_not_saved'>

export type SaveSelectionResult =
  | { ok: true; deployment: Deployment }
  | Fail<
      | 'not_found'
      | 'wrong_status'
      | 'environment_removed'
      | 'unknown_changes'
      | 'deleted_changes'
      | 'listing_failed'
    >

export type QueueResult =
  | { ok: true; deployment: Deployment }
  | Fail<'not_found' | 'wrong_status' | 'environment_removed' | 'no_changes'>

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
    >

export type CancelResult =
  | { ok: true; deployment: Deployment }
  | Fail<'not_found' | 'wrong_status' | 'no_job' | 'cli_error'>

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
}

export type DeploymentService = ReturnType<typeof createDeploymentService>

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

  /** Availability of both Environments, from the (cached) `sf org list`. */
  async function availabilities(
    deployment: Deployment,
  ): Promise<{ ok: true; source: Availability; target: Availability; sourceEnv: Environment | null; targetEnv: Environment | null } | Fail<'cli_error'>> {
    const [sourceEnv, targetEnv] = await Promise.all([
      environmentOf(deployment.sourceEnvId),
      environmentOf(deployment.targetEnvId),
    ])
    const removed: Availability = { available: false, reason: 'removed', loginCommand: null }
    // A removed Environment does not need the org list.
    let orgs: AuthorizedOrg[] = []
    if (sourceEnv?.removedAt === null || targetEnv?.removedAt === null) {
      try {
        orgs = (await registry().listOrgs()).orgs
      } catch (error) {
        const cliError = toCliError(error)
        return { ok: false, reason: 'cli_error', error: cliError, message: cliError.message }
      }
    }
    return {
      ok: true,
      source: sourceEnv ? availability(sourceEnv, orgs) : removed,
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

  return {
    /**
     * Creates a draft between two saved, active Environments of the current
     * mode (Req 6.5), with the usernames and labels snapshotted (Req 14.1).
     */
    async create(input: { name: string; sourceEnvId: string; targetEnvId: string }): Promise<CreateResult> {
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      if (name.length === 0 || name.length > NAME_MAX_LENGTH) {
        return { ok: false, reason: 'invalid_name', message: `Name must be 1–${NAME_MAX_LENGTH} characters.` }
      }
      if (input.sourceEnvId === input.targetEnvId) {
        return { ok: false, reason: 'same_environment', message: 'Source and target environments must be different.' }
      }
      const current = mode()
      const [source, target] = await Promise.all([
        environmentOf(input.sourceEnvId),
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
      try {
        const deployment = await storage().deployments.create({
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
        return { ok: true, deployment }
      } catch (error) {
        if (error instanceof StorageConstraintError) {
          return { ok: false, reason: 'invalid_name', message: error.message }
        }
        throw error
      }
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
      const saved = await storage().deployments.saveSelection(id, resolved.changes, hash)
      if (saved.ok) return saved
      if (saved.reason === 'not_found') return notFound()
      const latest = await load(id)
      return { ok: false, reason: 'wrong_status', status: latest?.status ?? deployment.status, message: 'Only draft deployments can change their selection.' }
    },

    /** Moves a draft with at least one change to queued, unless an Environment was removed (Req 6.11). */
    async queue(id: string): Promise<QueueResult> {
      const deployment = await load(id)
      if (!deployment) return notFound()
      if (deployment.status !== 'draft') {
        return { ok: false, reason: 'wrong_status', status: deployment.status, message: 'Only draft deployments can be queued.' }
      }
      for (const [side, envId, label] of [
        ['source', deployment.sourceEnvId, deployment.sourceLabel],
        ['target', deployment.targetEnvId, deployment.targetLabel],
      ] as const) {
        const env = await environmentOf(envId)
        if (!env || env.removedAt !== null) {
          return { ok: false, reason: 'environment_removed', side, message: `The ${side} environment (${label}) was removed.` }
        }
      }
      if (deployment.changes.length === 0) {
        return { ok: false, reason: 'no_changes', message: 'Select at least one change before queueing.' }
      }
      const result = await storage().deployments.queue(id)
      if (result.ok) return result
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

      if (selected.length === 0) {
        checks.push({ id: 'source', label: `Changes exist in ${deployment.sourceLabel}`, passed: false, detail: 'Nothing to check yet.' })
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
        return { ok: false, reason: 'checks_failed', checks, message: failing.map((check) => check.detail).join(' ') }
      }

      const testLevel = selectTestLevel(deployment.targetOrgType, options.testLevel)
      const started = await storage().deployments.startValidation(id, { testLevel, selectionHash: deployment.selectionHash })
      if (!started.ok) {
        if (started.reason === 'not_found') return notFound()
        return { ok: false, reason: 'wrong_status', status: deployment.status, message: statusMessage('validated', deployment.status) }
      }

      const retrieved = await retrieveInto(deployment, VALIDATION_FOLDER)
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
        currentSelectionHash: deployment.selectionHash,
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
        const retrieved = await retrieveInto(deployment, SOURCE_FOLDER)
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
      return { ok: true, deployment: (await storage().deployments.get(id))! }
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

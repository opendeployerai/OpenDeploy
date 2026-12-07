/**
 * Deployment_Assistant: an agent whose tools call the same Org_Registry,
 * Change_Finder, and deployment service as the screens (Req 13.1).
 *
 * Tools name Environments by their saved labels (Req 13.2), never start a
 * deployment to a production target (Req 13.3), describe component errors and
 * test failures in plain language (Req 13.4), and pass every result through
 * `redact` before it reaches the model (Req 12.6).
 */

import { tool, ToolLoopAgent, type InferAgentUIMessage, type LanguageModel } from 'ai'
import { z } from 'zod'

import { createModel } from './ai/model'
import { listChanges as defaultListChanges, type FinderListing } from './changes/finder'
import { getConfig, type AiSettings } from './config'
import { getDeploymentService, type DeploymentService, type ServiceFailure, type ValidationCheck } from './deployments/service'
import { getOrgRegistry, type EnvironmentWithStatus } from './environments/registry'
import { redact } from './salesforce/redact'
import {
  getStorage,
  type ComponentError,
  type Deployment,
  type OrgSourceMode,
  type Storage,
  type TestFailure,
} from './storage'

/** Most changes returned by one listChanges call, so a large org does not flood the model. */
const CHANGE_LIMIT = 200

const NOT_FOUND_MESSAGE = 'Deployment not found.'

const INSTRUCTIONS = `You are the OpenDeploy deployment assistant. You create deployments, choose changes, validate them, and deploy them for the user through tools.

Environments are the Salesforce orgs the user saved in OpenDeploy. Refer to them only by their saved labels, which you get from listEnvironments. A deployment moves changes from a source environment to a different target environment.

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

export type AssistantService = Pick<DeploymentService, 'create' | 'saveSelection' | 'queue' | 'validate' | 'start'>

export type DeploymentAssistantDeps = {
  service?: AssistantService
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
    status: deployment.status,
    selectedChangeCount: deployment.changes.length,
    validationStatus: deployment.validation.status,
  }
}

function details(deployment: Deployment) {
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
        deployment.validation.selectionHash === deployment.selectionHash,
      componentErrors: deployment.validation.errors.map(describeComponentError),
      testFailures: deployment.validation.testFailures.map(describeTestFailure),
      finishedAt: deployment.validation.finishedAt,
    },
    ...(deployment.targetOrgType === 'production' ? { reviewUrl: reviewUrlFor(deployment.id) } : {}),
  }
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

  async function safely<T>(run: () => Promise<T>): Promise<T | { error: string }> {
    try {
      return redact(await run())
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : String(error)
      return redact({ error: message })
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
        return { deployment: details(deployment) }
      }),

    createDeployment: (input: { name: string; source: string; target: string }) =>
      safely(async () => {
        const source = await resolveEnvironment(input.source)
        if (!source.ok) return { error: source.error, validLabels: source.validLabels }
        const target = await resolveEnvironment(input.target)
        if (!target.ok) return { error: target.error, validLabels: target.validLabels }
        const created = await service.create({
          name: input.name,
          sourceEnvId: source.environment.id,
          targetEnvId: target.environment.id,
        })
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

        if (deployment.targetOrgType === 'production') {
          const reviewUrl = reviewUrlFor(deployment.id)
          const validation = deployment.validation
          const current = validation.selectionHash === deployment.selectionHash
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
  }
}

export type AssistantActions = ReturnType<typeof createAssistantActions>

// --- Tools and agent -------------------------------------------------------

const deploymentIdInput = z.object({ deploymentId: z.string().min(1) })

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
        source: z.string().describe('Label of the source environment'),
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

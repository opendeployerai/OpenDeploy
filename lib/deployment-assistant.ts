import { tool, ToolLoopAgent, type InferAgentUIMessage } from 'ai'
import { z } from 'zod'
import {
  createDeployment,
  getDeployment,
  listDeployments,
  queueDeployment,
  saveSelection,
  startDeployment,
} from './deployment-store'
import {
  parseCreateDeploymentInput,
  type DeploymentView,
} from './deployment-types'
import { validateDeployment } from './deployment-validation'
import { getSourceChanges, resolveSourceChanges } from './source-org'

const environmentSchema = z.enum(['dev', 'qa', 'uat', 'prod'])

const NOT_DRAFT_MESSAGE = 'Only draft deployments can change their selection.'
const NOT_FOUND_MESSAGE = 'Deployment not found.'

const START_FAILURE_MESSAGE = {
  not_found: NOT_FOUND_MESSAGE,
  not_queued: 'Only queued deployments can be started.',
  environment_busy: 'Another deployment is already running on this environment.',
} as const

function summarizeDeployment(deployment: DeploymentView) {
  return {
    id: deployment.id,
    name: deployment.name,
    source: deployment.source,
    target: deployment.target,
    status: deployment.status,
    selectedChangeCount: deployment.changes.length,
  }
}

function runValidation(deployment: DeploymentView) {
  const result = validateDeployment(deployment, listDeployments())
  return { ok: result.ok, checks: result.checks }
}

function queueChanges(deployment: DeploymentView) {
  if (deployment.status !== 'draft') {
    return { error: 'Only draft deployments can be queued.' }
  }
  if (deployment.changes.length === 0) {
    return { error: 'Select at least one change before deploying.' }
  }

  const changes = resolveSourceChanges(
    deployment.source,
    deployment.changes.map((change) => change.id),
  )
  if (!changes) {
    return { error: 'Some selected changes are no longer in the source environment.' }
  }

  const result = queueDeployment(deployment.id, changes)
  if (!result.ok) {
    return { error: result.reason === 'not_found' ? NOT_FOUND_MESSAGE : 'Only draft deployments can be queued.' }
  }
  return { deployment: summarizeDeployment(result.deployment) }
}

function runQueued(id: string) {
  const result = startDeployment(id)
  if (!result.ok) {
    return { error: START_FAILURE_MESSAGE[result.reason] }
  }
  return { deployment: summarizeDeployment(result.deployment) }
}

const listDeploymentsTool = tool({
  description:
    'List all deployments with their id, name, source and target environment, status, and number of selected changes.',
  inputSchema: z.object({}),
  execute: async () => ({
    deployments: listDeployments().map(summarizeDeployment),
  }),
})

const createDeploymentTool = tool({
  description:
    'Create a new draft deployment from one environment to another. Source and target must differ.',
  inputSchema: z.object({
    name: z.string().describe('Short name for the deployment'),
    source: environmentSchema,
    target: environmentSchema,
  }),
  execute: async (input) => {
    const parsed = parseCreateDeploymentInput(input)
    if (!parsed.ok) return { error: parsed.error }
    return { deployment: summarizeDeployment(createDeployment(parsed.input)) }
  },
})

const listSourceChangesTool = tool({
  description:
    'List changes available in an environment. Filter by a name search, change type (for example ApexClass, LWC, Flow, CustomField), or who modified it. Use the returned ids to select changes.',
  inputSchema: z.object({
    environment: environmentSchema,
    search: z.string().optional().describe('Case-insensitive text to match in the change name'),
    type: z.string().optional().describe('Exact change type, for example LWC'),
    modifiedBy: z.string().optional().describe('Case-insensitive text to match the modifier name'),
  }),
  execute: async ({ environment, search, type, modifiedBy }) => {
    const needle = search?.toLowerCase()
    const author = modifiedBy?.toLowerCase()
    const changes = getSourceChanges(environment).filter(
      (change) =>
        (!needle || change.name.toLowerCase().includes(needle)) &&
        (!type || change.type === type) &&
        (!author || change.modifiedBy.toLowerCase().includes(author)),
    )
    return { total: changes.length, changes }
  },
})

const selectChangesTool = tool({
  description:
    'Set the changes included in a draft deployment. Replaces any previous selection.',
  inputSchema: z.object({
    deploymentId: z.string(),
    changeIds: z.array(z.string()).min(1),
  }),
  execute: async ({ deploymentId, changeIds }) => {
    const deployment = getDeployment(deploymentId)
    if (!deployment) return { error: NOT_FOUND_MESSAGE }

    const changes = resolveSourceChanges(deployment.source, changeIds)
    if (!changes) {
      return { error: 'Some change ids are not in the source environment.' }
    }

    const result = saveSelection(deploymentId, changes)
    if (!result.ok) {
      return { error: result.reason === 'not_found' ? NOT_FOUND_MESSAGE : NOT_DRAFT_MESSAGE }
    }
    return { deployment: summarizeDeployment(result.deployment) }
  },
})

const validateDeploymentTool = tool({
  description:
    'Run the pre-deployment checks (changes selected, changes still exist in source, deployment can run, target environment is free) without changing anything.',
  inputSchema: z.object({ deploymentId: z.string() }),
  execute: async ({ deploymentId }) => {
    const deployment = getDeployment(deploymentId)
    if (!deployment) return { error: NOT_FOUND_MESSAGE }
    return runValidation(deployment)
  },
})

const validateAndDeployTool = tool({
  description:
    'Validate a draft deployment and, only if every check passes, queue it and start it. If any check fails, nothing is queued or started and the failed checks are returned.',
  inputSchema: z.object({ deploymentId: z.string() }),
  execute: async ({ deploymentId }) => {
    const deployment = getDeployment(deploymentId)
    if (!deployment) return { error: NOT_FOUND_MESSAGE }

    const validation = runValidation(deployment)
    if (!validation.ok) return { deployed: false, ...validation }

    const queued = queueChanges(deployment)
    if ('error' in queued) return { deployed: false, error: queued.error }

    const started = runQueued(deployment.id)
    if ('error' in started) return { deployed: false, error: started.error }

    return { deployed: true, deployment: started.deployment, checks: validation.checks }
  },
})

export const deploymentAssistant = new ToolLoopAgent({
  model: 'anthropic/claude-sonnet-5.5',
  instructions: `You are the OpenDeploy deployment assistant. You create deployments, choose changes, validate them, and deploy them for the user through tools.

Environments are dev, qa, uat, and prod. A deployment moves changes from a source environment to a different target environment.

Workflow:
1. If the user asks for a deployment, find or create a draft deployment with createDeployment. Ask only when the source, target, or the changes to include are unclear.
2. Use listSourceChanges to find the changes the user described (by name, type, or modifier), then selectChanges with the matching ids. Report how many changes were selected and which ones.
3. Use validateAndDeploy to validate and deploy. It only deploys when every check passes. If a check fails, explain which check failed and why, and do not retry by bypassing validation.
4. Report the final status plainly: the deployment name, source and target, and whether it was deployed or blocked.

Rules:
- Never invent change ids or deployment ids. Use only values returned by tools.
- Only deploy when the user has asked for a deployment in this conversation.
- Keep replies short and specific. Use plain language, not tool names.`,
  tools: {
    listDeployments: listDeploymentsTool,
    createDeployment: createDeploymentTool,
    listSourceChanges: listSourceChangesTool,
    selectChanges: selectChangesTool,
    validateDeployment: validateDeploymentTool,
    validateAndDeploy: validateAndDeployTool,
  },
})

export type DeploymentAssistantUIMessage = InferAgentUIMessage<typeof deploymentAssistant>

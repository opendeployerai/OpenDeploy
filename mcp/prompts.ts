// The Workflow_Guide text (R15.5 to R15.7, R21.5).
//
// `buildWorkflowGuide` is one pure function shared by the `get_workflow_guide`
// tool, the `get_started` prompt, and the server instructions. It always
// describes the org-to-org flow; it adds the version control flow only when
// the `projects`, `git`, and `pipeline` areas are all available (R15.7). For
// each Production_Environment and Production_Stage the agent can see, it says
// the step "pauses for approval" at `full-with-approval` and is "not
// reachable" below it. Environments and projects at `off` are left out (R6.7).
//
// The four prompts (R21) are below the guide: pure text builders, the live
// lookups that feed them, and `registerPrompts`.
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { completable } from '@modelcontextprotocol/sdk/server/completable.js'
import { ErrorCode, type GetPromptResult, McpError } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { getConfig, type OrgSource } from '@/lib/config'
import { currentStage, orderedStages } from '@/lib/pipeline/status'
import type { Pipeline, PipelineStage, UserStory } from '@/lib/pipeline/types'
import type { ComponentError, Deployment, OrgType, Storage, TestFailure } from '@/lib/storage/types'
import type { AgentAccessLevel } from './access/levels'
import { addresses } from './addresses'
import { serviceAvailable } from './availability'
import { type AccessRows, readAccess, workflowGuideFor } from './guide-input'
import { redactResult } from './redact'
import { TRUNCATION_MARKER } from './results'
import { SERVICE_AREAS, type ServiceArea } from './tool'

export type GuideSettings = {
  /** Agent_Access. */
  enabled: boolean
  elicitationApproval: boolean
  /** The Agent access settings screen, named when access is off. */
  settingsAddress?: string
}

export type GuideAccess = {
  /** In pipeline order. Entries at `off` are skipped. */
  environments: readonly { label: string; orgType: OrgType; level: AgentAccessLevel }[]
  /** Entries at `off` are skipped. */
  projects: readonly { label: string; level: AgentAccessLevel }[]
  /**
   * The last stage of each project's pipeline. `level` is the lower of the
   * project's level and the stage Environment's level; `off` is skipped.
   */
  productionStages: readonly { project: string; stage: string; level: AgentAccessLevel }[]
}

export type GuideAvailability = Readonly<Record<ServiceArea, boolean>>

export const PAUSES_FOR_APPROVAL = 'pauses for approval'
export const NOT_REACHABLE = 'not reachable'

const NO_SELF_APPROVAL = 'The Local_User approves it in OpenDeployer; do not try to approve it yourself.'

/** True when the version control flow can be described: every LPVC area is available. */
export function versionControlAvailable(availability: GuideAvailability): boolean {
  return SERVICE_AREAS.every((area) => availability[area])
}

function modeLine(mode: OrgSource): string {
  return mode === 'sample'
    ? 'Org_Data_Source: sample data. The Environments are bundled sample orgs; nothing reaches Salesforce.'
    : 'Org_Data_Source: the Salesforce CLI. The Environments are real orgs authorized with `sf org login web`.'
}

const ORG_TO_ORG_FLOW = [
  '## Org-to-org flow',
  '1. Create: call `create_deployment` with a name, the target Environment label, and `source: { environment: <label> }`.',
  '2. Select changes: call `list_changes` on the source Environment, then `select_changes` with the ids to include.',
  '3. Validate: call `validate_deployment` (a Check_Only_Validation), then `wait_for_job`.',
  '4. Deploy: call `deploy`, then `wait_for_job`.',
  '5. Check: call `get_deployment` for the result, component errors, and test failures.',
]

const VERSION_CONTROL_FLOW = [
  '## Version control flow',
  '1. Retrieve: call `retrieve_to_project` from an Environment into a Local_Project, then `wait_for_job`.',
  '2. Change files: edit the files in the project folder; check them with `list_local_changes` and `get_repository_status`.',
  '3. Commit to a User_Story: call `create_user_story`, then `commit_to_user_story`.',
  '4. Promote: call `promote_user_stories` one stage at a time, with `wait_for_job` after each; `list_missing_stories` shows what a stage lacks.',
  '5. Deploy: each promotion deploys to its stage Environment. To deploy a project directly, call `create_deployment` with `source: { project: <label> }`, then `validate_deployment` and `deploy`.',
  '6. Check: call `get_promotion` or `get_deployment` for the result.',
]

function reach(level: AgentAccessLevel): string {
  return level === 'full-with-approval' ? `${PAUSES_FOR_APPROVAL}. ${NO_SELF_APPROVAL}` : `${NOT_REACHABLE} at this level.`
}

/** The Workflow_Guide text for the current mode, settings, levels, and service areas. */
export function buildWorkflowGuide(
  mode: OrgSource,
  settings: GuideSettings,
  access: GuideAccess,
  availability: GuideAvailability,
): string {
  const lines: string[] = ['# OpenDeployer workflow guide', '', modeLine(mode)]

  if (!settings.enabled) {
    lines.push(
      '',
      'Agent_Access is off. Every tool except `get_workflow_guide` and `get_agent_access` answers `agent_access_off`. ' +
        `Ask the Local_User to turn it on in OpenDeployer${settings.settingsAddress ? ` at ${settings.settingsAddress}` : ' on the Agent access settings screen'}.`,
    )
  }

  const vc = versionControlAvailable(availability)
  lines.push('', ...ORG_TO_ORG_FLOW, '')
  if (vc) {
    lines.push(...VERSION_CONTROL_FLOW)
  } else {
    lines.push(
      '## Version control flow',
      'Not available: local-projects-and-version-control is not set up in this installation. Use the org-to-org flow.',
    )
  }

  lines.push('', '## Access and approval pauses')
  if (!settings.enabled) {
    lines.push('No Environment or Local_Project is reachable while Agent_Access is off.')
    return lines.join('\n')
  }

  lines.push(
    'A deployment to a Production_Environment, or a promotion into a Production_Stage, is an Approval_Gated_Action: ' +
      'it is allowed only at `full-with-approval`, and it waits for the Local_User to approve it.',
  )
  const environments = access.environments.filter((env) => env.level !== 'off')
  if (environments.length === 0) {
    lines.push('No Environment is available to the agent.')
  } else {
    lines.push('Environments:')
    for (const env of environments) {
      const base = `- ${env.label} (${env.orgType}): ${env.level}.`
      lines.push(env.orgType === 'production' ? `${base} Deploying here ${reach(env.level)}` : base)
    }
  }

  if (vc) {
    const projects = access.projects.filter((project) => project.level !== 'off')
    if (projects.length > 0) {
      lines.push('Local_Projects:')
      for (const project of projects) lines.push(`- ${project.label}: ${project.level}.`)
    }
    const stages = access.productionStages.filter((stage) => stage.level !== 'off')
    if (stages.length > 0) {
      lines.push('Production_Stages:')
      for (const stage of stages) lines.push(`- ${stage.project}, stage ${stage.stage}: promoting here ${reach(stage.level)}`)
    }
  }

  lines.push(
    settings.elicitationApproval
      ? 'Elicitation_Approval is on: a client that supports elicitation may show the Local_User an approval form; the approval screen in OpenDeployer works too.'
      : 'Elicitation_Approval is off: approvals happen only on the approval screen in OpenDeployer.',
  )
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Prompts (R21)
// ---------------------------------------------------------------------------

export const PROMPT_NAMES = ['get_started', 'deploy_changes_to_environment', 'promote_story_to_stage', 'fix_failed_deployment'] as const
export type PromptName = (typeof PROMPT_NAMES)[number]

/** Stated whenever a prompt's step deploys to a Production_Environment or promotes into a Production_Stage (R21.6). */
export const APPROVAL_PAUSE_SENTENCE = 'This step pauses until the Local_User approves it in OpenDeployer. Do not try to approve it yourself.'

/** The component errors and test failures in `fix_failed_deployment` are cut at this many UTF-8 bytes (R21.4). */
export const FIX_PROBLEMS_CAP_BYTES = 24 * 1024

type VisibleLevel = Exclude<AgentAccessLevel, 'off'>

const quote = (value: string) => JSON.stringify(value)

// --- deploy_changes_to_environment ----------------------------------------------

export type DeployPromptInput = {
  /** The live target Environment. */
  target: { label: string; orgType: OrgType; level: VisibleLevel }
  /** Null when the argument was left out. */
  source: { kind: 'environment' | 'project'; label: string } | null
}

/** The `deploy_changes_to_environment` text (R21.2, R21.6). Redacted. */
export function buildDeployPrompt(input: DeployPromptInput): string {
  const { target, source } = input
  const production = target.orgType === 'production'
  const lines = [`Deploy changes to the Environment ${quote(target.label)} (${target.orgType}) with OpenDeployer.`, '']

  if (!source) {
    lines.push(
      'No source was given. Call `list_environments` (or `list_projects` for a Local_Project) and ask the Local_User which one the changes come from.',
      '',
    )
  }
  const sourceArg = source
    ? source.kind === 'environment'
      ? `source: { environment: ${quote(source.label)} }`
      : `source: { project: ${quote(source.label)} }`
    : 'source: { environment: <label> } or { project: <label> }'
  const listing = !source
    ? '`list_changes` on the source Environment (or `list_local_changes` on the source Local_Project)'
    : source.kind === 'environment'
      ? `\`list_changes\` with environment ${quote(source.label)}`
      : `\`list_local_changes\` with project ${quote(source.label)}`

  lines.push(
    `1. Create: call \`create_deployment\` with a short name, target ${quote(target.label)}, and ${sourceArg}. Keep the returned deploymentId.`,
    `2. Select changes: call ${listing}, then \`select_changes\` with the deploymentId and the change ids to include.`,
    '3. Validate: call `validate_deployment` with the deploymentId (a Check_Only_Validation), then `wait_for_job` with the returned jobId. ' +
      'If it fails, read the errors with `get_deployment` and stop.',
    '4. Deploy: call `deploy` with the deploymentId, then `wait_for_job` with the returned jobId until the deployment finishes.',
    '5. Check: call `get_deployment` for the result, the component errors, and the test failures.',
  )

  if (production) {
    lines.push('', `Deploying to ${quote(target.label)} is a production step. ${APPROVAL_PAUSE_SENTENCE}`)
    lines.push(
      target.level === 'full-with-approval'
        ? '`deploy` answers awaiting_approval with the approval screen address; give it to the Local_User and keep calling `wait_for_job`.'
        : `At the current Agent_Access_Level (${target.level}) \`deploy\` to this Environment is refused; ask the Local_User to set it to full-with-approval in OpenDeployer.`,
    )
  }
  return redactResult(lines.join('\n'))
}

// --- promote_story_to_stage ------------------------------------------------------

export type PromoteStage = { name: string; production: boolean }

export type PromotePromptInput = {
  project: string
  storyId: string
  storyTitle: string
  /** The story's current stage; null when it cannot be read. */
  current: PromoteStage | null
  /** The stages after the current one up to and including the destination, in pipeline order. Empty when already there. */
  path: readonly PromoteStage[]
  destination: PromoteStage
}

/** The `promote_story_to_stage` text (R21.3, R21.6). Redacted. */
export function buildPromotePrompt(input: PromotePromptInput): string {
  const { project, storyId, destination } = input
  const lines = [
    `Promote the User_Story ${storyId} (${quote(input.storyTitle)}) of the Local_Project ${quote(project)} to the stage ${quote(destination.name)} with OpenDeployer.`,
    '',
    `1. Check: call \`get_user_story\` with project ${quote(project)} and storyId ${quote(storyId)} for its Story_Stage_Status in every stage` +
      (input.current ? ` (it is now at ${quote(input.current.name)}).` : '.'),
    `2. Check: call \`list_missing_stories\` with project ${quote(project)} and stage ${quote(destination.name)} for stories present in a later stage but missing there.`,
  ]
  if (input.path.length === 0) {
    lines.push(`3. The story is already at ${quote(destination.name)} or a later stage; there is nothing to promote.`)
  } else {
    lines.push('3. Promote one stage at a time, in this order. Wait for each Pipeline_Run to finish before the next:')
    for (const stage of input.path) {
      lines.push(
        `   - call \`promote_user_stories\` with project ${quote(project)}, stories [${quote(storyId)}], and destination ${quote(stage.name)}, then \`wait_for_job\` with the returned jobId.`,
      )
    }
    lines.push('   If a run fails or reports merge_conflict, stop and call `get_promotion` for the details.')
  }
  lines.push(`4. Check: call \`get_user_story\` again to confirm the story is deployed in ${quote(destination.name)}.`)
  if (destination.production) {
    lines.push('', `Promoting into ${quote(destination.name)} is a production step: it is the Production_Stage. ${APPROVAL_PAUSE_SENTENCE}`)
  }
  return redactResult(lines.join('\n'))
}

// --- fix_failed_deployment -------------------------------------------------------

export type FixPromptInput = {
  deploymentId: string
  name: string
  status: string
  target: { label: string; orgType: OrgType }
  source: { kind: 'environment' | 'project' | 'promotion'; label: string }
  failureMessage: string | null
  errors: readonly ComponentError[]
  testFailures: readonly TestFailure[]
  /** The latest Check_Only_Validation's problems, when it failed. */
  validation: { errors: readonly ComponentError[]; testFailures: readonly TestFailure[] } | null
}

function errorLine(e: ComponentError): string {
  const where = e.fileName ? ` (${e.fileName}${e.line !== null ? `:${e.line}${e.column !== null ? `:${e.column}` : ''}` : ''})` : ''
  return `- ${e.type} ${e.component}${where}: ${e.problem}`
}

function failureLine(t: TestFailure): string {
  return `- ${t.className}.${t.methodName}: ${t.message}${t.stackTrace ? `\n  ${t.stackTrace.replace(/\n/g, '\n  ')}` : ''}`
}

const utf8Bytes = (s: string) => Buffer.byteLength(s, 'utf8')

/** The longest prefix of `s` within `max` UTF-8 bytes; never splits a code point. */
function cutToBytes(s: string, max: number): string {
  let bytes = 0
  let out = ''
  for (const ch of s) {
    const size = utf8Bytes(ch)
    if (bytes + size > max) break
    bytes += size
    out += ch
  }
  return out
}

/**
 * The problem lines, redacted, joined, and cut at `cap` bytes. `cut` is true
 * when anything was left out.
 */
export function capProblems(lines: readonly string[], cap: number = FIX_PROBLEMS_CAP_BYTES): { text: string; cut: boolean } {
  const kept: string[] = []
  let used = 0
  for (const raw of lines) {
    const line = redactResult(raw)
    const size = utf8Bytes(line) + (kept.length > 0 ? 1 : 0)
    if (used + size <= cap) {
      kept.push(line)
      used += size
      continue
    }
    const room = cap - used - (kept.length > 0 ? 1 : 0) - utf8Bytes(TRUNCATION_MARKER)
    if (room > 0) kept.push(cutToBytes(line, room) + TRUNCATION_MARKER)
    return { text: kept.join('\n'), cut: true }
  }
  return { text: kept.join('\n'), cut: false }
}

function problemLines(errors: readonly ComponentError[], failures: readonly TestFailure[], heading: string): string[] {
  const out: string[] = []
  if (errors.length > 0) out.push(`${heading} component errors (${errors.length}):`, ...errors.map(errorLine))
  if (failures.length > 0) out.push(`${heading} test failures (${failures.length}):`, ...failures.map(failureLine))
  return out
}

/** The `fix_failed_deployment` text (R21.4, R21.6). Problems redacted and capped at 24 KB; the whole text redacted. */
export function buildFixPrompt(input: FixPromptInput): string {
  const { deploymentId, target, source } = input
  const lines = [
    `Fix the deployment ${quote(input.name)} (${deploymentId}) from ${quote(source.label)} to ${quote(target.label)} (${target.orgType}) with OpenDeployer. Its status is ${input.status}.`,
    '',
  ]
  if (input.failureMessage) lines.push(`Failure message: ${input.failureMessage}`, '')

  const raw = [
    ...problemLines(input.errors, input.testFailures, 'Deployment'),
    ...(input.validation ? problemLines(input.validation.errors, input.validation.testFailures, 'Latest Check_Only_Validation') : []),
  ]
  if (raw.length === 0) {
    lines.push(`No component errors or test failures are recorded. Call \`get_deployment\` with deploymentId ${quote(deploymentId)} for the current state.`)
  } else {
    const capped = capProblems(raw)
    lines.push(capped.text)
    if (capped.cut) {
      lines.push(
        `[The list is cut at 24 KB. Call \`get_deployment\` with deploymentId ${quote(deploymentId)} for the full component errors and test failures.]`,
      )
    }
  }

  lines.push('', 'Steps:')
  switch (source.kind) {
    case 'environment':
      lines.push(
        `1. Fix: correct the failing components in the source Environment ${quote(source.label)}; OpenDeployer cannot edit org metadata for you.`,
        `2. Reselect: call \`list_changes\` with environment ${quote(source.label)}, then \`select_changes\` with deploymentId ${quote(deploymentId)} if the change ids differ.`,
      )
      break
    case 'project':
      lines.push(
        `1. Fix: edit the failing files in the Local_Project ${quote(source.label)} (\`read_project_file\` shows them; \`list_local_changes\` lists what changed).`,
        `2. Commit: call \`commit_to_user_story\` with project ${quote(source.label)} and the User_Story the change belongs to.`,
      )
      break
    case 'promotion':
      lines.push(
        `1. Fix: edit the failing files in the Local_Project ${quote(source.label)} on the User_Story's Feature_Branch.`,
        `2. Commit: call \`commit_to_user_story\` with project ${quote(source.label)}, then \`promote_user_stories\` again; the Promotion makes a new deployment.`,
      )
      break
  }
  if (source.kind !== 'promotion') {
    lines.push(
      `3. Validate again: call \`validate_deployment\` with deploymentId ${quote(deploymentId)}, then \`wait_for_job\`. Repeat from step 1 until it succeeds.`,
      '4. Deploy: call `deploy`, then `wait_for_job`, then `get_deployment` for the result.',
    )
  } else {
    lines.push('3. Wait: call `wait_for_job` with the returned jobId, then `get_promotion` for the result.')
  }
  if (target.orgType === 'production') {
    lines.push('', `Deploying to ${quote(target.label)} is a production step. ${APPROVAL_PAUSE_SENTENCE}`)
  }
  return redactResult(lines.join('\n'))
}

// ---------------------------------------------------------------------------
// Live lookups
// ---------------------------------------------------------------------------

export type PromptDeps = {
  storage: () => Storage
  /** The Org_Data_Source; defaults to the process configuration. */
  mode?: () => OrgSource
  /** Which LPVC areas are wired; defaults to `serviceAvailable`. */
  available?: (area: ServiceArea) => boolean
  /** The Agent access settings screen; defaults to `addresses().agentAccessSettings()`. */
  settingsAddress?: () => string
}

type ResolvedDeps = Required<PromptDeps>

function resolve(deps: PromptDeps): ResolvedDeps {
  return {
    storage: deps.storage,
    mode: deps.mode ?? (() => getConfig().orgSource),
    available: deps.available ?? serviceAvailable,
    settingsAddress: deps.settingsAddress ?? (() => addresses().agentAccessSettings()),
  }
}

function invalid(message: string, valid: readonly string[], what: string): McpError {
  const list = valid.length > 0 ? ` Valid ${what}: ${valid.map(quote).join(', ')}.` : ` No ${what} are available to the agent.`
  return new McpError(ErrorCode.InvalidParams, redactResult(message + list))
}

async function requireAccessOn(d: ResolvedDeps): Promise<void> {
  const settings = await d.storage().agentSettings.get()
  if (!settings.enabled) {
    throw new McpError(ErrorCode.InvalidRequest, `Agent_Access is off. Ask the Local_User to turn it on in OpenDeployer at ${d.settingsAddress()}.`)
  }
}

function requireArea(d: ResolvedDeps, area: ServiceArea): void {
  if (!d.available(area)) {
    throw new McpError(ErrorCode.InvalidRequest, `Not available: ${area} (local-projects-and-version-control) is not set up in this installation.`)
  }
}

type Visible = {
  environments: (AccessRows['environments'][number] & { level: VisibleLevel })[]
  projects: (AccessRows['projects'][number] & { level: VisibleLevel })[]
}

/** The Environments and Local_Projects not at `off`; empty while Agent_Access is off. Projects only when the `projects` area is wired. */
async function visibleScopes(d: ResolvedDeps): Promise<Visible> {
  const storage = d.storage()
  if (!(await storage.agentSettings.get()).enabled) return { environments: [], projects: [] }
  const rows = await readAccess(storage, d.mode())
  const on = <T extends { level: AgentAccessLevel }>(list: T[]) => list.filter((row): row is T & { level: VisibleLevel } => row.level !== 'off')
  return { environments: on(rows.environments), projects: d.available('projects') ? on(rows.projects) : [] }
}

const startsWith = (value: string | undefined) => (label: string) => label.toLowerCase().startsWith((value ?? '').toLowerCase())

/** A stage's name for the agent: its Environment label when visible, else its Environment_Branch. */
type StageView = { stage: PipelineStage; name: string; visible: boolean; production: boolean }

function stageViews(pipeline: Pipeline, envs: Visible['environments']): StageView[] {
  const ordered = orderedStages(pipeline)
  const visibleById = new Map(envs.map((e) => [e.id, e] as const))
  return ordered.map((stage) => {
    const env = visibleById.get(stage.environmentId)
    return {
      stage,
      name: env?.label ?? stage.envBranch,
      // A stage whose Environment is at `off` or removed is hidden (R6.7).
      visible: env !== undefined,
      // The Production_Stage is the stage without a destination (R2.1).
      production: stage.destinationStageId === null,
    }
  })
}

/** The `get_started` text: the Workflow_Guide (R21.5). Works while Agent_Access is off. */
export async function getStartedText(deps: PromptDeps): Promise<string> {
  const d = resolve(deps)
  const { guide } = await workflowGuideFor(d.storage(), { mode: d.mode(), available: d.available, settingsAddress: d.settingsAddress() })
  return redactResult(guide)
}

/** Reads the live target and source and builds `deploy_changes_to_environment`. Throws `InvalidParams` for an unknown label. */
export async function deployChangesText(deps: PromptDeps, args: { target: string; source?: string }): Promise<string> {
  const d = resolve(deps)
  await requireAccessOn(d)
  const { environments, projects } = await visibleScopes(d)
  const envLabels = environments.map((e) => e.label)
  const target = environments.find((e) => e.label === args.target)
  if (!target) throw invalid(`Unknown target Environment ${quote(args.target)}.`, envLabels, 'Environment labels')

  let source: DeployPromptInput['source'] = null
  if (args.source !== undefined && args.source !== '') {
    const env = environments.find((e) => e.label === args.source)
    const project = env ? undefined : projects.find((p) => p.label === args.source)
    if (env) source = { kind: 'environment', label: env.label }
    else if (project) source = { kind: 'project', label: project.label }
    else throw invalid(`Unknown source ${quote(args.source)}.`, [...envLabels, ...projects.map((p) => p.label)], 'Environment and Local_Project labels')
  }
  return buildDeployPrompt({ target: { label: target.label, orgType: target.orgType, level: target.level }, source })
}

/** Reads the live story and pipeline and builds `promote_story_to_stage`. Throws `InvalidParams` for an unknown id, stage, or project. */
export async function promoteStoryText(deps: PromptDeps, args: { storyId: string; stage: string; project?: string }): Promise<string> {
  const d = resolve(deps)
  await requireAccessOn(d)
  requireArea(d, 'projects')
  requireArea(d, 'pipeline')
  const storage = d.storage()
  const { environments, projects } = await visibleScopes(d)
  const projectLabels = projects.map((p) => p.label)

  let candidates = projects
  if (args.project !== undefined && args.project !== '') {
    const project = projects.find((p) => p.label === args.project)
    if (!project) throw invalid(`Unknown Local_Project ${quote(args.project)}.`, projectLabels, 'Local_Project labels')
    candidates = [project]
  }
  const found: { project: Visible['projects'][number]; story: UserStory }[] = []
  for (const project of candidates) {
    const story = await storage.userStories.get(project.id, args.storyId)
    if (story) found.push({ project, story })
  }
  if (found.length === 0) {
    if (candidates.length === 1) {
      const ids = (await storage.userStories.list(candidates[0].id)).map((s) => s.id).slice(0, 50)
      throw invalid(`Unknown User_Story ${quote(args.storyId)} in ${quote(candidates[0].label)}.`, ids, 'User_Story ids')
    }
    throw invalid(`Unknown User_Story ${quote(args.storyId)}. Pass project, or call list_user_stories.`, projectLabels, 'Local_Project labels')
  }
  if (found.length > 1) {
    throw invalid(`The User_Story ${quote(args.storyId)} exists in more than one Local_Project; pass project.`, found.map((f) => f.project.label), 'Local_Project labels')
  }
  const { project, story } = found[0]

  const pipeline = await storage.pipelines.get(project.id)
  if (!pipeline || pipeline.stages.length === 0) throw invalid(`The Local_Project ${quote(project.label)} has no pipeline.`, [], 'stage names')
  const views = stageViews(pipeline, environments)
  const visible = views.filter((v) => v.visible)
  const destination =
    visible.find((v) => v.stage.id === args.stage) ?? visible.find((v) => v.name === args.stage) ?? visible.find((v) => v.stage.envBranch === args.stage)
  if (!destination) throw invalid(`Unknown stage ${quote(args.stage)} in ${quote(project.label)}.`, visible.map((v) => v.name), 'stage names')

  const statuses = await storage.storyStageStatuses.forProject(project.id)
  const current = currentStage(pipeline, statuses, story)
  const currentIndex = views.findIndex((v) => v.stage.id === current.id)
  const destIndex = views.indexOf(destination)
  const path = destIndex > currentIndex ? views.slice(currentIndex + 1, destIndex + 1) : []
  const currentView = views[currentIndex]
  return buildPromotePrompt({
    project: project.label,
    storyId: story.id,
    storyTitle: story.title,
    current: currentView ? { name: currentView.name, production: currentView.production } : null,
    path: path.map((v) => ({ name: v.name, production: v.production })),
    destination: { name: destination.name, production: destination.production },
  })
}

/** The deployments of this mode whose target and source the agent can see, newest first. */
async function visibleDeployments(d: ResolvedDeps): Promise<Deployment[]> {
  const storage = d.storage()
  const { environments } = await visibleScopes(d)
  const rows = await readAccess(storage, d.mode())
  const envIds = new Set(environments.map((e) => e.id))
  const projectIds = new Set(rows.projects.filter((p) => p.level !== 'off').map((p) => p.id))
  const deployments = await storage.deployments.list({ mode: d.mode() })
  return deployments
    .filter((dep) => envIds.has(dep.targetEnvId) && (dep.source.kind === 'org' ? envIds.has(dep.sourceEnvId) : projectIds.has(dep.source.projectId)))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
}

const failedOnly = (dep: Deployment) => dep.status === 'failed' || dep.validation.status === 'failed'

/** Reads the live deployment and builds `fix_failed_deployment`. Throws `InvalidParams` for an unknown or hidden id. */
export async function fixFailedDeploymentText(deps: PromptDeps, args: { deploymentId: string }): Promise<string> {
  const d = resolve(deps)
  await requireAccessOn(d)
  const visible = await visibleDeployments(d)
  const deployment = visible.find((dep) => dep.id === args.deploymentId)
  if (!deployment) {
    throw invalid(`Unknown deployment ${quote(args.deploymentId)}.`, visible.filter(failedOnly).slice(0, 20).map((dep) => dep.id), 'failed deployment ids')
  }
  // The live Environment decides whether this is a production step (R21.6).
  const targetEnv = await d.storage().environments.get(deployment.targetEnvId)
  const orgType = targetEnv?.orgType ?? deployment.targetOrgType
  const source: FixPromptInput['source'] =
    deployment.source.kind === 'org'
      ? { kind: 'environment', label: deployment.sourceLabel }
      : { kind: deployment.source.kind, label: deployment.source.projectLabel }
  const v = deployment.validation
  return buildFixPrompt({
    deploymentId: deployment.id,
    name: deployment.name,
    status: deployment.status,
    target: { label: targetEnv?.label ?? deployment.targetLabel, orgType },
    source,
    failureMessage: deployment.failureMessage,
    errors: deployment.errors,
    testFailures: deployment.testFailures,
    validation: v.status === 'failed' ? { errors: v.errors, testFailures: v.testFailures } : null,
  })
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/** Argument completions; Environments and projects at `off` never appear (R6.7). */
export async function completeArgument(
  deps: PromptDeps,
  prompt: PromptName,
  argument: string,
  value: string | undefined,
  context: Record<string, string> = {},
): Promise<string[]> {
  const d = resolve(deps)
  const match = startsWith(value)
  const { environments, projects } = await visibleScopes(d)
  const envLabels = environments.map((e) => e.label)
  const projectLabels = projects.map((p) => p.label)
  if (prompt === 'deploy_changes_to_environment') {
    if (argument === 'target') return envLabels.filter(match)
    if (argument === 'source') return [...envLabels, ...projectLabels].filter(match)
  }
  if (prompt === 'promote_story_to_stage' && d.available('pipeline')) {
    if (argument === 'project') return projectLabels.filter(match)
    if (argument === 'stage') {
      const scope = context.project ? projects.filter((p) => p.label === context.project) : projects
      const names = new Set<string>()
      for (const project of scope) {
        const pipeline = await d.storage().pipelines.get(project.id)
        if (pipeline) for (const v of stageViews(pipeline, environments)) if (v.visible) names.add(v.name)
      }
      return [...names].filter(match)
    }
  }
  if (prompt === 'fix_failed_deployment' && argument === 'deploymentId') {
    return (await visibleDeployments(d)).filter(failedOnly).map((dep) => dep.id).filter(match).slice(0, 100)
  }
  return []
}

function userMessage(text: string, description: string): GetPromptResult {
  return { description, messages: [{ role: 'user', content: { type: 'text', text: redactResult(text) } }] }
}

const Label = z.string().min(1).max(200)

/** Registers the four prompts on an McpServer (R21.1). */
export function registerPrompts(server: McpServer, deps: PromptDeps): void {
  const complete = (prompt: PromptName, argument: string) => (value: string | undefined, ctx?: { arguments?: Record<string, string> }) =>
    completeArgument(deps, prompt, argument, value, ctx?.arguments)

  server.registerPrompt(
    'get_started',
    {
      title: 'Get started with OpenDeployer',
      description: 'The Workflow_Guide: how to deploy org to org and, when set up, through a Local_Project pipeline, and which steps pause for approval.',
    },
    async () => userMessage(await getStartedText(deps), 'OpenDeployer workflow guide'),
  )

  server.registerPrompt(
    'deploy_changes_to_environment',
    {
      title: 'Deploy changes to an Environment',
      description: 'Steps to create a deployment, select changes, validate, deploy, and wait for the result.',
      argsSchema: {
        target: completable(Label.describe('The target Environment label'), complete('deploy_changes_to_environment', 'target')),
        source: completable(Label.optional().describe('The source Environment or Local_Project label'), complete('deploy_changes_to_environment', 'source')),
      },
    },
    async (args) => userMessage(await deployChangesText(deps, args), `Deploy changes to ${args.target}`),
  )

  server.registerPrompt(
    'promote_story_to_stage',
    {
      title: 'Promote a User_Story to a stage',
      description: "Steps to check a User_Story's status, promote it one stage at a time, and wait for each Pipeline_Run.",
      argsSchema: {
        storyId: Label.describe('The User_Story id, such as US-0001'),
        stage: completable(Label.describe('The destination stage: its Environment label or Environment_Branch'), complete('promote_story_to_stage', 'stage')),
        project: completable(Label.optional().describe('The Local_Project label; needed when the id exists in more than one project'), complete('promote_story_to_stage', 'project')),
      },
    },
    async (args) => userMessage(await promoteStoryText(deps, args), `Promote ${args.storyId} to ${args.stage}`),
  )

  server.registerPrompt(
    'fix_failed_deployment',
    {
      title: 'Fix a failed deployment',
      description: "A failed deployment's component errors and test failures, with the steps to fix, commit, and validate again.",
      argsSchema: {
        deploymentId: completable(Label.describe('The deployment id, from list_deployments'), complete('fix_failed_deployment', 'deploymentId')),
      },
    },
    async (args) => userMessage(await fixFailedDeploymentText(deps, args), `Fix deployment ${args.deploymentId}`),
  )
}

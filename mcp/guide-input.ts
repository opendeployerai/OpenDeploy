// What the Workflow_Guide and the prompts read from the Local_Database: the
// Agent_Access_Level of every Environment and Local_Project of a mode, and the
// Production_Stage of each project's pipeline (R6.7, R15.5 to R15.7, R21.5).
//
// Shared by the `get_workflow_guide` tool (mcp/tools/approvals.ts) and the
// prompts (mcp/prompts.ts), so both describe the same levels.
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import type { OrgSource } from '@/lib/config'
import type { OrgType, Storage } from '@/lib/storage/types'
import { type AgentAccessLevel, lowest } from './access/levels'
import { buildWorkflowGuide, type GuideAccess, type GuideAvailability, versionControlAvailable } from './prompts'
import { SERVICE_AREAS, type ServiceArea } from './tool'

/** The levels of every scope, with a missing level read as `off` (R6.7). */
export async function levelMaps(storage: Storage) {
  const [envLevels, projectLevels] = await Promise.all([storage.accessLevels.list('environment'), storage.accessLevels.list('project')])
  const env = new Map(envLevels.map((row) => [row.scopeId, row.level] as const))
  const project = new Map(projectLevels.map((row) => [row.scopeId, row.level] as const))
  return {
    env: (id: string): AgentAccessLevel => env.get(id) ?? 'off',
    project: (id: string): AgentAccessLevel => project.get(id) ?? 'off',
  }
}

export type AccessRows = {
  environments: { id: string; label: string; orgType: OrgType; level: AgentAccessLevel }[]
  projects: { id: string; label: string; level: AgentAccessLevel }[]
}

/** Active Environments of the mode in pipeline order, and the mode's Local_Projects, with their levels. Includes `off`. */
export async function readAccess(storage: Storage, mode: OrgSource): Promise<AccessRows> {
  const [envs, projects, levels] = await Promise.all([storage.environments.list(), storage.projects.list({ mode }), levelMaps(storage)])
  const environments = envs
    .filter((e) => e.mode === mode && e.removedAt === null)
    .sort((a, b) => a.position - b.position)
    .map((e) => ({ id: e.id, label: e.label, orgType: e.orgType, level: levels.env(e.id) }))
  return {
    environments,
    projects: projects.map((p) => ({ id: p.id, label: p.label, level: levels.project(p.id) })),
  }
}

/** The levels the guide lists; Production_Stages only when the pipeline flow is described. */
export async function guideAccess(storage: Storage, mode: OrgSource, withStages: boolean): Promise<GuideAccess> {
  const access = await readAccess(storage, mode)
  const productionStages: { project: string; stage: string; level: AgentAccessLevel }[] = []
  if (withStages) {
    const envById = new Map(access.environments.map((e) => [e.id, e] as const))
    for (const project of access.projects) {
      if (project.level === 'off') continue
      const pipeline = await storage.pipelines.get(project.id)
      // The Production_Stage is the stage without a destination (R2.1).
      const last = pipeline?.stages.find((s) => s.destinationStageId === null)
      const env = last ? envById.get(last.environmentId) : undefined
      if (!env) continue
      productionStages.push({ project: project.label, stage: env.label, level: lowest([project.level, env.level]) })
    }
  }
  return { environments: access.environments, projects: access.projects, productionStages }
}

/** The availability of every service area, read now. */
export function readAvailability(available: (area: ServiceArea) => boolean): GuideAvailability {
  return Object.fromEntries(SERVICE_AREAS.map((area) => [area, available(area)])) as Record<ServiceArea, boolean>
}

export type WorkflowGuideInput = {
  mode: OrgSource
  available: (area: ServiceArea) => boolean
  /** The Agent access settings screen address. */
  settingsAddress: string
}

/** Reads the settings, levels, and availability, and builds the Workflow_Guide. */
export async function workflowGuideFor(
  storage: Storage,
  input: WorkflowGuideInput,
): Promise<{ guide: string; agentAccess: boolean; versionControlFlow: boolean }> {
  const settings = await storage.agentSettings.get()
  const availability = readAvailability(input.available)
  const vc = versionControlAvailable(availability)
  const access: GuideAccess = settings.enabled ? await guideAccess(storage, input.mode, vc) : { environments: [], projects: [], productionStages: [] }
  const guide = buildWorkflowGuide(
    input.mode,
    { enabled: settings.enabled, elicitationApproval: settings.elicitationApproval, settingsAddress: input.settingsAddress },
    access,
    availability,
  )
  return { guide, agentAccess: settings.enabled, versionControlFlow: vc }
}

// Access control for MCP tool calls (R6, R9.5, R27.2).
//
// `loadTargetFacts` reads the Local_Database and resolves what a call names
// (labels, deployments, jobs, approvals, promotions, stories, stages,
// branches) to Environments and Local_Projects with their current
// Agent_Access_Levels. It reads the levels on every call, so a change takes
// effect on the next call without a restart (R6.3).
//
// `authorize` is pure: it applies the resolution rules and the decision
// table of the design to those facts. Only the MCP dispatch pipeline calls
// it; the in-app Deployment_Assistant never does, so Agent_Access and
// Agent_Access_Levels apply only to calls received through the MCP_Server
// (R27.2).
import { getConfig } from '@/lib/config'
import { getStorage } from '@/lib/storage'
import type {
  Deployment,
  Environment,
  LocalProject,
  OrgSourceMode,
  OrgType,
  Pipeline,
  Storage,
} from '@/lib/storage/types'
import type { ClientIdentity, TargetRef, ToolDescriptor, ToolTargets } from '../tool'
import { type AgentAccessLevel, lowest, rank, type ToolCategory } from './levels'
import { BRANCH_GUARDED_TOOLS, type BranchClass, classifyBranch } from './protected-branches'
import { type MigrationDenial, migrationToolGate } from './migration-gate'
import { type ScratchDenial, scratchToolGate } from './scratch-gate'

/** The two tools that answer while Agent_Access is off (R6.2). */
export const META_TOOL_NAMES: ReadonlySet<string> = new Set(['get_workflow_guide', 'get_agent_access'])

/** Tools that cancel; on a production target they keep the non-production row (R6.13). */
export const CANCEL_TOOL_NAMES: ReadonlySet<string> = new Set(['cancel_job', 'cancel_deployment'])

/** Path of the Agent access settings screen, named in `agent_access_off` (R6.2). */
export const AGENT_ACCESS_SETTINGS_PATH = '/settings/agent'

export type EnvironmentFact = {
  id: string
  label: string
  orgType: OrgType
  level: AgentAccessLevel
  /** `read` when the call only reads this Environment (a deployment source). Absent means `change`. */
  role?: 'read' | 'change'
}
export type ProjectFact = { id: string; label: string; level: AgentAccessLevel }

export type TargetFacts = {
  environments: EnvironmentFact[]
  projects: ProjectFact[]
  /** Set when the call would change a branch (R9.5). */
  branch?: { name: string; kind: BranchClass; inPromotion: boolean }
  /** True when the call promotes into, or cancels work for, a Production_Stage. */
  destinationIsProductionStage?: boolean
  /** Set when the call names the Designated_Dev_Hub or a scratch org; `scratchToolGate` decides it. */
  scratch?: ScratchFacts
}

/** The Dev Hub Environment and the named scratch org, read now (org-lifecycle R13.3 to R13.7). */
export type ScratchFacts = {
  /** Null when no Dev Hub is designated in this mode or it is not saved as an Environment. */
  devHub: EnvironmentFact | null
  scratchOrg?: { org: string; managed: boolean; environment: EnvironmentFact | null }
}

export type AuthorizeContext = {
  settings: { enabled: boolean }
  targets: TargetFacts
  client: ClientIdentity | null
  /** Address of the Agent access screen; defaults to AGENT_ACCESS_SETTINGS_PATH. */
  settingsAddress?: string
}

export type Denial =
  | { code: 'not_enabled'; errorCode: 'agent_access_off'; settingsAddress: string }
  | { code: 'not_found'; errorCode: 'not_found'; scope: 'environment' | 'project'; label: string }
  | {
      code: 'access_denied'
      errorCode: 'permission_denied'
      scope: 'environment' | 'project'
      label: string
      level: AgentAccessLevel
      needs: AgentAccessLevel
    }
  | { code: 'protected_branch'; errorCode: 'protected_branch'; branch: string }
  | Extract<ScratchDenial, { code: 'devhub_not_saved' | 'not_managed_scratch_org' }>
  | Extract<MigrationDenial, { code: 'production_migration_ui_only' }>

export type Decision =
  | { allow: true; effective: AgentAccessLevel; route: 'direct' | 'approval' }
  | { allow: false; denial: Denial }

/** True when the call changes a Production_Environment or promotes into a Production_Stage. */
export function touchesProduction(targets: TargetFacts): boolean {
  if (targets.destinationIsProductionStage === true) return true
  return targets.environments.some((env) => env.orgType === 'production' && env.role !== 'read')
}

/**
 * The level a call needs and how an allowed call proceeds, by the design's
 * decision table. Two cells go beyond the table, both failing closed:
 * a `read` tool whose readOnlyHint is false needs what a local write needs
 * (R6.8 allows only readOnlyHint tools at `read-only`), and an
 * `org-nonprod-write` tool other than the two cancels that reaches production
 * without `categoryFor` raising it is handled as `org-prod-write`, so a
 * production change is always an Approval_Gated_Action (R6.9, R6.10).
 */
export function requirementFor(
  tool: ToolDescriptor,
  targets: TargetFacts,
): { needs: AgentAccessLevel; route: 'direct' | 'approval' } {
  const category = effectiveCategory(tool)
  switch (category) {
    case 'meta':
      return { needs: 'off', route: 'direct' }
    case 'read':
      return tool.annotations.readOnlyHint
        ? { needs: 'read-only', route: 'direct' }
        : { needs: 'non-production', route: 'direct' }
    case 'write-local':
    case 'write-remote':
      return { needs: 'non-production', route: 'direct' }
    case 'org-nonprod-write':
      if (!touchesProduction(targets) || CANCEL_TOOL_NAMES.has(tool.name)) {
        return { needs: 'non-production', route: 'direct' }
      }
      return { needs: 'full-with-approval', route: 'approval' }
    case 'org-prod-validate':
      return { needs: 'full-with-approval', route: 'direct' }
    case 'org-prod-write':
      return { needs: 'full-with-approval', route: 'approval' }
    case 'scratch-org-write':
      // No Approval_Request, even for a scratch org (org-lifecycle R13.5); `scratchToolGate` decides these calls.
      return { needs: 'non-production', route: 'direct' }
    case 'data-nonprod-write':
      // Never an Approval_Request: a production target is refused (bulk-data-migration R14.4); `migrationToolGate` decides these calls.
      return { needs: 'non-production', route: 'direct' }
  }
}

/** `meta` is honored only for the two meta tools; any other tool marked `meta` is treated as `read`. */
function effectiveCategory(tool: ToolDescriptor): ToolCategory {
  if (tool.category === 'meta' && !META_TOOL_NAMES.has(tool.name)) return 'read'
  return tool.category
}

/** Applies the resolution rules (R6.2 to R6.13, R9.5) in the design's order. */
export function authorize(tool: ToolDescriptor, ctx: AuthorizeContext): Decision {
  const { environments, projects } = ctx.targets
  const isMeta = effectiveCategory(tool) === 'meta'

  // Rule 1: Agent_Access off answers only the meta tools (R6.2).
  if (!ctx.settings.enabled && !isMeta) {
    return deny({
      code: 'not_enabled',
      errorCode: 'agent_access_off',
      settingsAddress: ctx.settingsAddress ?? AGENT_ACCESS_SETTINGS_PATH,
    })
  }
  if (isMeta) return { allow: true, effective: lowest(allLevels(ctx.targets)), route: 'direct' }

  // Scratch org tools follow their own gate (org-lifecycle R13.3 to R13.7). A
  // `scratch-org-write` tool without scratch facts fails closed as `devhub_not_saved`.
  const category = effectiveCategory(tool)
  if (category === 'scratch-org-write' || ctx.targets.scratch) return authorizeScratch(tool, category, ctx)

  // Rule 2: a target at `off` looks absent, before any other denial (R6.7).
  const hiddenEnv = environments.find((env) => env.level === 'off')
  if (hiddenEnv) return deny({ code: 'not_found', errorCode: 'not_found', scope: 'environment', label: hiddenEnv.label })
  const hiddenProject = projects.find((project) => project.level === 'off')
  if (hiddenProject) {
    return deny({ code: 'not_found', errorCode: 'not_found', scope: 'project', label: hiddenProject.label })
  }

  // `start_migration_run` follows its own gate (bulk-data-migration R14.3, R14.4).
  if (category === 'data-nonprod-write') return authorizeMigrationRun(ctx.targets)

  // Rule 3: the lowest level of every named target governs (R6.6).
  const effective = lowest(allLevels(ctx.targets))

  // Rule 4: the decision table (R6.8 to R6.11, R6.13).
  const { needs, route } = requirementFor(tool, ctx.targets)
  if (rank(effective) < rank(needs)) {
    const env = environments.find((e) => e.level === effective)
    const denying = env
      ? { scope: 'environment' as const, label: env.label }
      : { scope: 'project' as const, label: projects.find((p) => p.level === effective)?.label ?? '' }
    return deny({ code: 'access_denied', errorCode: 'permission_denied', ...denying, level: effective, needs })
  }

  // Rule 5: the protected-branch guard, at every level (R9.5).
  const branch = ctx.targets.branch
  if (branch && BRANCH_GUARDED_TOOLS.has(tool.name) && branch.kind === 'environment-branch' && !branch.inPromotion) {
    return deny({ code: 'protected_branch', errorCode: 'protected_branch', branch: branch.name })
  }

  // Rule 6: an allowed Approval_Gated_Action goes through an Approval_Request (R6.10).
  return { allow: true, effective, route }
}

function authorizeScratch(tool: ToolDescriptor, category: ToolCategory, ctx: AuthorizeContext): Decision {
  const scratch = ctx.targets.scratch
  // Only a read tool with readOnlyHint reads at `read-only`; anything else needs what a write needs.
  const isRead = category === 'read' && tool.annotations.readOnlyHint
  const decision = scratchToolGate({
    settings: ctx.settings,
    category: isRead ? 'read' : 'scratch-org-write',
    devHub: scratch?.devHub ?? null,
    projects: ctx.targets.projects,
    scratchOrg: scratch?.scratchOrg,
    settingsAddress: ctx.settingsAddress,
  })
  return decision.allow ? decision : deny(decision.denial)
}

/**
 * A `data-nonprod-write` call: the Environment it only reads is the source
 * and the one it changes is the target. A call that names no target fails
 * closed as `permission_denied` at `off`; one that names no separate source
 * uses the target for both.
 */
function authorizeMigrationRun(targets: TargetFacts): Decision {
  const target = targets.environments.find((env) => env.role !== 'read')
  if (!target) {
    return deny({ code: 'access_denied', errorCode: 'permission_denied', scope: 'environment', label: 'target', level: 'off', needs: 'non-production' })
  }
  const source = targets.environments.find((env) => env.role === 'read') ?? target
  const decision = migrationToolGate({ tool: 'start_migration_run', source, target })
  if (decision.allow) return { allow: true, effective: lowest([source.level, target.level]), route: 'direct' }
  const { denial } = decision
  if (denial.code === 'production_migration_ui_only') return deny(denial)
  return deny({
    code: 'access_denied',
    errorCode: 'permission_denied',
    scope: denial.scope,
    label: denial.label,
    level: denial.level,
    needs: denial.needs,
  })
}

function allLevels(targets: TargetFacts): AgentAccessLevel[] {
  return [...targets.environments.map((e) => e.level), ...targets.projects.map((p) => p.level)]
}

function deny(denial: Denial): Decision {
  return { allow: false, denial }
}

// --- loadTargetFacts --------------------------------------------------------

/**
 * A named record that does not exist in the current mode. Environment and
 * project lookups list the labels the Agent may use, without the hidden ones
 * (R10.11, R6.7).
 */
export type TargetLookupFailure = {
  code: 'not_found'
  errorCode: 'not_found'
  scope: TargetRef['scope']
  /** The label or id as the call named it. */
  label: string
  validLabels?: string[]
}

export type LoadTargetFactsResult = { ok: true; facts: TargetFacts } | { ok: false; failure: TargetLookupFailure }

export type LoadTargetFactsDeps = {
  storage?: () => Storage
  mode?: () => OrgSourceMode
  classify?: (projectId: string, branch: string) => Promise<BranchClass>
}

/**
 * Resolves every TargetRef of the call to Environments and Local_Projects
 * with their levels, read from the Local_Database now (R6.3).
 *
 * A level with no stored row counts as `off`. R6.5 and R6.12 store a level
 * for every Environment and Local_Project while Agent_Access is on, so a
 * missing row means the fill has not run yet; hiding the target is the safe
 * reading. Removed Environments named directly are unknown; reached through
 * a deployment, job, approval, or promotion they are skipped, because their
 * org can no longer be changed and their history stays readable.
 */
export async function loadTargetFacts<I>(
  tool: ToolTargets<I>,
  input: I,
  deps: LoadTargetFactsDeps = {},
): Promise<LoadTargetFactsResult> {
  const storage = (deps.storage ?? getStorage)()
  const mode = (deps.mode ?? (() => getConfig().orgSource))()
  const classify = deps.classify ?? ((projectId, branch) => classifyBranch(projectId, branch, { storage: () => storage }))
  const loader = new FactLoader(storage, mode, classify)
  try {
    for (const ref of tool.targets(input)) await loader.add(ref)
  } catch (error) {
    if (error instanceof LookupError) return { ok: false, failure: error.failure }
    throw error
  }
  return { ok: true, facts: loader.facts() }
}

class LookupError extends Error {
  constructor(readonly failure: TargetLookupFailure) {
    super(`${failure.scope} not found: ${failure.label}`)
  }
}

class FactLoader {
  private readonly envs = new Map<string, EnvironmentFact>()
  private readonly projects = new Map<string, ProjectFact>()
  private branch: TargetFacts['branch']
  private productionStage = false
  private scratch: ScratchFacts | undefined
  private envList: Environment[] | null = null
  private projectList: LocalProject[] | null = null

  constructor(
    private readonly storage: Storage,
    private readonly mode: OrgSourceMode,
    private readonly classify: (projectId: string, branch: string) => Promise<BranchClass>,
  ) {}

  facts(): TargetFacts {
    const facts: TargetFacts = { environments: [...this.envs.values()], projects: [...this.projects.values()] }
    if (this.branch) facts.branch = this.branch
    if (this.productionStage) facts.destinationIsProductionStage = true
    if (this.scratch) facts.scratch = this.scratch
    return facts
  }

  async add(ref: TargetRef): Promise<void> {
    switch (ref.scope) {
      case 'environment':
        return this.addEnvironment(await this.environmentByLabel(ref.label), ref.role ?? 'change')
      case 'project':
        return this.addProject(await this.projectByLabel(ref.label))
      case 'deployment':
        return this.addDeployment(await this.deployment(ref.id, 'deployment'))
      case 'job':
        return this.addJob(ref.id)
      case 'approval':
        return this.addApproval(ref.id)
      case 'promotion': {
        const project = await this.projectByLabel(ref.project)
        await this.addProject(project)
        return this.addPromotion(project.id, ref.id, 'promotion')
      }
      case 'story': {
        const project = await this.projectByLabel(ref.project)
        await this.addProject(project)
        const story = await this.storage.userStories.get(project.id, ref.id)
        if (!story) throw notFound('story', ref.id)
        return
      }
      case 'stage': {
        const project = await this.projectByLabel(ref.project)
        await this.addProject(project)
        return this.addStage(project.id, ref.stage)
      }
      case 'branch': {
        const project = await this.projectByLabel(ref.project)
        await this.addProject(project)
        const kind = await this.classify(project.id, ref.name)
        // Agent tool calls never run inside a Promotion; the Promotion_Runner
        // changes Environment_Branches itself (R9.5).
        if (!this.branch || (kind === 'environment-branch' && this.branch.kind !== 'environment-branch')) {
          this.branch = { name: ref.name, kind, inPromotion: false }
        }
        return
      }
      case 'dev_hub':
        await this.addDevHub()
        return
      case 'scratch_org':
        return this.addScratchOrg(ref.org)
      case 'migration_plan': {
        const plan = await this.storage.migrationPlans.get(ref.id)
        if (!plan || plan.mode !== this.mode) throw notFound('migration_plan', ref.id)
        return this.addMigrationPair(plan, ref.targetRole ?? 'read')
      }
      case 'migration_run': {
        const run = await this.storage.migrationRuns.get(ref.id)
        if (!run || run.mode !== this.mode) throw notFound('migration_run', ref.id)
        return this.addMigrationPair(run, 'read')
      }
      case 'data_comparison': {
        const comparison = await this.storage.dataComparisons.get(ref.id)
        if (!comparison || comparison.mode !== this.mode) throw notFound('data_comparison', ref.id)
        return this.addMigrationPair(comparison, 'read')
      }
    }
  }

  /**
   * The source and target Environments of a Data_Migrator record
   * (bulk-data-migration R14.2, R14.3). The source is only read. A removed
   * Environment is skipped, so the record's history stays readable; the
   * DataMigrationService refuses to start work with it (R13.1).
   */
  private async addMigrationPair(record: { sourceEnvId: string; targetEnvId: string }, targetRole: 'read' | 'change'): Promise<void> {
    await this.addEnvironmentById(record.sourceEnvId, 'read')
    await this.addEnvironmentById(record.targetEnvId, targetRole)
  }

  // --- Dev Hub and scratch orgs (org-lifecycle R13.3 to R13.7) ---

  /** Reads the Designated_Dev_Hub of this mode and its saved Environment, once per call. */
  private async addDevHub(): Promise<ScratchFacts> {
    if (this.scratch) return this.scratch
    const designation = await this.storage.devHubs.get(this.mode)
    const env = designation ? (await this.environments()).find((e) => e.username === designation.username) : undefined
    this.scratch = { devHub: env ? await this.environmentFact(env) : null }
    return this.scratch
  }

  /**
   * Resolves a scratch org by username or alias. It is a Managed_Scratch_Org
   * when this mode has a record of it that is not deleted; its Environment is
   * the saved Environment with its username, when there is one.
   */
  private async addScratchOrg(org: string): Promise<void> {
    const scratch = await this.addDevHub()
    const managed = (await this.storage.managedScratchOrgs.list(this.mode)).find(
      (record) => record.deletedAt === null && (record.username === org || record.alias === org),
    )
    const username = managed?.username ?? org
    const env = (await this.environments()).find((e) => e.username === username)
    scratch.scratchOrg = { org, managed: managed !== undefined, environment: env ? await this.environmentFact(env) : null }
  }

  private async environmentFact(env: Environment): Promise<EnvironmentFact> {
    return { id: env.id, label: env.label, orgType: env.orgType, level: await this.level('environment', env.id) }
  }

  // --- Environments and projects ---

  private async environments(): Promise<Environment[]> {
    this.envList ??= (await this.storage.environments.list()).filter(
      (env) => env.mode === this.mode && env.removedAt === null,
    )
    return this.envList
  }

  private async localProjects(): Promise<LocalProject[]> {
    this.projectList ??= await this.storage.projects.list({ mode: this.mode })
    return this.projectList
  }

  private async environmentByLabel(label: string): Promise<Environment> {
    const envs = await this.environments()
    const env = envs.find((e) => e.label === label) ?? envs.find((e) => e.id === label)
    if (env) return env
    throw notFound('environment', label, await this.visibleLabels('environment', envs))
  }

  private async projectByLabel(label: string): Promise<LocalProject> {
    const projects = await this.localProjects()
    const project = projects.find((p) => p.label === label) ?? projects.find((p) => p.id === label)
    if (project) return project
    throw notFound('project', label, await this.visibleLabels('project', projects))
  }

  /** Labels of the records whose level is not `off`, so a hidden one is never listed (R6.7). */
  private async visibleLabels(
    scope: 'environment' | 'project',
    records: readonly { id: string; label: string }[],
  ): Promise<string[]> {
    const levels = new Map(
      (await this.storage.accessLevels.list(scope)).map((row) => [row.scopeId, row.level] as const),
    )
    return records.filter((r) => (levels.get(r.id) ?? 'off') !== 'off').map((r) => r.label)
  }

  private async level(scope: 'environment' | 'project', id: string): Promise<AgentAccessLevel> {
    return (await this.storage.accessLevels.get(scope, id)) ?? 'off'
  }

  private async addEnvironment(env: Environment, role: 'read' | 'change'): Promise<void> {
    const existing = this.envs.get(env.id)
    if (existing) {
      // A call that both reads and changes an Environment changes it.
      if (role === 'change') delete existing.role
      return
    }
    const fact: EnvironmentFact = {
      id: env.id,
      label: env.label,
      orgType: env.orgType,
      level: await this.level('environment', env.id),
    }
    if (role === 'read') fact.role = 'read'
    this.envs.set(env.id, fact)
  }

  /** Adds an Environment reached through another record; a removed or unknown one is skipped. */
  private async addEnvironmentById(id: string, role: 'read' | 'change'): Promise<void> {
    const env = (await this.environments()).find((e) => e.id === id)
    if (env) await this.addEnvironment(env, role)
  }

  private async addProject(project: LocalProject): Promise<void> {
    if (this.projects.has(project.id)) return
    this.projects.set(project.id, {
      id: project.id,
      label: project.label,
      level: await this.level('project', project.id),
    })
  }

  private async addProjectById(id: string, scope: TargetRef['scope'], label: string): Promise<LocalProject> {
    const project = (await this.localProjects()).find((p) => p.id === id)
    if (!project) throw notFound(scope, label)
    await this.addProject(project)
    return project
  }

  // --- Records that resolve to Environments and projects ---

  private async deployment(id: string, scope: TargetRef['scope'], label = id): Promise<Deployment> {
    const deployment = await this.storage.deployments.get(id)
    if (!deployment || deployment.mode !== this.mode) throw notFound(scope, label)
    return deployment
  }

  private async addDeployment(deployment: Deployment): Promise<void> {
    await this.addEnvironmentById(deployment.targetEnvId, 'change')
    const source = deployment.source
    if (source.kind === 'org') {
      await this.addEnvironmentById(deployment.sourceEnvId, 'read')
    } else {
      // For project and promotion sources, sourceEnvId only records the last
      // retrieve Environment for display; the files come from the project.
      await this.addProjectById(source.projectId, 'deployment', deployment.id)
    }
  }

  private async addJob(id: string): Promise<void> {
    const job = await this.storage.agentJobs.get(id)
    if (!job || job.mode !== this.mode) throw notFound('job', id)
    if (job.projectId) await this.addProjectById(job.projectId, 'job', id)
    if (job.promotionId && job.projectId) await this.addPromotion(job.projectId, job.promotionId, 'job', id)
    if (job.deploymentId) {
      const deployment = await this.storage.deployments.get(job.deploymentId)
      if (deployment && deployment.mode === this.mode) await this.addDeployment(deployment)
    }
  }

  private async addApproval(id: string): Promise<void> {
    const approval = await this.storage.approvals.get(id)
    if (!approval) throw notFound('approval', id)
    const { binding } = approval
    const deployment = await this.storage.deployments.get(binding.deploymentId)
    if (deployment && deployment.mode !== this.mode) throw notFound('approval', id)
    // The bound target stays a target even when the deployment is gone.
    await this.addEnvironmentById(binding.targetEnvironmentId, 'change')
    if (deployment) await this.addDeployment(deployment)
    if (binding.promotion) {
      await this.addProjectById(binding.promotion.projectId, 'approval', id)
      await this.addPromotion(binding.promotion.projectId, binding.promotion.promotionId, 'approval', id)
    }
  }

  private async addPromotion(
    projectId: string,
    promotionId: string,
    scope: TargetRef['scope'],
    label = promotionId,
  ): Promise<void> {
    const promotion = await this.storage.promotions.get(projectId, promotionId)
    if (!promotion) throw notFound(scope, label)
    const pipeline = await this.storage.pipelines.get(projectId)
    const stage = pipeline?.stages.find((s) => s.id === promotion.destStageId)
    if (pipeline && stage) await this.addDestinationStage(pipeline, stage)
  }

  private async addStage(projectId: string, name: string): Promise<void> {
    const pipeline = await this.storage.pipelines.get(projectId)
    if (!pipeline) throw notFound('stage', name)
    const envs = await this.environments()
    const stage =
      pipeline.stages.find((s) => s.id === name) ??
      pipeline.stages.find((s) => s.envBranch === name) ??
      pipeline.stages.find((s) => envs.find((e) => e.id === s.environmentId)?.label === name)
    if (!stage) throw notFound('stage', name)
    await this.addDestinationStage(pipeline, stage)
  }

  /** The stage without a destination is the Production_Stage (pipeline-project-ux-and-org-tracking R2.1). */
  private async addDestinationStage(pipeline: Pipeline, stage: Pipeline['stages'][number]): Promise<void> {
    if (stage.destinationStageId === null) this.productionStage = true
    await this.addEnvironmentById(stage.environmentId, 'change')
  }
}

function notFound(scope: TargetRef['scope'], label: string, validLabels?: string[]): LookupError {
  const failure: TargetLookupFailure = { code: 'not_found', errorCode: 'not_found', scope, label }
  if (validLabels) failure.validLabels = validLabels
  return new LookupError(failure)
}

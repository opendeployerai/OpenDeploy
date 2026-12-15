// The domain services MCP tools call (R4.1).
//
// The MCP_Server calls the same services, Storage_Interface, CLI_Runner, and
// Git_Runner as the Web_App and keeps no copy of OpenDeployer data. Handlers
// reach them only through `ctx.services`, so tests pass fakes.
//
// `projects`, `stories`, `pipelines`, and `promotions` are `null` while
// `serviceAvailable` reports their area missing (R17.5), so a handler that
// runs anyway cannot reach an unwired service.
//
// Nothing here imports `lib/api/*` or `next/*` (cli/build.test.ts).
import * as finder from '@/lib/changes/finder'
import { getDataMigrationService, type DataMigrationService } from '@/lib/data-migration/service'
import { getDeploymentService, type DeploymentService } from '@/lib/deployments/service'
import { getOrgRegistry, type OrgRegistry } from '@/lib/environments/registry'
import * as repo from '@/lib/git/repo'
import { defaultHistoryTracker } from '@/lib/org-history/history-sides'
import { getOrgLifecycleService, type OrgLifecycleService } from '@/lib/orgs/service'
import { getPipelineService, type PipelineService } from '@/lib/pipeline/pipelines'
import { getPromotionRunner, type PromotionRunner } from '@/lib/pipeline/promotion-runner'
import { createRunRecorder, type RunRecorder } from '@/lib/pipeline/runs'
import { getStoryService, type StoryService } from '@/lib/pipeline/stories'
import { createLocalChangesService, type LocalChangesService } from '@/lib/projects/local-changes'
import { getProjectRegistry, type ProjectRegistry } from '@/lib/projects/registry'
import { getProjectRetrieveService, type ProjectRetrieveService } from '@/lib/projects/retrieve'
import type { HistoryTracker } from '@/lib/salesforce/compare'
import { getStorage, type Storage } from '@/lib/storage'
import { createBindingCapture, defaultBindingCaptureDeps } from './approvals/binding'
import { installApprovalRecheckHook } from './approvals/recheck-hook'
import { createApprovalService, type ApprovalService } from './approvals/service'
import { serviceAvailable } from './availability'
import { createAgentJobService, type AgentJobService } from './jobs/service'

/** The Change_Finder functions. */
export type ChangeFinder = Pick<typeof finder, 'listChanges' | 'resolveSelection'>

/** The `lib/git/repo.ts` functions; every Git call goes through the Git_Runner (R9.6). */
export type RepoFunctions = Pick<
  typeof repo,
  | 'listBranches'
  | 'readStatus'
  | 'diffFile'
  | 'diffRefs'
  | 'listRemotes'
  | 'stage'
  | 'unstage'
  | 'commit'
  | 'createBranch'
  | 'switchBranch'
  | 'fetch'
  | 'pull'
  | 'push'
>

export type McpClock = { now(): Date }

export type McpServices = {
  deployments: DeploymentService
  registry: OrgRegistry
  finder: ChangeFinder
  /** Null while the `projects` area is missing. */
  projects: ProjectRegistry | null
  retrieve: ProjectRetrieveService
  localChanges: LocalChangesService
  repo: RepoFunctions
  /** Null while the `pipeline` area is missing. */
  stories: StoryService | null
  /** Null while the `pipeline` area is missing. */
  pipelines: PipelineService | null
  /** Null while the `pipeline` area is missing. */
  promotions: PromotionRunner | null
  runs: RunRecorder
  approvals: ApprovalService
  /** Agent_Jobs: start, view, wait, cancel, and the stale sweep (R16). */
  jobs: AgentJobService
  storage: Storage
  clock: McpClock
  /**
   * The Org_Tracker the comparison tools read tracked history through (R14.1).
   * Absent in fakes, which then compare live.
   */
  orgTracker?: () => Promise<HistoryTracker>
  /**
   * The Org_Lifecycle_Manager the scratch org tools call, the same service the
   * Orgs_Screen uses (org-lifecycle R13.2). Absent in fakes; the tools then use
   * the process-wide service.
   */
  orgs?: OrgLifecycleService
  /**
   * The Data_Migrator the migration tools call, the same service the
   * Data_Migration_Screen uses (bulk-data-migration R14.1). Absent in fakes;
   * the tools then build one over `storage`.
   */
  dataMigration?: DataMigrationService
}

/** The members `null` stands in for while their area is missing. */
type GatedMember = 'projects' | 'stories' | 'pipelines' | 'promotions'

/** Every service wired, before the availability gate. */
export type WiredMcpServices = { [K in keyof McpServices]: K extends GatedMember ? NonNullable<McpServices[K]> : McpServices[K] }

/** Builds the process-wide services. Called once per process by `getMcpServices`. */
export function createWiredMcpServices(): WiredMcpServices {
  const approvals = createApprovalService({
    storage: getStorage,
    now: () => Date.now(),
    capture: createBindingCapture(defaultBindingCaptureDeps()),
  })
  // Domain-service changes made in this process re-check pending approvals (R7.12, R7.16).
  installApprovalRecheckHook(approvals)
  const deployments = getDeploymentService()
  const promotions = getPromotionRunner()
  return {
    deployments,
    registry: getOrgRegistry(),
    finder: { listChanges: finder.listChanges, resolveSelection: finder.resolveSelection },
    projects: getProjectRegistry(),
    retrieve: getProjectRetrieveService(),
    localChanges: createLocalChangesService(),
    repo: {
      listBranches: repo.listBranches,
      readStatus: repo.readStatus,
      diffFile: repo.diffFile,
      diffRefs: repo.diffRefs,
      listRemotes: repo.listRemotes,
      stage: repo.stage,
      unstage: repo.unstage,
      commit: repo.commit,
      createBranch: repo.createBranch,
      switchBranch: repo.switchBranch,
      fetch: repo.fetch,
      pull: repo.pull,
      push: repo.push,
    },
    stories: getStoryService(),
    pipelines: getPipelineService(),
    promotions,
    runs: createRunRecorder(),
    approvals,
    // `cancel_job` goes through the same cancels as the screens (R16.10).
    jobs: createAgentJobService({
      storage: getStorage,
      cancelDeployment: (id) => deployments.cancel(id),
      cancelValidation: (id) => deployments.cancelValidation(id),
      cancelPromotion: (projectId, promotionId) => promotions.cancel(projectId, promotionId),
    }),
    storage: getStorage(),
    clock: { now: () => new Date() },
    orgTracker: defaultHistoryTracker,
    orgs: getOrgLifecycleService(),
    dataMigration: getDataMigrationService(),
  }
}

/** Applies `serviceAvailable`: a missing area's services become `null` (R17.5). */
export function gateServices(wired: WiredMcpServices, available: (area: 'projects' | 'pipeline') => boolean = serviceAvailable): McpServices {
  const projects = available('projects')
  const pipeline = available('pipeline')
  return {
    ...wired,
    projects: projects ? wired.projects : null,
    stories: pipeline ? wired.stories : null,
    pipelines: pipeline ? wired.pipelines : null,
    promotions: pipeline ? wired.promotions : null,
  }
}

const holder = globalThis as typeof globalThis & { __opendeployMcpServices?: WiredMcpServices }

/**
 * The domain services for this process. The services are built once; the
 * availability gate is applied on every call, so a test that switches an
 * area off sees `null` on its next call.
 */
export function getMcpServices(): McpServices {
  holder.__opendeployMcpServices ??= createWiredMcpServices()
  return gateServices(holder.__opendeployMcpServices)
}

/** Test helper: forget the cached services. */
export function resetMcpServicesForTests(): void {
  delete holder.__opendeployMcpServices
}

/**
 * Test helper: make `getMcpServices()` (and so the tools, the background
 * sweeps, and the approval routes) use `wired`, for example with a job service
 * that mints deterministic ids. `null` forgets them, like `resetMcpServicesForTests`.
 */
export function setMcpServicesForTests(wired: WiredMcpServices | null): void {
  if (wired === null) delete holder.__opendeployMcpServices
  else holder.__opendeployMcpServices = wired
}

// Per-tool contract tests (task 18.2; R10.2, R10.5, R10.6, R10.8 to R10.10, R28.2).
//
// Loops over the registered catalog through a real MCP_Client (the in-process
// harness, sample mode, seeded sample world). For each tool:
//
// - the advertised inputSchema and outputSchema compile with the SDK's own
//   validator (AjvJsonSchemaValidator, what an MCP_Client runs);
// - the four advertised annotations equal the design's catalog table;
// - the description states what the tool changes (R10.5);
// - a valid fixture input answers with structuredContent that validates
//   against the success branch and the whole advertised outputSchema;
// - each documented failure input (invalid_input, not_found,
//   permission_denied, not_available) answers with that Error_Code and
//   structuredContent that validates against the error branch.
//
// Fixtures run in the order of FIXTURES, against one shared world: a fixture
// may build what it needs (a validated deployment, an Approval_Request, a
// branch). A catalog tool without a fixture fails the test. The Git-backed
// tools need Git for the seeded sample project; without Git their cases are
// skipped with that reason.
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { SAMPLE_PROJECT_LABEL, SAMPLE_STORIES } from '@/lib/pipeline/sample'
import { SAMPLE_RUN_DURATION_MS } from '@/lib/salesforce/sample-gateway'
import { putSimulatedOrg, SAMPLE_DEV_HUB_USERNAME } from '@/lib/salesforce/sample-orgs'

import { resetServiceAvailabilityForTests, setServiceAvailabilityForTests } from '../availability'
import { JOB_STALE_MESSAGE } from '../jobs/fold'
import { createTestHarness, type Json, type TestHarness, type ToolAnswer } from '../testing/harness'
import { ANNOTATION_KEYS, type AnyToolDefinition } from '../tool'
import { annotationsOf, CATALOG_TABLE } from './catalog-table'
import { TOOL_CATALOG } from './index'

vi.mock('@/lib/salesforce/cli-runner', async (orig) => (await import('@/mcp/testing/runner-spies')).spyCliRunnerModule(await orig()))
vi.mock('@/lib/git/runner', async (orig) => (await import('@/mcp/testing/runner-spies')).spyGitRunnerModule(await orig()))

const TIMEOUT = 300_000
const RUN = SAMPLE_RUN_DURATION_MS + 5_000
const PROJECT = SAMPLE_PROJECT_LABEL
const UNKNOWN_DEPLOYMENT = '00000000-0000-4000-8000-00000000ffff'
const UNKNOWN_PROJECT = 'No such project'
const UNKNOWN_ENV = 'No such environment'

const HAS_GIT = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

/** What R10.5 says a mutating tool's description names as changed (and the equivalent words the descriptions use). */
const CHANGE_TARGETS = /Local_Database|project files|project registry|local disk|Git_Repository|local repository|Remote|\borg\b/
const APPROVAL_STATEMENT = /\b(Can|Cannot) start an Approval_Request\b/

// --- The shared world --------------------------------------------------------------

let h: TestHarness
let advertised: Map<string, Tool>

/** Memoized world pieces, built on first use by the fixtures that need them. */
const memo = new Map<string, Promise<unknown>>()
function once<T>(key: string, make: () => Promise<T>): Promise<T> {
  let value = memo.get(key) as Promise<T> | undefined
  if (!value) {
    value = make()
    memo.set(key, value)
  }
  return value
}

function okValue(answer: ToolAnswer, what: string): Json {
  if (!answer.ok) throw new Error(`${what} failed: ${answer.errorCode} ${answer.message}`)
  return answer.value
}

/** Non-deleted Changes in Dev. */
const devChanges = () =>
  once('devChanges', async () => {
    const value = okValue(await h.callTool('list_changes', { environment: 'Dev' }), 'list_changes Dev')
    return (value.items as Json[]).filter((c) => c.kind !== 'deleted').map((c) => c.id as string)
  })

let deploymentCount = 0
/** A draft from Dev with two selected Changes. */
async function draft(target: string): Promise<string> {
  const created = okValue(
    await h.callTool('create_deployment', { name: `Contract ${++deploymentCount}`, target, source: { environment: 'Dev' } }),
    'create_deployment',
  )
  const deploymentId = created.deploymentId as string
  okValue(await h.callTool('select_changes', { deploymentId, changeIds: (await devChanges()).slice(0, 2) }), 'select_changes')
  return deploymentId
}

/** A draft with a finished, successful validation; returns its id and the validation job id. */
async function validated(target: string): Promise<{ deploymentId: string; jobId: string }> {
  const deploymentId = await draft(target)
  const validation = okValue(await h.callTool('validate_deployment', { deploymentId }), 'validate_deployment')
  await h.advance(RUN)
  return { deploymentId, jobId: validation.jobId as string }
}

const worldDeployment = () => once('worldDeployment', () => validated('QA'))

/** A pending Approval_Request for a production deploy, from this client. */
const pendingApproval = () =>
  once('pendingApproval', async () => {
    const { deploymentId } = await validated('Production')
    const deployed = okValue(await h.callTool('deploy', { deploymentId }), 'deploy to Production')
    return deployed.approval.id as string
  })

/** The sample Change of the second sample story (US-0002), which the Main_Branch does not hold. */
const SECOND_STORY_CHANGE = SAMPLE_STORIES[1].changeIds[0]
/** The story the create_user_story fixture makes: the next id after the seeded sample stories. */
const CREATED_STORY = `US-${String(SAMPLE_STORIES.length + 1).padStart(4, '0')}`

async function projectRoot(): Promise<string> {
  const project = await h.storage.projects.get(h.projectId!)
  return project!.root
}

/**
 * Moves the fake clock, and waits real time for the Git work a promotion does,
 * until the job leaves `running` (about a minute of real time at most).
 */
async function settleJob(jobId: string): Promise<Json> {
  let view: Json = {}
  for (let i = 0; i < 120; i++) {
    view = okValue(await h.callTool('get_job', { jobId }), 'get_job').job as Json
    if (view.status !== 'running' && !fakeStale(view)) return view
    await h.advance(RUN)
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`job ${jobId} is still running: ${JSON.stringify(view)}`)
}

/**
 * A job folded `failed` as stale while its run is still in flight here. The
 * heartbeat renews every 5 s of real time, but settleJob moves the fake clock
 * by RUN every 0.5 s, so a start that is slow on a loaded machine (still in the
 * `starting` phase, nothing linked yet) passes JOB_STALE_MS of fake time and
 * reads as stopped. The process is this one and is alive, so keep waiting:
 * once the run links its Pipeline_Run, the fold follows that instead.
 */
function fakeStale(view: Json): boolean {
  const error = view.error as Json | null
  return view.status === 'failed' && typeof error?.message === 'string' && error.message.includes(JOB_STALE_MESSAGE)
}

const SETTLED_PROMOTION = ['completed', 'failed', 'canceled', 'conflict', 'blocked_merge']

/** Like settleJob, until no promotion of the sample project is in progress. */
async function settlePromotions(): Promise<void> {
  let active: string[] = []
  for (let i = 0; i < 120; i++) {
    const promotions = await h.storage.promotions.list(h.projectId!)
    active = promotions.filter((p) => !SETTLED_PROMOTION.includes(p.state)).map((p) => `${p.id}:${p.state}`)
    if (active.length === 0) return
    await h.advance(RUN)
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`promotions still in progress: ${active.join(', ')}`)
}

/**
 * Calls a tool, waiting while a finishing job still holds the Project_Lock (project_busy).
 *
 * Each refused retry is still an accepted mutating call for the per-session
 * limiter (30 a minute), and the fake clock does not move while we wait, so on
 * a loaded machine the retries alone can fill the window. A `rate_limited`
 * from the mutation limit then moves the fake clock past the window, as the
 * fixtures do between tools, and the wait goes on.
 */
async function callWhenFree(name: string, args: Json): Promise<ToolAnswer> {
  let answer = await h.callTool(name, args)
  for (let i = 0; i < 40 && !answer.ok; i++) {
    if (answer.errorCode === 'rate_limited' && answer.error.details.limit === 'mutations') {
      await h.advance(((answer.error.details.retryAfterSeconds as number) + 1) * 1000)
    } else if (answer.errorCode === 'project_busy') {
      await new Promise((resolve) => setTimeout(resolve, 500))
    } else {
      break
    }
    answer = await h.callTool(name, args)
  }
  return answer
}

/** Git in the sample project, outside the tools (the Local_User's own commands). */
async function git(args: string[]): Promise<string> {
  return execFileSync('git', ['-c', 'user.name=Contract Test', '-c', 'user.email=contract@opendeploy.local', ...args], {
    cwd: await projectRoot(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

/**
 * A promotion in the `conflict` state whose conflict the Local_User has since
 * resolved on the Feature_Branch, so retry_promotion can go on: a new story
 * adds OpportunityStageHandler.cls from Dev while the QA Environment_Branch
 * (`int`, which holds it from the US-0001 promotion) gets a different version.
 */
async function resolvedConflict(): Promise<string> {
  await settlePromotions()
  const story = okValue(await callWhenFree('create_user_story', { project: PROJECT, title: 'Contract conflict story' }), 'create_user_story')
  const storyId = story.storyId as string
  const change = 'ApexClass:OpportunityStageHandler'
  okValue(
    await callWhenFree('commit_to_user_story', { project: PROJECT, storyId, changes: [change], environment: 'Dev', message: 'Conflicting change' }),
    'commit_to_user_story',
  )
  const back = await git(['branch', '--show-current'])
  const file = (await git(['ls-tree', '-r', '--name-only', 'int'])).split(/\r?\n/).find((f) => f.endsWith('OpportunityStageHandler.cls'))
  if (!file) throw new Error('int does not hold OpportunityStageHandler.cls')
  await git(['switch', 'int'])
  await writeFile(path.join(await projectRoot(), file), 'public class OpportunityStageHandler { /* edited on int */ }\n')
  await git(['commit', '-am', 'Edit on int'])
  await git(['push', 'origin', 'int'])
  await git(['switch', back])

  await h.advance(61_000)
  const promoted = await callWhenFree('promote_user_stories', { project: PROJECT, stories: [storyId], destination: 'QA' })
  // The conflict comes back on the call when the merge finishes inside the start
  // window (START_RACE_MS of real time); on a loaded machine it can finish later,
  // and then the job reports the same merge_conflict when it settles.
  let promotionId: string | null = null
  if (!promoted.ok && promoted.errorCode === 'merge_conflict') {
    promotionId = promoted.error.details.promotionId as string
  } else if (promoted.ok && promoted.value.status === 'running') {
    const settled = await settleJob(promoted.value.jobId as string)
    const error = settled.error as Json | null
    if (error?.errorCode !== 'merge_conflict') throw new Error(`expected the job to fail with merge_conflict: ${JSON.stringify(settled)}`)
    promotionId = settled.promotionId as string
  } else {
    throw new Error(`expected merge_conflict: ${JSON.stringify(promoted.raw.structuredContent)}`)
  }
  const state = (await h.storage.promotions.get(h.projectId!, promotionId))?.state
  if (state !== 'conflict') throw new Error(`expected a promotion in conflict, got ${state}`)

  // The Local_User resolves it on the Feature_Branch, keeping the story's version.
  await git(['switch', `feature/${storyId}`])
  await git(['merge', '-X', 'ours', '--no-edit', 'int'])
  await git(['push', 'origin', `feature/${storyId}`])
  await git(['switch', back])
  return promotionId
}

const promotion = () =>
  once('promotion', async () => {
    const out = okValue(await h.callTool('promote_user_stories', { project: PROJECT, stories: ['US-0001'], destination: 'QA' }), 'promote')
    // promotionId is linked once the runner has started the promotion, which can
    // be after the start window on a loaded machine; the settled job holds it.
    const settled = await settleJob(out.jobId as string)
    const promotionId = out.promotionId ?? settled.promotionId
    if (typeof promotionId !== 'string') throw new Error(`the US-0001 promotion job ended without a promotion: ${JSON.stringify(settled)}`)
    return promotionId
  })

// --- Fixtures ---------------------------------------------------------------------

type Fixture = {
  /** Needs the seeded Git sample project. */
  git?: true
  /** Builds what the call needs and returns valid arguments; the call must succeed. */
  valid: () => Promise<Json>
  /** Arguments that name an unknown label or id. */
  notFound?: () => Promise<Json> | Json
  /**
   * permission_denied: the valid arguments with every Environment and project lowered to read-only.
   * Defaults to true for mutating tools. `false` needs a reason: the tool names no target to lower.
   */
  denied?: boolean | { reason: string }
  /** Overrides the derived invalid_input arguments. */
  invalid?: Json
}

const FIXTURES: Record<string, Fixture> = {
  // Environments and deployments.
  list_environments: { valid: async () => ({}) },
  list_changes: { valid: async () => ({ environment: 'Dev' }), notFound: () => ({ environment: UNKNOWN_ENV }) },
  get_tracking_status: { valid: async () => ({ environment: 'Dev' }), notFound: () => ({ environment: UNKNOWN_ENV }) },
  list_deployments: { valid: async () => ({}) },
  get_deployment: {
    valid: async () => ({ deploymentId: (await worldDeployment()).deploymentId }),
    notFound: () => ({ deploymentId: UNKNOWN_DEPLOYMENT }),
  },
  create_deployment: {
    valid: async () => ({ name: 'Contract create', target: 'QA', source: { environment: 'Dev' } }),
    notFound: () => ({ name: 'Contract create', target: UNKNOWN_ENV, source: { environment: 'Dev' } }),
  },
  select_changes: {
    valid: async () => {
      const created = okValue(await h.callTool('create_deployment', { name: 'Contract select', target: 'QA', source: { environment: 'Dev' } }), 'create')
      return { deploymentId: created.deploymentId, changeIds: (await devChanges()).slice(0, 1) }
    },
    notFound: async () => ({ deploymentId: UNKNOWN_DEPLOYMENT, changeIds: (await devChanges()).slice(0, 1) }),
  },
  validate_deployment: {
    valid: async () => ({ deploymentId: await draft('QA'), testLevel: 'NoTestRun' }),
    notFound: () => ({ deploymentId: UNKNOWN_DEPLOYMENT }),
  },
  deploy: {
    valid: async () => ({ deploymentId: (await validated('QA')).deploymentId }),
    notFound: () => ({ deploymentId: UNKNOWN_DEPLOYMENT }),
  },
  cancel_deployment: {
    valid: async () => {
      const { deploymentId } = await validated('UAT')
      okValue(await h.callTool('deploy', { deploymentId }), 'deploy to UAT')
      return { deploymentId }
    },
    notFound: () => ({ deploymentId: UNKNOWN_DEPLOYMENT }),
  },
  compare_deployment: {
    valid: async () => ({ deploymentId: await draft('QA') }),
    notFound: () => ({ deploymentId: UNKNOWN_DEPLOYMENT }),
  },
  get_change_diff: {
    valid: async () => {
      const deploymentId = await draft('QA')
      const compared = okValue(await h.callTool('compare_deployment', { deploymentId }), 'compare_deployment')
      await settleJob(compared.jobId as string)
      return { deploymentId }
    },
    notFound: () => ({ deploymentId: UNKNOWN_DEPLOYMENT }),
  },

  // Approvals, settings, and the meta tools.
  get_approval_request: { valid: async () => ({ approvalId: await pendingApproval() }), notFound: () => ({ approvalId: 'AP9999' }) },
  list_approval_requests: { valid: async () => ({}) },
  cancel_approval_request: { valid: async () => ({ approvalId: await pendingApproval() }), notFound: () => ({ approvalId: 'AP9999' }) },
  get_settings: { valid: async () => ({}) },
  get_agent_access: { valid: async () => ({}) },
  get_workflow_guide: { valid: async () => ({}) },

  // Agent_Jobs.
  get_job: { valid: async () => ({ jobId: (await worldDeployment()).jobId }), notFound: () => ({ jobId: 'job_missing00000' }) },
  wait_for_job: {
    valid: async () => ({ jobId: (await worldDeployment()).jobId, timeoutSeconds: 1 }),
    notFound: () => ({ jobId: 'job_missing00000', timeoutSeconds: 1 }),
  },
  cancel_job: {
    valid: async () => {
      const deploymentId = await draft('QA')
      const validation = okValue(await h.callTool('validate_deployment', { deploymentId }), 'validate_deployment')
      return { jobId: validation.jobId }
    },
    notFound: () => ({ jobId: 'job_missing00000' }),
  },

  // Local_Projects.
  list_projects: { git: true, valid: async () => ({}) },
  list_local_changes: { git: true, valid: async () => ({ project: PROJECT }), notFound: () => ({ project: UNKNOWN_PROJECT }) },
  read_project_file: {
    git: true,
    valid: async () => ({ project: PROJECT, path: 'sfdx-project.json' }),
    notFound: () => ({ project: UNKNOWN_PROJECT, path: 'sfdx-project.json' }),
  },
  create_project: {
    valid: async () => ({ label: 'Contract created project', parentDir: h.workDir }),
    denied: { reason: 'a new project names no saved Environment or Local_Project to lower' },
  },
  register_project: {
    valid: async () => {
      const root = path.join(h.workDir, 'registered')
      await mkdir(path.join(root, 'force-app'), { recursive: true })
      await writeFile(
        path.join(root, 'sfdx-project.json'),
        JSON.stringify({ packageDirectories: [{ path: 'force-app', default: true }], sourceApiVersion: '62.0' }),
      )
      return { label: 'Contract registered project', root }
    },
    denied: { reason: 'registering a folder names no saved Environment or Local_Project to lower' },
  },

  // Git, on the sample project: reads on the clean Main_Branch, then a feature branch.
  get_repository_status: { git: true, valid: async () => ({ project: PROJECT }), notFound: () => ({ project: UNKNOWN_PROJECT }) },
  list_branches: { git: true, valid: async () => ({ project: PROJECT }), notFound: () => ({ project: UNKNOWN_PROJECT }) },
  get_file_diff: {
    git: true,
    valid: async () => ({ project: PROJECT, path: 'README.md' }),
    notFound: () => ({ project: UNKNOWN_PROJECT, path: 'README.md' }),
  },
  fetch_remote: { git: true, valid: async () => ({ project: PROJECT }), notFound: () => ({ project: UNKNOWN_PROJECT }) },
  create_branch: {
    git: true,
    valid: async () => ({ project: PROJECT, name: 'feature/contract' }),
    notFound: () => ({ project: UNKNOWN_PROJECT, name: 'feature/contract-x' }),
  },
  commit_files: {
    git: true,
    valid: async () => {
      const readme = path.join(await projectRoot(), 'README.md')
      await writeFile(readme, `${await readFile(readme, 'utf8')}\nA line from the contract test.\n`)
      return { project: PROJECT, paths: ['README.md'], message: 'Contract commit' }
    },
    notFound: () => ({ project: UNKNOWN_PROJECT, paths: ['README.md'], message: 'm' }),
  },
  push_branch: { git: true, valid: async () => ({ project: PROJECT, remote: 'origin' }), notFound: () => ({ project: UNKNOWN_PROJECT }) },
  pull_branch: { git: true, valid: async () => ({ project: PROJECT }), notFound: () => ({ project: UNKNOWN_PROJECT }) },
  switch_branch: {
    git: true,
    valid: async () => ({ project: PROJECT, branch: 'feature/US-0001' }),
    notFound: () => ({ project: UNKNOWN_PROJECT, branch: 'feature/US-0001' }),
  },

  // User_Stories.
  list_user_stories: { git: true, valid: async () => ({ project: PROJECT }), notFound: () => ({ project: UNKNOWN_PROJECT }) },
  get_user_story: {
    git: true,
    valid: async () => ({ project: PROJECT, storyId: 'US-0001' }),
    notFound: () => ({ project: PROJECT, storyId: 'US-9999' }),
  },
  create_user_story: {
    git: true,
    // Starts in QA, so back_promote_user_stories can later bring it to Dev.
    valid: async () => ({ project: PROJECT, title: 'Contract story', stage: 'QA' }),
    notFound: () => ({ project: UNKNOWN_PROJECT, title: 'Contract story' }),
  },
  commit_to_user_story: {
    git: true,
    valid: async () => ({ project: PROJECT, storyId: CREATED_STORY, changes: [SECOND_STORY_CHANGE], environment: 'Dev', message: 'Contract story commit' }),
    notFound: () => ({ project: PROJECT, storyId: 'US-9999', changes: [SECOND_STORY_CHANGE], environment: 'Dev', message: 'm' }),
  },

  // The pipeline.
  list_pipelines: { git: true, valid: async () => ({}) },
  get_pipeline: { git: true, valid: async () => ({ project: PROJECT }), notFound: () => ({ project: UNKNOWN_PROJECT }) },
  list_missing_stories: {
    git: true,
    valid: async () => ({ project: PROJECT, stage: 'QA' }),
    notFound: () => ({ project: UNKNOWN_PROJECT, stage: 'QA' }),
  },
  promote_user_stories: {
    git: true,
    valid: async () => {
      // A settled promotion of US-0001 first, so the call below does not wait on the Project_Lock.
      await promotion()
      return { project: PROJECT, stories: ['US-0002'], destination: 'QA' }
    },
    notFound: () => ({ project: PROJECT, stories: ['US-9999'], destination: 'QA' }),
  },
  get_promotion: {
    git: true,
    valid: async () => ({ project: PROJECT, promotionId: await promotion() }),
    notFound: () => ({ project: PROJECT, promotionId: 'P9999' }),
  },
  back_promote_user_stories: {
    git: true,
    valid: async () => {
      // US-0003 starts in QA (create_user_story fixture); promoted on to UAT it is missing only in Dev.
      await settlePromotions()
      const up = okValue(
        await callWhenFree('promote_user_stories', { project: PROJECT, stories: [CREATED_STORY], destination: 'UAT', source: 'QA' }),
        'promote US-0003 to UAT',
      )
      await settleJob(up.jobId as string)
      await h.advance(61_000)
      return { project: PROJECT, stories: [CREATED_STORY], destination: 'Dev', source: 'UAT' }
    },
    notFound: () => ({ project: PROJECT, stories: ['US-9999'], destination: 'Dev' }),
  },
  retry_promotion: {
    git: true,
    valid: async () => {
      const promotionId = await resolvedConflict()
      await h.advance(61_000)
      return { project: PROJECT, promotionId }
    },
    notFound: () => ({ project: PROJECT, promotionId: 'P9999' }),
  },

  // Last: a retrieve writes project files and leaves the tree dirty.
  retrieve_to_project: {
    git: true,
    valid: async () => {
      await settlePromotions() // the retried promotion holds the Project_Lock while it runs
      await h.advance(61_000)
      return { project: PROJECT, environment: 'Dev', changes: [SECOND_STORY_CHANGE] }
    },
    notFound: () => ({ project: UNKNOWN_PROJECT, environment: 'Dev', changes: [SECOND_STORY_CHANGE] }),
  },

  // Scratch orgs (org-lifecycle R13): the sample Dev Hub (saved as Production) and two Managed_Scratch_Orgs.
  get_dev_hub: { valid: async () => (await scratchWorld(), {}) },
  list_scratch_orgs: { valid: async () => (await scratchWorld(), {}) },
  create_scratch_org: {
    valid: async () => (await scratchWorld(), { alias: 'contract-created', idempotencyKey: 'contract-create-1' }),
    notFound: () => ({ alias: 'contract-other', definition: { project: UNKNOWN_PROJECT, path: 'def.json' }, idempotencyKey: 'contract-create-2' }),
  },
  push_to_scratch_org: {
    git: true,
    valid: async () => {
      await scratchWorld()
      await settlePromotions()
      return { project: PROJECT, org: SCRATCH_ALIAS }
    },
    notFound: () => ({ project: UNKNOWN_PROJECT, org: SCRATCH_ALIAS }),
  },
  start_apex_tests: { valid: async () => (await scratchWorld(), { org: TESTS_ALIAS }) },
  get_org_operation: {
    valid: async () => {
      await scratchWorld()
      const ops = await h.storage.orgOperations.list('sample')
      const op = ops.find((o) => o.kind === 'scratch_create')
      if (!op) throw new Error('create_scratch_org left no Org_Operation')
      return { operationId: op.id }
    },
    notFound: () => ({ operationId: 'op_missing' }),
  },
  delete_scratch_org: { valid: async () => (await scratchWorld(), { org: DELETE_ALIAS }) },

  // Data migration (bulk-data-migration R14): a saved plan from Dev to QA on the sample data.
  list_migration_plans: { valid: async () => (await migrationPlan(), {}) },
  get_migration_plan: { valid: async () => ({ planId: await migrationPlan() }), notFound: () => ({ planId: UNKNOWN_PLAN }) },
  start_migration_dry_run: { valid: async () => ({ planId: await migrationPlan() }), notFound: () => ({ planId: UNKNOWN_PLAN }) },
  start_migration_run: {
    valid: async () => ({ planId: await migrationPlan(), idempotencyKey: 'contract-run-1' }),
    notFound: () => ({ planId: UNKNOWN_PLAN, idempotencyKey: 'contract-run-2' }),
  },
  get_migration_run: {
    valid: async () => {
      const runs = await h.storage.migrationRuns.listForPlan(await migrationPlan())
      if (runs.length === 0) throw new Error('start_migration_run left no Migration_Run')
      return { runId: runs[0].id }
    },
    notFound: () => ({ runId: 'run_missing' }),
  },
  start_data_comparison: { valid: async () => ({ planId: await migrationPlan() }), notFound: () => ({ planId: UNKNOWN_PLAN }) },
  get_data_comparison: {
    valid: async () => {
      const comparisons = await h.storage.dataComparisons.list('sample')
      if (comparisons.length === 0) throw new Error('start_data_comparison left no Data_Comparison')
      return { comparisonId: comparisons[0].id }
    },
    notFound: () => ({ comparisonId: 'comparison_missing' }),
  },
}

const UNKNOWN_PLAN = 'plan_missing'

/** A Migration_Plan from Dev to QA: Account, upserted on its External ID field. */
const migrationPlan = () =>
  once('migrationPlan', async () => {
    const envs = (await h.storage.environments.list()).filter((e) => e.mode === 'sample' && e.removedAt === null)
    const id = (label: string) => {
      const env = envs.find((e) => e.label === label)
      if (!env) throw new Error(`no sample Environment ${label}`)
      return env.id
    }
    const plan = await h.storage.migrationPlans.create({
      mode: 'sample',
      name: 'Contract plan',
      sourceEnvId: id('Dev'),
      targetEnvId: id('QA'),
      objects: [
        {
          object: 'Account',
          fields: ['Name', 'Legacy_Id__c'],
          filter: { condition: null, limit: null },
          operation: { kind: 'upsert', externalIdField: 'Legacy_Id__c' },
          lookupRules: {},
          maskingRules: {},
        },
      ],
      options: { skipMigrated: true },
    })
    return plan.id
  })

const SCRATCH_ALIAS = 'contract-scratch'
const DELETE_ALIAS = 'contract-doomed'
const TESTS_ALIAS = 'contract-tests'

/** Designates the sample Dev Hub and seeds authorized Managed_Scratch_Orgs: one each for push, tests, and delete. */
const scratchWorld = () =>
  once('scratchWorld', async () => {
    await h.storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
    for (const [i, alias] of [SCRATCH_ALIAS, DELETE_ALIAS, TESTS_ALIAS].entries()) {
      const username = `${alias}@opendeploy-scratch.sample`
      const orgId = `00D00000000SCR${i}AAA`
      putSimulatedOrg({
        username,
        alias,
        orgId,
        instanceUrl: null,
        isSandbox: false,
        isScratch: true,
        connectedStatus: 'Connected',
        isDevHub: false,
        isExpired: false,
        expirationDate: '2099-01-01',
      })
      await h.storage.managedScratchOrgs.create({
        mode: 'sample',
        username,
        orgId,
        alias,
        devHubUsername: SAMPLE_DEV_HUB_USERNAME,
        expirationDate: '2099-01-01',
        operationId: null,
      })
    }
  })

// --- Validation helpers -------------------------------------------------------------

const validator = new AjvJsonSchemaValidator()
type Check = (value: unknown) => { valid: boolean; errorMessage?: string }
type Checks = { input: Check; whole: Check; success: Check; error: Check }
const checks = new Map<string, Checks>()

function checksFor(tool: Tool): Checks {
  let found = checks.get(tool.name)
  if (!found) {
    const output = tool.outputSchema as Json
    const withDefs = (branch: Json) => (output.$defs ? { ...branch, $defs: output.$defs } : branch)
    const [success, error] = output.anyOf as Json[]
    found = {
      input: validator.getValidator(tool.inputSchema as Json),
      whole: validator.getValidator(output),
      success: validator.getValidator(withDefs(success)),
      error: validator.getValidator(withDefs(error)),
    }
    checks.set(tool.name, found)
  }
  return found
}

function expectSuccess(tool: Tool, answer: ToolAnswer): void {
  const shown = JSON.stringify(answer.raw.structuredContent).slice(0, 1500)
  expect(answer.ok, `${tool.name} failed: ${shown}`).toBe(true)
  const { success, whole } = checksFor(tool)
  const branch = success(answer.raw.structuredContent)
  expect(branch.valid, `${tool.name} success branch: ${branch.errorMessage} in ${shown}`).toBe(true)
  const all = whole(answer.raw.structuredContent)
  expect(all.valid, `${tool.name} outputSchema: ${all.errorMessage} in ${shown}`).toBe(true)
}

function expectError(tool: Tool, answer: ToolAnswer, code: string, label: string): void {
  const shown = JSON.stringify(answer.raw.structuredContent).slice(0, 1500)
  expect(answer.ok, `${tool.name} ${label} succeeded: ${shown}`).toBe(false)
  expect(answer.raw.isError).toBe(true)
  expect((answer as { errorCode: string }).errorCode, `${tool.name} ${label}: ${shown}`).toBe(code)
  const { error, whole } = checksFor(tool)
  const branch = error(answer.raw.structuredContent)
  expect(branch.valid, `${tool.name} ${label} error branch: ${branch.errorMessage} in ${shown}`).toBe(true)
  const all = whole(answer.raw.structuredContent)
  expect(all.valid, `${tool.name} ${label} outputSchema: ${all.errorMessage} in ${shown}`).toBe(true)
}

/** A bad argument: the first required field with the wrong type, or an unknown field. */
function invalidArgs(tool: Tool, fixture: Fixture): Json {
  if (fixture.invalid) return fixture.invalid
  const required = ((tool.inputSchema as Json).required ?? []) as string[]
  return required.length > 0 ? { [required[0]]: 42 } : { unexpectedArgument: true }
}

async function setAllLevels(level: 'read-only' | 'full-with-approval'): Promise<void> {
  for (const env of await h.storage.environments.list()) await h.storage.accessLevels.set('environment', env.id, level)
  for (const project of await h.storage.projects.list({ mode: 'sample' })) await h.storage.accessLevels.set('project', project.id, level)
}

// --- Tests ---------------------------------------------------------------------------

beforeAll(async () => {
  h = await createTestHarness({ mode: 'sample' })
  advertised = new Map((await h.listTools()).tools.map((t) => [t.name, t]))
}, TIMEOUT)

afterAll(async () => {
  resetServiceAvailabilityForTests()
  await h?.dispose()
}, TIMEOUT)

describe('per-tool contract (R28.2)', () => {
  it('every catalog tool has a fixture and a catalog table row, and the client sees exactly the catalog', () => {
    const names = TOOL_CATALOG.map((t) => t.name).sort()
    expect(Object.keys(FIXTURES).sort()).toEqual(names)
    expect(Object.keys(CATALOG_TABLE).sort()).toEqual(names)
    expect([...advertised.keys()].sort()).toEqual(names)
  })

  it('advertised schemas compile with the SDK validator, annotations equal the catalog table, and descriptions state what changes', () => {
    for (const definition of TOOL_CATALOG) {
      const tool = advertised.get(definition.name)!
      // R10.2: both schemas are present and compile.
      expect(tool.inputSchema, tool.name).toBeDefined()
      expect(tool.outputSchema, tool.name).toBeDefined()
      expect(() => checksFor(tool), `${tool.name} schemas compile`).not.toThrow()
      expect((tool.outputSchema as Json).anyOf, `${tool.name} output has success and error branches`).toHaveLength(2)

      // R10.6, R10.8 to R10.10: all four annotations, as the table says.
      const annotations = tool.annotations as Json
      for (const key of ANNOTATION_KEYS) expect(typeof annotations[key], `${tool.name}.${key}`).toBe('boolean')
      expect(Object.fromEntries(ANNOTATION_KEYS.map((key) => [key, annotations[key]])), tool.name).toEqual(
        annotationsOf(CATALOG_TABLE[tool.name]),
      )

      // R10.5: what the tool changes, and whether it can start an Approval_Request.
      const description = tool.description ?? ''
      expect(description, `${tool.name} states whether it can start an Approval_Request`).toMatch(APPROVAL_STATEMENT)
      if (annotations.readOnlyHint) {
        expect(description, `${tool.name} says it changes nothing`).toMatch(/\bChanges nothing\b/)
      } else {
        const sentences = description.match(/\b[Cc]hanges\b[^.]*\./g) ?? []
        expect(sentences.some((s) => CHANGE_TARGETS.test(s)), `${tool.name} says what it changes: ${description}`).toBe(true)
      }
    }
  })

  // One test per tool, in fixture order: the fixtures share one world.
  const ordered: AnyToolDefinition[] = [
    ...Object.keys(FIXTURES).flatMap((name) => TOOL_CATALOG.filter((t) => t.name === name)),
    ...TOOL_CATALOG.filter((t) => !(t.name in FIXTURES)),
  ]
  for (const definition of ordered) {
    const fixture = FIXTURES[definition.name]
    const skipGit = fixture?.git === true && !HAS_GIT
    const title = skipGit ? `${definition.name} (skipped: Git is not installed, so the sample project is not seeded)` : definition.name

    it.skipIf(skipGit)(
      title,
      async () => {
        expect(fixture, `${definition.name} has no fixture in FIXTURES`).toBeDefined()
        const tool = advertised.get(definition.name)!
        // A fresh minute of the per-session mutation limit (30 a minute) for each tool.
        await h.advance(61_000)

        // A valid input succeeds with conforming structuredContent.
        const args = await fixture.valid()
        expect(checksFor(tool).input(args).valid, `${tool.name} fixture input matches the inputSchema`).toBe(true)
        // A job that just finished may still hold the Project_Lock for a moment (project_busy).
        expectSuccess(tool, await callWhenFree(tool.name, args))

        // invalid_input.
        expectError(tool, await h.callTool(tool.name, invalidArgs(tool, fixture)), 'invalid_input', 'invalid input')

        // not_found: an unknown label or id.
        if (fixture.notFound) {
          expectError(tool, await h.callTool(tool.name, await fixture.notFound()), 'not_found', 'unknown reference')
        }

        // permission_denied: every target lowered below what the tool needs.
        const mutating = !definition.annotations.readOnlyHint
        const denied = fixture.denied ?? mutating
        if (denied === true) {
          await setAllLevels('read-only')
          try {
            expectError(tool, await h.callTool(tool.name, args), 'permission_denied', 'at read-only')
          } finally {
            await setAllLevels('full-with-approval')
          }
        }

        // not_available: a service area the tool needs is not wired.
        if (definition.needs.length > 0) {
          setServiceAvailabilityForTests({ [definition.needs[0]]: false })
          try {
            expectError(tool, await h.callTool(tool.name, args), 'not_available', `without ${definition.needs[0]}`)
          } finally {
            resetServiceAvailabilityForTests()
          }
        }
      },
      TIMEOUT,
    )
  }
})

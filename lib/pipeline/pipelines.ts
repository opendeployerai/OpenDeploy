/**
 * Pipeline setup (design "Pipeline setup", R13, R18.2).
 *
 * A Pipeline is an ordered list of at least two Pipeline_Stages, each one
 * saved Environment plus one Environment_Branch; the last stage is the
 * Production_Stage and its branch is the Main_Branch (R13.1, R13.2).
 *
 * - `save` checks the rules in a fixed order (too_few_stages,
 *   duplicate_environment, duplicate_branch, reserved_prefix, invalid_branch,
 *   environment_unknown, last_stage_not_main, main_missing_commit) and stores
 *   the stages. It never creates a branch: it only reports which
 *   Environment_Branches are missing so the UI can offer to create them (R13.5).
 * - `createMissingBranches` is the only path that creates an
 *   Environment_Branch: `git branch <env> refs/heads/<main>`, after the
 *   Local_User confirmed (R13.6). Promotion never creates one silently.
 * - `reorder` saves a new order; the new last stage becomes the
 *   Production_Stage and its branch the Main_Branch (R13.9).
 * - `runnability` marks a stage not runnable when its branch is missing
 *   (R13.8) or its Environment is removed or unavailable (R13.11).
 * - `setAutoValidate` flips the pipeline-level or one stage's flag; off by default (R18.2).
 *
 * Every method that reads or changes the repository or the stage list holds
 * the Project_Lock (R14.11). Expected failures are typed results, never throws.
 */

import { availability, getOrgRegistry } from '@/lib/environments/registry'
import { hasReservedPrefix, isValidBranchName, RESERVED_BRANCH_PREFIXES } from '@/lib/git/refs'
import { runGit, type GitError } from '@/lib/git/runner'
import { getProjectLock, type ProjectBusy, type ProjectLock } from '@/lib/projects/lock'
import type { LocalProject } from '@/lib/projects/types'
import type { AuthorizedOrg } from '@/lib/salesforce'
import { getStorage, StorageConstraintError, StorageNotFoundError, type Environment, type Storage } from '@/lib/storage'
import type { NewStage, Pipeline, PipelineStage } from './types'

export type { NewStage, Pipeline, PipelineStage } from './types'

/** The Main_Branch name OpenDeploy proposes (R13.2). */
export const DEFAULT_MAIN_BRANCH = 'main'

/** At least two stages per Pipeline (R13.1). */
export const MIN_STAGES = 2

/* ------------------------------------------------------------------ types */

type Fail<R extends string> = { ok: false; reason: R; message: string }

export type StageRunnability =
  | { runnable: true }
  | { runnable: false; reason: 'branch_missing' | 'env_removed' | 'env_unavailable'; message: string }

/** A stage as the setup screen shows it: branch, Environment label, availability (R13.10). */
export type StageView = PipelineStage & {
  environmentLabel: string | null
  runnability: StageRunnability
}

/** Rule failures of `save`, in the order they are checked. */
export type SaveRuleReason =
  | 'too_few_stages' // R13.1
  | 'duplicate_environment' // R13.3
  | 'duplicate_branch' // R13.3
  | 'reserved_prefix' // R13.4
  | 'invalid_branch' // R8.3: a name that is not a valid Git branch name
  | 'environment_unknown' // not a saved, active Environment of the project's mode
  | 'last_stage_not_main' // R13.2
  | 'main_missing_commit' // R13.7

/** Failures shared by every repository-touching method. */
export type ProjectFailure =
  | Fail<'project_unknown'>
  | Fail<'vc_off'> // a Pipeline needs Version_Control on (R13.1)
  | (Fail<'git_failed'> & { gitError: GitError })
  | ProjectBusy

export type SavePipelineResult =
  /** `missingBranches` are offered for creation, in stage order (R13.5). */
  | { ok: true; pipeline: Pipeline; missingBranches: string[] }
  | (Fail<SaveRuleReason> & { stageIndex?: number })
  | ProjectFailure

export type CreateBranchesResult =
  | { ok: true; created: string[]; errors: string[] }
  | Fail<'no_pipeline'>
  | Fail<'main_missing_commit'>
  | ProjectFailure

export type ReorderResult =
  | { ok: true; pipeline: Pipeline }
  | Fail<'no_pipeline'>
  | Fail<'reorder_invalid'>
  | Fail<'project_unknown'>
  | ProjectBusy

export type SetAutoValidateResult = { ok: true } | Fail<'not_found'>

export interface PipelineService {
  get(projectId: string): Promise<Pipeline | null>
  /** The saved stages with their Environment label and runnability, in order (R13.10). */
  describe(projectId: string): Promise<StageView[] | null>
  /** Validates order and names, saves stages, reports missing Environment_Branches (R13.1–R13.5, R13.7). */
  save(input: { projectId: string; stages: NewStage[]; mainBranch: string }): Promise<SavePipelineResult>
  /** Creates each confirmed missing Environment_Branch from the Main_Branch tip (R13.6). */
  createMissingBranches(projectId: string, branches: string[]): Promise<CreateBranchesResult>
  /** Saves a new order; the new last stage is the Production_Stage (R13.9). */
  reorder(projectId: string, orderedStageIds: string[]): Promise<ReorderResult>
  /** Not runnable when the branch is missing or the Environment is removed or unavailable (R13.8, R13.11). */
  runnability(projectId: string, stage: PipelineStage): Promise<StageRunnability>
  /** Pipeline-level flag, or one stage's flag when `stageId` is given; off by default (R18.2). */
  setAutoValidate(pipelineId: string, on: boolean, stageId?: string): Promise<SetAutoValidateResult>
}

export type PipelineServiceDeps = {
  storage?: () => Storage
  lock?: () => ProjectLock
  /** The Authorized_Orgs used for Environment availability. Defaults to the Org_Registry's cached list. */
  listOrgs?: () => Promise<AuthorizedOrg[]>
}

/* ----------------------------------------------------------- pure helpers */

/** Reserved-prefix check ignoring ASCII case, matching storage's `not like` CHECK (R13.4). */
export function isReservedEnvBranch(name: string): boolean {
  const folded = name.replace(/[A-Z]/g, (c) => c.toLowerCase())
  return hasReservedPrefix(folded)
}

/**
 * The first rule a stage list breaks, without touching Git or storage. Checked
 * in order: too_few_stages, duplicate_environment, duplicate_branch,
 * reserved_prefix, invalid_branch, last_stage_not_main.
 */
export function checkStageRules(
  stages: readonly NewStage[],
  mainBranch: string,
): (Fail<SaveRuleReason> & { stageIndex?: number }) | null {
  if (!Array.isArray(stages) || stages.length < MIN_STAGES) {
    return {
      ok: false,
      reason: 'too_few_stages',
      message: `A pipeline needs at least ${MIN_STAGES} stages.`,
    }
  }
  const envs = new Set<string>()
  for (const [index, stage] of stages.entries()) {
    if (envs.has(stage.environmentId)) {
      return {
        ok: false,
        reason: 'duplicate_environment',
        stageIndex: index,
        message: 'Each environment and each environment branch can appear once per pipeline.',
      }
    }
    envs.add(stage.environmentId)
  }
  const branches = new Set<string>()
  for (const [index, stage] of stages.entries()) {
    if (branches.has(stage.envBranch)) {
      return {
        ok: false,
        reason: 'duplicate_branch',
        stageIndex: index,
        message: 'Each environment and each environment branch can appear once per pipeline.',
      }
    }
    branches.add(stage.envBranch)
  }
  for (const [index, stage] of stages.entries()) {
    if (typeof stage.envBranch === 'string' && isReservedEnvBranch(stage.envBranch)) {
      return {
        ok: false,
        reason: 'reserved_prefix',
        stageIndex: index,
        message: `The prefixes ${RESERVED_BRANCH_PREFIXES.map((p) => `"${p}"`).join(' and ')} are reserved for feature and promotion branches.`,
      }
    }
  }
  for (const [index, stage] of stages.entries()) {
    const check = isValidBranchName(stage.envBranch)
    if (!check.ok) {
      return { ok: false, reason: 'invalid_branch', stageIndex: index, message: check.reason }
    }
  }
  if (stages[stages.length - 1].envBranch !== mainBranch) {
    return {
      ok: false,
      reason: 'last_stage_not_main',
      stageIndex: stages.length - 1,
      message: `The last stage is the production stage; its branch must be the main branch (${mainBranch}).`,
    }
  }
  return null
}

/* ----------------------------------------------------------------- helpers */

const fail = <R extends string>(reason: R, message: string): Fail<R> => ({ ok: false, reason, message })

const MAIN_MISSING_MESSAGE = (main: string) =>
  `The main branch (${main}) needs at least one commit before other environment branches can be created from it.`

function gitFailed(error: GitError): Fail<'git_failed'> & { gitError: GitError } {
  return { ok: false, reason: 'git_failed', message: error.message.trim() || 'The Git command failed.', gitError: error }
}

const HEADS = 'refs/heads/'

/** Every local branch name. A branch listed under refs/heads always has a commit. */
async function localBranches(root: string): Promise<{ ok: true; names: Set<string> } | { ok: false; error: GitError }> {
  const res = await runGit({ args: ['for-each-ref', '--format=%(refname)', 'refs/heads'], cwd: root, class: 'local' })
  if (!res.ok) return res
  const names = new Set<string>()
  for (const line of res.stdout.split(/\r?\n/)) {
    const ref = line.trim()
    if (ref.startsWith(HEADS)) names.add(ref.slice(HEADS.length))
  }
  return { ok: true, names }
}

/* ----------------------------------------------------------------- service */

export function createPipelineService(deps: PipelineServiceDeps = {}): PipelineService {
  const storage = deps.storage ?? getStorage
  const lock = deps.lock ?? getProjectLock
  const listOrgs = deps.listOrgs ?? (async () => (await getOrgRegistry().listOrgs()).orgs)

  async function project(projectId: string): Promise<LocalProject | Fail<'project_unknown'>> {
    const found = await storage().projects.get(projectId)
    return found ?? fail('project_unknown', 'That project does not exist.')
  }

  async function vcProject(projectId: string): Promise<LocalProject | Fail<'project_unknown'> | Fail<'vc_off'>> {
    const found = await project(projectId)
    if ('ok' in found) return found
    if (!found.versionControl) return fail('vc_off', 'Turn on version control for this project before setting up a pipeline.')
    return found
  }

  /** Keeps the cached Main_Branch in the project's Git settings in step with the pipeline (R13.2, R13.9). */
  async function syncMainBranch(projectId: string, mainBranch: string): Promise<void> {
    const settings = await storage().projectGit.get(projectId)
    if (settings?.mainBranch === mainBranch) return
    await storage().projectGit.save({
      projectId,
      remoteName: settings?.remoteName ?? null,
      remoteUrl: settings?.remoteUrl ?? null,
      identitySet: settings?.identitySet ?? false,
      mainBranch,
      updatedAt: new Date().toISOString(),
    })
  }

  async function environmentState(
    environmentId: string,
    mode: LocalProject['mode'],
  ): Promise<Environment | null> {
    const env = await storage().environments.get(environmentId)
    if (!env || env.mode !== mode || env.removedAt !== null) return null
    return env
  }

  async function stageRunnability(
    mode: LocalProject['mode'],
    stage: PipelineStage,
    branches: Set<string> | null,
    orgs: AuthorizedOrg[] | null,
  ): Promise<StageRunnability> {
    if (branches === null || !branches.has(stage.envBranch)) {
      return {
        runnable: false,
        reason: 'branch_missing',
        message: `The branch ${stage.envBranch} does not exist. Create it from the pipeline setup.`,
      }
    }
    const env = await environmentState(stage.environmentId, mode)
    if (env === null) {
      return { runnable: false, reason: 'env_removed', message: 'The environment for this stage was removed.' }
    }
    if (orgs === null || !availability(env, orgs).available) {
      return {
        runnable: false,
        reason: 'env_unavailable',
        message: `The environment ${env.label} is not available. Log in to its org again.`,
      }
    }
    return { runnable: true }
  }

  async function safeOrgs(): Promise<AuthorizedOrg[] | null> {
    try {
      return await listOrgs()
    } catch {
      return null
    }
  }

  return {
    async get(projectId) {
      return storage().pipelines.get(projectId)
    },

    async describe(projectId) {
      const found = await project(projectId)
      if ('ok' in found) return null
      const pipeline = await storage().pipelines.get(projectId)
      if (!pipeline) return null
      const listed = await localBranches(found.root)
      const branches = listed.ok ? listed.names : null
      const orgs = await safeOrgs()
      const views: StageView[] = []
      for (const stage of pipeline.stages) {
        const env = await storage().environments.get(stage.environmentId)
        views.push({
          ...stage,
          environmentLabel: env?.label ?? null,
          runnability: await stageRunnability(found.mode, stage, branches, orgs),
        })
      }
      return views
    },

    async save(input) {
      const rule = checkStageRules(input.stages, input.mainBranch)
      if (rule) return rule

      const found = await vcProject(input.projectId)
      if ('ok' in found) return found

      for (const [index, stage] of input.stages.entries()) {
        if ((await environmentState(stage.environmentId, found.mode)) === null) {
          return {
            ok: false,
            reason: 'environment_unknown',
            stageIndex: index,
            message: 'Each stage needs a saved environment that has not been removed.',
          }
        }
      }

      const held = await lock().withLock(found.id, 'pipeline.save', async (): Promise<SavePipelineResult> => {
        const listed = await localBranches(found.root)
        if (!listed.ok) return gitFailed(listed.error)
        if (!listed.names.has(input.mainBranch)) {
          return { ok: false, reason: 'main_missing_commit', message: MAIN_MISSING_MESSAGE(input.mainBranch) }
        }
        let pipeline: Pipeline
        try {
          pipeline = await storage().pipelines.save({
            projectId: found.id,
            mainBranch: input.mainBranch,
            stages: input.stages.map((stage) => ({
              environmentId: stage.environmentId,
              envBranch: stage.envBranch,
              autoValidate: stage.autoValidate ?? false,
            })),
          })
        } catch (error) {
          if (error instanceof StorageConstraintError) {
            const reason: SaveRuleReason =
              error.constraint === 'pipeline_environment_duplicate'
                ? 'duplicate_environment'
                : error.constraint === 'pipeline_branch_reserved'
                  ? 'reserved_prefix'
                  : 'duplicate_branch'
            return fail(reason, error.message)
          }
          throw error
        }
        await syncMainBranch(found.id, input.mainBranch)
        const missingBranches = pipeline.stages.map((s) => s.envBranch).filter((b) => !listed.names.has(b))
        return { ok: true, pipeline, missingBranches }
      })
      return held.ok ? held.value : held
    },

    async createMissingBranches(projectId, branches) {
      const found = await vcProject(projectId)
      if ('ok' in found) return found
      const held = await lock().withLock(found.id, 'pipeline.createBranches', async (): Promise<CreateBranchesResult> => {
        const pipeline = await storage().pipelines.get(found.id)
        if (!pipeline) return fail('no_pipeline', 'Save a pipeline before creating its branches.')
        const listed = await localBranches(found.root)
        if (!listed.ok) return gitFailed(listed.error)
        const main = pipeline.mainBranch
        if (!listed.names.has(main)) return fail('main_missing_commit', MAIN_MISSING_MESSAGE(main))

        const envBranches = new Set(pipeline.stages.map((s) => s.envBranch))
        const created: string[] = []
        const errors: string[] = []
        for (const branch of new Set(branches)) {
          if (typeof branch !== 'string' || !envBranches.has(branch)) {
            errors.push(`${String(branch)}: not an environment branch of this pipeline.`)
            continue
          }
          if (listed.names.has(branch)) continue // already exists; nothing to create
          if (!isValidBranchName(branch).ok || isReservedEnvBranch(branch)) {
            errors.push(`${branch}: not a valid environment branch name.`)
            continue
          }
          // The fully qualified start point avoids picking a tag that shares the main branch's name.
          const res = await runGit({ args: ['branch', branch, `${HEADS}${main}`], cwd: found.root, class: 'local' })
          if (res.ok) created.push(branch)
          else errors.push(`${branch}: ${res.error.message.trim() || 'the branch could not be created.'}`)
        }
        return { ok: true, created, errors }
      })
      return held.ok ? held.value : held
    },

    async reorder(projectId, orderedStageIds) {
      const found = await project(projectId)
      if ('ok' in found) return found
      const held = await lock().withLock(found.id, 'pipeline.reorder', async (): Promise<ReorderResult> => {
        const current = await storage().pipelines.get(found.id)
        if (!current) return fail('no_pipeline', 'This project has no pipeline.')
        let reordered: Pipeline
        try {
          reordered = await storage().pipelines.reorder(current.id, orderedStageIds)
        } catch (error) {
          if (error instanceof StorageConstraintError || error instanceof StorageNotFoundError) {
            return fail('reorder_invalid', "The new order must list each of the pipeline's stages exactly once.")
          }
          throw error
        }
        // The new last stage is the Production_Stage, so its branch is now the Main_Branch.
        const main = reordered.stages[reordered.stages.length - 1].envBranch
        if (main !== reordered.mainBranch) {
          reordered = await storage().pipelines.save({
            projectId: found.id,
            mainBranch: main,
            stages: reordered.stages.map((s) => ({
              environmentId: s.environmentId,
              envBranch: s.envBranch,
              autoValidate: s.autoValidate,
            })),
          })
        }
        await syncMainBranch(found.id, main)
        return { ok: true, pipeline: reordered }
      })
      return held.ok ? held.value : held
    },

    async runnability(projectId, stage) {
      const found = await project(projectId)
      if ('ok' in found) {
        return { runnable: false, reason: 'branch_missing', message: 'That project does not exist.' }
      }
      const listed = await localBranches(found.root)
      return stageRunnability(found.mode, stage, listed.ok ? listed.names : null, await safeOrgs())
    },

    async setAutoValidate(pipelineId, on, stageId) {
      try {
        await storage().pipelines.setAutoValidate(pipelineId, on === true, stageId)
        return { ok: true }
      } catch (error) {
        if (error instanceof StorageNotFoundError) return fail('not_found', 'That pipeline or stage does not exist.')
        throw error
      }
    },
  }
}

/* ------------------------------------------------------- process-wide use */

/** The process-wide Pipeline service with the default storage, lock, and Org_Registry. */
export function getPipelineService(): PipelineService {
  return createPipelineService()
}

/** The Main_Branch name to propose: the project's cached one, else `main` (R13.2). */
export async function proposedMainBranch(projectId: string, storage: Storage = getStorage()): Promise<string> {
  return (await storage.projectGit.get(projectId))?.mainBranch ?? DEFAULT_MAIN_BRANCH
}

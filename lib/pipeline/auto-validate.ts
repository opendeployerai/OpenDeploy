/**
 * Auto-validate (design "Auto-validate", R18).
 *
 * Off by default. A Pipeline_Stage is watched when its own `autoValidate` flag
 * is on, or when the Pipeline's flag is on (the pipeline flag enables every
 * stage). For a watched stage, `check` reports the Environment_Branch head
 * when no Check_Only_Validation exists for that exact commit, and the Local_User
 * is offered a validation (R18.2). `validate` runs that Check_Only_Validation.
 *
 * Safety (R18.1, R18.3): this module never starts a deployment, a Promotion, or
 * a Back_Promotion. Its only deployment calls are `create`, `saveSelection`,
 * `queue`, and `validate`, and the dependency type does not expose `start`.
 * `validate` is called only from an explicit Local_User action (the refresh
 * offer); the background loop only fetches and records offers.
 *
 * How a head counts as validated: the validation deployment is named
 * `av <first 12 chars of commit> <branch>`, targets the stage's Environment, and
 * has a `project` source. Any such deployment whose validation is running,
 * succeeded, or failed counts, so a failed validation is not re-offered for the
 * same commit.
 *
 * Limit: the deployment service reads the live checkout of a `project` source, so
 * a stage can be validated only while its Environment_Branch is the project's
 * current branch (`branch_not_checked_out` otherwise). Nothing here switches
 * branches.
 */

import { getDeploymentService, type DeploymentService } from '@/lib/deployments/service'
import { fetch as gitFetch, listBranches, listRemotes } from '@/lib/git/repo'
import { isValidBranchName } from '@/lib/git/refs'
import { runGit } from '@/lib/git/runner'
import { getProjectLock, type ProjectLock } from '@/lib/projects/lock'
import { readSfdxProject } from '@/lib/projects/sfdx-project'
import { componentOf, listPackageFiles } from '@/lib/projects/snapshot'
import type { LocalProject } from '@/lib/projects/types'
import { getStorage, type Deployment, type Storage } from '@/lib/storage'
import type { Pipeline, PipelineStage } from './types'

/** How often the background loop fetches and looks for new heads. */
export const AUTO_VALIDATE_INTERVAL_MS = 5 * 60 * 1000

export type AutoValidateOffer = { stageId: string; envBranch: string; headCommit: string }

type Fail<R extends string> = { ok: false; reason: R; message: string }

export type AutoValidateResult =
  | {
      ok: true
      headCommit: string
      /** True when a validation for this commit already existed; nothing new was started. */
      alreadyValidated: boolean
      deployment: Deployment
    }
  | Fail<'stage_unknown' | 'project_unavailable' | 'branch_missing' | 'branch_not_checked_out' | 'no_components'>
  | Fail<'project_busy'>
  | (Fail<'validation_not_started'> & { deploymentId: string | null })

export interface AutoValidatePoller {
  /** For each enabled stage of the pipeline, the Environment_Branch heads with no validation (R18.2). */
  check(pipelineId: string): Promise<AutoValidateOffer[]>
  /** Runs a Check_Only_Validation for one stage head; never deploys (R18.2, R18.3). */
  validate(stageId: string): Promise<AutoValidateResult>
  /** One background pass: fetch each enabled project's Remote and record the offers. Never throws. */
  refresh(): Promise<void>
  /** Offers recorded by the last `refresh`, by stage id. */
  pending(): AutoValidateOffer[]
}

/** The only deployment operations auto-validate may use. `start` is deliberately absent (R18.3). */
export type AutoValidateDeployments = Pick<DeploymentService, 'create' | 'saveSelection' | 'queue' | 'validate'>

export type AutoValidateDeps = {
  storage?: () => Storage
  lock?: () => ProjectLock
  deployments?: () => AutoValidateDeployments
  /** The commit at the tip of a local branch, or null when the branch does not exist. */
  readHead?: (root: string, branch: string) => Promise<string | null>
  /** The project's current branch, or null when detached or unknown. */
  currentBranch?: (root: string) => Promise<string | null>
  /** Fetches the project's Remote, if it has one. Failures are ignored by the caller. */
  fetchRemote?: (root: string) => Promise<void>
  /** Every component id in the project's Package_Directories. */
  listComponents?: (project: LocalProject) => Promise<string[]>
  /** Called with errors the background pass swallowed. */
  warn?: (message: string, error?: unknown) => void
}

/* ------------------------------------------------------------ pure helpers */

export function shortCommit(commit: string): string {
  return commit.slice(0, 12)
}

/** The name of the validation deployment for one stage head. Starts with the commit so truncation keeps it. */
export function validationName(commit: string, envBranch: string): string {
  return `av ${shortCommit(commit)} ${envBranch}`.slice(0, 80)
}

/** True when the stage is watched: its own flag or the pipeline's flag is on (R18.2). */
export function isStageEnabled(pipeline: Pipeline, stage: PipelineStage): boolean {
  return pipeline.autoValidate || stage.autoValidate
}

/** True when `deployment` is a validation of `commit` on this stage of this project. */
export function isValidationOf(deployment: Deployment, projectId: string, stage: PipelineStage, commit: string): boolean {
  return (
    deployment.source.kind === 'project' &&
    deployment.source.projectId === projectId &&
    deployment.targetEnvId === stage.environmentId &&
    deployment.name.startsWith(`av ${shortCommit(commit)} `) &&
    deployment.validation.status !== 'none'
  )
}

/* ---------------------------------------------------------- default git/io */

async function defaultReadHead(root: string, branch: string): Promise<string | null> {
  if (!isValidBranchName(branch).ok) return null
  const res = await runGit({ args: ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], cwd: root, class: 'local' })
  if (!res.ok) return null
  const sha = res.stdout.trim()
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null
}

async function defaultCurrentBranch(root: string): Promise<string | null> {
  const branches = await listBranches(root)
  if (!branches.ok) return null
  return branches.value.find((b) => b.current)?.name ?? null
}

async function defaultFetchRemote(root: string): Promise<void> {
  const remotes = await listRemotes(root)
  if (!remotes.ok || remotes.value.length === 0) return
  const result = await gitFetch(root, remotes.value[0].name)
  if (!result.ok) throw new Error(result.error.message)
}

async function defaultListComponents(project: LocalProject): Promise<string[]> {
  const parsed = await readSfdxProject(project.root)
  if (!parsed.ok) return []
  const files = await listPackageFiles(project.root, parsed.project.packageDirectories)
  const ids = new Set<string>()
  for (const file of files) {
    const id = componentOf(file).id
    if (!id.startsWith('unknown:')) ids.add(id)
  }
  return [...ids].sort()
}

/* ------------------------------------------------------------------ poller */

export function createAutoValidatePoller(deps: AutoValidateDeps = {}): AutoValidatePoller {
  const storage = deps.storage ?? getStorage
  const lock = deps.lock ?? getProjectLock
  const deployments = deps.deployments ?? (() => getDeploymentService())
  const readHead = deps.readHead ?? defaultReadHead
  const currentBranch = deps.currentBranch ?? defaultCurrentBranch
  const fetchRemote = deps.fetchRemote ?? defaultFetchRemote
  const listComponents = deps.listComponents ?? defaultListComponents
  const warn = deps.warn ?? (() => undefined)
  const recorded = new Map<string, AutoValidateOffer>()

  async function allProjects(): Promise<LocalProject[]> {
    const s = storage()
    const [cli, sample] = await Promise.all([s.projects.list({ mode: 'cli' }), s.projects.list({ mode: 'sample' })])
    return [...cli, ...sample]
  }

  async function findStage(stageId: string): Promise<{ project: LocalProject; pipeline: Pipeline; stage: PipelineStage } | null> {
    for (const project of await allProjects()) {
      const pipeline = await storage().pipelines.get(project.id)
      const stage = pipeline?.stages.find((s) => s.id === stageId)
      if (pipeline && stage) return { project, pipeline, stage }
    }
    return null
  }

  async function validationsOf(project: LocalProject): Promise<Deployment[]> {
    return storage().deployments.list({ mode: project.mode })
  }

  async function offersFor(project: LocalProject, pipeline: Pipeline): Promise<AutoValidateOffer[]> {
    const stages = pipeline.stages.filter((stage) => isStageEnabled(pipeline, stage))
    if (stages.length === 0) return []
    const existing = await validationsOf(project)
    const offers: AutoValidateOffer[] = []
    for (const stage of stages) {
      const head = await readHead(project.root, stage.envBranch)
      if (head === null) continue
      if (existing.some((d) => isValidationOf(d, project.id, stage, head))) continue
      offers.push({ stageId: stage.id, envBranch: stage.envBranch, headCommit: head })
    }
    return offers
  }

  async function check(pipelineId: string): Promise<AutoValidateOffer[]> {
    for (const project of await allProjects()) {
      const pipeline = await storage().pipelines.get(project.id)
      if (pipeline?.id === pipelineId) return offersFor(project, pipeline)
    }
    return []
  }

  async function validate(stageId: string): Promise<AutoValidateResult> {
    const found = await findStage(stageId)
    if (!found) return { ok: false, reason: 'stage_unknown', message: 'That pipeline stage does not exist.' }
    const { project, stage } = found

    const held = await lock().withLock(project.id, `auto-validate ${stage.envBranch}`, async (): Promise<AutoValidateResult> => {
      const head = await readHead(project.root, stage.envBranch)
      if (head === null) {
        return { ok: false, reason: 'branch_missing', message: `The branch ${stage.envBranch} does not exist in ${project.label}.` }
      }
      const existing = (await validationsOf(project)).find((d) => isValidationOf(d, project.id, stage, head))
      if (existing) return { ok: true, headCommit: head, alreadyValidated: true, deployment: existing }

      if ((await currentBranch(project.root)) !== stage.envBranch) {
        return {
          ok: false,
          reason: 'branch_not_checked_out',
          message: `Switch ${project.label} to ${stage.envBranch} first. The validation reads the files of the current checkout.`,
        }
      }
      const components = await listComponents(project)
      if (components.length === 0) {
        return { ok: false, reason: 'no_components', message: `${stage.envBranch} has no components to validate.` }
      }

      const svc = deployments()
      const created = await svc.create({
        name: validationName(head, stage.envBranch),
        targetEnvId: stage.environmentId,
        source: { kind: 'project', projectId: project.id },
      })
      if (!created.ok) return { ok: false, reason: 'validation_not_started', message: created.message, deploymentId: null }
      const id = created.deployment.id
      const fail = (message: string): AutoValidateResult => ({ ok: false, reason: 'validation_not_started', message, deploymentId: id })
      const saved = await svc.saveSelection(id, components)
      if (!saved.ok) return fail(saved.message)
      const queued = await svc.queue(id)
      if (!queued.ok) return fail(queued.message)
      const started = await svc.validate(id)
      if (!started.ok) return fail(started.message)
      return { ok: true, headCommit: head, alreadyValidated: false, deployment: started.deployment }
    })
    if (!held.ok) {
      return {
        ok: false,
        reason: 'project_busy',
        message: `${project.label} is busy with ${held.heldBy.operation}. Try again when it finishes.`,
      }
    }
    return held.value
  }

  async function refresh(): Promise<void> {
    try {
      const next = new Map<string, AutoValidateOffer>()
      for (const project of await allProjects()) {
        try {
          const pipeline = await storage().pipelines.get(project.id)
          if (!pipeline || !pipeline.stages.some((s) => isStageEnabled(pipeline, s))) continue
          // Fetch under the lock; a busy project is skipped this round and keeps its earlier offers.
          const fetched = await lock().withLock(project.id, 'auto-validate fetch', () => fetchRemote(project.root).catch((error) => warn(`Could not fetch ${project.label}.`, error)))
          if (!fetched.ok) {
            for (const offer of recorded.values()) if (pipeline.stages.some((s) => s.id === offer.stageId)) next.set(offer.stageId, offer)
            continue
          }
          for (const offer of await offersFor(project, pipeline)) next.set(offer.stageId, offer)
        } catch (error) {
          warn(`Auto-validate could not check ${project.label}.`, error)
        }
      }
      recorded.clear()
      for (const [id, offer] of next) recorded.set(id, offer)
    } catch (error) {
      warn('Auto-validate could not run.', error)
    }
  }

  return { check, validate, refresh, pending: () => [...recorded.values()] }
}

/* -------------------------------------------------------------------- loop */

type TimerHandle = unknown

export type AutoValidateLoopDeps = {
  poller?: () => AutoValidatePoller
  intervalMs?: number
  setInterval?: (callback: () => void, ms: number) => TimerHandle
  clearInterval?: (handle: TimerHandle) => void
}

export type AutoValidateLoop = {
  start(): void
  stop(): void
  /** Runs one pass now. Overlapping calls share the pass already running. Never rejects. */
  tick(): Promise<void>
  readonly running: boolean
}

/**
 * The background loop: every interval it asks the poller to refresh. It does
 * nothing for a project unless a stage is enabled, and it never validates or
 * deploys (R18.1).
 */
export function createAutoValidateLoop(deps: AutoValidateLoopDeps = {}): AutoValidateLoop {
  const getPoller = deps.poller ?? getAutoValidatePoller
  const intervalMs = deps.intervalMs ?? AUTO_VALIDATE_INTERVAL_MS
  const set =
    deps.setInterval ??
    ((cb: () => void, ms: number) => {
      const handle = setInterval(cb, ms)
      handle.unref?.()
      return handle
    })
  const clear = deps.clearInterval ?? ((h: TimerHandle) => clearInterval(h as ReturnType<typeof setInterval>))
  let timer: TimerHandle | null = null
  let inFlight: Promise<void> | null = null

  function tick(): Promise<void> {
    inFlight ??= (async () => {
      try {
        await getPoller().refresh()
      } catch {
        // refresh never throws; this guards a replaced poller.
      } finally {
        inFlight = null
      }
    })()
    return inFlight
  }

  return {
    start() {
      if (timer !== null) return
      timer = set(() => void tick(), intervalMs)
    },
    stop() {
      if (timer === null) return
      clear(timer)
      timer = null
    },
    tick,
    get running() {
      return timer !== null
    },
  }
}

const LOOP_KEY = Symbol.for('opendeploy.autoValidateLoop')
type LoopHolder = { [LOOP_KEY]?: AutoValidateLoop }
const holder = globalThis as LoopHolder

/** Starts the process-wide loop, or returns the one already running. Never throws. */
export function startAutoValidateLoop(deps: AutoValidateLoopDeps = {}): AutoValidateLoop {
  let loop = holder[LOOP_KEY]
  if (!loop) {
    loop = createAutoValidateLoop(deps)
    holder[LOOP_KEY] = loop
  }
  loop.start()
  return loop
}

export function stopAutoValidateLoop(): void {
  holder[LOOP_KEY]?.stop()
  delete holder[LOOP_KEY]
}

let defaultPoller: AutoValidatePoller | null = null

/** The poller for the running app, with the default storage, lock, and services. */
export function getAutoValidatePoller(): AutoValidatePoller {
  defaultPoller ??= createAutoValidatePoller()
  return defaultPoller
}

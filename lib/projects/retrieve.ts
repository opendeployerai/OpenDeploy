/**
 * Project_Retrieve: pulls selected metadata from a source Environment into a Local_Project's
 * default Package_Directory, then records a Retrieve_Snapshot as the new baseline (R3, R16.4).
 *
 * - `listChanges` lists the source Environment's Changes through the Change_Finder (R3.1).
 * - `start` checks the project and the Environment, then runs the retrieve as a job tracked in
 *   memory. It runs in place through `OrgGateway.retrieveToProject` (design key decision 3):
 *   `CliOrgGateway` runs `sf project retrieve start` with `cwd` = Project_Root (R3.2, R3.3, R3.7);
 *   `SampleOrgGateway` writes sample bodies without starting a CLI process (R16.4).
 * - On success the job saves a new Retrieve_Snapshot (R3.4). On failure the job carries the
 *   redacted CLI message, and the files and the baseline are left as they were (R3.5).
 *
 * Leaving files unchanged on failure: the CLI writes files as it goes, so a failed or partial
 * retrieve may already have changed the project. Before the run, every file of every
 * Package_Directory is copied into a temporary Staging_Project folder
 * (`<dataDir>/staging/<jobId>/backup`). After a failure, files whose content changed are
 * restored from that copy, files the run added are deleted, and folders the run created are
 * removed when empty. Files outside the Package_Directories (for example the CLI's `.sf`
 * tracking folder) are not part of the project's metadata and are not restored. An edit the
 * Local_User makes to a package file while a retrieve is running is reverted if that retrieve
 * fails. The baseline is untouched on failure because the snapshot is saved only after success.
 *
 * Jobs live in memory for the server's lifetime (the most recent `MAX_KEPT_JOBS`); one retrieve
 * per project runs at a time. Nothing here knows about HTTP or the UI.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { getConfig } from '@/lib/config'
import {
  ChangeFinderError,
  listChanges as defaultListChanges,
  resolveSelection as defaultResolveSelection,
  type FinderListing,
  type ResolveSelectionResult,
} from '@/lib/changes/finder'
import { availability as envAvailability, getOrgRegistry, type Availability } from '@/lib/environments/registry'
import {
  getOrgGateway,
  OrgGatewayError,
  type AuthorizedOrg,
  type CliError,
  type OrgGateway,
  type ProjectRetrieveSelection,
  type RetrieveResult,
} from '@/lib/salesforce'
import { isValidMetadataId } from '@/lib/salesforce/args'
import { isSupportedMetadataType } from '@/lib/salesforce/metadata-types'
import { redactText } from '@/lib/salesforce/redact'
import { removeStagingProject, resolveStagingPath, stagingRoot } from '@/lib/salesforce/staging'
import { getStorage, type Environment, type OrgSourceMode, type Storage } from '@/lib/storage'
import { resolveProjectPath } from './path'
import { createProjectRegistry, type ProjectAvailability, type ProjectRegistry } from './registry'
import { readSfdxProject, type PackageDirectory } from './sfdx-project'
import { buildSnapshot } from './snapshot'
import type { LocalProject } from './types'

export type { ProjectRetrieveSelection } from '@/lib/salesforce'

/** Finished jobs kept for lookup; older ones are forgotten. */
export const MAX_KEPT_JOBS = 100

// --- Types -------------------------------------------------------------------

export type RetrieveJobStatus = 'running' | 'succeeded' | 'failed'

export type ProjectRetrieveJob = {
  id: string
  mode: OrgSourceMode
  projectId: string
  projectLabel: string
  sourceEnvId: string
  sourceLabel: string
  selection: ProjectRetrieveSelection
  status: RetrieveJobStatus
  startedAt: string
  finishedAt: string | null
  /** `Type:FullName` ids of the retrieved components, sorted (set on success). */
  componentIds: string[]
  /** Files the retrieve wrote, relative to the Project_Root (set on success). */
  files: string[]
  /** The redacted failure message (set on failure, R3.5). */
  message: string | null
  /** The CLI error behind the failure, when there was one. Already redacted by the CLI_Runner. */
  error: CliError | null
  /** False only when a failed run's files could not all be restored. */
  filesUnchanged: boolean
}

type Fail<R extends string> = { ok: false; reason: R; message: string }

/** Every reason a retrieve (or the Change listing for one) is refused before it starts. */
export type RetrieveRefusal =
  | Fail<'project_not_found'>
  /** The Project_Root is missing or no longer a DX project (R1.7). */
  | (Fail<'project_unavailable'> & { availability: Extract<ProjectAvailability, { available: false }>['reason'] })
  | Fail<'environment_not_found'>
  | Fail<'environment_removed'>
  /** The org is not authorized or not connected (R3.6). */
  | (Fail<'environment_unavailable'> & { loginCommand: string | null })
  /** `sf org list` or the Change listing failed. */
  | (Fail<'cli_error'> & { error: CliError | null })
  | Fail<'invalid_selection'>
  | (Fail<'unknown_changes'> & { ids: string[] })
  | (Fail<'deleted_changes'> & { ids: string[] })
  | Fail<'retrieve_running'>
  | Fail<'unsupported'>

export type ListRetrieveChangesResult = { ok: true; listing: FinderListing } | RetrieveRefusal

export type StartRetrieveResult =
  | {
      ok: true
      /** The job as it was when it started (`running`). */
      job: ProjectRetrieveJob
      /** Resolves with the finished job. Never rejects. */
      done: Promise<ProjectRetrieveJob>
    }
  | RetrieveRefusal

export type StartRetrieveInput = {
  projectId: string
  sourceEnvId: string
  selection: ProjectRetrieveSelection
}

export interface ProjectRetrieveService {
  /** The source Environment's Changes for the Change picker (R3.1). */
  listChanges(input: { projectId: string; sourceEnvId: string; refresh?: boolean }): Promise<ListRetrieveChangesResult>
  /** Checks the project and Environment, then starts the retrieve job (R3.2–R3.7). */
  start(input: StartRetrieveInput): Promise<StartRetrieveResult>
  /** A job of the current mode, or null. */
  getJob(id: string): ProjectRetrieveJob | null
}

export type ProjectRetrieveFinder = {
  listChanges(envId: string, options: { refresh?: boolean; now?: () => Date }): Promise<FinderListing>
  resolveSelection(envId: string, ids: readonly string[], options: { now?: () => Date }): Promise<ResolveSelectionResult>
}

export type ProjectRetrieveDeps = {
  storage?: () => Storage
  gateway?: () => Promise<OrgGateway>
  /** Only `listOrgs` is needed, for the Environment's availability. */
  orgRegistry?: () => { listOrgs(options?: { refresh?: boolean }): Promise<{ orgs: AuthorizedOrg[] }> }
  projects?: ProjectRegistry
  finder?: ProjectRetrieveFinder
  /** Which mode's projects and Environments to use. Defaults to `config.orgSource` (R16.6). */
  mode?: () => OrgSourceMode
  now?: () => Date
  /** Data_Directory holding the `staging` folder for backups. Defaults to `config.dataDir`. */
  dataDir?: () => string
  /** Where jobs are kept. Defaults to a process-wide store. */
  jobs?: Map<string, ProjectRetrieveJob>
}

// --- Helpers -------------------------------------------------------------------

function toCliError(error: unknown): CliError {
  if (error instanceof OrgGatewayError) return { ...error.error, message: redactText(error.error.message) }
  const message = error instanceof Error && error.message ? error.message : String(error)
  const name = error instanceof Error ? error.name : 'Error'
  return { kind: 'command_failed', name, message: redactText(message) }
}

function projectUnavailableMessage(reason: 'missing_root' | 'not_a_project'): string {
  return reason === 'missing_root'
    ? 'The project is unavailable: its folder cannot be found.'
    : 'The project is unavailable: the folder is no longer a Salesforce DX project.'
}

/** A retrieve that reported problems or wrote nothing is a failure. */
function retrieveFailure(result: RetrieveResult): string | null {
  if (result.problems.length > 0) {
    return result.problems.map((problem) => `${problem.changeId}: ${problem.problem}`).join('\n')
  }
  if (result.files.length === 0) return 'The retrieve returned no files.'
  return null
}

/** Checks the selection's shape; returns a cleaned copy or a refusal. */
function checkSelection(selection: ProjectRetrieveSelection | undefined): { ok: true; selection: ProjectRetrieveSelection } | Fail<'invalid_selection'> {
  const invalid = (message: string): Fail<'invalid_selection'> => ({ ok: false, reason: 'invalid_selection', message })
  if (!selection || typeof selection !== 'object') return invalid('Choose changes, metadata types, or a manifest to retrieve.')
  switch (selection.kind) {
    case 'changes': {
      const ids = Array.isArray(selection.changeIds) ? [...new Set(selection.changeIds)] : []
      if (ids.length === 0) return invalid('Choose at least one change to retrieve.')
      const bad = ids.filter((id) => typeof id !== 'string' || !isValidMetadataId(id))
      if (bad.length > 0) return invalid(`Not a valid change id: ${bad.map((id) => JSON.stringify(id)).join(', ')}.`)
      return { ok: true, selection: { kind: 'changes', changeIds: ids } }
    }
    case 'types': {
      const types = Array.isArray(selection.metadataTypes) ? [...new Set(selection.metadataTypes)] : []
      if (types.length === 0) return invalid('Choose at least one metadata type to retrieve.')
      const bad = types.filter((type) => typeof type !== 'string' || !isSupportedMetadataType(type))
      if (bad.length > 0) return invalid(`Not a supported metadata type: ${bad.map((t) => JSON.stringify(t)).join(', ')}.`)
      return { ok: true, selection: { kind: 'types', metadataTypes: types } }
    }
    case 'manifest': {
      const manifestPath = typeof selection.manifestPath === 'string' ? selection.manifestPath.trim() : ''
      if (manifestPath === '' || !/\.xml$/i.test(manifestPath)) return invalid('Choose a package.xml manifest inside the project.')
      return { ok: true, selection: { kind: 'manifest', manifestPath } }
    }
    default:
      return invalid('Choose changes, metadata types, or a manifest to retrieve.')
  }
}

// --- Package directory backup ----------------------------------------------------

/** Root-relative files (with sha256) and folders under every Package_Directory. */
type Tree = { files: Map<string, string>; dirs: Set<string> }

function normalizeDir(rel: string): string {
  return rel
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s !== '' && s !== '.')
    .join('/')
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * Walks every Package_Directory, hashing each file. When `backupDir` is given, each file is
 * also copied there under its root-relative path. Paths are contained by resolveProjectPath;
 * symlinks are not followed (the same files `buildSnapshot` sees).
 */
async function captureTree(root: string, packageDirs: PackageDirectory[], backupDir: string | null): Promise<Tree> {
  const tree: Tree = { files: new Map(), dirs: new Set() }
  const walk = async (dirRel: string): Promise<void> => {
    const dir = await resolveProjectPath(root, dirRel)
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (isMissing(error)) return
      throw error
    }
    tree.dirs.add(dirRel)
    for (const entry of entries) {
      const childRel = dirRel === '' ? entry.name : `${dirRel}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(childRel)
      } else if (entry.isFile()) {
        const content = await readFile(await resolveProjectPath(root, childRel))
        tree.files.set(childRel, createHash('sha256').update(content).digest('hex'))
        if (backupDir !== null) {
          const copy = path.join(backupDir, ...childRel.split('/'))
          await mkdir(path.dirname(copy), { recursive: true })
          await writeFile(copy, content)
        }
      }
    }
  }
  for (const pkg of packageDirs) {
    const rel = normalizeDir(pkg.path)
    if (!tree.dirs.has(rel)) await walk(rel)
  }
  return tree
}

/**
 * Puts the Package_Directories back as `before` recorded them: changed or missing files are
 * copied back, added files are deleted, and folders the run created are removed when empty.
 * Returns false when some file could not be restored.
 */
async function restoreTree(root: string, packageDirs: PackageDirectory[], before: Tree, backupDir: string): Promise<boolean> {
  let complete = true
  let after: Tree
  try {
    after = await captureTree(root, packageDirs, null)
  } catch {
    after = { files: new Map(), dirs: new Set() }
    complete = false
  }
  for (const [rel, sha] of before.files) {
    if (after.files.get(rel) === sha) continue
    try {
      const target = await resolveProjectPath(root, rel)
      await mkdir(path.dirname(target), { recursive: true })
      await copyFile(path.join(backupDir, ...rel.split('/')), target)
    } catch {
      complete = false
    }
  }
  for (const rel of after.files.keys()) {
    if (before.files.has(rel)) continue
    try {
      await rm(await resolveProjectPath(root, rel), { force: true })
    } catch {
      complete = false
    }
  }
  const created = [...after.dirs].filter((dir) => !before.dirs.has(dir)).sort((a, b) => b.length - a.length)
  for (const rel of created) {
    // rmdir only removes empty folders, so nothing the Local_User put there is lost.
    await rmdir(await resolveProjectPath(root, rel)).catch(() => undefined)
  }
  return complete
}

// --- Service ------------------------------------------------------------------

const JOBS_KEY = Symbol.for('opendeploy.projectRetrieveJobs')
type JobsHolder = { [JOBS_KEY]?: Map<string, ProjectRetrieveJob> }

function defaultJobs(): Map<string, ProjectRetrieveJob> {
  const holder = globalThis as JobsHolder
  holder[JOBS_KEY] ??= new Map()
  return holder[JOBS_KEY]
}

/** Test hook: forget every retrieve job. */
export function clearRetrieveJobsForTests(): void {
  defaultJobs().clear()
}

export function createProjectRetrieveService(deps: ProjectRetrieveDeps = {}): ProjectRetrieveService {
  const storage = deps.storage ?? getStorage
  const gateway = deps.gateway ?? getOrgGateway
  const orgRegistry = deps.orgRegistry ?? getOrgRegistry
  const mode = deps.mode ?? (() => getConfig().orgSource)
  const projects = deps.projects ?? createProjectRegistry({ storage, mode })
  const finder: ProjectRetrieveFinder = deps.finder ?? {
    listChanges: defaultListChanges,
    resolveSelection: defaultResolveSelection,
  }
  const now = deps.now ?? (() => new Date())
  const dataDir = deps.dataDir ?? (() => getConfig().dataDir)
  const jobs = deps.jobs ?? defaultJobs()

  type Ready = { project: LocalProject; packageDirs: PackageDirectory[]; defaultPackageDir: string; env: Environment }

  /** The project (available) and the source Environment (saved, active, available), or a refusal. */
  async function prepare(projectId: string, sourceEnvId: string): Promise<({ ok: true } & Ready) | RetrieveRefusal> {
    const project = await projects.get(projectId)
    if (!project) return { ok: false, reason: 'project_not_found', message: 'The project was not found.' }
    const projectState = await projects.availability(project)
    if (!projectState.available) {
      return {
        ok: false,
        reason: 'project_unavailable',
        availability: projectState.reason,
        message: projectUnavailableMessage(projectState.reason),
      }
    }
    const parsed = await readSfdxProject(project.root)
    if (!parsed.ok) {
      return { ok: false, reason: 'project_unavailable', availability: 'not_a_project', message: projectUnavailableMessage('not_a_project') }
    }

    const env = await storage().environments.get(sourceEnvId)
    if (!env || env.mode !== mode()) {
      return { ok: false, reason: 'environment_not_found', message: 'Choose a saved source environment.' }
    }
    if (env.removedAt !== null) {
      return { ok: false, reason: 'environment_removed', message: `The source environment (${env.label}) was removed.` }
    }
    let orgs: AuthorizedOrg[]
    try {
      orgs = (await orgRegistry().listOrgs()).orgs
    } catch (error) {
      const cliError = toCliError(error)
      return { ok: false, reason: 'cli_error', error: cliError, message: cliError.message }
    }
    const state: Availability = envAvailability(env, orgs)
    if (!state.available) {
      const login = state.loginCommand ? ` Run \`${state.loginCommand}\` to authorize it again.` : ''
      return {
        ok: false,
        reason: 'environment_unavailable',
        loginCommand: state.loginCommand,
        message: `The source environment (${env.label}) is not available.${login}`,
      }
    }
    return {
      ok: true,
      project,
      packageDirs: parsed.project.packageDirectories,
      defaultPackageDir: parsed.project.defaultPackageDir.path,
      env,
    }
  }

  function keep(job: ProjectRetrieveJob): void {
    jobs.set(job.id, job)
    if (jobs.size <= MAX_KEPT_JOBS) return
    for (const [id, other] of jobs) {
      if (jobs.size <= MAX_KEPT_JOBS) break
      if (other.status !== 'running') jobs.delete(id)
    }
  }

  /** Runs the retrieve for a started job; always resolves with the finished job. */
  async function run(job: ProjectRetrieveJob, ready: Ready, retrieveToProject: NonNullable<OrgGateway['retrieveToProject']>): Promise<ProjectRetrieveJob> {
    const { project, packageDirs } = ready
    const staging = stagingRoot(dataDir())
    const backupDir = path.join(resolveStagingPath(staging, job.id), 'backup')
    const finish = (patch: Partial<ProjectRetrieveJob>): ProjectRetrieveJob => {
      const finished: ProjectRetrieveJob = { ...job, finishedAt: now().toISOString(), ...patch }
      keep(finished)
      return finished
    }
    const failed = (message: string, error: CliError | null, filesUnchanged: boolean) =>
      finish({ status: 'failed', message: redactText(message), error, filesUnchanged })

    try {
      let before: Tree
      try {
        before = await captureTree(project.root, packageDirs, backupDir)
      } catch (error) {
        // Nothing was retrieved yet, so the project is unchanged.
        return failed(`The project files could not be backed up before the retrieve: ${toCliError(error).message}`, null, true)
      }

      const restoreAndFail = async (message: string, error: CliError | null) => {
        const restored = await restoreTree(project.root, packageDirs, before, backupDir)
        return failed(restored ? message : `${message}\nSome project files could not be restored.`, error, restored)
      }

      let result: RetrieveResult
      try {
        result = await retrieveToProject({
          org: ready.env.username,
          projectRoot: project.root,
          defaultPackageDir: ready.defaultPackageDir,
          selection: job.selection,
        })
      } catch (error) {
        const cliError = toCliError(error)
        return await restoreAndFail(cliError.message, cliError)
      }
      const problem = retrieveFailure(result)
      if (problem !== null) return await restoreAndFail(problem, null)

      const finishedAt = now().toISOString()
      const componentIds = [...new Set(result.files.map((file) => file.changeId))].sort()
      try {
        const snapshot = await buildSnapshot(project.root, packageDirs)
        await storage().retrieveSnapshots.save({
          projectId: project.id,
          sourceEnvId: ready.env.id,
          sourceLabel: ready.env.label,
          componentIds,
          files: snapshot.files,
          finishedAt,
        })
      } catch (error) {
        return await restoreAndFail(`The retrieve finished but its baseline could not be saved: ${toCliError(error).message}`, null)
      }
      const files = [...new Set(result.files.map((file) => file.fileName))].sort()
      return finish({ status: 'succeeded', finishedAt, componentIds, files })
    } catch (error) {
      return failed(toCliError(error).message, null, false)
    } finally {
      await removeStagingProject(staging, job.id).catch(() => undefined)
    }
  }

  return {
    async listChanges(input) {
      const ready = await prepare(input.projectId, input.sourceEnvId)
      if (!ready.ok) return ready
      try {
        return { ok: true, listing: await finder.listChanges(ready.env.id, { refresh: input.refresh, now }) }
      } catch (error) {
        if (error instanceof ChangeFinderError) {
          return { ok: false, reason: error.reason, message: error.message }
        }
        const cliError = toCliError(error)
        return { ok: false, reason: 'cli_error', error: cliError, message: cliError.message }
      }
    },

    async start(input) {
      const checked = checkSelection(input.selection)
      if (!checked.ok) return checked
      let selection = checked.selection

      const ready = await prepare(input.projectId, input.sourceEnvId)
      if (!ready.ok) return ready

      const current = mode()
      const busy = () =>
        [...jobs.values()].some((job) => job.mode === current && job.projectId === ready.project.id && job.status === 'running')
      const running: Fail<'retrieve_running'> = {
        ok: false,
        reason: 'retrieve_running',
        message: 'A retrieve into this project is already running.',
      }
      if (busy()) return running

      const gw = await gateway()
      if (typeof gw.retrieveToProject !== 'function') {
        return { ok: false, reason: 'unsupported', message: 'This org gateway cannot retrieve into a project.' }
      }

      // R3.1: individual Changes must be in the source's current listing and not deleted.
      if (selection.kind === 'changes') {
        const resolved = await finder.resolveSelection(ready.env.id, selection.changeIds, { now })
        if (!resolved.ok) {
          switch (resolved.reason) {
            case 'environment_not_found':
            case 'environment_removed':
              return { ok: false, reason: resolved.reason, message: resolved.message }
            case 'listing_failed':
              return { ok: false, reason: 'cli_error', error: resolved.error, message: redactText(resolved.message) }
            case 'unknown_changes':
              return {
                ok: false,
                reason: 'unknown_changes',
                ids: resolved.ids,
                message: `These changes are not in ${ready.env.label}: ${resolved.ids.join(', ')}.`,
              }
            case 'deleted_changes':
              return {
                ok: false,
                reason: 'deleted_changes',
                ids: resolved.ids,
                message: `Deleted components cannot be retrieved: ${resolved.ids.join(', ')}.`,
              }
          }
        }
        selection = { kind: 'changes', changeIds: resolved.changes.map((change) => change.id) }
      }

      // Checked again with no await before `keep`, so two concurrent starts cannot both run.
      if (busy()) return running
      const job: ProjectRetrieveJob = {
        id: randomUUID(),
        mode: current,
        projectId: ready.project.id,
        projectLabel: ready.project.label,
        sourceEnvId: ready.env.id,
        sourceLabel: ready.env.label,
        selection,
        status: 'running',
        startedAt: now().toISOString(),
        finishedAt: null,
        componentIds: [],
        files: [],
        message: null,
        error: null,
        filesUnchanged: true,
      }
      keep(job)
      const done = run(job, ready, gw.retrieveToProject.bind(gw))
      return { ok: true, job: { ...job }, done }
    },

    getJob(id) {
      const job = jobs.get(id)
      return job && job.mode === mode() ? { ...job } : null
    },
  }
}

let defaultService: ProjectRetrieveService | null = null

/** The Project_Retrieve service for the running app, using the configured storage, gateway, and mode. */
export function getProjectRetrieveService(): ProjectRetrieveService {
  defaultService ??= createProjectRetrieveService()
  return defaultService
}

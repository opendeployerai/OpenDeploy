// Project tools: list_projects ... read_project_file (R12.1 to R12.6).
//
// - `list_projects` lists the Local_Projects of the current mode, leaving out
//   every project at the Agent_Access_Level `off` (R6.7).
// - `create_project` and `register_project` call the Project_Registry, so they
//   get the same validation as the screens (R12.2, R9.10). On top of it, a
//   folder inside the Data_Directory is refused for agents (R9.10), and the new
//   Local_Project gets `full-with-approval` (R6.12).
// - `retrieve_to_project` takes the Project_Lock, refuses with
//   `working_tree_dirty` when Version_Control is on and the Package_Directories
//   have uncommitted changes (R12.4), then starts the Project_Retrieve as an
//   Agent_Job (R12.3, R16.1).
// - `list_local_changes` returns `getLocalChanges` (R12.5).
// - `read_project_file` reads through `resolveReadablePath` (R9.8, R9.9) and
//   serves at most the first 256 KB of a file, in pages of up to 60 KB
//   (R12.6). The pipeline redacts the text before it is sent (R19.4).
//
// Every tool needs the `projects` area, so the pipeline answers `not_available`
// while local-projects-and-version-control is not set up (R17.5).
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { open, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { getConfig } from '@/lib/config'
import { classifyWorkingTree, type LocalChange } from '@/lib/projects/local-changes'
import { getProjectLock } from '@/lib/projects/lock'
import { expandHome, realProjectRoot } from '@/lib/projects/path'
import { projectFolderName, type CreateProjectResult, type LocalProjectView } from '@/lib/projects/registry'
import type { ProjectRetrieveSelection } from '@/lib/projects/retrieve'
import { readSfdxProject } from '@/lib/projects/sfdx-project'
import { isInPackageDirs } from '@/lib/projects/snapshot'
import type { LocalProject } from '@/lib/projects/types'
import { resolveReadablePath } from '../access/file-allow-list'
import type { AgentAccessLevel } from '../access/levels'
import { addresses } from '../addresses'
import type { ErrorSource } from '../errors'
import type { JobResult } from '../jobs/service'
import {
  buildSummary,
  cursorFailure,
  FILE_PAGE_DEFAULT_BYTES,
  FILE_PAGE_MAX_BYTES,
  hashFilters,
  jsonBytes,
  pageText,
  paginate,
} from '../results'
import { PageInput } from '../schema'
import { type AnyToolDefinition, defineTool, type HandlerResult, type ToolContext } from '../tool'

const READ_LOCAL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const
const WRITE_LOCAL = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const
/** Overwrites project files and reaches the org (catalog table: F T F T). */
const RETRIEVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const

/** R12.6: bytes past this are never served. */
export const FILE_SERVE_MAX_BYTES = 256 * 1024
/** The JSON-encoded `content` of one page stays under this, so the result fits the 64 KB cap. */
const FILE_JSON_BUDGET_BYTES = 60 * 1024
const FILE_MIN_PAGE_BYTES = 256

/** Every level but `off`: a Local_Project at `off` is never listed (R6.7). */
const VisibleLevel = z.enum(['read-only', 'non-production', 'full-with-approval'] as const satisfies readonly Exclude<AgentAccessLevel, 'off'>[])

const ProjectLabel = z.string().min(1).max(200).describe('The Local_Project label, from list_projects')

type Failure = { ok: false; failure: ErrorSource }

function inputFailure(field: string, message: string): Failure {
  return { ok: false, failure: { from: 'input', issues: [{ path: [field], message }] } }
}

const UNAVAILABLE: Failure = { ok: false, failure: { from: 'unavailable', area: 'projects' } }

function projectNotFound(label: string): Failure {
  return { ok: false, failure: { from: 'lookup', failure: { code: 'not_found', errorCode: 'not_found', scope: 'project', label } } }
}

/**
 * The project the call names, by label then id. The pipeline has already
 * checked that it exists and is not `off`; only a removal between the two
 * reads makes this miss.
 */
async function findProject(ctx: ToolContext, label: string): Promise<{ ok: true; project: LocalProjectView } | Failure> {
  const registry = ctx.services.projects
  if (!registry) return UNAVAILABLE
  const projects = await registry.list()
  const project = projects.find((p) => p.label === label) ?? projects.find((p) => p.id === label)
  return project ? { ok: true, project } : projectNotFound(label)
}

function isWithin(base: string, target: string): boolean {
  const a = process.platform === 'win32' ? base.toLowerCase() : base
  const b = process.platform === 'win32' ? target.toLowerCase() : target
  const relative = path.relative(a, b)
  if (relative === '') return true
  return !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
}

/** True when `candidate` is the Data_Directory or lies inside it, lexically or after resolving links (R9.10). */
export async function isInsideDataDirectory(candidate: string, dataDir: string = getConfig().dataDir): Promise<boolean> {
  const lexicalData = path.resolve(dataDir)
  const lexicalTarget = path.resolve(expandHome(candidate.trim()))
  if (isWithin(lexicalData, lexicalTarget)) return true
  try {
    const [realData, realTarget] = await Promise.all([realProjectRoot(dataDir), realProjectRoot(candidate)])
    return isWithin(realData, realTarget)
  } catch {
    // An unusable path is left to the Project_Registry, which reports it.
    return false
  }
}

const DATA_DIRECTORY_MESSAGE = 'A project cannot live inside the OpenDeployer data folder. Choose a folder outside it.'

// --- list_projects -----------------------------------------------------------

const ProjectItem = z.object({
  label: z.string(),
  root: z.string(),
  defaultPackageDir: z.string(),
  versionControl: z.boolean(),
  available: z.boolean(),
  /** Why the project cannot be used now; null when it is available. */
  unavailableReason: z.enum(['missing_root', 'not_a_project']).nullable(),
  level: VisibleLevel,
  address: z.string(),
})

export const listProjects = defineTool({
  name: 'list_projects',
  title: 'List projects',
  description:
    'Lists the Local_Projects the agent can access: label, Project_Root, default package directory, whether ' +
    'Version_Control is on, whether the folder is available, and Agent_Access_Level. Use these labels in every ' +
    'other project tool. Changes nothing (reads the local registry and the project folders). Cannot start an ' +
    'Approval_Request.',
  group: 'project',
  category: 'read',
  needs: ['projects'],
  input: z.object({}),
  output: z.object({ projects: z.array(ProjectItem) }),
  annotations: READ_LOCAL,
  targets: () => [],
  summarize: (out) => {
    if (out.projects.length === 0) {
      return buildSummary({
        status: 'No Local_Projects are available to the agent',
        nextAction: 'call create_project or register_project, or ask the user to raise a project level in OpenDeployer',
      })
    }
    const unavailable = out.projects.filter((p) => !p.available)
    return buildSummary({
      status: `${out.projects.length} Local_Project${out.projects.length === 1 ? '' : 's'}${unavailable.length > 0 ? `, ${unavailable.length} unavailable` : ''}`,
      nextAction: unavailable.length > 0 ? "ask the user to restore each unavailable project's folder" : undefined,
      detail: out.projects
        .map((p) => `${p.label} (${p.level}${p.versionControl ? ', version control on' : ''}${p.available ? '' : `, unavailable: ${p.unavailableReason}`})`)
        .join('; '),
    })
  },
  handler: async (_input, ctx) => {
    const registry = ctx.services.projects
    if (!registry) return UNAVAILABLE
    const [projects, levelRows] = await Promise.all([registry.list(), ctx.services.storage.accessLevels.list('project')])
    const levels = new Map(levelRows.map((row) => [row.scopeId, row.level] as const))
    const a = addresses()
    const visible = projects.flatMap((project) => {
      // A missing level counts as `off`, the same reading authorize uses (R6.7).
      const level = levels.get(project.id) ?? 'off'
      if (level === 'off') return []
      return [
        {
          label: project.label,
          root: project.root,
          defaultPackageDir: project.defaultPackageDir,
          versionControl: project.versionControl,
          available: project.availability.available,
          unavailableReason: project.availability.available ? null : project.availability.reason,
          level,
          address: a.project(project.id),
        },
      ]
    })
    return { ok: true, value: { projects: visible } }
  },
})

// --- create_project and register_project ----------------------------------------

const SavedProject = z.object({
  label: z.string(),
  root: z.string(),
  defaultPackageDir: z.string(),
  versionControl: z.boolean(),
  /** Always `full-with-approval` for a project the agent creates or registers (R6.12). */
  level: z.literal('full-with-approval'),
  address: z.string(),
})

type RegistryFailure = Exclude<CreateProjectResult, { ok: true }>

/** A Project_Registry refusal as a tool failure: the CLI error, or the field the message is about. */
function registryFailure(failure: RegistryFailure, folderField: 'root' | 'parentDir'): Failure {
  switch (failure.reason) {
    case 'cli_error':
      return { ok: false, failure: { from: 'cli', error: failure.error } }
    case 'invalid_label':
    case 'invalid_folder_name':
      return inputFailure('label', failure.message)
    default:
      return inputFailure(folderField, failure.message)
  }
}

/** Gives the new project `full-with-approval` (R6.12) and builds the tool output. */
async function saved(ctx: ToolContext, project: LocalProject): Promise<HandlerResult<z.infer<typeof SavedProject>>> {
  await ctx.services.storage.accessLevels.set('project', project.id, 'full-with-approval')
  return {
    ok: true,
    value: {
      label: project.label,
      root: project.root,
      defaultPackageDir: project.defaultPackageDir,
      versionControl: project.versionControl,
      level: 'full-with-approval',
      address: addresses().project(project.id),
    },
  }
}

function savedSummary(verb: string) {
  return (out: z.infer<typeof SavedProject>) =>
    buildSummary({
      status: `${verb} Local_Project ${out.label} at ${out.root} (level full-with-approval)`,
      nextAction: 'call retrieve_to_project to pull metadata, or list_local_changes to see changes',
      detail: `Open it in OpenDeployer: ${out.address}`,
    })
}

export const createProject = defineTool({
  name: 'create_project',
  title: 'Create project',
  description:
    'Creates a new Salesforce DX project folder with `sf project generate` inside parentDir, named after the ' +
    'label, and registers it as a Local_Project with the Agent_Access_Level full-with-approval. Applies the ' +
    'same checks as the OpenDeployer screens and refuses folders inside the OpenDeployer data folder. Changes the ' +
    'local disk and the project registry; does not contact an org. Cannot start an Approval_Request.',
  group: 'project',
  category: 'write-local',
  needs: ['projects'],
  input: z.object({
    label: z.string().max(200).describe('1 to 40 characters, unique among projects; also the new folder name'),
    parentDir: z.string().min(1).max(4096).describe('Absolute path of the folder to create the project in; ~ is expanded'),
  }),
  output: SavedProject,
  annotations: WRITE_LOCAL,
  targets: () => [],
  summarize: savedSummary('Created'),
  handler: async (input, ctx) => {
    const registry = ctx.services.projects
    if (!registry) return UNAVAILABLE
    const name = projectFolderName(input.label)
    if (
      (await isInsideDataDirectory(input.parentDir)) ||
      (name !== null && (await isInsideDataDirectory(path.join(path.resolve(expandHome(input.parentDir.trim())), name))))
    ) {
      return inputFailure('parentDir', DATA_DIRECTORY_MESSAGE)
    }
    const created = await registry.create({ parentDir: input.parentDir, label: input.label })
    if (!created.ok) return registryFailure(created, 'parentDir')
    return saved(ctx, created.project)
  },
})

export const registerProject = defineTool({
  name: 'register_project',
  title: 'Register project',
  description:
    'Registers an existing Salesforce DX project folder (one with sfdx-project.json and a package directory) ' +
    'as a Local_Project with the Agent_Access_Level full-with-approval. Applies the same checks as the ' +
    'OpenDeployer screens and refuses folders inside the OpenDeployer data folder. Changes only the project ' +
    'registry; no files are written. Cannot start an Approval_Request.',
  group: 'project',
  category: 'write-local',
  needs: ['projects'],
  input: z.object({
    label: z.string().max(200).describe('1 to 40 characters, unique among projects'),
    root: z.string().min(1).max(4096).describe('Absolute path of the project folder; ~ is expanded'),
  }),
  output: SavedProject,
  annotations: WRITE_LOCAL,
  targets: () => [],
  summarize: savedSummary('Registered'),
  handler: async (input, ctx) => {
    const registry = ctx.services.projects
    if (!registry) return UNAVAILABLE
    if (await isInsideDataDirectory(input.root)) return inputFailure('root', DATA_DIRECTORY_MESSAGE)
    const registered = await registry.register({ root: input.root, label: input.label })
    if (!registered.ok) return registryFailure(registered, 'root')
    return saved(ctx, registered.project)
  },
})

// --- retrieve_to_project -----------------------------------------------------------

/** Ids and files kept in the job result, so it stays well under the 16 KB row limit. */
const RESULT_LIST_MAX = 50

const RetrieveJobResult = z.object({
  sourceLabel: z.string(),
  componentCount: z.number().int(),
  fileCount: z.number().int(),
  /** The first 50 `Type:FullName` ids, sorted. */
  componentIds: z.array(z.string()),
  /** The first 50 files written, relative to the Project_Root. */
  files: z.array(z.string()),
})

const RetrieveOutput = z.object({
  jobId: z.string(),
  kind: z.literal('retrieve'),
  status: z.enum(['running', 'awaiting_approval', 'succeeded', 'failed', 'canceled']),
  step: z.string().nullable(),
  project: z.string(),
  environment: z.string(),
  /** Set when the retrieve finished inside the start window. */
  result: RetrieveJobResult.nullable(),
  nextAction: z.string(),
  address: z.string(),
})

/** The retrieve_to_project fields of which exactly one is given. */
const SELECTION_FIELDS = ['changes', 'metadataTypes', 'manifest'] as const

/** Exactly one of the three selection fields, as the retrieve service takes it. */
function selectionOf(input: { changes?: string[]; metadataTypes?: string[]; manifest?: string }): ProjectRetrieveSelection | null {
  const given = [input.changes, input.metadataTypes, input.manifest].filter((v) => v !== undefined)
  if (given.length !== 1) return null
  if (input.changes) return { kind: 'changes', changeIds: input.changes }
  if (input.metadataTypes) return { kind: 'types', metadataTypes: input.metadataTypes }
  return { kind: 'manifest', manifestPath: input.manifest as string }
}

/**
 * Files with uncommitted changes inside the Package_Directories, which a
 * retrieve could overwrite (R12.4). Empty when Version_Control is off.
 */
async function dirtyPackageFiles(ctx: ToolContext, project: LocalProject): Promise<{ ok: true; files: string[] } | Failure> {
  if (!project.versionControl) return { ok: true, files: [] }
  const parsed = await readSfdxProject(project.root)
  // The retrieve service reports a project that is no longer a DX project.
  if (!parsed.ok) return { ok: true, files: [] }
  const status = await ctx.services.repo.readStatus(project.root)
  if (!status.ok) return { ok: false, failure: { from: 'git', error: status.error, operation: 'status' } }
  const dirs = parsed.project.packageDirectories
  const files = [...classifyWorkingTree(status.value).keys()].filter((file) => isInPackageDirs(file, dirs)).sort()
  return { ok: true, files }
}

export const retrieveToProject = defineTool({
  name: 'retrieve_to_project',
  title: 'Retrieve to project',
  description:
    "Starts a Project_Retrieve from an Environment's org into a Local_Project's default package directory and " +
    'returns an Agent_Job id; pass exactly one of changes (Change ids from list_changes), metadataTypes, or ' +
    'manifest (a package.xml path inside the project). Overwrites project files, so with Version_Control on it ' +
    'refuses with working_tree_dirty while package files have uncommitted changes. Changes project files; reads ' +
    'the org and changes nothing in it. Cannot start an Approval_Request. Call wait_for_job with the jobId.',
  group: 'project',
  category: 'write-local',
  needs: ['projects'],
  input: z.object({
    project: ProjectLabel,
    environment: z.string().min(1).max(200).describe('The source Environment label, from list_environments'),
    changes: z.array(z.string().min(1).max(400)).min(1).max(500).optional().describe('Change ids such as ApexClass:MyClass'),
    metadataTypes: z.array(z.string().min(1).max(200)).min(1).max(100).optional().describe('Whole metadata types, such as ApexClass'),
    manifest: z.string().min(1).max(1024).optional().describe('A package.xml path relative to the Project_Root'),
  }),
  output: RetrieveOutput,
  annotations: RETRIEVE,
  crossCheck: (input) => {
    const given = SELECTION_FIELDS.filter((field) => input[field] !== undefined)
    if (given.length === 1) return []
    const message = 'pass exactly one of changes, metadataTypes, or manifest'
    return given.length === 0 ? [{ path: ['changes'], message }] : given.map((field) => ({ path: [field], message }))
  },
  // The source org is only read; the project is changed.
  targets: (input) => [
    { scope: 'project', label: input.project },
    { scope: 'environment', label: input.environment, role: 'read' },
  ],
  summarize: (out) =>
    buildSummary({
      status:
        out.status === 'succeeded' && out.result
          ? `Retrieved ${out.result.componentCount} component${out.result.componentCount === 1 ? '' : 's'} (${out.result.fileCount} files) from ${out.environment} into ${out.project}`
          : `Retrieve job ${out.jobId} from ${out.environment} into ${out.project} is ${out.status}`,
      nextAction: out.nextAction,
      detail: `Open the project in OpenDeployer: ${out.address}`,
    }),
  handler: async (input, ctx) => {
    // crossCheck has refused zero or several selections; this only narrows the type.
    const selection = selectionOf(input)
    if (!selection) return inputFailure('changes', 'pass exactly one of changes, metadataTypes, or manifest')

    const found = await findProject(ctx, input.project)
    if (!found.ok) return found
    const project = found.project
    const environments = await ctx.services.registry.listEnvironments()
    const env = environments.find((e) => e.label === input.environment) ?? environments.find((e) => e.id === input.environment)
    if (!env) {
      return {
        ok: false,
        failure: { from: 'lookup', failure: { code: 'not_found', errorCode: 'not_found', scope: 'environment', label: input.environment } },
      }
    }

    // One operation per project at a time, across the Web_App and MCP processes (R4.9, R4.10).
    const lock = await getProjectLock().acquire(project.id, `retrieve from ${env.label}`)
    if (!lock.ok) return { ok: false, failure: { from: 'project_busy', busy: lock, projectLabel: project.label } }

    let handedOff = false
    try {
      const dirty = await dirtyPackageFiles(ctx, project)
      if (!dirty.ok) return dirty
      if (dirty.files.length > 0) {
        return {
          ok: false,
          failure: {
            from: 'retrieve',
            failure: { ok: false, reason: 'dirty_tree', message: 'Uncommitted changes would be overwritten.', files: dirty.files },
            projectLabel: project.label,
          },
        }
      }

      const retrieve = ctx.services.retrieve
      const started = await ctx.services.jobs.start({ kind: 'retrieve', links: { projectId: project.id }, ctx }, async (job) => {
        // From here the run owns the lock and releases it once the retrieve has stopped writing.
        let releaseWhenDone: Promise<unknown> | null = null
        try {
          await job.progress({ step: `retrieving from ${env.label}` })
          const begun = await retrieve.start({ projectId: project.id, sourceEnvId: env.id, selection })
          if (!begun.ok) return { ok: false, failure: { from: 'retrieve', failure: begun, projectLabel: project.label } }

          const aborted = new Promise<null>((resolve) => {
            if (job.signal.aborted) resolve(null)
            else job.signal.addEventListener('abort', () => resolve(null), { once: true })
          })
          const finished = await Promise.race([begun.done, aborted])
          if (finished === null) {
            // Canceled: the job records `canceled`; the retrieve restores or finishes its files first.
            releaseWhenDone = begun.done
            return { ok: false, failure: { from: 'thrown', error: new Error('The retrieve was canceled.') } }
          }
          if (finished.status === 'succeeded') {
            const result: JobResult = {
              sourceLabel: finished.sourceLabel,
              componentCount: finished.componentIds.length,
              fileCount: finished.files.length,
              componentIds: finished.componentIds.slice(0, RESULT_LIST_MAX),
              files: finished.files.slice(0, RESULT_LIST_MAX),
            }
            return { ok: true, result }
          }
          if (finished.error) return { ok: false, failure: { from: 'cli', error: finished.error } }
          return {
            ok: false,
            failure: {
              from: 'retrieve',
              failure: { ok: false, reason: 'cli_error', error: null, message: finished.message ?? 'The retrieve failed.' },
              projectLabel: project.label,
            },
          }
        } finally {
          if (releaseWhenDone) void (releaseWhenDone as Promise<unknown>).finally(() => lock.release())
          else await lock.release()
        }
      })
      handedOff = true

      const view = started.job
      const related = { jobId: view.id }
      if (started.settledEarly && !started.outcome.ok && view.status !== 'canceled') {
        return { ok: false, failure: started.outcome.failure, related }
      }
      const result = view.status === 'succeeded' ? RetrieveJobResult.safeParse(view.result) : null
      const nextAction =
        view.status === 'running'
          ? `call wait_for_job with jobId ${view.id}`
          : view.status === 'succeeded'
            ? 'call list_local_changes to see what changed'
            : (view.nextAction ?? 'call retrieve_to_project again')
      return {
        ok: true,
        related,
        value: {
          jobId: view.id,
          kind: 'retrieve' as const,
          status: view.status,
          step: view.step,
          project: project.label,
          environment: env.label,
          result: result?.success ? result.data : null,
          nextAction,
          address: view.address,
        },
      }
    } finally {
      // Refused before the job started: nothing else will release it.
      if (!handedOff) await lock.release()
    }
  },
})

// --- list_local_changes --------------------------------------------------------------

const LocalChangeItem = z.object({
  /** `Type:FullName`, or `unknown:<path>` for files that map to no component. */
  id: z.string(),
  type: z.string(),
  fullName: z.string(),
  class: z.enum(['added', 'modified', 'deleted']),
  /** Deleted Local_Changes are listed but cannot be selected or committed (R9.7). */
  selectable: z.boolean(),
  files: z.array(z.object({ path: z.string(), class: z.enum(['added', 'modified', 'deleted']) })),
})

const Baseline = z.object({
  /** `retrieve_snapshot` with Version_Control off; `working_tree` (Git, against HEAD) with it on. */
  kind: z.enum(['retrieve_snapshot', 'working_tree']),
  sourceLabel: z.string().nullable(),
  finishedAt: z.string().nullable(),
  currentBranch: z.string().nullable(),
  hasCommits: z.boolean().nullable(),
})

const TOOL_LIST_LOCAL_CHANGES = 'list_local_changes'

export const listLocalChanges = defineTool({
  name: TOOL_LIST_LOCAL_CHANGES,
  title: 'List local changes',
  description:
    "Lists the Local_Changes of a Local_Project, sorted by component id: against the last Project_Retrieve's " +
    "snapshot with Version_Control off, or against Git HEAD with it on. Returns baseline null when the project " +
    'has no baseline yet. Deleted changes are listed with selectable false. Paginated: pass nextCursor back as ' +
    'cursor. Changes nothing (reads the project folder and Git status). Cannot start an Approval_Request.',
  group: 'project',
  category: 'read',
  needs: ['projects'],
  input: PageInput.extend({ project: ProjectLabel }),
  output: z.object({
    project: z.string(),
    /** Null when there is no Retrieve_Snapshot yet (R4.3). */
    baseline: Baseline.nullable(),
    computedAt: z.string().nullable(),
    items: z.array(LocalChangeItem),
    nextCursor: z.string().nullable(),
    total: z.number().int().optional(),
    pageShortened: z.boolean().optional(),
  }),
  annotations: READ_LOCAL,
  targets: (input) => [{ scope: 'project', label: input.project }],
  summarize: (out) => {
    if (out.baseline === null) {
      return buildSummary({
        status: `${out.project} has no baseline to compare against yet`,
        nextAction: 'call retrieve_to_project to record one',
      })
    }
    const total = out.total ?? out.items.length
    return buildSummary({
      status:
        total === 0
          ? `No Local_Changes in ${out.project}`
          : `${total} Local_Change${total === 1 ? '' : 's'} in ${out.project}; showing ${out.items.length}`,
      nextAction: out.nextCursor ? 'call list_local_changes with cursor set to nextCursor for more' : undefined,
      detail: out.baseline.kind === 'working_tree' ? `Against Git HEAD on ${out.baseline.currentBranch ?? 'a detached HEAD'}.` : `Against the retrieve from ${out.baseline.sourceLabel} at ${out.baseline.finishedAt}.`,
    })
  },
  handler: async (input, ctx) => {
    const found = await findProject(ctx, input.project)
    if (!found.ok) return found
    const project = found.project
    const computed = await ctx.services.localChanges.getLocalChanges(project.id)
    switch (computed.status) {
      case 'not_found':
        return projectNotFound(input.project)
      case 'unavailable':
        return {
          ok: false,
          failure: {
            from: 'retrieve',
            failure: { ok: false, reason: 'project_unavailable', availability: computed.reason, message: computed.message },
            projectLabel: project.label,
          },
        }
      case 'git_error':
        return { ok: false, failure: { from: 'git', error: { kind: computed.kind, message: computed.message }, operation: 'status' } }
      case 'no_baseline':
        return { ok: true, value: { project: project.label, baseline: null, computedAt: null, items: [], nextCursor: null, total: 0 } }
      case 'ok':
        break
    }

    const items = [...computed.changes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const paged = paginate(items, (change) => change.id, { cursor: input.cursor, limit: input.limit }, {
      tool: TOOL_LIST_LOCAL_CHANGES,
      filterHash: hashFilters({ project: project.id }),
    })
    if (!paged.ok) return { ok: false, failure: { from: 'cursor', failure: cursorFailure(paged.reason, TOOL_LIST_LOCAL_CHANGES) } }

    const b = computed.baseline
    return {
      ok: true,
      value: {
        project: project.label,
        baseline:
          b.kind === 'retrieve_snapshot'
            ? { kind: b.kind, sourceLabel: b.sourceLabel, finishedAt: b.finishedAt, currentBranch: null, hasCommits: null }
            : { kind: b.kind, sourceLabel: null, finishedAt: null, currentBranch: b.currentBranch, hasCommits: b.hasCommits },
        computedAt: computed.computedAt,
        items: paged.page.items.map(toLocalChangeItem),
        nextCursor: paged.page.nextCursor,
        total: paged.page.total,
      },
    }
  },
})

function toLocalChangeItem(change: LocalChange): z.infer<typeof LocalChangeItem> {
  return {
    id: change.id,
    type: change.type,
    fullName: change.fullName,
    class: change.class,
    selectable: change.class !== 'deleted',
    files: change.files.map((file) => ({ path: file.path, class: file.class })),
  }
}

// --- read_project_file ---------------------------------------------------------------

/** Reads at most the first `limit` bytes of a file. */
async function readHead(absolutePath: string, limit: number): Promise<Buffer> {
  const handle = await open(absolutePath, 'r')
  try {
    const buffer = Buffer.alloc(limit)
    let filled = 0
    while (filled < limit) {
      const { bytesRead } = await handle.read(buffer, filled, limit - filled, filled)
      if (bytesRead === 0) break
      filled += bytesRead
    }
    return buffer.subarray(0, filled)
  } finally {
    await handle.close()
  }
}

/**
 * One page of at most `maxBytes`, shrunk further when JSON escaping (quotes,
 * backslashes, control characters) would push the result past the 64 KB cap.
 * The agent continues at `nextOffset`, so nothing is skipped.
 */
function fittedPage(bytes: Buffer, offset: number, maxBytes: number) {
  let budget = maxBytes
  let page = pageText(bytes, { offset, maxBytes: budget })
  for (;;) {
    const encoded = jsonBytes(page.text)
    if (encoded <= FILE_JSON_BUDGET_BYTES || budget <= FILE_MIN_PAGE_BYTES) return page
    const next = Math.max(FILE_MIN_PAGE_BYTES, Math.floor((budget * FILE_JSON_BUDGET_BYTES) / encoded) - 16)
    budget = next < budget ? next : budget - 1
    page = pageText(bytes, { offset, maxBytes: budget })
  }
}

export const readProjectFile = defineTool({
  name: 'read_project_file',
  title: 'Read project file',
  description:
    "Returns the text of one file inside a Local_Project's folder, in pages: up to maxBytes (default 48 KB, " +
    'at most 60 KB) from the byte offset, with nextOffset for the next page. Only the first 256 KB of a file ' +
    'are served. Files in .git folders, .env* files, and paths outside the project are refused with ' +
    'path_not_allowed. Secrets in the text are redacted. Changes nothing. Cannot start an Approval_Request.',
  group: 'project',
  category: 'read',
  needs: ['projects'],
  input: z.object({
    project: ProjectLabel,
    path: z.string().min(1).max(1024).describe('Path relative to the Project_Root, such as force-app/main/default/classes/A.cls'),
    offset: z.number().int().min(0).max(FILE_SERVE_MAX_BYTES).default(0).describe('Byte offset to start at; use nextOffset'),
    maxBytes: z
      .number()
      .int()
      .min(FILE_MIN_PAGE_BYTES)
      .max(FILE_PAGE_MAX_BYTES)
      .default(FILE_PAGE_DEFAULT_BYTES)
      .describe('Bytes to return, 256 to 61440; default 49152'),
  }),
  output: z.object({
    project: z.string(),
    path: z.string(),
    content: z.string(),
    /** Byte offset of `content` in the file. */
    offset: z.number().int(),
    /** Where the next page starts; null at the end of what is served. */
    nextOffset: z.number().int().nullable(),
    /** The size of the file on disk. */
    sizeBytes: z.number().int(),
    /** Bytes past this are never served (R12.6). */
    servedLimitBytes: z.number().int(),
    /** Set when the file is larger than 256 KB, or when the cap shortened `content`. */
    truncated: z.object({ fields: z.array(z.string()), fullAt: z.string() }).optional(),
  }),
  annotations: READ_LOCAL,
  truncatable: ['content'],
  targets: (input) => [{ scope: 'project', label: input.project }],
  summarize: (out) => {
    const end = out.offset + Buffer.byteLength(out.content, 'utf8')
    return buildSummary({
      status: `Read bytes ${out.offset} to ${end} of ${out.sizeBytes} from ${out.path} in ${out.project}`,
      nextAction: out.nextOffset !== null ? `call read_project_file with offset ${out.nextOffset} for the next page` : undefined,
      detail: out.sizeBytes > out.servedLimitBytes ? `Only the first ${out.servedLimitBytes} bytes of this file are served.` : undefined,
    })
  },
  handler: async (input, ctx) => {
    const found = await findProject(ctx, input.project)
    if (!found.ok) return found
    const project = found.project

    const decision = await resolveReadablePath(project, input.path)
    if (!decision.ok) return { ok: false, failure: { from: 'path', decision, path: input.path } }
    const info = await stat(decision.absolutePath)
    if (!info.isFile()) return inputFailure('path', `${input.path} is a folder, not a file`)

    const served = await readHead(decision.absolutePath, Math.min(info.size, FILE_SERVE_MAX_BYTES))
    const page = fittedPage(served, input.offset, input.maxBytes)
    const relative = path.relative(path.resolve(project.root), decision.absolutePath).split(path.sep).join('/')
    return {
      ok: true,
      value: {
        project: project.label,
        path: relative,
        content: page.text,
        offset: page.offset,
        nextOffset: page.nextOffset,
        sizeBytes: info.size,
        servedLimitBytes: FILE_SERVE_MAX_BYTES,
        ...(info.size > FILE_SERVE_MAX_BYTES
          ? { truncated: { fields: ['content'], fullAt: `only the first ${FILE_SERVE_MAX_BYTES} bytes are served; ask the Local_User to open the file` } }
          : {}),
      },
    }
  },
})

export const projectTools: AnyToolDefinition[] = [
  listProjects,
  createProject,
  registerProject,
  retrieveToProject,
  listLocalChanges,
  readProjectFile,
]

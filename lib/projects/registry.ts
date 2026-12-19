/**
 * Project_Registry: creates, registers, lists, and removes Local_Projects (R1, R2.3, R16.7).
 *
 * - `create` runs `sf project generate --name <name> --output-dir <parent>` through the
 *   CLI_Runner, then registers the generated folder (design key decision 1). In sample mode
 *   it writes the minimal DX layout itself and starts no CLI process (R16.1).
 * - `register` never runs the CLI: it parses `sfdx-project.json` directly.
 * - `remove` deletes only the registration; files on disk are never touched (R1.8).
 *
 * Every result is typed; nothing here knows about HTTP or the UI.
 */
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { getConfig } from '@/lib/config'
import { runSf, type CliCommand, type CliError, type CliResult } from '@/lib/salesforce/cli-runner'
import { getStorage, StorageConstraintError, StorageNotFoundError, type OrgSourceMode, type Storage } from '@/lib/storage'
import { isInsideStaging, ProjectPathError, realProjectRoot } from './path'
import { readSfdxProject } from './sfdx-project'
import type { LocalProject } from './types'

// --- Types -------------------------------------------------------------------

export const MAX_PROJECT_LABEL_LENGTH = 40

/** Time allowed for `sf project generate`. */
export const PROJECT_GENERATE_TIMEOUT_MS = 120_000

export type ProjectAvailability =
  | { available: true }
  | { available: false; reason: 'missing_root' | 'not_a_project' } // R1.7

export type LabelRule = 'empty' | 'too_long' | 'duplicate'

export type LabelValidation = { ok: true; label: string } | { ok: false; rule: LabelRule }

/** One row of the projects list (R1.6). */
export type LocalProjectView = LocalProject & { availability: ProjectAvailability }

type Fail<R extends string> = { ok: false; reason: R; message: string }

export type RegisterFailure =
  | (Fail<'invalid_label'> & { rule: LabelRule })
  | Fail<'invalid_path'>
  | Fail<'inside_staging'>
  | Fail<'root_taken'>
  | Fail<'root_inside_project'>
  | Fail<'not_a_project'>
  | Fail<'invalid_json'>
  | Fail<'no_package_directories'>

export type RegisterProjectResult = { ok: true; project: LocalProject } | RegisterFailure

export type CreateProjectResult =
  | { ok: true; project: LocalProject }
  | RegisterFailure
  | Fail<'invalid_folder_name'>
  | Fail<'folder_not_empty'>
  | (Fail<'cli_error'> & { error: CliError })

export interface ProjectRegistry {
  /** Runs `sf project generate` then registers the generated folder (R1.1, R1.5). */
  create(input: { parentDir: string; label: string }): Promise<CreateProjectResult>
  /** Parses sfdx-project.json and registers an existing folder (R1.2, R1.3). */
  register(input: { root: string; label: string }): Promise<RegisterProjectResult>
  /** Projects of the current mode, oldest first, with availability and the VC flag (R1.6). */
  list(): Promise<LocalProjectView[]>
  /** Null when the id is unknown or belongs to the other mode. */
  get(id: string): Promise<LocalProject | null>
  /** Deletes only the registration, never files on disk (R1.8). Throws StorageNotFoundError. */
  remove(id: string): Promise<void>
  availability(project: LocalProject): Promise<ProjectAvailability>
}

export type ProjectRegistryDeps = {
  storage?: () => Storage
  /** Which mode's projects to use. Defaults to `config.orgSource` (R16.6). */
  mode?: () => OrgSourceMode
  /** Data_Directory holding the `staging` folder. Defaults to `config.dataDir`. */
  dataDir?: () => string
  /** The CLI_Runner. Defaults to `runSf` (R16.7). */
  runSf?: <T>(command: CliCommand) => Promise<CliResult<T>>
}

// --- Pure helpers -----------------------------------------------------------

/**
 * Accepts a label when its trimmed form is 1 to 40 characters and matches no existing label,
 * ignoring case. The first broken rule is reported (R1.4).
 */
export function validateProjectLabel(label: string, existing: string[]): LabelValidation {
  const trimmed = typeof label === 'string' ? label.trim() : ''
  if (trimmed === '') return { ok: false, rule: 'empty' }
  if (trimmed.length > MAX_PROJECT_LABEL_LENGTH) return { ok: false, rule: 'too_long' }
  const lower = trimmed.toLowerCase()
  if (existing.some((other) => other.trim().toLowerCase() === lower)) return { ok: false, rule: 'duplicate' }
  return { ok: true, label: trimmed }
}

export function describeLabelRule(rule: LabelRule): string {
  switch (rule) {
    case 'empty':
      return 'Enter a project label.'
    case 'too_long':
      return `A project label can be at most ${MAX_PROJECT_LABEL_LENGTH} characters.`
    case 'duplicate':
      return 'Another project already uses that label.'
  }
}

/**
 * The folder name passed to `sf project generate --name`: the label with characters that are
 * not allowed in Windows or POSIX folder names replaced by `-`, and trailing dots and spaces
 * removed. Returns null when nothing usable is left.
 */
export function projectFolderName(label: string): string | null {
  const name = label.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/, '')
  if (name === '' || name === '.' || name === '..') return null
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(name)) return null
  return name
}

/** True when `target` is `base` itself or lies inside it. Both absolute. */
function isWithin(base: string, target: string): boolean {
  const relative = path.relative(base, target)
  if (relative === '') return true
  return !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function isWithinPath(base: string, target: string): boolean {
  return process.platform === 'win32' ? isWithin(base.toLowerCase(), target.toLowerCase()) : isWithin(base, target)
}

/** The API version written into a sample-mode project's sfdx-project.json. */
const SAMPLE_SOURCE_API_VERSION = '62.0'

/**
 * Sample mode's stand-in for `sf project generate`: writes the minimal Salesforce DX layout
 * (`sfdx-project.json` and `force-app/main/default`) without starting a CLI process.
 */
async function generateSampleProject(target: string, name: string): Promise<CliResult<unknown>> {
  try {
    await mkdir(path.join(target, 'force-app', 'main', 'default'), { recursive: true })
    const sfdxProject = {
      packageDirectories: [{ path: 'force-app', default: true }],
      name,
      namespace: '',
      sfdcLoginUrl: 'https://login.salesforce.com',
      sourceApiVersion: SAMPLE_SOURCE_API_VERSION,
    }
    await writeFile(path.join(target, 'sfdx-project.json'), `${JSON.stringify(sfdxProject, null, 2)}\n`, { flag: 'wx' })
    return { ok: true, result: undefined, warnings: [] }
  } catch (error) {
    return {
      ok: false,
      error: { kind: 'command_failed', name: 'SampleProjectGenerate', message: `The sample project could not be written: ${(error as Error).message}` },
    }
  }
}

function labelFailure(rule: LabelRule): RegisterFailure {
  return { ok: false, reason: 'invalid_label', rule, message: describeLabelRule(rule) }
}

// --- Service ------------------------------------------------------------------

export function createProjectRegistry(deps: ProjectRegistryDeps = {}): ProjectRegistry {
  const storage = deps.storage ?? getStorage
  const mode = deps.mode ?? (() => getConfig().orgSource)
  const dataDir = deps.dataDir ?? (() => getConfig().dataDir)
  const run = deps.runSf ?? runSf

  /** Rejects a root inside staging or equal to or inside a registered root (R2.3). */
  function checkRootPlacement(root: string, projects: LocalProject[]): RegisterFailure | null {
    if (isInsideStaging(root, dataDir())) {
      return { ok: false, reason: 'inside_staging', message: 'A project cannot live inside the staging folder.' }
    }
    for (const other of projects) {
      if (samePath(other.root, root)) {
        return {
          ok: false,
          reason: 'root_taken',
          message: `The folder ${other.root} is already registered as "${other.label}".`,
        }
      }
      if (isWithinPath(other.root, root)) {
        return {
          ok: false,
          reason: 'root_inside_project',
          message: `The folder is inside the project "${other.label}" (${other.root}).`,
        }
      }
    }
    return null
  }

  async function resolveRoot(input: string): Promise<{ ok: true; root: string } | RegisterFailure> {
    try {
      return { ok: true, root: await realProjectRoot(input) }
    } catch (error) {
      const message = error instanceof ProjectPathError ? error.message : 'The folder path is not valid.'
      return { ok: false, reason: 'invalid_path', message }
    }
  }

  async function registerResolved(root: string, label: string): Promise<RegisterProjectResult> {
    const projects = await storage().projects.list({ mode: mode() })
    const labelCheck = validateProjectLabel(label, projects.map((p) => p.label))
    if (!labelCheck.ok) return labelFailure(labelCheck.rule)
    const placement = checkRootPlacement(root, projects)
    if (placement) return placement

    const parsed = await readSfdxProject(root)
    if (!parsed.ok) {
      switch (parsed.reason) {
        case 'missing':
          return { ok: false, reason: 'not_a_project', message: 'This folder is not a Salesforce DX project.' }
        case 'invalid_json':
          return { ok: false, reason: 'invalid_json', message: 'The sfdx-project.json file is not valid JSON.' }
        case 'no_package_directories':
          return {
            ok: false,
            reason: 'no_package_directories',
            message: 'The sfdx-project.json file lists no package directories.',
          }
      }
    }

    try {
      const project = await storage().projects.create({
        mode: mode(),
        label: labelCheck.label,
        root,
        defaultPackageDir: parsed.project.defaultPackageDir.path,
      })
      // R6.5: while Agent_Access is on, a newly saved Local_Project gets `full-with-approval`.
      if ((await storage().agentSettings.get()).enabled) {
        await storage().accessLevels.fillMissing('project', [project.id])
      }
      return { ok: true, project }
    } catch (error) {
      if (error instanceof StorageConstraintError && error.constraint === 'project_label_taken') {
        return labelFailure('duplicate')
      }
      if (error instanceof StorageConstraintError && error.constraint === 'project_root_taken') {
        return { ok: false, reason: 'root_taken', message: error.message }
      }
      throw error
    }
  }

  async function availability(project: LocalProject): Promise<ProjectAvailability> {
    try {
      const info = await stat(project.root)
      if (!info.isDirectory()) return { available: false, reason: 'missing_root' }
    } catch {
      return { available: false, reason: 'missing_root' }
    }
    const parsed = await readSfdxProject(project.root)
    return parsed.ok ? { available: true } : { available: false, reason: 'not_a_project' }
  }

  async function get(id: string): Promise<LocalProject | null> {
    const project = await storage().projects.get(id)
    return project && project.mode === mode() ? project : null
  }

  return {
    async register(input) {
      const resolved = await resolveRoot(input.root)
      if (!resolved.ok) return resolved
      return registerResolved(resolved.root, input.label)
    },

    async create(input) {
      const projects = await storage().projects.list({ mode: mode() })
      const labelCheck = validateProjectLabel(input.label, projects.map((p) => p.label))
      if (!labelCheck.ok) return labelFailure(labelCheck.rule)
      const name = projectFolderName(labelCheck.label)
      if (name === null) {
        return {
          ok: false,
          reason: 'invalid_folder_name',
          message: 'The label cannot be used as a folder name. Choose another label.',
        }
      }

      const parent = await resolveRoot(input.parentDir)
      if (!parent.ok) return parent
      const target = path.join(parent.root, name)
      const placement = checkRootPlacement(target, projects)
      if (placement) return placement

      // R1.5: an existing target must be an empty folder.
      try {
        const info = await stat(target)
        if (!info.isDirectory() || (await readdir(target)).length > 0) {
          return { ok: false, reason: 'folder_not_empty', message: 'The folder already contains files.' }
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code !== 'ENOENT') {
          return { ok: false, reason: 'invalid_path', message: `The folder ${target} cannot be read.` }
        }
      }

      // Sample mode starts no Salesforce_CLI process (LPVC R16.1, MCP R26.3).
      const generated =
        mode() === 'sample'
          ? await generateSampleProject(target, name)
          : await run<unknown>({
              args: ['project', 'generate', '--name', name, '--output-dir', parent.root],
              timeoutMs: PROJECT_GENERATE_TIMEOUT_MS, class: 'batch',
            })
      if (!generated.ok) {
        return { ok: false, reason: 'cli_error', error: generated.error, message: generated.error.message }
      }

      const resolved = await resolveRoot(target)
      if (!resolved.ok) return resolved
      return registerResolved(resolved.root, labelCheck.label)
    },

    async list() {
      const projects = await storage().projects.list({ mode: mode() })
      return Promise.all(projects.map(async (project) => ({ ...project, availability: await availability(project) })))
    },

    get,

    async remove(id) {
      const project = await get(id)
      if (!project) throw new StorageNotFoundError('project', id)
      await storage().projects.remove(id)
      // Scope ids are polymorphic, so storage has no cascade: drop the level here (R6.4).
      await storage().accessLevels.remove('project', id)
    },

    availability,
  }
}

let defaultRegistry: ProjectRegistry | null = null

/** The registry for the running app, using the configured storage, mode, and CLI_Runner. */
export function getProjectRegistry(): ProjectRegistry {
  defaultRegistry ??= createProjectRegistry()
  return defaultRegistry
}

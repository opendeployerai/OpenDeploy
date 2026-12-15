/**
 * Scratch_Org_Definition resolution (Req 6.2, 6.3, 6.6, 6.7, 14.5).
 *
 * A definition is either OpenDeployer's Default_Definition, stored at
 * `<Data_Directory>/scratch-defs/default.json`, or a JSON file inside a
 * registered Local_Project's Project_Root. The Org_Lifecycle_Manager passes the
 * `path` returned here to `sf org create scratch --definition-file`; it is the
 * file's real path, so a symlink or junction cannot point the CLI elsewhere.
 */
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { ProjectPathError, resolveProjectPath } from '@/lib/projects/path'

/** The Default_Definition: a Developer edition org with no extra features. */
export const DEFAULT_DEFINITION: Readonly<{ orgName: string; edition: string }> = Object.freeze({
  orgName: 'OpenDeployer Scratch Org',
  edition: 'Developer',
})

/** The conventional definition file of an sfdx project, relative to its Project_Root. */
export const PROJECT_SCRATCH_DEF_PATH = 'config/project-scratch-def.json'

/** Largest definition file read, in bytes. Real definitions are a few KB. */
export const MAX_DEFINITION_BYTES = 1024 * 1024

export type DefinitionProblem = 'outside_project' | 'not_found' | 'not_a_file' | 'too_large' | 'unreadable' | 'not_json' | 'no_edition'

/** Rejected definition. `code` matches the `invalid_definition` API error. */
export class DefinitionError extends Error {
  readonly code = 'invalid_definition' as const
  constructor(
    readonly problem: DefinitionProblem,
    message: string,
  ) {
    super(message)
    this.name = 'DefinitionError'
  }
}

export type DefinitionSource =
  | { kind: 'default'; dataDir: string }
  | { kind: 'project'; projectRoot: string; path: string }

export type ResolvedDefinition = {
  /** Real path of the definition file, safe to pass to the Salesforce_CLI. */
  path: string
  edition: string
}

/** `<Data_Directory>/scratch-defs/default.json`. */
export function defaultDefinitionPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'scratch-defs', 'default.json')
}

function isWithin(base: string, target: string): boolean {
  const relative = path.relative(base, target)
  if (relative === '') return true
  return !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

/**
 * Checks that `text` is a JSON object with a non-empty string `edition`
 * (Req 6.7) and returns the edition.
 */
export function parseDefinition(text: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new DefinitionError('not_json', 'The scratch org definition file is not valid JSON.')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DefinitionError('not_json', 'The scratch org definition file must contain a JSON object.')
  }
  const edition = (parsed as Record<string, unknown>).edition
  if (typeof edition !== 'string' || edition.trim() === '') {
    throw new DefinitionError(
      'no_edition',
      'The scratch org definition file has no "edition" value. Add one, for example "edition": "Developer".',
    )
  }
  return edition
}

/** Reads and checks a definition file whose real path is already known to be allowed. */
async function readDefinition(realFile: string): Promise<ResolvedDefinition> {
  let info
  try {
    info = await stat(realFile)
  } catch (error) {
    const code = errnoCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new DefinitionError('not_found', 'The scratch org definition file does not exist.')
    }
    throw new DefinitionError('unreadable', 'The scratch org definition file cannot be read.')
  }
  if (!info.isFile()) throw new DefinitionError('not_a_file', 'The scratch org definition path is not a file.')
  if (info.size > MAX_DEFINITION_BYTES) {
    throw new DefinitionError('too_large', 'The scratch org definition file is larger than 1 MB.')
  }
  let text: string
  try {
    text = await readFile(realFile, 'utf8')
  } catch {
    throw new DefinitionError('unreadable', 'The scratch org definition file cannot be read.')
  }
  // Strip a UTF-8 byte order mark, which some editors add.
  const edition = parseDefinition(text.replace(/^\uFEFF/, ''))
  return { path: realFile, edition }
}

/**
 * Writes the Default_Definition to `<Data_Directory>/scratch-defs/default.json`
 * when it is missing or no longer valid, and returns the file's real path.
 */
export async function ensureDefaultDefinition(dataDir: string): Promise<string> {
  const file = defaultDefinitionPath(dataDir)
  try {
    parseDefinition(await readFile(file, 'utf8'))
  } catch {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(DEFAULT_DEFINITION, null, 2)}\n`, 'utf8')
  }
  return realpath(file)
}

/**
 * Resolves a definition to a file the CLI may read (Req 6.2, 6.6, 6.7, 14.5).
 * A project path (relative to the Project_Root, or absolute) must resolve,
 * after following symlinks and junctions, to a file inside the Project_Root's
 * real path. Throws `DefinitionError` otherwise.
 */
export async function resolveDefinition(source: DefinitionSource): Promise<ResolvedDefinition> {
  if (source.kind === 'default') {
    return readDefinition(await ensureDefaultDefinition(source.dataDir))
  }

  const outside = () =>
    new DefinitionError('outside_project', 'The scratch org definition file must be inside the project folder.')

  if (typeof source.path !== 'string' || source.path.trim() === '') {
    throw new DefinitionError('not_found', 'Choose a scratch org definition file.')
  }
  let lexical: string
  try {
    lexical = await resolveProjectPath(source.projectRoot, source.path)
  } catch (error) {
    if (error instanceof ProjectPathError) throw outside()
    throw error
  }

  let realRoot: string
  let realFile: string
  try {
    realRoot = await realpath(path.resolve(source.projectRoot))
  } catch {
    throw new DefinitionError('not_found', 'The project folder does not exist.')
  }
  try {
    realFile = await realpath(lexical)
  } catch (error) {
    const code = errnoCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new DefinitionError('not_found', 'The scratch org definition file does not exist.')
    }
    throw new DefinitionError('unreadable', 'The scratch org definition file cannot be read.')
  }
  if (!isWithin(realRoot, realFile)) throw outside()
  return readDefinition(realFile)
}

/**
 * Returns `config/project-scratch-def.json` when that file exists inside the
 * Project_Root, for preselection (Req 6.3), or `null`. The file's contents are
 * checked later, when the Local_User submits the creation.
 */
export async function findProjectScratchDef(projectRoot: string): Promise<string | null> {
  try {
    const lexical = await resolveProjectPath(projectRoot, PROJECT_SCRATCH_DEF_PATH)
    const [realRoot, realFile] = await Promise.all([realpath(path.resolve(projectRoot)), realpath(lexical)])
    if (!isWithin(realRoot, realFile)) return null
    const info = await stat(realFile)
    return info.isFile() ? PROJECT_SCRATCH_DEF_PATH : null
  } catch {
    return null
  }
}

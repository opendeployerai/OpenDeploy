/**
 * Comparison of selected Changes between a source and a target org (Req 8.1–8.4).
 *
 * Both orgs are retrieved into one comparison Staging_Project (`source/` and
 * `target/`), the files are grouped per Change, and each Change is compared
 * file by file. The staging folder is always deleted afterwards (Req 15.4).
 * A `CompareSourceProvider` can replace the source-org retrieve, for example
 * with a Local_Project's files; the target is still retrieved (R5.1).
 */

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { getConfig } from '../config'
import { diffLines, type DiffLine } from '../line-diff'
import { parseChangeId } from './args'
import type { OrgGateway, RetrieveResult } from './gateway'
import { getOrgGateway } from './index'
import { createStagingProject, removeStagingProject, stagingRoot as defaultStagingRoot } from './staging'

export type FileComparisonStatus = 'added' | 'modified' | 'unchanged' | 'removed'

export type FileComparison = {
  /** Path relative to the retrieve folder, with `/` separators. */
  path: string
  status: FileComparisonStatus
  /** The edit that moves the target's file onto the source's file. */
  lines: DiffLine[]
}

export type CompareStatus = 'new' | 'modified' | 'unchanged'

export type CompareResult = {
  status: CompareStatus
  files: FileComparison[]
}

export type ChangeComparison =
  | ({ changeId: string; type: string; fullName: string } & CompareResult)
  | {
      changeId: string
      type: string
      fullName: string
      status: 'could-not-compare'
      /** The CLI error message, shown next to "Could not compare" (Req 8.4). */
      message: string
      files: []
    }

/** Shown when the user interface lists a Change that could not be compared. */
export const COULD_NOT_COMPARE_LABEL = 'Could not compare'

/** Message for a Change the source org did not return any files for. */
export const NOT_IN_SOURCE_MESSAGE = 'The component was not found in the source org.'

/** "cannot be found" means the org does not have the component; that is absence, not a failure. */
const NOT_FOUND = /Entity of type '[^']+' named '[^']+' cannot be found/i

function toLines(content: string): string[] {
  return content.split('\n')
}

function byPath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Compares one Change's files. Maps are keyed by path relative to the retrieve
 * folder. `new` when the target has no files, `unchanged` when both maps have
 * the same paths with identical contents, `modified` otherwise (Req 8.2).
 * `files` covers every path in either map, sorted by path (Req 8.3).
 */
export function compareChange(source: Map<string, string>, target: Map<string, string>): CompareResult {
  const paths = [...new Set([...source.keys(), ...target.keys()])].sort(byPath)
  const files = paths.map((filePath): FileComparison => {
    const before = target.get(filePath)
    const after = source.get(filePath)
    if (before === undefined) return { path: filePath, status: 'added', lines: diffLines([], toLines(after!)) }
    if (after === undefined) return { path: filePath, status: 'removed', lines: diffLines(toLines(before), []) }
    if (before === after) return { path: filePath, status: 'unchanged', lines: diffLines(toLines(before), toLines(after)) }
    return { path: filePath, status: 'modified', lines: diffLines(toLines(before), toLines(after)) }
  })

  let status: CompareStatus
  if (target.size === 0) status = 'new'
  else if (files.every((file) => file.status === 'unchanged')) status = 'unchanged'
  else status = 'modified'
  return { status, files }
}

/** One side's retrieve outcome: file contents per Change, or failure messages per Change. */
type SideResult = {
  files: Map<string, Map<string, string>>
  problems: Map<string, string>
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return 'The retrieve failed.'
}

async function retrieveSide(
  gateway: OrgGateway,
  org: string,
  changeIds: string[],
  outputDir: string,
): Promise<SideResult> {
  const side: SideResult = { files: new Map(), problems: new Map() }
  let result: RetrieveResult
  try {
    result = await gateway.retrieve(org, changeIds, outputDir)
  } catch (error) {
    // The whole command failed: every Change on this side could not be retrieved.
    const message = errorMessage(error)
    for (const id of changeIds) side.problems.set(id, message)
    return side
  }

  for (const { changeId, problem } of result.problems) {
    if (NOT_FOUND.test(problem)) continue
    const existing = side.problems.get(changeId)
    side.problems.set(changeId, existing ? `${existing}\n${problem}` : problem)
  }

  for (const file of result.files) {
    if (side.problems.has(file.changeId)) continue
    try {
      const content = await readFile(path.join(outputDir, ...file.fileName.split('/')), 'utf8')
      let perChange = side.files.get(file.changeId)
      if (!perChange) {
        perChange = new Map()
        side.files.set(file.changeId, perChange)
      }
      perChange.set(file.fileName, content)
    } catch (error) {
      side.problems.set(file.changeId, `Could not read the retrieved file ${file.fileName}: ${errorMessage(error)}`)
      side.files.delete(file.changeId)
    }
  }
  return side
}

/**
 * Supplies the source side of a comparison without a source-org retrieve,
 * for example a Local_Project's files read off disk (R5.1). `files` maps each
 * Change id to its files, keyed by the same retrieve-folder-relative paths the
 * target retrieve produces; `problems` holds a message per Change that could
 * not be read (R5.4).
 */
export type CompareSourceProvider = (changeIds: string[]) => Promise<SideResult>

async function provideSide(provider: CompareSourceProvider, changeIds: string[]): Promise<SideResult> {
  try {
    const result = await provider(changeIds)
    return { files: result.files, problems: result.problems }
  } catch (error) {
    // The provider failed as a whole: no Change on the source side could be read.
    const message = errorMessage(error)
    return { files: new Map(), problems: new Map(changeIds.map((id) => [id, message])) }
  }
}

export type CompareChangesInput = {
  /** Username or alias of the source org. Ignored when `options.source` is given. */
  sourceOrg: string
  /** Username or alias of the target org. */
  targetOrg: string
  /** `Type:FullName` ids of the selected Changes. */
  changeIds: string[]
}

export type CompareChangesOptions = {
  gateway?: OrgGateway
  /** Used to locate the staging root when `stagingRoot` is not given. Defaults to `config.dataDir`. */
  dataDir?: string
  stagingRoot?: string
  /** Generates the comparison Staging_Project name. Must return a UUID. */
  uuid?: () => string
  /**
   * Source side provider. When given, the source files come from it and only
   * the target org is retrieved into staging. Defaults to retrieving
   * `input.sourceOrg` (org-to-org compare, R5.5).
   */
  source?: CompareSourceProvider
}

/**
 * Retrieves `changeIds` from both orgs into one comparison Staging_Project
 * and compares each Change (Req 8.1). A Change that fails on either side is
 * marked "Could not compare" and the others are still compared (Req 8.4).
 * Results follow the order of `changeIds`.
 */
export async function compareChanges(
  input: CompareChangesInput,
  options: CompareChangesOptions = {},
): Promise<ChangeComparison[]> {
  const gateway = options.gateway ?? (await getOrgGateway())
  const root = options.stagingRoot ?? defaultStagingRoot(options.dataDir ?? getConfig().dataDir)
  const name = (options.uuid ?? randomUUID)()
  const changeIds = [...new Set(input.changeIds)]

  const project = await createStagingProject(root, name)
  try {
    const source = options.source
      ? await provideSide(options.source, changeIds)
      : await retrieveSide(gateway, input.sourceOrg, changeIds, path.join(project, 'source'))
    const target = await retrieveSide(gateway, input.targetOrg, changeIds, path.join(project, 'target'))

    return changeIds.map((changeId): ChangeComparison => {
      const parsed = parseChangeId(changeId)
      const base = { changeId, type: parsed?.type ?? '', fullName: parsed?.fullName ?? changeId }
      const problem = source.problems.get(changeId) ?? target.problems.get(changeId)
      if (problem !== undefined) return { ...base, status: 'could-not-compare', message: problem, files: [] }

      const sourceFiles = source.files.get(changeId) ?? new Map<string, string>()
      if (sourceFiles.size === 0) {
        return { ...base, status: 'could-not-compare', message: NOT_IN_SOURCE_MESSAGE, files: [] }
      }
      const targetFiles = target.files.get(changeId) ?? new Map<string, string>()
      return { ...base, ...compareChange(sourceFiles, targetFiles) }
    })
  } finally {
    await removeStagingProject(root, name)
  }
}

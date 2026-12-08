/**
 * A Local_Project as the source side of compare and deploy (R5, R6).
 *
 * Files are keyed and laid out relative to their Package_Directory, which is how
 * a retrieve's output folder is laid out (`main/default/classes/X.cls`). That
 * keeps the project side directly comparable with the retrieved target side,
 * and makes a copied selection look like a retrieved one inside a Staging_Project.
 */

import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { componentIdToFiles } from './component-map'
import { resolveProjectPath } from './path'
import type { PackageDirectory } from './sfdx-project'

/** Problem message for a selected Change that has no files in any Package_Directory (R5.4, R6.5). */
export const NOT_IN_PROJECT_MESSAGE = 'The component was not found in the project files.'

/** Thrown when a copy destination would land outside the staging folder. */
export class ProjectSourceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProjectSourceError'
  }
}

export type ProjectChangeFiles = {
  /** Change id → (package-relative path with `/` separators → file content). */
  files: Map<string, Map<string, string>>
  /** Change id → reason the Change could not be read. */
  problems: Map<string, string>
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return 'The file could not be read.'
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * Splits a root-relative file path into its Package_Directory-relative path.
 * The longest matching package path wins, so nested package directories resolve
 * to the innermost one.
 */
function packageRelative(file: string, packageDirs: PackageDirectory[]): string {
  let best: string | null = null
  for (const pkg of packageDirs) {
    const prefix = pkg.path === '' ? '' : `${pkg.path}/`
    if (file.startsWith(prefix) && (best === null || prefix.length > best.length)) best = prefix
  }
  return best === null ? file : file.slice(best.length)
}

/** The files of one Change as `{ file: root-relative, rel: package-relative }`, sorted by root-relative path. */
async function changeFiles(
  root: string,
  packageDirs: PackageDirectory[],
  changeId: string,
): Promise<{ file: string; rel: string }[]> {
  const files = await componentIdToFiles(root, packageDirs, changeId)
  return files.map((file) => ({ file, rel: packageRelative(file, packageDirs) }))
}

/**
 * Reads each selected Change's files off disk from every Package_Directory (R5.6),
 * keyed by package-relative path like the target side of `compareChange`.
 * A Change with no files, or whose files cannot be read, gets a `problems`
 * entry instead of a file map (R5.4).
 */
export async function readProjectChangeFiles(
  root: string,
  packageDirs: PackageDirectory[],
  changeIds: string[],
): Promise<ProjectChangeFiles> {
  const result: ProjectChangeFiles = { files: new Map(), problems: new Map() }
  for (const changeId of new Set(changeIds)) {
    try {
      const files = await changeFiles(root, packageDirs, changeId)
      if (files.length === 0) {
        result.problems.set(changeId, NOT_IN_PROJECT_MESSAGE)
        continue
      }
      const perChange = new Map<string, string>()
      for (const { file, rel } of files) {
        const absolute = await resolveProjectPath(root, file)
        perChange.set(rel, await readFile(absolute, 'utf8'))
      }
      result.files.set(changeId, perChange)
    } catch (error) {
      result.problems.set(changeId, `Could not read the component from the project: ${errorMessage(error)}`)
    }
  }
  return result
}

/** One selected file on disk: root-relative path with `/` separators and the sha256 of its content. */
export type HashedSelectionFile = { changeId: string; path: string; sha256: string }

/**
 * Hashes every file of the selected Changes as it is on disk now, for the
 * deployment selection hash (design decision 7, R6.4). `missing` lists the ids
 * with no files in any Package_Directory (R6.5), in the order of `changeIds`.
 */
export async function hashSelectionFiles(
  root: string,
  packageDirs: PackageDirectory[],
  changeIds: string[],
): Promise<{ files: HashedSelectionFile[]; missing: string[] }> {
  const files: HashedSelectionFile[] = []
  const missing: string[] = []
  for (const changeId of new Set(changeIds)) {
    const paths = await changeFiles(root, packageDirs, changeId)
    if (paths.length === 0) {
      missing.push(changeId)
      continue
    }
    let vanished = false
    const hashed: HashedSelectionFile[] = []
    for (const { file } of paths) {
      try {
        const content = await readFile(await resolveProjectPath(root, file))
        hashed.push({ changeId, path: file, sha256: createHash('sha256').update(content).digest('hex') })
      } catch (error) {
        if (!isMissing(error)) throw error
        vanished = true
      }
    }
    if (vanished) missing.push(changeId)
    else files.push(...hashed)
  }
  return { files, missing }
}

/** Resolves `rel` inside `destDir`, refusing anything that would escape it. */
function destinationPath(destDir: string, rel: string): string {
  const base = path.resolve(destDir)
  const target = path.resolve(base, ...rel.split('/'))
  const relative = path.relative(base, target)
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ProjectSourceError('The copy destination is outside the staging folder.')
  }
  return target
}

/**
 * Copies the files of the selected Changes from every Package_Directory (R6.7)
 * into `destDir`, preserving their package-relative layout, so a deployment
 * never reads the live working tree. `copied` lists the ids whose files were
 * copied; `missing` lists the ids with no files on disk (R6.5). Both follow
 * the order of `changeIds`, without duplicates.
 */
export async function copySelectionIntoStaging(
  root: string,
  packageDirs: PackageDirectory[],
  changeIds: string[],
  destDir: string,
): Promise<{ copied: string[]; missing: string[] }> {
  const copied: string[] = []
  const missing: string[] = []
  for (const changeId of new Set(changeIds)) {
    const files = await changeFiles(root, packageDirs, changeId)
    if (files.length === 0) {
      missing.push(changeId)
      continue
    }
    let vanished = false
    for (const { file, rel } of files) {
      const source = await resolveProjectPath(root, file)
      const target = destinationPath(destDir, rel)
      await mkdir(path.dirname(target), { recursive: true })
      try {
        await copyFile(source, target)
      } catch (error) {
        // Deleted between listing and copying: the component is no longer complete on disk.
        if (!isMissing(error)) throw error
        vanished = true
      }
    }
    if (vanished) missing.push(changeId)
    else copied.push(changeId)
  }
  return { copied, missing }
}

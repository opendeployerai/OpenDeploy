import { realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { stagingRoot } from '@/lib/salesforce/staging'

/** Thrown when a path falls outside its Project_Root or is otherwise rejected (R2.2, R2.3). */
export class ProjectPathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProjectPathError'
  }
}

/** Expands a leading `~` (alone, or followed by `/` or `\`) to the home directory (R2.4). */
export function expandHome(input: string): string {
  if (input === '~') return os.homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(os.homedir(), input.slice(2))
  }
  return input
}

/** True when `target` is `base` itself or lies inside it. Both must be absolute. */
function isWithin(base: string, target: string): boolean {
  const relative = path.relative(base, target)
  if (relative === '') return true
  return !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * Realpaths the deepest existing ancestor of an absolute path and re-appends the missing tail.
 * Symlinks and Windows junctions in the existing part are resolved, so a not-yet-created file
 * under a linked folder is judged by where it would really land.
 */
async function realpathExisting(absolute: string): Promise<string> {
  const missing: string[] = []
  let current = absolute
  for (;;) {
    try {
      const real = await realpath(current)
      return missing.length === 0 ? real : path.join(real, ...missing.reverse())
    } catch (error) {
      if (!isMissing(error)) throw error
      const parent = path.dirname(current)
      if (parent === current) return absolute
      missing.push(path.basename(current))
      current = parent
    }
  }
}

function realpathExistingSync(absolute: string): string {
  const missing: string[] = []
  let current = absolute
  for (;;) {
    try {
      const real = realpathSync.native(current)
      return missing.length === 0 ? real : path.join(real, ...missing.reverse())
    } catch (error) {
      if (!isMissing(error)) return absolute
      const parent = path.dirname(current)
      if (parent === current) return absolute
      missing.push(path.basename(current))
      current = parent
    }
  }
}

/**
 * Resolves `input` to an absolute, normalized, symlink-/junction-resolved path (R2.1, R2.4).
 * A leading `~` is expanded first. When the folder does not exist yet (project creation), its
 * deepest existing ancestor is realpath'd and the rest of the path is appended.
 */
export async function realProjectRoot(input: string): Promise<string> {
  if (typeof input !== 'string' || input.trim() === '' || input.includes('\0')) {
    throw new ProjectPathError('A project folder path is required.')
  }
  return realpathExisting(path.resolve(expandHome(input.trim())))
}

/**
 * Resolves `rel` (relative to `root`, or absolute) and guarantees the result sits inside `root`
 * (R2.2). `''` and `.` address the root itself. The lexical `path.relative` check runs first;
 * then the check is repeated on real paths, so a symlink or junction inside the project cannot
 * escape it. Returns the lexically resolved path. Throws `ProjectPathError` otherwise.
 */
export async function resolveProjectPath(root: string, rel: string): Promise<string> {
  if (typeof root !== 'string' || root === '' || typeof rel !== 'string' || rel.includes('\0')) {
    throw new ProjectPathError('The path is not valid.')
  }
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(resolvedRoot, rel)
  if (!isWithin(resolvedRoot, resolved)) {
    throw new ProjectPathError('The path is outside the project folder.')
  }
  const [realRoot, realTarget] = await Promise.all([
    realpathExisting(resolvedRoot),
    realpathExisting(resolved),
  ])
  if (!isWithin(realRoot, realTarget)) {
    throw new ProjectPathError('The path is outside the project folder.')
  }
  return resolved
}

/** True when `candidate` resolves to the Data_Directory's staging folder or inside it (R2.3). */
export function isInsideStaging(candidate: string, dataDir: string): boolean {
  const staging = stagingRoot(dataDir)
  const target = path.resolve(expandHome(candidate))
  if (isWithin(staging, target)) return true
  return isWithin(realpathExistingSync(staging), realpathExistingSync(target))
}

// File read allow-list for agent file reads (R9.8, R9.9).
//
// Builds on `resolveProjectPath` (containment in the Project_Root, symlinks and
// Windows junctions resolved) and adds the protected-file rules: no path segment
// may equal `.git` in any letter case, and the final segment may not start with
// `.env`. Both rules run on the lexical path the agent asked for and on the
// resolved real path, so a link named `readme.txt` that points at `.env` is
// refused as well. `not_found` is returned only after every allow-list check
// passes, so a refusal never reveals whether a protected file exists.

import fs from 'node:fs/promises'
import path from 'node:path'
import { ProjectPathError, resolveProjectPath } from '@/lib/projects/path'
import type { LocalProject } from '@/lib/projects/types'

export type PathDecision =
  | { ok: true; absolutePath: string }
  | { ok: false; reason: 'path_not_allowed' | 'not_found' }

type Realpath = (p: string) => Promise<string>

const NOT_ALLOWED: PathDecision = { ok: false, reason: 'path_not_allowed' }
const NOT_FOUND: PathDecision = { ok: false, reason: 'not_found' }

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function isWithin(base: string, target: string): boolean {
  const relative = path.relative(base, target)
  if (relative === '') return true
  return !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
}

/** True when the path (relative to the root) hits `.git` anywhere or names an `.env*` file. */
function isProtected(relative: string): boolean {
  const segments = relative.split(/[\\/]+/).filter((s) => s !== '' && s !== '.')
  if (segments.some((s) => s.toLowerCase() === '.git')) return true
  const last = segments[segments.length - 1]
  return last !== undefined && last.toLowerCase().startsWith('.env')
}

/**
 * Realpaths the deepest existing ancestor and re-appends the missing tail.
 * `exists` is false when the full path is missing.
 */
async function realpathExisting(
  absolute: string,
  realpath: Realpath,
): Promise<{ real: string; exists: boolean }> {
  const missing: string[] = []
  let current = absolute
  for (;;) {
    try {
      const real = await realpath(current)
      return missing.length === 0
        ? { real, exists: true }
        : { real: path.join(real, ...missing.reverse()), exists: false }
    } catch (error) {
      if (!isMissing(error)) throw error
      const parent = path.dirname(current)
      if (parent === current) return { real: absolute, exists: false }
      missing.push(path.basename(current))
      current = parent
    }
  }
}

/**
 * Decides whether an agent may read `relativePath` inside `project`'s Project_Root.
 * Returns the absolute (lexical) path on success. Refusals map to the Error_Code
 * `path_not_allowed`; a missing file inside the allow-list maps to `not_found`.
 */
export async function resolveReadablePath(
  project: LocalProject,
  relativePath: string,
  deps?: { realpath?: Realpath },
): Promise<PathDecision> {
  const realpath: Realpath = deps?.realpath ?? ((p) => fs.realpath(p))
  if (typeof relativePath !== 'string') return NOT_ALLOWED

  let resolved: string
  try {
    resolved = await resolveProjectPath(project.root, relativePath)
  } catch (error) {
    if (error instanceof ProjectPathError) return NOT_ALLOWED
    throw error
  }

  const lexicalRoot = path.resolve(project.root)
  if (isProtected(path.relative(lexicalRoot, resolved))) return NOT_ALLOWED

  let realRoot: string
  let target: { real: string; exists: boolean }
  try {
    ;[{ real: realRoot }, target] = await Promise.all([
      realpathExisting(lexicalRoot, realpath),
      realpathExisting(resolved, realpath),
    ])
  } catch (error) {
    // A path the file system refuses to resolve (EACCES, ELOOP, ...) is not readable.
    if ((error as NodeJS.ErrnoException | undefined)?.code) return NOT_ALLOWED
    throw error
  }

  if (!isWithin(realRoot, target.real)) return NOT_ALLOWED
  if (isProtected(path.relative(realRoot, target.real))) return NOT_ALLOWED
  if (!target.exists) return NOT_FOUND
  return { ok: true, absolutePath: resolved }
}

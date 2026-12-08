/**
 * Finds a spawnable `git` so the Git_Runner can run it without a shell
 * (design "Git discovery", R8.1, R16.5).
 *
 * Unlike `sf`, `git` is a real executable on every platform (`git.exe` on
 * Windows), so the located file is spawned directly with no prefix arguments.
 *
 * `OPENDEPLOY_GIT_PATH` overrides discovery. The result is cached per process.
 * A null result means Git is not installed; callers map it to a typed
 * `not_installed` error.
 */

import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { getConfig } from '@/lib/config'

/** How to start Git: `spawn(executable, [...prefixArgs, ...commandArgs])`. */
export type GitLocation = {
  executable: string
  prefixArgs: string[]
}

export type GitLocateOptions = {
  /** OPENDEPLOY_GIT_PATH; null to search PATH. */
  gitPath: string | null
  /** The PATH environment variable. */
  pathEnv: string | undefined
  platform: NodeJS.Platform
  /** Returns true when a regular file exists at the path. Injectable for tests. */
  isFile?: (file: string) => boolean
}

function defaultIsFile(file: string): boolean {
  try {
    return existsSync(file) && statSync(file).isFile()
  } catch {
    return false
  }
}

function toLocation(file: string): GitLocation {
  return { executable: path.resolve(/*turbopackIgnore: true*/ file), prefixArgs: [] }
}

/** Candidate file name for `git` in one PATH directory. */
function pathCandidate(dir: string, platform: NodeJS.Platform): string {
  return path.join(/*turbopackIgnore: true*/ dir, platform === 'win32' ? 'git.exe' : 'git')
}

/** Pure discovery. Returns null when `git` cannot be found (R8.1). */
export function locateGit(options: GitLocateOptions): GitLocation | null {
  const isFile = options.isFile ?? defaultIsFile

  if (options.gitPath !== null) {
    return isFile(options.gitPath) ? toLocation(options.gitPath) : null
  }

  const delimiter = options.platform === 'win32' ? ';' : ':'
  const dirs = (options.pathEnv ?? '')
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter((dir) => dir !== '')

  for (const dir of dirs) {
    const candidate = pathCandidate(dir, options.platform)
    if (isFile(candidate)) return toLocation(candidate)
  }
  return null
}

let cached: GitLocation | null | undefined

/** The process-wide Git location, discovered once and cached. Null when Git is not installed. */
export function getGitLocation(): GitLocation | null {
  if (cached === undefined) {
    cached = locateGit({
      gitPath: getConfig().gitPath,
      pathEnv: process.env.PATH ?? process.env.Path,
      platform: process.platform,
    })
  }
  return cached
}

/** Test helper: forget the cached location so the next lookup searches again. */
export function resetGitLocationForTests(): void {
  cached = undefined
}

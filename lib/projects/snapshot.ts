import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { filePathToComponentId } from './component-map'
import { resolveProjectPath } from './path'
import type { PackageDirectory } from './sfdx-project'
import type { FileHash, SnapshotContent } from './types'

export type { FileHash, SnapshotContent } from './types'

export type LocalChangeClass = 'added' | 'modified' | 'deleted'

export type LocalChange = {
  /** `Type:FullName`, or `unknown:<path>` for files that map to no supported component. */
  id: string
  type: string
  fullName: string
  class: LocalChangeClass
  /** The changed files of this component, sorted by path. */
  files: { path: string; class: LocalChangeClass }[]
}

const UNKNOWN = 'unknown'

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** Strips leading/trailing separators and `./`, so `./force-app/` and `force-app` name the same dir. */
function normalizeDir(rel: string): string {
  return rel
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s !== '' && s !== '.')
    .join('/')
}

/**
 * Adds every regular file under `dirRel` (relative to `root`) to `out`, as root-relative `/` paths.
 * Every directory and file is contained by `resolveProjectPath`. Symlinks are not followed.
 */
async function walkFiles(root: string, dirRel: string, out: Set<string>): Promise<void> {
  const dir = await resolveProjectPath(root, dirRel)
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return
    throw error
  }
  for (const entry of entries) {
    const childRel = dirRel === '' ? entry.name : `${dirRel}/${entry.name}`
    if (entry.isDirectory()) {
      await walkFiles(root, childRel, out)
    } else if (entry.isFile()) {
      out.add(childRel)
    }
  }
}

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

/** Every regular file in every package directory, as sorted root-relative `/` paths. No hashing. */
export async function listPackageFiles(root: string, packageDirs: PackageDirectory[]): Promise<string[]> {
  const paths = new Set<string>()
  for (const pkg of packageDirs) {
    await walkFiles(root, normalizeDir(pkg.path), paths)
  }
  return [...paths].sort()
}

/** True when the root-relative `/` path lies inside one of the package directories. */
export function isInPackageDirs(filePath: string, packageDirs: PackageDirectory[]): boolean {
  return packageDirs.some((pkg) => {
    const dir = normalizeDir(pkg.path)
    return dir === '' || filePath.startsWith(`${dir}/`)
  })
}

/** Walks every package directory and hashes every file. Paths are contained by resolveProjectPath (R3.4). */
export async function buildSnapshot(root: string, packageDirs: PackageDirectory[]): Promise<SnapshotContent> {
  const files: FileHash[] = []
  for (const rel of await listPackageFiles(root, packageDirs)) {
    const abs = await resolveProjectPath(root, rel)
    let content: Buffer
    try {
      content = await readFile(abs)
    } catch (error) {
      // Removed between the walk and the read: it is simply not part of the snapshot.
      if (isMissing(error)) continue
      throw error
    }
    files.push({ path: rel, sha256: sha256(content) })
  }
  return { files }
}

/** The component a root-relative file belongs to, or `unknown:<path>` when none matches. */
export function componentOf(filePath: string): { id: string; type: string; fullName: string } {
  const id = filePathToComponentId(filePath)
  if (id === null) return { id: `${UNKNOWN}:${filePath}`, type: UNKNOWN, fullName: filePath }
  const sep = id.indexOf(':')
  return { id, type: id.slice(0, sep), fullName: id.slice(sep + 1) }
}

type Group = {
  type: string
  fullName: string
  inSnapshot: boolean
  inCurrent: boolean
  changed: { path: string; class: LocalChangeClass }[]
}

/**
 * Classifies each file against the snapshot (added = on disk only, deleted =
 * snapshot only, modified = both but different sha256), then folds files into
 * components via filePathToComponentId. A component is `deleted` only when all
 * its files are deleted; `added` when all its files are added and none were in
 * the snapshot; otherwise `modified` (R4.1, R4.4). Pure: never touches disk or an org (R4.6).
 */
export function diffSnapshot(snapshot: SnapshotContent, current: SnapshotContent): LocalChange[] {
  const before = new Map(snapshot.files.map((f) => [f.path, f.sha256]))
  const after = new Map(current.files.map((f) => [f.path, f.sha256]))
  const groups = new Map<string, Group>()

  for (const filePath of new Set([...before.keys(), ...after.keys()])) {
    const { id, type, fullName } = componentOf(filePath)
    let group = groups.get(id)
    if (!group) {
      group = { type, fullName, inSnapshot: false, inCurrent: false, changed: [] }
      groups.set(id, group)
    }
    const old = before.get(filePath)
    const now = after.get(filePath)
    if (old !== undefined) group.inSnapshot = true
    if (now !== undefined) group.inCurrent = true
    if (old === undefined) group.changed.push({ path: filePath, class: 'added' })
    else if (now === undefined) group.changed.push({ path: filePath, class: 'deleted' })
    else if (old !== now) group.changed.push({ path: filePath, class: 'modified' })
  }

  const changes: LocalChange[] = []
  for (const [id, group] of groups) {
    if (group.changed.length === 0) continue
    const cls: LocalChangeClass = !group.inCurrent ? 'deleted' : !group.inSnapshot ? 'added' : 'modified'
    changes.push({
      id,
      type: group.type,
      fullName: group.fullName,
      class: cls,
      files: group.changed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    })
  }
  return changes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/**
 * Local_Changes of a Local_Project (R4).
 *
 * With Version_Control off, the baseline is the project's Retrieve_Snapshot: every call
 * walks and hashes the Package_Directories again and diffs the result against the
 * snapshot (R4.1, R4.4, R4.5). Nothing here contacts an Environment: the inputs are the
 * files on disk and the stored snapshot only (R4.6).
 *
 * With Version_Control on, the baseline is the Git Working_Tree_Status: the changed,
 * staged, and untracked files inside the Package_Directories, folded into components
 * (R4.2, R4.4). `computeChanges` is the single place that chooses the baseline.
 */
import { getConfig } from '@/lib/config'
import { readStatus as gitReadStatus, type RepoErrorKind, type RepoResult } from '@/lib/git/repo'
import { isUnmerged, type FileStatus, type WorkingTreeStatus } from '@/lib/git/status'
import { getStorage, type OrgSourceMode, type Storage } from '@/lib/storage'
import { createProjectRegistry, type ProjectAvailability } from './registry'
import { readSfdxProject, type PackageDirectory } from './sfdx-project'
import {
  buildSnapshot,
  componentOf,
  diffSnapshot,
  isInPackageDirs,
  listPackageFiles,
  type LocalChange,
  type LocalChangeClass,
} from './snapshot'
import type { LocalProject, RetrieveSnapshot } from './types'

export type { LocalChange, LocalChangeClass } from './snapshot'

/** Which baseline the changes were measured against. */
export type LocalChangesBaseline =
  | {
      kind: 'retrieve_snapshot'
      sourceEnvId: string | null
      sourceLabel: string
      finishedAt: string
    }
  /** Version_Control on: the Git Working_Tree_Status against HEAD (R4.2). */
  | {
      kind: 'working_tree'
      /** null when HEAD is detached. */
      currentBranch: string | null
      /** false on an unborn branch: every file is then added. */
      hasCommits: boolean
    }

export type LocalChangesResult =
  | {
      status: 'ok'
      baseline: LocalChangesBaseline
      changes: LocalChange[]
      /** When this result was computed; every call recomputes (R4.5). */
      computedAt: string
    }
  /** No Retrieve_Snapshot yet: the view states this and offers a Project_Retrieve (R4.3). */
  | { status: 'no_baseline'; message: string; offerRetrieve: true }
  /** The id is unknown or belongs to the other mode. */
  | { status: 'not_found'; message: string }
  /** The Project_Root is missing or no longer a Salesforce DX project (R1.7). */
  | { status: 'unavailable'; reason: Extract<ProjectAvailability, { available: false }>['reason']; message: string }
  /** Version_Control on and Git could not report the Working_Tree_Status (redacted message). */
  | { status: 'git_error'; kind: RepoErrorKind; message: string }

export const NO_BASELINE_MESSAGE =
  'There is no baseline to compare against yet. Retrieve from an org to record one.'

export type LocalChangesDeps = {
  storage?: () => Storage
  /** Which mode's projects to use. Defaults to `config.orgSource` (R16.6). */
  mode?: () => OrgSourceMode
  now?: () => Date
  /** Reads the Working_Tree_Status. Defaults to `lib/git/repo#readStatus`. */
  readStatus?: (root: string) => Promise<RepoResult<WorkingTreeStatus>>
}

const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)

/**
 * The class of each file in a Working_Tree_Status relative to HEAD (R4.4).
 * Untracked and `A` are added; `D` on either side is deleted; a rename deletes
 * its original path and adds the new one; a copy adds the new path only;
 * everything else (including unmerged entries) is modified. A file added to the
 * index and then removed from disk existed in neither HEAD nor the tree, so it
 * is dropped. An entry listed in both `staged` and `changed` is classified once.
 */
export function classifyWorkingTree(status: WorkingTreeStatus): Map<string, LocalChangeClass> {
  const out = new Map<string, LocalChangeClass>()
  const tracked = new Map<string, FileStatus>()
  for (const f of [...status.staged, ...status.changed]) {
    if (!tracked.has(f.path)) tracked.set(f.path, f)
  }
  for (const f of tracked.values()) {
    if (isUnmerged(f)) {
      out.set(f.path, 'modified')
      continue
    }
    const goneFromDisk = f.worktree === 'D'
    if (f.index === 'R' || f.index === 'C') {
      if (f.index === 'R' && f.origPath) out.set(f.origPath, 'deleted')
      if (!goneFromDisk) out.set(f.path, 'added')
    } else if (f.index === 'A') {
      if (!goneFromDisk) out.set(f.path, 'added')
    } else if (f.index === 'D' || goneFromDisk) {
      out.set(f.path, 'deleted')
    } else {
      out.set(f.path, 'modified')
    }
  }
  for (const f of status.untracked) out.set(f.path, 'added')
  return out
}

/**
 * Folds a Working_Tree_Status into components through filePathToComponentId (R4.2, R4.4).
 * Only files inside a Package_Directory count. `presentPaths` are the files now on disk
 * in the package directories: a component is `deleted` only when every changed file is
 * deleted and none of its files remain, `added` only when every changed file is added
 * and every file of it on disk is one of those, and `modified` otherwise. Pure.
 */
export function foldWorkingTree(
  status: WorkingTreeStatus,
  packageDirs: PackageDirectory[],
  presentPaths: readonly string[],
): LocalChange[] {
  type Group = { type: string; fullName: string; changed: { path: string; class: LocalChangeClass }[] }
  const groups = new Map<string, Group>()
  for (const [filePath, cls] of classifyWorkingTree(status)) {
    if (!isInPackageDirs(filePath, packageDirs)) continue
    const { id, type, fullName } = componentOf(filePath)
    let group = groups.get(id)
    if (!group) {
      group = { type, fullName, changed: [] }
      groups.set(id, group)
    }
    group.changed.push({ path: filePath, class: cls })
  }

  const presentByComponent = new Map<string, string[]>()
  for (const p of presentPaths) {
    if (!isInPackageDirs(p, packageDirs)) continue
    const { id } = componentOf(p)
    if (!groups.has(id)) continue
    const list = presentByComponent.get(id) ?? []
    list.push(p)
    presentByComponent.set(id, list)
  }

  const changes: LocalChange[] = []
  for (const [id, group] of groups) {
    const present = presentByComponent.get(id) ?? []
    const added = new Set(group.changed.filter((f) => f.class === 'added').map((f) => f.path))
    let cls: LocalChangeClass = 'modified'
    if (group.changed.every((f) => f.class === 'deleted') && present.length === 0) cls = 'deleted'
    else if (added.size === group.changed.length && present.every((p) => added.has(p))) cls = 'added'
    changes.push({ id, type: group.type, fullName: group.fullName, class: cls, files: group.changed.sort(byPath) })
  }
  return changes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export interface LocalChangesService {
  getLocalChanges(projectId: string): Promise<LocalChangesResult>
}

function unavailableMessage(reason: 'missing_root' | 'not_a_project'): string {
  return reason === 'missing_root'
    ? 'The project folder cannot be found.'
    : 'The project folder is no longer a Salesforce DX project.'
}

export function createLocalChangesService(deps: LocalChangesDeps = {}): LocalChangesService {
  const storage = deps.storage ?? getStorage
  const mode = deps.mode ?? (() => getConfig().orgSource)
  const now = deps.now ?? (() => new Date())
  const readStatus = deps.readStatus ?? gitReadStatus
  const registry = createProjectRegistry({ storage, mode })

  /** Version_Control on: fold the Working_Tree_Status into components (R4.2, R4.4). Re-queries Git every call (R4.5). */
  async function workingTreeChanges(project: LocalProject): Promise<LocalChangesResult> {
    const parsed = await readSfdxProject(project.root)
    if (!parsed.ok) {
      return { status: 'unavailable', reason: 'not_a_project', message: unavailableMessage('not_a_project') }
    }
    const status = await readStatus(project.root)
    if (!status.ok) return { status: 'git_error', kind: status.error.kind, message: status.error.message }
    const dirs = parsed.project.packageDirectories
    const present = await listPackageFiles(project.root, dirs)
    return {
      status: 'ok',
      baseline: { kind: 'working_tree', currentBranch: status.value.currentBranch, hasCommits: status.value.hasCommits },
      changes: foldWorkingTree(status.value, dirs, present),
      computedAt: now().toISOString(),
    }
  }

  /** Version_Control off: rebuild the current snapshot from disk and diff it (R4.1, R4.5, R4.6). */
  async function snapshotChanges(project: LocalProject, snapshot: RetrieveSnapshot): Promise<LocalChangesResult> {
    const parsed = await readSfdxProject(project.root)
    if (!parsed.ok) {
      // The file changed between the availability check and this read.
      return { status: 'unavailable', reason: 'not_a_project', message: unavailableMessage('not_a_project') }
    }
    const current = await buildSnapshot(project.root, parsed.project.packageDirectories)
    return {
      status: 'ok',
      baseline: {
        kind: 'retrieve_snapshot',
        sourceEnvId: snapshot.sourceEnvId,
        sourceLabel: snapshot.sourceLabel,
        finishedAt: snapshot.finishedAt,
      },
      changes: diffSnapshot({ files: snapshot.files }, current),
      computedAt: now().toISOString(),
    }
  }

  /** Chooses the baseline: the Working_Tree_Status with Version_Control on (R4.2), else the Retrieve_Snapshot (R4.1). */
  async function computeChanges(project: LocalProject): Promise<LocalChangesResult> {
    if (project.versionControl) return workingTreeChanges(project)
    const snapshot = await storage().retrieveSnapshots.get(project.id)
    if (!snapshot) return { status: 'no_baseline', message: NO_BASELINE_MESSAGE, offerRetrieve: true }
    return snapshotChanges(project, snapshot)
  }

  return {
    async getLocalChanges(projectId) {
      const project = await registry.get(projectId)
      if (!project) return { status: 'not_found', message: 'The project was not found.' }
      const availability = await registry.availability(project)
      if (!availability.available) {
        return { status: 'unavailable', reason: availability.reason, message: unavailableMessage(availability.reason) }
      }
      return computeChanges(project)
    },
  }
}

/** Local changes for the running app, using the configured storage and mode. */
export function getLocalChanges(projectId: string): Promise<LocalChangesResult> {
  return createLocalChangesService().getLocalChanges(projectId)
}

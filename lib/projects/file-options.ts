/**
 * Options the file routes pass to `listDir` and `readFileView`: change marks from the project's
 * Local_Changes (R5.4, R5.7) and namespace-aware component names (R6.3).
 *
 * The project knows no org, so the only namespace available without the Salesforce_CLI is the
 * project's own `namespace` from sfdx-project.json. Both lookups are best effort: a failure
 * leaves marks or names out rather than failing the request.
 */
import { readFile } from 'node:fs/promises'
import { createNamespaceContext } from '@/lib/changes/enrich'
import { detectNamespace, displayName } from '@/lib/changes/namespace'
import type { FilesOptions } from './files'
import { getLocalChanges, type LocalChangesResult } from './local-changes'
import { resolveProjectPath } from './path'
import { SFDX_PROJECT_FILE } from './sfdx-project'
import type { LocalProject } from './types'

/** The `namespace` of `<root>/sfdx-project.json`, or null when absent, empty, or unreadable. */
export async function projectNamespace(root: string): Promise<string | null> {
  try {
    const data: unknown = JSON.parse(await readFile(await resolveProjectPath(root, SFDX_PROJECT_FILE), 'utf8'))
    const ns = (data as { namespace?: unknown } | null)?.namespace
    return typeof ns === 'string' && ns.trim() !== '' ? ns.trim() : null
  } catch {
    return null
  }
}

/** A `nameOf` hook that detects `ownNamespace` in a component's full name and strips it (R6.2, R6.4). */
export function nameOfFor(ownNamespace: string | null): NonNullable<FilesOptions['nameOf']> {
  const ctx = createNamespaceContext([], ownNamespace)
  return (type, fullName) => {
    const namespace = detectNamespace({ type, fullName }, ctx)
    return { displayName: displayName(type, fullName, namespace), namespace }
  }
}

/** Local_Changes with the Namespace and Display_Name the Local changes tab shows (R4.1, R6.3). */
export function withComponentNames<T extends { type: string; fullName: string; id: string }>(
  changes: readonly T[],
  ownNamespace: string | null,
): (T & { namespace: string | null; displayName: string })[] {
  const nameOf = nameOfFor(ownNamespace)
  return changes.map((change) =>
    change.id.startsWith('unknown:')
      ? { ...change, namespace: null, displayName: change.fullName }
      : { ...change, ...nameOf(change.type, change.fullName) },
  )
}

export type FileOptionsDeps = {
  localChanges?: (projectId: string) => Promise<LocalChangesResult>
}

/** Change marks and naming for one project's file routes. */
export async function fileOptionsFor(project: LocalProject, deps: FileOptionsDeps = {}): Promise<FilesOptions> {
  const localChanges = deps.localChanges ?? getLocalChanges
  const [changes, namespace] = await Promise.all([
    localChanges(project.id).then(
      (result) => (result.status === 'ok' ? result.changes : []),
      () => [],
    ),
    projectNamespace(project.root),
  ])
  return { changes, nameOf: nameOfFor(namespace) }
}

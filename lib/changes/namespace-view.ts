/**
 * Pure helpers for showing namespaces in change lists
 * (pipeline-project-ux-and-org-tracking R6.3, R6.6, R7.3 to R7.5). Client
 * components import this module, so it holds only types and pure functions.
 */

/**
 * The namespace fields an `OrgChange` carries. Older stored selections and
 * other change shapes may not have them, so every field is optional here.
 */
export type NamespaceFields = {
  namespace?: string | null
  displayName?: string
  installed?: boolean
}

/** What `ComponentName` shows: the Display_Name, the Namespace badge, and the full name tooltip. */
export type ComponentNameParts = {
  fullName: string
  displayName: string
  namespace: string | null
}

/** The name parts of a change, falling back to the full name when it has no namespace fields. */
export function componentNameParts(change: { name: string } & NamespaceFields): ComponentNameParts {
  const namespace = change.namespace ? change.namespace : null
  const displayName = change.displayName && change.displayName !== '' ? change.displayName : change.name
  return { fullName: change.name, displayName, namespace }
}

/** The Display_Name used for search and sorting, falling back to the full name. */
export function displayNameOf(change: { name: string } & NamespaceFields): string {
  return componentNameParts(change).displayName
}

/** The fields `filterChangeList` needs, with missing values treated as "no namespace, not installed". */
export function withNamespaceDefaults<T extends NamespaceFields>(
  change: T,
): T & { namespace: string | null; installed: boolean } {
  return { ...change, namespace: change.namespace ?? null, installed: change.installed === true }
}

/** The Namespace filter value for "every namespace". */
export const ALL_NAMESPACES_VALUE = 'all'
/** The Namespace filter value for "No namespace". Two underscores cannot start a namespace prefix. */
export const NO_NAMESPACE_VALUE = '__none__'

export type NamespaceFilterOption = { value: string; label: string; count: number }

/**
 * The Namespace filter options: "No namespace" first, then each Namespace
 * sorted ignoring case, each with its component count (R7.4). Namespaces with
 * no components are left out.
 */
export function namespaceFilterOptions(counts: ReadonlyMap<string | null, number>): NamespaceFilterOption[] {
  const options: NamespaceFilterOption[] = []
  const none = counts.get(null) ?? 0
  if (none > 0) options.push({ value: NO_NAMESPACE_VALUE, label: 'No namespace', count: none })
  const named = [...counts.entries()]
    .filter((entry): entry is [string, number] => entry[0] !== null && entry[1] > 0)
    .sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: 'base' }) || a.localeCompare(b))
  for (const [namespace, count] of named) options.push({ value: namespace, label: namespace, count })
  return options
}

/** The `namespaces` argument of `filterChangeList` for a Namespace filter value. */
export function namespacesForFilterValue(value: string): (string | null)[] | undefined {
  if (value === ALL_NAMESPACES_VALUE) return undefined
  if (value === NO_NAMESPACE_VALUE) return [null]
  return [value]
}

/** The text of the hidden Installed_Components notice (R7.3). */
export function hiddenComponentsMessage(count: number): string {
  return count === 1
    ? '1 managed package component is hidden.'
    : `${count} managed package components are hidden.`
}

/** The warning shown when Installed_Components are selected for a deployment (R7.5). */
export function installedSelectionWarning(count: number): string {
  const subject = count === 1 ? '1 selected component belongs' : `${count} selected components belong`
  return `${subject} to an installed managed package. Components of installed managed packages usually cannot be retrieved or deployed.`
}

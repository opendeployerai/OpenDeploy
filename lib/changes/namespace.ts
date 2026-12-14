/**
 * Namespace handling for Changes (Req 6, 7). Pure functions only: the
 * NamespaceContext is built elsewhere from the CLI and cached per org.
 */

/** Known namespace prefixes of an org, lower-cased. */
export type NamespaceContext = { installed: ReadonlySet<string>; own: string | null }

/** `manageableState` values that mark an installed managed package component (Req 7.1). */
const INSTALLED_STATES: ReadonlySet<string> = new Set([
  'installed',
  'installedEditable',
  'deprecated',
  'deprecatedEditable',
])

type Segment = { text: string; start: number }

/**
 * The parts of a full name with their start offsets. Parts are separated by
 * `.` and `/`, and for `Layout` also by the first `-` (Req 6.2, 6.4).
 */
function splitParts(type: string, fullName: string): Segment[] {
  const layoutDash = type === 'Layout' ? fullName.indexOf('-') : -1
  const parts: Segment[] = []
  let start = 0
  for (let i = 0; i <= fullName.length; i++) {
    const ch = fullName[i]
    const isSeparator = i === fullName.length || ch === '.' || ch === '/' || i === layoutDash
    if (isSeparator) {
      parts.push({ text: fullName.slice(start, i), start })
      start = i + 1
    }
  }
  return parts
}

/** True when `part` starts with `<ns>__` (ignoring case) and has text after it. */
function startsWithPrefix(part: string, ns: string): boolean {
  const head = `${ns}__`
  return part.length > head.length && part.slice(0, head.length).toLowerCase() === head.toLowerCase()
}

/**
 * The Change's Namespace: the CLI's `namespacePrefix` when non-empty (Req 6.1),
 * otherwise the first known prefix (installed or own) that some part of the
 * full name starts with, followed by `__`, ignoring case (Req 6.2). The prefix
 * is returned in the case it has in the full name. Returns null when none matches.
 */
export function detectNamespace(
  change: { type: string; fullName: string; namespacePrefix?: string | null },
  ctx: NamespaceContext,
): string | null {
  const reported = change.namespacePrefix?.trim()
  if (reported) return reported

  const known: string[] = [...ctx.installed]
  if (ctx.own && !ctx.installed.has(ctx.own)) known.push(ctx.own)
  if (known.length === 0) return null

  for (const part of splitParts(change.type, change.fullName)) {
    for (const ns of known) {
      if (startsWithPrefix(part.text, ns)) return part.text.slice(0, ns.length)
    }
  }
  return null
}

/**
 * True when the CLI reports an installed `manageableState`, or when the
 * namespace belongs to an installed package and is not the org's own
 * namespace (Req 7.1, 7.7).
 */
export function isInstalledComponent(
  change: { manageableState?: string | null; namespace: string | null },
  ctx: NamespaceContext,
): boolean {
  if (change.manageableState && INSTALLED_STATES.has(change.manageableState)) return true
  if (!change.namespace) return false
  const ns = change.namespace.toLowerCase()
  if (ctx.own !== null && ns === ctx.own.toLowerCase()) return false
  return ctx.installed.has(ns)
}

/**
 * The full name with `<namespace>__` removed (ignoring case) from the start of
 * each part. Separators and suffixes such as `__c`, `__r`, `__mdt` are kept
 * (Req 6.4). With a null namespace the full name is returned unchanged.
 */
export function displayName(type: string, fullName: string, namespace: string | null): string {
  if (!namespace) return fullName
  const headLength = namespace.length + 2
  let out = ''
  let cursor = 0
  for (const part of splitParts(type, fullName)) {
    if (startsWithPrefix(part.text, namespace)) {
      out += fullName.slice(cursor, part.start)
      cursor = part.start + headLength
    }
  }
  return out + fullName.slice(cursor)
}

/** Case-insensitive substring match on the full name or the Display_Name (Req 6.6). */
export function matchesSearch(change: { fullName: string; displayName: string }, text: string): boolean {
  const needle = text.trim().toLowerCase()
  if (!needle) return true
  return change.fullName.toLowerCase().includes(needle) || change.displayName.toLowerCase().includes(needle)
}

export type ChangeListFilter = {
  showInstalled: boolean
  /** Selected namespaces, `null` for "No namespace". Empty or absent means no namespace filter. */
  namespaces?: readonly (string | null)[]
}

export type ChangeListResult<T> = {
  visible: T[]
  /** Installed_Components hidden because `showInstalled` is off (Req 7.3). */
  hiddenInstalledCount: number
  /** Count per namespace over the changes not hidden as installed; `null` is "No namespace" (Req 7.4). */
  namespaceCounts: Map<string | null, number>
}

/**
 * Hides Installed_Components unless `showInstalled` is on (Req 7.2, 7.3),
 * counts the remaining changes per namespace (Req 7.4), and then keeps the
 * changes whose namespace is selected. Input order is kept.
 */
export function filterChangeList<T extends { namespace: string | null; installed: boolean }>(
  changes: readonly T[],
  filter: ChangeListFilter,
): ChangeListResult<T> {
  const considered = filter.showInstalled ? [...changes] : changes.filter((c) => !c.installed)
  const hiddenInstalledCount = changes.length - considered.length

  const namespaceCounts = new Map<string | null, number>()
  for (const change of considered) {
    namespaceCounts.set(change.namespace, (namespaceCounts.get(change.namespace) ?? 0) + 1)
  }

  const selected = filter.namespaces && filter.namespaces.length > 0 ? new Set(filter.namespaces) : null
  const visible = selected ? considered.filter((c) => selected.has(c.namespace)) : considered

  return { visible, hiddenInstalledCount, namespaceCounts }
}

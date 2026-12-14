/**
 * Tracking_Selection: which components of an Environment the Org_Tracker keeps
 * a history of (Req 8). Pure functions, no I/O.
 */
import { parseChangeId } from '../salesforce/args'
import { isSupportedMetadataType, SUPPORTED_METADATA_TYPES } from '../salesforce/metadata-types'

/**
 * `all` is "All supported metadata" (Req 8.3), `types` are whole supported
 * metadata types, and `components` are `Type:FullName` ids (Req 8.2).
 */
export type TrackingSelection = { all: boolean; types: string[]; components: string[] }

export type SelectionError = {
  code: 'invalid_selection'
  message: string
  /** The entries that were rejected, in input order. */
  invalid: string[]
}

export type SelectionResult<T> = { ok: true; value: T } | { ok: false; error: SelectionError }

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)]
}

/**
 * Accepts a selection whose types are all supported metadata types and whose
 * components are all valid `Type:FullName` ids of a supported type. Anything
 * else is rejected and listed in `error.invalid` (Req 8.2, 8.5). The accepted
 * value has duplicate entries removed.
 */
export function validateSelection(s: TrackingSelection): SelectionResult<TrackingSelection> {
  if (
    typeof s !== 'object' ||
    s === null ||
    typeof s.all !== 'boolean' ||
    !Array.isArray(s.types) ||
    !Array.isArray(s.components)
  ) {
    return {
      ok: false,
      error: {
        code: 'invalid_selection',
        message: 'A tracking selection needs "all", "types", and "components".',
        invalid: [],
      },
    }
  }

  const invalidTypes = s.types.filter((type) => typeof type !== 'string' || !isSupportedMetadataType(type))
  const invalidComponents = s.components.filter((id) => {
    if (typeof id !== 'string') return true
    const parsed = parseChangeId(id)
    return parsed === null || !isSupportedMetadataType(parsed.type)
  })

  if (invalidTypes.length > 0 || invalidComponents.length > 0) {
    const parts: string[] = []
    if (invalidTypes.length > 0) {
      parts.push(`Unsupported metadata type: ${invalidTypes.map(String).join(', ')}.`)
    }
    if (invalidComponents.length > 0) {
      parts.push(
        `Not a valid Type:FullName id of a supported type: ${invalidComponents.map(String).join(', ')}.`,
      )
    }
    return {
      ok: false,
      error: {
        code: 'invalid_selection',
        message: parts.join(' '),
        invalid: [...invalidTypes, ...invalidComponents].map(String),
      },
    }
  }

  return {
    ok: true,
    value: { all: s.all, types: dedupe(s.types), components: dedupe(s.components) },
  }
}

/**
 * True when `changeId` is covered by the selection: "All supported metadata"
 * and the id's type is supported, or the id's type is a selected type, or the
 * id is a selected component (Req 8.2). Invalid ids are never tracked.
 * Callers pass no selection for an Environment whose tracking is off (Req 8.8).
 */
export function isTracked(s: TrackingSelection, changeId: string): boolean {
  const parsed = parseChangeId(changeId)
  if (parsed === null) return false
  if (s.all && isSupportedMetadataType(parsed.type)) return true
  if (s.types.includes(parsed.type)) return true
  return s.components.includes(changeId)
}

/**
 * The metadata types the Org_Tracker must list for this selection. "All
 * supported metadata" covers every supported type; otherwise it is the
 * selected types plus the types of the selected components.
 */
export function trackedTypes(s: TrackingSelection): Set<string> {
  if (s.all) return new Set<string>(SUPPORTED_METADATA_TYPES)
  const types = new Set<string>(s.types)
  for (const id of s.components) {
    const parsed = parseChangeId(id)
    if (parsed) types.add(parsed.type)
  }
  return types
}

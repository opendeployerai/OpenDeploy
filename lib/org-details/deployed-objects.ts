/**
 * Which Object_Describes a deployment may change (org-metadata-cache R9.2).
 *
 * Pure module: no I/O, so the Job_Monitor and tests can use it in any mode.
 */

import { parseChangeId } from '../salesforce/args'

/** Component types whose full name is `Object.Child`, so deploying one changes the parent's describe. */
export const OBJECT_CHILD_TYPES: readonly string[] = ['CustomField', 'ValidationRule', 'RecordType', 'FieldSet', 'ListView']

/**
 * The distinct object API names whose describe a deployment of `componentIds`
 * may change, in first-seen order: `CustomObject:X` gives `X`, and
 * `CustomField:X.Y`, `ValidationRule:X.Y`, `RecordType:X.Y`, `FieldSet:X.Y`,
 * and `ListView:X.Y` give `X`. Invalid ids, other types, and child names
 * without a parent are ignored.
 */
export function deployedObjectNames(componentIds: readonly string[]): string[] {
  const names = new Set<string>()
  for (const id of componentIds) {
    const parsed = parseChangeId(id)
    if (parsed === null) continue
    if (parsed.type === 'CustomObject') {
      names.add(parsed.fullName)
      continue
    }
    if (!OBJECT_CHILD_TYPES.includes(parsed.type)) continue
    const dot = parsed.fullName.indexOf('.')
    if (dot > 0) names.add(parsed.fullName.slice(0, dot))
  }
  return [...names]
}

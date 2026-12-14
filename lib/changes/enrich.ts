/**
 * Turns a listed Change into an `OrgChange` with its Namespace, Display_Name,
 * and Installed_Component flag (pipeline-project-ux-and-org-tracking R6.1,
 * R6.2, R7.1). Shared by the CLI and sample gateways; free of CLI imports so
 * sample mode never loads `child_process`.
 */

import type { SourceChange } from '../deployment-types'
import type { OrgChange } from '../salesforce/gateway'
import { detectNamespace, displayName, isInstalledComponent, type NamespaceContext } from './namespace'

/** No known prefixes: used when the org's namespaces cannot be read. */
export const EMPTY_NAMESPACE_CONTEXT: NamespaceContext = Object.freeze({ installed: new Set<string>(), own: null })

/** A NamespaceContext with lower-cased, trimmed, non-empty prefixes. */
export function createNamespaceContext(installed: Iterable<string>, own: string | null): NamespaceContext {
  const prefixes = new Set<string>()
  for (const prefix of installed) {
    const value = prefix.trim().toLowerCase()
    if (value) prefixes.add(value)
  }
  const ownValue = own?.trim().toLowerCase()
  return { installed: prefixes, own: ownValue ? ownValue : null }
}

/** What the CLI reported about a component's package, when it reported anything. */
export type ReportedPackageInfo = { namespacePrefix?: string | null; manageableState?: string | null }

/** The Change with `namespace`, `displayName`, and `installed` filled in. The id is unchanged (R6.5). */
export function enrichChange(change: SourceChange, ctx: NamespaceContext, reported: ReportedPackageInfo = {}): OrgChange {
  const namespace = detectNamespace(
    { type: change.type, fullName: change.name, namespacePrefix: reported.namespacePrefix },
    ctx,
  )
  return {
    ...change,
    namespace,
    displayName: displayName(change.type, change.name, namespace),
    installed: isInstalledComponent({ manageableState: reported.manageableState, namespace }, ctx),
  }
}

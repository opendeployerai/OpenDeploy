/**
 * Browser-safe helpers for the Sandboxes section of the Orgs_Screen (task
 * 12.5). Pure functions and constants only; they import the pure `args`,
 * `validate`, `sandboxes`, and `reconnect-plan` modules and types, never CLI or
 * server modules.
 */

import type { OrgWithStatus } from '../environments/registry'
import type { DetailMeta } from '../org-details/detail-meta'
import { withRefreshParam } from '../org-details/view-state'
import { SANDBOX_LICENSE_TYPES, validateSandboxDescription, type SandboxLicenseType } from './args'
import { reconnectPlan, type ReconnectPlan } from './reconnect-plan'
import { sandboxUsernameFor } from './sandboxes'
import type { SandboxView } from './service'
import { checkTypedConfirmation, validateOrgAlias, validateSandboxName } from './validate'

export const SANDBOXES_ENDPOINT = '/api/orgs/sandboxes'
export const ORG_OPERATIONS_ENDPOINT = '/api/orgs/operations'

/**
 * How often the screen reads the sandbox list again while a copy is in
 * progress. Each read runs Tooling API queries, so it matches the monitor's
 * 60 s pace (R10.7, R11.3).
 */
export const SANDBOX_LIST_POLL_MS = 60_000

/** R10.11: the CLI has no command that reports remaining sandbox licenses. */
export const SANDBOX_LICENSE_NOTE =
  'The Salesforce CLI does not report how many sandbox licenses remain. Check Setup > Sandboxes in the production org before creating one.'

/** One listed Sandbox as `GET /api/orgs/sandboxes` sends it. */
export type SandboxRowJson = SandboxView

export type SandboxListJson = {
  productionOrg: string
  sandboxes: SandboxRowJson[]
  /** The Sandbox_List's Read_Time and refresh state (org-metadata-cache R2.4). */
  detail?: DetailMeta
}

/** Polling for the sandbox list: every 60 s while a copy is in progress, else off (R10.7, R11.3). */
export function sandboxListRefreshInterval(data: SandboxListJson | undefined): number {
  return data && hasCopyInProgress(data.sandboxes) ? SANDBOX_LIST_POLL_MS : 0
}

/**
 * The URL a read of the sandbox list requests, given the list on screen.
 * While a copy is in progress (the condition that turns polling on) it adds
 * `?refresh=1`, so each 60 s poll reads the copy's progress live instead of
 * the Sandbox_List's Stored_Copy, which can be up to 15 minutes old.
 * Otherwise the read uses the Stored_Copy. The SWR key stays `key` either way,
 * so the Refresh control and polls write the same cache entry.
 */
export function sandboxListReadUrl(key: string, data: SandboxListJson | undefined): string {
  return sandboxListRefreshInterval(data) > 0 ? withRefreshParam(key) : key
}

export function sandboxesEndpoint(productionOrg: string): string {
  return `${SANDBOXES_ENDPOINT}?productionOrg=${encodeURIComponent(productionOrg)}`
}

export function refreshSandboxEndpoint(name: string): string {
  return `${SANDBOXES_ENDPOINT}/${encodeURIComponent(name)}/refresh`
}

export function deleteSandboxEndpoint(name: string): string {
  return `${SANDBOXES_ENDPOINT}/${encodeURIComponent(name)}`
}

export const SANDBOX_LICENSE_LABELS: Record<SandboxLicenseType, string> = {
  DEVELOPER: 'Developer',
  DEVELOPER_PRO: 'Developer Pro',
  PARTIAL: 'Partial Copy',
  FULL: 'Full',
}

export const SANDBOX_LICENSE_OPTIONS: readonly { value: SandboxLicenseType; label: string }[] = SANDBOX_LICENSE_TYPES.map(
  (value) => ({ value, label: SANDBOX_LICENSE_LABELS[value] }),
)

/**
 * The orgs the Sandboxes section can manage: connected production orgs. A
 * production org that is not connected cannot list or create sandboxes.
 */
export function productionOrgOptions(
  orgs: readonly Pick<OrgWithStatus, 'username' | 'alias' | 'orgType' | 'connectedStatus'>[],
): { username: string; label: string }[] {
  return orgs
    .filter((org) => org.orgType === 'production' && org.connectedStatus === 'Connected')
    .map((org) => ({ username: org.username, label: org.alias ? `${org.alias} (${org.username})` : org.username }))
}

/** The picked production org, or the first option when nothing valid is picked. */
export function effectiveProductionOrg(
  picked: string | null,
  options: readonly { username: string }[],
): string | null {
  if (picked !== null && options.some((option) => option.username === picked)) return picked
  return options[0]?.username ?? null
}

/** Copy progress as a whole percentage from 0 to 100, or null when no copy is known. */
export function progressPercent(row: Pick<SandboxRowJson, 'copyProgress'>): number | null {
  if (row.copyProgress === null || !Number.isFinite(row.copyProgress)) return null
  return Math.round(Math.min(100, Math.max(0, row.copyProgress)))
}

/** Whether any listed Sandbox has a copy in progress, so the list should be read again. */
export function hasCopyInProgress(rows: readonly Pick<SandboxRowJson, 'statusKind'>[]): boolean {
  return rows.some((row) => row.statusKind === 'in_progress')
}

// ---------------------------------------------------------------------------
// Create form (R10.3 to R10.5)

export type SandboxFormValues = {
  name: string
  licenseType: SandboxLicenseType
  description: string
  alias: string
  /** An existing Sandbox to clone, or '' for none. */
  sourceSandboxName: string
  saveAsEnvironment: boolean
  label: string
}

export type SandboxFormErrors = Partial<Record<'name' | 'description' | 'alias' | 'label', string>>

export const INITIAL_SANDBOX_FORM: SandboxFormValues = {
  name: '',
  licenseType: 'DEVELOPER',
  description: '',
  alias: '',
  sourceSandboxName: '',
  saveAsEnvironment: false,
  label: '',
}

/**
 * Checks the create form with the server's rules: the Sandbox_Name format and
 * uniqueness ignoring case within the Production_Org (R10.4), the description,
 * an optional Org_Alias, and a label when saving as an Environment. Returns an
 * empty object when the form can go on to the confirmation step.
 */
export function validateSandboxForm(
  values: SandboxFormValues,
  existingNames: readonly string[],
  existingAliases: readonly string[],
): SandboxFormErrors {
  const errors: SandboxFormErrors = {}
  const name = validateSandboxName(values.name, existingNames)
  if (!name.ok) errors.name = name.message
  const description = validateSandboxDescription(values.description)
  if (!description.ok) errors.description = description.message
  if (values.alias !== '') {
    const alias = validateOrgAlias(values.alias, existingAliases)
    if (!alias.ok) errors.alias = alias.message
  }
  if (values.saveAsEnvironment && values.label.trim() === '') {
    errors.label = 'Enter a label for the environment.'
  }
  return errors
}

export function hasFormErrors(errors: SandboxFormErrors): boolean {
  return Object.values(errors).some((message) => message !== undefined)
}

/** The body for `POST /api/orgs/sandboxes`, sent only after the Local_User confirmed (R10.5). */
export type CreateSandboxRequestBody = {
  productionOrg: string
  name: string
  licenseType: SandboxLicenseType
  description: string | null
  alias: string | null
  sourceSandboxName: string | null
  saveAsEnvironment: { label: string } | null
  confirmed: true
}

export function createSandboxRequestBody(productionOrg: string, values: SandboxFormValues): CreateSandboxRequestBody {
  return {
    productionOrg,
    name: values.name,
    licenseType: values.licenseType,
    description: values.description === '' ? null : values.description,
    alias: values.alias === '' ? null : values.alias,
    sourceSandboxName: values.sourceSandboxName === '' ? null : values.sourceSandboxName,
    saveAsEnvironment: values.saveAsEnvironment ? { label: values.label.trim() } : null,
    confirmed: true,
  }
}

// ---------------------------------------------------------------------------
// Refresh and delete (R11.1, R11.5, R11.7, R11.9)

export type SandboxAction = 'refresh' | 'delete'

/** Whether the typed text confirms the action: an exact match, no trimming or case folding (R11.9). */
export function isTypedNameConfirmed(typed: string, name: string): boolean {
  return checkTypedConfirmation(typed, name).ok
}

/** The warning shown before a refresh or deletion (R11.1, R11.5). */
export function sandboxActionWarning(action: SandboxAction, name: string): string {
  return action === 'refresh'
    ? `Refreshing ${name} replaces all metadata and data in the sandbox with a new copy of the production org. This cannot be undone.`
    : `Deleting ${name} deletes the sandbox and all its data. This cannot be undone.`
}

/** The body for the refresh and delete routes. */
export function sandboxActionBody(productionOrg: string, typedName: string): { productionOrg: string; typedName: string } {
  return { productionOrg, typedName }
}

/**
 * How to reconnect a Sandbox that is not authorized in the Salesforce_CLI
 * (R11.7): the username Salesforce gives the copied user and the Sandbox login
 * URL. Mirrors the plan the server sends with `sandbox_not_authorized`.
 */
export function sandboxReconnect(productionUsername: string, name: string): { username: string; plan: ReconnectPlan } {
  const username = sandboxUsernameFor(productionUsername, name)
  return { username, plan: reconnectPlan({ alias: null, username, orgType: 'sandbox', instanceUrl: null }) }
}

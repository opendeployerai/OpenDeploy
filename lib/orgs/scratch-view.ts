/**
 * Browser-safe helpers for the Scratch orgs section of the Orgs_Screen
 * (task 12.3). Pure functions and constants only, like `screen-view.ts`; the
 * imports below are pure modules (`dev-hub.ts` and `validate.ts` have no CLI
 * or Node imports).
 */

import type { DetailMeta } from '../org-details/detail-meta'
import { detailViewState, type DetailView } from '../org-details/view-state'
import type { CreationGate, ScratchOrgRow } from './dev-hub'
import { isExpiringSoon } from './dev-hub'
import { DEFAULT_SCRATCH_DURATION_DAYS, validateDuration, validateOrgAlias } from './validate'

export const SCRATCH_ENDPOINT = '/api/orgs/scratch'
export const SCRATCH_CLEAN_ENDPOINT = '/api/orgs/scratch/clean'
export const QUOTA_REFRESH_ENDPOINT = '/api/orgs/dev-hub/quota?refresh=1'
export const PROJECTS_ENDPOINT = '/api/projects'
export const OPERATIONS_ENDPOINT = '/api/orgs/operations'

/** `GET` returns `{ path }`: `config/project-scratch-def.json` when the project has it, else null (R6.3). */
export function scratchDefinitionEndpoint(projectId: string): string {
  return `${SCRATCH_ENDPOINT}/definitions?projectId=${encodeURIComponent(projectId)}`
}

// ---------------------------------------------------------------------------
// Disabled states (R3.8, R3.9, R4.6)

/** The parts of the Dev Hub view that decide whether creation and deletion are allowed. */
export type ScratchControlsInput = {
  designation: { username: string } | null
  availability: { available: true } | { available: false; message: string } | null
  quota: { ok: true; value: { gate: CreationGate } } | { ok: false } | null
}

export type ControlState = { enabled: true } | { enabled: false; reason: string }

export type ScratchControls = { create: ControlState; delete: ControlState }

export const NO_DEV_HUB_MESSAGE =
  'Choose a Dev Hub to create scratch orgs. Use "Use as Dev Hub" on a Dev Hub org in Connected orgs.'

/**
 * Whether "Create scratch org" and Delete are enabled:
 * - no Designated_Dev_Hub: both disabled with a prompt to choose one (R3.8);
 * - Dev Hub unavailable: both disabled with the availability message (R3.9);
 * - a quota limit at 0: creation disabled, naming the limit (R4.6).
 * A quota that could not be read does not disable creation; the server checks
 * the quota again when the creation is submitted (R6.9).
 */
export function scratchControls(view: ScratchControlsInput | undefined): ScratchControls {
  if (!view || !view.designation) {
    const off: ControlState = { enabled: false, reason: NO_DEV_HUB_MESSAGE }
    return { create: off, delete: off }
  }
  if (view.availability && !view.availability.available) {
    const off: ControlState = {
      enabled: false,
      reason: `The Dev Hub is unavailable: ${view.availability.message}`,
    }
    return { create: off, delete: off }
  }
  const gate = view.quota?.ok ? view.quota.value.gate : null
  const create: ControlState = gate && !gate.allowed ? { enabled: false, reason: gate.message } : { enabled: true }
  return { create, delete: { enabled: true } }
}

// ---------------------------------------------------------------------------
// Row state (R5.4, R5.5)

export type ScratchRowState = 'expired' | 'expiring' | 'active'

/** `expired` when `sf org list` reports it (R5.5), `expiring` within 24 hours (R5.4), else `active`. */
export function scratchRowState(row: Pick<ScratchOrgRow, 'expired' | 'expirationDate'>, now: number): ScratchRowState {
  if (row.expired) return 'expired'
  return isExpiringSoon(row.expirationDate, now) ? 'expiring' : 'active'
}

/** The name shown for a row: its alias, else its username. */
export function scratchRowName(row: Pick<ScratchOrgRow, 'alias' | 'username'>): string {
  return row.alias ?? row.username
}

// ---------------------------------------------------------------------------
// Create form (R6.1 to R6.5, R6.8)

export type ScratchFormValues = {
  alias: string
  /** `default`, or the id of the Local_Project that holds the definition file. */
  definitionProjectId: string
  /** Path of the definition file, relative to the Project_Root. */
  definitionPath: string
  /** Text of the duration field. */
  durationDays: string
  saveAsEnvironment: boolean
  label: string
  /** Id of the Local_Project to push when the org is ready, or empty. */
  pushProjectId: string
}

export const DEFAULT_DEFINITION_CHOICE = 'default'

export const INITIAL_SCRATCH_FORM: ScratchFormValues = {
  alias: '',
  definitionProjectId: DEFAULT_DEFINITION_CHOICE,
  definitionPath: '',
  durationDays: String(DEFAULT_SCRATCH_DURATION_DAYS),
  saveAsEnvironment: false,
  label: '',
  pushProjectId: '',
}

export type ScratchFormErrors = {
  alias?: string
  definitionPath?: string
  durationDays?: string
  label?: string
}

function parseDuration(text: string): number | null {
  const trimmed = text.trim()
  return trimmed === '' ? null : Number(trimmed)
}

/**
 * Checks the create dialog with the server's rules for the alias (R1.5) and
 * duration (R6.5), and that a project definition path and an Environment
 * label are given when they apply. The definition file contents and the
 * remaining label rules are checked by the server (R6.6 to R6.8).
 */
export function validateScratchForm(values: ScratchFormValues, existingAliases: readonly string[]): ScratchFormErrors {
  const errors: ScratchFormErrors = {}
  const alias = validateOrgAlias(values.alias, existingAliases)
  if (!alias.ok) errors.alias = alias.message
  const duration = validateDuration(parseDuration(values.durationDays))
  if (!duration.ok) errors.durationDays = duration.message
  if (values.definitionProjectId !== DEFAULT_DEFINITION_CHOICE && values.definitionPath.trim() === '') {
    errors.definitionPath = 'Enter the path of a JSON definition file inside the project.'
  }
  if (values.saveAsEnvironment && values.label.trim() === '') {
    errors.label = 'Enter a label for the environment.'
  }
  return errors
}

export function hasFormErrors(errors: object): boolean {
  return Object.values(errors).some((value) => value !== undefined)
}

/** The body for `POST /api/orgs/scratch` (`CreateScratchInput`). */
export type ScratchCreateBody = {
  alias: string
  definition: { kind: 'default' } | { kind: 'project'; projectId: string; path: string }
  durationDays: number | null
  saveAsEnvironment: { label: string } | null
  pushProjectId: string | null
}

export function scratchCreateBody(values: ScratchFormValues): ScratchCreateBody {
  return {
    alias: values.alias,
    definition:
      values.definitionProjectId === DEFAULT_DEFINITION_CHOICE
        ? { kind: 'default' }
        : { kind: 'project', projectId: values.definitionProjectId, path: values.definitionPath.trim() },
    durationDays: parseDuration(values.durationDays),
    saveAsEnvironment: values.saveAsEnvironment ? { label: values.label } : null,
    pushProjectId: values.pushProjectId === '' ? null : values.pushProjectId,
  }
}

// ---------------------------------------------------------------------------
// Deletion (R7.1, R7.4, R7.9)

/** One outcome of `DELETE /api/orgs/scratch`, as JSON. */
export type DeleteOutcomeJson =
  | { target: string; ok: true; username: string; method: 'cli' | 'record'; operationId: string; environmentId: string | null }
  | { target: string; ok: false; username: string | null; error: { error: string; code: string }; operationId: string | null }

/** One line per deletion result, naming the org and, for a failure, the CLI's message (R7.4, R7.10). */
export function deleteOutcomeLines(
  outcomes: readonly DeleteOutcomeJson[],
  rows: readonly Pick<ScratchOrgRow, 'alias' | 'username'>[],
): { ok: boolean; text: string }[] {
  const nameOf = (username: string | null, target: string) => {
    const row = rows.find((r) => r.username.toLowerCase() === (username ?? target).toLowerCase())
    return row ? scratchRowName(row) : (username ?? target)
  }
  return outcomes.map((outcome) =>
    outcome.ok
      ? { ok: true, text: `Deleted ${nameOf(outcome.username, outcome.target)}.` }
      : { ok: false, text: `Could not delete ${nameOf(outcome.username, outcome.target)}: ${outcome.error.error}` },
  )
}

/** The message after "Clean up expired" (R7.9). */
export function cleanupMessage(removed: readonly string[]): string {
  if (removed.length === 0) return 'No expired scratch orgs to clean up.'
  return removed.length === 1 ? 'Cleaned up 1 expired scratch org.' : `Cleaned up ${removed.length} expired scratch orgs.`
}

/**
 * What the screen shows for one Org_Detail section of the Dev Hub view, the
 * Dev_Hub_Quota or the Scratch_Org_List (org-metadata-cache R3.5, R7.1 to
 * R7.3). A failed section has no data, so it is an error with a Retry
 * control; a failed Refresh or the route's `refreshError` with data on screen
 * is a warning next to the Refresh control.
 */
export function sectionDetailView(input: {
  section: { ok: true } | { ok: false; error: { error: string } } | null
  /** The section's Read_Time and refresh state, when the route sent them. */
  detail: Pick<DetailMeta, 'readAt' | 'refreshError'> | null | undefined
  /** The message of the last failed Refresh of this section, or null. */
  refreshFailure: string | null
  refreshing: boolean
  /** The Dev Hub view is being read again after a failed request (R7.2). */
  retrying: boolean
}): DetailView {
  const { section, detail, refreshFailure, refreshing } = input
  const hasData = section?.ok === true
  const sectionError = section && !section.ok ? section.error.error : null
  const error = refreshFailure ?? sectionError ?? detail?.refreshError?.message ?? null
  return detailViewState({
    hasData,
    readAt: hasData ? (detail?.readAt ?? null) : null,
    refreshing,
    error,
    retrying: error !== null && (refreshing || input.retrying),
  })
}

/**
 * Browser-safe helpers for the Data_Migration_Screen (task 14.1). Pure
 * functions and constants only, so they can be tested without a DOM and
 * imported by client components. Nothing here imports CLI or server modules.
 */

import { ApiRequestError, toApiError } from '../environments/settings-view'
import { validatePlanName } from './plan'
import type { DataMigrationErrorCode, MigrationPlan, PlanInput, RunStatus } from './types'

export const DATA_PATH = '/data'
export const DATA_PLANS_ENDPOINT = '/api/data/plans'
export const DATA_COMPARISONS_ENDPOINT = '/api/data/comparisons'

export function planEndpoint(id: string): string {
  return `${DATA_PLANS_ENDPOINT}/${encodeURIComponent(id)}`
}

export function duplicatePlanEndpoint(id: string): string {
  return `${planEndpoint(id)}/duplicate`
}

export function planRunsEndpoint(id: string): string {
  return `${planEndpoint(id)}/runs`
}

/** How often the plan list is read while any plan's latest run is pending or running. */
export const PLANS_ACTIVE_REFRESH_MS = 3_000

// ---------------------------------------------------------------------------
// Address state: `?tab=<plans|runs|compare>&plan=<id>`

export const DATA_TABS = ['plans', 'runs', 'compare'] as const

export type DataTab = (typeof DATA_TABS)[number]

export const DEFAULT_DATA_TAB: DataTab = 'plans'

export const DATA_TAB_LABELS: Record<DataTab, string> = {
  plans: 'Plans',
  runs: 'Runs',
  compare: 'Compare',
}

export type DataScreenState = {
  tab: DataTab
  /** The selected Migration_Plan, or `null`. Never the empty string. */
  planId: string | null
}

export type DataScreenSearch = string | URLSearchParams | { get(name: string): string | null }

function readParam(search: DataScreenSearch, name: string): string | null {
  if (typeof search === 'string') return new URLSearchParams(search).get(name)
  return search.get(name)
}

function isDataTab(value: unknown): value is DataTab {
  return typeof value === 'string' && (DATA_TABS as readonly string[]).includes(value)
}

function parse(search: DataScreenSearch): DataScreenState {
  const tab = readParam(search, 'tab')
  const plan = readParam(search, 'plan')
  return { tab: isDataTab(tab) ? tab : DEFAULT_DATA_TAB, planId: plan ? plan : null }
}

/** The query string with its leading `?`, or `''` for the default state. */
function serialize(state: DataScreenState): string {
  const params = new URLSearchParams()
  if (state.tab !== DEFAULT_DATA_TAB) params.set('tab', state.tab)
  if (state.planId) params.set('plan', state.planId)
  const query = params.toString()
  return query ? `?${query}` : ''
}

export const dataScreenState = { parse, serialize }

// ---------------------------------------------------------------------------
// Errors

/**
 * An error from a Data_Migrator route. The body is
 * `{ error, code, rule?, object?, field?, cliErrorKind? }`; this keeps the
 * details so the screen can put the message next to the right control.
 */
export class DataApiError extends ApiRequestError {
  readonly rule: string | null
  readonly object: string | null
  readonly field: string | null
  readonly cliErrorKind: string | null

  constructor(base: ApiRequestError, details: { rule: string | null; object: string | null; field: string | null; cliErrorKind: string | null }) {
    super(base.message, base.status, base.code, base.installUrl)
    this.name = 'DataApiError'
    this.rule = details.rule
    this.object = details.object
    this.field = details.field
    this.cliErrorKind = details.cliErrorKind
  }
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

/** Builds a `DataApiError` from a status and an error body. */
export function toDataApiError(status: number, body: unknown, fallback: string): DataApiError {
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
  return new DataApiError(toApiError(status, body, fallback), {
    rule: stringOrNull(record.rule),
    object: stringOrNull(record.object),
    field: stringOrNull(record.field),
    cliErrorKind: stringOrNull(record.cliErrorKind),
  })
}

/** Sends a request to a Data_Migrator route and returns its JSON, or throws a `DataApiError`. */
export async function requestDataJson<T>(url: string, init: RequestInit = {}, fallback = 'Request failed.'): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: init.body !== undefined ? { 'Content-Type': 'application/json', ...init.headers } : init.headers,
  })
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) throw toDataApiError(response.status, body, fallback)
  return body as T
}

/** The error code of a caught error, when it came from an API route. */
export function errorCode(error: unknown): DataMigrationErrorCode | string | null {
  return error instanceof ApiRequestError ? error.code : null
}

// ---------------------------------------------------------------------------
// Plan basics: name, source Environment, target Environment (R1.2 to R1.4)

export type PlanBasicsValues = { name: string; sourceEnvId: string; targetEnvId: string }

export type PlanBasicsField = keyof PlanBasicsValues

export type PlanBasicsErrors = Partial<Record<PlanBasicsField, string>>

/**
 * Checks the plan basics with the same rules the server applies, so most
 * mistakes are shown before anything is sent (R1.2 to R1.4). `otherNames` are
 * the names of every other plan. Returns an empty object when the form can be sent.
 */
export function validatePlanBasics(values: PlanBasicsValues, otherNames: readonly string[]): PlanBasicsErrors {
  const errors: PlanBasicsErrors = {}
  const name = validatePlanName(values.name, otherNames)
  if (!name.ok) errors.name = name.message
  if (values.sourceEnvId === '') errors.sourceEnvId = 'Choose the source environment.'
  if (values.targetEnvId === '') errors.targetEnvId = 'Choose the target environment.'
  else if (values.targetEnvId === values.sourceEnvId) {
    errors.targetEnvId = 'The target must be a different environment from the source.'
  }
  return errors
}

/** The plan basics control a server error belongs to, or `null` when it belongs to the whole form. */
export function planBasicsErrorField(error: unknown): PlanBasicsField | null {
  switch (errorCode(error)) {
    case 'invalid_plan_name':
      return 'name'
    case 'same_environment':
      return 'targetEnvId'
    default:
      return null
  }
}

/** The body of `POST /api/data/plans` for a new plan with no objects yet. */
export function createPlanBody(values: PlanBasicsValues): PlanInput {
  return { name: values.name.trim(), sourceEnvId: values.sourceEnvId, targetEnvId: values.targetEnvId }
}

/** The body of `PUT /api/data/plans/[id]`: the plan with its basics replaced, keeping its objects and options. */
export function updatePlanBasicsBody(plan: MigrationPlan, values: PlanBasicsValues): PlanInput {
  return {
    name: values.name.trim(),
    sourceEnvId: values.sourceEnvId,
    targetEnvId: values.targetEnvId,
    objects: plan.objects,
    options: plan.options,
  }
}

/**
 * The suggested name for a duplicate: "<name> (copy)", then "(copy 2)" and so
 * on until it is free, cut to fit the 80-character limit (R1.3, R1.6).
 */
export function duplicateName(name: string, otherNames: readonly string[]): string {
  const base = name.trim()
  for (let n = 1; n < 1000; n++) {
    const suffix = n === 1 ? ' (copy)' : ` (copy ${n})`
    const candidate = `${base.slice(0, Math.max(0, 80 - suffix.length))}${suffix}`
    if (validatePlanName(candidate, otherNames).ok) return candidate
  }
  return base
}

// ---------------------------------------------------------------------------
// Run status (R1.1)

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  pending: 'Pending',
  running: 'Running',
  succeeded: 'Succeeded',
  partially_succeeded: 'Partially succeeded',
  failed: 'Failed',
  canceled: 'Canceled',
}

export type StatusTone = 'neutral' | 'primary' | 'warning' | 'destructive'

export function runStatusTone(status: RunStatus): StatusTone {
  switch (status) {
    case 'pending':
    case 'running':
      return 'primary'
    case 'partially_succeeded':
      return 'warning'
    case 'failed':
      return 'destructive'
    case 'succeeded':
    case 'canceled':
      return 'neutral'
  }
}

export function isActiveRunStatus(status: RunStatus): boolean {
  return status === 'pending' || status === 'running'
}

/** The plan list's refresh interval: every 3 s while any plan's latest run is active, otherwise off. */
export function plansRefreshInterval(data: { plans: readonly { latestRun: { status: RunStatus } | null }[] } | undefined): number {
  return data?.plans.some((plan) => plan.latestRun !== null && isActiveRunStatus(plan.latestRun.status))
    ? PLANS_ACTIVE_REFRESH_MS
    : 0
}

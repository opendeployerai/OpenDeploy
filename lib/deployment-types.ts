// Environments are saved Authorized_Orgs, defined with the Storage_Interface.
export type { Environment, OrgSourceMode, OrgType } from './storage/types'
import type { OrgSourceMode } from './storage/types'
import type { ChangeComparison } from './salesforce/compare'

/**
 * @deprecated The fixed sample pipeline used by the earlier sample code. It is
 * replaced by saved `Environment` records and removed once the routes and
 * screens move to the Storage_Interface (tasks 9.5 and 11.2).
 */
export const ENVIRONMENTS = [
  { id: 'dev', label: 'Dev' },
  { id: 'qa', label: 'QA' },
  { id: 'uat', label: 'UAT' },
  { id: 'prod', label: 'Production' },
] as const

/** @deprecated Use `Environment` ids. See `ENVIRONMENTS`. */
export type LegacyEnvironmentId = (typeof ENVIRONMENTS)[number]['id']

export type DeploymentStatus =
  | 'draft'
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'canceled'

export const DEPLOY_STEPS = [
  'Validate package',
  'Deploy components',
  'Run tests',
  'Confirm',
] as const

export const STEP_DURATION_MS = 1500

/**
 * A validation has no `canceled` status: a canceled one is stored `failed`
 * with this message as its only component error. Written by the Job_Monitor
 * when the org reports the cancel and by the deployment service's
 * `cancelValidation`; read by the agent job fold to show `canceled`.
 */
export const VALIDATION_CANCELED_MESSAGE = 'The validation was canceled.'

export type SourceChangeKind = 'changed' | 'deleted'

export type SourceChange = {
  /** The `Type:FullName` identifier (Requirement 7.7). */
  id: string
  type: string
  name: string
  modifiedBy: string
  lastModified: string
  /** Deleted components are shown but cannot be selected (Requirement 7.8). */
  kind: SourceChangeKind
}

export type MetadataVersion = {
  id: string
  number: number
  author: string
  committedAt: string
  message: string
  body: string
}

/**
 * `/api/environments/[id]/changes/[changeId]/source?target=…`: the current
 * source and target versions of one Change, compared file by file. Version
 * history is not available from the Salesforce CLI (Requirement 8.5).
 */
export type MetadataSourceResponse = {
  mode: OrgSourceMode
  comparison: ChangeComparison
}

/**
 * @deprecated Shape used by the earlier deployment store. The stored deployment
 * with snapshot fields, validation, errors, and test failures is `Deployment`
 * in `lib/storage/types.ts`; callers move to it in task 9.5.
 */
export type Deployment = {
  id: string
  name: string
  source: LegacyEnvironmentId
  target: LegacyEnvironmentId
  status: DeploymentStatus
  changes: SourceChange[]
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

export type NewDeployment = Pick<Deployment, 'name' | 'source' | 'target'>

/** `failed` and `canceled` mark the step where a job stopped. */
export type StepState = 'pending' | 'active' | 'done' | 'failed' | 'canceled'

export type StepView = {
  label: string
  state: StepState
}

export type DeploymentView = Deployment & {
  steps: StepView[]
}

export type SelectionInput = {
  changeIds: string[]
}

type ParseResult<T> = { ok: true; input: T } | { ok: false; error: string }

const NAME_MAX_LENGTH = 80
const CHANGE_ID_MAX_LENGTH = 100

export function isEnvironmentId(value: unknown): value is LegacyEnvironmentId {
  return ENVIRONMENTS.some((environment) => environment.id === value)
}

export function getEnvironmentLabel(id: LegacyEnvironmentId): string {
  return ENVIRONMENTS.find((environment) => environment.id === id)?.label ?? id
}

const TIMESTAMP_FORMAT = new Intl.DateTimeFormat('en-US', {
  dateStyle: 'medium',
  timeStyle: 'short',
})

export function formatTimestamp(iso: string | null): string {
  return iso ? TIMESTAMP_FORMAT.format(new Date(iso)) : '—'
}

export function formatChangeCount(count: number): string {
  return `${count} ${count === 1 ? 'change' : 'changes'}`
}

export function parseCreateDeploymentInput(
  body: unknown,
): ParseResult<NewDeployment> {
  if (typeof body !== 'object' || body === null) {
    return { ok: false, error: 'Request body must be a JSON object.' }
  }

  const { name, source, target } = body as Record<string, unknown>

  if (typeof name !== 'string') {
    return { ok: false, error: 'Name is required.' }
  }
  const trimmedName = name.trim()
  if (trimmedName.length === 0 || trimmedName.length > NAME_MAX_LENGTH) {
    return { ok: false, error: `Name must be 1–${NAME_MAX_LENGTH} characters.` }
  }

  if (!isEnvironmentId(source)) {
    return { ok: false, error: 'Choose a valid source environment.' }
  }

  if (!isEnvironmentId(target)) {
    return { ok: false, error: 'Choose a valid target environment.' }
  }

  if (source === target) {
    return { ok: false, error: 'Source and target environments must be different.' }
  }

  return { ok: true, input: { name: trimmedName, source, target } }
}

export function parseSelectionInput(body: unknown): ParseResult<SelectionInput> {
  if (typeof body !== 'object' || body === null) {
    return { ok: false, error: 'Request body must be a JSON object.' }
  }

  const { changeIds } = body as Record<string, unknown>
  if (!Array.isArray(changeIds)) {
    return { ok: false, error: 'Selected changes must be a list.' }
  }

  const hasValidIds = changeIds.every(
    (id) =>
      typeof id === 'string' && id.length > 0 && id.length <= CHANGE_ID_MAX_LENGTH,
  )
  if (!hasValidIds) {
    return { ok: false, error: 'Selected changes are invalid.' }
  }

  return { ok: true, input: { changeIds: [...new Set(changeIds as string[])] } }
}

export const ENVIRONMENTS = [
  { id: 'dev', label: 'Dev' },
  { id: 'qa', label: 'QA' },
  { id: 'uat', label: 'UAT' },
  { id: 'prod', label: 'Production' },
] as const

export type EnvironmentId = (typeof ENVIRONMENTS)[number]['id']

export type DeploymentStatus = 'draft' | 'queued' | 'running' | 'succeeded'

export const DEPLOY_STEPS = [
  'Validate package',
  'Deploy components',
  'Run tests',
  'Confirm',
] as const

export const STEP_DURATION_MS = 1500

export type SourceChange = {
  id: string
  type: string
  name: string
  modifiedBy: string
  lastModified: string
}

export type MetadataVersion = {
  id: string
  number: number
  author: string
  committedAt: string
  message: string
  body: string
}

export type MetadataSourceResponse = {
  change: SourceChange
  comparable: boolean
  source: { environment: EnvironmentId; versions: MetadataVersion[] }
  target: { environment: EnvironmentId; body: string | null }
}

export type Deployment = {
  id: string
  name: string
  source: EnvironmentId
  target: EnvironmentId
  status: DeploymentStatus
  changes: SourceChange[]
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

export type NewDeployment = Pick<Deployment, 'name' | 'source' | 'target'>

export type StepState = 'pending' | 'active' | 'done'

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

export function isEnvironmentId(value: unknown): value is EnvironmentId {
  return ENVIRONMENTS.some((environment) => environment.id === value)
}

export function getEnvironmentLabel(id: EnvironmentId): string {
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

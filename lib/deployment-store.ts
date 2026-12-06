import type { SupabaseClient } from '@supabase/supabase-js'
import {
  DEPLOY_STEPS,
  STEP_DURATION_MS,
  type Deployment,
  type DeploymentView,
  type NewDeployment,
  type SourceChange,
  type StepView,
} from './deployment-types'

const RUN_DURATION_MS = DEPLOY_STEPS.length * STEP_DURATION_MS
const COLUMNS = 'id, name, source, target, status, changes, created_at, started_at, finished_at'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Postgres unique_violation, raised by deployments_one_running_per_target_idx.
const UNIQUE_VIOLATION = '23505'

type DeploymentRow = {
  id: string
  name: string
  source: Deployment['source']
  target: Deployment['target']
  status: Deployment['status']
  changes: SourceChange[]
  created_at: string
  started_at: string | null
  finished_at: string | null
}

// Every function runs with the caller's Supabase session, so row-level security
// limits reads and writes to the signed-in user's deployments.
export type DeploymentDb = SupabaseClient

export class DeploymentStoreError extends Error {
  constructor(action: string, cause: unknown) {
    super(`Could not ${action}.`, { cause })
    this.name = 'DeploymentStoreError'
  }
}

function fromRow(row: DeploymentRow): Deployment {
  return {
    id: row.id,
    name: row.name,
    source: row.source,
    target: row.target,
    status: row.status,
    changes: row.changes,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

function toView(deployment: Deployment, now: number): DeploymentView {
  const elapsedMs =
    deployment.startedAt === null ? 0 : now - Date.parse(deployment.startedAt)
  const activeIndex =
    deployment.status === 'running'
      ? Math.floor(elapsedMs / STEP_DURATION_MS)
      : null
  const steps: StepView[] = DEPLOY_STEPS.map((label, index) => {
    if (deployment.status === 'succeeded') return { label, state: 'done' }
    if (activeIndex === null) return { label, state: 'pending' }
    if (index < activeIndex) return { label, state: 'done' }
    if (index === activeIndex) return { label, state: 'active' }
    return { label, state: 'pending' }
  })
  return { ...deployment, steps }
}

// Marks runs that have been going for the full simulated duration as succeeded.
async function settleAll(db: DeploymentDb, now: number): Promise<void> {
  const cutoff = new Date(now - RUN_DURATION_MS).toISOString()
  const { data, error } = await db
    .from('deployments')
    .select('id, started_at')
    .eq('status', 'running')
    .lte('started_at', cutoff)
  if (error) throw new DeploymentStoreError('load deployments', error)

  for (const row of data as Pick<DeploymentRow, 'id' | 'started_at'>[]) {
    if (row.started_at === null) continue
    const finishedAt = new Date(Date.parse(row.started_at) + RUN_DURATION_MS).toISOString()
    const { error: updateError } = await db
      .from('deployments')
      .update({ status: 'succeeded', finished_at: finishedAt })
      .eq('id', row.id)
      .eq('status', 'running')
    if (updateError) throw new DeploymentStoreError('update deployments', updateError)
  }
}

async function findDeployment(db: DeploymentDb, id: string): Promise<Deployment | null> {
  if (!UUID_PATTERN.test(id)) return null
  const { data, error } = await db
    .from('deployments')
    .select(COLUMNS)
    .eq('id', id)
    .maybeSingle()
  if (error) throw new DeploymentStoreError('load the deployment', error)
  return data ? fromRow(data as DeploymentRow) : null
}

export async function listDeployments(
  db: DeploymentDb,
  now = Date.now(),
): Promise<DeploymentView[]> {
  await settleAll(db, now)
  const { data, error } = await db
    .from('deployments')
    .select(COLUMNS)
    .order('created_at', { ascending: false })
    .limit(200)
  if (error) throw new DeploymentStoreError('load deployments', error)
  return (data as DeploymentRow[]).map((row) => toView(fromRow(row), now))
}

export async function getDeployment(
  db: DeploymentDb,
  id: string,
  now = Date.now(),
): Promise<DeploymentView | null> {
  await settleAll(db, now)
  const deployment = await findDeployment(db, id)
  return deployment ? toView(deployment, now) : null
}

export async function createDeployment(
  db: DeploymentDb,
  userId: string,
  input: NewDeployment,
  now = Date.now(),
): Promise<DeploymentView> {
  const { data, error } = await db
    .from('deployments')
    .insert({
      user_id: userId,
      name: input.name,
      source: input.source,
      target: input.target,
      status: 'draft',
      changes: [],
    })
    .select(COLUMNS)
    .single()
  if (error) throw new DeploymentStoreError('create the deployment', error)
  return toView(fromRow(data as DeploymentRow), now)
}

type DraftUpdateResult =
  | { ok: true; deployment: DeploymentView }
  | { ok: false; reason: 'not_found' | 'not_draft' }

// Updates a deployment only while it is still a draft, in a single statement.
async function updateDraft(
  db: DeploymentDb,
  id: string,
  values: { changes: SourceChange[]; status?: 'queued' },
  now: number,
): Promise<DraftUpdateResult> {
  if (!UUID_PATTERN.test(id)) return { ok: false, reason: 'not_found' }
  const { data, error } = await db
    .from('deployments')
    .update(values)
    .eq('id', id)
    .eq('status', 'draft')
    .select(COLUMNS)
    .maybeSingle()
  if (error) throw new DeploymentStoreError('update the deployment', error)
  if (data) return { ok: true, deployment: toView(fromRow(data as DeploymentRow), now) }
  const existing = await findDeployment(db, id)
  return { ok: false, reason: existing ? 'not_draft' : 'not_found' }
}

export type QueueDeploymentResult = DraftUpdateResult

export function queueDeployment(
  db: DeploymentDb,
  id: string,
  changes: SourceChange[],
  now = Date.now(),
): Promise<QueueDeploymentResult> {
  return updateDraft(db, id, { changes, status: 'queued' }, now)
}

export type SaveSelectionResult = DraftUpdateResult

export function saveSelection(
  db: DeploymentDb,
  id: string,
  changes: SourceChange[],
  now = Date.now(),
): Promise<SaveSelectionResult> {
  return updateDraft(db, id, { changes }, now)
}

export type StartDeploymentResult =
  | { ok: true; deployment: DeploymentView }
  | { ok: false; reason: 'not_found' | 'not_queued' | 'environment_busy' }

export async function startDeployment(
  db: DeploymentDb,
  id: string,
  now = Date.now(),
): Promise<StartDeploymentResult> {
  await settleAll(db, now)
  if (!UUID_PATTERN.test(id)) return { ok: false, reason: 'not_found' }
  const { data, error } = await db
    .from('deployments')
    .update({ status: 'running', started_at: new Date(now).toISOString() })
    .eq('id', id)
    .eq('status', 'queued')
    .select(COLUMNS)
    .maybeSingle()
  if (error?.code === UNIQUE_VIOLATION) return { ok: false, reason: 'environment_busy' }
  if (error) throw new DeploymentStoreError('start the deployment', error)
  if (data) return { ok: true, deployment: toView(fromRow(data as DeploymentRow), now) }
  const existing = await findDeployment(db, id)
  return { ok: false, reason: existing ? 'not_queued' : 'not_found' }
}

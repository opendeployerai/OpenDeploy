import { describe, expect, it } from 'vitest'
import {
  createDeployment,
  getDeployment,
  listDeployments,
  queueDeployment,
  saveSelection,
  startDeployment,
} from './deployment-store'
import { DEPLOY_STEPS, STEP_DURATION_MS } from './deployment-types'
import { getSourceChanges } from './source-org'
import { createFakeDeploymentDb } from './test/fake-supabase'

const RUN_DURATION_MS = DEPLOY_STEPS.length * STEP_DURATION_MS
const MISSING_ID = '00000000-0000-4000-8000-000000000000'
const changes = getSourceChanges('dev').slice(0, 2)

async function queuedDeployment(target: 'qa' | 'uat' = 'qa') {
  const fake = createFakeDeploymentDb()
  const created = await createDeployment(fake.db, fake.userId, { name: 'Release', source: 'dev', target })
  await queueDeployment(fake.db, created.id, changes)
  return { ...fake, id: created.id }
}

describe('createDeployment', () => {
  it('creates a draft owned by the user with every step pending', async () => {
    const { db, rows, userId } = createFakeDeploymentDb()
    const deployment = await createDeployment(db, userId, { name: 'Release', source: 'dev', target: 'qa' })

    expect(deployment).toMatchObject({ name: 'Release', status: 'draft', changes: [], startedAt: null })
    expect(deployment.steps.every((step) => step.state === 'pending')).toBe(true)
    expect(rows[0].user_id).toBe(userId)
  })
})

describe('saveSelection and queueDeployment', () => {
  it('saves a selection on a draft without changing its status', async () => {
    const { db, userId } = createFakeDeploymentDb()
    const { id } = await createDeployment(db, userId, { name: 'Release', source: 'dev', target: 'qa' })

    const result = await saveSelection(db, id, changes)

    expect(result).toMatchObject({ ok: true, deployment: { status: 'draft', changes } })
  })

  it('queues a draft and then refuses further selection changes', async () => {
    const { db, id } = await queuedDeployment()

    expect((await getDeployment(db, id))?.status).toBe('queued')
    expect(await saveSelection(db, id, changes)).toEqual({ ok: false, reason: 'not_draft' })
    expect(await queueDeployment(db, id, changes)).toEqual({ ok: false, reason: 'not_draft' })
  })

  it('reports unknown and malformed ids as not found', async () => {
    const { db } = createFakeDeploymentDb()

    expect(await saveSelection(db, MISSING_ID, changes)).toEqual({ ok: false, reason: 'not_found' })
    expect(await queueDeployment(db, 'not-a-uuid', changes)).toEqual({ ok: false, reason: 'not_found' })
    expect(await getDeployment(db, 'not-a-uuid')).toBeNull()
  })
})

describe('startDeployment', () => {
  it('starts a queued deployment with the first step active', async () => {
    const { db, id } = await queuedDeployment()
    const now = Date.parse('2026-12-06T12:00:00.000Z')

    const result = await startDeployment(db, id, now)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.deployment.status).toBe('running')
    expect(result.deployment.startedAt).toBe(new Date(now).toISOString())
    expect(result.deployment.steps.map((step) => step.state)).toEqual(['active', 'pending', 'pending', 'pending'])
  })

  it('refuses to start a draft', async () => {
    const { db, userId } = createFakeDeploymentDb()
    const { id } = await createDeployment(db, userId, { name: 'Release', source: 'dev', target: 'qa' })

    expect(await startDeployment(db, id)).toEqual({ ok: false, reason: 'not_queued' })
  })

  it('refuses a second run on the same target while one is running', async () => {
    const { db, userId, id } = await queuedDeployment('qa')
    const second = await createDeployment(db, userId, { name: 'Second', source: 'uat', target: 'qa' })
    await queueDeployment(db, second.id, getSourceChanges('uat').slice(0, 1))
    const now = Date.now()

    await startDeployment(db, id, now)

    expect(await startDeployment(db, second.id, now)).toEqual({ ok: false, reason: 'environment_busy' })
    expect((await getDeployment(db, second.id, now))?.status).toBe('queued')
  })

  it('allows a run on the same target once the earlier run has finished', async () => {
    const { db, userId, id } = await queuedDeployment('qa')
    const second = await createDeployment(db, userId, { name: 'Second', source: 'uat', target: 'qa' })
    await queueDeployment(db, second.id, getSourceChanges('uat').slice(0, 1))
    const now = Date.now()

    await startDeployment(db, id, now)

    expect((await startDeployment(db, second.id, now + RUN_DURATION_MS)).ok).toBe(true)
  })
})

describe('run progress', () => {
  it('advances one step per step duration', async () => {
    const { db, id } = await queuedDeployment()
    const now = Date.now()
    await startDeployment(db, id, now)

    const deployment = await getDeployment(db, id, now + STEP_DURATION_MS + 100)

    expect(deployment?.steps.map((step) => step.state)).toEqual(['done', 'active', 'pending', 'pending'])
  })

  it('settles a run as succeeded after the full duration', async () => {
    const { db, id } = await queuedDeployment()
    const now = Date.now()
    await startDeployment(db, id, now)

    const [deployment] = await listDeployments(db, now + RUN_DURATION_MS)

    expect(deployment.status).toBe('succeeded')
    expect(deployment.finishedAt).toBe(new Date(now + RUN_DURATION_MS).toISOString())
    expect(deployment.steps.every((step) => step.state === 'done')).toBe(true)
  })
})

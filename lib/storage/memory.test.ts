import { describe, expect, it } from 'vitest'
import type { SourceChange } from '../deployment-types'
import { StorageConstraintError } from './errors'
import { MemoryStorage } from './memory'
import type { NewEnvironment, OrgSourceMode } from './types'

function envInput(
  label: string,
  username: string,
  mode: OrgSourceMode = 'cli',
): NewEnvironment {
  return { label, username, mode, alias: null, orgType: 'sandbox', instanceUrl: null }
}

const CHANGE: SourceChange = {
  id: 'ApexClass:AccountService',
  type: 'ApexClass',
  name: 'AccountService',
  modifiedBy: 'Ada',
  lastModified: '2025-01-01T00:00:00.000Z',
  kind: 'changed',
}

async function setup() {
  const storage = new MemoryStorage()
  const dev = await storage.environments.create(envInput('Dev', 'dev@example.com'))
  const qa = await storage.environments.create(envInput('QA', 'qa@example.com'))
  const newDeployment = (name: string) =>
    storage.deployments.create({
      mode: 'cli',
      name,
      sourceEnvId: dev.id,
      targetEnvId: qa.id,
      sourceUsername: dev.username,
      targetUsername: qa.username,
      sourceLabel: dev.label,
      targetLabel: qa.label,
      targetOrgType: qa.orgType,
      selectionHash: 'empty',
    })
  return { storage, dev, qa, newDeployment }
}

async function queued(storage: MemoryStorage, id: string) {
  const result = await storage.deployments.queue(id)
  expect(result.ok).toBe(true)
}

describe('MemoryStorage environments', () => {
  it('rejects an active label used in the same mode, ignoring case', async () => {
    const { storage } = await setup()
    await expect(
      storage.environments.create(envInput('dev', 'other@example.com')),
    ).rejects.toMatchObject({ constraint: 'environment_label_taken' })
  })

  it('rejects a username already saved in the same mode', async () => {
    const { storage } = await setup()
    await expect(
      storage.environments.create(envInput('Staging', 'dev@example.com')),
    ).rejects.toBeInstanceOf(StorageConstraintError)
  })

  it('allows the same label and username in another mode or after removal', async () => {
    const { storage, dev } = await setup()
    await expect(
      storage.environments.create(envInput('Dev', 'dev@example.com', 'sample')),
    ).resolves.toMatchObject({ mode: 'sample', position: 0 })

    await storage.environments.remove(dev.id)
    const again = await storage.environments.create(envInput('DEV', 'dev@example.com'))
    expect(again.removedAt).toBeNull()
    expect((await storage.environments.get(dev.id))?.removedAt).not.toBeNull()
  })

  it('rejects renaming to another active label but allows renaming itself', async () => {
    const { storage, dev } = await setup()
    await expect(storage.environments.update(dev.id, { label: 'qa' })).rejects.toMatchObject({
      constraint: 'environment_label_taken',
    })
    await expect(storage.environments.update(dev.id, { label: 'DEV' })).resolves.toMatchObject({
      label: 'DEV',
    })
  })

  it('assigns positions and reorders', async () => {
    const { storage, dev, qa } = await setup()
    expect([dev.position, qa.position]).toEqual([0, 1])
    await storage.environments.reorder([qa.id, dev.id])
    expect((await storage.environments.list()).map((env) => env.label)).toEqual(['QA', 'Dev'])
  })
})

describe('MemoryStorage deployments', () => {
  it('creates drafts with empty validation and rejects the same source and target', async () => {
    const { storage, dev, newDeployment } = await setup()
    const deployment = await newDeployment('Release')
    expect(deployment).toMatchObject({ status: 'draft', changes: [], progress: null })
    expect(deployment.validation.status).toBe('none')

    await expect(
      storage.deployments.create({
        mode: 'cli',
        name: 'Loop',
        sourceEnvId: dev.id,
        targetEnvId: dev.id,
        sourceUsername: dev.username,
        targetUsername: dev.username,
        sourceLabel: dev.label,
        targetLabel: dev.label,
        targetOrgType: dev.orgType,
        selectionHash: 'empty',
      }),
    ).rejects.toMatchObject({ constraint: 'deployment_same_environment' })
  })

  it('clears the stored validation when the selection is saved', async () => {
    const { storage, newDeployment } = await setup()
    const { id } = await newDeployment('Release')
    await storage.deployments.startValidation(id, { testLevel: 'NoTestRun', selectionHash: 'h1' })
    await storage.deployments.finishValidation(id, {
      status: 'succeeded',
      finishedAt: '2025-01-01T00:00:00.000Z',
      quickDeployEligible: true,
      errors: [],
      testFailures: [],
    })
    expect((await storage.deployments.get(id))?.validation.status).toBe('succeeded')

    const result = await storage.deployments.saveSelection(id, [CHANGE], 'h2')
    expect(result.ok).toBe(true)
    const stored = await storage.deployments.get(id)
    expect(stored?.selectionHash).toBe('h2')
    expect(stored?.changes).toEqual([CHANGE])
    expect(stored?.validation).toMatchObject({
      status: 'none',
      selectionHash: null,
      quickDeployEligible: false,
    })
  })

  it('applies status changes only from the expected status', async () => {
    const { storage, newDeployment } = await setup()
    const { id } = await newDeployment('Release')

    await expect(storage.deployments.markRunning(id, 'now')).resolves.toEqual({
      ok: false,
      reason: 'wrong_status',
    })
    await queued(storage, id)
    await expect(storage.deployments.queue(id)).resolves.toEqual({ ok: false, reason: 'wrong_status' })
    await expect(storage.deployments.saveSelection(id, [], 'h')).resolves.toEqual({
      ok: false,
      reason: 'wrong_status',
    })
    await expect(storage.deployments.queue('missing')).resolves.toEqual({
      ok: false,
      reason: 'not_found',
    })

    // finish is ignored before the deployment runs.
    await storage.deployments.finish(id, {
      status: 'succeeded',
      finishedAt: 'later',
      steps: [],
      errors: [],
      testFailures: [],
      failureMessage: null,
    })
    expect((await storage.deployments.get(id))?.status).toBe('queued')
  })

  it('allows one running deployment per target and names the running one', async () => {
    const { storage, newDeployment } = await setup()
    const first = await newDeployment('First')
    const second = await newDeployment('Second')
    await queued(storage, first.id)
    await queued(storage, second.id)

    const started = await storage.deployments.markRunning(first.id, '2025-01-01T00:00:00.000Z')
    expect(started.ok && started.deployment.status).toBe('running')
    await expect(storage.deployments.markRunning(second.id, 'now')).resolves.toEqual({
      ok: false,
      reason: 'target_busy',
      runningId: first.id,
    })

    await storage.deployments.finish(first.id, {
      status: 'failed',
      finishedAt: '2025-01-01T00:01:00.000Z',
      steps: [],
      errors: [],
      testFailures: [],
      failureMessage: 'Component errors',
    })
    const retried = await storage.deployments.markRunning(second.id, 'later')
    expect(retried.ok).toBe(true)
    expect((await storage.deployments.listRunning()).map((d) => d.id)).toEqual([second.id])
  })

  it('returns copies so callers cannot change stored state', async () => {
    const { storage, newDeployment } = await setup()
    const { id } = await newDeployment('Release')
    const changes = [{ ...CHANGE }]
    await storage.deployments.saveSelection(id, changes, 'h')
    changes[0].name = 'Mutated input'

    const read = await storage.deployments.get(id)
    read!.changes[0].name = 'Mutated output'
    read!.validation.errors.push({
      component: 'x',
      type: 'x',
      fileName: 'x',
      line: null,
      column: null,
      problem: 'x',
    })

    const again = await storage.deployments.get(id)
    expect(again?.changes[0].name).toBe('AccountService')
    expect(again?.validation.errors).toEqual([])
  })
})

describe('MemoryStorage conversations and messages', () => {
  const message = (conversationId: string, clientMessageId: string, content: string) => ({
    conversationId,
    clientMessageId,
    role: 'user' as const,
    content,
    parts: [{ type: 'text', text: content }],
  })

  it('reports a duplicate client message id without overwriting it', async () => {
    const storage = new MemoryStorage()
    const conversation = await storage.conversations.create()
    await expect(storage.messages.insert(message(conversation.id, 'm1', 'first'))).resolves.toBe(
      'inserted',
    )
    await expect(storage.messages.insert(message(conversation.id, 'm1', 'second'))).resolves.toBe(
      'duplicate',
    )
    const messages = await storage.messages.list(conversation.id)
    expect(messages.map((m) => m.content)).toEqual(['first'])
  })

  it('returns the most recent messages oldest first when limited', async () => {
    const storage = new MemoryStorage()
    const conversation = await storage.conversations.create()
    for (const id of ['m1', 'm2', 'm3']) {
      await storage.messages.insert(message(conversation.id, id, id))
    }
    const limited = await storage.messages.list(conversation.id, 2)
    expect(limited.map((m) => m.client_message_id)).toEqual(['m2', 'm3'])
  })

  it('removes the messages of a deleted conversation', async () => {
    const storage = new MemoryStorage()
    const kept = await storage.conversations.create()
    const removed = await storage.conversations.create()
    await storage.messages.insert(message(kept.id, 'm1', 'keep'))
    await storage.messages.insert(message(removed.id, 'm1', 'drop'))

    await expect(storage.conversations.remove(removed.id)).resolves.toBe(true)
    await expect(storage.conversations.remove(removed.id)).resolves.toBe(false)
    expect(await storage.messages.list(removed.id)).toEqual([])
    expect((await storage.messages.list(kept.id)).map((m) => m.content)).toEqual(['keep'])
    // Like the foreign key in SQLite, a message cannot reference a removed conversation.
    await expect(storage.messages.insert(message(removed.id, 'm2', 'late'))).rejects.toMatchObject({
      constraint: 'conversation_unknown',
    })
  })
})

describe('MemoryStorage settings', () => {
  it('returns the default window until one is set', async () => {
    const storage = new MemoryStorage()
    await expect(storage.settings.get('recentChangesWindowDays')).resolves.toBe(30)
    await storage.settings.set('recentChangesWindowDays', 7)
    await expect(storage.settings.get('recentChangesWindowDays')).resolves.toBe(7)
  })
})

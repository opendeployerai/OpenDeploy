// Shared Storage_Interface contract suite (Requirement 3.6).
//
// Every case runs against MemoryStorage and against SqliteStorage on a
// temporary database file, so both implementations must give the same results.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SourceChange, StepView } from '../deployment-types'
import { StorageConstraintError, StorageNotFoundError } from './errors'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite'
import {
  DEFAULT_SETTINGS,
  type ComponentError,
  type Environment,
  type NewEnvironment,
  type OrgSourceMode,
  type Storage,
  type TestFailure,
} from './types'

type Harness = { storage: Storage; dispose: () => void }
type StorageOptions = { now: () => Date; newId: () => string }

const IMPLEMENTATIONS: Array<[string, (options: StorageOptions) => Harness]> = [
  ['MemoryStorage', (options) => ({ storage: new MemoryStorage(options), dispose: () => {} })],
  [
    'SqliteStorage',
    (options) => {
      const dir = mkdtempSync(join(tmpdir(), 'opendeploy-contract-'))
      const storage = new SqliteStorage({ path: join(dir, 'opendeploy.db'), ...options })
      return {
        storage,
        dispose: () => {
          storage.close()
          rmSync(dir, { recursive: true, force: true })
        },
      }
    },
  ],
]

const START = Date.parse('2025-01-01T00:00:00.000Z')

function envInput(label: string, username: string, mode: OrgSourceMode = 'cli'): NewEnvironment {
  return {
    label,
    username,
    mode,
    alias: label.toLowerCase(),
    orgType: 'sandbox',
    instanceUrl: `https://${label.toLowerCase()}.my.salesforce.com`,
  }
}

const CHANGE: SourceChange = {
  id: 'ApexClass:AccountService',
  type: 'ApexClass',
  name: 'AccountService',
  modifiedBy: 'Ada',
  lastModified: '2025-01-01T00:00:00.000Z',
  kind: 'changed',
}

const STEPS: StepView[] = [
  { label: 'Validate package', state: 'done' },
  { label: 'Deploy components', state: 'active' },
]

const ERROR: ComponentError = {
  component: 'AccountService',
  type: 'ApexClass',
  fileName: 'classes/AccountService.cls',
  line: 3,
  column: 7,
  problem: 'Unexpected token',
}

const FAILURE: TestFailure = {
  className: 'AccountServiceTest',
  methodName: 'testCreate',
  message: 'Assertion failed',
  stackTrace: 'Class.AccountServiceTest.testCreate: line 10',
}

describe.each(IMPLEMENTATIONS)('%s storage contract', (_name, make) => {
  let harness: Harness
  let storage: Storage
  let tick: number

  beforeEach(() => {
    tick = 0
    let idCounter = 0
    harness = make({
      // Each timestamp is one second after the previous one.
      now: () => new Date(START + 1000 * tick++),
      newId: () => `id-${String(++idCounter).padStart(4, '0')}`,
    })
    storage = harness.storage
  })

  afterEach(() => harness.dispose())

  async function pipeline() {
    const dev = await storage.environments.create(envInput('Dev', 'dev@example.com'))
    const qa = await storage.environments.create({
      ...envInput('QA', 'qa@example.com'),
      orgType: 'production',
    })
    return { dev, qa }
  }

  function deploymentInput(source: Environment, target: Environment, name = 'Release 1') {
    return {
      mode: source.mode,
      name,
      sourceEnvId: source.id,
      targetEnvId: target.id,
      sourceUsername: source.username,
      targetUsername: target.username,
      sourceLabel: source.label,
      targetLabel: target.label,
      targetOrgType: target.orgType,
      selectionHash: 'hash-empty',
    }
  }

  // --- Environments (Requirements 6.2, 6.7, 6.10) ----------------------------

  describe('environments', () => {
    it('stores username, label, org type, and position (Req 6.2)', async () => {
      const { dev, qa } = await pipeline()
      expect(dev).toMatchObject({
        username: 'dev@example.com',
        alias: 'dev',
        label: 'Dev',
        orgType: 'sandbox',
        instanceUrl: 'https://dev.my.salesforce.com',
        position: 0,
        mode: 'cli',
        removedAt: null,
      })
      expect(qa).toMatchObject({ orgType: 'production', position: 1 })
      expect(await storage.environments.get(dev.id)).toEqual(dev)
      expect(await storage.environments.list()).toEqual([dev, qa])
      expect(await storage.environments.get('missing')).toBeNull()
    })

    it('numbers positions per mode', async () => {
      await pipeline()
      const sample = await storage.environments.create(envInput('Dev', 'dev@example.com', 'sample'))
      expect(sample.position).toBe(0)
    })

    it('rejects duplicate active labels (ignoring case) and usernames', async () => {
      await pipeline()
      await expect(
        storage.environments.create(envInput('dev', 'other@example.com')),
      ).rejects.toMatchObject({ constraint: 'environment_label_taken' })
      await expect(
        storage.environments.create(envInput('Staging', 'qa@example.com')),
      ).rejects.toMatchObject({ constraint: 'environment_username_taken' })
    })

    it('renames an environment and rejects a label taken by another', async () => {
      const { dev } = await pipeline()
      const renamed = await storage.environments.update(dev.id, { label: 'Development' })
      expect(renamed.label).toBe('Development')
      expect((await storage.environments.get(dev.id))?.label).toBe('Development')
      await expect(storage.environments.update(dev.id, { label: 'qa' })).rejects.toBeInstanceOf(
        StorageConstraintError,
      )
      await expect(
        storage.environments.update('missing', { label: 'X' }),
      ).rejects.toBeInstanceOf(StorageNotFoundError)
    })

    it('saves a new pipeline order (Req 6.7)', async () => {
      const { dev, qa } = await pipeline()
      const uat = await storage.environments.create(envInput('UAT', 'uat@example.com'))
      await storage.environments.reorder([uat.id, dev.id, qa.id])
      const listed = await storage.environments.list()
      expect(listed.map((env) => [env.id, env.position])).toEqual([
        [uat.id, 0],
        [dev.id, 1],
        [qa.id, 2],
      ])
    })

    it('rejects a reorder that repeats or names unknown environments', async () => {
      const { dev, qa } = await pipeline()
      await expect(storage.environments.reorder([dev.id, dev.id])).rejects.toMatchObject({
        constraint: 'reorder_invalid',
      })
      await expect(storage.environments.reorder([qa.id, 'missing'])).rejects.toBeInstanceOf(
        StorageNotFoundError,
      )
      // A rejected reorder changes nothing.
      expect((await storage.environments.list()).map((env) => env.position)).toEqual([0, 1])
    })

    it('keeps removed environments and their deployments (Req 6.10)', async () => {
      const { dev, qa } = await pipeline()
      const deployment = await storage.deployments.create(deploymentInput(dev, qa))
      await storage.environments.remove(qa.id)

      const removed = await storage.environments.get(qa.id)
      expect(removed?.removedAt).not.toBeNull()
      expect((await storage.environments.list()).map((env) => env.id)).toContain(qa.id)
      expect(await storage.deployments.get(deployment.id)).toMatchObject({
        targetEnvId: qa.id,
        targetLabel: 'QA',
      })

      // Removing twice keeps the first removal time.
      await storage.environments.remove(qa.id)
      expect((await storage.environments.get(qa.id))?.removedAt).toBe(removed?.removedAt)

      // The label and username can be reused after removal.
      const again = await storage.environments.create(envInput('qa', 'qa@example.com'))
      expect(again.removedAt).toBeNull()

      await expect(storage.environments.remove('missing')).rejects.toBeInstanceOf(
        StorageNotFoundError,
      )
    })
  })

  // --- Deployments (Requirements 14.1, 14.4) ---------------------------------

  describe('deployments', () => {
    it('creates a draft with the environment snapshot (Req 14.1)', async () => {
      const { dev, qa } = await pipeline()
      const created = await storage.deployments.create(deploymentInput(dev, qa))
      expect(created).toMatchObject({
        mode: 'cli',
        name: 'Release 1',
        sourceEnvId: dev.id,
        targetEnvId: qa.id,
        sourceUsername: 'dev@example.com',
        targetUsername: 'qa@example.com',
        sourceLabel: 'Dev',
        targetLabel: 'QA',
        targetOrgType: 'production',
        status: 'draft',
        changes: [],
        selectionHash: 'hash-empty',
        deployJobId: null,
        progress: null,
        errors: [],
        testFailures: [],
        failureMessage: null,
        startedAt: null,
        finishedAt: null,
        lastPolledAt: null,
        validation: {
          status: 'none',
          jobId: null,
          testLevel: null,
          selectionHash: null,
          quickDeployEligible: false,
          errors: [],
          testFailures: [],
          finishedAt: null,
        },
      })
      expect(await storage.deployments.get(created.id)).toEqual(created)

      // The snapshot does not follow later label changes.
      await storage.environments.update(qa.id, { label: 'Quality' })
      expect((await storage.deployments.get(created.id))?.targetLabel).toBe('QA')
    })

    it('rejects invalid names, equal environments, and unknown environments', async () => {
      const { dev, qa } = await pipeline()
      await expect(
        storage.deployments.create({ ...deploymentInput(dev, qa), name: '' }),
      ).rejects.toMatchObject({ constraint: 'deployment_name_length' })
      await expect(
        storage.deployments.create({ ...deploymentInput(dev, qa), name: 'x'.repeat(81) }),
      ).rejects.toMatchObject({ constraint: 'deployment_name_length' })
      await expect(
        storage.deployments.create({ ...deploymentInput(dev, qa), name: 'x'.repeat(80) }),
      ).resolves.toMatchObject({ status: 'draft' })
      await expect(
        storage.deployments.create({ ...deploymentInput(dev, qa), targetEnvId: dev.id }),
      ).rejects.toMatchObject({ constraint: 'deployment_same_environment' })
      await expect(
        storage.deployments.create({ ...deploymentInput(dev, qa), targetEnvId: 'missing' }),
      ).rejects.toMatchObject({ constraint: 'environment_unknown' })
    })

    it('lists deployments of one mode, newest first', async () => {
      const { dev, qa } = await pipeline()
      const first = await storage.deployments.create(deploymentInput(dev, qa, 'First'))
      const second = await storage.deployments.create(deploymentInput(dev, qa, 'Second'))
      const sDev = await storage.environments.create(envInput('Dev', 'dev@example.com', 'sample'))
      const sQa = await storage.environments.create(envInput('QA', 'qa@example.com', 'sample'))
      const sample = await storage.deployments.create(deploymentInput(sDev, sQa, 'Sample'))

      expect((await storage.deployments.list({ mode: 'cli' })).map((d) => d.id)).toEqual([
        second.id,
        first.id,
      ])
      expect((await storage.deployments.list({ mode: 'sample' })).map((d) => d.id)).toEqual([
        sample.id,
      ])
    })

    it('saves the selection with change details while draft (Req 14.4)', async () => {
      const { dev, qa } = await pipeline()
      const { id } = await storage.deployments.create(deploymentInput(dev, qa))
      const saved = await storage.deployments.saveSelection(id, [CHANGE], 'hash-1')
      expect(saved).toMatchObject({ ok: true, deployment: { changes: [CHANGE], selectionHash: 'hash-1' } })
      expect((await storage.deployments.get(id))?.changes).toEqual([CHANGE])

      expect(await storage.deployments.saveSelection('missing', [], 'h')).toEqual({
        ok: false,
        reason: 'not_found',
      })
      await storage.deployments.queue(id)
      expect(await storage.deployments.saveSelection(id, [], 'h')).toEqual({
        ok: false,
        reason: 'wrong_status',
      })
    })

    it('moves draft → queued → running → succeeded and stores the outcome', async () => {
      const { dev, qa } = await pipeline()
      const { id } = await storage.deployments.create(deploymentInput(dev, qa))

      // Only a queued deployment can start.
      expect(await storage.deployments.markRunning(id, '2025-02-01T00:00:00.000Z')).toEqual({
        ok: false,
        reason: 'wrong_status',
      })
      expect(await storage.deployments.queue(id)).toMatchObject({
        ok: true,
        deployment: { status: 'queued' },
      })
      expect(await storage.deployments.queue(id)).toEqual({ ok: false, reason: 'wrong_status' })

      // Job ids and progress are only recorded while running.
      await storage.deployments.recordJob(id, 'deploy', 'early-job')
      expect((await storage.deployments.get(id))?.deployJobId).toBeNull()

      expect(await storage.deployments.markRunning(id, '2025-02-01T00:00:00.000Z')).toMatchObject({
        ok: true,
        deployment: { status: 'running', startedAt: '2025-02-01T00:00:00.000Z', finishedAt: null },
      })
      expect((await storage.deployments.listRunning()).map((d) => d.id)).toEqual([id])

      await storage.deployments.recordJob(id, 'deploy', '0Af000000000001')
      await storage.deployments.recordProgress(id, {
        steps: STEPS,
        polledAt: '2025-02-01T00:00:05.000Z',
      })
      expect(await storage.deployments.get(id)).toMatchObject({
        deployJobId: '0Af000000000001',
        progress: STEPS,
        lastPolledAt: '2025-02-01T00:00:05.000Z',
      })

      const doneSteps: StepView[] = STEPS.map((step) => ({ ...step, state: 'done' }))
      await storage.deployments.finish(id, {
        status: 'succeeded',
        finishedAt: '2025-02-01T00:01:00.000Z',
        steps: doneSteps,
        errors: [],
        testFailures: [],
        failureMessage: null,
      })
      expect(await storage.deployments.get(id)).toMatchObject({
        status: 'succeeded',
        finishedAt: '2025-02-01T00:01:00.000Z',
        progress: doneSteps,
      })
      expect(await storage.deployments.listRunning()).toEqual([])

      // A finished deployment cannot finish again or record progress.
      await storage.deployments.finish(id, {
        status: 'failed',
        finishedAt: '2025-02-01T00:02:00.000Z',
        steps: [],
        errors: [ERROR],
        testFailures: [],
        failureMessage: 'late',
      })
      await storage.deployments.recordProgress(id, { steps: [], polledAt: '2025-02-01T00:03:00.000Z' })
      expect(await storage.deployments.get(id)).toMatchObject({
        status: 'succeeded',
        errors: [],
        failureMessage: null,
        progress: doneSteps,
      })
    })

    it.each(['failed', 'canceled'] as const)(
      'stores errors and test failures when a deployment ends %s',
      async (status) => {
        const { dev, qa } = await pipeline()
        const { id } = await storage.deployments.create(deploymentInput(dev, qa))
        await storage.deployments.queue(id)
        await storage.deployments.markRunning(id, '2025-02-01T00:00:00.000Z')
        await storage.deployments.finish(id, {
          status,
          finishedAt: '2025-02-01T00:01:00.000Z',
          steps: [{ label: 'Run tests', state: status }],
          errors: [ERROR],
          testFailures: [FAILURE],
          failureMessage: 'Deployment stopped',
        })
        expect(await storage.deployments.get(id)).toMatchObject({
          status,
          errors: [ERROR],
          testFailures: [FAILURE],
          failureMessage: 'Deployment stopped',
          progress: [{ label: 'Run tests', state: status }],
        })
      },
    )

    it('returns target_busy when another deployment to the target is running', async () => {
      const { dev, qa } = await pipeline()
      const first = await storage.deployments.create(deploymentInput(dev, qa, 'First'))
      const second = await storage.deployments.create(deploymentInput(dev, qa, 'Second'))
      await storage.deployments.queue(first.id)
      await storage.deployments.queue(second.id)
      await storage.deployments.markRunning(first.id, '2025-02-01T00:00:00.000Z')

      expect(await storage.deployments.markRunning(second.id, '2025-02-01T00:00:01.000Z')).toEqual({
        ok: false,
        reason: 'target_busy',
        runningId: first.id,
      })
      expect((await storage.deployments.get(second.id))?.status).toBe('queued')
      expect(await storage.deployments.markRunning('missing', 'x')).toEqual({
        ok: false,
        reason: 'not_found',
      })
    })
  })

  // --- Validation storage (Requirement 9.7) ---------------------------------

  describe('validations', () => {
    async function draft() {
      const { dev, qa } = await pipeline()
      const { id } = await storage.deployments.create(deploymentInput(dev, qa))
      await storage.deployments.saveSelection(id, [CHANGE], 'hash-1')
      return id
    }

    it('starts, records the job, and finishes a validation', async () => {
      const id = await draft()

      // Without a running validation the job id is ignored.
      await storage.deployments.recordJob(id, 'validation', 'early')
      expect((await storage.deployments.get(id))?.validation.jobId).toBeNull()

      expect(
        await storage.deployments.startValidation(id, {
          testLevel: 'RunLocalTests',
          selectionHash: 'hash-1',
        }),
      ).toMatchObject({
        ok: true,
        deployment: {
          status: 'draft',
          validation: { status: 'running', testLevel: 'RunLocalTests', selectionHash: 'hash-1' },
        },
      })
      expect((await storage.deployments.listRunning()).map((d) => d.id)).toEqual([id])

      // A second validation cannot start while one runs.
      expect(
        await storage.deployments.startValidation(id, {
          testLevel: 'NoTestRun',
          selectionHash: 'hash-1',
        }),
      ).toEqual({ ok: false, reason: 'wrong_status' })

      await storage.deployments.recordJob(id, 'validation', '0Af000000000009')
      await storage.deployments.recordProgress(id, { steps: STEPS, polledAt: '2025-02-01T00:00:05.000Z' })
      await storage.deployments.finishValidation(id, {
        status: 'failed',
        finishedAt: '2025-02-01T00:01:00.000Z',
        quickDeployEligible: false,
        errors: [ERROR],
        testFailures: [FAILURE],
      })

      const stored = await storage.deployments.get(id)
      expect(stored?.validation).toEqual({
        status: 'failed',
        jobId: '0Af000000000009',
        testLevel: 'RunLocalTests',
        selectionHash: 'hash-1',
        quickDeployEligible: false,
        errors: [ERROR],
        testFailures: [FAILURE],
        finishedAt: '2025-02-01T00:01:00.000Z',
      })
      expect(stored).toMatchObject({ status: 'draft', progress: STEPS, deployJobId: null })
      expect(await storage.deployments.listRunning()).toEqual([])

      // finishValidation does nothing once the validation is over.
      await storage.deployments.finishValidation(id, {
        status: 'succeeded',
        finishedAt: '2025-02-01T00:02:00.000Z',
        quickDeployEligible: true,
        errors: [],
        testFailures: [],
      })
      expect((await storage.deployments.get(id))?.validation.status).toBe('failed')
    })

    it('stores a quick-deploy eligible success and clears it on saveSelection', async () => {
      const id = await draft()
      await storage.deployments.startValidation(id, {
        testLevel: 'RunAllTestsInOrg',
        selectionHash: 'hash-1',
      })
      await storage.deployments.recordJob(id, 'validation', '0Af000000000010')
      await storage.deployments.finishValidation(id, {
        status: 'succeeded',
        finishedAt: '2025-02-01T00:01:00.000Z',
        quickDeployEligible: true,
        errors: [],
        testFailures: [],
      })
      expect((await storage.deployments.get(id))?.validation).toMatchObject({
        status: 'succeeded',
        quickDeployEligible: true,
      })

      const saved = await storage.deployments.saveSelection(id, [], 'hash-2')
      expect(saved.ok && saved.deployment.validation).toEqual({
        status: 'none',
        jobId: null,
        testLevel: null,
        selectionHash: null,
        quickDeployEligible: false,
        errors: [],
        testFailures: [],
        finishedAt: null,
      })
      expect((await storage.deployments.get(id))?.validation.status).toBe('none')
    })

    it('validates a queued deployment but not a running or finished one', async () => {
      const id = await draft()
      await storage.deployments.queue(id)
      expect(
        await storage.deployments.startValidation(id, { testLevel: 'NoTestRun', selectionHash: 'hash-1' }),
      ).toMatchObject({ ok: true, deployment: { status: 'queued' } })
      await storage.deployments.finishValidation(id, {
        status: 'succeeded',
        finishedAt: '2025-02-01T00:01:00.000Z',
        quickDeployEligible: false,
        errors: [],
        testFailures: [],
      })
      await storage.deployments.markRunning(id, '2025-02-01T00:02:00.000Z')
      expect(
        await storage.deployments.startValidation(id, { testLevel: 'NoTestRun', selectionHash: 'hash-1' }),
      ).toEqual({ ok: false, reason: 'wrong_status' })
      expect(
        await storage.deployments.startValidation('missing', {
          testLevel: 'NoTestRun',
          selectionHash: 'x',
        }),
      ).toEqual({ ok: false, reason: 'not_found' })
    })
  })

  // --- Conversations and messages -------------------------------------------

  describe('conversations and messages', () => {
    function message(conversationId: string, clientMessageId: string, content = clientMessageId) {
      return {
        conversationId,
        clientMessageId,
        role: 'user' as const,
        content,
        parts: [{ type: 'text', text: content }],
      }
    }

    it('creates, touches, and lists conversations most recently updated first', async () => {
      const first = await storage.conversations.create()
      const second = await storage.conversations.create()
      expect(first).toMatchObject({ title: 'New conversation' })
      expect(first.created_at).toBe(first.updated_at)
      expect(await storage.conversations.get(first.id)).toEqual(first)
      expect((await storage.conversations.list()).map((c) => c.id)).toEqual([second.id, first.id])

      await storage.conversations.touch(first.id, 'Deploy help')
      const touched = await storage.conversations.get(first.id)
      expect(touched?.title).toBe('Deploy help')
      expect(touched!.updated_at > first.updated_at).toBe(true)
      expect((await storage.conversations.list()).map((c) => c.id)).toEqual([first.id, second.id])

      // Touching without a title keeps the title.
      await storage.conversations.touch(first.id)
      expect((await storage.conversations.get(first.id))?.title).toBe('Deploy help')
      await expect(storage.conversations.touch('missing')).resolves.toBeUndefined()
      expect(await storage.conversations.get('missing')).toBeNull()
    })

    it('stores a client message id once per conversation', async () => {
      const a = await storage.conversations.create()
      const b = await storage.conversations.create()
      expect(await storage.messages.insert(message(a.id, 'm1', 'hello'))).toBe('inserted')
      expect(await storage.messages.insert(message(a.id, 'm1', 'changed'))).toBe('duplicate')
      expect(await storage.messages.insert(message(b.id, 'm1'))).toBe('inserted')

      const listed = await storage.messages.list(a.id)
      expect(listed).toHaveLength(1)
      expect(listed[0]).toMatchObject({
        client_message_id: 'm1',
        conversation_id: a.id,
        role: 'user',
        content: 'hello',
        parts: [{ type: 'text', text: 'hello' }],
      })
      await expect(storage.messages.insert(message('missing', 'm1'))).rejects.toMatchObject({
        constraint: 'conversation_unknown',
      })
    })

    it('lists messages oldest first and keeps the most recent with a limit', async () => {
      const { id } = await storage.conversations.create()
      for (const clientId of ['m1', 'm2', 'm3', 'm4']) {
        await storage.messages.insert(message(id, clientId))
      }
      const ids = async (limit?: number) =>
        (await storage.messages.list(id, limit)).map((m) => m.client_message_id)
      expect(await ids()).toEqual(['m1', 'm2', 'm3', 'm4'])
      expect(await ids(2)).toEqual(['m3', 'm4'])
      expect(await ids(10)).toEqual(['m1', 'm2', 'm3', 'm4'])
      expect(await ids(0)).toEqual([])
    })

    it('removes a conversation with its messages', async () => {
      const a = await storage.conversations.create()
      const b = await storage.conversations.create()
      await storage.messages.insert(message(a.id, 'm1'))
      await storage.messages.insert(message(b.id, 'm1'))

      expect(await storage.conversations.remove(a.id)).toBe(true)
      expect(await storage.conversations.get(a.id)).toBeNull()
      expect(await storage.messages.list(a.id)).toEqual([])
      expect(await storage.messages.list(b.id)).toHaveLength(1)
      expect(await storage.conversations.remove(a.id)).toBe(false)
    })
  })

  // --- Settings ---------------------------------------------------------------

  describe('settings', () => {
    it('returns defaults until a value is set', async () => {
      expect(await storage.settings.get('recentChangesWindowDays')).toBe(
        DEFAULT_SETTINGS.recentChangesWindowDays,
      )
      expect(DEFAULT_SETTINGS.recentChangesWindowDays).toBe(30)
      await storage.settings.set('recentChangesWindowDays', 90)
      expect(await storage.settings.get('recentChangesWindowDays')).toBe(90)
      await storage.settings.set('recentChangesWindowDays', 7)
      expect(await storage.settings.get('recentChangesWindowDays')).toBe(7)
    })
  })

  // --- Copies -----------------------------------------------------------------

  it('returns copies that callers cannot use to change stored state', async () => {
    const { dev, qa } = await pipeline()
    const { id } = await storage.deployments.create(deploymentInput(dev, qa))
    const changes = [{ ...CHANGE }]
    await storage.deployments.saveSelection(id, changes, 'hash-1')
    changes[0].name = 'Mutated'
    const read = await storage.deployments.get(id)
    read!.changes[0].name = 'Mutated again'
    expect((await storage.deployments.get(id))?.changes).toEqual([CHANGE])
  })
})

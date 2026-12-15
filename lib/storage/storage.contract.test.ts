// Shared Storage_Interface contract suite (Requirement 3.6).
//
// Every case runs against MemoryStorage and against SqliteStorage on a
// temporary database file, so both implementations must give the same results.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SourceChange, StepView } from '../deployment-types'
import {
  INACTIVE_PROMOTION_STATES,
  LOG_LINES_MAX,
  LOG_MESSAGE_MAX,
  type NewPromotion,
  type NewStage,
  type Promotion,
  type StoryStageStatus,
} from '../pipeline/types'
import { StorageConstraintError, StorageNotFoundError } from './errors'
import { MemoryStorage } from './memory'
import { SqliteStorage } from './sqlite'
import {
  DEFAULT_SETTINGS,
  type ComponentError,
  type Environment,
  type NewEnvironment,
  type NewLocalProject,
  type NewManagedScratchOrg,
  type NewOrgOperation,
  type OrgSourceMode,
  type ProjectGitSettings,
  type RetrieveSnapshot,
  type Storage,
  type TestFailure,
  type TrackedComponent,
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

  // --- Local projects and Retrieve_Snapshots (Requirements 1.4, 1.8, 3.4) ----

  describe('projects', () => {
    function projectInput(label: string, root: string, mode: OrgSourceMode = 'cli'): NewLocalProject {
      return { mode, label, root, defaultPackageDir: 'force-app' }
    }

    function snapshot(projectId: string, sha256: string): RetrieveSnapshot {
      return {
        projectId,
        sourceEnvId: null,
        sourceLabel: 'Dev',
        componentIds: ['ApexClass:Foo'],
        files: [
          { path: 'force-app/main/default/classes/Foo.cls', sha256 },
          { path: 'force-app/main/default/classes/Foo.cls-meta.xml', sha256: 'meta' },
        ],
        finishedAt: '2025-01-02T00:00:00.000Z',
      }
    }

    it('creates projects with version control off and lists them per mode, oldest first', async () => {
      const alpha = await storage.projects.create(projectInput('Alpha', '/work/alpha'))
      const beta = await storage.projects.create(projectInput('Beta', '/work/beta'))
      const sample = await storage.projects.create(projectInput('Alpha', '/work/alpha', 'sample'))
      expect(alpha).toMatchObject({
        mode: 'cli',
        label: 'Alpha',
        root: '/work/alpha',
        defaultPackageDir: 'force-app',
        versionControl: false,
      })
      expect(await storage.projects.get(alpha.id)).toEqual(alpha)
      expect(await storage.projects.get('missing')).toBeNull()
      expect(await storage.projects.list({ mode: 'cli' })).toEqual([alpha, beta])
      expect(await storage.projects.list({ mode: 'sample' })).toEqual([sample])
    })

    it('rejects a duplicate label (ignoring case) or root within a mode (Req 1.4)', async () => {
      await storage.projects.create(projectInput('Alpha', '/work/alpha'))
      await expect(
        storage.projects.create(projectInput('ALPHA', '/work/other')),
      ).rejects.toMatchObject({ constraint: 'project_label_taken' })
      await expect(
        storage.projects.create(projectInput('Other', '/work/alpha')),
      ).rejects.toMatchObject({ constraint: 'project_root_taken' })
      await expect(
        storage.projects.create(projectInput('Other', '/work/alpha')),
      ).rejects.toBeInstanceOf(StorageConstraintError)
      // A rejected create stores nothing.
      expect(await storage.projects.list({ mode: 'cli' })).toHaveLength(1)
    })

    it('setVersionControl changes only the flag', async () => {
      const project = await storage.projects.create(projectInput('Alpha', '/work/alpha'))
      await storage.projects.setVersionControl(project.id, true)
      expect(await storage.projects.get(project.id)).toEqual({ ...project, versionControl: true })
      await storage.projects.setVersionControl(project.id, false)
      expect(await storage.projects.get(project.id)).toEqual(project)
      await expect(storage.projects.setVersionControl('missing', true)).rejects.toBeInstanceOf(
        StorageNotFoundError,
      )
    })

    it('upserts the Retrieve_Snapshot, replacing the baseline (Req 3.4)', async () => {
      const project = await storage.projects.create(projectInput('Alpha', '/work/alpha'))
      const other = await storage.projects.create(projectInput('Beta', '/work/beta'))
      expect(await storage.retrieveSnapshots.get(project.id)).toBeNull()

      await storage.retrieveSnapshots.save(snapshot(project.id, 'aaa'))
      await storage.retrieveSnapshots.save(snapshot(other.id, 'zzz'))
      expect(await storage.retrieveSnapshots.get(project.id)).toEqual(snapshot(project.id, 'aaa'))

      const replacement = {
        ...snapshot(project.id, 'bbb'),
        sourceEnvId: 'env-1',
        componentIds: ['ApexClass:Foo', 'ApexClass:Bar'],
      }
      await storage.retrieveSnapshots.save(replacement)
      expect(await storage.retrieveSnapshots.get(project.id)).toEqual(replacement)
      expect(await storage.retrieveSnapshots.get(other.id)).toEqual(snapshot(other.id, 'zzz'))

      await expect(storage.retrieveSnapshots.save(snapshot('missing', 'x'))).rejects.toMatchObject({
        constraint: 'project_unknown',
      })
    })

    it('removes a project with its snapshot and frees its label and root (Req 1.8)', async () => {
      const project = await storage.projects.create(projectInput('Alpha', '/work/alpha'))
      const other = await storage.projects.create(projectInput('Beta', '/work/beta'))
      await storage.retrieveSnapshots.save(snapshot(project.id, 'aaa'))
      await storage.retrieveSnapshots.save(snapshot(other.id, 'bbb'))

      await storage.projects.remove(project.id)
      expect(await storage.projects.get(project.id)).toBeNull()
      expect(await storage.retrieveSnapshots.get(project.id)).toBeNull()
      expect(await storage.retrieveSnapshots.get(other.id)).toEqual(snapshot(other.id, 'bbb'))
      expect(await storage.projects.list({ mode: 'cli' })).toEqual([other])

      await expect(storage.projects.remove(project.id)).rejects.toBeInstanceOf(StorageNotFoundError)
      await expect(
        storage.projects.create(projectInput('alpha', '/work/alpha')),
      ).resolves.toMatchObject({ label: 'alpha' })
    })
  })

  // --- Project Git settings (Requirements 7.5, 7.7, 8.7, 24.3) ---------------

  describe('projectGit', () => {
    async function project(label = 'Alpha', root = '/work/alpha') {
      return storage.projects.create({ mode: 'cli', label, root, defaultPackageDir: 'force-app' })
    }

    function gitSettings(projectId: string, patch: Partial<ProjectGitSettings> = {}): ProjectGitSettings {
      return {
        projectId,
        remoteName: 'origin',
        remoteUrl: 'https://github.com/acme/alpha.git',
        mainBranch: 'main',
        identitySet: false,
        updatedAt: '2025-01-03T00:00:00.000Z',
        ...patch,
      }
    }

    it('reads back saved settings exactly and upserts them', async () => {
      const alpha = await project()
      expect(await storage.projectGit.get(alpha.id)).toBeNull()

      await storage.projectGit.save(gitSettings(alpha.id))
      expect(await storage.projectGit.get(alpha.id)).toEqual(gitSettings(alpha.id))

      // No Remote (R11.6) and a written identity (R24.3).
      const replaced = gitSettings(alpha.id, {
        remoteName: null,
        remoteUrl: null,
        mainBranch: 'trunk',
        identitySet: true,
        updatedAt: '2025-01-04T00:00:00.000Z',
      })
      await storage.projectGit.save(replaced)
      expect(await storage.projectGit.get(alpha.id)).toEqual(replaced)

      await expect(storage.projectGit.save(gitSettings('missing'))).rejects.toMatchObject({
        constraint: 'project_unknown',
      })
      expect(await storage.projectGit.get('missing')).toBeNull()
    })

    it('never stores credentials embedded in the Remote URL (R8.7)', async () => {
      const alpha = await project()
      await storage.projectGit.save(
        gitSettings(alpha.id, { remoteUrl: 'https://ada:ghp_secret123@github.com/acme/alpha.git' }),
      )
      const stored = await storage.projectGit.get(alpha.id)
      expect(stored?.remoteUrl).not.toContain('ghp_secret123')
      expect(stored?.remoteUrl).not.toContain('ada:')
      expect(stored?.remoteUrl).toContain('@github.com/acme/alpha.git')

      // An already-redacted URL reads back unchanged.
      await storage.projectGit.save(gitSettings(alpha.id, { remoteUrl: stored!.remoteUrl }))
      expect((await storage.projectGit.get(alpha.id))?.remoteUrl).toBe(stored!.remoteUrl)
    })

    it('keeps settings when Version_Control is turned off (R7.5)', async () => {
      const alpha = await project()
      await storage.projects.setVersionControl(alpha.id, true)
      await storage.projectGit.save(gitSettings(alpha.id))
      await storage.projects.setVersionControl(alpha.id, false)
      expect(await storage.projectGit.get(alpha.id)).toEqual(gitSettings(alpha.id))
      expect((await storage.projects.get(alpha.id))?.versionControl).toBe(false)
    })

    it('remove clears only that project and leaves version_control alone', async () => {
      const alpha = await project()
      const beta = await project('Beta', '/work/beta')
      await storage.projects.setVersionControl(alpha.id, true)
      await storage.projectGit.save(gitSettings(alpha.id))
      await storage.projectGit.save(gitSettings(beta.id))

      await storage.projectGit.remove(alpha.id)
      await storage.projectGit.remove('missing')
      expect(await storage.projectGit.get(alpha.id)).toBeNull()
      expect(await storage.projectGit.get(beta.id)).toEqual(gitSettings(beta.id))
      expect((await storage.projects.get(alpha.id))?.versionControl).toBe(true)
    })

    it('cascades on project removal (R7.5)', async () => {
      const alpha = await project()
      const beta = await project('Beta', '/work/beta')
      await storage.projectGit.save(gitSettings(alpha.id))
      await storage.projectGit.save(gitSettings(beta.id))

      await storage.projects.remove(alpha.id)
      expect(await storage.projectGit.get(alpha.id)).toBeNull()
      expect(await storage.projectGit.get(beta.id)).toEqual(gitSettings(beta.id))

      // A new registration of the same folder starts without Git settings.
      const again = await project()
      expect(await storage.projectGit.get(again.id)).toBeNull()
    })
  })

  // --- Deployment sources (Requirements 6.1, 12.5) ---------------------------

  describe('deployment sources', () => {
    async function withProject() {
      const { dev, qa } = await pipeline()
      const project = await storage.projects.create({
        mode: 'cli',
        label: 'Alpha',
        root: '/work/alpha',
        defaultPackageDir: 'force-app',
      })
      return { dev, qa, project }
    }

    it('defaults to an org source and round-trips an explicit one', async () => {
      const { dev, qa } = await pipeline()
      const implicit = await storage.deployments.create(deploymentInput(dev, qa, 'Implicit'))
      const explicit = await storage.deployments.create({
        ...deploymentInput(dev, qa, 'Explicit'),
        source: { kind: 'org' },
      })
      expect(implicit.source).toEqual({ kind: 'org' })
      expect((await storage.deployments.get(implicit.id))?.source).toEqual({ kind: 'org' })
      expect((await storage.deployments.get(explicit.id))?.source).toEqual({ kind: 'org' })
    })

    it('round-trips a project source and rejects an unknown project (Req 6.1)', async () => {
      const { dev, qa, project } = await withProject()
      const source = { kind: 'project' as const, projectId: project.id, projectLabel: 'Alpha' }
      const created = await storage.deployments.create({ ...deploymentInput(dev, qa), source })
      expect(created.source).toEqual(source)
      expect((await storage.deployments.get(created.id))?.source).toEqual(source)
      expect((await storage.deployments.list({ mode: 'cli' }))[0].source).toEqual(source)

      await expect(
        storage.deployments.create({
          ...deploymentInput(dev, qa, 'Unknown'),
          source: { kind: 'project', projectId: 'missing', projectLabel: 'Gone' },
        }),
      ).rejects.toMatchObject({ constraint: 'project_unknown' })
    })

    it('stores the promotion id of a promotion source (Req 12.4)', async () => {
      const { dev, qa, project } = await withProject()
      const created = await storage.deployments.create({
        ...deploymentInput(dev, qa),
        source: {
          kind: 'promotion',
          projectId: project.id,
          projectLabel: 'Alpha',
          promotionId: 'P0001',
          worktree: '/data/worktrees/alpha/P0001',
        },
      })
      // The worktree path is derived, not stored, so only the stored fields are compared.
      expect((await storage.deployments.get(created.id))?.source).toMatchObject({
        kind: 'promotion',
        projectId: project.id,
        projectLabel: 'Alpha',
        promotionId: 'P0001',
      })
    })

    it('keeps project-source deployments with their label after the project is removed (Req 12.5)', async () => {
      const { dev, qa, project } = await withProject()
      const fromOrg = await storage.deployments.create(deploymentInput(dev, qa, 'From org'))
      const fromProject = await storage.deployments.create({
        ...deploymentInput(dev, qa, 'From project'),
        source: { kind: 'project', projectId: project.id, projectLabel: 'Alpha' },
      })

      await storage.projects.remove(project.id)
      expect((await storage.deployments.get(fromProject.id))?.source).toEqual({
        kind: 'project',
        projectId: '',
        projectLabel: 'Alpha',
      })
      expect((await storage.deployments.get(fromOrg.id))?.source).toEqual({ kind: 'org' })
      expect((await storage.deployments.list({ mode: 'cli' })).map((d) => d.id)).toEqual([
        fromProject.id,
        fromOrg.id,
      ])
    })
  })

  // --- Pipelines, stories, promotions, and runs (Part 2b) --------------------
  // Requirements 15.1, 15.3, 15.6, 19.1, 23.1. Implementation-specific checks
  // live in memory.pipeline.test.ts and sqlite/pipeline.test.ts.

  describe('pipeline namespaces', () => {
    function newProject(label: string, mode: OrgSourceMode = 'cli') {
      return storage.projects.create({ mode, label, root: `/work/${label}`, defaultPackageDir: 'force-app' })
    }

    async function withPipeline() {
      const project = await newProject('App')
      const saved = await storage.pipelines.save({
        projectId: project.id,
        mainBranch: 'main',
        stages: [
          { environmentId: 'env-int', envBranch: 'int' },
          { environmentId: 'env-uat', envBranch: 'uat' },
          { environmentId: 'env-prod', envBranch: 'main' },
        ],
      })
      const promotionInput = (projectId = project.id): NewPromotion => ({
        projectId,
        sourceStageId: saved.stages[0].id,
        destStageId: saved.stages[1].id,
        storyIds: ['US-0001'],
        isBackPromotion: false,
        destEnvBranch: 'uat',
      })
      const newRun = (promotion: Promotion) =>
        storage.pipelineRuns.create({
          promotionId: promotion.id,
          projectId: promotion.projectId,
          sourceStageId: promotion.sourceStageId,
          destStageId: promotion.destStageId,
          storyIds: promotion.storyIds,
          branch: promotion.branch,
        })
      return { project, pipeline: saved, promotionInput, newRun }
    }

    describe('userStories', () => {
      it('sequences US ids per project from US-0001 (Req 19.1)', async () => {
        const { project, pipeline: p } = await withPipeline()
        const other = await newProject('Other')
        const start = p.stages[0].id
        const a = await storage.userStories.create({ projectId: project.id, title: 'A', startStageId: start })
        const b = await storage.userStories.create({ projectId: project.id, title: 'B', startStageId: start })
        const c = await storage.userStories.create({ projectId: other.id, title: 'C', startStageId: start })
        expect([a.id, b.id, c.id]).toEqual(['US-0001', 'US-0002', 'US-0001'])
        expect(a).toEqual({
          id: 'US-0001',
          projectId: project.id,
          title: 'A',
          startStageId: start,
          changeList: [],
          createdAt: a.createdAt,
        })
        expect(await storage.userStories.get(project.id, 'US-0001')).toEqual(a)
        expect(await storage.userStories.get(other.id, 'US-0001')).toEqual(c)
        expect(await storage.userStories.get(project.id, 'US-0003')).toBeNull()
        expect(await storage.userStories.list(project.id)).toEqual([a, b])
      })

      it('accepts titles of 1 to 80 characters only (Req 19.2)', async () => {
        const { project } = await withPipeline()
        for (const title of ['', 'x'.repeat(81)]) {
          await expect(
            storage.userStories.create({ projectId: project.id, title, startStageId: 's' }),
          ).rejects.toMatchObject({ constraint: 'story_title_length' })
        }
        for (const title of ['x', 'x'.repeat(80)]) {
          await expect(
            storage.userStories.create({ projectId: project.id, title, startStageId: 's' }),
          ).resolves.toMatchObject({ title })
        }
        await expect(
          storage.userStories.create({ projectId: 'missing', title: 'A', startStageId: 's' }),
        ).rejects.toMatchObject({ constraint: 'project_unknown' })
        // Rejected creates do not consume ids.
        expect((await storage.userStories.list(project.id)).map((s) => s.id)).toEqual(['US-0001', 'US-0002'])
      })

      it('unions change lists without shrinking or duplicating (Req 19.8)', async () => {
        const { project } = await withPipeline()
        const story = await storage.userStories.create({ projectId: project.id, title: 'A', startStageId: 's' })
        await storage.userStories.addChanges(project.id, story.id, ['ApexClass:A', 'ApexClass:B'])
        const updated = await storage.userStories.addChanges(project.id, story.id, ['ApexClass:B', 'ApexClass:C'])
        expect(updated.changeList).toEqual(['ApexClass:A', 'ApexClass:B', 'ApexClass:C'])
        const unchanged = await storage.userStories.addChanges(project.id, story.id, [])
        expect(unchanged.changeList).toEqual(updated.changeList)
        expect((await storage.userStories.get(project.id, story.id))?.changeList).toEqual(updated.changeList)
        await expect(storage.userStories.addChanges(project.id, 'US-9999', [])).rejects.toBeInstanceOf(
          StorageNotFoundError,
        )
      })
    })

    describe('pipelines', () => {
      it('saves stages in order and keeps ids on re-save', async () => {
        const { project, pipeline: p } = await withPipeline()
        expect(p).toMatchObject({ projectId: project.id, mainBranch: 'main', autoValidate: false })
        expect(p.stages.map((s) => [s.pipelineId, s.position, s.environmentId, s.envBranch, s.autoValidate])).toEqual([
          [p.id, 0, 'env-int', 'int', false],
          [p.id, 1, 'env-uat', 'uat', false],
          [p.id, 2, 'env-prod', 'main', false],
        ])
        expect(await storage.pipelines.get(project.id)).toEqual(p)
        expect(await storage.pipelines.get('missing')).toBeNull()

        const resaved = await storage.pipelines.save({
          projectId: project.id,
          mainBranch: 'main',
          stages: [
            { environmentId: 'env-int', envBranch: 'int' },
            { environmentId: 'env-prod', envBranch: 'main' },
          ],
        })
        expect(resaved.id).toBe(p.id)
        expect(resaved.stages.map((s) => [s.id, s.position])).toEqual([
          [p.stages[0].id, 0],
          [p.stages[2].id, 1],
        ])
        expect(await storage.pipelines.get(project.id)).toEqual(resaved)
      })

      it('reorders stages and rejects an incomplete order', async () => {
        const { project, pipeline: p } = await withPipeline()
        const ids = p.stages.map((s) => s.id).reverse()
        const reordered = await storage.pipelines.reorder(p.id, ids)
        expect(reordered.stages.map((s) => [s.id, s.position])).toEqual(ids.map((id, i) => [id, i]))
        expect(await storage.pipelines.get(project.id)).toEqual(reordered)
        await expect(storage.pipelines.reorder(p.id, [ids[0], ids[1]])).rejects.toMatchObject({
          constraint: 'reorder_invalid',
        })
        await expect(storage.pipelines.reorder(p.id, [ids[0], ids[0], ids[1]])).rejects.toMatchObject({
          constraint: 'reorder_invalid',
        })
        await expect(storage.pipelines.reorder('missing', [])).rejects.toBeInstanceOf(StorageNotFoundError)
        // A rejected reorder changes nothing.
        expect(await storage.pipelines.get(project.id)).toEqual(reordered)
      })

      it('sets the pipeline and per-stage auto-validate flags (Req 18.2)', async () => {
        const { project, pipeline: p } = await withPipeline()
        await storage.pipelines.setAutoValidate(p.id, true)
        await storage.pipelines.setAutoValidate(p.id, true, p.stages[1].id)
        let read = await storage.pipelines.get(project.id)
        expect(read?.autoValidate).toBe(true)
        expect(read?.stages.map((s) => s.autoValidate)).toEqual([false, true, false])
        await storage.pipelines.setAutoValidate(p.id, false)
        read = await storage.pipelines.get(project.id)
        expect(read?.autoValidate).toBe(false)
        expect(read?.stages.map((s) => s.autoValidate)).toEqual([false, true, false])
      })

      it('rejects duplicate environments, duplicate branches, and reserved prefixes (Req 13.3, 13.4)', async () => {
        const { project, pipeline: p } = await withPipeline()
        const save = (stages: NewStage[]) =>
          storage.pipelines.save({ projectId: project.id, mainBranch: 'main', stages })
        await expect(
          save([{ environmentId: 'e1', envBranch: 'int' }, { environmentId: 'e1', envBranch: 'main' }]),
        ).rejects.toMatchObject({ constraint: 'pipeline_environment_duplicate' })
        await expect(
          save([{ environmentId: 'e1', envBranch: 'main' }, { environmentId: 'e2', envBranch: 'main' }]),
        ).rejects.toMatchObject({ constraint: 'pipeline_branch_duplicate' })
        for (const envBranch of ['feature/x', 'promotion/x', 'Feature/x', 'PROMOTION/x']) {
          await expect(
            save([{ environmentId: 'e1', envBranch }, { environmentId: 'e2', envBranch: 'main' }]),
          ).rejects.toMatchObject({ constraint: 'pipeline_branch_reserved' })
        }
        await expect(
          storage.pipelines.save({ projectId: 'missing', mainBranch: 'main', stages: [] }),
        ).rejects.toMatchObject({ constraint: 'project_unknown' })
        // A rejected save leaves the stored pipeline as it was.
        expect(await storage.pipelines.get(project.id)).toEqual(p)
      })

      it('defaults omitted graph fields to a linear pipeline (pipeline graph R2.1, R2.6)', async () => {
        const { pipeline: p } = await withPipeline()
        const [, uat, prod] = p.stages
        expect(p.stages.map((s) => [s.stageType, s.destinationStageId])).toEqual([
          ['build', uat.id],
          ['test', prod.id],
          ['production', null],
        ])
      })

      it('stores a branching graph named by environment, keeps it on reorder, and rejects unknown destinations (R2.1)', async () => {
        const { project, pipeline: p } = await withPipeline()
        const branching = await storage.pipelines.save({
          projectId: project.id,
          mainBranch: 'main',
          stages: [
            { environmentId: 'env-int', envBranch: 'int', destinationEnvironmentId: 'env-uat' },
            { environmentId: 'env-uat', envBranch: 'uat', destinationEnvironmentId: 'env-prod' },
            { environmentId: 'env-hotfix', envBranch: 'hotfix', destinationEnvironmentId: 'env-prod', stageType: 'test' },
            { environmentId: 'env-prod', envBranch: 'main', destinationEnvironmentId: null, stageType: 'production' },
          ],
        })
        const [int, uat, hotfix, prod] = branching.stages
        expect([int.id, uat.id, prod.id]).toEqual(p.stages.map((s) => s.id))
        expect(branching.stages.map((s) => [s.envBranch, s.stageType, s.destinationStageId])).toEqual([
          ['int', 'build', uat.id],
          ['uat', 'test', prod.id],
          ['hotfix', 'test', prod.id],
          ['main', 'production', null],
        ])
        expect(await storage.pipelines.get(project.id)).toEqual(branching)

        // A branching pipeline keeps its destinations when only the order changes.
        const reordered = await storage.pipelines.reorder(branching.id, [hotfix.id, int.id, uat.id, prod.id])
        expect(reordered.stages.map((s) => [s.id, s.destinationStageId, s.stageType])).toEqual([
          [hotfix.id, prod.id, 'test'],
          [int.id, uat.id, 'build'],
          [uat.id, prod.id, 'test'],
          [prod.id, null, 'production'],
        ])
        expect(await storage.pipelines.get(project.id)).toEqual(reordered)

        await expect(
          storage.pipelines.save({
            projectId: project.id,
            mainBranch: 'main',
            stages: [
              { environmentId: 'env-int', envBranch: 'int', destinationEnvironmentId: 'env-nowhere' },
              { environmentId: 'env-prod', envBranch: 'main' },
            ],
          }),
        ).rejects.toMatchObject({ constraint: 'pipeline_destination_unknown' })
        expect(await storage.pipelines.get(project.id)).toEqual(reordered)
      })

      it('keeps a linear pipeline linear on reorder (R13.9, R2.6)', async () => {
        const { pipeline: p } = await withPipeline()
        const ids = p.stages.map((s) => s.id).reverse()
        const reordered = await storage.pipelines.reorder(p.id, ids)
        expect(reordered.stages.map((s) => [s.id, s.stageType, s.destinationStageId])).toEqual([
          [ids[0], 'build', ids[1]],
          [ids[1], 'test', ids[2]],
          [ids[2], 'production', null],
        ])
      })
    })

    describe('promotions', () => {
      it('sequences P ids per project and derives the branch name (Req 14.1, 14.2)', async () => {
        const { project, promotionInput } = await withPipeline()
        const other = await newProject('Other')
        const first = await storage.promotions.create(promotionInput())
        expect(first).toEqual({
          id: 'P0001',
          projectId: project.id,
          sourceStageId: promotionInput().sourceStageId,
          destStageId: promotionInput().destStageId,
          storyIds: ['US-0001'],
          branch: 'promotion/P0001-uat',
          state: 'created',
          isBackPromotion: false,
          deploymentId: null,
          createdAt: first.createdAt,
        })
        expect((await storage.promotions.create(promotionInput(other.id))).id).toBe('P0001')
        await storage.promotions.setState(project.id, 'P0001', 'completed')
        const second = await storage.promotions.create({ ...promotionInput(), destEnvBranch: 'main' })
        expect(second).toMatchObject({ id: 'P0002', branch: 'promotion/P0002-main' })
        expect((await storage.promotions.list(project.id)).map((p) => p.id)).toEqual(['P0001', 'P0002'])
        expect(await storage.promotions.get(project.id, 'P0002')).toEqual(second)
        expect(await storage.promotions.get(project.id, 'P0003')).toBeNull()
      })

      it('allows one active promotion per project (Req 14.11)', async () => {
        const { project, promotionInput } = await withPipeline()
        const other = await newProject('Other')
        const first = await storage.promotions.create(promotionInput())
        await expect(storage.promotions.create(promotionInput())).rejects.toMatchObject({
          constraint: 'promotion_active',
        })
        await expect(storage.promotions.create(promotionInput())).rejects.toBeInstanceOf(
          StorageConstraintError,
        )
        // Another project is independent.
        await storage.promotions.create(promotionInput(other.id))

        await storage.promotions.setState(project.id, first.id, 'failed')
        const second = await storage.promotions.create(promotionInput())
        expect(second.id).toBe('P0002')
        // Reactivating the first while the second is active breaks the rule.
        await expect(storage.promotions.setState(project.id, first.id, 'merging')).rejects.toMatchObject({
          constraint: 'promotion_active',
        })
        expect((await storage.promotions.get(project.id, first.id))?.state).toBe('failed')
        // The active promotion itself can move between active states.
        await storage.promotions.setState(project.id, second.id, 'merging')
        await storage.promotions.setState(project.id, second.id, 'conflict')
        expect((await storage.promotions.listActive()).map((p) => [p.projectId, p.id, p.state])).toEqual([
          [other.id, 'P0001', 'created'],
          [project.id, 'P0002', 'conflict'],
        ])
      })

      it('allows any number of inactive promotions per project', async () => {
        const { project, promotionInput } = await withPipeline()
        for (const state of INACTIVE_PROMOTION_STATES) {
          const promotion = await storage.promotions.create(promotionInput())
          await storage.promotions.setState(project.id, promotion.id, state)
        }
        const listed = await storage.promotions.list(project.id)
        expect(listed.map((p) => [p.id, p.state])).toEqual(
          INACTIVE_PROMOTION_STATES.map((state, i) => [`P000${i + 1}`, state]),
        )
        expect(await storage.promotions.listActive()).toEqual([])
        await expect(storage.promotions.create(promotionInput())).resolves.toMatchObject({
          id: `P000${INACTIVE_PROMOTION_STATES.length + 1}`,
        })
      })

      it('setState applies a patch but keeps id, project, and creation time', async () => {
        const { project, promotionInput } = await withPipeline()
        const other = await newProject('Other')
        const promotion = await storage.promotions.create(promotionInput())
        const merged = await storage.promotions.setState(project.id, promotion.id, 'merged', {
          id: 'P9999',
          projectId: other.id,
          createdAt: '1999-01-01T00:00:00.000Z',
          storyIds: ['US-0001', 'US-0002'],
        })
        expect(merged).toEqual({ ...promotion, state: 'merged', storyIds: ['US-0001', 'US-0002'] })
        expect(await storage.promotions.get(project.id, promotion.id)).toEqual(merged)
        expect(await storage.promotions.get(project.id, 'P9999')).toBeNull()
        expect(await storage.promotions.list(other.id)).toEqual([])

        await expect(
          storage.promotions.setState(project.id, promotion.id, 'deploying', { deploymentId: 'missing' }),
        ).rejects.toMatchObject({ constraint: 'deployment_unknown' })
        await expect(storage.promotions.setState(project.id, 'P9999', 'merging')).rejects.toBeInstanceOf(
          StorageNotFoundError,
        )
        await expect(storage.promotions.setState(other.id, promotion.id, 'merging')).rejects.toBeInstanceOf(
          StorageNotFoundError,
        )
      })
    })

    describe('storyStageStatuses', () => {
      it('upserts per story and stage with not_present as the default (Req 23.1)', async () => {
        const { project } = await withPipeline()
        const other = await newProject('Other')
        expect(await storage.storyStageStatuses.forProject(project.id)).toEqual([])
        const base = {
          storyId: 'US-0001',
          stageId: 's1',
          promotionId: null,
          updatedAt: null,
          priorValue: null,
          priorPromotionId: null,
        }

        // A status written without a value reads back as not_present.
        await storage.storyStageStatuses.set(project.id, {
          ...base,
          value: undefined,
        } as unknown as StoryStageStatus)
        expect(await storage.storyStageStatuses.forProject(project.id)).toEqual([
          { ...base, value: 'not_present' },
        ])

        await storage.storyStageStatuses.set(project.id, {
          ...base,
          value: 'deployed',
          promotionId: 'P0001',
          updatedAt: '2025-01-01T00:00:00.000Z',
        })
        await storage.storyStageStatuses.set(project.id, { ...base, stageId: 's0', value: 'in_promotion' })
        await storage.storyStageStatuses.set(other.id, { ...base, value: 'in_promotion' })
        expect(await storage.storyStageStatuses.forProject(project.id)).toEqual([
          { ...base, stageId: 's0', value: 'in_promotion' },
          { ...base, value: 'deployed', promotionId: 'P0001', updatedAt: '2025-01-01T00:00:00.000Z' },
        ])
        expect(await storage.storyStageStatuses.forProject(other.id)).toEqual([
          { ...base, value: 'in_promotion' },
        ])
        await expect(
          storage.storyStageStatuses.set('missing', { ...base, value: 'deployed' }),
        ).rejects.toMatchObject({ constraint: 'project_unknown' })
      })
    })

    describe('pipelineRuns', () => {
      it('creates a running run and reads back updates (Req 15.1, 15.3)', async () => {
        const { promotionInput, newRun } = await withPipeline()
        const promotion = await storage.promotions.create(promotionInput())
        const run = await newRun(promotion)
        expect(run).toEqual({
          id: run.id,
          promotionId: promotion.id,
          projectId: promotion.projectId,
          sourceStageId: promotion.sourceStageId,
          destStageId: promotion.destStageId,
          storyIds: ['US-0001'],
          branch: 'promotion/P0001-uat',
          mergeResults: [],
          deploymentId: null,
          validationResult: null,
          envMergeResult: null,
          status: 'running',
          startedAt: run.startedAt,
          finishedAt: null,
        })
        expect(await storage.pipelineRuns.get(run.id)).toEqual(run)
        expect(await storage.pipelineRuns.get('missing')).toBeNull()

        const updated = await storage.pipelineRuns.update(run.id, {
          status: 'blocked',
          mergeResults: [
            { storyId: 'US-0001', result: 'merged' },
            { storyId: 'US-0002', result: 'conflict' },
          ],
          validationResult: 'failed',
          envMergeResult: 'conflict',
        })
        expect(updated).toMatchObject({ id: run.id, status: 'blocked', validationResult: 'failed' })
        expect(await storage.pipelineRuns.get(run.id)).toEqual(updated)

        await expect(storage.pipelineRuns.update('missing', {})).rejects.toBeInstanceOf(StorageNotFoundError)
        await expect(storage.pipelineRuns.update(run.id, { deploymentId: 'missing' })).rejects.toMatchObject({
          constraint: 'deployment_unknown',
        })
      })

      it('lists a promotion runs latest first, scoped to the project', async () => {
        const { project, promotionInput, newRun } = await withPipeline()
        const promotion = await storage.promotions.create(promotionInput())
        const first = await newRun(promotion)
        const second = await newRun(promotion)
        const third = await newRun(promotion)
        expect(
          (await storage.pipelineRuns.listForPromotion(project.id, promotion.id)).map((r) => r.id),
        ).toEqual([third.id, second.id, first.id])

        // Another promotion in the same project has its own runs.
        await storage.promotions.setState(project.id, promotion.id, 'completed')
        const next = await storage.promotions.create(promotionInput())
        const nextRun = await newRun(next)
        expect(
          (await storage.pipelineRuns.listForPromotion(project.id, next.id)).map((r) => r.id),
        ).toEqual([nextRun.id])

        // Promotion ids repeat across projects; lookups do not mix them.
        const other = await newProject('Other')
        const otherPromotion = await storage.promotions.create(promotionInput(other.id))
        expect(otherPromotion.id).toBe(promotion.id)
        expect(await storage.pipelineRuns.listForPromotion(other.id, otherPromotion.id)).toEqual([])
        const otherRun = await newRun(otherPromotion)
        expect(
          (await storage.pipelineRuns.listForPromotion(other.id, otherPromotion.id)).map((r) => r.id),
        ).toEqual([otherRun.id])
        expect(await storage.pipelineRuns.listForPromotion(project.id, promotion.id)).toHaveLength(3)
      })

      it('redacts and caps log messages and drops the oldest lines (Req 15.6)', async () => {
        const { promotionInput, newRun } = await withPipeline()
        const promotion = await storage.promotions.create(promotionInput())
        const run = await newRun(promotion)
        const other = await newRun(promotion)
        const at = '2025-01-01T00:00:00.000Z'
        expect(await storage.pipelineRuns.logs(run.id)).toEqual([])

        await storage.pipelineRuns.appendLog(run.id, {
          step: 'push',
          level: 'error',
          message: 'fatal: https://ada:ghp_secret@example.com/repo.git ' + 'x'.repeat(LOG_MESSAGE_MAX),
          at,
        })
        const [line] = await storage.pipelineRuns.logs(run.id)
        expect(line).toMatchObject({ runId: run.id, seq: 1, step: 'push', level: 'error', at })
        expect(line.message).not.toContain('ghp_secret')
        expect(line.message).not.toContain('ada:')
        expect(line.message.startsWith('fatal: https://[redacted]@example.com')).toBe(true)
        expect(line.message).toHaveLength(LOG_MESSAGE_MAX)

        await storage.pipelineRuns.appendLog(other.id, { step: 'merge', level: 'warn', message: 'short', at })
        for (let i = 0; i < LOG_LINES_MAX + 5; i++) {
          await storage.pipelineRuns.appendLog(run.id, { step: 'merge', level: 'info', message: `m${i}`, at })
        }
        const logs = await storage.pipelineRuns.logs(run.id)
        expect(logs).toHaveLength(LOG_LINES_MAX)
        expect(logs[0]).toMatchObject({ message: 'm5', seq: 7 })
        expect(logs[logs.length - 1]).toMatchObject({ message: `m${LOG_LINES_MAX + 4}`, seq: LOG_LINES_MAX + 6 })
        expect(logs.map((l) => l.seq)).toEqual([...logs.map((l) => l.seq)].sort((a, b) => a - b))
        // The cap is per run.
        expect((await storage.pipelineRuns.logs(other.id)).map((l) => [l.seq, l.message])).toEqual([[1, 'short']])

        await expect(
          storage.pipelineRuns.appendLog('missing', { step: 's', level: 'info', message: 'm', at }),
        ).rejects.toMatchObject({ constraint: 'pipeline_run_unknown' })
      })

      it.each(['succeeded', 'failed', 'blocked', 'canceled'] as const)(
        'keeps a run and its logs after it ends %s',
        async (status) => {
          const { project, promotionInput, newRun } = await withPipeline()
          const promotion = await storage.promotions.create(promotionInput())
          const run = await newRun(promotion)
          await storage.pipelineRuns.appendLog(run.id, { step: 'merge', level: 'info', message: 'done', at: 'now' })
          await storage.pipelineRuns.update(run.id, { status, finishedAt: '2025-01-02T00:00:00.000Z' })
          await storage.promotions.setState(project.id, promotion.id, status === 'succeeded' ? 'completed' : 'failed')
          expect(await storage.pipelineRuns.get(run.id)).toMatchObject({
            status,
            finishedAt: '2025-01-02T00:00:00.000Z',
          })
          expect((await storage.pipelineRuns.logs(run.id)).map((l) => l.message)).toEqual(['done'])
          expect(await storage.pipelineRuns.listForPromotion(project.id, promotion.id)).toHaveLength(1)
          // A new promotion and run do not remove the old ones.
          const next = await storage.promotions.create(promotionInput())
          await newRun(next)
          expect(await storage.pipelineRuns.get(run.id)).not.toBeNull()
          expect(await storage.promotions.get(project.id, promotion.id)).not.toBeNull()
        },
      )
    })

    it('removes all pipeline data with the project and leaves other projects alone', async () => {
      const { project, promotionInput, newRun } = await withPipeline()
      const other = await newProject('Other')
      const otherPipeline = await storage.pipelines.save({
        projectId: other.id,
        mainBranch: 'main',
        stages: [{ environmentId: 'env-prod', envBranch: 'main' }],
      })

      async function seed(projectId: string) {
        await storage.userStories.create({ projectId, title: 'A', startStageId: 's' })
        await storage.userStories.addChanges(projectId, 'US-0001', ['ApexClass:A'])
        const promotion = await storage.promotions.create(promotionInput(projectId))
        const run = await newRun(promotion)
        await storage.pipelineRuns.appendLog(run.id, { step: 's', level: 'info', message: 'm', at: 'now' })
        await storage.storyStageStatuses.set(projectId, {
          storyId: 'US-0001',
          stageId: 's',
          value: 'deployed',
          promotionId: promotion.id,
          updatedAt: null,
          priorValue: null,
          priorPromotionId: null,
        })
        return run
      }
      const run = await seed(project.id)
      const otherRun = await seed(other.id)

      await storage.projects.remove(project.id)

      expect(await storage.userStories.list(project.id)).toEqual([])
      expect(await storage.pipelines.get(project.id)).toBeNull()
      expect(await storage.promotions.list(project.id)).toEqual([])
      expect(await storage.storyStageStatuses.forProject(project.id)).toEqual([])
      expect(await storage.pipelineRuns.get(run.id)).toBeNull()
      expect(await storage.pipelineRuns.logs(run.id)).toEqual([])
      expect(await storage.pipelineRuns.listForPromotion(project.id, 'P0001')).toEqual([])

      expect((await storage.userStories.get(other.id, 'US-0001'))?.changeList).toEqual(['ApexClass:A'])
      expect(await storage.pipelines.get(other.id)).toEqual(otherPipeline)
      expect((await storage.promotions.listActive()).map((p) => p.projectId)).toEqual([other.id])
      expect(await storage.storyStageStatuses.forProject(other.id)).toHaveLength(1)
      expect((await storage.pipelineRuns.logs(otherRun.id)).map((l) => l.message)).toEqual(['m'])

      // A new registration of the same folder starts empty and numbers from 1 again.
      const again = await newProject('App')
      expect(await storage.pipelines.get(again.id)).toBeNull()
      expect(
        (await storage.userStories.create({ projectId: again.id, title: 'B', startStageId: 's' })).id,
      ).toBe('US-0001')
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

  // --- Org history tracking (migration 5, R9.7, R9.9) ------------------------

  describe('org history tracking', () => {
    const SELECTION = { all: false, types: ['ApexClass'], components: ['Flow:Onboarding'] }
    const OK = {
      status: 'succeeded' as const,
      changedCount: 2,
      deletedCount: 1,
      unmappedSections: ['Mystery Section'],
      commitSha: 'abc123',
      errorMessage: null,
    }

    async function env(label = 'Dev') {
      return storage.environments.create(envInput(label, `${label.toLowerCase()}@example.com`))
    }

    function component(envId: string, name: string, extra: Partial<TrackedComponent> = {}): TrackedComponent {
      return {
        envId,
        changeId: `ApexClass:${name}`,
        lastModified: 'L1',
        paths: [`classes/${name}.cls`, `classes/${name}.cls-meta.xml`],
        lastCommit: 'c1',
        ...extra,
      }
    }

    it('upserts settings, keeps lastCheckAt, and lists them by env id', async () => {
      const dev = await env()
      expect(await storage.trackingSettings.get(dev.id)).toBeNull()
      const saved = await storage.trackingSettings.save({
        envId: dev.id,
        enabled: true,
        intervalMinutes: 15,
        selection: SELECTION,
      })
      expect(saved).toMatchObject({ envId: dev.id, enabled: true, intervalMinutes: 15, lastCheckAt: null })
      expect(saved.selection).toEqual(SELECTION)

      await storage.trackingSettings.setLastCheck(dev.id, '2025-02-01T00:00:00.000Z')
      const updated = await storage.trackingSettings.save({
        envId: dev.id,
        enabled: false,
        intervalMinutes: 1440,
        selection: { all: true, types: [], components: [] },
      })
      expect(updated).toMatchObject({
        enabled: false,
        intervalMinutes: 1440,
        lastCheckAt: '2025-02-01T00:00:00.000Z',
        selection: { all: true, types: [], components: [] },
      })
      expect(updated.updatedAt > saved.updatedAt).toBe(true)
      expect(await storage.trackingSettings.list()).toEqual([updated])
    })

    it('refuses an interval outside 5 to 1440 minutes and an unknown environment', async () => {
      const dev = await env()
      for (const intervalMinutes of [4, 1441, 7.5]) {
        await expect(
          storage.trackingSettings.save({ envId: dev.id, enabled: true, intervalMinutes, selection: SELECTION }),
        ).rejects.toMatchObject({ constraint: 'tracking_interval_range' })
      }
      await expect(
        storage.trackingSettings.save({ envId: 'nope', enabled: true, intervalMinutes: 5, selection: SELECTION }),
      ).rejects.toMatchObject({ constraint: 'environment_unknown' })
      await expect(
        storage.orgSyncs.start({ envId: 'nope', kind: 'manual', ownerId: null }),
      ).rejects.toMatchObject({ constraint: 'environment_unknown' })
      await expect(
        storage.trackedComponents.upsert(component('nope', 'A')),
      ).rejects.toMatchObject({ constraint: 'environment_unknown' })
      expect(await storage.trackingSettings.list()).toEqual([])
    })

    it('stores the Sync_Point and tracked components per environment', async () => {
      const dev = await env()
      const qa = await env('Qa')
      const point = { envId: dev.id, auditAt: '2025-01-05T00:00:00.000Z', auditId: '0Ym1', syncedAt: 'S1' }
      await storage.trackingSyncPoints.save(point)
      expect(await storage.trackingSyncPoints.get(dev.id)).toEqual(point)
      expect(await storage.trackingSyncPoints.get(qa.id)).toBeNull()

      const a = component(dev.id, 'A')
      const b = component(dev.id, 'B')
      await storage.trackedComponents.upsert(b)
      await storage.trackedComponents.upsert(a)
      await storage.trackedComponents.upsert(component(qa.id, 'A'))
      const b2 = component(dev.id, 'B', { lastModified: 'L2', lastCommit: 'c2', paths: ['classes/B.cls'] })
      await storage.trackedComponents.upsert(b2)
      expect(await storage.trackedComponents.list(dev.id)).toEqual([a, b2])
      expect(await storage.trackedComponents.get(qa.id, 'ApexClass:A')).toEqual(component(qa.id, 'A'))

      await storage.trackedComponents.remove(dev.id, 'ApexClass:A')
      expect((await storage.trackedComponents.list(dev.id)).map((c) => c.changeId)).toEqual(['ApexClass:B'])
      expect(await storage.trackedComponents.list(qa.id)).toHaveLength(1)
    })

    it('allows one running Sync per environment (R9.7)', async () => {
      const dev = await env()
      const qa = await env('Qa')
      const first = await storage.orgSyncs.start({ envId: dev.id, kind: 'initial', ownerId: 'owner-1' })
      expect(first).toMatchObject({
        envId: dev.id,
        kind: 'initial',
        status: 'running',
        changedCount: 0,
        deletedCount: 0,
        unmappedSections: [],
        commitSha: null,
        errorMessage: null,
        ownerId: 'owner-1',
        finishedAt: null,
      })
      const error = await storage.orgSyncs
        .start({ envId: dev.id, kind: 'manual', ownerId: 'owner-2' })
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(StorageConstraintError)
      expect(error).toMatchObject({ constraint: 'sync_running' })
      expect(await storage.orgSyncs.running(dev.id)).toEqual(first)

      // Another environment can sync in parallel.
      const other = await storage.orgSyncs.start({ envId: qa.id, kind: 'scheduled', ownerId: 'owner-2' })
      expect((await storage.orgSyncs.listRunning()).map((s) => s.id)).toEqual([first.id, other.id])

      // Once finished, a new Sync may start.
      await storage.orgSyncs.finish(first.id, OK)
      expect(await storage.orgSyncs.running(dev.id)).toBeNull()
      const next = await storage.orgSyncs.start({ envId: dev.id, kind: 'full', ownerId: null })
      expect(next.status).toBe('running')
    })

    it('finishes a running Sync once, applying its commit in the same write', async () => {
      const dev = await env()
      await storage.trackedComponents.upsert(component(dev.id, 'Old'))
      const sync = await storage.orgSyncs.start({ envId: dev.id, kind: 'manual', ownerId: 'o' })
      const { envId: _envId, ...fresh } = component(dev.id, 'New', { lastCommit: 'abc123' })
      const finished = await storage.orgSyncs.finish(sync.id, OK, {
        upsert: [fresh],
        remove: ['ApexClass:Old'],
        syncPoint: { auditAt: 'A1', auditId: 'id1', syncedAt: 'S1' },
      })
      expect(finished).toMatchObject({ ...OK, id: sync.id, kind: 'manual', ownerId: 'o' })
      expect(finished!.finishedAt).not.toBeNull()
      expect(await storage.orgSyncs.get(sync.id)).toEqual(finished)
      expect(await storage.trackedComponents.list(dev.id)).toEqual([
        component(dev.id, 'New', { lastCommit: 'abc123' }),
      ])
      expect(await storage.trackingSyncPoints.get(dev.id)).toEqual({
        envId: dev.id,
        auditAt: 'A1',
        auditId: 'id1',
        syncedAt: 'S1',
      })

      // A second finish (for example after the startup sweep) writes nothing.
      expect(
        await storage.orgSyncs.finish(
          sync.id,
          { ...OK, status: 'failed', errorMessage: 'late' },
          { upsert: [], remove: ['ApexClass:New'], syncPoint: { auditAt: 'A2', auditId: 'id2', syncedAt: 'S2' } },
        ),
      ).toBeNull()
      expect(await storage.orgSyncs.get(sync.id)).toEqual(finished)
      expect(await storage.trackedComponents.list(dev.id)).toHaveLength(1)
      expect((await storage.trackingSyncPoints.get(dev.id))?.auditAt).toBe('A1')
      expect(await storage.orgSyncs.finish('missing', OK)).toBeNull()
    })

    it('records a failed Sync with its error and lists recent Syncs newest first', async () => {
      const dev = await env()
      const ids: string[] = []
      for (let i = 0; i < 3; i++) {
        const sync = await storage.orgSyncs.start({ envId: dev.id, kind: 'scheduled', ownerId: null })
        ids.push(sync.id)
        await storage.orgSyncs.finish(sync.id, {
          status: 'failed',
          changedCount: 0,
          deletedCount: 0,
          unmappedSections: [],
          commitSha: null,
          errorMessage: `boom ${i}`,
        })
      }
      const recent = await storage.orgSyncs.listRecent(dev.id)
      expect(recent.map((s) => s.id)).toEqual([...ids].reverse())
      expect(recent[0]).toMatchObject({ status: 'failed', errorMessage: 'boom 2', commitSha: null })
      expect((await storage.orgSyncs.listRecent(dev.id, 2)).map((s) => s.id)).toEqual([ids[2], ids[1]])
      expect(await storage.orgSyncs.listRecent(dev.id, 0)).toHaveLength(1)
      expect(await storage.orgSyncs.listRunning()).toEqual([])
    })

    it('deletes an environment history but keeps its settings, refusing while a Sync runs', async () => {
      const dev = await env()
      const qa = await env('Qa')
      await storage.trackingSettings.save({ envId: dev.id, enabled: true, intervalMinutes: 15, selection: SELECTION })
      await storage.trackingSyncPoints.save({ envId: dev.id, auditAt: 'A', auditId: 'i', syncedAt: 'S' })
      await storage.trackedComponents.upsert(component(dev.id, 'A'))
      await storage.trackedComponents.upsert(component(qa.id, 'A'))
      const running = await storage.orgSyncs.start({ envId: dev.id, kind: 'manual', ownerId: null })

      await expect(storage.trackingHistory.deleteAllForEnv(dev.id)).rejects.toMatchObject({
        constraint: 'sync_running',
      })
      expect(await storage.trackedComponents.list(dev.id)).toHaveLength(1)

      await storage.orgSyncs.finish(running.id, OK)
      await storage.trackingHistory.deleteAllForEnv(dev.id)
      expect(await storage.trackingSyncPoints.get(dev.id)).toBeNull()
      expect(await storage.trackedComponents.list(dev.id)).toEqual([])
      expect(await storage.orgSyncs.listRecent(dev.id)).toEqual([])
      expect(await storage.trackingSettings.get(dev.id)).not.toBeNull()
      expect(await storage.trackedComponents.list(qa.id)).toHaveLength(1)
    })

    it('returns tracking copies that callers cannot use to change stored state', async () => {
      const dev = await env()
      const saved = await storage.trackingSettings.save({
        envId: dev.id,
        enabled: true,
        intervalMinutes: 15,
        selection: SELECTION,
      })
      saved.selection.types.push('Flow')
      const stored = component(dev.id, 'A')
      await storage.trackedComponents.upsert(stored)
      stored.paths.push('extra')
      ;(await storage.trackedComponents.list(dev.id))[0].paths.push('more')
      expect((await storage.trackingSettings.get(dev.id))?.selection).toEqual(SELECTION)
      expect(await storage.trackedComponents.get(dev.id, 'ApexClass:A')).toEqual(component(dev.id, 'A'))
    })
  })

  // --- Org lifecycle (migration 6, R3.3, R3.6, R12.1, R12.2, R12.4, R12.7) ---

  describe('org lifecycle', () => {
    function op(targetKey: string, extra: Partial<NewOrgOperation> = {}): NewOrgOperation {
      return {
        mode: 'cli',
        kind: 'scratch_create',
        targetKey,
        targetLabel: targetKey,
        params: { durationDays: 7, edition: 'developer' },
        actor: 'user',
        ...extra,
      }
    }

    function scratch(username: string, extra: Partial<NewManagedScratchOrg> = {}): NewManagedScratchOrg {
      return {
        mode: 'cli',
        username,
        orgId: '00D000000000001AAA',
        alias: 'feat',
        devHubUsername: 'hub@example.com',
        expirationDate: '2025-01-08',
        operationId: null,
        ...extra,
      }
    }

    async function constraintOf(promise: Promise<unknown>): Promise<StorageConstraintError> {
      const error = await promise.then(
        () => null,
        (e: unknown) => e,
      )
      expect(error).toBeInstanceOf(StorageConstraintError)
      return error as StorageConstraintError
    }

    describe('devHubs', () => {
      it('stores one designation per mode, replaces it, and clears it (R3.3)', async () => {
        expect(await storage.devHubs.get('cli')).toBeNull()
        await storage.devHubs.set('cli', 'hub-a@example.com')
        const first = await storage.devHubs.get('cli')
        expect(first?.username).toBe('hub-a@example.com')
        expect(typeof first?.designatedAt).toBe('string')

        await storage.devHubs.set('cli', 'hub-b@example.com')
        const replaced = await storage.devHubs.get('cli')
        expect(replaced?.username).toBe('hub-b@example.com')
        expect(replaced!.designatedAt > first!.designatedAt).toBe(true)
        expect(await storage.devHubs.get('sample')).toBeNull()

        await storage.devHubs.set('sample', 'hub@sample.example')
        await storage.devHubs.clear('cli')
        expect(await storage.devHubs.get('cli')).toBeNull()
        expect((await storage.devHubs.get('sample'))?.username).toBe('hub@sample.example')

        // Clearing an empty designation is a no-op.
        await storage.devHubs.clear('cli')
        expect(await storage.devHubs.get('cli')).toBeNull()
      })

      it('keeps the Managed_Scratch_Orgs when the designation is replaced or cleared (R3.6)', async () => {
        await storage.devHubs.set('cli', 'hub@example.com')
        const created = await storage.managedScratchOrgs.create(scratch('s1@example.com'))
        await storage.devHubs.set('cli', 'other-hub@example.com')
        expect(await storage.managedScratchOrgs.list('cli')).toEqual([created])
        await storage.devHubs.clear('cli')
        expect(await storage.managedScratchOrgs.list('cli')).toEqual([created])
      })
    })

    describe('managedScratchOrgs', () => {
      it('creates, lists newest first per mode, and marks a row deleted once', async () => {
        const a = await storage.managedScratchOrgs.create(scratch('a@example.com'))
        expect(a).toMatchObject({ ...scratch('a@example.com'), deletedAt: null })
        expect(typeof a.id).toBe('string')
        expect(typeof a.createdAt).toBe('string')
        const b = await storage.managedScratchOrgs.create(scratch('b@example.com', { alias: null }))
        const s = await storage.managedScratchOrgs.create(scratch('a@example.com', { mode: 'sample' }))

        expect(await storage.managedScratchOrgs.list('cli')).toEqual([b, a])
        expect(await storage.managedScratchOrgs.list('sample')).toEqual([s])

        await storage.managedScratchOrgs.markDeleted('cli', 'a@example.com', '2025-02-01T00:00:00.000Z')
        await storage.managedScratchOrgs.markDeleted('cli', 'a@example.com', '2025-03-01T00:00:00.000Z')
        await storage.managedScratchOrgs.markDeleted('cli', 'missing@example.com', '2025-03-01T00:00:00.000Z')
        expect(await storage.managedScratchOrgs.list('cli')).toEqual([
          b,
          { ...a, deletedAt: '2025-02-01T00:00:00.000Z' },
        ])
        expect((await storage.managedScratchOrgs.list('sample'))[0].deletedAt).toBeNull()
      })

      it('refuses a duplicate username in a mode, missing fields, and an unknown operation', async () => {
        const operation = await storage.orgOperations.create(op('alias:feat'))
        await storage.managedScratchOrgs.create(scratch('a@example.com', { operationId: operation.id }))

        const duplicate = await constraintOf(storage.managedScratchOrgs.create(scratch('a@example.com')))
        expect(duplicate.constraint).toBe('managed_scratch_org_exists')
        // A deleted record still holds its username.
        await storage.managedScratchOrgs.markDeleted('cli', 'a@example.com', '2025-02-01T00:00:00.000Z')
        expect(
          (await constraintOf(storage.managedScratchOrgs.create(scratch('a@example.com')))).constraint,
        ).toBe('managed_scratch_org_exists')

        for (const field of ['username', 'orgId', 'devHubUsername', 'expirationDate'] as const) {
          const invalid = await constraintOf(storage.managedScratchOrgs.create(scratch('c@example.com', { [field]: '' })))
          expect(invalid.constraint).toBe('org_operation_value_invalid')
        }
        await expect(
          storage.managedScratchOrgs.create(scratch('d@example.com', { operationId: 'missing' })),
        ).rejects.toBeInstanceOf(StorageNotFoundError)
        expect((await storage.managedScratchOrgs.list('cli')).map((r) => r.username)).toEqual(['a@example.com'])
      })
    })

    describe('orgOperations', () => {
      it('creates with defaults, reads back, and updates the patched fields (R12.1)', async () => {
        const created = await storage.orgOperations.create(
          op('alias:feat', { relatedKeys: ['org:hub@example.com'], parentOrg: 'hub@example.com', projectId: 'p1' }),
        )
        expect(created).toEqual({
          id: created.id,
          mode: 'cli',
          kind: 'scratch_create',
          status: 'pending',
          targetKey: 'alias:feat',
          relatedKeys: ['org:hub@example.com'],
          targetLabel: 'alias:feat',
          parentOrg: 'hub@example.com',
          projectId: 'p1',
          params: { durationDays: 7, edition: 'developer' },
          jobRef: null,
          progress: null,
          result: null,
          errorMessage: null,
          actor: 'user',
          ownerId: null,
          lastPolledAt: null,
          nextAttemptAt: null,
          pollFailures: 0,
          startedAt: created.startedAt,
          finishedAt: null,
        })
        expect(await storage.orgOperations.get(created.id)).toEqual(created)
        expect(await storage.orgOperations.get('missing')).toBeNull()

        const updated = await storage.orgOperations.update(created.id, {
          status: 'running',
          jobRef: '2SR000000000001',
          progress: { step: 'Creating', percent: 40 },
          ownerId: 'owner-1',
          lastPolledAt: START + 5000,
          nextAttemptAt: START + 10000,
          pollFailures: 2,
          params: { durationDays: 3 },
        })
        expect(updated).toEqual({
          ...created,
          status: 'running',
          jobRef: '2SR000000000001',
          progress: { step: 'Creating', percent: 40 },
          ownerId: 'owner-1',
          lastPolledAt: START + 5000,
          nextAttemptAt: START + 10000,
          pollFailures: 2,
          params: { durationDays: 3 },
        })
        expect(await storage.orgOperations.get(created.id)).toEqual(updated)

        // An empty patch changes nothing; null clears a nullable field.
        expect(await storage.orgOperations.update(created.id, {})).toEqual(updated)
        const cleared = await storage.orgOperations.update(created.id, { progress: null, nextAttemptAt: null })
        expect(cleared).toEqual({ ...updated, progress: null, nextAttemptAt: null })

        await expect(storage.orgOperations.update('missing', { status: 'failed' })).rejects.toBeInstanceOf(
          StorageNotFoundError,
        )
      })

      it('supports every status and refuses unknown values (R12.2)', async () => {
        const statuses = ['pending', 'running', 'succeeded', 'failed', 'canceled'] as const
        for (const [i, status] of statuses.entries()) {
          const created = await storage.orgOperations.create(op(`alias:s${i}`, { status }))
          expect(created.status).toBe(status)
          expect((await storage.orgOperations.get(created.id))?.status).toBe(status)
        }
        const target = await storage.orgOperations.create(op('alias:t'))
        for (const status of statuses) {
          expect((await storage.orgOperations.update(target.id, { status })).status).toBe(status)
        }

        const bad: Array<Promise<unknown>> = [
          storage.orgOperations.create(op('alias:x', { status: 'done' as never })),
          storage.orgOperations.create(op('alias:x', { kind: 'nope' as never })),
          storage.orgOperations.create(op('alias:x', { mode: 'other' as never })),
          storage.orgOperations.create(op('alias:x', { actor: 'robot' as never })),
          storage.orgOperations.create(op('')),
          storage.orgOperations.create(op('alias:x', { params: [] as never })),
          storage.orgOperations.update(target.id, { status: 'done' as never }),
          storage.orgOperations.update(target.id, { pollFailures: -1 }),
          storage.orgOperations.update(target.id, { lastPolledAt: 1.5 }),
        ]
        for (const promise of bad) {
          expect((await constraintOf(promise)).constraint).toBe('org_operation_value_invalid')
        }
        expect((await storage.orgOperations.get(target.id))?.status).toBe('canceled')
        expect(await storage.orgOperations.list('cli')).toHaveLength(statuses.length + 1)
      })

      it('lists most recently started first, with a limit, and lists active operations', async () => {
        const a = await storage.orgOperations.create(op('alias:a'))
        const b = await storage.orgOperations.create(op('alias:b', { kind: 'push' }))
        const c = await storage.orgOperations.create(op('alias:c', { mode: 'sample' }))
        const d = await storage.orgOperations.create(op('alias:d', { kind: 'test_run' }))
        await storage.orgOperations.update(b.id, { status: 'failed', errorMessage: 'boom' })

        expect((await storage.orgOperations.list('cli')).map((o) => o.id)).toEqual([d.id, b.id, a.id])
        expect((await storage.orgOperations.list('cli', 2)).map((o) => o.id)).toEqual([d.id, b.id])
        expect(await storage.orgOperations.list('cli', 0)).toEqual([])
        expect((await storage.orgOperations.list('sample')).map((o) => o.id)).toEqual([c.id])
        expect((await storage.orgOperations.listActive('cli')).map((o) => o.id)).toEqual([d.id, a.id])
        expect((await storage.orgOperations.listActive()).map((o) => o.id)).toEqual([d.id, c.id, a.id])
      })

      it('allows one active operation per target and mode, naming the active one (R12.4)', async () => {
        const first = await storage.orgOperations.create(op('sandbox:UAT', { kind: 'sandbox_create' }))

        for (const status of ['pending', 'running'] as const) {
          const busy = await constraintOf(
            storage.orgOperations.create(op('sandbox:UAT', { kind: 'sandbox_refresh', status })),
          )
          expect(busy.constraint).toBe('org_operation_target_busy')
          expect(busy.message).toContain(first.id)
        }
        await storage.orgOperations.update(first.id, { status: 'running' })
        expect(
          (await constraintOf(storage.orgOperations.create(op('sandbox:UAT', { kind: 'sandbox_delete' })))).constraint,
        ).toBe('org_operation_target_busy')

        // Another target, another mode, or a final status does not conflict.
        await storage.orgOperations.create(op('sandbox:QA', { kind: 'sandbox_create' }))
        await storage.orgOperations.create(op('sandbox:UAT', { kind: 'sandbox_create', mode: 'sample' }))
        const record = await storage.orgOperations.create(op('sandbox:UAT', { status: 'failed' }))

        // A final operation cannot become active again while another one is.
        const reopen = await constraintOf(storage.orgOperations.update(record.id, { status: 'pending' }))
        expect(reopen.constraint).toBe('org_operation_target_busy')
        expect(reopen.message).toContain(first.id)
        expect((await storage.orgOperations.get(record.id))?.status).toBe('failed')

        // The active operation itself may move between active statuses.
        expect((await storage.orgOperations.update(first.id, { status: 'pending' })).status).toBe('pending')

        // Once it is final, the target is free again.
        await storage.orgOperations.update(first.id, { status: 'succeeded' })
        const next = await storage.orgOperations.create(op('sandbox:UAT', { kind: 'sandbox_refresh' }))
        expect(next.status).toBe('pending')
        expect(
          (await storage.orgOperations.listActive('cli')).filter((o) => o.targetKey === 'sandbox:UAT').map((o) => o.id),
        ).toEqual([next.id])
      })

      it('stores the finish time when the status becomes final (R12.7)', async () => {
        const created = await storage.orgOperations.create(op('alias:feat'))
        const running = await storage.orgOperations.update(created.id, { status: 'running' })
        expect(running.finishedAt).toBeNull()

        const failed = await storage.orgOperations.update(created.id, { status: 'failed', errorMessage: 'boom' })
        expect(failed.finishedAt).not.toBeNull()
        expect(failed.finishedAt! >= failed.startedAt).toBe(true)
        expect(failed.errorMessage).toBe('boom')

        // A later patch or another final status keeps the first finish time.
        const polled = await storage.orgOperations.update(created.id, { result: { ok: false } })
        expect(polled.finishedAt).toBe(failed.finishedAt)
        const canceled = await storage.orgOperations.update(created.id, { status: 'canceled' })
        expect(canceled.finishedAt).toBe(failed.finishedAt)

        // Back to active clears it; final again sets a new one.
        expect((await storage.orgOperations.update(created.id, { status: 'running' })).finishedAt).toBeNull()
        const done = await storage.orgOperations.update(created.id, { status: 'succeeded' })
        expect(done.finishedAt! > failed.finishedAt!).toBe(true)

        // Created in a final status, it finishes when it starts.
        const recorded = await storage.orgOperations.create(op('alias:other', { status: 'canceled' }))
        expect(recorded.finishedAt).toBe(recorded.startedAt)
      })

      it('returns copies that callers cannot use to change stored operations', async () => {
        const params = { durationDays: 7, nested: { features: ['A'] } }
        const created = await storage.orgOperations.create(op('alias:feat', { params, relatedKeys: ['k1'] }))
        params.nested.features.push('B')
        created.relatedKeys.push('k2')
        ;(created.params.nested as { features: string[] }).features.push('C')
        const read = await storage.orgOperations.get(created.id)
        expect(read?.params).toEqual({ durationDays: 7, nested: { features: ['A'] } })
        expect(read?.relatedKeys).toEqual(['k1'])
      })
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

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StorageConstraintError, StorageNotFoundError } from '../errors'
import type { NewDeploymentRecord, NewEnvironment, SelectedChange } from '../types'
import { SqliteStorage } from './index'
import { openDatabase } from './migrate'

let dir: string
let dbPath: string
const opened: SqliteStorage[] = []

function makeStorage(): SqliteStorage {
  let tick = 0
  let id = 0
  const storage = new SqliteStorage({
    path: dbPath,
    // Every timestamp is distinct and ascending; ids are predictable.
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    newId: () => `id-${++id}`,
  })
  opened.push(storage)
  return storage
}

const devEnv: NewEnvironment = {
  username: 'dev@example.com',
  alias: 'dev',
  label: 'Dev',
  orgType: 'sandbox',
  instanceUrl: 'https://dev.example.com',
  mode: 'cli',
}
const prodEnv: NewEnvironment = {
  username: 'prod@example.com',
  alias: null,
  label: 'Prod',
  orgType: 'production',
  instanceUrl: null,
  mode: 'cli',
}

async function setup(storage: SqliteStorage) {
  const source = await storage.environments.create(devEnv)
  const target = await storage.environments.create(prodEnv)
  const record = (name = 'Release'): NewDeploymentRecord => ({
    mode: 'cli',
    name,
    sourceEnvId: source.id,
    targetEnvId: target.id,
    sourceUsername: source.username,
    targetUsername: target.username,
    sourceLabel: source.label,
    targetLabel: target.label,
    targetOrgType: target.orgType,
    selectionHash: 'h0',
  })
  return { source, target, record }
}

const changes: SelectedChange[] = [
  {
    id: 'ApexClass:Foo',
    type: 'ApexClass',
    name: 'Foo',
    modifiedBy: 'Ada',
    lastModified: '2026-01-01T00:00:00.000Z',
    kind: 'changed',
  },
]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'opendeploy-sqlite-'))
  dbPath = join(dir, 'opendeploy.db')
})

afterEach(() => {
  for (const storage of opened.splice(0)) storage.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('SqliteStorage environments', () => {
  it('assigns positions per mode and enforces active label and username uniqueness', async () => {
    const storage = makeStorage()
    const dev = await storage.environments.create(devEnv)
    const prod = await storage.environments.create(prodEnv)
    const sample = await storage.environments.create({ ...devEnv, mode: 'sample' })
    expect([dev.position, prod.position, sample.position]).toEqual([0, 1, 0])

    await expect(
      storage.environments.create({ ...devEnv, username: 'other@example.com', label: 'dev' }),
    ).rejects.toMatchObject({ constraint: 'environment_label_taken' })
    await expect(
      storage.environments.create({ ...devEnv, label: 'Other' }),
    ).rejects.toMatchObject({ constraint: 'environment_username_taken' })

    await storage.environments.remove(dev.id)
    const again = await storage.environments.create(devEnv)
    expect(again.position).toBe(2)
    expect((await storage.environments.get(dev.id))?.removedAt).not.toBeNull()

    await storage.environments.reorder([prod.id, again.id])
    // Positions: dev 0, prod 0, sample 0, again 1. Ties keep insertion order.
    expect((await storage.environments.list()).map((e) => e.id)).toEqual([
      dev.id,
      prod.id,
      sample.id,
      again.id,
    ])

    await expect(storage.environments.reorder([prod.id, prod.id])).rejects.toBeInstanceOf(
      StorageConstraintError,
    )
    await expect(storage.environments.update('missing', { label: 'x' })).rejects.toBeInstanceOf(
      StorageNotFoundError,
    )
  })
})

describe('SqliteStorage deployments', () => {
  it('round-trips a deployment and its JSON columns', async () => {
    const storage = makeStorage()
    const { record } = await setup(storage)
    const created = await storage.deployments.create(record('Release'))
    expect(created).toMatchObject({
      status: 'draft',
      changes: [],
      progress: null,
      validation: { status: 'none', quickDeployEligible: false, errors: [], testFailures: [] },
    })

    const saved = await storage.deployments.saveSelection(created.id, changes, 'h1')
    expect(saved).toMatchObject({ ok: true, deployment: { changes, selectionHash: 'h1' } })
    expect((await storage.deployments.get(created.id))?.changes).toEqual(changes)
  })

  it('rejects invalid deployments with the shared constraint codes', async () => {
    const storage = makeStorage()
    const { record, source } = await setup(storage)
    await expect(storage.deployments.create(record(''))).rejects.toMatchObject({
      constraint: 'deployment_name_length',
    })
    await expect(
      storage.deployments.create({ ...record(), targetEnvId: source.id }),
    ).rejects.toMatchObject({ constraint: 'deployment_same_environment' })
    await expect(
      storage.deployments.create({ ...record(), targetEnvId: 'missing' }),
    ).rejects.toMatchObject({ constraint: 'environment_unknown' })
  })

  it('applies compare-and-set status changes and reports not_found and wrong_status', async () => {
    const storage = makeStorage()
    const { record } = await setup(storage)
    const d = await storage.deployments.create(record())

    expect(await storage.deployments.queue('missing')).toEqual({ ok: false, reason: 'not_found' })
    expect(await storage.deployments.markRunning(d.id, 't')).toEqual({
      ok: false,
      reason: 'wrong_status',
    })
    expect((await storage.deployments.queue(d.id)).ok).toBe(true)
    expect(await storage.deployments.queue(d.id)).toEqual({ ok: false, reason: 'wrong_status' })
    expect(await storage.deployments.saveSelection(d.id, changes, 'h1')).toEqual({
      ok: false,
      reason: 'wrong_status',
    })

    const running = await storage.deployments.markRunning(d.id, '2026-02-01T00:00:00.000Z')
    expect(running).toMatchObject({ ok: true, deployment: { status: 'running' } })
    await storage.deployments.recordJob(d.id, 'deploy', '0Af1')
    await storage.deployments.recordProgress(d.id, {
      steps: [{ label: 'Deploy', state: 'active' }] as never,
      polledAt: '2026-02-01T00:00:05.000Z',
    })
    expect(await storage.deployments.listRunning()).toHaveLength(1)

    await storage.deployments.finish(d.id, {
      status: 'failed',
      finishedAt: '2026-02-01T00:01:00.000Z',
      steps: [],
      errors: [
        { component: 'Foo', type: 'ApexClass', fileName: 'Foo.cls', line: 3, column: null, problem: 'x' },
      ],
      testFailures: [{ className: 'FooTest', methodName: 't', message: 'm', stackTrace: null }],
      failureMessage: 'boom',
    })
    const done = await storage.deployments.get(d.id)
    expect(done).toMatchObject({
      status: 'failed',
      deployJobId: '0Af1',
      progress: [],
      lastPolledAt: '2026-02-01T00:00:05.000Z',
      failureMessage: 'boom',
    })
    expect(done?.errors[0].line).toBe(3)
    expect(done?.testFailures[0].className).toBe('FooTest')
    expect(await storage.deployments.listRunning()).toEqual([])
  })

  it('maps the one-running-per-target index to target_busy with the running id', async () => {
    const storage = makeStorage()
    const { record } = await setup(storage)
    const first = await storage.deployments.create(record('First'))
    const second = await storage.deployments.create(record('Second'))
    await storage.deployments.queue(first.id)
    await storage.deployments.queue(second.id)
    expect((await storage.deployments.markRunning(first.id, 't1')).ok).toBe(true)

    expect(await storage.deployments.markRunning(second.id, 't2')).toEqual({
      ok: false,
      reason: 'target_busy',
      runningId: first.id,
    })
    expect((await storage.deployments.get(second.id))?.status).toBe('queued')

    await storage.deployments.finish(first.id, {
      status: 'succeeded',
      finishedAt: 't3',
      steps: [],
      errors: [],
      testFailures: [],
      failureMessage: null,
    })
    expect((await storage.deployments.markRunning(second.id, 't4')).ok).toBe(true)
  })

  it('runs a validation and clears it when the selection is saved again', async () => {
    const storage = makeStorage()
    const { record } = await setup(storage)
    const d = await storage.deployments.create(record())

    const started = await storage.deployments.startValidation(d.id, {
      testLevel: 'RunLocalTests',
      selectionHash: 'h0',
    })
    expect(started).toMatchObject({ ok: true, deployment: { validation: { status: 'running' } } })
    expect(
      await storage.deployments.startValidation(d.id, { testLevel: 'NoTestRun', selectionHash: 'h0' }),
    ).toEqual({ ok: false, reason: 'wrong_status' })

    await storage.deployments.recordJob(d.id, 'validation', '0Af9')
    await storage.deployments.finishValidation(d.id, {
      status: 'succeeded',
      finishedAt: '2026-02-01T00:00:00.000Z',
      quickDeployEligible: true,
      errors: [],
      testFailures: [],
    })
    expect((await storage.deployments.get(d.id))?.validation).toEqual({
      status: 'succeeded',
      jobId: '0Af9',
      testLevel: 'RunLocalTests',
      selectionHash: 'h0',
      quickDeployEligible: true,
      errors: [],
      testFailures: [],
      finishedAt: '2026-02-01T00:00:00.000Z',
    })

    await storage.deployments.saveSelection(d.id, changes, 'h1')
    expect((await storage.deployments.get(d.id))?.validation).toEqual({
      status: 'none',
      jobId: null,
      testLevel: null,
      selectionHash: null,
      quickDeployEligible: false,
      errors: [],
      testFailures: [],
      finishedAt: null,
    })
  })
})

describe('SqliteStorage conversations, messages, and settings', () => {
  it('stores messages once, lists the latest oldest-first, and cascades removal', async () => {
    const storage = makeStorage()
    const conversation = await storage.conversations.create()
    expect(conversation.title).toBe('New conversation')

    for (const n of [1, 2, 3]) {
      expect(
        await storage.messages.insert({
          conversationId: conversation.id,
          clientMessageId: `m${n}`,
          role: 'user',
          content: `hello ${n}`,
          parts: [{ type: 'text', text: `hello ${n}` }],
        }),
      ).toBe('inserted')
    }
    expect(
      await storage.messages.insert({
        conversationId: conversation.id,
        clientMessageId: 'm1',
        role: 'user',
        content: 'again',
        parts: [],
      }),
    ).toBe('duplicate')
    await expect(
      storage.messages.insert({
        conversationId: 'missing',
        clientMessageId: 'm1',
        role: 'user',
        content: '',
        parts: [],
      }),
    ).rejects.toMatchObject({ constraint: 'conversation_unknown' })

    const latest = await storage.messages.list(conversation.id, 2)
    expect(latest.map((m) => m.client_message_id)).toEqual(['m2', 'm3'])
    expect(latest[0].parts).toEqual([{ type: 'text', text: 'hello 2' }])
    expect(await storage.messages.list(conversation.id)).toHaveLength(3)

    await storage.conversations.touch(conversation.id, 'Renamed')
    expect((await storage.conversations.get(conversation.id))?.title).toBe('Renamed')
    expect(await storage.conversations.remove(conversation.id)).toBe(true)
    expect(await storage.conversations.remove(conversation.id)).toBe(false)
    expect(await storage.messages.list(conversation.id)).toEqual([])
  })

  it('returns setting defaults and persists data across reopening the file', async () => {
    const storage = makeStorage()
    expect(await storage.settings.get('recentChangesWindowDays')).toBe(30)
    await storage.settings.set('recentChangesWindowDays', 7)
    const env = await storage.environments.create(devEnv)
    storage.close()

    const reopened = makeStorage()
    expect(await reopened.settings.get('recentChangesWindowDays')).toBe(7)
    expect(await reopened.environments.get(env.id)).toEqual(env)
  })

  it('leaves a caller-supplied connection open and never leaves a transaction open', async () => {
    const db = openDatabase(dbPath)
    try {
      const storage = new SqliteStorage({ db })
      await expect(storage.deployments.create({} as never)).rejects.toThrow()
      expect(db.isTransaction).toBe(false)
      storage.close()
      expect(db.isOpen).toBe(true)
    } finally {
      db.close()
    }
  })
})

describe('SqliteStorage projects and snapshots', () => {
  const projectInput = (label: string, root: string, mode: 'cli' | 'sample' = 'cli') => ({
    mode,
    label,
    root,
    defaultPackageDir: 'force-app',
  })
  const snapshot = (projectId: string, sha256: string) => ({
    projectId,
    sourceEnvId: null,
    sourceLabel: 'Dev',
    componentIds: ['ApexClass:Foo'],
    files: [
      { path: 'force-app/main/default/classes/Foo.cls', sha256 },
      { path: 'force-app/main/default/classes/Foo.cls-meta.xml', sha256: 'meta' },
    ],
    finishedAt: '2026-01-02T00:00:00.000Z',
  })

  it('creates, lists per mode, and survives a reopen', async () => {
    const storage = makeStorage()
    const a = await storage.projects.create(projectInput('Alpha', '/work/alpha'))
    const b = await storage.projects.create(projectInput('Beta', '/work/beta'))
    await storage.projects.create(projectInput('Sample', '/work/sample', 'sample'))
    expect(a).toMatchObject({ label: 'Alpha', versionControl: false, defaultPackageDir: 'force-app' })

    const reopened = makeStorage()
    expect((await reopened.projects.list({ mode: 'cli' })).map((p) => p.id)).toEqual([a.id, b.id])
    expect((await reopened.projects.list({ mode: 'sample' })).map((p) => p.label)).toEqual(['Sample'])
    await expect(reopened.projects.get(b.id)).resolves.toEqual(b)
    await expect(reopened.projects.get('missing')).resolves.toBeNull()
  })

  it('maps duplicate labels (ignoring case) and roots to constraint errors per mode', async () => {
    const storage = makeStorage()
    await storage.projects.create(projectInput('Alpha', '/work/alpha'))
    await expect(storage.projects.create(projectInput('ALPHA', '/work/other'))).rejects.toMatchObject({
      constraint: 'project_label_taken',
    })
    await expect(storage.projects.create(projectInput('Other', '/work/alpha'))).rejects.toBeInstanceOf(
      StorageConstraintError,
    )
    await expect(storage.projects.create(projectInput('Other', '/work/alpha'))).rejects.toMatchObject({
      constraint: 'project_root_taken',
    })
    await expect(
      storage.projects.create(projectInput('Alpha', '/work/alpha', 'sample')),
    ).resolves.toMatchObject({ mode: 'sample' })
    expect(await storage.projects.list({ mode: 'cli' })).toHaveLength(1)
  })

  it('setVersionControl changes only the flag and rejects an unknown id', async () => {
    const storage = makeStorage()
    const project = await storage.projects.create(projectInput('Alpha', '/work/alpha'))
    await storage.projects.setVersionControl(project.id, true)
    await expect(storage.projects.get(project.id)).resolves.toEqual({ ...project, versionControl: true })
    await storage.projects.setVersionControl(project.id, false)
    await expect(storage.projects.get(project.id)).resolves.toEqual(project)
    await expect(storage.projects.setVersionControl('missing', true)).rejects.toBeInstanceOf(
      StorageNotFoundError,
    )
  })

  it('upserts the snapshot and rejects an unknown project', async () => {
    const storage = makeStorage()
    const project = await storage.projects.create(projectInput('Alpha', '/work/alpha'))
    await expect(storage.retrieveSnapshots.get(project.id)).resolves.toBeNull()
    await storage.retrieveSnapshots.save(snapshot(project.id, 'aaa'))
    await storage.retrieveSnapshots.save({ ...snapshot(project.id, 'bbb'), sourceEnvId: 'env-1' })
    await expect(storage.retrieveSnapshots.get(project.id)).resolves.toEqual({
      ...snapshot(project.id, 'bbb'),
      sourceEnvId: 'env-1',
    })
    await expect(storage.retrieveSnapshots.save(snapshot('missing', 'aaa'))).rejects.toMatchObject({
      constraint: 'project_unknown',
    })
  })

  it('round-trips deployment sources and keeps the label after the project is removed', async () => {
    const storage = makeStorage()
    const { record } = await setup(storage)
    const project = await storage.projects.create(projectInput('Alpha', '/work/alpha'))
    await storage.retrieveSnapshots.save(snapshot(project.id, 'aaa'))

    const fromOrg = await storage.deployments.create(record('From org'))
    const fromProject = await storage.deployments.create({
      ...record('From project'),
      source: { kind: 'project', projectId: project.id, projectLabel: 'Alpha' },
    })
    expect(fromOrg.source).toEqual({ kind: 'org' })
    expect(fromProject.source).toEqual({ kind: 'project', projectId: project.id, projectLabel: 'Alpha' })
    await expect(
      storage.deployments.create({
        ...record('Unknown'),
        source: { kind: 'project', projectId: 'missing', projectLabel: 'Gone' },
      }),
    ).rejects.toMatchObject({ constraint: 'project_unknown' })

    await storage.projects.remove(project.id)
    await expect(storage.projects.get(project.id)).resolves.toBeNull()
    await expect(storage.retrieveSnapshots.get(project.id)).resolves.toBeNull()
    const kept = await makeStorage().deployments.get(fromProject.id)
    expect(kept?.source).toEqual({ kind: 'project', projectId: '', projectLabel: 'Alpha' })
    await expect(storage.projects.remove(project.id)).rejects.toBeInstanceOf(StorageNotFoundError)
    // The label and root are free again.
    await expect(storage.projects.create(projectInput('Alpha', '/work/alpha'))).resolves.toMatchObject({
      label: 'Alpha',
    })
  })
})

// DataMigrationService run operations and safety checks (bulk-data-migration task 11.2).
// The service runs against MemoryStorage and SampleDataGateway in sample mode. Runs are
// created by the service and finished by hand in storage, so no executor is involved.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AuthorizedOrg } from '../salesforce/gateway'
import { MemoryStorage } from '../storage/memory'
import { NOTHING_TO_RETRY_MESSAGE, ROLLBACK_EXPIRED_MESSAGE } from './run-stages'
import { SampleDataGateway } from './sample-data-gateway'
import { createDataMigrationService, type DataMigrationService } from './service'
import type { MigrationRun, PlanObject } from './types'
import { migrationWorkspace, RUN_RETENTION_MS, writeWorkspaceFile } from './workspace'

const PROD = 'sample-prod@opendeploy.sample'
const DEV = 'sample-dev@opendeploy.sample'
const PROD_ORG_ID = '00D000000000001AAA'
const DEV_ORG_ID = '00D000000000002AAA'

let storage: MemoryStorage
let service: DataMigrationService
let dataDir: string
let now: number
let orgs: AuthorizedOrg[]
let prodEnvId: string
let devEnvId: string

const authorized = (username: string, orgId: string | null, connectedStatus = 'Connected'): AuthorizedOrg => ({
  username,
  alias: null,
  orgId,
  instanceUrl: null,
  isSandbox: username === DEV,
  isScratch: false,
  connectedStatus,
  isDevHub: false,
  isExpired: false,
  expirationDate: null,
})

const account: PlanObject = {
  object: 'Account',
  fields: ['Name'],
  filter: { condition: null, limit: null },
  operation: { kind: 'insert' },
  lookupRules: {},
  maskingRules: {},
}

beforeEach(async () => {
  storage = new MemoryStorage()
  dataDir = await mkdtemp(path.join(tmpdir(), 'dm-service-runs-'))
  now = Date.now()
  orgs = [authorized(PROD, PROD_ORG_ID), authorized(DEV, DEV_ORG_ID)]
  const sample = new SampleDataGateway()
  service = createDataMigrationService({
    storage: () => storage,
    gateway: async () => sample,
    mode: () => 'sample',
    now: () => now,
    orgs: async () => orgs,
    dataDir: () => dataDir,
  })
  const env = (label: string, username: string, orgType: 'production' | 'sandbox') =>
    storage.environments.create({ label, username, mode: 'sample', alias: null, orgType, instanceUrl: null })
  prodEnvId = (await env('Prod', PROD, 'production')).id
  devEnvId = (await env('Dev', DEV, 'sandbox')).id
})

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

async function plan(name: string, sourceEnvId: string, targetEnvId: string) {
  const saved = await service.savePlan({ name, sourceEnvId, targetEnvId, objects: [account] })
  if (!saved.ok) throw new Error(saved.error.message)
  return saved.value
}

/** Prod to Dev: a sandbox target. */
const toDev = () => plan('To dev', prodEnvId, devEnvId)
/** Dev to Prod: a Production_Environment target. */
const toProd = () => plan('To prod', devEnvId, prodEnvId)

function value<T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

async function finish(run: MigrationRun, status: MigrationRun['status'] = 'partially_succeeded') {
  return storage.migrationRuns.update(run.id, { status })
}

/** Gives a run a load step for Account with an Error_File holding one failed row. */
async function withErrorFile(run: MigrationRun, file = 'errors/1-Account-load.csv', write = true) {
  const [step] = await storage.runSteps.createMany(run.id, [{ seq: 0, object: 'Account', kind: 'load' }])
  if (write) {
    await writeWorkspaceFile(migrationWorkspace(run.id, dataDir), file, 'od:sourceId,od:outcome,od:error,Name\n001A,failed,bad,Acme\n')
  }
  return storage.runSteps.update(step.id, { status: 'succeeded', counts: { processed: 1, failed: 1 }, errorFile: file })
}

describe('startDryRun', () => {
  it('stores a pending dry run with the org ids of both Environments (R6.1, R11.1)', async () => {
    const p = await toDev()
    const run = value(await service.startDryRun(p.id, 'user'))
    expect(run).toMatchObject({
      kind: 'dry_run',
      status: 'pending',
      planId: p.id,
      sourceOrgId: PROD_ORG_ID,
      targetOrgId: DEV_ORG_ID,
      actor: 'user',
    })
    expect(run.planSnapshot.id).toBe(p.id)
  })

  it('lets an agent dry-run a plan with a production target, and is not blocked by a busy target (R6.6, R14.2)', async () => {
    const p = await toProd()
    value(await service.startRun(p.id, { typedLabel: 'Prod' }, 'user'))
    const dry = await service.startDryRun(p.id, 'agent')
    expect(dry).toMatchObject({ ok: true, value: { kind: 'dry_run', actor: 'agent' } })
  })

  it('refuses a plan without objects and an unknown plan', async () => {
    const empty = value(await service.savePlan({ name: 'Empty', sourceEnvId: prodEnvId, targetEnvId: devEnvId }))
    expect(await service.startDryRun(empty.id, 'user')).toMatchObject({ ok: false, error: { code: 'invalid_plan' } })
    expect(await service.startDryRun('missing', 'user')).toMatchObject({ ok: false, error: { code: 'not_found' } })
  })
})

describe('environment availability (R13.1)', () => {
  it('refuses a start when an org is not authorized, not connected, or has no org id', async () => {
    const p = await toDev()
    orgs = [authorized(PROD, PROD_ORG_ID)]
    const missing = await service.startRun(p.id, {}, 'user')
    expect(missing).toMatchObject({ ok: false, error: { code: 'environment_unavailable', rule: 'target' } })
    expect(!missing.ok && missing.error.message).toContain('sf org login web')

    orgs = [authorized(PROD, PROD_ORG_ID, 'RefreshTokenAuthError'), authorized(DEV, DEV_ORG_ID)]
    expect(await service.startDryRun(p.id, 'user')).toMatchObject({ ok: false, error: { code: 'environment_unavailable', rule: 'source' } })

    orgs = [authorized(PROD, PROD_ORG_ID), authorized(DEV, null)]
    expect(await service.startDryRun(p.id, 'user')).toMatchObject({ ok: false, error: { code: 'environment_unavailable' } })
    expect(await storage.migrationRuns.listActive('sample')).toEqual([])
  })

  it('refuses a start when an Environment was removed', async () => {
    const p = await toDev()
    await storage.environments.remove(devEnvId)
    expect(await service.startRun(p.id, {}, 'user')).toMatchObject({ ok: false, error: { code: 'environment_unavailable' } })
  })
})

describe('startRun safety checks', () => {
  it('starts a run on a sandbox target without a typed label', async () => {
    const p = await toDev()
    const run = value(await service.startRun(p.id, {}, 'agent'))
    expect(run).toMatchObject({ kind: 'run', status: 'pending', actor: 'agent', targetEnvId: devEnvId })
  })

  it('needs the exact production label from a user (R13.2, R13.3)', async () => {
    const p = await toProd()
    for (const typedLabel of [undefined, '', 'prod', ' Prod', 'Prod ']) {
      const result = await service.startRun(p.id, { typedLabel }, 'user')
      expect(result).toMatchObject({ ok: false, error: { code: 'confirmation_mismatch' } })
    }
    expect(await storage.migrationRuns.listActive('sample')).toEqual([])
    expect(await service.startRun(p.id, { typedLabel: 'Prod' }, 'user')).toMatchObject({ ok: true, value: { kind: 'run' } })
  })

  it('refuses an agent run on a production target even with the label (R14.4)', async () => {
    const p = await toProd()
    const result = await service.startRun(p.id, { typedLabel: 'Prod' }, 'agent')
    expect(result).toMatchObject({ ok: false, error: { code: 'production_migration_ui_only' } })
    expect(await storage.migrationRuns.listActive('sample')).toEqual([])
  })

  it('refuses a second run for the same target and names the running one (R13.5)', async () => {
    const p = await toDev()
    const other = await plan('Other', prodEnvId, devEnvId)
    const first = value(await service.startRun(p.id, {}, 'user'))
    const second = await service.startRun(other.id, {}, 'user')
    expect(second).toMatchObject({ ok: false, error: { code: 'target_busy' } })
    expect(!second.ok && second.error.message).toContain(first.id)
    expect(!second.ok && second.error.message).toContain('"To dev"')

    await finish(first, 'succeeded')
    expect(await service.startRun(other.id, {}, 'user')).toMatchObject({ ok: true })
  })

  it('checks the typed label before the busy target', async () => {
    const p = await toProd()
    value(await service.startRun(p.id, { typedLabel: 'Prod' }, 'user'))
    expect(await service.startRun(p.id, { typedLabel: 'x' }, 'user')).toMatchObject({ ok: false, error: { code: 'confirmation_mismatch' } })
    expect(await service.startRun(p.id, { typedLabel: 'Prod' }, 'user')).toMatchObject({ ok: false, error: { code: 'target_busy' } })
  })
})

describe('cancel (R10.7)', () => {
  it('sets cancelRequested on an active run and leaves a finished run as it is', async () => {
    const p = await toDev()
    const run = value(await service.startRun(p.id, {}, 'user'))
    expect(await service.cancel(run.id)).toMatchObject({ ok: true, value: { id: run.id, cancelRequested: true, status: 'pending' } })

    const done = await finish(value(await service.startDryRun(p.id, 'user')), 'succeeded')
    expect(await service.cancel(done.id)).toMatchObject({ ok: true, value: { status: 'succeeded', cancelRequested: false } })
    expect(await service.cancel('missing')).toMatchObject({ ok: false, error: { code: 'not_found' } })
  })
})

describe('retry (R10.6)', () => {
  it('starts a Retry_Run of a finished run with failed rows', async () => {
    const p = await toDev()
    const run = value(await service.startRun(p.id, {}, 'user'))
    await withErrorFile(run)
    await finish(run)
    const retry = value(await service.retry(run.id))
    expect(retry).toMatchObject({
      kind: 'retry',
      parentRunId: run.id,
      status: 'pending',
      actor: 'user',
      sourceOrgId: PROD_ORG_ID,
      targetOrgId: DEV_ORG_ID,
    })
    expect(retry.planSnapshot).toEqual(run.planSnapshot)
  })

  it('refuses a run with no failed rows, a missing Error_File, a running run, and a dry run', async () => {
    const p = await toDev()
    const clean = value(await service.startRun(p.id, {}, 'user'))
    await finish(clean, 'succeeded')
    expect(await service.retry(clean.id)).toMatchObject({ ok: false, error: { code: 'nothing_to_retry', message: NOTHING_TO_RETRY_MESSAGE } })

    const swept = value(await service.startRun(p.id, {}, 'user'))
    await withErrorFile(swept, 'errors/1-Account-load.csv', false)
    await finish(swept)
    expect(await service.retry(swept.id)).toMatchObject({ ok: false, error: { code: 'nothing_to_retry' } })

    const running = value(await service.startRun(p.id, {}, 'user'))
    await withErrorFile(running)
    expect(await service.retry(running.id)).toMatchObject({ ok: false, error: { code: 'target_busy' } })
    await finish(running)

    const dry = await finish(value(await service.startDryRun(p.id, 'user')), 'succeeded')
    expect(await service.retry(dry.id)).toMatchObject({ ok: false, error: { code: 'nothing_to_retry' } })
  })

  it('needs the production label and the same orgs as the run (R13.2, R13.3)', async () => {
    const p = await toProd()
    const run = value(await service.startRun(p.id, { typedLabel: 'Prod' }, 'user'))
    await withErrorFile(run)
    await finish(run)
    expect(await service.retry(run.id)).toMatchObject({ ok: false, error: { code: 'confirmation_mismatch' } })

    orgs = [authorized(PROD, '00D000000000009AAA'), authorized(DEV, DEV_ORG_ID)]
    expect(await service.retry(run.id, 'Prod')).toMatchObject({ ok: false, error: { code: 'environment_unavailable', rule: 'target' } })

    orgs = [authorized(PROD, PROD_ORG_ID), authorized(DEV, DEV_ORG_ID)]
    expect(await service.retry(run.id, 'Prod')).toMatchObject({ ok: true, value: { kind: 'retry' } })
  })

  it('refuses a second retry of the same run and names the Retry_Run to retry instead', async () => {
    const p = await toDev()
    const run = value(await service.startRun(p.id, {}, 'user'))
    await withErrorFile(run)
    await finish(run)
    const first = value(await service.retry(run.id))

    // Active Retry_Run.
    const active = await service.retry(run.id)
    expect(active).toMatchObject({ ok: false, error: { code: 'nothing_to_retry', rule: 'already_retried' } })
    expect(!active.ok && active.error.message).toContain(first.id)

    // Finished Retry_Run, not rolled back.
    await finish(first)
    const finished = await service.retry(run.id)
    expect(finished).toMatchObject({ ok: false, error: { code: 'nothing_to_retry', rule: 'already_retried' } })
    expect(!finished.ok && finished.error.message).toContain(`Retry ${first.id} instead`)
    expect((await service.getRun(run.id))?.children).toEqual([expect.objectContaining({ id: first.id, rolledBack: false })])

    // A failed Rollback does not count.
    const failedRollback = value(await service.rollback(first.id))
    await finish(failedRollback, 'failed')
    expect(await service.retry(run.id)).toMatchObject({ ok: false, error: { rule: 'already_retried' } })

    // After the Retry_Run is rolled back, the run can be retried again.
    await finish(value(await service.rollback(first.id)), 'succeeded')
    expect((await service.getRun(run.id))?.children).toEqual([expect.objectContaining({ id: first.id, rolledBack: true })])
    const second = value(await service.retry(run.id))
    expect(second).toMatchObject({ kind: 'retry', parentRunId: run.id })
  })

  it('counts a Rollback of the family root as rolling back its Retry_Runs', async () => {
    const p = await toDev()
    const run = value(await service.startRun(p.id, {}, 'user'))
    await withErrorFile(run)
    await finish(run)
    const first = await finish(value(await service.retry(run.id)))
    await withErrorFile(first)
    // A Retry_Run of the Retry_Run is open too, and blocks retrying the first Retry_Run.
    const nested = await finish(value(await service.retry(first.id)))
    const refused = await service.retry(first.id)
    expect(refused).toMatchObject({ ok: false, error: { rule: 'already_retried' } })
    expect(!refused.ok && refused.error.message).toContain(nested.id)

    await finish(value(await service.rollback(run.id)), 'succeeded')
    expect(await service.retry(first.id)).toMatchObject({ ok: true, value: { kind: 'retry', parentRunId: first.id } })
  })
})

describe('rollback (R12)', () => {
  async function loadedRun() {
    const p = await toDev()
    const run = value(await service.startRun(p.id, {}, 'user'))
    await storage.runSteps.createMany(run.id, [
      { seq: 0, object: 'Account', kind: 'load' },
      { seq: 1, object: 'Contact', kind: 'load' },
    ])
    await storage.runRecords.putMany([
      { runId: run.id, object: 'Account', targetId: '001000000000001AAA', created: true },
      { runId: run.id, object: 'Account', targetId: '001000000000002AAA', created: false },
      { runId: run.id, object: 'Contact', targetId: '003000000000001AAA', created: true },
      { runId: run.id, object: 'Contact', targetId: '003000000000002AAA', created: true },
    ])
    return finish(run, 'succeeded')
  }

  it('previews inserted and updated records per object in reverse Load_Order (R12.1, R12.3)', async () => {
    const run = await loadedRun()
    const { mode, planId, planSnapshot, sourceEnvId, targetEnvId, sourceOrgId, targetOrgId } = run
    const retry = await storage.migrationRuns.create({
      mode, planId, planSnapshot, sourceEnvId, targetEnvId, sourceOrgId, targetOrgId,
      actor: 'user', kind: 'retry', parentRunId: run.id,
    })
    if (!retry.ok) throw new Error('retry refused')
    await storage.runRecords.putMany([{ runId: retry.run.id, object: 'Account', targetId: '001000000000003AAA', created: true }])
    await finish(retry.run, 'succeeded')

    const preview = value(await service.rollbackPreview(run.id))
    expect(preview).toMatchObject({
      runId: run.id,
      objects: [
        { object: 'Contact', inserted: 2, updated: 0 },
        { object: 'Account', inserted: 2, updated: 1 },
      ],
      insertedTotal: 4,
      updatedTotal: 1,
      targetEnvId: devEnvId,
      targetLabel: 'Dev',
      requiresTypedLabel: false,
    })
    expect(preview.runIds.sort()).toEqual([run.id, retry.run.id].sort())
  })

  it('starts a Rollback run of a finished run', async () => {
    const run = await loadedRun()
    const rollback = value(await service.rollback(run.id))
    expect(rollback).toMatchObject({ kind: 'rollback', parentRunId: run.id, status: 'pending', actor: 'user', targetOrgId: DEV_ORG_ID })
    // The Rollback holds the target Environment (R13.5).
    expect(await service.rollback(run.id)).toMatchObject({ ok: false, error: { code: 'target_busy' } })
  })

  it('refuses expired Rollback data (R12.7)', async () => {
    const run = await loadedRun()
    now = Date.parse(run.finishedAt!) + RUN_RETENTION_MS + 1
    const expected = { ok: false, error: { code: 'rollback_expired', message: ROLLBACK_EXPIRED_MESSAGE } }
    expect(await service.rollbackPreview(run.id)).toMatchObject(expected)
    expect(await service.rollback(run.id)).toMatchObject(expected)
  })

  it('refuses a running run, a dry run, and an unknown run', async () => {
    const p = await toDev()
    const running = value(await service.startRun(p.id, {}, 'user'))
    expect(await service.rollback(running.id)).toMatchObject({ ok: false, error: { code: 'target_busy' } })
    await finish(running, 'succeeded')
    const dry = await finish(value(await service.startDryRun(p.id, 'user')), 'succeeded')
    expect(await service.rollbackPreview(dry.id)).toMatchObject({ ok: false, error: { code: 'not_found' } })
    expect(await service.rollback('missing')).toMatchObject({ ok: false, error: { code: 'not_found' } })
  })

  it('needs the production label from the Local_User (R13.2, R13.3)', async () => {
    const p = await toProd()
    const run = await finish(value(await service.startRun(p.id, { typedLabel: 'Prod' }, 'user')), 'succeeded')
    expect(value(await service.rollbackPreview(run.id)).requiresTypedLabel).toBe(true)
    expect(await service.rollback(run.id, 'PROD')).toMatchObject({ ok: false, error: { code: 'confirmation_mismatch' } })
    expect(await service.rollback(run.id, 'Prod')).toMatchObject({ ok: true, value: { kind: 'rollback' } })
  })
})

describe('getRun', () => {
  it('returns the run with its steps and child runs, and null for another mode or an unknown id', async () => {
    const p = await toDev()
    const run = value(await service.startRun(p.id, {}, 'user'))
    const step = await withErrorFile(run)
    await finish(run)
    const retry = value(await service.retry(run.id))
    const view = await service.getRun(run.id)
    expect(view?.run.id).toBe(run.id)
    expect(view?.steps.map((s) => s.id)).toEqual([step.id])
    expect(view?.children).toEqual([expect.objectContaining({ id: retry.id, kind: 'retry', status: 'pending' })])
    expect(await service.getRun('missing')).toBeNull()

    const cliService = createDataMigrationService({ storage: () => storage, mode: () => 'cli', orgs: async () => orgs, dataDir: () => dataDir })
    expect(await cliService.getRun(run.id)).toBeNull()
  })
})

describe('errorFile (R10.2, R10.3, R13.6)', () => {
  it('returns the real path of a step Error_File inside the run workspace', async () => {
    const p = await toDev()
    const run = value(await service.startRun(p.id, {}, 'user'))
    const step = await withErrorFile(run)
    const ref = value(await service.errorFile(run.id, step.id))
    expect(ref.fileName).toBe('1-Account-load.csv')
    expect(path.relative(path.join(dataDir, 'migrations', run.id, 'errors'), ref.path)).toBe('1-Account-load.csv')
  })

  it('refuses a step of another run, a step without a file, a missing file, and a path outside the errors folder', async () => {
    const p = await toDev()
    const run = value(await service.startRun(p.id, {}, 'user'))
    const step = await withErrorFile(run)
    await finish(run)
    const other = value(await service.startDryRun(p.id, 'user'))
    expect(await service.errorFile(other.id, step.id)).toMatchObject({ ok: false, error: { code: 'not_found' } })

    const [plain] = await storage.runSteps.createMany(other.id, [{ seq: 0, object: 'Account', kind: 'export' }])
    expect(await service.errorFile(other.id, plain.id)).toMatchObject({ ok: false, error: { code: 'not_found' } })

    for (const file of ['errors/missing.csv', 'export/Account.csv', '../other/errors/x.csv', path.join(dataDir, 'secret.csv')]) {
      await writeWorkspaceFile(migrationWorkspace(other.id, dataDir), 'export/Account.csv', 'Id\n')
      await storage.runSteps.update(plain.id, { errorFile: file })
      expect(await service.errorFile(other.id, plain.id)).toMatchObject({ ok: false, error: { code: 'not_found' } })
    }
  })
})

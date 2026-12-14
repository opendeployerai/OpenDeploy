/**
 * Sample Environments seeded in sample mode (mcp-server task 15.1, Implementation
 * check 1; R6.5, R26.1, R26.2, R15.1): the five sample orgs are saved as Dev, QA, UAT,
 * Hotfix, and Production, their Agent_Access_Levels follow R6.5, seeding is idempotent, two
 * storages on one SQLite file seeding at once create no duplicates, and the
 * Production Environment (`sample-prod`) is classified `production`.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { classifyOrg } from '@/lib/environments/registry'
import { SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { MemoryStorage } from '@/lib/storage/memory'
import { SqliteStorage } from '@/lib/storage/sqlite'
import type { Storage } from '@/lib/storage/types'
import { SAMPLE_STAGES, seedSampleEnvironments } from './sample'

const EXPECTED = [
  { label: 'Dev', username: 'sample-dev@opendeploy.sample', orgType: 'sandbox' },
  { label: 'QA', username: 'sample-qa@opendeploy.sample', orgType: 'sandbox' },
  { label: 'UAT', username: 'sample-uat@opendeploy.sample', orgType: 'sandbox' },
  { label: 'Hotfix', username: 'sample-hotfix@opendeploy.sample', orgType: 'sandbox' },
  { label: 'Production', username: 'sample-prod@opendeploy.sample', orgType: 'production' },
]

const sample = (storage: Storage) => ({ storage: () => storage, mode: () => 'sample' as const })

async function sampleEnvs(storage: Storage) {
  return (await storage.environments.list()).filter((env) => env.mode === 'sample' && env.removedAt === null)
}

async function levelsOf(storage: Storage) {
  return (await storage.accessLevels.list('environment')).map((row) => row.level)
}

const dirs: string[] = []
const opened: SqliteStorage[] = []
afterEach(() => {
  for (const s of opened.splice(0)) s.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('seedSampleEnvironments', () => {
  it('saves Dev, QA, UAT, Hotfix, and Production from an empty storage, with no levels while Agent_Access is off', async () => {
    const storage = new MemoryStorage()
    const result = await seedSampleEnvironments(sample(storage))
    expect(result.status).toBe('seeded')

    const envs = await sampleEnvs(storage)
    expect(envs.map(({ label, username, orgType }) => ({ label, username, orgType }))).toEqual(EXPECTED)
    expect(envs.map((env) => env.alias)).toEqual(SAMPLE_STAGES.map((stage) => stage.org))
    // R6.5: levels are filled only while Agent_Access is on.
    expect(await levelsOf(storage)).toEqual([])
  })

  it('gives each sample Environment full-with-approval while Agent_Access is on (R6.5)', async () => {
    const storage = new MemoryStorage()
    await storage.agentSettings.set({ enabled: true })
    await seedSampleEnvironments(sample(storage))
    const envs = await sampleEnvs(storage)
    for (const env of envs) expect(await storage.accessLevels.get('environment', env.id)).toBe('full-with-approval')
  })

  it('fills missing levels for Environments saved before Agent_Access was on, and keeps set levels', async () => {
    const storage = new MemoryStorage()
    await seedSampleEnvironments(sample(storage))
    const [dev] = await sampleEnvs(storage)
    await storage.agentSettings.set({ enabled: true })
    await storage.accessLevels.set('environment', dev.id, 'read-only')

    expect((await seedSampleEnvironments(sample(storage))).status).toBe('seeded')
    const envs = await sampleEnvs(storage)
    expect(envs).toHaveLength(5)
    expect(await storage.accessLevels.get('environment', dev.id)).toBe('read-only')
    for (const env of envs.slice(1)) expect(await storage.accessLevels.get('environment', env.id)).toBe('full-with-approval')
  })

  it('changes nothing on a second run', async () => {
    const storage = new MemoryStorage()
    await storage.agentSettings.set({ enabled: true })
    await seedSampleEnvironments(sample(storage))
    const before = await storage.environments.list()

    expect((await seedSampleEnvironments(sample(storage))).status).toBe('unchanged')
    expect(await storage.environments.list()).toEqual(before)
    expect(await levelsOf(storage)).toHaveLength(5)
  })

  it('does nothing outside sample mode', async () => {
    const storage = new MemoryStorage()
    expect(await seedSampleEnvironments({ storage: () => storage, mode: () => 'cli' })).toEqual({ status: 'skipped' })
    expect(await storage.environments.list()).toEqual([])
  })

  it('creates no duplicates when two storages on one SQLite file seed at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'opendeploy-sample-envs-'))
    dirs.push(dir)
    const path = join(dir, 'opendeploy.db')
    const a = new SqliteStorage({ path })
    const b = new SqliteStorage({ path })
    opened.push(a, b)
    await a.agentSettings.set({ enabled: true })

    const results = await Promise.all([seedSampleEnvironments(sample(a)), seedSampleEnvironments(sample(b))])
    for (const result of results) expect(result.status).not.toBe('skipped')

    for (const storage of [a, b]) {
      const envs = await sampleEnvs(storage)
      expect(envs.map(({ label, username, orgType }) => ({ label, username, orgType }))).toEqual(EXPECTED)
      expect(await levelsOf(storage)).toEqual(EXPECTED.map(() => 'full-with-approval'))
    }
    // Both processes report the same five Environments.
    const ids = results.map((r) => (r.status === 'skipped' ? [] : r.environments.map((env) => env.id)))
    expect(ids[0]).toEqual(ids[1])

    // A later run from either process changes nothing.
    expect((await seedSampleEnvironments(sample(b))).status).toBe('unchanged')
  })
})

describe('sample-prod is a Production_Environment (R26.2)', () => {
  it('classifyOrg gives production for the sample-prod org and sandbox for the others', async () => {
    const orgs = await new SampleOrgGateway().listOrgs()
    const byAlias = new Map(orgs.map((org) => [org.alias, org]))
    expect(classifyOrg(byAlias.get('sample-prod')!)).toBe('production')
    for (const alias of ['sample-dev', 'sample-qa', 'sample-uat', 'sample-hotfix']) expect(classifyOrg(byAlias.get(alias)!)).toBe('sandbox')

    const storage = new MemoryStorage()
    await seedSampleEnvironments(sample(storage))
    const production = (await sampleEnvs(storage)).find((env) => env.label === 'Production')
    expect(production?.username).toBe('sample-prod@opendeploy.sample')
    expect(production?.orgType).toBe('production')
  })
})

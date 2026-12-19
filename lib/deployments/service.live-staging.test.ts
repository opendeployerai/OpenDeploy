/**
 * Deployment staging never reads the History_Repository (R11.7, design
 * decision 8). Tracking is on for the source Environment, every selected
 * component has a `tracked_components` row, and the process-wide Org_Tracker
 * would answer `readComponent` with files. Staging must still retrieve the
 * selection live through the Org_Gateway and never ask the tracker for
 * anything.
 */
import { readdir, readFile, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { listChanges } from '../changes/finder'
import { setOrgDetailServiceForTests } from '../org-details/service'
import { createOrgRegistry } from '../environments/registry'
import { setOrgTrackerForTests } from '../org-history/service'
import type { OrgTracker } from '../org-history/tracker'
import { setOrgGatewayForTests, type RetrieveResult } from '../salesforce'
import { SampleOrgGateway } from '../salesforce/sample-gateway'
import { stagingRoot } from '../salesforce/staging'
import { resetStorageForTests, setStorageForTests, type Environment } from '../storage'
import { MemoryStorage } from '../storage/memory'
import { createDeploymentService, type DeploymentService } from './service'

/** Content the spy tracker would return; it must never reach a Staging_Project. */
const HISTORY_MARKER = 'FROM-HISTORY-REPOSITORY'

/** The sample gateway, recording every retrieve. */
class RecordingGateway extends SampleOrgGateway {
  retrieves: { org: string; changeIds: string[]; outputDir: string }[] = []

  override async retrieve(org: string, changeIds: string[], outputDir: string): Promise<RetrieveResult> {
    this.retrieves.push({ org, changeIds: [...changeIds], outputDir })
    return super.retrieve(org, changeIds, outputDir)
  }
}

/** An Org_Tracker that reports tracking on, has every component, and records every call. */
function spyTracker(calls: { method: string; args: unknown[] }[]): OrgTracker {
  const record = (method: string, args: unknown[]) => calls.push({ method, args })
  return {
    async getStatus(...args) {
      record('getStatus', args)
      throw new Error('getStatus must not be called during staging')
    },
    async saveSettings(...args) {
      record('saveSettings', args)
      throw new Error('saveSettings must not be called during staging')
    },
    async syncNow(...args) {
      record('syncNow', args)
      throw new Error('syncNow must not be called during staging')
    },
    async ensureFresh(...args) {
      record('ensureFresh', args)
      return { ok: true, syncedAt: new Date(0).toISOString() }
    },
    async readComponent(...args) {
      record('readComponent', args)
      return new Map([['classes/FromHistory.cls', HISTORY_MARKER]])
    },
    async history(...args) {
      record('history', args)
      return []
    },
    async deleteHistory(...args) {
      record('deleteHistory', args)
      throw new Error('deleteHistory must not be called during staging')
    },
    async runSync(...args) {
      record('runSync', args)
      throw new Error('runSync must not be called during staging')
    },
    async idle(...args) {
      record('idle', args)
    },
  }
}

/** Every file under `dir`; fails when there are none, so the content check below is never vacuous. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  const files = entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name))
  expect(files.length).toBeGreaterThan(0)
  return files
}

let clockMs: number
const now = () => new Date(clockMs)
let storage: MemoryStorage
let gateway: RecordingGateway
let dataDir: string
let service: DeploymentService
let trackerCalls: { method: string; args: unknown[] }[]
let dev: Environment
let qa: Environment

async function saveEnv(alias: string, label: string): Promise<Environment> {
  return storage.environments.create({
    username: `${alias}@opendeploy.sample`,
    alias,
    label,
    orgType: 'sandbox',
    instanceUrl: null,
    mode: 'sample',
  })
}

/** A queued Dev → QA deployment of the first two Dev changes, each tracked in history. */
async function queuedTrackedDeployment() {
  const { changes } = await listChanges(dev.id, { now })
  const selected = [changes[0].id, changes[1].id]
  for (const changeId of selected) {
    await storage.trackedComponents.upsert({
      envId: dev.id,
      changeId,
      lastModified: new Date(clockMs).toISOString(),
      paths: ['classes/FromHistory.cls'],
      lastCommit: 'a'.repeat(40),
    })
  }
  const created = await service.create({ name: 'Release', sourceEnvId: dev.id, targetEnvId: qa.id })
  if (!created.ok) throw new Error(created.message)
  const saved = await service.saveSelection(created.deployment.id, selected)
  if (!saved.ok) throw new Error(saved.message)
  const queued = await service.queue(created.deployment.id)
  if (!queued.ok) throw new Error(queued.message)
  return { deployment: queued.deployment, selected }
}

beforeEach(async () => {
  clockMs = Date.parse('2026-05-04T12:00:00.000Z')
  setOrgDetailServiceForTests()
  storage = new MemoryStorage({ now })
  setStorageForTests(storage)
  gateway = new RecordingGateway({ now: () => clockMs })
  setOrgGatewayForTests(gateway)
  trackerCalls = []
  setOrgTrackerForTests(spyTracker(trackerCalls))
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-live-staging-'))
  const registry = createOrgRegistry({
    storage: () => storage,
    gateway: async () => gateway,
    mode: () => 'sample',
    now: () => clockMs,
  })
  service = createDeploymentService({
    storage: () => storage,
    gateway: async () => gateway,
    registry: () => registry,
    mode: () => 'sample',
    now,
    dataDir: () => dataDir,
  })
  dev = await saveEnv('sample-dev', 'Dev')
  qa = await saveEnv('sample-qa', 'QA')
  await storage.trackingSettings.save({
    envId: dev.id,
    enabled: true,
    intervalMinutes: 15,
    selection: { all: true, types: [], components: [] },
  })
})

afterEach(async () => {
  setOrgDetailServiceForTests()
  setOrgTrackerForTests(null)
  setOrgGatewayForTests(null)
  resetStorageForTests()
  await rm(dataDir, { recursive: true, force: true })
})

describe('deployment staging with tracking on (R11.7)', () => {
  it('validation retrieves the selection live and never reads history', async () => {
    const { deployment, selected } = await queuedTrackedDeployment()
    expect(await storage.trackedComponents.list(dev.id)).toHaveLength(2)

    const result = await service.validate(deployment.id)
    expect(result.ok).toBe(true)

    const dir = path.join(stagingRoot(dataDir), deployment.id, 'validation')
    expect(gateway.retrieves).toEqual([{ org: dev.username, changeIds: selected, outputDir: dir }])
    expect(trackerCalls).toEqual([])
    for (const file of await filesUnder(dir)) {
      expect(await readFile(file, 'utf8')).not.toContain(HISTORY_MARKER)
    }
  })

  it('a deploy run retrieves the selection live and never reads history', async () => {
    const { deployment, selected } = await queuedTrackedDeployment()

    const result = await service.start(deployment.id)
    expect(result).toMatchObject({ ok: true, plan: 'deploy' })

    const dir = path.join(stagingRoot(dataDir), deployment.id, 'source')
    expect(gateway.retrieves).toEqual([{ org: dev.username, changeIds: selected, outputDir: dir }])
    expect(trackerCalls).toEqual([])
    for (const file of await filesUnder(dir)) {
      expect(await readFile(file, 'utf8')).not.toContain(HISTORY_MARKER)
    }
  })
})

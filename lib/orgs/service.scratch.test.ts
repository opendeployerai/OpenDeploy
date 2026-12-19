import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createOrgRegistry } from '../environments/registry'
import { OrgGatewayError, type AuthorizedOrg } from '../salesforce/gateway'
import { createMemoryCancellationStore, SampleOrgGateway } from '../salesforce/sample-gateway'
import { putSimulatedOrg, resetSimulatedOrgsForTests, SAMPLE_DEV_HUB_USERNAME } from '../salesforce/sample-orgs'
import { MemoryStorage } from '../storage/memory'
import type { ScratchCreateInput, ScratchQuota } from './gateway'
import { SampleLifecycleGateway, SAMPLE_DEFAULT_QUOTA } from './sample-gateway'
import { createOrgLifecycleService, type OrgLifecycleService } from './service'

const START = Date.parse('2026-05-04T12:00:00.000Z')
const USER = { kind: 'user' } as const
const SCRATCH = 'feature-one@opendeploy-scratch.sample'
const TEAMMATE = 'teammate-scratch@opendeploy-scratch.sample'

/** The sample gateway, recording calls and optionally failing them. */
class RecordingGateway extends SampleLifecycleGateway {
  quotaReads = 0
  creates: ScratchCreateInput[] = []
  failCreate = false
  failDelete = false

  override async readQuota(devHub: string): Promise<ScratchQuota> {
    this.quotaReads++
    return super.readQuota(devHub)
  }

  override async startScratchCreate(input: ScratchCreateInput): Promise<{ jobId: string }> {
    this.creates.push(input)
    if (this.failCreate) {
      throw new OrgGatewayError({ kind: 'command_failed', name: 'SignupFailed', message: 'The Dev Hub refused the signup.' })
    }
    return super.startScratchCreate(input)
  }

  override async deleteScratch(org: string): Promise<void> {
    if (this.failDelete) {
      throw new OrgGatewayError({ kind: 'command_failed', name: 'DeleteFailed', message: 'The scratch org could not be deleted.' })
    }
    return super.deleteScratch(org)
  }
}

let clock: number
let dataDir: string
let storage: MemoryStorage
let gateway: RecordingGateway
let service: OrgLifecycleService

function build(quota: ScratchQuota = SAMPLE_DEFAULT_QUOTA) {
  gateway = new RecordingGateway({ now: () => clock, quota })
  const orgGateway = new SampleOrgGateway({ now: () => clock, cancellations: createMemoryCancellationStore() })
  const registry = createOrgRegistry({
    storage: () => storage,
    gateway: async () => orgGateway,
    mode: () => 'sample',
    now: () => clock,
  })
  service = createOrgLifecycleService({
    gateway: async () => gateway,
    storage: () => storage,
    registry: () => registry,
    mode: () => 'sample',
    now: () => clock,
    dataDir: () => dataDir,
    ownerId: () => 'owner-test:1',
  })
}

beforeEach(async () => {
  resetSimulatedOrgsForTests()
  clock = START
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-scratch-'))
  storage = new MemoryStorage()
  build()
})

afterEach(async () => {
  resetSimulatedOrgsForTests()
  await rm(dataDir, { recursive: true, force: true })
})

function scratchOrg(username: string, extra: Partial<AuthorizedOrg> = {}): AuthorizedOrg {
  return {
    username,
    alias: null,
    orgId: '00D0000000SCRATCHA',
    instanceUrl: null,
    isSandbox: false,
    isScratch: true,
    connectedStatus: 'Connected',
    isDevHub: false,
    isExpired: false,
    expirationDate: '2026-05-11',
    ...extra,
  }
}

async function designate() {
  await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
}

describe('createScratchOrg: pre-checks', () => {
  it('refuses without a Designated_Dev_Hub (R3.8)', async () => {
    const result = await service.createScratchOrg({ alias: 'feature' }, USER)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('devhub_missing')
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('refuses while the Dev Hub is unavailable (R3.9)', async () => {
    await storage.devHubs.set('sample', 'gone-hub@example.com')
    const result = await service.createScratchOrg({ alias: 'feature' }, USER)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('devhub_unavailable')
  })

  it('checks alias, duration, definition, label, then quota, in that order (R6.5, R6.7, R6.8, R6.9)', async () => {
    build({ active: { max: 5, remaining: 0 }, daily: { max: 10, remaining: 0 } })
    await designate()
    await storage.environments.create({
      username: 'other@example.com',
      alias: null,
      label: 'Taken',
      orgType: 'production',
      instanceUrl: null,
      mode: 'sample',
    })
    const project = await registerProject({ 'bad.json': '{"orgName":"x"}' })
    const bad = {
      alias: '-bad',
      durationDays: 31,
      definition: { kind: 'project' as const, projectId: project.id, path: 'bad.json' },
      saveAsEnvironment: { label: 'taken' },
    }
    const codes: string[] = []
    for (const input of [
      bad,
      { ...bad, alias: 'feature' },
      { ...bad, alias: 'feature', durationDays: 30 },
      { ...bad, alias: 'feature', durationDays: 30, definition: undefined },
      { ...bad, alias: 'feature', durationDays: 30, definition: undefined, saveAsEnvironment: { label: 'Feature' } },
    ]) {
      const result = await service.createScratchOrg(input, USER)
      if (!result.ok) codes.push(result.error.code)
    }
    expect(codes).toEqual(['invalid_alias', 'invalid_duration', 'invalid_definition', 'invalid_label', 'quota_exhausted'])
    expect(gateway.creates).toEqual([])
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('rejects an alias another Authorized_Org uses', async () => {
    await designate()
    const result = await service.createScratchOrg({ alias: 'sample-qa' }, USER)
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_alias', rule: 'duplicate' } })
  })

  it('rejects a project definition outside the Project_Root (R6.6)', async () => {
    await designate()
    const project = await registerProject({ 'config/project-scratch-def.json': '{"edition":"Developer"}' })
    await writeFile(path.join(dataDir, 'outside.json'), '{"edition":"Developer"}')
    const result = await service.createScratchOrg(
      { alias: 'feature', definition: { kind: 'project', projectId: project.id, path: '../outside.json' } },
      USER,
    )
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_definition', rule: 'outside_project' } })
  })

  it('names the exhausted limit and starts nothing (R6.9)', async () => {
    build({ active: { max: 5, remaining: 3 }, daily: { max: 10, remaining: 0 } })
    await designate()
    const result = await service.createScratchOrg({ alias: 'feature' }, USER)
    expect(result).toMatchObject({ ok: false, error: { code: 'quota_exhausted', exhausted: ['daily'] } })
    expect(gateway.creates).toEqual([])
  })
})

describe('createScratchOrg: start', () => {
  it('stores a running Org_Operation with the job id (R6.10)', async () => {
    await designate()
    const project = await registerProject({ 'config/project-scratch-def.json': '{"edition":"Enterprise"}' })
    const result = await service.createScratchOrg(
      {
        alias: 'feature',
        durationDays: 3,
        definition: { kind: 'project', projectId: project.id, path: 'config/project-scratch-def.json' },
        saveAsEnvironment: { label: '  Feature  ' },
        pushProjectId: project.id,
      },
      { kind: 'agent', sessionId: 'session-1' },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const op = result.value
    expect(op).toMatchObject({
      kind: 'scratch_create',
      status: 'running',
      targetKey: 'alias:feature',
      targetLabel: 'feature',
      parentOrg: SAMPLE_DEV_HUB_USERNAME,
      projectId: project.id,
      actor: 'agent',
    })
    expect(op.jobRef).toMatch(/^2SR/)
    expect(op.params).toMatchObject({
      alias: 'feature',
      durationDays: 3,
      edition: 'Enterprise',
      saveAsLabel: 'Feature',
      pushProjectId: project.id,
      definitionSource: 'project',
      agentSessionId: 'session-1',
    })
    expect(gateway.creates).toHaveLength(1)
    expect(gateway.creates[0]).toMatchObject({ devHub: SAMPLE_DEV_HUB_USERNAME, alias: 'feature', durationDays: 3 })
    expect(path.isAbsolute(gateway.creates[0].definitionFile)).toBe(true)
  })

  it('uses the Default_Definition and 7 days when nothing is chosen (R6.2, R6.4)', async () => {
    await designate()
    const result = await service.createScratchOrg({ alias: 'feature' }, USER)
    expect(result.ok).toBe(true)
    expect(gateway.creates[0].durationDays).toBe(7)
    expect(gateway.creates[0].definitionFile).toContain(path.join('scratch-defs', 'default.json'))
  })

  it('refuses a second creation for the same alias while one is active (R12.4)', async () => {
    await designate()
    expect((await service.createScratchOrg({ alias: 'feature' }, USER)).ok).toBe(true)
    const second = await service.createScratchOrg({ alias: 'Feature' }, USER)
    expect(second).toMatchObject({ ok: false, error: { code: 'org_busy', blocker: { kind: 'operation' } } })
    expect(gateway.creates).toHaveLength(1)
  })

  it('fails the Org_Operation with the CLI message when the start fails (R6.16)', async () => {
    await designate()
    gateway.failCreate = true
    const result = await service.createScratchOrg({ alias: 'feature' }, USER)
    expect(result).toMatchObject({ ok: false, error: { code: 'cli_error', message: 'The Dev Hub refused the signup.' } })
    const [op] = await storage.orgOperations.list('sample')
    expect(op).toMatchObject({ status: 'failed', errorMessage: 'The Dev Hub refused the signup.' })
    expect(op.finishedAt).not.toBeNull()
    if (!result.ok) expect(result.error.operationId).toBe(op.id)
  })
})

describe('deleteScratchOrgs', () => {
  it('deletes an authorized scratch org, removes its Environment, and marks it deleted (R7.2, R7.6, R7.7, R4.5)', async () => {
    putSimulatedOrg(scratchOrg(SCRATCH, { alias: 'feature' }))
    await designate()
    const env = await saveEnvironment(SCRATCH, 'Feature')
    await storage.managedScratchOrgs.create(managed(SCRATCH, 'feature'))
    await service.readQuota()
    const reads = gateway.quotaReads

    const result = await service.deleteScratchOrgs(['feature'], USER)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toEqual([
      expect.objectContaining({ target: 'feature', ok: true, username: SCRATCH, method: 'cli', environmentId: env.id }),
    ])
    expect((await storage.environments.get(env.id))?.removedAt).not.toBeNull()
    expect((await storage.managedScratchOrgs.list('sample'))[0].deletedAt).toBe(new Date(START).toISOString())
    const [op] = await storage.orgOperations.list('sample')
    expect(op).toMatchObject({ kind: 'scratch_delete', status: 'succeeded', targetKey: `org:${SCRATCH}`, ownerId: 'owner-test:1' })

    await service.readQuota()
    expect(gateway.quotaReads).toBe(reads + 1)
  })

  it('deletes the ActiveScratchOrg record of an org that is not authorized here (R7.3)', async () => {
    await designate()
    const result = await service.deleteScratchOrgs([TEAMMATE], USER)
    expect(result.ok && result.value).toEqual([expect.objectContaining({ ok: true, method: 'record', username: TEAMMATE })])
    const listed = await gateway.listActiveScratchOrgs(SAMPLE_DEV_HUB_USERNAME)
    expect(listed.some((record) => record.username === TEAMMATE)).toBe(false)
  })

  it('reports one outcome per target, in input order (R7.4)', async () => {
    putSimulatedOrg(scratchOrg(SCRATCH))
    await designate()
    const result = await service.deleteScratchOrgs([SCRATCH, 'nobody@example.com', 'sample-qa'], USER)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.map((o) => [o.target, o.ok ? 'ok' : o.error.code])).toEqual([
      [SCRATCH, 'ok'],
      ['nobody@example.com', 'unknown_org'],
      ['sample-qa', 'not_scratch_org'],
    ])
  })

  it('refuses while another operation uses the org and changes nothing (R7.5)', async () => {
    putSimulatedOrg(scratchOrg(SCRATCH))
    await designate()
    const env = await saveEnvironment(SCRATCH, 'Feature')
    const running = await storage.orgOperations.create({
      mode: 'sample',
      kind: 'push',
      status: 'running',
      targetKey: `org:${SCRATCH}`,
      targetLabel: 'feature',
      params: {},
      actor: 'user',
    })
    const result = await service.deleteScratchOrgs([SCRATCH], USER)
    expect(result.ok && result.value[0]).toMatchObject({
      ok: false,
      error: { code: 'org_busy', blocker: { kind: 'operation', id: running.id, name: 'push feature' } },
    })
    expect((await storage.environments.get(env.id))?.removedAt).toBeNull()
  })

  it('keeps the Environment and Managed_Scratch_Org when the CLI fails (R7.10)', async () => {
    putSimulatedOrg(scratchOrg(SCRATCH))
    await designate()
    const env = await saveEnvironment(SCRATCH, 'Feature')
    await storage.managedScratchOrgs.create(managed(SCRATCH, null))
    gateway.failDelete = true
    const result = await service.deleteScratchOrgs([SCRATCH], USER)
    expect(result.ok && result.value[0]).toMatchObject({
      ok: false,
      error: { code: 'cli_error', message: 'The scratch org could not be deleted.' },
    })
    expect((await storage.environments.get(env.id))?.removedAt).toBeNull()
    expect((await storage.managedScratchOrgs.list('sample'))[0].deletedAt).toBeNull()
    expect((await storage.orgOperations.list('sample'))[0]).toMatchObject({ status: 'failed' })
  })

  it('refuses while the Dev Hub is unavailable (R3.9)', async () => {
    await storage.devHubs.set('sample', 'gone-hub@example.com')
    const result = await service.deleteScratchOrgs([TEAMMATE], USER)
    expect(result).toMatchObject({ ok: false, error: { code: 'devhub_unavailable' } })
  })
})

describe('stored details after scratch org changes (org-metadata-cache R8.3, R9.3)', () => {
  const staleAt = async (kind: 'dev_hub_quota' | 'scratch_org_list') =>
    (await storage.orgDetails.get('sample', kind, SAMPLE_DEV_HUB_USERNAME, ''))?.staleAt ?? null

  /** Stores a fresh Dev_Hub_Quota and Scratch_Org_List, as the Orgs screen does. */
  async function storeDevHubDetails() {
    await designate()
    await service.getDevHub()
    expect(await staleAt('dev_hub_quota')).toBeNull()
    expect(await staleAt('scratch_org_list')).toBeNull()
  }

  it('marks the quota and scratch org list stale when a creation starts', async () => {
    await storeDevHubDetails()
    expect((await service.createScratchOrg({ alias: 'feature' }, USER)).ok).toBe(true)
    expect(await staleAt('dev_hub_quota')).not.toBeNull()
    expect(await staleAt('scratch_org_list')).not.toBeNull()
  })

  it('marks the quota stale and refreshes the Org_List and scratch org list after a deletion', async () => {
    putSimulatedOrg(scratchOrg(SCRATCH, { alias: 'feature' }))
    await storeDevHubDetails()
    const before = (await storage.orgDetails.get('sample', 'org_list', '', ''))?.readAt
    clock += 1_000

    const result = await service.deleteScratchOrgs(['feature'], USER)
    expect(result.ok && result.value[0].ok).toBe(true)
    expect(await staleAt('dev_hub_quota')).not.toBeNull()
    const orgList = await storage.orgDetails.get('sample', 'org_list', '', '')
    expect(orgList?.readAt).not.toBe(before)
    expect(orgList?.readAt).toBe(new Date(clock).toISOString())
    // The records were read again, so the very next list no longer shows the deleted org.
    const records = await storage.orgDetails.get('sample', 'scratch_org_list', SAMPLE_DEV_HUB_USERNAME, '')
    expect(records).toMatchObject({ readAt: new Date(clock).toISOString(), staleAt: null })
    const view = await service.getDevHub()
    expect(view.scratchOrgs?.ok && view.scratchOrgs.value.map((row) => row.username)).not.toContain(SCRATCH)
  })

  it('marks the scratch org list stale with the quota when the monitor invalidates it', async () => {
    await storeDevHubDetails()
    service.invalidateQuota(SAMPLE_DEV_HUB_USERNAME)
    await vi.waitFor(async () => {
      expect(await staleAt('scratch_org_list')).not.toBeNull()
      expect(await staleAt('dev_hub_quota')).not.toBeNull()
    })
  })
})

describe('cleanExpired (R7.8, R7.9)', () => {
  it('removes the Environments of the orgs whose authorizations were cleaned', async () => {
    const expired = 'old@opendeploy-scratch.sample'
    putSimulatedOrg(scratchOrg(expired, { isExpired: true, connectedStatus: 'Deleted' }))
    putSimulatedOrg(scratchOrg(SCRATCH))
    const gone = await saveEnvironment(expired, 'Old')
    const kept = await saveEnvironment(SCRATCH, 'Feature')

    const result = await service.cleanExpired()
    expect(result).toEqual({ ok: true, value: { removed: [expired], removedEnvironments: [gone.id] } })
    expect((await storage.environments.get(gone.id))?.removedAt).not.toBeNull()
    expect((await storage.environments.get(kept.id))?.removedAt).toBeNull()
  })
})

async function registerProject(files: Record<string, string>) {
  const root = path.join(dataDir, `project-${Math.random().toString(36).slice(2)}`)
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true })
    await writeFile(path.join(root, name), text)
  }
  await mkdir(root, { recursive: true })
  return storage.projects.create({ mode: 'sample', label: path.basename(root), root, defaultPackageDir: 'force-app' })
}

function saveEnvironment(username: string, label: string) {
  return storage.environments.create({ username, alias: null, label, orgType: 'scratch', instanceUrl: null, mode: 'sample' })
}

function managed(username: string, alias: string | null) {
  return {
    mode: 'sample' as const,
    username,
    orgId: '00D0000000SCRATCHA',
    alias,
    devHubUsername: SAMPLE_DEV_HUB_USERNAME,
    expirationDate: '2026-05-11',
    operationId: null,
  }
}

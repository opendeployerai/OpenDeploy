import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createOrgRegistry, type OrgRegistry } from '../environments/registry'
import { OrgGatewayError } from '../salesforce/gateway'
import { createMemoryCancellationStore, SampleOrgGateway } from '../salesforce/sample-gateway'
import { resetSimulatedOrgsForTests } from '../salesforce/sample-orgs'
import { MemoryStorage } from '../storage/memory'
import type { SandboxCreateInput, SandboxRef } from './gateway'
import { SampleLifecycleGateway } from './sample-gateway'
import { createOrgLifecycleService, type CreateSandboxInput, type OrgLifecycleService } from './service'

const START = Date.parse('2026-05-04T12:00:00.000Z')
const PROD = 'sample-prod@opendeploy.sample'
const USER = { kind: 'user' } as const

/** The sample gateway, recording the sandbox commands it was asked to start. */
class RecordingGateway extends SampleLifecycleGateway {
  calls: string[] = []
  failCreate = false
  failRefresh = false
  failDelete = false

  override async listSandboxes(productionOrg: string) {
    this.calls.push(`list ${productionOrg}`)
    return super.listSandboxes(productionOrg)
  }

  override async startSandboxCreate(input: SandboxCreateInput): Promise<void> {
    this.calls.push(`create ${input.name}`)
    if (this.failCreate) {
      throw new OrgGatewayError({ kind: 'command_failed', name: 'LIMIT_EXCEEDED', message: 'No Developer sandbox licenses left.' })
    }
    return super.startSandboxCreate(input)
  }

  override async startSandboxRefresh(input: SandboxRef): Promise<void> {
    this.calls.push(`refresh ${input.name}`)
    if (this.failRefresh) {
      throw new OrgGatewayError({ kind: 'command_failed', name: 'RefreshFailed', message: 'Refresh interval not reached.' })
    }
    return super.startSandboxRefresh(input)
  }

  override async deleteSandbox(org: string): Promise<void> {
    this.calls.push(`delete ${org}`)
    if (this.failDelete) {
      throw new OrgGatewayError({ kind: 'command_failed', name: 'DeleteFailed', message: 'Salesforce refused the deletion.' })
    }
    return super.deleteSandbox(org)
  }
}

let clock: number
let dataDir: string
let storage: MemoryStorage
let gateway: RecordingGateway
let orgGateway: SampleOrgGateway
let registry: OrgRegistry
let tasks: Promise<void>[]
let service: OrgLifecycleService

beforeEach(async () => {
  resetSimulatedOrgsForTests()
  clock = START
  dataDir = await mkdtemp(path.join(tmpdir(), 'od-sandbox-'))
  storage = new MemoryStorage()
  tasks = []
  gateway = new RecordingGateway({ now: () => clock })
  orgGateway = new SampleOrgGateway({ now: () => clock, cancellations: createMemoryCancellationStore() })
  registry = createOrgRegistry({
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
    background: (task) => tasks.push(task),
  })
})

afterEach(async () => {
  resetSimulatedOrgsForTests()
  await rm(dataDir, { recursive: true, force: true })
})

function createInput(extra: Partial<CreateSandboxInput> = {}): CreateSandboxInput {
  return { productionOrg: 'sample-prod', name: 'Feat1', licenseType: 'DEVELOPER', confirmed: true, ...extra }
}

/** Creates a sandbox, lets it finish as the monitor would, and returns its username. */
async function readySandbox(name: string): Promise<string> {
  const created = await service.createSandbox(createInput({ name }))
  if (!created.ok) throw new Error(created.error.message)
  const { username } = await gateway.resumeSandbox({ productionOrg: PROD, name })
  // The monitor reads `sf org list` again after `resume`.
  await registry.listOrgs({ refresh: true })
  await storage.orgOperations.update(created.value.id, { status: 'succeeded' })
  return username
}

function saveEnvironment(username: string, label: string) {
  return storage.environments.create({ username, alias: null, label, orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
}

describe('listSandboxes', () => {
  it('lists the SandboxInfo records with their latest process (R10.1, R10.2)', async () => {
    const result = await service.listSandboxes('sample-prod')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.map((row) => [row.name, row.licenseType, row.status, row.copyProgress])).toEqual([
      ['Dev', 'DEVELOPER', 'Completed', 100],
      ['QA', 'DEVELOPER_PRO', 'Completed', 100],
      ['UAT', 'PARTIAL', 'Completed', 100],
      ['Hotfix', 'DEVELOPER', 'Completed', 100],
    ])
    expect(result.value[0].description).toBe('Sample Dev sandbox')
  })

  it('shows the authorized username and Environment of a sandbox', async () => {
    const username = await readySandbox('Feat1')
    const env = await saveEnvironment(username, 'Feature sandbox')
    // createSandbox stored the Sandbox_List read before the creation; mark it
    // stale so the next reads refresh it in the background (org-metadata-cache R2.2).
    await storage.orgDetails.markStale('sample', 'sandbox_list', PROD, null, new Date(clock).toISOString())
    await vi.waitFor(async () => {
      const result = await service.listSandboxes(PROD)
      const row = result.ok ? result.value.find((r) => r.name === 'Feat1') : null
      expect(row).toMatchObject({ username, environmentId: env.id, status: 'Completed' })
    })
  })

  it('stores the Sandbox_List and reuses it while it is fresh (org-metadata-cache R1.1, R2.1)', async () => {
    expect((await service.listSandboxes(PROD)).ok).toBe(true)
    expect((await service.listSandboxes(PROD)).ok).toBe(true)
    expect(gateway.calls.filter((call) => call.startsWith('list'))).toEqual([`list ${PROD}`])
    expect(await storage.orgDetails.get('sample', 'sandbox_list', PROD, '')).not.toBeNull()
  })

  it('requires a production org', async () => {
    const sandbox = await service.listSandboxes('sample-qa')
    expect(sandbox.ok ? null : sandbox.error.code).toBe('not_production_org')
    const unknown = await service.listSandboxes('nobody@example.com')
    expect(unknown.ok ? null : unknown.error.code).toBe('unknown_org')
    expect(gateway.calls).toEqual([])
  })
})

describe('createSandbox', () => {
  it('rejects invalid details before starting anything (R10.4, R10.5)', async () => {
    const cases: [Partial<CreateSandboxInput>, string, string?][] = [
      [{ name: '1abc' }, 'invalid_sandbox_name', 'format'],
      [{ name: 'TooLongName1' }, 'invalid_sandbox_name', 'format'],
      [{ name: 'qa' }, 'invalid_sandbox_name', 'duplicate'],
      [{ licenseType: 'HUGE' as never }, 'invalid_license_type'],
      [{ description: '-x' }, 'invalid_description', 'dash'],
      [{ alias: 'sample-qa' }, 'invalid_alias'],
      [{ sourceSandboxName: 'Missing' }, 'invalid_sandbox_name', 'source_not_found'],
      [{ saveAsEnvironment: { label: '' } }, 'invalid_label'],
      [{ confirmed: false }, 'confirmation_required'],
      [{ productionOrg: 'sample-qa' }, 'not_production_org'],
    ]
    for (const [extra, code, rule] of cases) {
      const result = await service.createSandbox(createInput(extra))
      expect(result.ok ? null : result.error.code).toBe(code)
      if (rule && !result.ok) expect(result.error.rule).toBe(rule)
    }
    expect(gateway.calls.filter((c) => c.startsWith('create'))).toEqual([])
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('starts the creation and stores the parameters the monitor needs (R10.6)', async () => {
    const result = await service.createSandbox(
      createInput({
        description: 'Feature work',
        alias: 'feat1',
        sourceSandboxName: 'qa',
        saveAsEnvironment: { label: 'Feature 1' },
      }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(gateway.calls).toContain('create Feat1')
    expect(result.value).toMatchObject({
      kind: 'sandbox_create',
      status: 'running',
      targetLabel: 'Feat1',
      parentOrg: PROD,
      jobRef: 'Feat1',
      actor: 'user',
      relatedKeys: [`org:${PROD}.feat1`],
      params: {
        productionOrg: PROD,
        name: 'Feat1',
        licenseType: 'DEVELOPER',
        description: 'Feature work',
        alias: 'feat1',
        sourceSandboxName: 'QA',
        saveAsLabel: 'Feature 1',
      },
    })
    expect(result.value.targetKey).toMatch(/^sandbox:.+:FEAT1$/)

    // The new name is now taken, ignoring case.
    const again = await service.createSandbox(createInput({ name: 'FEAT1' }))
    expect(again.ok ? null : again.error.code).toBe('invalid_sandbox_name')
  })

  it('fails the operation with the Salesforce message when the creation is rejected (R10.10)', async () => {
    gateway.failCreate = true
    const result = await service.createSandbox(createInput())
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('cli_error')
    expect(await storage.orgOperations.get(result.error.operationId ?? '')).toMatchObject({
      status: 'failed',
      errorMessage: 'No Developer sandbox licenses left.',
    })
  })
})

describe('refreshSandbox', () => {
  it('starts nothing when the typed name does not match exactly (R11.1, R11.9)', async () => {
    const listOrgs = vi.spyOn(orgGateway, 'listOrgs')
    for (const typedName of ['qa', 'QA ', '', 'Q A']) {
      const result = await service.refreshSandbox({ productionOrg: 'sample-prod', name: 'QA', typedName })
      expect(result.ok ? null : result.error.code).toBe('confirmation_mismatch')
      if (!result.ok) expect(result.error.message).toBe('Type QA exactly to confirm.')
    }
    expect(gateway.calls).toEqual([])
    expect(listOrgs).not.toHaveBeenCalled()
    expect(await storage.orgOperations.list('sample')).toEqual([])
  })

  it('starts the refresh and stores an Org_Operation (R11.2)', async () => {
    const username = await readySandbox('Feat1')
    const result = await service.refreshSandbox({ productionOrg: 'sample-prod', name: 'Feat1', typedName: 'Feat1' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(gateway.calls).toContain('refresh Feat1')
    expect(result.value).toMatchObject({
      kind: 'sandbox_refresh',
      status: 'running',
      jobRef: 'Feat1',
      parentOrg: PROD,
      relatedKeys: [`org:${username}`],
      params: { productionOrg: PROD, name: 'Feat1', username },
    })
  })

  it('refuses while an Org_Operation uses the sandbox and names it (R11.10)', async () => {
    const created = await service.createSandbox(createInput())
    expect(created.ok).toBe(true)
    const result = await service.refreshSandbox({ productionOrg: PROD, name: 'Feat1', typedName: 'Feat1' })
    expect(result).toMatchObject({ ok: false, error: { code: 'org_busy', blocker: { kind: 'operation', name: 'sandbox_create Feat1' } } })
    expect(gateway.calls.filter((c) => c.startsWith('refresh'))).toEqual([])
  })

  it('shows the Salesforce message when the refresh is rejected (R11.11)', async () => {
    gateway.failRefresh = true
    const result = await service.refreshSandbox({ productionOrg: PROD, name: 'QA', typedName: 'QA' })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toMatchObject({ code: 'cli_error', message: 'Refresh interval not reached.' })
    expect(await storage.orgOperations.get(result.error.operationId ?? '')).toMatchObject({ status: 'failed' })
  })
})

describe('deleteSandbox', () => {
  it('starts nothing when the typed name does not match exactly (R11.5, R11.9)', async () => {
    const username = await readySandbox('Feat1')
    const before = await storage.orgOperations.list('sample')
    gateway.calls = []
    const listOrgs = vi.spyOn(orgGateway, 'listOrgs')
    const result = await service.deleteSandbox({ productionOrg: PROD, name: 'Feat1', typedName: 'feat1' })
    expect(result.ok ? null : result.error.code).toBe('confirmation_mismatch')
    expect(gateway.calls).toEqual([])
    expect(listOrgs).not.toHaveBeenCalled()
    expect(await storage.orgOperations.list('sample')).toEqual(before)
    expect(username).toBe(`${PROD}.feat1`)
  })

  it('requires the sandbox to be authorized and returns a reconnect plan (R11.7)', async () => {
    const created = await service.createSandbox(createInput())
    if (!created.ok) throw new Error(created.error.message)
    await storage.orgOperations.update(created.value.id, { status: 'succeeded' })
    const result = await service.deleteSandbox({ productionOrg: PROD, name: 'Feat1', typedName: 'Feat1' })
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'sandbox_not_authorized',
        reconnect: { alias: `${PROD}.feat1`, loginType: 'sandbox', instanceUrl: 'https://test.salesforce.com' },
      },
    })
    expect(gateway.calls.filter((c) => c.startsWith('delete'))).toEqual([])
    expect((await storage.orgOperations.listActive('sample')).length).toBe(0)
  })

  it('deletes the sandbox in the background and removes its Environment (R11.6, R11.8)', async () => {
    const username = await readySandbox('Feat1')
    const env = await saveEnvironment(username, 'Feature sandbox')
    const result = await service.deleteSandbox({ productionOrg: 'sample-prod', name: 'Feat1', typedName: 'Feat1' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toMatchObject({
      kind: 'sandbox_delete',
      status: 'running',
      ownerId: 'owner-test:1',
      relatedKeys: [`org:${username}`],
      params: { name: 'Feat1', username },
    })
    await Promise.all(tasks)
    expect(gateway.calls).toContain(`delete ${username}`)
    expect(await storage.orgOperations.get(result.value.id)).toMatchObject({
      status: 'succeeded',
      result: { environmentId: env.id },
    })
    expect((await storage.environments.get(env.id))?.removedAt).not.toBeNull()
    const listed = await service.listSandboxes(PROD)
    expect(listed.ok && listed.value.map((row) => row.name)).not.toContain('Feat1')
  })

  it('refuses while a Test_Run uses the sandbox (R11.10)', async () => {
    const username = await readySandbox('Feat1')
    const tests = await service.startTests({ org: username, level: 'RunLocalTests' }, USER)
    if (!tests.ok) throw new Error(tests.error.message)
    const result = await service.deleteSandbox({ productionOrg: PROD, name: 'Feat1', typedName: 'Feat1' })
    expect(result).toMatchObject({ ok: false, error: { code: 'org_busy', blocker: { kind: 'operation', id: tests.value.id } } })
    expect(result.ok ? '' : result.error.message).toContain('test_run')
    expect(gateway.calls.filter((c) => c.startsWith('delete'))).toEqual([])
  })

  it('keeps the Environment and the Salesforce message when the deletion fails (R11.11)', async () => {
    const username = await readySandbox('Feat1')
    const env = await saveEnvironment(username, 'Feature sandbox')
    gateway.failDelete = true
    const result = await service.deleteSandbox({ productionOrg: PROD, name: 'Feat1', typedName: 'Feat1' })
    if (!result.ok) throw new Error(result.error.message)
    await Promise.all(tasks)
    expect(await storage.orgOperations.get(result.value.id)).toMatchObject({
      status: 'failed',
      errorMessage: 'Salesforce refused the deletion.',
    })
    expect((await storage.environments.get(env.id))?.removedAt).toBeNull()
  })
})

describe('stored Sandbox_List after sandbox changes (org-metadata-cache R9.4)', () => {
  const staleAt = async () => (await storage.orgDetails.get('sample', 'sandbox_list', PROD, ''))?.staleAt ?? null

  /** Stores a fresh Sandbox_List of the Production_Org. */
  async function freshList() {
    await storage.orgDetails.markStale('sample', 'sandbox_list', PROD, null, new Date(clock).toISOString())
    clock += 1_000
    expect((await service.listSandboxes(PROD)).ok).toBe(true)
    await vi.waitFor(async () => expect(await staleAt()).toBeNull())
  }

  it('marks the list stale when a creation starts', async () => {
    expect((await service.listSandboxes(PROD)).ok).toBe(true)
    expect(await staleAt()).toBeNull()
    expect((await service.createSandbox(createInput())).ok).toBe(true)
    expect(await staleAt()).not.toBeNull()
  })

  it('marks the list stale when a refresh starts and when a deletion finishes', async () => {
    const username = await readySandbox('Feat1')
    await freshList()
    expect((await service.refreshSandbox({ productionOrg: PROD, name: 'Feat1', typedName: 'Feat1' })).ok).toBe(true)
    expect(await staleAt()).not.toBeNull()

    const [refresh] = await storage.orgOperations.listActive('sample')
    await storage.orgOperations.update(refresh.id, { status: 'succeeded' })
    await freshList()
    const deleted = await service.deleteSandbox({ productionOrg: PROD, name: 'Feat1', typedName: 'Feat1' })
    expect(deleted.ok).toBe(true)
    await Promise.all(tasks)
    expect(gateway.calls).toContain(`delete ${username}`)
    expect(await staleAt()).not.toBeNull()
  })
})

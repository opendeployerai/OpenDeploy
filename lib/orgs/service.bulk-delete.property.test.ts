/**
 * Property 16: Bulk deletion reports every target.
 *
 * For all sets of deletion targets and any subset of injected gateway
 * failures, `deleteScratchOrgs` returns exactly one outcome per target, in
 * input order. An outcome is failed exactly for the targets whose gateway call
 * failed (or that were refused before any call). Environments and
 * Managed_Scratch_Org records change only for the targets that succeeded.
 *
 * **Validates: Requirements 7.4, 7.10**
 */

import { tmpdir } from 'node:os'
import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { createOrgRegistry } from '../environments/registry'
import { OrgGatewayError, type AuthorizedOrg } from '../salesforce/gateway'
import { createMemoryCancellationStore, SampleOrgGateway } from '../salesforce/sample-gateway'
import { putSimulatedOrg, resetSimulatedOrgsForTests, SAMPLE_DEV_HUB_USERNAME } from '../salesforce/sample-orgs'
import { MemoryStorage } from '../storage/memory'
import { SampleLifecycleGateway } from './sample-gateway'
import { createOrgLifecycleService } from './service'

const START = Date.parse('2026-05-04T12:00:00.000Z')
const USER = { kind: 'user' } as const
const TEAMMATE = 'teammate-scratch@opendeploy-scratch.sample'
const BUSY = 'busy@opendeploy-scratch.sample'

/** Authorized scratch orgs; the third has no alias. */
const SCRATCH = [
  { username: 'alpha@opendeploy-scratch.sample', alias: 'alpha' },
  { username: 'beta@opendeploy-scratch.sample', alias: 'beta' },
  { username: 'gamma@opendeploy-scratch.sample', alias: null },
] as const

type Kind = 'deletable' | 'unknown' | 'not_scratch' | 'busy'

/** Each candidate target, what it is, and the username it resolves to. */
const POOL: { target: string; kind: Kind; username: string | null }[] = [
  ...SCRATCH.map((org) => ({ target: org.username, kind: 'deletable' as const, username: org.username })),
  ...SCRATCH.flatMap((org) => (org.alias ? [{ target: org.alias, kind: 'deletable' as const, username: org.username }] : [])),
  { target: TEAMMATE, kind: 'deletable', username: TEAMMATE },
  { target: 'nobody@example.com', kind: 'unknown', username: null },
  { target: 'ghost', kind: 'unknown', username: null },
  { target: 'sample-qa', kind: 'not_scratch', username: null },
  { target: SAMPLE_DEV_HUB_USERNAME, kind: 'not_scratch', username: null },
  { target: BUSY, kind: 'busy', username: BUSY },
]

type Call = { org: string; failed: boolean }

/** The sample gateway, failing delete calls by a scripted plan and recording every call. */
class ScriptedGateway extends SampleLifecycleGateway {
  calls: Call[] = []
  constructor(
    private readonly failures: boolean[],
    now: () => number,
  ) {
    super({ now })
  }

  private async run(org: string, action: () => Promise<void>): Promise<void> {
    const inject = this.failures[this.calls.length % Math.max(this.failures.length, 1)] ?? false
    const call: Call = { org, failed: true }
    this.calls.push(call)
    if (inject) {
      throw new OrgGatewayError({ kind: 'command_failed', name: 'DeleteFailed', message: 'Injected delete failure.' })
    }
    await action()
    call.failed = false
  }

  override async deleteScratch(org: string): Promise<void> {
    return this.run(org, () => super.deleteScratch(org))
  }

  override async deleteActiveScratchOrgRecord(devHub: string, recordId: string): Promise<void> {
    return this.run(recordId, () => super.deleteActiveScratchOrgRecord(devHub, recordId))
  }
}

function scratchOrg(username: string, alias: string | null): AuthorizedOrg {
  return {
    username,
    alias,
    orgId: '00D0000000SCRATCHA',
    instanceUrl: null,
    isSandbox: false,
    isScratch: true,
    connectedStatus: 'Connected',
    isDevHub: false,
    isExpired: false,
    expirationDate: '2026-05-11',
  }
}

async function setup(failures: boolean[]) {
  resetSimulatedOrgsForTests()
  const now = () => START
  const storage = new MemoryStorage()
  const gateway = new ScriptedGateway(failures, now)
  const orgGateway = new SampleOrgGateway({ now, cancellations: createMemoryCancellationStore() })
  const registry = createOrgRegistry({
    storage: () => storage,
    gateway: async () => orgGateway,
    mode: () => 'sample',
    now,
  })
  const service = createOrgLifecycleService({
    gateway: async () => gateway,
    storage: () => storage,
    registry: () => registry,
    mode: () => 'sample',
    now,
    dataDir: () => tmpdir(),
    ownerId: () => 'owner-test:1',
  })

  await storage.devHubs.set('sample', SAMPLE_DEV_HUB_USERNAME)
  const environments = new Map<string, string>()
  for (const org of [...SCRATCH, { username: BUSY, alias: 'busy' }]) {
    putSimulatedOrg(scratchOrg(org.username, org.alias))
  }
  for (const username of [...SCRATCH.map((org) => org.username), BUSY, TEAMMATE]) {
    const env = await storage.environments.create({
      username,
      alias: null,
      label: `Env ${username}`,
      orgType: 'scratch',
      instanceUrl: null,
      mode: 'sample',
    })
    environments.set(username, env.id)
    await storage.managedScratchOrgs.create({
      mode: 'sample',
      username,
      orgId: '00D0000000SCRATCHA',
      alias: null,
      devHubUsername: SAMPLE_DEV_HUB_USERNAME,
      expirationDate: '2026-05-11',
      operationId: null,
    })
  }
  await storage.orgOperations.create({
    mode: 'sample',
    kind: 'push',
    status: 'running',
    targetKey: `org:${BUSY}`,
    targetLabel: 'busy',
    params: {},
    actor: 'user',
  })
  return { storage, gateway, service, environments }
}

afterEach(() => {
  resetSimulatedOrgsForTests()
})

describe('Property 16: Bulk deletion reports every target', () => {
  it('returns one outcome per target in order; failures match failed calls; state changes only on success', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...POOL), { maxLength: 10 }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 10 }),
        async (picks, failures) => {
          const { storage, gateway, service, environments } = await setup(failures)
          const targets = picks.map((pick) => pick.target)

          const result = await service.deleteScratchOrgs(targets, USER)
          expect(result.ok).toBe(true)
          if (!result.ok) return
          const outcomes = result.value

          // One outcome per target, in input order (R7.4); empty in, empty out.
          expect(outcomes.map((o) => o.target)).toEqual(targets)

          // Refused targets fail without a call; the rest reach the gateway once each, in order.
          let next = 0
          picks.forEach((pick, i) => {
            const outcome = outcomes[i]
            if (pick.kind === 'deletable') {
              const call = gateway.calls[next++]
              expect(call).toBeDefined()
              // Failed exactly when the gateway call failed (R7.10).
              expect(outcome.ok).toBe(!call.failed)
              expect(outcome.username?.toLowerCase()).toBe(pick.username)
            } else {
              expect(outcome.ok).toBe(false)
              if (!outcome.ok) {
                const code = { unknown: 'unknown_org', not_scratch: 'not_scratch_org', busy: 'org_busy' }[pick.kind]
                expect(outcome.error.code).toBe(code)
              }
            }
          })
          expect(gateway.calls).toHaveLength(next)

          // Environments and Managed_Scratch_Org records change only for orgs with a successful outcome.
          const succeeded = new Set(outcomes.flatMap((o) => (o.ok ? [o.username.toLowerCase()] : [])))
          const managed = await storage.managedScratchOrgs.list('sample')
          for (const [username, envId] of environments) {
            const removed = (await storage.environments.get(envId))?.removedAt ?? null
            expect(removed !== null, `environment of ${username}`).toBe(succeeded.has(username))
            const row = managed.find((m) => m.username === username)
            expect((row?.deletedAt ?? null) !== null, `managed row of ${username}`).toBe(succeeded.has(username))
          }
        },
      ),
      { numRuns: 100 },
    )
  })
})

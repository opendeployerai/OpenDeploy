/**
 * Property 10: Dev Hub designation.
 *
 * For all sequences of designate and clear actions over generated org lists,
 * where some orgs are Dev_Hubs and some are not, the stored designation after
 * each step equals the username from the most recent successful designation,
 * or null after a clear. A designation of a non-Dev_Hub org is rejected with
 * `not_dev_hub` and leaves the stored designation unchanged.
 *
 * **Validates: Requirements 3.3, 3.4**
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createOrgRegistry } from '../environments/registry'
import type { AuthorizedOrg, OrgGateway } from '../salesforce/gateway'
import { MemoryStorage } from '../storage/memory'
import type { OrgSourceMode } from '../storage/types'
import type { OrgLifecycleGateway } from './gateway'
import { SampleLifecycleGateway } from './sample-gateway'
import { createOrgLifecycleService } from './service'

const NOW = Date.parse('2026-05-04T12:00:00.000Z')

/** Lifecycle gateway methods a designation may use: reads of the Dev Hub only, never `sf config set` (R3.5). */
const READ_ONLY_LIFECYCLE_CALLS = new Set(['readQuota', 'listActiveScratchOrgs'])

/** Wraps an object so every method call is recorded by name. */
function recording<T extends object>(target: T, calls: string[]): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        calls.push(String(prop))
        return (value as (...a: unknown[]) => unknown).apply(obj, args)
      }
    },
  })
}

function toOrg(index: number, alias: string | null, isDevHub: boolean): AuthorizedOrg {
  return {
    username: `user${index}@example.com`,
    alias,
    orgId: `00D${String(index).padStart(12, '0')}AAA`,
    instanceUrl: null,
    isSandbox: false,
    isScratch: false,
    connectedStatus: 'Connected',
    isDevHub,
    isExpired: false,
    expirationDate: null,
  }
}

/** 1 to 6 orgs with unique usernames, random Dev Hub flags, and optional unique aliases. */
const orgListArb = fc
  .array(fc.record({ isDevHub: fc.boolean(), hasAlias: fc.boolean() }), { minLength: 1, maxLength: 6 })
  .map((specs) => specs.map((spec, i) => toOrg(i, spec.hasAlias ? `alias${i}` : null, spec.isDevHub)))

type Action =
  | { kind: 'designate'; index: number; byAlias: boolean }
  | { kind: 'designate_unknown'; name: string }
  | { kind: 'clear' }

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant('designate' as const), index: fc.nat(), byAlias: fc.boolean() }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('designate_unknown' as const),
      name: fc.constantFrom('nobody@example.com', 'ghost', ''),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('clear' as const) }) },
)

const modeArb = fc.constantFrom<OrgSourceMode>('sample', 'cli')

describe('Property 10: Dev Hub designation', () => {
  it('stores the most recent successful designation and rejects unknown or non-Dev_Hub orgs without changing it', async () => {
    await fc.assert(
      fc.asyncProperty(
        orgListArb,
        fc.array(actionArb, { minLength: 1, maxLength: 12 }),
        modeArb,
        async (orgs, actions, mode) => {
          const storage = new MemoryStorage()
          const otherMode: OrgSourceMode = mode === 'sample' ? 'cli' : 'sample'
          // A designation in the other mode must never be touched (per mode, R15.3).
          await storage.devHubs.set(otherMode, 'other-mode-hub@example.com')

          const orgGatewayCalls: string[] = []
          const lifecycleCalls: string[] = []
          const orgGateway = recording(
            { mode, listOrgs: async () => orgs.map((org) => ({ ...org })) } as unknown as OrgGateway,
            orgGatewayCalls,
          )
          const lifecycle = recording<OrgLifecycleGateway>(new SampleLifecycleGateway({ now: () => NOW }), lifecycleCalls)
          const registry = createOrgRegistry({
            storage: () => storage,
            gateway: async () => orgGateway,
            mode: () => mode,
            now: () => NOW,
          })
          const service = createOrgLifecycleService({
            gateway: async () => lifecycle,
            storage: () => storage,
            registry: () => registry,
            mode: () => mode,
            now: () => NOW,
          })

          let expected: string | null = null
          for (const action of actions) {
            if (action.kind === 'clear') {
              await service.clearDevHub()
              expected = null
            } else if (action.kind === 'designate_unknown') {
              const result = await service.designateDevHub(action.name)
              expect(result.ok).toBe(false)
              if (!result.ok) expect(result.error.code).toBe('unknown_org')
            } else {
              const org = orgs[action.index % orgs.length]
              const input = action.byAlias && org.alias ? org.alias : org.username
              const result = await service.designateDevHub(input)
              if (org.isDevHub) {
                expect(result.ok).toBe(true)
                if (result.ok) expect(result.value.designation?.username).toBe(org.username)
                expected = org.username
              } else {
                expect(result.ok).toBe(false)
                if (!result.ok) expect(result.error.code).toBe('not_dev_hub')
              }
            }
            expect((await storage.devHubs.get(mode))?.username ?? null).toBe(expected)
            expect((await storage.devHubs.get(otherMode))?.username).toBe('other-mode-hub@example.com')
          }

          // Only `sf org list` and Dev Hub reads ran; nothing set `target-dev-hub` (R3.5).
          expect(orgGatewayCalls.every((name) => name === 'listOrgs')).toBe(true)
          expect(lifecycleCalls.filter((name) => !READ_ONLY_LIFECYCLE_CALLS.has(name))).toEqual([])
        },
      ),
      { numRuns: 150 },
    )
  })
})

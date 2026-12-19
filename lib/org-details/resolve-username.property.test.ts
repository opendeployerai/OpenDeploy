import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { UnknownOrgError } from '../salesforce/args'
import type { AuthorizedOrg } from '../salesforce/gateway'
import { MemoryOrgDetailStore } from '../storage/memory-org-details'
import { createOrgDetailService } from './service'

// Feature: org-metadata-cache, Property 11
// Unknown org refreshes once: for any stored Org_List and any org name,
// resolving the name runs no Org_List load when the name is a username or
// alias in the list, and exactly one Refresh when it is not, after which it
// resolves or reports the org as unknown.
// **Validates: Requirements 8.4**

const T0 = Date.parse('2026-01-01T00:00:00.000Z')

/**
 * Each token names one org: username `<token>@u.test`, optional alias
 * `al-<token>`. Absent names start with `missing-`, so they never equal a
 * username or alias. Tokens are unique, so every name matches at most one org.
 */
const token = fc.stringMatching(/^[a-z0-9]{1,8}$/)

type Membership = 'none' | 'stored' | 'refreshed' | 'both'

const orgSpec = fc.record({
  hasAlias: fc.boolean(),
  membership: fc.constantFrom<Membership>('none', 'stored', 'refreshed', 'both'),
})

const scenario = fc
  .uniqueArray(token, { minLength: 1, maxLength: 10 })
  .chain((tokens) =>
    fc.record({
      orgs: fc.tuple(...tokens.map((t) => orgSpec.map((spec) => ({ token: t, ...spec })))),
      storedPresent: fc.boolean(),
      target: fc.oneof(
        fc.record({ token: fc.constantFrom(...tokens), form: fc.constantFrom('username' as const, 'alias' as const) }),
        token.map((t) => ({ absent: `missing-${t}` })),
      ),
    }),
  )

function org(t: string, hasAlias: boolean): AuthorizedOrg {
  return {
    username: `${t}@u.test`,
    alias: hasAlias ? `al-${t}` : null,
    orgId: null,
    instanceUrl: null,
    isSandbox: false,
    isScratch: false,
    connectedStatus: 'Connected',
    isDevHub: false,
    isExpired: false,
    expirationDate: null,
  }
}

function lookup(name: string, orgs: readonly AuthorizedOrg[]): string | null {
  return orgs.find((o) => o.username === name || o.alias === name)?.username ?? null
}

describe('Property 11: Unknown org refreshes once', () => {
  it('loads the Org_List only when the name is not in the stored list, and then exactly once', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ orgs, storedPresent, target }) => {
        const store = new MemoryOrgDetailStore().orgDetails
        const service = createOrgDetailService({
          store,
          now: () => new Date(T0),
          mode: () => 'cli',
          sleep: async () => undefined,
        })

        const stored = orgs.filter((o) => o.membership === 'stored' || o.membership === 'both').map((o) => org(o.token, o.hasAlias))
        const refreshed = orgs
          .filter((o) => o.membership === 'refreshed' || o.membership === 'both')
          .map((o) => org(o.token, o.hasAlias))
        if (storedPresent) await service.get('org_list', '', '', async () => stored)

        const spec = orgs.find((o) => 'token' in target && o.token === target.token)
        const name =
          'absent' in target
            ? target.absent
            : target.form === 'alias' && spec?.hasAlias
              ? `al-${target.token}`
              : `${target.token}@u.test`

        let calls = 0
        const load = async () => {
          calls++
          return refreshed
        }

        const inStored = storedPresent ? lookup(name, stored) : null
        const inRefreshed = lookup(name, refreshed)

        const outcome = await service.resolveUsername(name, load).then(
          (username) => ({ ok: true as const, username }),
          (error: unknown) => ({ ok: false as const, error }),
        )

        if (inStored !== null) {
          expect(calls).toBe(0)
          expect(outcome).toEqual({ ok: true, username: inStored })
        } else {
          expect(calls).toBe(1)
          if (inRefreshed !== null) {
            expect(outcome).toEqual({ ok: true, username: inRefreshed })
          } else {
            expect(outcome.ok).toBe(false)
            expect(!outcome.ok && outcome.error).toBeInstanceOf(UnknownOrgError)
          }
        }
      }),
      { numRuns: 200 },
    )
  })
})

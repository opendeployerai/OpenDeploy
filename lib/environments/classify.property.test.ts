// Feature: salesforce-cli-integration, Property 10: Org type comes only from CLI flags
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import type { AuthorizedOrg, OrgGateway } from '../salesforce'
import type { OrgType } from '../storage'
import { MemoryStorage } from '../storage/memory'
import { classifyOrg, createOrgRegistry } from './registry'

/**
 * **Validates: Requirements 6.4**
 *
 * The org type is scratch when `isScratch` is true, otherwise sandbox when
 * `isSandbox` is true, otherwise production. Alias, username, and label text
 * never change it, even when they contain words like "prod" or "sandbox".
 */

const misleadingWord = fc.constantFrom(
  'prod',
  'production',
  'PROD',
  'sandbox',
  'Sandbox',
  'scratch',
  'SCRATCH',
  'dev',
  'uat',
  'test',
)

/** Text that often contains words suggesting an org type. */
const misleadingText = fc.oneof(
  fc.string({ maxLength: 20 }),
  fc
    .tuple(fc.string({ maxLength: 6 }), misleadingWord, fc.string({ maxLength: 6 }))
    .map(([a, w, b]) => `${a}${w}${b}`),
)

/** A flag the CLI may report as true, false, or leave out. */
const flag = fc.option(fc.boolean(), { nil: undefined })

function expectedType(flags: { isScratch?: boolean; isSandbox?: boolean }): OrgType {
  if (flags.isScratch === true) return 'scratch'
  if (flags.isSandbox === true) return 'sandbox'
  return 'production'
}

describe('Property 10: Org type comes only from CLI flags', () => {
  it('classifyOrg follows the flags and ignores alias and username', () => {
    fc.assert(
      fc.property(flag, flag, misleadingText, misleadingText, misleadingText, misleadingText, (isScratch, isSandbox, alias1, user1, alias2, user2) => {
        const flags = { isScratch, isSandbox }
        const a = classifyOrg({ ...flags, alias: alias1, username: user1 } as Parameters<typeof classifyOrg>[0])
        const b = classifyOrg({ ...flags, alias: alias2, username: user2 } as Parameters<typeof classifyOrg>[0])
        expect(a).toBe(expectedType(flags))
        expect(b).toBe(a)
      }),
      { numRuns: 200 },
    )
  })

  it('save stores the type from the flags whatever the label, alias, and username', async () => {
    const labelText = misleadingText
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 40)
    const usernameText = misleadingText.map((s) => `${s}@example.com`)

    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.option(misleadingText, { nil: null }),
        usernameText,
        labelText,
        async (isScratch, isSandbox, alias, username, label) => {
          const org: AuthorizedOrg = {
            username,
            alias,
            orgId: '00D000000000001',
            instanceUrl: 'https://example.my.salesforce.com',
            isSandbox,
            isScratch,
            connectedStatus: 'Connected',
            isDevHub: false,
            isExpired: false,
            expirationDate: null,
          }
          const gateway = {
            mode: 'cli' as const,
            async listOrgs() {
              return [{ ...org }]
            },
          }
          const storage = new MemoryStorage()
          const registry = createOrgRegistry({
            storage: () => storage,
            gateway: async () => gateway as unknown as OrgGateway,
            mode: () => 'cli',
            now: () => 0,
          })

          const result = await registry.save({ username, label })
          expect(result.ok).toBe(true)
          if (!result.ok) return
          expect(result.value.orgType).toBe(expectedType({ isScratch, isSandbox }))
        },
      ),
      { numRuns: 100 },
    )
  })
})

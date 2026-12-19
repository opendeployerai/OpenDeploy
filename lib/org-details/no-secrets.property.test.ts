import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { parseOrgList } from '../salesforce/cli-gateway'
import type { AuthorizedOrg } from '../salesforce/gateway'
import { codecFor } from './kinds'

// Feature: org-metadata-cache, Property 5
// No secrets are stored: for any `sf org list` result whose entries carry
// access tokens, refresh tokens, passwords, or unknown extra fields, the
// stored Org_List payload contains none of those fields or their values.
// **Validates: Requirements 1.6**

/**
 * Benign values use lowercase letters, digits, and a few URL characters only.
 * Secret values start with `SECRET` and use uppercase letters and digits, so a
 * secret can never appear inside benign output by accident. Unknown keys start
 * with `extra` followed by uppercase letters, which no `AuthorizedOrg` key or
 * benign value contains.
 */
const ORG_FIELDS = [
  'username',
  'alias',
  'orgId',
  'instanceUrl',
  'isSandbox',
  'isScratch',
  'connectedStatus',
  'isDevHub',
  'isExpired',
  'expirationDate',
].sort()
/** The optional `AuthorizedOrg` field, present when the CLI reports it. */
const OPTIONAL_FIELD = 'instanceApiVersion'

const GROUPS = ['nonScratchOrgs', 'devHubs', 'sandboxes', 'scratchOrgs', 'other'] as const

const SECRET_NAMES = ['accessToken', 'refreshToken', 'password', 'sfdxAuthUrl', 'clientSecret', 'authCode']

const word = fc.stringMatching(/^[a-z0-9]{1,8}$/)
const secretValue = fc.stringMatching(/^[A-Z0-9]{16,30}$/).map((s) => `SECRET${s}`)
const secretKey = fc.mixedCase(fc.constantFrom(...SECRET_NAMES))
const unknownKey = fc.stringMatching(/^[A-Z]{1,6}$/).map((s) => `extra${s}`)

/** A value placed under a secret or unknown key: a token, or a token nested in an object or array. */
const leakedValue = secretValue.chain((token) =>
  fc.constantFrom<unknown>(token, { nested: token }, [token], { deep: { list: [token] } }).map((value) => ({
    value,
    token,
  })),
)

const benignEntry = fc.record(
  {
    username: word.map((w) => `${w}@example.com`),
    alias: word,
    orgId: word.map((w) => `00d${w}`),
    instanceUrl: word.map((w) => `https://${w}.my.salesforce.com`),
    isSandbox: fc.boolean(),
    isScratch: fc.boolean(),
    isDevHub: fc.boolean(),
    isExpired: fc.boolean(),
    connectedStatus: fc.constantFrom('Connected', 'RefreshTokenAuthError'),
    status: fc.constantFrom('Active', 'Expired', 'Deleted'),
    expirationDate: fc.constantFrom('2026-01-01', '2030-12-31'),
    instanceApiVersion: fc.constantFrom('58.0', '62.0', '64.0'),
  },
  { requiredKeys: ['username'] },
)

/** One raw `sf org list` entry with its leaked keys and the secret tokens it carries. */
const leakyEntry = fc
  .tuple(
    benignEntry,
    fc.uniqueArray(fc.tuple(fc.oneof(secretKey, unknownKey), leakedValue), {
      minLength: 1,
      maxLength: 5,
      selector: ([key]) => key.toLowerCase(),
    }),
  )
  .map(([entry, leaks]) => ({
    raw: { ...entry, ...Object.fromEntries(leaks.map(([key, { value }]) => [key, value])) },
    keys: leaks.map(([key]) => key),
    tokens: leaks.map(([, { token }]) => token),
  }))

/** A whole `sf org list` result: entries spread across the CLI's groups. */
const orgListResult = fc
  .array(fc.tuple(fc.constantFrom(...GROUPS), leakyEntry), { minLength: 1, maxLength: 8 })
  .map((placed) => {
    const result: Record<string, unknown[]> = Object.fromEntries(GROUPS.map((g) => [g, []]))
    for (const [group, entry] of placed) result[group].push(entry.raw)
    return {
      result,
      keys: placed.flatMap(([, e]) => e.keys),
      tokens: placed.flatMap(([, e]) => e.tokens),
    }
  })

/** The JSON that would be written to the Detail_Store for an Org_List. */
function storedPayload(orgs: AuthorizedOrg[]): string {
  const codec = codecFor('org_list')
  return JSON.stringify(codec.sanitize(orgs))
}

function expectNoLeaks(payload: string, keys: string[], tokens: string[]): void {
  const stored = JSON.parse(payload) as Record<string, unknown>[]
  expect(codecFor('org_list').schema.safeParse(stored).success).toBe(true)
  for (const org of stored) {
    // `instanceApiVersion` is the one optional field; when kept it is a plain API version.
    expect(Object.keys(org).filter((key) => key !== OPTIONAL_FIELD).sort()).toEqual(ORG_FIELDS)
    if (OPTIONAL_FIELD in org) expect(org[OPTIONAL_FIELD]).toMatch(/^[0-9]+\.[0-9]$/)
  }
  const lower = payload.toLowerCase()
  for (const key of keys) expect(lower).not.toContain(`"${key.toLowerCase()}":`)
  expect(payload).not.toContain('SECRET')
  for (const token of tokens) expect(payload).not.toContain(token)
}

describe('Property 5: No secrets are stored (R1.6)', () => {
  it('the stored Org_List from a parsed `sf org list` result has no secret or unknown fields', () => {
    fc.assert(
      fc.property(orgListResult, ({ result, keys, tokens }) => {
        expectNoLeaks(storedPayload(parseOrgList(result)), keys, tokens)
      }),
      { numRuns: 200 },
    )
  })

  it('sanitize drops leaked fields even if a parser passed them through', () => {
    fc.assert(
      fc.property(orgListResult, ({ result, keys, tokens }) => {
        // Simulates a future parser that copies every raw field onto the org.
        const raws = GROUPS.flatMap((g) => result[g]) as Record<string, unknown>[]
        const parsed = parseOrgList(result)
        const leaky = parsed.map((org) => ({ ...raws.find((r) => r.username === org.username), ...org }))
        expectNoLeaks(storedPayload(leaky as AuthorizedOrg[]), keys, tokens)
      }),
      { numRuns: 200 },
    )
  })
})

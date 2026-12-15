// Feature: org-lifecycle-management, Property 9: Reconnect plan
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { OrgType } from '../storage/types'
import { LOGIN_URLS } from './args'
import { reconnectPlan } from './login'
import { CUSTOM_DOMAIN_SUFFIXES, validateCustomDomain } from './validate'

const RUNS = { numRuns: 200 }

const orgType = fc.constantFrom<OrgType>('production', 'sandbox', 'scratch')

const username = fc
  .tuple(fc.stringMatching(/^[a-z0-9._-]{1,20}$/), fc.stringMatching(/^[a-z0-9]{1,10}\.[a-z]{2,5}$/))
  .map(([user, domain]) => `${user}@${domain}`)

/** null, empty, or any non-empty string (including whitespace and odd characters). */
const alias = fc.oneof(fc.constant(null), fc.constant(''), fc.string({ minLength: 1, maxLength: 30 }))

const label = fc.stringMatching(/^[a-zA-Z0-9-]{1,12}$/)

/** Stored My Domain URLs that `validateCustomDomain` accepts. */
const validUrl = fc
  .tuple(fc.array(label, { minLength: 1, maxLength: 3 }), fc.constantFrom(...CUSTOM_DOMAIN_SUFFIXES), fc.boolean())
  .map(([labels, suffix, slash]) => `https://${labels.join('.')}${suffix}${slash ? '/' : ''}`)

/** Stored URLs that `validateCustomDomain` rejects. */
const invalidUrl = fc
  .oneof(
    fc.string({ maxLength: 40 }),
    validUrl.map((u) => u.replace('https://', 'http://')),
    validUrl.map((u) => `${u.replace(/\/$/, '')}/path`),
    validUrl.map((u) => `${u.replace(/\/$/, '')}?q=1`),
    validUrl.map((u) => `${u.replace(/\/$/, '')}#frag`),
    validUrl.map((u) => u.replace('https://', 'https://user:pw@')),
    label.map((l) => `https://${l}.example.com`),
    fc.constant('https://salesforce.com'),
  )
  .filter((u) => !validateCustomDomain(u).ok)

function expectedAlias(a: string | null, user: string): string {
  return a !== null && a !== '' ? a : user
}

describe('Property 9: Reconnect plan', () => {
  /** **Validates: Requirements 2.2, 2.5** */
  it('uses a valid stored instance URL as a custom login, for every org type', () => {
    fc.assert(
      fc.property(alias, username, orgType, validUrl, (a, user, type, url) => {
        expect(validateCustomDomain(url).ok).toBe(true)
        const plan = reconnectPlan({ alias: a, username: user, orgType: type, instanceUrl: url })
        expect(plan).toEqual({ alias: expectedAlias(a, user), loginType: 'custom', instanceUrl: url })
      }),
      RUNS,
    )
  })

  /** **Validates: Requirements 2.2, 2.3, 2.4** */
  it('falls back to the sandbox or production URL when no valid instance URL is stored', () => {
    fc.assert(
      fc.property(alias, username, orgType, fc.oneof(fc.constant(null), invalidUrl), (a, user, type, url) => {
        const plan = reconnectPlan({ alias: a, username: user, orgType: type, instanceUrl: url })
        const expected =
          type === 'sandbox'
            ? { loginType: 'sandbox', instanceUrl: LOGIN_URLS.sandbox }
            : { loginType: 'production', instanceUrl: LOGIN_URLS.production }
        expect(plan).toEqual({ alias: expectedAlias(a, user), ...expected })
      }),
      RUNS,
    )
  })

  it('examples: alias choice and URL selection', () => {
    const user = 'admin@acme.com'
    expect(reconnectPlan({ alias: null, username: user, orgType: 'sandbox', instanceUrl: null })).toEqual({
      alias: user,
      loginType: 'sandbox',
      instanceUrl: 'https://test.salesforce.com',
    })
    expect(reconnectPlan({ alias: '', username: user, orgType: 'scratch', instanceUrl: null })).toEqual({
      alias: user,
      loginType: 'production',
      instanceUrl: 'https://login.salesforce.com',
    })
    expect(
      reconnectPlan({ alias: 'uat', username: user, orgType: 'production', instanceUrl: 'https://acme--uat.sandbox.my.salesforce.com' }),
    ).toEqual({ alias: 'uat', loginType: 'custom', instanceUrl: 'https://acme--uat.sandbox.my.salesforce.com' })
    expect(
      reconnectPlan({ alias: 'uat', username: user, orgType: 'sandbox', instanceUrl: 'https://evil.example.com' }),
    ).toEqual({ alias: 'uat', loginType: 'sandbox', instanceUrl: 'https://test.salesforce.com' })
  })
})

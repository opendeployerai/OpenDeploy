/**
 * Feature: org-lifecycle-management, Property 2: Custom domain validation
 *
 * **Property 2: Custom domain validation**
 * For all generated URL strings, including ones with an `http` scheme, user
 * info, queries, fragments, paths, IP hosts, and hosts that end in or merely
 * contain the allowed suffixes, `validateCustomDomain` accepts the string if
 * and only if the scheme is `https`, user info, query, and fragment are empty,
 * the path is empty or `/`, and the hostname ends in `.salesforce.com`,
 * `.force.com`, or `.salesforce.mil` with at least one label before it.
 *
 * **Validates: Requirements 1.6**
 *
 * URLs are built from generated parts, and the expected result comes from the
 * parts, not from re-parsing the string. Ports are allowed; on success the
 * value is the normalized `URL.origin` (lowercase host, default port 443
 * dropped). On rejection the rule is the first broken rule in the validator's
 * check order.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { validateCustomDomain, type CustomDomainRule } from './validate'

const SUFFIXES = ['salesforce.com', 'force.com', 'salesforce.mil'] as const

/** Randomly upper-cases letters so host and scheme case folding is covered. */
const mixedCase = (s: string) =>
  fc
    .array(fc.boolean(), { minLength: s.length, maxLength: s.length })
    .map((flags) => [...s].map((c, i) => (flags[i] ? c.toUpperCase() : c)).join(''))

// DNS-style label. `xn--` labels are excluded because invalid punycode makes
// the URL parser throw, which is a different case from the one tested here.
const label = fc
  .stringMatching(/^[A-Za-z0-9]([A-Za-z0-9-]{0,10}[A-Za-z0-9])?$/)
  .filter((l) => !/^xn--/i.test(l))
const labels = fc.array(label, { minLength: 1, maxLength: 3 }).map((ls) => ls.join('.'))
const suffix = fc.constantFrom(...SUFFIXES).chain(mixedCase)

type Host = { host: string; allowed: boolean }

const hostArb: fc.Arbitrary<Host> = fc.oneof(
  // Allowed: at least one label before an allowed suffix.
  fc.tuple(labels, suffix).map(([p, s]) => ({ host: `${p}.${s}`, allowed: true })),
  // The suffix alone, with no label before it.
  suffix.map((s) => ({ host: s, allowed: false })),
  // Glued to the suffix without a dot: `evilsalesforce.com`.
  fc.tuple(label, suffix).map(([p, s]) => ({ host: `${p}${s}`, allowed: false })),
  // Merely contains an allowed suffix: `acme.salesforce.com.evil.com`.
  fc
    .tuple(labels, suffix, fc.constantFrom('evil.com', 'example.org', 'com', 'salesforce.co'))
    .map(([p, s, t]) => ({ host: `${p}.${s}.${t}`, allowed: false })),
  // Unrelated or look-alike domains.
  fc
    .tuple(labels, fc.constantFrom('example.com', 'salesforce.co', 'force.co', 'salesforce.mi', 'forcecom.net'))
    .map(([p, t]) => ({ host: `${p}.${t}`, allowed: false })),
  // IP hosts.
  fc.ipV4().map((ip) => ({ host: ip, allowed: false })),
  fc.constantFrom('[::1]', '[2001:db8::1]').map((ip) => ({ host: ip, allowed: false })),
)

const alnum = fc.stringMatching(/^[A-Za-z0-9]{1,8}$/)

const schemeArb = fc.oneof(
  fc.constant('https').chain(mixedCase),
  fc.constantFrom('http', 'HTTP', 'ftp', 'wss', 'ws'),
)
const userInfoArb = fc.oneof(
  { weight: 3, arbitrary: fc.constant('') },
  { weight: 1, arbitrary: alnum.map((u) => `${u}@`) },
  { weight: 1, arbitrary: fc.tuple(alnum, alnum).map(([u, p]) => `${u}:${p}@`) },
  { weight: 1, arbitrary: alnum.map((p) => `:${p}@`) },
)
const portArb = fc.option(fc.integer({ min: 0, max: 65535 }), { nil: undefined })
const pathArb = fc.oneof(
  { weight: 2, arbitrary: fc.constantFrom('', '/') },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.array(alnum, { minLength: 1, maxLength: 3 }), fc.boolean())
      .map(([segs, slash]) => `/${segs.join('/')}${slash ? '/' : ''}`),
  },
)
const queryArb = fc.oneof(
  { weight: 3, arbitrary: fc.constant('') },
  { weight: 1, arbitrary: fc.tuple(alnum, alnum).map(([k, v]) => `?${k}=${v}`) },
)
const fragmentArb = fc.oneof(
  { weight: 3, arbitrary: fc.constant('') },
  { weight: 1, arbitrary: alnum.map((f) => `#${f}`) },
)

describe('Property 2: Custom domain validation', () => {
  it('accepts exactly bare https origins on allowed Salesforce hosts', () => {
    fc.assert(
      fc.property(
        schemeArb,
        userInfoArb,
        hostArb,
        portArb,
        pathArb,
        queryArb,
        fragmentArb,
        (scheme, userInfo, { host, allowed }, port, path, query, fragment) => {
          const portPart = port === undefined ? '' : `:${port}`
          const url = `${scheme}://${userInfo}${host}${portPart}${path}${query}${fragment}`

          // First broken rule, in the validator's check order.
          const broken: CustomDomainRule[] = []
          if (scheme.toLowerCase() !== 'https') broken.push('https')
          if (userInfo !== '') broken.push('credentials')
          if (query !== '') broken.push('query')
          if (fragment !== '') broken.push('fragment')
          if (path !== '' && path !== '/') broken.push('path')
          if (!allowed) broken.push('host')

          const result = validateCustomDomain(url)
          if (broken.length === 0) {
            const shownPort = port === undefined || port === 443 ? '' : `:${port}`
            expect(result).toEqual({ ok: true, value: `https://${host.toLowerCase()}${shownPort}` })
          } else {
            expect(result.ok).toBe(false)
            if (!result.ok) {
              expect(result.rule).toBe(broken[0])
              expect(result.message.length).toBeGreaterThan(0)
            }
          }
        },
      ),
      { numRuns: 300 },
    )
  })

  it('never throws on arbitrary strings, and an accepted value validates to itself', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.webUrl({ withQueryParameters: true, withFragments: true })), (s) => {
        const result = validateCustomDomain(s)
        if (result.ok) {
          expect(validateCustomDomain(result.value)).toEqual(result)
        }
      }),
      { numRuns: 200 },
    )
  })
})

// Feature: desktop-and-npm-distribution, Property 1: Bundle inclusion filter excludes forbidden paths
// **Validates: Requirements 1.4, 2.3**
//
// Random relative paths are built from ordinary segments with one forbidden
// pattern spliced in (a `.env*` segment, a test file name, a `.next/cache`
// pair, or an `.opendeploy` segment) at a random depth, and joined with a
// random mix of `/` and `\` separators. Every such path must be excluded.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { includeInServerBundle } from './bundle-filter.mjs'

const segmentArb = fc.stringMatching(/^[a-zA-Z0-9_-]{1,10}$/)
const segmentsArb = fc.array(segmentArb, { maxLength: 4 })
const extArb = fc.constantFrom('ts', 'tsx', 'js', 'mjs', 'cjs', 'mts')

type Forbidden = { kind: string; segments: string[]; last: boolean }

/** `.env`, `.env.local`, `.env.production.local`, `.envrc`, ... */
const envArb: fc.Arbitrary<Forbidden> = fc
  .stringMatching(/^[a-zA-Z0-9._-]{0,12}$/)
  .map((suffix) => ({ kind: 'env', segments: [`.env${suffix}`], last: false }))

/** `route.test.ts`, `x.property.test.ts`, `y.spec.js`, `z.next.integration.test.ts`. */
const testFileArb: fc.Arbitrary<Forbidden> = fc
  .tuple(
    segmentArb,
    fc.array(fc.constantFrom('property', 'routes', 'next', 'integration', 'e2e', 'unexpected'), { maxLength: 2 }),
    fc.constantFrom('test', 'spec'),
    extArb,
  )
  .map(([base, middle, kind, ext]) => ({
    kind: 'test-file',
    segments: [[base, ...middle, kind, ext].join('.')],
    last: true,
  }))

const nextCacheArb: fc.Arbitrary<Forbidden> = fc.constant({
  kind: 'next-cache',
  segments: ['.next', 'cache'],
  last: false,
})

const opendeployArb: fc.Arbitrary<Forbidden> = fc.constant({
  kind: 'opendeploy',
  segments: ['.opendeploy'],
  last: false,
})

const forbiddenArb = fc.oneof(envArb, testFileArb, nextCacheArb, opendeployArb)

/** Joins segments with a random `/` or `\` between each pair, optionally prefixed by `./` or `.\`. */
function joinArb(segments: string[]): fc.Arbitrary<string> {
  return fc
    .tuple(
      fc.array(fc.constantFrom('/', '\\'), {
        minLength: Math.max(segments.length - 1, 0),
        maxLength: Math.max(segments.length - 1, 0),
      }),
      fc.constantFrom('', './', '.\\'),
    )
    .map(([seps, prefix]) => prefix + segments.reduce((acc, seg, i) => (i === 0 ? seg : acc + seps[i - 1] + seg), ''))
}

const forbiddenPathArb = fc
  .tuple(segmentsArb, forbiddenArb, segmentsArb)
  .chain(([before, forbidden, after]) => {
    // Test files must be the file name; other patterns may sit at any depth.
    const segments = forbidden.last ? [...before, ...forbidden.segments] : [...before, ...forbidden.segments, ...after]
    return joinArb(segments).map((path) => ({ kind: forbidden.kind, path }))
  })

describe('Property 1: bundle inclusion filter excludes forbidden paths', () => {
  it('returns false for every path containing a forbidden pattern', () => {
    fc.assert(
      fc.property(forbiddenPathArb, ({ path }) => {
        expect(includeInServerBundle(path)).toBe(false)
      }),
      { numRuns: 300 },
    )
  })

  it('returns false inside node_modules and .next too', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('node_modules', '.next/server'),
        forbiddenPathArb,
        fc.constantFrom('/', '\\'),
        (root, { path }, sep) => {
          expect(includeInServerBundle(root.replace('/', sep) + sep + path.replace(/^\.[\\/]/, ''))).toBe(false)
        },
      ),
      { numRuns: 200 },
    )
  })
})

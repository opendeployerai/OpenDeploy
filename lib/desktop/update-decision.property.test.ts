/**
 * Property 11: Update offer decision is correct.
 *
 * **Validates: Requirements 12.4, 12.5, 12.11, 12.12**
 *
 * The reference model works on structured versions produced by the generators
 * (never on the module's parser or comparator) and uses BigInt for numeric
 * prerelease identifiers.
 */
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { compareSemver, parseSemver, shouldOffer } from './update-decision'

interface RefVersion {
  major: number
  minor: number
  patch: number
  pre: string[]
  build: string | null
  vPrefix: boolean
}

const RUNS = { numRuns: 300 }

// Small ranges so near-equal versions (same core, differing prerelease) are common.
const coreNum = fc.integer({ min: 0, max: 3 })
const preId = fc.constantFrom('alpha', 'beta', 'rc', '0', '1', '2', '10', '11', 'alpha-1', '1a', 'x-y')

const refVersionArb: fc.Arbitrary<RefVersion> = fc.record({
  major: coreNum,
  minor: coreNum,
  patch: coreNum,
  pre: fc.oneof(
    { weight: 1, arbitrary: fc.constant([] as string[]) },
    { weight: 2, arbitrary: fc.array(preId, { minLength: 1, maxLength: 3 }) },
  ),
  build: fc.option(fc.constantFrom('build.1', 'sha.abc123', '20240101'), { nil: null }),
  vPrefix: fc.boolean(),
})

function render(v: RefVersion): string {
  let s = `${v.vPrefix ? 'v' : ''}${v.major}.${v.minor}.${v.patch}`
  if (v.pre.length) s += `-${v.pre.join('.')}`
  if (v.build) s += `+${v.build}`
  return s
}

const isNumericId = (id: string) => /^[0-9]+$/.test(id)

function refCompareId(a: string, b: string): number {
  const an = isNumericId(a)
  const bn = isNumericId(b)
  if (an && bn) {
    const x = BigInt(a)
    const y = BigInt(b)
    return x === y ? 0 : x < y ? -1 : 1
  }
  if (an !== bn) return an ? -1 : 1
  return a === b ? 0 : a < b ? -1 : 1
}

/** Reference SemVer 2.0.0 precedence (build metadata and `v` prefix ignored). */
function refCompare(a: RefVersion, b: RefVersion): number {
  const core = [a.major - b.major, a.minor - b.minor, a.patch - b.patch].find((d) => d !== 0)
  if (core !== undefined) return Math.sign(core)
  if (!a.pre.length && !b.pre.length) return 0
  if (!a.pre.length) return 1
  if (!b.pre.length) return -1
  for (let i = 0; ; i++) {
    if (i >= a.pre.length && i >= b.pre.length) return 0
    if (i >= a.pre.length) return -1
    if (i >= b.pre.length) return 1
    const c = refCompareId(a.pre[i], b.pre[i])
    if (c !== 0) return c
  }
}

function refShouldOffer(
  current: RefVersion,
  candidate: RefVersion,
  candidateStr: string,
  isPrerelease: boolean,
  skipped: string | null,
  manual: boolean,
): boolean {
  if (refCompare(candidate, current) <= 0) return false
  const currentStable = current.pre.length === 0
  const candidatePre = isPrerelease || candidate.pre.length > 0
  if (currentStable && candidatePre) return false
  return manual || candidateStr !== skipped
}

const malformedArb = fc.constantFrom(
  '',
  'abc',
  '1',
  '1.2',
  '1.2.3.4',
  '01.2.3',
  '1.02.3',
  '1.2.03',
  '1.2.3-',
  '1.2.3-01',
  '1.2.3-alpha..1',
  '1.2.3+',
  'vv1.2.3',
  '-1.2.3',
  '1.2.x',
)

describe('Property 11: update offer decision is correct', () => {
  it('shouldOffer matches the reference model for valid versions', () => {
    fc.assert(
      fc.property(
        refVersionArb,
        refVersionArb,
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 3 }),
        refVersionArb,
        (current, candidate, isPrerelease, manual, skipMode, other) => {
          const candidateStr = render(candidate)
          // Skipped equals the candidate half the time.
          const skipped =
            skipMode <= 1 ? candidateStr : skipMode === 2 ? null : render(other)
          const actual = shouldOffer({
            current: render(current),
            candidate: candidateStr,
            isPrerelease,
            skipped,
            manual,
          })
          expect(actual).toBe(
            refShouldOffer(current, candidate, candidateStr, isPrerelease, skipped, manual),
          )
        },
      ),
      RUNS,
    )
  })

  it('never offers when either version is malformed', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.tuple(malformedArb, refVersionArb.map(render)),
          fc.tuple(refVersionArb.map(render), malformedArb),
          fc.tuple(malformedArb, malformedArb),
        ),
        fc.boolean(),
        fc.boolean(),
        ([current, candidate], isPrerelease, manual) => {
          expect(
            shouldOffer({ current, candidate, isPrerelease, skipped: null, manual }),
          ).toBe(false)
        },
      ),
      RUNS,
    )
  })

  it('parseSemver recovers the generated structure', () => {
    fc.assert(
      fc.property(refVersionArb, (v) => {
        expect(parseSemver(render(v))).toEqual({
          major: v.major,
          minor: v.minor,
          patch: v.patch,
          prerelease: v.pre,
        })
      }),
      RUNS,
    )
  })

  it('compareSemver agrees with the reference and is antisymmetric and transitive', () => {
    fc.assert(
      fc.property(refVersionArb, refVersionArb, refVersionArb, (a, b, c) => {
        const pa = parseSemver(render(a))!
        const pb = parseSemver(render(b))!
        const pc = parseSemver(render(c))!
        const ab = Math.sign(compareSemver(pa, pb))
        const ba = Math.sign(compareSemver(pb, pa))
        const bc = Math.sign(compareSemver(pb, pc))
        const ac = Math.sign(compareSemver(pa, pc))

        expect(ab).toBe(refCompare(a, b))
        expect(bc).toBe(refCompare(b, c))
        expect(ac).toBe(refCompare(a, c))
        // Antisymmetry (and reflexive zero).
        expect(ab).toBe(-ba || 0)
        expect(compareSemver(pa, pa)).toBe(0)
        // Transitivity.
        if (ab <= 0 && bc <= 0) expect(ac).toBeLessThanOrEqual(0)
        if (ab >= 0 && bc >= 0) expect(ac).toBeGreaterThanOrEqual(0)
      }),
      RUNS,
    )
  })
})

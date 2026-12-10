// Feature: desktop-and-npm-distribution, Property 13: Release preflight decision honors all rules
// **Validates: Requirements 13.5, 13.6, 13.7, 16.8**
//
// The reference model below restates the requirements as independent rules
// and checks `releasePreflight` against them for every generated state:
//   R13.4  invalid version                                   -> fail naming the value
//   R13.7  prerelease suffix and `prerelease` input false    -> fail mentioning the input (even on a dry run)
//   R16.1  dry run publishes nothing, so no publish checks   -> proceed
//   R13.5  published release for the tag exists, not dry run -> fail naming the tag
//   R13.6  publish_npm, not dry run, npm already has version -> fail, unless a draft exists
//   R16.8  draft exists and npm version already published    -> resume
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { releasePreflight } from './release.mjs'

const RUNS = 300

type State = {
  version: string
  isPrerelease?: boolean
  prereleaseInput: boolean
  dryRun: boolean
  publishNpm: boolean
  releaseExists: boolean
  npmPublished: boolean
  draftExists: boolean
}

type Expected =
  | { action: 'proceed' }
  | { action: 'resume' }
  | { action: 'fail'; mustMention: string }

const numArb = fc.oneof(fc.constant('0'), fc.integer({ min: 1, max: 999 }).map(String))
const preIdArb = fc.oneof(
  numArb,
  fc.constantFrom('alpha', 'beta', 'rc', 'next', 'x-y', '1a'),
)
const releaseCoreArb = fc.tuple(numArb, numArb, numArb).map((p) => p.join('.'))
const stableVersionArb = releaseCoreArb
const prereleaseVersionArb = fc
  .tuple(releaseCoreArb, fc.array(preIdArb, { minLength: 1, maxLength: 3 }))
  .map(([c, ids]) => `${c}-${ids.join('.')}`)
const invalidVersionArb = fc.oneof(
  fc.constantFrom('', 'v1.0.0', '1.0', '1', '01.0.0', '1.0.0+build', '1.0.0-', ' 1.0.0', 'latest', '1.0.0.0'),
  releaseCoreArb.map((v) => `v${v}`),
  releaseCoreArb.map((v) => `${v}+meta`),
)

const stateArb: fc.Arbitrary<State> = fc.record(
  {
    version: fc.oneof(
      { weight: 3, arbitrary: stableVersionArb },
      { weight: 3, arbitrary: prereleaseVersionArb },
      { weight: 1, arbitrary: invalidVersionArb },
    ),
    isPrerelease: fc.boolean(),
    prereleaseInput: fc.boolean(),
    dryRun: fc.boolean(),
    publishNpm: fc.boolean(),
    releaseExists: fc.boolean(),
    npmPublished: fc.boolean(),
    draftExists: fc.boolean(),
  },
  { requiredKeys: ['version', 'prereleaseInput', 'dryRun', 'publishNpm', 'releaseExists', 'npmPublished', 'draftExists'] },
)

// Independent validity check for the generated shapes: core of three numeric
// parts without leading zeros, optional `-` prerelease, no build metadata.
function looksValid(v: string): boolean {
  const dash = v.indexOf('-')
  const core = dash === -1 ? v : v.slice(0, dash)
  const pre = dash === -1 ? null : v.slice(dash + 1)
  const isNum = (s: string) => /^\d+$/.test(s) && (s === '0' || s[0] !== '0')
  const parts = core.split('.')
  if (parts.length !== 3 || !parts.every(isNum)) return false
  if (pre === null) return true
  const ids = pre.split('.')
  return ids.every((id) => /^[0-9A-Za-z-]+$/.test(id) && (!/^\d+$/.test(id) || isNum(id)))
}

function model(s: State): Expected {
  if (!looksValid(s.version)) return { action: 'fail', mustMention: s.version }
  const hasSuffix = s.isPrerelease ?? s.version.includes('-')
  if (hasSuffix && !s.prereleaseInput) return { action: 'fail', mustMention: 'prerelease' }
  if (s.dryRun) return { action: 'proceed' }
  const tag = `v${s.version}`
  if (s.releaseExists) return { action: 'fail', mustMention: tag }
  if (s.publishNpm && s.npmPublished) {
    return s.draftExists ? { action: 'resume' } : { action: 'fail', mustMention: s.version }
  }
  return { action: 'proceed' }
}

describe('Property 13: releasePreflight honors all release rules', () => {
  it('matches the reference model for every generated state', () => {
    fc.assert(
      fc.property(stateArb, (s) => {
        const got = releasePreflight(s)
        const want = model(s)
        expect(got.action).toBe(want.action)
        if (want.action === 'fail') {
          expect(got.action === 'fail' && typeof got.reason === 'string' && got.reason.length > 0).toBe(true)
          expect((got as { reason: string }).reason).toContain(want.mustMention)
        }
      }),
      { numRuns: RUNS },
    )
  })

  it('returns resume only when a draft exists and the npm version is already published', () => {
    fc.assert(
      fc.property(stateArb, (s) => {
        if (releasePreflight(s).action === 'resume') {
          expect(s.draftExists && s.npmPublished && s.publishNpm && !s.dryRun && !s.releaseExists).toBe(true)
        }
      }),
      { numRuns: RUNS },
    )
  })

  it('fails a prerelease version without the prerelease input even on a dry run', () => {
    fc.assert(
      fc.property(stateArb, prereleaseVersionArb, (s, version) => {
        const got = releasePreflight({ ...s, version, isPrerelease: undefined, prereleaseInput: false, dryRun: true })
        expect(got.action).toBe('fail')
      }),
      { numRuns: RUNS },
    )
  })
})

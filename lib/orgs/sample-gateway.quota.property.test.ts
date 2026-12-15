import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { OrgGatewayError } from '../salesforce/gateway'
import { resetSimulatedOrgsForTests, SAMPLE_DEV_HUB_USERNAME } from '../salesforce/sample-orgs'
import type { ScratchQuota } from './gateway'
import { SampleLifecycleGateway } from './sample-gateway'

const HUB = SAMPLE_DEV_HUB_USERNAME
const NOW = Date.parse('2026-03-10T12:00:00.000Z')

/** A limit with `0 ≤ remaining ≤ max`. */
const limitArb = fc
  .integer({ min: 0, max: 20 })
  .chain((max) => fc.integer({ min: 0, max }).map((remaining) => ({ max, remaining })))

const quotaArb: fc.Arbitrary<ScratchQuota> = fc.record({ active: limitArb, daily: limitArb })

/** A quota and a number of creations `k ≤ min(active remaining, daily remaining)`. */
const scenarioArb = quotaArb.chain((quota) =>
  fc
    .integer({ min: 0, max: Math.min(quota.active.remaining, quota.daily.remaining) })
    .map((k) => ({ quota, k })),
)

function create(gw: SampleLifecycleGateway, i: number) {
  return gw.startScratchCreate({
    devHub: HUB,
    alias: `scratch${i}`,
    definitionFile: '/defs/scratch.json',
    durationDays: 7,
  })
}

beforeEach(() => resetSimulatedOrgsForTests())
afterEach(() => resetSimulatedOrgsForTests())

describe('SampleLifecycleGateway quota', () => {
  // Feature: org-lifecycle-management, Property 23: Sample quota decreases with each creation
  // **Validates: Requirements 15.2**
  it('lowers active and daily remaining by one per creation and refuses past the limit', async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async ({ quota, k }) => {
        resetSimulatedOrgsForTests()
        const gw = new SampleLifecycleGateway({ now: () => NOW, quota })
        const before = await gw.readQuota(HUB)
        expect(before).toEqual(quota)

        for (let i = 0; i < k; i++) {
          await create(gw, i)
          const now = await gw.readQuota(HUB)
          expect(now.active.remaining).toBe(before.active.remaining - (i + 1))
          expect(now.daily.remaining).toBe(before.daily.remaining - (i + 1))
        }

        const after = await gw.readQuota(HUB)
        expect(after).toEqual({
          active: { max: quota.active.max, remaining: quota.active.remaining - k },
          daily: { max: quota.daily.max, remaining: quota.daily.remaining - k },
        })

        // Creating until the quota runs out is refused with quota_exhausted, and leaves the quota unchanged.
        const headroom = Math.min(after.active.remaining, after.daily.remaining)
        for (let i = 0; i < headroom; i++) await create(gw, k + i)
        const exhausted = await gw.readQuota(HUB)
        expect(Math.min(exhausted.active.remaining, exhausted.daily.remaining)).toBe(0)

        let error: unknown = null
        try {
          await create(gw, k + headroom)
        } catch (caught) {
          error = caught
        }
        expect(error).toBeInstanceOf(OrgGatewayError)
        expect((error as OrgGatewayError).error.name).toBe('quota_exhausted')
        expect(await gw.readQuota(HUB)).toEqual(exhausted)
      }),
      { numRuns: 150 },
    )
  })
})

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { planDeletion, type DeletionTarget, type ListedOrg } from './deletion'

/**
 * Property 15: Deletion planner
 * **Validates: Requirements 7.2, 7.3**
 *
 * For all scratch org targets and org lists, `planDeletion` returns a CLI
 * delete on the listed username when the username is in the org list
 * (case-insensitive). Otherwise it returns a record delete on the
 * `ActiveScratchOrg` id, or `not_found` when no record id is known.
 */

// A small mixed-case alphabet so generated usernames often collide case-insensitively.
const usernameArb = fc
  .tuple(
    fc.array(fc.constantFrom('a', 'A', 'b', 'B', 'c', 'C', '1', '.'), { minLength: 1, maxLength: 5 }),
    fc.constantFrom('example.com', 'EXAMPLE.com', 'test.org'),
  )
  .map(([local, domain]) => `${local.join('')}@${domain}`)

const recordIdArb = fc.oneof(
  fc.constant(null),
  fc.constant(''),
  fc.array(fc.constantFrom(...'0123456789ABCDEFabcdef'), { minLength: 15, maxLength: 18 }).map((c) => `2SR${c.join('')}`),
)

const listedOrgArb: fc.Arbitrary<ListedOrg> = fc.record({ username: usernameArb, isScratch: fc.boolean() })
const orgListArb = fc.array(listedOrgArb, { maxLength: 8 })

/** Re-cases each character of a string at random. */
function recase(value: string, flips: readonly boolean[]): string {
  return [...value].map((ch, i) => (flips[i % Math.max(flips.length, 1)] ? ch.toUpperCase() : ch.toLowerCase())).join('')
}

/** Targets that are either independent of the list or a re-cased copy of a listed username. */
const scenarioArb = orgListArb.chain((orgList) => {
  const independent = fc.record({ username: usernameArb, recordId: recordIdArb })
  const fromList =
    orgList.length === 0
      ? independent
      : fc
          .record({
            index: fc.nat({ max: orgList.length - 1 }),
            flips: fc.array(fc.boolean(), { minLength: 1, maxLength: 10 }),
            recordId: recordIdArb,
          })
          .map(({ index, flips, recordId }) => ({ username: recase(orgList[index].username, flips), recordId }))
  return fc.record({
    orgList: fc.constant(orgList),
    target: fc.oneof(independent, fromList) as fc.Arbitrary<DeletionTarget>,
  })
})

describe('Property 15: Deletion planner', () => {
  it('chooses CLI delete for listed orgs, record delete otherwise, and not_found when neither applies', () => {
    fc.assert(
      fc.property(scenarioArb, ({ target, orgList }) => {
        const plan = planDeletion(target, orgList)
        const match = orgList.find((org) => org.username.toLowerCase() === target.username.toLowerCase())

        if (match) {
          // R7.2: CLI delete using the spelling from `sf org list` (first match).
          expect(plan).toEqual({ kind: 'cli', org: match.username })
        } else if (target.recordId !== null && target.recordId !== '') {
          // R7.3: not authorized locally, delete the ActiveScratchOrg record.
          expect(plan).toEqual({ kind: 'record', recordId: target.recordId })
        } else {
          expect(plan).toEqual({ kind: 'not_found' })
        }
      }),
      { numRuns: 200 },
    )
  })

  it('a listed username always wins over a known record id, whatever its casing', () => {
    fc.assert(
      fc.property(
        orgListArb.filter((l) => l.length > 0),
        fc.nat(),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 10 }),
        recordIdArb,
        (orgList, rawIndex, flips, recordId) => {
          const listed = orgList[rawIndex % orgList.length]
          const plan = planDeletion({ username: recase(listed.username, flips), recordId }, orgList)
          expect(plan.kind).toBe('cli')
          if (plan.kind === 'cli') {
            expect(orgList.map((o) => o.username)).toContain(plan.org)
            expect(plan.org.toLowerCase()).toBe(listed.username.toLowerCase())
          }
        },
      ),
      { numRuns: 200 },
    )
  })
})

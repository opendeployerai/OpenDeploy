/**
 * Feature: org-metadata-cache, Property 7: Describe global offers the same objects.
 *
 * **Validates: Requirements 4.3**
 *
 * For any generated set of org objects with names, labels, and custom,
 * queryable, and createable flags, `offeredObjects` over the summaries parsed
 * from a describe-global response equals `offeredObjects` over the summaries
 * parsed from per-object describe responses of the same objects.
 *
 * The per-object side follows the gateway's fallback (`describeEach`): the
 * `sf sobject list` names, less excluded objects, each described with
 * `sf sobject describe` and parsed by `parseSObjectSummary`. Both parsers keep
 * the `custom` flag (R4.1), so the comparison covers it along with the rest of
 * each summary.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  EXCLUDED_OBJECTS,
  EXCLUDED_SUFFIXES,
  isExcludedObject,
  offeredObjects,
  parseDescribeGlobal,
  parseSObjectList,
  parseSObjectSummary,
  type SObjectSummary,
} from './describe'

const RUNS = { numRuns: 200 }

type OrgObject = { name: string; label: string; custom: boolean; queryable: boolean; createable: boolean }

/** API names from a small pool so source and target overlap, including excluded names and suffixes. */
const baseName = fc.constantFrom('Account', 'Contact', 'Lead', 'Case', 'Widget', 'Order_Item', 'X1')
const apiName = fc.oneof(
  baseName,
  fc.tuple(baseName, fc.constantFrom('__c', ...EXCLUDED_SUFFIXES)).map(([b, s]) => b + s),
  fc.constantFrom(...EXCLUDED_OBJECTS),
)

const orgObject: fc.Arbitrary<OrgObject> = fc.record({
  name: apiName,
  label: fc.string({ maxLength: 12 }),
  custom: fc.boolean(),
  queryable: fc.boolean(),
  createable: fc.boolean(),
})

/** One org's objects, one entry per name (an org has each object once). */
const orgObjects = fc.uniqueArray(orgObject, { selector: (o) => o.name, maxLength: 20 })

/** The body of `sf api request rest .../sobjects`. */
function describeGlobalResponse(objects: readonly OrgObject[]): unknown {
  return {
    encoding: 'UTF-8',
    maxBatchSize: 200,
    sobjects: objects.map((o) => ({
      name: o.name,
      label: o.label,
      labelPlural: o.label,
      custom: o.custom,
      queryable: o.queryable,
      createable: o.createable,
      keyPrefix: null,
    })),
  }
}

/** The fallback: `sf sobject list` result, then one `sf sobject describe` result per listed, non-excluded name. */
function perObjectSummaries(objects: readonly OrgObject[]): SObjectSummary[] {
  const byName = new Map(objects.map((o) => [o.name, o]))
  const names = parseSObjectList(objects.map((o) => o.name)).filter((n) => !isExcludedObject(n))
  return names.map((n) => {
    const o = byName.get(n)!
    return parseSObjectSummary({
      name: o.name,
      label: o.label,
      custom: o.custom,
      queryable: o.queryable,
      createable: o.createable,
      fields: [],
    })
  })
}

describe('Feature: org-metadata-cache, Property 7: Describe global offers the same objects', () => {
  it('offeredObjects is the same from describe-global and from per-object describes', () => {
    fc.assert(
      fc.property(orgObjects, orgObjects, (source, target) => {
        const fromGlobal = offeredObjects(
          parseDescribeGlobal(describeGlobalResponse(source)),
          parseDescribeGlobal(describeGlobalResponse(target)),
        )
        const fromEach = offeredObjects(perObjectSummaries(source), perObjectSummaries(target))
        expect(fromGlobal).toEqual(fromEach)
        const customOf = new Map(source.map((o) => [o.name, o.custom]))
        for (const s of fromGlobal) expect(s.custom).toBe(customOf.get(s.name))
      }),
      RUNS,
    )
  })
})

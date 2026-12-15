/**
 * Property 10: No unmasked values leak.
 *
 * For all rows and Masking_Rules where the original value of a masked field
 * differs from its masked value, the original value does not appear in the
 * transformed cells, the fingerprint input, the `pending` side record, or the
 * failure reasons (the Error_File rows) for that row. The fingerprints are
 * computed over the masked values.
 *
 * Generated originals are distinctive tokens: they start with `ZQX` and use
 * only upper-case letters, digits, and `-`. Every other generated value (fixed
 * mask values, source ids, lookup ids, unmasked cells) uses only lower-case
 * letters and digits, so a mask output can contain an original only by
 * leaking it. Originals always contain letters, so `scramble` changes them;
 * the identity case (a scramble that happens to return the original) is
 * excluded per field, as the property requires.
 *
 * **Validates: Requirements 5.9, 5.10**
 */

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { FieldInfo } from './describe'
import { exactFingerprint, normalizedFingerprint } from './fingerprint'
import type { Edge } from './graph'
import type { RandomSource } from './masking'
import { buildTransformContext, transformRow } from './transform'
import type { MaskingRule } from './types'

function field(name: string, type: string, extra: Partial<FieldInfo> = {}): FieldInfo {
  return {
    name,
    type,
    length: null,
    createable: true,
    updateable: true,
    nillable: true,
    externalId: false,
    referenceTo: [],
    relationshipOrder: null,
    ...extra,
  }
}

const secretArb = fc.stringMatching(/^[A-Z0-9-]{5,20}$/).map((s) => `ZQX${s}`)
const lowerArb = fc.stringMatching(/^[a-z0-9]{1,18}$/)

const maskRuleArb: fc.Arbitrary<MaskingRule> = fc.oneof(
  fc.constant<MaskingRule>({ kind: 'scramble' }),
  fc.constant<MaskingRule>({ kind: 'masked_email' }),
  fc.constant<MaskingRule>({ kind: 'blank' }),
  lowerArb.map<MaskingRule>((value) => ({ kind: 'fixed', value })),
)

const maskedFieldArb = fc.record({
  rule: maskRuleArb,
  original: secretArb,
  length: fc.option(fc.integer({ min: 1, max: 40 }), { nil: null }),
  type: fc.constantFrom('string', 'textarea', 'email', 'phone', 'url'),
})

const caseArb = fc.record({
  sourceId: lowerArb,
  masked: fc.array(maskedFieldArb, { minLength: 1, maxLength: 4 }),
  note: lowerArb,
  parentId: lowerArb,
  /** Whether the non-nillable In_Plan_Lookup resolves; a miss fails the row. */
  parentMapped: fc.boolean(),
  randoms: fc.array(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), {
    minLength: 1,
    maxLength: 16,
  }),
})

function cycling(values: readonly number[]): RandomSource {
  let i = 0
  return () => values[i++ % values.length]
}

describe('Property 10: No unmasked values leak', () => {
  it('never puts a masked field’s original value in the transform output', () => {
    fc.assert(
      fc.property(caseArb, (c) => {
        const maskedNames = c.masked.map((_, i) => `Mask${i}`)
        const edges: Edge[] = [{ from: 'Child', field: 'ParentId', to: 'Parent', deferrable: false }]
        const ctx = buildTransformContext({
          object: 'Child',
          fields: [...maskedNames, 'Note', 'ParentId'],
          targetFields: [
            ...c.masked.map((m, i) => field(maskedNames[i], m.type, { length: m.length })),
            field('Note', 'string'),
            field('ParentId', 'reference', { referenceTo: ['Parent'], nillable: false }),
          ],
          maskingRules: Object.fromEntries(c.masked.map((m, i) => [maskedNames[i], m.rule])),
          lookupRules: {},
          edges,
          deferred: [],
          skipMigrated: false,
          idMap: (object, id) => (c.parentMapped && object === 'Parent' && id === c.parentId ? `t${id}` : undefined),
          random: cycling(c.randoms),
        })

        const row: Record<string, string> = { Id: c.sourceId, Note: c.note, ParentId: c.parentId }
        c.masked.forEach((m, i) => {
          row[maskedNames[i]] = m.original
        })

        const result = transformRow(ctx, row)
        expect(result.status).toBe(c.parentMapped ? 'ok' : 'failed')
        if (result.status === 'skipped') return

        let output: unknown
        if (result.status === 'ok') {
          // The fingerprints are computed over the masked cells.
          expect(result.exact).toBe(exactFingerprint(result.values))
          expect(result.normalized).toBe(normalizedFingerprint(result.values, ctx.types))
          expect(result.pending.exact).toBe(result.exact)
          expect(result.pending.normalized).toBe(result.normalized)
          output = { values: result.values, pending: result.pending, blanked: result.blanked }
        } else {
          expect(result.reasons.length).toBeGreaterThan(0)
          output = {
            values: result.values,
            srcLookups: result.srcLookups,
            reasons: result.reasons,
            blanked: result.blanked,
          }
        }
        const serialized = JSON.stringify(output)

        c.masked.forEach((m, i) => {
          const maskedValue = result.values[ctx.header.indexOf(maskedNames[i])]
          // Identity case: the property only covers values the mask changed.
          if (maskedValue === m.original) return
          expect(serialized).not.toContain(m.original)
        })
      }),
      { numRuns: 200 },
    )
  })
})

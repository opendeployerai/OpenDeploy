// Feature: bulk-data-migration, Property 5: SOQL filter guard and query building
//
// **Validates: Requirements 2.7, 2.8, 13.10, 13.11**
//
// For all conditions generated from a safe grammar (comparisons, AND, OR, NOT,
// IN lists, LIKE, parentheses, and quoted strings that may contain any
// forbidden keyword or `;`), `checkSoqlFilter` accepts. For all such
// conditions with a forbidden keyword, `;`, an unbalanced parenthesis, or an
// unterminated string inserted outside quotes, it rejects. For every accepted
// condition, `buildExportQuery` returns
// `SELECT Id, <fields> FROM <Object> WHERE (<condition>)` with an optional
// ` LIMIT n`. It refuses any object or field name that is not in the describe.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  FORBIDDEN_WORDS,
  MAX_LIMIT,
  MIN_LIMIT,
  buildCountQuery,
  buildExportQuery,
  checkLimit,
  checkSoqlFilter,
  type DescribedObject,
} from './filter'

const DESCRIBE: DescribedObject = {
  name: 'Account',
  fields: [
    { name: 'Id' },
    { name: 'Name' },
    { name: 'Industry' },
    { name: 'AnnualRevenue' },
    { name: 'Region__c' },
    { name: 'Status__c' },
    { name: 'CreatedDate' },
  ],
}
const FIELD_NAMES = DESCRIBE.fields.map((f) => f.name)
const KNOWN_LOWER = new Set(FIELD_NAMES.map((n) => n.toLowerCase()))

/** Flips the case of each character at random. */
function randomCase(word: string): fc.Arbitrary<string> {
  return fc
    .array(fc.boolean(), { minLength: word.length, maxLength: word.length })
    .map((flips) => [...word].map((ch, i) => (flips[i] ? ch.toLowerCase() : ch.toUpperCase())).join(''))
}

const forbiddenWordArb = fc.constantFrom(...FORBIDDEN_WORDS).chain(randomCase)

// Raw string content may hold forbidden words, `;`, parentheses, quotes and
// backslashes. Quotes and backslashes are escaped when the literal is built.
const stringContentArb = fc
  .array(
    fc.oneof(
      forbiddenWordArb,
      fc.constantFrom(';', '(', ')', "'", '\\', ' ', '%', '_'),
      fc.string({ maxLength: 6 }),
    ),
    { maxLength: 8 },
  )
  .map((parts) => parts.join(''))

const quotedArb = stringContentArb.map((s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`)

const fieldArb = fc.constantFrom(...FIELD_NAMES.filter((n) => n !== 'Id'))
const valueArb = fc.oneof(
  quotedArb,
  fc.integer({ min: -1_000_000, max: 1_000_000 }).map(String),
  fc.constantFrom('TRUE', 'FALSE', 'NULL', 'TODAY', 'LAST_N_DAYS:30', '2024-01-01'),
)

type Tokens = string[]

const comparisonArb: fc.Arbitrary<Tokens> = fc.oneof(
  fc.tuple(fieldArb, fc.constantFrom('=', '!=', '<', '<=', '>', '>='), valueArb).map((t) => [...t]),
  fc.tuple(fieldArb, quotedArb).map(([f, v]) => [f, 'LIKE', v]),
  fc
    .tuple(fieldArb, fc.constantFrom(['IN'], ['NOT', 'IN']), fc.array(valueArb, { minLength: 1, maxLength: 4 }))
    .map(([f, op, vals]) => [f, ...op, '(', ...vals.flatMap((v, i) => (i === 0 ? [v] : [',', v])), ')']),
)

const { expr: exprArb } = fc.letrec<{ expr: Tokens }>((tie) => ({
  expr: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    comparisonArb,
    tie('expr').map((e) => ['(', ...e, ')']),
    tie('expr').map((e) => ['NOT', '(', ...e, ')']),
    fc.tuple(tie('expr'), fc.constantFrom('AND', 'OR'), tie('expr')).map(([a, op, b]) => [...a, op, ...b]),
  ),
}))

const safeConditionArb = exprArb.map((tokens) => tokens.join(' ')).filter((c) => c.length <= 4000)

/** Inserts `bad` as a separate token outside any quoted string. */
const injectedArb = (badArb: fc.Arbitrary<string>) =>
  exprArb
    .chain((tokens) => fc.tuple(fc.constant(tokens), fc.nat({ max: tokens.length }), badArb))
    .map(([tokens, at, bad]) => [...tokens.slice(0, at), bad, ...tokens.slice(at)].join(' '))
    .filter((c) => c.length <= 4000)

const unterminatedArb = fc
  .tuple(exprArb, fc.stringMatching(/^[A-Za-z0-9 %;()]{0,10}$/))
  .map(([tokens, tail]) => `${tokens.join(' ')} AND Name = '${tail}`)
  .filter((c) => c.length <= 4000)

const limitArb = fc.option(fc.integer({ min: MIN_LIMIT, max: MAX_LIMIT }), { nil: null })

const unknownNameArb = fc
  .stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,15}$/)
  .filter((n) => !KNOWN_LOWER.has(n.toLowerCase()) && n.toLowerCase() !== DESCRIBE.name.toLowerCase())

/** A describe field name in random case. */
const describedFieldArb = fc.constantFrom(...FIELD_NAMES).chain(randomCase)

function expectedList(fields: string[]): string {
  const seen = new Set<string>(['id'])
  const out = ['Id']
  for (const f of fields) {
    const canonical = FIELD_NAMES.find((n) => n.toLowerCase() === f.toLowerCase())!
    if (seen.has(canonical.toLowerCase())) continue
    seen.add(canonical.toLowerCase())
    out.push(canonical)
  }
  return out.join(', ')
}

const RUNS = { numRuns: 200 }

describe('Property 5: SOQL filter guard and query building', () => {
  it('accepts every condition from the safe grammar', () => {
    fc.assert(
      fc.property(safeConditionArb, (cond) => {
        expect(checkSoqlFilter(cond)).toEqual({ ok: true })
      }),
      RUNS,
    )
  })

  it('rejects a forbidden keyword, ";", or an unbalanced parenthesis inserted outside quotes', () => {
    const badArb = fc.oneof(forbiddenWordArb, fc.constant(';'), fc.constant('('), fc.constant(')'))
    fc.assert(
      fc.property(injectedArb(badArb), (cond) => {
        const result = checkSoqlFilter(cond)
        expect(result.ok).toBe(false)
      }),
      RUNS,
    )
  })

  it('rejects an unterminated quoted string', () => {
    fc.assert(
      fc.property(unterminatedArb, (cond) => {
        expect(checkSoqlFilter(cond).ok).toBe(false)
      }),
      RUNS,
    )
  })

  it('rejects conditions longer than the maximum length', () => {
    fc.assert(
      fc.property(fc.integer({ min: 4001, max: 6000 }), (len) => {
        expect(checkSoqlFilter('a'.repeat(len)).ok).toBe(false)
      }),
      { numRuns: 100 },
    )
  })

  it('accepts exactly the whole-number limits from MIN_LIMIT to MAX_LIMIT', () => {
    const anyLimitArb = fc.oneof(
      fc.integer({ min: -100, max: MAX_LIMIT + 100 }),
      fc.integer({ min: MAX_LIMIT - 5, max: MAX_LIMIT + 5 }),
      fc.double({ noNaN: false }),
    )
    fc.assert(
      fc.property(anyLimitArb, (limit) => {
        const expected = Number.isInteger(limit) && limit >= MIN_LIMIT && limit <= MAX_LIMIT
        expect(checkLimit(limit).ok).toBe(expected)
      }),
      RUNS,
    )
    expect(checkLimit(null).ok).toBe(true)
  })

  it('builds SELECT Id, <fields> FROM <Object> WHERE (<condition>) [LIMIT n] for accepted conditions', () => {
    fc.assert(
      fc.property(
        fc.array(describedFieldArb, { maxLength: 10 }),
        safeConditionArb,
        limitArb,
        randomCase(DESCRIBE.name),
        (fields, cond, limit, objectName) => {
          const result = buildExportQuery(objectName, fields, { condition: cond, limit }, DESCRIBE)
          const limitClause = limit === null ? '' : ` LIMIT ${limit}`
          expect(result).toEqual({
            ok: true,
            value: `SELECT ${expectedList(fields)} FROM Account WHERE (${cond})${limitClause}`,
          })
          const count = buildCountQuery(objectName, { condition: cond, limit }, DESCRIBE)
          expect(count).toEqual({ ok: true, value: `SELECT COUNT() FROM Account WHERE (${cond})` })
        },
      ),
      RUNS,
    )
  })

  it('never puts a rejected condition into a query', () => {
    const badArb = fc.oneof(forbiddenWordArb, fc.constant(';'), fc.constant('('), fc.constant(')'))
    fc.assert(
      fc.property(fc.oneof(injectedArb(badArb), unterminatedArb), limitArb, (cond, limit) => {
        const filter = { condition: cond, limit }
        const exp = buildExportQuery('Account', ['Name'], filter, DESCRIBE)
        const cnt = buildCountQuery('Account', filter, DESCRIBE)
        expect(exp.ok).toBe(false)
        expect(cnt.ok).toBe(false)
        if (!exp.ok) expect(exp.error.code).toBe('invalid_filter')
        if (!cnt.ok) expect(cnt.error.code).toBe('invalid_filter')
      }),
      RUNS,
    )
  })

  it('refuses an object or field name that is not in the describe', () => {
    fc.assert(
      fc.property(
        fc.array(describedFieldArb, { maxLength: 5 }),
        unknownNameArb,
        fc.nat(),
        safeConditionArb,
        (fields, unknown, at, cond) => {
          const filter = { condition: cond, limit: null }
          const withUnknown = [...fields.slice(0, at % (fields.length + 1)), unknown, ...fields.slice(at % (fields.length + 1))]
          const badField = buildExportQuery('Account', withUnknown, filter, DESCRIBE)
          expect(badField.ok).toBe(false)
          if (!badField.ok) {
            expect(badField.error.code).toBe('unknown_field')
            expect(badField.error.field).toBe(unknown)
          }

          const badObjExport = buildExportQuery(unknown, fields, filter, DESCRIBE)
          const badObjCount = buildCountQuery(unknown, filter, DESCRIBE)
          expect(badObjExport.ok).toBe(false)
          expect(badObjCount.ok).toBe(false)
          if (!badObjExport.ok) expect(badObjExport.error.code).toBe('unknown_object')
          if (!badObjCount.ok) expect(badObjCount.error.code).toBe('unknown_object')
        },
      ),
      RUNS,
    )
  })
})

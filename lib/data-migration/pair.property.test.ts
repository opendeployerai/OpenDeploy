/**
 * Property 13: Result pairing.
 *
 * **Validates: Requirements 8.6, 8.7, 8.8, 8.9, 8.10**
 *
 * For all multisets of source rows (with repeated fingerprints), any split of
 * their values into success, failed, and unprocessed result rows, any
 * permutation of each result file, and any set of extra result rows: every
 * result row that echoes a source row's values (as written, or in a form that
 * only normalizes to the same values) is paired with a source row that has the
 * same fingerprint. Each source row is paired at most once. The rows that
 * cannot be paired are exactly the extra rows.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { exactFingerprint, normalizedFingerprint } from './fingerprint'
import { createPairer, type PairResultRow } from './pair'

const RUNS = { numRuns: 200 }

/** Column types; small value pools force repeated fingerprints. */
const TYPES = ['boolean', 'double', 'string'] as const

const valueFor = {
  boolean: fc.constantFrom('true', 'false'),
  double: fc.constantFrom('1', '2.5', '0'),
  string: fc.constantFrom('a', 'b'),
}

/** A form Salesforce may echo that differs as written but normalizes the same. */
function echo(value: string, type: (typeof TYPES)[number]): string {
  if (type === 'boolean') return value.toUpperCase()
  if (type === 'double') return value.includes('.') ? `${value}0` : `${value}.0`
  return ` ${value} `
}

const sourceValues = fc.array(
  fc.tuple(valueFor.boolean, valueFor.double, valueFor.string).map((t) => [...t] as string[]),
  { minLength: 0, maxLength: 20 },
)

type Bucket = 'success' | 'failed' | 'unprocessed'

interface ResultRow extends PairResultRow {
  /** Index of the source row whose values this row echoes, or -1 for an extra row. */
  origin: number
}

function fingerprints(values: string[]): PairResultRow {
  return { exact: exactFingerprint(values), normalized: normalizedFingerprint(values, TYPES) }
}

/** Extra rows carry a text value no source row has, so they never pair. */
const extraRows = fc.array(fc.tuple(valueFor.boolean, fc.nat({ max: 5 })), { maxLength: 4 })

const scenario = sourceValues.chain((rows) =>
  fc.record({
    rows: fc.constant(rows),
    buckets: fc.array(fc.constantFrom<Bucket>('success', 'failed', 'unprocessed'), {
      minLength: rows.length,
      maxLength: rows.length,
    }),
    echoed: fc.array(fc.boolean(), { minLength: rows.length, maxLength: rows.length }),
    extras: extraRows,
    seeds: fc.tuple(fc.nat(), fc.nat(), fc.nat()),
  }),
)

/** Deterministic Fisher-Yates shuffle from a seed. */
function shuffle<T>(items: T[], seed: number): T[] {
  const out = [...items]
  let s = seed + 1
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648
    const j = s % (i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

type Scenario = typeof scenario extends fc.Arbitrary<infer T> ? T : never

function run(input: Scenario, useEchoes: boolean): void {
  const { rows, buckets, echoed, extras, seeds } = input
  const sources = rows.map((values, i) => ({ sourceId: `src-${i}`, ...fingerprints(values) }))
  const pairer = createPairer(sources)

  const files: Record<Bucket, ResultRow[]> = { success: [], failed: [], unprocessed: [] }
  rows.forEach((values, i) => {
    const written = useEchoes && echoed[i] ? values.map((v, c) => echo(v, TYPES[c]!)) : values
    files[buckets[i]!].push({ origin: i, ...fingerprints(written) })
  })
  extras.forEach(([flag, n], k) => {
    const bucket = (['success', 'failed', 'unprocessed'] as const)[k % 3]
    files[bucket].push({ origin: -1, ...fingerprints([flag, '1', `extra-${n}`]) })
  })

  const order: Bucket[] = ['success', 'failed', 'unprocessed']
  const results = order.flatMap((b, k) => shuffle(files[b], seeds[k]!))
  const byId = new Map(sources.map((s, i) => [s.sourceId, i]))
  const seen = new Set<string>()
  let unmapped = 0

  for (const result of results) {
    const id = pairer.pair(result)
    if (result.origin === -1) {
      expect(id).toBeNull()
      unmapped++
      continue
    }
    expect(id).not.toBeNull()
    expect(seen.has(id!)).toBe(false)
    seen.add(id!)
    const paired = sources[byId.get(id!)!]!
    expect(paired.normalized).toBe(sources[result.origin]!.normalized)
    if (!useEchoes) expect(paired.exact).toBe(result.exact)
  }

  expect(unmapped).toBe(extras.length)
  expect(seen.size).toBe(rows.length)
  expect(pairer.remaining()).toEqual([])
}

describe('Property 13: Result pairing', () => {
  it('pairs exact echoes by exact fingerprint, each source at most once, extras unmapped', () => {
    fc.assert(fc.property(scenario, (input) => run(input, false)), RUNS)
  })

  it('falls back to the normalized fingerprint for echoed values', () => {
    fc.assert(fc.property(scenario, (input) => run(input, true)), RUNS)
  })

  it('remaining() lists unpaired source ids in file order', () => {
    fc.assert(
      fc.property(
        sourceValues.chain((rows) =>
          fc.record({
            rows: fc.constant(rows),
            keep: fc.array(fc.boolean(), { minLength: rows.length, maxLength: rows.length }),
            seed: fc.nat(),
          }),
        ),
        ({ rows, keep, seed }) => {
          const sources = rows.map((values, i) => ({ sourceId: `src-${i}`, ...fingerprints(values) }))
          const pairer = createPairer(sources)
          const results = shuffle(
            rows.flatMap((values, i) => (keep[i] ? [fingerprints(values)] : [])),
            seed,
          )
          for (const r of results) expect(pairer.pair(r)).not.toBeNull()

          const remaining = pairer.remaining()
          const indexes = remaining.map((id) => Number(id.slice(4)))
          expect(indexes).toEqual([...indexes].sort((a, b) => a - b))
          expect(remaining.length).toBe(keep.filter((k) => !k).length)
          // Per exact fingerprint, the unpaired count equals the dropped count.
          const count = (list: number[]) => {
            const m = new Map<string, number>()
            for (const i of list) m.set(sources[i]!.exact, (m.get(sources[i]!.exact) ?? 0) + 1)
            return m
          }
          const dropped = rows.map((_, i) => i).filter((i) => !keep[i])
          expect(count(indexes)).toEqual(count(dropped))
        },
      ),
      RUNS,
    )
  })
})

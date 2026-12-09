// Feature: mcp-server, Property 28: A result never exceeds 64 KB, and any change made to fit is flagged
// **Validates: Requirements 19.1, 19.3**

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { RESULT_CAP_BYTES, STRING_CAPS, TRUNCATION_MARKER, capResult, jsonBytes } from './results'

type Obj = Record<string, unknown>

// ---------------------------------------------------------------------------
// Generators

/** Mixes 1-, 2-, 3-, and 4-byte UTF-8 characters (the last two as surrogate pairs in JS). */
const chunk = fc.constantFrom('a', 'Z', ' ', 'é', 'ß', '€', '中', '😀', '🧪')

/** Strings from empty to roughly 60 KB, built by repetition so large ones stay cheap to generate. */
const bigString = fc
  .tuple(fc.array(chunk, { minLength: 1, maxLength: 6 }), fc.integer({ min: 1, max: 2500 }))
  .map(([cs, n]) => cs.join('').repeat(Math.max(1, Math.floor(n / cs.length))))

const text = fc.oneof(
  { weight: 3, arbitrary: fc.string({ unit: 'grapheme', maxLength: 20 }) },
  { weight: 2, arbitrary: bigString },
)

const item = fc.record({
  title: text,
  body: text,
  notes: fc.array(text, { maxLength: 3 }),
  meta: fc.record({ detail: text, n: fc.integer() }),
})

const pageRoot = fc
  .record({
    items: fc.array(item, { maxLength: 30 }),
    nextCursor: fc.option(fc.constant('c0'), { nil: null }),
    summary: text,
    total: fc.nat(),
  })
  .map((p) => ({ ...p, items: p.items.map((it, i) => ({ id: `id-${String(i).padStart(3, '0')}`, ...it })) }))

const plainRoot = fc.record({ report: item, extra: text, count: fc.nat() })

const truncatable = fc.subarray([
  'items[].title',
  'items[].notes[]',
  'items[].meta.detail',
  'summary',
  'report.body',
  'report.notes[]',
])

const capBytes = fc.constantFrom(2048, 8192, 32_768, RESULT_CAP_BYTES)

const fullAtFor = (path: string) => `opendeploy://full/${path || 'root'}`
const cursorFor = (it: unknown) => `after:${(it as Obj).id as string}`

// ---------------------------------------------------------------------------
// Checks

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** A changed string is a well-formed prefix of the original plus the marker, no larger than the biggest cap. */
function checkShortened(orig: string, res: unknown): void {
  expect(typeof res).toBe('string')
  const s = res as string
  expect(s.endsWith(TRUNCATION_MARKER)).toBe(true)
  expect(s.isWellFormed()).toBe(true)
  expect(orig.startsWith(s.slice(0, s.length - TRUNCATION_MARKER.length))).toBe(true)
  expect(Buffer.byteLength(s, 'utf8')).toBeLessThan(Buffer.byteLength(orig, 'utf8'))
  expect(Buffer.byteLength(s, 'utf8')).toBeLessThanOrEqual(STRING_CAPS[0])
}

/**
 * Compares a child of an object (or nested array) against the original and
 * records the owner-relative paths of changed strings in `changed`.
 */
function compareChild(orig: unknown, res: unknown, field: string, concrete: string, changed: string[]): void {
  if (typeof orig === 'string') {
    if (res !== orig) {
      checkShortened(orig, res)
      changed.push(field)
    }
    return
  }
  if (Array.isArray(orig)) {
    expect(Array.isArray(res)).toBe(true)
    const r = res as unknown[]
    expect(r.length).toBe(orig.length)
    orig.forEach((o, i) => compareChild(o, r[i], `${field}[${i}]`, `${concrete}[${i}]`, changed))
    return
  }
  if (isObj(orig)) {
    compareObject(orig, res, concrete)
    return
  }
  expect(res).toEqual(orig)
}

/** Every object whose strings were shortened carries `truncated: { fields, fullAt }` naming them. */
function compareObject(orig: Obj, res: unknown, path: string, rootExtras: string[] = []): void {
  expect(isObj(res)).toBe(true)
  const r = res as Obj
  const allowed = new Set([...Object.keys(orig), 'truncated', ...rootExtras])
  for (const k of Object.keys(r)) expect(allowed.has(k)).toBe(true)

  const changed: string[] = []
  for (const k of Object.keys(orig)) {
    if (rootExtras.length > 0 && (k === 'items' || k === 'nextCursor')) continue // checked by the caller
    compareChild(orig[k], r[k], k, path ? `${path}.${k}` : k, changed)
  }
  if (rootExtras.length > 0) {
    const items = orig.items as unknown[]
    const kept = r.items as unknown[]
    items.slice(0, kept.length).forEach((o, i) => compareChild(o, kept[i], `items[${i}]`, `items[${i}]`, changed))
  }

  if (changed.length === 0) {
    expect(r.truncated).toBeUndefined()
  } else {
    expect(isObj(r.truncated)).toBe(true)
    const mark = r.truncated as { fields: string[]; fullAt: string }
    expect(mark.fullAt).toBe(fullAtFor(path))
    for (const f of changed) expect(mark.fields).toContain(f)
  }
}

// ---------------------------------------------------------------------------

describe('Property 28: capResult keeps results within the cap and flags every change', () => {
  it('returns a value within the cap or result_too_large, and marks every shortened item or page', () => {
    fc.assert(
      fc.property(
        fc.oneof(pageRoot, plainRoot),
        truncatable,
        capBytes,
        fc.boolean(),
        (input, fields, cap, withCursor) => {
          const snapshot = structuredClone(input)
          const inputBytes = jsonBytes(input)
          const out = capResult(input as Obj, {
            truncatable: fields,
            fullAt: (_item, path) => fullAtFor(path),
            cursorAfter: withCursor ? cursorFor : undefined,
            capBytes: cap,
          })

          // The input is never mutated.
          expect(input).toEqual(snapshot)

          if (!out.ok) {
            expect(out.errorCode).toBe('result_too_large')
            expect(inputBytes).toBeGreaterThan(cap)
            expect(out.details).toEqual({ sizeBytes: inputBytes, capBytes: cap, fullAt: fullAtFor('') })
            return
          }

          // Never above the cap, and the reported size is the real size.
          const size = jsonBytes(out.value)
          expect(size).toBeLessThanOrEqual(cap)
          expect(out.sizeBytes).toBe(size)

          // Within the cap: the same object, unchanged.
          if (inputBytes <= cap) {
            expect(out.value).toBe(input)
            expect(out.changed).toBe(false)
            return
          }

          expect(out.changed).toBe(true)
          const res = out.value as Obj
          const orig = input as Obj

          if (res.pageShortened === true) {
            // A shortened page keeps a prefix and continues at the first dropped item.
            expect(withCursor).toBe(true)
            const items = orig.items as Obj[]
            const kept = res.items as Obj[]
            expect(kept.length).toBeGreaterThanOrEqual(1)
            expect(kept.length).toBeLessThan(items.length)
            expect(res.nextCursor).toBe(cursorFor(items[kept.length - 1]))
            compareObject(orig, res, '', ['pageShortened'])
          } else {
            expect(res.pageShortened).toBeUndefined()
            compareObject(orig, res, '')
          }

          // A changed result always carries a flag somewhere.
          const json = JSON.stringify(res)
          expect(json.includes('"truncated":{') || res.pageShortened === true).toBe(true)
        },
      ),
      { numRuns: 200 },
    )
  })
})

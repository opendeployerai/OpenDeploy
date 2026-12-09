import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { PAGE_MAX, decodeCursor, encodeCursor, hashFilters, pageText, paginate, type PaginateScope } from './results'
// Feature: mcp-server, Property 29
// Pagination covers every item exactly once: following nextCursor through a
// stable list returns each item once and in order, cursors that were altered
// or issued by another tool or filter set are refused, and byte-limited text
// pages reassemble to the original text.
// **Validates: Requirements 19.2, 22.3**

const RUNS = { numRuns: 150 }

type Item = { id: string; n: number }
const key = (i: Item) => i.id

/** Unique keys in a total order (ascending or descending), as `paginate` requires. */
const itemsArb: fc.Arbitrary<Item[]> = fc
  .tuple(fc.uniqueArray(fc.string({ minLength: 1, maxLength: 12 }), { maxLength: 450, size: 'max' }), fc.boolean())
  .map(([ids, descending]) => {
    const sorted = [...ids].sort()
    if (descending) sorted.reverse()
    return sorted.map((id, n) => ({ id, n }))
  })

// Bias toward small limits so long walks are common, while still covering the whole 1..200 range.
const limitArb = fc.oneof(fc.integer({ min: 1, max: 10 }), fc.integer({ min: 1, max: PAGE_MAX }))

const toolArb = fc.constantFrom('list_changes', 'list_projects', 'list_stories', 'list_deployments', 'list_audit')
const filtersArb = fc.dictionary(
  fc.constantFrom('type', 'name', 'modifier', 'status', 'project'),
  fc.oneof(fc.string({ maxLength: 8 }), fc.integer(), fc.boolean()),
  { maxKeys: 4 },
)
const scopeArb: fc.Arbitrary<PaginateScope> = fc
  .tuple(toolArb, filtersArb, fc.option(fc.date({ noInvalidDate: true }).map((d) => d.toISOString()), { nil: undefined }))
  .map(([tool, filters, listingAt]) => ({ tool, filterHash: hashFilters(filters), listingAt }))

/** Walks the list from no cursor; returns every page. Fails the property if a page is refused. */
function walk(items: Item[], limit: number, scope: PaginateScope): Item[][] {
  const pages: Item[][] = []
  let cursor: string | undefined
  // A correct walk needs at most ceil(n / limit) + 1 calls; bound it so a bug cannot loop forever.
  for (let guard = 0; guard <= items.length + 1; guard += 1) {
    const r = paginate(items, key, { cursor, limit }, scope)
    if (!r.ok) throw new Error(`page refused: ${r.reason}`)
    pages.push(r.page.items)
    expect(r.page.items.length).toBeLessThanOrEqual(limit)
    if (r.page.nextCursor === null) return pages
    expect(r.page.items.length).toBe(limit)
    cursor = r.page.nextCursor
  }
  throw new Error('walk did not end')
}

describe('Property 29: pagination covers every item exactly once', () => {
  it('following nextCursor returns every item exactly once, in order, for any limit 1..200', () => {
    fc.assert(
      fc.property(itemsArb, limitArb, scopeArb, (items, limit, scope) => {
        const pages = walk(items, limit, scope)
        const flat = pages.flat()
        expect(flat).toEqual(items)
        expect(new Set(flat.map(key)).size).toBe(items.length)
        expect(pages.length).toBe(Math.max(1, Math.ceil(items.length / limit)))
      }),
      RUNS,
    )
  })

  it('an altered cursor is refused with bad_cursor, never misread', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.'
    fc.assert(
      fc.property(
        itemsArb.filter((xs) => xs.length >= 2),
        scopeArb,
        fc.nat(),
        fc.constantFrom(...alphabet),
        (items, scope, at, replacement) => {
          const first = paginate(items, key, { limit: 1 }, scope)
          expect(first.ok).toBe(true)
          if (!first.ok || first.page.nextCursor === null) return
          const cursor = first.page.nextCursor
          const i = at % cursor.length
          fc.pre(cursor[i] !== replacement)
          const altered = cursor.slice(0, i) + replacement + cursor.slice(i + 1)
          expect(decodeCursor(altered)).toBeNull()
          expect(paginate(items, key, { cursor: altered, limit: 1 }, scope)).toEqual({ ok: false, reason: 'bad_cursor' })
        },
      ),
      RUNS,
    )
  })

  it('a garbage or truncated cursor is refused with bad_cursor', () => {
    fc.assert(
      fc.property(
        itemsArb,
        scopeArb,
        fc.oneof(
          fc.string({ maxLength: 80 }),
          fc.base64String({ maxLength: 80 }),
          // A real cursor cut short.
          fc.tuple(scopeArb, fc.string({ minLength: 1, maxLength: 12 }), fc.nat()).map(([s, k, n]) => {
            const c = encodeCursor({ v: 1, t: s.tool, f: s.filterHash, k })
            return c.slice(0, n % c.length)
          }),
        ),
        (items, scope, garbage) => {
          expect(paginate(items, key, { cursor: garbage, limit: 10 }, scope)).toEqual({ ok: false, reason: 'bad_cursor' })
        },
      ),
      RUNS,
    )
  })

  it('a cursor issued by another tool or for other filters is refused with cursor_mismatch', () => {
    fc.assert(
      fc.property(
        itemsArb.filter((xs) => xs.length >= 2),
        scopeArb,
        toolArb,
        filtersArb,
        fc.boolean(),
        (items, scope, otherTool, otherFilters, changeTool) => {
          const first = paginate(items, key, { limit: 1 }, scope)
          if (!first.ok || first.page.nextCursor === null) throw new Error('expected a next cursor')
          const other: PaginateScope = changeTool
            ? { ...scope, tool: otherTool }
            : { ...scope, filterHash: hashFilters(otherFilters) }
          fc.pre(other.tool !== scope.tool || other.filterHash !== scope.filterHash)
          expect(paginate(items, key, { cursor: first.page.nextCursor, limit: 1 }, other)).toEqual({
            ok: false,
            reason: 'cursor_mismatch',
          })
        },
      ),
      RUNS,
    )
  })

  it('a cursor from another listing is refused with stale_cursor', () => {
    fc.assert(
      fc.property(
        itemsArb.filter((xs) => xs.length >= 2),
        scopeArb,
        fc.date({ noInvalidDate: true }).map((d) => d.toISOString()),
        fc.date({ noInvalidDate: true }).map((d) => d.toISOString()),
        (items, scope, listingA, listingB) => {
          fc.pre(listingA !== listingB)
          const first = paginate(items, key, { limit: 1 }, { ...scope, listingAt: listingA })
          if (!first.ok || first.page.nextCursor === null) throw new Error('expected a next cursor')
          expect(paginate(items, key, { cursor: first.page.nextCursor, limit: 1 }, { ...scope, listingAt: listingB })).toEqual({
            ok: false,
            reason: 'stale_cursor',
          })
        },
      ),
      RUNS,
    )
  })

  it('pageText pages walked by nextOffset reassemble the exact text, each page within maxBytes', () => {
    const multiByte = fc.constantFrom('a', 'é', '€', '😀', '中', '\n', ' ', 'Z')
    const textArb = fc.oneof(
      fc.string({ unit: 'binary', maxLength: 400 }),
      fc.array(multiByte, { maxLength: 400 }).map((cs) => cs.join('')),
    )
    fc.assert(
      fc.property(textArb, fc.integer({ min: 4, max: 300 }), (text, maxBytes) => {
        const total = Buffer.byteLength(text, 'utf8')
        const parts: string[] = []
        let offset: number | null = 0
        let calls = 0
        while (offset !== null) {
          calls += 1
          if (calls > total + 2) throw new Error('pageText walk did not end')
          const page = pageText(text, { offset, maxBytes })
          expect(page.offset).toBe(offset)
          expect(page.totalBytes).toBe(total)
          expect(Buffer.byteLength(page.text, 'utf8')).toBeLessThanOrEqual(maxBytes)
          if (page.nextOffset !== null) expect(page.nextOffset).toBeGreaterThan(offset)
          parts.push(page.text)
          offset = page.nextOffset
        }
        expect(parts.join('')).toBe(text)
      }),
      RUNS,
    )
  })
})

import { describe, expect, it } from 'vitest'
import {
  RESULT_CAP_BYTES,
  TRUNCATION_MARKER,
  buildSummary,
  capResult,
  clipSummary,
  cursorAfter,
  cursorFailure,
  decodeCursor,
  encodeCursor,
  hashFilters,
  jsonBytes,
  pageText,
  paginate,
  truncateUtf8,
  type CursorBody,
  type Page,
} from './results'

describe('clipSummary and buildSummary', () => {
  it('collapses whitespace and leaves short text alone', () => {
    expect(clipSummary('  Deployment   queued.\n\nNext: run  ')).toBe('Deployment queued. Next: run')
  })

  it('cuts at 500 characters and ends with an ellipsis', () => {
    const out = clipSummary('a'.repeat(800))
    expect(out).toHaveLength(500)
    expect(out.endsWith('…')).toBe(true)
  })

  it('does not split a surrogate pair', () => {
    const out = clipSummary('a'.repeat(498) + '😀'.repeat(10))
    expect(out.length).toBeLessThanOrEqual(500)
    expect(out).toBe('a'.repeat(498) + '…')
  })

  it('puts status and next action before the detail, so clipping keeps them', () => {
    const out = buildSummary({ status: 'Validation failed', nextAction: 'call get_deployment', detail: 'x'.repeat(1000) })
    expect(out.startsWith('Validation failed. Next: call get_deployment. ')).toBe(true)
    expect(out).toHaveLength(500)
  })
})

describe('cursors', () => {
  const body: CursorBody = { v: 1, t: 'list_deployments', f: hashFilters({ status: 'queued' }), k: 'dep_0042' }

  it('round-trips and is URL-safe', () => {
    const s = encodeCursor(body)
    expect(s).toMatch(/^[A-Za-z0-9_.-]+$/)
    expect(decodeCursor(s)).toEqual(body)
  })

  it('round-trips a listing keyset', () => {
    const listing: CursorBody = { v: 1, t: 'list_changes', f: 'h', k: { after: 'ApexClass:A', listingAt: '2025-01-01T00:00:00Z' } }
    expect(decodeCursor(encodeCursor(listing))).toEqual(listing)
  })

  it('returns null for malformed or altered cursors', () => {
    const s = encodeCursor(body)
    const [payload, sum] = s.split('.')
    const flipped = payload.slice(0, -2) + (payload.at(-2) === 'A' ? 'B' : 'A') + payload.at(-1)
    expect(decodeCursor('')).toBeNull()
    expect(decodeCursor('not a cursor')).toBeNull()
    expect(decodeCursor(payload)).toBeNull()
    expect(decodeCursor(`${flipped}.${sum}`)).toBeNull()
    expect(decodeCursor(`${payload}.AAAAAAAA`)).toBeNull()
    expect(decodeCursor(`${s}.x`)).toBeNull()
  })

  it('returns null for a well-signed body with the wrong shape', () => {
    // encodeCursor signs whatever it is given, so a cast produces a correctly signed wrong shape.
    const forge = (obj: unknown) => encodeCursor(obj as CursorBody)
    expect(decodeCursor(forge({ v: 2, t: 'x', f: 'y', k: 'z' }))).toBeNull()
    expect(decodeCursor(forge({ v: 1, t: '', f: 'y', k: 'z' }))).toBeNull()
    expect(decodeCursor(forge({ v: 1, t: 'x', f: 'y', k: 3 }))).toBeNull()
    expect(decodeCursor(forge({ v: 1, t: 'x', f: 'y', k: { after: 'a' } }))).toBeNull()
  })

  it('hashes filters independent of key order and undefined values', () => {
    expect(hashFilters({ a: 1, b: 'x', c: undefined })).toBe(hashFilters({ b: 'x', a: 1 }))
    expect(hashFilters({ a: 1 })).not.toBe(hashFilters({ a: 2 }))
  })
})

describe('paginate', () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ id: `id_${String(i).padStart(2, '0')}` }))
  const key = (x: { id: string }) => x.id
  const scope = { tool: 'list_deployments', filterHash: hashFilters({}) }

  it('walks every item exactly once', () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (;;) {
      const r = paginate(items, key, { cursor, limit: 3 }, scope)
      if (!r.ok) throw new Error(r.reason)
      expect(r.page.items.length).toBeLessThanOrEqual(3)
      seen.push(...r.page.items.map(key))
      if (!r.page.nextCursor) break
      cursor = r.page.nextCursor
    }
    expect(seen).toEqual(items.map(key))
  })

  it('returns no nextCursor when everything fits', () => {
    const r = paginate(items, key, { limit: 50 }, scope)
    expect(r.ok && r.page.nextCursor).toBeNull()
  })

  it('uses a keyset, so an inserted row does not shift the next page', () => {
    const first = paginate(items, key, { limit: 3 }, scope)
    if (!first.ok) throw new Error()
    const withInsert = [{ id: 'id_00a' }, ...items]
    const second = paginate(withInsert, key, { cursor: first.page.nextCursor!, limit: 3 }, scope)
    expect(second.ok && second.page.items.map(key)).toEqual(['id_03', 'id_04', 'id_05'])
  })

  it('continues after a deleted key', () => {
    const first = paginate(items, key, { limit: 3 }, scope)
    if (!first.ok) throw new Error()
    const withoutLast = items.filter((x) => x.id !== 'id_02')
    const second = paginate(withoutLast, key, { cursor: first.page.nextCursor!, limit: 3 }, scope)
    expect(second.ok && second.page.items.map(key)).toEqual(['id_03', 'id_04', 'id_05'])
  })

  it('refuses bad, mismatched, and stale cursors', () => {
    expect(paginate(items, key, { cursor: 'garbage', limit: 3 }, scope)).toEqual({ ok: false, reason: 'bad_cursor' })
    const c = cursorAfter('id_01', scope)
    expect(paginate(items, key, { cursor: c, limit: 3 }, { ...scope, tool: 'list_user_stories' })).toEqual({ ok: false, reason: 'cursor_mismatch' })
    expect(paginate(items, key, { cursor: c, limit: 3 }, { ...scope, filterHash: hashFilters({ x: 1 }) })).toEqual({ ok: false, reason: 'cursor_mismatch' })

    const listing = { tool: 'list_changes', filterHash: 'h', listingAt: '2025-01-01T00:00:00Z' }
    const lc = cursorAfter('id_01', listing)
    expect(paginate(items, key, { cursor: lc, limit: 3 }, listing).ok).toBe(true)
    expect(paginate(items, key, { cursor: lc, limit: 3 }, { ...listing, listingAt: '2025-01-02T00:00:00Z' })).toEqual({ ok: false, reason: 'stale_cursor' })
  })

  it('throws on a limit outside 1 to 200', () => {
    expect(() => paginate(items, key, { limit: 0 }, scope)).toThrow(RangeError)
    expect(() => paginate(items, key, { limit: 201 }, scope)).toThrow(RangeError)
  })

  it('maps refusals to invalid_input with details.cursor', () => {
    expect(cursorFailure('stale_cursor', 'list_changes')).toMatchObject({
      errorCode: 'invalid_input',
      details: { cursor: 'stale' },
      nextAction: 'Call list_changes again without a cursor.',
    })
    expect(cursorFailure('bad_cursor', 't').details.cursor).toBe('invalid')
    expect(cursorFailure('cursor_mismatch', 't').details.cursor).toBe('mismatch')
  })
})

describe('pageText', () => {
  it('splits on UTF-8 boundaries and reassembles to the original', () => {
    const text = 'héllo wörld 😀 日本語 '.repeat(50)
    const parts: string[] = []
    let offset: number | null = 0
    while (offset !== null) {
      const p = pageText(text, { offset, maxBytes: 7 })
      expect(Buffer.byteLength(p.text, 'utf8')).toBeLessThanOrEqual(7)
      parts.push(p.text)
      offset = p.nextOffset
    }
    expect(parts.join('')).toBe(text)
  })

  it('moves an offset inside a character back to its start', () => {
    const p = pageText('a😀b', { offset: 2, maxBytes: 16 })
    expect(p).toEqual({ text: '😀b', offset: 1, nextOffset: null, totalBytes: 6 })
  })

  it('returns an empty last page past the end', () => {
    expect(pageText('abc', { offset: 10, maxBytes: 4 })).toEqual({ text: '', offset: 3, nextOffset: null, totalBytes: 3 })
  })

  it('accepts bytes and rejects maxBytes below 4', () => {
    expect(pageText(new TextEncoder().encode('abcdef'), { maxBytes: 4 }).text).toBe('abcd')
    expect(() => pageText('abc', { maxBytes: 3 })).toThrow(RangeError)
  })
})

describe('truncateUtf8', () => {
  it('keeps the result within the byte limit including the marker', () => {
    const out = truncateUtf8('日'.repeat(1000), 256)
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(256)
    expect(out.endsWith(TRUNCATION_MARKER)).toBe(true)
    expect(out).not.toContain('\uFFFD')
  })
})

describe('capResult', () => {
  it('returns a result within the cap unchanged', () => {
    const v = { status: 'ok', note: 'x'.repeat(100) }
    const r = capResult(v, { fullAt: 'unused' })
    expect(r).toEqual({ ok: true, value: v, sizeBytes: jsonBytes(v), changed: false })
    if (r.ok) expect(r.value).toBe(v)
  })

  it('shortens truncatable fields, marks each changed item, and does not mutate the input', () => {
    const v = {
      id: 'dep_1',
      errors: Array.from({ length: 10 }, (_, i) => ({ file: `F${i}`, problem: 'p'.repeat(10_000) })),
    }
    const before = JSON.stringify(v)
    const r = capResult(v, { truncatable: ['errors[].problem'], fullAt: (_item, path) => `get_deployment ${path}` })
    expect(JSON.stringify(v)).toBe(before)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.changed).toBe(true)
    expect(r.sizeBytes).toBeLessThanOrEqual(RESULT_CAP_BYTES)
    expect(jsonBytes(r.value)).toBe(r.sizeBytes)
    const first = r.value.errors[0] as { problem: string; truncated?: unknown }
    expect(first.problem.endsWith(TRUNCATION_MARKER)).toBe(true)
    expect(first.truncated).toEqual({ fields: ['problem'], fullAt: 'get_deployment errors[0]' })
  })

  it('stops at the first string cap that fits', () => {
    // 5 × 20 KB: 16 KB caps leave ~80 KB, 4 KB caps fit.
    const v = { parts: Array.from({ length: 5 }, () => ({ text: 'x'.repeat(20_000) })) }
    const r = capResult(v, { fullAt: 'f' })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const text = (r.value.parts[0] as { text: string }).text
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(4096)
    expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(1024)
  })

  it('shortens strings over 4 KB even when not listed, but leaves short unlisted strings', () => {
    const v = { content: 'c'.repeat(70_000), name: 'n'.repeat(100) }
    const r = capResult(v, { fullAt: 'read_project_file path=a offset=0' })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.name).toBe(v.name)
    expect(r.value).toMatchObject({ truncated: { fields: ['content'], fullAt: 'read_project_file path=a offset=0' } })
  })

  it('shortens a page and points nextCursor at the first dropped item', () => {
    const scope = { tool: 'list_x', filterHash: 'h' }
    const items = Array.from({ length: 200 }, (_, i) => ({ id: `id_${String(i).padStart(3, '0')}`, body: 'b'.repeat(900) }))
    const page: Page<{ id: string; body: string }> = { items, nextCursor: null, total: 200 }
    const r = capResult(page, { fullAt: 'f', cursorAfter: (item) => cursorAfter((item as { id: string }).id, scope) })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.pageShortened).toBe(true)
    expect(r.sizeBytes).toBeLessThanOrEqual(RESULT_CAP_BYTES)
    const kept = r.value.items.length
    expect(kept).toBeGreaterThan(0)
    expect(kept).toBeLessThan(200)
    const next = paginate(items, (x) => x.id, { cursor: r.value.nextCursor!, limit: 1 }, scope)
    expect(next.ok && next.page.items[0].id).toBe(items[kept].id)
  })

  it('refuses with result_too_large when nothing else works', () => {
    const v = { blobs: Array.from({ length: 400 }, (_, i) => ({ k: `key_${i}`, n: 'n'.repeat(200) })) }
    const r = capResult(v, { fullAt: 'opendeploy://jobs/j1/log' })
    expect(r).toEqual({
      ok: false,
      errorCode: 'result_too_large',
      details: { sizeBytes: jsonBytes(v), capBytes: RESULT_CAP_BYTES, fullAt: 'opendeploy://jobs/j1/log' },
    })
  })

  it('refuses an oversized page when no cursor function is given', () => {
    const page = { items: Array.from({ length: 200 }, () => ({ body: 'b'.repeat(900) })), nextCursor: null }
    const r = capResult(page, { fullAt: 'f' })
    expect(r.ok).toBe(false)
  })
})

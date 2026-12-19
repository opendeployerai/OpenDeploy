// Result size, truncation, and pagination (R19.1 to R19.3, R10.3).
//
// Pure functions, no storage and no SDK imports, so the stdio bundle and the
// HTTP route share them and fast-check can drive them directly.
//
// - `clipSummary` and `buildSummary` keep the text summary at 500 characters
//   with the status and next action first (R10.3).
// - `encodeCursor`, `decodeCursor`, and `paginate` implement opaque keyset
//   cursors bound to one tool and one set of filters (R19.2).
// - `pageText` splits logs and files into byte-limited pages on UTF-8
//   boundaries.
// - `capResult` keeps `structuredContent` at or below 64 KB, never silently
//   (R19.1, R19.3).

import { createHash } from 'node:crypto'
import type { ErrorCode } from './errors'

// ---------------------------------------------------------------------------
// Limits

export const RESULT_CAP_BYTES = 65_536
export const SUMMARY_MAX_CHARS = 500
export const PAGE_DEFAULT = 50
export const PAGE_MAX = 200
/** `opendeploy://jobs/{id}/log` page size, so a page plus its wrapper stays under the cap (R22.3). */
export const LOG_PAGE_BYTES = 48 * 1024
/** `read_project_file` default and maximum `maxBytes`. */
export const FILE_PAGE_DEFAULT_BYTES = 48 * 1024
export const FILE_PAGE_MAX_BYTES = 60 * 1024
/** Strings longer than this are shortened even when the tool does not list them. */
export const LONG_STRING_BYTES = 4 * 1024
/** String caps tried in order by `capResult` step 2. */
export const STRING_CAPS = [16 * 1024, 4 * 1024, 1024, 256] as const
export const TRUNCATION_MARKER = '… [truncated]'

// ---------------------------------------------------------------------------
// Shared result shapes

/** A list result (R19.2). Structurally the same as `Page` in `mcp/schema.ts`. */
export type Page<T> = { items: T[]; nextCursor: string | null; total?: number; pageShortened?: boolean }

/** Set on an item whose text fields were shortened (R19.3). `fullAt` is a resource URI or a tool call string. */
export type TruncationMark = { fields: string[]; fullAt: string }

// ---------------------------------------------------------------------------
// Summary

/**
 * Collapses whitespace and cuts at 500 characters, ending with `…` when it
 * cut. Never splits a surrogate pair.
 */
export function clipSummary(text: string, max: number = SUMMARY_MAX_CHARS): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= max) return collapsed
  let end = max - 1
  const code = collapsed.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return collapsed.slice(0, end) + '…'
}

/**
 * Builds a summary with the status first and the next action second, so a
 * clip only ever removes the trailing detail.
 */
export function buildSummary(parts: { status: string; nextAction?: string; detail?: string }): string {
  const segments = [ensurePeriod(parts.status)]
  if (parts.nextAction) segments.push(ensurePeriod(`Next: ${parts.nextAction}`))
  if (parts.detail) segments.push(parts.detail)
  return clipSummary(segments.join(' '))
}

/**
 * The Read_Time sentence of a summary (org-metadata-cache R10.1): when the
 * Org_Detail was read, and a hint when the copy is past its Freshness_Limit.
 * `refreshInput` names the tool input that reads the org again.
 */
export function readTimeNote(what: string, readAt: string | null, stale: boolean, refreshInput = 'refresh'): string | null {
  if (readAt === null) return null
  return stale
    ? `${what} read at ${readAt}, older than its freshness limit; pass ${refreshInput} true to read it again.`
    : `${what} read at ${readAt}.`
}

function ensurePeriod(s: string): string {
  const t = s.trim()
  return /[.!?]$/.test(t) ? t : `${t}.`
}

// ---------------------------------------------------------------------------
// Cursors

/** Keyset for a cached org listing (`list_changes`). */
export type ListingKeyset = { after: string; listingAt: string }

/** `k` is the sort key of the last item returned, never an offset. */
export type CursorBody = { v: 1; t: string; f: string; k: string | ListingKeyset }

const B64URL = /^[A-Za-z0-9_-]+$/

function checksum(json: string): string {
  return createHash('sha256').update(json, 'utf8').digest().subarray(0, 6).toString('base64url')
}

/** Opaque, URL-safe: `base64url(json).checksum`. */
export function encodeCursor(c: CursorBody): string {
  const json = JSON.stringify({ v: c.v, t: c.t, f: c.f, k: c.k })
  return `${Buffer.from(json, 'utf8').toString('base64url')}.${checksum(json)}`
}

/** `null` for anything malformed or altered. */
export function decodeCursor(s: string): CursorBody | null {
  if (typeof s !== 'string' || s.length === 0) return null
  const parts = s.split('.')
  if (parts.length !== 2) return null
  const [payload, sum] = parts
  if (!B64URL.test(payload) || !B64URL.test(sum)) return null
  const bytes = Buffer.from(payload, 'base64url')
  // Reject non-canonical encodings so two strings never mean the same cursor.
  if (bytes.toString('base64url') !== payload) return null
  const json = bytes.toString('utf8')
  if (checksum(json) !== sum) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return null
  }
  if (!isPlainObject(parsed)) return null
  const keys = Object.keys(parsed).sort().join(',')
  if (keys !== 'f,k,t,v') return null
  const { v, t, f, k } = parsed
  if (v !== 1 || typeof t !== 'string' || t.length === 0 || typeof f !== 'string') return null
  if (typeof k === 'string') return { v: 1, t, f, k }
  if (
    isPlainObject(k) &&
    Object.keys(k).sort().join(',') === 'after,listingAt' &&
    typeof k.after === 'string' &&
    typeof k.listingAt === 'string'
  ) {
    return { v: 1, t, f, k: { after: k.after, listingAt: k.listingAt } }
  }
  return null
}

/** Stable hash of a tool's filters for the cursor's `f` field. Key order and `undefined` values do not matter. */
export function hashFilters(filters: unknown): string {
  return createHash('sha256').update(stableStringify(filters), 'utf8').digest().subarray(0, 12).toString('base64url')
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value ?? null)
}

// ---------------------------------------------------------------------------
// Pagination

export type CursorRefusal = 'bad_cursor' | 'stale_cursor' | 'cursor_mismatch'

export type PaginateScope = {
  tool: string
  filterHash: string
  /** Set for cached listings: a cursor from another listing is `stale_cursor`. */
  listingAt?: string
}

export type PaginateResult<T> = { ok: true; page: Page<T> } | { ok: false; reason: CursorRefusal }

/**
 * Returns one page of `items`, which must already be in a total order with
 * unique, stable keys. The next page starts after the item whose key is in
 * the cursor. If that item is gone, it starts at the first item that sorts
 * after the key in the list's direction, so rows added or removed between
 * pages never shift or duplicate the rest.
 *
 * `limit` must be an integer from 1 to 200; the input schema enforces this,
 * so anything else is a programming error and throws.
 */
export function paginate<T>(
  items: readonly T[],
  key: (item: T) => string,
  page: { cursor?: string; limit: number },
  scope: PaginateScope,
): PaginateResult<T> {
  const { limit } = page
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) {
    throw new RangeError(`paginate: limit must be an integer from 1 to ${PAGE_MAX}, got ${limit}`)
  }

  let start = 0
  if (page.cursor !== undefined) {
    const body = decodeCursor(page.cursor)
    if (!body) return { ok: false, reason: 'bad_cursor' }
    if (body.t !== scope.tool || body.f !== scope.filterHash) return { ok: false, reason: 'cursor_mismatch' }
    let after: string
    if (scope.listingAt !== undefined) {
      if (typeof body.k === 'string') return { ok: false, reason: 'bad_cursor' }
      if (body.k.listingAt !== scope.listingAt) return { ok: false, reason: 'stale_cursor' }
      after = body.k.after
    } else {
      if (typeof body.k !== 'string') return { ok: false, reason: 'bad_cursor' }
      after = body.k
    }
    start = startAfter(items, key, after)
  }

  const slice = items.slice(start, start + limit)
  const more = start + slice.length < items.length
  const nextCursor =
    more && slice.length > 0 ? encodeCursor(cursorBodyAfter(key(slice[slice.length - 1]), scope)) : null
  return { ok: true, page: { items: slice, nextCursor, total: items.length } }
}

/** The cursor that continues after the item with key `lastKey`. `capResult` uses it when it shortens a page. */
export function cursorAfter(lastKey: string, scope: PaginateScope): string {
  return encodeCursor(cursorBodyAfter(lastKey, scope))
}

function cursorBodyAfter(lastKey: string, scope: PaginateScope): CursorBody {
  return {
    v: 1,
    t: scope.tool,
    f: scope.filterHash,
    k: scope.listingAt !== undefined ? { after: lastKey, listingAt: scope.listingAt } : lastKey,
  }
}

function startAfter<T>(items: readonly T[], key: (item: T) => string, after: string): number {
  const keys = items.map(key)
  const exact = keys.indexOf(after)
  if (exact >= 0) return exact + 1
  const descending = keys.length > 1 && keys[0] > keys[keys.length - 1]
  const next = keys.findIndex((k) => (descending ? k < after : k > after))
  return next < 0 ? items.length : next
}

/** How a refused cursor is reported: `invalid_input` with `details.cursor` (R17). */
export type CursorFailure = {
  errorCode: Extract<ErrorCode, 'invalid_input'>
  message: string
  nextAction: string
  details: { cursor: 'invalid' | 'stale' | 'mismatch' }
}

export function cursorFailure(reason: CursorRefusal, tool: string): CursorFailure {
  switch (reason) {
    case 'bad_cursor':
      return {
        errorCode: 'invalid_input',
        message: 'The cursor is not valid. It may have been changed or cut short.',
        nextAction: `Call ${tool} again without a cursor, or pass the nextCursor value exactly as returned.`,
        details: { cursor: 'invalid' },
      }
    case 'stale_cursor':
      return {
        errorCode: 'invalid_input',
        message: 'The cursor belongs to an older listing that has since been replaced.',
        nextAction: `Call ${tool} again without a cursor.`,
        details: { cursor: 'stale' },
      }
    case 'cursor_mismatch':
      return {
        errorCode: 'invalid_input',
        message: 'The cursor was issued by another tool or for other filters.',
        nextAction: `Call ${tool} with the same filters that returned the cursor, or without a cursor.`,
        details: { cursor: 'mismatch' },
      }
  }
}

// ---------------------------------------------------------------------------
// Byte-limited text pages (logs and files)

export type TextPage = {
  text: string
  /** Byte offset where this page starts (moved back to a character boundary if needed). */
  offset: number
  /** Byte offset of the next page, or `null` at the end. */
  nextOffset: number | null
  totalBytes: number
}

/**
 * Returns at most `maxBytes` bytes of `content` starting at byte `offset`,
 * cut on UTF-8 boundaries. Concatenating every page from offset 0 returns
 * the original text. An offset inside a character moves back to its start.
 * `maxBytes` must be at least 4 so any character fits.
 */
export function pageText(content: string | Uint8Array, opts: { offset?: number; maxBytes: number }): TextPage {
  const { maxBytes } = opts
  const requested = opts.offset ?? 0
  if (!Number.isInteger(maxBytes) || maxBytes < 4) throw new RangeError(`pageText: maxBytes must be an integer of at least 4, got ${maxBytes}`)
  if (!Number.isInteger(requested) || requested < 0) throw new RangeError(`pageText: offset must be a non-negative integer, got ${requested}`)

  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content.buffer, content.byteOffset, content.byteLength)
  const totalBytes = bytes.length
  if (requested >= totalBytes) return { text: '', offset: totalBytes, nextOffset: null, totalBytes }

  const offset = boundaryAtOrBefore(bytes, requested)
  let end = Math.min(offset + maxBytes, totalBytes)
  if (end < totalBytes) end = boundaryAtOrBefore(bytes, end)
  if (end <= offset) end = Math.min(offset + maxBytes, totalBytes) // invalid UTF-8 run: cut by bytes
  return {
    text: bytes.subarray(offset, end).toString('utf8'),
    offset,
    nextOffset: end < totalBytes ? end : null,
    totalBytes,
  }
}

/** Largest index `<= i` that does not start on a UTF-8 continuation byte (backs up at most 3 bytes). */
function boundaryAtOrBefore(bytes: Uint8Array, i: number): number {
  let j = i
  while (j > 0 && i - j < 3 && (bytes[j] & 0xc0) === 0x80) j -= 1
  return (bytes[j] & 0xc0) === 0x80 ? i : j
}

/**
 * Shortens `s` so it plus the marker is at most `maxBytes` UTF-8 bytes, cut
 * on a character boundary. Returns `s` unchanged when it already fits.
 */
export function truncateUtf8(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s
  const room = Math.max(0, maxBytes - Buffer.byteLength(TRUNCATION_MARKER, 'utf8'))
  const bytes = Buffer.from(s, 'utf8')
  const cut = boundaryAtOrBefore(bytes, room)
  return bytes.subarray(0, cut).toString('utf8') + TRUNCATION_MARKER
}

// ---------------------------------------------------------------------------
// The result cap

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8')
}

export type CapOptions = {
  /** Output fields that may be cut, by JSON path such as `errors[].problem` or `content` (R19.3). */
  truncatable?: readonly string[]
  /**
   * Where the full content can be read in pages: a resource URI or a tool
   * call string. A function gets the item being marked and its concrete path
   * (`''` for the root, `errors[2]` for an element).
   */
  fullAt: string | ((item: Record<string, unknown>, itemPath: string) => string)
  /**
   * For a `Page` result: the cursor that continues after `item`. Needed to
   * shorten a page; without it an oversized page is refused.
   */
  cursorAfter?: (item: unknown) => string
  capBytes?: number
}

export type CapOutcome<T> =
  | { ok: true; value: T; sizeBytes: number; changed: boolean }
  | {
      ok: false
      errorCode: Extract<ErrorCode, 'result_too_large'>
      details: { sizeBytes: number; capBytes: number; fullAt: string }
    }

type Candidate = {
  container: Record<string, unknown> | unknown[]
  key: string | number
  owner: Record<string, unknown>
  field: string
  original: string
}

/**
 * Keeps a redacted `structuredContent` at or below the cap:
 *
 * 1. Within the cap: returned unchanged (the same object).
 * 2. Shortens `truncatable` fields and any string over 4 KB at 16 KB, 4 KB,
 *    1 KB, then 256 bytes, re-measuring after each round. Every changed item
 *    gets `truncated: { fields, fullAt }`.
 * 3. A `Page` still too large drops items from the end, sets `pageShortened`
 *    and a `nextCursor` that starts at the first dropped item.
 * 4. Otherwise `result_too_large`.
 *
 * The input is never mutated.
 */
export function capResult<T>(value: T, opts: CapOptions): CapOutcome<T> {
  const capBytes = opts.capBytes ?? RESULT_CAP_BYTES
  const originalBytes = jsonBytes(value)
  if (originalBytes <= capBytes) return { ok: true, value, sizeBytes: originalBytes, changed: false }

  const work = structuredClone(value) as unknown
  const listed = new Set(opts.truncatable ?? [])
  const candidates: Candidate[] = []
  const ownerPaths = new Map<Record<string, unknown>, string>()
  collect(work, '', '', null, null, '', listed, candidates, ownerPaths)

  const rootFullAt = resolveFullAt(opts, isPlainObject(work) ? work : {}, '')
  const marked = new Map<Record<string, unknown>, Set<string>>()
  const priorMarks = new Map<Record<string, unknown>, unknown>()

  for (const cap of STRING_CAPS) {
    let changedThisRound = false
    for (const c of candidates) {
      const container = c.container as Record<string | number, unknown>
      if (Buffer.byteLength(container[c.key] as string, 'utf8') <= cap) continue
      container[c.key] = truncateUtf8(c.original, cap)
      changedThisRound = true
      let fields = marked.get(c.owner)
      if (!fields) {
        fields = new Set()
        marked.set(c.owner, fields)
        priorMarks.set(c.owner, c.owner.truncated)
      }
      fields.add(c.field)
    }
    if (!changedThisRound) continue
    for (const [owner, fields] of marked) {
      owner.truncated = mergeMark(priorMarks.get(owner), [...fields], resolveFullAt(opts, owner, ownerPaths.get(owner) ?? ''))
    }
    const size = jsonBytes(work)
    if (size <= capBytes) return { ok: true, value: work as T, sizeBytes: size, changed: true }
  }

  if (isPage(work) && opts.cursorAfter) {
    const shortened = shortenPage(work, opts.cursorAfter, capBytes)
    if (shortened) return { ok: true, value: shortened.value as T, sizeBytes: shortened.size, changed: true }
  }

  return { ok: false, errorCode: 'result_too_large', details: { sizeBytes: originalBytes, capBytes, fullAt: rootFullAt } }
}

function resolveFullAt(opts: CapOptions, item: Record<string, unknown>, path: string): string {
  return typeof opts.fullAt === 'string' ? opts.fullAt : opts.fullAt(item, path)
}

function mergeMark(prior: unknown, fields: string[], fullAt: string): TruncationMark {
  if (isPlainObject(prior) && Array.isArray(prior.fields)) {
    const all = new Set<string>([...prior.fields.filter((f): f is string => typeof f === 'string'), ...fields])
    return { fields: [...all], fullAt: typeof prior.fullAt === 'string' ? prior.fullAt : fullAt }
  }
  return { fields, fullAt }
}

/**
 * Walks the value and records every string that may be shortened.
 * `pattern` uses `[]` for array elements (matched against `truncatable`);
 * `field` is the path relative to the nearest enclosing object (the owner).
 */
function collect(
  node: unknown,
  pattern: string,
  concrete: string,
  owner: Record<string, unknown> | null,
  container: Record<string, unknown> | unknown[] | null,
  field: string,
  listed: ReadonlySet<string>,
  out: Candidate[],
  ownerPaths: Map<Record<string, unknown>, string>,
  key?: string | number,
): void {
  if (typeof node === 'string') {
    if (!owner || !container || key === undefined) return
    if (listed.has(pattern) || Buffer.byteLength(node, 'utf8') > LONG_STRING_BYTES) {
      out.push({ container, key, owner, field, original: node })
    }
    return
  }
  if (Array.isArray(node)) {
    node.forEach((child, i) => {
      collect(child, `${pattern}[]`, `${concrete}[${i}]`, owner, node, `${field}[${i}]`, listed, out, ownerPaths, i)
    })
    return
  }
  if (isPlainObject(node)) {
    ownerPaths.set(node, concrete)
    for (const k of Object.keys(node)) {
      if (k === 'truncated' && isPlainObject(node[k])) continue
      const childPattern = pattern ? `${pattern}.${k}` : k
      const childConcrete = concrete ? `${concrete}.${k}` : k
      collect(node[k], childPattern, childConcrete, node, node, k, listed, out, ownerPaths, k)
    }
  }
}

function isPage(v: unknown): v is Page<unknown> & Record<string, unknown> {
  return isPlainObject(v) && Array.isArray(v.items) && 'nextCursor' in v
}

function shortenPage(
  page: Page<unknown> & Record<string, unknown>,
  cursorAfterItem: (item: unknown) => string,
  capBytes: number,
): { value: Page<unknown>; size: number } | null {
  const build = (keep: number) => ({
    ...page,
    items: page.items.slice(0, keep),
    nextCursor: cursorAfterItem(page.items[keep - 1]),
    pageShortened: true,
  })
  // Size grows with the number of kept items; binary search, then confirm.
  let lo = 1
  let hi = page.items.length - 1
  let best = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (jsonBytes(build(mid)) <= capBytes) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  for (let keep = best; keep >= 1; keep -= 1) {
    const candidate = build(keep)
    const size = jsonBytes(candidate)
    if (size <= capBytes) return { value: candidate, size }
  }
  return null
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

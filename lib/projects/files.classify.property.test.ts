// Feature: pipeline-project-ux-and-org-tracking, Property 10: Content classification
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { classifyContent, MAX_VIEW_BYTES, SNIFF_BYTES } from './files'

/**
 * Reference UTF-8 check written independently of TextDecoder (Unicode Table 3-7).
 * When `allowCutTail` is set, a valid but incomplete sequence at the very end is accepted,
 * which models a multi-byte character cut at the 8 KB edge.
 */
function isValidUtf8(bytes: Uint8Array, allowCutTail: boolean): boolean {
  let i = 0
  while (i < bytes.length) {
    const b = bytes[i]
    if (b <= 0x7f) {
      i++
      continue
    }
    let need: number
    let lo = 0x80
    let hi = 0xbf
    if (b >= 0xc2 && b <= 0xdf) need = 1
    else if (b >= 0xe0 && b <= 0xef) {
      need = 2
      if (b === 0xe0) lo = 0xa0
      if (b === 0xed) hi = 0x9f
    } else if (b >= 0xf0 && b <= 0xf4) {
      need = 3
      if (b === 0xf0) lo = 0x90
      if (b === 0xf4) hi = 0x8f
    } else return false
    for (let k = 1; k <= need; k++) {
      const j = i + k
      if (j >= bytes.length) return allowCutTail
      const c = bytes[j]
      const min = k === 1 ? lo : 0x80
      const max = k === 1 ? hi : 0xbf
      if (c < min || c > max) return false
    }
    i += need + 1
  }
  return true
}

function expected(bytes: Buffer, size: number): 'text' | 'binary' | 'too_large' {
  if (size > MAX_VIEW_BYTES) return 'too_large'
  const head = bytes.subarray(0, SNIFF_BYTES)
  if (head.includes(0)) return 'binary'
  const cut = head.length < bytes.length || head.length < size
  return isValidUtf8(head, cut) ? 'text' : 'binary'
}

/** Text without NUL, including multi-byte and astral characters. */
const textArb = fc.string({ unit: 'grapheme', maxLength: 40 }).map((s) => s.replace(/\0/g, ''))

/** A chunk of either valid UTF-8 text or arbitrary bytes. */
const chunkArb = fc.oneof(
  { weight: 3, arbitrary: textArb.map((s) => Buffer.from(s, 'utf8')) },
  { weight: 1, arbitrary: fc.uint8Array({ maxLength: 6 }).map((a) => Buffer.from(a)) },
)

/** Buffers built from chunks, optionally behind ASCII filler so content lands near the 8 KB edge. */
const bufferArb = fc
  .tuple(
    fc.oneof(fc.constant(0), fc.integer({ min: SNIFF_BYTES - 12, max: SNIFF_BYTES + 4 })),
    fc.array(chunkArb, { maxLength: 12 }),
  )
  .map(([filler, chunks]) => Buffer.concat([Buffer.alloc(filler, 0x61), ...chunks]))

describe('Property 10: Content classification', () => {
  // **Validates: Requirements 5.8**
  it('matches the reference classification for generated buffers and sizes', () => {
    fc.assert(
      fc.property(
        bufferArb,
        fc.oneof(
          { weight: 3, arbitrary: fc.constant(-1) },
          { weight: 1, arbitrary: fc.integer({ min: MAX_VIEW_BYTES - 2, max: MAX_VIEW_BYTES + 1024 }) },
        ),
        (bytes, sizeChoice) => {
          const size = sizeChoice < 0 ? bytes.length : sizeChoice
          expect(classifyContent(bytes, size)).toBe(expected(bytes, size))
        },
      ),
      { numRuns: 300 },
    )
  })

  it('returns too_large exactly when the size is over 2 MB', () => {
    fc.assert(
      fc.property(bufferArb, fc.integer({ min: 0, max: MAX_VIEW_BYTES * 2 }), (bytes, size) => {
        const kind = classifyContent(bytes, size)
        expect(kind === 'too_large').toBe(size > MAX_VIEW_BYTES)
      }),
      { numRuns: 200 },
    )
  })

  it('treats a multi-byte character cut at the 8 KB edge as text, and later bad bytes as ignored', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('é', '€', '😀', '中'),
        fc.integer({ min: 1, max: 3 }),
        fc.uint8Array({ maxLength: 16 }),
        (ch, back, tail) => {
          const encoded = Buffer.from(ch, 'utf8')
          const offset = Math.min(back, encoded.length - 1)
          // The character starts `offset` bytes before the edge, so it straddles it.
          const bytes = Buffer.concat([Buffer.alloc(SNIFF_BYTES - offset, 0x61), encoded, Buffer.from(tail)])
          expect(classifyContent(bytes, bytes.length)).toBe('text')
        },
      ),
      { numRuns: 100 },
    )
  })

  it('returns binary when the first 8 KB holds a NUL or an invalid byte', () => {
    fc.assert(
      fc.property(
        textArb,
        textArb,
        fc.constantFrom(0x00, 0xff, 0xc0, 0x80, 0xf5),
        (before, after, bad) => {
          const bytes = Buffer.concat([Buffer.from(before, 'utf8'), Buffer.from([bad]), Buffer.from(after, 'utf8')])
          expect(classifyContent(bytes, bytes.length)).toBe('binary')
        },
      ),
      { numRuns: 100 },
    )
  })
})

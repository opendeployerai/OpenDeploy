/**
 * Property 24: Value equality.
 *
 * **Validates: Requirements 15.11**
 *
 * For all field types and generated values, `valuesEqual` is reflexive and
 * symmetric. It treats blank and null as equal, text values that differ only
 * in surrounding whitespace as equal, numeric strings with the same decimal
 * value as equal, and date-time strings with the same UTC instant as equal.
 * Values outside these cases are equal only when their strings are equal.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { valuesEqual } from './compare'

const RUNS = { numRuns: 200 }

const NUMERIC_TYPES = ['int', 'long', 'double', 'currency', 'percent', 'DOUBLE'] as const
const TEXT_TYPES = ['string', 'textarea', 'boolean', 'id', 'reference', 'date', 'picklist'] as const
const ALL_TYPES = [...NUMERIC_TYPES, ...TEXT_TYPES, 'datetime', 'DateTime', null, undefined] as const

const typeArb = fc.constantFrom(...ALL_TYPES)
const whitespaceArb = fc
  .array(fc.constantFrom(' ', '\t', '\n', '\r'), { maxLength: 3 })
  .map((chars) => chars.join(''))
const blankArb = fc.oneof(
  fc.constant(null),
  fc.constant(undefined),
  whitespaceArb,
)

// ---------------------------------------------------------------------------
// Decimal values: value = (-1)^negative * mantissa * 10^-scale.
// ---------------------------------------------------------------------------

type Decimal = { negative: boolean; mantissa: bigint; scale: number }

// The TS target is ES6, so bigint literals and `**` on bigints are not
// available; build powers of ten from their decimal strings instead.
const ZERO = BigInt(0)
const ONE = BigInt(1)
const MINUS_ONE = BigInt(-1)
const pow10 = (exponent: number): bigint => BigInt(`1${'0'.repeat(exponent)}`)

const decimalArb: fc.Arbitrary<Decimal> = fc.record({
  negative: fc.boolean(),
  // Up to 25 digits so values beyond double precision are covered.
  mantissa: fc.bigInt({ min: ZERO, max: pow10(25) }),
  scale: fc.integer({ min: 0, max: 8 }),
})

/** Render options that keep the decimal value unchanged. */
const renderArb = fc.record({
  form: fc.constantFrom('plain', 'exponent'),
  leadingZeros: fc.integer({ min: 0, max: 3 }),
  trailingZeros: fc.integer({ min: 0, max: 3 }),
  plus: fc.boolean(),
  upperE: fc.boolean(),
})
type Render = typeof renderArb extends fc.Arbitrary<infer R> ? R : never

function renderDecimal(d: Decimal, r: Render): string {
  const sign = d.negative ? '-' : r.plus ? '+' : ''
  if (r.form === 'exponent') {
    // mantissa * 10^-scale written as (mantissa * 10^t)e(-scale - t), where t
    // is the number of appended trailing zeros.
    const digits = d.mantissa.toString() + '0'.repeat(r.trailingZeros)
    const exponent = -d.scale - r.trailingZeros
    return `${sign}${'0'.repeat(r.leadingZeros)}${digits}${r.upperE ? 'E' : 'e'}${exponent}`
  }
  const digits = d.mantissa.toString().padStart(d.scale + 1, '0')
  const intPart = '0'.repeat(r.leadingZeros) + digits.slice(0, digits.length - d.scale)
  const frac = digits.slice(digits.length - d.scale) + '0'.repeat(r.trailingZeros)
  return `${sign}${frac.length > 0 ? `${intPart}.${frac}` : intPart}`
}

/** Exact comparison of two decimals, with -0 equal to 0. */
function sameDecimal(a: Decimal, b: Decimal): boolean {
  const scale = Math.max(a.scale, b.scale)
  const av = a.mantissa * pow10(scale - a.scale) * (a.negative ? MINUS_ONE : ONE)
  const bv = b.mantissa * pow10(scale - b.scale) * (b.negative ? MINUS_ONE : ONE)
  return av === bv
}

// ---------------------------------------------------------------------------
// Date-times: an instant rendered in some offset.
// ---------------------------------------------------------------------------

const MIN_MS = Date.UTC(1971, 0, 1)
const MAX_MS = Date.UTC(2099, 11, 31)
const instantArb = fc.integer({ min: MIN_MS, max: MAX_MS })

const offsetRenderArb = fc.record({
  // Offsets in quarter hours, from -12:00 to +14:00.
  offsetMinutes: fc.integer({ min: -48, max: 56 }).map((q) => q * 15),
  style: fc.constantFrom('colon', 'compact', 'zulu', 'none'),
  separator: fc.constantFrom('T', ' '),
  lowerZ: fc.boolean(),
})
type OffsetRender = typeof offsetRenderArb extends fc.Arbitrary<infer R> ? R : never

const pad = (n: number, width = 2) => String(n).padStart(width, '0')

function renderDateTime(ms: number, r: OffsetRender): string {
  // 'zulu' and 'none' both mean UTC.
  const offset = r.style === 'zulu' || r.style === 'none' ? 0 : r.offsetMinutes
  const local = new Date(ms + offset * 60_000)
  const date = `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}-${pad(local.getUTCDate())}`
  const time = `${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:${pad(local.getUTCSeconds())}.${pad(local.getUTCMilliseconds(), 3)}`
  let zone = ''
  if (r.style === 'zulu') zone = r.lowerZ ? 'z' : 'Z'
  else if (r.style !== 'none') {
    const abs = Math.abs(offset)
    const hh = pad(Math.floor(abs / 60))
    const mm = pad(abs % 60)
    zone = `${offset < 0 ? '-' : '+'}${hh}${r.style === 'colon' ? ':' : ''}${mm}`
  }
  return `${date}${r.separator}${time}${zone}`
}

// ---------------------------------------------------------------------------
// Values that do not parse as numbers or date-times.
// ---------------------------------------------------------------------------

/** Text containing a letter other than e/E/t/T/z/Z, so it parses as neither type. */
const unparsableArb = fc
  .tuple(fc.string({ maxLength: 8 }), fc.constantFrom('a', 'x', 'Q', 'n', 'abc'), fc.string({ maxLength: 8 }))
  .map(([pre, letter, post]) => `${pre}${letter}${post}`)
  .filter((s) => s.trim().length > 0)

const anyValueArb = fc.oneof(
  fc.string({ maxLength: 12 }),
  fc.constant(null),
  fc.constant(undefined),
  fc.tuple(decimalArb, renderArb).map(([d, r]) => renderDecimal(d, r)),
  fc.tuple(instantArb, offsetRenderArb).map(([ms, r]) => renderDateTime(ms, r)),
  fc.constantFrom('true', 'TRUE', 'false', 'False'),
)

describe('Property 24: value equality', () => {
  it('is reflexive and symmetric for all types and values', () => {
    fc.assert(
      fc.property(typeArb, anyValueArb, anyValueArb, (type, a, b) => {
        expect(valuesEqual(type, a, a)).toBe(true)
        expect(valuesEqual(type, a, b)).toBe(valuesEqual(type, b, a))
      }),
      RUNS,
    )
  })

  it('treats blank, whitespace, null, and undefined as equal', () => {
    fc.assert(
      fc.property(typeArb, blankArb, blankArb, (type, a, b) => {
        expect(valuesEqual(type, a, b)).toBe(true)
      }),
      RUNS,
    )
  })

  it('treats a blank value as unequal to a non-blank value', () => {
    fc.assert(
      fc.property(typeArb, blankArb, anyValueArb, (type, blank, value) => {
        fc.pre((value ?? '').trim().length > 0)
        expect(valuesEqual(type, blank, value)).toBe(false)
      }),
      RUNS,
    )
  })

  it('ignores surrounding whitespace for every type', () => {
    fc.assert(
      fc.property(typeArb, anyValueArb, whitespaceArb, whitespaceArb, (type, value, before, after) => {
        const v = value ?? ''
        expect(valuesEqual(type, v, `${before}${v}${after}`)).toBe(true)
      }),
      RUNS,
    )
  })

  it('compares text types by their trimmed strings, without case folding', () => {
    fc.assert(
      fc.property(fc.constantFrom(...TEXT_TYPES), anyValueArb, anyValueArb, (type, a, b) => {
        expect(valuesEqual(type, a, b)).toBe((a ?? '').trim() === (b ?? '').trim())
      }),
      RUNS,
    )
  })

  it('compares numeric types by exact decimal value', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...NUMERIC_TYPES),
        decimalArb,
        renderArb,
        decimalArb,
        renderArb,
        renderArb,
        (type, d1, r1, d2, r2, r1b) => {
          // Two renderings of the same value are equal.
          expect(valuesEqual(type, renderDecimal(d1, r1), renderDecimal(d1, r1b))).toBe(true)
          // Renderings of two values are equal exactly when the values are.
          expect(valuesEqual(type, renderDecimal(d1, r1), renderDecimal(d2, r2))).toBe(sameDecimal(d1, d2))
        },
      ),
      RUNS,
    )
  })

  it('distinguishes numbers that differ beyond double precision', () => {
    fc.assert(
      fc.property(fc.constantFrom(...NUMERIC_TYPES), fc.bigInt({ min: pow10(16), max: pow10(20) }), (type, n) => {
        expect(valuesEqual(type, n.toString(), (n + ONE).toString())).toBe(false)
      }),
      RUNS,
    )
  })

  it('compares date-times by UTC instant', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('datetime', 'DateTime'),
        instantArb,
        offsetRenderArb,
        instantArb,
        offsetRenderArb,
        offsetRenderArb,
        (type, ms1, r1, ms2, r2, r1b) => {
          expect(valuesEqual(type, renderDateTime(ms1, r1), renderDateTime(ms1, r1b))).toBe(true)
          expect(valuesEqual(type, renderDateTime(ms1, r1), renderDateTime(ms2, r2))).toBe(ms1 === ms2)
        },
      ),
      RUNS,
    )
  })

  it('compares unparsable numeric and date-time values by trimmed string', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...NUMERIC_TYPES, 'datetime'),
        unparsableArb,
        unparsableArb,
        (type, a, b) => {
          expect(valuesEqual(type, a, b)).toBe(a.trim() === b.trim())
        },
      ),
      RUNS,
    )
  })

  it('matches known examples', () => {
    expect(valuesEqual('double', '1.0', '1')).toBe(true)
    expect(valuesEqual('currency', '1e3', '1000.00')).toBe(true)
    expect(valuesEqual('int', '-0', '0')).toBe(true)
    expect(valuesEqual('long', '12345678901234567890', '12345678901234567891')).toBe(false)
    expect(valuesEqual('datetime', '2024-01-01T10:00:00+0200', '2024-01-01T08:00:00.000Z')).toBe(true)
    expect(valuesEqual('string', ' a ', 'a')).toBe(true)
    expect(valuesEqual('string', 'a', 'A')).toBe(false)
    expect(valuesEqual('boolean', 'true', 'TRUE')).toBe(false)
    expect(valuesEqual('double', 'abc', ' abc ')).toBe(true)
    expect(valuesEqual('double', null, '')).toBe(true)
  })
})

import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  canonicalDateTime,
  canonicalNumber,
  exactFingerprint,
  normalizedFingerprint,
  normalizeValue,
} from './fingerprint'

describe('exactFingerprint', () => {
  it('is SHA-256 of the JSON of the cells in header order', () => {
    const values = ['Acme', '', 'true']
    const expected = createHash('sha256').update(JSON.stringify(values)).digest('hex')
    expect(exactFingerprint(values)).toBe(expected)
  })

  it('distinguishes order, case, and cell boundaries', () => {
    expect(exactFingerprint(['a', 'b'])).not.toBe(exactFingerprint(['b', 'a']))
    expect(exactFingerprint(['TRUE'])).not.toBe(exactFingerprint(['true']))
    expect(exactFingerprint(['a,b'])).not.toBe(exactFingerprint(['a', 'b']))
  })
})

describe('canonicalNumber', () => {
  it.each([
    ['1.0', '1'],
    ['1', '1'],
    ['+001.500', '1.5'],
    ['-0.0', '0'],
    ['.5', '0.5'],
    ['1e3', '1000'],
    ['1.25E-2', '0.0125'],
    ['-12345678901234567890.10', '-12345678901234567890.1'],
  ])('%s -> %s', (input, expected) => {
    expect(canonicalNumber(input)).toBe(expected)
  })

  it('returns null for non-numbers', () => {
    expect(canonicalNumber('abc')).toBeNull()
    expect(canonicalNumber('.')).toBeNull()
    expect(canonicalNumber('1e99999')).toBeNull()
  })
})

describe('canonicalDateTime', () => {
  it('converts offsets to UTC ISO', () => {
    expect(canonicalDateTime('2024-03-01T10:00:00.000+0000')).toBe('2024-03-01T10:00:00.000Z')
    expect(canonicalDateTime('2024-03-01T12:30:00+02:00')).toBe('2024-03-01T10:30:00.000Z')
    expect(canonicalDateTime('2024-03-01T10:00:00Z')).toBe('2024-03-01T10:00:00.000Z')
    expect(canonicalDateTime('2024-03-01T10:00:00')).toBe('2024-03-01T10:00:00.000Z')
  })

  it('returns null for other strings', () => {
    expect(canonicalDateTime('2024-03-01')).toBeNull()
    expect(canonicalDateTime('soon')).toBeNull()
  })
})

describe('normalizeValue', () => {
  it('normalizes by field type and trims text', () => {
    expect(normalizeValue(' TRUE ', 'boolean')).toBe('true')
    expect(normalizeValue('1.50', 'currency')).toBe('1.5')
    expect(normalizeValue('  Acme ', 'string')).toBe('Acme')
    expect(normalizeValue('TRUE', 'string')).toBe('TRUE')
    expect(normalizeValue('n/a', 'double')).toBe('n/a')
    expect(normalizeValue('   ', 'int')).toBe('')
  })
})

describe('normalizedFingerprint', () => {
  const types = ['string', 'boolean', 'double', 'datetime']

  it('matches values Salesforce echoes in another form', () => {
    const sent = ['Acme', 'true', '1.0', '2024-03-01T10:00:00.000+0000']
    const echoed = ['Acme ', 'TRUE', '1', '2024-03-01T10:00:00.000Z']
    expect(exactFingerprint(sent)).not.toBe(exactFingerprint(echoed))
    expect(normalizedFingerprint(sent, types)).toBe(normalizedFingerprint(echoed, types))
  })

  it('still separates different values', () => {
    expect(normalizedFingerprint(['Acme', 'true', '1', ''], types)).not.toBe(
      normalizedFingerprint(['Acme', 'false', '1', ''], types),
    )
  })

  it('treats cells without a type as text', () => {
    expect(normalizedFingerprint([' x ', 'TRUE'], [])).toBe(normalizedFingerprint(['x', 'TRUE'], []))
    expect(normalizedFingerprint(['TRUE'], [])).not.toBe(normalizedFingerprint(['true'], []))
  })
})

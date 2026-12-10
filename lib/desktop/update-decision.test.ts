import { describe, expect, it } from 'vitest'
import { compareSemver, parseSemver, shouldOffer, type OfferInput } from './update-decision'

/** Unit tests for the update offer decision (R12.4, R12.5, R12.11, R12.12). */

function cmp(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) throw new Error(`bad version ${a} / ${b}`)
  return Math.sign(compareSemver(pa, pb))
}

const base: OfferInput = {
  current: '1.0.0',
  candidate: '1.1.0',
  isPrerelease: false,
  skipped: null,
  manual: false,
}

describe('compareSemver', () => {
  it('orders the SemVer 2.0.0 spec example chain', () => {
    const chain = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
      '1.0.1',
      '1.1.0',
      '2.0.0',
    ]
    for (let i = 0; i + 1 < chain.length; i++) {
      expect(cmp(chain[i], chain[i + 1])).toBe(-1)
      expect(cmp(chain[i + 1], chain[i])).toBe(1)
    }
  })

  it('compares numeric parts numerically and ignores build metadata', () => {
    expect(cmp('1.10.0', '1.9.0')).toBe(1)
    expect(cmp('1.0.0+build.1', '1.0.0+build.2')).toBe(0)
    expect(cmp('v1.2.3', '1.2.3')).toBe(0)
  })

  it('rejects malformed versions', () => {
    for (const v of ['', '1', '1.0', '01.0.0', '1.0.0-', '1.0.0-01', 'abc', '1.0.0.0']) {
      expect(parseSemver(v)).toBeNull()
    }
  })
})

describe('shouldOffer', () => {
  it('offers a newer stable release', () => {
    expect(shouldOffer(base)).toBe(true)
  })

  it('does not offer the same or an older version', () => {
    expect(shouldOffer({ ...base, candidate: '1.0.0' })).toBe(false)
    expect(shouldOffer({ ...base, candidate: '0.9.9' })).toBe(false)
    expect(shouldOffer({ ...base, candidate: '1.0.0', manual: true })).toBe(false)
  })

  it('ignores prereleases while the installed version is stable (R12.5)', () => {
    expect(shouldOffer({ ...base, candidate: '1.1.0-beta.1' })).toBe(false)
    expect(shouldOffer({ ...base, candidate: '1.1.0', isPrerelease: true })).toBe(false)
    expect(shouldOffer({ ...base, candidate: '1.1.0-beta.1', manual: true })).toBe(false)
  })

  it('offers prereleases and stable releases to a prerelease install', () => {
    const current = '1.1.0-beta.1'
    expect(shouldOffer({ ...base, current, candidate: '1.1.0-beta.2', isPrerelease: true })).toBe(true)
    expect(shouldOffer({ ...base, current, candidate: '1.1.0' })).toBe(true)
    expect(shouldOffer({ ...base, current, candidate: '1.1.0-alpha.9', isPrerelease: true })).toBe(false)
  })

  it('hides a skipped version on automatic checks only (R12.11, R12.12)', () => {
    expect(shouldOffer({ ...base, skipped: '1.1.0' })).toBe(false)
    expect(shouldOffer({ ...base, skipped: '1.1.0', manual: true })).toBe(true)
    expect(shouldOffer({ ...base, skipped: '1.0.5' })).toBe(true)
  })

  it('never offers when either version is unparseable', () => {
    expect(shouldOffer({ ...base, current: 'garbage' })).toBe(false)
    expect(shouldOffer({ ...base, candidate: 'latest', manual: true })).toBe(false)
  })
})

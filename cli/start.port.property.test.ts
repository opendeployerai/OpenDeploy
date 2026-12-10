// Property 2: Port parsing round trip over the valid range.
// **Validates: Requirements 3.2**
//
// For every integer p in 1..65535, `parseStart` returns `{ port: p }` whether
// the port is given as `--port <p>` or `--port=<p>`, and `--no-open` placed
// before or after it only changes `open`.

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { parseStart } from './start'

const RUNS = 200

const validPort = fc.integer({ min: 1, max: 65535 })

describe('Property 2: port parsing round trip over the valid range', () => {
  it('--port <p> yields port p and open true', () => {
    fc.assert(
      fc.property(validPort, (p) => {
        expect(parseStart(['--port', String(p)])).toEqual({ port: p, open: true })
      }),
      { numRuns: RUNS },
    )
  })

  it('--port=<p> yields port p and open true', () => {
    fc.assert(
      fc.property(validPort, (p) => {
        expect(parseStart([`--port=${p}`])).toEqual({ port: p, open: true })
      }),
      { numRuns: RUNS },
    )
  })

  it('combined with --no-open in either position, yields port p and open false', () => {
    fc.assert(
      fc.property(validPort, fc.boolean(), fc.boolean(), (p, equalsForm, noOpenFirst) => {
        const portArgs = equalsForm ? [`--port=${p}`] : ['--port', String(p)]
        const args = noOpenFirst ? ['--no-open', ...portArgs] : [...portArgs, '--no-open']
        expect(parseStart(args)).toEqual({ port: p, open: false })
      }),
      { numRuns: RUNS },
    )
  })

  it('boundary ports 1 and 65535 round trip', () => {
    expect(parseStart(['--port', '1'])).toEqual({ port: 1, open: true })
    expect(parseStart(['--port=65535'])).toEqual({ port: 65535, open: true })
  })
})

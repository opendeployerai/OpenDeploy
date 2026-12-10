import { describe, expect, it } from 'vitest'
import { checkNodeVersion, parseStart, PREFERRED_PORT } from './start'

describe('parseStart', () => {
  it('defaults to the Preferred_Port and opening the browser', () => {
    expect(parseStart([])).toEqual({ port: PREFERRED_PORT, open: true })
    expect(PREFERRED_PORT).toBe(3000)
  })

  it('reads --port in both forms and --no-open', () => {
    expect(parseStart(['--port', '8080'])).toEqual({ port: 8080, open: true })
    expect(parseStart(['--port=1'])).toEqual({ port: 1, open: true })
    expect(parseStart(['--no-open', '--port', '65535'])).toEqual({ port: 65535, open: false })
  })

  it.each(['0', '65536', '08080', '3000.5', 'abc', '-1', '', ' 80', '1e3'])(
    'rejects --port %j with exit code 2 naming the value',
    (value) => {
      for (const args of [['--port', value], [`--port=${value}`]]) {
        const r = parseStart(args)
        expect(r).toMatchObject({ kind: 'usage', exitCode: 2 })
        if ('kind' in r) expect(r.message).toContain(JSON.stringify(value))
      }
    },
  )

  it('rejects a missing --port value and unknown flags with exit code 2', () => {
    expect(parseStart(['--port'])).toMatchObject({ kind: 'usage', exitCode: 2 })
    const r = parseStart(['--verbose'])
    expect(r).toMatchObject({ kind: 'usage', exitCode: 2 })
    if ('kind' in r) expect(r.message).toContain('--verbose')
    expect(parseStart(['extra'])).toMatchObject({ kind: 'usage', exitCode: 2 })
  })

  it('prints usage naming --port and --no-open with exit code 0 for --help', () => {
    for (const args of [['--help'], ['-h'], ['--port', 'bad', '--help']]) {
      const r = parseStart(args)
      expect(r).toMatchObject({ kind: 'usage', exitCode: 0 })
      if ('kind' in r) {
        expect(r.message).toContain('--port')
        expect(r.message).toContain('--no-open')
      }
    }
  })
})

describe('checkNodeVersion', () => {
  it.each(['v24.15.0', '24.15.0', 'v24.15.1', 'v24.16.0', 'v25.0.0', 'v30.1.2-pre'])(
    'accepts %s',
    (v) => {
      expect(checkNodeVersion(v)).toEqual({ ok: true })
    },
  )

  it.each(['v24.14.9', 'v22.12.0', '0.0.0', 'v23.99.99'])('rejects %s', (v) => {
    const r = checkNodeVersion(v)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.message).toContain(v.replace(/^v/, ''))
      expect(r.message).toContain('24.15.0')
    }
  })

  it('rejects an unparseable version', () => {
    expect(checkNodeVersion('garbage').ok).toBe(false)
  })
})

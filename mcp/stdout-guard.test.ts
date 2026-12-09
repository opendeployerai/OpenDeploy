import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'

import { protectStdout } from './stdout-guard'

function targets() {
  const out: string[] = []
  const err: string[] = []
  const stdout = Object.assign(new EventEmitter(), {
    write: (chunk: string) => (out.push(chunk), true),
  })
  const stderr = { write: (chunk: string) => (err.push(chunk), true) }
  const con = { log: () => undefined, info: () => undefined, debug: () => undefined, warn: () => undefined } as unknown as Pick<
    Console,
    'log' | 'info' | 'debug' | 'warn'
  >
  return { out, err, stdout, stderr, con }
}

describe('protectStdout (R1.3)', () => {
  it('sends console.log, info, debug, warn and direct stdout writes to stderr; the sink writes to the real stdout', () => {
    const t = targets()
    const sink = protectStdout({ console: t.con, stdout: t.stdout, stderr: t.stderr })

    t.con.log('a', 1)
    t.con.info('b')
    t.con.debug({ c: 2 })
    t.con.warn('d')
    t.stdout.write('stray')
    expect(t.err).toEqual(['a 1\n', 'b\n', '{ c: 2 }\n', 'd\n', 'stray'])
    expect(t.out).toEqual([])

    expect(sink.write('{"jsonrpc":"2.0"}\n')).toBe(true)
    expect(t.out).toEqual(['{"jsonrpc":"2.0"}\n'])
  })

  it('is idempotent for the same stdout and forwards drain', () => {
    const t = targets()
    const first = protectStdout({ console: t.con, stdout: t.stdout, stderr: t.stderr })
    const second = protectStdout({ console: t.con, stdout: t.stdout, stderr: t.stderr })
    expect(second).toBe(first)
    second.write('x')
    expect(t.out).toEqual(['x'])

    let drained = 0
    first.once('drain', () => void (drained += 1))
    t.stdout.emit('drain')
    t.stdout.emit('drain')
    expect(drained).toBe(1)
  })
})

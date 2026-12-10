import { describe, expect, it } from 'vitest'
import {
  type SupervisorEvent,
  type SupervisorSnapshot,
  initialSupervisorState,
  isTerminal,
  reduce,
} from './supervisor-state'

const run = (events: SupervisorEvent[], from: SupervisorSnapshot = initialSupervisorState()) =>
  events.reduce(reduce, from)

const ORIGIN = 'http://127.0.0.1:3000'

describe('supervisor reduce', () => {
  it('starts in starting with no pid, origin or failure', () => {
    expect(initialSupervisorState()).toEqual({
      phase: 'starting',
      pid: null,
      origin: null,
      exitCode: null,
      failure: null,
      attempt: 1,
    })
  })

  it('spawned then ready moves to ready with pid and origin (R5.5)', () => {
    const s = run([{ kind: 'spawned', pid: 42 }, { kind: 'ready', origin: ORIGIN }])
    expect(s).toMatchObject({ phase: 'ready', pid: 42, origin: ORIGIN, failure: null })
  })

  it('exit before Ready fails with startup-exit and keeps the exit code (R7.1)', () => {
    const s = run([{ kind: 'spawned', pid: 1 }, { kind: 'exit', code: 3, requested: false }])
    expect(s).toMatchObject({ phase: 'failed', failure: 'startup-exit', exitCode: 3 })
  })

  it('timeout stops the process, then the exit lands in failed with timeout (R5.6)', () => {
    const stopping = run([{ kind: 'spawned', pid: 1 }, { kind: 'timeout' }])
    expect(stopping).toMatchObject({ phase: 'stopping', failure: 'timeout' })
    const s = reduce(stopping, { kind: 'exit', code: null, requested: true })
    expect(s).toMatchObject({ phase: 'failed', failure: 'timeout', exitCode: null })
  })

  it('unrequested exit while Ready fails with unexpected-exit (R7.5)', () => {
    const s = run([
      { kind: 'spawned', pid: 1 },
      { kind: 'ready', origin: ORIGIN },
      { kind: 'exit', code: 1, requested: false },
    ])
    expect(s).toMatchObject({ phase: 'failed', failure: 'unexpected-exit', exitCode: 1 })
  })

  it('stop while Ready goes through stopping to stopped (R8.2)', () => {
    const ready = run([{ kind: 'spawned', pid: 1 }, { kind: 'ready', origin: ORIGIN }])
    const stopping = reduce(ready, { kind: 'stop' })
    expect(stopping.phase).toBe('stopping')
    const s = reduce(stopping, { kind: 'exit', code: 0, requested: true })
    expect(s).toMatchObject({ phase: 'stopped', failure: null, exitCode: 0 })
    expect(isTerminal(s)).toBe(true)
  })

  it('stop during startup records a late spawn pid so it can be killed', () => {
    const s = run([{ kind: 'stop' }, { kind: 'spawned', pid: 7 }])
    expect(s).toMatchObject({ phase: 'stopping', pid: 7 })
  })

  it('restart from failed begins a fresh attempt (R7.3)', () => {
    const failed = run([{ kind: 'exit', code: 1, requested: false }])
    const s = reduce(failed, { kind: 'restart' })
    expect(s).toEqual(initialSupervisorState(2))
  })

  it('returns the same object for events that do not apply', () => {
    const ready = run([{ kind: 'spawned', pid: 1 }, { kind: 'ready', origin: ORIGIN }])
    expect(reduce(ready, { kind: 'timeout' })).toBe(ready)
    expect(reduce(ready, { kind: 'restart' })).toBe(ready)
    const stopped = run([{ kind: 'stop' }, { kind: 'exit', code: 0, requested: true }])
    expect(reduce(stopped, { kind: 'ready', origin: ORIGIN })).toBe(stopped)
    expect(reduce(stopped, { kind: 'exit', code: 1, requested: false })).toBe(stopped)
  })
})

describe('supervisor reduce: full transition table', () => {
  const PID = 42
  const fresh = initialSupervisorState()
  const states: Record<string, SupervisorSnapshot> = {
    starting: fresh,
    'starting+pid': run([{ kind: 'spawned', pid: PID }]),
    ready: run([{ kind: 'spawned', pid: PID }, { kind: 'ready', origin: ORIGIN }]),
    stopping: run([{ kind: 'spawned', pid: PID }, { kind: 'stop' }]),
    'stopping-nopid': run([{ kind: 'stop' }]),
    'stopping-timeout': run([{ kind: 'spawned', pid: PID }, { kind: 'timeout' }]),
    stopped: run([{ kind: 'spawned', pid: PID }, { kind: 'stop' }, { kind: 'exit', code: 0, requested: true }]),
    failed: run([{ kind: 'spawned', pid: PID }, { kind: 'exit', code: 2, requested: false }]),
  }
  const events: Record<string, SupervisorEvent> = {
    spawned: { kind: 'spawned', pid: 99 },
    ready: { kind: 'ready', origin: ORIGIN },
    'exit-requested': { kind: 'exit', code: 0, requested: true },
    'exit-unrequested': { kind: 'exit', code: 1, requested: false },
    timeout: { kind: 'timeout' },
    stop: { kind: 'stop' },
    restart: { kind: 'restart' },
  }

  /** Expected result per [state][event]; 'same' means the identical object is returned. */
  type Expect = 'same' | Partial<SupervisorSnapshot>
  const table: Record<string, Record<string, Expect>> = {
    starting: {
      spawned: { phase: 'starting', pid: 99 },
      ready: { phase: 'ready', origin: ORIGIN },
      'exit-requested': { phase: 'stopped', exitCode: 0, failure: null },
      'exit-unrequested': { phase: 'failed', exitCode: 1, failure: 'startup-exit' },
      timeout: { phase: 'stopping', failure: 'timeout' },
      stop: { phase: 'stopping', failure: null },
      restart: 'same',
    },
    'starting+pid': {
      spawned: { phase: 'starting', pid: 99 },
      ready: { phase: 'ready', pid: PID, origin: ORIGIN },
      'exit-requested': { phase: 'stopped', pid: PID, exitCode: 0 },
      'exit-unrequested': { phase: 'failed', pid: PID, failure: 'startup-exit' },
      timeout: { phase: 'stopping', pid: PID, failure: 'timeout' },
      stop: { phase: 'stopping', pid: PID },
      restart: 'same',
    },
    ready: {
      spawned: 'same',
      ready: 'same',
      'exit-requested': { phase: 'stopped', exitCode: 0, failure: null, origin: ORIGIN },
      'exit-unrequested': { phase: 'failed', exitCode: 1, failure: 'unexpected-exit' },
      timeout: 'same',
      stop: { phase: 'stopping', failure: null, pid: PID },
      restart: 'same',
    },
    stopping: {
      spawned: 'same',
      ready: 'same',
      'exit-requested': { phase: 'stopped', exitCode: 0, failure: null },
      'exit-unrequested': { phase: 'stopped', exitCode: 1, failure: null },
      timeout: 'same',
      stop: 'same',
      restart: 'same',
    },
    'stopping-nopid': {
      spawned: { phase: 'stopping', pid: 99 },
      ready: 'same',
      'exit-requested': { phase: 'stopped', pid: null },
      'exit-unrequested': { phase: 'stopped', pid: null },
      timeout: 'same',
      stop: 'same',
      restart: 'same',
    },
    'stopping-timeout': {
      spawned: 'same',
      ready: 'same',
      'exit-requested': { phase: 'failed', failure: 'timeout', exitCode: 0 },
      'exit-unrequested': { phase: 'failed', failure: 'timeout', exitCode: 1 },
      timeout: 'same',
      stop: 'same',
      restart: 'same',
    },
    stopped: {
      spawned: 'same',
      ready: 'same',
      'exit-requested': 'same',
      'exit-unrequested': 'same',
      timeout: 'same',
      stop: 'same',
      restart: { ...initialSupervisorState(2) },
    },
    failed: {
      spawned: 'same',
      ready: 'same',
      'exit-requested': 'same',
      'exit-unrequested': 'same',
      timeout: 'same',
      stop: 'same',
      restart: { ...initialSupervisorState(2) },
    },
  }

  for (const [stateName, state] of Object.entries(states)) {
    for (const [eventName, event] of Object.entries(events)) {
      const expected = table[stateName]![eventName]!
      it(`${stateName} + ${eventName} -> ${expected === 'same' ? 'unchanged' : expected.phase}`, () => {
        const before = { ...state }
        const next = reduce(state, event)
        if (expected === 'same') {
          expect(next).toBe(state)
        } else {
          expect(next).not.toBe(state)
          expect(next).toMatchObject(expected)
        }
        // The reducer never mutates its input.
        expect(state).toEqual(before)
      })
    }
  }

  it('restart increments the attempt each time and clears pid, origin, exit code and failure', () => {
    let s = states.failed!
    for (let attempt = 2; attempt <= 5; attempt++) {
      s = reduce(s, { kind: 'restart' })
      expect(s).toEqual(initialSupervisorState(attempt))
      s = run([{ kind: 'spawned', pid: attempt }, { kind: 'stop' }, { kind: 'exit', code: 0, requested: true }], s)
      expect(s).toMatchObject({ phase: 'stopped', attempt })
    }
  })

  it('isTerminal is true only for stopped and failed', () => {
    const terminal = Object.entries(states)
      .filter(([, s]) => isTerminal(s))
      .map(([name]) => name)
    expect(terminal).toEqual(['stopped', 'failed'])
  })
})

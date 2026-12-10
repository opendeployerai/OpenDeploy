import { describe, expect, it } from 'vitest'
import {
  isParentWatchEnabled,
  isProcessAlive,
  PARENT_LOST_EXIT_CODE,
  startParentWatch,
  type TimerApi,
  type WatchedProcess,
} from './parent-watch'

function esrch(): Error {
  return Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
}

function fakeProcess(init: Partial<{ env: Record<string, string>; argv: string[]; connected: boolean; ppid: number }> = {}) {
  const listeners = new Set<() => void>()
  const alive = new Set<number>([init.ppid ?? 100])
  const state = {
    ppid: init.ppid ?? 100,
    pid: 200,
    connected: init.connected,
    env: init.env ?? {},
    argv: init.argv ?? ['node', 'desktop-entry.cjs'],
    exits: [] as Array<number | undefined>,
    on(_event: 'disconnect', listener: () => void) {
      listeners.add(listener)
    },
    removeListener(_event: 'disconnect', listener: () => void) {
      listeners.delete(listener)
    },
    kill(pid: number) {
      if (!alive.has(pid)) throw esrch()
      return true
    },
    exit(code?: number) {
      state.exits.push(code)
    },
  }
  return {
    proc: state as WatchedProcess & { ppid: number; exits: Array<number | undefined> },
    state,
    disconnect: () => [...listeners].forEach((l) => l()),
    listenerCount: () => listeners.size,
    killParent: () => alive.delete(state.ppid),
  }
}

function fakeTimers() {
  const ticks: Array<() => void> = []
  let cleared = 0
  const timers: TimerApi = {
    setInterval(fn, ms) {
      expect(ms).toBeLessThanOrEqual(2_000)
      ticks.push(fn)
      return ticks.length
    },
    clearInterval() {
      cleared += 1
    },
  }
  return { timers, tick: () => ticks.forEach((t) => t()), cleared: () => cleared }
}

const silent = () => {}

describe('isParentWatchEnabled', () => {
  it('is off without the flag, the argument, or an IPC channel', () => {
    expect(isParentWatchEnabled({ env: {}, argv: ['node', 'server.js'], connected: undefined })).toBe(false)
    expect(isParentWatchEnabled({ env: { OPENDEPLOY_WATCH_PARENT: '0' }, argv: [], connected: undefined })).toBe(false)
  })

  it('is on with OPENDEPLOY_WATCH_PARENT=1, --watch-parent, or IPC', () => {
    expect(isParentWatchEnabled({ env: { OPENDEPLOY_WATCH_PARENT: '1' }, argv: [] })).toBe(true)
    expect(isParentWatchEnabled({ env: {}, argv: ['node', 'x', '--watch-parent'] })).toBe(true)
    expect(isParentWatchEnabled({ env: {}, argv: [], connected: true })).toBe(true)
  })
})

describe('isProcessAlive', () => {
  it('treats EPERM as alive and ESRCH or invalid pids as gone', () => {
    const eperm = () => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    }
    expect(isProcessAlive(eperm, 5)).toBe(true)
    expect(isProcessAlive(() => {
      throw esrch()
    }, 5)).toBe(false)
    expect(isProcessAlive(() => true, 0)).toBe(false)
  })
})

describe('startParentWatch', () => {
  it('does nothing when not enabled', () => {
    const f = fakeProcess()
    const t = fakeTimers()
    expect(startParentWatch({ proc: f.proc, timers: t.timers, log: silent })).toBeNull()
    expect(f.listenerCount()).toBe(0)
    f.killParent()
    t.tick()
    expect(f.state.exits).toEqual([])
  })

  it('exits through process.exit when the IPC channel disconnects', () => {
    const f = fakeProcess({ connected: true })
    const t = fakeTimers()
    startParentWatch({ proc: f.proc, timers: t.timers, log: silent })
    expect(f.state.exits).toEqual([])
    f.disconnect()
    expect(f.state.exits).toEqual([PARENT_LOST_EXIT_CODE])
    expect(t.cleared()).toBe(1)
    expect(f.listenerCount()).toBe(0)
  })

  it('exits on the first poll after the parent pid dies', () => {
    const f = fakeProcess({ env: { OPENDEPLOY_WATCH_PARENT: '1' } })
    const t = fakeTimers()
    startParentWatch({ proc: f.proc, timers: t.timers, log: silent })
    t.tick()
    expect(f.state.exits).toEqual([])
    f.killParent()
    t.tick()
    t.tick()
    expect(f.state.exits).toEqual([PARENT_LOST_EXIT_CODE])
  })

  it('exits when the process is re-parented', () => {
    const f = fakeProcess({ env: { OPENDEPLOY_WATCH_PARENT: '1' } })
    const t = fakeTimers()
    startParentWatch({ proc: f.proc, timers: t.timers, log: silent })
    f.state.ppid = 1
    t.tick()
    expect(f.state.exits).toEqual([PARENT_LOST_EXIT_CODE])
  })

  it('exits at once when the IPC channel is already closed', () => {
    const f = fakeProcess({ env: { OPENDEPLOY_WATCH_PARENT: '1' }, connected: false })
    startParentWatch({ proc: f.proc, timers: fakeTimers().timers, log: silent })
    expect(f.state.exits).toEqual([PARENT_LOST_EXIT_CODE])
  })

  it('caps the poll interval at 2 s and stops cleanly', () => {
    const f = fakeProcess({ env: { OPENDEPLOY_WATCH_PARENT: '1' } })
    const t = fakeTimers()
    const watch = startParentWatch({ proc: f.proc, timers: t.timers, intervalMs: 10_000, log: silent })
    watch?.stop()
    f.killParent()
    f.disconnect()
    expect(f.state.exits).toEqual([])
    expect(t.cleared()).toBe(1)
  })
})

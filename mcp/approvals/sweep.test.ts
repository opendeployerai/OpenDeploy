import { describe, expect, it } from 'vitest'

import type { JobMonitor } from '../../lib/deployments/job-monitor'
import { createLeaseKeeper } from '../../lib/deployments/monitor-lease'
import { MemoryStorage } from '../../lib/storage/memory'
import { APPROVAL_SWEEP_DUTY, APPROVAL_SWEEP_INTERVAL_MS, startApprovalSweep } from './sweep'

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

function harness() {
  let clockMs = Date.parse('2026-05-04T12:00:00.000Z')
  const storage = new MemoryStorage({ now: () => new Date(clockMs) })
  let next = 0
  const timers = new Map<number, { cb: () => void; ms: number }>()
  const noop: JobMonitor = { start() {}, stop() {}, tick: async () => {}, running: true }
  const keeper = createLeaseKeeper({
    ownerKind: 'web',
    ownerId: 'owner-a',
    pid: 1,
    storage: () => storage,
    now: () => clockMs,
    setInterval: (cb, ms) => {
      next += 1
      timers.set(next, { cb, ms })
      return next
    },
    clearInterval: (handle) => void timers.delete(handle as number),
    startMonitor: () => noop,
    stopMonitor: () => {},
    log: () => {},
  })
  const fire = async (ms: number) => {
    for (const timer of [...timers.values()]) if (timer.ms === ms) timer.cb()
    await flush()
  }
  const sweeps = { count: 0 }
  const service = {
    expireDue: async () => {
      sweeps.count += 1
      return 0
    },
  }
  return { keeper, fire, sweeps, service, timers, advance: (ms: number) => (clockMs += ms) }
}

describe('startApprovalSweep', () => {
  it('runs once when the lease is acquired, then every 60 seconds while this process owns it', async () => {
    const h = harness()
    startApprovalSweep(h.keeper, h.service)
    expect(h.sweeps.count).toBe(0)

    await h.keeper.start()
    await flush()
    expect(h.sweeps.count).toBe(1)
    expect([...h.timers.values()].some((t) => t.ms === APPROVAL_SWEEP_INTERVAL_MS)).toBe(true)
    expect(APPROVAL_SWEEP_INTERVAL_MS).toBe(60_000)

    await h.fire(APPROVAL_SWEEP_INTERVAL_MS)
    expect(h.sweeps.count).toBe(2)

    await h.keeper.release()
    await h.fire(APPROVAL_SWEEP_INTERVAL_MS)
    expect(h.sweeps.count).toBe(2)
  })

  it('runs at once when registered on a keeper that already owns the lease, and stops when removed', async () => {
    const h = harness()
    await h.keeper.start()
    const stop = startApprovalSweep(h.keeper, h.service)
    await flush()
    expect(h.sweeps.count).toBe(1)

    stop()
    await h.fire(APPROVAL_SWEEP_INTERVAL_MS)
    expect(h.sweeps.count).toBe(1)
    expect(APPROVAL_SWEEP_DUTY).toBe('approval-expiry-sweep')
    await h.keeper.release()
  })
})

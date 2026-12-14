import { afterEach, describe, expect, it, vi } from 'vitest'

import { SCHEDULER_TICK_MS, TRACKER_SCHEDULER_DUTY } from '@/lib/org-history/scheduler'
import { MemoryStorage } from '@/lib/storage/memory'
import { APPROVAL_SWEEP_DUTY, APPROVAL_SWEEP_INTERVAL_MS } from './approvals/sweep'
import { RETENTION_SWEEP_INTERVAL_MS, startAgentBackground, stopAgentBackground } from './background'
import { JOB_SWEEP_DUTY, JOB_SWEEP_MS } from './jobs/sweep'

type Duty = { name: string; ms: number; fn: () => void | Promise<void>; removed: boolean }

function harness() {
  const duties: Duty[] = []
  const keeper = {
    whileOwner: (name: string, ms: number, fn: () => void | Promise<void>) => {
      const duty: Duty = { name, ms, fn, removed: false }
      duties.push(duty)
      return () => {
        duty.removed = true
      }
    },
  }
  const intervals: { fn: () => void; ms: number; cleared: boolean }[] = []
  const timers = {
    setInterval: (fn: () => void, ms: number) => {
      const entry = { fn, ms, cleared: false }
      intervals.push(entry)
      return entry
    },
    clearInterval: (handle: unknown) => {
      ;(handle as { cleared: boolean }).cleared = true
    },
  }
  const retention = { run: vi.fn(async () => ({ removed: {}, failed: [] }) as never) }
  const detector = { start: vi.fn(), stop: vi.fn() }
  const approvals = { expireDue: vi.fn(async () => 0) }
  const jobs = { sweep: vi.fn(async () => 0) }
  return { duties, keeper, intervals, timers, retention, detector, approvals, jobs }
}

afterEach(() => stopAgentBackground())

describe('startAgentBackground', () => {
  it('registers the approval and job sweeps as lease-owner duties', async () => {
    const h = harness()
    await startAgentBackground({ ...h, storage: new MemoryStorage(), now: () => 1_000 })

    expect(h.duties.map((d) => [d.name, d.ms])).toEqual([
      [APPROVAL_SWEEP_DUTY, APPROVAL_SWEEP_INTERVAL_MS],
      [JOB_SWEEP_DUTY, JOB_SWEEP_MS],
      [TRACKER_SCHEDULER_DUTY, SCHEDULER_TICK_MS],
    ])
    await h.duties[0].fn()
    await h.duties[1].fn()
    expect(h.approvals.expireDue).toHaveBeenCalledTimes(1)
    expect(h.jobs.sweep).toHaveBeenCalledTimes(1)
  })

  it('runs the retention sweep at start and every 24 hours, and starts the change detector (R23.6)', async () => {
    const h = harness()
    let clock = 1_000
    const background = await startAgentBackground({ ...h, storage: new MemoryStorage(), now: () => clock })
    await background.initialRetention

    expect(h.retention.run).toHaveBeenCalledWith(1_000)
    expect(h.intervals).toHaveLength(1)
    expect(h.intervals[0].ms).toBe(RETENTION_SWEEP_INTERVAL_MS)
    expect(RETENTION_SWEEP_INTERVAL_MS).toBe(86_400_000)
    clock = 2_000
    h.intervals[0].fn()
    await vi.waitFor(() => expect(h.retention.run).toHaveBeenLastCalledWith(2_000))
    expect(h.detector.start).toHaveBeenCalledTimes(1)
  })

  it('stop removes the duties, clears the retention timer, and stops the detector; a new start replaces the old one', async () => {
    const first = harness()
    const background = await startAgentBackground({ ...first, storage: new MemoryStorage() })
    const second = harness()
    await startAgentBackground({ ...second, storage: new MemoryStorage() })

    // Starting again stopped the first background.
    expect(first.duties.every((d) => d.removed)).toBe(true)
    expect(first.intervals[0].cleared).toBe(true)
    expect(first.detector.stop).toHaveBeenCalledTimes(1)
    background.stop()
    expect(first.detector.stop).toHaveBeenCalledTimes(1)

    stopAgentBackground()
    expect(second.duties.every((d) => d.removed)).toBe(true)
    expect(second.intervals[0].cleared).toBe(true)
    expect(second.detector.stop).toHaveBeenCalledTimes(1)
  })

  it('runs the real retention sweep against storage without throwing', async () => {
    const h = harness()
    const lines: string[] = []
    const background = await startAgentBackground({
      keeper: h.keeper,
      timers: h.timers,
      detector: null,
      approvals: h.approvals,
      jobs: h.jobs,
      storage: new MemoryStorage(),
      stderr: (line) => void lines.push(line),
    })
    await background.initialRetention
    expect(lines).toEqual([])
  })
})

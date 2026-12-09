import { describe, expect, it } from 'vitest'
import { LIMITS, WINDOW_MS, createSessionLimiter, type AcquireResult } from './rate-limit'

const read = { name: 'list_projects', mutating: false, isWait: false }
const write = { name: 'create_deployment', mutating: true, isWait: false }
const wait = { name: 'wait_for_job', mutating: false, isWait: true }

function clock(start = 1_000_000) {
  let t = start
  return {
    now: () => t,
    advance(ms: number) {
      t += ms
    },
  }
}

function granted(r: AcquireResult): { release(): void } {
  if (!r.ok) throw new Error(`expected a slot, got ${r.limit}`)
  return r
}

describe('LIMITS', () => {
  it('matches R20', () => {
    expect(LIMITS).toEqual({ concurrentCalls: 4, concurrentWaits: 2, mutatingPerMinute: 30, httpSessions: 8 })
    expect(WINDOW_MS).toBe(60_000)
  })
})

describe('concurrent calls', () => {
  it('admits 4 calls, refuses the 5th with retryAfterSeconds 1, and admits again after a release', () => {
    const limiter = createSessionLimiter(clock())
    const slots = Array.from({ length: 4 }, () => granted(limiter.acquire(read)))
    expect(limiter.acquire(read)).toEqual({ ok: false, limit: 'calls', retryAfterSeconds: 1 })
    slots[0].release()
    expect(limiter.acquire(read).ok).toBe(true)
  })

  it('frees the slot when the handler throws and release runs in finally', async () => {
    const limiter = createSessionLimiter(clock())
    const run = async () => {
      const slot = granted(limiter.acquire(read))
      try {
        throw new Error('handler failed')
      } finally {
        slot.release()
      }
    }
    for (let i = 0; i < 10; i++) await expect(run()).rejects.toThrow('handler failed')
    const slots = Array.from({ length: 4 }, () => limiter.acquire(read))
    expect(slots.every((s) => s.ok)).toBe(true)
  })

  it('ignores a second release of the same slot', () => {
    const limiter = createSessionLimiter(clock())
    const first = granted(limiter.acquire(read))
    for (let i = 0; i < 3; i++) granted(limiter.acquire(read))
    first.release()
    first.release()
    expect(limiter.acquire(read).ok).toBe(true)
    expect(limiter.acquire(read)).toMatchObject({ ok: false, limit: 'calls' })
  })
})

describe('wait_for_job counter', () => {
  it('admits 2 waits and refuses the 3rd with retryAfterSeconds 1', () => {
    const limiter = createSessionLimiter(clock())
    const w = granted(limiter.acquire(wait))
    granted(limiter.acquire(wait))
    expect(limiter.acquire(wait)).toEqual({ ok: false, limit: 'waits', retryAfterSeconds: 1 })
    w.release()
    expect(limiter.acquire(wait).ok).toBe(true)
  })

  it('counts waits separately from calls in both directions', () => {
    const limiter = createSessionLimiter(clock())
    granted(limiter.acquire(wait))
    granted(limiter.acquire(wait))
    // Two open waits leave all 4 call slots free.
    for (let i = 0; i < 4; i++) granted(limiter.acquire(read))
    expect(limiter.acquire(read)).toMatchObject({ ok: false, limit: 'calls' })

    const other = createSessionLimiter(clock())
    for (let i = 0; i < 4; i++) granted(other.acquire(read))
    // Four open calls leave both wait slots free.
    granted(other.acquire(wait))
    granted(other.acquire(wait))
  })
})

describe('mutating calls per minute', () => {
  it('admits 30 mutating calls in the window and refuses the 31st', () => {
    const c = clock()
    const limiter = createSessionLimiter(c)
    for (let i = 0; i < 30; i++) {
      granted(limiter.acquire(write)).release()
      c.advance(1000)
    }
    // Oldest at t0, now is t0 + 30 s: 30 s until it leaves the window.
    expect(limiter.acquire(write)).toEqual({ ok: false, limit: 'mutations', retryAfterSeconds: 30 })
    // Read-only calls are not limited by the window.
    expect(limiter.acquire(read).ok).toBe(true)
  })

  it('computes retryAfterSeconds as ceil((oldest + 60000 - now) / 1000)', () => {
    const c = clock()
    const limiter = createSessionLimiter(c)
    for (let i = 0; i < 30; i++) granted(limiter.acquire(write)).release()
    c.advance(58_500)
    expect(limiter.acquire(write)).toMatchObject({ ok: false, retryAfterSeconds: 2 })
    c.advance(1_499) // 1 ms before the oldest leaves
    expect(limiter.acquire(write)).toMatchObject({ ok: false, retryAfterSeconds: 1 })
  })

  it('admits again exactly when the oldest entry is WINDOW_MS old', () => {
    const c = clock()
    const limiter = createSessionLimiter(c)
    granted(limiter.acquire(write)).release()
    c.advance(10_000)
    for (let i = 0; i < 29; i++) granted(limiter.acquire(write)).release()

    c.advance(WINDOW_MS - 10_000 - 1)
    expect(limiter.acquire(write)).toMatchObject({ ok: false, limit: 'mutations', retryAfterSeconds: 1 })
    c.advance(1)
    // The first call has left the window; the other 29 remain, so one more fits.
    granted(limiter.acquire(write)).release()
    expect(limiter.acquire(write)).toMatchObject({ ok: false, limit: 'mutations', retryAfterSeconds: 10 })
  })

  it('a retry after retryAfterSeconds is admitted', () => {
    const c = clock()
    const limiter = createSessionLimiter(c)
    for (let i = 0; i < 30; i++) {
      granted(limiter.acquire(write)).release()
      c.advance(333)
    }
    const refused = limiter.acquire(write)
    if (refused.ok) throw new Error('expected a refusal')
    c.advance(refused.retryAfterSeconds * 1000)
    expect(limiter.acquire(write).ok).toBe(true)
  })

  it('does not record refused calls in the window or take a slot', () => {
    const c = clock()
    const limiter = createSessionLimiter(c)
    // Fill the call slots; a mutating call refused for concurrency must not count.
    const slots = Array.from({ length: 4 }, () => granted(limiter.acquire(read)))
    for (let i = 0; i < 50; i++) expect(limiter.acquire(write)).toMatchObject({ ok: false, limit: 'calls' })
    slots.forEach((s) => s.release())
    for (let i = 0; i < 30; i++) granted(limiter.acquire(write)).release()
    // A call refused by the window must not take a concurrency slot.
    for (let i = 0; i < 10; i++) expect(limiter.acquire(write)).toMatchObject({ ok: false, limit: 'mutations' })
    for (let i = 0; i < 4; i++) granted(limiter.acquire(read))
  })

  it('keeps the window and counters per session', () => {
    const c = clock()
    const a = createSessionLimiter(c)
    const b = createSessionLimiter(c)
    for (let i = 0; i < 30; i++) granted(a.acquire(write)).release()
    expect(a.acquire(write).ok).toBe(false)
    expect(b.acquire(write).ok).toBe(true)
  })
})

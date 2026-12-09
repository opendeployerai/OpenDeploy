import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import {
  createDatabaseProjectLock,
  createInProcessProjectLock,
  describeProjectBusy,
  getProjectLock,
  PROJECT_LOCK_RENEW_MS,
  PROJECT_LOCK_TTL_MS,
} from './lock'

const fixedNow = () => new Date('2024-01-02T03:04:05.000Z')

describe('Project_Lock', () => {
  it('grants the lock to the first caller and refuses a second with project_busy naming the holder', async () => {
    const lock = createInProcessProjectLock({ now: fixedNow })
    const first = await lock.acquire('p1', 'git.commit')
    expect(first.ok).toBe(true)

    const second = await lock.acquire('p1', 'git.push')
    expect(second).toEqual({
      ok: false,
      reason: 'project_busy',
      projectId: 'p1',
      heldBy: { operation: 'git.commit', since: '2024-01-02T03:04:05.000Z' },
    })
    if (!second.ok) expect(describeProjectBusy(second)).toContain('git.commit')
  })

  it('locks each project independently', async () => {
    const lock = createInProcessProjectLock()
    expect((await lock.acquire('p1', 'a')).ok).toBe(true)
    expect((await lock.acquire('p2', 'b')).ok).toBe(true)
  })

  it('frees the project on release and reports the holder while held', async () => {
    const lock = createInProcessProjectLock({ now: fixedNow })
    const handle = await lock.acquire('p1', 'promotion P0001')
    expect(await lock.holder('p1')).toEqual({ operation: 'promotion P0001', since: '2024-01-02T03:04:05.000Z' })
    if (handle.ok) await handle.release()
    expect(await lock.holder('p1')).toBeNull()
    expect((await lock.acquire('p1', 'git.pull')).ok).toBe(true)
  })

  it('makes release idempotent and never frees a later holder', async () => {
    const lock = createInProcessProjectLock()
    const first = await lock.acquire('p1', 'first')
    if (!first.ok) throw new Error('expected lock')
    await first.release()
    const second = await lock.acquire('p1', 'second')
    expect(second.ok).toBe(true)

    await first.release()
    expect((await lock.holder('p1'))?.operation).toBe('second')
    expect((await lock.acquire('p1', 'third')).ok).toBe(false)
  })

  it('withLock runs the function, returns its value, and releases', async () => {
    const lock = createInProcessProjectLock()
    const result = await lock.withLock('p1', 'git.fetch', async () => {
      expect((await lock.holder('p1'))?.operation).toBe('git.fetch')
      return 42
    })
    expect(result).toEqual({ ok: true, value: 42 })
    expect(await lock.holder('p1')).toBeNull()
  })

  it('withLock releases when the function throws and rethrows the error', async () => {
    const lock = createInProcessProjectLock()
    await expect(
      lock.withLock('p1', 'git.merge', () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(await lock.holder('p1')).toBeNull()
  })

  it('withLock returns project_busy without running the function when held', async () => {
    const lock = createInProcessProjectLock()
    await lock.acquire('p1', 'promotion P0002')
    let ran = false
    const result = await lock.withLock('p1', 'git.commit', () => {
      ran = true
    })
    expect(ran).toBe(false)
    expect(result).toMatchObject({ ok: false, reason: 'project_busy', heldBy: { operation: 'promotion P0002' } })
  })

  it('lets only one of many concurrent acquirers win', async () => {
    const lock = createInProcessProjectLock()
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => lock.acquire('p1', `op${i}`)))
    expect(results.filter((r) => r.ok)).toHaveLength(1)
  })

  it('getProjectLock returns one process-wide instance', () => {
    expect(getProjectLock()).toBe(getProjectLock())
  })

  it('keeps the in-process factory available alongside the database-backed default', async () => {
    const inProcess = createInProcessProjectLock({ now: fixedNow })
    expect(inProcess).not.toBe(getProjectLock())
    const handle = await inProcess.acquire('p-in-process', 'git.commit')
    expect(handle.ok).toBe(true)
    expect(await inProcess.holder('p-in-process')).toEqual({ operation: 'git.commit', since: '2024-01-02T03:04:05.000Z' })
  })
})

describe('database-backed Project_Lock', () => {
  function setup(ownerId = 'owner-a') {
    const storage = new MemoryStorage()
    const clock = { now: 0 }
    const timers = new Map<number, () => void>()
    let nextTimer = 0
    const deps = {
      storage: () => storage,
      now: () => clock.now,
      ownerId,
      setInterval: (cb: () => void, ms: number) => {
        expect(ms).toBe(PROJECT_LOCK_RENEW_MS)
        timers.set(++nextTimer, cb)
        return nextTimer
      },
      clearInterval: (h: unknown) => {
        timers.delete(h as number)
      },
    }
    const tick = async () => {
      for (const cb of [...timers.values()]) cb()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    return { storage, clock, timers, tick, deps, lock: createDatabaseProjectLock(deps) }
  }

  it('refuses a second acquirer with project_busy naming the holder, and frees on release', async () => {
    const { lock, clock } = setup()
    clock.now = Date.parse('2024-01-02T03:04:05.000Z')
    const first = await lock.acquire('p1', 'git.commit')
    expect(first.ok).toBe(true)
    expect(await lock.acquire('p1', 'git.push')).toEqual({
      ok: false,
      reason: 'project_busy',
      projectId: 'p1',
      heldBy: { operation: 'git.commit', since: '2024-01-02T03:04:05.000Z' },
    })
    if (first.ok) await first.release()
    expect(await lock.holder('p1')).toBeNull()
    expect((await lock.acquire('p1', 'git.pull')).ok).toBe(true)
  })

  it('shares one lock between two processes over the same database', async () => {
    const a = setup('owner-a')
    const b = createDatabaseProjectLock({ ...a.deps, ownerId: 'owner-b' })
    expect((await a.lock.acquire('p1', 'promotion P0001')).ok).toBe(true)
    expect(await b.acquire('p1', 'git.commit')).toMatchObject({
      ok: false,
      heldBy: { operation: 'promotion P0001' },
    })
  })

  it('treats an unrenewed row as free after the TTL, and a stale handle cannot release the new holder', async () => {
    const { lock, clock, timers } = setup()
    const stale = await lock.acquire('p1', 'first')
    if (!stale.ok) throw new Error('expected lock')
    timers.clear() // the holding process stops renewing (crashed)
    clock.now = PROJECT_LOCK_TTL_MS - 1
    expect((await lock.acquire('p1', 'second')).ok).toBe(false)
    clock.now = PROJECT_LOCK_TTL_MS
    expect(await lock.holder('p1')).toBeNull()
    const next = await lock.acquire('p1', 'second')
    expect(next.ok).toBe(true)
    await stale.release()
    expect((await lock.holder('p1'))?.operation).toBe('second')
  })

  it('renews a held lock so it outlives the TTL, and stops renewing on release', async () => {
    const { lock, clock, timers, tick } = setup()
    const handle = await lock.acquire('p1', 'retrieve')
    if (!handle.ok) throw new Error('expected lock')
    expect(timers.size).toBe(1)
    for (let i = 1; i <= 8; i++) {
      clock.now = i * PROJECT_LOCK_RENEW_MS
      await tick()
    }
    clock.now = 8 * PROJECT_LOCK_RENEW_MS + PROJECT_LOCK_TTL_MS - 1
    expect((await lock.holder('p1'))?.operation).toBe('retrieve')
    await handle.release()
    await handle.release()
    expect(timers.size).toBe(0)
    expect(await lock.holder('p1')).toBeNull()
  })

  it('withLock releases when the function throws and rethrows', async () => {
    const { lock, timers } = setup()
    await expect(
      lock.withLock('p1', 'git.merge', () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(await lock.holder('p1')).toBeNull()
    expect(timers.size).toBe(0)
  })

  it('lets only one of many concurrent acquirers win', async () => {
    const { lock } = setup()
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => lock.acquire('p1', `op${i}`)))
    expect(results.filter((r) => r.ok)).toHaveLength(1)
  })

  it('releaseAll frees every project the lock still holds', async () => {
    const { lock, timers } = setup()
    await lock.acquire('p1', 'a')
    await lock.acquire('p2', 'b')
    await lock.releaseAll()
    expect(await lock.holder('p1')).toBeNull()
    expect(await lock.holder('p2')).toBeNull()
    expect(timers.size).toBe(0)
  })
})

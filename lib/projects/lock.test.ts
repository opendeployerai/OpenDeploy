import { describe, expect, it } from 'vitest'
import { createInProcessProjectLock, describeProjectBusy, getProjectLock } from './lock'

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
})

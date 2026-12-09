import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '../lib/storage/memory'
import {
  IDEMPOTENCY_IN_FLIGHT_WAIT_MS,
  IDEMPOTENCY_POLL_MS,
  IDEMPOTENCY_STALE_RUNNING_MS,
  IDEMPOTENCY_TTL_MS,
  IDEMPOTENT_CALL_IN_PROGRESS,
  canonicalJson,
  createIdempotencyGate,
  fingerprint,
  type GateExecution,
  type StoredToolResult,
} from './idempotency'

const START = Date.parse('2026-05-04T12:00:00.000Z')

function world() {
  const clock = { ms: START }
  const storage = new MemoryStorage({ now: () => new Date(clock.ms) })
  const sleeps: number[] = []
  const hooks: { onSleep?: () => void | Promise<void> } = {}
  const gate = createIdempotencyGate({
    storage,
    now: () => clock.ms,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock.ms += ms
      await hooks.onSleep?.()
    },
  })
  return { clock, storage, gate, sleeps, hooks }
}

function ok(text: string, extra: Record<string, unknown> = {}): StoredToolResult {
  return { isError: false, text, structuredContent: { text, ...extra } }
}

function counting(result: StoredToolResult = ok('done')) {
  let calls = 0
  const execute = async (): Promise<GateExecution<number>> => {
    calls += 1
    return { outcome: 'success', result, value: calls }
  }
  return { execute, calls: () => calls }
}

describe('fingerprint', () => {
  it('ignores key order and idempotencyKey, keeps array order, and includes the tool', () => {
    const a = fingerprint('select_changes', { deploymentId: 'd1', ids: ['x', 'y'], idempotencyKey: 'k1' })
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(fingerprint('select_changes', { ids: ['x', 'y'], deploymentId: 'd1', idempotencyKey: 'k2' })).toBe(a)
    expect(fingerprint('select_changes', { ids: ['x', 'y'], deploymentId: 'd1' })).toBe(a)
    expect(fingerprint('select_changes', { ids: ['y', 'x'], deploymentId: 'd1' })).not.toBe(a)
    expect(fingerprint('deploy', { ids: ['x', 'y'], deploymentId: 'd1' })).not.toBe(a)
  })

  it('drops undefined properties and sorts nested keys', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, undefined], c: undefined, b: 'x' } })).toBe('{"a":{"b":"x","d":[1,null]},"b":1}')
    expect(fingerprint('t', { limit: 50, cursor: undefined })).toBe(fingerprint('t', { limit: 50 }))
  })
})

describe('createIdempotencyGate', () => {
  it('runs every call when no key is given', async () => {
    const { gate } = world()
    const h = counting()
    await gate.run('deploy', { deploymentId: 'd1' }, undefined, h.execute)
    await gate.run('deploy', { deploymentId: 'd1' }, undefined, h.execute)
    expect(h.calls()).toBe(2)
  })

  it('runs a new key once and replays the stored result for the same call', async () => {
    const { gate, storage } = world()
    const h = counting(ok('started job j1'))
    const first = await gate.run('deploy', { deploymentId: 'd1' }, 'k1', h.execute)
    expect(first).toEqual({ kind: 'executed', value: 1 })
    expect((await storage.idempotency.get('k1'))?.state).toBe('done')

    const second = await gate.run('deploy', { deploymentId: 'd1' }, 'k1', h.execute)
    expect(second).toEqual({ kind: 'replayed', result: ok('started job j1') })
    expect(h.calls()).toBe(1)
  })

  it('stores the awaiting_approval result of a production deploy and replays it', async () => {
    const { gate } = world()
    const h = counting(ok('awaiting approval', { status: 'awaiting_approval', approvalId: 'a1' }))
    await gate.run('deploy', { deploymentId: 'd1' }, 'k1', h.execute)
    const again = await gate.run('deploy', { deploymentId: 'd1' }, 'k1', h.execute)
    expect(again.kind).toBe('replayed')
    if (again.kind === 'replayed') expect(again.result.structuredContent.status).toBe('awaiting_approval')
    expect(h.calls()).toBe(1)
  })

  it('stores the redacted copy of the result', async () => {
    const { gate, storage } = world()
    const token = `odmcp_${'a'.repeat(43)}`
    const h = counting({ isError: false, text: `token ${token}`, structuredContent: { accessToken: 'secret', note: token } })
    await gate.run('rotate', {}, 'k1', h.execute)
    const stored = (await storage.idempotency.get('k1'))?.result
    expect(JSON.stringify(stored)).not.toContain(token)
    expect(stored?.structuredContent.accessToken).toBe('[redacted]')
  })

  it('refuses a key reused with other arguments or another tool', async () => {
    const { gate } = world()
    const h = counting()
    await gate.run('deploy', { deploymentId: 'd1' }, 'k1', h.execute)
    for (const [tool, args] of [
      ['deploy', { deploymentId: 'd2' }],
      ['validate_deployment', { deploymentId: 'd1' }],
    ] as const) {
      const out = await gate.run(tool, args, 'k1', h.execute)
      expect(out.kind).toBe('refused')
      if (out.kind === 'refused') {
        expect(out.error.errorCode).toBe('idempotency_conflict')
        expect(out.error.message).toContain('k1')
      }
    }
    expect(h.calls()).toBe(1)
  })

  it('releases the key when the call fails or throws, so a retry runs again', async () => {
    const { gate, storage } = world()
    const refused = await gate.run('deploy', { deploymentId: 'd1' }, 'k1', async () => ({ outcome: 'failure', value: 'refused' }))
    expect(refused).toEqual({ kind: 'executed', value: 'refused' })
    expect(await storage.idempotency.get('k1')).toBeNull()

    await expect(
      gate.run('deploy', { deploymentId: 'd1' }, 'k1', async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(await storage.idempotency.get('k1')).toBeNull()

    const h = counting()
    expect(await gate.run('deploy', { deploymentId: 'd1' }, 'k1', h.execute)).toEqual({ kind: 'executed', value: 1 })
  })

  it('waits for an in-flight first call and returns its result', async () => {
    const { gate, storage, sleeps, hooks } = world()
    await storage.idempotency.begin('k1', 'deploy', fingerprint('deploy', { deploymentId: 'd1' }), new Date(START).toISOString())
    let polls = 0
    hooks.onSleep = async () => {
      polls += 1
      if (polls === 3) await storage.idempotency.complete('k1', ok('first result'), new Date(START).toISOString())
    }
    const h = counting()
    const out = await gate.run('deploy', { deploymentId: 'd1' }, 'k1', h.execute)
    expect(out).toEqual({ kind: 'replayed', result: ok('first result') })
    expect(sleeps).toEqual([IDEMPOTENCY_POLL_MS, IDEMPOTENCY_POLL_MS, IDEMPOTENCY_POLL_MS])
    expect(h.calls()).toBe(0)
  })

  it('runs the call itself when the in-flight first call fails and releases the key', async () => {
    const { gate, storage, hooks } = world()
    await storage.idempotency.begin('k1', 'deploy', fingerprint('deploy', { deploymentId: 'd1' }), new Date(START).toISOString())
    hooks.onSleep = () => storage.idempotency.release('k1')
    const h = counting()
    expect(await gate.run('deploy', { deploymentId: 'd1' }, 'k1', h.execute)).toEqual({ kind: 'executed', value: 1 })
  })

  it('answers rate_limited with idempotent_call_in_progress after 45 s', async () => {
    const { gate, storage, clock } = world()
    await storage.idempotency.begin('k1', 'deploy', fingerprint('deploy', { deploymentId: 'd1' }), new Date(START).toISOString())
    const h = counting()
    const out = await gate.run('deploy', { deploymentId: 'd1' }, 'k1', h.execute)
    expect(out.kind).toBe('refused')
    if (out.kind === 'refused') {
      expect(out.error.errorCode).toBe('rate_limited')
      expect(out.error.details?.reason).toBe(IDEMPOTENT_CALL_IN_PROGRESS)
    }
    expect(clock.ms - START).toBe(IDEMPOTENCY_IN_FLIGHT_WAIT_MS)
    expect(h.calls()).toBe(0)
  })

  it('treats a running row older than 120 s, or any row older than 24 h, as absent', async () => {
    const { gate, storage, clock } = world()
    const hash = fingerprint('deploy', { deploymentId: 'd1' })
    await storage.idempotency.begin('stale', 'deploy', hash, new Date(START).toISOString())
    await storage.idempotency.begin('old', 'other_tool', hash, new Date(START).toISOString())
    await storage.idempotency.complete('old', ok('old'), new Date(START).toISOString())

    clock.ms = START + IDEMPOTENCY_STALE_RUNNING_MS + 1
    const h = counting()
    expect(await gate.run('deploy', { deploymentId: 'd1' }, 'stale', h.execute)).toEqual({ kind: 'executed', value: 1 })

    clock.ms = START + IDEMPOTENCY_TTL_MS + 1
    expect(await gate.run('deploy', { deploymentId: 'd1' }, 'old', h.execute)).toEqual({ kind: 'executed', value: 2 })
  })
})

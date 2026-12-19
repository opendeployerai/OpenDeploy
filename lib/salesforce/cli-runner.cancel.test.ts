/**
 * CLI_Runner cancellation (org-lifecycle-management, task 1.1).
 *
 * An aborted CliCommand kills the process tree through `killTree`, resolves
 * with a `canceled` CliError, and releases its semaphore slot.
 *
 * Requirements: 1.8, 14.1, 14.6
 */

import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const killTreeMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/desktop/server-children', () => ({
  killTree: killTreeMock,
  trackChild: () => undefined,
}))

vi.mock('./cli-locate', () => ({
  getSfLocation: () => ({ executable: 'node', prefixArgs: ['run.js'] }),
}))

import { MAX_CONCURRENT_SF, runSf, type SpawnFn } from './cli-runner'

type FakeChild = EventEmitter & {
  pid: number
  stdout: EventEmitter & { setEncoding: () => void }
  stderr: EventEmitter & { setEncoding: () => void }
  kill: () => boolean
  /** Prints `stdout` and closes with `code`, as a finished CLI would. */
  complete: (stdout: string, code: number) => void
}

let nextPid = 1000
let children: FakeChild[] = []

function fakeChild(): FakeChild {
  const stream = () => Object.assign(new EventEmitter(), { setEncoding: () => undefined })
  const child = Object.assign(new EventEmitter(), {
    pid: nextPid++,
    stdout: stream(),
    stderr: stream(),
    kill: () => true,
    complete: (stdout: string, code: number) => {
      child.stdout.emit('data', stdout)
      child.emit('close', code)
    },
  })
  return child
}

const spawnMock = vi.fn(() => {
  const child = fakeChild()
  children.push(child)
  return child
})
const spawn = spawnMock as unknown as SpawnFn

const OK_JSON = JSON.stringify({ status: 0, result: { done: true }, warnings: [] })

beforeEach(() => {
  children = []
  spawnMock.mockClear()
  killTreeMock.mockReset()
  // A tree kill ends the fake process: it closes with no exit code.
  killTreeMock.mockImplementation((pid: number) => {
    const child = children.find((c) => c.pid === pid)
    setImmediate(() => child?.emit('close', null))
  })
})

const tick = () => new Promise((resolve) => setImmediate(resolve))

describe('runSf cancellation', () => {
  it('returns canceled without spawning when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()

    const res = await runSf({ class: 'interactive', args: ['org', 'login', 'web'], timeoutMs: 10_000, signal: controller.signal }, { spawn })

    expect(res).toEqual({ ok: false, error: expect.objectContaining({ kind: 'canceled' }) })
    expect(spawnMock).not.toHaveBeenCalled()
    expect(killTreeMock).not.toHaveBeenCalled()
  })

  it('kills the process tree and returns canceled when aborted while running', async () => {
    const controller = new AbortController()
    const pending = runSf({ class: 'interactive', args: ['org', 'login', 'web'], timeoutMs: 10_000, signal: controller.signal }, { spawn })
    await tick()
    expect(children).toHaveLength(1)

    controller.abort()
    const res = await pending

    expect(killTreeMock).toHaveBeenCalledTimes(1)
    expect(killTreeMock).toHaveBeenCalledWith(children[0].pid, expect.any(Function))
    expect(res).toEqual({
      ok: false,
      error: { kind: 'canceled', name: 'SfCanceled', message: 'The Salesforce CLI command was canceled.' },
    })
  })

  it('keeps the result and kills nothing when aborted after the command finished', async () => {
    const controller = new AbortController()
    const pending = runSf<{ done: boolean }>(
      { class: 'interactive', args: ['org', 'list'], timeoutMs: 10_000, signal: controller.signal },
      { spawn },
    )
    await tick()
    children[0].complete(OK_JSON, 0)
    const res = await pending

    controller.abort()
    await tick()

    expect(res).toEqual({ ok: true, result: { done: true }, warnings: [] })
    expect(killTreeMock).not.toHaveBeenCalled()
  })

  it('releases the semaphore slot of a canceled command', async () => {
    // Fill every slot, cancel all of them, then a new command must still start.
    const controllers = Array.from({ length: MAX_CONCURRENT_SF }, () => new AbortController())
    const running = controllers.map((c) => runSf({ class: 'interactive', args: ['hang'], timeoutMs: 10_000, signal: c.signal }, { spawn }))
    await tick()
    expect(children).toHaveLength(MAX_CONCURRENT_SF)

    for (const c of controllers) c.abort()
    const results = await Promise.all(running)
    expect(results.every((r) => !r.ok && r.error.kind === 'canceled')).toBe(true)

    const next = runSf<{ done: boolean }>({ class: 'interactive', args: ['org', 'list'], timeoutMs: 10_000 }, { spawn })
    await tick()
    expect(children).toHaveLength(MAX_CONCURRENT_SF + 1)
    children[MAX_CONCURRENT_SF].complete(OK_JSON, 0)
    expect((await next).ok).toBe(true)
  })

  it('returns canceled without spawning when aborted while waiting for a slot', async () => {
    const blockers = Array.from({ length: MAX_CONCURRENT_SF }, () =>
      runSf({ class: 'interactive', args: ['busy'], timeoutMs: 10_000 }, { spawn }),
    )
    await tick()
    expect(children).toHaveLength(MAX_CONCURRENT_SF)

    const controller = new AbortController()
    const queued = runSf({ class: 'interactive', args: ['org', 'login', 'web'], timeoutMs: 10_000, signal: controller.signal }, { spawn })
    await tick()
    controller.abort()

    const res = await queued
    expect(!res.ok && res.error.kind).toBe('canceled')
    expect(children).toHaveLength(MAX_CONCURRENT_SF)

    // The queued command gave up its place: finishing the blockers frees every slot.
    for (const child of children) child.complete(OK_JSON, 0)
    await Promise.all(blockers)
    const after = Array.from({ length: MAX_CONCURRENT_SF }, () => runSf({ class: 'interactive', args: ['x'], timeoutMs: 10_000 }, { spawn }))
    await tick()
    expect(children).toHaveLength(MAX_CONCURRENT_SF * 2)
    for (const child of children.slice(MAX_CONCURRENT_SF)) child.complete(OK_JSON, 0)
    expect((await Promise.all(after)).every((r) => r.ok)).toBe(true)
  })
})

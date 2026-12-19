/**
 * CLI_Runner scheduler timing (org-metadata-cache, task 3.3).
 *
 * Fake timers drive the command timeout, the interactive queue timeout, and
 * cancellation of a queued command. Processes are faked as in
 * cli-runner.cancel.test.ts.
 *
 * Requirements: 6.4, 6.5
 */

import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const killTreeMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/desktop/server-children', () => ({
  killTree: killTreeMock,
  trackChild: () => undefined,
}))

vi.mock('./cli-locate', () => ({
  getSfLocation: () => ({ executable: 'node', prefixArgs: ['run.js'] }),
}))

import { DEFAULT_QUEUE_TIMEOUT_MS, MAX_BATCH_SF, MAX_CONCURRENT_SF, runSf, type CliCommand, type CliResult, type SpawnFn } from './cli-runner'

type FakeChild = EventEmitter & {
  pid: number
  args: string[]
  stdout: EventEmitter & { setEncoding: () => void }
  stderr: EventEmitter & { setEncoding: () => void }
  kill: () => boolean
  closed: boolean
  complete: (stdout: string, code: number) => void
}

let nextPid = 5000
let children: FakeChild[] = []

function fakeChild(args: string[]): FakeChild {
  const stream = () => Object.assign(new EventEmitter(), { setEncoding: () => undefined })
  const child = Object.assign(new EventEmitter(), {
    pid: nextPid++,
    args,
    stdout: stream(),
    stderr: stream(),
    kill: () => true,
    closed: false,
    complete: (stdout: string, code: number) => {
      if (child.closed) return
      child.closed = true
      child.stdout.emit('data', stdout)
      child.emit('close', code)
    },
  })
  return child
}

const spawnMock = vi.fn((_exe: string, args: string[]) => {
  const child = fakeChild(args)
  children.push(child)
  return child
})
const spawn = spawnMock as unknown as SpawnFn

const OK_JSON = JSON.stringify({ status: 0, result: {}, warnings: [] })

/** Real setImmediate: only setTimeout is faked, so this flushes promise chains. */
const tick = () => new Promise((resolve) => setImmediate(resolve))

/** Starts a command and records whether it has settled. */
function start(command: CliCommand) {
  const tracked = { settled: false, result: undefined as CliResult<unknown> | undefined, promise: undefined as unknown as Promise<CliResult<unknown>> }
  tracked.promise = runSf(command, { spawn }).then((r) => {
    tracked.settled = true
    tracked.result = r
    return r
  })
  return tracked
}

const live = () => children.filter((c) => !c.closed)
const spawnedWith = (name: string) => children.filter((c) => c.args.includes(name))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  children = []
  spawnMock.mockClear()
  killTreeMock.mockReset()
  killTreeMock.mockImplementation((pid: number) => {
    const child = children.find((c) => c.pid === pid)
    setImmediate(() => {
      if (child && !child.closed) {
        child.closed = true
        child.emit('close', null)
      }
    })
  })
})

afterEach(async () => {
  // Finish everything so the module-level slot counts start at zero next test.
  for (let i = 0; i < 10 && live().length > 0; i++) {
    for (const child of live()) child.complete(OK_JSON, 0)
    await tick()
  }
  vi.useRealTimers()
})

describe('runSf scheduler timing', () => {
  it('starts the command timeout when the process spawns, not while it waits (R6.4)', async () => {
    const blockers = Array.from({ length: MAX_CONCURRENT_SF }, (_, i) =>
      start({ class: 'interactive', args: [`blocker${i}`], timeoutMs: 600_000 }),
    )
    await tick()
    expect(children).toHaveLength(MAX_CONCURRENT_SF)

    const queued = start({ class: 'interactive', args: ['queued'], timeoutMs: 5_000 })
    await tick()

    // Waiting longer than its own timeout does not time it out.
    await vi.advanceTimersByTimeAsync(20_000)
    expect(queued.settled).toBe(false)
    expect(spawnedWith('queued')).toHaveLength(0)

    children[0].complete(OK_JSON, 0)
    expect((await blockers[0].promise).ok).toBe(true)
    await tick()
    expect(spawnedWith('queued')).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(4_999)
    expect(killTreeMock).not.toHaveBeenCalled()
    expect(queued.settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(killTreeMock).toHaveBeenCalledWith(spawnedWith('queued')[0].pid, expect.any(Function))
    await tick()
    const res = await queued.promise
    expect(!res.ok && res.error).toEqual({
      kind: 'timeout',
      name: 'SfTimeout',
      message: 'The Salesforce CLI command timed out after 5 s.',
    })
  })

  it('fails a waiting interactive command with busy after 30 s, naming the running count (R6.5)', async () => {
    for (let i = 0; i < MAX_CONCURRENT_SF; i++) start({ class: 'interactive', args: [`blocker${i}`], timeoutMs: 600_000 })
    await tick()

    const queued = start({ class: 'interactive', args: ['queued'], timeoutMs: 10_000 })
    await tick()

    await vi.advanceTimersByTimeAsync(DEFAULT_QUEUE_TIMEOUT_MS - 1)
    expect(queued.settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(queued.settled).toBe(true)
    expect(!queued.result!.ok && queued.result!.error).toEqual({
      kind: 'busy',
      name: 'SfBusy',
      message: `The Salesforce CLI is busy with ${MAX_CONCURRENT_SF} commands. Try again in a moment.`,
    })
    expect(spawnedWith('queued')).toHaveLength(0)

    // The busy command left the queue: a freed slot goes to nobody, and a new command starts at once.
    children[0].complete(OK_JSON, 0)
    await tick()
    expect(spawnedWith('queued')).toHaveLength(0)
    start({ class: 'interactive', args: ['next'], timeoutMs: 10_000 })
    await tick()
    expect(spawnedWith('next')).toHaveLength(1)
  })

  it('lets a batch command wait past the queue timeout without failing', async () => {
    for (let i = 0; i < MAX_BATCH_SF; i++) start({ class: 'batch', args: [`batch${i}`], timeoutMs: 600_000 })
    await tick()

    const queued = start({ class: 'batch', args: ['queuedBatch'], timeoutMs: 10_000 })
    await tick()
    await vi.advanceTimersByTimeAsync(DEFAULT_QUEUE_TIMEOUT_MS * 2)
    expect(queued.settled).toBe(false)

    children[0].complete(OK_JSON, 0)
    await tick()
    expect(spawnedWith('queuedBatch')).toHaveLength(1)
  })

  it('frees the place of a queued command that is canceled', async () => {
    for (let i = 0; i < MAX_CONCURRENT_SF; i++) start({ class: 'interactive', args: [`blocker${i}`], timeoutMs: 600_000 })
    await tick()

    const controller = new AbortController()
    const canceledOne = start({ class: 'interactive', args: ['canceled'], timeoutMs: 10_000, signal: controller.signal })
    const behind = start({ class: 'interactive', args: ['behind'], timeoutMs: 10_000 })
    await tick()

    controller.abort()
    await tick()
    expect(canceledOne.settled).toBe(true)
    expect(!canceledOne.result!.ok && canceledOne.result!.error.kind).toBe('canceled')

    // The next freed slot goes to the command behind it, not the canceled one.
    children[0].complete(OK_JSON, 0)
    await tick()
    expect(spawnedWith('behind')).toHaveLength(1)
    expect(spawnedWith('canceled')).toHaveLength(0)

    spawnedWith('behind')[0].complete(OK_JSON, 0)
    expect((await behind.promise).ok).toBe(true)

    // The canceled command's queue timer is gone: nothing changes when it would have fired.
    await vi.advanceTimersByTimeAsync(DEFAULT_QUEUE_TIMEOUT_MS)
    expect(!canceledOne.result!.ok && canceledOne.result!.error.kind).toBe('canceled')
    expect(spawnedWith('canceled')).toHaveLength(0)
  })
})

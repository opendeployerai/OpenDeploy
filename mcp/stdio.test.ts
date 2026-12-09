import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ConfigError, parseConfig, type AppConfig } from '@/lib/config'
import type { LeaseKeeper } from '@/lib/deployments/monitor-lease'
import { DatabaseTooNewError } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import { SHUTDOWN_GRACE_MS } from './jobs/service'
import type { CreateMcpServerOptions } from './server'
import { refusalMessage } from './server'
import { FORCED_EXIT_CODE, runStdio, type StdinLike, type StdioDeps } from './stdio'

let tmp: string
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-stdio-'))
})
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
/** Waits until the session is connected, so the shutdown listeners are attached. */
const started = (h: { steps: string[] }) => vi.waitFor(() => expect(h.steps).toContain('connect'))

function harness(overrides: Partial<StdioDeps> = {}) {
  const steps: string[] = []
  const lines: string[] = []
  const exits: number[] = []
  const stdin = Object.assign(new EventEmitter(), { pause: () => undefined })
  const signals = new EventEmitter()
  const storage = new MemoryStorage()
  const config: AppConfig = { ...parseConfig({ OPENDEPLOY_ORG_SOURCE: 'sample' }), dataDir: path.join(tmp, 'data') }
  const keeper: LeaseKeeper = {
    ownerId: 'k',
    isOwner: true,
    start: async () => undefined,
    release: async () => undefined,
    whileOwner: () => () => undefined,
  }
  let serverOptions: CreateMcpServerOptions | null = null
  const transport: Transport = { start: async () => undefined, send: async () => undefined, close: async () => undefined }
  let jobsShutdown: () => Promise<unknown> = async () => ({ finished: [], canceled: [] })
  const graces: (number | undefined)[] = []

  const deps: StdioDeps = {
    loadConfig: () => config,
    openStorage: () => (steps.push('open storage'), storage),
    closeStorage: () => void steps.push('close database'),
    seedSample: async (_s, c) => (steps.push(`seed ${c.orgSource}`), null),
    startLease: async (s) => (steps.push(s === storage ? 'start lease' : 'start lease (other storage)'), keeper),
    stopLease: async () => void steps.push('release lease'),
    startBackground: async (k, s) => {
      steps.push(k === keeper && s === storage ? 'start background' : 'start background (wrong deps)')
      return { stop: () => void steps.push('stop background') }
    },
    installRecheckHook: () => void steps.push('recheck hook'),
    createServer: (options) => {
      serverOptions = options
      return {
        connect: async (t) => void steps.push(t === transport ? 'connect' : 'connect (other transport)'),
        // Like the SDK, closing the server closes the transport, which re-enters through onclose.
        close: async () => {
          steps.push('close transport')
          transport.onclose?.()
        },
      }
    },
    createTransport: () => transport,
    jobs: () => ({
      shutdown: async (options) => {
        graces.push(options?.graceMs)
        steps.push('jobs shutdown')
        await jobsShutdown()
        return { finished: [], canceled: [] }
      },
    }),
    releaseProjectLocks: async () => void steps.push('release project locks'),
    stdin: stdin as unknown as StdinLike,
    stdout: { write: () => true, once: () => undefined },
    signals: signals as unknown as StdioDeps['signals'],
    stderr: (line) => void lines.push(line),
    exit: (code) => void (exits.push(code), steps.push(`exit ${code}`)),
    ...overrides,
  }
  return {
    deps,
    steps,
    lines,
    exits,
    stdin,
    signals,
    transport,
    graces,
    serverOptions: () => serverOptions,
    setJobsShutdown: (fn: () => Promise<unknown>) => {
      jobsShutdown = fn
    },
  }
}

const SHUTDOWN_ORDER = [
  'close transport',
  'stop background',
  'jobs shutdown',
  'release lease',
  'release project locks',
  'close database',
  'exit 0',
]

describe('runStdio start-up', () => {
  it('opens storage, seeds, starts the lease with background services, and connects a stdio session', async () => {
    const h = harness()
    void runStdio(h.deps)
    await started(h)

    expect(h.steps).toEqual(['open storage', 'recheck hook', 'seed sample', 'start lease', 'start background', 'connect'])
    expect(h.serverOptions()?.transport).toBe('stdio')
    h.serverOptions()?.onProtocolRefused?.('2024-11-05')
    expect(h.lines).toEqual([refusalMessage('2024-11-05')])
    expect(h.lines[0]).toContain('2024-11-05')
  })

  it('a ConfigError names the variable on stderr and exits 1 without opening storage (R1.4)', async () => {
    const h = harness({
      loadConfig: () => {
        throw new ConfigError('OPENDEPLOY_ORG_SOURCE', 'must be "cli" or "sample"; got "remote".')
      },
    })
    expect(await runStdio(h.deps)).toBe(1)
    expect(h.steps).toEqual([])
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]).toContain('OPENDEPLOY_ORG_SOURCE')
  })

  it('a DatabaseTooNewError prints its message and exits 1 (R1.5)', async () => {
    const error = new DatabaseTooNewError(99, 4)
    const h = harness({
      openStorage: () => {
        throw error
      },
    })
    expect(await runStdio(h.deps)).toBe(1)
    expect(h.lines).toEqual([`opendeploy-mcp: ${error.message}`])
    expect(h.lines[0]).toContain('newer version')
  })

  it('a lease that cannot start closes the database and exits 1', async () => {
    const h = harness({
      startLease: async () => {
        throw new Error('database is locked')
      },
    })
    expect(await runStdio(h.deps)).toBe(1)
    expect(h.steps.at(-1)).toBe('close database')
    expect(h.lines.at(-1)).toContain('database is locked')
  })
})

describe('runStdio shutdown (R1.10, R16.9)', () => {
  it('on stdin close: closes the transport, stops jobs with the 10 s grace, releases leases and locks, closes the database, exits 0', async () => {
    const h = harness()
    const result = runStdio(h.deps)
    await started(h)
    h.steps.length = 0

    h.stdin.emit('end')
    h.stdin.emit('close')
    expect(await result).toBe(0)
    expect(h.steps).toEqual(SHUTDOWN_ORDER)
    expect(h.graces).toEqual([SHUTDOWN_GRACE_MS])
    expect(SHUTDOWN_GRACE_MS).toBe(10_000)
  })

  it('SIGINT and SIGTERM shut down the same way', async () => {
    for (const signal of ['SIGINT', 'SIGTERM']) {
      const h = harness()
      const result = runStdio(h.deps)
      await started(h)
      h.steps.length = 0
      h.signals.emit(signal)
      expect(await result).toBe(0)
      expect(h.steps).toEqual(SHUTDOWN_ORDER)
    }
  })

  it('a closed transport ends the process', async () => {
    const h = harness()
    const result = runStdio(h.deps)
    await started(h)
    h.steps.length = 0
    h.transport.onclose?.()
    expect(await result).toBe(0)
    expect(h.steps).toEqual(SHUTDOWN_ORDER)
  })

  it('a second signal during shutdown exits at once', async () => {
    const h = harness()
    let finishJobs: () => void = () => undefined
    h.setJobsShutdown(() => new Promise<void>((resolve) => (finishJobs = resolve)))
    const result = runStdio(h.deps)
    await started(h)

    h.signals.emit('SIGINT')
    await flush()
    expect(h.exits).toEqual([])
    h.signals.emit('SIGTERM')
    expect(h.exits).toEqual([FORCED_EXIT_CODE])

    finishJobs()
    await result
  })

  it('a failing step is logged and the rest still run', async () => {
    const h = harness({
      releaseProjectLocks: async () => {
        throw new Error('lock row gone')
      },
    })
    const result = runStdio(h.deps)
    await started(h)
    h.steps.length = 0
    h.stdin.emit('end')
    expect(await result).toBe(0)
    expect(h.steps).toEqual(SHUTDOWN_ORDER.filter((s) => s !== 'release project locks'))
    expect(h.lines.some((l) => l.includes('lock row gone'))).toBe(true)
  })
})

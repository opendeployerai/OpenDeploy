// JobWaiter example tests (bulk-data-migration task 9.1, R7.4, R8.5, R15.16).
// They run against SampleDataGateway and MemoryStorage with an injected sleep.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryStorage } from '../storage/memory'
import { stringifyCsv } from './csv'
import { OrgGatewayError } from '../salesforce/gateway'
import { createJobWaiter, isTemporaryGatewayError, type Sleep } from './executor'
import type { DataGateway } from './gateway'
import { SampleDataGateway } from './sample-data-gateway'
import type { RunStep } from './types'

const SOURCE = 'sample-prod'
const TARGET = 'sample-dev@opendeploy.sample'

let dir: string
let sample: SampleDataGateway
let storage: MemoryStorage
let waitCalls: number

/** The sample gateway, counting wait calls. */
function counting(gw: SampleDataGateway): DataGateway {
  return Object.assign(Object.create(gw) as DataGateway, {
    waitExport: (input: { org: string; jobId: string }) => {
      waitCalls++
      return gw.waitExport(input)
    },
    waitIngest: (input: Parameters<DataGateway['waitIngest']>[0]) => {
      waitCalls++
      return gw.waitIngest(input)
    },
  })
}

function waiter(options: { sleep?: Sleep; shouldContinue?: () => boolean } = {}) {
  const gateway = counting(sample)
  return createJobWaiter({ gateway: () => gateway, storage: () => storage, pollDelayMs: 250, ...options })
}

async function startExport(): Promise<string> {
  const { jobId } = await sample.startExport({ org: SOURCE, query: 'SELECT Id, Name FROM Account', outputFile: path.join(dir, 'Account.csv') })
  return jobId
}

async function createSteps(): Promise<RunStep[]> {
  const env = (label: string) =>
    storage.environments.create({ label, username: `${label}@example.com`, mode: 'sample', alias: label, orgType: 'sandbox', instanceUrl: `https://${label}.example.com` })
  const source = (await env('src')).id
  const target = (await env('tgt')).id
  const plan = await storage.migrationPlans.create({ mode: 'sample', name: 'P', sourceEnvId: source, targetEnvId: target, objects: [], options: { skipMigrated: true } })
  const created = await storage.migrationRuns.create({
    mode: 'sample',
    planId: plan.id,
    kind: 'run',
    planSnapshot: plan,
    sourceEnvId: source,
    targetEnvId: target,
    sourceOrgId: '00D000000000001AAA',
    targetOrgId: '00D000000000002AAA',
    actor: 'user',
  })
  if (!created.ok) throw new Error('run refused')
  return storage.runSteps.createMany(created.run.id, [
    { seq: 0, object: 'Account', kind: 'export', status: 'running' },
    { seq: 1, object: 'Account', kind: 'load', status: 'running' },
  ])
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'job-waiter-'))
  sample = new SampleDataGateway()
  storage = new MemoryStorage()
  waitCalls = 0
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('JobWaiter.wait', () => {
  it('calls the wait again, after the poll delay, while the CLI wait expires', async () => {
    sample.setWaitsBeforeDone(3)
    const sleeps: number[] = []
    const w = waiter({ sleep: async (ms) => void sleeps.push(ms) })
    const jobId = await startExport()

    expect(await w.wait({ org: SOURCE, jobId, op: 'export' })).toEqual({ state: 'done' })
    expect(waitCalls).toBe(4)
    expect(sleeps).toEqual([250, 250, 250])
    expect(w.inFlight()).toEqual([])
  })

  it('waits on ingest jobs with their operation', async () => {
    sample.setWaitsBeforeDone(1)
    const file = path.join(dir, 'up.csv')
    await writeFile(file, stringifyCsv([['Name'], ['Acme']]), 'utf8')
    const { jobId } = await sample.startIngest({ org: TARGET, sobject: 'Account', op: 'insert', file })
    const w = waiter({ sleep: async () => undefined })

    expect(await w.wait({ org: TARGET, jobId, op: 'insert' })).toEqual({ state: 'done' })
    expect(waitCalls).toBe(2)
  })

  it('keeps one wait in flight per job id', async () => {
    sample.setWaitsBeforeDone(2)
    const w = waiter({ sleep: async () => undefined })
    const jobId = await startExport()

    const a = w.wait({ org: SOURCE, jobId, op: 'export' })
    const b = w.wait({ org: SOURCE, jobId, op: 'export' })
    expect(w.inFlight()).toEqual([jobId])
    expect(await Promise.all([a, b])).toEqual([{ state: 'done' }, { state: 'done' }])
    expect(waitCalls).toBe(3)
  })

  it('reports a gateway error as a failed job without retrying', async () => {
    const w = waiter({ sleep: async () => undefined })
    const outcome = await w.wait({ org: SOURCE, jobId: '750000000000000AAA', op: 'export' })
    expect(outcome.state).toBe('failed')
    expect(outcome.state === 'failed' && outcome.message.length).toBeGreaterThan(0)
    expect(waitCalls).toBe(1)
  })

  it('stops on cancel and on the caller abort signal', async () => {
    sample.setWaitsBeforeDone(1000)
    // The sleep only ends when the loop is aborted.
    const sleep: Sleep = (_ms, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    const w = waiter({ sleep })
    const first = await startExport()
    const second = await startExport()

    const canceled = w.wait({ org: SOURCE, jobId: first, op: 'export' })
    const controller = new AbortController()
    const aborted = w.wait({ org: SOURCE, jobId: second, op: 'export' }, { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(w.inFlight().sort()).toEqual([first, second].sort())

    w.cancel(first)
    controller.abort()
    expect(await canceled).toEqual({ state: 'canceled' })
    expect(await aborted).toEqual({ state: 'canceled' })
    expect(w.inFlight()).toEqual([])
  })

  it('detaches without calling the gateway once shouldContinue is false', async () => {
    let owner = true
    sample.setWaitsBeforeDone(5)
    const w = waiter({ sleep: async () => void (owner = false), shouldContinue: () => owner })
    const jobId = await startExport()

    expect(await w.wait({ org: SOURCE, jobId, op: 'export' })).toEqual({ state: 'detached' })
    expect(waitCalls).toBe(1)
  })
})

describe('JobWaiter step jobs', () => {
  it('stores the job id on the step, and a restarted waiter re-attaches running jobs', async () => {
    const [exportStep] = await createSteps()
    sample.setWaitsBeforeDone(2)
    const jobId = await startExport()

    // First process: the job is stored, then the lease is lost before it finishes.
    let owner = true
    const before = waiter({ sleep: async () => void (owner = false), shouldContinue: () => owner })
    const stored = await before.recordStepJob(exportStep.id, { jobId, op: 'export', org: SOURCE, chunk: 0 })
    expect(stored.jobs).toEqual([{ jobId, op: 'export', org: SOURCE, chunk: 0, state: 'running' }])
    expect(await before.waitStepJob(exportStep.id, { jobId, op: 'export', org: SOURCE })).toEqual({ state: 'detached' })
    expect((await storage.runSteps.get(exportStep.id))!.jobs[0].state).toBe('running')

    // Second process: re-attach from storage.
    const after = waiter({ sleep: async () => undefined })
    const steps = await storage.runSteps.list(exportStep.runId)
    const attached = after.reattachSteps(steps)
    expect(attached.map((a) => [a.stepId, a.job.jobId])).toEqual([[exportStep.id, jobId]])
    expect(await attached[0].outcome).toEqual({ state: 'done' })
    expect((await storage.runSteps.get(exportStep.id))!.jobs).toEqual([{ jobId, op: 'export', org: SOURCE, chunk: 0, state: 'done' }])

    // Finished jobs are not re-attached.
    expect(after.reattachSteps(await storage.runSteps.list(exportStep.runId))).toEqual([])
  })

  it('stores a failed state, and replaces a job recorded twice', async () => {
    const [, loadStep] = await createSteps()
    const w = waiter({ sleep: async () => undefined })
    const job = { jobId: '750000000000001AAA', op: 'insert' as const, org: TARGET, chunk: 0 }
    await w.recordStepJob(loadStep.id, job)
    await w.recordStepJob(loadStep.id, { ...job, chunk: 1 })
    await w.recordStepJob(loadStep.id, { ...job, jobId: '750000000000002AAA', chunk: 2 })

    expect((await w.waitStepJob(loadStep.id, job)).state).toBe('failed')
    const jobs = (await storage.runSteps.get(loadStep.id))!.jobs
    expect(jobs.map((j) => [j.jobId, j.chunk, j.state])).toEqual([
      ['750000000000001AAA', 1, 'failed'],
      ['750000000000002AAA', 2, 'running'],
    ])
  })

  it('refuses to record a job on a missing step', async () => {
    const w = waiter()
    await expect(w.recordStepJob('missing', { jobId: 'x', op: 'export', org: SOURCE, chunk: 0 })).rejects.toMatchObject({ entity: 'run_step' })
  })
})

// Task 18.5 (R7.3, R8.4): temporary gateway failures are retried with backoff.

const networkError = () => new OrgGatewayError({ kind: 'command_failed', name: 'Error', message: 'getaddrinfo ENOTFOUND acme.my.salesforce.com' })
const expiredSession = () => new OrgGatewayError({ kind: 'command_failed', name: 'INVALID_SESSION_ID', message: 'Session expired or invalid' })

/** A gateway whose `waitExport` plays `script` in order: an error to throw, or a `done` value. */
function scripted(script: Array<Error | boolean>): DataGateway & { calls: number } {
  const gw = Object.assign(Object.create(sample) as DataGateway, {
    calls: 0,
    waitExport: async () => {
      const step = script[gw.calls++]
      if (step === undefined) throw new Error('script ended')
      if (step instanceof Error) throw step
      return { done: step }
    },
  })
  return gw
}

function retryingWaiter(gw: DataGateway, options: { sleep?: Sleep; shouldContinue?: () => boolean } = {}) {
  return createJobWaiter({ gateway: () => gw, storage: () => storage, pollDelayMs: 250, ...options })
}

const JOB = { org: SOURCE, jobId: '750000000000009AAA', op: 'export' as const }

describe('isTemporaryGatewayError', () => {
  it('treats CLI timeouts and network errors as temporary, and everything else as final', () => {
    const cli = (kind: 'timeout' | 'command_failed' | 'bad_output' | 'not_installed' | 'canceled', name: string, message = '') =>
      new OrgGatewayError({ kind, name, message })
    expect(isTemporaryGatewayError(cli('timeout', 'SfTimeout'))).toBe(true)
    expect(isTemporaryGatewayError(cli('command_failed', 'ECONNRESET'))).toBe(true)
    expect(isTemporaryGatewayError(networkError())).toBe(true)
    expect(isTemporaryGatewayError(cli('command_failed', 'SfError', 'socket hang up'))).toBe(true)
    expect(isTemporaryGatewayError(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))).toBe(true)

    expect(isTemporaryGatewayError(expiredSession())).toBe(false)
    expect(isTemporaryGatewayError(cli('command_failed', 'INVALID_SESSION_ID', 'ETIMEDOUT while refreshing'))).toBe(false)
    expect(isTemporaryGatewayError(cli('command_failed', 'JobFailedError', 'Job failed'))).toBe(false)
    expect(isTemporaryGatewayError(cli('bad_output', 'SfBadOutput'))).toBe(false)
    expect(isTemporaryGatewayError(cli('not_installed', 'SfNotInstalled'))).toBe(false)
    expect(isTemporaryGatewayError(cli('canceled', 'SfCanceled'))).toBe(false)
    expect(isTemporaryGatewayError(new Error('boom'))).toBe(false)
  })
})

describe('JobWaiter temporary failures', () => {
  it('retries a network error up to 3 times with doubling backoff', async () => {
    const gw = scripted([networkError(), networkError(), networkError(), true])
    const sleeps: number[] = []
    const w = retryingWaiter(gw, { sleep: async (ms) => void sleeps.push(ms) })

    expect(await w.wait(JOB)).toEqual({ state: 'done' })
    expect(gw.calls).toBe(4)
    expect(sleeps).toEqual([2000, 4000, 8000])
  })

  it('fails with the CLI message after the third retry also fails', async () => {
    const gw = scripted([networkError(), networkError(), networkError(), networkError(), true])
    const w = retryingWaiter(gw, { sleep: async () => undefined })

    expect(await w.wait(JOB)).toEqual({ state: 'failed', message: 'getaddrinfo ENOTFOUND acme.my.salesforce.com' })
    expect(gw.calls).toBe(4)
  })

  it('does not retry an expired session', async () => {
    const gw = scripted([expiredSession(), true])
    const sleeps: number[] = []
    const w = retryingWaiter(gw, { sleep: async (ms) => void sleeps.push(ms) })

    expect(await w.wait(JOB)).toEqual({ state: 'failed', message: 'Session expired or invalid' })
    expect(gw.calls).toBe(1)
    expect(sleeps).toEqual([])
  })

  it('counts only failures in a row: a still-running answer resets the count', async () => {
    const gw = scripted([networkError(), networkError(), networkError(), false, networkError(), networkError(), networkError(), true])
    const sleeps: number[] = []
    const w = retryingWaiter(gw, { sleep: async (ms) => void sleeps.push(ms) })

    expect(await w.wait(JOB)).toEqual({ state: 'done' })
    expect(gw.calls).toBe(8)
    expect(sleeps).toEqual([2000, 4000, 8000, 250, 2000, 4000, 8000])
  })

  it('ends a backoff sleep on cancel', async () => {
    const gw = scripted([networkError(), true])
    let sleeping!: () => void
    const asleep = new Promise<void>((resolve) => (sleeping = resolve))
    const sleep: Sleep = (_ms, signal) =>
      new Promise((resolve) => {
        sleeping()
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    const w = retryingWaiter(gw, { sleep })

    const outcome = w.wait(JOB)
    await asleep
    w.cancel(JOB.jobId)
    expect(await outcome).toEqual({ state: 'canceled' })
    expect(gw.calls).toBe(1)
  })

  it('detaches after a backoff sleep once shouldContinue is false', async () => {
    let owner = true
    const gw = scripted([networkError(), true])
    const w = retryingWaiter(gw, { sleep: async () => void (owner = false), shouldContinue: () => owner })

    expect(await w.wait(JOB)).toEqual({ state: 'detached' })
    expect(gw.calls).toBe(1)
  })
})

import { describe, expect, it } from 'vitest'
import type { RetrieveJobView } from '@/lib/projects/retrieve-job-view'
import {
  elapsedLabel,
  IDLE_RETRIEVE_STATUS,
  jobPollInterval,
  RETRIEVE_JOB_POLL_MS,
  retrieveStatusReducer,
  type RetrieveStatusState,
} from '@/lib/projects/retrieve-status'

function job(overrides: Partial<RetrieveJobView> = {}): RetrieveJobView {
  return {
    id: 'job-1',
    status: 'running',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: null,
    sourceEnvId: 'env-dev',
    sourceLabel: 'Dev',
    selection: { kind: 'changes', changeIds: ['c1', 'c2'] },
    selectedCount: 2,
    componentCount: 0,
    fileCount: 0,
    message: null,
    filesUnchanged: true,
    ...overrides,
  } as RetrieveJobView
}

const running: RetrieveStatusState = { kind: 'running', job: job() }

describe('retrieveStatusReducer', () => {
  it('starts running from idle', () => {
    expect(retrieveStatusReducer(IDLE_RETRIEVE_STATUS, { type: 'started', job: job() })).toEqual(running)
  })

  it('moves to succeeded or failed when a poll reports it', () => {
    const done = job({ status: 'succeeded', componentCount: 3, fileCount: 5 })
    expect(retrieveStatusReducer(running, { type: 'polled', job: done })).toEqual({ kind: 'succeeded', job: done })
    const failed = job({ status: 'failed', message: 'boom', filesUnchanged: false })
    expect(retrieveStatusReducer(running, { type: 'polled', job: failed })).toEqual({ kind: 'failed', job: failed })
  })

  it('stays running while polls report running', () => {
    const next = retrieveStatusReducer(running, { type: 'polled', job: job() })
    expect(next.kind).toBe('running')
  })

  it('ignores polls for another job or after the job finished', () => {
    expect(retrieveStatusReducer(running, { type: 'polled', job: job({ id: 'other', status: 'failed' }) })).toBe(running)
    const done: RetrieveStatusState = { kind: 'succeeded', job: job({ status: 'succeeded' }) }
    expect(retrieveStatusReducer(done, { type: 'polled', job: job({ status: 'failed' }) })).toBe(done)
  })

  it('becomes lost on not_found while running', () => {
    expect(retrieveStatusReducer(running, { type: 'not_found' })).toEqual({ kind: 'lost', jobId: 'job-1' })
  })

  it('ignores not_found when not running', () => {
    expect(retrieveStatusReducer(IDLE_RETRIEVE_STATUS, { type: 'not_found' })).toBe(IDLE_RETRIEVE_STATUS)
  })

  it('hides finished and lost statuses on dismiss, but not a running one', () => {
    const states: RetrieveStatusState[] = [
      { kind: 'succeeded', job: job({ status: 'succeeded' }) },
      { kind: 'failed', job: job({ status: 'failed' }) },
      { kind: 'lost', jobId: 'job-1' },
    ]
    for (const state of states) expect(retrieveStatusReducer(state, { type: 'dismissed' })).toEqual({ kind: 'idle' })
    expect(retrieveStatusReducer(running, { type: 'dismissed' })).toBe(running)
  })

  it('a new start replaces a finished status', () => {
    const failed: RetrieveStatusState = { kind: 'failed', job: job({ status: 'failed' }) }
    const next = retrieveStatusReducer(failed, { type: 'started', job: job({ id: 'job-2' }) })
    expect(next).toEqual({ kind: 'running', job: job({ id: 'job-2' }) })
  })
})

describe('jobPollInterval', () => {
  it('polls every 2 s only while running', () => {
    expect(RETRIEVE_JOB_POLL_MS).toBe(2000)
    expect(jobPollInterval(running)).toBe(2000)
    expect(jobPollInterval(IDLE_RETRIEVE_STATUS)).toBe(0)
    expect(jobPollInterval({ kind: 'succeeded', job: job({ status: 'succeeded' }) })).toBe(0)
    expect(jobPollInterval({ kind: 'failed', job: job({ status: 'failed' }) })).toBe(0)
    expect(jobPollInterval({ kind: 'lost', jobId: 'job-1' })).toBe(0)
  })
})

describe('elapsedLabel', () => {
  const start = '2026-01-01T00:00:00.000Z'
  const at = (ms: number) => Date.parse(start) + ms

  it('shows seconds under a minute', () => {
    expect(elapsedLabel(start, at(0))).toBe('0 s')
    expect(elapsedLabel(start, at(12_900))).toBe('12 s')
    expect(elapsedLabel(start, at(59_999))).toBe('59 s')
  })

  it('shows minutes and seconds from a minute', () => {
    expect(elapsedLabel(start, at(60_000))).toBe('1 min 0 s')
    expect(elapsedLabel(start, at(184_000))).toBe('3 min 4 s')
  })

  it('never goes negative and handles a bad date', () => {
    expect(elapsedLabel(start, at(-5_000))).toBe('0 s')
    expect(elapsedLabel('not a date', Date.now())).toBe('0 s')
  })
})

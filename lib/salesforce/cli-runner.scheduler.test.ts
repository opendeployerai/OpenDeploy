import { describe, expect, it } from 'vitest'
import { MAX_BATCH_SF, MAX_CONCURRENT_SF, nextToStart, type SchedulerState } from './cli-runner'

const state = (s: Partial<SchedulerState>): SchedulerState => ({
  running: 0,
  runningBatch: 0,
  waitingInteractive: 0,
  waitingBatch: 0,
  ...s,
})

describe('nextToStart', () => {
  it('starts nothing when nothing waits', () => {
    expect(nextToStart(state({}))).toBeNull()
  })

  it('starts nothing at the total limit, even for interactive commands', () => {
    expect(nextToStart(state({ running: MAX_CONCURRENT_SF, waitingInteractive: 1, waitingBatch: 1 }))).toBeNull()
  })

  it('serves waiting interactive commands before batch commands', () => {
    expect(nextToStart(state({ running: 1, waitingInteractive: 1, waitingBatch: 1 }))).toBe('interactive')
  })

  it('keeps the reserved slot from batch commands', () => {
    expect(nextToStart(state({ running: MAX_BATCH_SF, runningBatch: MAX_BATCH_SF, waitingBatch: 1 }))).toBeNull()
  })

  it('starts an interactive command in the reserved slot while batches hold the others', () => {
    expect(
      nextToStart(state({ running: MAX_BATCH_SF, runningBatch: MAX_BATCH_SF, waitingInteractive: 1, waitingBatch: 1 })),
    ).toBe('interactive')
  })

  it('starts a batch command below the batch limit', () => {
    expect(nextToStart(state({ running: 1, runningBatch: 1, waitingBatch: 1 }))).toBe('batch')
  })
})

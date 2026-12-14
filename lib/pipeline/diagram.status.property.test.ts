// Feature: pipeline-project-ux-and-org-tracking, Property 6: Stage status
//
// For all generated lists of Pipeline_Runs, the Stage_Status of a stage is
// derived from the run with the latest start time whose destination is that
// stage: `succeeded` for succeeded, `running` for running, `failed` for failed
// or blocked, and `none` for canceled or when no run targets the stage.
//
// **Validates: Requirements 1.9**

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { stageStatus, type StageStatus } from './diagram'
import type { PipelineRunStatus } from './types'

const STAGES = ['dev', 'qa', 'uat', 'hotfix', 'prod'] as const
const STATUSES: readonly PipelineRunStatus[] = ['running', 'blocked', 'failed', 'succeeded', 'canceled']

/** The R1.9 mapping, written out as a table independent of the implementation's switch. */
const EXPECTED: Record<PipelineRunStatus, StageStatus> = {
  succeeded: 'succeeded',
  running: 'running',
  failed: 'failed',
  blocked: 'failed',
  canceled: 'none',
}

type Run = { id: string; destStageId: string; status: PipelineRunStatus; startedAt: string }

const BASE = Date.UTC(2026, 0, 1)

/** Runs with distinct start times (so "latest" is unambiguous), in arbitrary list order. */
const runsArb: fc.Arbitrary<Run[]> = fc
  .uniqueArray(fc.integer({ min: 0, max: 10_000_000 }), { maxLength: 30 })
  .chain((offsets) =>
    fc.tuple(
      fc.constant(offsets),
      fc.array(fc.tuple(fc.constantFrom(...STAGES), fc.constantFrom(...STATUSES)), {
        minLength: offsets.length,
        maxLength: offsets.length,
      }),
    ),
  )
  .map(([offsets, fields]) =>
    offsets.map((offset, i) => ({
      id: `R${i}`,
      destStageId: fields[i][0],
      status: fields[i][1],
      startedAt: new Date(BASE + offset * 1000).toISOString(),
    })),
  )

/** Reference selection: the run into `stageId` with the greatest start time, by numeric comparison. */
function latestRunInto(runs: readonly Run[], stageId: string): Run | null {
  let latest: Run | null = null
  for (const run of runs) {
    if (run.destStageId !== stageId) continue
    if (latest === null || Date.parse(run.startedAt) > Date.parse(latest.startedAt)) latest = run
  }
  return latest
}

describe('Property 6: Stage status (R1.9)', () => {
  it('derives each stage status from the latest run into that stage', () => {
    fc.assert(
      fc.property(runsArb, (runs) => {
        for (const stageId of STAGES) {
          const into = runs.filter((r) => r.destStageId === stageId)
          // Independent selection: sort descending by start time and take the head.
          const sorted = [...into].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
          const expected: StageStatus = sorted.length === 0 ? 'none' : EXPECTED[sorted[0].status]

          const latest = latestRunInto(runs, stageId)
          expect(latest?.id ?? null).toBe(sorted[0]?.id ?? null)
          expect(stageStatus(latest)).toBe(expected)
          // Earlier runs and runs into other stages never affect the status.
          if (latest !== null) expect(stageStatus({ status: latest.status })).toBe(expected)
        }
      }),
      { numRuns: 200 },
    )
  })

  it('does not depend on the order of the run list', () => {
    fc.assert(
      fc.property(
        runsArb.chain((runs) => fc.tuple(fc.constant(runs), fc.shuffledSubarray(runs, { minLength: runs.length }))),
        ([runs, shuffled]) => {
          for (const stageId of STAGES) {
            expect(stageStatus(latestRunInto(shuffled, stageId))).toBe(stageStatus(latestRunInto(runs, stageId)))
          }
        },
      ),
      { numRuns: 100 },
    )
  })
})

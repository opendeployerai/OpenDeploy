import { describe, expect, it } from 'vitest'
import {
  environmentBlock,
  errorFileEndpoint,
  productionTarget,
  runActions,
  runRefreshInterval,
  runsRefreshInterval,
  typedLabelBody,
  typedLabelMatches,
  updatedRecordsNotice,
  type PanelEnvironment,
  type RunView,
} from './run-panel-view'
import type { MigrationRun, RunStep } from './types'

const env = (over: Partial<PanelEnvironment> = {}): PanelEnvironment => ({
  id: 'qa',
  label: 'QA',
  orgType: 'sandbox',
  availability: { available: true },
  ...over,
})

const plan = { sourceEnvId: 'prod', sourceLabel: 'Prod', targetEnvId: 'qa', targetLabel: 'QA' }

function view(run: Partial<MigrationRun>, steps: Partial<RunStep>[] = [], children: RunView['children'] = []): RunView {
  return {
    run: { id: 'r1', kind: 'run', status: 'succeeded', cancelRequested: false, ...run } as MigrationRun,
    steps: steps.map((s, i) => ({ id: `s${i}`, kind: 'load', counts: {}, errorFile: null, ...s }) as RunStep),
    children,
  }
}

describe('run panel helpers', () => {
  it('builds the Error_File endpoint with encoded ids', () => {
    expect(errorFileEndpoint('r 1', 's/2')).toBe('/api/data/runs/r%201/steps/s%2F2/errors')
  })

  it('polls only while a run or a child is active', () => {
    expect(runsRefreshInterval({ runs: [{ status: 'succeeded' }] })).toBe(0)
    expect(runsRefreshInterval({ runs: [{ status: 'running' }] })).toBe(3000)
    expect(runRefreshInterval(view({ status: 'succeeded' }))).toBe(0)
    expect(runRefreshInterval(view({ status: 'pending' }))).toBe(3000)
    const child = { id: 'c', kind: 'retry' as const, status: 'running' as const, startedAt: '', finishedAt: null, rolledBack: false }
    expect(runRefreshInterval(view({ status: 'failed' }, [], [child]))).toBe(3000)
  })

  it('blocks a plan whose environment is removed or unavailable (R13.1)', () => {
    const prod = env({ id: 'prod', label: 'Prod', orgType: 'production' })
    expect(environmentBlock(plan, null)).toBeNull()
    expect(environmentBlock(plan, [prod, env()])).toBeNull()
    expect(environmentBlock(plan, [prod])).toContain('target environment "QA" was removed')
    expect(environmentBlock(plan, [prod, env({ availability: { available: false, reason: 'disconnected' } })])).toBe(
      'The target environment "QA" is not connected.',
    )
  })

  it('needs the exact, case-sensitive label for a production target (R13.2, R13.3)', () => {
    expect(productionTarget('qa', [env()])).toBeNull()
    expect(productionTarget('p', [env({ id: 'p', orgType: 'production', label: 'Prod' })])?.label).toBe('Prod')
    expect(typedLabelMatches('Prod', 'Prod')).toBe(true)
    expect(typedLabelMatches('prod', 'Prod')).toBe(false)
    expect(typedLabelMatches('Prod ', 'Prod')).toBe(false)
    expect(typedLabelMatches('', '')).toBe(false)
    expect(typedLabelBody(null)).toEqual({})
    expect(typedLabelBody('Prod')).toEqual({ typedLabel: 'Prod' })
  })

  it('offers Cancel, Retry, and Rollback only when they can work', () => {
    expect(runActions(view({ status: 'running' }))).toEqual({ cancel: true, retry: false, rollback: false })
    expect(runActions(view({ status: 'running', cancelRequested: true })).cancel).toBe(false)
    expect(runActions(view({ status: 'succeeded' }))).toEqual({ cancel: false, retry: false, rollback: true })
    const failed = [{ counts: { failed: 2 }, errorFile: 'errors/a.csv' }]
    expect(runActions(view({ status: 'partially_succeeded' }, failed)).retry).toBe(true)
    expect(runActions(view({ status: 'partially_succeeded' }, [{ counts: { failed: 2 } }])).retry).toBe(false)
    expect(runActions(view({ kind: 'dry_run', status: 'succeeded' }))).toEqual({ cancel: false, retry: false, rollback: false })
    const rolledBack = { id: 'c', kind: 'rollback' as const, status: 'succeeded' as const, startedAt: '', finishedAt: '', rolledBack: false }
    expect(runActions(view({ status: 'partially_succeeded' }, failed, [rolledBack]))).toEqual({
      cancel: false,
      retry: false,
      rollback: false,
    })
  })

  it('hides Retry while a Retry_Run of the run is active or finished and not rolled back (R10.6)', () => {
    const failed = [{ counts: { failed: 2 }, errorFile: 'errors/a.csv' }]
    const retry = (status: MigrationRun['status'], rolledBack: boolean) => ({ id: 'c', kind: 'retry' as const, status, startedAt: '', finishedAt: '', rolledBack })
    expect(runActions(view({ status: 'partially_succeeded' }, failed, [retry('running', false)])).retry).toBe(false)
    expect(runActions(view({ status: 'partially_succeeded' }, failed, [retry('partially_succeeded', false)])).retry).toBe(false)
    expect(runActions(view({ status: 'partially_succeeded' }, failed, [retry('partially_succeeded', true)])).retry).toBe(true)
  })

  it('states that updated records keep their migrated values (R12.3)', () => {
    expect(updatedRecordsNotice(3)).toContain('3 records were updated')
    expect(updatedRecordsNotice(3)).toContain('keep their migrated values')
    expect(updatedRecordsNotice(1)).toContain('1 record was updated')
  })
})

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { RollbackPreview, RunView } from '@/lib/data-migration/run-panel-view'
import type { DryRunReport as Report, MigrationRun, RunStep } from '@/lib/data-migration/types'
import { DryRunReport } from './dry-run-report'
import { RollbackPreviewTable } from './rollback-dialog'
import { RunDetailView } from './run-detail'
import { RunStepsTable } from './run-steps-table'

const step = (over: Partial<RunStep> = {}): RunStep => ({
  id: 's1',
  runId: 'r1',
  seq: 1,
  object: 'Account',
  kind: 'load',
  status: 'running',
  jobs: [],
  counts: { processed: 10, succeeded: 8, failed: 2 },
  errorMessage: null,
  errorFile: null,
  ...over,
})

const run = (over: Partial<MigrationRun> = {}): MigrationRun =>
  ({
    id: 'run-123456789',
    kind: 'run',
    status: 'partially_succeeded',
    stage: 'finish',
    cancelRequested: false,
    actor: 'user',
    targetEnvId: 'qa',
    parentRunId: null,
    totals: null,
    errorMessage: null,
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:05:00.000Z',
    ...over,
  }) as MigrationRun

function detail(view: RunView) {
  return renderToStaticMarkup(
    createElement(RunDetailView, {
      view,
      environments: null,
      blocked: null,
      onStarted: () => {},
      onUpdated: () => {},
      onSelectRun: () => {},
    }),
  )
}

describe('RunStepsTable (R10.1, R10.3)', () => {
  it('shows object, kind, status, and counts, with an Error_File link when one exists', () => {
    const html = renderToStaticMarkup(
      createElement(RunStepsTable, { runId: 'r1', steps: [step(), step({ id: 's2', errorFile: 'errors/s2.csv', status: 'failed' })] }),
    )
    expect(html).toContain('Account')
    expect(html).toContain('Load')
    expect(html).toContain('Running')
    expect(html).toContain('>10<')
    expect(html).toContain('>8<')
    expect(html).toContain('>2<')
    expect(html).toContain('href="/api/data/runs/r1/steps/s2/errors"')
    expect(html.match(/Error file/g)).toHaveLength(1)
  })
})

describe('DryRunReport (R6.2 to R6.4)', () => {
  it('shows per-object counts, excluded fields, totals, and problems', () => {
    const report: Report = {
      totalRows: 1200,
      loadJobs: 3,
      objects: [
        {
          object: 'Contact',
          exported: 1300,
          skipped: 50,
          wouldLoad: 1200,
          wouldFail: 50,
          loadJobs: 3,
          excludedFields: [{ field: 'Legacy__c', status: 'incompatible', reason: 'Number in source, Text in target.' }],
          deferredFields: ['ReportsToId'],
          lookupBlanked: 7,
          lookupFailed: 4,
        },
      ],
      problems: [{ object: 'Contact', field: 'AccountId', message: 'The referenced record was not migrated.', rows: 50, blocking: true }],
    }
    const html = renderToStaticMarkup(createElement(DryRunReport, { report }))
    expect(html).toContain('1,200 rows')
    expect(html).toContain('3 Load_Jobs')
    expect(html).toContain('Legacy__c')
    expect(html).toContain('Incompatible')
    expect(html).toContain('Deferred: ReportsToId')
    expect(html).toContain('Contact.AccountId')
    expect(html).toContain('Problems that would stop a run')
    expect(html).toContain('>7<')
  })
})

describe('RunDetailView', () => {
  it('offers Cancel while a run is active', () => {
    const html = detail({ run: run({ status: 'running', finishedAt: null }), steps: [step()], children: [] })
    expect(html).toContain('Cancel run')
    expect(html).not.toContain('Roll back')
  })

  it('offers Retry and Roll back for a finished run with failed rows', () => {
    const html = detail({ run: run(), steps: [step({ status: 'succeeded', errorFile: 'errors/s1.csv' })], children: [] })
    expect(html).toContain('Retry failed rows')
    expect(html).toContain('Roll back')
    expect(html).not.toContain('Cancel run')
  })

  it('shows the Dry_Run report instead of the steps when it is ready', () => {
    const report: Report = { totalRows: 5, loadJobs: 1, objects: [], problems: [] }
    const html = detail({
      run: run({ kind: 'dry_run', status: 'succeeded', totals: { exported: 5, skipped: 0, processed: 0, succeeded: 0, failed: 0, unprocessed: 0, unmapped: 0, dryRun: report } }),
      steps: [step()],
      children: [],
    })
    expect(html).toContain('Dry run report')
    expect(html).toContain('no problems')
    expect(html).not.toContain('Run steps')
  })
})

describe('RollbackPreviewTable (R12.1, R12.3)', () => {
  it('shows inserted and updated counts per object and the updated-records notice', () => {
    const preview: RollbackPreview = {
      runId: 'r1',
      runIds: ['r1'],
      objects: [
        { object: 'Contact', inserted: 9, updated: 2 },
        { object: 'Account', inserted: 3, updated: 0 },
      ],
      insertedTotal: 12,
      updatedTotal: 2,
      targetEnvId: 'qa',
      targetLabel: 'QA',
      requiresTypedLabel: false,
    }
    const html = renderToStaticMarkup(createElement(RollbackPreviewTable, { preview }))
    expect(html).toContain('Contact')
    expect(html).toContain('>9<')
    expect(html).toContain('12 records will be deleted')
    expect(html).toContain('2 records were updated by an upsert')
    expect(html).toContain('keep their migrated values')
  })
})

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { CliError } from '@/lib/salesforce/cli-runner'
import type { ProjectRetrieveSelection } from '@/lib/salesforce/gateway'
import type { OrgSourceMode } from '@/lib/storage'
import type { ProjectRetrieveJob } from './retrieve'
import { toRetrieveJobView, visibleJob } from './retrieve-job-view'

// Feature: project-page-ux, Property 1: Job view and access
// For any Retrieve_Job and lookup (projectId, mode), visibleJob returns the job
// exactly when project and mode match, and toRetrieveJobView carries the counts,
// status, times, and message without the files list or the CLI error.
// **Validates: Requirements 1.1, 1.2**

const modeArb: fc.Arbitrary<OrgSourceMode> = fc.constantFrom('cli', 'sample')
const projectIdArb = fc.constantFrom('p1', 'p2', 'p3')
const isoArb = fc
  .integer({ min: 0, max: 4_102_444_800_000 })
  .map((ms) => new Date(ms).toISOString())

const selectionArb: fc.Arbitrary<ProjectRetrieveSelection> = fc.oneof(
  fc.record({ kind: fc.constant('changes' as const), changeIds: fc.array(fc.string(), { maxLength: 8 }) }),
  fc.record({ kind: fc.constant('types' as const), metadataTypes: fc.array(fc.string(), { maxLength: 8 }) }),
  fc.record({ kind: fc.constant('manifest' as const), manifestPath: fc.string() }),
)

const cliErrorArb: fc.Arbitrary<CliError> = fc.record({
  kind: fc.constantFrom('not_installed', 'timeout', 'command_failed', 'bad_output', 'canceled', 'busy'),
  name: fc.string(),
  message: fc.string(),
})

const jobArb: fc.Arbitrary<ProjectRetrieveJob> = fc.record({
  id: fc.uuid(),
  mode: modeArb,
  projectId: projectIdArb,
  projectLabel: fc.string(),
  sourceEnvId: fc.string(),
  sourceLabel: fc.string(),
  selection: selectionArb,
  status: fc.constantFrom('running', 'succeeded', 'failed'),
  startedAt: isoArb,
  finishedAt: fc.option(isoArb, { nil: null }),
  componentIds: fc.array(fc.string(), { maxLength: 10 }),
  files: fc.array(fc.string(), { maxLength: 10 }),
  message: fc.option(fc.string(), { nil: null }),
  error: fc.option(cliErrorArb, { nil: null }),
  filesUnchanged: fc.boolean(),
})

function selectionSize(selection: ProjectRetrieveSelection): number {
  if (selection.kind === 'changes') return selection.changeIds.length
  if (selection.kind === 'types') return selection.metadataTypes.length
  return 1
}

describe('Feature: project-page-ux, Property 1: Job view and access', () => {
  it('visibleJob returns the job exactly when project and mode match', () => {
    fc.assert(
      fc.property(fc.option(jobArb, { nil: null }), projectIdArb, modeArb, (job, projectId, mode) => {
        const result = visibleJob(job, projectId, mode)
        const matches = job !== null && job.projectId === projectId && job.mode === mode
        expect(result).toBe(matches ? job : null)
      }),
      { numRuns: 200 },
    )
  })

  it('toRetrieveJobView keeps counts, status, times, and message, and drops files and error', () => {
    fc.assert(
      fc.property(jobArb, (job) => {
        const view = toRetrieveJobView(job)
        expect(view.id).toBe(job.id)
        expect(view.status).toBe(job.status)
        expect(view.startedAt).toBe(job.startedAt)
        expect(view.finishedAt).toBe(job.finishedAt)
        expect(view.message).toBe(job.message)
        expect(view.filesUnchanged).toBe(job.filesUnchanged)
        expect(view.sourceEnvId).toBe(job.sourceEnvId)
        expect(view.sourceLabel).toBe(job.sourceLabel)
        expect(view.selection).toEqual(job.selection)
        expect(view.componentCount).toBe(job.componentIds.length)
        expect(view.fileCount).toBe(job.files.length)
        expect(view.selectedCount).toBe(selectionSize(job.selection))
        expect(view).not.toHaveProperty('files')
        expect(view).not.toHaveProperty('error')
        expect(view).not.toHaveProperty('componentIds')
      }),
      { numRuns: 200 },
    )
  })
})

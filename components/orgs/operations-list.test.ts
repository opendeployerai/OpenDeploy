import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { OrgOperationJson } from '@/lib/orgs/operations-view'
import { OperationsList } from './operations-list'

const operation = (over: Partial<OrgOperationJson>): OrgOperationJson => ({
  id: 'op1',
  mode: 'sample',
  kind: 'push',
  status: 'succeeded',
  targetKey: 'org:test@x.com',
  relatedKeys: [],
  targetLabel: 'feature',
  parentOrg: null,
  projectId: 'p1',
  params: { projectId: 'p1', org: 'test@x.com' },
  jobRef: null,
  progress: null,
  result: null,
  errorMessage: null,
  actor: 'user',
  ownerId: null,
  lastPolledAt: null,
  nextAttemptAt: null,
  pollFailures: 0,
  startedAt: '2025-06-01T12:00:00.000Z',
  finishedAt: null,
  ...over,
})

const render = (operations: OrgOperationJson[]) => renderToStaticMarkup(createElement(OperationsList, { operations }))

describe('OperationsList', () => {
  it('shows an empty state', () => {
    expect(render([])).toContain('No org operations yet')
  })

  it('keeps the server order, newest first (R12.3)', () => {
    const html = render([
      operation({ id: 'b', kind: 'test_run', targetLabel: 'newer-org', status: 'running', startedAt: '2025-06-02T00:00:00.000Z' }),
      operation({ id: 'a', kind: 'sandbox_create', targetLabel: 'older-sbx', startedAt: '2025-06-01T00:00:00.000Z' }),
    ])
    expect(html.indexOf('newer-org')).toBeLessThan(html.indexOf('older-sbx'))
    expect(html).toContain('Run tests')
    expect(html).toContain('Create sandbox')
    expect(html).toContain('Running')
    expect(html).toContain('Succeeded')
  })

  it('shows test progress while running and the result once finished (R9.7)', () => {
    const html = render([
      operation({
        id: 'r',
        kind: 'test_run',
        status: 'running',
        progress: { status: 'Processing', completed: 1, enqueued: 1, failed: 0 },
      }),
      operation({
        id: 'f',
        kind: 'test_run',
        status: 'succeeded',
        finishedAt: '2025-06-01T12:05:00.000Z',
        result: { passed: 5, failed: 0, skipped: 0, coveragePercent: 90, failures: [] },
      }),
    ])
    expect(html).toContain('1 of 2 test classes done')
    expect(html).toContain('5 passed, 0 failed, 0 skipped')
    expect(html).toContain('Finished')
  })

  it('opens the details of a failed operation and shows a bare error message', () => {
    const html = render([
      operation({
        id: 'c',
        status: 'failed',
        result: { conflicts: [{ type: 'ApexClass', fullName: 'Foo', filePath: 'f' }] },
        errorMessage: '1 component changed both in the project and in feature.',
      }),
      operation({ id: 'd', kind: 'scratch_delete', status: 'failed', errorMessage: 'Interrupted by a restart. Run it again.' }),
    ])
    expect(html).toMatch(/<details[^>]*open=""/)
    expect(html).toContain('1 conflicting component')
    expect(html).toContain('Interrupted by a restart. Run it again.')
  })
})

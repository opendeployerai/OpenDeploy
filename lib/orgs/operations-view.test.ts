import { describe, expect, it } from 'vitest'
import type { OrgOperation } from '../storage/types'
import {
  componentErrorLocation,
  conflictRerun,
  coverageText,
  operationEndpoint,
  operationRefreshInterval,
  operationResultView,
  operationsRefreshInterval,
  OPERATIONS_POLL_MS,
  parseClassNames,
  pushPullBody,
  testCountsText,
  testProgressText,
  testRunBody,
  validateTestForm,
} from './operations-view'

const operation = (over: Partial<OrgOperation>): OrgOperation => ({
  id: 'op1',
  mode: 'sample',
  kind: 'push',
  status: 'succeeded',
  targetKey: 'org:test@x.com',
  relatedKeys: [],
  targetLabel: 'feature',
  parentOrg: null,
  projectId: 'p1',
  params: { projectId: 'p1', org: 'test@x.com', ignoreConflicts: false },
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

describe('polling (R12.3)', () => {
  it('polls the list every 3 s only while a row is active', () => {
    expect(operationsRefreshInterval(undefined)).toBe(0)
    expect(operationsRefreshInterval({ operations: [{ status: 'succeeded' }, { status: 'failed' }] })).toBe(0)
    expect(operationsRefreshInterval({ operations: [{ status: 'succeeded' }, { status: 'running' }] })).toBe(OPERATIONS_POLL_MS)
    expect(operationsRefreshInterval({ operations: [{ status: 'pending' }] })).toBe(3_000)
  })

  it('polls one operation until it is final', () => {
    expect(operationRefreshInterval({ operation: { status: 'running' } })).toBe(3_000)
    expect(operationRefreshInterval({ operation: { status: 'canceled' } })).toBe(0)
    expect(operationEndpoint('a/b')).toBe('/api/orgs/operations/a%2Fb')
  })
})

describe('operationResultView', () => {
  it('reads push, pull, conflicts, component errors, and test results', () => {
    const deployed = [{ type: 'ApexClass', fullName: 'Foo', filePath: 'force-app/Foo.cls', state: 'Created' }]
    expect(operationResultView(operation({ result: { deployed } }))).toEqual({ kind: 'deployed', deployed })

    const files = [{ filePath: 'force-app/Bar.cls', type: 'ApexClass', fullName: 'Bar' }]
    expect(operationResultView(operation({ kind: 'pull', result: { files } }))).toEqual({ kind: 'files', files })

    const conflicts = [{ type: 'ApexClass', fullName: 'Foo', filePath: 'force-app/Foo.cls' }]
    expect(operationResultView(operation({ status: 'failed', result: { conflicts } }))).toEqual({ kind: 'conflicts', conflicts })

    const errors = [{ component: 'Foo', type: 'ApexClass', fileName: 'Foo.cls', line: 3, column: null, problem: 'Bad' }]
    expect(operationResultView(operation({ status: 'failed', result: { errors } }))).toEqual({
      kind: 'component_errors',
      errors,
    })

    const test = { passed: 2, failed: 1, skipped: 0, coveragePercent: 81.25, failures: [] }
    expect(operationResultView(operation({ kind: 'test_run', result: test }))).toEqual({ kind: 'test_result', result: test })
  })

  it('returns none for missing or unrelated results', () => {
    expect(operationResultView(operation({ result: null })).kind).toBe('none')
    expect(operationResultView(operation({ kind: 'scratch_create', result: { username: 'x' } })).kind).toBe('none')
    expect(operationResultView(operation({ kind: 'test_run', result: 'oops' })).kind).toBe('none')
  })
})

describe('conflictRerun (R8.6, R8.7)', () => {
  const conflicts = [{ type: 'ApexClass', fullName: 'Foo', filePath: 'f' }]

  it('reruns the same push or pull with ignoreConflicts', () => {
    expect(conflictRerun(operation({ status: 'failed', result: { conflicts } }))).toEqual({
      kind: 'push',
      body: { projectId: 'p1', org: 'test@x.com', ignoreConflicts: true },
    })
    expect(conflictRerun(operation({ kind: 'pull', status: 'failed', result: { conflicts } }))?.kind).toBe('pull')
  })

  it('offers no rerun without conflicts or for other kinds', () => {
    expect(conflictRerun(operation({ status: 'failed', result: { errors: [] } }))).toBeNull()
    expect(conflictRerun(operation({ status: 'running', result: { conflicts } }))).toBeNull()
    expect(conflictRerun(operation({ kind: 'test_run', status: 'failed', result: { conflicts } }))).toBeNull()
    expect(conflictRerun(operation({ status: 'failed', params: {}, projectId: null, result: { conflicts } }))).toBeNull()
  })

  it('sends ignoreConflicts only for a rerun', () => {
    expect(pushPullBody('p1', 'o')).toEqual({ projectId: 'p1', org: 'o' })
    expect(pushPullBody('p1', 'o', true)).toEqual({ projectId: 'p1', org: 'o', ignoreConflicts: true })
  })
})

describe('Test_Run form (R9.2, R9.3)', () => {
  it('parses class names from commas, spaces, and lines without duplicates', () => {
    expect(parseClassNames(' FooTest, BarTest\nFooTest  Baz_Test ')).toEqual(['FooTest', 'BarTest', 'Baz_Test'])
    expect(parseClassNames('  ')).toEqual([])
  })

  it('accepts RunLocalTests or valid class names, and rejects the rest', () => {
    expect(validateTestForm({ selection: 'local', classNames: '' })).toBeNull()
    expect(validateTestForm({ selection: 'classes', classNames: 'FooTest' })).toBeNull()
    expect(validateTestForm({ selection: 'classes', classNames: '' })).toMatch(/at least one/)
    expect(validateTestForm({ selection: 'classes', classNames: 'FooTest 1Bad' })).toContain('1Bad')
  })

  it('builds the request body', () => {
    expect(testRunBody('o', { selection: 'local', classNames: 'Ignored' })).toEqual({ org: 'o', level: 'RunLocalTests' })
    expect(testRunBody('o', { selection: 'classes', classNames: 'A, B' })).toEqual({ org: 'o', classNames: ['A', 'B'] })
  })
})

describe('text helpers', () => {
  it('formats counts, coverage, progress, and error locations', () => {
    expect(testCountsText({ passed: 3, failed: 1, skipped: 0 })).toBe('3 passed, 1 failed, 0 skipped')
    expect(coverageText(81.256)).toBe('81.3% code coverage')
    expect(coverageText(null)).toBe('No code coverage reported')
    expect(testProgressText({ status: 'Queued', completed: 0, enqueued: 2, failed: 0 })).toBe('Queued')
    expect(testProgressText({ status: 'Processing', completed: 1, enqueued: 2, failed: 1 })).toBe(
      '1 of 3 test classes done, 1 failed',
    )
    expect(testProgressText(null)).toBeNull()
    expect(componentErrorLocation({ fileName: 'Foo.cls', line: 3, column: 7 })).toBe('Foo.cls:3:7')
    expect(componentErrorLocation({ fileName: 'Foo.cls', line: null, column: null })).toBe('Foo.cls')
  })
})

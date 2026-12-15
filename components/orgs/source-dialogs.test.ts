import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { INITIAL_TEST_FORM, type OrgOperationJson } from '@/lib/orgs/operations-view'
import {
  ConflictList,
  OperationResult,
  PushPullForm,
  TestRunForm,
  TestRunResultView,
} from './source-dialogs'

const noop = () => {}
const asyncNoop = async () => {}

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

const result = (op: OrgOperationJson, onRerun?: () => Promise<void>) =>
  renderToStaticMarkup(createElement(OperationResult, { operation: op, onRerun }))

const conflicts = [{ type: 'ApexClass', fullName: 'AccountService', filePath: 'force-app/main/default/classes/AccountService.cls' }]

describe('OperationResult for push and pull', () => {
  it('lists the deployed components of a push (R8.3)', () => {
    const html = result(
      operation({
        result: { deployed: [{ type: 'ApexClass', fullName: 'Foo', filePath: 'force-app/Foo.cls', state: 'Created' }] },
      }),
    )
    expect(html).toContain('Deployed 1 component')
    expect(html).toContain('Foo')
    expect(html).toContain('force-app/Foo.cls')
    expect(html).toContain('Created')
  })

  it('shows each component error with component, file, line, and problem (R8.3)', () => {
    const html = result(
      operation({
        status: 'failed',
        errorMessage: 'The push to feature failed with 1 component error.',
        result: {
          errors: [
            { component: 'Foo', type: 'ApexClass', fileName: 'force-app/Foo.cls', line: 12, column: 4, problem: 'Unexpected token' },
          ],
        },
      }),
    )
    expect(html).toContain('1 component error')
    expect(html).toContain('Foo')
    expect(html).toContain('force-app/Foo.cls:12:4')
    expect(html).toContain('Unexpected token')
    expect(html.match(/failed with 1 component error/g)).toHaveLength(1)
  })

  it('lists retrieved files relative to the project (R8.5)', () => {
    const html = result(
      operation({ kind: 'pull', result: { files: [{ filePath: 'force-app/Bar.cls', type: 'ApexClass', fullName: 'Bar' }] } }),
    )
    expect(html).toContain('Retrieved 1 file')
    expect(html).toContain('force-app/Bar.cls')
  })

  it('lists conflicts and offers a rerun only when a handler is given (R8.6)', () => {
    const failed = operation({ status: 'failed', errorMessage: '1 component changed both…', result: { conflicts } })
    const withRerun = result(failed, asyncNoop)
    expect(withRerun).toContain('1 conflicting component')
    expect(withRerun).toContain('AccountService')
    expect(withRerun).toContain('Run again ignoring conflicts')
    expect(result(failed)).not.toContain('Run again ignoring conflicts')
  })
})

describe('ConflictList confirmation (R8.7)', () => {
  const render = (props: Partial<Parameters<typeof ConflictList>[0]>) =>
    renderToStaticMarkup(
      createElement(ConflictList, {
        kind: 'push',
        conflicts,
        canRerun: true,
        confirming: false,
        isRerunning: false,
        rerunError: null,
        onAsk: noop,
        onConfirm: noop,
        onCancel: noop,
        ...props,
      }),
    )

  it('asks before overwriting', () => {
    const asking = render({ confirming: true })
    expect(asking).toContain('--ignore-conflicts')
    expect(asking).toContain('overwrites the versions in the scratch org')
    expect(asking).toContain('Push and overwrite')
    expect(asking).toContain('Keep the conflicts')
    expect(asking).not.toContain('Run again ignoring conflicts')
    expect(render({ kind: 'pull', confirming: true })).toContain('overwrites your local files')
  })

  it('shows a rerun error', () => {
    expect(render({ rerunError: new Error('A push is running') })).toContain('A push is running')
  })
})

describe('Test_Run views', () => {
  it('asks for RunLocalTests or class names (R9.2)', () => {
    const render = (values = INITIAL_TEST_FORM, error: string | null = null) =>
      renderToStaticMarkup(
        createElement(TestRunForm, {
          targetLabel: 'feature',
          values,
          error,
          serverError: null,
          isSubmitting: false,
          onChange: noop,
          onSubmit: noop,
          onClose: noop,
        }),
      )
    const local = render()
    expect(local).toContain('RunLocalTests')
    expect(local).toContain('Specific test classes')
    expect(local).not.toContain('Apex test classes')
    const classes = render({ selection: 'classes', classNames: '1Bad' }, 'Bad class name 1Bad')
    expect(classes).toContain('Apex test classes')
    expect(classes).toContain('Bad class name 1Bad')
    expect(classes).toContain('aria-invalid="true"')
  })

  it('shows counts, coverage, and each failure with class, method, message, and stack trace (R9.7, R9.8)', () => {
    const html = renderToStaticMarkup(
      createElement(TestRunResultView, {
        result: {
          passed: 4,
          failed: 1,
          skipped: 2,
          coveragePercent: 76.54,
          failures: [
            { className: 'AccountTest', methodName: 'testInsert', message: 'Assertion failed', stackTrace: 'Class.AccountTest: line 9' },
          ],
        },
      }),
    )
    expect(html).toContain('4 passed, 1 failed, 2 skipped')
    expect(html).toContain('76.5%')
    expect(html).toContain('AccountTest.testInsert')
    expect(html).toContain('Assertion failed')
    expect(html).toContain('Class.AccountTest: line 9')
  })

  it('renders a finished test_run operation through OperationResult (R9.6)', () => {
    const html = result(
      operation({
        kind: 'test_run',
        status: 'failed',
        errorMessage: '1 of 3 tests failed.',
        result: { passed: 2, failed: 1, skipped: 0, coveragePercent: null, failures: [] },
      }),
    )
    expect(html).toContain('1 of 3 tests failed.')
    expect(html).toContain('2 passed, 1 failed, 0 skipped')
    expect(html).toContain('No code coverage reported')
  })
})

describe('PushPullForm', () => {
  it('asks for a project and keeps Start disabled until one is chosen (R8.2, R8.4)', () => {
    const render = (projectId: string) =>
      renderToStaticMarkup(
        createElement(PushPullForm, {
          kind: 'pull',
          targetLabel: 'feature',
          projects: [{ id: 'p1', label: 'Sales app' }],
          projectsError: null,
          projectId,
          serverError: null,
          isSubmitting: false,
          onProjectChange: noop,
          onSubmit: noop,
          onClose: noop,
        }),
      )
    const empty = render('')
    expect(empty).toContain('Sales app')
    expect(empty).toContain('into the project folder')
    expect(empty).toMatch(/<button[^>]*disabled=""[^>]*>Start pull/)
    expect(render('p1')).not.toMatch(/<button[^>]*disabled=""[^>]*>Start pull/)
  })
})

import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SWRConfig } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { comparisonCopyEndpoint } from '@/lib/data-migration/compare-view'
import {
  retryRunEndpoint,
  rollbackEndpoint,
  type PanelEnvironment,
  type RollbackPreview,
  type RunView,
} from '@/lib/data-migration/run-panel-view'
import { planRunsEndpoint, toDataApiError } from '@/lib/data-migration/screen-view'
import type { MigrationRun, PlanSummary, RunStep } from '@/lib/data-migration/types'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { CopyMissingDialog, TypedLabelInput } from './compare/copy-missing-dialog'
import { RunPanel } from './run-panel'
import { ConfirmActionDialog, type ConfirmActionDialogProps } from './run-panel/confirm-action-dialog'
import { RollbackDialog } from './run-panel/rollback-dialog'
import { RunDetailView } from './run-panel/run-detail'

/* --------------------------------------------------------------- helpers */

type AnyElement = ReactElement<Record<string, unknown>>

/** Every element in a tree, looking into `children` and any other prop that holds elements (such as `actions`). */
function findAll(node: ReactNode, match: (element: AnyElement) => boolean): AnyElement[] {
  const found: AnyElement[] = []
  const visit = (current: unknown) => {
    if (Array.isArray(current)) return current.forEach(visit)
    if (!isValidElement<Record<string, unknown>>(current)) return
    if (match(current)) found.push(current)
    for (const value of Object.values(current.props)) visit(value)
  }
  visit(node)
  return found
}

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement<Record<string, unknown>>(node)) return textOf(node.props.children as ReactNode)
  return ''
}

/** The one element with this exact text and a click or submit handler. */
function button(tree: ReactNode, text: string): AnyElement {
  const found = findAll(tree, (e) => textOf(e.props.children as ReactNode) === text && (e.props.onClick !== undefined || e.props.type === 'submit'))
  expect(found, `button "${text}"`).toHaveLength(1)
  return found[0]
}

function submitButton(tree: ReactNode): AnyElement {
  const [found] = findAll(tree, (e) => e.props.type === 'submit')
  return found
}

function submitForm(tree: ReactNode) {
  const [form] = findAll(tree, (e) => e.type === 'form')
  ;(form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault: () => {} })
}

/**
 * Builds a component's element tree inside a render, so its hooks run. Each
 * step runs on the next render and may call the tree's handlers; the state
 * change it causes re-runs the render. Returns the tree of every render.
 */
function renders(build: () => ReactNode, steps: Array<(tree: ReactNode) => void> = [], fallback: Record<string, unknown> = {}) {
  const trees: ReactNode[] = []
  let next = 0
  function Probe() {
    const tree = build()
    trees.push(tree)
    if (next < steps.length) steps[next++](tree)
    return null
  }
  renderToStaticMarkup(createElement(SWRConfig, { value: { provider: () => new Map(), fallback } }, createElement(Probe)))
  expect(next, 'every step ran').toBe(steps.length)
  return trees
}

const last = (trees: ReactNode[]) => trees[trees.length - 1]

function stubFetch(status: number, body: unknown) {
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
    async () => new Response(JSON.stringify(body), { status }),
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  vi.unstubAllGlobals()
})

const run = (over: Partial<MigrationRun> = {}): MigrationRun =>
  ({
    id: 'run-123456789',
    kind: 'run',
    status: 'partially_succeeded',
    stage: 'finish',
    cancelRequested: false,
    actor: 'user',
    planId: 'p1',
    targetEnvId: 'qa',
    parentRunId: null,
    totals: null,
    errorMessage: null,
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:05:00.000Z',
    ...over,
  }) as MigrationRun

const step = (over: Partial<RunStep> = {}): RunStep => ({
  id: 's1',
  runId: 'run-123456789',
  seq: 1,
  object: 'Account',
  kind: 'load',
  status: 'succeeded',
  jobs: [],
  counts: { processed: 10, succeeded: 8, failed: 2 },
  errorMessage: null,
  errorFile: 'errors/s1.csv',
  ...over,
})

const env = (over: Partial<PanelEnvironment> = {}): PanelEnvironment => ({
  id: 'qa',
  label: 'QA',
  orgType: 'sandbox',
  availability: { available: true },
  ...over,
})

/* ------------------------------------------------------ typed-label dialog */

describe('ConfirmActionDialog (R13.2, R13.3)', () => {
  const props = (over: Partial<ConfirmActionDialogProps> = {}): ConfirmActionDialogProps => ({
    title: 'Run Seed in Prod?',
    description: 'This loads records.',
    requiredLabel: 'Prod',
    confirmText: 'Run in Prod',
    busyText: 'Starting run…',
    busy: false,
    error: null,
    errorFallback: 'Could not start the run.',
    onConfirm: () => {},
    onClose: () => {},
    ...over,
  })

  const typeLabel = (value: string) => (tree: ReactNode) => {
    const [input] = findAll(tree, (e) => e.type === 'input')
    ;(input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value } })
  }

  it('keeps Confirm disabled until the label is typed exactly, with the same case', () => {
    const trees = renders(() => ConfirmActionDialog(props()), [typeLabel('prod'), typeLabel('Prod '), typeLabel('Prod')])
    const [empty, lower, spaced, exact] = trees
    expect(textOf(empty)).toContain('Prod is a production org. Type Prod to confirm.')
    expect(submitButton(empty).props.disabled).toBe(true)

    expect(submitButton(lower).props.disabled).toBe(true)
    const [lowerInput] = findAll(lower, (e) => e.type === 'input')
    expect(lowerInput.props['aria-invalid']).toBe(true)
    expect(textOf(lower)).toContain('The label must match Prod exactly, including capitals and spaces.')

    expect(submitButton(spaced).props.disabled).toBe(true)
    expect(submitButton(exact).props.disabled).toBe(false)
    expect(textOf(exact)).not.toContain('must match')
  })

  it('sends the typed label on confirm, and nothing before it matches', () => {
    const onConfirm = vi.fn()
    renders(() => ConfirmActionDialog(props({ onConfirm })), [
      (tree) => {
        submitForm(tree)
        typeLabel('PROD')(tree)
      },
      (tree) => {
        submitForm(tree)
        typeLabel('Prod')(tree)
      },
      (tree) => {
        submitForm(tree)
        typeLabel('done')(tree)
      },
    ])
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onConfirm).toHaveBeenCalledWith('Prod')
  })

  it('asks for no label for a non-production target and confirms with null', () => {
    const onConfirm = vi.fn()
    const [tree] = renders(() => ConfirmActionDialog(props({ requiredLabel: null, onConfirm })))
    expect(findAll(tree, (e) => e.type === 'input')).toHaveLength(0)
    expect(submitButton(tree).props.disabled).toBe(false)
    submitForm(tree)
    expect(onConfirm).toHaveBeenCalledWith(null)
  })

  it('shows the server error inside the dialog and disables Confirm while busy', () => {
    const error = toDataApiError(409, { error: 'Run abc is already running in Prod.', code: 'target_busy' }, 'Could not start the run.')
    const [tree] = renders(() => ConfirmActionDialog(props({ requiredLabel: null, error })))
    const [notice] = findAll(tree, (e) => (e.type as { name?: string }).name === 'ErrorNotice')
    expect(renderToStaticMarkup(notice)).toContain('Run abc is already running in Prod.')

    const [busy] = renders(() => ConfirmActionDialog(props({ requiredLabel: null, busy: true })))
    expect(submitButton(busy).props.disabled).toBe(true)
    expect(textOf(submitButton(busy).props.children as ReactNode)).toBe('Starting run…')
  })
})

/* --------------------------------------------------------------- run panel */

describe('RunPanel Run button (R13.2)', () => {
  const plan: PlanSummary = {
    id: 'p1',
    name: 'Seed',
    sourceEnvId: 'dev',
    sourceLabel: 'Dev',
    targetEnvId: 'qa',
    targetLabel: 'QA',
    objectCount: 2,
    latestRun: null,
  }
  const fallback = { [planRunsEndpoint('p1')]: { runs: [] } }
  const environments = (targetType: 'production' | 'sandbox') =>
    [env({ id: 'dev', label: 'Dev' }), env({ label: targetType === 'production' ? 'Prod QA' : 'QA', orgType: targetType })] as unknown as EnvironmentWithStatus[]

  it('opens the typed-label dialog for a production target instead of starting', () => {
    const fetchMock = stubFetch(201, run())
    const trees = renders(
      () => RunPanel({ plan, environments: environments('production'), onRunsChanged: () => {} }),
      [(tree) => (button(tree, 'Run').props.onClick as () => void)()],
      fallback,
    )
    const [dialog] = findAll(last(trees), (e) => e.type === ConfirmActionDialog)
    expect(dialog.props.requiredLabel).toBe('Prod QA')
    expect(dialog.props.title).toBe('Run Seed in Prod QA?')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('starts a run with no typed label for a non-production target', async () => {
    const fetchMock = stubFetch(201, run())
    const trees = renders(
      () => RunPanel({ plan, environments: environments('sandbox'), onRunsChanged: () => {} }),
      [(tree) => (button(tree, 'Run').props.onClick as () => void)()],
      fallback,
    )
    expect(findAll(last(trees), (e) => e.type === ConfirmActionDialog)).toHaveLength(0)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(planRunsEndpoint('p1'))
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({})
  })
})

/* ---------------------------------------------------- retry and rollback */

describe('RunDetailView Retry and Roll back (R12.1, R13.2)', () => {
  const view: RunView = { run: run(), steps: [step()], children: [] }
  const detail = (environments: PanelEnvironment[]) => () =>
    RunDetailView({ view, environments, blocked: null, onStarted: () => {}, onUpdated: () => {}, onSelectRun: () => {} })

  it('asks for the typed label before retrying into a production target', () => {
    const fetchMock = stubFetch(201, run({ id: 'retry-1', kind: 'retry' }))
    const trees = renders(detail([env({ label: 'Prod', orgType: 'production' })]), [
      (tree) => (button(tree, 'Retry failed rows').props.onClick as () => void)(),
    ])
    const [dialog] = findAll(last(trees), (e) => e.type === ConfirmActionDialog)
    expect(dialog.props.requiredLabel).toBe('Prod')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('retries a non-production target straight away without a label', async () => {
    const fetchMock = stubFetch(201, run({ id: 'retry-1', kind: 'retry' }))
    renders(detail([env()]), [(tree) => (button(tree, 'Retry failed rows').props.onClick as () => void)()])
    await flush()
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(retryRunEndpoint('run-123456789'))
    expect(JSON.parse(String(init?.body))).toEqual({})
  })

  it('opens the rollback dialog for the run', () => {
    const trees = renders(detail([env()]), [(tree) => (button(tree, 'Roll back').props.onClick as () => void)()])
    const [dialog] = findAll(last(trees), (e) => e.type === RollbackDialog)
    expect(dialog.props.runId).toBe('run-123456789')
  })
})

describe('RollbackDialog (R12.1, R12.3, R13.2)', () => {
  const preview = (over: Partial<RollbackPreview> = {}): RollbackPreview => ({
    runId: 'r1',
    runIds: ['r1', 'retry-1'],
    objects: [{ object: 'Contact', inserted: 9, updated: 2 }],
    insertedTotal: 9,
    updatedTotal: 2,
    targetEnvId: 'prod',
    targetLabel: 'Prod',
    requiresTypedLabel: true,
    ...over,
  })

  function dialogFor(data: RollbackPreview) {
    const [tree] = renders(() => RollbackDialog({ runId: 'r1', onStarted: () => {}, onClose: () => {} }), [], {
      [rollbackEndpoint('r1')]: data,
    })
    const [dialog] = findAll(tree, (e) => e.type === ConfirmActionDialog)
    return dialog
  }

  it('shows the preview and needs the production label', () => {
    const dialog = dialogFor(preview())
    expect(dialog.props.requiredLabel).toBe('Prod')
    expect(dialog.props.confirmDisabled).toBe(false)
    const html = renderToStaticMarkup(dialog.props.children as ReactElement)
    expect(html).toContain('9 records will be deleted')
    expect(html).toContain('keep their migrated values')
  })

  it('needs no label for a non-production target and cannot confirm with nothing to delete', () => {
    const sandbox = dialogFor(preview({ requiresTypedLabel: false, targetLabel: 'QA' }))
    expect(sandbox.props.requiredLabel).toBeNull()
    const empty = dialogFor(preview({ requiresTypedLabel: false, objects: [], insertedTotal: 0, updatedTotal: 0 }))
    expect(empty.props.confirmDisabled).toBe(true)
    const unlabeled = dialogFor(preview({ targetLabel: null }))
    expect(unlabeled.props.confirmDisabled).toBe(true)
  })
})

/* ------------------------------------------------------- copy missing */

describe('CopyMissingDialog (R16.1, R13.2)', () => {
  const props = (over: Partial<Parameters<typeof CopyMissingDialog>[0]> = {}): Parameters<typeof CopyMissingDialog>[0] => ({
    open: true,
    onOpenChange: () => {},
    comparisonId: 'c1',
    count: 3,
    sourceLabel: 'Production',
    targetLabel: 'Prod',
    requiresTypedLabel: true,
    onStarted: () => {},
    ...over,
  })

  const typeLabel = (value: string) => (tree: ReactNode) => {
    const [input] = findAll(tree, (e) => e.type === TypedLabelInput)
    ;(input.props.onChange as (value: string) => void)(value)
  }

  it('states what will be copied and keeps Copy disabled until the exact label is typed', () => {
    const trees = renders(() => CopyMissingDialog(props()), [typeLabel('prod'), typeLabel('Prod')])
    expect(textOf(trees[0])).toContain('3 records found only in Production will be created in Prod.')
    expect(submitButton(trees[0]).props.disabled).toBe(true)
    expect(submitButton(trees[1]).props.disabled).toBe(true)
    expect(submitButton(trees[2]).props.disabled).toBe(false)
  })

  it('does not send a mismatched label, and posts the exact one', async () => {
    const started = run({ id: 'copy-1' })
    const fetchMock = stubFetch(201, started)
    const onStarted = vi.fn()
    const onOpenChange = vi.fn()
    const trees = renders(() => CopyMissingDialog(props({ onStarted, onOpenChange })), [
      (tree) => {
        submitForm(tree)
        typeLabel('Prod')(tree)
      },
      (tree) => submitForm(tree),
    ])
    expect(textOf(submitButton(last(trees)).props.children as ReactNode)).toBe('Starting…')
    expect(submitButton(last(trees)).props.disabled).toBe(true)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(comparisonCopyEndpoint('c1'))
    expect(JSON.parse(String(init?.body))).toEqual({ typedLabel: 'Prod' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onStarted).toHaveBeenCalledWith(started)
  })

  it('stays open without starting when the server refuses', async () => {
    const fetchMock = stubFetch(409, { error: 'The typed label does not match.', code: 'confirmation_mismatch' })
    const onStarted = vi.fn()
    const onOpenChange = vi.fn()
    renders(() => CopyMissingDialog(props({ onStarted, onOpenChange })), [typeLabel('Prod'), (tree) => submitForm(tree)])
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(onStarted).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('needs no label for a non-production target', async () => {
    const fetchMock = stubFetch(201, run())
    const trees = renders(() => CopyMissingDialog(props({ requiresTypedLabel: false, targetLabel: 'QA', count: 1 })), [
      (tree) => submitForm(tree),
    ])
    expect(findAll(trees[0], (e) => e.type === TypedLabelInput)).toHaveLength(0)
    expect(textOf(trees[0])).toContain('1 record found only in Production will be created in QA.')
    expect(submitButton(trees[0]).props.disabled).toBe(false)
    await flush()
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({})
  })

  it('renders the typed-label field, disabled when the target has no label', () => {
    const html = renderToStaticMarkup(createElement(TypedLabelInput, { label: 'Prod', value: '', onChange: () => {} }))
    expect(html).toContain('The target is a production org. Type <span class="font-mono">Prod</span> to confirm.')
    expect(html).toContain('including capital letters')
    expect(html).not.toContain('disabled')
    const none = renderToStaticMarkup(createElement(TypedLabelInput, { label: null, value: '', onChange: () => {} }))
    expect(none).toContain('disabled=""')
  })
})

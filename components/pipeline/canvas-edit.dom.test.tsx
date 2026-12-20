// @vitest-environment jsdom
//
// DOM tests for Pipeline_Canvas editing (project-page-ux task 5.10: R4.1,
// R4.2, R4.6 to R4.8, R4.10 to R4.12, R5.1 to R5.5, R5.7, R5.8, R6.3).
//
// `PipelineDiagram` is rendered with `editable`, as the Project_Page Pipeline
// tab does, against a stubbed `fetch` that serves a mutable pipeline. A save
// records the request body and, when accepted, replaces the served pipeline,
// so the diagram reloads and draws the new Stage_Cards.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  diagramCards,
  PipelineDiagram,
  PipelineDiagramCanvas,
  type DiagramStage,
  type PipelineDiagramResponse,
} from '@/components/pipeline-diagram'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { MIN_STAGES_REASON } from '@/lib/pipeline/canvas-edit'
import type { DiagramRunSummary } from '@/lib/pipeline/diagram-view'
import type { BoardColumn } from '@/lib/pipeline/status'
import type { Pipeline, PipelineStage } from '@/lib/pipeline/types'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/projects/p1',
  useSearchParams: () => new URLSearchParams('tab=pipeline'),
}))

/* ------------------------------------------------------------ fake server */

type Reply = { body: unknown; status?: number }
type Sent = { method: string; url: string; body: unknown }

const PROJECT = 'p1'
const PIPELINE_URL = `/api/projects/${PROJECT}/pipeline`
const BRANCHES_URL = `${PIPELINE_URL}/branches`

let fetchMock: ReturnType<typeof vi.fn>
let served: PipelineDiagramResponse
let sent: Sent[]
/** Answers to `METHOD url` writes; each is called with the JSON body. */
let writes: Map<string, (body: unknown) => Reply>

const toResponse = ({ body, status = 200 }: Reply) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

beforeEach(() => {
  sent = []
  writes = new Map()
  fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input)
    const method = (init.method ?? 'GET').toUpperCase()
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null
    sent.push({ method, url, body })
    if (method === 'GET' && url === PIPELINE_URL) return toResponse({ body: served })
    if (method === 'GET' && url === '/api/pipelines') return toResponse({ body: { pipelines: [] } })
    if (method === 'GET' && url === '/api/environments') {
      return toResponse({ body: { environments: ENVIRONMENTS, detail: { readAt: READ_AT, stale: false, refreshing: false } } })
    }
    const write = writes.get(`${method} ${url}`)
    if (write) return toResponse(write(body))
    return toResponse({ body: { error: `unexpected ${method} ${url}` }, status: 500 })
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const posts = (url: string) => sent.filter((s) => s.method === 'POST' && s.url === url).map((s) => s.body)

const tick = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)))

/** Retries `assertion` until it passes, for up to `ms` milliseconds. */
async function until(assertion: () => void, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms
  for (;;) {
    try {
      assertion()
      return
    } catch (error) {
      if (Date.now() > deadline) throw error
      await tick()
    }
  }
}

function renderScreen(ui: ReactElement) {
  return render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        dedupingInterval: 0,
        shouldRetryOnError: false,
        revalidateOnFocus: false,
        revalidateOnReconnect: false,
      }}
    >
      {ui}
    </SWRConfig>,
  )
}

/* --------------------------------------------------------------- fixtures */

const READ_AT = '2025-06-01T11:57:00.000Z'

const environment = (id: string, label: string, position: number): EnvironmentWithStatus => ({
  id,
  username: `${id}@acme.com`,
  alias: id,
  label,
  orgType: 'sandbox',
  instanceUrl: null,
  position,
  mode: 'cli',
  createdAt: '2025-01-01T00:00:00.000Z',
  removedAt: null,
  availability: { available: true },
})

const ENVIRONMENTS = [
  environment('e-dev', 'Dev', 0),
  environment('e-qa', 'QA', 1),
  environment('e-uat', 'UAT', 2),
  environment('e-prod', 'Production', 3),
]
const LABELS = new Map(ENVIRONMENTS.map((e) => [e.id, e.label]))

/** A stage row: `[stageId, environmentId, branch, stageType, destinationStageId]`. */
type Row = [string, string, string, PipelineStage['stageType'], string | null]

function pipelineOf(rows: readonly Row[]): Pipeline {
  return {
    id: 'pl-1',
    projectId: PROJECT,
    mainBranch: 'main',
    autoValidate: false,
    stages: rows.map(([id, environmentId, envBranch, stageType, destinationStageId], position) => ({
      id,
      pipelineId: 'pl-1',
      position,
      environmentId,
      envBranch,
      autoValidate: false,
      stageType,
      destinationStageId,
    })),
  }
}

const run = (sourceStageId: string, destStageId: string, status: DiagramRunSummary['status']): DiagramRunSummary => ({
  id: `R-${sourceStageId}`,
  promotionId: `P-${sourceStageId}`,
  sourceStageId,
  destStageId,
  storyIds: ['US-0001'],
  status,
  startedAt: '2025-06-01T10:00:00.000Z',
  finishedAt: null,
})

function responseOf(rows: readonly Row[], runs: readonly DiagramRunSummary[] = [], board: BoardColumn[] | null = null): PipelineDiagramResponse {
  const pipeline = pipelineOf(rows)
  const stages: DiagramStage[] = pipeline.stages.map((stage) => ({
    ...stage,
    environmentLabel: LABELS.get(stage.environmentId) ?? null,
    runnability: { runnable: true },
    availability: { available: true },
    status: 'none',
    latestRun: null,
    recentRuns: runs.filter((r) => r.destStageId === stage.id),
    counts: stage.destinationStageId === null ? null : { ahead: [], behind: [] },
  }))
  return { pipeline, stages, board, activeRun: runs.length > 0 }
}

const DEV: Row = ['s-dev', 'e-dev', 'dev', 'build', 's-qa']
const QA: Row = ['s-qa', 'e-qa', 'qa', 'test', 's-prod']
const PROD: Row = ['s-prod', 'e-prod', 'main', 'production', null]
const THREE: Row[] = [DEV, QA, PROD]

/** One story present in QA, so the remove confirmation can count it. */
function boardWithStoryIn(stageId: string): BoardColumn[] {
  return [
    {
      cards: [
        {
          story: { id: 'US-0001', title: 'Login page' },
          byStage: [{ stageId, value: 'present', display: 'present', present: true }],
        },
      ],
      missing: [],
    },
  ] as unknown as BoardColumn[]
}

/** Accepts a save: serves `rows` from now on and answers with the saved pipeline. */
function acceptSave(rows: readonly Row[], missingBranches: string[] = []) {
  writes.set(`POST ${PIPELINE_URL}`, () => {
    served = responseOf(rows)
    return { body: { pipeline: served.pipeline, missingBranches } }
  })
}

/* ------------------------------------------------------------------ helpers */

const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name })
const queryButtons = (name: RegExp) => screen.queryAllByRole('button', { name })
const dialog = () => screen.getByRole('dialog')
const announcer = () => document.querySelector('[data-slot="pipeline-edit-announcer"]')
const card = (stageId: string) => document.querySelector<HTMLElement>(`[data-slot="pipeline-diagram"] [data-stage-id="${stageId}"]`)
const reasonOf = (el: HTMLElement) => document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent

async function renderEditable(response: PipelineDiagramResponse) {
  served = response
  renderScreen(<PipelineDiagram projectId={PROJECT} editable />)
  await until(() => expect(screen.getByRole('group', { name: 'Pipeline diagram' })).toBeTruthy())
}

/** Focuses and clicks a control, as a keyboard or pointer user would, and waits for the dialog. */
async function openFrom(name: string) {
  const control = button(name)
  control.focus()
  await act(async () => fireEvent.click(control))
  await until(() => expect(dialog()).toBeTruthy())
  return control
}

/* ------------------------------------------------------------- controls */

describe('Pipeline_Canvas edit controls', () => {
  it('draws a named plus on every connector and before every first stage, and a remove on every non-production card (R4.1, R4.2, R5.1)', async () => {
    const hotfix: Row = ['s-hot', 'e-uat', 'hotfix', 'test', 's-prod']
    await renderEditable(responseOf([DEV, QA, hotfix, PROD]))

    const adds = queryButtons(/^Add a stage/).map((b) => b.getAttribute('aria-label')).sort()
    expect(adds).toEqual(
      [
        'Add a stage before Dev',
        'Add a stage before UAT',
        'Add a stage between Dev and QA',
        'Add a stage between QA and Production',
        'Add a stage between UAT and Production',
      ].sort(),
    )
    expect(queryButtons(/^Remove /).map((b) => b.getAttribute('aria-label')).sort()).toEqual(
      ['Remove Dev from the pipeline', 'Remove QA from the pipeline', 'Remove UAT from the pipeline'].sort(),
    )
    // The Production_Stage has no remove control (R5.1).
    expect(screen.queryByRole('button', { name: 'Remove Production from the pipeline' })).toBeNull()
    expect(button('Add a stage between Dev and QA').getAttribute('data-add-position')).toBe('s-dev->s-qa')
    expect(button('Add a stage before Dev').getAttribute('data-add-position')).toBe('before:s-dev')
    expect(announcer()?.getAttribute('aria-live')).toBe('polite')
  })

  it('shows no controls without a saved pipeline, only the setup link (R4.12)', async () => {
    served = { pipeline: null, stages: [], board: null, activeRun: false }
    renderScreen(<PipelineDiagram projectId={PROJECT} editable />)
    await until(() => expect(screen.getByRole('link', { name: 'Set one up' })).toBeTruthy())
    expect(queryButtons(/^Add a stage/)).toHaveLength(0)
    expect(queryButtons(/^Remove /)).toHaveLength(0)
  })

  it('shows no controls when not editable or in the setup preview canvas', async () => {
    served = responseOf(THREE)
    renderScreen(
      <>
        <PipelineDiagram projectId={PROJECT} />
        <PipelineDiagramCanvas stages={diagramCards(responseOf(THREE).stages)} />
      </>,
    )
    await until(() => expect(screen.getAllByRole('group', { name: 'Pipeline diagram' })).toHaveLength(2))
    expect(queryButtons(/^Add a stage/)).toHaveLength(0)
    expect(queryButtons(/^Remove /)).toHaveLength(0)
    expect(announcer()).toBeNull()
  })

  it('disables every remove control at the 2-stage minimum with the reason (R5.5)', async () => {
    await renderEditable(responseOf([['s-dev', 'e-dev', 'dev', 'build', 's-prod'], PROD]))
    const remove = button('Remove Dev from the pipeline')
    expect(remove.disabled).toBe(true)
    expect(remove.title).toBe(MIN_STAGES_REASON)
    expect(reasonOf(remove)).toBe(MIN_STAGES_REASON)
    // Adding is still allowed.
    expect(button('Add a stage between Dev and Production').disabled).toBe(false)
  })

  it('disables the plus out of a stage with an Active_Promotion and the removes it affects, with the reason (R4.9, R5.6)', async () => {
    await renderEditable(responseOf(THREE, [run('s-dev', 's-qa', 'running')]))
    const reason = 'A promotion from dev is running.'

    const add = button('Add a stage between Dev and QA')
    expect(add.disabled).toBe(true)
    expect(add.title).toBe(reason)
    expect(reasonOf(add)).toBe(reason)
    expect(button('Add a stage between QA and Production').disabled).toBe(false)
    expect(button('Add a stage before Dev').disabled).toBe(false)

    for (const name of ['Remove Dev from the pipeline', 'Remove QA from the pipeline']) {
      const remove = button(name)
      expect(remove.disabled).toBe(true)
      expect(reasonOf(remove)).toBe(reason)
    }
    // A disabled control does nothing.
    fireEvent.click(add)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

/* ---------------------------------------------------------------- adding */

describe('Add_Stage_Dialog', () => {
  it('adds a stage on a connector: saves the new stage between Dev and QA, focuses its card, and announces it (R4.6, R4.11, R6.3)', async () => {
    await renderEditable(responseOf(THREE))
    await openFrom('Add a stage between Dev and QA')
    expect(within(dialog()).getByText('Add a stage between Dev and QA')).toBeTruthy()

    // Only UAT is not a stage yet; its branch and the Test type are proposed (R4.4, R4.5).
    const env = within(dialog()).getByRole<HTMLSelectElement>('combobox', { name: 'Environment' })
    await until(() => expect(env.value).toBe('e-uat'))
    expect([...env.options].map((o) => o.value)).toEqual(['e-uat'])
    expect(within(dialog()).getByRole<HTMLInputElement>('textbox', { name: 'Environment branch' }).value).toBe('uat')
    expect(within(dialog()).getByRole<HTMLSelectElement>('combobox', { name: 'Stage type' }).value).toBe('test')

    acceptSave([['s-dev', 'e-dev', 'dev', 'build', 's-uat'], ['s-uat', 'e-uat', 'uat', 'test', 's-qa'], QA, PROD])
    await act(async () => fireEvent.click(within(dialog()).getByRole('button', { name: 'Add stage' })))

    expect(posts(PIPELINE_URL)).toEqual([
      {
        stages: [
          { environmentId: 'e-dev', envBranch: 'dev', autoValidate: false, stageType: 'build', destinationEnvironmentId: 'e-uat' },
          { environmentId: 'e-uat', envBranch: 'uat', autoValidate: false, stageType: 'test', destinationEnvironmentId: 'e-qa' },
          { environmentId: 'e-qa', envBranch: 'qa', autoValidate: false, stageType: 'test', destinationEnvironmentId: 'e-prod' },
          { environmentId: 'e-prod', envBranch: 'main', autoValidate: false, stageType: 'production', destinationEnvironmentId: null },
        ],
        mainBranch: 'main',
      },
    ])
    await until(() => expect(screen.queryByRole('dialog')).toBeNull())
    await until(() => expect(document.activeElement).toBe(card('s-uat')))
    expect(announcer()?.textContent).toBe('Added UAT to the pipeline.')
  })

  it('adds a stage before a first stage: the new Build stage promotes into Dev and nothing else changes (R4.7)', async () => {
    await renderEditable(responseOf(THREE))
    await openFrom('Add a stage before Dev')
    const env = within(dialog()).getByRole<HTMLSelectElement>('combobox', { name: 'Environment' })
    await until(() => expect(env.value).toBe('e-uat'))
    expect(within(dialog()).getByRole<HTMLSelectElement>('combobox', { name: 'Stage type' }).value).toBe('build')

    acceptSave([['s-uat', 'e-uat', 'uat', 'build', 's-dev'], DEV, QA, PROD])
    await act(async () => fireEvent.click(within(dialog()).getByRole('button', { name: 'Add stage' })))

    expect(posts(PIPELINE_URL)).toEqual([
      {
        stages: [
          { environmentId: 'e-uat', envBranch: 'uat', autoValidate: false, stageType: 'build', destinationEnvironmentId: 'e-dev' },
          { environmentId: 'e-dev', envBranch: 'dev', autoValidate: false, stageType: 'build', destinationEnvironmentId: 'e-qa' },
          { environmentId: 'e-qa', envBranch: 'qa', autoValidate: false, stageType: 'test', destinationEnvironmentId: 'e-prod' },
          { environmentId: 'e-prod', envBranch: 'main', autoValidate: false, stageType: 'production', destinationEnvironmentId: null },
        ],
        mainBranch: 'main',
      },
    ])
    await until(() => expect(document.activeElement).toBe(card('s-uat')))
  })

  it('keeps the dialog open with its values and shows the message when the save is refused (R4.8)', async () => {
    await renderEditable(responseOf(THREE))
    await openFrom('Add a stage between QA and Production')
    const branch = within(dialog()).getByRole<HTMLInputElement>('textbox', { name: 'Environment branch' })
    await until(() => expect(branch.value).toBe('uat'))
    fireEvent.change(branch, { target: { value: 'uat-2' } })

    writes.set(`POST ${PIPELINE_URL}`, () => ({
      body: { error: 'A promotion is running in this pipeline.', code: 'promotion_in_progress' },
      status: 409,
    }))
    await act(async () => fireEvent.click(within(dialog()).getByRole('button', { name: 'Add stage' })))

    await until(() => expect(within(dialog()).getByRole('alert').textContent).toBe('A promotion is running in this pipeline.'))
    expect(branch.value).toBe('uat-2')
    expect((posts(PIPELINE_URL)[0] as { stages: { envBranch: string }[] }).stages.map((s) => s.envBranch)).toEqual([
      'dev',
      'qa',
      'uat-2',
      'main',
    ])
    expect(within(dialog()).getByRole<HTMLButtonElement>('button', { name: 'Add stage' }).disabled).toBe(false)
    expect(announcer()?.textContent).toBe('')
  })

  it('offers to create missing branches from the Main_Branch after the save, then focuses the new card (R4.10, R4.11)', async () => {
    await renderEditable(responseOf(THREE))
    await openFrom('Add a stage between Dev and QA')
    await until(() => expect(within(dialog()).getByRole<HTMLSelectElement>('combobox', { name: 'Environment' }).value).toBe('e-uat'))

    acceptSave([['s-dev', 'e-dev', 'dev', 'build', 's-uat'], ['s-uat', 'e-uat', 'uat', 'test', 's-qa'], QA, PROD], ['uat'])
    writes.set(`POST ${BRANCHES_URL}`, () => ({ body: { created: ['uat'], errors: [] } }))
    await act(async () => fireEvent.click(within(dialog()).getByRole('button', { name: 'Add stage' })))

    await until(() => expect(within(dialog()).getByText('The branch uat does not exist. Create it from main?')).toBeTruthy())
    await act(async () => fireEvent.click(within(dialog()).getByRole('button', { name: 'Create branch' })))

    expect(posts(BRANCHES_URL)).toEqual([{ branches: ['uat'] }])
    await until(() => expect(screen.queryByRole('dialog')).toBeNull())
    await until(() => expect(document.activeElement).toBe(card('s-uat')))
    expect(announcer()?.textContent).toBe('Added UAT to the pipeline.')
  })

  it('returns focus to the plus that opened it on Cancel, without saving', async () => {
    await renderEditable(responseOf(THREE))
    const opener = await openFrom('Add a stage between Dev and QA')
    await act(async () => fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' })))
    await until(() => expect(screen.queryByRole('dialog')).toBeNull())
    await until(() => expect(document.activeElement).toBe(button('Add a stage between Dev and QA')))
    expect(opener.getAttribute('data-add-position')).toBe('s-dev->s-qa')
    expect(posts(PIPELINE_URL)).toEqual([])
  })
})

/* -------------------------------------------------------------- removing */

describe('RemoveStageDialog', () => {
  it('names the stage, the rerouted stages, and its stories, then saves without it and focuses the destination (R5.2 to R5.4, R5.8)', async () => {
    await renderEditable(responseOf(THREE, [], boardWithStoryIn('s-qa')))
    await openFrom('Remove QA from the pipeline')

    expect(within(dialog()).getByText('Remove QA from the pipeline?')).toBeTruthy()
    expect(within(dialog()).getByText('Dev will promote into Production instead.')).toBeTruthy()
    expect(within(dialog()).getByText('QA has 1 user story.')).toBeTruthy()
    expect(within(dialog()).getByText('The QA environment, the branch qa, and its commits are kept.')).toBeTruthy()

    acceptSave([['s-dev', 'e-dev', 'dev', 'build', 's-prod'], PROD])
    await act(async () => fireEvent.click(within(dialog()).getByRole('button', { name: 'Remove stage' })))

    expect(posts(PIPELINE_URL)).toEqual([
      {
        stages: [
          { environmentId: 'e-dev', envBranch: 'dev', autoValidate: false, stageType: 'build', destinationEnvironmentId: 'e-prod' },
          { environmentId: 'e-prod', envBranch: 'main', autoValidate: false, stageType: 'production', destinationEnvironmentId: null },
        ],
        mainBranch: 'main',
      },
    ])
    // Removing never touches branches (R5.4).
    expect(posts(BRANCHES_URL)).toEqual([])
    await until(() => expect(screen.queryByRole('dialog')).toBeNull())
    await until(() => expect(card('s-qa')).toBeNull())
    await until(() => expect(document.activeElement).toBe(card('s-prod')))
    expect(announcer()?.textContent).toBe('Removed QA from the pipeline.')
  })

  it('keeps the stage and shows the message when the save is refused (R5.7)', async () => {
    await renderEditable(responseOf(THREE))
    await openFrom('Remove QA from the pipeline')
    writes.set(`POST ${PIPELINE_URL}`, () => ({
      body: { error: 'A promotion is running in this pipeline.', code: 'promotion_in_progress' },
      status: 409,
    }))
    await act(async () => fireEvent.click(within(dialog()).getByRole('button', { name: 'Remove stage' })))

    await until(() => expect(within(dialog()).getByRole('alert').textContent).toBe('A promotion is running in this pipeline.'))
    expect(card('s-qa')).not.toBeNull()
    expect(announcer()?.textContent).toBe('')
  })

  it('returns focus to the remove control on Cancel', async () => {
    await renderEditable(responseOf(THREE))
    await openFrom('Remove QA from the pipeline')
    expect(within(dialog()).getByText('QA has no user stories.')).toBeTruthy()
    await act(async () => fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' })))
    await until(() => expect(screen.queryByRole('dialog')).toBeNull())
    await until(() => expect(document.activeElement).toBe(button('Remove QA from the pipeline')))
    expect(posts(PIPELINE_URL)).toEqual([])
  })
})

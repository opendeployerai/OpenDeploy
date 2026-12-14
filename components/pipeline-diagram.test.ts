import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SWRConfig } from 'swr'
import { describe, expect, it, vi } from 'vitest'
import type { StageAvailability } from '@/lib/pipeline/diagram-view'
import type { StageStatus } from '@/lib/pipeline/diagram'
import type { StageType } from '@/lib/pipeline/graph'
import type { BoardColumn, StageCell, StageDisplayValue } from '@/lib/pipeline/status'
import type { Pipeline, UserStory } from '@/lib/pipeline/types'
import {
  diagramCards,
  DiagramBackPromoteDialog,
  diagramLayout,
  DiagramPromoteDialog,
  PipelineDiagram,
  PipelineDiagramCanvas,
  PipelineDiagramView,
  StageSheetBody,
  stageStories,
  type DiagramStage,
  type PipelineDiagramResponse,
  type PipelineListEntry,
} from './pipeline-diagram'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }))

/* -------------------------------------------------------------- fixtures */

// The reference shape: DEV → INT → TESTING → PROD, and HOTFIX → PROD.
type StageSpec = {
  id: string
  label: string
  branch: string
  dest: string | null
  type: StageType
  status: StageStatus
  counts: { ahead: string[]; behind: string[] } | null
  availability?: StageAvailability
}

const SPECS: StageSpec[] = [
  { id: 'dev', label: 'Dev', branch: 'dev', dest: 'int', type: 'build', status: 'none', counts: { ahead: ['US-0001'], behind: [] } },
  { id: 'int', label: 'Int', branch: 'int', dest: 'testing', type: 'test', status: 'succeeded', counts: { ahead: [], behind: ['US-0002'] } },
  { id: 'testing', label: 'Testing', branch: 'testing', dest: 'prod', type: 'test', status: 'running', counts: { ahead: ['US-0003'], behind: [] } },
  {
    id: 'hotfix',
    label: 'Hotfix',
    branch: 'hotfix',
    dest: 'prod',
    type: 'test',
    status: 'failed',
    counts: { ahead: ['US-0004'], behind: [] },
    availability: {
      available: false,
      reason: 'disconnected',
      message: 'The org of Hotfix is disconnected.',
      loginCommand: 'sf org login web',
    },
  },
  { id: 'prod', label: 'Prod', branch: 'main', dest: null, type: 'production', status: 'succeeded', counts: null },
]

function stage(spec: StageSpec, position: number): DiagramStage {
  return {
    id: spec.id,
    pipelineId: 'pl',
    position,
    environmentId: `env-${spec.id}`,
    envBranch: spec.branch,
    autoValidate: false,
    stageType: spec.type,
    destinationStageId: spec.dest,
    environmentLabel: spec.label,
    runnability: { runnable: true },
    availability: spec.availability ?? { available: true },
    status: spec.status,
    latestRun: null,
    recentRuns: [],
    counts: spec.counts,
  }
}

const STAGES: DiagramStage[] = SPECS.map(stage)
const byId = (id: string) => STAGES.find((s) => s.id === id)!

const story = (id: string, title: string): UserStory => ({
  id,
  projectId: 'p1',
  title,
  startStageId: 'dev',
  changeList: [],
  createdAt: '2026-12-01T10:00:00.000Z',
})

const cell = (stageId: string, value: StageCell['value'], display: StageDisplayValue = value): StageCell => ({
  stageId,
  value,
  display,
  present: value === 'deployed',
})

/** Every stage gets a cell; the given ones override `not_present`. */
const cells = (over: Record<string, [StageCell['value'], StageDisplayValue?]>) =>
  STAGES.map((s) => (over[s.id] ? cell(s.id, over[s.id][0], over[s.id][1]) : cell(s.id, 'not_present')))

const pipelineStage = (s: DiagramStage) => ({
  id: s.id,
  pipelineId: s.pipelineId,
  position: s.position,
  environmentId: s.environmentId,
  envBranch: s.envBranch,
  autoValidate: s.autoValidate,
  stageType: s.stageType,
  destinationStageId: s.destinationStageId,
})

const BOARD: BoardColumn[] = STAGES.map((s) => ({ stage: pipelineStage(s), cards: [], missing: [] }))
BOARD[0].cards.push({
  story: story('US-0001', 'Add login'),
  statusHere: 'deployed',
  displayHere: 'deployed',
  byStage: cells({ dev: ['deployed'] }),
})
BOARD[2].cards.push({
  story: story('US-0003', 'Tax rules'),
  statusHere: 'in_promotion',
  displayHere: 'awaiting_approval',
  byStage: cells({ dev: ['deployed'], int: ['deployed'], testing: ['in_promotion', 'awaiting_approval'] }),
})
BOARD[3].cards.push({
  story: story('US-0004', 'Fix checkout'),
  statusHere: 'deployed',
  displayHere: 'deployed',
  byStage: cells({ hotfix: ['deployed'] }),
})
BOARD[1].missing.push(story('US-0002', 'Rename field'))

const PIPELINE: Pipeline = { id: 'pl', projectId: 'p1', mainBranch: 'main', autoValidate: false, stages: STAGES.map(pipelineStage) }

const RESPONSE: PipelineDiagramResponse = { pipeline: PIPELINE, stages: STAGES, board: BOARD, activeRun: true }

const PIPELINES: PipelineListEntry[] = [
  { projectId: 'p1', label: 'Alpha', pipelineId: 'pl', mainBranch: 'main', stageCount: 5 },
  { projectId: 'p2', label: 'Beta', pipelineId: 'pl2', mainBranch: 'main', stageCount: 2 },
]

/* --------------------------------------------------------------- helpers */

type AnyElement = ReactElement<Record<string, unknown>>

/** Local components without context needs, expanded into their elements so their handlers are reachable. */
const EXPAND = new Set(['StageCard', 'CountPill', 'StatusIcon', 'PipelineDiagramHeader', 'StoryChecklist', 'DialogActions'])

function expand(node: ReactNode): ReactNode {
  if (Array.isArray(node)) return node.map(expand)
  if (!isValidElement<Record<string, unknown>>(node)) return node
  const type = node.type as { name?: string } | string
  if (typeof type === 'function' && EXPAND.has((type as { name: string }).name)) {
    return expand((type as unknown as (props: unknown) => ReactNode)(node.props))
  }
  const children = node.props.children as ReactNode
  if (children === undefined) return node
  return { ...node, props: { ...node.props, children: expand(children) } } as ReactNode
}

function findAll(node: ReactNode, match: (element: AnyElement) => boolean): AnyElement[] {
  const found: AnyElement[] = []
  const visit = (current: ReactNode) => {
    if (Array.isArray(current)) return current.forEach(visit)
    if (!isValidElement<Record<string, unknown>>(current)) return
    if (match(current)) found.push(current)
    visit(current.props.children as ReactNode)
  }
  visit(node)
  return found
}

/** All text in an element tree, in order. */
function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement<Record<string, unknown>>(node)) return textOf(node.props.children as ReactNode)
  return ''
}

const swrValue = (fallback: Record<string, unknown>) => ({ provider: () => new Map(), fallback })

/**
 * Builds a component's element tree inside a render, so its hooks run, and
 * expands the local components. `act` runs during the first render and may
 * call the tree's handlers; a state change it causes re-runs the render, and
 * the returned tree is the last one.
 */
function tree(build: () => ReactNode, { fallback = {}, act }: { fallback?: Record<string, unknown>; act?: (tree: ReactNode) => void } = {}) {
  let result: ReactNode = null
  let acted = false
  function Probe() {
    result = expand(build())
    if (act && !acted) {
      acted = true
      act(result)
    }
    return null
  }
  renderToStaticMarkup(createElement(SWRConfig, { value: swrValue(fallback) }, createElement(Probe)))
  return result
}

const html = (element: ReactElement, fallback: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(SWRConfig, { value: swrValue(fallback) }, element))

function renderCanvas(over: Partial<Parameters<typeof PipelineDiagramCanvas>[0]> = {}) {
  return html(createElement(PipelineDiagramCanvas, { stages: diagramCards(STAGES), onOpenStage: () => {}, ...over }))
}

/** The inner markup of one Stage_Card button. */
function card(markup: string, stageId: string): string {
  const match = new RegExp(`<button[^>]*data-stage-id="${stageId}"[^>]*>([\\s\\S]*?)</button>`).exec(markup)
  if (!match) throw new Error(`no card for ${stageId}`)
  return match[0]
}

/** The markup of one count pill. */
function pill(markup: string, from: string, to: string): string {
  const match = new RegExp(`<span[^>]*data-connector="${from}-&gt;${to}"[^>]*>([\\s\\S]*?)</span>`).exec(markup)
  if (!match) throw new Error(`no pill for ${from}->${to}`)
  return match[0]
}

/* ------------------------------------------------------------------ tests */

describe('PipelineDiagramCanvas, reference shape', () => {
  it('draws one Stage_Card per stage and one Stage_Connector per destination link (R1.1)', () => {
    const markup = renderCanvas()
    expect(markup.match(/<button[^>]*data-stage-id=/g)).toHaveLength(5)
    for (const link of ['dev->int', 'int->testing', 'testing->prod', 'hotfix->prod']) {
      expect(markup).toMatch(new RegExp(`<path[^>]*data-connector="${link.replace('>', '&gt;')}"`))
    }
    expect(markup.match(/<path[^>]*data-connector=/g)).toHaveLength(4)
  })

  it('shows the label in capitals, the branch, and the stage type on each card (R1.2)', () => {
    const markup = renderCanvas()
    const hotfix = card(markup, 'hotfix')
    expect(hotfix).toContain('HOTFIX')
    expect(hotfix).toMatch(/Branch<\/span> hotfix/)
    expect(hotfix).toContain('Test Stage')
    const prod = card(markup, 'prod')
    expect(prod).toContain('PROD')
    expect(prod).toMatch(/Branch<\/span> main/)
    expect(prod).toContain('Production Stage')
    expect(card(markup, 'dev')).toContain('Build Stage')
  })

  it('places TESTING and HOTFIX in one column before PROD (R1.3, R1.4)', () => {
    const layout = diagramLayout(STAGES)!
    const column = Object.fromEntries(layout.cards.map((c) => [c.stageId, c.column]))
    expect(column).toEqual({ dev: 0, int: 1, testing: 2, hotfix: 2, prod: 3 })
    const testing = layout.cards.find((c) => c.stageId === 'testing')!
    const hotfix = layout.cards.find((c) => c.stageId === 'hotfix')!
    expect(testing.row).not.toBe(hotfix.row)
  })

  it('shows the status icon of the latest run, and none when no run targeted the stage (R1.9)', () => {
    const markup = renderCanvas()
    expect(card(markup, 'dev')).not.toContain('role="img"')
    expect(card(markup, 'dev')).toContain('data-stage-status="none"')
    expect(card(markup, 'int')).toContain('aria-label="Succeeded"')
    expect(card(markup, 'testing')).toContain('aria-label="Running"')
    expect(card(markup, 'testing')).toContain('animate-spin')
    expect(card(markup, 'hotfix')).toContain('aria-label="Failed"')
    expect(card(markup, 'prod')).toContain('aria-label="Succeeded"')
  })

  it('shows ahead and behind count pills on each connector, none out of PROD (R1.5)', () => {
    const markup = renderCanvas({ onAhead: () => {}, onBehind: () => {} })
    const devInt = pill(markup, 'dev', 'int')
    expect(devInt).toMatch(/data-count="ahead"[^>]*>1 →</)
    expect(devInt).toMatch(/disabled=""[^>]*data-count="behind"[^>]*>0 ←</)
    expect(devInt).toContain('aria-label="Promote 1 story from DEV to INT"')
    const intTesting = pill(markup, 'int', 'testing')
    expect(intTesting).toMatch(/disabled=""[^>]*data-count="ahead"[^>]*>0 →</)
    expect(intTesting).toContain('aria-label="Back-promote 1 story into INT"')
    expect(pill(markup, 'hotfix', 'prod')).toMatch(/data-count="ahead"[^>]*>1 →</)
    expect(markup).not.toMatch(/<span[^>]*data-connector="prod-&gt;/)
  })

  it('reports the source stage when a count or a card is clicked (R1.6, R1.7, R1.8)', () => {
    const onAhead = vi.fn()
    const onBehind = vi.fn()
    const onOpenStage = vi.fn()
    const t = tree(() => PipelineDiagramCanvas({ stages: diagramCards(STAGES), onAhead, onBehind, onOpenStage }))
    const button = (match: (e: AnyElement) => boolean) => {
      const [found] = findAll(t, (e) => e.type === 'button' && match(e))
      return found.props.onClick as () => void
    }
    button((e) => e.props['data-count'] === 'ahead' && String(e.props['aria-label']).includes('to PROD') && String(e.props['aria-label']).includes('HOTFIX'))()
    expect(onAhead).toHaveBeenCalledWith('hotfix')
    button((e) => e.props['data-count'] === 'behind' && e.props['aria-label'] === 'Back-promote 1 story into INT')()
    expect(onBehind).toHaveBeenCalledWith('int')
    button((e) => e.props['data-stage-id'] === 'testing')()
    expect(onOpenStage).toHaveBeenCalledWith('testing')
  })

  it('marks an unavailable stage and shows the reason (R1.10)', () => {
    const markup = renderCanvas()
    const hotfix = card(markup, 'hotfix')
    expect(hotfix).toContain('data-available="false"')
    expect(hotfix).toContain('border-dashed')
    expect(hotfix).toContain('title="The org of Hotfix is disconnected."')
    expect(hotfix).toContain('Unavailable: org disconnected')
    expect(card(markup, 'int')).toContain('data-available="true"')
    expect(card(markup, 'int')).not.toContain('Unavailable')
  })

  it('scrolls horizontally at the layout width instead of shrinking cards (R1.12)', () => {
    const markup = renderCanvas()
    const layout = diagramLayout(STAGES)!
    expect(markup).toContain('data-slot="pipeline-diagram-scroll"')
    expect(markup).toMatch(/class="overflow-x-auto[^"]*"[^>]*data-slot="pipeline-diagram-scroll"/)
    expect(markup).toContain(`min-width:${layout.width + 32}px`)
    expect(markup).toContain('width:200px')
  })

  it('shows a message instead of a diagram for an invalid tree', () => {
    const loop = diagramCards(STAGES).map((s) => (s.id === 'prod' ? { ...s, destinationStageId: 'dev' } : s))
    expect(diagramLayout(loop)).toBeNull()
    expect(renderCanvas({ stages: loop, invalidMessage: 'Not a tree.' })).toBe('<p class="text-sm text-muted-foreground">Not a tree.</p>')
    expect(renderCanvas({ stages: [] })).toContain('No stages yet.')
  })
})

describe('PipelineDiagramView', () => {
  const view = (over: Partial<Parameters<typeof PipelineDiagramView>[0]> = {}) =>
    html(createElement(PipelineDiagramView, { projectId: 'p1', data: RESPONSE, pipelines: PIPELINES, onSelectProject: () => {}, ...over }))

  it('lists the projects with a pipeline in the selector, current one selected (R1.11)', () => {
    const markup = view()
    expect(markup).toMatch(/<option value="p1" selected="">Alpha<\/option>/)
    expect(markup).toContain('<option value="p2">Beta</option>')
    expect(markup).toContain('data-slot="pipeline-diagram"')
  })

  it('switches the diagram when another pipeline is selected (R1.11)', () => {
    const onSelectProject = vi.fn()
    const t = tree(() => PipelineDiagramView({ projectId: 'p1', data: RESPONSE, pipelines: PIPELINES, onSelectProject }))
    const [select] = findAll(t, (e) => e.type === 'select')
    ;(select.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'p2' } })
    expect(onSelectProject).toHaveBeenCalledWith('p2')
  })

  it('shows loading, error, and no-pipeline states', () => {
    expect(view({ data: undefined, loading: true, pipelines: null })).toContain('Loading pipeline…')
    expect(view({ data: undefined, error: new Error('Boom.') })).toContain('Boom.')
    const none = view({ data: { pipeline: null, stages: [], board: null, activeRun: false }, setupHref: '/pipeline/p1/setup' })
    expect(none).toContain('This project has no pipeline yet.')
    expect(none).toContain('href="/pipeline/p1/setup"')
  })
})

describe('PipelineDiagram dialogs and side sheet', () => {
  const fallback = { '/api/projects/p1/pipeline': RESPONSE, '/api/pipelines': { pipelines: PIPELINES } }

  function afterClick(click: (view: AnyElement) => void) {
    return tree(() => PipelineDiagram({ projectId: 'p1' }), {
      fallback,
      act: (t) => click(findAll(t, (e) => e.type === PipelineDiagramView)[0]),
    })
  }

  it('opens the promote dialog for the connector with its ahead stories (R1.6)', () => {
    const t = afterClick((v) => (v.props.onAhead as (id: string) => void)('hotfix'))
    const [dialog] = findAll(t, (e) => e.type === DiagramPromoteDialog)
    expect((dialog.props.source as DiagramStage).id).toBe('hotfix')
    expect((dialog.props.dest as DiagramStage).id).toBe('prod')
    expect(dialog.props.stories).toEqual([{ ...story('US-0004', 'Fix checkout') }])
  })

  it('opens the back-promote dialog for the source stage with its behind stories (R1.7)', () => {
    const t = afterClick((v) => (v.props.onBehind as (id: string) => void)('int'))
    const [dialog] = findAll(t, (e) => e.type === DiagramBackPromoteDialog)
    expect((dialog.props.stage as DiagramStage).id).toBe('int')
    expect(dialog.props.stories).toEqual([story('US-0002', 'Rename field')])
    expect(findAll(t, (e) => e.type === DiagramPromoteDialog)).toHaveLength(0)
  })

  it('opens the side sheet of a clicked stage (R1.8)', () => {
    const t = afterClick((v) => (v.props.onOpenStage as (id: string) => void)('testing'))
    const [sheet] = findAll(t, (e) => (e.type as { name?: string }).name === 'StageSheet')
    expect((sheet.props.stage as DiagramStage).id).toBe('testing')
  })

  it('lists the ahead stories in the promote dialog, all selected (R1.6)', () => {
    const t = tree(() =>
      DiagramPromoteDialog({
        projectId: 'p1',
        source: byId('dev'),
        dest: byId('int'),
        stories: [{ id: 'US-0001', title: 'Add login' }],
        onClose: () => {},
        onStarted: () => {},
      }),
    )
    const text = textOf(t)
    expect(text).toContain('Promote DEV to INT')
    expect(text).toContain('US-0001 Add login')
    expect(text).not.toContain('production stage')
    const [box] = findAll(t, (e) => e.type === 'input')
    expect(box.props.checked).toBe(true)
    const [start] = findAll(t, (e) => textOf(e.props.children as ReactNode) === 'Start promotion' && e.props.onClick !== undefined)
    expect(start.props.disabled).toBe(false)
  })

  it('warns when the promote destination is the production stage, and blocks an unrunnable destination', () => {
    const dest: DiagramStage = { ...byId('prod'), runnability: { runnable: false, reason: 'branch_missing', message: 'The branch main does not exist.' } }
    const t = tree(() =>
      DiagramPromoteDialog({
        projectId: 'p1',
        source: byId('testing'),
        dest,
        stories: [{ id: 'US-0003', title: 'Tax rules' }],
        onClose: () => {},
        onStarted: () => {},
      }),
    )
    const text = textOf(t)
    expect(text).toContain('Promote TESTING to PROD')
    expect(text).toContain('The destination is the production stage. You will type its label to confirm before it deploys.')
    expect(text).toContain('The branch main does not exist.')
    const [start] = findAll(t, (e) => textOf(e.props.children as ReactNode) === 'Start promotion' && e.props.onClick !== undefined)
    expect(start.props.disabled).toBe(true)
  })

  it('lists behind stories in the back-promote dialog and disables those Git does not confirm (R1.7)', () => {
    const t = tree(
      () =>
        DiagramBackPromoteDialog({
          projectId: 'p1',
          stage: byId('int'),
          stories: [
            { id: 'US-0002', title: 'Rename field' },
            { id: 'US-0009', title: 'Old story' },
          ],
          onClose: () => {},
          onStarted: () => {},
        }),
      { fallback: { '/api/projects/p1/back-promotions?destStageId=int': { stories: [story('US-0002', 'Rename field')] } } },
    )
    expect(textOf(t)).toContain('Back-promote into INT')
    const boxes = findAll(t, (e) => e.type === 'input')
    expect(boxes.map((b) => [b.props.checked, b.props.disabled])).toEqual([
      [true, false],
      [false, true],
    ])
    expect(textOf(t)).toContain('(not confirmed by Git)')
  })
})

describe('StageSheetBody', () => {
  it('lists the stage stories with their Story_Stage_Status and the latest runs (R1.8)', () => {
    const testing: DiagramStage = {
      ...byId('testing'),
      recentRuns: [
        {
          id: 'RUN-2',
          promotionId: 'PR-2',
          sourceStageId: 'int',
          destStageId: 'testing',
          storyIds: ['US-0003'],
          status: 'running',
          startedAt: '2026-12-02T10:00:00.000Z',
          finishedAt: null,
        },
      ],
    }
    const markup = html(createElement(StageSheetBody, { stage: testing, stages: STAGES, board: BOARD }))
    expect(markup).toContain('US-0003')
    expect(markup).toContain('Tax rules')
    expect(markup).toContain('data-stage-status="awaiting_approval"')
    expect(markup).toContain('Awaiting approval')
    expect(markup).not.toContain('US-0004')
    expect(markup).toContain('RUN-2')
    expect(markup).toContain('From INT · US-0003')
    expect(markup).toContain('data-run-status="running"')
  })

  it('shows the unavailable reason and empty states (R1.10)', () => {
    const markup = html(createElement(StageSheetBody, { stage: byId('hotfix'), stages: STAGES, board: null }))
    expect(markup).toContain('Unavailable: The org of Hotfix is disconnected.')
    expect(markup).toContain('No user stories in this stage.')
    expect(markup).toContain('No pipeline runs into this stage yet.')
  })

  it('stageStories skips not-present stories and sorts by id', () => {
    expect(stageStories(BOARD, 'dev')).toEqual([
      { id: 'US-0001', title: 'Add login', display: 'deployed' },
      { id: 'US-0003', title: 'Tax rules', display: 'deployed' },
    ])
    expect(stageStories(BOARD, 'prod')).toEqual([])
  })
})

import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SWRConfig } from 'swr'
import { describe, expect, it, vi } from 'vitest'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import { checkDrafts, type StageDraft } from '@/lib/pipeline/pipeline-setup-view'
import type { StageView } from '@/lib/pipeline/pipelines'
import type { Pipeline, PipelineStage } from '@/lib/pipeline/types'
import { PipelinePreview, PipelineSetupScreen, previewStages, StageEditor } from './pipeline-setup-screen'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }))

const env = (id: string, label: string): EnvironmentWithStatus =>
  ({ id, label, availability: { available: true } }) as unknown as EnvironmentWithStatus

const ENVS = [env('e-dev', 'Dev'), env('e-int', 'Int'), env('e-testing', 'Testing'), env('e-hotfix', 'Hotfix'), env('e-prod', 'Prod')]

const row = (key: string, envId: string, branch: string, dest: string | null, type: StageDraft['stageType']): StageDraft => ({
  key,
  stageId: null,
  environmentId: envId,
  envBranch: branch,
  autoValidate: false,
  destinationKey: dest,
  stageType: type,
})

// The reference shape: DEV → INT → TESTING → PROD, and HOTFIX → PROD.
const REFERENCE: StageDraft[] = [
  row('dev', 'e-dev', 'dev', 'int', 'build'),
  row('int', 'e-int', 'int', 'testing', 'test'),
  row('testing', 'e-testing', 'testing', 'prod', 'test'),
  row('hotfix', 'e-hotfix', 'hotfix', 'prod', 'test'),
  row('prod', 'e-prod', 'main', null, 'production'),
]

/** PROD promotes into DEV, so no stage is production and DEV → … → PROD → DEV loops. */
const LOOP: StageDraft[] = REFERENCE.map((d) => (d.key === 'prod' ? { ...d, destinationKey: 'dev', stageType: 'test' } : d))

const noop = () => {}

function editorProps(over: Partial<Parameters<typeof StageEditor>[0]> = {}): Parameters<typeof StageEditor>[0] {
  return {
    drafts: REFERENCE,
    environments: ENVS,
    views: new Map<string, StageView>(),
    check: checkDrafts(REFERENCE),
    disabled: false,
    onUpdate: noop,
    onMove: noop,
    onRemove: noop,
    onAdd: noop,
    onStageAutoValidate: noop,
    ...over,
  }
}

const renderEditor = (over: Partial<Parameters<typeof StageEditor>[0]> = {}) =>
  renderToStaticMarkup(createElement(StageEditor, editorProps(over)))

/** The markup of the select labelled `label` in the row at `index`. */
function rowSelect(markup: string, index: number, label: string): string {
  const rows = markup.split('<li ').slice(1)
  const rowMarkup = rows[index]
  const start = rowMarkup.indexOf(`>${label}</label>`)
  if (start < 0) throw new Error(`no ${label} select in row ${index}`)
  return rowMarkup.slice(start, rowMarkup.indexOf('</select>', start))
}

function findAll(node: ReactNode, match: (element: ReactElement<Record<string, unknown>>) => boolean) {
  const found: ReactElement<Record<string, unknown>>[] = []
  const visit = (current: ReactNode) => {
    if (Array.isArray(current)) return current.forEach(visit)
    if (!isValidElement<Record<string, unknown>>(current)) return
    if (match(current)) found.push(current)
    visit(current.props.children as ReactNode)
  }
  visit(node)
  return found
}

describe('previewStages', () => {
  it('turns the rows into diagram cards keyed by row, labelled by Environment (R2.2)', () => {
    const cards = previewStages(REFERENCE, ENVS)
    expect(cards.map((c) => [c.id, c.destinationStageId, c.stageType, c.label, c.envBranch])).toEqual([
      ['dev', 'int', 'build', 'Dev', 'dev'],
      ['int', 'testing', 'test', 'Int', 'int'],
      ['testing', 'prod', 'test', 'Testing', 'testing'],
      ['hotfix', 'prod', 'test', 'Hotfix', 'hotfix'],
      ['prod', null, 'production', 'Prod', 'main'],
    ])
  })

  it('names a row with neither an Environment nor a branch "Stage N", and one with only a branch by the branch', () => {
    const drafts = [row('a', '', '  ', 'b', 'build'), row('b', '', 'main', null, 'production')]
    const cards = previewStages(drafts, ENVS)
    expect(cards.map((c) => [c.label, c.envBranch])).toEqual([
      ['Stage 1', ''],
      [null, 'main'],
    ])
  })
})

describe('PipelinePreview', () => {
  it('draws the reference shape live from the unsaved rows (R2.2, R1.1)', () => {
    const markup = renderToStaticMarkup(createElement(PipelinePreview, { stages: previewStages(REFERENCE, ENVS) }))
    expect(markup).toContain('aria-label="Pipeline preview"')
    expect(markup.match(/data-stage-id=/g)).toHaveLength(5)
    for (const link of ['dev->int', 'int->testing', 'testing->prod', 'hotfix->prod']) {
      expect(markup).toMatch(new RegExp(`<path[^>]*data-connector="${link.replace('>', '&gt;')}"`))
    }
    expect(markup).toContain('HOTFIX')
    // Unsaved stages have no counts, so no pills.
    expect(markup).not.toContain('data-count=')
  })

  it('replaces the diagram with a message while the graph is invalid (R2.3, R2.4)', () => {
    const markup = renderToStaticMarkup(createElement(PipelinePreview, { stages: previewStages(LOOP, ENVS) }))
    expect(markup).toContain('The preview appears once the stages form a valid pipeline. Fix the issues above.')
    expect(markup).not.toContain('data-stage-id=')
  })
})

describe('StageEditor destination and type selects (R2.2)', () => {
  it('shows each row\'s destination, with every other row and "Production (end)" as options', () => {
    const markup = renderEditor()
    const hotfix = rowSelect(markup, 3, 'Promotes into')
    expect(hotfix).toMatch(/<option value="prod" selected="">Prod \(main\)<\/option>/)
    expect(hotfix).toContain('<option value="">Production (end)</option>')
    expect(hotfix).toContain('<option value="testing">Testing (testing)</option>')
    expect(hotfix).not.toContain('value="hotfix"')
    expect(rowSelect(markup, 4, 'Promotes into')).toMatch(/<option value="" selected="">Production \(end\)<\/option>/)
  })

  it('fixes the production stage\'s type to Production and keeps Production out of other rows', () => {
    const markup = renderEditor()
    const prodType = rowSelect(markup, 4, 'Stage type')
    expect(prodType).toMatch(/<select[^>]*disabled=""/)
    expect(prodType.match(/<option /g)).toHaveLength(1)
    expect(prodType).toContain('>Production</option>')
    const hotfixType = rowSelect(markup, 3, 'Stage type')
    expect(hotfixType).not.toMatch(/<select[^>]*disabled=""/)
    expect(hotfixType).toMatch(/<option value="test" selected="">Test<\/option>/)
    expect(hotfixType).toContain('<option value="build">Build</option>')
    expect(hotfixType).not.toContain('Production')
  })

  it('reports a destination or type change for the row', () => {
    const onUpdate = vi.fn()
    let element: ReactNode = null
    function Probe() {
      element = StageEditor(editorProps({ onUpdate }))
      return null
    }
    renderToStaticMarkup(createElement(Probe))
    const selects = findAll(element, (e) => e.type === 'select')
    const destination = selects.filter((s) => String(s.props.id).includes('-destination-'))
    const type = selects.filter((s) => String(s.props.id).includes('-type-'))
    expect(destination).toHaveLength(5)
    ;(destination[3].props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '' } })
    expect(onUpdate).toHaveBeenLastCalledWith(3, { destinationKey: null })
    ;(destination[3].props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'int' } })
    expect(onUpdate).toHaveBeenLastCalledWith(3, { destinationKey: 'int' })
    ;(type[1].props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'build' } })
    expect(onUpdate).toHaveBeenLastCalledWith(1, { stageType: 'build' })
  })

  it('shows the graph issues inline (R2.3, R2.4)', () => {
    const markup = renderEditor({ drafts: LOOP, check: checkDrafts(LOOP) })
    expect(markup).toContain('Every stage promotes into another, so there is no production stage.')
    expect(markup).toContain('These stages promote into each other in a loop: dev → int → testing → main → dev.')
    expect(renderEditor()).not.toContain('role="alert"')
  })
})

describe('PipelineSetupScreen save state', () => {
  const stage = (id: string, position: number, dest: string | null, type: PipelineStage['stageType'], branch = id): PipelineStage => ({
    id,
    pipelineId: 'pl',
    position,
    environmentId: `e-${id}`,
    envBranch: branch,
    autoValidate: false,
    stageType: type,
    destinationStageId: dest,
  })

  const REFERENCE_STAGES = [
    stage('dev', 0, 'int', 'build'),
    stage('int', 1, 'testing', 'test'),
    stage('testing', 2, 'prod', 'test'),
    stage('hotfix', 3, 'prod', 'test'),
    stage('prod', 4, null, 'production', 'main'),
  ]

  function renderScreen(stages: PipelineStage[]) {
    const pipeline: Pipeline = { id: 'pl', projectId: 'p1', mainBranch: 'main', autoValidate: false, stages }
    return renderToStaticMarkup(
      createElement(
        SWRConfig,
        {
          value: {
            provider: () => new Map(),
            fallback: {
              '/api/projects/p1/pipeline': { pipeline, stages: [] },
              '/api/environments': { environments: ENVS },
            },
          },
        },
        createElement(PipelineSetupScreen, { projectId: 'p1' }),
      ),
    )
  }

  const saveButton = (markup: string) => /<button[^>]*>Save pipeline<\/button>/.exec(markup)![0]

  it('enables Save and draws the preview for the reference shape', () => {
    const markup = renderScreen(REFERENCE_STAGES)
    expect(saveButton(markup)).not.toContain('disabled=""')
    expect(markup).not.toContain('Fix the issues above to save.')
    expect(markup).toMatch(/<path[^>]*data-connector="hotfix-&gt;prod"/)
  })

  it('shows the issues and disables Save while two stages promote into no other (R2.3)', () => {
    const twoEnds = REFERENCE_STAGES.map((s) => (s.id === 'hotfix' ? { ...s, destinationStageId: null } : s))
    const markup = renderScreen(twoEnds)
    expect(saveButton(markup)).toContain('disabled=""')
    expect(markup).toContain('Fix the issues above to save.')
    expect(markup).toContain('A pipeline needs exactly one production stage; 2 stages promote into no other stage.')
    expect(markup).toContain('The preview appears once the stages form a valid pipeline.')
  })
})

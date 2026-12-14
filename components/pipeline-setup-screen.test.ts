import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { EnvironmentWithStatus } from '@/lib/environments/registry'
import type { StageDraft } from '@/lib/pipeline/pipeline-setup-view'
import type { StageView } from '@/lib/pipeline/pipelines'
import { AutoValidatePanel, MissingBranchesPrompt, StageEditor } from './pipeline-setup-screen'

const env = (id: string, label: string): EnvironmentWithStatus =>
  ({ id, label, availability: { available: true } }) as unknown as EnvironmentWithStatus

const drafts: StageDraft[] = [
  { key: 'a', stageId: 's1', environmentId: 'e1', envBranch: 'int', autoValidate: false },
  { key: 'b', stageId: 's2', environmentId: 'e2', envBranch: 'main', autoValidate: true },
]

const noop = () => {}

function renderEditor(over: Partial<Parameters<typeof StageEditor>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(StageEditor, {
      drafts,
      environments: [env('e1', 'Integration'), env('e2', 'Production')],
      views: new Map<string, StageView>(),
      check: null,
      disabled: false,
      onUpdate: noop,
      onMove: noop,
      onRemove: noop,
      onAdd: noop,
      onStageAutoValidate: noop,
      ...over,
    }),
  )
}

describe('StageEditor', () => {
  it('lists stages with environment, branch, and the production role (R13.1, R13.2)', () => {
    const html = renderEditor()
    expect(html).toContain('Integration')
    expect(html).toContain('value="int"')
    expect(html).toContain('Production stage (main branch)')
    expect(html).toContain('Move Stage 1 down')
  })

  it('shows inline rule messages (R13.3)', () => {
    const html = renderEditor({ check: { pipeline: null, stages: [{ index: 1, message: 'Each environment and each environment branch can appear once per pipeline.' }] } })
    expect(html).toContain('role="alert"')
    expect(html).toContain('once per pipeline')
  })

  it('shows runnability badges for saved stages (R13.8, R13.10)', () => {
    const views = new Map<string, StageView>([
      [
        's1',
        {
          id: 's1',
          pipelineId: 'pl',
          position: 0,
          environmentId: 'e1',
          envBranch: 'int',
          autoValidate: false,
          stageType: 'build',
          destinationStageId: 's2',
          environmentLabel: 'Integration',
          runnability: { runnable: false, reason: 'branch_missing', message: 'The branch int does not exist.' },
          availability: { available: true },
        },
      ],
    ])
    const html = renderEditor({ views })
    expect(html).toContain('Branch missing')
    expect(html).toContain('The branch int does not exist.')
  })
})

describe('MissingBranchesPrompt', () => {
  it('renders nothing when no branch is missing', () => {
    expect(renderToStaticMarkup(createElement(MissingBranchesPrompt, { missing: [], mainBranch: 'main', errors: [], disabled: false, onConfirm: noop }))).toBe('')
  })

  it('offers to create the missing branches from main (R13.5)', () => {
    const html = renderToStaticMarkup(
      createElement(MissingBranchesPrompt, { missing: ['int'], mainBranch: 'main', errors: [], disabled: false, onConfirm: noop }),
    )
    expect(html).toContain('Create it from main?')
    expect(html).toContain('Create branch')
  })
})

describe('AutoValidatePanel', () => {
  const pipeline = { id: 'pl', projectId: 'p', mainBranch: 'main', autoValidate: false, stages: [] }

  it('is off by default and offers validation for heads without one (R18.2)', () => {
    const html = renderToStaticMarkup(
      createElement(AutoValidatePanel, {
        pipeline,
        offers: [{ stageId: 's1', envBranch: 'int', headCommit: 'abcdef1234' }],
        disabled: false,
        onToggle: noop,
        onValidate: noop,
      }),
    )
    expect(html).not.toContain('checked=""')
    expect(html).toContain('abcdef1')
    expect(html).toContain('never deploys')
  })
})

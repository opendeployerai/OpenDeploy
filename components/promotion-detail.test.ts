import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { PipelineRunDetail, PromotionListItem } from '@/lib/pipeline/runs'
import { PromotionDetailView } from './promotion-detail'

const promotion = (over: Partial<PromotionListItem>): PromotionListItem => ({
  id: 'P0001',
  projectId: 'p',
  sourceStageId: 's1',
  destStageId: 's2',
  storyIds: ['US-0001'],
  branch: 'promotion/P0001-main',
  state: 'conflict',
  isBackPromotion: false,
  deploymentId: null,
  createdAt: '',
  latestRunId: 'R1',
  latestRunStatus: 'blocked',
  runCount: 1,
  ...over,
})

const detail: PipelineRunDetail = {
  run: {
    id: 'R1',
    promotionId: 'P0001',
    projectId: 'p',
    sourceStageId: 's1',
    destStageId: 's2',
    storyIds: ['US-0001'],
    branch: 'promotion/P0001-main',
    mergeResults: [{ storyId: 'US-0001', result: 'conflict' }],
    deploymentId: null,
    validationResult: null,
    envMergeResult: null,
    status: 'blocked',
    startedAt: '',
    finishedAt: null,
  },
  deployment: null,
  logs: [{ runId: 'R1', seq: 1, step: 'merge US-0001', level: 'error', message: 'Conflicting files: a.cls.', at: '' }],
}

function render(over: Partial<Parameters<typeof PromotionDetailView>[0]>) {
  return renderToStaticMarkup(
    createElement(PromotionDetailView, {
      promotion: promotion({}),
      detail,
      destLabel: 'Production',
      production: true,
      busy: false,
      error: null,
      conflicts: [{ storyId: 'US-0001', files: ['force-app/a.cls'] }],
      onAct: async () => undefined,
      onClose: () => {},
      ...over,
    }),
  )
}

describe('PromotionDetailView', () => {
  it('shows conflicts, retry, merge results, and the step log (R21.2, R15.5)', () => {
    const html = render({})
    expect(html).toContain('force-app/a.cls')
    expect(html).toContain('Retry')
    expect(html).toContain('US-0001: Conflict')
    expect(html).toContain('Conflicting files: a.cls.')
  })

  it('asks for the typed label and disables confirm until it matches (R14.5)', () => {
    const html = render({ promotion: promotion({ state: 'awaiting_confirmation' }), conflicts: [] })
    expect(html).toContain('Production')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Confirm and deploy/)
    expect(html).not.toContain('>Retry<')
  })

  it('labels an agent-created promotion in the header and not a user-created one (R25.5)', () => {
    const agent = render({ promotion: promotion({ startedBy: { kind: 'agent', client: 'Claude Code', version: '1.2.0' } }) })
    expect(agent).toContain('Agent · Claude Code')
    expect(render({ promotion: promotion({ startedBy: null }) })).not.toContain('agent-badge')
  })

  it('shows the derived awaiting_approval run status with an approval link and keeps confirm (R7.5)', () => {
    const html = render({
      promotion: promotion({ state: 'awaiting_confirmation', latestRunStatus: 'awaiting_approval' }),
      detail: { ...detail, run: { ...detail.run, status: 'awaiting_approval', mergeResults: [] } },
      conflicts: [],
    })
    expect(html).toContain('data-run-status="awaiting_approval"')
    expect(html).toContain('R1: <span')
    expect(html).toContain('Awaiting approval')
    expect(html).toContain('href="/approvals"')
    expect(html).toContain('Confirm and deploy')
  })

  it('shows no approval notice for a stored run status', () => {
    expect(render({})).not.toContain('Review the approval')
  })

  it('explains a blocked environment-branch merge (R14.8)', () => {
    const html = render({ promotion: promotion({ state: 'blocked_merge' }), conflicts: [] })
    expect(html).toContain('environment branch was not updated')
  })
})

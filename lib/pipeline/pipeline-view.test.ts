import { describe, expect, it } from 'vitest'
import type { BoardColumn } from './status'
import {
  cardStatusText,
  isActivePromotion,
  nextPromotion,
  postPromotionAction,
  promotionActions,
  RUN_STATUS_LABELS,
  stageDisplayClass,
  typedLabelMatches,
  type StageSummary,
} from './pipeline-view'

const stage = (id: string, position: number, runnable = true): StageSummary => ({
  id,
  position,
  envBranch: id,
  environmentLabel: id.toUpperCase(),
  runnability: runnable ? { runnable: true } : { runnable: false, reason: 'branch_missing', message: 'Branch is missing.' },
})

const column = (id: string, position: number, storyIds: string[]): BoardColumn => ({
  stage: { id, pipelineId: 'pl', position, environmentId: 'e', envBranch: id, autoValidate: false, stageType: 'test', destinationStageId: null },
  cards: storyIds.map((sid) => ({
    story: { id: sid, projectId: 'p', title: sid, startStageId: 'dev', changeList: [], createdAt: '' },
    statusHere: 'deployed' as const,
    displayHere: 'deployed' as const,
    byStage: [],
  })),
  missing: [],
})

describe('promotionActions', () => {
  it('offers retry only after a conflict (R21.3)', () => {
    expect(promotionActions('conflict').retry).toBe(true)
    expect(promotionActions('merged').retry).toBe(false)
  })

  it('offers confirm only while awaiting confirmation (R14.5)', () => {
    expect(promotionActions('awaiting_confirmation').confirm).toBe(true)
    expect(promotionActions('validated').confirm).toBe(false)
  })

  it('offers cancel only for active promotions', () => {
    expect(promotionActions('deploying').cancel).toBe(true)
    for (const state of ['completed', 'failed', 'canceled', 'blocked_merge'] as const) {
      expect(isActivePromotion(state)).toBe(false)
      expect(promotionActions(state).cancel).toBe(false)
    }
  })
})

describe('typedLabelMatches', () => {
  it('requires the exact label', () => {
    expect(typedLabelMatches('PROD', 'PROD')).toBe(true)
    expect(typedLabelMatches('prod', 'PROD')).toBe(false)
    expect(typedLabelMatches('', '')).toBe(false)
    expect(typedLabelMatches('x', null)).toBe(false)
  })
})

describe('nextPromotion', () => {
  const board = [column('dev', 0, ['US-0001', 'US-0002']), column('int', 1, []), column('main', 2, [])]
  const stages = [stage('dev', 0), stage('int', 1), stage('main', 2)]

  it('promotes a column to the next stage', () => {
    const plan = nextPromotion(board, stages, 0)
    expect(plan).toMatchObject({ ok: true, storyIds: ['US-0001', 'US-0002'], production: false })
  })

  it('honors the selection and flags a production destination', () => {
    const withCards = [column('dev', 0, []), column('int', 1, ['US-0003']), column('main', 2, [])]
    const plan = nextPromotion(withCards, stages, 1, new Set(['US-0003']))
    expect(plan).toMatchObject({ ok: true, production: true })
    expect(nextPromotion(withCards, stages, 1, new Set())).toMatchObject({ ok: false })
  })

  it('refuses the last stage, empty columns, and a non-runnable destination', () => {
    expect(nextPromotion(board, stages, 2)).toMatchObject({ ok: false })
    expect(nextPromotion(board, stages, 1)).toMatchObject({ ok: false, reason: 'No stories to promote.' })
    const blocked = [stage('dev', 0), stage('int', 1, false), stage('main', 2)]
    expect(nextPromotion(board, blocked, 0)).toMatchObject({ ok: false, reason: 'Branch is missing.' })
  })
})

describe('postPromotionAction', () => {
  const respond = (status: number, body: unknown) => async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  })

  it('keeps the promotion, run, and conflicts of a 409 merge conflict (R21.2)', async () => {
    const body = {
      error: 'A feature branch conflicts.',
      code: 'merge_conflict',
      promotion: { id: 'P0001', state: 'conflict' },
      run: { id: 'R1' },
      conflicts: [{ storyId: 'US-0001', files: ['a.cls'] }],
    }
    const outcome = await postPromotionAction(respond(409, body), '/x', {}, 'fallback')
    expect(outcome.ok).toBe(false)
    expect(outcome.promotion?.id).toBe('P0001')
    expect(outcome.conflicts).toEqual([{ storyId: 'US-0001', files: ['a.cls'] }])
    expect(outcome.error).toBe('A feature branch conflicts.')
  })

  it('reads a 202 and falls back on network failure', async () => {
    const ok = await postPromotionAction(respond(202, { promotion: { id: 'P0002' }, run: { id: 'R2' } }), '/x', undefined, 'f')
    expect(ok).toMatchObject({ ok: true, error: null })
    const failed = await postPromotionAction(async () => Promise.reject(new Error('down')), '/x', undefined, 'Could not start.')
    expect(failed).toMatchObject({ ok: false, error: 'Could not start.' })
  })
})

describe('derived awaiting_approval display (R7.5)', () => {
  it('labels the derived stage and run status', () => {
    expect(cardStatusText('awaiting_approval')).toBe('Awaiting approval')
    expect(cardStatusText('in_promotion')).toBe('In promotion')
    expect(RUN_STATUS_LABELS.awaiting_approval).toBe('Awaiting approval')
  })

  it('gives awaiting_approval its own style', () => {
    expect(stageDisplayClass('awaiting_approval')).toContain('font-medium')
    expect(stageDisplayClass('awaiting_approval')).not.toBe(stageDisplayClass('in_promotion'))
    expect(stageDisplayClass('deployed')).toBe('text-muted-foreground')
  })
})

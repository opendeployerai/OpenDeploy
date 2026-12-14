import { describe, expect, it } from 'vitest'
import {
  buildSaveBody,
  checkDrafts,
  draftsFromPipeline,
  hasIssues,
  initialDrafts,
  isOrderOnlyChange,
  missingBranchesPrompt,
  moveDraft,
  orderedStageIds,
  runnabilityBadge,
  stageRole,
  addDraft,
  removeDraft,
  resolveDrafts,
  setDestination,
  type StageDraft,
} from './pipeline-setup-view'
import type { Pipeline } from './types'

const draft = (over: Partial<StageDraft>): StageDraft => ({
  key: 'k',
  stageId: null,
  environmentId: 'e1',
  envBranch: 'int',
  autoValidate: false,
  ...over,
})

const pipeline: Pipeline = {
  id: 'pl',
  projectId: 'p',
  mainBranch: 'main',
  autoValidate: false,
  stages: [
    { id: 's1', pipelineId: 'pl', position: 0, environmentId: 'e1', envBranch: 'int', autoValidate: false, stageType: 'build', destinationStageId: 's2' },
    { id: 's2', pipelineId: 'pl', position: 1, environmentId: 'e2', envBranch: 'main', autoValidate: true, stageType: 'production', destinationStageId: null },
  ],
}

describe('initialDrafts', () => {
  it('starts with two stages and proposes main for the last (R13.1, R13.2)', () => {
    const drafts = initialDrafts()
    expect(drafts).toHaveLength(2)
    expect(drafts[1].envBranch).toBe('main')
  })
})

describe('checkDrafts', () => {
  it('requires at least two stages (R13.1)', () => {
    expect(checkDrafts([draft({})]).pipeline).toContain('at least 2')
  })

  it('rejects a repeated environment or branch (R13.3)', () => {
    const sameEnv = checkDrafts([draft({}), draft({ envBranch: 'main' })])
    expect(sameEnv.stages).toEqual([{ index: 1, message: expect.stringContaining('once per pipeline') }])
    const sameBranch = checkDrafts([draft({}), draft({ environmentId: 'e2' })])
    expect(sameBranch.stages[0]).toMatchObject({ index: 1 })
  })

  it('rejects reserved prefixes ignoring case (R13.4)', () => {
    const check = checkDrafts([draft({ envBranch: 'Feature/x' }), draft({ environmentId: 'e2', envBranch: 'main' })])
    expect(check.stages[0].message).toContain('reserved')
  })

  it('accepts a valid list', () => {
    expect(hasIssues(checkDrafts(draftsFromPipeline(pipeline)))).toBe(false)
  })

  it('asks for an environment and a branch', () => {
    const check = checkDrafts([draft({ environmentId: '' }), draft({ environmentId: 'e2', envBranch: ' ' })])
    expect(check.stages.map((s) => s.message)).toEqual(['Choose an environment.', 'Enter a branch name.'])
  })
})

describe('buildSaveBody', () => {
  it('uses the last stage branch as the Main_Branch (R13.2)', () => {
    const body = buildSaveBody(draftsFromPipeline(pipeline))
    expect(body.mainBranch).toBe('main')
    expect(body.stages[1]).toEqual({ environmentId: 'e2', envBranch: 'main', autoValidate: true, stageType: 'production', destinationEnvironmentId: null })
    expect(body.stages[0]).toMatchObject({ stageType: 'build', destinationEnvironmentId: 'e2' })
  })
})

describe('reordering', () => {
  it('moves a row and clamps the target (R13.9)', () => {
    expect(moveDraft([1, 2, 3], 0, 2)).toEqual([2, 3, 1])
    expect(moveDraft([1, 2, 3], 2, -5)).toEqual([3, 1, 2])
    expect(moveDraft([1, 2], 5, 0)).toEqual([1, 2])
  })

  it('detects an order-only change of saved stages', () => {
    const drafts = draftsFromPipeline(pipeline)
    const swapped = moveDraft(drafts, 0, 1)
    expect(isOrderOnlyChange(pipeline, swapped)).toBe(true)
    expect(orderedStageIds(swapped)).toEqual(['s2', 's1'])
    expect(isOrderOnlyChange(pipeline, [swapped[0], { ...swapped[1], envBranch: 'qa' }])).toBe(false)
    expect(isOrderOnlyChange(pipeline, [...drafts, draft({})])).toBe(false)
    expect(isOrderOnlyChange(null, drafts)).toBe(false)
  })
})

describe('runnabilityBadge (R13.8, R13.11)', () => {
  it('names each reason', () => {
    expect(runnabilityBadge({ runnable: true })).toEqual({ text: 'Runnable', runnable: true, hint: null })
    expect(runnabilityBadge({ runnable: false, reason: 'branch_missing', message: 'm' }).text).toBe('Branch missing')
    expect(runnabilityBadge({ runnable: false, reason: 'env_removed', message: 'm' }).text).toBe('Environment removed')
    expect(runnabilityBadge({ runnable: false, reason: 'env_unavailable', message: 'm' })).toMatchObject({
      text: 'Environment unavailable',
      hint: 'm',
    })
  })
})

describe('labels', () => {
  it('marks the last stage as production', () => {
    expect(stageRole(0, 3)).toBe('Stage 1')
    expect(stageRole(2, 3)).toContain('Production')
  })

  it('words the missing-branches prompt (R13.5)', () => {
    expect(missingBranchesPrompt([], 'main')).toBe('')
    expect(missingBranchesPrompt(['int'], 'main')).toBe('The branch int does not exist. Create it from main?')
    expect(missingBranchesPrompt(['int', 'qa'], 'main')).toContain('int, qa')
  })
})

describe('branching drafts (R2.2 to R2.5)', () => {
  const row = (key: string, environmentId: string, envBranch: string, destinationKey: string | null, stageType: StageDraft['stageType']) =>
    draft({ key, environmentId, envBranch, destinationKey, stageType })
  // DEV → INT → PROD and HOTFIX → PROD
  const branching = [
    row('dev', 'e1', 'dev', 'int', 'build'),
    row('int', 'e2', 'int', 'prod', 'test'),
    row('hot', 'e3', 'hotfix', 'prod', 'test'),
    row('prod', 'e4', 'main', null, 'production'),
  ]

  it('accepts a hotfix lane and names destinations by Environment id', () => {
    expect(hasIssues(checkDrafts(branching))).toBe(false)
    const body = buildSaveBody(branching)
    expect(body.mainBranch).toBe('main')
    expect(body.stages.map((s) => s.destinationEnvironmentId)).toEqual(['e2', 'e4', 'e4', null])
  })

  it('reports a loop and a missing production stage together', () => {
    const looped = [row('a', 'e1', 'dev', 'b', 'build'), row('b', 'e2', 'int', 'a', 'test')]
    const check = checkDrafts(looped)
    expect(check.graph).toHaveLength(2)
    expect(check.graph?.join(' ')).toContain('dev → int → dev')
    expect(check.graph?.join(' ')).toContain('no production stage')
  })

  it('flags the Production type on a stage that promotes into another', () => {
    const check = checkDrafts([row('a', 'e1', 'dev', 'b', 'production'), row('b', 'e2', 'main', null, 'production')])
    expect(check.stages).toEqual([{ index: 0, message: expect.stringContaining('Only the production stage') }])
  })

  it('keeps the type rule when the destination changes', () => {
    const toEnd = setDestination(branching, 2, null)
    expect(toEnd[2]).toMatchObject({ destinationKey: null, stageType: 'production' })
    const back = setDestination(toEnd, 2, 'prod')
    expect(back[2]).toMatchObject({ destinationKey: 'prod', stageType: 'test' })
  })

  it('relinks rows into a removed stage and adds new stages before production', () => {
    const removed = removeDraft(branching, 1)
    expect(removed.find((d) => d.key === 'dev')?.destinationKey).toBe('prod')
    const added = addDraft(branching, 'new')
    expect(added.map((d) => d.key)).toEqual(['dev', 'int', 'hot', 'new', 'prod'])
    expect(added[3]).toMatchObject({ destinationKey: 'prod', stageType: 'test' })
  })

  it('fills absent fields as a linear list', () => {
    expect(resolveDrafts([draft({ key: 'a' }), draft({ key: 'b' })]).map((d) => [d.destinationKey, d.stageType])).toEqual([
      ['b', 'build'],
      [null, 'production'],
    ])
  })
})

import { describe, expect, it } from 'vitest'
import { hasReservedPrefix, isValidBranchName } from '@/lib/git/refs'
import {
  activeFromKeys,
  addBlocker,
  addPositions,
  availableEnvironments,
  insertStage,
  MIN_STAGES_REASON,
  proposeBranch,
  removeBlocker,
  removeStage,
  type EditContext,
} from './canvas-edit'
import { buildSaveBody, checkDrafts, hasIssues, type StageDraft } from './pipeline-setup-view'
import type { StageType } from './graph'

function row(key: string, destinationKey: string | null, stageType: StageType): StageDraft {
  return { key, stageId: key, environmentId: `env-${key}`, envBranch: key, autoValidate: false, destinationKey, stageType }
}

/** dev → qa → main */
const linear: StageDraft[] = [row('dev', 'qa', 'build'), row('qa', 'main', 'test'), row('main', null, 'production')]

/** a → main, b → main */
const fanIn: StageDraft[] = [row('a', 'main', 'build'), row('b', 'main', 'build'), row('main', null, 'production')]

const dests = (drafts: readonly { key: string; destinationKey?: string | null }[]) =>
  Object.fromEntries(drafts.map((d) => [d.key, d.destinationKey ?? null]))

const ctx = (drafts: StageDraft[], active: string[] = []): EditContext => ({ drafts, activeFromKeys: new Set(active) })

describe('addPositions', () => {
  it('lists a before for the first stage and a connector per stage with a destination', () => {
    expect(addPositions(linear)).toEqual([
      { kind: 'before', targetKey: 'dev' },
      { kind: 'connector', fromKey: 'dev', toKey: 'qa' },
      { kind: 'connector', fromKey: 'qa', toKey: 'main' },
    ])
  })

  it('lists a before for every source in a fan-in', () => {
    expect(addPositions(fanIn).filter((p) => p.kind === 'before')).toEqual([
      { kind: 'before', targetKey: 'a' },
      { kind: 'before', targetKey: 'b' },
    ])
  })
})

describe('availableEnvironments', () => {
  it('offers only environments that are not a stage, in order', () => {
    const envs = [{ id: 'env-x' }, { id: 'env-dev' }, { id: 'env-y' }, { id: 'env-main' }]
    expect(availableEnvironments(envs, linear)).toEqual([{ id: 'env-x' }, { id: 'env-y' }])
  })
})

describe('proposeBranch', () => {
  it('derives a lowercase, dash-separated name', () => {
    expect(proposeBranch('UAT Sandbox (EU)', [])).toBe('uat-sandbox-eu')
  })

  it('adds a numeric suffix until the name is free', () => {
    expect(proposeBranch('QA', ['qa', 'qa-2'])).toBe('qa-3')
  })

  it('falls back to env for a label with no usable characters', () => {
    expect(proposeBranch('***', [])).toBe('env')
    expect(proposeBranch('', ['env'])).toBe('env-2')
  })

  it('returns valid, unreserved names for awkward labels', () => {
    for (const label of ['..hidden', 'a..b', 'x.lock', '-lead', 'feature/x', 'promotion/y', 'HEAD', '@']) {
      const name = proposeBranch(label, [])
      expect(isValidBranchName(name).ok, name).toBe(true)
      expect(hasReservedPrefix(name), name).toBe(false)
    }
  })
})

describe('insertStage', () => {
  const stage = { key: 'new', environmentId: 'env-new', envBranch: 'new' }

  it('on a connector A→B, makes A promote into the new stage and the new stage into B', () => {
    const next = insertStage(linear, { kind: 'connector', fromKey: 'dev', toKey: 'qa' }, stage)
    expect(next.map((d) => d.key)).toEqual(['dev', 'new', 'qa', 'main'])
    expect(dests(next)).toEqual({ dev: 'new', new: 'qa', qa: 'main', main: null })
    expect(next.find((d) => d.key === 'new')?.stageType).toBe('test')
    expect(hasIssues(checkDrafts(next))).toBe(false)
  })

  it('before a source S, adds a Build stage promoting into S and changes nothing else', () => {
    const next = insertStage(linear, { kind: 'before', targetKey: 'dev' }, stage)
    expect(next.map((d) => d.key)).toEqual(['new', 'dev', 'qa', 'main'])
    expect(dests(next)).toEqual({ new: 'dev', dev: 'qa', qa: 'main', main: null })
    expect(next[0].stageType).toBe('build')
    expect(next[0].stageId).toBeNull()
    expect(hasIssues(checkDrafts(next))).toBe(false)
  })

  it('saves the new stage by environment id', () => {
    const body = buildSaveBody(insertStage(linear, { kind: 'connector', fromKey: 'qa', toKey: 'main' }, stage))
    expect(body.stages.find((s) => s.environmentId === 'env-qa')?.destinationEnvironmentId).toBe('env-new')
    expect(body.stages.find((s) => s.environmentId === 'env-new')?.destinationEnvironmentId).toBe('env-main')
    expect(body.mainBranch).toBe('main')
  })

  it('returns the drafts unchanged for a connector that does not exist', () => {
    const next = insertStage(linear, { kind: 'connector', fromKey: 'dev', toKey: 'main' }, stage)
    expect(dests(next)).toEqual(dests(linear))
  })
})

describe('removeStage', () => {
  it('reconnects the stages that promoted into the removed stage', () => {
    const next = removeStage(linear, 'qa')
    expect(dests(next)).toEqual({ dev: 'main', main: null })
  })

  it('undoes an insert', () => {
    const stage = { key: 'new', environmentId: 'env-new', envBranch: 'new' }
    for (const position of addPositions(fanIn)) {
      expect(dests(removeStage(insertStage(fanIn, position, stage), 'new'))).toEqual(dests(fanIn))
    }
  })

  it('returns the drafts unchanged for an unknown key', () => {
    expect(dests(removeStage(linear, 'nope'))).toEqual(dests(linear))
  })
})

describe('blockers', () => {
  it('blocks removing the production stage', () => {
    expect(removeBlocker('main', ctx(linear))).toEqual({ reason: 'Production stage' })
  })

  it('blocks every removal at the minimum stage count', () => {
    const two = [row('dev', 'main', 'build'), row('main', null, 'production')]
    expect(removeBlocker('dev', ctx(two))).toEqual({ reason: MIN_STAGES_REASON })
  })

  it('blocks removing a stage with, or fed by, an active promotion', () => {
    expect(removeBlocker('qa', ctx(linear))).toBeNull()
    expect(removeBlocker('qa', ctx(linear, ['qa']))?.reason).toBe('A promotion from qa is running.')
    expect(removeBlocker('qa', ctx(linear, ['dev']))?.reason).toBe('A promotion from dev is running.')
    expect(removeBlocker('dev', ctx(linear, ['qa']))).toBeNull()
  })

  it('blocks adding on a connector from a stage with an active promotion only', () => {
    const c = ctx(linear, ['dev'])
    expect(addBlocker({ kind: 'connector', fromKey: 'dev', toKey: 'qa' }, c)?.reason).toBe('A promotion from dev is running.')
    expect(addBlocker({ kind: 'connector', fromKey: 'qa', toKey: 'main' }, c)).toBeNull()
    expect(addBlocker({ kind: 'before', targetKey: 'dev' }, c)).toBeNull()
  })
})

describe('activeFromKeys', () => {
  it('collects the source stages of running and awaiting runs', () => {
    const run = (sourceStageId: string, status: 'running' | 'awaiting_approval' | 'succeeded' | 'failed' | 'blocked') => ({
      sourceStageId,
      status,
    })
    const keys = activeFromKeys([
      { recentRuns: [run('dev', 'succeeded'), run('dev', 'running')] },
      { recentRuns: [run('qa', 'awaiting_approval'), run('x', 'failed')] },
      { recentRuns: [] },
    ])
    expect([...keys].sort()).toEqual(['dev', 'qa'])
  })
})

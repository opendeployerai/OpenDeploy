import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  StoryApiError,
  buildCommitBody,
  checkCommitForm,
  checkStoryTitle,
  classifyCommitFailure,
  currentStageLabel,
  describePush,
  isSelectableChange,
  pruneSelection,
  requestStoryJson,
  storyStageEnvironments,
} from './stories-view'

afterEach(() => vi.unstubAllGlobals())

describe('checkStoryTitle', () => {
  it('trims and accepts 1 to 80 characters (R19.2)', () => {
    expect(checkStoryTitle('  Fix login  ')).toEqual({ ok: true, title: 'Fix login' })
    expect(checkStoryTitle('a'.repeat(80)).ok).toBe(true)
  })

  it('rejects empty and over-long titles', () => {
    expect(checkStoryTitle('   ').ok).toBe(false)
    const long = checkStoryTitle('a'.repeat(81))
    expect(long.ok).toBe(false)
    if (!long.ok) expect(long.message).toContain('80')
  })
})

describe('selection', () => {
  it('makes deleted and unknown components unselectable (R19.9)', () => {
    expect(isSelectableChange({ id: 'ApexClass:A', class: 'modified' })).toBe(true)
    expect(isSelectableChange({ id: 'ApexClass:B', class: 'deleted' })).toBe(false)
    expect(isSelectableChange({ id: 'unknown:x.txt', class: 'added' })).toBe(false)
  })

  it('prunes ids that are gone or no longer selectable', () => {
    const changes = [
      { id: 'ApexClass:A', class: 'modified' },
      { id: 'ApexClass:B', class: 'deleted' },
    ]
    expect(pruneSelection(['ApexClass:A', 'ApexClass:B', 'ApexClass:Z'], changes)).toEqual(['ApexClass:A'])
  })

  it('checks the commit form', () => {
    expect(checkCommitForm(' ', ['a'])).toMatchObject({ ok: false, field: 'message' })
    expect(checkCommitForm('msg', [])).toMatchObject({ ok: false, field: 'selection' })
    expect(checkCommitForm(' msg ', ['a'])).toEqual({ ok: true, message: 'msg' })
  })
})

describe('buildCommitBody', () => {
  it('builds local and org bodies (R19.5, R19.6)', () => {
    expect(buildCommitBody({ kind: 'local' }, ['A'], 'm')).toEqual({ source: 'local', componentIds: ['A'], message: 'm' })
    expect(buildCommitBody({ kind: 'org', envId: 'e1' }, ['A'], 'm')).toEqual({
      source: 'org',
      sourceEnvId: 'e1',
      changeIds: ['A'],
      message: 'm',
    })
  })
})

describe('commit failures', () => {
  it('keeps the structured fields from an error body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'busy', code: 'dirty_conflict', files: ['a.cls', 3] }), { status: 409 })),
    )
    const error = await requestStoryJson('/x').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(StoryApiError)
    expect(classifyCommitFailure(error, 'f')).toEqual({ kind: 'dirty_conflict', message: 'busy', files: ['a.cls'] })
  })

  it('classifies identity, deleted, and other failures (R24.2, R19.9)', () => {
    const identity = new StoryApiError('need id', 409, { code: 'identity_required', missing: ['name'] })
    expect(classifyCommitFailure(identity, 'f')).toEqual({ kind: 'identity_required', message: 'need id', missing: ['name'] })
    const deleted = new StoryApiError('no', 400, { code: 'deleted_selected', ids: ['ApexClass:B'] })
    expect(classifyCommitFailure(deleted, 'f')).toMatchObject({ kind: 'deleted_selected', ids: ['ApexClass:B'] })
    expect(classifyCommitFailure(new Error('boom'), 'f')).toEqual({ kind: 'other', message: 'boom' })
    expect(classifyCommitFailure('x', 'fallback')).toEqual({ kind: 'other', message: 'fallback' })
  })
})

describe('describePush', () => {
  it('describes each outcome (R19.10)', () => {
    expect(describePush({ status: 'pushed', remote: 'origin' })).toEqual({ text: 'Pushed to origin.', ok: true })
    expect(describePush({ status: 'no_remote' }).ok).toBe(true)
    const failed = describePush({ status: 'failed', message: 'rejected' })
    expect(failed.ok).toBe(false)
    expect(failed.text).toContain('rejected')
  })
})

describe('current stage', () => {
  it('maps board cards to environment labels', () => {
    const board = [
      { stage: { id: 's1', environmentId: 'e1' }, cards: [{ story: { id: 'US-0001' } }] },
      { stage: { id: 's2', environmentId: 'e2' }, cards: [] },
    ]
    const stages = storyStageEnvironments(board)
    const labels = new Map([['e1', 'Dev']])
    expect(currentStageLabel('US-0001', stages, labels)).toBe('Dev')
    expect(currentStageLabel('US-0002', stages, labels)).toBe('—')
    expect(currentStageLabel('US-0001', stages, new Map())).toBe('Unknown stage')
    expect(storyStageEnvironments(null).size).toBe(0)
  })
})

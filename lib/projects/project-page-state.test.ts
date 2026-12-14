import { describe, expect, it } from 'vitest'
import {
  effectiveProjectTab,
  projectPageState,
  visibleProjectTabs,
} from './project-page-state'

describe('projectPageState', () => {
  it('opens on Local changes with no file by default', () => {
    expect(projectPageState.parse('')).toEqual({ tab: 'changes', path: null })
    expect(projectPageState.parse({})).toEqual({ tab: 'changes', path: null })
  })

  it('falls back to changes for an unknown tab', () => {
    expect(projectPageState.parse('?tab=nope&path=a.cls')).toEqual({ tab: 'changes', path: 'a.cls' })
  })

  it('reads Next.js search params, taking the first value of a repeated key', () => {
    expect(projectPageState.parse({ tab: ['files', 'git'], path: 'force-app/a b.cls' })).toEqual({
      tab: 'files',
      path: 'force-app/a b.cls',
    })
  })

  it('treats an empty path as no file', () => {
    expect(projectPageState.parse('?tab=files&path=')).toEqual({ tab: 'files', path: null })
  })

  it('serializes the default state to an empty query and omits the default tab', () => {
    expect(projectPageState.serialize({ tab: 'changes', path: null })).toBe('')
    expect(projectPageState.serialize({ tab: 'git', path: null })).toBe('?tab=git')
  })

  it('round trips paths with reserved and non-ASCII characters', () => {
    const state = { tab: 'files' as const, path: 'force-app/main/a #1&b%2+c/Überklasse.cls' }
    const query = projectPageState.serialize(state)
    expect(query.startsWith('?tab=files&path=')).toBe(true)
    expect(projectPageState.parse(query)).toEqual(state)
    expect(projectPageState.parse(new URLSearchParams(query))).toEqual(state)
  })
})

describe('visible tabs', () => {
  it('shows every tab with Version_Control on', () => {
    expect(visibleProjectTabs(true)).toEqual(['changes', 'files', 'git', 'stories', 'pipeline', 'settings'])
  })

  it('hides Git, User stories, and Pipeline with Version_Control off', () => {
    expect(visibleProjectTabs(false)).toEqual(['changes', 'files', 'settings'])
  })

  it('shows Local changes in place of a hidden tab', () => {
    expect(effectiveProjectTab('pipeline', false)).toBe('changes')
    expect(effectiveProjectTab('pipeline', true)).toBe('pipeline')
    expect(effectiveProjectTab('files', false)).toBe('files')
  })
})

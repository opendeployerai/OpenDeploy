import { describe, expect, it } from 'vitest'
import {
  effectiveProjectTab,
  projectPageState,
  visibleProjectTabs,
} from './project-page-state'

describe('projectPageState', () => {
  it('opens on Files with no file by default', () => {
    expect(projectPageState.parse('')).toEqual({ tab: 'files', path: null })
    expect(projectPageState.parse({})).toEqual({ tab: 'files', path: null })
  })

  it('falls back to files for an unknown tab', () => {
    expect(projectPageState.parse('?tab=nope&path=a.cls')).toEqual({ tab: 'files', path: 'a.cls' })
  })

  it('keeps old tab=changes addresses on the Local changes tab', () => {
    expect(projectPageState.parse('?tab=changes')).toEqual({ tab: 'changes', path: null })
  })

  it('reads Next.js search params, taking the first value of a repeated key', () => {
    expect(projectPageState.parse({ tab: ['git', 'files'], path: 'force-app/a b.cls' })).toEqual({
      tab: 'git',
      path: 'force-app/a b.cls',
    })
  })

  it('treats an empty path as no file', () => {
    expect(projectPageState.parse('?tab=files&path=')).toEqual({ tab: 'files', path: null })
  })

  it('serializes the default state to an empty query and omits the default tab', () => {
    expect(projectPageState.serialize({ tab: 'files', path: null })).toBe('')
    expect(projectPageState.serialize({ tab: 'changes', path: null })).toBe('?tab=changes')
    expect(projectPageState.serialize({ tab: 'git', path: null })).toBe('?tab=git')
  })

  it('round trips paths with reserved and non-ASCII characters', () => {
    const state = { tab: 'files' as const, path: 'force-app/main/a #1&b%2+c/Überklasse.cls' }
    const query = projectPageState.serialize(state)
    expect(query.startsWith('?path=')).toBe(true)
    expect(projectPageState.parse(query)).toEqual(state)
    expect(projectPageState.parse(new URLSearchParams(query))).toEqual(state)
  })
})

describe('visible tabs', () => {
  it('shows every tab in display order with Version_Control on', () => {
    expect(visibleProjectTabs(true)).toEqual(['files', 'changes', 'stories', 'pipeline', 'git', 'settings'])
  })

  it('hides User stories, Pipeline, and Git with Version_Control off', () => {
    expect(visibleProjectTabs(false)).toEqual(['files', 'changes', 'settings'])
  })

  it('shows Files in place of a hidden tab', () => {
    expect(effectiveProjectTab('pipeline', false)).toBe('files')
    expect(effectiveProjectTab('pipeline', true)).toBe('pipeline')
    expect(effectiveProjectTab('changes', false)).toBe('changes')
  })
})

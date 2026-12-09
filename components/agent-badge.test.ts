import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { StoryRow } from '@/lib/projects/stories-view'
import { AgentBadge, agentBadgeText } from './agent-badge'
import { StoriesList } from './stories-screen'

const agent = { kind: 'agent', client: 'Claude Code', version: '1.2.0' } as const

describe('AgentBadge (R25.5)', () => {
  it('renders "Agent · <client name>" for an agent-created record', () => {
    const html = renderToStaticMarkup(createElement(AgentBadge, { startedBy: agent }))
    expect(html).toContain('Agent · Claude Code')
    expect(html).toContain('data-testid="agent-badge"')
  })

  it('renders nothing for a user-created record or a missing label', () => {
    expect(renderToStaticMarkup(createElement(AgentBadge, { startedBy: null }))).toBe('')
    expect(renderToStaticMarkup(createElement(AgentBadge, { startedBy: undefined }))).toBe('')
  })

  it('escapes the client name', () => {
    const html = renderToStaticMarkup(
      createElement(AgentBadge, { startedBy: { kind: 'agent', client: '<img src=x onerror=alert(1)>', version: '1' } }),
    )
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
  })

  it('falls back to "Agent" for a blank client name', () => {
    expect(agentBadgeText({ client: '  ' })).toBe('Agent')
  })
})

describe('StoriesList rows', () => {
  const story = (over: Partial<StoryRow>): StoryRow => ({ id: 'US-0001', title: 'Work', startStageId: 's1', changeList: [], ...over })

  it('labels only the agent-created story', () => {
    const html = renderToStaticMarkup(
      createElement(StoriesList, {
        stories: [story({ id: 'US-0001', startedBy: agent }), story({ id: 'US-0002', startedBy: null })],
        isLoading: false,
        error: null,
        stageLabel: () => 'Dev',
        committing: null,
        onToggleCommit: () => {},
        renderCommit: () => null,
      }),
    )
    expect(html.match(/data-testid="agent-badge"/g)).toHaveLength(1)
    expect(html).toContain('>Agent · Claude Code</span>')
  })
})

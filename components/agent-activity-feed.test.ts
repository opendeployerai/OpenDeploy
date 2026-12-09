import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ActivityEntry } from '@/lib/agent/activity'
import { ActivityList } from './agent-activity-feed'

function entry(overrides: Partial<ActivityEntry>): ActivityEntry {
  return {
    id: 1,
    kind: 'tool',
    at: '2025-01-01T10:00:00.000Z',
    transport: 'stdio',
    sessionId: 's1',
    clientName: 'Claude Code',
    clientVersion: '1.0.0',
    toolName: 'start_deployment',
    category: null,
    approvalEvent: null,
    channel: 'agent',
    outcome: 'ok',
    errorCode: null,
    argumentsJson: '{}',
    argumentsTruncated: false,
    durationMs: 12,
    environmentIds: [],
    projectId: null,
    deploymentId: 'dep_1',
    promotionId: null,
    pipelineRunId: null,
    storyId: null,
    approvalId: null,
    jobId: null,
    summary: '',
    ...overrides,
  }
}

function render(props: Partial<Parameters<typeof ActivityList>[0]>) {
  return renderToStaticMarkup(
    createElement(ActivityList, {
      entries: [],
      hasMore: false,
      isLoading: false,
      isLoadingMore: false,
      error: null,
      emptyText: 'Nothing yet.',
      loadMore: () => {},
      ...props,
    }),
  )
}

describe('ActivityList (R25.6, R25.7)', () => {
  it('shows the client, tool or approval event, outcome, error code, and summary', () => {
    const html = render({
      entries: [
        entry({ id: 2, outcome: 'denied', errorCode: 'permission_denied', summary: 'Needs approval' }),
        entry({ id: 1, kind: 'approval', toolName: null, approvalEvent: 'created', clientName: null, channel: 'system' }),
      ],
    })
    expect(html).toContain('start_deployment')
    expect(html).toContain('Claude Code 1.0.0')
    expect(html).toContain('Denied')
    expect(html).toContain('permission_denied')
    expect(html).toContain('Needs approval')
    expect(html).toContain('Approval requested')
    expect(html.indexOf('start_deployment')).toBeLessThan(html.indexOf('Approval requested'))
  })

  it('renders the summary as text, not markup', () => {
    const html = render({ entries: [entry({ summary: '<img src=x onerror=alert(1)>' })] })
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img')
  })

  it('offers Load more only while another page exists', () => {
    expect(render({ entries: [entry({})], hasMore: true })).toContain('Load more')
    expect(render({ entries: [entry({})], hasMore: false })).not.toContain('Load more')
  })

  it('shows the empty text and the error banner', () => {
    expect(render({})).toContain('Nothing yet.')
    expect(render({ entries: null, error: 'Could not load the agent activity.' })).toContain('role="alert"')
  })
})

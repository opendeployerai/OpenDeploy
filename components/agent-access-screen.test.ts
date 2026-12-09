import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AccessLevels, SessionsTable, TokenPanel, type AccessView } from './agent-access-screen'

function renderToken(props: Partial<Parameters<typeof TokenPanel>[0]>) {
  return renderToStaticMarkup(
    createElement(TokenPanel, {
      token: null,
      tokenExists: true,
      tokenCreatedAt: null,
      onClose: () => {},
      onRotate: async () => {},
      ...props,
    }),
  )
}

describe('TokenPanel (R3.3, R3.4)', () => {
  it('shows the token with a copy button only while it is revealed', () => {
    const html = renderToken({ token: 'secret-token-value' })
    expect(html).toContain('secret-token-value')
    expect(html).toContain('Copy the token')
    expect(html).toContain('only once')
  })

  it('shows only that a token exists after the panel is closed', () => {
    const html = renderToken({ token: null })
    expect(html).toContain('A token exists.')
    expect(html).toContain('Rotate token')
    expect(html).not.toContain('Copy the token')
  })
})

const access: AccessView = {
  environments: [
    { id: 'e1', label: 'Prod', orgType: 'production', isProduction: true, level: 'full-with-approval' },
    { id: 'e2', label: 'QA', orgType: 'sandbox', isProduction: false, level: 'read-only' },
  ],
  projects: [{ id: 'p1', label: 'Core', level: 'non-production' }],
  productionStages: [{ projectId: 'p1', stageName: 'main', environmentLabel: 'Prod' }],
}

describe('AccessLevels (R24.3)', () => {
  it('lists Environments with org type and the Production chip, projects, and production stages', () => {
    const html = renderToStaticMarkup(
      createElement(AccessLevels, { access, isLoading: false, error: null, onChange: () => {} }),
    )
    expect(html).toContain('Agent access level for Prod')
    expect(html).toContain('Agent access level for QA')
    expect(html).toContain('Agent access level for Core')
    expect(html.match(/>Production</g)).toHaveLength(2) // org type label and chip for Prod only
    expect(html).toContain('Sandbox')
    expect(html).toContain('Core: main → Prod')
  })
})

describe('SessionsTable (R24.6)', () => {
  it('shows client, transport, and start time', () => {
    const html = renderToStaticMarkup(
      createElement(SessionsTable, {
        sessions: [{ id: 's1', transport: 'http', clientName: 'cursor', clientVersion: '1.2', startedAt: 'not-a-date' }],
        isLoading: false,
        error: null,
      }),
    )
    expect(html).toContain('cursor')
    expect(html).toContain('1.2')
    expect(html).toContain('HTTP')
    expect(html).toContain('not-a-date')
  })

  it('says when no session is open', () => {
    const html = renderToStaticMarkup(createElement(SessionsTable, { sessions: [], isLoading: false, error: null }))
    expect(html).toContain('No open sessions')
  })
})

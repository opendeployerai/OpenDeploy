import { describe, expect, it } from 'vitest'
import { createAddresses, SCREEN_PATHS, webAppOrigin } from './addresses'

describe('webAppOrigin', () => {
  it('uses 127.0.0.1 and the PORT the Web_App listens on', () => {
    expect(webAppOrigin({ PORT: '4123' })).toBe('http://127.0.0.1:4123')
  })

  it('falls back to the default port for a missing or invalid PORT', () => {
    expect(webAppOrigin({})).toBe('http://127.0.0.1:3000')
    expect(webAppOrigin({ PORT: 'abc' })).toBe('http://127.0.0.1:3000')
    expect(webAppOrigin({ PORT: '70000' })).toBe('http://127.0.0.1:3000')
  })
})

describe('createAddresses (R10.12)', () => {
  const a = createAddresses('http://127.0.0.1:3000/')

  it('builds the screens that exist in the Web_App', () => {
    expect(a.origin).toBe('http://127.0.0.1:3000')
    expect(a.deployment('d-1')).toBe('http://127.0.0.1:3000/deployments/d-1')
    expect(a.project('p1')).toBe('http://127.0.0.1:3000/projects/p1')
    expect(a.pipeline('p1')).toBe('http://127.0.0.1:3000/projects/p1/pipeline')
    expect(a.promotion('p1', 'P0001')).toBe('http://127.0.0.1:3000/projects/p1/pipeline')
    expect(a.stories('p1')).toBe('http://127.0.0.1:3000/projects/p1/stories')
    expect(a.approval('a-9')).toBe('http://127.0.0.1:3000/approvals/a-9')
    expect(a.approvals()).toBe('http://127.0.0.1:3000/approvals')
    expect(a.agentAccessSettings()).toBe('http://127.0.0.1:3000/settings/agent')
  })

  it('encodes ids so they stay one path segment', () => {
    expect(a.deployment('a/b?c#d')).toBe('http://127.0.0.1:3000/deployments/a%2Fb%3Fc%23d')
    expect(SCREEN_PATHS.approval('x y')).toBe('/approvals/x%20y')
  })
})

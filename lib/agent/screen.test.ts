import { describe, expect, it } from 'vitest'
import { MCP_CLIENTS } from '@/cli/mcp-config'
import { LEVEL_ORDER } from '@/mcp/access/levels'
import {
  CLIENT_TABS,
  LEVEL_OPTIONS,
  availableTransports,
  configUrl,
  levelLabel,
  parseRetentionInput,
  selectTransport,
  showProductionChip,
} from './screen'

describe('parseRetentionInput (R23.4, R23.5)', () => {
  it('accepts whole numbers from 1 to 3650', () => {
    expect(parseRetentionInput('1')).toEqual({ ok: true, days: 1 })
    expect(parseRetentionInput(' 90 ')).toEqual({ ok: true, days: 90 })
    expect(parseRetentionInput('3650')).toEqual({ ok: true, days: 3650 })
  })

  it.each(['0', '3651', '', '1.5', '-3', 'abc', '1e3'])('rejects %j', (text) => {
    const result = parseRetentionInput(text)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toContain('1 to 3650')
  })

  it.each(['   ', '\t', '2.0', '+5', '1 0', '99999999999999999999', '-0'])('also rejects %j', (text) => {
    expect(parseRetentionInput(text).ok).toBe(false)
  })

  it('reads leading zeros as the plain number, still within the range', () => {
    expect(parseRetentionInput('007')).toEqual({ ok: true, days: 7 })
    expect(parseRetentionInput('0003650')).toEqual({ ok: true, days: 3650 })
    expect(parseRetentionInput('03651').ok).toBe(false)
    expect(parseRetentionInput('000').ok).toBe(false)
  })
})

describe('snippet transport selection (R24.5)', () => {
  it('offers HTTP only while it is on and never for Claude Desktop', () => {
    expect(availableTransports('cursor', true)).toEqual(['stdio', 'http'])
    expect(availableTransports('cursor', false)).toEqual(['stdio'])
    expect(availableTransports('claude-desktop', true)).toEqual(['stdio'])
  })

  it('falls back to stdio when the requested transport is not available', () => {
    expect(selectTransport('kiro', 'http', true)).toBe('http')
    expect(selectTransport('kiro', 'http', false)).toBe('stdio')
    expect(selectTransport('claude-desktop', 'http', true)).toBe('stdio')
    expect(selectTransport('vscode', 'stdio', true)).toBe('stdio')
  })

  it.each(CLIENT_TABS.map((tab) => tab.client))('picks the right transport for %s', (client) => {
    const http = client === 'claude-desktop' ? 'stdio' : 'http'
    expect(selectTransport(client, 'stdio', true)).toBe('stdio')
    expect(selectTransport(client, 'stdio', false)).toBe('stdio')
    expect(selectTransport(client, 'http', true)).toBe(http)
    expect(selectTransport(client, 'http', false)).toBe('stdio')
    expect(availableTransports(client, false)).toEqual(['stdio'])
  })

  it('keeps the current HTTP selection when switching between HTTP clients', () => {
    let current = selectTransport('cursor', 'http', true)
    current = selectTransport('kiro', current, true)
    current = selectTransport('vscode', current, true)
    expect(current).toBe('http')
    expect(selectTransport('claude-desktop', current, true)).toBe('stdio')
  })

  it('has one tab per supported client, in the CLI order', () => {
    expect(CLIENT_TABS.map((tab) => tab.client)).toEqual([...MCP_CLIENTS])
  })

  it('builds the config address with the client and transport', () => {
    expect(configUrl('claude-code', 'http')).toBe('/api/agent/config?client=claude-code&transport=http')
  })
})

describe('levels and the Production chip (R24.3)', () => {
  it('labels every level in the server order', () => {
    expect(LEVEL_OPTIONS.map((option) => option.value)).toEqual([...LEVEL_ORDER])
    expect(levelLabel('full-with-approval')).toBe('Full, production needs approval')
  })

  it('shows the Production chip only for production orgs', () => {
    expect(showProductionChip({ orgType: 'production' })).toBe(true)
    expect(showProductionChip({ orgType: 'sandbox' })).toBe(false)
  })
})

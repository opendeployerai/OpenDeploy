import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { checkMcpRequest, mcpGuardResponse, parseBearer, type McpGuardInput } from './guard'

const TOKEN = 'odmcp_' + 'a'.repeat(43)
const HASH = createHash('sha256').update(TOKEN).digest('hex')

function input(over: Partial<McpGuardInput> = {}): McpGuardInput {
  return {
    method: 'POST',
    host: '127.0.0.1:3000',
    origin: null,
    authorization: `Bearer ${TOKEN}`,
    port: 3000,
    httpEnabled: true,
    tokenHash: HASH,
    ...over,
  }
}

describe('checkMcpRequest', () => {
  it('accepts a valid token with no Origin (R2.6)', () => {
    expect(checkMcpRequest(input())).toEqual({ ok: true })
    expect(checkMcpRequest(input({ host: 'localhost:3000', method: 'GET' }))).toEqual({ ok: true })
  })

  it('accepts a valid token with the own Origin', () => {
    expect(checkMcpRequest(input({ origin: 'http://127.0.0.1:3000' }))).toEqual({ ok: true })
  })

  it('rejects a wrong Host with 403 host (R2.4)', () => {
    for (const host of [null, '', 'evil.example:3000', '127.0.0.1:3001', 'localhost']) {
      expect(checkMcpRequest(input({ host }))).toEqual({ ok: false, status: 403, reason: 'host' })
    }
  })

  it('answers 404 while the HTTP transport is off (R2.2)', () => {
    expect(checkMcpRequest(input({ httpEnabled: false }))).toEqual({ ok: false, status: 404, reason: 'disabled' })
  })

  it('rejects a foreign Origin with 403 even with a valid token (R2.7)', () => {
    for (const origin of ['https://evil.example', 'http://localhost:3000', 'https://127.0.0.1:3000', 'null']) {
      expect(checkMcpRequest(input({ origin }))).toEqual({ ok: false, status: 403, reason: 'origin' })
    }
  })

  it('rejects a missing, malformed, or wrong token with 401 (R2.5)', () => {
    for (const authorization of [
      null,
      '',
      TOKEN,
      'Basic abc',
      `Bearer ${TOKEN} extra`,
      'Bearer',
      `Bearer ${TOKEN}x`,
      'Bearer odmcp_wrong',
    ]) {
      expect(checkMcpRequest(input({ authorization }))).toEqual({ ok: false, status: 401, reason: 'token' })
    }
    expect(checkMcpRequest(input({ tokenHash: null }))).toEqual({ ok: false, status: 401, reason: 'token' })
    expect(checkMcpRequest(input({ tokenHash: 'not-hex' }))).toEqual({ ok: false, status: 401, reason: 'token' })
  })

  it('accepts a case-insensitive Bearer scheme', () => {
    expect(checkMcpRequest(input({ authorization: `bearer ${TOKEN}` }))).toEqual({ ok: true })
    expect(checkMcpRequest(input({ authorization: `BEARER  ${TOKEN} ` }))).toEqual({ ok: true })
  })

  it('applies Host, then disabled, then Origin, then token', () => {
    const allBad = {
      host: 'evil.example:3000',
      httpEnabled: false,
      origin: 'https://evil.example',
      authorization: null,
    }
    expect(checkMcpRequest(input(allBad))).toMatchObject({ reason: 'host' })
    expect(checkMcpRequest(input({ ...allBad, host: '127.0.0.1:3000' }))).toMatchObject({ reason: 'disabled' })
    expect(
      checkMcpRequest(input({ ...allBad, host: '127.0.0.1:3000', httpEnabled: true })),
    ).toMatchObject({ reason: 'origin' })
    expect(
      checkMcpRequest(input({ ...allBad, host: '127.0.0.1:3000', httpEnabled: true, origin: null })),
    ).toMatchObject({ reason: 'token' })
  })
})

describe('parseBearer', () => {
  it('returns exactly one token after a case-insensitive scheme', () => {
    expect(parseBearer('Bearer abc')).toBe('abc')
    expect(parseBearer('bEaReR abc')).toBe('abc')
    expect(parseBearer('Bearer a b')).toBeNull()
    expect(parseBearer('Token abc')).toBeNull()
    expect(parseBearer(null)).toBeNull()
  })
})

describe('mcpGuardResponse', () => {
  it('gives 401 with WWW-Authenticate: Bearer and an empty body', async () => {
    const res = mcpGuardResponse({ ok: false, status: 401, reason: 'token' })
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toBe('Bearer')
    expect(await res.text()).toBe('')
  })

  it('gives 403 and 404 for the other reasons without echoing input', async () => {
    expect(mcpGuardResponse({ ok: false, status: 403, reason: 'host' }).status).toBe(403)
    expect(mcpGuardResponse({ ok: false, status: 403, reason: 'origin' }).status).toBe(403)
    const off = mcpGuardResponse({ ok: false, status: 404, reason: 'disabled' })
    expect(off.status).toBe(404)
    expect(await off.text()).not.toContain(TOKEN)
  })
})

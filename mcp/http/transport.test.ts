// The `/mcp` HTTP transport end to end through `createHttpHarness`
// (task 18.5; R2.2 to R2.7, R20.4, R28.6). Each case goes through the route
// handler `app/mcp/route.ts` exports, with the harness's HttpSessions.
import { afterEach, describe, expect, it } from 'vitest'
import { createHttpHarness, type HttpHarness, type Json } from '../testing/harness'
import { MAX_HTTP_SESSIONS } from './sessions'

let harness: HttpHarness | null = null

afterEach(async () => {
  await harness?.dispose()
  harness = null
})

async function open(options: Parameters<typeof createHttpHarness>[0] = {}): Promise<HttpHarness> {
  harness = await createHttpHarness(options)
  return harness
}

/** The JSON-RPC messages of a JSON or event-stream response. */
async function messages(response: Response): Promise<Json[]> {
  const text = await response.text()
  if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) return [JSON.parse(text) as Json]
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice(5).trim()) as Json)
}

describe('/mcp through the HTTP harness', () => {
  it('answers 401 to a missing token, with no session opened (R2.5)', async () => {
    const h = await open()
    const response = await h.send({ token: null })
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toBe('Bearer')
    expect(h.sessions.size).toBe(0)
  })

  it('answers 401 to a wrong token (R2.5)', async () => {
    const h = await open()
    const response = await h.send({ token: `${h.token}x` })
    expect(response.status).toBe(401)
    expect(await response.text()).toBe('')
    expect(h.sessions.size).toBe(0)
  })

  it('answers 403 to a foreign Origin even with a valid token (R2.7)', async () => {
    const h = await open()
    const response = await h.send({ origin: 'https://evil.example' })
    expect(response.status).toBe(403)
    expect(h.sessions.size).toBe(0)
  })

  it('accepts a valid token without Origin and initializes a session (R2.6, R2.3)', async () => {
    const h = await open()
    const { response, sessionId } = await h.initialize()
    expect(response.status).toBe(200)
    expect(sessionId).toBe('http-session-1')
    const [reply] = await messages(response)
    expect(reply).toMatchObject({ jsonrpc: '2.0', id: 1, result: { serverInfo: expect.any(Object) } })
    expect(h.sessions.size).toBe(1)

    // The session serves a real SDK client, and DELETE closes the raw one.
    const client = await h.connectClient()
    expect((await client.listTools()).tools.length).toBeGreaterThan(0)
    expect((await h.deleteSession(sessionId!)).status).toBe(200)
    expect(h.sessions.size).toBe(1)
  })

  it('answers 404 while the HTTP_Transport is off (R2.2)', async () => {
    const h = await open({ httpEnabled: false })
    const response = await h.send()
    expect(response.status).toBe(404)
    expect(h.sessions.size).toBe(0)
  })

  it('answers 403 to a foreign Host before anything else (R2.4)', async () => {
    const h = await open()
    for (const host of ['evil.example:3000', `127.0.0.1:${h.port + 1}`, 'attacker.localhost:3000']) {
      const response = await h.send({ host })
      expect(response.status, host).toBe(403)
    }
    expect(h.sessions.size).toBe(0)
  })

  it(`refuses the ${MAX_HTTP_SESSIONS + 1}th session with 429 and rate_limited (R20.4)`, async () => {
    const h = await open()
    for (let i = 0; i < MAX_HTTP_SESSIONS; i++) {
      const { response } = await h.initialize()
      expect(response.status).toBe(200)
      await response.body?.cancel()
    }
    const { response, sessionId } = await h.initialize()
    expect(response.status).toBe(429)
    expect(sessionId).toBeNull()
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
    expect(await response.json()).toMatchObject({ errorCode: 'rate_limited', details: { limit: 'http_sessions' } })
    expect(h.sessions.size).toBe(MAX_HTTP_SESSIONS)
  })
})

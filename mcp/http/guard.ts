// Request guard for the `/mcp` HTTP endpoint (mcp-server R2.2, R2.4 to R2.9, R3.5).
//
// `checkMcpRequest` is pure: it reads only its input and never logs, so no
// header value or token can leak through it (R3.5). The rules run in a fixed
// order, which decides the answer when several fail at once:
//
// 1. Host not `127.0.0.1:<port>` or `localhost:<port>`: 403 host (R2.4). First,
//    so DNS-rebinding probes learn nothing about whether the endpoint is on.
// 2. HTTP_Transport off: 404 disabled (R2.2).
// 3. Origin present and not `http://<host>`: 403 origin, even with a valid
//    token (R2.7). The literal `null` is foreign.
// 4. No `Authorization: Bearer <token>`, or its sha256 does not match the
//    stored hash: 401 token (R2.5). Compared in constant time (R2.9).
// 5. Otherwise ok. An absent Origin passes with a valid token (R2.6).
//
// Unlike `checkRequest` for `/api/*`, an absent Origin is allowed: non-browser
// MCP clients send none, and a browser cannot attach an Authorization header to
// a cross-site request without a preflight this endpoint does not grant.

import { createHash, timingSafeEqual } from 'node:crypto'
import { checkHost } from '@/lib/request-guard'

export type McpGuardInput = {
  method: string
  host: string | null
  origin: string | null
  /** Raw `Authorization` header value. */
  authorization: string | null
  port: number
  httpEnabled: boolean
  /** sha256 hex of the current MCP_Token, or null when none exists. */
  tokenHash: string | null
}

export type McpGuardResult =
  | { ok: true }
  | { ok: false; status: 403 | 404 | 401; reason: 'host' | 'disabled' | 'origin' | 'token' }

const SHA256_HEX = /^[0-9a-f]{64}$/

/**
 * Returns the token from `Bearer <token>`: the scheme is case-insensitive and
 * exactly one token must follow it. Anything else gives null.
 */
export function parseBearer(authorization: string | null): string | null {
  if (authorization === null) return null
  const parts = authorization.trim().split(/\s+/)
  if (parts.length !== 2) return null
  const [scheme, token] = parts
  if (scheme.toLowerCase() !== 'bearer' || token.length === 0) return null
  return token
}

// Hashes the presented token and compares the two 32-byte digests, so the
// compared buffers always have the same length and no early return depends on
// the secret.
function tokenMatches(presented: string, tokenHash: string): boolean {
  const expected = tokenHash.toLowerCase()
  if (!SHA256_HEX.test(expected)) return false
  const actual = createHash('sha256').update(presented, 'utf8').digest()
  return timingSafeEqual(actual, Buffer.from(expected, 'hex'))
}

export function checkMcpRequest(input: McpGuardInput): McpGuardResult {
  if (!checkHost(input.host, input.port).ok) return { ok: false, status: 403, reason: 'host' }

  if (!input.httpEnabled) return { ok: false, status: 404, reason: 'disabled' }

  if (input.origin !== null && input.origin !== `http://${input.host}`) {
    return { ok: false, status: 403, reason: 'origin' }
  }

  const token = parseBearer(input.authorization)
  if (token === null || input.tokenHash === null || !tokenMatches(token, input.tokenHash)) {
    return { ok: false, status: 401, reason: 'token' }
  }

  return { ok: true }
}

/**
 * The HTTP response for a rejected request. 401 has `WWW-Authenticate: Bearer`
 * and no body (R2.5). No message echoes a header or the token (R3.5).
 */
export function mcpGuardResponse(result: Extract<McpGuardResult, { ok: false }>): Response {
  switch (result.reason) {
    case 'token':
      return new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } })
    case 'disabled':
      return Response.json(
        {
          error:
            'The MCP HTTP transport is off. Turn it on in Settings → Agent access, or use stdio.',
        },
        { status: 404 },
      )
    case 'host':
      return Response.json({ error: 'Requests must be sent to 127.0.0.1 or localhost.' }, { status: 403 })
    case 'origin':
      return Response.json({ error: 'Requests from other websites are not allowed.' }, { status: 403 })
  }
}

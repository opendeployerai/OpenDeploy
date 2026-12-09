// Local request guard used by `proxy.ts` for every `/api/*` request (Req 1.5, 1.6).
// For `/mcp` the proxy applies only `checkHost`; see `mcp/http/guard.ts`.
//
// - The Host header must be exactly `127.0.0.1:<port>` or `localhost:<port>`.
//   This blocks DNS rebinding, where a malicious site points its own domain
//   at 127.0.0.1 and the browser sends that domain as the Host.
// - Every method other than GET and HEAD must carry an Origin header equal to
//   `http://<host>`. This blocks cross-site form posts and fetches from other
//   sites open in the same browser.
// - GET and HEAD are allowed with any Origin, or none. They do not change
//   state, and the browser's same-origin policy stops a foreign page from
//   reading the response. This matches Property 1 in the design.

export type RequestGuardInput = {
  method: string
  host: string | null
  origin: string | null
  port: number
}

export type RequestGuardResult =
  | { ok: true }
  | { ok: false; status: 403; reason: string }

const SAFE_METHODS = new Set(['GET', 'HEAD'])

export function allowedHosts(port: number): string[] {
  return [`127.0.0.1:${port}`, `localhost:${port}`]
}

// The Host rule on its own. `proxy.ts` applies only this to `/mcp`, whose
// Origin and token rules live in `mcp/http/guard.ts` (mcp-server R2.4).
export function checkHost(host: string | null, port: number): RequestGuardResult {
  if (!host || !allowedHosts(port).includes(host)) {
    return {
      ok: false,
      status: 403,
      reason: `Requests must be sent to 127.0.0.1:${port} or localhost:${port}.`,
    }
  }
  return { ok: true }
}

export function checkRequest(input: RequestGuardInput): RequestGuardResult {
  const { host, origin, port } = input
  const hostResult = checkHost(host, port)
  if (!hostResult.ok) return hostResult

  if (SAFE_METHODS.has(input.method.toUpperCase())) return { ok: true }

  if (origin !== `http://${host}`) {
    return {
      ok: false,
      status: 403,
      reason: origin
        ? 'Requests from other websites are not allowed.'
        : 'State-changing requests must include an Origin header.',
    }
  }
  return { ok: true }
}

const DEFAULT_PORT = 3000

// The port the server listens on. `next dev` and `next start` both write the
// port they actually bound to `process.env.PORT` before serving requests
// (next/dist/server/lib/start-server.js), so this follows `-p` and automatic
// port changes. The request URL's port is not used: Next derives it from the
// Host header, which is the value under test.
export function serverPort(env: Record<string, string | undefined> = process.env): number {
  const port = Number.parseInt(env.PORT ?? '', 10)
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_PORT
}

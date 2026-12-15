// The `/mcp` request handler behind `app/mcp/route.ts` (R2.2 to R2.7, R3.5).
//
// Per request it loads `{ httpEnabled, tokenHash }` from storage and runs
// `checkMcpRequest` before it touches the body or a session, so a rejected
// request (401, 403, 404) never has its body read or parsed. Only then does it
// hand the request to `HttpSessions`. No header is ever logged (R3.5).
//
// Kept outside `app/` so it can be tested with Web Request objects, and free
// of `next/*` (cli/build.test.ts).
import { getStorage } from '@/lib/storage'
import { serverPort } from '@/lib/request-guard'
import type { Storage } from '@/lib/storage/types'
import { checkMcpRequest, mcpGuardResponse } from './guard'
import { getHttpSessions, type HttpSessions } from './sessions'

export type McpRouteDeps = {
  storage?: () => Pick<Storage, 'agentSettings' | 'mcpToken'>
  port?: () => number
  sessions?: () => HttpSessions
  stderr?: (line: string) => void
}

export function createMcpRouteHandler(deps: McpRouteDeps = {}): (request: Request) => Promise<Response> {
  const storage = deps.storage ?? getStorage
  const port = deps.port ?? (() => serverPort())
  const sessions = deps.sessions ?? getHttpSessions
  const stderr = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`))

  const log = (line: string) => {
    try {
      stderr(`[opendeploy-mcp] ${line}`)
    } catch {
      // Logging must not throw.
    }
  }

  return async function handleMcpRequest(request: Request): Promise<Response> {
    let httpEnabled: boolean
    let tokenHash: string | null
    try {
      const store = storage()
      const [settings, token] = await Promise.all([store.agentSettings.get(), store.mcpToken.get()])
      httpEnabled = settings.httpEnabled
      tokenHash = token?.hash ?? null
    } catch (error) {
      log(`could not read the MCP HTTP settings: ${error instanceof Error ? error.message : String(error)}`)
      return Response.json({ error: 'OpenDeployer could not read its settings. Try again.' }, { status: 503 })
    }

    const guard = checkMcpRequest({
      method: request.method,
      host: request.headers.get('host'),
      origin: request.headers.get('origin'),
      authorization: request.headers.get('authorization'),
      port: port(),
      httpEnabled,
      tokenHash,
    })
    if (!guard.ok) return mcpGuardResponse(guard)

    try {
      return await sessions().handle(request)
    } catch (error) {
      log(`the MCP HTTP request failed: ${error instanceof Error ? error.message : String(error)}`)
      return Response.json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }, { status: 500 })
    }
  }
}

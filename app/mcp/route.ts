// The MCP Streamable HTTP transport at `/mcp` (mcp-server R2, R3.5, R3.6, R20.4).
// The Node runtime is required: the domain layer uses node:sqlite,
// child_process, and fs. The guard, the sessions, and the cap live in
// `mcp/http/`; see `mcp/http/handler.ts`.
import { createMcpRouteHandler } from '@/mcp/http/handler'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const handleMcpRequest = createMcpRouteHandler()

export function GET(request: Request): Promise<Response> {
  return handleMcpRequest(request)
}

export function POST(request: Request): Promise<Response> {
  return handleMcpRequest(request)
}

export function DELETE(request: Request): Promise<Response> {
  return handleMcpRequest(request)
}

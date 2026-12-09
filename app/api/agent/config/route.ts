import { NextResponse } from 'next/server'

import { buildClientConfig, isMcpClient, MCP_CLIENTS, renderSnippet } from '@/cli/mcp-config'
import { webAppConfigContext } from '@/lib/agent/api'
import { jsonError, withApiErrors } from '@/lib/api/errors'

export const runtime = 'nodejs'

/**
 * The configuration snippet of one MCP_Client, built by the same code as
 * `opendeploy mcp config`, so both print the same text (R24.5, R5.3). An HTTP
 * snippet holds a placeholder, never the MCP_Token (R5.4).
 */
export async function GET(request: Request) {
  return withApiErrors(async () => {
    const query = new URL(request.url).searchParams
    const client = query.get('client') ?? ''
    if (!isMcpClient(client)) {
      return jsonError(400, 'invalid_client', `Unknown MCP client. Use one of: ${MCP_CLIENTS.join(', ')}.`)
    }
    const transport = query.get('transport') ?? 'stdio'
    if (transport !== 'stdio' && transport !== 'http') {
      return jsonError(400, 'invalid_transport', 'The transport must be stdio or http.')
    }

    const config = buildClientConfig(client, webAppConfigContext(), { http: transport === 'http' })
    if ('error' in config) return jsonError(400, 'unsupported_transport', config.error)

    const user = config.filePath('user')
    const project = config.filePath('project')
    return NextResponse.json({
      client,
      transport,
      snippet: renderSnippet(config),
      filePath: user ?? project,
      filePaths: { user, project },
      notes: config.notes,
    })
  })
}

/**
 * Pins the protocol-version behaviour of the installed @modelcontextprotocol/sdk.
 *
 * The design wants the server to support only 2025-11-25 and 2025-06-18
 * (R1.7). In SDK 1.32.2, `ProtocolOptions` has no `supportedProtocolVersions`
 * option, and the server echoes any revision in the SDK's own
 * SUPPORTED_PROTOCOL_VERSIONS list (which reaches back to 2024-10-07).
 * So the floor is enforced in `oninitialized`: the stdio and HTTP adapters
 * read the revision the client asked for and close the transport when it is
 * older than 2025-06-18.
 *
 * If an SDK upgrade adds the option, the `@ts-expect-error` below stops
 * compiling (`pnpm typecheck`) and the runtime test fails, which is the
 * signal to switch to the option and drop the `oninitialized` check.
 */
import { describe, expect, it } from 'vitest'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { ProtocolOptions } from '@modelcontextprotocol/sdk/shared/protocol.js'
import {
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js'

const WANTED = ['2025-11-25', '2025-06-18'] as const

// @ts-expect-error ProtocolOptions has no supportedProtocolVersions in this SDK version.
const _pin: ProtocolOptions = { supportedProtocolVersions: [...WANTED] }
void _pin

async function initializeWith(protocolVersion: string): Promise<{
  negotiated: unknown
  initializedFired: boolean
}> {
  const server = new Server({ name: 'opendeploy-test', version: '0.0.0' }, { capabilities: {} })
  let initializedFired = false
  server.oninitialized = () => {
    initializedFired = true
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const responses: JSONRPCMessage[] = []
  clientSide.onmessage = (m) => responses.push(m)
  await server.connect(serverSide)
  await clientSide.start()
  await clientSide.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion, capabilities: {}, clientInfo: { name: 'c', version: '1' } },
  })
  await clientSide.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  await new Promise((r) => setTimeout(r, 10))
  await server.close()
  const reply = responses.find((m) => 'id' in m && m.id === 1) as
    | { result?: { protocolVersion?: unknown } }
    | undefined
  return { negotiated: reply?.result?.protocolVersion, initializedFired }
}

describe('@modelcontextprotocol/sdk protocol version pin', () => {
  it('advertises 2025-11-25 as latest and supports both wanted revisions', () => {
    expect(LATEST_PROTOCOL_VERSION).toBe('2025-11-25')
    for (const v of WANTED) expect(SUPPORTED_PROTOCOL_VERSIONS).toContain(v)
  })

  it('negotiates the wanted revisions as requested', async () => {
    for (const v of WANTED) {
      expect((await initializeWith(v)).negotiated).toBe(v)
    }
  })

  it('accepts a revision below the floor, so the floor must be enforced in oninitialized', async () => {
    expect(SUPPORTED_PROTOCOL_VERSIONS).toContain('2025-03-26')
    const result = await initializeWith('2025-03-26')
    expect(result.negotiated).toBe('2025-03-26')
    expect(result.initializedFired).toBe(true)
  })

  it('answers an unknown revision with the latest one', async () => {
    expect((await initializeWith('2023-01-01')).negotiated).toBe(LATEST_PROTOCOL_VERSION)
  })
})

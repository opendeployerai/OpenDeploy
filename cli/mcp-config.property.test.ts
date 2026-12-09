// Property 47: Printed client configuration is valid JSON that follows the stated shape.
// **Validates: Requirements 5.1, 5.2, 5.3, 5.4**
//
// The expected entry for each client is written out here from the design's
// client table, not derived from `cli/mcp-config.ts`, so a change to the
// builder that drifts from the table fails this test.

import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'

import {
  buildClientConfig,
  MCP_CLIENTS,
  renderSnippet,
  runMcpConfig,
  type ConfigContext,
  type McpClientName,
} from './mcp-config'

const RUNS = 150

// Characters that stress JSON escaping and shell-ish interpolation: spaces,
// both quote kinds, `$`, braces, unicode (BMP, combining, astral).
const SEGMENT_CHARS = [
  'a', 'Z', '0', '9', '-', '_', '.', ' ', '"', "'", '$', '{', '}', '%', '&', '(', ')',
  'é', 'ü', 'ß', '日', '本', '\u0301', '🚀', 'Ω',
]

function segment(extra: string[] = []): fc.Arbitrary<string> {
  return fc
    .array(fc.constantFrom(...SEGMENT_CHARS, ...extra), { minLength: 1, maxLength: 10 })
    .map((cs) => cs.join(''))
    // `.` and `..` would make the path non-normalized; keep segments real names.
    .filter((s) => s !== '.' && s !== '..')
}

/** An absolute path for the platform. Windows uses a drive letter or a UNC prefix. */
function absPath(platform: NodeJS.Platform): fc.Arbitrary<string> {
  if (platform === 'win32') {
    const root = fc.oneof(
      fc.constantFrom('C', 'D', 'z').map((d) => `${d}:\\`),
      fc.tuple(segment(), segment()).map(([host, share]) => `\\\\${host}\\${share}\\`),
    )
    return fc
      .tuple(root, fc.array(segment(), { minLength: 1, maxLength: 4 }))
      .map(([r, segs]) => r + segs.join('\\'))
  }
  // On POSIX a backslash is an ordinary file name character.
  return fc
    .array(segment(['\\']), { minLength: 1, maxLength: 4 })
    .map((segs) => '/' + segs.join('/'))
}

type Generated = { ctx: ConfigContext; port: number }

const contextArb: fc.Arbitrary<Generated> = fc
  .constantFrom<NodeJS.Platform>('win32', 'darwin', 'linux')
  .chain((platform) =>
    fc.record({
      platform: fc.constant(platform),
      nodePath: absPath(platform),
      entryPath: absPath(platform),
      dataDir: absPath(platform),
      home: absPath(platform),
      cwd: absPath(platform),
      appData: fc.option(absPath(platform), { nil: undefined }),
      orgSource: fc.constantFrom('sample' as const, 'cli' as const),
      port: fc.integer({ min: 1, max: 65535 }),
    }),
  )
  .map(({ port, appData, ...rest }) => {
    const ctx: ConfigContext = { ...rest, httpUrl: `http://127.0.0.1:${port}/mcp` }
    if (appData !== undefined) ctx.appData = appData
    return { ctx, port }
  })

/** `odmcp_` plus 43 base64url characters, the MCP_Token shape. */
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.split('')
const tokenArb = fc
  .array(fc.constantFrom(...B64URL), { minLength: 43, maxLength: 43 })
  .map((cs) => `odmcp_${cs.join('')}`)

const caseArb = fc.record({
  gen: contextArb,
  client: fc.constantFrom(...MCP_CLIENTS),
  http: fc.boolean(),
  token: tokenArb,
})

// ---- Expected shapes, from the design's client table --------------------

const EXPECTED_SERVERS_KEY: Record<McpClientName, 'mcpServers' | 'servers'> = {
  'claude-code': 'mcpServers',
  'claude-desktop': 'mcpServers',
  cursor: 'mcpServers',
  kiro: 'mcpServers',
  vscode: 'servers',
  generic: 'mcpServers',
}

const EXPECTED_AUTH: Record<Exclude<McpClientName, 'claude-desktop'>, string> = {
  'claude-code': 'Bearer ${OPENDEPLOY_MCP_TOKEN}',
  cursor: 'Bearer ${env:OPENDEPLOY_MCP_TOKEN}',
  kiro: 'Bearer <OPENDEPLOY_MCP_TOKEN>',
  vscode: 'Bearer ${input:opendeploy-token}',
  generic: 'Bearer <OPENDEPLOY_MCP_TOKEN>',
}

function expectedStdio(client: McpClientName, ctx: ConfigContext): Record<string, unknown> {
  const base = {
    command: ctx.nodePath,
    args: [ctx.entryPath, 'mcp'],
    env: { OPENDEPLOY_DATA_DIR: ctx.dataDir, OPENDEPLOY_ORG_SOURCE: ctx.orgSource },
  }
  switch (client) {
    case 'claude-code':
    case 'cursor':
    case 'vscode':
      return { type: 'stdio', ...base }
    case 'kiro':
      return { ...base, disabled: false, autoApprove: [] }
    case 'claude-desktop':
    case 'generic':
      return base
  }
}

function expectedHttp(
  client: Exclude<McpClientName, 'claude-desktop'>,
  port: number,
): Record<string, unknown> {
  const url = `http://127.0.0.1:${port}/mcp`
  const headers = { Authorization: EXPECTED_AUTH[client] }
  switch (client) {
    case 'claude-code':
    case 'vscode':
      return { type: 'http', url, headers }
    case 'kiro':
      return { url, headers, disabled: false, autoApprove: [] }
    case 'cursor':
    case 'generic':
      return { url, headers }
  }
}

function expectedDocument(
  client: McpClientName,
  ctx: ConfigContext,
  port: number,
  http: boolean,
): Record<string, unknown> {
  const key = EXPECTED_SERVERS_KEY[client]
  const entry = http
    ? expectedHttp(client as Exclude<McpClientName, 'claude-desktop'>, port)
    : expectedStdio(client, ctx)
  const doc: Record<string, unknown> = { [key]: { opendeploy: entry } }
  if (client === 'vscode' && http) {
    doc.inputs = [
      { type: 'promptString', id: 'opendeploy-token', description: expect.any(String), password: true },
    ]
  }
  return doc
}

// ---- The property --------------------------------------------------------

const savedToken = process.env.OPENDEPLOY_MCP_TOKEN
afterEach(() => {
  if (savedToken === undefined) delete process.env.OPENDEPLOY_MCP_TOKEN
  else process.env.OPENDEPLOY_MCP_TOKEN = savedToken
})

describe('Property 47: printed client configuration', () => {
  it('is valid JSON with the per-client shape, the context values, and no token', async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, async ({ gen: { ctx, port }, client, http, token }) => {
        // A real token in the environment must not leak into the snippet.
        process.env.OPENDEPLOY_MCP_TOKEN = token

        let out = ''
        let err = ''
        const code = await runMcpConfig(
          { client, http },
          { context: () => ctx, stdout: (t) => void (out += t), stderr: (t) => void (err += t) },
        )

        if (client === 'claude-desktop' && http) {
          expect(code).toBe(2)
          expect(out).toBe('')
          expect(err).toMatch(/stdio/)
          expect(buildClientConfig(client, ctx, { http })).toHaveProperty('error')
          return
        }

        expect(code).toBe(0)

        // R5.1: stdout is the JSON snippet, exactly as rendered, and parses.
        const built = buildClientConfig(client, ctx, { http })
        if ('error' in built) throw new Error(built.error)
        expect(out).toBe(renderSnippet(built))
        expect(out.endsWith('\n')).toBe(true)
        const parsed = JSON.parse(out) as Record<string, unknown>

        // Round trip: the parsed document is the built one, and the entry sits
        // under `<serversKey>.opendeploy`.
        expect(parsed).toEqual(built.document)
        const key = EXPECTED_SERVERS_KEY[client]
        expect(built.serversKey).toBe(key)
        expect(Object.keys(parsed).sort()).toEqual(
          client === 'vscode' && http ? ['inputs', key] : [key],
        )
        const servers = parsed[key] as Record<string, unknown>
        expect(Object.keys(servers)).toEqual(['opendeploy'])
        expect(servers.opendeploy).toEqual(built.entry)

        // R5.2 to R5.4: the per-client shape, written out independently.
        expect(parsed).toEqual(expectedDocument(client, ctx, port, http))

        const entry = servers.opendeploy as Record<string, unknown>
        if (!http) {
          // R5.3: absolute Node path and entry script, env equal to the context.
          const p = ctx.platform === 'win32' ? path.win32 : path.posix
          expect(entry.command).toBe(ctx.nodePath)
          expect(p.isAbsolute(entry.command as string)).toBe(true)
          expect(entry.args).toEqual([ctx.entryPath, 'mcp'])
          expect(p.isAbsolute((entry.args as string[])[0])).toBe(true)
          expect(entry.env).toEqual({
            OPENDEPLOY_DATA_DIR: ctx.dataDir,
            OPENDEPLOY_ORG_SOURCE: ctx.orgSource,
          })
        } else {
          // R5.4: placeholder or client variable syntax, never the token.
          expect(entry.url).toBe(`http://127.0.0.1:${port}/mcp`)
          const auth = (entry.headers as Record<string, string>).Authorization
          expect(auth).toBe(EXPECTED_AUTH[client as Exclude<McpClientName, 'claude-desktop'>])
          if (client === 'vscode') {
            const id = /^Bearer \$\{input:([^}]+)\}$/.exec(auth)?.[1]
            const inputs = parsed.inputs as Array<Record<string, unknown>>
            expect(inputs.filter((i) => i.id === id)).toEqual([
              expect.objectContaining({ type: 'promptString', password: true }),
            ])
          }
          expect(out).not.toContain(token)
          expect(out).not.toMatch(/odmcp_/)
          expect(err).not.toContain(token)
        }
      }),
      { numRuns: RUNS },
    )
  })
})

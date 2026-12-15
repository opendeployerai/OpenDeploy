import { describe, expect, it } from 'vitest'
import {
  buildClientConfig,
  configContextFromProcess,
  MCP_CLIENTS,
  renderSnippet,
  runMcpConfig,
  type ClientConfig,
  type ConfigContext,
} from './mcp-config'
import { getConfig } from '../lib/config'
import { DEFAULT_HANDLERS, main } from './main'

const WIN: ConfigContext = {
  nodePath: 'C:\\Program Files\\nodejs\\node.exe',
  entryPath: 'C:\\tools\\opendeploy\\bin\\opendeploy.mjs',
  dataDir: 'C:\\Users\\dev\\.opendeploy',
  orgSource: 'sample',
  httpUrl: 'http://127.0.0.1:3100/mcp',
  platform: 'win32',
  home: 'C:\\Users\\dev',
  cwd: 'C:\\work\\repo',
  appData: 'C:\\Users\\dev\\AppData\\Roaming',
}

const MAC: ConfigContext = {
  nodePath: '/usr/local/bin/node',
  entryPath: '/opt/opendeploy/bin/opendeploy.mjs',
  dataDir: '/Users/dev/.opendeploy',
  orgSource: 'cli',
  httpUrl: 'http://127.0.0.1:3000/mcp',
  platform: 'darwin',
  home: '/Users/dev',
  cwd: '/work/repo',
}

// A value that must never reach any snippet or note.
const SECRET = 'odmcp_SECRET_TOKEN_VALUE'

function ok(c: ClientConfig | { error: string }): ClientConfig {
  if ('error' in c) throw new Error(c.error)
  return c
}

const stdioBase = (ctx: ConfigContext) => ({
  command: ctx.nodePath,
  args: [ctx.entryPath, 'mcp'],
  env: { OPENDEPLOY_DATA_DIR: ctx.dataDir, OPENDEPLOY_ORG_SOURCE: ctx.orgSource },
})

describe('buildClientConfig: stdio', () => {
  it.each([
    ['claude-code', { type: 'stdio', ...stdioBase(MAC) }],
    ['claude-desktop', stdioBase(MAC)],
    ['cursor', { type: 'stdio', ...stdioBase(MAC) }],
    ['kiro', { ...stdioBase(MAC), disabled: false, autoApprove: [] }],
    ['vscode', { type: 'stdio', ...stdioBase(MAC) }],
    ['generic', stdioBase(MAC)],
  ] as const)('%s entry has the documented shape', (client, expected) => {
    const c = ok(buildClientConfig(client, MAC, { http: false }))
    expect(c.entry).toEqual(expected)
    const key = client === 'vscode' ? 'servers' : 'mcpServers'
    expect(c.serversKey).toBe(key)
    expect(c.document).toEqual({ [key]: { opendeploy: expected } })
  })

  it('renders valid JSON that keeps Windows backslash paths intact', () => {
    const c = ok(buildClientConfig('cursor', WIN, { http: false }))
    const text = renderSnippet(c)
    expect(text.endsWith('}\n')).toBe(true)
    const parsed = JSON.parse(text)
    expect(parsed.mcpServers.opendeploy.command).toBe(WIN.nodePath)
    expect(parsed.mcpServers.opendeploy.args).toEqual([WIN.entryPath, 'mcp'])
    expect(parsed.mcpServers.opendeploy.env).toEqual({
      OPENDEPLOY_DATA_DIR: WIN.dataDir,
      OPENDEPLOY_ORG_SOURCE: 'sample',
    })
  })

  it('warns about absolute paths in the notes', () => {
    for (const client of MCP_CLIENTS) {
      const c = ok(buildClientConfig(client, MAC, { http: false }))
      expect(c.notes.join('\n')).toContain('absolute paths')
    }
  })
})

describe('buildClientConfig: HTTP', () => {
  it.each([
    ['claude-code', { type: 'http', url: MAC.httpUrl, headers: { Authorization: 'Bearer ${OPENDEPLOY_MCP_TOKEN}' } }],
    ['cursor', { url: MAC.httpUrl, headers: { Authorization: 'Bearer ${env:OPENDEPLOY_MCP_TOKEN}' } }],
    [
      'kiro',
      {
        url: MAC.httpUrl,
        headers: { Authorization: 'Bearer <OPENDEPLOY_MCP_TOKEN>' },
        disabled: false,
        autoApprove: [],
      },
    ],
    ['vscode', { type: 'http', url: MAC.httpUrl, headers: { Authorization: 'Bearer ${input:opendeploy-token}' } }],
    ['generic', { url: MAC.httpUrl, headers: { Authorization: 'Bearer <OPENDEPLOY_MCP_TOKEN>' } }],
  ] as const)('%s entry has the documented shape', (client, expected) => {
    const c = ok(buildClientConfig(client, MAC, { http: true }))
    expect(c.entry).toEqual(expected)
  })

  it('adds a password input for VS Code', () => {
    const c = ok(buildClientConfig('vscode', MAC, { http: true }))
    expect(c.document.inputs).toEqual([
      { type: 'promptString', id: 'opendeploy-token', description: 'OpenDeployer MCP token', password: true },
    ])
    expect(Object.keys(c.document)).toEqual(['inputs', 'servers'])
    expect(ok(buildClientConfig('vscode', MAC, { http: false })).document.inputs).toBeUndefined()
  })

  it('refuses HTTP for Claude Desktop', () => {
    const r = buildClientConfig('claude-desktop', MAC, { http: true })
    expect(r).toHaveProperty('error')
    expect((r as { error: string }).error).toContain('stdio')
  })

  it('never contains a token in the snippet or the notes', () => {
    const env = { ...MAC, dataDir: '/data' }
    for (const client of MCP_CLIENTS) {
      for (const http of [false, true]) {
        const r = buildClientConfig(client, env, { http })
        if ('error' in r) continue
        const all = renderSnippet(r) + r.notes.join('\n')
        expect(all).not.toContain(SECRET)
        expect(all).not.toMatch(/odmcp_/)
        expect(all).not.toMatch(/Bearer [A-Za-z0-9_-]{16,}/)
      }
    }
  })
})

describe('filePath and notes', () => {
  it('returns the documented files per client and scope', () => {
    const fp = (client: (typeof MCP_CLIENTS)[number], ctx: ConfigContext) =>
      ok(buildClientConfig(client, ctx, { http: false }))
    expect(fp('claude-code', MAC).filePath('project')).toBe('/work/repo/.mcp.json')
    expect(fp('claude-code', MAC).filePath('user')).toBeNull()
    expect(fp('claude-desktop', MAC).filePath('user')).toBe(
      '/Users/dev/Library/Application Support/Claude/claude_desktop_config.json',
    )
    expect(fp('claude-desktop', WIN).filePath('user')).toBe(
      'C:\\Users\\dev\\AppData\\Roaming\\Claude\\claude_desktop_config.json',
    )
    expect(fp('claude-desktop', WIN).filePath('project')).toBeNull()
    const LINUX: ConfigContext = { ...MAC, platform: 'linux', home: '/home/dev' }
    expect(fp('claude-desktop', LINUX).filePath('user')).toBe('/home/dev/.config/Claude/claude_desktop_config.json')
    expect(fp('cursor', MAC).filePath('user')).toBe('/Users/dev/.cursor/mcp.json')
    expect(fp('cursor', MAC).filePath('project')).toBe('/work/repo/.cursor/mcp.json')
    expect(fp('kiro', WIN).filePath('user')).toBe('C:\\Users\\dev\\.kiro\\settings\\mcp.json')
    expect(fp('kiro', WIN).filePath('project')).toBe('C:\\work\\repo\\.kiro\\settings\\mcp.json')
    expect(fp('vscode', MAC).filePath('project')).toBe('/work/repo/.vscode/mcp.json')
    expect(fp('vscode', MAC).filePath('user')).toBeNull()
    expect(fp('generic', MAC).filePath('user')).toBeNull()
    expect(fp('generic', MAC).filePath('project')).toBeNull()
  })

  it('names the file paths in the notes and adds the MSIX note on Windows only', () => {
    const win = ok(buildClientConfig('claude-desktop', WIN, { http: false })).notes.join('\n')
    expect(win).toContain('C:\\Users\\dev\\AppData\\Roaming\\Claude\\claude_desktop_config.json')
    expect(win).toContain('MSIX')
    expect(win).toContain('Edit Config')
    const mac = ok(buildClientConfig('claude-desktop', MAC, { http: false })).notes.join('\n')
    expect(mac).not.toContain('MSIX')

    const kiro = ok(buildClientConfig('kiro', MAC, { http: false })).notes.join('\n')
    expect(kiro).toContain('/Users/dev/.kiro/settings/mcp.json')
    expect(kiro).toContain('/work/repo/.kiro/settings/mcp.json')
    const cc = ok(buildClientConfig('claude-code', MAC, { http: false })).notes.join('\n')
    expect(cc).toContain('claude mcp add-json --scope user opendeploy')
  })
})

describe('runMcpConfig and `opendeploy mcp config`', () => {
  function io() {
    const out: string[] = []
    const err: string[] = []
    return { out, err, stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) }
  }

  it('prints only the snippet on stdout and the notes on stderr', async () => {
    const s = io()
    const code = await runMcpConfig({ client: 'kiro', http: false }, { ...s, context: () => WIN })
    expect(code).toBe(0)
    const snippet = s.out.join('')
    expect(JSON.parse(snippet)).toEqual(ok(buildClientConfig('kiro', WIN, { http: false })).document)
    expect(s.err.join('')).toContain('absolute paths')
    expect(snippet).not.toContain('absolute paths')
  })

  it('exits 2 with nothing on stdout for claude-desktop --http', async () => {
    const s = io()
    const code = await runMcpConfig({ client: 'claude-desktop', http: true }, { ...s, context: () => MAC })
    expect(code).toBe(2)
    expect(s.out).toEqual([])
    expect(s.err.join('')).toContain('without --http')
  })

  it('reads the port, data dir, and org source in effect', () => {
    const ctx = configContextFromProcess({ entryPath: '/x/bin/opendeploy.mjs' }, { PORT: '3456' })
    expect(ctx.httpUrl).toBe('http://127.0.0.1:3456/mcp')
    expect(ctx.nodePath).toBe(process.execPath)
    expect(ctx.entryPath).toBe('/x/bin/opendeploy.mjs')
    expect(ctx.dataDir).toBe(getConfig().dataDir)
    expect(ctx.orgSource).toBe(getConfig().orgSource)
  })

  it('is wired into main', async () => {
    expect(DEFAULT_HANDLERS.mcpConfig).toBeTypeOf('function')
    const s = io()
    const code = await main(['mcp', 'config', '--client', 'cursor', '--http'], {
      handlers: { mcpConfig: (cmd) => runMcpConfig(cmd, { ...s, context: () => MAC }) },
      stderr: s.stderr,
    })
    expect(code).toBe(0)
    expect(JSON.parse(s.out.join('')).mcpServers.opendeploy.url).toBe(MAC.httpUrl)
  })
})

// Example snapshots (R5.1, R5.4): one per client and transport on a fixed POSIX
// context, plus the stdio snippets on a fixed win32 context so the JSON escaping
// of backslash paths is recorded. Both contexts are constants, so the snapshots
// do not depend on the host OS.
describe('snapshots', () => {
  const snapshot = (client: (typeof MCP_CLIENTS)[number], ctx: ConfigContext, http: boolean) => {
    const r = buildClientConfig(client, ctx, { http })
    if ('error' in r) return { error: r.error }
    return { snippet: renderSnippet(r), notes: r.notes }
  }

  for (const http of [false, true]) {
    for (const client of MCP_CLIENTS) {
      it(`${client} ${http ? 'http' : 'stdio'} (darwin)`, () => {
        expect(snapshot(client, MAC, http)).toMatchSnapshot()
      })
    }
  }

  for (const client of MCP_CLIENTS) {
    it(`${client} stdio (win32)`, () => {
      expect(snapshot(client, WIN, false)).toMatchSnapshot()
    })
  }

  it('records Claude Desktop HTTP as an error', () => {
    expect(snapshot('claude-desktop', MAC, true)).toHaveProperty('error')
  })
})

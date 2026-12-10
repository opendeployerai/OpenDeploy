import { describe, expect, it } from 'vitest'
import { MCP_CLIENTS, USAGE, main, parseCli, type CliCommand } from './main'

describe('parseCli', () => {
  it('parses `mcp` as the stdio server', () => {
    expect(parseCli(['mcp'])).toEqual({ kind: 'mcp' })
  })

  it('parses `mcp config` with and without --http', () => {
    expect(parseCli(['mcp', 'config', '--client', 'cursor'])).toEqual({
      kind: 'mcp-config',
      client: 'cursor',
      http: false,
    })
    expect(parseCli(['mcp', 'config', '--client=vscode', '--http'])).toEqual({
      kind: 'mcp-config',
      client: 'vscode',
      http: true,
    })
  })

  it('accepts every supported client name', () => {
    for (const client of MCP_CLIENTS) {
      expect(parseCli(['mcp', 'config', '--client', client])).toMatchObject({ client })
    }
  })

  it('parses `mcp install` with defaults and with every flag', () => {
    expect(parseCli(['mcp', 'install', '--client', 'kiro'])).toEqual({
      kind: 'mcp-install',
      client: 'kiro',
      scope: 'user',
      http: false,
      yes: false,
    })
    expect(
      parseCli(['mcp', 'install', '--client', 'claude-code', '--scope', 'project', '--http', '--yes']),
    ).toEqual({ kind: 'mcp-install', client: 'claude-code', scope: 'project', http: true, yes: true })
  })

  it('parses `start` and passes its arguments through unparsed', () => {
    expect(parseCli(['start'])).toEqual({ kind: 'start', args: [] })
    expect(parseCli(['start', '--port', 'abc', '--no-open'])).toEqual({
      kind: 'start',
      args: ['--port', 'abc', '--no-open'],
    })
  })

  it('mentions `opendeploy start` in the top-level usage', () => {
    expect(USAGE).toContain('opendeploy start [--port <n>] [--no-open]')
  })

  it('parses `mcp token rotate`', () => {
    expect(parseCli(['mcp', 'token', 'rotate'])).toEqual({ kind: 'mcp-token-rotate' })
  })

  it('returns help usage with exit code 0 for --help', () => {
    for (const argv of [['--help'], ['-h'], ['mcp', '--help'], ['mcp', 'config', '--help']]) {
      const r = parseCli(argv)
      expect(r).toMatchObject({ kind: 'usage', exitCode: 0 })
    }
  })

  it.each([
    [[], 'Missing command'],
    [['deploy'], 'Unknown command "deploy"'],
    [['mcp', 'serve'], 'Unknown subcommand "mcp serve"'],
    [['mcp', 'config'], 'needs --client'],
    [['mcp', 'install', '--yes'], 'needs --client'],
    [['mcp', 'config', '--client', 'emacs'], 'Unknown client "emacs"'],
    [['mcp', 'config', '--client', 'cursor', '--verbose'], '--verbose'],
    [['mcp', 'config', '--client', 'cursor', 'extra'], 'opendeploy mcp config'],
    [['mcp', 'config', '--client'], 'opendeploy mcp config'],
    [['mcp', 'config', '--client', 'cursor', '--scope', 'user'], '--scope'],
    [['mcp', 'install', '--client', 'cursor', '--scope', 'global'], 'Unknown scope "global"'],
    [['mcp', 'token'], 'needs a subcommand: rotate'],
    [['mcp', 'token', 'show'], 'Unknown arguments'],
    [['mcp', 'token', 'rotate', '--force'], 'Unknown arguments'],
  ])('returns a usage error for %j', (argv, fragment) => {
    const r = parseCli(argv)
    expect(r.kind).toBe('usage')
    if (r.kind !== 'usage') return
    expect(r.exitCode).toBe(2)
    expect(r.message).toContain(fragment)
    expect(r.message).toContain('Usage:')
  })

  it('lists the supported clients for an unknown client name', () => {
    const r = parseCli(['mcp', 'install', '--client', 'zed'])
    expect(r.kind).toBe('usage')
    if (r.kind !== 'usage') return
    expect(r.message).toContain(`Supported clients: ${MCP_CLIENTS.join(', ')}`)
  })
})

describe('main', () => {
  function capture() {
    const lines: string[] = []
    return { lines, stderr: (t: string) => void lines.push(t) }
  }

  it('dispatches each subcommand to its handler and returns its exit code', async () => {
    const calls: Array<string | CliCommand> = []
    const handlers = {
      mcp: async () => (calls.push('mcp'), 0),
      mcpConfig: async (cmd: CliCommand) => (calls.push(cmd), 0),
      mcpInstall: async (cmd: CliCommand) => (calls.push(cmd), 3),
      tokenRotate: async () => (calls.push('rotate'), 0),
    }
    const { stderr } = capture()
    expect(await main(['mcp'], { handlers, stderr })).toBe(0)
    expect(await main(['mcp', 'config', '--client', 'generic'], { handlers, stderr })).toBe(0)
    expect(await main(['mcp', 'install', '--client', 'cursor', '--yes'], { handlers, stderr })).toBe(3)
    expect(await main(['mcp', 'token', 'rotate'], { handlers, stderr })).toBe(0)
    expect(calls).toEqual([
      'mcp',
      { kind: 'mcp-config', client: 'generic', http: false },
      { kind: 'mcp-install', client: 'cursor', scope: 'user', http: false, yes: true },
      'rotate',
    ])
  })

  it('dispatches `start` to its handler and returns its exit code', async () => {
    const calls: CliCommand[] = []
    const { stderr } = capture()
    const code = await main(['start', '--no-open'], {
      handlers: { start: async (cmd) => (calls.push(cmd), 7) },
      stderr,
    })
    expect(code).toBe(7)
    expect(calls).toEqual([{ kind: 'start', args: ['--no-open'] }])
  })

  it('exits 2 with start usage for `start --port abc` and 0 for `start --help`', async () => {
    const a = capture()
    expect(await main(['start', '--port', 'abc'], { stderr: a.stderr })).toBe(2)
    expect(a.lines.join('\n')).toContain('invalid --port value "abc"')
    const b = capture()
    expect(await main(['start', '--help'], { stderr: b.stderr })).toBe(0)
    expect(b.lines.join('\n')).toContain('opendeploy start [--port <n>] [--no-open]')
  })

  it('exits 2 with the supported list for an unknown client and calls no handler', async () => {
    let called = false
    const { lines, stderr } = capture()
    const code = await main(['mcp', 'config', '--client', 'emacs'], {
      handlers: { mcpConfig: async () => ((called = true), 0) },
      stderr,
    })
    expect(code).toBe(2)
    expect(called).toBe(false)
    expect(lines.join('\n')).toContain(MCP_CLIENTS.join(', '))
  })

  it('prints usage on stderr and exits 2 for no arguments, 0 for --help', async () => {
    const a = capture()
    expect(await main([], { stderr: a.stderr })).toBe(2)
    expect(a.lines.join('\n')).toContain('Usage:')
    const b = capture()
    expect(await main(['--help'], { stderr: b.stderr })).toBe(0)
    expect(b.lines.join('\n')).toContain('opendeploy mcp token rotate')
  })

  it('exits 1 when a handler is not wired in', async () => {
    const { lines, stderr } = capture()
    const handlers = { mcpConfig: undefined }
    expect(await main(['mcp', 'config', '--client', 'generic'], { handlers, stderr })).toBe(1)
    expect(lines.join('\n')).toContain('not available')
  })

  it('exits 1 and reports the message when a handler throws', async () => {
    const { lines, stderr } = capture()
    const code = await main(['mcp'], {
      handlers: {
        mcp: async () => {
          throw new Error('boom')
        },
      },
      stderr,
    })
    expect(code).toBe(1)
    expect(lines.join('\n')).toContain('boom')
  })
})

import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import * as nodeFs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parse } from 'jsonc-parser/lib/esm/main.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DEFAULT_HANDLERS } from './main'
import { buildClientConfig, type ClientConfig, type ConfigContext } from './mcp-config'
import { applyEntry, backupStamp, runMcpInstall, type InstallFs, type McpInstallCommand } from './mcp-install'

const ENTRY = { command: '/usr/bin/node', args: ['/opt/od/bin/opendeploy.mjs', 'mcp'], env: { A: 'b' } }
const INPUT = { type: 'promptString', id: 'opendeploy-token', description: 'OpenDeployer MCP token', password: true }

describe('applyEntry', () => {
  it('creates a document from blank text', () => {
    const out = applyEntry('', 'mcpServers', ENTRY)
    expect(JSON.parse(out)).toEqual({ mcpServers: { opendeploy: ENTRY } })
    expect(out.endsWith('\n')).toBe(true)
  })

  it('keeps comments, trailing commas, and other servers byte for byte', () => {
    const before = '{\n  // my servers\n  "mcpServers": {\n    "other": { "command": "x", },\n  },\n  "theme": 1\n}\n'
    const out = applyEntry(before, 'mcpServers', ENTRY)
    expect(out.startsWith('{\n  // my servers\n  "mcpServers": {\n    "other": { "command": "x", },')).toBe(true)
    expect(out.endsWith('  },\n  "theme": 1\n}\n')).toBe(true)
    expect(parse(out, [], { allowTrailingComma: true })).toEqual({
      mcpServers: { other: { command: 'x' }, opendeploy: ENTRY },
      theme: 1,
    })
  })

  it('replaces an existing opendeploy entry and is idempotent', () => {
    const before = '{ "mcpServers": { "opendeploy": { "command": "old" }, "b": {} } }'
    const once = applyEntry(before, 'mcpServers', ENTRY)
    expect(parse(once)).toEqual({ mcpServers: { opendeploy: ENTRY, b: {} } })
    expect(applyEntry(once, 'mcpServers', ENTRY)).toBe(once)
  })

  it('adds the VS Code input only when its id is absent', () => {
    const added = applyEntry('{ "inputs": [{ "id": "x" }] }', 'servers', ENTRY, [INPUT])
    expect(parse(added)).toEqual({ inputs: [{ id: 'x' }, INPUT], servers: { opendeploy: ENTRY } })

    const present = '{ "inputs": [{ "id": "opendeploy-token", "type": "promptString" }] }'
    expect(parse(applyEntry(present, 'servers', ENTRY, [INPUT])).inputs).toEqual([
      { id: 'opendeploy-token', type: 'promptString' },
    ])
  })

  it('throws when the servers key is not an object', () => {
    expect(() => applyEntry('{ "mcpServers": 3 }', 'mcpServers', ENTRY)).toThrow()
  })
})

describe('backupStamp', () => {
  it('formats local time as YYYYMMDDHHmmss', () => {
    expect(backupStamp(new Date(2026, 0, 2, 3, 4, 5))).toBe('20260102030405')
  })
})

describe('runMcpInstall', () => {
  let root: string
  let ctx: ConfigContext

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'od-install-'))
    ctx = {
      nodePath: process.execPath,
      entryPath: path.join(root, 'bin', 'opendeploy.mjs'),
      dataDir: path.join(root, 'data'),
      orgSource: 'sample',
      httpUrl: 'http://127.0.0.1:3000/mcp',
      platform: process.platform,
      home: path.join(root, 'home'),
      cwd: path.join(root, 'repo'),
      appData: path.join(root, 'appdata'),
    }
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const NOW = new Date(2026, 0, 2, 3, 4, 5)

  function run(cmd: Partial<McpInstallCommand>, extra: { tty?: boolean; answer?: string; fs?: InstallFs } = {}) {
    const out: string[] = []
    const err: string[] = []
    const questions: string[] = []
    const result = runMcpInstall(
      { client: 'cursor', scope: 'user', http: false, yes: false, ...cmd },
      {
        context: () => ctx,
        fs: extra.fs,
        now: () => NOW,
        stdout: (t) => void out.push(t),
        stderr: (t) => void err.push(t),
        isTTY: () => extra.tty ?? false,
        prompt: async (q) => (questions.push(q), extra.answer ?? ''),
      },
    )
    return result.then((code) => ({ code, out: out.join(''), err: err.join(''), questions }))
  }

  const cursorFile = () => path.join(ctx.home, '.cursor', 'mcp.json')
  const config = (client: 'cursor' | 'vscode' = 'cursor', http = false) =>
    buildClientConfig(client, ctx, { http }) as ClientConfig

  it('creates a missing file with its folders and no backup, then reports up to date', async () => {
    const first = await run({ yes: true })
    expect(first.code).toBe(0)
    expect(JSON.parse(await readFile(cursorFile(), 'utf8'))).toEqual(config().document)
    expect(first.out).toContain('(will be created)')
    expect(await readdir(path.dirname(cursorFile()))).toEqual(['mcp.json'])

    const second = await run({ yes: true })
    expect(second.code).toBe(0)
    expect(second.out).toContain('already up to date')
    expect(await readdir(path.dirname(cursorFile()))).toEqual(['mcp.json'])
  })

  it('asks, backs up, and changes only the opendeploy entry', async () => {
    const before = '{\n  // keep\n  "mcpServers": { "other": { "url": "x" }, },\n}\n'
    await mkdir(path.dirname(cursorFile()), { recursive: true })
    await writeFile(cursorFile(), before)

    const r = await run({}, { tty: true, answer: 'y' })
    expect(r.code).toBe(0)
    expect(r.questions).toEqual(['Write this change? [y/N] '])
    const backup = `${cursorFile()}.opendeploy-backup-20260102030405`
    expect(await readFile(backup, 'utf8')).toBe(before)
    const after = await readFile(cursorFile(), 'utf8')
    expect(after).toBe(applyEntry(before, 'mcpServers', config().entry))
    expect(after).toContain('// keep')
  })

  it('shows the old and new entry when replacing, and writes nothing when declined', async () => {
    const before = JSON.stringify({ mcpServers: { opendeploy: { command: 'old' } } })
    await mkdir(path.dirname(cursorFile()), { recursive: true })
    await writeFile(cursorFile(), before)

    const r = await run({}, { tty: true, answer: 'n' })
    expect(r.code).toBe(1)
    expect(r.out).toContain('Current "mcpServers.opendeploy" entry')
    expect(r.out).toContain('"command": "old"')
    expect(r.out).toContain('New "mcpServers.opendeploy" entry')
    expect(await readFile(cursorFile(), 'utf8')).toBe(before)
    expect(await readdir(path.dirname(cursorFile()))).toEqual(['mcp.json'])
  })

  it('leaves a commented file with the same entry byte for byte unchanged and makes no backup', async () => {
    const before = applyEntry('{\n  // keep\n  "mcpServers": { "other": { "url": "x" }, },\n}\n', 'mcpServers', config().entry)
    await mkdir(path.dirname(cursorFile()), { recursive: true })
    await writeFile(cursorFile(), before)

    const r = await run({}, { tty: true, answer: 'y' })
    expect(r.code).toBe(0)
    expect(r.out).toContain('already up to date')
    expect(r.questions).toEqual([])
    expect(await readFile(cursorFile(), 'utf8')).toBe(before)
    expect(await readdir(path.dirname(cursorFile()))).toEqual(['mcp.json'])
  })

  it('replaces a changed entry after a backup and keeps the other servers', async () => {
    const before = '{\n  "mcpServers": {\n    "other": { "url": "x" },\n    "opendeploy": { "command": "old" }\n  }\n}\n'
    await mkdir(path.dirname(cursorFile()), { recursive: true })
    await writeFile(cursorFile(), before)

    const r = await run({ yes: true })
    expect(r.code).toBe(0)
    const backup = `${cursorFile()}.opendeploy-backup-20260102030405`
    expect(r.out).toContain(`Backup: ${backup}`)
    expect(await readFile(backup, 'utf8')).toBe(before)
    expect(JSON.parse(await readFile(cursorFile(), 'utf8'))).toEqual({
      mcpServers: { other: { url: 'x' }, opendeploy: config().entry },
    })
    expect((await readdir(path.dirname(cursorFile()))).sort()).toEqual(
      ['mcp.json', 'mcp.json.opendeploy-backup-20260102030405'].sort(),
    )
  })

  it('refuses without a terminal and without --yes', async () => {
    const r = await run({}, { tty: false })
    expect(r.code).toBe(2)
    expect(r.err).toContain('--yes')
    expect(r.questions).toEqual([])
    await expect(readFile(cursorFile(), 'utf8')).rejects.toThrow()
  })

  it('leaves an unparseable file alone and prints the snippet and the path', async () => {
    await mkdir(path.dirname(cursorFile()), { recursive: true })
    await writeFile(cursorFile(), '{ "mcpServers": ')
    const r = await run({ yes: true })
    expect(r.code).toBe(2)
    expect(JSON.parse(r.out)).toEqual(config().document)
    expect(r.err).toContain(cursorFile())
    expect(await readFile(cursorFile(), 'utf8')).toBe('{ "mcpServers": ')
    expect(await readdir(path.dirname(cursorFile()))).toEqual(['mcp.json'])
  })

  it('restores the backup when the written file does not match', async () => {
    const before = '{ "mcpServers": { "other": {} } }'
    await mkdir(path.dirname(cursorFile()), { recursive: true })
    await writeFile(cursorFile(), before)
    // Writes the temporary file with a server dropped, as a faulty disk or editor might.
    const faulty: InstallFs = {
      ...nodeFs,
      writeFile: (file, data, enc) => nodeFs.writeFile(file, data.replace('"other"', '"renamed"'), enc),
    }
    const r = await run({ yes: true }, { fs: faulty })
    expect(r.code).toBe(1)
    expect(r.err).toContain('restored')
    expect(await readFile(cursorFile(), 'utf8')).toBe(before)
  })

  it('adds the VS Code input for HTTP in the workspace file', async () => {
    const r = await run({ client: 'vscode', scope: 'project', http: true, yes: true })
    expect(r.code).toBe(0)
    const file = path.join(ctx.cwd, '.vscode', 'mcp.json')
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(config('vscode', true).document)
    expect((await run({ client: 'vscode', scope: 'project', http: true, yes: true })).out).toContain(
      'already up to date',
    )
  })

  it('prints the claude mcp add-json command for Claude Code user scope', async () => {
    const r = await run({ client: 'claude-code', scope: 'user', yes: true })
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/^claude mcp add-json --scope user opendeploy '\{.*\}'\n$/)
    expect(await readdir(root)).toEqual([])
  })

  it('prints the snippet when the client has no file for the scope', async () => {
    const r = await run({ client: 'vscode', scope: 'user', yes: true })
    expect(r.code).toBe(2)
    expect(JSON.parse(r.out)).toEqual(config('vscode').document)
    expect(r.err).toContain('--scope project')
    expect(await readdir(root)).toEqual([])
  })

  it('exits 2 for Claude Desktop with --http', async () => {
    const r = await run({ client: 'claude-desktop', http: true, yes: true })
    expect(r.code).toBe(2)
    expect(r.err).toContain('stdio')
  })

  it('is wired into main', () => {
    expect(DEFAULT_HANDLERS.mcpInstall).toBeTypeOf('function')
  })
})

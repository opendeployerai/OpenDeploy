// Property 48: Installing a client entry changes only that entry, is idempotent,
// and leaves unparsable files alone.
// **Validates: Requirements 5.6, 5.7, 5.8**
//
// Documents are generated as a tree and rendered to JSON-with-comments text
// with a seeded layout: line and block comments (each carrying a unique
// marker), trailing commas, inline and multi-line containers, two-space,
// four-space, one-space or tab indentation, LF or CRLF, and unicode, quotes,
// backslashes and comment-like sequences inside strings. The checks compare
// bytes, not just parses: everything outside the edited span must be kept.

import { constants as fsConstants } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import fc from 'fast-check'
import { findNodeAtLocation, parse, parseTree, type ParseError } from 'jsonc-parser/lib/esm/main.js'
import { describe, expect, it } from 'vitest'

import { buildClientConfig, SERVER_NAME, type ConfigContext } from './mcp-config'
import { applyEntry, runMcpInstall, type InstallFs } from './mcp-install'

const RUNS = 150
const PARSE_OPTIONS = { allowTrailingComma: true, disallowComments: false } as const

// ---------------------------------------------------------------------------
// Generated JSON values. Objects keep their members as ordered pairs so the
// renderer controls key order.

type J = null | boolean | number | string | J[] | { pairs: [string, J][] }

const STRING_CHARS = [
  'a', 'b', 'Z', '0', ' ', '-', '_', '.', ':', ',', '"', '\\', '/', '*', '{', '}', '[', ']',
  '\n', '\t', 'é', 'ß', '日', '本', '\u0301', '🚀', 'Ω', '\u2028',
]
const strArb = fc
  .array(fc.constantFrom(...STRING_CHARS, '//', '/*', '*/'), { maxLength: 8 })
  .map((cs) => cs.join(''))
const keyArb = strArb.filter((k) => k !== '__proto__')

const numArb = fc.oneof(
  fc.integer({ min: -100000, max: 100000 }),
  fc.double({ noNaN: true, noDefaultInfinity: true, min: -1e6, max: 1e6 }).filter((n) => !Object.is(n, -0)),
)

function pairsArb(valueArb: fc.Arbitrary<J>, max: number, exclude: string[] = []): fc.Arbitrary<[string, J][]> {
  return fc
    .uniqueArray(keyArb.filter((k) => !exclude.includes(k)), { maxLength: max })
    .chain((keys) => fc.tuple(...keys.map((k) => valueArb.map((v) => [k, v] as [string, J]))))
    .map((pairs) => pairs as [string, J][])
}

const { value: valueArb } = fc.letrec<{ value: J }>((tie) => ({
  value: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.constant(null),
    fc.boolean(),
    numArb,
    strArb,
    fc.array(tie('value'), { maxLength: 3 }),
    fc
      .uniqueArray(keyArb, { maxLength: 3 })
      .chain((keys) => fc.tuple(...keys.map((k) => tie('value').map((v) => [k, v] as [string, J]))))
      .map((pairs) => ({ pairs: pairs as [string, J][] })),
  ),
}))

const objectArb: fc.Arbitrary<{ pairs: [string, J][] }> = pairsArb(valueArb, 4).map((pairs) => ({ pairs }))

function fromPlain(v: unknown): J {
  if (v === null || typeof v !== 'object') return v as J
  if (Array.isArray(v)) return v.map(fromPlain)
  return { pairs: Object.entries(v).map(([k, x]) => [k, fromPlain(x)]) }
}

function toPlain(v: J): unknown {
  if (v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map(toPlain)
  return Object.fromEntries(v.pairs.map(([k, x]) => [k, toPlain(x)]))
}

// ---------------------------------------------------------------------------
// Rendering with a seeded layout.

type Layout = { unit: string; eol: string }

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const COMMENT_CHARS = ['x', 'Y', ' ', '"', '{', '}', ',', '/', '*', 'é', '日', '🚀', '\t']

class Renderer {
  readonly comments: string[] = []
  private rng: () => number

  constructor(
    seed: number,
    readonly layout: Layout,
  ) {
    this.rng = mulberry32(seed)
  }

  private chance(p: number): boolean {
    return this.rng() < p
  }

  private body(): string {
    let s = ''
    const n = Math.floor(this.rng() * 6)
    for (let i = 0; i < n; i++) s += COMMENT_CHARS[Math.floor(this.rng() * COMMENT_CHARS.length)]
    return s.replaceAll('*/', '* /')
  }

  lineComment(): string {
    const c = `// c${this.comments.length}#${this.body()}`
    this.comments.push(c)
    return c
  }

  blockComment(): string {
    const multi = this.chance(0.2) ? `${this.layout.eol} * ${this.body()}` : ''
    const c = `/* c${this.comments.length}#${this.body()}${multi} */`
    this.comments.push(c)
    return c
  }

  private colon(): string {
    const r = this.rng()
    return r < 0.7 ? ': ' : r < 0.85 ? ':' : ' : '
  }

  /**
   * Renders `v` whose line starts with `indent`. `commentsOk` is false inside
   * the existing opendeploy value, whose bytes are replaced anyway.
   */
  value(v: J, indent: string, inlineOnly = false, commentsOk = true): string {
    if (v === null || typeof v !== 'object') return JSON.stringify(v)
    const items: [string | null, J][] = Array.isArray(v) ? v.map((x) => [null, x]) : v.pairs
    const [open, close] = Array.isArray(v) ? ['[', ']'] : ['{', '}']
    const { eol, unit } = this.layout
    const inner = indent + unit
    const multiline = !inlineOnly && this.chance(0.7)
    const trailing = this.chance(0.3)
    const head = (k: string | null) => (k === null ? '' : JSON.stringify(k) + this.colon())

    if (items.length === 0) {
      if (commentsOk && this.chance(0.2)) {
        return multiline
          ? `${open}${eol}${inner}${this.lineComment()}${eol}${indent}${close}`
          : `${open} ${this.blockComment()} ${close}`
      }
      return this.chance(0.5) ? `${open}${close}` : multiline ? `${open}${eol}${indent}${close}` : `${open} ${close}`
    }

    if (!multiline) {
      const parts = items.map(([k, x]) => {
        const pre = commentsOk && this.chance(0.15) ? `${this.blockComment()} ` : ''
        return pre + head(k) + this.value(x, indent, true, commentsOk)
      })
      const pad = this.chance(0.5) ? ' ' : ''
      return `${open}${pad}${parts.join(this.chance(0.8) ? ', ' : ',')}${trailing ? ',' : ''}${pad}${close}`
    }

    let out = open
    items.forEach(([k, x], i) => {
      out += eol + inner
      if (commentsOk && this.chance(0.15)) out += this.lineComment() + eol + inner
      if (commentsOk && this.chance(0.1)) out += this.blockComment() + ' '
      out += head(k) + this.value(x, inner, false, commentsOk)
      if (i < items.length - 1 || trailing) out += ','
      if (commentsOk && this.chance(0.15)) out += ' ' + (this.chance(0.5) ? this.lineComment() : this.blockComment())
    })
    if (commentsOk && this.chance(0.1)) out += eol + inner + this.lineComment()
    return out + eol + indent + close
  }

  /** The root object; the opendeploy value, if any, is rendered without comments. */
  document(members: [string, J | { raw: (indent: string) => string }][]): string {
    const { eol, unit } = this.layout
    let out = ''
    if (this.chance(0.3)) out += this.lineComment() + eol
    const trailing = this.chance(0.3)
    const inline = this.chance(0.1)
    if (inline) {
      out += '{ ' + members.map(([k, v]) => `${JSON.stringify(k)}: ${render(this, v, '', true)}`).join(', ') + ' }'
    } else {
      out += '{'
      members.forEach(([k, v], i) => {
        out += eol + unit
        if (this.chance(0.2)) out += this.lineComment() + eol + unit
        out += JSON.stringify(k) + this.colon() + render(this, v, unit, false)
        if (i < members.length - 1 || trailing) out += ','
      })
      if (members.length > 0 || this.chance(0.5)) out += eol
      out += '}'
    }
    if (this.chance(0.3)) out += eol + this.blockComment()
    if (this.chance(0.7)) out += eol
    return out
  }
}

function render(r: Renderer, v: J | { raw: (indent: string) => string }, indent: string, inlineOnly: boolean): string {
  if (v !== null && typeof v === 'object' && 'raw' in v) return v.raw(indent)
  return r.value(v as J, indent, inlineOnly)
}

// ---------------------------------------------------------------------------
// Generated documents.

type Doc = {
  text: string
  comments: string[]
  serversKey: string
}

type DocShape = {
  seed: number
  layout: Layout
  others: [string, J][]
  /** Other servers, or null when the servers key is absent. */
  servers: [string, J][] | null
  /** Position of an existing opendeploy entry among the servers, and its value. */
  existing: { at: number; value: J } | null
  /** The `inputs` member: an array of input objects, or absent. */
  inputs: J | null
}

const layoutArb: fc.Arbitrary<Layout> = fc.record({
  unit: fc.constantFrom('  ', '    ', '\t', ' '),
  eol: fc.constantFrom('\n', '\r\n'),
})

const INPUT_IDS = ['opendeploy-token', 'other-token', 'api-key', '秘密']

const inputArb: fc.Arbitrary<{ pairs: [string, J][] }> = fc
  .tuple(fc.constantFrom(...INPUT_IDS), fc.constantFrom('promptString', 'pickString'), strArb, fc.boolean())
  .map(([id, type, description, password]) => ({
    pairs: [
      ['type', type],
      ['id', id],
      ['description', description],
      ['password', password],
    ],
  }))

function shapeArb(serversKey: string, entry: fc.Arbitrary<J>, withInputs: boolean): fc.Arbitrary<DocShape> {
  return fc.record({
    seed: fc.integer(),
    layout: layoutArb,
    others: pairsArb(valueArb, 3, [serversKey, 'inputs']),
    servers: fc.option(pairsArb(objectArb, 4, [SERVER_NAME]), { freq: 6 }),
    existing: fc.option(
      fc.record({ at: fc.nat(), value: fc.oneof({ weight: 3, arbitrary: objectArb }, valueArb, entry) }),
      { freq: 2 },
    ),
    inputs: withInputs
      ? fc.option(
          fc.oneof(
            { weight: 5, arbitrary: fc.uniqueArray(inputArb, { maxLength: 3, selector: (i) => i.pairs[1][1] }) },
            { weight: 1, arbitrary: strArb },
          ),
          { freq: 2 },
        )
      : fc.constant(null),
  })
}

function renderDoc(shape: DocShape, serversKey: string): Doc {
  const r = new Renderer(shape.seed, shape.layout)
  const members: [string, J | { raw: (indent: string) => string }][] = [...shape.others]
  if (shape.inputs !== null) members.splice(shape.seed % (members.length + 1), 0, ['inputs', shape.inputs])
  if (shape.servers !== null) {
    const servers: [string, J][] = [...shape.servers]
    const existing = shape.existing
    // The opendeploy value is rendered by the same renderer but without comments.
    const raw = (indent: string): string => {
      if (existing === null) return r.value({ pairs: servers }, indent)
      // Render with a marker string in the entry's place, then substitute the
      // comment-free value. The marker's characters are not in STRING_CHARS.
      const markerValue = 'OPENDEPLOY_MARKER_QX'
      const marker = JSON.stringify(markerValue)
      const withEntry: [string, J][] = [...servers]
      withEntry.splice(existing.at % (servers.length + 1), 0, [SERVER_NAME, markerValue])
      const text = r.value({ pairs: withEntry }, indent)
      const start = text.indexOf(marker)
      const lineStart = Math.max(text.lastIndexOf('\n', start) + 1, 0)
      const valueIndent = /^[ \t]*/.exec(text.slice(lineStart))![0]
      return text.slice(0, start) + r.value(existing.value, valueIndent, false, false) + text.slice(start + marker.length)
    }
    members.splice(shape.seed % (members.length + 1), 0, [serversKey, { raw }])
  }
  return { text: r.document(members), comments: r.comments, serversKey }
}

const entryArb: fc.Arbitrary<J> = fc.oneof(
  objectArb,
  fc
    .tuple(strArb, fc.array(strArb, { maxLength: 3 }), pairsArb(strArb, 3))
    .map(([command, args, env]) => ({
      pairs: [
        ['command', command],
        ['args', args],
        ['env', { pairs: env }],
      ] as [string, J][],
    })),
)

// ---------------------------------------------------------------------------
// Helpers for the checks.

type Obj = Record<string, unknown>

function parseStrict(text: string): unknown {
  const errors: ParseError[] = []
  const value: unknown = parse(text, errors, PARSE_OPTIONS)
  expect(errors, `parse errors in:\n${text}`).toEqual([])
  return value
}

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** The document with `<serversKey>.opendeploy` (and, optionally, `inputs`) taken out. */
function withoutEntry(doc: Obj, serversKey: string, dropInputs = false): Obj {
  const copy = structuredClone(doc)
  if (isObj(copy[serversKey])) delete (copy[serversKey] as Obj)[SERVER_NAME]
  if (dropInputs) delete copy.inputs
  return copy
}

/**
 * Every byte outside the edit is kept: a replaced opendeploy value may change
 * only inside its own span; an added entry may change only whitespace inside
 * the container it goes into.
 */
function expectOnlyEntryChanged(before: string, after: string, serversKey: string): void {
  const root = parseTree(before, [], PARSE_OPTIONS)!
  const existing = findNodeAtLocation(root, [serversKey, SERVER_NAME])
  if (existing) {
    const head = before.slice(0, existing.offset)
    const tail = before.slice(existing.offset + existing.length)
    expect(after.startsWith(head), 'bytes before the replaced value changed').toBe(true)
    expect(after.endsWith(tail), 'bytes after the replaced value changed').toBe(true)
    expect(after.length).toBeGreaterThanOrEqual(head.length + tail.length)
    return
  }
  const container = findNodeAtLocation(root, [serversKey]) ?? root
  const start = container.offset + 1
  const end = container.offset + container.length - 1
  const head = before.slice(0, start)
  const tail = before.slice(end)
  expect(after.startsWith(head), 'bytes before the container changed').toBe(true)
  expect(after.endsWith(tail), 'bytes after the container changed').toBe(true)
  const innerBefore = before.slice(start, end)
  const innerAfter = after.slice(start, after.length - tail.length)
  let p = 0
  while (p < innerBefore.length && p < innerAfter.length && innerBefore[p] === innerAfter[p]) p++
  let s = 0
  while (
    s < innerBefore.length - p &&
    s < innerAfter.length - p &&
    innerBefore[innerBefore.length - 1 - s] === innerAfter[innerAfter.length - 1 - s]
  ) {
    s++
  }
  const removed = innerBefore.slice(p, innerBefore.length - s)
  expect(removed, 'only whitespace may be replaced inside the container').toMatch(/^\s*$/)
}

function expectCommentsKept(after: string, comments: string[]): void {
  for (const c of comments) expect(after.includes(c), `comment lost: ${c}`).toBe(true)
}

// ---------------------------------------------------------------------------
// In-memory file system and context for runMcpInstall.

function memoryFs(files: Map<string, string>): InstallFs {
  const notFound = (file: string) => Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' })
  return {
    async readFile(file) {
      const text = files.get(file)
      if (text === undefined) throw notFound(file)
      return text
    },
    async writeFile(file, data) {
      files.set(file, data)
    },
    async rename(from, to) {
      const text = files.get(from)
      if (text === undefined) throw notFound(from)
      files.delete(from)
      files.set(to, text)
    },
    async copyFile(from, to, mode) {
      const text = files.get(from)
      if (text === undefined) throw notFound(from)
      if (mode !== undefined && (mode & fsConstants.COPYFILE_EXCL) !== 0 && files.has(to)) {
        throw Object.assign(new Error(`EEXIST: ${to}`), { code: 'EEXIST' })
      }
      files.set(to, text)
    },
    async mkdir() {
      return undefined
    },
    async rm(file) {
      files.delete(file)
    },
  }
}

const ROOT = path.resolve(os.tmpdir(), 'opendeploy-mcp-install-property')

function context(nodeName: string): ConfigContext {
  return {
    nodePath: path.join(ROOT, nodeName, 'node'),
    entryPath: path.join(ROOT, 'bin', 'opendeploy.mjs'),
    dataDir: path.join(ROOT, 'data'),
    orgSource: 'sample',
    httpUrl: 'http://127.0.0.1:3000/mcp',
    platform: process.platform,
    home: path.join(ROOT, 'home'),
    cwd: path.join(ROOT, 'project'),
    appData: path.join(ROOT, 'appdata'),
  }
}

type Run = { code: number; stdout: string; stderr: string }

async function install(
  files: Map<string, string>,
  client: InstallClient,
  http: boolean,
  ctx: ConfigContext,
): Promise<Run> {
  let stdout = ''
  let stderr = ''
  const code = await runMcpInstall(
    { client, scope: 'project', http, yes: true },
    {
      context: () => ctx,
      fs: memoryFs(files),
      now: () => new Date(2025, 0, 2, 3, 4, 5),
      stdout: (t) => void (stdout += t),
      stderr: (t) => void (stderr += t),
      isTTY: () => false,
      prompt: async () => 'n',
    },
  )
  return { code, stdout, stderr }
}

function corrupt(text: string, op: number, at: number, ch: string): string {
  const i = at % (text.length + 1)
  switch (op) {
    case 0:
      return text.slice(0, i) // truncate
    case 1:
      return text.slice(0, i) + ch + text.slice(i) // insert
    case 2:
      return text.slice(0, i) + text.slice(i + 1) // delete
    default:
      return text.slice(0, i) + ch + text.slice(i + 1) // replace
  }
}

/** A servers key, a new entry, and a document that may already hold that entry. */
function caseArb(withInputs: boolean) {
  return fc
    .tuple(fc.constantFrom('mcpServers', 'servers'), entryArb)
    .chain(([serversKey, entryJ]) =>
      shapeArb(serversKey, fc.constant(entryJ), withInputs).map((shape) => ({ serversKey, entryJ, shape })),
    )
}

type InstallClient = 'cursor' | 'vscode'

/** A client and transport, its configuration, and a document for its file. */
function installCaseArb(nodeName: fc.Arbitrary<string>, withInputs: boolean) {
  return fc
    .tuple(fc.constantFrom<InstallClient>('cursor', 'vscode'), fc.boolean(), nodeName)
    .chain(([client, http, name]) => {
      const ctx = context(name)
      const config = buildClientConfig(client, ctx, { http })
      if ('error' in config) throw new Error(config.error)
      return shapeArb(config.serversKey, fc.constant(fromPlain(config.entry)), withInputs && client === 'vscode').map(
        (shape) => ({ client, http, ctx, config, shape }),
      )
    })
}

// ---------------------------------------------------------------------------

describe('Property 48: installing a client entry', () => {
  it('changes only the opendeploy entry, keeps every other byte and comment, and is idempotent', () => {
    fc.assert(
      fc.property(caseArb(false), ({ serversKey, entryJ, shape }) => {
        const entry = toPlain(entryJ) as Obj
        const doc = renderDoc(shape, serversKey)
        const before = parseStrict(doc.text) as Obj
        const after = applyEntry(doc.text, serversKey, entry)

        // (a) the result parses and holds the new entry.
        const parsed = parseStrict(after)
        expect(isObj(parsed)).toBe(true)
        expect((parsed as Obj)[serversKey]).toSatisfy(isObj)
        expect(((parsed as Obj)[serversKey] as Obj)[SERVER_NAME]).toStrictEqual(entry)

        // (b) the rest parses the same, keeps its bytes and its comments.
        const rest = withoutEntry(parsed as Obj, serversKey)
        if (shape.servers === null && Object.keys(rest[serversKey] as Obj).length === 0) delete rest[serversKey]
        expect(isDeepStrictEqual(rest, withoutEntry(before, serversKey))).toBe(true)
        expectOnlyEntryChanged(doc.text, after, serversKey)
        expectCommentsKept(after, doc.comments)

        // (c) applying it again changes nothing.
        expect(applyEntry(after, serversKey, entry)).toBe(after)
      }),
      { numRuns: RUNS },
    )
  })

  it('appends inputs only when no input with the same id is there', () => {
    fc.assert(
      fc.property(
        caseArb(true),
        fc.uniqueArray(inputArb, { minLength: 1, maxLength: 3, selector: (i) => i.pairs[1][1] }),
        ({ serversKey, entryJ, shape }, inputsJ) => {
          const entry = toPlain(entryJ) as Obj
          const inputs = inputsJ.map((i) => toPlain(i) as Obj)
          const doc = renderDoc(shape, serversKey)
          const before = parseStrict(doc.text) as Obj
          const after = applyEntry(doc.text, serversKey, entry, inputs)
          const parsed = parseStrict(after) as Obj

          expect((parsed[serversKey] as Obj)[SERVER_NAME]).toStrictEqual(entry)
          if (before.inputs === undefined) {
            expect(parsed.inputs).toStrictEqual(inputs)
          } else if (Array.isArray(before.inputs)) {
            const ids = new Set(before.inputs.map((i) => (isObj(i) ? i.id : undefined)))
            expect(parsed.inputs).toStrictEqual([...before.inputs, ...inputs.filter((i) => !ids.has(i.id))])
          } else {
            // A non-array `inputs` belongs to the user and is left alone.
            expect(parsed.inputs).toStrictEqual(before.inputs)
          }

          const rest = withoutEntry(parsed, serversKey, true)
          if (shape.servers === null && Object.keys(rest[serversKey] as Obj).length === 0) delete rest[serversKey]
          expect(isDeepStrictEqual(rest, withoutEntry(before, serversKey, true))).toBe(true)
          expectCommentsKept(after, doc.comments)
          expect(applyEntry(after, serversKey, entry, inputs)).toBe(after)
        },
      ),
      { numRuns: RUNS },
    )
  })

  it('writes the applied text with a backup, then reports the file up to date', async () => {
    await fc.assert(
      fc.asyncProperty(
        installCaseArb(fc.constantFrom('node-a', 'nöde b', '日本'), true),
        async ({ client, http, ctx, config, shape }) => {
          const target = config.filePath('project')!
          const doc = renderDoc(shape, config.serversKey)
          // runMcpInstall refuses an existing non-object servers value; the generator never makes one.
          const files = new Map([[target, doc.text]])
          const inputs = (config.document.inputs as Obj[] | undefined) ?? []
          const expected = applyEntry(doc.text, config.serversKey, config.entry, inputs)

          const first = await install(files, client, http, ctx)
          expect(first.code, first.stderr).toBe(0)
          expect(files.get(target)).toBe(expected)
          const backups = [...files.keys()].filter((f) => f !== target)
          if (expected === doc.text) {
            expect(backups).toEqual([])
          } else {
            expect(backups).toHaveLength(1)
            expect(files.get(backups[0])).toBe(doc.text)
          }

          const snapshot = new Map(files)
          const second = await install(files, client, http, ctx)
          expect(second.code).toBe(0)
          expect(second.stdout).toContain('is already up to date')
          expect(files).toEqual(snapshot)
        },
      ),
      { numRuns: RUNS },
    )
  })

  it('leaves an unparsable file byte-identical, writes no backup, and exits 2', async () => {
    await fc.assert(
      fc.asyncProperty(
        installCaseArb(fc.constant('node'), false),
        fc.array(
          fc.tuple(fc.integer({ min: 0, max: 3 }), fc.nat(), fc.constantFrom('{', '}', '[', ']', ',', ':', '"', '/', '*', 'x', '日')),
          { minLength: 1, maxLength: 3 },
        ),
        async ({ client, http, ctx, config, shape }, ops) => {
          const target = config.filePath('project')!
          let text = renderDoc(shape, config.serversKey).text
          for (const [op, at, ch] of ops) text = corrupt(text, op, at, ch)
          const errors: ParseError[] = []
          parse(text, errors, PARSE_OPTIONS)
          fc.pre(text.trim() !== '' && errors.length > 0)

          const files = new Map([[target, text]])
          const run = await install(files, client, http, ctx)
          expect(run.code).toBe(2)
          expect([...files.keys()]).toEqual([target])
          expect(files.get(target)).toBe(text)
          expect(run.stderr).toContain('The file was left unchanged')
        },
      ),
      { numRuns: RUNS },
    )
  })
})

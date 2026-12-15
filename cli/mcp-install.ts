// `opendeploy mcp install --client <name> [--scope user|project] [--http] [--yes]`
// (R5.5 to R5.8). Adds the `opendeploy` server entry to an MCP client's
// configuration file after the Local_User confirms, backs the file up first,
// and changes nothing else in it.
//
// The edit is located with `jsonc-parser`'s syntax tree and applied with its
// `applyEdits`, as one text insertion or one value replacement, so comments,
// trailing commas, formatting, and other servers keep their bytes (R5.6).
// `modify` is not used with `formattingOptions`: its formatter re-indents the
// whole lines around the edit, which rewrites the neighbouring server entry,
// and without them it writes the entry as one compact line. The inserted text
// follows the file's own indentation and line ending instead.
// `applyEntry` is pure, so it can be tested with generated documents.
//
// jsonc-parser is imported from its ESM build: its `main` is a UMD bundle whose
// internal `require` calls esbuild cannot follow, so the CLI bundle would break.

import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import * as nodeFs from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'
import { isDeepStrictEqual } from 'node:util'

import {
  applyEdits,
  findNodeAtLocation,
  parse,
  parseTree,
  printParseErrorCode,
  type Edit,
  type Node as JsonNode,
  type ParseError,
} from 'jsonc-parser/lib/esm/main.js'

import {
  buildClientConfig,
  configContextFromProcess,
  renderSnippet,
  SERVER_NAME,
  type ClientConfig,
  type ConfigContext,
  type ConfigScope,
  type McpClientName,
} from './mcp-config'

type JsonObject = Record<string, unknown>

const PARSE_OPTIONS = { allowTrailingComma: true, disallowComments: false } as const

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function inputId(value: unknown): unknown {
  return isObject(value) ? value.id : undefined
}

/**
 * The plain value of a syntax-tree node. `getNodeValue` builds objects with
 * `Object.create(null)`, which `isDeepStrictEqual` never treats as equal to an
 * ordinary object, so the node's own text is parsed instead; `parse` gives
 * ordinary objects, the same as the whole-file parse in `runMcpInstall`.
 */
function nodeValue(text: string, node: JsonNode): unknown {
  return parse(text.slice(node.offset, node.offset + node.length), [], PARSE_OPTIONS)
}

/** Whether an existing `opendeploy` value already is `entry`; shared by `applyEntry` and `runMcpInstall`. */
function sameEntry(current: unknown, entry: JsonObject): boolean {
  return isDeepStrictEqual(current, entry)
}

type Layout = { unit: string; eol: string }

/** The file's line ending and its smallest indentation step (two spaces when it has none). */
function detectLayout(text: string): Layout {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  let unit: string | null = null
  for (const match of text.matchAll(/^([ \t]+)["}\]]/gm)) {
    const ws = match[1]
    if (ws.startsWith('\t')) {
      unit = '\t'
      break
    }
    if (unit === null || ws.length < unit.length) unit = ws
  }
  return { unit: unit === null ? '  ' : unit.slice(0, 8), eol }
}

/** The whitespace that starts the line holding `offset`. */
function lineIndent(text: string, offset: number): string {
  let start = offset
  while (start > 0 && text[start - 1] !== '\n' && text[start - 1] !== '\r') start--
  return /^[ \t]*/.exec(text.slice(start))![0]
}

function sameLine(text: string, from: number, to: number): boolean {
  return !/[\r\n]/.test(text.slice(from, to))
}

/** `value` as indented JSON whose lines after the first start with `indent`. */
function pretty(value: unknown, indent: string, layout: Layout): string {
  return JSON.stringify(value, null, layout.unit).split('\n').join(layout.eol + indent)
}

function member(key: string, value: unknown, layout: Layout): (indent: string) => string {
  return (indent) => `${JSON.stringify(key)}: ${pretty(value, indent, layout)}`
}

/**
 * One insertion that adds a child at the end of an object or array node,
 * after its last child (before any trailing comma) or into an empty container.
 */
function appendChild(text: string, container: JsonNode, render: (indent: string) => string, layout: Layout): Edit {
  const children = container.children ?? []
  if (children.length > 0) {
    const last = children[children.length - 1]
    const end = last.offset + last.length
    if (!sameLine(text, container.offset, last.offset)) {
      const indent = lineIndent(text, last.offset)
      return { offset: end, length: 0, content: `,${layout.eol}${indent}${render(indent)}` }
    }
    return { offset: end, length: 0, content: `, ${render(lineIndent(text, container.offset))}` }
  }
  const outer = lineIndent(text, container.offset)
  const inner = outer + layout.unit
  const start = container.offset + 1
  const end = container.offset + container.length - 1
  if (text.slice(start, end).trim() === '') {
    return { offset: start, length: end - start, content: `${layout.eol}${inner}${render(inner)}${layout.eol}${outer}` }
  }
  // The empty container holds only comments; they stay after the new child.
  return { offset: start, length: 0, content: `${layout.eol}${inner}${render(inner)}` }
}

function rootNode(text: string): JsonNode {
  const root = parseTree(text, [], PARSE_OPTIONS)
  if (!root || root.type !== 'object') throw new Error('the file does not hold a JSON object')
  return root
}

function addInputs(text: string, inputs: readonly JsonObject[], layout: Layout): string {
  const node = findNodeAtLocation(rootNode(text), ['inputs'])
  if (!node) return applyEdits(text, [appendChild(text, rootNode(text), member('inputs', [...inputs], layout), layout)])
  // A non-array `inputs` belongs to the Local_User; it is left alone.
  if (node.type !== 'array') return text

  let out = text
  const ids = new Set((nodeValue(text, node) as unknown[]).map(inputId))
  for (const input of inputs) {
    if (ids.has(input.id)) continue
    const current = findNodeAtLocation(rootNode(out), ['inputs'])!
    out = applyEdits(out, [appendChild(out, current, (indent) => pretty(input, indent, layout), layout)])
    ids.add(input.id)
  }
  return out
}

function setServer(text: string, serversKey: string, entry: JsonObject, layout: Layout): string {
  const root = rootNode(text)
  const servers = findNodeAtLocation(root, [serversKey])
  if (!servers) {
    return applyEdits(text, [appendChild(text, root, member(serversKey, { [SERVER_NAME]: entry }, layout), layout)])
  }
  if (servers.type !== 'object') throw new Error(`"${serversKey}" is not an object`)

  const existing = findNodeAtLocation(root, [serversKey, SERVER_NAME])
  if (!existing) return applyEdits(text, [appendChild(text, servers, member(SERVER_NAME, entry, layout), layout)])
  if (sameEntry(nodeValue(text, existing), entry)) return text
  const indent = lineIndent(text, existing.parent?.offset ?? existing.offset)
  return applyEdits(text, [{ offset: existing.offset, length: existing.length, content: pretty(entry, indent, layout) }])
}

/**
 * Sets `<serversKey>.opendeploy` to `entry` and appends each of `inputs` to the
 * top-level `inputs` array unless an input with the same `id` is already there
 * (VS Code with HTTP). Every other byte of `text` is kept, and a document that
 * already holds the entry comes back unchanged. A blank `text` gives a new
 * document. Throws when the document's shape cannot take the entry (it is not
 * an object, or `<serversKey>` is not an object).
 */
export function applyEntry(
  text: string,
  serversKey: string,
  entry: JsonObject,
  inputs: readonly JsonObject[] = [],
): string {
  const layout = detectLayout(text)
  if (text.trim() === '') {
    const document: JsonObject = {}
    if (inputs.length > 0) document.inputs = [...inputs]
    document[serversKey] = { [SERVER_NAME]: entry }
    return `${pretty(document, '', layout)}${layout.eol}`
  }
  const withInputs = inputs.length > 0 ? addInputs(text, inputs, layout) : text
  return setServer(withInputs, serversKey, entry, layout)
}

/** The VS Code `inputs` entries the client needs, from the exported config. */
function inputsOf(config: ClientConfig): JsonObject[] {
  const own = (config as { inputs?: unknown }).inputs
  const list = Array.isArray(own) ? own : config.document.inputs
  return Array.isArray(list) ? list.filter(isObject) : []
}

function missingInputs(root: JsonObject, inputs: readonly JsonObject[]): JsonObject[] {
  const existing = root.inputs
  if (existing === undefined) return [...inputs]
  if (!Array.isArray(existing)) return []
  const ids = new Set(existing.map(inputId))
  return inputs.filter((input) => !ids.has(input.id))
}

function currentEntry(root: JsonObject, serversKey: string): unknown {
  const servers = root[serversKey]
  return isObject(servers) ? servers[SERVER_NAME] : undefined
}

/**
 * The written document, with the `opendeploy` entry and the added inputs taken
 * out, must equal the original document with its old `opendeploy` entry taken
 * out; and the new entry must be the one intended.
 */
function writtenMatches(
  original: JsonObject,
  writtenText: string,
  serversKey: string,
  entry: JsonObject,
  added: readonly JsonObject[],
): boolean {
  const errors: ParseError[] = []
  const after: unknown = parse(writtenText, errors, PARSE_OPTIONS)
  if (errors.length > 0 || !isObject(after)) return false
  if (!isDeepStrictEqual(currentEntry(after, serversKey), entry)) return false

  const stripped = structuredClone(after)
  const servers = stripped[serversKey] as JsonObject
  delete servers[SERVER_NAME]
  if (!(serversKey in original) && Object.keys(servers).length === 0) delete stripped[serversKey]

  if (added.length > 0) {
    if (!Array.isArray(stripped.inputs)) return false
    const addedIds = new Set(added.map((input) => input.id))
    for (const input of added) {
      const found = stripped.inputs.find((candidate) => inputId(candidate) === input.id)
      if (!isDeepStrictEqual(found, input)) return false
    }
    const rest = stripped.inputs.filter((candidate) => !addedIds.has(inputId(candidate)))
    if (original.inputs === undefined && rest.length === 0) delete stripped.inputs
    else stripped.inputs = rest
  }

  const base = structuredClone(original)
  if (isObject(base[serversKey])) delete (base[serversKey] as JsonObject)[SERVER_NAME]
  return isDeepStrictEqual(stripped, base)
}

/** `YYYYMMDDHHmmss` in local time. */
export function backupStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/** Quotes a value for a POSIX shell (and PowerShell) as one single-quoted word. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export type InstallFs = {
  readFile(file: string, encoding: 'utf8'): Promise<string>
  writeFile(file: string, data: string, encoding: 'utf8'): Promise<void>
  rename(from: string, to: string): Promise<void>
  copyFile(from: string, to: string, mode?: number): Promise<void>
  mkdir(dir: string, options: { recursive: true }): Promise<unknown>
  rm(file: string, options: { force: true }): Promise<void>
}

export type McpInstallCommand = {
  client: McpClientName
  scope: ConfigScope
  http: boolean
  yes: boolean
}

export type McpInstallDeps = {
  context?: () => ConfigContext
  fs?: InstallFs
  now?: () => Date
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  /** Whether a terminal can answer the confirmation question. */
  isTTY?: () => boolean
  /** Asks the question and returns the answer. */
  prompt?: (question: string) => Promise<string>
}

async function defaultPrompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return await rl.question(question)
  } finally {
    rl.close()
  }
}

function isNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

function isExists(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'EEXIST'
}

const QUESTION = 'Write this change? [y/N] '

export async function runMcpInstall(cmd: McpInstallCommand, deps: McpInstallDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => void process.stdout.write(text))
  const stderr = deps.stderr ?? ((text: string) => void process.stderr.write(text))
  const fs: InstallFs = deps.fs ?? nodeFs
  const now = deps.now ?? (() => new Date())
  const isTTY = deps.isTTY ?? (() => process.stdin.isTTY === true)
  const prompt = deps.prompt ?? defaultPrompt
  const ctx = (deps.context ?? (() => configContextFromProcess()))()

  const config = buildClientConfig(cmd.client, ctx, { http: cmd.http })
  if ('error' in config) {
    stderr(`${config.error}\n`)
    return 2
  }
  const { serversKey, entry } = config
  const inputs = inputsOf(config)
  const notes = () => {
    for (const note of config.notes) stderr(`${note}\n`)
  }

  const target = config.filePath(cmd.scope)
  if (target === null) {
    if (cmd.client === 'claude-code' && cmd.scope === 'user') {
      stdout(`claude mcp add-json --scope user ${SERVER_NAME} ${shellQuote(JSON.stringify(entry))}\n`)
      stderr(
        'Claude Code keeps user-scope servers in ~/.claude.json and rewrites that file itself, ' +
          'so OpenDeployer does not edit it. Run the command above to add the server, ' +
          'or run `opendeploy mcp install --client claude-code --scope project` to write .mcp.json.\n',
      )
      return 0
    }
    const other: ConfigScope = cmd.scope === 'user' ? 'project' : 'user'
    const otherPath = config.filePath(other)
    stdout(renderSnippet(config))
    stderr(
      `${cmd.client} has no ${cmd.scope}-scope configuration file that OpenDeployer can edit. ` +
        'Add the snippet above by hand.' +
        (otherPath ? ` Or run again with --scope ${other} to write ${otherPath}.` : '') +
        '\n',
    )
    notes()
    return 2
  }

  const manual = (reason: string): number => {
    stdout(renderSnippet(config))
    stderr(`${reason} The file was left unchanged. Add the snippet above to ${target} by hand.\n`)
    return 2
  }

  // 1. Read; an absent file is created.
  let text = ''
  let existed = true
  try {
    text = await fs.readFile(target, 'utf8')
  } catch (err) {
    if (!isNotFound(err)) throw err
    existed = false
  }

  // 2. Parse, allowing comments and trailing commas.
  let original: JsonObject = {}
  if (text.trim() !== '') {
    const errors: ParseError[] = []
    const parsed: unknown = parse(text, errors, PARSE_OPTIONS)
    if (errors.length > 0) {
      const first = errors[0]
      return manual(`Could not parse ${target}: ${printParseErrorCode(first.error)} at offset ${first.offset}.`)
    }
    if (!isObject(parsed)) return manual(`${target} does not hold a JSON object.`)
    original = parsed
  }

  // 3. Same settings as before: nothing to do.
  const current = currentEntry(original, serversKey)
  const added = missingInputs(original, inputs)
  if (sameEntry(current, entry) && added.length === 0) {
    stdout(`${target} is already up to date.\n`)
    return 0
  }

  let next: string
  try {
    next = applyEntry(text, serversKey, entry, inputs)
  } catch (err) {
    return manual(`Could not add the entry to ${target}: ${err instanceof Error ? err.message : String(err)}.`)
  }

  // 4. Show the change and ask.
  const show = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`
  stdout(`File: ${target}${existed ? '' : ' (will be created)'}\n`)
  if (current !== undefined) {
    stdout(`Current "${serversKey}.${SERVER_NAME}" entry:\n${show(current)}`)
    stdout(`New "${serversKey}.${SERVER_NAME}" entry:\n${show(entry)}`)
  } else {
    stdout(`Entry to add under "${serversKey}.${SERVER_NAME}":\n${show(entry)}`)
  }
  for (const input of added) stdout(`Input to add to "inputs":\n${show(input)}`)

  if (!cmd.yes) {
    if (!isTTY()) {
      stderr('No terminal is available to confirm the change. Run again with --yes to write it.\n')
      return 2
    }
    const answer = (await prompt(QUESTION)).trim()
    if (!/^y(es)?$/i.test(answer)) {
      stdout('Nothing was written.\n')
      return 1
    }
  }

  // 5. Back up the existing file next to it; never overwrite an earlier backup.
  const dir = path.dirname(target)
  let backup: string | null = null
  if (existed) {
    const stem = `${target}.opendeploy-backup-${backupStamp(now())}`
    for (let n = 1; backup === null; n++) {
      const candidate = n === 1 ? stem : `${stem}-${n}`
      try {
        await fs.copyFile(target, candidate, fsConstants.COPYFILE_EXCL)
        backup = candidate
      } catch (err) {
        if (!isExists(err) || n >= 100) throw err
      }
    }
    stdout(`Backup: ${backup}\n`)
  } else {
    await fs.mkdir(dir, { recursive: true })
  }

  // 6 and 7. Write a temporary file in the same folder, then rename it over the target.
  const tmp = path.join(dir, `.${path.basename(target)}.opendeploy-tmp-${randomBytes(4).toString('hex')}`)
  try {
    await fs.writeFile(tmp, next, 'utf8')
    await fs.rename(tmp, target)
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw err
  }

  // 8. Check the result; put the original back when it is not what was intended.
  let written: string | null = null
  try {
    written = await fs.readFile(target, 'utf8')
  } catch {
    written = null
  }
  if (written === null || !writtenMatches(original, written, serversKey, entry, added)) {
    if (backup !== null) await fs.copyFile(backup, target)
    else await fs.rm(target, { force: true })
    stdout(renderSnippet(config))
    stderr(
      `The written ${target} did not match the intended change, so ` +
        (backup !== null ? `the backup ${backup} was restored.` : 'the new file was removed.') +
        ' Add the snippet above by hand.\n',
    )
    return 1
  }

  stdout(`Wrote ${target}.\n`)
  notes()
  return 0
}

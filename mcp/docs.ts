// The README's MCP tool table and Error_Code table, rendered from the tool
// catalog and `ERROR_CODE_DOCS` (R17.4, R28.3).
//
// `scripts/gen-mcp-docs.mjs` writes these sections into README.md between the
// markers below, and `mcp/docs.test.ts` fails when the committed sections
// differ from what this module renders. Pure: no file access here.
import { ERROR_CODE_DOCS, ERROR_CODES } from './errors'
import { ANNOTATION_KEYS, type AnyToolDefinition, type ToolAnnotations } from './tool'
import { TOOL_CATALOG } from './tools'

export type McpDocSection = 'mcp-tools' | 'mcp-errors'

export const MCP_DOC_SECTIONS: readonly McpDocSection[] = ['mcp-tools', 'mcp-errors']

export function startMarker(section: McpDocSection): string {
  return `<!-- ${section}:start -->`
}

export function endMarker(section: McpDocSection): string {
  return `<!-- ${section}:end -->`
}

/**
 * One Markdown table cell: line breaks folded to spaces and `|` escaped.
 * Outside code spans, `<` and `>` become entities so placeholders such as
 * `<label>` are shown instead of being read as HTML tags.
 */
export function cell(text: string): string {
  const folded = text.replace(/\s+/g, ' ').trim()
  return folded
    .split(/(`[^`]*`)/)
    .map((part) => (part.startsWith('`') && part.endsWith('`') && part.length > 1 ? part : part.replace(/</g, '&lt;').replace(/>/g, '&gt;')))
    .join('')
    .replace(/\|/g, '\\|')
}

// Words R10.5 says a mutating tool's description names as changed (as in mcp/tools/contract.test.ts).
const CHANGE_TARGETS = /Local_Database|project files|project registry|local disk|Git_Repository|local repository|Remote|\borg\b/

function sentences(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+(?=[A-Z(`"])/)
    .map((s) => s.trim())
    .filter((s) => s !== '')
}

/**
 * The description's statement of what the tool changes: its "Changes nothing"
 * sentence, or the "Changes …" sentences that name a change target.
 */
export function changesStatement(description: string): string {
  const all = sentences(description)
  const nothing = all.find((s) => /^Changes nothing\b/.test(s))
  if (nothing) return nothing
  const named = all.filter((s) => /^Changes\b/.test(s) && CHANGE_TARGETS.test(s))
  if (named.length > 0) return named.join(' ')
  const anyMention = all.filter((s) => /\b[Cc]hanges\b/.test(s) && CHANGE_TARGETS.test(s))
  return anyMention.length > 0 ? anyMention.join(' ') : '-'
}

function annotationList(annotations: ToolAnnotations): string {
  const set = ANNOTATION_KEYS.filter((key) => annotations[key])
  return set.length > 0 ? set.map((key) => `\`${key}\``).join(', ') : 'none'
}

export function renderToolTable(tools: readonly AnyToolDefinition[] = TOOL_CATALOG): string {
  const rows = tools.map(
    (tool) =>
      `| \`${cell(tool.name)}\` | ${cell(tool.group)} | ${cell(changesStatement(tool.description))} | ${annotationList(tool.annotations)} |`,
  )
  return ['| Tool | Group | What it changes | Annotations set to true |', '| --- | --- | --- | --- |', ...rows].join('\n')
}

export function renderErrorTable(): string {
  const rows = ERROR_CODES.map((code) => {
    const doc = ERROR_CODE_DOCS[code]
    return `| \`${code}\` | ${cell(doc.message)} | ${cell(doc.nextAction)} |`
  })
  return ['| Error_Code | Message | Next action |', '| --- | --- | --- |', ...rows].join('\n')
}

/** The generated body of each marked README section (without the markers). */
export function renderMcpDocSections(): Record<McpDocSection, string> {
  return { 'mcp-tools': renderToolTable(), 'mcp-errors': renderErrorTable() }
}

/** The text between a section's markers, trimmed, or null when the markers are missing or out of order. */
export function extractSection(readme: string, section: McpDocSection): string | null {
  const start = readme.indexOf(startMarker(section))
  const end = readme.indexOf(endMarker(section))
  if (start < 0 || end < 0 || end < start) return null
  return readme.slice(start + startMarker(section).length, end).trim()
}

/**
 * README text with each marked section replaced by the generated body. A
 * missing section throws, so the script never silently skips one.
 */
export function applyMcpDocSections(readme: string, bodies: Record<McpDocSection, string> = renderMcpDocSections()): string {
  const eol = readme.includes('\r\n') ? '\r\n' : '\n'
  let out = readme
  for (const section of MCP_DOC_SECTIONS) {
    const start = out.indexOf(startMarker(section))
    const end = out.indexOf(endMarker(section))
    if (start < 0 || end < 0 || end < start) {
      throw new Error(`README.md has no ${startMarker(section)} … ${endMarker(section)} section.`)
    }
    const body = bodies[section].split('\n').join(eol)
    out = out.slice(0, start) + startMarker(section) + eol + eol + body + eol + eol + out.slice(end)
  }
  return out
}

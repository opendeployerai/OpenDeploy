// The README's MCP tables match the catalog and ERROR_CODE_DOCS (R17.4, R28.3).
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  applyMcpDocSections,
  cell,
  changesStatement,
  extractSection,
  MCP_DOC_SECTIONS,
  renderErrorTable,
  renderMcpDocSections,
  renderToolTable,
} from './docs'
import { ERROR_CODES } from './errors'
import { TOOL_CATALOG } from './tools'

const README = path.resolve(__dirname, '..', 'README.md')

describe('README MCP sections', () => {
  const readme = readFileSync(README, 'utf8').replace(/\r\n/g, '\n')
  const generated = renderMcpDocSections()

  for (const section of MCP_DOC_SECTIONS) {
    it(`${section} matches the generated text`, () => {
      const committed = extractSection(readme, section)
      expect(committed, `README.md is missing the ${section} markers`).not.toBeNull()
      expect(committed, `README.md ${section} is out of date: run \`pnpm docs:mcp\``).toBe(generated[section])
    })
  }
})

describe('table rendering', () => {
  it('lists every tool and every Error_Code once, in catalog order', () => {
    const toolRows = renderToolTable().split('\n').slice(2)
    expect(toolRows.map((row) => row.split(' | ')[0].replace(/^\| `|`$/g, ''))).toEqual(TOOL_CATALOG.map((t) => t.name))
    const errorRows = renderErrorTable().split('\n').slice(2)
    expect(errorRows.map((row) => row.split(' | ')[0].replace(/^\| `|`$/g, ''))).toEqual([...ERROR_CODES])
  })

  it('states what each tool changes', () => {
    for (const tool of TOOL_CATALOG) {
      const statement = changesStatement(tool.description)
      expect(statement, tool.name).not.toBe('-')
      if (tool.annotations.readOnlyHint) expect(statement, tool.name).toMatch(/^Changes nothing\b/)
    }
  })

  it('escapes pipes and folds line breaks in cells', () => {
    expect(cell('a | b\nc\r\nd')).toBe('a \\| b c d')
    expect(cell('<label> at `<address>`')).toBe('&lt;label&gt; at `<address>`')
  })

  it('replaces only the text between the markers', () => {
    const text = 'intro\n<!-- mcp-tools:start -->\nold\n<!-- mcp-tools:end -->\nmid\n<!-- mcp-errors:start -->\n<!-- mcp-errors:end -->\nend\n'
    const out = applyMcpDocSections(text, { 'mcp-tools': 'T', 'mcp-errors': 'E' })
    expect(out).toBe('intro\n<!-- mcp-tools:start -->\n\nT\n\n<!-- mcp-tools:end -->\nmid\n<!-- mcp-errors:start -->\n\nE\n\n<!-- mcp-errors:end -->\nend\n')
    expect(applyMcpDocSections(out, { 'mcp-tools': 'T', 'mcp-errors': 'E' })).toBe(out)
    expect(() => applyMcpDocSections('no markers')).toThrow(/mcp-tools:start/)
  })
})

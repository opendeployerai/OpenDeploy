// Feature: mcp-server, Property 25: Every catalog tool has a well-formed contract.
//
// For any tool in the registered catalog: its name is lowercase snake_case
// with a verb first and unique; it has a title and a description that states
// what it changes and whether it can start an Approval_Request; all four
// annotations are booleans and a read-only tool is not destructive;
// readOnlyHint is true exactly for the `read` and `meta` categories; its
// name, group, base category, and annotations equal the design's catalog
// table; its input JSON Schema is draft 2020-12 and closed at every object,
// and carries an optional idempotencyKey (1 to 128 printable ASCII
// characters) exactly when readOnlyHint is false; its output JSON Schema is
// `{ type: 'object', anyOf: [success, ToolErrorShape] }`; neither schema uses
// transform, refine, or z.custom; and inputs generated from the advertised
// input schema parse with the tool's zod input.
//
// **Validates: Requirements 10.1, 10.2, 10.6, 10.7, 18.1, 28.2**
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { inputJsonSchema, outputJsonSchema, toClosedJsonSchema, ToolErrorShape, type JsonSchema } from '../schema'
import { ANNOTATION_KEYS, findUnsupported, IDEMPOTENCY_KEY_FIELD, type AnyToolDefinition } from '../tool'
import { annotationsOf, CATALOG_TABLE } from './catalog-table'
import { TOOL_CATALOG } from './index'

const RUNS = { numRuns: 200 }
const DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema'

// The design's catalog table (design.md, "Tool catalog") lives in ./catalog-table.
const TABLE = CATALOG_TABLE

/** Leading verbs (or verb phrases) a tool name may start with (R10.1). */
const VERBS = [
  'list', 'get', 'create', 'select', 'validate', 'deploy', 'cancel', 'compare', 'register', 'retrieve', 'read',
  'commit', 'switch', 'fetch', 'pull', 'push', 'promote', 'back_promote', 'retry', 'wait',
  // Scratch org tools (org-lifecycle R13.1); catalog-safety allows only delete_scratch_org among deletes.
  'delete', 'start',
]

const SNAKE_CASE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/
const APPROVAL_STATEMENT = /\b(Can|Cannot) start an Approval_Request\b/
/** What R10.5 says a description names as changed (plus the equivalent words the descriptions use). */
const CHANGE_TARGETS = /Local_Database|project files|project registry|local disk|Git_Repository|local repository|Remote|\borg\b/

const tools = TOOL_CATALOG
const anyTool = fc.constantFrom(...tools)

// --- JSON Schema helpers ------------------------------------------------------------

function isSchema(value: unknown): value is JsonSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Every subschema reachable by keyword, with its path. */
function* subschemas(node: JsonSchema, path = '#'): Generator<[string, JsonSchema]> {
  yield [path, node]
  for (const key of ['additionalProperties', 'items', 'not', 'propertyNames', 'contains'] as const) {
    const child = node[key]
    if (isSchema(child)) yield* subschemas(child, `${path}/${key}`)
  }
  for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems'] as const) {
    const list = node[key]
    if (Array.isArray(list)) for (const [i, child] of list.entries()) if (isSchema(child)) yield* subschemas(child, `${path}/${key}/${i}`)
  }
  for (const key of ['properties', '$defs', 'patternProperties'] as const) {
    const map = node[key]
    if (isSchema(map)) for (const [name, child] of Object.entries(map)) if (isSchema(child)) yield* subschemas(child, `${path}/${key}/${name}`)
  }
}

/** Paths of object schemas that are not closed: a declared shape needs `additionalProperties: false`, a record needs a value schema. */
function openObjects(schema: JsonSchema): string[] {
  const open: string[] = []
  for (const [path, node] of subschemas(schema)) {
    const isObject = node.type === 'object' || isSchema(node.properties)
    if (!isObject) continue
    // A union root (the output schema's `{ type: 'object', anyOf }`) is closed by its branches.
    if (!isSchema(node.properties) && (Array.isArray(node.anyOf) || Array.isArray(node.oneOf))) continue
    if (isSchema(node.properties)) {
      if (node.additionalProperties !== false) open.push(path)
    } else if (!('additionalProperties' in node)) {
      open.push(path)
    }
  }
  return open
}

// --- Input generation from the advertised JSON Schema ------------------------------

const FORMATS: Record<string, () => fc.Arbitrary<string>> = {
  'date-time': () => fc.date({ min: new Date('2000-01-01T00:00:00Z'), max: new Date('2099-12-31T00:00:00Z'), noInvalidDate: true }).map((d) => d.toISOString()),
  uuid: () => fc.uuid(),
  email: () => fc.emailAddress(),
}

function stringArb(node: JsonSchema): fc.Arbitrary<string> {
  const minLength = typeof node.minLength === 'number' ? node.minLength : 0
  const maxLength = typeof node.maxLength === 'number' ? node.maxLength : Math.max(minLength, 24)
  const fits = (s: string) => s.length >= minLength && s.length <= maxLength
  if (typeof node.format === 'string') {
    const make = FORMATS[node.format]
    if (!make) throw new Error(`no generator for string format "${node.format}"`)
    return make().filter(fits)
  }
  if (typeof node.pattern === 'string') {
    const re = new RegExp(node.pattern)
    // Short patterns such as the idempotency key need explicit lengths; stringMatching
    // with a bounded size keeps most candidates inside maxLength.
    return fc.stringMatching(re, { size: 'small' }).filter(fits)
  }
  return fc.string({ minLength, maxLength: Math.min(maxLength, minLength + 24) })
}

function numberArb(node: JsonSchema, integer: boolean): fc.Arbitrary<number> {
  const lo = typeof node.minimum === 'number' ? node.minimum : typeof node.exclusiveMinimum === 'number' ? node.exclusiveMinimum + (integer ? 1 : 1e-6) : -1000
  const hi = typeof node.maximum === 'number' ? node.maximum : typeof node.exclusiveMaximum === 'number' ? node.exclusiveMaximum - (integer ? 1 : 1e-6) : 1000
  return integer
    ? fc.integer({ min: Math.ceil(Math.max(lo, Number.MIN_SAFE_INTEGER)), max: Math.floor(Math.min(hi, Number.MAX_SAFE_INTEGER)) })
    : fc.double({ min: lo, max: hi, noNaN: true, noDefaultInfinity: true })
}

/** An arbitrary of values valid for `node`. Throws on a keyword it cannot honour, so a gap is visible. */
function fromSchema(node: JsonSchema, root: JsonSchema, depth = 0): fc.Arbitrary<unknown> {
  if (depth > 12) throw new Error('schema nests too deeply for the generator')
  if (typeof node.$ref === 'string') {
    const name = node.$ref.replace(/^#\/\$defs\//, '')
    const target = (root.$defs as Record<string, JsonSchema> | undefined)?.[name]
    if (!target) throw new Error(`unresolved $ref ${node.$ref}`)
    return fromSchema(target, root, depth + 1)
  }
  if ('const' in node) return fc.constant(node.const)
  if (Array.isArray(node.enum)) return fc.constantFrom(...(node.enum as unknown[]))
  const union = (node.anyOf ?? node.oneOf) as JsonSchema[] | undefined
  if (Array.isArray(union)) return fc.oneof(...union.map((branch) => fromSchema(branch, root, depth + 1)))
  if (Array.isArray(node.allOf)) throw new Error('allOf is not supported by the generator')

  const type = node.type
  if (Array.isArray(type)) return fc.oneof(...type.map((t) => fromSchema({ ...node, type: t }, root, depth + 1)))
  switch (type) {
    case 'string':
      return stringArb(node)
    case 'integer':
      return numberArb(node, true)
    case 'number':
      return numberArb(node, false)
    case 'boolean':
      return fc.boolean()
    case 'null':
      return fc.constant(null)
    case 'array': {
      const items = isSchema(node.items) ? fromSchema(node.items, root, depth + 1) : fc.constant(null)
      const minLength = typeof node.minItems === 'number' ? node.minItems : 0
      const maxLength = typeof node.maxItems === 'number' ? Math.min(node.maxItems, minLength + 4) : minLength + 4
      return fc.array(items, { minLength, maxLength })
    }
    case 'object':
    case undefined: {
      if (isSchema(node.properties)) {
        const props = node.properties as Record<string, JsonSchema>
        const required = Array.isArray(node.required) ? (node.required as string[]) : []
        const model: Record<string, fc.Arbitrary<unknown>> = {}
        for (const [key, child] of Object.entries(props)) model[key] = fromSchema(child, root, depth + 1)
        return fc.record(model, { requiredKeys: required })
      }
      if (isSchema(node.additionalProperties)) {
        const value = fromSchema(node.additionalProperties, root, depth + 1)
        const key = isSchema(node.propertyNames) ? (stringArb(node.propertyNames) as fc.Arbitrary<string>) : fc.string({ minLength: 1, maxLength: 8 })
        return fc.dictionary(key, value, { maxKeys: 3 })
      }
      if (type === 'object') return fc.constant({})
      // `{}`: any JSON value.
      return fc.jsonValue()
    }
    default:
      throw new Error(`no generator for type ${JSON.stringify(type)}`)
  }
}

const inputArbs = new Map<string, fc.Arbitrary<unknown>>()
function inputArbFor(tool: AnyToolDefinition): fc.Arbitrary<unknown> {
  let arb = inputArbs.get(tool.name)
  if (!arb) {
    const schema = inputJsonSchema(tool.input)
    arb = fromSchema(schema, schema)
    inputArbs.set(tool.name, arb)
  }
  return arb
}

// --- Properties ---------------------------------------------------------------------

describe('Property 25: every catalog tool has a well-formed contract', () => {
  it('the catalog has exactly the tools of the design table, with unique names', () => {
    const names = tools.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
    expect([...names].sort()).toEqual(Object.keys(TABLE).sort())
  })

  it('name, title, description, group, category, and annotations match the contract and the table', () => {
    fc.assert(
      fc.property(anyTool, (tool) => {
        const row = TABLE[tool.name]
        expect(row, `${tool.name} is not in the design table`).toBeDefined()

        // R10.1: snake_case, verb first.
        expect(tool.name).toMatch(SNAKE_CASE)
        expect(VERBS.some((verb) => tool.name === verb || tool.name.startsWith(`${verb}_`)), `${tool.name} starts with a verb`).toBe(true)

        // R10.5: title and a description saying what changes and whether it can start an Approval_Request.
        expect(tool.title.trim()).not.toBe('')
        expect(tool.description.trim()).not.toBe('')
        const approval = APPROVAL_STATEMENT.exec(tool.description)
        expect(approval, `${tool.name} states whether it can start an Approval_Request`).not.toBeNull()
        expect(approval![1], `${tool.name}: Can/Cannot start an Approval_Request`).toBe(row.approval ? 'Can' : 'Cannot')
        if (tool.annotations.readOnlyHint) {
          expect(tool.description, `${tool.name} says it changes nothing`).toMatch(/\bChanges nothing\b/)
        } else {
          // A mutating tool names what it changes, in the words of R10.5.
          const statement = /\b[Cc]hanges\b[^.]*\./g
          const sentences = tool.description.match(statement) ?? []
          expect(
            sentences.some((s) => CHANGE_TARGETS.test(s)),
            `${tool.name} says what it changes (Local_Database, project files, Git_Repository, Remote, or org)`,
          ).toBe(true)
          expect(tool.description, `${tool.name} is mutating`).not.toMatch(/\bChanges nothing\.(?!\S)/)
        }

        // R10.6: exactly the four annotations, all booleans; read-only is never destructive.
        expect(Object.keys(tool.annotations).sort()).toEqual([...ANNOTATION_KEYS].sort())
        for (const key of ANNOTATION_KEYS) expect(typeof tool.annotations[key]).toBe('boolean')
        expect(tool.annotations.readOnlyHint && tool.annotations.destructiveHint).toBe(false)

        // R10.7: readOnlyHint exactly for read and meta categories.
        expect(tool.annotations.readOnlyHint).toBe(tool.category === 'read' || tool.category === 'meta')

        // The design table.
        expect({ group: tool.group, category: tool.category, annotations: tool.annotations }).toEqual({
          group: row.group,
          category: row.cat,
          annotations: annotationsOf(row),
        })
      }),
      RUNS,
    )
  })

  it('input schema is closed draft 2020-12 JSON Schema with an optional idempotencyKey exactly on mutating tools', () => {
    fc.assert(
      fc.property(anyTool, (tool) => {
        const schema = inputJsonSchema(tool.input)
        expect(schema.$schema).toBe(DRAFT_2020_12)
        expect(schema.type).toBe('object')
        expect(openObjects(schema), `${tool.name}: open objects in the input schema`).toEqual([])
        expect(findUnsupported(tool.input, 'input')).toEqual([])

        const properties = (schema.properties ?? {}) as Record<string, JsonSchema>
        const required = (schema.required ?? []) as string[]
        const mutating = !tool.annotations.readOnlyHint
        expect(IDEMPOTENCY_KEY_FIELD in properties, `${tool.name}: idempotencyKey iff mutating`).toBe(mutating)
        if (mutating) {
          expect(required).not.toContain(IDEMPOTENCY_KEY_FIELD)
          expect(properties[IDEMPOTENCY_KEY_FIELD]).toMatchObject({ type: 'string', minLength: 1, maxLength: 128 })
        }
      }),
      RUNS,
    )
  })

  it('the idempotencyKey of a mutating tool accepts 1 to 128 printable ASCII characters and nothing else', () => {
    const mutating = tools.filter((t) => !t.annotations.readOnlyHint)
    const printable = fc.string({ unit: fc.integer({ min: 0x20, max: 0x7e }).map((c) => String.fromCharCode(c)), minLength: 1, maxLength: 128 })
    const bad = fc.oneof(
      fc.constant(''),
      fc.string({ unit: fc.integer({ min: 0x20, max: 0x7e }).map((c) => String.fromCharCode(c)), minLength: 129, maxLength: 200 }),
      fc.tuple(printable, fc.constantFrom('\n', '\t', '\u00e9', '\u0000', '\u{1F600}')).map(([s, c]) => s.slice(0, 100) + c),
    )
    fc.assert(
      fc.property(fc.constantFrom(...mutating), printable, bad, (tool, good, wrong) => {
        const field = tool.input.shape[IDEMPOTENCY_KEY_FIELD]
        expect(field.safeParse(good).success).toBe(true)
        expect(field.safeParse(undefined).success).toBe(true)
        expect(field.safeParse(wrong).success).toBe(false)
      }),
      RUNS,
    )
  })

  it('output schema is { type: object, anyOf: [success, ToolErrorShape] }, closed, with no unsupported constructs', () => {
    const errorBranch = toClosedJsonSchema(ToolErrorShape, 'output')
    delete errorBranch.$schema
    fc.assert(
      fc.property(anyTool, (tool) => {
        const schema = outputJsonSchema(tool.output)
        expect(schema.$schema).toBe(DRAFT_2020_12)
        expect(schema.type).toBe('object')
        expect(Array.isArray(schema.anyOf)).toBe(true)
        const [success, error] = schema.anyOf as JsonSchema[]
        expect((schema.anyOf as unknown[]).length).toBe(2)
        expect(success.type).toBe('object')
        expect('errorCode' in ((success.properties ?? {}) as object)).toBe(false)
        expect(error).toEqual(errorBranch)
        expect(openObjects(schema), `${tool.name}: open objects in the output schema`).toEqual([])
        expect(findUnsupported(tool.output, 'output')).toEqual([])
      }),
      RUNS,
    )
  })

  it('inputs generated from the advertised input schema parse with the tool input', () => {
    const toolAndInput = anyTool.chain((tool) => inputArbFor(tool).map((value) => [tool, value] as const))
    fc.assert(
      fc.property(toolAndInput, ([tool, value]) => {
        const parsed = tool.input.safeParse(value)
        if (!parsed.success) {
          throw new Error(`${tool.name} rejected ${JSON.stringify(value)}: ${JSON.stringify(parsed.error.issues)}`)
        }
      }),
      { numRuns: 500 },
    )
  })
})

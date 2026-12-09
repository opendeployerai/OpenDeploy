// Shared zod fragments and JSON Schema generation for MCP tools (R10.2, R10.4,
// R17.1, R18.1, R19.2).
//
// Tool schemas are zod 4 objects. `tools/list` advertises the JSON Schema made
// here, with two adjustments to what `z.toJSONSchema` emits:
//
// 1. Every object schema is closed with `additionalProperties: false`, so an
//    agent that invents a field gets `invalid_input` naming it. Objects that
//    already declare `additionalProperties` (records, loose objects) keep it.
// 2. The output schema is the success shape unioned with `ToolErrorShape` at
//    the root. The SDK client validates `structuredContent` against
//    `outputSchema` even when `isError` is true, so a bare success schema
//    would turn every tool error into a client-side protocol error.
import { z } from 'zod'
import type { TestLevel } from '@/lib/storage/types'
import { ERROR_CODES } from './errors'

export const PAGE_DEFAULT = 50
export const PAGE_MAX = 200

/** A caller-chosen key that makes a mutating call safe to retry (R18.1). Printable ASCII, 1 to 128 characters. */
export const IdempotencyKey = z.string().min(1).max(128).regex(/^[\x20-\x7E]+$/)

/** Cursor pagination input. A `limit` above 200 fails validation rather than being clamped (R19.2). */
export const PageInput = z.object({
  cursor: z.string().max(512).optional(),
  limit: z.number().int().min(1).max(PAGE_MAX).default(PAGE_DEFAULT),
})

export type Page<T> = { items: T[]; nextCursor: string | null; total?: number; pageShortened?: boolean }

/** `fullAt` is a resource URI or a tool call string that returns the cut fields (R19.3). */
export type Truncated = { truncated?: { fields: string[]; fullAt: string } }

const TEST_LEVELS = ['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg'] as const satisfies readonly TestLevel[]
// Fails to compile if lib/storage/types.ts gains a level this list lacks.
type _AllTestLevelsListed = TestLevel extends (typeof TEST_LEVELS)[number] ? true : never
const _allTestLevelsListed: _AllTestLevelsListed = true
void _allTestLevelsListed

export const TestLevelSchema = z.enum(TEST_LEVELS)

/** The `structuredContent` of every failed tool result (R17.1). */
export const ToolErrorShape = z.object({
  errorCode: z.enum(ERROR_CODES),
  message: z.string(),
  nextAction: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
})

export type ToolErrorShapeValue = z.infer<typeof ToolErrorShape>

export type JsonSchema = { [key: string]: unknown }

type SchemaIo = 'input' | 'output'

/** The tool's input schema as advertised in `tools/list`. */
export function inputJsonSchema(schema: z.ZodObject): JsonSchema {
  return toClosedJsonSchema(schema, 'input')
}

/**
 * The tool's output schema as advertised in `tools/list`:
 * `{ type: 'object', anyOf: [success, ToolErrorShape] }`. The success branch
 * must not declare `errorCode`, so a result matches exactly one branch.
 */
export function outputJsonSchema(success: z.ZodObject): JsonSchema {
  if ('errorCode' in success.shape) {
    throw new Error('A success output schema must not declare errorCode; it is reserved for ToolErrorShape.')
  }
  const successBranch = toClosedJsonSchema(success, 'output')
  const errorBranch = toClosedJsonSchema(ToolErrorShape, 'output')
  const dialect = successBranch.$schema
  const defs = mergeDefs(takeDefs(successBranch), takeDefs(errorBranch))
  delete successBranch.$schema
  delete errorBranch.$schema
  const root: JsonSchema = {}
  if (dialect !== undefined) root.$schema = dialect
  root.type = 'object'
  root.anyOf = [successBranch, errorBranch]
  if (defs) root.$defs = defs
  return root
}

/** `z.toJSONSchema` with the project's options, then every object closed. */
export function toClosedJsonSchema(schema: z.ZodType, io: SchemaIo): JsonSchema {
  const generated = z.toJSONSchema(schema, { io, target: 'draft-2020-12', unrepresentable: 'throw' }) as JsonSchema
  closeObjects(generated)
  return generated
}

// Keywords whose value is a single subschema.
const SUBSCHEMA_KEYS = [
  'additionalProperties',
  'items',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'propertyNames',
  'unevaluatedProperties',
  'unevaluatedItems',
] as const
// Keywords whose value is an array of subschemas.
const SUBSCHEMA_LIST_KEYS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'] as const
// Keywords whose value maps names to subschemas.
const SUBSCHEMA_MAP_KEYS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'] as const

function isSchemaObject(value: unknown): value is JsonSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isObjectSchema(node: JsonSchema): boolean {
  const type = node.type
  if (type === 'object') return true
  if (Array.isArray(type) && type.includes('object')) return true
  return type === undefined && isSchemaObject(node.properties)
}

/** Walks the schema by keyword, so property names are never mistaken for keywords. */
function closeObjects(node: JsonSchema): void {
  if (isObjectSchema(node) && !('additionalProperties' in node)) {
    node.additionalProperties = false
  }
  for (const key of SUBSCHEMA_KEYS) {
    const child = node[key]
    if (isSchemaObject(child)) closeObjects(child)
  }
  for (const key of SUBSCHEMA_LIST_KEYS) {
    const list = node[key]
    if (Array.isArray(list)) for (const child of list) if (isSchemaObject(child)) closeObjects(child)
  }
  for (const key of SUBSCHEMA_MAP_KEYS) {
    const map = node[key]
    if (isSchemaObject(map)) for (const child of Object.values(map)) if (isSchemaObject(child)) closeObjects(child)
  }
}

function takeDefs(branch: JsonSchema): JsonSchema | undefined {
  const defs = branch.$defs
  delete branch.$defs
  return isSchemaObject(defs) ? defs : undefined
}

// `$ref: '#/$defs/x'` resolves against the document root, so definitions move
// from the branches to the union's root.
function mergeDefs(a: JsonSchema | undefined, b: JsonSchema | undefined): JsonSchema | undefined {
  if (!a) return b
  if (!b) return a
  for (const name of Object.keys(b)) {
    if (name in a) throw new Error(`Output schema definition "${name}" is declared by both branches.`)
  }
  return { ...a, ...b }
}

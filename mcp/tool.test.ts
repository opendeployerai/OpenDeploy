import { describe, expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'
import type { loadTargetFacts } from './access/authorize'
import { inputJsonSchema, PageInput } from './schema'
import {
  type AnyToolDefinition,
  defineTool,
  findUnsupported,
  IDEMPOTENCY_KEY_FIELD,
  type ToolDefinition,
  ToolDefinitionError,
  type ToolDescriptor,
  type ToolTargets,
} from './tool'

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const mutating = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }

const output = z.object({ status: z.string(), address: z.string() })

function spec(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: 'get_thing',
    title: 'Get a thing',
    description: 'Reads a thing. Changes nothing. Cannot start an Approval_Request.',
    group: 'deployment',
    category: 'read',
    needs: [],
    input: z.object({ environment: z.string() }),
    output,
    annotations: readOnly,
    targets: (input) => [{ scope: 'environment', label: String(input.environment) }],
    summarize: (out) => String(out.status),
    handler: async () => ({ ok: true, value: { status: 'ok', address: 'http://127.0.0.1:3000/x' } }),
    ...overrides,
  }
}

function errorOf(fn: () => unknown): ToolDefinitionError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(ToolDefinitionError)
    return error as ToolDefinitionError
  }
  throw new Error('expected defineTool to throw')
}

describe('defineTool', () => {
  it('returns a read-only tool with its input unchanged and exactly four annotations', () => {
    const extra = { ...readOnly, extra: true } as typeof readOnly
    const tool = defineTool(spec({ annotations: extra }))
    expect(Object.keys(tool.input.shape)).toEqual(['environment'])
    expect(tool.annotations).toEqual(readOnly)
  })

  it('adds an optional idempotencyKey to a mutating tool (R18.1)', () => {
    const tool = defineTool(spec({ name: 'create_thing', category: 'write-local', annotations: mutating }))
    expect(Object.keys(tool.input.shape)).toEqual(['environment', IDEMPOTENCY_KEY_FIELD])
    expect(tool.input.safeParse({ environment: 'Dev' }).success).toBe(true)
    expect(tool.input.safeParse({ environment: 'Dev', idempotencyKey: 'retry-1' }).success).toBe(true)
    expect(tool.input.safeParse({ environment: 'Dev', idempotencyKey: '' }).success).toBe(false)
    expect(tool.input.safeParse({ environment: 'Dev', idempotencyKey: 'x'.repeat(129) }).success).toBe(false)
    const json = inputJsonSchema(tool.input) as { properties: Record<string, unknown>; required: string[] }
    expect(json.properties).toHaveProperty(IDEMPOTENCY_KEY_FIELD)
    expect(json.required).toEqual(['environment'])
  })

  it('refuses a tool that declares idempotencyKey itself', () => {
    const input = z.object({ idempotencyKey: z.string() })
    expect(errorOf(() => defineTool(spec({ input }))).message).toContain('reserved')
  })

  it.each([
    ['readOnlyHint'],
    ['destructiveHint'],
    ['idempotentHint'],
    ['openWorldHint'],
  ] as const)('requires %s to be set explicitly (R10.6)', (key) => {
    const annotations = { ...readOnly } as Record<string, unknown>
    delete annotations[key]
    const error = errorOf(() => defineTool(spec({ annotations: annotations as typeof readOnly })))
    expect(error.message).toContain(key)
    expect(error.tool).toBe('get_thing')
  })

  it('keeps a crossCheck function out of the advertised schema, and refuses a crossCheck that is not a function', () => {
    const crossCheck = () => []
    const plain = defineTool(spec())
    const checked = defineTool(spec({ crossCheck }))
    expect(checked.crossCheck).toBe(crossCheck)
    expect(inputJsonSchema(checked.input)).toEqual(inputJsonSchema(plain.input))
    const bad = { crossCheck: 'exactly one' } as unknown as Partial<ToolDefinition>
    expect(errorOf(() => defineTool(spec(bad))).message).toContain('crossCheck')
  })

  it('refuses a read-only tool marked destructive', () => {
    const annotations = { ...readOnly, destructiveHint: true }
    expect(errorOf(() => defineTool(spec({ annotations }))).message).toContain('destructiveHint')
  })

  it.each(['deploy', 'list_environments', 'wait_for_job', 'get_change_diff'])('accepts the snake_case name %s', (name) => {
    expect(defineTool(spec({ name })).name).toBe(name)
  })

  it.each(['ListEnvironments', 'list-environments', 'list environments', '_list', 'list_', 'list__envs', '1_list', ''])(
    'refuses the name "%s" (R10.1)',
    (name) => {
      expect(errorOf(() => defineTool(spec({ name }))).message).toContain('snake_case')
    },
  )

  it('requires a title and a description (R10.5)', () => {
    expect(errorOf(() => defineTool(spec({ title: ' ' }))).message).toContain('title')
    expect(errorOf(() => defineTool(spec({ description: '' }))).message).toContain('description')
  })

  it('refuses an unknown service area in needs', () => {
    const needs = ['projects', 'orgs'] as unknown as ToolDefinition['needs']
    expect(errorOf(() => defineTool(spec({ needs }))).message).toContain('"orgs"')
  })

  it.each([
    ['transform', z.object({ name: z.string().transform((s) => s.trim()) }), 'transform at input.name'],
    ['refine', z.object({ count: z.number().refine((n) => n > 0) }), 'refine at input.count'],
    ['superRefine on the object', z.object({ a: z.string() }).superRefine(() => {}), 'refine at input'],
    ['z.custom', z.object({ value: z.custom<string>() }), 'z.custom at input.value'],
    ['preprocess', z.object({ n: z.preprocess((v) => Number(v), z.number()) }), 'transform at input.n'],
    ['nested optional array refine', z.object({ items: z.array(z.string().refine(Boolean)).optional() }), 'refine at input.items'],
    ['union member transform', z.object({ u: z.union([z.string(), z.number().transform(String)]) }), 'transform at input.u'],
  ])('refuses %s in the input schema', (_label, input, where) => {
    const error = errorOf(() => defineTool(spec({ input: input as z.ZodObject })))
    expect(error.message).toContain('transform, refine, or z.custom')
    expect(error.message).toContain(where)
  })

  it('refuses a refinement in the output schema', () => {
    const out = z.object({ status: z.string().refine(Boolean) })
    expect(errorOf(() => defineTool(spec({ output: out }))).message).toContain('refine at output.status')
  })

  it('accepts the shared fragments and plain checks (regex, min, default, trim)', () => {
    const input = z.object({
      page: PageInput.optional(),
      name: z.string().trim().min(1).regex(/^[A-Z]/),
      tags: z.array(z.enum(['a', 'b'])).default([]),
      nested: z.object({ flag: z.boolean().nullable() }).optional(),
    })
    expect(() => defineTool(spec({ input }))).not.toThrow()
    expect(findUnsupported(input)).toEqual([])
  })

  it('refuses an output schema that declares errorCode', () => {
    const out = z.object({ errorCode: z.string() })
    expect(errorOf(() => defineTool(spec({ output: out }))).message).toContain('errorCode')
  })

  it('refuses a schema that cannot be represented as JSON Schema', () => {
    const input = z.object({ when: z.date() })
    expect(errorOf(() => defineTool(spec({ input }))).message).toContain('does not convert')
  })

  it('handles recursive lazy schemas without looping', () => {
    type Node = { name: string; children: Node[] }
    const node: z.ZodType<Node> = z.lazy(() => z.object({ name: z.string(), children: z.array(node) }))
    expect(findUnsupported(z.object({ tree: node }))).toEqual([])
  })

  it('types handler input from the input schema and is usable where authorize and loadTargetFacts expect a tool', () => {
    const tool = defineTool({
      ...spec(),
      input: z.object({ environment: z.string(), limit: z.number().optional() }),
      output,
      targets: (input) => {
        expectTypeOf(input.environment).toEqualTypeOf<string>()
        return [{ scope: 'environment', label: input.environment }]
      },
      summarize: (out) => out.status,
      handler: async (input) => ({ ok: true, value: { status: input.environment, address: '' } }),
    })
    const descriptor: ToolDescriptor = tool
    const targets: ToolTargets<{ environment: string; limit?: number }> = tool
    const catalog: AnyToolDefinition[] = [tool]
    expect(descriptor.name).toBe('get_thing')
    expect(targets.targets({ environment: 'Dev' })).toEqual([{ scope: 'environment', label: 'Dev' }])
    expect(catalog).toHaveLength(1)
    const forLoad: Parameters<typeof loadTargetFacts<{ environment: string; limit?: number }>>[0] = tool
    expect(forLoad).toBe(tool)
  })
})

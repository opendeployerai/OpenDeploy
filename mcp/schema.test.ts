import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ERROR_CODES } from './errors'
import {
  IdempotencyKey,
  inputJsonSchema,
  type JsonSchema,
  outputJsonSchema,
  PageInput,
  TestLevelSchema,
  ToolErrorShape,
} from './schema'

const nested = z.object({
  environment: z.string(),
  source: z.object({ environment: z.string().optional(), project: z.string().optional() }),
  items: z.array(z.object({ id: z.string(), meta: z.object({ tags: z.array(z.string()) }) })),
  either: z.union([z.object({ a: z.string() }), z.object({ b: z.number() })]),
  labels: z.record(z.string(), z.string()).optional(),
  page: PageInput.optional(),
})

describe('inputJsonSchema', () => {
  it('closes the root object and every nested object', () => {
    const schema = inputJsonSchema(nested)
    const props = schema.properties as Record<string, JsonSchema>

    expect(schema.type).toBe('object')
    expect(schema.additionalProperties).toBe(false)
    expect(props.source.additionalProperties).toBe(false)

    const item = (props.items.items as JsonSchema)
    expect(item.additionalProperties).toBe(false)
    expect(((item.properties as Record<string, JsonSchema>).meta).additionalProperties).toBe(false)

    for (const branch of props.either.anyOf as JsonSchema[]) expect(branch.additionalProperties).toBe(false)
    expect(props.page.additionalProperties).toBe(false)
  })

  it('keeps the value schema of a record', () => {
    const props = inputJsonSchema(nested).properties as Record<string, JsonSchema>
    expect(props.labels.additionalProperties).toEqual({ type: 'string' })
  })

  it('does not treat a property named "properties" or "type" as a keyword', () => {
    const schema = inputJsonSchema(z.object({ properties: z.string(), type: z.string() }))
    const props = schema.properties as Record<string, JsonSchema>
    expect(Object.keys(props)).toEqual(['properties', 'type'])
    expect(props.properties).toEqual({ type: 'string' })
  })

  it('uses draft 2020-12 and leaves defaulted fields optional on input', () => {
    const schema = inputJsonSchema(z.object({ page: z.number().optional() }).extend(PageInput.shape))
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema')
    expect(schema.required ?? []).not.toContain('limit')
    expect((schema.properties as Record<string, JsonSchema>).limit).toMatchObject({ default: 50, maximum: 200, minimum: 1 })
  })

  it('throws on a construct JSON Schema cannot represent', () => {
    expect(() => inputJsonSchema(z.object({ when: z.date() }))).toThrow()
  })
})

describe('outputJsonSchema', () => {
  const success = z.object({ deploymentId: z.string(), progress: z.object({ done: z.number() }) })

  it('advertises an object root with the success shape and ToolErrorShape as anyOf branches', () => {
    const schema = outputJsonSchema(success)
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema')
    expect(schema.type).toBe('object')
    const [ok, err] = schema.anyOf as JsonSchema[]
    expect(schema.anyOf).toHaveLength(2)
    expect(ok.$schema).toBeUndefined()
    expect(err.$schema).toBeUndefined()

    expect(ok.additionalProperties).toBe(false)
    expect(((ok.properties as Record<string, JsonSchema>).progress).additionalProperties).toBe(false)
    expect(ok.properties).not.toHaveProperty('errorCode')

    expect(err.additionalProperties).toBe(false)
    expect(err.required).toEqual(['errorCode', 'message', 'nextAction'])
    expect((err.properties as Record<string, JsonSchema>).errorCode).toEqual({ type: 'string', enum: [...ERROR_CODES] })
  })

  it('rejects a success schema that declares errorCode', () => {
    expect(() => outputJsonSchema(z.object({ errorCode: z.string() }))).toThrow(/errorCode/)
  })
})

describe('PageInput', () => {
  it('defaults limit to 50', () => {
    expect(PageInput.parse({})).toEqual({ limit: 50 })
  })

  it('accepts 1 to 200 and rejects values outside it instead of clamping', () => {
    expect(PageInput.parse({ limit: 200 }).limit).toBe(200)
    expect(PageInput.parse({ limit: 1, cursor: 'abc' })).toEqual({ limit: 1, cursor: 'abc' })
    for (const limit of [0, 201, 1.5]) expect(PageInput.safeParse({ limit }).success).toBe(false)
    expect(PageInput.safeParse({ cursor: 'x'.repeat(513) }).success).toBe(false)
  })
})

describe('IdempotencyKey', () => {
  it('accepts printable ASCII of 1 to 128 characters', () => {
    expect(IdempotencyKey.safeParse('retry-1 ok').success).toBe(true)
    expect(IdempotencyKey.safeParse('k'.repeat(128)).success).toBe(true)
    for (const bad of ['', 'k'.repeat(129), 'tab\there', 'é']) expect(IdempotencyKey.safeParse(bad).success).toBe(false)
  })
})

describe('TestLevelSchema and ToolErrorShape', () => {
  it('lists the three Apex test levels', () => {
    expect(TestLevelSchema.options).toEqual(['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg'])
  })

  it('requires a known Error_Code', () => {
    expect(ToolErrorShape.safeParse({ errorCode: 'not_found', message: 'm', nextAction: 'n' }).success).toBe(true)
    expect(ToolErrorShape.safeParse({ errorCode: 'nope', message: 'm', nextAction: 'n' }).success).toBe(false)
  })
})

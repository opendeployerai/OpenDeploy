// Property 26: Invalid input is refused with `invalid_input` naming the failing
// fields.
//
// **Validates: Requirements 10.4, 11.5, 16.4, 18.1**
//
// For random tools from TOOL_CATALOG, with Agent_Access on and a MemoryStorage,
// the generator starts from a best-effort valid argument object and applies
// mutations driven by each tool's own zod input shape: unknown top-level
// fields, values a field rejects (wrong types, out-of-range numbers such as
// `limit` 0 or 201 and `timeoutSeconds` 0 or 121, empty or over-long strings
// such as a 129-character `idempotencyKey`), and missing required fields.
// Non-object arguments are covered too. Every call must come back as
// `invalid_input` naming each mutated field in `details.fields`, without the
// handler running, without stage 3 (service availability, target lookup)
// running, with no storage access except reading the access setting and
// appending one audit entry, and with exactly one `denied` audit entry.
//
// Two specific checks follow: `create_deployment` with a source of zero or two
// keys is refused naming `source`, and `wait_for_job` with a timeout outside 1
// to 120 seconds (or not an integer) is refused naming `timeoutSeconds`.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { z } from 'zod'
import { MemoryStorage } from '@/lib/storage/memory'
import type { Storage } from '@/lib/storage/types'
import { type DispatchDeps, type DispatchExtra, dispatch, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import { inputJsonSchema } from '../schema'
import type { McpServices } from '../services'
import type { AnyToolDefinition, ElicitationPort } from '../tool'
import { TOOL_CATALOG, findTool } from './index'

const CLOCK = Date.parse('2026-01-01T00:00:00Z')
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

type ErrShape = { errorCode: string; message: string; nextAction: string; details?: { fields?: string[]; issues?: { path: string; message: string }[] } }

// --- Harness -------------------------------------------------------------------

/** Wraps the storage so every repository method call is recorded as `repo.method`. */
function recordingStorage(storage: MemoryStorage): { storage: Storage; calls: string[] } {
  const calls: string[] = []
  const proxy = new Proxy(storage, {
    get(target, prop, receiver) {
      const repo = Reflect.get(target, prop, receiver) as unknown
      if (typeof prop !== 'string' || repo === null || typeof repo !== 'object') return repo
      return new Proxy(repo as object, {
        get(r, method) {
          const member = Reflect.get(r, method) as unknown
          if (typeof member !== 'function' || typeof method !== 'string') return member
          return (...args: unknown[]) => {
            calls.push(`${prop}.${method}`)
            return (member as (...a: unknown[]) => unknown).apply(r, args)
          }
        },
      })
    },
  })
  return { storage: proxy as unknown as Storage, calls }
}

type Harness = {
  storage: MemoryStorage
  calls: string[]
  handlerRuns: () => number
  stage3Runs: () => number
  call: (args: unknown) => Promise<ToolCallResult>
}

async function harness(original: AnyToolDefinition, seed?: (storage: MemoryStorage) => Promise<void>): Promise<Harness> {
  const storage = new MemoryStorage()
  await storage.agentSettings.set({ enabled: true })
  if (seed) await seed(storage)
  const recorded = recordingStorage(storage)
  let handlerRuns = 0
  let stage3Runs = 0
  // A copy with a counting handler; the real handler still runs, so a
  // handler-side check is observed as a handler run.
  const tool: AnyToolDefinition = {
    ...original,
    handler: (input, ctx) => {
      handlerRuns += 1
      return original.handler(input, ctx)
    },
  }
  const extra: DispatchExtra = {
    session: {
      id: 'session-p26',
      transport: 'stdio',
      client: { name: 'test-client', version: '1.0.0' },
      capabilities: undefined,
      limiter: createSessionLimiter({ now: () => CLOCK }),
      elicit: noElicit,
    },
  }
  const deps: DispatchDeps = {
    storage: () => recorded.storage,
    services: () => ({ storage: recorded.storage }) as unknown as McpServices,
    mode: () => 'sample',
    now: () => CLOCK,
    serviceAvailable: () => {
      stage3Runs += 1
      return true
    },
    settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
    outputCheck: 'off',
    stderr: () => {},
  }
  return {
    storage,
    calls: recorded.calls,
    handlerRuns: () => handlerRuns,
    stage3Runs: () => stage3Runs,
    call: (args) => dispatch(tool, args, extra, deps),
  }
}

/** The common Property 26 checks for one refused call. Returns the error shape. */
async function expectRefused(h: Harness, toolName: string, result: ToolCallResult, mutated: readonly string[]): Promise<ErrShape> {
  expect(result.isError).toBe(true)
  const shape = result.structuredContent as ErrShape
  expect(shape.errorCode).toBe('invalid_input')
  const fields = shape.details?.fields ?? []
  expect(new Set(fields).size).toBe(fields.length)
  for (const path of mutated) {
    // A field holding an object may report the nested path that failed.
    expect(fields.some((f) => f === path || f.startsWith(`${path}.`)), `${path} in ${JSON.stringify(fields)}`).toBe(true)
  }
  expect(h.handlerRuns()).toBe(0)
  expect(h.stage3Runs()).toBe(0)
  // Only the access gate read and the audit append touch storage.
  expect(h.calls.filter((c) => c !== 'agentSettings.get' && c !== 'agentAudit.append')).toEqual([])
  const entries = (await h.storage.agentAudit.list({ limit: 200 })).items
  expect(entries).toHaveLength(1)
  expect(entries[0]).toMatchObject({ toolName, outcome: 'denied', errorCode: 'invalid_input' })
  return shape
}

// --- Generators ------------------------------------------------------------------

/** Candidate values, of every JSON type and some boundary values, tried against each field. */
const CANDIDATES: readonly unknown[] = [
  'sample-dev',
  'US-0001',
  'a',
  1,
  50,
  true,
  false,
  ['a'],
  ['US-0001'],
  [],
  { environment: 'sample-dev' },
  {},
  0,
  -1,
  1.5,
  121,
  201,
  1e9,
  '',
  'x'.repeat(65),
  'x'.repeat(129),
  'x'.repeat(1001),
  'bad\u0001key',
  null,
  [1],
  [''],
  { a: 1 },
]

type FieldInfo = {
  name: string
  required: boolean
  /** A value the field accepts, when one of the candidates or the advertised enum gives one. */
  valid: { value: unknown } | null
  /** Candidate values the field rejects. */
  invalid: unknown[]
}

type ToolInfo = { tool: AnyToolDefinition; fields: FieldInfo[] }

function describeTool(tool: AnyToolDefinition): ToolInfo {
  const shape = (tool.input as z.ZodObject).shape as Record<string, z.ZodType>
  const props = (inputJsonSchema(tool.input as z.ZodObject).properties ?? {}) as Record<string, { enum?: unknown[] }>
  const fields = Object.entries(shape).map(([name, schema]): FieldInfo => {
    const accepts = (v: unknown) => schema.safeParse(v).success
    const enumValue = props[name]?.enum?.find(accepts)
    const candidate = enumValue !== undefined ? enumValue : CANDIDATES.find(accepts)
    return {
      name,
      required: !accepts(undefined),
      valid: candidate !== undefined ? { value: candidate } : null,
      invalid: CANDIDATES.filter((v) => !accepts(v)),
    }
  })
  return { tool, fields }
}

const TOOLS: readonly ToolInfo[] = TOOL_CATALOG.map(describeTool)

type Mutation = { kind: 'unknown'; field: string; value: unknown } | { kind: 'wrong'; field: string; value: unknown } | { kind: 'missing'; field: string }

type Case = { info: ToolInfo; args: Record<string, unknown>; mutations: Mutation[] }

const jsonValue = fc.oneof(fc.string({ maxLength: 10 }), fc.integer(), fc.boolean(), fc.constant(null), fc.array(fc.integer(), { maxLength: 2 }))

function unknownFields(info: ToolInfo, max: number): fc.Arbitrary<Mutation[]> {
  const known = new Set(info.fields.map((f) => f.name))
  return fc
    .uniqueArray(
      fc.tuple(
        fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,15}$/).filter((name) => !known.has(name) && name !== '__proto__'),
        jsonValue,
      ),
      { maxLength: max, selector: ([name]) => name },
    )
    .map((pairs) => pairs.map(([field, value]): Mutation => ({ kind: 'unknown', field, value })))
}

function fieldMutation(field: FieldInfo): fc.Arbitrary<Mutation> {
  const options: fc.Arbitrary<Mutation>[] = []
  if (field.invalid.length > 0) options.push(fc.constantFrom(...field.invalid).map((value): Mutation => ({ kind: 'wrong', field: field.name, value })))
  if (field.required) options.push(fc.constant<Mutation>({ kind: 'missing', field: field.name }))
  return fc.oneof(...options)
}

const invalidCase: fc.Arbitrary<Case> = fc.constantFrom(...TOOLS).chain((info) => {
  const mutable = info.fields.filter((f) => f.invalid.length > 0 || f.required)
  const known =
    mutable.length === 0
      ? fc.constant<Mutation[]>([])
      : fc.subarray(mutable, { maxLength: Math.min(3, mutable.length) }).chain((chosen) => (chosen.length === 0 ? fc.constant<Mutation[]>([]) : fc.tuple(...chosen.map(fieldMutation))))
  return fc
    .tuple(known, unknownFields(info, 3), fc.subarray(info.fields))
    .filter(([k, u]) => k.length + u.length > 0)
    .map(([k, u, keep]): Case => {
      // The base: every required field with a valid value, plus some optional ones.
      const args: Record<string, unknown> = {}
      for (const f of info.fields) {
        if (f.valid && (f.required || keep.includes(f))) args[f.name] = f.valid.value
      }
      const mutations = [...k, ...u]
      for (const m of mutations) {
        if (m.kind === 'missing') delete args[m.field]
        else Object.defineProperty(args, m.field, { value: m.value, enumerable: true, writable: true, configurable: true })
      }
      return { info, args, mutations }
    })
})

// --- Properties --------------------------------------------------------------------

describe('Property 26: invalid input is refused with invalid_input naming the failing fields', () => {
  it('the generator reaches every tool and the limit and idempotencyKey bounds', () => {
    // Guards the generator: each tool is reachable, and the generic cases cover limit and idempotencyKey.
    expect(TOOLS.length).toBe(TOOL_CATALOG.length)
    const limit = TOOLS.flatMap((t) => t.fields).find((f) => f.name === 'limit')
    expect(limit?.invalid).toEqual(expect.arrayContaining([0, 201]))
    const key = TOOLS.flatMap((t) => t.fields).find((f) => f.name === 'idempotencyKey')
    expect(key?.invalid).toEqual(expect.arrayContaining(['', 'x'.repeat(129), 'bad\u0001key']))
  })

  it('refuses unknown fields, wrong values, and missing required fields before any other stage', async () => {
    await fc.assert(
      fc.asyncProperty(invalidCase, async ({ info, args, mutations }) => {
        const h = await harness(info.tool)
        const result = await h.call(args)
        await expectRefused(
          h,
          info.tool.name,
          result,
          mutations.map((m) => m.field),
        )
      }),
      { numRuns: 200 },
    )
  })

  it('refuses non-object arguments without running the handler', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...TOOLS),
        fc.oneof(fc.string(), fc.integer(), fc.double(), fc.boolean(), fc.array(jsonValue, { maxLength: 3 })),
        async (info, args) => {
          const h = await harness(info.tool)
          const result = await h.call(args)
          await expectRefused(h, info.tool.name, result, [])
        },
      ),
      { numRuns: 100 },
    )
  })

  it('refuses wait_for_job with a timeout that is not an integer from 1 to 120, naming timeoutSeconds', async () => {
    const waitForJob = findTool('wait_for_job')!
    expect(waitForJob).toBeDefined()
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.integer({ min: -1000, max: 0 }),
          fc.integer({ min: 121, max: 100_000 }),
          fc.double({ min: 1, max: 120, noNaN: true }).filter((n) => !Number.isInteger(n)),
          fc.constantFrom('50', null, true),
        ),
        async (timeoutSeconds) => {
          const h = await harness(waitForJob)
          const result = await h.call({ jobId: 'job_000000000001', timeoutSeconds })
          await expectRefused(h, 'wait_for_job', result, ['timeoutSeconds'])
        },
      ),
      { numRuns: 100 },
    )
  })

  it('refuses create_deployment with a source of zero or two keys, naming source', async () => {
    const createDeployment = findTool('create_deployment')!
    expect(createDeployment).toBeDefined()
    // The target exists and allows the call, so only the source is wrong.
    const seed = async (storage: MemoryStorage) => {
      for (const [label, alias] of [
        ['QA', 'qa'],
        ['Dev', 'dev'],
      ] as const) {
        const env = await storage.environments.create({ username: `${alias}@opendeploy.sample`, alias, label, orgType: 'sandbox', instanceUrl: null, mode: 'sample' })
        await storage.accessLevels.set('environment', env.id, 'non-production')
      }
    }
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant({}),
          fc.record({ environment: fc.constantFrom('Dev', 'QA'), project: fc.constantFrom('Proj', 'Dev') }),
        ),
        fc.constantFrom('QA', 'Dev'),
        async (source, target) => {
          const h = await harness(createDeployment, seed)
          const result = await h.call({ name: 'Agent draft', target, source })
          await expectRefused(h, 'create_deployment', result, ['source'])
        },
      ),
      { numRuns: 100 },
    )
  })
})

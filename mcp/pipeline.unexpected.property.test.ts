// Property 32: An unexpected error becomes a redacted `internal_error` and does
// not stop the server.
//
// **Validates: Requirements 17.6**
//
// Handlers throw (synchronously, from an async body, or by a deferred
// rejection) arbitrary values: Errors of several classes, strings, plain and
// circular objects, arrays, primitives, null and undefined. Text in those
// values carries planted secrets: MCP_Tokens, bearer headers, Salesforce
// session ids and SFDX auth URLs. Thrown objects also carry secrets under
// secret-named keys (accessToken, password, ...). None of the thrown values is an instance of
// a class `classifyKnownError` recognizes, so every one must map to
// `internal_error`.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { MemoryStorage } from '@/lib/storage/memory'
import { type DispatchDeps, type DispatchExtra, dispatch } from './pipeline'
import { createSessionLimiter } from './rate-limit'
import type { McpServices } from './services'
import { type AnyToolDefinition, defineTool, type ElicitationPort } from './tool'

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const mutating = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }

const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }

type Handler = AnyToolDefinition['handler']

function readTool(handler: Handler): AnyToolDefinition {
  return defineTool({
    name: 'list_things',
    title: 'List things',
    description: 'Lists things. Changes nothing. Never starts an Approval_Request.',
    group: 'environment',
    category: 'read',
    needs: [],
    input: z.object({ count: z.number().int().optional() }),
    output: z.object({ count: z.number() }),
    annotations: readOnly,
    targets: () => [],
    summarize: (out) => `Found ${out.count} things.`,
    handler,
  })
}

function writeTool(handler: Handler): AnyToolDefinition {
  return defineTool({
    name: 'make_thing',
    title: 'Make a thing',
    description: 'Creates a thing in the Local_Database. Never starts an Approval_Request.',
    group: 'deployment',
    category: 'write-local',
    needs: [],
    input: z.object({ name: z.string() }),
    output: z.object({ id: z.string() }),
    annotations: mutating,
    targets: () => [],
    summarize: (out) => `Made ${out.id}.`,
    handler,
  })
}

// --- Generators ----------------------------------------------------------------

/** A planted secret: the text placed in the thrown value and the part that must never come out. */
type Planted = { text: string; secret: string }

const alnum = (min: number, max: number) => fc.stringMatching(new RegExp(`^[A-Za-z0-9]{${min},${max}}$`))

const mcpToken: fc.Arbitrary<Planted> = fc
  .stringMatching(/^[A-Za-z0-9_-]{43}$/)
  // A body of only `-` and `_` is not distinctive enough to search for.
  .filter((body) => /[A-Za-z0-9]{8}/.test(body))
  .map((body) => ({ text: `odmcp_${body}`, secret: body }))

const bearer: fc.Arbitrary<Planted> = fc
  .tuple(alnum(20, 40), fc.constantFrom('Bearer ', 'bearer  ', 'Authorization: Bearer ', 'authorization:Bearer\t'))
  .map(([token, prefix]) => ({ text: `${prefix}${token}`, secret: token }))

const sessionId: fc.Arbitrary<Planted> = fc
  .tuple(alnum(15, 15), fc.stringMatching(/^[A-Za-z0-9]{40,60}$/))
  .map(([org, body]) => ({ text: `00D${org}!${body}`, secret: body }))

const sfdxUrl: fc.Arbitrary<Planted> = fc
  .tuple(alnum(16, 30), fc.constantFrom('example.my.salesforce.com', 'acme--dev.sandbox.my.salesforce.com'))
  .map(([secret, host]) => ({ text: `force://PlatformCLI::${secret}@${host}`, secret }))

const planted = fc.oneof(mcpToken, bearer, sessionId, sfdxUrl)

/** Filler from fixed words, so it never forms a long run that could contain a secret by chance. */
const filler = fc
  .array(fc.constantFrom('failed', 'while', 'calling', 'the', 'org', 'at', 'with', 'header', ':', '='), { maxLength: 4 })
  .map((words) => words.join(' '))

/** A message with one to three planted secrets between filler words. */
const secretMessage = fc
  .tuple(fc.array(fc.tuple(filler, planted), { minLength: 1, maxLength: 3 }), filler, fc.constantFrom(' ', '\n', ': ', ' "'))
  .map(([parts, tail, sep]) => ({
    text: parts.map(([words, p]) => `${words}${sep}${p.text}`).join(sep) + sep + tail,
    secrets: parts.map(([, p]) => p.secret),
  }))

class CustomFailure extends Error {
  constructor(message: string, readonly extraInfo: string) {
    super(message)
    this.name = 'CustomFailure'
  }
}

type Thrown = { label: string; make: () => unknown; secrets: string[] }

/** A fresh thrown value per call, so a circular value is not shared between calls. */
const thrownValue: fc.Arbitrary<Thrown> = fc.oneof(
  secretMessage.chain(({ text, secrets }) =>
    fc.constantFrom<Thrown>(
      { label: 'Error', make: () => new Error(text), secrets },
      { label: 'TypeError', make: () => new TypeError(text), secrets },
      { label: 'RangeError', make: () => new RangeError(text), secrets },
      { label: 'CustomFailure', make: () => new CustomFailure(text, text), secrets },
      { label: 'Error with cause', make: () => new Error(text, { cause: new Error(text) }), secrets },
      {
        label: 'Error with circular cause',
        make: () => {
          const error = new Error(text) as Error & { self?: unknown }
          error.self = error
          return error
        },
        secrets,
      },
      { label: 'string', make: () => text, secrets },
      { label: 'plain object', make: () => ({ message: text, code: 'E_SOMETHING', detail: text }), secrets },
      { label: 'array', make: () => [text, { text }], secrets },
      {
        label: 'circular object',
        make: () => {
          const value: Record<string, unknown> = { message: text }
          value.self = value
          return value
        },
        secrets,
      },
      {
        label: 'object with throwing toJSON',
        make: () => ({
          message: text,
          toJSON() {
            throw new Error(text)
          },
        }),
        secrets,
      },
      { label: 'object with bigint', make: () => ({ message: text, size: BigInt(10) }), secrets },
    ),
  ),
  // Values under secret-named keys: no text pattern matches them, so only key-based redaction hides them.
  fc
    .tuple(
      alnum(16, 32),
      fc.constantFrom('accessToken', 'refresh_token', 'sfdxAuthUrl', 'password', 'Authorization', 'mcp-token', 'token', 'secret', 'client_secret'),
      filler,
    )
    .chain(([secret, key, words]) =>
      fc.constantFrom<Thrown>(
        { label: `object with ${key}`, make: () => ({ message: words, [key]: secret }), secrets: [secret] },
        { label: `nested object with ${key}`, make: () => ({ code: 'E_AUTH', details: { [key]: secret, note: words } }), secrets: [secret] },
        { label: `array holding object with ${key}`, make: () => [words, { [key]: { value: secret } }], secrets: [secret] },
      ),
    ),
  fc.constantFrom<Thrown>(
    { label: 'null', make: () => null, secrets: [] },
    { label: 'undefined', make: () => undefined, secrets: [] },
    { label: 'number', make: () => 42, secrets: [] },
    { label: 'boolean', make: () => false, secrets: [] },
    { label: 'symbol', make: () => Symbol('boom'), secrets: [] },
    { label: 'empty Error', make: () => new Error(''), secrets: [] },
    { label: 'object without prototype', make: () => Object.create(null), secrets: [] },
  ),
)

type Delivery = 'sync' | 'async' | 'deferred'

function throwingHandler(thrown: Thrown, delivery: Delivery): Handler {
  switch (delivery) {
    case 'sync':
      // Not an async function: the throw happens before any promise exists.
      return (() => {
        throw thrown.make()
      }) as unknown as Handler
    case 'async':
      return async () => {
        throw thrown.make()
      }
    case 'deferred':
      return () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(thrown.make()), 0)
        })
  }
}

// --- Property --------------------------------------------------------------------

describe('Property 32: an unexpected error becomes a redacted internal_error and does not stop the server', () => {
  it('maps every thrown value to internal_error without secrets, frees the slot, audits, and keeps serving', async () => {
    await fc.assert(
      fc.asyncProperty(
        thrownValue,
        fc.constantFrom<Delivery>('sync', 'async', 'deferred'),
        fc.constantFrom<'read' | 'write'>('read', 'write'),
        // More throwing calls than the session's 4 concurrent slots.
        fc.integer({ min: 1, max: 6 }),
        async (thrown, delivery, kind, throws) => {
          const storage = new MemoryStorage()
          await storage.agentSettings.set({ enabled: true })
          const stderr: string[] = []
          const clock = Date.parse('2026-01-01T00:00:00Z')
          const extra: DispatchExtra = {
            session: {
              id: 'session-p32',
              transport: 'stdio',
              client: { name: 'test-client', version: '1.0.0' },
              capabilities: undefined,
              limiter: createSessionLimiter({ now: () => clock }),
              elicit: noElicit,
            },
          }
          const deps: DispatchDeps = {
            storage: () => storage,
            mode: () => 'sample',
            now: () => clock,
            services: () => ({ storage }) as unknown as McpServices,
            serviceAvailable: () => true,
            settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
            outputCheck: 'throw',
            stderr: (line) => stderr.push(line),
          }

          const handler = throwingHandler(thrown, delivery)
          const tool = kind === 'read' ? readTool(handler) : writeTool(handler)
          const args = kind === 'read' ? {} : { name: 'n' }

          for (let i = 0; i < throws; i += 1) {
            // Resolves, never rejects.
            const result = await dispatch(tool, args, extra, deps)
            expect(result.isError).toBe(true)
            const shape = result.structuredContent as { errorCode: string; message: string; nextAction: string }
            expect(shape.errorCode).toBe('internal_error')
            expect(shape.message.length).toBeGreaterThan(0)
            expect(shape.nextAction.length).toBeGreaterThan(0)
            const sent = JSON.stringify(result)
            for (const secret of thrown.secrets) expect(sent).not.toContain(secret)
          }

          // The slot was released after every throw: a normal call on the same session is served.
          const normal = kind === 'read' ? readTool(async () => ({ ok: true, value: { count: 1 } })) : writeTool(async () => ({ ok: true, value: { id: 'd1' } }))
          const after = await dispatch(normal, args, extra, deps)
          expect(after.isError).toBeUndefined()
          expect(after.structuredContent).toEqual(kind === 'read' ? { count: 1 } : { id: 'd1' })

          for (const line of stderr) {
            for (const secret of thrown.secrets) expect(line).not.toContain(secret)
          }

          // One audit entry per call: every throw is `error` with internal_error, the last call is ok.
          const entries = (await storage.agentAudit.list({ limit: 200 })).items
          expect(entries).toHaveLength(throws + 1)
          const [latest, ...failed] = entries
          expect(latest).toMatchObject({ outcome: 'ok', errorCode: null, sessionId: 'session-p32' })
          for (const entry of failed) expect(entry).toMatchObject({ outcome: 'error', errorCode: 'internal_error', sessionId: 'session-p32' })
          const audited = JSON.stringify(entries)
          for (const secret of thrown.secrets) expect(audited).not.toContain(secret)
        },
      ),
      { numRuns: 150 },
    )
  })
})

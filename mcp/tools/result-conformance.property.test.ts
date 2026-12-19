// Feature: mcp-server, Property 27: A successful result carries a summary of at
// most 500 characters and structured content that conforms to the output schema
//
// For any tool and any value its handler can return, the envelope's text is at
// most 500 characters, and `structuredContent` validates against the tool's
// advertised output schema.
//
// **Validates: Requirements 10.3**
//
// Two layers:
//
// 1. Pipeline: generated tools with random output schemas (strings, numbers,
//    integers, booleans, enums, nullable, arrays, records, nested objects,
//    optional fields) whose handlers return random conforming values and
//    random summaries (empty, over 500 characters, multi-byte, lone
//    surrogates, whitespace runs, planted secrets).
// 2. Catalog: the real read tools over a random sample world (Environments at
//    random levels, deployments in every status with errors and validations,
//    Approval_Requests in every status, Agent_Jobs), called with valid
//    generated inputs, following nextCursor once.
//
// Conformance is checked three ways: the tool's zod output schema, the success
// branch of the advertised JSON Schema, and the whole advertised schema, both
// with the SDK's own Ajv validator (what an MCP_Client runs on
// structuredContent). The JSON Schema closes every object, so a field the zod
// parse would strip is caught.
//
// Generated output field names are never secret-named (token, password, ...):
// redaction replaces such a value with "[redacted]" whatever its type, so a
// tool cannot declare one with a non-string type.
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { listChanges as finderListChanges, resolveSelection } from '@/lib/changes/finder'
import { setOrgDetailServiceForTests } from '@/lib/org-details/service'
import { resetConfigForTests } from '@/lib/config'
import type { DeploymentStatus } from '@/lib/deployment-types'
import { createDeploymentService } from '@/lib/deployments/service'
import { createOrgRegistry } from '@/lib/environments/registry'
import { setOrgGatewayForTests } from '@/lib/salesforce'
import { createMemoryCancellationStore, SampleOrgGateway } from '@/lib/salesforce/sample-gateway'
import { resetStorageForTests, setStorageForTests } from '@/lib/storage'
import { MemoryStorage } from '@/lib/storage/memory'
import type { ComponentError, OrgType, TestFailure, TestLevel } from '@/lib/storage/types'
import type { AgentAccessLevel } from '../access/levels'
import { bindingHash } from '../approvals/binding'
import { createApprovalService, type ApprovalStatus } from '../approvals/service'
import { ERROR_CODES } from '../errors'
import { createAgentJobService, type AgentJobKind, type AgentJobStoredStatus } from '../jobs/service'
import { type DispatchDeps, type DispatchExtra, dispatch, type ToolCallResult } from '../pipeline'
import { createSessionLimiter } from '../rate-limit'
import { isMcpSecretKey } from '../redact'
import { SUMMARY_MAX_CHARS } from '../results'
import { type JsonSchema, outputJsonSchema } from '../schema'
import type { McpServices } from '../services'
import { type AnyToolDefinition, defineTool, type ElicitationPort } from '../tool'
import { findTool } from './index'

const START = Date.parse('2026-06-01T12:00:00Z')
const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('no elicitation')) }
const validator = new AjvJsonSchemaValidator()

// --- Conformance check -----------------------------------------------------------

/** The advertised success branch, with the root's $defs so its refs resolve. */
function successBranch(schema: JsonSchema): JsonSchema {
  const [branch] = schema.anyOf as JsonSchema[]
  return schema.$defs ? { ...branch, $defs: schema.$defs } : branch
}

type Checker = { tool: AnyToolDefinition; whole: (v: unknown) => { valid: boolean; errorMessage?: string }; success: (v: unknown) => { valid: boolean; errorMessage?: string } }
const checkers = new Map<AnyToolDefinition, Checker>()

function checkerFor(tool: AnyToolDefinition): Checker {
  let checker = checkers.get(tool)
  if (!checker) {
    const schema = outputJsonSchema(tool.output)
    checker = { tool, whole: validator.getValidator(schema), success: validator.getValidator(successBranch(schema)) }
    checkers.set(tool, checker)
  }
  return checker
}

/** Property 27 for one successful envelope. */
function expectConformingSuccess(tool: AnyToolDefinition, result: ToolCallResult): void {
  const shown = JSON.stringify(result.structuredContent).slice(0, 2000)
  expect(result.isError, `${tool.name} failed: ${shown}`).toBeUndefined()
  expect(result.content).toHaveLength(1)
  expect(result.content[0].type).toBe('text')
  const text = result.content[0].text
  expect(typeof text).toBe('string')
  expect(text.length, `${tool.name} summary is ${text.length} characters`).toBeLessThanOrEqual(SUMMARY_MAX_CHARS)
  expect([...text].length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS)

  const content = result.structuredContent
  // What goes over the wire: JSON round-trip must not change it.
  expect(JSON.parse(JSON.stringify(content))).toEqual(content)
  const parsed = (tool.output as z.ZodObject).safeParse(content)
  expect(parsed.success, `${tool.name} zod: ${parsed.success ? '' : JSON.stringify(parsed.error.issues)} in ${shown}`).toBe(true)
  const { whole, success } = checkerFor(tool)
  const branch = success(content)
  expect(branch.valid, `${tool.name} success branch: ${branch.errorMessage} in ${shown}`).toBe(true)
  const all = whole(content)
  expect(all.valid, `${tool.name} advertised schema: ${all.errorMessage} in ${shown}`).toBe(true)
}

function sessionExtra(clock: () => number): DispatchExtra {
  return {
    session: {
      id: 'session-p27',
      transport: 'stdio',
      client: { name: 'test-client', version: '1.0.0' },
      capabilities: undefined,
      limiter: createSessionLimiter({ now: clock }),
      elicit: noElicit,
    },
  }
}

// --- Shared generators -------------------------------------------------------------

const alnum = (min: number, max: number) => fc.stringMatching(new RegExp(`^[A-Za-z0-9]{${min},${max}}$`))

/** Text the redaction rewrites: MCP_Tokens, bearer headers, session ids, SFDX auth URLs. */
const secretText = fc.oneof(
  fc.stringMatching(/^[A-Za-z0-9_-]{43}$/).map((body) => `odmcp_${body}`),
  alnum(20, 40).map((token) => `Authorization: Bearer ${token}`),
  fc.tuple(alnum(15, 15), alnum(40, 60)).map(([org, body]) => `00D${org}!${body}`),
  alnum(16, 30).map((secret) => `force://PlatformCLI::${secret}@example.my.salesforce.com`),
)

const loneSurrogate = fc.integer({ min: 0xd800, max: 0xdfff }).map((code) => String.fromCharCode(code))

/** Any text a handler might produce. */
const anyText = (maxLength: number) =>
  fc.oneof(
    fc.string({ maxLength }),
    fc.string({ unit: 'grapheme', maxLength }),
    fc.string({ unit: 'binary', maxLength }),
    fc.array(fc.oneof(fc.string({ unit: 'grapheme', maxLength: 8 }), loneSurrogate, fc.constantFrom(' ', '\n\t ', '   ')), { maxLength }).map((parts) => parts.join('')),
    fc.tuple(fc.string({ maxLength: 20 }), secretText, fc.string({ maxLength: 20 })).map((parts) => parts.join(' ')),
  )

/** Summaries around and far over the 500-character limit. */
const summaryText = fc.oneof(
  anyText(80),
  fc.constant(''),
  fc.constant('   \n\t  '),
  fc.tuple(fc.constantFrom('a', 'é', '生', '😀', '👩‍💻', ' '), fc.integer({ min: 450, max: 1500 })).map(([unit, n]) => unit.repeat(n)),
  fc.array(fc.oneof(fc.string({ unit: 'grapheme', minLength: 10, maxLength: 60 }), secretText), { minLength: 10, maxLength: 40 }).map((parts) => parts.join(' ')),
)

// --- Layer 1: generated tools --------------------------------------------------------

type Node =
  | { kind: 'string' | 'number' | 'int' | 'boolean' | 'record' }
  | { kind: 'enum'; values: string[] }
  | { kind: 'nullable' | 'array'; inner: Node }
  | { kind: 'object'; fields: Field[] }
type Field = { name: string; node: Node; optional: boolean }

const PROTOTYPE_NAMES = new Set(Object.getOwnPropertyNames(Object.prototype))
const fieldName = fc
  .stringMatching(/^[a-z][A-Za-z0-9]{0,10}$/)
  .filter((name) => name !== 'errorCode' && !isMcpSecretKey(name) && !PROTOTYPE_NAMES.has(name))

const leaf: fc.Arbitrary<Node> = fc.oneof(
  fc.constantFrom<Node>({ kind: 'string' }, { kind: 'number' }, { kind: 'int' }, { kind: 'boolean' }, { kind: 'record' }),
  fc.uniqueArray(fc.constantFrom('draft', 'running', 'succeeded', 'failed', 'a', 'B-2', 'pending'), { minLength: 1, maxLength: 4 }).map((values): Node => ({ kind: 'enum', values })),
)

function fieldsArb(node: fc.Arbitrary<Node>, maxLength: number): fc.Arbitrary<Field[]> {
  return fc
    .uniqueArray(fc.record({ name: fieldName, node, optional: fc.boolean() }), { selector: (f) => f.name, maxLength })
}

function nodeArb(depth: number): fc.Arbitrary<Node> {
  if (depth === 0) return leaf
  const inner = nodeArb(depth - 1)
  return fc.oneof(
    { weight: 3, arbitrary: leaf },
    { weight: 1, arbitrary: inner.map((n): Node => ({ kind: 'nullable', inner: n })) },
    { weight: 1, arbitrary: inner.map((n): Node => ({ kind: 'array', inner: n })) },
    { weight: 1, arbitrary: fieldsArb(inner, 3).map((fields): Node => ({ kind: 'object', fields })) },
  )
}

const rootFields = fieldsArb(nodeArb(2), 5)

function toZod(node: Node): z.ZodType {
  switch (node.kind) {
    case 'string':
      return z.string()
    case 'number':
      return z.number()
    case 'int':
      return z.number().int()
    case 'boolean':
      return z.boolean()
    case 'record':
      return z.record(z.string(), z.string())
    case 'enum':
      return z.enum(node.values as [string, ...string[]])
    case 'nullable':
      return toZod(node.inner).nullable()
    case 'array':
      return z.array(toZod(node.inner))
    case 'object':
      return objectZod(node.fields)
  }
}

function objectZod(fields: Field[]): z.ZodObject {
  return z.object(Object.fromEntries(fields.map((f) => [f.name, f.optional ? toZod(f.node).optional() : toZod(f.node)])))
}

const stringValue = anyText(40)

function valueArb(node: Node): fc.Arbitrary<unknown> {
  switch (node.kind) {
    case 'string':
      return stringValue
    case 'number':
      // JSON has no -0 (it is written as 0), so the wire round-trip check would flag it; use +0.
      return fc.double({ noNaN: true, noDefaultInfinity: true }).map((n) => (n === 0 ? 0 : n))
    case 'int':
      return fc.integer()
    case 'boolean':
      return fc.boolean()
    case 'record':
      return fc.dictionary(fc.string({ maxLength: 8 }), stringValue, { maxKeys: 3 })
    case 'enum':
      return fc.constantFrom(...node.values)
    case 'nullable':
      return fc.option(valueArb(node.inner), { nil: null })
    case 'array':
      return fc.array(valueArb(node.inner), { maxLength: 3 })
    case 'object':
      return objectValue(node.fields)
  }
}

function objectValue(fields: Field[]): fc.Arbitrary<Record<string, unknown>> {
  const model = Object.fromEntries(fields.map((f) => [f.name, valueArb(f.node)]))
  return fc.record(model, { requiredKeys: fields.filter((f) => !f.optional).map((f) => f.name) }) as fc.Arbitrary<Record<string, unknown>>
}

const generatedCase = rootFields.chain((fields) =>
  fc.record({
    fields: fc.constant(fields),
    value: objectValue(fields),
    summary: summaryText,
    // The handler's own summary wins over summarize; both go through redact and clip.
    via: fc.constantFrom<'handler' | 'summarize'>('handler', 'summarize'),
    readOnly: fc.boolean(),
  }),
)

describe('Property 27: a successful result has a short summary and conforming structured content', () => {
  it('generated tools: any conforming value and any summary', async () => {
    await fc.assert(
      fc.asyncProperty(generatedCase, async ({ fields, value, summary, via, readOnly }) => {
        const storage = new MemoryStorage()
        await storage.agentSettings.set({ enabled: true })
        const tool = defineTool({
          name: 'get_generated',
          title: 'Get generated',
          description: 'Returns a generated value. Changes nothing. Cannot start an Approval_Request.',
          group: 'environment',
          category: readOnly ? 'read' : 'write-local',
          needs: [],
          input: z.object({}),
          output: objectZod(fields),
          annotations: { readOnlyHint: readOnly, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          targets: () => [],
          summarize: () => summary,
          handler: async () => (via === 'handler' ? { ok: true, value, summary } : { ok: true, value }),
        })
        // The generated value is valid before the pipeline touches it.
        expect(tool.output.safeParse(value).success).toBe(true)
        const clock = START
        const deps: DispatchDeps = {
          storage: () => storage,
          mode: () => 'sample',
          now: () => clock,
          services: () => ({ storage }) as unknown as McpServices,
          serviceAvailable: () => true,
          settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
          outputCheck: 'throw',
          stderr: () => {},
        }
        const result = await dispatch(tool, {}, sessionExtra(() => clock), deps)
        expectConformingSuccess(tool, result)
      }),
      { numRuns: 200 },
    )
  })
})

// --- Layer 2: catalog read tools over a sample world ---------------------------------------

const SAMPLE_ORGS = ['dev', 'qa', 'uat', 'prod'] as const
const LEVELS: readonly (AgentAccessLevel | null)[] = ['off', 'read-only', 'non-production', 'full-with-approval', null]
const TEST_LEVELS: readonly TestLevel[] = ['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg']
const APPROVAL_STATUSES: readonly ApprovalStatus[] = ['pending', 'approved', 'consumed', 'rejected', 'expired', 'invalidated', 'canceled', 'failed_to_start']
const JOB_KINDS: readonly AgentJobKind[] = ['retrieve', 'compare', 'validation', 'deployment', 'promotion']
const STORED: readonly AgentJobStoredStatus[] = ['running', 'succeeded', 'failed', 'canceled']
const LABEL_BASES = ['Dev', 'QA', 'Ünïcode', '生産', 'Prod 🚀', 'UAT', 'x'] as const

const envSpec = fc.record({
  // `gone` is saved but not authorized: listed as unavailable with a login command.
  org: fc.constantFrom(...SAMPLE_ORGS, 'gone'),
  label: fc.constantFrom(...LABEL_BASES),
  orgType: fc.constantFrom<OrgType>('production', 'sandbox', 'scratch'),
  level: fc.constantFrom(...LEVELS),
})

const componentError: fc.Arbitrary<ComponentError> = fc.record({
  component: anyText(30),
  type: fc.constantFrom('ApexClass', 'CustomObject', 'Flow'),
  fileName: anyText(30),
  line: fc.option(fc.nat(5000), { nil: null }),
  column: fc.option(fc.nat(200), { nil: null }),
  problem: fc.oneof(anyText(80), fc.integer({ min: 1, max: 6000 }).map((n) => 'e'.repeat(n))),
})

const testFailure: fc.Arbitrary<TestFailure> = fc.record({
  className: anyText(20),
  methodName: anyText(20),
  message: anyText(80),
  stackTrace: fc.option(anyText(120), { nil: null }),
})

const deploymentSpec = fc.record({
  source: fc.nat(),
  target: fc.nat(),
  // Storage allows 1 to 80 characters.
  name: fc.oneof(anyText(60), secretText).filter((s) => s.length >= 1 && s.length <= 80),
  status: fc.constantFrom<DeploymentStatus>('draft', 'queued', 'running', 'succeeded', 'failed', 'canceled'),
  changeCount: fc.nat(4),
  validation: fc.constantFrom('none', 'running', 'succeeded', 'failed'),
  testLevel: fc.constantFrom(...TEST_LEVELS),
  errors: fc.array(componentError, { maxLength: 3 }),
  testFailures: fc.array(testFailure, { maxLength: 3 }),
  failureMessage: fc.option(anyText(80), { nil: null }),
  quick: fc.boolean(),
})

const approvalSpec = fc.record({
  deployment: fc.nat(),
  status: fc.constantFrom(...APPROVAL_STATUSES),
  expiresInMs: fc.integer({ min: -7_200_000, max: 86_400_000 }),
  client: fc.option(fc.record({ name: anyText(20), version: fc.constantFrom('1.0.0', '0.1') }), { nil: null }),
  reasons: fc.array(anyText(30), { maxLength: 2 }),
})

const jobSpec = fc.record({
  deployment: fc.option(fc.nat(), { nil: null }),
  kind: fc.constantFrom(...JOB_KINDS),
  stored: fc.constantFrom(...STORED),
  step: fc.option(anyText(30), { nil: null }),
  progress: fc.option(fc.record({ done: fc.nat(100), total: fc.option(fc.nat(100), { nil: null }) }), { nil: null }),
  result: fc.option(fc.dictionary(fc.string({ maxLength: 8 }), fc.oneof(anyText(30), fc.integer(), fc.boolean(), fc.constant(null)), { maxKeys: 3 }), { nil: null }),
  errorCode: fc.option(fc.constantFrom(...ERROR_CODES), { nil: null }),
  errorMessage: fc.option(anyText(40), { nil: null }),
  staleMs: fc.constantFrom(0, 30_000, 600_000),
})

const worldSpec = fc.record({
  enabled: fc.oneof({ weight: 6, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
  windowDays: fc.constantFrom(1, 7, 30, 365),
  elicitation: fc.boolean(),
  envs: fc.array(envSpec, { minLength: 2, maxLength: 5 }),
  deployments: fc.array(deploymentSpec, { maxLength: 4 }),
  approvals: fc.array(approvalSpec, { maxLength: 4 }),
  jobs: fc.array(jobSpec, { maxLength: 3 }),
})

/** One generated call; ids and labels are picked from the world when the call is made. */
const callSpec = fc.record({
  tool: fc.constantFrom(
    'list_environments',
    'list_changes',
    'list_deployments',
    'get_deployment',
    'list_approval_requests',
    'get_approval_request',
    'get_settings',
    'get_agent_access',
    'get_workflow_guide',
    'get_job',
  ),
  pick: fc.nat(),
  limit: fc.option(fc.integer({ min: 1, max: 200 }), { nil: undefined }),
  small: fc.boolean(),
  filter: fc.option(fc.constantFrom('a', 'account', 'apex', 'é', 'x', ''), { nil: undefined }),
  type: fc.option(fc.constantFrom('ApexClass', 'CustomObject', 'flow', 'Nope'), { nil: undefined }),
  refresh: fc.option(fc.boolean(), { nil: undefined }),
  status: fc.option(fc.nat(), { nil: undefined }),
  withFilter: fc.boolean(),
  follow: fc.boolean(),
})
type CallSpec = typeof callSpec extends fc.Arbitrary<infer T> ? T : never

type World = { labels: string[]; deploymentIds: string[]; approvalIds: string[]; jobIds: string[] }

const DISPLAY = ['draft', 'queued', 'awaiting_approval', 'running', 'succeeded', 'failed', 'canceled'] as const

function at<T>(items: readonly T[], pick: number): T | undefined {
  return items.length === 0 ? undefined : items[pick % items.length]
}

/** Valid input for the tool; references come from the world, or a well-formed unknown id. */
function argsFor(spec: CallSpec, world: World): Record<string, unknown> {
  const limit = spec.small ? Math.min(spec.limit ?? 2, 3) : spec.limit
  const page = limit === undefined ? {} : { limit }
  switch (spec.tool) {
    case 'list_changes':
      return {
        environment: at(world.labels, spec.pick) ?? 'Missing',
        ...page,
        ...(spec.filter !== undefined ? { name: spec.filter } : {}),
        ...(spec.type !== undefined ? { type: spec.type } : {}),
        ...(spec.refresh !== undefined ? { refresh: spec.refresh } : {}),
      }
    case 'list_deployments':
      return {
        ...page,
        ...(spec.status !== undefined ? { status: DISPLAY[spec.status % DISPLAY.length] } : {}),
        ...(spec.withFilter && world.labels.length > 0 ? { target: at(world.labels, spec.pick) } : {}),
      }
    case 'get_deployment':
      return { deploymentId: at(world.deploymentIds, spec.pick) ?? 'd_missing' }
    case 'list_approval_requests':
      return {
        ...page,
        ...(spec.status !== undefined ? { status: APPROVAL_STATUSES[spec.status % APPROVAL_STATUSES.length] } : {}),
        ...(spec.withFilter && world.deploymentIds.length > 0 ? { deploymentId: at(world.deploymentIds, spec.pick) } : {}),
      }
    case 'get_approval_request':
      return { approvalId: at(world.approvalIds, spec.pick) ?? 'AP9999' }
    case 'get_job':
      return { jobId: at(world.jobIds, spec.pick) ?? 'job_missing00000' }
    default:
      return {}
  }
}

let dataDir: string
const savedEnv = { source: process.env.OPENDEPLOY_ORG_SOURCE, dataDir: process.env.OPENDEPLOY_DATA_DIR }

beforeAll(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'opendeploy-mcp-p27-'))
  process.env.OPENDEPLOY_ORG_SOURCE = 'sample'
  process.env.OPENDEPLOY_DATA_DIR = dataDir
  resetConfigForTests()
})

afterAll(async () => {
  setOrgGatewayForTests(null)
  resetStorageForTests()
  for (const [key, saved] of [['OPENDEPLOY_ORG_SOURCE', savedEnv.source], ['OPENDEPLOY_DATA_DIR', savedEnv.dataDir]] as const) {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
  resetConfigForTests()
  await rm(dataDir, { recursive: true, force: true })
})

const iso = (ms: number) => new Date(ms).toISOString()

/** Builds the world in fresh storage and returns the dispatch wiring. */
async function buildWorld(spec: typeof worldSpec extends fc.Arbitrary<infer T> ? T : never) {
  let clock = START
  const now = () => clock
  setOrgDetailServiceForTests()
  const storage = new MemoryStorage({ now: () => new Date(clock) })
  setStorageForTests(storage)
  await storage.agentSettings.set({ enabled: spec.enabled, elicitationApproval: spec.elicitation })
  await storage.settings.set('recentChangesWindowDays', spec.windowDays)
  const gateway = new SampleOrgGateway({ now, cancellations: createMemoryCancellationStore() })
  setOrgGatewayForTests(gateway)

  // Environments: one per org username; labels made unique by position.
  const envs: { id: string; label: string; orgType: OrgType; username: string }[] = []
  const usedOrgs = new Set<string>()
  for (const [i, e] of spec.envs.entries()) {
    if (usedOrgs.has(e.org)) continue
    usedOrgs.add(e.org)
    const username = e.org === 'gone' ? 'gone@example.com' : `sample-${e.org}@opendeploy.sample`
    const label = `${e.label} ${i}`
    const env = await storage.environments.create({ username, alias: null, label, orgType: e.orgType, instanceUrl: null, mode: 'sample' })
    if (e.level) await storage.accessLevels.set('environment', env.id, e.level)
    envs.push({ id: env.id, label, orgType: e.orgType, username })
  }

  const registry = createOrgRegistry({ storage: () => storage, gateway: async () => gateway, mode: () => 'sample', now })
  const deployments = createDeploymentService({
    storage: () => storage,
    gateway: async () => gateway,
    registry: () => registry,
    mode: () => 'sample',
    now: () => new Date(clock),
    dataDir: () => dataDir,
  })

  // Deployments in every status.
  const sourceChanges = (await gateway.listChanges('sample-dev@opendeploy.sample', { windowDays: 30, now: new Date(clock) })).changes
  const deploymentIds: string[] = []
  for (const d of spec.deployments) {
    // Storage refuses a deployment from an Environment to itself.
    if (envs.length < 2) break
    const s = d.source % envs.length
    const source = envs[s]
    const target = envs[(s + 1 + (d.target % (envs.length - 1))) % envs.length]
    const created = await storage.deployments.create({
      mode: 'sample',
      name: d.name,
      sourceEnvId: source.id,
      targetEnvId: target.id,
      sourceUsername: source.username,
      targetUsername: target.username,
      sourceLabel: source.label,
      targetLabel: target.label,
      targetOrgType: target.orgType,
      selectionHash: 'h0',
    })
    deploymentIds.push(created.id)
    const changes = sourceChanges.slice(0, d.changeCount)
    if (changes.length > 0) await storage.deployments.saveSelection(created.id, changes, `h${d.changeCount}`)
    if (d.validation !== 'none') {
      await storage.deployments.startValidation(created.id, { testLevel: d.testLevel, selectionHash: `h${d.changeCount}` })
      if (d.validation !== 'running') {
        await storage.deployments.finishValidation(created.id, {
          status: d.validation as 'succeeded' | 'failed',
          finishedAt: iso(clock),
          quickDeployEligible: d.quick,
          errors: d.validation === 'failed' ? d.errors : [],
          testFailures: d.validation === 'failed' ? d.testFailures : [],
        })
      }
    }
    if (d.status !== 'draft') await storage.deployments.queue(created.id)
    if (d.status !== 'draft' && d.status !== 'queued') {
      await storage.deployments.markRunning(created.id, iso(clock))
      await storage.deployments.recordProgress(created.id, { steps: [{ label: 'Deploying', state: 'active' }], polledAt: iso(clock) })
      if (d.status !== 'running') {
        await storage.deployments.finish(created.id, {
          status: d.status,
          finishedAt: iso(clock),
          steps: [{ label: 'Deploying', state: d.status === 'succeeded' ? 'done' : d.status === 'failed' ? 'failed' : 'canceled' }],
          errors: d.status === 'failed' ? d.errors : [],
          testFailures: d.status === 'failed' ? d.testFailures : [],
          failureMessage: d.status === 'failed' ? d.failureMessage : null,
        })
      }
    }
    clock += 1_000
  }

  // Approval_Requests in every status.
  const approvalIds: string[] = []
  for (const [i, a] of spec.approvals.entries()) {
    if (deploymentIds.length === 0) break
    const deployment = (await storage.deployments.get(deploymentIds[a.deployment % deploymentIds.length]))!
    const binding = {
      deploymentId: deployment.id,
      selectionHash: deployment.selectionHash,
      // One pending request per binding: a distinct validation id per request.
      validationId: `0Af${String(i + 1).padStart(12, '0')}`,
      targetEnvironmentId: deployment.targetEnvId,
      targetLabel: deployment.targetLabel,
      testLevel: 'RunLocalTests' as const,
    }
    const request = await storage.approvals.create({
      kind: 'deployment',
      binding,
      bindingHash: bindingHash(binding),
      clientIdentity: a.client,
      agentJobId: null,
      requestedAt: iso(clock),
      expiresAt: iso(clock + a.expiresInMs),
    })
    approvalIds.push(request.id)
    const decided = { decidedAt: iso(clock) }
    switch (a.status) {
      case 'pending':
        break
      case 'approved':
      case 'consumed':
      case 'failed_to_start':
        await storage.approvals.transition(request.id, ['pending'], 'approved', { ...decided, approverChannel: 'ui' })
        if (a.status !== 'approved') {
          await storage.approvals.transition(request.id, ['approved'], a.status, a.status === 'failed_to_start' ? { failureReasons: a.reasons } : {})
        }
        break
      case 'invalidated':
        await storage.approvals.transition(request.id, ['pending'], 'invalidated', { ...decided, invalidatedBy: 'selection' })
        break
      default:
        await storage.approvals.transition(request.id, ['pending'], a.status, decided)
    }
    clock += 1_000
  }

  // Agent_Jobs, some linked to deployments, some stale.
  const jobIds: string[] = []
  for (const [i, j] of spec.jobs.entries()) {
    const id = `job_p27${String(i).padStart(9, '0')}`
    const deploymentId = j.deployment !== null && deploymentIds.length > 0 ? deploymentIds[j.deployment % deploymentIds.length] : null
    await storage.agentJobs.create({
      id,
      kind: j.kind,
      mode: 'sample',
      phase: 'tracking',
      ownerId: 'other-owner',
      heartbeatAt: clock - j.staleMs,
      cancelRequested: false,
      deploymentId,
      validationJobId: null,
      promotionId: null,
      projectId: null,
      pipelineRunId: null,
      approvalId: null,
      step: j.step,
      progress: j.progress,
      storedStatus: j.stored,
      result: j.stored === 'running' ? null : j.result,
      errorCode: j.stored === 'failed' ? j.errorCode : null,
      errorMessage: j.stored === 'failed' ? j.errorMessage : null,
      clientName: 'test-client',
      clientVersion: '1.0.0',
      sessionId: 'session-p27',
      createdAt: iso(clock),
      finishedAt: j.stored === 'running' ? null : iso(clock),
    })
    jobIds.push(id)
  }

  const approvals = createApprovalService({
    storage: () => storage,
    now,
    // The live binding equals the stored one: nothing changed since the request.
    capture: {
      captureBinding: async (deploymentId: string) => {
        const [request] = await storage.approvals.list({ deploymentId })
        return { ok: true, binding: request!.binding }
      },
    } as unknown as Parameters<typeof createApprovalService>[0]['capture'],
  })
  const jobs = createAgentJobService({
    storage: () => storage,
    mode: () => 'sample',
    now,
    stderr: () => undefined,
    cancelDeployment: (id) => deployments.cancel(id),
    cancelValidation: (id) => deployments.cancelValidation(id),
  })
  const services = {
    storage,
    registry,
    finder: { listChanges: finderListChanges, resolveSelection },
    deployments,
    approvals,
    jobs,
    projects: null,
    stories: null,
    pipelines: null,
    promotions: null,
    clock: { now: () => new Date(clock) },
  } as unknown as McpServices

  const extra = sessionExtra(now)
  const deps: DispatchDeps = {
    storage: () => storage,
    mode: () => 'sample',
    now,
    services: () => services,
    serviceAvailable: () => true,
    settingsAddress: () => 'http://127.0.0.1:3000/settings/agent',
    outputCheck: 'throw',
    stderr: () => {},
  }
  const world: World = { labels: envs.map((e) => e.label), deploymentIds, approvalIds, jobIds }
  const call = async (tool: AnyToolDefinition, args: Record<string, unknown>) => {
    clock += 2_000
    return dispatch(tool, args, extra, deps)
  }
  return { world, call }
}

describe('Property 27: real read tools over a sample world', () => {
  it('every successful result of a catalog read tool has a short summary and conforming content', async () => {
    const successes = new Map<string, number>()
    await fc.assert(
      fc.asyncProperty(worldSpec, fc.array(callSpec, { minLength: 1, maxLength: 8 }), async (spec, calls) => {
        const { world, call } = await buildWorld(spec)
        for (const c of calls) {
          const tool = findTool(c.tool)!
          expect(tool, c.tool).toBeDefined()
          const args = argsFor(c, world)
          const result = await call(tool, args)
          if (result.isError) continue
          successes.set(tool.name, (successes.get(tool.name) ?? 0) + 1)
          expectConformingSuccess(tool, result)
          // The next page of a list keeps conforming.
          const next = (result.structuredContent as { nextCursor?: string | null }).nextCursor
          if (c.follow && typeof next === 'string') {
            const page = await call(tool, { ...args, cursor: next })
            if (!page.isError) expectConformingSuccess(tool, page)
          }
        }
      }),
      { numRuns: 100 },
    )
    // Every tool produced successes to check, so the property is not vacuous.
    for (const name of ['list_environments', 'list_changes', 'list_deployments', 'get_deployment', 'list_approval_requests', 'get_approval_request', 'get_settings', 'get_agent_access', 'get_workflow_guide', 'get_job']) {
      expect(successes.get(name) ?? 0, `${name} never succeeded`).toBeGreaterThan(0)
    }
  }, 300_000)
})

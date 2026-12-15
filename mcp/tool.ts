// Tool framework types and `defineTool` (R10).
//
// Every tool is one `ToolDefinition`, made with `defineTool`. The catalog in
// `mcp/tools/index.ts` feeds `tools/list`, `tools/call`, the README table, and
// the contract tests. `ToolDefinition` satisfies `ToolDescriptor` and
// `ToolTargets` structurally, so the pipeline can pass a definition straight
// to `loadTargetFacts` and `authorize`.
//
// This module must stay free of `lib/api/*` and `next/*`: the stdio bundle
// built from `cli/main.ts` reaches it (cli/build.test.ts).
import type { ClientCapabilities } from '@modelcontextprotocol/sdk/types.js'
import type { z } from 'zod'
import type { TargetFacts } from './access/authorize'
import type { ToolCategory } from './access/levels'
import type { ErrorSource, InputIssue } from './errors'
import { IdempotencyKey, inputJsonSchema, outputJsonSchema } from './schema'
import type { McpServices } from './services'

/** The local-projects-and-version-control services a tool needs; `not_available` names one (R17.5). */
export type ServiceArea = 'projects' | 'git' | 'pipeline'

/** Every ServiceArea, in a stable order. */
export const SERVICE_AREAS = ['projects', 'git', 'pipeline'] as const satisfies readonly ServiceArea[]

/** The catalog section a tool belongs to (README table, Workflow_Guide). */
export type ToolGroup = 'environment' | 'deployment' | 'project' | 'git' | 'story' | 'pipeline' | 'approval' | 'job' | 'org' | 'data' | 'meta'

/** The client name and version an MCP_Client reports at initialize. Self-reported, not authenticated. */
export type ClientIdentity = { name: string; version: string }

/** Ids of records a tool call read or changed, copied into the audit entry (R23.1). */
export type RelatedIds = {
  deploymentId?: string
  promotionId?: string
  pipelineRunId?: string
  storyId?: string
  approvalId?: string
  jobId?: string
}

/** All four are always present on a registered tool (R10.6). */
export type ToolAnnotations = {
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

/** The four annotation names, in the order the README table lists them. */
export const ANNOTATION_KEYS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const satisfies readonly (keyof ToolAnnotations)[]

/**
 * What `authorize` needs to know about a tool. `category` is the category for
 * this call: the pipeline passes the result of `categoryFor` when the tool
 * has one, otherwise the base category.
 */
export type ToolDescriptor = {
  name: string
  category: ToolCategory
  annotations: Pick<ToolAnnotations, 'readOnlyHint'>
}

/**
 * A record a call reads or changes, so `loadTargetFacts` can resolve the
 * Environments and Local_Projects behind it (R6.6).
 *
 * - `environment` and `project` take a label (an id is accepted too).
 *   `role: 'read'` marks an Environment the call only reads, such as a
 *   deployment source; it still counts for the effective level but never
 *   makes the call a production write. Absent means `change`.
 * - `deployment` resolves to its target Environment, its source Environment
 *   (org sources) or its Local_Project (project and promotion sources).
 * - `job` and `approval` resolve through their linked deployment, promotion,
 *   and project.
 * - `promotion` and `story` ids are unique per project only, so they carry
 *   the project label.
 * - `stage` names a pipeline stage (id, Environment_Branch, or Environment
 *   label), for promotion tools before a Promotion exists.
 * - `branch` names the branch a Git tool would change, for the
 *   protected-branch guard (R9.5).
 * - `dev_hub` is the current mode's Designated_Dev_Hub, for every scratch
 *   org tool (org-lifecycle R13.3, R13.4).
 * - `scratch_org` names a scratch org by username or alias; it also adds the
 *   Dev Hub and, when the org is saved, its Environment (org-lifecycle R13.6, R13.7).
 * - `migration_plan`, `migration_run`, and `data_comparison` name a record of
 *   the Data_Migrator by id; each resolves to its source Environment (read)
 *   and its target Environment. The target is read too unless `targetRole`
 *   is `change`, which only `start_migration_run` uses (bulk-data-migration
 *   R14.2, R14.3).
 */
export type TargetRef =
  | { scope: 'environment'; label: string; role?: 'read' | 'change' }
  | { scope: 'project'; label: string }
  | { scope: 'deployment'; id: string }
  | { scope: 'job' | 'approval'; id: string }
  | { scope: 'promotion' | 'story'; project: string; id: string }
  | { scope: 'stage'; project: string; stage: string }
  | { scope: 'branch'; project: string; name: string }
  | { scope: 'dev_hub' }
  | { scope: 'scratch_org'; org: string }
  | { scope: 'migration_plan'; id: string; targetRole?: 'read' | 'change' }
  | { scope: 'migration_run' | 'data_comparison'; id: string }

/** The part of a tool definition `loadTargetFacts` calls. */
export type ToolTargets<I> = {
  targets(input: I): TargetRef[]
}

/** The form-mode elicitation answer, as the SDK returns it. */
export type ElicitationAnswer = {
  action: 'accept' | 'decline' | 'cancel'
  content?: Record<string, string | number | boolean | string[]>
}

/**
 * Sends a form-mode elicitation request to this session's MCP_Client (R8).
 * `supported` is false when the client declared no `elicitation` capability;
 * `request` then rejects without sending anything.
 */
export type ElicitationPort = {
  supported: boolean
  request(
    params: { message: string; requestedSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] } },
    signal?: AbortSignal,
  ): Promise<ElicitationAnswer>
}

/** What a handler receives besides its parsed input. */
export type ToolContext = {
  session: {
    id: string
    transport: 'stdio' | 'http'
    client: ClientIdentity | null
    capabilities: ClientCapabilities | undefined
  }
  /** The SDK's request signal. */
  signal: AbortSignal
  now(): Date
  /** Injected domain services, so tests use fakes. */
  services: McpServices
  /** A no-op when the request carries no progress token. */
  progress(update: { step: string; done?: number; total?: number }): void
  elicit: ElicitationPort
}

/** A handler's outcome. Throwing is also allowed; the pipeline maps it with `toToolError({ from: 'thrown' })`. */
export type HandlerResult<T> =
  | { ok: true; value: T; related?: RelatedIds; summary?: string }
  | { ok: false; failure: ErrorSource; related?: RelatedIds }

export type ToolDefinition<I extends z.ZodObject = z.ZodObject, O extends z.ZodObject = z.ZodObject> = {
  /** snake_case, verb first (R10.1). */
  name: string
  title: string
  /** States what the tool changes and whether it can start an Approval_Request (R10.5). */
  description: string
  group: ToolGroup
  /** Base category; see mcp/access/authorize.ts. */
  category: ToolCategory
  /** Empty for tools that work on the current app (R17.5). */
  needs: readonly ServiceArea[]
  /**
   * The validated input. For a mutating tool (`readOnlyHint: false`)
   * `defineTool` has added an optional `idempotencyKey` field (R18.1), which
   * the pipeline consumes; handlers can ignore it.
   */
  input: I
  output: O
  annotations: ToolAnnotations
  /**
   * Cross-field input rules the schema cannot state without a refinement,
   * such as "exactly one of a or b". Runs in the validate stage right after
   * the schema parse succeeds, before target lookup; any issue returned makes
   * the call `invalid_input` naming those paths (R10.4). Must be pure: rules
   * that need stored state belong in the handler. Not part of the advertised
   * JSON Schema; describe the rule in the field descriptions instead.
   */
  crossCheck?(input: z.infer<I>): InputIssue[]
  /** Labels this call reads or changes, so authorize can resolve their levels (R6.6). */
  targets(input: z.infer<I>): TargetRef[]
  /** Raises the category once the target is known, for example validate_deployment against production. */
  categoryFor?(input: z.infer<I>, facts: TargetFacts): ToolCategory
  /** Output fields that may be cut when the cap is hit, by JSON path (R19.3). */
  truncatable?: readonly string[]
  /** Clipped to 500 characters by the pipeline (R10.3). */
  summarize(output: z.infer<O>): string
  handler(input: z.infer<I>, ctx: ToolContext): Promise<HandlerResult<z.infer<O>>>
}

/** A definition of any shape, as stored in the catalog array. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyToolDefinition = ToolDefinition<any, any>

/** The name a mutating tool's Idempotency_Key field has (R18.1). */
export const IDEMPOTENCY_KEY_FIELD = 'idempotencyKey'

const TOOL_NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/
const TOOL_GROUPS: ReadonlySet<string> = new Set<ToolGroup>(['environment', 'deployment', 'project', 'git', 'story', 'pipeline', 'approval', 'job', 'org', 'data', 'meta'])
const TOOL_CATEGORIES: ReadonlySet<string> = new Set<ToolCategory>([
  'meta',
  'read',
  'write-local',
  'write-remote',
  'org-nonprod-write',
  'org-prod-validate',
  'org-prod-write',
  'scratch-org-write',
  'data-nonprod-write',
])
const AREAS: ReadonlySet<string> = new Set<string>(SERVICE_AREAS)

/** A tool definition that breaks a framework rule. Thrown at module load, so a bad tool never registers. */
export class ToolDefinitionError extends Error {
  constructor(
    readonly tool: string,
    message: string,
  ) {
    super(`Tool "${tool}": ${message}`)
    this.name = 'ToolDefinitionError'
  }
}

/**
 * Checks a tool definition and returns it ready for the catalog.
 *
 * - The name is lowercase snake_case (R10.1); title and description are set (R10.5).
 * - All four annotations are present booleans (R10.6), and a read-only tool is not destructive.
 * - Neither schema uses `transform`, `refine` (including `superRefine` and
 *   `check` with a custom function), or `z.custom` / `z.instanceof`: they
 *   would be silently dropped from the advertised JSON Schema or would not
 *   convert. Pure cross-field rules go in `crossCheck`, which the validate
 *   stage runs; rules that need stored state stay in the handler.
 * - `crossCheck`, when given, is a function.
 * - Both schemas convert to JSON Schema (R10.2).
 * - A mutating tool gets an optional `idempotencyKey` field (R18.1). A tool
 *   may not declare that field itself.
 */
export function defineTool<I extends z.ZodObject, O extends z.ZodObject>(spec: ToolDefinition<I, O>): ToolDefinition<I, O> {
  const name = typeof spec.name === 'string' ? spec.name : String(spec.name)
  const fail = (message: string): never => {
    throw new ToolDefinitionError(name, message)
  }

  if (!TOOL_NAME.test(name)) fail('the name must be lowercase snake_case starting with a verb, such as "list_environments".')
  if (typeof spec.title !== 'string' || spec.title.trim() === '') fail('a title is required.')
  if (typeof spec.description !== 'string' || spec.description.trim() === '') {
    fail('a description stating what the tool changes is required.')
  }
  if (!TOOL_GROUPS.has(spec.group)) fail(`unknown group "${String(spec.group)}".`)
  if (!TOOL_CATEGORIES.has(spec.category)) fail(`unknown category "${String(spec.category)}".`)
  if (!Array.isArray(spec.needs)) fail('needs must be an array of service areas (empty when none).')
  for (const area of spec.needs) if (!AREAS.has(area)) fail(`unknown service area "${String(area)}".`)

  const annotations = spec.annotations as Partial<Record<string, unknown>> | undefined
  if (annotations === null || typeof annotations !== 'object') fail('all four annotations are required.')
  const missing = ANNOTATION_KEYS.filter((key) => typeof annotations![key] !== 'boolean')
  if (missing.length > 0) fail(`annotations must set ${missing.join(', ')} explicitly to true or false.`)
  if (spec.annotations.readOnlyHint && spec.annotations.destructiveHint) {
    fail('a tool with readOnlyHint true cannot have destructiveHint true.')
  }

  for (const fn of ['targets', 'summarize', 'handler'] as const) {
    if (typeof spec[fn] !== 'function') fail(`${fn} must be a function.`)
  }
  if (spec.crossCheck !== undefined && typeof spec.crossCheck !== 'function') fail('crossCheck must be a function when given.')

  if (!isZodObject(spec.input)) fail('input must be a zod object schema.')
  if (!isZodObject(spec.output)) fail('output must be a zod object schema.')
  const unsupported = [...findUnsupported(spec.input, 'input'), ...findUnsupported(spec.output, 'output')]
  if (unsupported.length > 0) {
    fail(
      `schemas must not use transform, refine, or z.custom on the advertised shape; found ${unsupported.join('; ')}. ` +
        'Declare the fields plainly and check cross-field rules after parsing.',
    )
  }
  if (IDEMPOTENCY_KEY_FIELD in spec.input.shape) {
    fail(`"${IDEMPOTENCY_KEY_FIELD}" is reserved; defineTool adds it to mutating tools.`)
  }

  const input = spec.annotations.readOnlyHint
    ? spec.input
    : (spec.input.extend({ [IDEMPOTENCY_KEY_FIELD]: IdempotencyKey.optional() }) as unknown as I)

  try {
    inputJsonSchema(input)
    outputJsonSchema(spec.output)
  } catch (error) {
    fail(`a schema does not convert to JSON Schema: ${error instanceof Error ? error.message : String(error)}`)
  }

  return { ...spec, input, annotations: pickAnnotations(spec.annotations) }
}

/** Exactly the four annotations, so a stray key never reaches `tools/list`. */
function pickAnnotations(a: ToolAnnotations): ToolAnnotations {
  return {
    readOnlyHint: a.readOnlyHint,
    destructiveHint: a.destructiveHint,
    idempotentHint: a.idempotentHint,
    openWorldHint: a.openWorldHint,
  }
}

// --- Schema inspection -------------------------------------------------------

type ZodInternals = { _zod: { def: Record<string, unknown> & { type: string; checks?: unknown[] } } }

function isZodSchema(value: unknown): value is ZodInternals {
  return typeof value === 'object' && value !== null && '_zod' in value && typeof (value as ZodInternals)._zod?.def?.type === 'string'
}

function isZodObject(value: unknown): value is z.ZodObject {
  return isZodSchema(value) && value._zod.def.type === 'object'
}

function hasCustomCheck(schema: ZodInternals): boolean {
  const checks = schema._zod.def.checks
  if (!Array.isArray(checks)) return false
  return checks.some((check) => isZodCheck(check) && check._zod.def.check === 'custom')
}

function isZodCheck(value: unknown): value is { _zod: { def: { check: string } } } {
  return typeof value === 'object' && value !== null && '_zod' in value
}

/**
 * Paths (such as `input.filters.name`) where the schema uses a transform, a
 * refinement, or a custom type. Walks every child schema in the definition, so
 * wrappers (optional, default, nullable), unions, arrays, records, pipes, and
 * lazy schemas are all covered.
 */
export function findUnsupported(schema: unknown, root = '$'): string[] {
  const found: string[] = []
  const seen = new Set<unknown>()

  const visit = (node: unknown, path: string): void => {
    if (!isZodSchema(node) || seen.has(node)) return
    seen.add(node)
    const def = node._zod.def
    if (def.type === 'transform') found.push(`transform at ${path}`)
    else if (def.type === 'custom') found.push(`z.custom at ${path}`)
    if (hasCustomCheck(node)) found.push(`refine at ${path}`)

    if (def.type === 'lazy' && typeof def.getter === 'function') {
      visit((def.getter as () => unknown)(), path)
      return
    }
    for (const [key, value] of Object.entries(def)) {
      if (key === 'checks' || key === 'type') continue
      if (key === 'shape' && isPlainRecord(value)) {
        for (const [field, child] of Object.entries(value)) visit(child, `${path}.${field}`)
      } else if (Array.isArray(value)) {
        value.forEach((child, index) => visit(child, `${path}[${index}]`))
      } else {
        visit(value, path)
      }
    }
  }

  visit(schema, root)
  return found
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isZodSchema(value)
}

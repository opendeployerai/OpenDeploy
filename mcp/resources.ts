// Read-only resources (R22.1, R22.2, R22.3, R22.5, R6.7, R19.4).
//
// Seven URI templates, registered with `registerResource` and
// `ResourceTemplate`:
//
//   opendeploy://deployments/{id}                  get_deployment output
//   opendeploy://jobs/{id}                         AgentJobView (get_job)
//   opendeploy://jobs/{id}/log{?cursor}            the redacted step log, 48 KB pages
//   opendeploy://approvals/{id}                    get_approval_request output
//   opendeploy://pipelines/{id}                    get_pipeline output; {id} is the Local_Project id
//   opendeploy://promotions/{id}                   get_promotion output; {id} is `<projectId>:<promotionId>`, percent-encoded
//   opendeploy://projects/{id}/sfdx-project.json   the file text
//
// Every read is authorized as a `read` call on the resource's targets with
// `loadTargetFacts` and `authorize`, the same rules as a read-only tool
// (R22.5). A missing id, a target at `off`, and Agent_Access off all give the
// same `ResourceNotFound` error, so a hidden object is never confirmed
// (R6.7). Every content goes through `redactResult` (R19.4).
//
// The JSON readers call the matching tool handlers, so a resource and its
// tool never drift apart. `readResource` and `listResources` are plain
// functions over injected deps; `registerResources` wires them to an
// McpServer. The URI builders are shared with the change detector (12.4).
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { promises as fs } from 'node:fs'
import { type McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js'
import { UriTemplate, type Variables } from '@modelcontextprotocol/sdk/shared/uriTemplate.js'
import { ErrorCode, McpError, type ReadResourceResult, type Resource } from '@modelcontextprotocol/sdk/types.js'
import { getConfig } from '@/lib/config'
import { toDeploymentResource } from '@/lib/deployments/view'
import type { LocalProject } from '@/lib/projects/types'
import type { Deployment, OrgSourceMode, Storage } from '@/lib/storage/types'
import { authorize, loadTargetFacts } from './access/authorize'
import { resolveReadablePath } from './access/file-allow-list'
import type { AgentJobRecord, AgentJobView } from './jobs/service'
import { redactResult } from './redact'
import { decodeCursor, encodeCursor, hashFilters, pageText, truncateUtf8 } from './results'
import type { McpServices } from './services'
import type { AnyToolDefinition, ElicitationPort, TargetRef, ToolContext } from './tool'
import { createApprovalTools } from './tools/approvals'
import { getDeployment } from './tools/deployments'
import { getJob } from './tools/jobs'
import { createGetPipeline, createGetPromotion, promotionRef } from './tools/pipelines'

// --- Constants ------------------------------------------------------------------

/** The MCP error code for a resource that does not exist (or is hidden). */
export const RESOURCE_NOT_FOUND = -32002

/** Bytes of log text per page; the cursor line keeps a page well under 64 KB (R22.3). */
export const LOG_PAGE_BYTES = 48 * 1024

/** `resources/list` returns at most this many resources. */
export const LIST_MAX = 50

/** At most this many deployments in `resources/list`. */
export const LIST_DEPLOYMENTS = 20

/** The sfdx-project.json resource serves at most this much of the file. */
export const PROJECT_FILE_MAX_BYTES = 256 * 1024

/** Prefix of the last line of a log page that has a next page. */
export const LOG_NEXT_PREFIX = 'next cursor: '

const JSON_MIME = 'application/json'
const TEXT_MIME = 'text/plain'
const CURSOR_TOOL = 'opendeploy://jobs/log'

// --- URIs -----------------------------------------------------------------------

const seg = (value: string) => encodeURIComponent(value)

/** Builds resource URIs. Ids are percent-encoded. */
export const resourceUris = {
  deployment: (id: string) => `opendeploy://deployments/${seg(id)}`,
  job: (id: string) => `opendeploy://jobs/${seg(id)}`,
  jobLog: (id: string, cursor?: string) => `opendeploy://jobs/${seg(id)}/log${cursor ? `?cursor=${seg(cursor)}` : ''}`,
  approval: (id: string) => `opendeploy://approvals/${seg(id)}`,
  /** A pipeline is addressed by its Local_Project id. */
  pipeline: (projectId: string) => `opendeploy://pipelines/${seg(projectId)}`,
  /** `opendeploy://promotions/<projectId>%3A<promotionId>`. */
  promotion: (projectId: string, promotionId: string) => promotionRef(projectId, promotionId),
  projectFile: (projectId: string) => `opendeploy://projects/${seg(projectId)}/sfdx-project.json`,
} as const

export type ParsedResourceUri =
  | { kind: 'deployment'; id: string }
  | { kind: 'job'; id: string }
  | { kind: 'job-log'; id: string; cursor: string | null }
  | { kind: 'approval'; id: string }
  | { kind: 'pipeline'; projectId: string }
  | { kind: 'promotion'; projectId: string; promotionId: string }
  | { kind: 'project-file'; projectId: string }

const SEG = '([^/?#]+)'
const PATTERNS: { re: RegExp; build(parts: string[], query: URLSearchParams): ParsedResourceUri | null }[] = [
  { re: new RegExp(`^opendeploy://deployments/${SEG}$`), build: ([id]) => ({ kind: 'deployment', id }) },
  { re: new RegExp(`^opendeploy://jobs/${SEG}$`), build: ([id]) => ({ kind: 'job', id }) },
  {
    re: new RegExp(`^opendeploy://jobs/${SEG}/log$`),
    build: ([id], query) => ({ kind: 'job-log', id, cursor: query.get('cursor') }),
  },
  { re: new RegExp(`^opendeploy://approvals/${SEG}$`), build: ([id]) => ({ kind: 'approval', id }) },
  { re: new RegExp(`^opendeploy://pipelines/${SEG}$`), build: ([projectId]) => ({ kind: 'pipeline', projectId }) },
  {
    re: new RegExp(`^opendeploy://promotions/${SEG}$`),
    build: ([ref]) => {
      // Promotion ids (P0001) never hold a colon; project ids might.
      const at = ref.lastIndexOf(':')
      if (at <= 0 || at === ref.length - 1) return null
      return { kind: 'promotion', projectId: ref.slice(0, at), promotionId: ref.slice(at + 1) }
    },
  },
  {
    re: new RegExp(`^opendeploy://projects/${SEG}/sfdx-project\\.json$`),
    build: ([projectId]) => ({ kind: 'project-file', projectId }),
  },
]

/** Parses one of the seven resource URIs, or returns null. Path segments are percent-decoded. */
export function parseResourceUri(uri: string): ParsedResourceUri | null {
  const queryAt = uri.indexOf('?')
  const base = queryAt < 0 ? uri : uri.slice(0, queryAt)
  const query = new URLSearchParams(queryAt < 0 ? '' : uri.slice(queryAt + 1))
  for (const { re, build } of PATTERNS) {
    const m = re.exec(base)
    if (!m) continue
    try {
      const parts = m.slice(1).map((p) => decodeURIComponent(p))
      if (parts.some((p) => p.length === 0)) return null
      return build(parts, query)
    } catch {
      return null
    }
  }
  return null
}

// --- Errors ---------------------------------------------------------------------

/** The one error for a missing, hidden, or access-off resource (R6.7). */
export function resourceNotFound(uri: string): McpError {
  return new McpError(RESOURCE_NOT_FOUND as ErrorCode, 'Resource not found', { uri })
}

// --- Deps -----------------------------------------------------------------------

export type ResourceDeps = {
  services: () => McpServices
  /** Defaults to `services().storage`. */
  storage?: () => Storage
  /** The Org_Data_Source; defaults to the process configuration. */
  mode?: () => OrgSourceMode
  /** Defaults to `services().clock.now()`. */
  now?: () => Date
  /** Reads the project file; defaults to `fs.readFile`. */
  readFile?: (absolutePath: string) => Promise<Buffer>
}

type Resolved = {
  services: McpServices
  storage: Storage
  mode: OrgSourceMode
  now: () => Date
  readFile: (absolutePath: string) => Promise<Buffer>
}

function resolve(deps: ResourceDeps): Resolved {
  const services = deps.services()
  return {
    services,
    storage: deps.storage ? deps.storage() : services.storage,
    mode: deps.mode ? deps.mode() : getConfig().orgSource,
    now: deps.now ?? (() => services.clock.now()),
    readFile: deps.readFile ?? ((p) => fs.readFile(p)),
  }
}

// --- Authorization ----------------------------------------------------------------

/** Resource reads are authorized as read-only tool calls (R22.5). */
const READ_DESCRIPTOR = { name: 'resources/read', category: 'read' as const, annotations: { readOnlyHint: true } }

/** True when Agent_Access is on and every target resolves and is visible at a read level. */
async function canRead(r: Pick<Resolved, 'storage' | 'mode'>, refs: TargetRef[]): Promise<boolean> {
  const settings = await r.storage.agentSettings.get()
  if (!settings.enabled) return false
  const loaded = await loadTargetFacts({ targets: () => refs }, undefined, { storage: () => r.storage, mode: () => r.mode })
  if (!loaded.ok) return false
  return authorize(READ_DESCRIPTOR, { settings: { enabled: true }, targets: loaded.facts, client: null }).allow
}

function targetsOf(parsed: ParsedResourceUri): TargetRef[] {
  switch (parsed.kind) {
    case 'deployment':
      return [{ scope: 'deployment', id: parsed.id }]
    case 'job':
    case 'job-log':
      return [{ scope: 'job', id: parsed.id }]
    case 'approval':
      return [{ scope: 'approval', id: parsed.id }]
    case 'pipeline':
    case 'project-file':
      return [{ scope: 'project', label: parsed.projectId }]
    case 'promotion':
      return [{ scope: 'promotion', project: parsed.projectId, id: parsed.promotionId }]
  }
}

/**
 * True when `uri` is one of the seven resource URIs and a read of it would be
 * authorized now (Agent_Access on, every target visible). The change detector
 * uses it so a notification never confirms a hidden object (R6.7). It does not
 * check that the object exists.
 */
export async function isResourceVisible(
  uri: string,
  deps: { storage: () => Storage; mode?: () => OrgSourceMode },
): Promise<boolean> {
  const parsed = parseResourceUri(uri)
  if (!parsed) return false
  const r = { storage: deps.storage(), mode: deps.mode ? deps.mode() : getConfig().orgSource }
  return canRead(r, targetsOf(parsed))
}

// --- Tool handlers as readers ------------------------------------------------------

const noElicit: ElicitationPort = { supported: false, request: () => Promise.reject(new Error('Resources do not elicit.')) }

function readContext(r: Resolved): ToolContext {
  return {
    session: { id: 'resources', transport: 'stdio', client: null, capabilities: undefined },
    signal: new AbortController().signal,
    now: r.now,
    services: r.services,
    progress: () => undefined,
    elicit: noElicit,
  }
}

/** Runs a read tool's handler; any failure reads as not found. */
async function runTool(tool: AnyToolDefinition, rawInput: Record<string, unknown>, r: Resolved, uri: string): Promise<Record<string, unknown>> {
  const input = tool.input.parse(rawInput)
  const result = await tool.handler(input, readContext(r))
  if (!result.ok) throw resourceNotFound(uri)
  return result.value as Record<string, unknown>
}

function findTool(tools: readonly AnyToolDefinition[], name: string): AnyToolDefinition {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`resources: tool ${name} is missing`)
  return tool
}

/** The approval, pipeline, and promotion tools, built once per mode reader. */
function readTools(mode: () => OrgSourceMode) {
  return {
    approval: findTool(createApprovalTools({ mode }), 'get_approval_request'),
    pipeline: createGetPipeline() as AnyToolDefinition,
    promotion: createGetPromotion() as AnyToolDefinition,
  }
}

function jsonContent(uri: string, value: unknown): ReadResourceResult {
  return { contents: [{ uri, mimeType: JSON_MIME, text: JSON.stringify(redactResult(value), null, 2) }] }
}

// --- Reader -----------------------------------------------------------------------

/**
 * Reads one resource. Throws `ResourceNotFound` (-32002) for an unknown URI,
 * a missing id, a hidden target, or Agent_Access off, and `InvalidParams`
 * for a bad log cursor.
 */
export async function readResource(uri: string, deps: ResourceDeps): Promise<ReadResourceResult> {
  const parsed = parseResourceUri(uri)
  if (!parsed) throw resourceNotFound(uri)
  const r = resolve(deps)
  if (!(await canRead(r, targetsOf(parsed)))) throw resourceNotFound(uri)
  const tools = readTools(() => r.mode)

  switch (parsed.kind) {
    case 'deployment':
      return jsonContent(uri, await runTool(getDeployment, { deploymentId: parsed.id }, r, uri))
    case 'job': {
      const out = await runTool(getJob, { jobId: parsed.id }, r, uri)
      return jsonContent(uri, out.job)
    }
    case 'job-log':
      return readJobLog(uri, parsed.id, parsed.cursor, r)
    case 'approval': {
      const out = await runTool(tools.approval, { approvalId: parsed.id }, r, uri)
      return jsonContent(uri, out.approval)
    }
    case 'pipeline':
      return jsonContent(uri, await readPipeline(tools.pipeline, parsed.projectId, r, uri))
    case 'promotion':
      return jsonContent(uri, await runTool(tools.promotion, { project: parsed.projectId, promotionId: parsed.promotionId }, r, uri))
    case 'project-file':
      return readProjectFile(uri, parsed.projectId, r)
  }
}

/** get_pipeline with every story page joined, so the resource holds the whole board. */
async function readPipeline(tool: AnyToolDefinition, projectId: string, r: Resolved, uri: string): Promise<Record<string, unknown>> {
  let out = await runTool(tool, { project: projectId, limit: 200 }, r, uri)
  const items = [...(out.items as unknown[])]
  while (typeof out.nextCursor === 'string') {
    out = await runTool(tool, { project: projectId, limit: 200, cursor: out.nextCursor }, r, uri)
    items.push(...(out.items as unknown[]))
  }
  const whole: Record<string, unknown> = { ...out, items, total: items.length }
  delete whole.nextCursor
  delete whole.pageShortened
  return whole
}

async function projectOfMode(r: Resolved, projectId: string): Promise<LocalProject | null> {
  const projects = await r.storage.projects.list({ mode: r.mode })
  return projects.find((p) => p.id === projectId) ?? null
}

async function readProjectFile(uri: string, projectId: string, r: Resolved): Promise<ReadResourceResult> {
  const project = await projectOfMode(r, projectId)
  if (!project) throw resourceNotFound(uri)
  const decision = await resolveReadablePath(project, 'sfdx-project.json')
  if (!decision.ok) throw resourceNotFound(uri)
  let bytes: Buffer
  try {
    bytes = await r.readFile(decision.absolutePath)
  } catch {
    throw resourceNotFound(uri)
  }
  const text = truncateUtf8(bytes.toString('utf8'), PROJECT_FILE_MAX_BYTES)
  return { contents: [{ uri, mimeType: JSON_MIME, text: redactResult(text) }] }
}

// --- Job log ------------------------------------------------------------------------

function logCursor(jobId: string, offset: number): string {
  return encodeCursor({ v: 1, t: CURSOR_TOOL, f: hashFilters({ jobId }), k: String(offset) })
}

function logOffset(jobId: string, cursor: string): number | null {
  const body = decodeCursor(cursor)
  if (!body || body.t !== CURSOR_TOOL || body.f !== hashFilters({ jobId }) || typeof body.k !== 'string') return null
  if (!/^\d+$/.test(body.k)) return null
  return Number(body.k)
}

/** The line a page with more after it ends with, naming the URI of the next page. */
export function logNextLine(jobId: string, offset: number): string {
  const cursor = logCursor(jobId, offset)
  return `${LOG_NEXT_PREFIX}${cursor} (read ${resourceUris.jobLog(jobId, cursor)})`
}

async function readJobLog(uri: string, jobId: string, cursor: string | null, r: Resolved): Promise<ReadResourceResult> {
  let offset = 0
  if (cursor !== null) {
    const decoded = logOffset(jobId, cursor)
    if (decoded === null) {
      throw new McpError(ErrorCode.InvalidParams, 'The cursor is not valid. Read the log without a cursor, or pass the cursor exactly as returned.', { uri })
    }
    offset = decoded
  }
  const log = await logText(jobId, r)
  if (log === null) throw resourceNotFound(uri)
  const page = pageText(log, { offset, maxBytes: LOG_PAGE_BYTES })
  const text = page.nextOffset === null ? page.text : `${page.text}\n${logNextLine(jobId, page.nextOffset)}`
  return { contents: [{ uri, mimeType: TEXT_MIME, text }] }
}

/** One line per entry: newlines inside a message are written as `\n`. */
function line(parts: { at?: string | null; level?: string; step: string; message: string }): string {
  const at = parts.at ? `${parts.at} ` : ''
  const message = parts.message.replace(/\r?\n/g, '\\n')
  return `${at}[${parts.level ?? 'info'}] ${parts.step}: ${message}`
}

/**
 * The whole redacted step log of a job, or null when the job is gone. The
 * source depends on the kind: the deployment's progress steps and errors,
 * the Pipeline_Run's log lines, or the retrieve or compare job's own step.
 */
export async function jobLogText(jobId: string, deps: ResourceDeps): Promise<string | null> {
  return logText(jobId, resolve(deps))
}

async function logText(jobId: string, r: Resolved): Promise<string | null> {
  const [row, view] = await Promise.all([r.storage.agentJobs.get(jobId), r.services.jobs.view(jobId)])
  if (!row || !view || row.mode !== r.mode) return null
  const lines: string[] = [line({ at: row.createdAt, step: 'started', message: `${row.kind} job ${row.id}` })]

  switch (row.kind) {
    case 'validation':
    case 'deployment': {
      const deployment = row.deploymentId ? await r.storage.deployments.get(row.deploymentId) : null
      if (deployment) lines.push(...deploymentLines(deployment, row.kind))
      break
    }
    case 'promotion':
      lines.push(...(await promotionLines(row, r)))
      break
    case 'retrieve':
    case 'compare':
      lines.push(...localLines(row))
      break
  }

  if (row.errorMessage) lines.push(line({ level: 'error', step: row.errorCode ?? 'error', message: row.errorMessage }))
  lines.push(...finishLines(view))
  return redactResult(`${lines.join('\n')}\n`)
}

function deploymentLines(d: Deployment, kind: 'validation' | 'deployment'): string[] {
  const out: string[] = []
  if (kind === 'validation') {
    const v = d.validation
    out.push(line({ step: 'validation', message: `${v.status}${v.testLevel ? ` (${v.testLevel})` : ''}` }))
    out.push(...problemLines(v.errors, v.testFailures))
    if (v.finishedAt) out.push(line({ at: v.finishedAt, step: 'validation', message: `finished ${v.status}` }))
    return out
  }
  if (d.startedAt) out.push(line({ at: d.startedAt, step: 'deployment', message: `${d.sourceLabel} -> ${d.targetLabel}` }))
  for (const step of toDeploymentResource(d).steps) out.push(line({ step: step.label, message: step.state }))
  out.push(...problemLines(d.errors, d.testFailures))
  if (d.failureMessage) out.push(line({ level: 'error', step: 'deployment', message: d.failureMessage }))
  if (d.finishedAt) out.push(line({ at: d.finishedAt, step: 'deployment', message: `finished ${d.status}` }))
  return out
}

function problemLines(errors: Deployment['errors'], failures: Deployment['testFailures']): string[] {
  const out: string[] = []
  for (const e of errors) {
    const where = [e.fileName, e.line, e.column].filter((x) => x !== null && x !== '').join(':')
    out.push(line({ level: 'error', step: 'component', message: `${e.type} ${e.component}${where ? ` (${where})` : ''}: ${e.problem}` }))
  }
  for (const f of failures) {
    out.push(line({ level: 'error', step: 'test', message: `${f.className}.${f.methodName}: ${f.message}${f.stackTrace ? `\n${f.stackTrace}` : ''}` }))
  }
  return out
}

async function promotionLines(row: AgentJobRecord, r: Resolved): Promise<string[]> {
  if (!row.projectId) return []
  let runId = row.pipelineRunId
  if (!runId && row.promotionId) {
    const [latest] = await r.storage.pipelineRuns.listForPromotion(row.projectId, row.promotionId)
    runId = latest?.id ?? null
  }
  if (!runId) return []
  const logs = await r.storage.pipelineRuns.logs(runId)
  return logs.map((l) => line({ at: l.at, level: l.level, step: l.step, message: l.message }))
}

function localLines(row: AgentJobRecord): string[] {
  const out: string[] = []
  if (row.step) out.push(line({ at: row.updatedAt, step: 'step', message: row.step }))
  if (row.progress) {
    out.push(line({ step: 'progress', message: row.progress.total === null ? `${row.progress.done} done` : `${row.progress.done}/${row.progress.total} done` }))
  }
  if (row.result) out.push(line({ step: 'result', message: JSON.stringify(row.result) }))
  return out
}

function finishLines(view: AgentJobView): string[] {
  if (view.status === 'running' || view.status === 'awaiting_approval') return [line({ step: 'status', message: view.status })]
  return [line({ at: view.finishedAt, step: 'finished', message: view.status })]
}

// --- Listing --------------------------------------------------------------------------

/**
 * Up to 50 recent resources: every accessible pipeline, every running or
 * awaiting-approval job, and the 20 latest deployments, in that order.
 * Empty while Agent_Access is off.
 */
export async function listResources(deps: ResourceDeps): Promise<Resource[]> {
  const r = resolve(deps)
  if (!(await r.storage.agentSettings.get()).enabled) return []
  const out: Resource[] = []
  const full = () => out.length >= LIST_MAX

  if (r.services.pipelines) {
    for (const project of await r.storage.projects.list({ mode: r.mode })) {
      if (full()) break
      const pipeline = await r.storage.pipelines.get(project.id)
      if (!pipeline || pipeline.stages.length === 0) continue
      if (!(await canRead(r, [{ scope: 'project', label: project.id }]))) continue
      out.push({
        uri: resourceUris.pipeline(project.id),
        name: `pipeline-${project.id}`,
        title: `Pipeline of ${project.label}`,
        description: "The project's pipeline stages and each User_Story's Story_Stage_Status.",
        mimeType: JSON_MIME,
      })
    }
  }

  const active = (await r.storage.agentJobs.listActive()).filter((j) => j.mode === r.mode).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
  for (const job of active) {
    if (full()) break
    const view = await r.services.jobs.view(job.id)
    if (!view || (view.status !== 'running' && view.status !== 'awaiting_approval')) continue
    if (!(await canRead(r, [{ scope: 'job', id: job.id }]))) continue
    out.push({
      uri: resourceUris.job(job.id),
      name: `job-${job.id}`,
      title: `${job.kind} job ${job.id} (${view.status})`,
      description: "An Agent_Job's status, step, and progress.",
      mimeType: JSON_MIME,
    })
  }

  const deployments = (await r.storage.deployments.list({ mode: r.mode })).sort((a, b) =>
    a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? 1 : -1) : a.id < b.id ? 1 : -1,
  )
  let listed = 0
  for (const d of deployments) {
    if (full() || listed >= LIST_DEPLOYMENTS) break
    if (!(await canRead(r, [{ scope: 'deployment', id: d.id }]))) continue
    listed += 1
    out.push({
      uri: resourceUris.deployment(d.id),
      name: `deployment-${d.id}`,
      title: `Deployment ${d.name} (${d.sourceLabel} -> ${d.targetLabel})`,
      description: 'A deployment with its status, validation, errors, and Approval_Request.',
      mimeType: JSON_MIME,
    })
  }
  return redactResult(out.slice(0, LIST_MAX))
}

// --- Registration ---------------------------------------------------------------------

/**
 * A UriTemplate whose `{?cursor}` is optional when matching. The SDK's
 * matcher requires every query variable, so `opendeploy://jobs/<id>/log`
 * without a cursor would not match the template otherwise.
 */
class OptionalQueryTemplate extends UriTemplate {
  private readonly bare: UriTemplate
  constructor(template: string) {
    super(template)
    this.bare = new UriTemplate(template.replace(/\{\?[^}]*\}$/, ''))
  }
  override match(uri: string): Variables | null {
    return super.match(uri) ?? this.bare.match(uri)
  }
}

/** The seven templates, in `resources/templates/list` order (R22.2). */
export const RESOURCE_TEMPLATES = [
  {
    name: 'deployment',
    uriTemplate: 'opendeploy://deployments/{id}',
    title: 'Deployment',
    description: 'A deployment: status, steps, latest Check_Only_Validation, component errors, test failures, and its Approval_Request (the get_deployment output).',
    mimeType: JSON_MIME,
  },
  {
    name: 'job',
    uriTemplate: 'opendeploy://jobs/{id}',
    title: 'Agent job',
    description: "An Agent_Job's kind, status, step, progress, and linked records (the get_job output).",
    mimeType: JSON_MIME,
  },
  {
    name: 'job-log',
    uriTemplate: 'opendeploy://jobs/{id}/log{?cursor}',
    title: 'Agent job log',
    description: `The redacted step log of an Agent_Job, one line per entry, in pages of ${LOG_PAGE_BYTES / 1024} KB. A page with more after it ends with a line naming the next cursor.`,
    mimeType: TEXT_MIME,
  },
  {
    name: 'approval',
    uriTemplate: 'opendeploy://approvals/{id}',
    title: 'Approval request',
    description: 'An Approval_Request with its status, Approval_Binding summary, expiry, and approval screen address.',
    mimeType: JSON_MIME,
  },
  {
    name: 'pipeline',
    uriTemplate: 'opendeploy://pipelines/{id}',
    title: 'Pipeline',
    description: "A Local_Project's pipeline (id is the project id): stages in order and each User_Story's Story_Stage_Status.",
    mimeType: JSON_MIME,
  },
  {
    name: 'promotion',
    uriTemplate: 'opendeploy://promotions/{id}',
    title: 'Promotion',
    description: 'A Promotion, its latest Pipeline_Run, and merge results. The id is <projectId>:<promotionId>, percent-encoded.',
    mimeType: JSON_MIME,
  },
  {
    name: 'project-sfdx-project',
    uriTemplate: 'opendeploy://projects/{id}/sfdx-project.json',
    title: 'sfdx-project.json',
    description: "The text of a Local_Project's sfdx-project.json, redacted.",
    mimeType: JSON_MIME,
  },
] as const

/**
 * Registers the seven templates on `server`. Reads go through
 * `readResource`; `resources/list` is served by the deployment template's
 * list callback, which returns the whole capped list (each entry carries its
 * own title, description, and MIME type).
 */
export function registerResources(server: McpServer, deps: ResourceDeps): void {
  const read = (uri: URL) => readResource(uri.href, deps)
  for (const t of RESOURCE_TEMPLATES) {
    const template =
      t.name === 'job-log'
        ? new ResourceTemplate(new OptionalQueryTemplate(t.uriTemplate), { list: undefined })
        : new ResourceTemplate(t.uriTemplate, {
            list: t.name === 'deployment' ? async () => ({ resources: await listResources(deps) }) : undefined,
          })
    server.registerResource(t.name, template, { title: t.title, description: t.description, mimeType: t.mimeType }, read)
  }
}

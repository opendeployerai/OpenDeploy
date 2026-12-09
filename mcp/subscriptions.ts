// Resource subscriptions and the change detector (R22.4, R4.13).
//
// Each MCP_Session keeps the set of resource URIs it subscribed to. One
// ChangeDetector per process polls every 2 s:
//
//   - the change feed (`storage.changeFeed.since(cursor)`), which the
//     migration 4 triggers fill for every process that writes the database,
//     so a change made by the Web_App or another MCP process is seen here;
//   - the mtime and size of every subscribed project file
//     (`opendeploy://projects/{id}/sfdx-project.json`), which no database row
//     tracks.
//
// Each feed row maps to resource URIs with `affectedUris`. A session gets at
// most one `notifications/resources/updated` per subscribed URI per tick, and
// never one for a URI it has not subscribed to. The first tick reads the
// current maximum sequence and notifies nothing, so a new process does not
// replay history. The cursor moves only after every notification of a tick is
// sent; a tick that fails to read keeps the cursor, so its rows are retried on
// the next tick. Read failures are logged at most once per minute.
//
// This module must stay free of `lib/api/*` and `next/*` (cli/build.test.ts).
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { SubscribeRequestSchema, UnsubscribeRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Storage } from '@/lib/storage/types'
import type { AgentJobRecord } from './jobs/service'
import { parseResourceUri, resourceNotFound, resourceUris, type ParsedResourceUri } from './resources'

// --- Constants ------------------------------------------------------------------

/** The detector's tick (R22.4: notified within 5 s). */
export const CHANGE_DETECTOR_INTERVAL_MS = 2_000

/** At most one read-failure log line per this many milliseconds. */
export const FAILURE_LOG_INTERVAL_MS = 60_000

/** The project file a project-file resource serves. */
const PROJECT_FILE = 'sfdx-project.json'

// --- affectedUris ---------------------------------------------------------------

export type ChangeFeedRow = { entity: string; entityId: string; seq: number }

const jobUris = (jobs: readonly Pick<AgentJobRecord, 'id'>[]) => jobs.flatMap((j) => [resourceUris.job(j.id), resourceUris.jobLog(j.id)])

/** Splits a promotion feed id `<projectId>:<promotionId>` (project ids may hold a colon). */
function splitPromotionId(entityId: string): { projectId: string; promotionId: string } | null {
  const at = entityId.lastIndexOf(':')
  if (at <= 0 || at === entityId.length - 1) return null
  return { projectId: entityId.slice(0, at), promotionId: entityId.slice(at + 1) }
}

/**
 * The resource URIs a change feed row affects (design "Subscriptions and the
 * change detector"). Job log URIs are given without a cursor.
 *
 *   deployment   → the deployment, plus the job and log of every job of the deployment
 *   approval     → the approval, plus the deployment, job, log, and promotion it is bound to
 *   job          → the job and its log
 *   promotion    → the promotion, plus the job and log of its running jobs
 *   pipeline_run → the run's promotion and deployment, plus the job and log of its running jobs
 *   project      → the project's pipeline
 *
 * Throws when a storage read fails, so the caller keeps its cursor.
 */
export async function affectedUris(row: ChangeFeedRow, deps: { storage: Storage }): Promise<string[]> {
  const { storage } = deps
  const out = new Set<string>()
  const add = (...uris: string[]) => uris.forEach((u) => out.add(u))

  switch (row.entity) {
    case 'deployment': {
      add(resourceUris.deployment(row.entityId))
      add(...jobUris(await storage.agentJobs.findByDeployment(row.entityId)))
      break
    }
    case 'approval': {
      add(resourceUris.approval(row.entityId))
      const approval = await storage.approvals.get(row.entityId)
      if (approval) {
        add(resourceUris.deployment(approval.binding.deploymentId))
        if (approval.agentJobId) add(...jobUris([{ id: approval.agentJobId }]))
        const p = approval.binding.promotion
        if (p) add(resourceUris.promotion(p.projectId, p.promotionId))
      }
      break
    }
    case 'job':
      add(...jobUris([{ id: row.entityId }]))
      break
    case 'promotion': {
      const ref = splitPromotionId(row.entityId)
      if (!ref) break
      add(resourceUris.promotion(ref.projectId, ref.promotionId))
      const active = await storage.agentJobs.listActive()
      add(...jobUris(active.filter((j) => j.projectId === ref.projectId && j.promotionId === ref.promotionId)))
      break
    }
    case 'pipeline_run': {
      const run = await storage.pipelineRuns.get(row.entityId)
      if (!run) break
      add(resourceUris.promotion(run.projectId, run.promotionId))
      if (run.deploymentId) add(resourceUris.deployment(run.deploymentId))
      const active = await storage.agentJobs.listActive()
      add(
        ...jobUris(
          active.filter(
            (j) => j.pipelineRunId === run.id || (j.projectId === run.projectId && j.promotionId === run.promotionId),
          ),
        ),
      )
      break
    }
    case 'project':
      add(resourceUris.pipeline(row.entityId))
      break
  }
  return [...out]
}

/** The form a URI is matched in: re-encoded, and a job log without its cursor. */
export function canonicalResourceUri(uri: string): string {
  const parsed = parseResourceUri(uri)
  return parsed ? buildCanonical(parsed) : uri
}

function buildCanonical(parsed: ParsedResourceUri): string {
  switch (parsed.kind) {
    case 'deployment':
      return resourceUris.deployment(parsed.id)
    case 'job':
      return resourceUris.job(parsed.id)
    case 'job-log':
      return resourceUris.jobLog(parsed.id)
    case 'approval':
      return resourceUris.approval(parsed.id)
    case 'pipeline':
      return resourceUris.pipeline(parsed.projectId)
    case 'promotion':
      return resourceUris.promotion(parsed.projectId, parsed.promotionId)
    case 'project-file':
      return resourceUris.projectFile(parsed.projectId)
  }
}

// --- ChangeDetector ---------------------------------------------------------------

export type FileStat = { mtimeMs: number; size: number }

export type ChangeDetectorTimers = {
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

export type ChangeDetectorDeps = {
  storage: () => Storage
  /** Epoch ms, for the failure-log throttle. Defaults to `Date.now`. */
  now?: () => number
  /** Defaults to the global timers; the handle is unref'd when it can be. */
  timers?: ChangeDetectorTimers
  /** Defaults to `fs.stat`. */
  stat?: (absolutePath: string) => Promise<FileStat>
  /** Defaults to stderr (stdout carries the stdio transport). */
  log?: (message: string) => void
  /**
   * Whether a notification for `uri` may be sent now (R6.7): a hidden object
   * is not confirmed. Defaults to always.
   */
  visible?: (uri: string) => Promise<boolean>
  intervalMs?: number
}

/** Sends one `notifications/resources/updated` to a session. */
export type ResourceUpdatedSink = (uri: string) => Promise<void>

export interface ChangeDetector {
  /** Starts the one timer and reads the current maximum (no replay). Idempotent. */
  start(): void
  stop(): void
  /** One poll; the timer calls it. Overlapping calls share the running tick. */
  tick(): Promise<void>
  /** Registers a session and how to notify it. */
  addSession(sessionId: string, send: ResourceUpdatedSink): void
  subscribe(sessionId: string, uri: string): void
  unsubscribe(sessionId: string, uri: string): void
  /** Forgets a session and its subscriptions (on close). */
  dropSession(sessionId: string): void
  /** The last change feed seq notified; null before the first tick. */
  readonly cursor: number | null
  readonly running: boolean
}

type Session = { send: ResourceUpdatedSink; uris: Set<string> }
type FileSig = { mtimeMs: number; size: number } | 'missing'

const defaultTimers: ChangeDetectorTimers = {
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms)
    handle.unref?.()
    return handle
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
}

export function createChangeDetector(deps: ChangeDetectorDeps): ChangeDetector {
  const now = deps.now ?? (() => Date.now())
  const timers = deps.timers ?? defaultTimers
  const stat = deps.stat ?? (async (p: string) => fs.stat(p))
  const log = deps.log ?? ((m: string) => process.stderr.write(`${m}\n`))
  const visible = deps.visible ?? (async () => true)
  const intervalMs = deps.intervalMs ?? CHANGE_DETECTOR_INTERVAL_MS

  const sessions = new Map<string, Session>()
  /** Last seen signature of each subscribed project file, by canonical URI. */
  const files = new Map<string, FileSig>()
  let cursor: number | null = null
  let handle: unknown = null
  let inFlight: Promise<void> | null = null
  let lastFailureLogAt: number | null = null

  function logFailure(error: unknown) {
    const at = now()
    if (lastFailureLogAt !== null && at - lastFailureLogAt < FAILURE_LOG_INTERVAL_MS) return
    lastFailureLogAt = at
    const message = error instanceof Error ? error.message : String(error)
    log(`opendeploy-mcp: the change detector could not read changes: ${message}`)
  }

  /** Canonical URIs subscribed by any session. */
  function subscribed(): Set<string> {
    const all = new Set<string>()
    for (const s of sessions.values()) for (const u of s.uris) all.add(canonicalResourceUri(u))
    return all
  }

  async function fileSig(projectId: string): Promise<FileSig> {
    const project = await deps.storage().projects.get(projectId)
    if (!project) return 'missing'
    try {
      const s = await stat(path.join(project.root, PROJECT_FILE))
      return { mtimeMs: s.mtimeMs, size: s.size }
    } catch {
      return 'missing'
    }
  }

  const sameSig = (a: FileSig, b: FileSig) =>
    a === 'missing' || b === 'missing' ? a === b : a.mtimeMs === b.mtimeMs && a.size === b.size

  /** Changed project files; a newly subscribed file only records its baseline. */
  async function changedFiles(wanted: Set<string>): Promise<string[]> {
    for (const uri of [...files.keys()]) if (!wanted.has(uri)) files.delete(uri)
    const changed: string[] = []
    for (const uri of wanted) {
      const parsed = parseResourceUri(uri)
      if (parsed?.kind !== 'project-file') continue
      const sig = await fileSig(parsed.projectId)
      const before = files.get(uri)
      files.set(uri, sig)
      if (before !== undefined && !sameSig(before, sig)) changed.push(uri)
    }
    return changed
  }

  async function notify(changed: Set<string>) {
    if (changed.size === 0) return
    const allowed = new Map<string, boolean>()
    for (const [, session] of [...sessions.entries()]) {
      for (const uri of [...session.uris]) {
        const key = canonicalResourceUri(uri)
        if (!changed.has(key)) continue
        let ok = allowed.get(key)
        if (ok === undefined) {
          ok = await visible(key).catch(() => false)
          allowed.set(key, ok)
        }
        // Re-check: an unsubscribe while this tick awaited wins.
        if (!ok || !session.uris.has(uri)) continue
        await session.send(uri).catch(() => undefined)
      }
    }
  }

  async function runTick() {
    const storage = deps.storage()
    if (cursor === null) {
      // First tick: start from the current maximum, notify nothing.
      cursor = await storage.changeFeed.currentSeq()
      await changedFiles(subscribed())
      return
    }
    const wanted = subscribed()
    const max = await storage.changeFeed.currentSeq()
    // A purge of every row restarts the sequence below the cursor; every row
    // left was then written after the purge.
    const from = max < cursor ? 0 : cursor
    const rows = max === cursor ? [] : await storage.changeFeed.since(from)
    const changed = new Set<string>()
    if (wanted.size > 0) {
      for (const row of rows) {
        for (const uri of await affectedUris(row, { storage })) if (wanted.has(uri)) changed.add(uri)
      }
      for (const uri of await changedFiles(wanted)) changed.add(uri)
    } else {
      files.clear()
    }
    await notify(changed)
    // Advance only after notifying.
    cursor = rows.length > 0 ? rows[rows.length - 1].seq : max < cursor ? max : cursor
  }

  function tick(): Promise<void> {
    if (inFlight) return inFlight
    inFlight = runTick()
      .catch(logFailure)
      .finally(() => {
        inFlight = null
      })
    return inFlight
  }

  return {
    start() {
      if (handle !== null) return
      cursor = null
      handle = timers.setInterval(() => void tick(), intervalMs)
      void tick()
    },
    stop() {
      if (handle === null) return
      timers.clearInterval(handle)
      handle = null
    },
    tick,
    addSession(sessionId, send) {
      const existing = sessions.get(sessionId)
      sessions.set(sessionId, { send, uris: existing?.uris ?? new Set() })
    },
    subscribe(sessionId, uri) {
      sessions.get(sessionId)?.uris.add(uri)
    },
    unsubscribe(sessionId, uri) {
      sessions.get(sessionId)?.uris.delete(uri)
    },
    dropSession(sessionId) {
      sessions.delete(sessionId)
    },
    get cursor() {
      return cursor
    },
    get running() {
      return handle !== null
    },
  }
}

// --- Process-wide detector -----------------------------------------------------------

let processDetector: ChangeDetector | null = null

/**
 * The one detector of this process, created on first use with `deps`. Later
 * calls return the same detector and ignore `deps`.
 */
export function getProcessChangeDetector(deps: ChangeDetectorDeps): ChangeDetector {
  processDetector ??= createChangeDetector(deps)
  return processDetector
}

/** Stops and forgets the process detector (tests and shutdown). */
export function resetProcessChangeDetector(): void {
  processDetector?.stop()
  processDetector = null
}

// --- Server wiring ----------------------------------------------------------------------

/**
 * Declares `resources.subscribe` and installs the `resources/subscribe` and
 * `resources/unsubscribe` handlers on the low-level Server, registering the
 * session with `detector` and starting it. Call before `connect`. The session
 * is dropped when the server closes or when the returned function is called.
 * An unknown URI is refused with `ResourceNotFound`.
 */
export function registerSubscriptions(server: McpServer, options: { detector: ChangeDetector; sessionId: string }): () => void {
  const { detector, sessionId } = options
  const low = server.server
  low.registerCapabilities({ resources: { subscribe: true } })
  detector.addSession(sessionId, (uri) => low.sendResourceUpdated({ uri }))

  low.setRequestHandler(SubscribeRequestSchema, async (request) => {
    const uri = request.params.uri
    if (!parseResourceUri(uri)) throw resourceNotFound(uri)
    detector.subscribe(sessionId, uri)
    return {}
  })
  low.setRequestHandler(UnsubscribeRequestSchema, async (request) => {
    detector.unsubscribe(sessionId, request.params.uri)
    return {}
  })

  let dropped = false
  const drop = () => {
    if (dropped) return
    dropped = true
    detector.dropSession(sessionId)
  }
  const previous = low.onclose
  low.onclose = () => {
    drop()
    previous?.()
  }
  detector.start()
  return drop
}

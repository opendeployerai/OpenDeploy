/**
 * Project_Lock (R14.11, R4.9 to R4.11): one holder per Local_Project at a
 * time. Every Git action and every Pipeline_Run step takes it; a second caller
 * gets a `project_busy` result naming the operation that holds it.
 *
 * The process-wide lock (`getProjectLock`) is database-backed so the Web_App
 * and the stdio MCP process share it through the Local_Database. A row expires
 * 60 s after its last renewal and a held handle renews every 15 s, so a crashed
 * process frees its projects within a minute while a long operation in a live
 * process is never treated as abandoned. The in-process lock stays exported for
 * unit tests of callers.
 */

import { randomUUID } from 'node:crypto'
import { getStorage } from '../storage'
import type { Storage } from '../storage/types'

/** A lock row expires this long after its last renewal (R4.11). */
export const PROJECT_LOCK_TTL_MS = 60_000
/** A held lock renews well inside the TTL. */
export const PROJECT_LOCK_RENEW_MS = 15_000

/** Who holds a project's lock. */
export interface ProjectLockHolder {
  /** Short description of the holding operation, e.g. `git.commit` or `promotion P0001`. */
  operation: string
  /** ISO-8601 time the lock was taken. */
  since: string
}

/** Returned when the lock is already held by another operation. */
export interface ProjectBusy {
  ok: false
  reason: 'project_busy'
  projectId: string
  heldBy: ProjectLockHolder
}

/** A held lock. `release` is idempotent and only frees this holder's lock. */
export interface ProjectLockHandle {
  ok: true
  projectId: string
  operation: string
  release(): Promise<void>
}

export type AcquireResult = ProjectLockHandle | ProjectBusy

export type WithLockResult<T> = { ok: true; value: T } | ProjectBusy

export interface ProjectLock {
  /** Takes the lock, or reports who holds it. Never waits. */
  acquire(projectId: string, operation: string): Promise<AcquireResult>
  /** The current holder, or null when the project is free. */
  holder(projectId: string): Promise<ProjectLockHolder | null>
  /**
   * Runs `fn` while holding the lock and always releases it afterwards, even
   * when `fn` throws (the error is rethrown).
   */
  withLock<T>(projectId: string, operation: string, fn: () => Promise<T> | T): Promise<WithLockResult<T>>
}

interface Entry {
  token: symbol
  holder: ProjectLockHolder
}

export interface InProcessProjectLockDeps {
  /** Lock table; defaults to a fresh map. */
  table?: Map<string, Entry>
  now?: () => Date
}

/** Creates an in-process Project_Lock (no expiry; for unit tests of callers). */
export function createInProcessProjectLock(deps: InProcessProjectLockDeps = {}): ProjectLock {
  const table = deps.table ?? new Map<string, Entry>()
  const now = deps.now ?? (() => new Date())

  async function acquire(projectId: string, operation: string): Promise<AcquireResult> {
    const current = table.get(projectId)
    if (current) {
      return { ok: false, reason: 'project_busy', projectId, heldBy: { ...current.holder } }
    }
    const token = Symbol(operation)
    table.set(projectId, { token, holder: { operation, since: now().toISOString() } })
    let released = false
    return {
      ok: true,
      projectId,
      operation,
      async release() {
        if (released) return
        released = true
        // Only free the entry this handle created; a later holder is untouched.
        if (table.get(projectId)?.token === token) table.delete(projectId)
      },
    }
  }

  return {
    acquire,

    async holder(projectId) {
      const current = table.get(projectId)
      return current ? { ...current.holder } : null
    },

    async withLock(projectId, operation, fn) {
      const handle = await acquire(projectId, operation)
      if (!handle.ok) return handle
      try {
        return { ok: true, value: await fn() }
      } finally {
        await handle.release()
      }
    },
  }
}

export interface ProjectLockDeps {
  /** Storage resolved at each acquire; defaults to the process-wide Storage. */
  storage?: () => Storage
  /** Epoch milliseconds. */
  now?: () => number
  /** Per process, as for the Monitor_Lease. Each handle's holder id is `ownerId` plus a counter. */
  ownerId?: string
  setInterval?: (cb: () => void, ms: number) => unknown
  clearInterval?: (h: unknown) => void
}

/** A database-backed Project_Lock that can drop every handle it holds on shutdown. */
export interface DatabaseProjectLock extends ProjectLock {
  /** Releases every handle this lock still holds (R1.10). Idempotent. */
  releaseAll(): Promise<void>
}

function defaultSetInterval(cb: () => void, ms: number): unknown {
  const handle = setInterval(cb, ms)
  // A renewal timer must never keep the process alive on its own.
  handle.unref?.()
  return handle
}

function defaultClearInterval(handle: unknown): void {
  clearInterval(handle as ReturnType<typeof setInterval>)
}

/**
 * Creates a Project_Lock over `storage.projectLocks` (R4.9 to R4.11). An
 * expired row counts as free; a handle renews its row every
 * PROJECT_LOCK_RENEW_MS while held.
 */
export function createDatabaseProjectLock(deps: ProjectLockDeps = {}): DatabaseProjectLock {
  const storage = deps.storage ?? getStorage
  const now = deps.now ?? Date.now
  const ownerId = deps.ownerId ?? randomUUID()
  const startTimer = deps.setInterval ?? defaultSetInterval
  const stopTimer = deps.clearInterval ?? defaultClearInterval
  const held = new Set<ProjectLockHandle>()
  let counter = 0

  async function acquire(projectId: string, operation: string): Promise<AcquireResult> {
    const store = storage()
    counter += 1
    const holderId = `${ownerId}:${counter}`
    const taken = await store.projectLocks.acquire({
      projectId,
      holderId,
      operation,
      now: now(),
      ttlMs: PROJECT_LOCK_TTL_MS,
    })
    if (!taken.ok) return { ok: false, reason: 'project_busy', projectId, heldBy: { ...taken.heldBy } }

    let released = false
    let timer: unknown = null
    const stopRenewing = () => {
      if (timer === null) return
      stopTimer(timer)
      timer = null
    }
    timer = startTimer(() => {
      store.projectLocks
        .renew(projectId, holderId, now(), PROJECT_LOCK_TTL_MS)
        .then((ok) => {
          // The row is gone (released elsewhere or taken over after expiry); stop renewing.
          if (!ok) stopRenewing()
        })
        .catch(() => {
          // A failed renewal is retried on the next tick; the row keeps its current expiry.
        })
    }, PROJECT_LOCK_RENEW_MS)

    const handle: ProjectLockHandle = {
      ok: true,
      projectId,
      operation,
      async release() {
        if (released) return
        released = true
        stopRenewing()
        held.delete(handle)
        try {
          // Deletes only this holder's row, so a later holder is untouched.
          await store.projectLocks.release(projectId, holderId)
        } catch {
          // The database is unavailable (for example closed during shutdown);
          // the row expires PROJECT_LOCK_TTL_MS after its last renewal.
        }
      },
    }
    held.add(handle)
    return handle
  }

  return {
    acquire,

    async holder(projectId) {
      const current = await storage().projectLocks.holder(projectId, now())
      return current ? { ...current } : null
    },

    async withLock(projectId, operation, fn) {
      const handle = await acquire(projectId, operation)
      if (!handle.ok) return handle
      try {
        return { ok: true, value: await fn() }
      } finally {
        await handle.release()
      }
    },

    async releaseAll() {
      await Promise.all([...held].map((handle) => handle.release()))
    },
  }
}

/** User-facing message for a `project_busy` result. */
export function describeProjectBusy(busy: ProjectBusy): string {
  return `This project is busy: ${busy.heldBy.operation} is in progress.`
}

const LOCK_KEY = Symbol.for('opendeploy.projectLock')
type LockHolder = { [LOCK_KEY]?: DatabaseProjectLock }
const globalHolder = globalThis as LockHolder

/**
 * The process-wide Project_Lock, backed by the Local_Database so the Web_App
 * and the MCP process share it. Kept on globalThis so dev reloads share one
 * set of held handles.
 */
export function getProjectLock(): ProjectLock {
  globalHolder[LOCK_KEY] ??= createDatabaseProjectLock()
  return globalHolder[LOCK_KEY]
}

/** Shutdown hook: releases every Project_Lock this process holds (R1.10). */
export async function releaseAllProjectLocks(): Promise<void> {
  await globalHolder[LOCK_KEY]?.releaseAll()
}

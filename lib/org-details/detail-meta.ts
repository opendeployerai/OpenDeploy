/**
 * Read_Time metadata for API responses (org-metadata-cache design, "API
 * routes"): every route that returns an Org_Detail adds
 * `detail: { readAt, stale, refreshing, refreshError? }` (R2.4) and answers
 * 200 with the Stored_Copy when a read fails while a copy exists (R3.8, R7.1).
 *
 * A route creates a `DetailCollector` and passes it down with its read
 * options. Reads that receive a collector record their envelopes in it and,
 * on `DetailReadError`, return the Stored_Copy (with `refreshError`) instead
 * of throwing. Reads without a collector keep rethrowing the gateway's own
 * error, so internal callers (run prepare, deployments, MCP tools) see the
 * same failures as before.
 *
 * Pure apart from the service types: no `child_process`, so sample mode can
 * import it.
 */

import { redactText } from '../salesforce/redact'
import type { DetailKind } from './kinds'
import { DetailReadError, type DetailEnvelope, type RefreshError } from './service'

/** The envelope metadata a route returns next to its data. */
export type DetailMeta = {
  /** ISO 8601 Read_Time; for several copies, the oldest. */
  readAt: string
  stale: boolean
  refreshing: boolean
  refreshError?: RefreshError
}

export function detailMeta(envelope: DetailEnvelope<unknown>): DetailMeta {
  const meta: DetailMeta = { readAt: envelope.readAt, stale: envelope.stale, refreshing: envelope.refreshing }
  // The message reaches the browser: redact it like every other CLI message.
  if (envelope.refreshError) meta.refreshError = { kind: envelope.refreshError.kind, message: redactText(envelope.refreshError.message) }
  return meta
}

function readMs(iso: string): number {
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms
}

/**
 * One metadata object for several copies (such as the source and target
 * org's Object_Lists, R3.1): the oldest Read_Time, stale or refreshing when
 * any copy is, and the first refresh error. Null for no copies.
 */
export function combineDetails(metas: readonly DetailMeta[]): DetailMeta | null {
  if (metas.length === 0) return null
  let oldest = metas[0]
  for (const meta of metas) if (readMs(meta.readAt) < readMs(oldest.readAt)) oldest = meta
  const combined: DetailMeta = {
    readAt: oldest.readAt,
    stale: metas.some((m) => m.stale),
    refreshing: metas.some((m) => m.refreshing),
  }
  const failed = metas.find((m) => m.refreshError !== undefined)
  if (failed?.refreshError) combined.refreshError = { ...failed.refreshError }
  return combined
}

/** Records the envelopes of the reads a route makes. */
export type DetailCollector = {
  add(kind: DetailKind, envelope: DetailEnvelope<unknown>): void
  /** The combined metadata of the recorded reads of `kinds` (all kinds when none given), or null. */
  meta(...kinds: DetailKind[]): DetailMeta | null
}

export function createDetailCollector(): DetailCollector {
  const entries: { kind: DetailKind; meta: DetailMeta }[] = []
  return {
    add(kind, envelope) {
      entries.push({ kind, meta: detailMeta(envelope) })
    },
    meta(...kinds) {
      const wanted = kinds.length === 0 ? entries : entries.filter((e) => kinds.includes(e.kind))
      return combineDetails(wanted.map((e) => e.meta))
    },
  }
}

/**
 * Runs one read of an Org_Detail. With a collector, records the envelope and
 * returns the Stored_Copy on `DetailReadError`; without one, a
 * `DetailReadError` rethrows the loader's own error (its `cause`).
 */
export async function readDetail<T>(
  kind: DetailKind,
  read: () => Promise<DetailEnvelope<T>>,
  collector?: DetailCollector,
): Promise<DetailEnvelope<T>> {
  let envelope: DetailEnvelope<T>
  try {
    envelope = await read()
  } catch (error) {
    if (!(error instanceof DetailReadError)) throw error
    if (!collector) throw error.cause
    envelope = (error as DetailReadError<T>).copy
  }
  collector?.add(kind, envelope)
  return envelope
}

/** Adds `detail` to a route's JSON body when any Org_Detail was read. */
export function withDetail<T extends object>(body: T, detail: DetailMeta | null): T & { detail?: DetailMeta } {
  return detail === null ? body : { ...body, detail }
}

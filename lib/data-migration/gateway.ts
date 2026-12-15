/**
 * The DataGateway: every operation the Data_Migrator performs against
 * Salesforce orgs (describe, count, Bulk API 2.0 export and ingest jobs).
 *
 * `DataGateway` is not an `OrgGateway`. Two implementations exist:
 * `CliDataGateway` (runs every command through `runSf`, R13.12) and
 * `SampleDataGateway` (sample orgs with simulated jobs, R17). `getDataGateway()`
 * in `./index.ts` picks one from `config.orgSource`. This file holds types only
 * and must stay free of runtime imports, so that sample mode never loads
 * `child_process` (R17.1).
 */

import type { OrgSourceMode } from '../storage/types'
import type { FieldInfo, SObjectSummary } from './describe'

export type { FieldInfo, SObjectSummary } from './describe'

/** The Bulk API 2.0 ingest operations the Data_Migrator runs. */
export type IngestOp = 'insert' | 'upsert' | 'update' | 'delete'

/** Starts an ingest job. `externalId` is required when `op` is `upsert`. */
export type IngestStart = { org: string; sobject: string; file: string; op: IngestOp; externalId?: string }

/** `done: false` means the CLI wait expired while the job is still running; call the wait again. */
export type JobOutcome = { done: true } | { done: false }

/** Where `sf data bulk results` wrote its files, and the job's row counts. */
export type IngestResultFiles = {
  success: string | null
  failed: string | null
  unprocessed: string | null
  processed: number
  failedCount: number
}

export interface DataGateway {
  readonly mode: OrgSourceMode
  /** `sf sobject list` plus describe flags of the candidates. */
  listObjects(org: string): Promise<SObjectSummary[]>
  /** `sf sobject describe`. */
  describe(org: string, sobject: string): Promise<FieldInfo[]>
  /** `sf data query` with `SELECT COUNT()`. */
  count(org: string, query: string): Promise<number>
  /** The Id of the User record for `username` in `org`. */
  userId(org: string, username: string): Promise<string>
  startExport(input: { org: string; query: string; outputFile: string }): Promise<{ jobId: string }>
  waitExport(input: { org: string; jobId: string }): Promise<JobOutcome>
  startIngest(input: IngestStart): Promise<{ jobId: string }>
  waitIngest(input: { org: string; jobId: string; op: IngestOp }): Promise<JobOutcome>
  /** `sf data bulk results`, writing the result files into `dir`. */
  ingestResults(input: { org: string; jobId: string; dir: string }): Promise<IngestResultFiles>
}

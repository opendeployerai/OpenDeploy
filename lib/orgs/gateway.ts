/**
 * The Org_Lifecycle_Gateway: login, Dev Hub, scratch org, push and pull, Apex
 * test, and sandbox commands (design "OrgLifecycleGateway").
 *
 * This interface is separate from `OrgGateway` in `lib/salesforce/gateway.ts`,
 * which covers metadata and deployment work. `getOrgLifecycleGateway()` in
 * `./index.ts` picks the CLI or sample implementation from `config.orgSource`.
 *
 * This module holds only types and re-exports from `./args`. It has no runtime
 * imports of CLI modules, so the sample gateway and the browser bundle may
 * import it (Req 15.1).
 */

import type { ComponentError, OrgSourceMode } from '../storage/types'
import type { SandboxLicenseType, TestRunArgsInput } from './args'

export { LOGIN_URLS } from './args'
export type { LoginType, SandboxLicenseType } from './args'

// ---------------------------------------------------------------------------
// Login

export type LoginInput = { alias: string; instanceUrl: string; signal?: AbortSignal }

/** The only fields `login` returns. Tokens and auth URLs never leave the gateway. */
export type LoginResult = { username: string; orgId: string; instanceUrl: string }

// ---------------------------------------------------------------------------
// Dev Hub and scratch orgs

export type ScratchQuota = {
  active: { max: number; remaining: number }
  daily: { max: number; remaining: number }
}

export type ActiveScratchOrgRecord = {
  /** ActiveScratchOrg record id, used for deletion without local auth. */
  id: string
  username: string
  orgId: string
  edition: string
  createdBy: string
  createdDate: string
  /** YYYY-MM-DD */
  expirationDate: string
}

export type ScratchCreateInput = { devHub: string; alias: string; definitionFile: string; durationDays: number }
export type ScratchInfoStatus = 'New' | 'Creating' | 'Active' | 'Error' | 'Deleted'
export type ScratchInfo = {
  status: ScratchInfoStatus
  errorCode: string | null
  username: string | null
  orgId: string | null
  expirationDate: string | null
}
export type ScratchOrgReady = { username: string; orgId: string; expirationDate: string }

// ---------------------------------------------------------------------------
// Push and pull

export type PushPullInput = { org: string; projectRoot: string; ignoreConflicts: boolean }
export type SourceConflict = { type: string; fullName: string; filePath: string }
export type PushResult =
  | { ok: true; deployed: { type: string; fullName: string; filePath: string; state: string }[] }
  | { ok: false; conflicts: SourceConflict[] }
  | { ok: false; errors: ComponentError[] }
export type PullResult =
  | { ok: true; files: { filePath: string; type: string; fullName: string }[] }
  | { ok: false; conflicts: SourceConflict[] }

// ---------------------------------------------------------------------------
// Apex tests

export type TestRunInput = TestRunArgsInput
export type TestRunProgress = {
  status: 'Queued' | 'Processing' | 'Completed' | 'Failed' | 'Aborted'
  completed: number
  enqueued: number
  failed: number
}
export type TestRunFailure = { className: string; methodName: string; message: string; stackTrace: string | null }
export type TestRunResult = {
  passed: number
  failed: number
  skipped: number
  coveragePercent: number | null
  failures: TestRunFailure[]
}

// ---------------------------------------------------------------------------
// Sandboxes

export type SandboxInfoRecord = { id: string; name: string; licenseType: SandboxLicenseType; description: string | null }
export type SandboxProcessRecord = { name: string; status: string; copyProgress: number; createdDate: string }
export type SandboxCreateInput = {
  productionOrg: string
  name: string
  licenseType: SandboxLicenseType
  description: string | null
  alias: string | null
  sourceSandboxName: string | null
}
export type SandboxRef = { productionOrg: string; name: string }

// ---------------------------------------------------------------------------
// Interface

export interface OrgLifecycleGateway {
  readonly mode: OrgSourceMode
  login(input: LoginInput): Promise<LoginResult>
  /** Opens the org in the user's browser. The frontdoor URL is discarded (Req 5.7). */
  openOrg(org: string): Promise<void>
  readQuota(devHub: string): Promise<ScratchQuota>
  listActiveScratchOrgs(devHub: string): Promise<ActiveScratchOrgRecord[]>
  startScratchCreate(input: ScratchCreateInput): Promise<{ jobId: string }>
  readScratchInfo(devHub: string, jobId: string): Promise<ScratchInfo>
  resumeScratch(jobId: string): Promise<ScratchOrgReady>
  deleteScratch(org: string): Promise<void>
  deleteActiveScratchOrgRecord(devHub: string, recordId: string): Promise<void>
  cleanExpired(): Promise<void>
  push(input: PushPullInput): Promise<PushResult>
  pull(input: PushPullInput): Promise<PullResult>
  startTests(input: TestRunInput): Promise<{ testRunId: string }>
  readTestProgress(org: string, testRunId: string): Promise<TestRunProgress>
  readTestResult(org: string, testRunId: string): Promise<TestRunResult>
  listSandboxes(productionOrg: string): Promise<{ infos: SandboxInfoRecord[]; processes: SandboxProcessRecord[] }>
  startSandboxCreate(input: SandboxCreateInput): Promise<void>
  startSandboxRefresh(input: SandboxRef): Promise<void>
  readSandboxProcess(productionOrg: string, name: string): Promise<SandboxProcessRecord | null>
  resumeSandbox(input: SandboxRef): Promise<{ username: string }>
  deleteSandbox(org: string): Promise<void>
}

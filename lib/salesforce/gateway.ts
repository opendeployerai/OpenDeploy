/**
 * The Org_Gateway: every operation OpenDeploy performs against Salesforce orgs.
 *
 * Routes, screens, and the assistant depend only on this interface. Two
 * implementations exist: `CliOrgGateway` (calls the Salesforce CLI) and
 * `SampleOrgGateway` (sample data with simulated jobs). `getOrgGateway()` in
 * `./index.ts` picks one from `config.orgSource`. This file must stay free of
 * runtime imports of the CLI modules (type-only imports are fine), so that
 * sample mode never loads `child_process` (Req 5.2).
 */

import type { SourceChange } from '../deployment-types'
import type { ComponentError, OrgSourceMode, TestFailure, TestLevel } from '../storage/types'
import type { CliError } from './cli-runner'

export type { CliError } from './cli-runner'

/**
 * An org authorized in the Salesforce CLI, as reported by `sf org list`.
 * Structurally satisfies `KnownOrg` in `./args`, so it can be passed to
 * `assertKnownOrg`.
 */
export type AuthorizedOrg = {
  username: string
  alias: string | null
  orgId: string | null
  instanceUrl: string | null
  /** From the CLI's `isSandbox` flag. The org type is never inferred from names (Req 6.4). */
  isSandbox: boolean
  /** From the CLI's `isScratch` flag, or membership in `scratchOrgs`. */
  isScratch: boolean
  /** The CLI's `connectedStatus`, such as `Connected` or `RefreshTokenAuthError`. */
  connectedStatus: string
}

/**
 * One Change found in an org, identified by `Type:FullName` (Req 7.7).
 * Same shape as the `SourceChange` stored in a deployment's selection.
 */
export type OrgChange = SourceChange

export type ChangeListing = {
  /** True when the changes came from Source_Tracking (`SourceMember`). */
  tracking: boolean
  changes: OrgChange[]
}

/** One file written by a retrieve, from the CLI's `fileProperties`. */
export type RetrievedFile = {
  /** The `Type:FullName` change id the file belongs to. */
  changeId: string
  type: string
  fullName: string
  /** Path relative to the retrieve's output folder. */
  fileName: string
}

/** A component the retrieve reported a problem for. */
export type RetrieveProblem = {
  changeId: string
  problem: string
}

export type RetrieveResult = {
  files: RetrievedFile[]
  problems: RetrieveProblem[]
}

/** What a Project_Retrieve pulls from the org (R3.2, R3.3). */
export type ProjectRetrieveSelection =
  /** Individual Changes, as `Type:FullName` ids (passed as `--metadata <id>`). */
  | { kind: 'changes'; changeIds: string[] }
  /** Whole metadata types (passed as `--metadata <Type>`). Supported types only. */
  | { kind: 'types'; metadataTypes: string[] }
  /** A `package.xml` manifest inside the Project_Root (passed as `--manifest <path>`). */
  | { kind: 'manifest'; manifestPath: string }

export type ProjectRetrieveInput = {
  /** Username or alias of the source org. */
  org: string
  /** The realpath-resolved Project_Root. The CLI runs with this as its working directory. */
  projectRoot: string
  /** The default Package_Directory, relative to the root with `/` separators (R3.7). */
  defaultPackageDir: string
  selection: ProjectRetrieveSelection
}

export type JobInput = {
  targetOrg: string
  /** A folder inside a Staging_Project. */
  sourceDir: string
  testLevel: TestLevel
}

/** Status values `sf project deploy report` returns. */
export type DeployReportStatus =
  | 'Pending'
  | 'InProgress'
  | 'Canceling'
  | 'Succeeded'
  | 'SucceededPartial'
  | 'Failed'
  | 'Canceled'

/** A deploy or validation job report, already redacted and normalized. */
export type DeployReport = {
  status: DeployReportStatus
  numberComponentsTotal: number
  numberComponentsDeployed: number
  numberComponentErrors: number
  numberTestsTotal: number
  numberTestsCompleted: number
  numberTestErrors: number
  checkOnly: boolean
  componentFailures: ComponentError[]
  testFailures: TestFailure[]
}

/** Thrown by Org_Gateway methods when the underlying CLI command fails. */
export class OrgGatewayError extends Error {
  readonly error: CliError

  constructor(error: CliError) {
    super(error.message)
    this.name = 'OrgGatewayError'
    this.error = error
  }
}

export interface OrgGateway {
  readonly mode: OrgSourceMode
  listOrgs(): Promise<AuthorizedOrg[]>
  listChanges(org: string, options: { windowDays: number; now: Date }): Promise<ChangeListing>
  retrieve(org: string, changeIds: string[], outputDir: string): Promise<RetrieveResult>
  /**
   * Project_Retrieve: retrieves in place into a Local_Project (design key decision 3). The
   * result's `fileName`s are relative to the Project_Root. Both real gateways implement it;
   * it is optional only so narrow test stubs of this interface need not.
   */
  retrieveToProject?(input: ProjectRetrieveInput): Promise<RetrieveResult>
  startValidation(input: JobInput): Promise<{ jobId: string }>
  startDeploy(input: JobInput): Promise<{ jobId: string }>
  quickDeploy(input: { targetOrg: string; validationJobId: string }): Promise<{ jobId: string }>
  report(input: { targetOrg: string; jobId: string }): Promise<DeployReport>
  cancel(input: { targetOrg: string; jobId: string }): Promise<void>
}

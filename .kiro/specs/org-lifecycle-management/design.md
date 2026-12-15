# Design Document: Org Lifecycle Management

## Overview

This feature adds an Orgs_Screen and an Org_Lifecycle_Manager that run the Salesforce_CLI's org lifecycle commands for the Local_User: web login, Dev Hub limits, scratch org creation and deletion, source push and pull, Apex test runs, and sandbox creation, refresh, and deletion. It extends the existing CLI layer (`lib/salesforce`), storage (`lib/storage`), the Job_Monitor lease, the MCP tool catalog (`mcp/tools`), and the Deployment_Assistant tool set. No new runtime dependency is added.

### Key decisions

1. **A separate `OrgLifecycleGateway` interface, not new methods on `OrgGateway`.** `OrgGateway` describes metadata and deployment work, and narrow test stubs of it exist across the codebase. The lifecycle commands get their own interface in `lib/orgs/gateway.ts` with a CLI and a sample implementation, selected from `config.orgSource` the same way `getOrgGateway()` is. The sample implementation never imports `child_process` (R15.1).
2. **Login runs through `runSf` with cancellation.** `CliCommand` gains an optional `signal: AbortSignal`. On abort the runner kills the process tree (the same `killTree` path as a timeout) and returns a new `CliErrorKind` of `canceled`. Login uses a 5 minute timeout (R1.9). The CLI's OAuth callback listens on one local port (1717 by default), so a second concurrent login would fail anyway. The `LoginManager` holds at most one waiting Login_Request in the Web_App process (R1.10). Login_Requests are not stored: they live for minutes, only the Web_App starts them, and nothing needs them after a restart.
3. **Long operations are Org_Operations polled by an `OrgOperationMonitor` under the existing Monitor_Lease.** Scratch org creation (`sf org create scratch --async`), Test_Runs (`sf apex run test` without `--wait`), and sandbox creation and refresh (`--async`) return an id or name that is stored. The monitor polls each at its own interval: 10 s for scratch creation (R6.11), 5 s for Test_Runs (R9.5), and 60 s for sandboxes (R10.7, R11.3). It ticks only while the process holds the Monitor_Lease, using the same `shouldTick` hook the Job_Monitor uses (R12.6). After a restart the new lease holder finds the rows in storage and keeps polling (R12.5).
4. **Push, pull, and deletions run in the background of the process that started them, without a resumable id.** `sf project deploy start` and `sf project retrieve start` update Source_Tracking files in the project's `.sf` folder only when the command finishes in the same process. Running them `--async` would leave tracking stale. They run as background tasks in the starting process, with a 30 minute timeout. If that process restarts, the startup sweep marks the row failed as interrupted (R12.8). Running the push again is safe because Source_Tracking still records the unsent changes.
5. **Status comes from Salesforce records, completion comes from `resume`.** `sf org resume scratch` and `sf org resume sandbox` block until the org is ready, so they cannot be used as status checks. The monitor reads `ScratchOrgInfo` (from the Dev_Hub), `ApexTestRunResult` (from the target org), and the Tooling API `SandboxProcess` (from the Production_Org). Only when the status is final does it call `resume` with a short `--wait` to authorize the org locally (R6.12, R10.8, R11.4).
6. **The database enforces one Active_Org_Operation per target.** `org_operations` has a partial unique index on `(mode, target_key)` for pending and running rows. The `BusyGuard` also checks running deployments and Test_Runs that use the same org before an insert, so it can name the blocker (R7.5, R11.10, R12.4). The index catches a race between the Web_App and the MCP process.
7. **The Dev Hub designation is stored per Org_Data_Source mode.** A new `dev_hubs` table keyed by mode holds one username, so sample mode and CLI mode do not share a designation (R15.3). OpenDeploy never runs `sf config set target-dev-hub` (R3.5).
8. **Session URLs never leave the server.** `sf org open --json` returns a frontdoor URL that contains a session id. The gateway discards the result body and returns only success. The redactor gains a pattern for `frontdoor.jsp?...sid=` and `otp=` values as a second line of defense (R5.7, R1.15).
9. **Agent tools reuse the services and add one tool category.** The MCP_Server gets a `scratch-org-write` category that needs `non-production` or higher on the Designated_Dev_Hub Environment and never creates an Approval_Request (R13.5). Agents may only act on Managed_Scratch_Orgs (R13.6). Login, Dev Hub designation, and sandbox tools are not in the catalog (R13.9).

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    OS[Orgs_Screen]
    ES[Environment settings<br/>Reconnect button]
  end
  subgraph WebApp[Web_App process]
    API[/app/api/orgs/*/]
    LM[LoginManager]
    SVC[OrgLifecycleService]
    BG[BusyGuard]
    MON[OrgOperationMonitor]
    JM[Job_Monitor]
    LEASE[LeaseKeeper<br/>Monitor_Lease]
  end
  subgraph McpProc[MCP process]
    TOOLS[mcp/tools/scratch-orgs.ts]
  end
  ASSIST[Deployment_Assistant tools]
  GW{{OrgLifecycleGateway}}
  CLI[CliLifecycleGateway]
  SAMPLE[SampleLifecycleGateway]
  RUN[CLI_Runner runSf]
  REG[Org_Registry]
  DB[(Local_Database<br/>dev_hubs, managed_scratch_orgs,<br/>org_operations)]
  SF[[Salesforce_CLI sf]]

  OS --> API
  ES --> API
  API --> LM
  API --> SVC
  ASSIST --> SVC
  TOOLS --> SVC
  LM --> GW
  SVC --> BG
  SVC --> GW
  SVC --> REG
  SVC --> DB
  BG --> DB
  MON --> GW
  MON --> DB
  MON --> REG
  LEASE --> JM
  LEASE --> MON
  GW --> CLI
  GW --> SAMPLE
  CLI --> RUN --> SF
```

### Scratch org creation sequence

```mermaid
sequenceDiagram
  participant U as Local_User / Agent
  participant S as OrgLifecycleService
  participant G as CliLifecycleGateway
  participant D as Local_Database
  participant M as OrgOperationMonitor
  participant R as Org_Registry

  U->>S: createScratchOrg(alias, definition, days, saveAs?, pushProject?)
  S->>S: validate inputs, label, definition path
  S->>S: quota gate (cached limits)
  S->>D: insert org_operation (pending, target_key alias:<alias>)
  S->>G: org create scratch --async
  G-->>S: ScratchOrgInfo id (2SR...)
  S->>D: status running, job_ref = id
  loop every >= 10 s, lease holder only
    M->>G: query ScratchOrgInfo where Id = job_ref
  end
  M->>G: org resume scratch --job-id --wait 10
  M->>D: insert managed_scratch_org, operation succeeded
  M->>R: refresh org list, save Environment (optional)
  M->>S: start Scratch_Push (optional)
```

## Components and Interfaces

### Module layout

| Path | Contents |
| --- | --- |
| `lib/orgs/validate.ts` | Pure validators: `validateOrgAlias`, `validateCustomDomain`, `validateSandboxName`, `validateApexClassName`, `validateDuration`, `isSalesforceId`, `checkTypedConfirmation`. |
| `lib/orgs/args.ts` | Pure argument builders for every lifecycle command. Each takes validated values and returns `string[]`. |
| `lib/orgs/gateway.ts` | `OrgLifecycleGateway` interface and its types. No runtime imports of CLI modules. |
| `lib/orgs/cli-gateway.ts` | CLI implementation over `runSf`, with output parsers. |
| `lib/orgs/sample-gateway.ts` | In-memory simulation with sample orgs, quota, and timed progress. |
| `lib/orgs/index.ts` | `getOrgLifecycleGateway()`, picking an implementation from `config.orgSource`. |
| `lib/orgs/login.ts` | `LoginManager`: one waiting Login_Request, cancel, timeout, post-login refresh. `reconnectPlan(env)`. |
| `lib/orgs/dev-hub.ts` | Designation, `quotaView`, `creationGate`, 60 s quota cache, `joinScratchOrgs`, `isExpiringSoon`. |
| `lib/orgs/busy-guard.ts` | `findBlocker(target, activeOperations, runningDeployments)`. |
| `lib/orgs/service.ts` | `OrgLifecycleService`: every user and agent entry point. |
| `lib/orgs/operation-monitor.ts` | `OrgOperationMonitor` and the pure `isDue` scheduler. |
| `lib/orgs/sandboxes.ts` | `joinSandboxes`, sandbox status mapping. |
| `lib/orgs/definition.ts` | Scratch_Org_Definition resolution: Project_Root containment, JSON check, Default_Definition file. |
| `lib/orgs/views.ts` | View models for the screen and the agent tools. |
| `app/(workspace)/orgs/page.tsx` | Orgs_Screen route. |
| `components/orgs-screen.tsx`, `components/orgs/*` | Connected orgs, Scratch orgs, Sandboxes, and operations sections, plus dialogs. |
| `app/api/orgs/**` | Route handlers, listed below. |
| `mcp/tools/scratch-orgs.ts` | Agent tools. |
| `lib/deployment-assistant.ts` | New assistant tools that call the same service. |

### CLI_Runner changes (`lib/salesforce/cli-runner.ts`)

```ts
export type CliCommand = {
  args: string[]
  timeoutMs: number
  cwd?: string
  /** Aborting kills the process tree; the result is a `canceled` CliError. */
  signal?: AbortSignal
}
export type CliErrorKind = 'not_installed' | 'timeout' | 'command_failed' | 'bad_output' | 'canceled'
```

`redact.ts` adds a pattern that replaces the values of the `sid`, `otp`, and `startURL` query parameters in any `https://...` URL that contains `frontdoor.jsp` or `secur/frontdoor.jsp`.

### OrgLifecycleGateway (`lib/orgs/gateway.ts`)

```ts
export type LoginType = 'production' | 'sandbox' | 'custom'
export type LoginInput = { alias: string; instanceUrl: string; signal?: AbortSignal }

export type ScratchQuota = {
  active: { max: number; remaining: number }
  daily: { max: number; remaining: number }
}

export type ActiveScratchOrgRecord = {
  id: string            // ActiveScratchOrg record id, used for deletion without local auth
  username: string
  orgId: string
  edition: string
  createdBy: string
  createdDate: string
  expirationDate: string // YYYY-MM-DD
}

export type ScratchCreateInput = { devHub: string; alias: string; definitionFile: string; durationDays: number }
export type ScratchInfoStatus = 'New' | 'Creating' | 'Active' | 'Error' | 'Deleted'
export type ScratchInfo = { status: ScratchInfoStatus; errorCode: string | null; username: string | null; orgId: string | null; expirationDate: string | null }
export type ScratchOrgReady = { username: string; orgId: string; expirationDate: string }

export type PushPullInput = { org: string; projectRoot: string; ignoreConflicts: boolean }
export type PushResult =
  | { ok: true; deployed: { type: string; fullName: string; filePath: string; state: string }[] }
  | { ok: false; conflicts: { type: string; fullName: string; filePath: string }[] }
  | { ok: false; errors: ComponentError[] }
export type PullResult =
  | { ok: true; files: { filePath: string; type: string; fullName: string }[] }
  | { ok: false; conflicts: { type: string; fullName: string; filePath: string }[] }

export type TestRunInput = { org: string } & ({ level: 'RunLocalTests' } | { classNames: string[] })
export type TestRunProgress = { status: 'Queued' | 'Processing' | 'Completed' | 'Failed' | 'Aborted'; completed: number; enqueued: number; failed: number }
export type TestRunResult = { passed: number; failed: number; skipped: number; coveragePercent: number | null; failures: { className: string; methodName: string; message: string; stackTrace: string | null }[] }

export type SandboxInfoRecord = { id: string; name: string; licenseType: SandboxLicenseType; description: string | null }
export type SandboxProcessRecord = { name: string; status: string; copyProgress: number; createdDate: string }
export type SandboxLicenseType = 'DEVELOPER' | 'DEVELOPER_PRO' | 'PARTIAL' | 'FULL'
export type SandboxCreateInput = { productionOrg: string; name: string; licenseType: SandboxLicenseType; description: string | null; alias: string | null; sourceSandboxName: string | null }

export interface OrgLifecycleGateway {
  readonly mode: OrgSourceMode
  login(input: LoginInput): Promise<{ username: string; orgId: string; instanceUrl: string }>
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
  startSandboxRefresh(input: { productionOrg: string; name: string }): Promise<void>
  readSandboxProcess(productionOrg: string, name: string): Promise<SandboxProcessRecord | null>
  resumeSandbox(input: { productionOrg: string; name: string }): Promise<{ username: string }>
  deleteSandbox(org: string): Promise<void>
}
```

`AuthorizedOrg` in `lib/salesforce/gateway.ts` gains `isDevHub: boolean`, `isExpired: boolean`, and `expirationDate: string | null`, parsed from `sf org list`. The `devHubs` list and each org's `isDevHub` flag set `isDevHub` (R3.1).

### CLI commands and timeouts

Every builder lives in `lib/orgs/args.ts`. The CLI_Runner appends `--json`. Org arguments pass `assertKnownOrg` against the latest `sf org list` (R14.3). The only exception is the login alias, which is a new name and passes `validateOrgAlias` instead.

| Operation | Arguments | Timeout |
| --- | --- | --- |
| Login | `org login web --alias <alias> --instance-url <url>` | 300 s, abortable |
| Open org | `org open --target-org <org>` | 60 s |
| Quota | `org list limits --target-org <hub>` (keeps `ActiveScratchOrgs`, `DailyScratchOrgs`) | 60 s |
| List scratch orgs | `data query --target-org <hub> --query "SELECT Id, SignupUsername, ScratchOrg, Edition, CreatedBy.Name, CreatedDate, ExpirationDate FROM ActiveScratchOrg ORDER BY CreatedDate DESC"` | 60 s |
| Create scratch | `org create scratch --target-dev-hub <hub> --definition-file <path> --alias <alias> --duration-days <n> --async` | 120 s |
| Scratch status | `data query --target-org <hub> --query "SELECT Status, ErrorCode, SignupUsername, ScratchOrg, ExpirationDate FROM ScratchOrgInfo WHERE Id = '<id>'"` | 60 s |
| Resume scratch | `org resume scratch --job-id <id> --wait 10` | 660 s |
| Delete scratch | `org delete scratch --target-org <org> --no-prompt` | 120 s |
| Delete record | `data delete record --sobject ActiveScratchOrg --record-id <id> --target-org <hub>` | 60 s |
| Clean expired | `org list --clean --no-prompt` | 120 s |
| Push | `project deploy start --target-org <org> [--ignore-conflicts]`, cwd = Project_Root | 1800 s |
| Pull | `project retrieve start --target-org <org> [--ignore-conflicts]`, cwd = Project_Root | 1800 s |
| Start tests | `apex run test --target-org <org> (--test-level RunLocalTests \| --class-names <c>...) --code-coverage` | 120 s |
| Test progress | `data query --target-org <org> --query "SELECT Status, MethodsCompleted, MethodsEnqueued, MethodsFailed FROM ApexTestRunResult WHERE AsyncApexJobId = '<id>'"` | 60 s |
| Test result | `apex get test --test-run-id <id> --target-org <org> --code-coverage` | 120 s |
| List sandboxes | two `data query --use-tooling-api` calls on `SandboxInfo` and `SandboxProcess` | 60 s each |
| Create sandbox | `org create sandbox --target-org <prod> --name <n> --license-type <t> [--alias <a>] [--description <d>] [--source-sandbox-name <s>] --async --no-prompt` | 120 s |
| Sandbox status | `data query --use-tooling-api --target-org <prod> --query "SELECT SandboxName, Status, CopyProgress, CreatedDate FROM SandboxProcess WHERE SandboxName = '<n>' ORDER BY CreatedDate DESC LIMIT 1"` | 60 s |
| Resume sandbox | `org resume sandbox --name <n> --target-org <prod> --wait 10` | 660 s |
| Refresh sandbox | `org refresh sandbox --name <n> --target-org <prod> --async --no-prompt` | 120 s |
| Delete sandbox | `org delete sandbox --target-org <sandbox> --no-prompt` | 300 s |

SOQL values (record ids, Sandbox_Names) are inserted into queries only after they pass `isSalesforceId` or `validateSandboxName`. Neither pattern allows quotes, backslashes, or spaces (R14.2, R14.4). The sandbox description is passed as its own argument after `--description`. It may not start with `-`, and is limited to 255 characters with no control characters.

### Validators (`lib/orgs/validate.ts`)

| Validator | Rule | Requirement |
| --- | --- | --- |
| `validateOrgAlias(alias, existingAliases)` | `^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$`, and not equal (case-sensitive, as the CLI compares) to another Authorized_Org's alias | 1.5 |
| `validateCustomDomain(url)` | parses with `URL`; protocol `https:`; empty username, password, search, and hash; path `/` or empty; hostname ends with `.salesforce.com`, `.force.com`, or `.salesforce.mil`, with at least one label before the suffix | 1.6 |
| `validateDuration(n)` | integer from 1 to 30 | 6.4, 6.5 |
| `validateApexClassName(name)` | `^[A-Za-z][A-Za-z0-9_]{0,254}$` | 9.3 |
| `validateSandboxName(name, existing)` | `^[A-Za-z][A-Za-z0-9]{0,9}$`, and no case-insensitive match in `existing` | 10.4 |
| `isSalesforceId(id)` | `^[A-Za-z0-9]{15}([A-Za-z0-9]{3})?$` (same as `cli-gateway.ts`) | 14.4 |
| `checkTypedConfirmation(typed, expected)` | `typed === expected`, with no trimming or case folding | 11.1, 11.5, 11.9 |

Each validator returns `{ ok: true, value } | { ok: false, rule, message }`, the same as `validateLabel`.

### LoginManager (`lib/orgs/login.ts`)

```ts
export type LoginState =
  | { state: 'idle' }
  | { state: 'waiting'; id: string; alias: string; startedAt: string }
  | { state: 'succeeded'; id: string; org: OrgWithStatus; isDevHub: boolean; usernameMismatch?: { expected: string } }
  | { state: 'failed' | 'timed_out' | 'canceled'; id: string; message: string }

export const LOGIN_URLS = { production: 'https://login.salesforce.com', sandbox: 'https://test.salesforce.com' } as const

export function reconnectPlan(env: { alias: string | null; username: string; orgType: OrgType; instanceUrl: string | null }):
  { alias: string; loginType: LoginType; instanceUrl: string }

export interface LoginManager {
  start(input: { loginType: LoginType; alias: string; customUrl?: string; expectUsername?: string }): Promise<LoginState>
  status(): LoginState
  cancel(id: string): LoginState
}
```

- `start` validates the inputs, refuses with `login_in_progress` while a login is `waiting` (R1.10), creates an `AbortController`, and runs `gateway.login` in the background. It returns the `waiting` state at once.
- On success it calls `registry.listOrgs({ refresh: true })` (R1.11) and keeps the last result for the screen to read (R1.12, R1.13). When `expectUsername` is set (a reconnect) and the new username differs, the result carries `usernameMismatch`. The Environment's availability then stays unavailable because the expected username is still missing or disconnected (R2.6).
- `reconnectPlan` uses the alias or the username (R2.2). It uses the stored instance URL as a custom domain when one exists (R2.5). Otherwise it uses the sandbox URL for sandboxes (R2.3) and the production URL for everything else (R2.4). A scratch org's stored instance URL is its My Domain URL, so scratch orgs also reconnect through it.
- The state contains only usernames, org ids, aliases, and messages. Nothing from the CLI JSON other than `username`, `orgId`, and `instanceUrl` is kept (R1.15).

### OrgLifecycleService (`lib/orgs/service.ts`)

```ts
export interface OrgLifecycleService {
  // Dev Hub (R3, R4, R5)
  getDevHub(): Promise<DevHubView>                       // designation, availability, quota, scratch org list
  designateDevHub(username: string): Promise<Result<DevHubView>>
  clearDevHub(): Promise<void>
  readQuota(options?: { refresh?: boolean }): Promise<Result<QuotaView>>
  openOrg(org: string): Promise<Result<null>>

  // Scratch orgs (R6, R7)
  createScratchOrg(input: CreateScratchInput, actor: Actor): Promise<Result<OrgOperation>>
  deleteScratchOrgs(targets: string[], actor: Actor): Promise<Result<DeleteOutcome[]>>
  cleanExpired(): Promise<Result<{ removed: string[] }>>

  // Build and test (R8, R9)
  push(input: { projectId: string; org: string; ignoreConflicts?: boolean }, actor: Actor): Promise<Result<OrgOperation>>
  pull(input: { projectId: string; org: string; ignoreConflicts?: boolean }): Promise<Result<OrgOperation>>
  startTests(input: { org: string; level?: 'RunLocalTests'; classNames?: string[] }, actor: Actor): Promise<Result<OrgOperation>>

  // Sandboxes (R10, R11)
  listSandboxes(productionOrg: string): Promise<Result<SandboxView[]>>
  createSandbox(input: CreateSandboxInput): Promise<Result<OrgOperation>>
  refreshSandbox(input: { productionOrg: string; name: string; typedName: string }): Promise<Result<OrgOperation>>
  deleteSandbox(input: { productionOrg: string; name: string; typedName: string }): Promise<Result<OrgOperation>>

  // Operations (R12)
  listOperations(): Promise<OrgOperation[]>
  getOperation(id: string): Promise<OrgOperation | null>
}

type Actor = { kind: 'user' } | { kind: 'agent'; sessionId: string }
```

Rules applied in the service:

- **Dev Hub view** (R3, R5.1). `getDevHub` reads the designation for the current mode. It computes availability with the existing `availability()` rule against `sf org list` and attaches a reconnect plan when the Dev Hub is unavailable (R3.7). It then reads quota and the `ActiveScratchOrg` list as separate sections. `clearDevHub` deletes only the `dev_hubs` row, so Managed_Scratch_Org records stay (R3.6). `openOrg` checks `assertKnownOrg` and runs `org open` without returning its URL (R5.6, R5.7).
- **Quota gate** (R4.6, R6.9). `creationGate(quota)` returns `{ allowed: true }` only when both remaining counts are above 0. Otherwise it names the limit that is exhausted (`active`, `daily`, or both). The UI uses the same function to disable the button.
- **Creation pre-checks**, in order: Dev Hub designated and available (R3.8, R3.9), alias valid (R1.5 rules reused), duration valid (R6.5), definition resolved (R6.6, R6.7), Environment label valid (R6.8), and quota gate passed (R6.9). Only then is the Org_Operation inserted and the CLI started (R6.10).
- **Deletion planner** (R7.2, R7.3). `planDeletion(target, orgList)` returns `{ kind: 'cli', org }` when the username is in `sf org list`, and `{ kind: 'record', recordId }` otherwise. Each target is deleted separately, and each one gets an outcome (R7.4). A deletion first passes the BusyGuard (R7.5). On success the service calls `registry.remove(envId)` for the saved Environment (R7.6), sets `managed_scratch_orgs.deleted_at` (R7.7), and invalidates the quota cache (R4.5). On failure nothing changes (R7.10).
- **Clean expired** (R7.8, R7.9). The service reads `sf org list` before and after `org list --clean`. `cleanupDiff(before, after)` returns the scratch org usernames that were present before and are absent after. Their Environments are removed and the count is returned.
- **Push and pull** (R8). The service checks that the target is a scratch org (R8.1). It takes the Project_Lock with the operation name `scratch push <alias>` (R8.8, R8.9), inserts the Org_Operation, runs the command in the background, and releases the lock when it finishes. A `conflicts` result sets the operation to failed with `result.conflicts`. The screen then offers a rerun with `ignoreConflicts: true` after confirmation (R8.6, R8.7).
- **Tests** (R9). The service checks that the target is a scratch org or sandbox (R9.1) and that each class name is valid (R9.3), then starts the run and stores the test run id (R9.4).
- **Sandbox create** (R10). The Production_Org must be an Authorized_Org of type production and connected. The name is checked against the current `SandboxInfo` names (R10.4). The confirmation (R10.5) is a UI step. The API also requires `confirmed: true` in the body.
- **Sandbox refresh and delete** (R11). `checkTypedConfirmation(typedName, name)` must pass (R11.9), then the BusyGuard (R11.10). Delete also requires that the sandbox is in `sf org list`. Otherwise the service returns `sandbox_not_authorized` with a reconnect plan (R11.7). The sandbox's username is found among the Authorized_Orgs whose `isSandbox` is true and whose username ends in `.<name lowercased>`, which is how Salesforce names sandbox users.

### BusyGuard (`lib/orgs/busy-guard.ts`)

```ts
export type OrgTarget = { kind: 'org'; username: string } | { kind: 'sandbox'; productionOrgId: string; name: string } | { kind: 'alias'; alias: string }
export function targetKey(t: OrgTarget): string   // 'org:<username lower>' | 'sandbox:<orgId>:<NAME upper>' | 'alias:<alias lower>'
export function findBlocker(
  target: OrgTarget,
  active: readonly { id: string; kind: OrgOperationKind; targetKey: string; relatedKeys: string[] }[],
  runningDeployments: readonly { id: string; name: string; targetUsername: string }[],
): { kind: 'operation' | 'deployment'; id: string; name: string } | null
```

An operation blocks a target when its `targetKey` or one of its `relatedKeys` equals the target's key. A sandbox operation lists the sandbox's org username as a related key once it is known, so a Test_Run on the sandbox blocks a refresh. A running deployment blocks an org target when its target username matches.

### OrgOperationMonitor (`lib/orgs/operation-monitor.ts`)

```ts
export const POLL_MS: Record<PolledKind, number> = { scratch_create: 10_000, test_run: 5_000, sandbox_create: 60_000, sandbox_refresh: 60_000 }
export function isDue(op: { kind: PolledKind; lastPolledAt: number | null; nextAttemptAt: number | null }, now: number): boolean
```

- Ticks every second while `shouldTick()` is true. The LeaseKeeper constructs it next to the Job_Monitor, so only the Monitor_Lease holder polls (R12.6).
- `isDue` returns true only when at least `POLL_MS[kind]` has passed since the last poll and any backoff time has passed. The last poll time is stored in `org_operations.last_polled_at`, so the spacing holds across processes and restarts (R6.11, R9.5, R10.7, R11.3).
- Scratch creation: `New` and `Creating` mean keep polling. `Active` means run `resumeScratch`, insert the Managed_Scratch_Org (R6.13), refresh the org list, save the Environment if requested (R6.14), start the follow-up push (R6.15), and invalidate the quota cache (R4.5). `Error` means the operation failed with the `ErrorCode` (R6.16).
- Test_Run: `Completed` and `Failed` mean read the result and store it in `result_json` (R9.6 to R9.8). `Aborted` sets the operation to canceled.
- Sandbox: `Completed` means run `resumeSandbox` (R10.8, R11.4) and save the Environment if requested (R10.9). Statuses that start with `Error`, or `Discarded`, set the operation to failed (R10.10). Otherwise the monitor stores `copyProgress`.
- Failures to read status are retried with the Job_Monitor's backoff. After 10 consecutive failures the operation fails with the last error.
- A startup sweep, run once per process when it first acquires the lease, sets `push`, `pull`, `scratch_delete`, and `sandbox_delete` rows that are still running to failed with "Interrupted by a restart. Run it again." (R12.8). It skips rows whose `owner_id` belongs to a process that is still live (the same check the agent jobs sweep uses), so a live MCP process's push is not marked failed.

### API routes (`app/api/orgs/**`)

All routes use `withApiErrors`, the existing Host and Origin guard, and `runtime = 'nodejs'`.

| Route | Method | Purpose |
| --- | --- | --- |
| `/api/orgs` | GET | existing list, now with `isDevHub`, `isExpired`, `expirationDate` |
| `/api/orgs/login` | POST / GET / DELETE | start a Login_Request, read its state, cancel it |
| `/api/orgs/[username]/open` | POST | open the org in the browser |
| `/api/orgs/dev-hub` | GET / PUT / DELETE | Dev Hub view, designate, clear |
| `/api/orgs/dev-hub/quota` | GET (`?refresh=1`) | Scratch_Org_Quota |
| `/api/orgs/scratch` | GET / POST / DELETE | list, create, delete (body lists targets) |
| `/api/orgs/scratch/clean` | POST | clean up expired |
| `/api/orgs/scratch/push`, `/pull` | POST | start a Scratch_Push or Scratch_Pull |
| `/api/orgs/tests` | POST | start a Test_Run |
| `/api/orgs/sandboxes` | GET (`?productionOrg=`) / POST | list, create |
| `/api/orgs/sandboxes/[name]/refresh` | POST | refresh with `typedName` |
| `/api/orgs/sandboxes/[name]` | DELETE | delete with `typedName` |
| `/api/orgs/operations`, `/[id]` | GET | Org_Operations, newest first |

### Orgs_Screen

- **Connected orgs.** A table of Authorized_Orgs with alias, username, type, status, and badges for Dev Hub and Designated_Dev_Hub. Actions: "Connect org" (login dialog with Login_Type radio buttons, alias field, and custom URL field), "Use as Dev Hub", "Save as environment", "Open", and "Reconnect".
- **Scratch orgs.** Dev Hub header with an availability badge. Quota cards with used, remaining, and max for active and daily, plus a refresh button. Buttons for "Create scratch org" and "Clean up expired". A table with checkboxes for bulk delete, "expiring soon" and "expired" badges, and row actions: Open, Push, Pull, Run tests, Delete.
- **Sandboxes.** A Production_Org picker (connected production orgs), the sandbox table with status and copy progress bars, "Create sandbox", and row actions Refresh and Delete that open typed-confirmation dialogs. A note states that remaining licenses are not available (R10.11).
- **Operations.** The Org_Operation list, newest first (R12.3). It is polled every 3 s while any row is active.
- The environment settings screen adds a Reconnect button next to the existing login command (R2.1).
- Navigation: an "Orgs" link next to the existing Settings and Projects links.

### MCP tools (`mcp/tools/scratch-orgs.ts`)

| Tool | Category | Needs on Dev Hub Environment | Other levels | Annotations |
| --- | --- | --- | --- | --- |
| `get_dev_hub` | read | `read-only` | none | `readOnlyHint`, `idempotentHint`, `openWorldHint` |
| `list_scratch_orgs` | read | `read-only` | none | `readOnlyHint`, `idempotentHint`, `openWorldHint` |
| `create_scratch_org` | scratch-org-write | `non-production` | Local_Project `non-production` when `pushProject` is given | `openWorldHint` (Idempotency_Key required) |
| `delete_scratch_org` | scratch-org-write | `non-production` | scratch org Environment `non-production` when saved | `destructiveHint`, `idempotentHint`, `openWorldHint` |
| `push_to_scratch_org` | scratch-org-write | `non-production` | Local_Project and scratch org Environment `non-production` | `openWorldHint` |
| `start_apex_tests` | scratch-org-write | `non-production` | scratch org Environment `non-production` when saved | `openWorldHint` |
| `get_org_operation` | read | `read-only` | none | `readOnlyHint`, `idempotentHint` |

`scratchToolGate(input)` is a pure decision function. It takes the Agent_Access setting, the Dev Hub Environment (or null), the levels involved, whether the target is a Managed_Scratch_Org, and the tool category. It returns `allow` or an Error_Code: `devhub_not_saved` (R13.3), `permission_denied` (R13.4, R13.5, R13.7), or `not_managed_scratch_org` (R13.6). `authorize` calls it for the new category. Idempotency (R13.8) and auditing (R13.10) come from the existing pipeline. `catalog.snapshot.json` and the README tool table are updated, and the snapshot test confirms that no login or sandbox tool exists (R13.9).

The Deployment_Assistant gets `showDevHub`, `listScratchOrgs`, `createScratchOrg`, `deleteScratchOrg`, `pushToScratchOrg`, `runApexTests`, and `getOrgOperation`. They call the service with an `agent` actor and the same `scratchToolGate` (R13.1, R13.2).

## Data Models

Schema_Migration 6, `org_lifecycle` (version 5 was already taken by `pipeline_graph_and_org_tracking`):

```sql
CREATE TABLE dev_hubs (
  mode TEXT PRIMARY KEY CHECK (mode IN ('cli', 'sample')),
  username TEXT NOT NULL,
  designated_at TEXT NOT NULL
);

CREATE TABLE managed_scratch_orgs (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('cli', 'sample')),
  username TEXT NOT NULL,
  org_id TEXT NOT NULL,
  alias TEXT,
  dev_hub_username TEXT NOT NULL,
  expiration_date TEXT NOT NULL,
  operation_id TEXT REFERENCES org_operations(id),
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  UNIQUE (mode, username)
);

CREATE TABLE org_operations (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('cli', 'sample')),
  kind TEXT NOT NULL CHECK (kind IN ('scratch_create', 'scratch_delete', 'push', 'pull', 'test_run',
                                     'sandbox_create', 'sandbox_refresh', 'sandbox_delete')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'canceled')),
  target_key TEXT NOT NULL,
  related_keys TEXT NOT NULL DEFAULT '[]',   -- JSON array of target keys
  target_label TEXT NOT NULL,                -- alias, username, or sandbox name for display
  parent_org TEXT,                           -- Designated_Dev_Hub or Production_Org username
  project_id TEXT,
  params_json TEXT NOT NULL,                 -- validated inputs; never secrets
  job_ref TEXT,                              -- ScratchOrgInfo id, test run id, or sandbox name
  progress_json TEXT,
  result_json TEXT,
  error_message TEXT,
  actor TEXT NOT NULL CHECK (actor IN ('user', 'agent')),
  owner_id TEXT,                             -- process that runs a non-resumable kind
  last_polled_at INTEGER,
  next_attempt_at INTEGER,
  poll_failures INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE UNIQUE INDEX org_operations_one_active
  ON org_operations (mode, target_key) WHERE status IN ('pending', 'running');
CREATE INDEX org_operations_started ON org_operations (mode, started_at DESC);
```

Storage_Interface additions (`OrgLifecycleStorage`, implemented by SQLite and in-memory storage and covered by the shared contract suite):

```ts
devHubs: { get(mode): Promise<{ username: string; designatedAt: string } | null>; set(mode, username): Promise<void>; clear(mode): Promise<void> }
managedScratchOrgs: { list(mode): Promise<ManagedScratchOrg[]>; create(input): Promise<ManagedScratchOrg>; markDeleted(mode, username, at): Promise<void> }
orgOperations: {
  create(input: NewOrgOperation): Promise<OrgOperation>          // throws StorageConstraintError('org_operation_target_busy')
  get(id): Promise<OrgOperation | null>
  list(mode, limit?): Promise<OrgOperation[]>                    // started_at DESC, id DESC
  listActive(mode?): Promise<OrgOperation[]>
  update(id, patch: OrgOperationPatch): Promise<OrgOperation>    // sets finished_at when status becomes final
}
```

Each write publishes a change on the existing change feed (entity `org_operation`), so the screen and the MCP resources show updates within 5 seconds.

## Error Handling

| Code | When | HTTP | Message pattern |
| --- | --- | --- | --- |
| `invalid_alias`, `invalid_url`, `invalid_duration`, `invalid_class_name`, `invalid_sandbox_name`, `invalid_label` | validator rejects | 400 | the validator's rule message |
| `invalid_definition` | path outside Project_Root, unreadable, not JSON, or no `edition` | 400 | names the problem |
| `login_in_progress` | second Login_Request | 409 | `A login for "<alias>" is already waiting in the browser.` |
| `login_timeout`, `login_canceled` | Login_Request ends without success | 200, as state | as state |
| `not_dev_hub` | designate a non-Dev_Hub org | 400 | `Dev Hub is not enabled in <org>. Enable it in Setup → Dev Hub.` |
| `devhub_missing`, `devhub_unavailable` | no or unavailable Designated_Dev_Hub | 409 | with reconnect plan |
| `quota_exhausted` | creation gate fails | 409 | names the limit(s) |
| `org_busy` | BusyGuard or unique index | 409 | names the blocking operation or deployment |
| `project_busy` | Project_Lock held | 409 | `describeProjectBusy` |
| `not_scratch_org`, `not_test_org`, `not_production_org` | wrong org type | 400 | names the type needed |
| `confirmation_mismatch` | typed name differs | 400 | `Type <name> exactly to confirm.` |
| `sandbox_not_authorized` | delete without local auth | 409 | with reconnect plan |
| `unknown_org` | `assertKnownOrg` fails | 404 | existing message |
| `cli_error` | any CliError | 502 (`not_installed`: 503) | redacted CLI message (R1.14, R4.7, R7.10, R10.10, R11.11) |

Quota and list failures in `getDevHub` are returned per section (`quota: { error }`), so the scratch org list still renders when the quota call fails (R4.7). The MCP layer maps these codes to its Error_Codes through `mcp/errors.ts`, adding `devhub_not_saved` and `not_managed_scratch_org`.

## Testing Strategy

- **Property tests** with `fast-check` 4 on `vitest` 5, at least 100 runs each (`{ numRuns: 100 }` or more). Each file is named `*.property.test.ts` and tagged with a comment `Feature: org-lifecycle-management, Property N: <title>`. One test per property below.
- **Unit and example tests** for the CLI output parsers (`sf org list` with `devHubs`, `org list limits`, `ScratchOrgInfo`, `ActiveScratchOrg`, `apex get test`, `SandboxProcess`, and conflict errors from `project deploy start` and `project retrieve start`), using recorded JSON fixtures. Also covered: LoginManager cancel and timeout with a fake runner and fake timers (R1.8, R1.9), the quota cache with a fake clock (R4.3 to R4.5), monitor state transitions with a fake gateway (R6.12 to R6.16, R9.6 to R9.8, R10.8 to R10.10, R11.4), and the restart sweep (R12.8).
- **Storage contract tests** for `dev_hubs`, `managed_scratch_orgs`, and `org_operations` run against both the SQLite and in-memory implementations, including the one-active-per-target index (R12.1, R12.2, R12.4, R12.7).
- **Route tests** in the style of `app/api/*.routes.test.ts`, using the sample gateway, for each new route, its error codes, and the Host and Origin guard.
- **Component tests** for the Orgs_Screen sections, login dialog, quota cards, disabled states, typed-confirmation dialogs, and the Reconnect button (R1.1, R1.2, R1.7, R1.12, R1.13, R2.1, R3.2, R3.8, R3.9, R4.2, R5.2 to R5.4, R6.1 to R6.3, R7.1, R10.3, R10.5, R10.11, R11.1, R11.5).
- **MCP tests**: catalog snapshot (R13.1, R13.9), idempotent creation replay (R13.8), audit entries (R13.10), and a sample-mode end-to-end flow in which an agent creates a scratch org, pushes a project, runs tests, and deletes the org.
- **Integration (sample mode)**: create a scratch org with save-as-Environment and follow-up push, then delete it and check that the Environment is removed (R6.14, R6.15, R7.6, R7.7). Create and refresh a sandbox (R10.8, R10.9, R11.8). Restart the monitor from storage mid-operation (R12.5).
- **Smoke**: the sample gateway module graph does not load `child_process` (R15.1). No builder emits `config set` (R3.5). Every gateway method goes through `runSf` (R14.1).
- **Manual check against a real Dev Hub** (documented in the README): login, designate, create, push, test, delete, and clean up, plus sandbox create on a Developer sandbox license.

## Correctness Properties

### Property 1: Org_Alias validation

*For all* strings `a` and lists of existing aliases `E`, `validateOrgAlias(a, E)` accepts `a` if and only if `a` matches `^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$` and `a` is not in `E`. A rejection names the broken rule.

**Validates: Requirements 1.5**

### Property 2: Custom domain validation

*For all* generated URL strings, including ones with an `http` scheme, user info, queries, fragments, paths, IP hosts, and hosts that end in or merely contain the allowed suffixes, `validateCustomDomain` accepts the string if and only if the scheme is `https`, user info, query, and fragment are empty, the path is empty or `/`, and the hostname ends in `.salesforce.com`, `.force.com`, or `.salesforce.mil` with at least one label before it.

**Validates: Requirements 1.6**

### Property 3: Scalar input validators

*For all* integers `n`, `validateDuration(n)` accepts exactly when `1 ≤ n ≤ 30`, and an omitted duration resolves to 7. *For all* strings `s`, `validateApexClassName(s)` accepts exactly when `s` matches `^[A-Za-z][A-Za-z0-9_]{0,254}$`, and `isSalesforceId(s)` accepts exactly when `s` is 15 or 18 ASCII letters and digits.

**Validates: Requirements 6.4, 6.5, 9.3, 14.4**

### Property 4: Sandbox_Name validation

*For all* strings `n` and lists of existing sandbox names `E`, `validateSandboxName(n, E)` accepts `n` if and only if `n` matches `^[A-Za-z][A-Za-z0-9]{0,9}$` and no element of `E` equals `n` ignoring case.

**Validates: Requirements 10.4**

### Property 5: Argument builders produce safe argument lists

*For all* inputs that pass their validators, every builder in `lib/orgs/args.ts` returns a list in which each user-supplied value appears exactly once, directly after its flag, and does not start with `-`. The login builder returns exactly `['org','login','web','--alias',alias,'--instance-url',url]`, where `url` is the Login_Type's URL or the validated custom URL. No builder output contains `config` followed by `set`.

**Validates: Requirements 1.3, 14.2**

### Property 6: Scratch_Org_Definition containment

*For all* Project_Roots and generated relative paths, including `..` segments, absolute paths, and symlinks created in a temporary folder, the definition resolver accepts a path only when its real path is inside the Project_Root's real path or equals the Default_Definition file. Any accepted path passed to the CLI equals that resolved real path.

**Validates: Requirements 6.6, 14.5**

### Property 7: At most one waiting Login_Request

*For all* sequences of `start`, `cancel`, success, failure, and timeout events applied to a LoginManager with a controllable fake gateway, at most one Login_Request is in the `waiting` state at any time. A `start` while one is waiting returns `login_in_progress` naming the waiting alias, and leaves the waiting request unchanged.

**Validates: Requirements 1.10**

### Property 8: No secrets leave the server

*For all* CLI outputs from login and `org open` that contain generated access tokens, refresh tokens, SFDX auth URLs, or frontdoor URLs with `sid` or `otp` parameters, the value returned by the gateway and the LoginManager state contain none of those secret substrings. Redacting twice gives the same result as redacting once.

**Validates: Requirements 1.15, 5.7**

### Property 9: Reconnect plan

*For all* Environments with any combination of alias (null, empty, or set), org type, and stored instance URL (null or a valid My Domain URL), `reconnectPlan` returns the alias when it is non-empty and the username otherwise. It returns the stored instance URL as a custom domain when one is stored. Otherwise it returns `https://test.salesforce.com` for sandboxes and `https://login.salesforce.com` for production.

**Validates: Requirements 2.2, 2.3, 2.4, 2.5**

### Property 10: Dev Hub designation

*For all* sequences of designate and clear actions over generated org lists, where some orgs are Dev_Hubs and some are not, the stored designation after each step equals the username from the most recent successful designation, or null after a clear. A designation of a non-Dev_Hub org is rejected with `not_dev_hub` and leaves the stored designation unchanged.

**Validates: Requirements 3.3, 3.4**

### Property 11: Quota view and creation gate

*For all* quotas with `0 ≤ remaining ≤ max` for both limits, `quotaView` reports `used = max − remaining` for each limit. `creationGate` allows creation if and only if both remaining counts are greater than 0. When it refuses, it names exactly the limits whose remaining count is 0.

**Validates: Requirements 4.2, 4.6, 6.9**

### Property 12: Scratch org list join

*For all* generated sets of `ActiveScratchOrg` records, `sf org list` entries, Managed_Scratch_Org records, and Environments, `joinScratchOrgs` returns one row per `ActiveScratchOrg` record, plus one row per locally authorized scratch org that is expired or absent from the Dev_Hub. Each row's `authorized`, `managed`, `environment`, and `expired` flags equal membership of its username in the corresponding input.

**Validates: Requirements 5.2, 5.3, 5.5**

### Property 13: Expiring soon

*For all* expiration timestamps `e` and current times `t`, `isExpiringSoon(e, t)` is true if and only if `t < e ≤ t + 24 hours`.

**Validates: Requirements 5.4**

### Property 14: Poll spacing

*For all* generated sequences of monitor tick times and Org_Operations of each polled kind, the gateway status reads for any one operation are separated by at least `POLL_MS[kind]`: 10 s for scratch creation, 5 s for Test_Runs, and 60 s for sandbox creation and refresh. This holds when ticks come from two monitor instances that share storage, one after the other.

**Validates: Requirements 6.11, 9.5, 10.7, 11.3**

### Property 15: Deletion planner

*For all* scratch org targets and org lists, `planDeletion` returns `org delete scratch` for the username when the username is in the org list. Otherwise it returns `data delete record` on the `ActiveScratchOrg` id against the Designated_Dev_Hub.

**Validates: Requirements 7.2, 7.3**

### Property 16: Bulk deletion reports every target

*For all* non-empty sets of deletion targets and any subset of injected gateway failures, `deleteScratchOrgs` returns exactly one outcome per target, in input order. An outcome is failed exactly for the targets whose call failed. Environments and Managed_Scratch_Org records change only for the targets that succeeded.

**Validates: Requirements 7.4, 7.10**

### Property 17: Busy guard

*For all* targets, sets of Active_Org_Operations (with target and related keys), and running deployments, `findBlocker` returns a blocker if and only if some active operation's target key or related keys contain the target's key, or some running deployment targets the target's username. When the guard allows an insert, the storage unique index still rejects a second active row for the same `(mode, target_key)`.

**Validates: Requirements 7.5, 11.10, 12.4**

### Property 18: Cleanup diff

*For all* pairs of org lists before and after `org list --clean`, `cleanupDiff` returns exactly the scratch org usernames present before and absent after. The Environments removed are exactly the saved Environments of those usernames.

**Validates: Requirements 7.9**

### Property 19: Sandbox list shows the latest process

*For all* sets of `SandboxInfo` records and `SandboxProcess` records (several per name, any case), `joinSandboxes` returns one row per `SandboxInfo`. Each row's status and copy progress come from the process with the latest `CreatedDate` among those whose name matches ignoring case, or none when no process matches.

**Validates: Requirements 10.1, 10.2**

### Property 20: Typed confirmation

*For all* pairs of strings `(typed, expected)`, `checkTypedConfirmation` passes if and only if `typed === expected`. When it fails, the service starts no CLI command and inserts no Org_Operation.

**Validates: Requirements 11.1, 11.5, 11.9**

### Property 21: Operations newest first

*For all* generated sets of Org_Operations with arbitrary start times, `orgOperations.list(mode)` returns them ordered by `started_at` descending, with ties broken by id descending, in both storage implementations.

**Validates: Requirements 12.3**

### Property 22: Agent scratch org gate

*For all* combinations of Agent_Access (on or off), Dev Hub Environment (saved or not, with any level), Local_Project level, scratch org Environment level (absent or any level), managed flag, and tool, `scratchToolGate` allows the call if and only if Agent_Access is on and the Dev Hub is saved, and one of these holds. For a read tool, the Dev Hub level is at least `read-only`. For a write tool, the lowest of the applicable levels is at least `non-production` and the target (for delete, push, and tests) is a Managed_Scratch_Org. A refused call returns the first failing rule's Error_Code, checked in that order. An allowed call never creates an Approval_Request.

**Validates: Requirements 13.3, 13.4, 13.5, 13.6, 13.7**

### Property 23: Sample quota decreases with each creation

*For all* sample quotas and numbers `k` of simulated creations with `k ≤ min(active remaining, daily remaining)`, the simulated remaining active and daily counts after `k` creations are each `k` lower than before. A creation beyond that is refused with `quota_exhausted`.

**Validates: Requirements 15.2**

### Property 24: Mode isolation

*For all* generated Org_Operations, Managed_Scratch_Orgs, and Dev Hub designations written in both `cli` and `sample` modes, every list and get in mode `m` returns only records written in mode `m`, and returns all of them.

**Validates: Requirements 15.3**

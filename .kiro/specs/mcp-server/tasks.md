# Implementation Plan: MCP Server

## Overview

The work follows the flow of a tool call, bottom-up. It starts with the dependencies and the esbuild bundle for `opendeploy mcp`, then migration 4 and the Storage_Interface namespaces, then the cross-process foundations (Monitor_Lease, database-backed Project_Lock, shared sample-job state) and the access model. On top of those come Approval_Requests, the Error_Code mapping, the dispatch pipeline with its rate limiter, idempotency, redaction, cap, and audit, and Agent_Jobs with `wait_for_job`. The 46-tool catalog, prompts, and resources are built next, followed by the two transports, client setup commands, sample mode, the screens and routes, the end-to-end and contract tests, and the README.

Every MCP module is a server module with typed results and no UI coupling. Pure logic (`authorize`, the approval state machine, `checkMcpRequest`, `capResult`, `paginate`, `toToolError`, `redactResult`, the limiter, the job fold, audit truncation, the client configuration builder) is tested with fast-check. Storage namespaces are tested with `MemoryStorage` and `SqliteStorage` on a temp file, and tools run through an in-memory SDK client against `SampleOrgGateway`. No real org is needed.

Language: TypeScript (Next.js 16, Node.js 24.15 or later), `@modelcontextprotocol/sdk` 1.x, zod 4. Tests: Vitest with fast-check, at least 100 runs per property.

## Tasks

- [x] 1. Add the dependencies and the CLI bundle
  - [x] 1.1 Add the dependencies and package entries
    - Add `@modelcontextprotocol/sdk` (`^1.32.2`) and `jsonc-parser` to `dependencies`, and `esbuild` (pinned to the current release) to `devDependencies`; confirm the SDK resolves to the existing `zod@^4` with no second copy
    - Add `"bin": { "opendeploy": "bin/opendeploy.mjs" }` and the scripts `build:cli`, `opendeploy` (`pnpm build:cli && node bin/opendeploy.mjs`), and `build` (`next build && pnpm build:cli`); add `dist/` to `.gitignore` when missing
    - Add a test that pins the SDK protocol option: `ProtocolOptions` accepts `supportedProtocolVersions: ['2025-11-25', '2025-06-18']` in the installed version (if it does not, record that the floor is enforced in `oninitialized` by closing the transport)
    - _Requirements: 1.1, 1.7_
  - [x] 1.2 Implement argument parsing in `cli/main.ts`
    - Add `CliCommand`, `parseCli(argv)` with `node:util` `parseArgs` for `mcp`, `mcp config --client <name> [--http]`, `mcp install --client <name> [--scope user|project] [--http] [--yes]`, and `mcp token rotate`, returning a `usage` result with a message otherwise
    - Add `main(argv)` returning an exit code, with the subcommand handlers injected so later tasks wire them in (13.2, 13.4, 14.1, 14.4); an unknown client name exits 2 with the supported list
    - Add unit tests for each subcommand and the usage paths
    - _Requirements: 1.1, 1.2, 3.4, 5.1, 5.2, 5.5_
  - [x] 1.3 Build the stdio bundle
    - Add `scripts/build-cli.mjs` (esbuild: entry `cli/main.ts`, `bundle`, `platform: 'node'`, `format: 'esm'`, `target: 'node24'`, outfile `dist/cli/opendeploy.mjs`, a `createRequire` banner, `sourcemap: 'linked'`, `tsconfig.json` paths for `@/` imports) and the five-line launcher `bin/opendeploy.mjs`
    - Add a lint rule or test that no module reachable from `cli/main.ts` imports `lib/api/*` or `next/server`
    - Add a build smoke test that runs the bundle with `--help`-style usage and checks the exit code
    - _Requirements: 1.1, 1.6_

- [x] 2. Add migration 4 and the agent storage namespaces
  - [x] 2.1 Define the agent record types and extend the Storage_Interface
    - Add the type-only parts of `mcp/access/levels.ts` (`AgentAccessLevel`, `LEVEL_ORDER`, `ToolCategory`), the approval record types (`ApprovalKind`, `ApprovalStatus`, `ApprovalBinding`, `ApprovalRequest`, `ApprovalInvalidation`), `AgentJobRecord`, `NewAuditEntry`, `AuditEntry`, `AuditFilter`, `StoredToolResult`, `IdempotencyBegin`, `IdempotencyRecord`, `MonitorLeaseRecord`, and `AgentSessionRow`, placed in the modules named by the design
    - Add the `AgentStorage` namespaces (`agentSettings`, `accessLevels`, `mcpToken`, `approvals`, `idempotency`, `agentAudit`, `agentJobs`, `agentOrigins`, `agentSessions`, `changeFeed`, `monitorLease`, `projectLocks`, `sampleJobs`) to `Storage` in `lib/storage/types.ts`
    - _Requirements: 3.2, 4.3, 4.9, 4.12, 6.1, 6.4, 16.7, 18.5, 23.7_
  - [x] 2.2 Add migration 4 to `lib/storage/sqlite/migrations.ts`
    - Append `{ version: 4, name: 'mcp_server', sql: MIGRATION_4_SQL }` with `agent_settings` (seeded row, retention `check between 1 and 3650`), `agent_access_levels`, `mcp_token`, `approval_counters`, `approvals` with `approvals_one_pending_per_binding`, `idempotency_keys`, `agent_audit` (JSON and 4096-byte checks), `agent_jobs`, `agent_origins`, `agent_sessions`, `change_feed` with its triggers on `deployments`, `approvals`, `agent_jobs`, `pipeline_runs`, `promotions`, `story_stage_status`, `pipelines`, and `pipeline_stages`, `monitor_lease`, `project_locks`, and `sample_job_cancellations`; leave migrations 1 to 3 unchanged
    - Add example tests: a new database applies versions 1 to 4; a version-3 database upgrades with existing rows intact; Agent_Access, the HTTP_Transport, and Elicitation_Approval are off after migration; an update to a deployment row advances `change_feed`
    - _Requirements: 2.1, 3.2, 4.2, 6.1, 6.4, 7.15, 8.1, 16.7, 18.5, 22.4, 23.4, 23.7_
  - [x] 2.3 Implement the agent namespaces in `MemoryStorage`
    - Keep the database constraints in code: the `AP0001` counter, one pending request per binding hash, compare-and-set `approvals.transition`, `audit` entries written with the approval change, first-write-wins sample cancellations, the "free, expired, or mine" rule for `monitorLease.acquireOrRenew` and `projectLocks.acquire` with an injected clock, retention range checks in `agentSettings.set`, strict `at < cutoff` purges, and a change feed appended by the same methods that write deployments, approvals, jobs, and pipeline records
    - _Requirements: 4.3, 4.9, 4.11, 4.12, 6.5, 7.6, 7.15, 18.5, 23.3, 23.5, 23.7_
  - [x] 2.4 Implement the agent namespaces in `SqliteStorage`
    - Use prepared statements; implement `monitorLease.acquireOrRenew` and `projectLocks.acquire` as the single upserts in the design, judged by `changes()`; allocate approval ids in the insert transaction; catch the `approvals_one_pending_per_binding` conflict in `approvals.create` and return the existing pending row; insert the `audit` entry in the same transaction as each approval change; run `idempotency.begin` under `BEGIN IMMEDIATE`; keep `agentAudit.list` newest first with a keyset cursor on `id`
    - _Requirements: 4.2, 4.3, 4.4, 4.9, 7.6, 18.2, 18.3, 18.5, 23.3, 23.7_
  - [x] 2.5 Extend the shared storage contract suite
    - Add a contract harness for the agent namespaces that runs the same call sequence against both storages with a controlled clock, plus example cases for settings defaults, level set and remove, token replace, approval create, dedupe, and transition, idempotency begin, complete, and release, audit append and purge, job create and update, origins, sessions, feed order, lease, locks, and sample cancellations
    - _Requirements: 4.3, 4.9, 4.12, 6.4, 16.7, 18.5, 23.7, 24.6_
  - [x] 2.6 Write property test for storage equivalence of the foundation namespaces
    - **Property 24: Every new Storage_Interface namespace behaves identically on the memory and SQLite backends**
    - **Validates: Requirements 4.3, 4.9, 4.12, 6.4**
  - [x] 2.7 Write property test for storage equivalence of the record namespaces
    - **Property 56: The remaining Storage_Interface namespaces behave identically on the memory and SQLite backends**
    - **Validates: Requirements 16.7, 18.5, 23.7, 24.6, 25.5**
  - [x] 2.8 Write property test for `fillMissing`
    - **Property 7: `fillMissing` sets exactly the ids with no stored level, and never changes an existing one**
    - **Validates: Requirements 6.5**
  - [x] 2.9 Write property test for the retention range
    - **Property 45: Only a retention period from 1 to 3650 days is accepted**
    - **Validates: Requirements 23.4, 23.5**

- [x] 3. Share state across processes
  - [x] 3.1 Implement the LeaseKeeper in `lib/deployments/monitor-lease.ts`
    - Add `LEASE_RENEW_MS`, `LEASE_TTL_MS`, `LEASE_CHECK_MS`, `createLeaseKeeper` (acquire at start, renew every 5 s while owner, check every 5 s while standby, demote and call `stopMonitor()` when its own clock says `now - lastRenewOkAt >= LEASE_TTL_MS`, release on shutdown), and `startLeaseKeeper` kept on `globalThis` under `Symbol.for('opendeploy.leaseKeeper')`
    - Add a `whileOwner(name, intervalMs, fn)` duty hook that runs `fn` at acquire and on each interval while owner and stops on demotion or release, for the approval and job sweeps
    - Wrap `JobMonitor.tick` with `if (!lease.isOwner) return`; change `lib/startup.ts` step 6 to `startLeaseKeeper({ ownerKind: 'web' })` and `StartupResult.monitor` to `lease`; keep `startJobMonitor` unchanged for tests; log a failed renew at most once per minute
    - Add examples with a fake clock: take-over after expiry, release on shutdown, stalled-loop demotion, and a job written by a non-owner tracked on the owner's next tick
    - _Requirements: 4.3, 4.4, 4.5, 4.6, 4.7, 4.8_
  - [x] 3.2 Write property test for the Monitor_Lease
    - **Property 1: The Monitor_Lease has at most one owner, and acquire succeeds exactly when the row is absent, expired, or already mine**
    - **Validates: Requirements 4.3, 4.4, 4.6, 4.7**
  - [x] 3.3 Replace the in-process Project_Lock with the database-backed lock in `lib/projects/lock.ts`
    - Keep the existing interface (`ProjectLock`, `ProjectLockHandle`, `ProjectBusy`, `AcquireResult`, `WithLockResult`, `ProjectLockHolder`) unchanged; add `PROJECT_LOCK_TTL_MS`, `PROJECT_LOCK_RENEW_MS`, and `createDatabaseProjectLock` over `storage.projectLocks` with a holder id per handle (`ownerId` plus a counter) and a 15 s renewal timer while held
    - Make `getProjectLock()` return the database-backed lock outside tests, keep `createInProcessProjectLock` exported, and add `releaseAll()` for shutdown
    - Run the existing caller tests (`service.project.test.ts`, promotion and Git route tests) unchanged against the new default, and add a test that the in-process factory stays available
    - _Requirements: 1.10, 4.9, 4.10, 4.11_
  - [x] 3.4 Write property test for the Project_Lock
    - **Property 2: The Project_Lock has at most one holder per project, and is free exactly when unheld, released, or expired**
    - **Validates: Requirements 4.9, 4.10, 4.11**
  - [x] 3.5 Move sample-job cancellations into the Local_Database
    - Add `SampleCancellationStore` to `lib/salesforce/sample-gateway.ts`, defaulting to `storage.sampleJobs`; make `report` and `cancel` read and write through it; keep `createMemoryCancellationStore` for the existing gateway tests
    - Add an example in which a cancel through one gateway instance is reported by a second instance on the same database
    - _Requirements: 4.12, 26.1_
  - [x] 3.6 Write property test for sample job cancellation
    - **Property 3: Sample job cancellation is visible to every reader and is monotone**
    - **Validates: Requirements 4.12**

- [x] 4. Build the access model
  - [x] 4.1 Implement access levels in `mcp/access/levels.ts`
    - Add `lowest` (empty list gives `full-with-approval`) and `rank`
    - _Requirements: 6.6_
  - [x] 4.2 Write property test for the lowest level
    - **Property 4: Agent_Access resolution is monotone: the lowest applicable level governs, and `off` always hides**
    - **Validates: Requirements 6.6, 6.7**
  - [x] 4.3 Implement the protected-branch classifier in `mcp/access/protected-branches.ts`
    - Add `BranchClass`, `classifyBranch(projectId, branch)` (Environment_Branches from the project's pipeline stages, the Main_Branch when a stage uses it, nothing guarded without a pipeline), and `BRANCH_GUARDED_TOOLS`
    - _Requirements: 9.5, 9.6_
  - [x] 4.4 Implement the file read allow-list in `mcp/access/file-allow-list.ts`
    - Add `resolveReadablePath` on top of `resolveProjectPath`: refuse any segment equal to `.git` in any letter case and a final segment starting with `.env`, checked on the resolved real path; return `not_found` only after the allow-list passes
    - _Requirements: 9.8, 9.9_
  - [x] 4.5 Write property test for the file allow-list
    - **Property 11: File reads are confined to the Project_Root and exclude `.git` and `.env*`**
    - **Validates: Requirements 9.8, 9.9**
  - [x] 4.6 Implement `authorize` and `loadTargetFacts` in `mcp/access/authorize.ts`
    - Add `AuthorizeContext`, `Denial`, `Decision`, and the pure `authorize(tool, ctx)` with the resolution rules in order: `not_enabled` for non-meta tools while Agent_Access is off; `not_found` for any named target at `off`; the effective level as `lowest` of every named target; the decision table, including the `org-nonprod-write` production row for `cancel_job` and `cancel_deployment` with `route: 'direct'`; the branch guard at every level; `route: 'approval'` for `org-prod-write`
    - Add `loadTargetFacts(tool, input)` that resolves Environment and project labels, deployments, jobs, approvals, promotions, and stories to their targets, reads levels from the Local_Database on every call, and fills `branch` and `destinationIsProductionStage`
    - _Requirements: 6.2, 6.3, 6.6, 6.7, 6.8, 6.9, 6.10, 6.11, 6.13, 9.5, 27.2_
  - [x] 4.7 Write property test for the decision table
    - **Property 5: A tool category is allowed at an effective level exactly as the decision table states**
    - **Validates: Requirements 6.8, 6.9, 6.10, 6.13**
  - [x] 4.8 Write property test for denial naming
    - **Property 6: An access denial always names the denying target and its level**
    - **Validates: Requirements 6.11**
  - [x] 4.9 Write property test for Agent_Access off
    - **Property 8: While Agent_Access is off, every tool except the two meta tools is denied `agent_access_off`**
    - **Validates: Requirements 6.2**
  - [x] 4.10 Write property test for the protected-branch guard
    - **Property 10: The protected-branch guard rejects exactly the guarded actions on Environment_Branches taken outside a promotion**
    - **Validates: Requirements 9.5**
  - [x] 4.11 Add the access-level hooks to the registries
    - In `lib/environments/registry.ts` and `lib/projects/registry.ts`, call `accessLevels.fillMissing` on save while Agent_Access is on and `accessLevels.remove` on delete
    - Add examples: saving an Environment while on gives `full-with-approval`; saving while off stores nothing; removing an Environment removes its level
    - _Requirements: 6.4, 6.5_

- [x] 5. Checkpoint: storage and foundations
  - Ensure all tests pass, ask the user if questions arise.

- [x] 6. Implement production approval
  - [x] 6.1 Define the approval service types and the binding in `mcp/approvals/`
    - Add `ApprovalService`, `RequestApprovalInput`, `RequestApprovalResult`, `ApprovalChannel`, `ApproveResult`, and `APPROVAL_TRANSITIONS` (the edges of the state diagram, final states absorbing)
    - Add `captureBinding(deploymentId)` in `binding.ts`: the current selection hash (through the deployment service's `currentHash` path, so on-disk project edits count), the succeeded validation's job id when its selection hash is current, the target Environment id and label, the test level, and for a promotion the Promotion_Branch head from `git rev-parse` in its worktree; add `bindingHash` over canonical JSON with a fixed key order
    - _Requirements: 7.3, 7.8, 7.12, 7.15_
  - [x] 6.2 Write property test for binding capture and expiry
    - **Property 17: An Approval_Binding equals the live values at capture time, and its expiry is exactly 24 hours after the request time**
    - **Validates: Requirements 7.3**
  - [x] 6.3 Implement request and read in `mcp/approvals/service.ts`
    - Add `request`: refuse with `validation_required` and the next action "call validate_deployment" unless a succeeded validation matches the current selection hash; refuse `not_found`, `wrong_status`, and `target_not_production`; create the request with the binding, Client_Identity, Agent_Job id, request time, and an expiry 24 hours later, or return the existing pending request for the same binding (`created: false`)
    - Add `evaluate` (expired when `now >= expiresAt`, otherwise invalidated with the first changed field in the order selection, validation, target, test level, branch commit, or `deployment_gone`) as a compare-and-set on `pending`, and call it from `get` and `list`
    - Write the `created`, `expired`, and `invalidated` audit entries with the status change (channel `agent` or `system`)
    - _Requirements: 7.1, 7.2, 7.3, 7.6, 7.12, 7.13, 7.15, 23.3_
  - [x] 6.4 Write property test for approval creation
    - **Property 16: Approval creation succeeds exactly when a successful Check_Only_Validation matches the current selection hash**
    - **Validates: Requirements 7.1, 7.2**
  - [x] 6.5 Write property test for request deduplication
    - **Property 18: A repeated request for the same binding returns the existing pending request and creates no second row**
    - **Validates: Requirements 7.6**
  - [x] 6.6 Write property test for `evaluate`
    - **Property 19: `evaluate` marks a pending approval expired or invalidated exactly when its clock or its binding says so, and leaves it pending otherwise**
    - **Validates: Requirements 7.12, 7.13**
  - [x] 6.7 Implement approve and reject through the run gate
    - Add `approve(id, typedLabel, channel)`: `evaluate`, then `label_mismatch` unless the typed label equals `binding.targetLabel` byte for byte, then in one `BEGIN IMMEDIATE` transaction re-capture the binding and set `approved` with a compare-and-set on `pending` and `expires_at > now`; then call `deploymentService.start(deploymentId, { typedLabel, testLevel })` (RunLocalTests, quick deploy when eligible) or `PromotionRunner.confirm` for a promotion; set `consumed` with the approver channel and time, or `failed_to_start` with the gate reasons, leaving the deployment queued
    - Add `reject(id)`: set `rejected`, leave the deployment queued, and for a promotion set its Pipeline_Run to failed with the reason "rejected by the Local_User" through a `failRun` helper
    - Write the `approved`, `rejected`, and `failed_to_start` audit entries with the channel (`ui` or `mcp-elicitation`)
    - _Requirements: 7.7, 7.8, 7.9, 7.10, 7.11, 9.4, 23.3_
  - [x] 6.8 Write property test for approve atomicity
    - **Property 20: Approval only succeeds with an exact label match on a still-valid binding, and never leaves a window where the binding can change unnoticed**
    - **Validates: Requirements 7.7, 7.8**
  - [x] 6.9 Write property test for the approval state machine
    - **Property 21: Every reachable Approval_Request status sequence follows the declared state machine, and final states never change**
    - **Validates: Requirements 7.15**
  - [x] 6.10 Write property test for approval audit entries
    - **Property 44: Approval lifecycle entries match the status transitions**
    - **Validates: Requirements 23.3**
  - [x] 6.11 Call the invalidation hooks from the domain services
    - Add `recheckForDeployment(id)` calls after the change is stored in `deploymentService.saveSelection`, `validate`, `cancel`, `queue`, and `start`, in the Job_Monitor when a validation finishes or fails, and in `PromotionRunner` on `merging`, `conflict`, `canceled`, `failed`, and a Promotion_Branch head change
    - Make `recheckForDeployment` cancel pending requests (channel `system`) for a deployment that is no longer `queued`, so a human start from the screens (which keeps its typed-label confirmation and creates no Approval_Request) ends an old agent request
    - Add examples for a selection change, a new validation, and a human start
    - _Requirements: 7.12, 7.16_
  - [x] 6.12 Implement the expiry sweep
    - Add `expireDue()` (pending rows with `expires_at <= now` become `expired`; a promotion's Pipeline_Run is set to failed with "approval expired"; the deployment stays queued) and the resolution of rows `approved` for more than 60 s (`consumed` when the deployment is running or final, otherwise `failed_to_start` with "interrupted before start")
    - Add `startApprovalSweep(keeper)` in `mcp/approvals/sweep.ts`, registered with `whileOwner` every 60 s and run once at start
    - _Requirements: 7.10, 7.13_
  - [x] 6.13 Derive the `awaiting_approval` status
    - Add `DeploymentView.approval` and `displayStatus` in `lib/deployments/view.ts` (`awaiting_approval` for a queued deployment with a pending request, labelled "Production approval"); type `PipelineRunView.status` as `PipelineRunStatus | 'awaiting_approval'` in `lib/pipeline/runs.ts` for a run in `running` or `blocked` whose promotion is `awaiting_confirmation` with a pending request; show the stage as awaiting approval in `lib/pipeline/status.ts`; keep the stored statuses and `CHECK` constraints unchanged
    - _Requirements: 7.4, 7.5_
  - [x] 6.14 Write property test for the derived status
    - **Property 23: `awaiting_approval` is shown exactly when a bound request is pending**
    - **Validates: Requirements 7.5**
  - [x] 6.15 Implement elicitation approval in `mcp/approvals/elicitation.ts`
    - Add `tryElicitApproval`: `not_offered` unless `elicitationApproval` is on and the client declared form-mode elicitation (an empty `elicitation: {}` counts; `url` alone does not); otherwise send `elicitInput` with a redacted message stating the action, target label, org type, component count, test level, and validation result, and a schema of one required string `label`; abort after 45 s or on session close
    - On `accept` with an exact label, call `approvals.approve` with `{ kind: 'mcp-elicitation', client }`; on decline, cancel, abort, timeout, error, or mismatch, return `kept_pending`
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 19.4_
  - [x] 6.16 Write property test for elicitation gating
    - **Property 22: Elicitation approval is offered exactly when enabled and the client declared form-mode elicitation, and only an exact matching label approves through it**
    - **Validates: Requirements 8.2, 8.3, 8.4, 8.5**
  - [x] 6.17 Write the approval example tests
    - With `MemoryStorage`, `SampleOrgGateway`, and a fake clock: a selection change after the request marks it `invalidated`; a mismatched typed label returns `label_mismatch` and leaves it `pending`; advancing the clock 24 hours marks it `expired`; a gate refusal after approval gives `failed_to_start` with the deployment still queued; a promotion rejection fails the run with "rejected by the Local_User"
    - _Requirements: 7.10, 7.11, 7.12, 7.13, 28.5_

- [x] 7. Map failures to Error_Codes
  - [x] 7.1 Move the framework-free error logic into `lib/errors/domain.ts`
    - Move `SF_CLI_INSTALL_URL`, `CLI_TIMEOUT_MESSAGE`, `CLI_NOT_INSTALLED_MESSAGE`, `classifyKnownError` (for `OrgGatewayError`, `UnknownOrgError`, `ProjectPathError`, `StorageNotFoundError`, `StorageConstraintError`, `ChangeFinderError`), and `cliErrorClass` into the new module with no `next/server` import
    - Make `lib/api/errors.ts` re-export the constants and build `errorToResponse` and `cliErrorResponse` on `classifyKnownError`; keep its status table and existing tests passing unchanged
    - _Requirements: 4.1, 17.3_
  - [x] 7.2 Implement `toToolError` in `mcp/errors.ts`
    - Add `ERROR_CODES` (the 27 codes in table order, the single source for `ToolErrorShape`, `toToolError`, and the docs generator), `ErrorCode`, `ToolFailure`, `ErrorSource`, and the total `toToolError` with an exhaustive `switch` and `never` check, using `describeGateReason` from `lib/deployments/service.ts`
    - Pick one code for a multi-reason `gate_failed` by the stated priority and put every reason in `details.reasons`; map `confirmation_mismatch` to `internal_error`; map `{ from: 'thrown' }` through `classifyKnownError`, otherwise to `internal_error` with `redactText(error.message)` and the stack on stderr
    - Use the message patterns and next actions of the design's table, including `git_identity_missing`, `merge_conflict` with files and stories, `working_tree_dirty` with files, and `rate_limited` with `retryAfterSeconds`
    - _Requirements: 13.4, 13.5, 14.9, 17.1, 17.2, 17.3, 17.6, 20.5_
  - [x] 7.3 Write property test for the Error_Code mapping
    - **Property 30: Every failure source maps to exactly one Error_Code with a message and a next action**
    - **Validates: Requirements 17.1, 17.2, 17.3, 13.5, 20.5**

- [x] 8. Build the tool framework and the dispatch pipeline
  - [x] 8.1 Implement the schema helpers in `mcp/schema.ts`
    - Generate JSON Schema with `z.toJSONSchema(schema, { io, target: 'draft-2020-12', unrepresentable: 'throw' })`; add `additionalProperties: false` to every object; advertise the output schema as `{ type: 'object', anyOf: [success, ToolErrorShape] }`
    - Add `IdempotencyKey`, `PageInput` (default 50, maximum 200), `TestLevelSchema`, and `ToolErrorShape` with the `ERROR_CODES` enum
    - _Requirements: 10.2, 10.4, 17.1, 18.1, 19.2_
  - [x] 8.2 Implement `defineTool`, the services, and addresses
    - Add `ToolDefinition`, `ToolGroup`, `ServiceArea`, `ToolAnnotations`, `TargetRef`, `ToolContext`, `HandlerResult`, and `RelatedIds` in `mcp/tool.ts`; `defineTool` adds `idempotencyKey` to mutating inputs, requires all four annotations, and rejects schemas using `transform`, `refine`, or `z.custom` on the advertised shape
    - Add `serviceAvailable(area)` in `mcp/availability.ts` (overridable in tests), `getMcpServices()` holding the domain services with `null` for missing LPVC areas, and `mcp/addresses.ts` building screen addresses from the Web_App origin
    - _Requirements: 4.1, 10.1, 10.2, 10.5, 10.6, 10.12, 17.5_
  - [x] 8.3 Implement results, pagination, and the cap in `mcp/results.ts`
    - Add `clipSummary` (500 characters, status and next action first), `encodeCursor` and `decodeCursor` (`{ v, t, f, k }`, `null` for anything malformed), `paginate` with keyset cursors and `bad_cursor`, `stale_cursor`, and `cursor_mismatch`, and a byte-limited text pager for logs and files
    - Add `capResult` with the four phases: unchanged when within 65,536 bytes; shorten `truncatable` fields and strings over 4 KB at 16 KB, 4 KB, 1 KB, then 256 bytes on UTF-8 boundaries with `truncated: { fields, fullAt }`; shorten the page with `pageShortened` and a `nextCursor` at the first dropped item; otherwise `result_too_large`
    - _Requirements: 10.3, 19.1, 19.2, 19.3_
  - [x] 8.4 Write property test for the result cap
    - **Property 28: A result never exceeds 64 KB, and any change made to fit is flagged**
    - **Validates: Requirements 19.1, 19.3**
  - [x] 8.5 Write property test for pagination
    - **Property 29: Pagination covers every item exactly once**
    - **Validates: Requirements 19.2, 22.3**
  - [x] 8.6 Implement redaction
    - Add the `odmcp_[A-Za-z0-9_-]{43}` and `Authorization:\s*Bearer\s+\S+` patterns to `redactText` in `lib/salesforce/redact.ts`
    - Add `redactResult` and `SECRET_KEYS` in `mcp/redact.ts`: a deep walk that passes strings through `redactGitText` and replaces values under secret-named keys (case-insensitive, ignoring `_` and `-`) with `"[redacted]"`; idempotent
    - _Requirements: 3.5, 19.4, 19.5_
  - [x] 8.7 Write property test for token redaction
    - **Property 15: Redaction removes every MCP_Token and bearer header occurrence from any text**
    - **Validates: Requirements 3.5, 19.5**
  - [x] 8.8 Write property test for output redaction
    - **Property 33: Redaction removes every secret from every output channel**
    - **Validates: Requirements 19.4, 19.5, 21.4**
  - [x] 8.9 Implement the session limiter in `mcp/rate-limit.ts`
    - Add `LIMITS`, `WINDOW_MS`, and `createSessionLimiter`: separate counters for calls (4) and `wait_for_job` (2) with `retryAfterSeconds: 1`, and a sliding-window log of accepted mutating calls (30 per 60 s) with `retryAfterSeconds = ceil((oldest + 60000 - now) / 1000)`; leave `target_busy` and the Project_Lock as the existing per-target and per-project limits
    - _Requirements: 20.1, 20.2, 20.3, 20.5, 20.6_
  - [x] 8.10 Write property test for the session limiter
    - **Property 35: The session limiter never admits more than its limits**
    - **Validates: Requirements 20.1, 20.2, 20.3, 20.5**
  - [x] 8.11 Implement the idempotency gate in `mcp/idempotency.ts`
    - Add `fingerprint` (sha256 of canonical JSON of the tool and parsed arguments without `idempotencyKey`, defaults applied, keys sorted, array order kept) and `createIdempotencyGate` over `storage.idempotency.begin`: `new`, `replay` of the stored redacted result, `conflict`, or `in_flight` polled every 250 ms for up to 45 s, then `rate_limited` with `idempotent_call_in_progress`
    - Store only successful results (including the production `awaiting_approval` result) and `release` the key on failure; treat rows older than 24 h, or `running` for more than 120 s, as absent
    - _Requirements: 18.1, 18.2, 18.3, 18.4, 18.5_
  - [x] 8.12 Write property test for idempotency
    - **Property 34: A repeated call with the same key runs once, and a reused key with other arguments conflicts**
    - **Validates: Requirements 18.2, 18.3, 18.5**
  - [x] 8.13 Implement the audit writer and retention in `mcp/audit.ts`
    - Add `AuditWriter.append` (errors logged to stderr at most once per minute, never thrown) and `truncateArguments` (deep `redactResult`, then shorten strings over 256 characters and arrays over 20 items, then the `_truncated` preview; always valid JSON of at most 4096 bytes, with `argumentsTruncated`)
    - Add `AuditRetentionSweep.run(now)` deleting rows with `at < now - days * 86400000`, applied to `agent_audit`, finished `agent_jobs`, terminal `approvals` (never `pending`), and orphaned `agent_origins`, plus `idempotency_keys` older than 24 h, stale `agent_sessions`, and `change_feed` rows older than 7 days
    - _Requirements: 3.5, 23.1, 23.2, 23.4, 23.6, 23.7_
  - [x] 8.14 Write property test for argument truncation
    - **Property 43: Stored arguments are valid JSON of at most 4 KB with no secrets**
    - **Validates: Requirements 23.2**
  - [x] 8.15 Write property test for the retention sweep
    - **Property 46: The retention sweep removes exactly the expired entries**
    - **Validates: Requirements 23.6**
  - [x] 8.16 Implement the dispatch pipeline in `mcp/pipeline.ts`
    - Add `dispatch(tool, rawArgs, extra)` with the nine stages in order: access gate (`agent_access_off` with the settings address); validate (`invalid_input` with `details.fields`); authorize (`serviceAvailable` for `tool.needs`, then `loadTargetFacts` and `authorize`, with valid labels listed on `not_found`); rate limit; idempotency for mutating tools; handler (thrown errors go to `toToolError({ from: 'thrown' })`); redact; cap, then output-schema validation (throws in tests, logs in production); audit in a `finally`, including refusals and replays
    - Release the limiter slot in a `finally` after the cap; build the envelope (summary text plus `structuredContent`, or `isError` with the error shape); read settings and levels from storage on every call
    - _Requirements: 6.2, 6.3, 10.3, 10.4, 10.11, 17.1, 17.5, 17.6, 19.4, 23.1, 27.2_
  - [x] 8.17 Write property test for unavailable service areas
    - **Property 31: A tool whose service area is unavailable answers `not_available` without running**
    - **Validates: Requirements 17.5**
  - [x] 8.18 Write property test for unexpected errors
    - **Property 32: An unexpected error becomes a redacted `internal_error` and does not stop the server**
    - **Validates: Requirements 17.6**
  - [x] 8.19 Write property test for the audit record per call
    - **Property 42: Every tool call is recorded exactly once**
    - **Validates: Requirements 23.1**

- [x] 9. Run long operations as Agent_Jobs
  - [x] 9.1 Implement the status fold in `mcp/jobs/fold.ts`
    - Add the pure `foldJob(record, linked)` from the design's table for `validation`, `deployment`, `promotion`, `retrieve`, and `compare` (a `blocked` run gives `failed` with `merge_conflict` and the retry next action; a stale heartbeat over 30 s gives `failed` with `internal_error`); keep final statuses absorbing and `awaiting_approval` derived only
    - _Requirements: 7.4, 14.9, 16.2, 16.10_
  - [x] 9.2 Write property test for the job fold
    - **Property 40: The job status fold is total, and final statuses are absorbing**
    - **Validates: Requirements 16.2, 16.10, 7.4**
  - [x] 9.3 Implement job start, view, and sweep in `mcp/jobs/service.ts`
    - Add `AgentJobService.start`: write the row (`phase: 'starting'`, random `job_` id, mode, owner, Client_Identity, session), run the operation without awaiting it, and race it against `START_RACE_MS` (4,000 ms), returning a settled failure or the job id with `running`; record a later outcome on the same row; heartbeat every 5 s while starting or running local work
    - Add `view` (reads the row and linked records, then `foldJob`; `not_found` for a row of the other mode) and `sweep` (stale rows failed), registered every 30 s through `whileOwner` in `mcp/jobs/sweep.ts`
    - _Requirements: 16.1, 16.2, 16.7, 26.4_
  - [x] 9.4 Write property test for the start window
    - **Property 39: A job id is returned within 5 seconds whatever the operation's duration**
    - **Validates: Requirements 16.1**
  - [x] 9.5 Implement `wait` with progress notifications
    - Add `wait(id, { timeoutMs, signal, now, sleep, onProgress })` with `WAIT_DEFAULT_S` 50, `WAIT_MIN_S` 1, `WAIT_MAX_S` 120, and `WAIT_POLL_MS` 1,000: return `settled`, `awaiting_approval` with the approval next action, or `timeout` with `settled: false` and "call wait_for_job again"; each sleep is `min(poll, remaining)`; an aborted signal throws `WaitAborted` and writes nothing
    - Send `notifications/progress` only with a progress token, at most once per second, only when the step or counts change, with an increasing `progress` and the redacted step text
    - _Requirements: 16.3, 16.4, 16.5, 16.6, 16.8, 19.4_
  - [x] 9.6 Write property test for `wait_for_job`
    - **Property 37: `wait_for_job` never runs past its timeout and reports why it returned**
    - **Validates: Requirements 16.3, 16.5, 16.8**
  - [x] 9.7 Write property test for progress notifications
    - **Property 38: Progress notifications are rate-limited, changed-only, and increasing**
    - **Validates: Requirements 16.6**
  - [x] 9.8 Implement job cancel
    - Add `cancel(id, ctx)`: `deployments.cancel` for validation and deployment jobs (and `pending → canceled` on the approval when the Client_Identity matches), `promotions.cancel` for promotion jobs, and an `AbortController` abort (same process) or `cancelRequested` (another process, polled every 2 s) for retrieve and compare jobs; return the folded view, which shows `canceled` only once the record says so, with the next action "call wait_for_job"; a final job returns its view unchanged
    - _Requirements: 6.13, 16.10_
  - [x] 9.9 Implement the stdio shutdown grace period
    - Add `shutdown({ graceMs: 10000 })`: wait for this process's retrieve and compare jobs, then abort the rest, store `storedStatus: 'canceled'` with `JOB_STOPPED_NEXT_ACTION` ("the OpenDeploy MCP process stopped; start the operation again") and no Error_Code, and release their Project_Locks; leave validation, deployment, and Pipeline_Run jobs untouched
    - _Requirements: 1.10, 16.8, 16.9_
  - [x] 9.10 Write the job example tests
    - With fake services: `view` and `cancel` for each job kind; the 10 s shutdown grace with a fake clock, a leftover retrieve ending `canceled` with the next action while a tracked validation is untouched; cancel of a production deployment at level `non-production` allowed with no Approval_Request and shown `running` until the fake deployment record turns `canceled`
    - _Requirements: 6.13, 16.8, 16.9, 16.10_

- [x] 10. Checkpoint: approvals, pipeline, and jobs
  - Ensure all tests pass, ask the user if questions arise.

- [x] 11. Build the tool catalog
  - [x] 11.1 Create the catalog and the environment tools
    - Add `mcp/tools/index.ts` that concatenates the arrays exported by `environments.ts`, `deployments.ts`, `projects.ts`, `git.ts`, `stories.ts`, `pipelines.ts`, `approvals.ts`, and `jobs.ts` (each starting empty), and `mcp/origins.ts` that records which Client_Identity created a deployment, story, or promotion
    - Implement `list_environments` (label, org type, availability, login command when unavailable, pipeline position, level; `off` Environments dropped) and `list_changes` (label, name, type, and modifier filters, `refresh`, Change_Finder caching, paginated, deleted Changes shown as not selectable, stale-cursor refusal)
    - Write each description stating what the tool changes and whether it can start an Approval_Request, and set the annotations from the catalog table
    - _Requirements: 6.7, 9.7, 10.1, 10.5, 10.6, 10.9, 10.11, 11.1, 11.2, 11.3_
  - [x] 11.2 Implement the deployment tools in `mcp/tools/deployments.ts`
    - Add `list_deployments`, `get_deployment` (status, `displayStatus`, step, progress, validation with `current`, errors and test failures marked `truncatable`, source, target, `startedBy` from `agent_origins`, approval, address), `create_deployment` (exactly one of an Environment or project source, origin recorded), and `select_changes` (replaces the selection; deleted Changes refused)
    - Add `validate_deployment` (RunLocalTests for a production target, otherwise the requested level, default NoTestRun; `org-prod-validate` for production through `categoryFor`) and `deploy` (non-production: queue when draft, start through the run gate, return a job id; production: `approvals.request`, `tryElicitApproval`, and `awaiting_approval` with the request id, job id, and approval address; continuing a pending action gives `awaiting_approval`)
    - Add `cancel_deployment` as `org-nonprod-write` with no `categoryFor` raise, through the Deploy_Runner; add `compare_deployment` (job) and `get_change_diff` (classification per Change, line differences of one Change by `file` and `cursor`)
    - _Requirements: 6.13, 7.1, 7.2, 7.3, 7.4, 7.14, 9.4, 9.7, 10.8, 10.12, 11.4, 11.5, 11.6, 11.7, 11.8, 11.9, 11.10, 11.11, 12.7, 12.8, 25.5_
  - [x] 11.3 Write property test for the validation test level
    - **Property 54: `validate_deployment` uses the test level the run gate rules select**
    - **Validates: Requirements 11.7**
  - [x] 11.4 Write property test for unknown labels
    - **Property 41: An unknown-label error lists exactly the accessible labels**
    - **Validates: Requirements 10.11, 6.7**
  - [x] 11.5 Implement the project tools in `mcp/tools/projects.ts`
    - Add `list_projects`, `create_project` and `register_project` (Project_Registry validation, including folders inside the Data_Directory; `accessLevels.set('project', id, 'full-with-approval')`), `retrieve_to_project` (job; `working_tree_dirty` with the files), `list_local_changes`, and `read_project_file` (`resolveReadablePath`, `offset` and `maxBytes` up to 60 KB per call, at most 256 KB served, redacted)
    - Declare `needs: ['projects']` so the tools return `not_available` when the service is missing
    - _Requirements: 6.12, 9.8, 9.9, 9.10, 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 16.1, 17.5_
  - [x] 11.6 Implement the Git tools in `mcp/tools/git.ts`
    - Add `get_repository_status`, `list_branches`, `get_file_diff`, `commit_files` (stage exactly the given paths inside the Project_Root, identity check, commit), `create_branch`, `switch_branch`, `fetch_remote`, `pull_branch`, and `push_branch` (current Branch to its upstream, or set the upstream to the named Remote), all through the Git_Runner under the Project_Lock
    - Apply the protected-branch guard through `BRANCH_GUARDED_TOOLS`; declare `needs: ['git']`
    - _Requirements: 4.9, 4.10, 9.5, 9.6, 10.8, 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 17.5_
  - [x] 11.7 Implement the story tools in `mcp/tools/stories.ts`
    - Add `list_user_stories`, `get_user_story`, `create_user_story` (origin recorded), and `commit_to_user_story` (Local_Change or Environment Change identifiers, deleted ones refused); declare `needs: ['pipeline']`
    - _Requirements: 9.7, 14.1, 14.2, 14.3, 17.5, 25.5_
  - [x] 11.8 Implement the pipeline tools in `mcp/tools/pipelines.ts`
    - Add `list_pipelines`, `get_pipeline` (stages in order with Environment labels, Environment_Branches, runnability, and Story_Stage_Status), `list_missing_stories`, `promote_user_stories` and `back_promote_user_stories` (job for the Pipeline_Run; for a Production_Stage destination, `org-prod-write` and an Approval_Request at `awaiting_confirmation`), `retry_promotion`, and `get_promotion` (`{ project, promotionId }`, `promotionRef` in outputs); declare `needs: ['pipeline']`
    - _Requirements: 7.1, 7.5, 14.4, 14.5, 14.6, 14.7, 14.8, 14.9, 17.5, 25.5_
  - [x] 11.9 Implement the approval, settings, and guide tools
    - Add `get_approval_request`, `list_approval_requests` (status, binding summary, expiry, address), `cancel_approval_request` (pending and same Client_Identity only), `get_settings` (Org_Data_Source, Recent_Changes_Window, Elicitation_Approval), `get_agent_access`, and `get_workflow_guide` in `mcp/tools/approvals.ts`
    - Add the pure `buildWorkflowGuide(mode, settings, accessLevels, availability)` in `mcp/prompts.ts`: always the org-to-org flow, the version control flow only when `projects`, `git`, and `pipeline` are all available, and per Production_Environment and Production_Stage "pauses for approval" at `full-with-approval` or "not reachable" below it
    - _Requirements: 15.1, 15.2, 15.3, 15.4, 15.5, 15.6, 15.7_
  - [x] 11.10 Write property test for `cancel_approval_request`
    - **Property 49: `cancel_approval_request` succeeds exactly for a pending request from the same client**
    - **Validates: Requirements 15.2**
  - [x] 11.11 Write property test for the Workflow_Guide
    - **Property 50: The Workflow_Guide matches the access levels and the available services**
    - **Validates: Requirements 15.6, 15.7**
  - [x] 11.12 Implement the job tools in `mcp/tools/jobs.ts`
    - Add `get_job`, `wait_for_job` (`timeoutSeconds` 1 to 120, default 50, using the request signal and the progress token), and `cancel_job` (`org-nonprod-write`, never raised for production)
    - _Requirements: 6.13, 16.2, 16.3, 16.4, 16.5, 16.6, 16.10_
  - [x] 11.13 Write property test for catalog safety
    - **Property 9: The MCP tool catalog contains no tool able to weaken a safeguard**
    - **Validates: Requirements 9.1, 9.2, 9.3, 8.7**
  - [x] 11.14 Write property test for the tool contract
    - **Property 25: Every catalog tool has a well-formed contract**
    - **Validates: Requirements 10.1, 10.2, 10.6, 10.7, 18.1, 28.2**
  - [x] 11.15 Write property test for invalid input
    - **Property 26: Invalid input is refused with `invalid_input` naming the failing fields**
    - **Validates: Requirements 10.4, 11.5, 16.4, 18.1**
  - [x] 11.16 Write property test for result summaries and output conformance
    - **Property 27: A successful result carries a summary of at most 500 characters and structured content that conforms to the output schema**
    - **Validates: Requirements 10.3**

- [x] 12. Add prompts and resources
  - [x] 12.1 Implement the prompts in `mcp/prompts.ts`
    - Register `get_started` (the Workflow_Guide), `deploy_changes_to_environment` (`target`, `source?`), `promote_story_to_stage` (`storyId`, `stage`, `project?`), and `fix_failed_deployment` (`deploymentId`; redacted errors and test failures capped at 24 KB with a pointer to `get_deployment`) with `registerPrompt`
    - Add the approval-pause sentence when the live target is a Production_Environment or Production_Stage; refuse unknown labels with `InvalidParams` listing valid values; hide `off` targets from completions and text; redact all text
    - _Requirements: 19.4, 21.1, 21.2, 21.3, 21.4, 21.5, 21.6_
  - [x] 12.2 Write property test for the approval-pause sentence
    - **Property 51: A prompt states the approval pause exactly when its target is a production step**
    - **Validates: Requirements 21.6**
  - [x] 12.3 Implement the resource readers in `mcp/resources.ts`
    - Register the seven templates with `registerResource` and `ResourceTemplate`; authorize each read as a `read` call; return `ResourceNotFound` for a missing id, a target at `off`, or Agent_Access off; serve `jobs/{id}/log{?cursor}` in 48 KB pages that name the next cursor; percent-encode `<projectId>:<promotionId>` for promotions; list up to 50 recent resources; redact all content
    - _Requirements: 6.7, 19.4, 22.1, 22.2, 22.3, 22.5_
  - [x] 12.4 Implement subscriptions and the change detector
    - Add `ChangeDetector` (one 2 s timer per process): read `changeFeed.since(cursor)`, map rows to URIs with `affectedUris`, call `sendResourceUpdated` once per subscribed URI per tick, compare mtime and size for subscribed project files, start from the current maximum with no replay, advance the cursor only after notifying, and log read failures at most once per minute
    - _Requirements: 4.13, 22.4_
  - [x] 12.5 Write property test for resource notifications
    - **Property 52: Resource subscribers are notified once per change and never for unsubscribed resources**
    - **Validates: Requirements 22.4, 4.13**
  - [x] 12.6 Write the prompt and resource example tests
    - Snapshots of the four prompts for a sandbox and a production target, and `get_started` equal to `buildWorkflowGuide`; every template read on sample data, a hidden target giving `ResourceNotFound`, and `jobs/{id}/log` pages joining to the whole log
    - _Requirements: 21.1, 21.5, 22.1, 22.3, 22.5_

- [x] 13. Add the transports
  - [x] 13.1 Implement `createMcpServer` in `mcp/server.ts`
    - Construct `McpServer` with `supportedProtocolVersions: ['2025-11-25', '2025-06-18']` and the tools, resources (subscribe), prompts, and logging capabilities; install `tools/list` and `tools/call` handlers on the low-level server through `setRequestHandler`, advertising `name`, `title`, `description`, `inputSchema`, `outputSchema`, and `annotations` from the catalog and calling `dispatch`
    - Record the Client_Identity per session, write and heartbeat `agent_sessions` every 10 s and remove it on close; return instructions from `buildServerInstructions` that state the Org_Data_Source, prefix "Sample data is in use: no Salesforce org is contacted." in sample mode, and point to `get_workflow_guide`
    - _Requirements: 1.7, 1.8, 1.9, 24.6, 26.5_
  - [x] 13.2 Implement the stdio entry in `mcp/stdio.ts`
    - Redirect `console.log`, `info`, `debug`, and `warn` to stderr before any side-effecting import and give the SDK transport the real `process.stdout.write`; parse config (`ConfigError` names the variable and exits 1); open storage with WAL and the 5 s busy timeout (`DatabaseTooNewError` and `MigrationFailedError` exit 1 with their message); write one stderr line naming a refused older protocol revision
    - Add `startAgentBackground({ keeper, storage })` in `mcp/background.ts` (approval and job sweeps through `whileOwner`, the audit retention sweep at start and every 24 h, the change detector) and call it from both `mcp/stdio.ts` and `lib/startup.ts`; start the LeaseKeeper with `ownerKind: 'mcp-stdio'` and run `seedSampleGit` in sample mode, without promotion resumption or auto-validate
    - Shut down on stdin close, `SIGINT`, or `SIGTERM`: close the transport, run `jobs.shutdown` with the 10 s grace, release the Monitor_Lease and every Project_Lock, close the database, exit 0; a second signal exits at once; wire `mcp` into `cli/main.ts`
    - _Requirements: 1.2, 1.3, 1.4, 1.5, 1.6, 1.10, 4.1, 4.2, 16.8, 16.9, 23.6_
  - [x] 13.3 Write the stdio and protocol tests
    - Spawn the bundle, trigger a code path that logs through `console.log`, and assert every stdout line parses as JSON-RPC; a `DatabaseTooNewError` and a `ConfigError` each exit 1 with the expected stderr text; the process serves `tools/list` with no Web_App running
    - With an `InMemoryTransport` pair, assert `initialize` negotiates 2025-11-25 and 2025-06-18 and an older version is refused
    - _Requirements: 1.3, 1.5, 1.6, 1.7_
  - [x] 13.4 Implement the MCP_Token in `mcp/http/token.ts`
    - Add `TOKEN_PREFIX`, `generateToken` (32 bytes from `crypto.randomBytes`, `odmcp_` plus base64url), `hashToken` (sha256 hex), `safeEqualHex` (`timingSafeEqual` on equal-length buffers), and `TokenService` with `ensure` (returns the token once, `null` when one exists), `rotate` (replaces the hash in one transaction), and `verify`
    - Wire `opendeploy mcp token rotate` into `cli/main.ts`, printing the new token once on stdout
    - Add unit tests: `ensure` returns `null` the second time, and the token never appears in a stored row
    - _Requirements: 2.9, 3.1, 3.2, 3.3, 3.4_
  - [x] 13.5 Write property test for token verification
    - **Property 12: Token verification accepts exactly the current token, and comparison never short-circuits on length**
    - **Validates: Requirements 2.9, 3.4**
  - [x] 13.6 Write property test for token storage and rotation
    - **Property 13: Only a hash of the token is ever persisted, and rotation invalidates the previous token at once**
    - **Validates: Requirements 3.1, 3.2, 3.4**
  - [x] 13.7 Implement the `/mcp` request guard
    - Add the pure `checkMcpRequest` in `mcp/http/guard.ts` with the ordered rules: Host (403), HTTP_Transport off (404), foreign or `null` Origin (403, even with a valid token), missing or wrong bearer token (401 with `WWW-Authenticate: Bearer` and no body), otherwise ok; an absent Origin passes with a valid token
    - Split `checkHost(host, port)` out of `checkRequest` in `lib/request-guard.ts`; change the `proxy.ts` matcher to `['/api/:path*', '/mcp']`, applying only the Host check to `/mcp`; keep the `/api` behaviour and `request-guard.property.test.ts` passing unchanged
    - _Requirements: 2.2, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9, 3.5_
  - [x] 13.8 Write property test for the guard matrix
    - **Property 14: The HTTP guard matrix is total and matches the stated rules for every input combination**
    - **Validates: Requirements 2.2, 2.4, 2.5, 2.6, 2.7, 2.9**
  - [x] 13.9 Implement HTTP sessions and the route
    - Add `HttpSessions` in `mcp/http/sessions.ts` (kept on `globalThis`): `initialize` without a session id creates a `WebStandardStreamableHTTPServerTransport` with `randomUUID` ids, or answers 429 with `Retry-After` and the `rate_limited` shape at 8 sessions; known ids are delegated, unknown ids get 404; `DELETE` and `onclose` remove; 30 min idle close; `Cache-Control: no-cache, no-transform` on event streams; a watcher started on first use reads `http_enabled` every 2 s and calls `closeAll` when it turns off
    - Add `app/mcp/route.ts` with `GET`, `POST`, and `DELETE`, `runtime = 'nodejs'`, and `dynamic = 'force-dynamic'`, loading `{ httpEnabled, tokenHash }` per request and calling `checkMcpRequest` before touching the body or a session; never log headers
    - _Requirements: 2.1, 2.2, 2.3, 3.5, 3.6, 20.4_
  - [x] 13.10 Write property test for the HTTP session cap
    - **Property 36: The HTTP session count never exceeds 8**
    - **Validates: Requirements 20.4**

- [x] 14. Add the client setup commands
  - [x] 14.1 Implement the client configuration builder in `cli/mcp-config.ts`
    - Add `MCP_CLIENTS`, `ConfigContext`, `ClientConfig`, `buildClientConfig`, and `renderSnippet` with the shapes and file paths of the design's table for `claude-code`, `claude-desktop` (HTTP refused with exit 2), `cursor`, `kiro` (`disabled: false`, empty `autoApprove`), `vscode` (`servers`, a password `inputs` entry for HTTP), and `generic`
    - stdio entries use the absolute Node path, `[entryPath, "mcp"]`, and `OPENDEPLOY_DATA_DIR` and `OPENDEPLOY_ORG_SOURCE`; HTTP entries use a token placeholder or the client's own variable syntax, never the token
    - Wire `opendeploy mcp config` into `cli/main.ts`: the snippet on stdout, the notes (file path per scope, absolute paths warning, MSIX note for Claude Desktop) on stderr
    - _Requirements: 5.1, 5.2, 5.3, 5.4_
  - [x] 14.2 Write property test for printed client configuration
    - **Property 47: Printed client configuration is valid JSON that follows the stated shape**
    - **Validates: Requirements 5.1, 5.2, 5.3, 5.4**
  - [x] 14.3 Verify the Claude Code and Cursor formats (Implementation check 2)
    - Check Claude Code's `.mcp.json` shape (`mcpServers`, `type`, `headers` with `${VAR}`) and Cursor's `${env:NAME}` interpolation against the official client documentation, record the documentation URLs in a comment in `cli/mcp-config.ts`, and correct `buildClientConfig` and its snapshots if either differs
    - _Requirements: 5.2, 5.4_
  - [x] 14.4 Implement `opendeploy mcp install` in `cli/mcp-install.ts`
    - Add the pure `applyEntry(text, serversKey, entry)` with `jsonc-parser` `modify` and `applyEdits`, preserving every other byte, and the VS Code `inputs` entry added only when its id is absent
    - Implement the steps: read (absent is fine); parse with `allowTrailingComma` (on error leave the file, print the snippet and path, exit 2); "already up to date" with no write and no backup; show the path and the old and new entry; ask `Write this change? [y/N]` (no TTY without `--yes` refuses with exit 2); back up to `<file>.opendeploy-backup-<YYYYMMDDHHmmss>`; write a temp file and rename; re-parse and restore the backup on mismatch (exit 1)
    - Default scope `user`; for `claude-code` user scope, print the `claude mcp add-json --scope user` command instead of editing `~/.claude.json`; wire `install` into `cli/main.ts`
    - _Requirements: 5.5, 5.6, 5.7, 5.8_
  - [x] 14.5 Write property test for installing a client entry
    - **Property 48: Installing a client entry changes only that entry, is idempotent, and leaves unparsable files alone**
    - **Validates: Requirements 5.6, 5.7, 5.8**
  - [x] 14.6 Write the configuration and install example tests
    - In `cli/mcp-config.test.ts`, one snapshot per client and transport, with Claude Desktop HTTP as the error case
    - In `cli/mcp-install.test.ts`, a temp directory per case: a new file, an existing file with other servers and comments, the same entry again (no change, no backup), a changed entry (backup made), an unparsable file (untouched), no TTY without `--yes` (refused), and the Claude Code user scope
    - _Requirements: 5.1, 5.4, 5.5, 5.6, 5.7, 5.8_

- [x] 15. Support the agent flow in sample mode
  - [x] 15.1 Seed the sample Environments (Implementation check 1)
    - Confirm that sample-mode seeding saves Dev, QA, UAT, and Production (`sample-prod`) as Environments and fills their Agent_Access_Levels; add the save to the seeding path in `lib/pipeline/sample.ts` or `lib/startup.ts` when it is missing, keeping seeding idempotent for both processes
    - Add an example that Production's `orgType` from `classifyOrg` is `production`
    - _Requirements: 6.5, 26.1, 26.2_
  - [x] 15.2 Wire and test sample mode
    - Confirm every storage read made by the tools is filtered by mode, that `jobs.view` gives `not_found` for the other mode, and that no code path constructs `CliOrgGateway` in sample mode
    - Add examples with a `CliRunner` that throws on use: every tool, resource, and prompt answers on sample data with zero `sf` calls, and the server instructions state that sample data is in use
    - _Requirements: 26.1, 26.3, 26.4, 26.5_
  - [x] 15.3 Write property test for mode isolation
    - **Property 53: Every list tool returns only records of the current mode**
    - **Validates: Requirements 26.4**

- [x] 16. Checkpoint: server surface
  - Ensure all tests pass, ask the user if questions arise.

- [x] 17. Add the screens and routes
  - [x] 17.1 Add the agent API routes under `app/api/agent/`
    - Add `GET`/`PATCH settings` (turning `enabled` on calls `fillMissing` for every Environment and project; turning `httpEnabled` on calls `tokenService.ensure()` and returns the token in that response only; turning it off calls `closeAll`; retention outside 1 to 3650 gives 400 `invalid_retention`), `POST token/rotate`, `GET access`, `PUT access/[scope]/[id]` (404 for an unknown id), `GET sessions` (heartbeat in the last 30 s), `GET config` (the same builder as the CLI), and `GET activity` (filters, keyset cursor, newest first)
    - Use `parseJsonBody`, `withApiErrors`, `jsonError`, and `runtime = 'nodejs'`; add `route.test.ts` cases for the show-once token, rotate, level PUT, and the retention 400
    - _Requirements: 3.3, 3.4, 3.6, 6.5, 23.5, 24.2, 24.3, 24.4, 24.5, 24.6, 24.7, 25.6, 25.7_
  - [x] 17.2 Add the approval API routes under `app/api/approvals/`
    - Add `GET /api/approvals` (status filter, `countOnly=1`, `evaluate` first), `GET [id]` (`ApprovalDetailView` with Changes, comparison link, validation, test level, quick deploy eligibility, and promotion stories and branch), `POST [id]/approve` (`approvals.approve(id, typedLabel, { kind: 'ui' })`; 400 `confirmation_mismatch`; 409 for expired, invalidated, not pending, and failed to start with the gate reasons), and `POST [id]/reject`
    - Add `route.test.ts` cases for a wrong, right, expired, and invalidated request
    - _Requirements: 7.7, 7.9, 7.10, 7.11, 24.7, 25.2, 25.3, 25.4_
  - [x] 17.3 Share the typed-label check
    - Move `canConfirm` from `components/deployment-review-screen.tsx` to `lib/deployments/confirm.ts`, import it in the review screen, and make `typedLabelMatches` in `components/promotion-detail.tsx` re-export it
    - _Requirements: 7.7, 25.4_
  - [x] 17.4 Build the Agent access screen
    - Create `app/(workspace)/settings/agent/page.tsx` and `components/agent-access-screen.tsx` with the sections in order: Agent access switch, transports (HTTP switch and address), token reveal panel with copy and Rotate confirmation, level selects for Environments (org type, Production chip) and projects with the read-only Production_Stages list, the Elicitation_Approval switch with the weaker-proof statement, audit retention (1 to 3650), the client snippet tabs with stdio or HTTP selector, and open sessions refreshed every 10 s
    - Add `AgentAccessLink` next to `SettingsLink` in the dashboard header
    - _Requirements: 3.3, 8.6, 24.1, 24.2, 24.3, 24.4, 24.5, 24.6_
  - [x] 17.5 Build the Approvals_Inbox and the header badge
    - Create `app/(workspace)/approvals/page.tsx`, the detail page, `components/approvals-inbox.tsx` (target, kind, Client_Identity, request time, countdown), and `components/approval-detail.tsx` (the R25.3 data, Approve disabled until `canConfirm` matches, Reject)
    - Add `components/approvals-link.tsx` with the pending count from `countOnly=1`, fetched on mount, every 10 s, and on focus, in the dashboard, projects, and settings headers; add the `pending_approvals` banner to `lib/dashboard-banners.ts`
    - _Requirements: 25.1, 25.2, 25.3, 25.4_
  - [x] 17.6 Label agent-created records
    - Add `lib/agent/origins.ts` `originsFor(entity, ids)`; add `startedBy` and `approval` to the deployment list and detail routes and `startedBy` to the promotion and story routes
    - Add `components/agent-badge.tsx` ("Agent · <client name>") to `deployment-list.tsx`, `stories-screen.tsx`, and `promotion-detail.tsx` rows and headers
    - _Requirements: 25.5_
  - [x] 17.7 Build the activity feed and panels
    - Create `app/(workspace)/settings/agent/activity/page.tsx` and `components/agent-activity-feed.tsx` with filters for client, tool, outcome, and date, newest first
    - Add an Agent activity panel calling `/api/agent/activity?relatedId=<id>` to the deployment review screen and the promotion detail, plus the pending-approval banner on the review screen
    - _Requirements: 25.6, 25.7_
  - [x] 17.8 Show the derived `awaiting_approval` state
    - Use `displayStatus` and the derived run status in `deployment-list.tsx`, `deployment-console.tsx`, `status-indicator.tsx`, `pipeline-board.tsx`, and `promotion-detail.tsx`
    - _Requirements: 7.4, 7.5_
  - [x] 17.9 Write property test for the activity feed
    - **Property 55: The activity feed returns exactly the matching entries, newest first**
    - **Validates: Requirements 25.5, 25.6, 25.7**
  - [x] 17.10 Write the screen helper tests
    - In the style of `projects-screen.test.ts`, test the pure helpers: the retention input check, snippet tab selection, and the expiry countdown text
    - _Requirements: 23.5, 24.5, 25.2_

- [x] 18. Write the harness and end-to-end tests
  - [x] 18.1 Build the in-process client harness in `mcp/testing/harness.ts`
    - Add `createTestHarness({ mode: 'sample', storage, now, clientCapabilities?, elicitationResponder? })` connecting an SDK `Client` through `InMemoryTransport.createLinkedPair()`, with a fake clock, deterministic ids, `CliRunner` and `GitRunner` spies, `callTool`, `listTools`, `readResource`, `getPrompt`, `advance(ms)` running Job_Monitor ticks, and `human.approve` and `human.reject` calling the approval route handlers with a valid Host and Origin
    - Add `createHttpHarness` that calls the `/mcp` route `POST` and `DELETE` with `Request` objects
    - _Requirements: 28.1, 28.8_
  - [x] 18.2 Write the per-tool contract tests in `mcp/tools/contract.test.ts`
    - Loop over the catalog: the advertised schemas compile with the SDK's validator; the annotations equal the catalog table; a valid fixture input produces `structuredContent` that validates against `outputSchema`; each documented failure input (`invalid_input`, `permission_denied`, `not_found`, `not_available`) produces a result that validates against the error branch; each description states what the tool changes
    - _Requirements: 10.2, 10.5, 10.6, 10.8, 10.9, 10.10, 28.2_
  - [x] 18.3 Write the catalog and Error_Code snapshot test
    - Add `mcp/catalog.snapshot.test.ts` comparing `tools/list` names with `mcp/catalog.snapshot.json` and `ERROR_CODES` with a committed list
    - _Requirements: 17.4, 28.3_
  - [x] 18.4 Write the sample-mode end-to-end flow in `mcp/e2e.sample.test.ts`
    - `initialize` (instructions mention sample data); `get_workflow_guide` and `list_environments` (Production is `production`); Dev to QA: create, list, select, validate, wait, deploy, wait for success; Dev to Production: create, select, validate, wait (RunLocalTests), `deploy` gives `awaiting_approval` with the request id and address, `wait_for_job` returns `awaiting_approval`, `human.approve(id, 'Production')`, `wait_for_job` returns `settled: true` and `succeeded`
    - Assert zero `sf` calls, one audit entry per call, the approval lifecycle entries, and no approving tool in `tools/list`
    - _Requirements: 7.4, 7.9, 8.7, 23.1, 23.3, 26.1, 26.2, 26.3, 26.5, 28.4_
  - [x] 18.5 Write the HTTP transport tests
    - Through `createHttpHarness`: a missing token (401), a wrong token (401), a foreign Origin with a valid token (403), a valid token without `Origin` (200 and a working `initialize`), the off switch (404), a foreign Host (403), and the ninth session (429)
    - With a `next start` integration test: `initialize`, a tool call, a progress notification arriving before the call ends, `DELETE`, and sessions closed within 5 s of turning HTTP off
    - _Requirements: 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 3.6, 20.4, 28.6_
  - [x] 18.6 Write the two-process lease test
    - Add `vitest.integration.config.ts` and a test with two `node:child_process` instances on one SQLite file: only one runs Job_Monitor ticks; the other takes over within 20 s after the first is killed; an Agent_Job started in process A is visible through `get_job` in process B; a resource subscriber in B is notified within 5 s of a change in A
    - _Requirements: 4.3, 4.6, 4.8, 4.13, 22.4, 28.7_
  - [x] 18.7 Write the safety-rule tests
    - Through the harness: Idempotency_Key replay and conflict; each rate limit; a permission refusal at each Agent_Access_Level (`off`, `read-only`, `non-production`, `full-with-approval`); the Elicitation_Approval path with a fake client that always answers with the label, approving only while the switch is on
    - Assert that `lib/deployment-assistant.ts` keeps its tool set and permissions with Agent_Access on and off, and that Agent_Access_Levels do not affect the screens' API routes
    - _Requirements: 8.2, 8.5, 8.7, 18.2, 18.3, 20.5, 27.1, 27.2, 28.8_

- [x] 19. Update the README
  - [x] 19.1 Generate the tool and Error_Code tables
    - Add `scripts/gen-mcp-docs.mjs` that writes the tool table (name, group, what it changes, annotations) and the Error_Code table (code, message, next action) from the catalog and `ERROR_CODES` into marked README sections, and a test that fails when the committed sections differ from the generated text
    - _Requirements: 17.4, 28.3_
  - [x] 19.2 Document MCP setup
    - Document `opendeploy mcp`, `mcp config`, `mcp install`, and `mcp token rotate`; the copy-paste configuration for each supported client with its file path; the HTTP_Transport setup and token handling; Agent_Access and the levels; the approval flow; sample mode; the Kiro `autoApprove` suggestion for read-only tools; and the manual verification checklist for real clients
    - _Requirements: 5.9_
  - [x] 19.3 Document the two permission models
    - Add a table comparing what the in-app Deployment_Assistant and an MCP Agent may do (reads, deployments, production, approvals, Git, pipelines, settings), stating that Agent_Access applies only to MCP calls
    - _Requirements: 27.1, 27.2, 27.3_

- [x] 20. Final checkpoint
  - Ensure all tests pass, ask the user if questions arise.

## Notes

- Every sub-task is required, including the property tests; no task is optional. Running all tasks builds every property test.
- Each property test maps one-to-one to a property in the design, runs at least 100 cases, and is tagged `// Feature: mcp-server, Property N: <title>`. Each property test has its own file (`<module>.property-<N>.test.ts`), so tasks in the same wave never write the same file.
- This spec depends on `.kiro/specs/local-projects-and-version-control`, whose implementation has started. The MCP tasks call its modules directly (`lib/projects/*`, `lib/git/*`, `lib/pipeline/*`), and task 3.3 replaces its in-process Project_Lock (LPVC task 7.9) behind the same interface. Project, Git, story, and pipeline tools check `serviceAvailable` at call time and return `not_available` while an area is not wired, so tasks 11.5 to 11.8 can merge before those services are complete. Re-run the LPVC caller tests after 3.3 and 6.11. Migration 4 assumes LPVC's migration 3 is final.
- Promotion ids follow LPVC (`P0001`). Promotion resources and `get_promotion` use `<projectId>:<promotionId>`, because promotion ids are sequenced per project.
- R6.13 now covers `cancel_deployment` as well as `cancel_job`: both are `org-nonprod-write` with no production raise, so canceling a production deployment needs `non-production` or higher and never creates an Approval_Request (tasks 4.6, 11.2, 11.12).
- Migration 4 is unreleased until the first task that creates it merges, so later tasks may still change it in place; delete any local development database created in between.
- Both design Implementation checks are tasks: 15.1 (sample Environments seeding) and 14.3 (Claude Code and Cursor file formats). Task 1.1 also pins the SDK's `supportedProtocolVersions` option.
- The two-process test (18.6) runs in `vitest.integration.config.ts`, outside the default `vitest run`.
- Web flows must behave exactly as before at every checkpoint (R27.2); the Agent_Access rules apply only to calls through the MCP_Server.
- Connecting real Claude Code, Cursor, Kiro, and VS Code clients is manual; the checklist is in the README (19.2) and is not part of these tasks.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1"] },
    { "id": 1, "tasks": ["1.2", "2.2", "4.1"] },
    { "id": 2, "tasks": ["1.3", "2.3", "4.2"] },
    { "id": 3, "tasks": ["2.4", "4.3", "4.4"] },
    { "id": 4, "tasks": ["2.5", "2.8", "2.9", "3.1", "3.3", "3.5", "4.5"] },
    { "id": 5, "tasks": ["2.6", "2.7", "3.2", "3.4", "3.6", "4.6"] },
    { "id": 6, "tasks": ["4.7", "4.8", "4.9", "4.10", "4.11"] },
    { "id": 7, "tasks": ["5"] },
    { "id": 8, "tasks": ["6.1", "7.1", "8.1", "8.3", "8.6", "8.9"] },
    { "id": 9, "tasks": ["6.2", "6.3", "7.2", "8.4", "8.5", "8.7", "8.8", "8.10"] },
    { "id": 10, "tasks": ["6.4", "6.5", "6.6", "6.7", "6.13", "7.3", "8.2", "8.11", "8.13", "9.1"] },
    { "id": 11, "tasks": ["6.8", "6.11", "6.14", "6.15", "8.12", "8.14", "8.15", "9.2", "9.3"] },
    { "id": 12, "tasks": ["6.12", "6.16", "8.16", "9.4", "9.5"] },
    { "id": 13, "tasks": ["6.9", "6.10", "6.17", "8.17", "8.18", "8.19", "9.6", "9.7", "9.8"] },
    { "id": 14, "tasks": ["9.9"] },
    { "id": 15, "tasks": ["9.10"] },
    { "id": 16, "tasks": ["10"] },
    { "id": 17, "tasks": ["11.1"] },
    { "id": 18, "tasks": ["11.2", "11.5", "11.6", "11.7", "11.8", "11.9", "11.12"] },
    { "id": 19, "tasks": ["11.3", "11.4", "11.10", "11.11", "11.13", "11.14", "11.15", "11.16", "12.1", "12.3"] },
    { "id": 20, "tasks": ["12.2", "12.4"] },
    { "id": 21, "tasks": ["12.5", "12.6", "13.1", "13.4", "13.7"] },
    { "id": 22, "tasks": ["13.2", "13.5", "13.6", "13.8", "13.9"] },
    { "id": 23, "tasks": ["13.3", "13.10", "14.1"] },
    { "id": 24, "tasks": ["14.2", "14.3", "14.4"] },
    { "id": 25, "tasks": ["14.5", "14.6", "15.1"] },
    { "id": 26, "tasks": ["15.2"] },
    { "id": 27, "tasks": ["15.3"] },
    { "id": 28, "tasks": ["16"] },
    { "id": 29, "tasks": ["17.1", "17.2", "17.3"] },
    { "id": 30, "tasks": ["17.4", "17.6"] },
    { "id": 31, "tasks": ["17.5", "17.7"] },
    { "id": 32, "tasks": ["17.8", "17.9"] },
    { "id": 33, "tasks": ["17.10"] },
    { "id": 34, "tasks": ["18.1"] },
    { "id": 35, "tasks": ["18.2", "18.3", "18.4", "18.5", "18.6", "18.7"] },
    { "id": 36, "tasks": ["19.1"] },
    { "id": 37, "tasks": ["19.2"] },
    { "id": 38, "tasks": ["19.3"] },
    { "id": 39, "tasks": ["20"] }
  ]
}
```

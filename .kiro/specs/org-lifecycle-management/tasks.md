# Implementation Plan: Org Lifecycle Management

## Overview

Build the org lifecycle in layers: CLI runner and parsing changes, pure validators and argument builders, storage, the lifecycle gateway (CLI and sample), the pure domain rules, login, the service, the operation monitor, API routes, the Orgs_Screen, and finally agent tools and docs. All code is TypeScript in the existing Next.js app. Tests use `vitest` and `fast-check` with at least 100 runs per property.

## Tasks

- [x] 1. Extend the CLI layer
  - [x] 1.1 Add cancellation to the CLI_Runner
    - Add `signal?: AbortSignal` to `CliCommand` and `'canceled'` to `CliErrorKind` in `lib/salesforce/cli-runner.ts`
    - On abort, kill the process tree through the existing `killTree` path and resolve with a `canceled` CliError; release the semaphore slot
    - Unit tests with a fake spawn: abort before start, abort while running, abort after finish
    - _Requirements: 1.8, 14.1, 14.6_
  - [x] 1.2 Redact frontdoor session URLs
    - Add a pattern to `lib/salesforce/redact.ts` that masks `sid`, `otp`, and `startURL` values in URLs containing `frontdoor.jsp`
    - Extend `redact.test.ts` with `sf org open --json` and `sf org login web --json` fixtures
    - _Requirements: 1.15, 5.7_
  - [x] 1.3 Write property test for secret redaction
    - **Property 8: No secrets leave the server**
    - **Validates: Requirements 1.15, 5.7**
  - [x] 1.4 Parse Dev Hub and expiry fields from `sf org list`
    - Add `isDevHub`, `isExpired`, and `expirationDate` to `AuthorizedOrg` in `lib/salesforce/gateway.ts`; parse them in `cli-gateway.ts` (including the `devHubs` list) and set them in `sample-gateway.ts`
    - Expose `isDevHub`, `isExpired`, and `expirationDate` on `OrgWithStatus` in `lib/environments/registry.ts` and from `GET /api/orgs`
    - Update existing gateway and registry tests and fixtures
    - _Requirements: 3.1, 5.5_

- [x] 2. Validators, argument builders, and definition files
  - [x] 2.1 Implement `lib/orgs/validate.ts`
    - `validateOrgAlias`, `validateCustomDomain`, `validateDuration` (default 7), `validateApexClassName`, `validateSandboxName`, `isSalesforceId`, `checkTypedConfirmation`, each returning `{ ok, value } | { ok: false, rule, message }`
    - Example tests for each rule message
    - _Requirements: 1.5, 1.6, 6.4, 6.5, 9.3, 10.4, 11.1, 11.5, 11.9, 14.2, 14.4_
  - [x] 2.2 Write property test for Org_Alias validation
    - **Property 1: Org_Alias validation**
    - **Validates: Requirements 1.5**
  - [x] 2.3 Write property test for custom domain validation
    - **Property 2: Custom domain validation**
    - **Validates: Requirements 1.6**
  - [x] 2.4 Write property test for scalar validators
    - **Property 3: Scalar input validators**
    - **Validates: Requirements 6.4, 6.5, 9.3, 14.4**
  - [x] 2.5 Write property test for Sandbox_Name validation
    - **Property 4: Sandbox_Name validation**
    - **Validates: Requirements 10.4**
  - [x] 2.6 Write property test for typed confirmation
    - **Property 20: Typed confirmation**
    - **Validates: Requirements 11.1, 11.5, 11.9**
  - [x] 2.7 Implement `lib/orgs/args.ts`
    - One builder per row of the design's CLI commands table, including SOQL strings built only from validated ids and Sandbox_Names
    - Include the login builder with the `LOGIN_URLS` map
    - Reject descriptions that start with `-`, exceed 255 characters, or contain control characters
    - _Requirements: 1.3, 1.4, 3.5, 14.2, 14.4_
  - [x] 2.8 Write property test for argument builders
    - **Property 5: Argument builders produce safe argument lists**
    - **Validates: Requirements 1.3, 14.2**
  - [x] 2.9 Implement `lib/orgs/definition.ts`
    - Resolve a definition path with `resolveProjectPath` and realpath containment in the Project_Root
    - Check that the file is valid JSON with a non-empty `edition`
    - Write the Default_Definition (Developer edition) to `<Data_Directory>/scratch-defs/default.json` on first use
    - Find `config/project-scratch-def.json` for preselection
    - _Requirements: 6.2, 6.3, 6.6, 6.7, 14.5_
  - [x] 2.10 Write property test for definition containment
    - **Property 6: Scratch_Org_Definition containment**
    - **Validates: Requirements 6.6, 14.5**

- [x] 3. Storage for Dev Hubs, Managed_Scratch_Orgs, and Org_Operations
  - [x] 3.1 Add Schema_Migration 6 and domain types
    - Add `MIGRATION_6_SQL` (`dev_hubs`, `managed_scratch_orgs`, `org_operations`, the partial unique index, and the started index) to `lib/storage/sqlite/migrations.ts`
    - Add `OrgOperation`, `OrgOperationKind`, `OrgOperationStatus`, `ManagedScratchOrg`, and `OrgLifecycleStorage` types to `lib/storage/types.ts`
    - _Requirements: 12.1, 12.2, 12.4_
  - [x] 3.2 Implement SQLite and in-memory storage
    - `devHubs`, `managedScratchOrgs`, and `orgOperations` in `lib/storage/sqlite` and `lib/storage/memory.ts`
    - Map the unique index violation to `StorageConstraintError('org_operation_target_busy')`; set `finished_at` when a status becomes final
    - Publish `org_operation` changes on the change feed
    - _Requirements: 3.3, 3.6, 12.1, 12.2, 12.4, 12.7, 15.3_
  - [x] 3.3 Add storage contract tests
    - Run the same suite against both implementations: CRUD, statuses, the one-active-per-target constraint, finish time, and designation replace and clear
    - _Requirements: 3.3, 3.6, 12.1, 12.2, 12.4, 12.7_
  - [x] 3.4 Write property test for operation ordering
    - **Property 21: Operations newest first**
    - **Validates: Requirements 12.3**
  - [x] 3.5 Write property test for mode isolation
    - **Property 24: Mode isolation**
    - **Validates: Requirements 15.3**

- [x] 4. The OrgLifecycleGateway
  - [x] 4.1 Define the interface and selection
    - Create `lib/orgs/gateway.ts` with the types from the design and no runtime CLI imports
    - Create `lib/orgs/index.ts` with `getOrgLifecycleGateway()` that picks by `config.orgSource` and loads the CLI module lazily
    - _Requirements: 14.1, 15.1_
  - [x] 4.2 Implement `CliLifecycleGateway`
    - Implement every method over `runSf` with the builders from `args.ts`, `assertKnownOrg` on org arguments, and the design's timeouts
    - Parse limits, `ActiveScratchOrg`, `ScratchOrgInfo`, resume results, deploy and retrieve results (including conflict errors), `ApexTestRunResult`, `apex get test`, `SandboxInfo`, and `SandboxProcess`
    - Make `openOrg` and `login` return only the fields named in the design
    - Unit tests with recorded JSON fixtures for every parser
    - _Requirements: 1.3, 1.14, 4.1, 5.1, 5.6, 6.10, 6.12, 7.2, 7.3, 7.8, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 9.4, 9.6, 9.7, 9.8, 10.1, 10.2, 10.6, 10.8, 11.2, 11.4, 11.6, 14.3, 14.6_
  - [x] 4.3 Implement `SampleLifecycleGateway`
    - In-memory sample Dev_Hub, quota, scratch orgs, a production org with sandboxes, and timed progress: scratch creation is Active after 3 reads, Test_Runs complete after 2, and sandboxes complete after 3
    - Decrease the simulated quota on each creation; add simulated orgs to the sample org list
    - _Requirements: 15.1, 15.2_
  - [x] 4.4 Write property test for sample quota
    - **Property 23: Sample quota decreases with each creation**
    - **Validates: Requirements 15.2**
  - [x] 4.5 Add a smoke test that the sample module graph does not load `child_process`
    - _Requirements: 15.1_

- [x] 5. Checkpoint: run `pnpm test` and `pnpm typecheck`, and make sure all tests pass. Ask the user if questions arise.

- [x] 6. Pure domain rules
  - [x] 6.1 Implement `lib/orgs/dev-hub.ts`
    - `quotaView`, `creationGate`, `isExpiringSoon`, `joinScratchOrgs`, and a 60 s quota cache with refresh and invalidate
    - Cache tests with a fake clock
    - _Requirements: 4.2, 4.3, 4.4, 4.5, 4.6, 5.2, 5.3, 5.4, 5.5, 6.9_
  - [x] 6.2 Write property test for quota view and gate
    - **Property 11: Quota view and creation gate**
    - **Validates: Requirements 4.2, 4.6, 6.9**
  - [x] 6.3 Write property test for the scratch org list join
    - **Property 12: Scratch org list join**
    - **Validates: Requirements 5.2, 5.3, 5.5**
  - [x] 6.4 Write property test for expiring soon
    - **Property 13: Expiring soon**
    - **Validates: Requirements 5.4**
  - [x] 6.5 Implement `lib/orgs/busy-guard.ts`
    - `targetKey` and `findBlocker` over active operations (target and related keys) and running deployments
    - _Requirements: 7.5, 11.10, 12.4_
  - [x] 6.6 Write property test for the busy guard
    - **Property 17: Busy guard**
    - **Validates: Requirements 7.5, 11.10, 12.4**
  - [x] 6.7 Implement `lib/orgs/sandboxes.ts`
    - `joinSandboxes`, the `SandboxProcess` status mapping (in progress, Completed, failed), and sandbox username lookup by name suffix
    - _Requirements: 10.1, 10.2, 10.8, 10.10, 11.7_
  - [x] 6.8 Write property test for the sandbox list
    - **Property 19: Sandbox list shows the latest process**
    - **Validates: Requirements 10.1, 10.2**
  - [x] 6.9 Implement `planDeletion` and `cleanupDiff`
    - _Requirements: 7.2, 7.3, 7.9_
  - [x] 6.10 Write property test for the deletion planner
    - **Property 15: Deletion planner**
    - **Validates: Requirements 7.2, 7.3**
  - [x] 6.11 Write property test for the cleanup diff
    - **Property 18: Cleanup diff**
    - **Validates: Requirements 7.9**

- [x] 7. Login
  - [x] 7.1 Implement `lib/orgs/login.ts`
    - `LoginManager` with `start`, `status`, and `cancel`; one waiting request; 5 minute timeout; refresh the org list after success; flag Dev_Hubs and username mismatches
    - `reconnectPlan(env)`
    - _Requirements: 1.3, 1.5, 1.6, 1.8, 1.9, 1.10, 1.11, 1.12, 1.13, 1.14, 1.15, 2.2, 2.3, 2.4, 2.5, 2.6_
  - [x] 7.2 Write property test for one waiting login
    - **Property 7: At most one waiting Login_Request**
    - **Validates: Requirements 1.10**
  - [x] 7.3 Write property test for the reconnect plan
    - **Property 9: Reconnect plan**
    - **Validates: Requirements 2.2, 2.3, 2.4, 2.5**
  - [x] 7.4 Write LoginManager example tests
    - Cancel, timeout with fake timers, CLI failure message, post-login refresh, and username mismatch on reconnect
    - _Requirements: 1.8, 1.9, 1.11, 1.14, 2.6_

- [x] 8. OrgLifecycleService
  - [x] 8.1 Implement Dev Hub operations
    - `getDevHub` (availability, reconnect plan, quota and list as separate sections), `designateDevHub`, `clearDevHub`, `readQuota`, and `openOrg` in `lib/orgs/service.ts`
    - _Requirements: 3.3, 3.4, 3.5, 3.6, 3.7, 4.1, 4.7, 5.1, 5.6, 5.7_
  - [x] 8.2 Write property test for Dev Hub designation
    - **Property 10: Dev Hub designation**
    - **Validates: Requirements 3.3, 3.4**
  - [x] 8.3 Implement scratch org creation, deletion, and cleanup
    - Creation pre-checks in the design's order, then the Org_Operation insert and `startScratchCreate`
    - Per-target deletion with the BusyGuard, Environment removal, `markDeleted`, and quota invalidation
    - `cleanExpired` with the before and after diff
    - _Requirements: 3.8, 3.9, 6.1, 6.8, 6.9, 6.10, 7.4, 7.5, 7.6, 7.7, 7.8, 7.9, 7.10, 4.5_
  - [x] 8.4 Write property test for bulk deletion
    - **Property 16: Bulk deletion reports every target**
    - **Validates: Requirements 7.4, 7.10**
  - [x] 8.5 Implement push, pull, and test runs
    - Org type checks, Project_Lock for push and pull, background execution with `owner_id`, conflict results with an `ignoreConflicts` rerun, and Test_Run start with class validation
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.8, 8.9, 9.1, 9.2, 9.3, 9.4_
  - [x] 8.6 Implement sandbox operations
    - `listSandboxes`, `createSandbox` (production org check, name check, `confirmed` flag), `refreshSandbox`, and `deleteSandbox` (typed confirmation, BusyGuard, `sandbox_not_authorized` with reconnect plan, Environment removal)
    - _Requirements: 10.1, 10.3, 10.4, 10.5, 10.6, 11.1, 11.2, 11.5, 11.6, 11.7, 11.8, 11.9, 11.10, 11.11_

- [x] 9. OrgOperationMonitor
  - [x] 9.1 Implement `lib/orgs/operation-monitor.ts`
    - `isDue` scheduler with `last_polled_at` and backoff; per-kind transitions for scratch creation, Test_Runs, and sandbox creation and refresh; follow-up actions (Managed_Scratch_Org insert, Environment save, follow-up push, quota invalidation)
    - Startup sweep for interrupted non-resumable kinds that skips live owners
    - Construct it in the LeaseKeeper next to the Job_Monitor with the same `shouldTick`
    - _Requirements: 4.5, 6.11, 6.12, 6.13, 6.14, 6.15, 6.16, 9.5, 9.6, 9.7, 9.8, 10.7, 10.8, 10.9, 10.10, 11.3, 11.4, 12.5, 12.6, 12.7, 12.8_
  - [x] 9.2 Write property test for poll spacing
    - **Property 14: Poll spacing**
    - **Validates: Requirements 6.11, 9.5, 10.7, 11.3**
  - [x] 9.3 Write monitor example tests
    - Each status transition with a fake gateway, 10 failures leading to failed, restart pick-up from storage, the interrupted sweep, and no ticks without the lease
    - _Requirements: 6.12, 6.16, 9.6, 10.8, 10.10, 11.4, 12.5, 12.6, 12.8_

- [x] 10. Checkpoint: run `pnpm test` and `pnpm typecheck`, and make sure all tests pass. Ask the user if questions arise.

- [x] 11. API routes
  - [x] 11.1 Add login, open, Dev Hub, and quota routes
    - `app/api/orgs/login`, `app/api/orgs/[username]/open`, `app/api/orgs/dev-hub`, and `app/api/orgs/dev-hub/quota`, with error code mapping in a new `lib/api/org-lifecycle-errors.ts`
    - _Requirements: 1.3, 1.7, 1.8, 1.10, 1.14, 3.3, 3.4, 3.6, 4.1, 4.4, 5.6_
  - [x] 11.2 Add scratch org, push, pull, and test routes
    - `app/api/orgs/scratch`, `scratch/clean`, `scratch/push`, `scratch/pull`, and `app/api/orgs/tests`
    - _Requirements: 5.1, 6.10, 7.2, 7.3, 7.4, 7.8, 8.2, 8.4, 8.7, 9.4_
  - [x] 11.3 Add sandbox and operation routes
    - `app/api/orgs/sandboxes`, `sandboxes/[name]/refresh`, `sandboxes/[name]`, `app/api/orgs/operations`, and `operations/[id]`
    - _Requirements: 10.1, 10.6, 11.2, 11.6, 12.3_
  - [x] 11.4 Write route tests in sample mode
    - Happy paths, every error code, and the Host and Origin guard
    - _Requirements: 1.10, 3.4, 6.5, 6.9, 7.5, 11.9, 12.4_

- [x] 12. Orgs_Screen
  - [x] 12.1 Add the Orgs page and Connected orgs section
    - `app/(workspace)/orgs/page.tsx` and `components/orgs-screen.tsx`, plus an "Orgs" navigation link
    - Connected orgs table with Dev Hub badges and actions; login dialog with Login_Type, alias, and custom URL; waiting state with Cancel; success panel offering "Save as environment" and "Use as Dev Hub"
    - _Requirements: 1.1, 1.2, 1.7, 1.12, 1.13, 1.14, 3.2_
  - [x] 12.2 Add the Reconnect button to environment settings
    - Add it in `components/environment-settings-screen.tsx` next to the login command, using `reconnectPlan`
    - _Requirements: 2.1, 2.6, 3.7_
  - [x] 12.3 Add the Scratch orgs section
    - Dev Hub header, quota cards with refresh, the create dialog (definition picker, duration, save-as-Environment, push project), and the table with expiring and expired badges, bulk delete confirmation, and "Clean up expired"
    - Disabled states for no Dev Hub, unavailable Dev Hub, and exhausted quota
    - _Requirements: 3.8, 3.9, 4.2, 4.6, 4.7, 5.2, 5.3, 5.4, 5.5, 6.1, 6.2, 6.3, 6.4, 7.1, 7.9_
  - [x] 12.4 Add push, pull, and test dialogs and the operations list
    - Push and pull result views with component errors, a conflict list with rerun confirmation, a Test_Run dialog and result view, and an operations list polled every 3 s while any row is active
    - _Requirements: 8.3, 8.5, 8.6, 8.7, 9.2, 9.6, 9.7, 9.8, 12.3_
  - [x] 12.5 Add the Sandboxes section
    - Production org picker, sandbox table with status and progress, a create dialog with confirmation, refresh and delete typed-confirmation dialogs, and the license note
    - _Requirements: 10.1, 10.2, 10.3, 10.5, 10.11, 11.1, 11.5, 11.7_
  - [x] 12.6 Write component tests for the Orgs_Screen and Reconnect button
    - _Requirements: 1.1, 1.2, 1.7, 2.1, 3.2, 3.8, 3.9, 4.6, 5.4, 6.1, 7.1, 10.5, 10.11, 11.1, 11.5_

- [x] 13. Agent access
  - [x] 13.1 Add the gate and error codes
    - `scratchToolGate` and the `scratch-org-write` category in `mcp/access`, wired into `authorize`
    - `devhub_not_saved` and `not_managed_scratch_org` in `mcp/errors.ts`
    - _Requirements: 13.3, 13.4, 13.5, 13.6, 13.7_
  - [x] 13.2 Write property test for the agent gate
    - **Property 22: Agent scratch org gate**
    - **Validates: Requirements 13.3, 13.4, 13.5, 13.6, 13.7**
  - [x] 13.3 Add MCP scratch org tools
    - `mcp/tools/scratch-orgs.ts` with the seven tools, schemas, and annotations; register them in `mcp/tools/index.ts`
    - Update `catalog.snapshot.json` and the README tool table
    - _Requirements: 13.1, 13.2, 13.8, 13.9, 13.10_
  - [x] 13.4 Add Deployment_Assistant tools
    - Add the seven tools to `createTools` in `lib/deployment-assistant.ts`, calling the service with an agent actor and the same gate
    - _Requirements: 13.1, 13.2, 13.9_
  - [x] 13.5 Write MCP tests
    - Catalog snapshot without login or sandbox tools, idempotent creation replay, audit entries, and a sample-mode end-to-end run (create, push, test, delete)
    - _Requirements: 13.1, 13.8, 13.9, 13.10_

- [x] 14. Integration and documentation
  - [x] 14.1 Write sample-mode integration tests
    - Scratch org creation with save-as-Environment and follow-up push, then deletion that removes the Environment and keeps deployments
    - Sandbox creation and refresh with re-authorization
    - Monitor restart mid-operation
    - _Requirements: 6.13, 6.14, 6.15, 7.6, 7.7, 10.8, 10.9, 11.4, 11.8, 12.5_
  - [x] 14.2 Update documentation
    - README sections for the Orgs_Screen, Dev Hub setup, scratch org and sandbox flows, the new MCP tools, and a manual check list against a real Dev Hub
    - Note in `salesforce-cli-integration/requirements.md` scope decisions that org login is now available from the Orgs_Screen
    - _Requirements: 1.1, 13.1_

- [x] 15. Final checkpoint: run `pnpm test`, `pnpm test:integration`, `pnpm typecheck`, and `pnpm lint`, and make sure all checks pass. Ask the user if questions arise.

## Notes

- Tasks marked `*` are optional property tests and can be skipped for a faster first version.
- Each property test maps one-to-one to a property in the design and runs at least 100 iterations.
- Checkpoints come after the foundations (task 5), after the server logic (task 10), and at the end (task 15).

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "1.4", "2.1", "3.1"] },
    { "id": 1, "tasks": ["1.3", "2.2", "2.3", "2.4", "2.5", "2.6", "2.7", "2.9", "3.2"] },
    { "id": 2, "tasks": ["2.8", "2.10", "3.3", "3.4", "3.5", "4.1"] },
    { "id": 3, "tasks": ["4.2", "4.3"] },
    { "id": 4, "tasks": ["4.4", "4.5"] },
    { "id": 5, "tasks": ["5"] },
    { "id": 6, "tasks": ["6.1", "6.5", "6.7", "6.9", "7.1"] },
    { "id": 7, "tasks": ["6.2", "6.3", "6.4", "6.6", "6.8", "6.10", "6.11", "7.2", "7.3", "7.4", "8.1"] },
    { "id": 8, "tasks": ["8.2", "8.3"] },
    { "id": 9, "tasks": ["8.4", "8.5", "8.6"] },
    { "id": 10, "tasks": ["9.1"] },
    { "id": 11, "tasks": ["9.2", "9.3"] },
    { "id": 12, "tasks": ["10"] },
    { "id": 13, "tasks": ["11.1", "11.2", "11.3", "13.1"] },
    { "id": 14, "tasks": ["11.4", "12.1", "12.2", "13.2", "13.3", "13.4"] },
    { "id": 15, "tasks": ["12.3", "12.5", "13.5"] },
    { "id": 16, "tasks": ["12.4"] },
    { "id": 17, "tasks": ["12.6", "14.1"] },
    { "id": 18, "tasks": ["14.2"] },
    { "id": 19, "tasks": ["15"] }
  ]
}
```

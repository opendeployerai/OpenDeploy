# Implementation Plan: Salesforce CLI Integration and Local Persistence

## Overview

The work goes bottom-up. Configuration and local storage come first, then the safe CLI layer and the Org_Gateway, then the domain services (registry, change finder, comparison, run gate, deployment service, job monitor). After that the server routes are rewired, Supabase is removed, the assistant is made optional, and the screens are updated. Every step stays testable with `MemoryStorage` and `SampleOrgGateway`, so no real org is needed until the final smoke check.

Language: TypeScript (Next.js 16, Node.js 24.15 or later). Tests: Vitest with fast-check, at least 100 runs per property.

## Tasks

- [x] 1. Set up tooling and configuration
  - [x] 1.1 Update dependencies, scripts, and ignore rules
    - Add `fast-check` (dev), `@ai-sdk/openai`, `@ai-sdk/anthropic`, and `@ai-sdk/openai-compatible`
    - Set `"engines": { "node": ">=24.15" }` in `package.json`
    - Change the `dev` and `start` scripts to `next dev -H 127.0.0.1` and `next start -H 127.0.0.1`
    - Add `*.db`, `*.db-wal`, `*.db-shm`, and `.opendeploy/` to `.gitignore`
    - _Requirements: 1.2, 2.9_
  - [x] 1.2 Implement `lib/config.ts`
    - Parse `OPENDEPLOY_DATA_DIR` (default `~/.opendeploy`), `OPENDEPLOY_DATABASE` (only `sqlite`), `OPENDEPLOY_ORG_SOURCE` (default `cli`), `OPENDEPLOY_SF_PATH`, and the `OPENDEPLOY_AI_*` variables into `AppConfig`
    - Throw a startup error naming the variable for any invalid value; require `OPENDEPLOY_AI_BASE_URL` for `openai-compatible`
    - Expose `getPublicConfig()`, which never contains the API key
    - Add example tests for the defaults, an unsupported database value, AI settings parsing, and key exclusion
    - _Requirements: 3.4, 3.5, 5.3, 12.3, 12.4_

- [x] 2. Build the local storage layer
  - [x] 2.1 Define the Storage_Interface and domain types
    - Create `lib/storage/types.ts` with the `Storage` interface, `Environment`, `Deployment` (snapshot fields, validation object, errors, test failures), `SelectedChange`, `JobProgress`, `ComponentError`, `TestFailure`, and `Settings`
    - Update `lib/deployment-types.ts`: replace the fixed `EnvironmentId` union with `Environment`, add the `failed` and `canceled` statuses, and add `kind` to `SourceChange`
    - Remove `user_id` from `lib/chat-types.ts`
    - _Requirements: 3.3, 14.3_
  - [x] 2.2 Implement `MemoryStorage` in `lib/storage/memory.ts`
    - Enforce unique active labels and usernames per mode, one running deployment per target (returning `target_busy` with the running id), compare-and-set status changes, clearing the validation on `saveSelection`, duplicate client message ids, and cascading conversation deletes
    - _Requirements: 2.7, 3.6, 9.8_
  - [x] 2.3 Implement SQLite migrations and the migration runner
    - Create `lib/storage/sqlite/migrations.ts` with migration 1 (the schema in the design, including `deployments_one_running_per_target`)
    - Create `lib/storage/sqlite/migrate.ts`: `schema_migrations` table, ascending application under `BEGIN IMMEDIATE`, `ROLLBACK` with `MigrationFailedError`, and `DatabaseTooNewError`
    - Open connections with `journal_mode = WAL`, `foreign_keys = ON`, and `busy_timeout = 5000`
    - Add example tests for a new database, rollback of a failing migration, a too-new database, and WAL mode
    - _Requirements: 2.2, 2.3, 2.4, 2.5, 2.8_
  - [x] 2.4 Write property test for migrations
    - **Property 2: Migrations apply each pending version exactly once, in order**
    - **Validates: Requirements 2.2, 2.3**
  - [x] 2.5 Implement `SqliteStorage` in `lib/storage/sqlite/index.ts`
    - Implement every Storage_Interface method with prepared statements; JSON columns for changes, progress, errors, and test failures; and one transaction per mutation
    - Map a unique-index conflict on `markRunning` to `target_busy` with the running deployment's id
    - _Requirements: 2.1, 2.6, 2.7, 14.1, 14.2, 14.4_
  - [x] 2.6 Add `getStorage()` and import restrictions
    - Create `lib/storage/index.ts`, which selects the implementation from `config.database` as a process-wide singleton
    - Add ESLint `no-restricted-imports` rules: `node:sqlite` only inside `lib/storage/sqlite/**`, and the storage implementations only from `lib/storage/index.ts` and tests
    - _Requirements: 3.1, 3.2, 3.4_
  - [x] 2.7 Write the shared storage contract suite
    - Create `lib/storage/storage.contract.test.ts`, run against `MemoryStorage` and against `SqliteStorage` on a temporary file
    - Cover environment CRUD, reorder, and removal; deployment lifecycle and snapshot fields; validation storage; conversations and messages; and settings defaults
    - _Requirements: 3.6, 6.2, 6.7, 6.10, 9.7, 14.1, 14.4_
  - [x] 2.8 Write property test for the one-running-per-target invariant
    - **Property 3: At most one running deployment per target**
    - **Validates: Requirements 2.7, 10.11**
  - [x] 2.9 Write property test for storage equivalence
    - **Property 4: SQLite storage behaves like the in-memory reference**
    - **Validates: Requirements 3.6, 9.8, 14.2, 6.7**
  - [x] 2.10 Write property test for mode isolation
    - **Property 8: Deployments are isolated by org data source**
    - **Validates: Requirements 5.4, 5.5**

- [x] 3. Checkpoint: storage
  - Ensure all tests pass, ask the user if questions arise.

- [x] 4. Build the safe Salesforce CLI layer
  - [x] 4.1 Implement argument validators in `lib/salesforce/args.ts`
    - Add `isValidMetadataId`, `formatChangeId`, `parseChangeId`, and `assertKnownOrg` with `UnknownOrgError`
    - _Requirements: 4.2, 4.3, 7.7_
  - [x] 4.2 Write property test for org argument validation
    - **Property 5: Org arguments are limited to authorized orgs**
    - **Validates: Requirements 4.2**
  - [x] 4.3 Write property test for change ids
    - **Property 6: Change ids round-trip and only safe ids validate**
    - **Validates: Requirements 4.3, 7.7**
  - [x] 4.4 Implement redaction in `lib/salesforce/redact.ts`
    - Add `redact` for values and `redactText` for raw output, covering secret-named properties, SFDX auth URLs, and session ids
    - _Requirements: 4.7, 12.6_
  - [x] 4.5 Write property test for redaction
    - **Property 7: Redaction removes every secret and keeps everything else**
    - **Validates: Requirements 4.7, 12.6**
  - [x] 4.6 Implement CLI discovery and the CLI_Runner
    - Create `lib/salesforce/cli-locate.ts`: the `OPENDEPLOY_SF_PATH` override, a `PATH` search, and resolution of `.cmd` and `.ps1` shims to `@salesforce/cli/bin/run.js` or `../client/bin/run.js`, cached per process
    - Create `lib/salesforce/cli-runner.ts`: `spawn` with `shell: false`, an appended `--json`, the telemetry and auto-update environment variables, per-command timeouts with a process-tree kill, a 3-process semaphore, JSON error parsing, and redaction of all output
    - Add `test/fixtures/fake-sf.mjs` and tests for spawn arguments, environment variables, timeouts, non-zero exits, bad output, and `not_installed`
    - _Requirements: 4.1, 4.4, 4.5, 4.6, 4.7, 4.8_
  - [x] 4.7 Implement the staging manager in `lib/salesforce/staging.ts`
    - Add `stagingRoot`, `resolveStagingPath` (UUID names only, `path.relative` containment check), `createStagingProject` (writes `sfdx-project.json`), `removeStagingProject`, and `selectStaleFolders`
    - _Requirements: 15.1, 15.2, 15.3, 15.5_
  - [x] 4.8 Write property test for staging path containment
    - **Property 16: Staging paths never leave the staging root**
    - **Validates: Requirements 15.1, 15.2, 15.3**
  - [x] 4.9 Write property test for stale folder selection
    - **Property 17: Startup cleanup removes only stale, idle folders**
    - **Validates: Requirements 15.5**

- [x] 5. Implement the Org_Gateway
  - [x] 5.1 Define the gateway interface and report mapping
    - Create `lib/salesforce/gateway.ts` with `OrgGateway`, `AuthorizedOrg`, `OrgChange`, `ChangeListing`, `DeployReport`, and `OrgGatewayError`
    - Create `lib/salesforce/report.ts` with `mapReport`: four steps, outcome mapping, clamped counts, and extraction of component errors and test failures
    - Add example tests on redacted report fixtures for success, failure with component errors, failure with test failures, and canceled
    - _Requirements: 9.5, 9.6, 10.5, 10.6, 10.7, 10.9_
  - [x] 5.2 Write property test for report mapping
    - **Property 15: Deploy reports map to consistent progress and outcomes**
    - **Validates: Requirements 10.5, 10.6, 10.9**
  - [x] 5.3 Implement `CliOrgGateway` in `lib/salesforce/cli-gateway.ts`
    - Build every command in the design's command mapping table, validating all org and metadata arguments first
    - Flatten and deduplicate `org list`
    - Query `SourceMember`, detect tracking from `INVALID_TYPE` with a per-org cache, and keep the newest row per supported change
    - Fall back to `org list metadata` per supported type, at most 3 in parallel
    - Parse retrieve `fileProperties` and the async job ids
    - Add tests with recorded, redacted fixtures that run against the fake `sf` script
    - _Requirements: 4.2, 4.3, 7.1, 7.3, 7.4, 7.12, 9.2, 10.2, 10.8, 11.3_
  - [x] 5.4 Implement `SampleOrgGateway` in `lib/salesforce/sample-gateway.ts`
    - Expose the sample data as `sample-dev`, `sample-qa`, `sample-uat`, and `sample-prod` with `Type:FullName` ids
    - Write sample bodies on retrieve and simulate jobs from their start time
    - Add a test asserting that no child process is started
    - _Requirements: 5.2_
  - [x] 5.5 Add `getOrgGateway()` selected by `config.orgSource`
    - _Requirements: 5.1, 5.2_

- [x] 6. Checkpoint: CLI layer and gateway
  - Ensure all tests pass, ask the user if questions arise.

- [x] 7. Implement the domain services
  - [x] 7.1 Implement the Org_Registry in `lib/environments/registry.ts`
    - Add `classifyOrg`, `validateLabel`, `availability` with the login command, `listOrgsWithStatus` with a 30-second cache, and save, rename, reorder, and remove through storage
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.7, 6.8, 6.10_
  - [x] 7.2 Write property test for label validation
    - **Property 9: Environment labels are validated by explicit rules**
    - **Validates: Requirements 6.3**
  - [x] 7.3 Write property test for org classification
    - **Property 10: Org type comes only from CLI flags**
    - **Validates: Requirements 6.4**
  - [x] 7.4 Implement the Change_Finder in `lib/changes/finder.ts`
    - Add `filterRecent`, `validateWindow`, and `listChanges` with a 60-second per-environment cache and refresh bypass
    - Make selection resolution reject unknown and deleted changes, and leave the saved selection untouched when the listing fails
    - Add fake-clock tests for the cache and refresh
    - _Requirements: 7.2, 7.5, 7.6, 7.8, 7.9, 7.10, 7.11_
  - [x] 7.5 Write property test for recent-change filtering
    - **Property 12: Recent-change filtering selects exactly the window**
    - **Validates: Requirements 7.2, 7.4**
  - [x] 7.6 Implement the comparison in `lib/salesforce/compare.ts`
    - Retrieve the source and target into a comparison Staging_Project, group files per change, add `compareChange` with per-file diffs, mark a failed change "Could not compare", and delete the staging folder in `finally`
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 15.4_
  - [x] 7.7 Write property test for comparison classification
    - **Property 13: Comparison classification matches the retrieved files**
    - **Validates: Requirements 8.2, 8.3**
  - [x] 7.8 Implement the run gate and test-level selection in `lib/deployments/run-gate.ts`
    - Add `selectTestLevel`, `selectionHash`, and `checkRunGate` with the full list of reasons and the `deploy` or `quick` plan
    - _Requirements: 6.9, 6.11, 9.3, 9.4, 11.1, 11.2, 11.3, 11.4, 11.5_
  - [x] 7.9 Write property test for the run gate
    - **Property 11: The run gate allows a run only when every safeguard holds**
    - **Validates: Requirements 6.8, 6.9, 6.11, 11.1, 11.3, 11.4, 11.5**
  - [x] 7.10 Write property test for test-level selection
    - **Property 14: Test level is forced for production**
    - **Validates: Requirements 9.3, 9.4, 11.2**
  - [x] 7.11 Implement the deployment service in `lib/deployments/service.ts`
    - Add create (only saved, active Environments, with snapshot fields), saveSelection, queue, and validate (the four existing checks with live data, then retrieve and `startValidation`)
    - Add start (run gate, `markRunning`, retrieve or quick deploy, `startDeploy`, `recordJob`, failure when the retrieve fails) and cancel
    - Return typed failure reasons for the routes and the assistant
    - Add integration tests with `MemoryStorage` and `SampleOrgGateway`
    - _Requirements: 6.5, 9.1, 9.2, 9.7, 10.1, 10.2, 10.3, 10.8, 10.11, 14.1_
  - [x] 7.12 Implement the Job_Monitor in `lib/deployments/job-monitor.ts`
    - Add a one-second tick, at most one report per job every 5 seconds, `mapReport`, writes of progress, outcomes, and validation results, staging cleanup on final status, backoff that fails after 10 errors, and a `globalThis` singleton
    - Add fake-clock tests for polling intervals, resuming after a restart, and the final-status cleanup
    - _Requirements: 10.4, 10.6, 10.7, 10.9, 10.10, 10.12_

- [x] 8. Checkpoint: domain services
  - Ensure all tests pass, ask the user if questions arise.

- [x] 9. Wire the server and remove Supabase
  - [x] 9.1 Add startup in `instrumentation.ts`
    - In the Node.js runtime only: load config, create the Data_Directory, open storage (running migrations), remove stale staging folders, and start the Job_Monitor; stop the server with a named error on failure
    - _Requirements: 1.1, 1.7, 2.2, 2.4, 2.5, 3.5, 10.10, 15.5_
  - [x] 9.2 Replace `proxy.ts` with the local request guard
    - Add `checkRequest` for Host and Origin on `/api/:path*`, returning 403 on rejection
    - _Requirements: 1.5, 1.6_
  - [x] 9.3 Write property test for the request guard
    - **Property 1: Request guard admits only local, same-origin requests**
    - **Validates: Requirements 1.5, 1.6**
  - [x] 9.4 Add environment and settings API routes
    - Add `GET /api/orgs` (authorized orgs with status), `GET`/`POST /api/environments`, `PATCH`/`DELETE /api/environments/[id]`, `PUT /api/environments/order`, `GET /api/environments/[id]/changes?refresh=1`, and `GET`/`PUT /api/settings`
    - Map CLI errors to 502, 503, and 504 as in the design's error table
    - _Requirements: 4.8, 6.1, 6.2, 6.3, 6.7, 6.8, 6.10, 7.5, 7.6, 7.9, 7.11_
  - [x] 9.5 Rewire the deployment routes to the deployment service
    - Update list (by mode), create, selection, queue, validate, and diff (comparison)
    - Add `POST /api/deployments/[id]/start` with `{ confirmLabel }` and `POST /api/deployments/[id]/cancel`, replacing `run`
    - Return 409 with the run-gate reasons and the running deployment's name
    - _Requirements: 5.4, 5.5, 8.1, 9.1, 9.2, 10.1, 10.8, 10.11, 11.4, 11.5_
  - [x] 9.6 Move the chat routes to the Storage_Interface
    - Rewrite `/api/chats` and `/api/chats/[id]` to use storage
    - Keep the plain-text message parsing in `/api/assistant`, loading history and saving replies through `storage.messages`
    - _Requirements: 13.5, 13.6_
  - [x] 9.7 Remove Supabase and sign-in
    - Delete `lib/supabase/*`, `app/api/auth/*`, `app/auth/*`, `app/login`, `app/signup`, `components/auth-form.tsx`, `components/sign-out-button.tsx`, and the `supabase/` folder
    - Remove the `@supabase/*` dependencies and the sign-in check in `app/(workspace)/layout.tsx`
    - Make `app/page.tsx` redirect to `/dashboard`
    - Confirm that `pnpm build`, `pnpm lint`, and `pnpm test` pass with no Supabase environment variables
    - _Requirements: 1.1, 1.3, 1.4_

- [x] 10. Make the assistant optional and CLI-backed
  - [x] 10.1 Implement `lib/ai/model.ts`
    - Add `createModel(settings)` for OpenAI, Anthropic, and OpenAI-compatible base URLs (Ollama)
    - Add example tests for each provider
    - _Requirements: 12.2, 12.3_
  - [x] 10.2 Rewire the assistant tools to the domain services
    - Resolve Environments by label (unknown labels list the valid ones); find changes through the Change_Finder; validate and deploy through the deployment service
    - For production targets, validate only and return `needsConfirmation` with the review URL
    - Pass every tool result through `redact` and update the instructions to describe failed and canceled outcomes
    - Add example tests for the production refusal and the label resolution
    - _Requirements: 12.6, 13.1, 13.2, 13.3, 13.4_
  - [x] 10.3 Update `/api/assistant` for optional AI
    - Return 503 when AI is not configured, and map provider errors to a message naming the provider while the user's message stays saved
    - _Requirements: 12.1, 12.5_
  - [x] 10.4 Hide the Ask AI panel when the assistant is disabled
    - Pass `assistantEnabled` from `getPublicConfig()` into `AssistantPanelProvider`; when false, render no button, register no Ctrl+I shortcut, and mount no panel
    - _Requirements: 12.1_

- [x] 11. Update the screens
  - [x] 11.1 Build the environment settings screen
    - Create `/settings/environments`: authorized orgs with alias, username, instance URL, type, and status; save with a label and show validation messages; rename; drag or arrow reordering; remove; and the login command for unavailable orgs
    - Add the Recent_Changes_Window setting with 1–365 validation
    - _Requirements: 6.1, 6.2, 6.3, 6.7, 6.8, 7.5, 7.6_
  - [x] 11.2 Make the pipeline board and the new-deployment dialog use saved Environments
    - Order the board by position, offer only active Environments, show "Removed environment" for removed references, and add the `failed` and `canceled` status indicators
    - _Requirements: 6.5, 6.6, 6.10, 14.3_
  - [x] 11.3 Update change selection
    - Use `Type:FullName` ids, show deletions as unselectable, add a refresh button and a "last fetched" time, show the tracked-or-recent source and the window, and keep the selection with an error message when the listing fails
    - _Requirements: 7.1, 7.2, 7.8, 7.9, 7.11_
  - [x] 11.4 Update the review screen
    - Show the per-file comparison with "Could not compare" entries, the version-history notice in `cli` mode, and a test-level picker for non-production targets (fixed to RunLocalTests for production)
    - Show validation results with component errors and test failures, real progress with counts, a cancel button, and the production confirmation dialog that requires typing the target label
    - _Requirements: 8.3, 8.4, 8.5, 9.4, 9.5, 9.6, 10.5, 10.7, 10.8, 11.4, 11.5_
  - [x] 11.5 Add dashboard banners
    - Add a "Salesforce CLI is not installed" banner with a link to the installation guide, a "Sample data is in use" banner in `sample` mode, and a link to environment settings when no Environments are saved
    - _Requirements: 4.8, 5.6_

- [x] 12. Integration tests and documentation
  - [x] 12.1 Write end-to-end route tests in `sample` mode
    - Cover environment setup → create → select → compare → validate → start → monitor → succeeded; a production target that requires validation and a typed label; cancel → canceled; a second run on the same target refused; and the chat send-and-reply round trip with a mocked model
    - _Requirements: 5.2, 8.1, 9.1, 10.1, 10.9, 10.11, 11.1, 11.4, 13.5_
  - [x] 12.2 Write the README
    - Document the prerequisites (Node.js 24.15 or later, pnpm, the Salesforce CLI and `sf org login`), `pnpm install` and `pnpm start`, the Data_Directory, every `OPENDEPLOY_*` variable, the AI setup including Ollama, and the manual smoke checklist against real orgs
    - _Requirements: 1.8_

- [x] 13. Final checkpoint
  - Ensure all tests pass, ask the user if questions arise.

## Notes

- Tasks marked `*` are optional property tests and can be skipped for a faster first version; the example and integration tests in the other tasks still cover the behavior.
- Each property test maps one-to-one to a property in the design and runs at least 100 cases, tagged `// Feature: salesforce-cli-integration, Property N`.
- Supabase stays in place until task 9.7, so the app keeps working at every checkpoint.
- Real-org checks (for example `iceecoresand` as source and `iceecoreeprod` as production) are manual and listed in the README smoke checklist.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "2.1", "4.1", "4.4", "4.7"] },
    { "id": 2, "tasks": ["2.2", "2.3", "4.2", "4.3", "4.5", "4.6", "4.8", "4.9", "5.1"] },
    { "id": 3, "tasks": ["2.4", "2.5", "5.2", "5.3", "5.4"] },
    { "id": 4, "tasks": ["2.6", "5.5"] },
    { "id": 5, "tasks": ["2.7", "2.8", "2.9", "2.10"] },
    { "id": 6, "tasks": ["3", "6"] },
    { "id": 7, "tasks": ["7.1", "7.4", "7.6", "7.8"] },
    { "id": 8, "tasks": ["7.2", "7.3", "7.5", "7.7", "7.9", "7.10", "7.11"] },
    { "id": 9, "tasks": ["7.12"] },
    { "id": 10, "tasks": ["8"] },
    { "id": 11, "tasks": ["9.1", "9.2", "9.4", "9.6", "10.1"] },
    { "id": 12, "tasks": ["9.3", "9.5", "10.2"] },
    { "id": 13, "tasks": ["9.7", "10.3"] },
    { "id": 14, "tasks": ["10.4", "11.1", "11.2", "11.3", "11.5"] },
    { "id": 15, "tasks": ["11.4"] },
    { "id": 16, "tasks": ["12.1", "12.2"] },
    { "id": 17, "tasks": ["13"] }
  ]
}
```

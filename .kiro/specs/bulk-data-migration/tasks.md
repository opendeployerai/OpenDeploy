# Implementation Plan: Bulk Data Migration and Comparison

## Overview

Build the Data_Migrator from the inside out: pure plan, CSV, describe, filter, graph, transform, pairing, and status modules first, then storage and the workspace, the DataGateway (CLI and sample), the executor, comparison, the service, routes, the Data_Migration_Screen, and agent tools. All code is TypeScript in the existing Next.js app. Tests use `vitest` and `fast-check` with at least 100 runs per property.

## Tasks

- [x] 1. Plan types, CSV, and fingerprints
  - [x] 1.1 Implement `lib/data-migration/types.ts` and `plan.ts`
    - Types from the design's data model, a zod schema for `plan_json`, `validatePlanName`, `validatePlan` (same environment, operations, rules), `serializePlan`, `parsePlan`, and `duplicatePlan`
    - Default `RunOptions.skipMigrated = true`
    - _Requirements: 1.2, 1.3, 1.4, 1.5, 1.6, 11.5_
  - [x] 1.2 Write property test for plan name validation
    - **Property 1: Plan name validation**
    - **Validates: Requirements 1.3**
  - [x] 1.3 Write property test for plan serialization round trip
    - **Property 2: Plan serialization round trip**
    - **Validates: Requirements 1.5**
  - [x] 1.4 Implement `lib/data-migration/csv.ts`
    - Streaming `CsvReader` and `CsvWriter` for RFC 4180 with LF line endings, comma delimiter, UTF-8, and no BOM; quote fields that contain commas, quotes, CR, or LF
    - _Requirements: 8.1, 10.2, 15.13_
  - [x] 1.5 Write property test for CSV round trip
    - **Property 11: CSV round trip**
    - **Validates: Requirements 8.1**
  - [x] 1.6 Implement `lib/data-migration/fingerprint.ts`
    - `exactFingerprint` (SHA-256 of the JSON of cell strings in header order) and `normalizedFingerprint` (trim, lower-case booleans, canonical numbers, UTC ISO date-times)
    - _Requirements: 8.6, 8.10_

- [x] 2. Describe, filter, and Load_Order
  - [x] 2.1 Implement `lib/data-migration/describe.ts`
    - Parsers for `sobject list` and `sobject describe` output, `offeredObjects`, `fieldSelection` with reasons, and the `COMPATIBLE` table
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 15.6_
  - [x] 2.2 Write property test for offered objects
    - **Property 3: Offered objects**
    - **Validates: Requirements 2.1, 2.2**
  - [x] 2.3 Write property test for field selection
    - **Property 4: Field selection**
    - **Validates: Requirements 2.4, 2.5, 2.6, 15.6**
  - [x] 2.4 Implement `lib/data-migration/filter.ts`
    - `checkSoqlFilter` tokenizer, `buildExportQuery`, and `buildCountQuery`, refusing names not in the describe
    - _Requirements: 2.7, 2.8, 7.1, 13.10, 13.11_
  - [x] 2.5 Write property test for the filter guard and query builder
    - **Property 5: SOQL filter guard and query building**
    - **Validates: Requirements 2.7, 2.8, 13.10, 13.11**
  - [x] 2.6 Implement `lib/data-migration/graph.ts`
    - `classifyLookups` (including polymorphic fields), `planLoadOrder` (Tarjan, deferral inside cycles, cycle rejection, stable Kahn order), and `mappedObjects`
    - _Requirements: 3.1, 3.2, 3.3, 3.4_
  - [x] 2.7 Write property test for Load_Order and deferral
    - **Property 6: Load_Order and deferral**
    - **Validates: Requirements 3.1, 3.2, 3.3, 3.4**

- [x] 3. Transform pipeline
  - [x] 3.1 Implement `lib/data-migration/masking.ts`
    - `applyMask` for fixed, scramble (injected random), masked email, and blank, with truncation to the field length; rule validation for field type and nillable; `suggestMasks` for production-to-non-production plans
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8_
  - [x] 3.2 Write property test for masking strategies
    - **Property 9: Masking strategies**
    - **Validates: Requirements 5.2, 5.3, 5.4, 5.5, 5.7**
  - [x] 3.3 Implement `lib/data-migration/lookups.ts`
    - `defaultLookupRule` (RecordTypeId by DeveloperName, User lookups to the running user, otherwise blank when nillable), `buildMatchMap` with fallbacks and counts, and fixed-id validation
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7_
  - [x] 3.4 Write property test for match-by-field rules
    - **Property 8: Match-by-field Lookup_Rule**
    - **Validates: Requirements 4.5, 4.6**
  - [x] 3.5 Implement `lib/data-migration/transform.ts`
    - `transformRow` in the design's order: skip, mask, External_Lookups, In_Plan_Lookups, deferred blanking, and output with both fingerprints and the `pending` side record
    - _Requirements: 3.6, 3.7, 5.9, 8.1, 11.2, 11.4_
  - [x] 3.6 Write property test for In_Plan_Lookup rewrite
    - **Property 7: In_Plan_Lookup rewrite**
    - **Validates: Requirements 3.6, 3.7**
  - [x] 3.7 Write property test for masked value leakage
    - **Property 10: No unmasked values leak**
    - **Validates: Requirements 5.9, 5.10**
  - [x] 3.8 Implement `lib/data-migration/chunk.ts`
    - Split rows into CSV parts of at most 100 MB, each with the header; report rows larger than the limit
    - _Requirements: 8.2_
  - [x] 3.9 Write property test for chunking
    - **Property 12: Chunking**
    - **Validates: Requirements 8.2**

- [x] 4. Pairing and run status rules
  - [x] 4.1 Implement `lib/data-migration/pair.ts`
    - `createPairer` with exact and normalized FIFO queues, `pair`, and `remaining`
    - _Requirements: 8.6, 8.7, 8.8, 8.9, 8.10_
  - [x] 4.2 Write property test for result pairing
    - **Property 13: Result pairing**
    - **Validates: Requirements 8.6, 8.7, 8.8, 8.9, 8.10**
  - [x] 4.3 Implement `lib/data-migration/status.ts`
    - `foldRunStatus`, `retrySet`, `deferredUpdateSet`, `rollbackPlan`, and delete-result classification
    - _Requirements: 9.2, 10.5, 10.6, 12.2, 12.3, 12.4_
  - [x] 4.4 Write property test for the deferred update set
    - **Property 14: Deferred update set**
    - **Validates: Requirements 9.2**
  - [x] 4.5 Write property test for the run status fold
    - **Property 15: Run status fold**
    - **Validates: Requirements 10.5**
  - [x] 4.6 Write property test for the retry set
    - **Property 16: Retry set**
    - **Validates: Requirements 10.6**
  - [x] 4.7 Write property test for the rollback plan
    - **Property 18: Rollback plan**
    - **Validates: Requirements 12.2, 12.3, 12.4**

- [x] 5. Checkpoint: run `pnpm test` and `pnpm typecheck`, and make sure all tests pass. Ask the user if questions arise.

- [x] 6. Storage
  - [x] 6.1 Add Schema_Migration 7 and storage types
    - `MIGRATION_7_SQL` (version 7 `data_migration`; version 6 is `org_lifecycle`) with `migration_plans`, `migration_runs`, `run_steps`, `id_map`, `run_records`, and `data_comparisons`, plus their indexes
    - Storage_Interface types for the new repositories
    - _Requirements: 1.5, 1.7, 11.1, 13.5_
  - [x] 6.2 Implement SQLite and in-memory repositories
    - Plans (name index, soft delete), runs (one active per target), steps, `id_map` upsert with streaming `forObject` and batched `putMany`, `run_records`, and comparisons; change feed events
    - _Requirements: 1.5, 1.6, 1.7, 8.6, 8.9, 11.1, 12.5, 13.5, 17.4_
  - [x] 6.3 Add storage contract tests for both implementations
    - _Requirements: 1.3, 1.5, 1.7, 11.1, 12.5, 13.5_
  - [x] 6.4 Write property test for mode isolation
    - **Property 27: Mode isolation**
    - **Validates: Requirements 17.4**
  - [x] 6.5 Implement `lib/storage/sqlite/scratch-index.ts`
    - `openScratchIndex(path)` with bulk insert, key indexes, duplicate-key queries, streamed joins, and close-and-delete
    - _Requirements: 11.3, 15.8, 15.9, 15.15_

- [x] 7. Workspaces
  - [x] 7.1 Implement `lib/data-migration/workspace.ts`
    - Migration and comparison roots, UUID folder names, `assertInWorkspace`, 0700 and 0600 modes on Linux and macOS, cleanup at Final_Status, and the startup retention sweep (30 days for Error_Files and `run_records`, 7 days for comparisons)
    - _Requirements: 6.5, 13.6, 13.7, 13.8, 13.9, 15.17, 15.18_
  - [x] 7.2 Write property test for workspace containment
    - **Property 20: Workspace containment**
    - **Validates: Requirements 13.6, 15.17**

- [x] 8. DataGateway
  - [x] 8.1 Define `lib/data-migration/gateway.ts` and `getDataGateway()`
    - Types only in the interface module; select by `config.orgSource` and load the CLI module lazily
    - _Requirements: 13.12, 17.1_
  - [x] 8.2 Implement `CliDataGateway`
    - Every command from the design table over `runSf`, with `assertKnownOrg`, describe-checked names, workspace-checked paths, timeouts, and `isStillRunning` for an expired CLI wait
    - Parsers and fixtures for list, describe, count, export and ingest start and resume, and `bulk results` file locations
    - _Requirements: 2.3, 2.9, 4.3, 7.1, 8.1, 8.4, 9.1, 12.2, 13.10, 13.12_
  - [x] 8.3 Implement `SampleDataGateway`
    - Sample source and target orgs with Account, Contact, Opportunity, and a custom object; records that are missing, identical, and different between the orgs; simulated jobs whose results come back shuffled; and injectable row failures
    - _Requirements: 17.1, 17.2, 17.3_
  - [x] 8.4 Write property test for out-of-order sample results
    - **Property 26: Sample results arrive out of order**
    - **Validates: Requirements 17.2**
  - [x] 8.5 Add a smoke test that the sample module graph does not load `child_process`
    - _Requirements: 17.1_

- [x] 9. MigrationExecutor
  - [x] 9.1 Implement the `JobWaiter`
    - One in-flight wait per stored job id, repeated while the CLI wait expires, and re-attached on startup
    - _Requirements: 7.4, 8.5, 15.16_
  - [x] 9.2 Implement Migration_Run stages
    - Prepare (describes, Load_Order, Lookup_Rule maps, ID_Map validity check through the ScratchIndex), export of all objects, load in Load_Order with chunked jobs and pairing, deferred updates, Error_Files with `src:` columns, finish with status fold and cleanup, and cancel
    - Wire the executor into the LeaseKeeper with `shouldTick`
    - _Requirements: 3.6, 3.7, 7.1, 7.2, 7.3, 8.1, 8.2, 8.3, 8.4, 8.6, 8.7, 8.8, 8.9, 8.10, 9.1, 9.2, 9.3, 10.2, 10.4, 10.5, 10.7, 11.2, 11.3, 11.4, 13.8_
  - [x] 9.3 Write property test for skipping migrated records
    - **Property 17: Skip migrated records**
    - **Validates: Requirements 11.2, 11.3, 11.4**
  - [x] 9.4 Implement Dry_Run, Retry_Run, and Rollback stages
    - Dry_Run: prepare, export, transform only, report, and delete files
    - Retry_Run: load the retry set from Error_Files and rewrite lookups from `src:` columns
    - Rollback: reverse-order deletes, already-deleted counting, ID_Map rolled-back marks, and failure Error_Files
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 10.6, 12.2, 12.3, 12.4, 12.5, 12.6_
  - [x] 9.5 Write property test for read-only orgs
    - **Property 19: Read-only orgs**
    - **Validates: Requirements 6.6, 13.4, 15.14**
  - [x] 9.6 Write executor example tests with a fake gateway
    - Stage order, export failure stopping loads, row failures continuing, cancel, restart mid-export and mid-load, and expired rollback
    - _Requirements: 7.2, 7.3, 7.4, 8.3, 8.5, 10.4, 10.7, 12.7_

- [x] 10. Data_Comparison
  - [x] 10.1 Implement `valuesEqual` and `defaultMatchKey` in `lib/data-migration/compare.ts`
    - _Requirements: 15.4, 15.5, 15.11_
  - [x] 10.2 Write property test for value equality
    - **Property 24: Value equality**
    - **Validates: Requirements 15.11**
  - [x] 10.3 Implement comparison stages and CSV export
    - Export both orgs with the target filter rule, stream into the ScratchIndex, find duplicate keys, run the categorize join with lookup translation, write `diff.jsonl` and counts, and `exportComparisonCsv`
    - _Requirements: 15.3, 15.7, 15.8, 15.9, 15.10, 15.12, 15.13, 15.14, 15.15, 15.16_
  - [x] 10.4 Write property test for comparison against a reference model
    - **Property 23: Comparison matches a reference model**
    - **Validates: Requirements 15.8, 15.9, 15.10**
  - [x] 10.5 Implement copy missing
    - 24-hour freshness check, matched pairs into `id_map` with `origin = 'comparison'`, and a `copy_missing` run with `onlySourceIds`
    - _Requirements: 16.1, 16.2, 16.3, 16.4, 16.5_
  - [x] 10.6 Write property test for copy missing selection
    - **Property 25: Copy missing selection**
    - **Validates: Requirements 16.2, 16.3**

- [x] 11. DataMigrationService
  - [x] 11.1 Implement plan operations
    - `listPlans`, `getPlan`, `savePlan`, `duplicatePlan`, `deletePlan` with plan locking, `offeredObjects`, `describeObject`, `checkFilter`, and `loadOrder`
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 2.1, 2.3, 2.9, 2.10, 2.11, 3.4, 3.5, 4.1, 4.7, 5.6_
  - [x] 11.2 Implement run operations and safety checks
    - `startDryRun`, `startRun`, `retry`, `cancel`, `rollbackPreview`, `rollback`, `getRun`, and `errorFile`, with the design's check order: available environments, typed production label for users, refusal for agents, target busy, and plan lock
    - _Requirements: 10.6, 10.7, 12.1, 12.7, 13.1, 13.2, 13.3, 13.5, 14.4_
  - [x] 11.3 Implement comparison operations
    - `startComparison`, `getComparison` with paging, `exportComparison`, and `copyMissing`
    - _Requirements: 15.1, 15.2, 15.12, 15.13, 16.1, 16.4_

- [x] 12. Checkpoint: run `pnpm test` and `pnpm typecheck`, and make sure all tests pass. Ask the user if questions arise.

- [x] 13. API routes
  - [x] 13.1 Add plan routes
    - `app/api/data/plans`, `plans/[id]`, `plans/[id]/duplicate`, `plans/[id]/load-order`, `objects`, `describe`, and `filter-check`, with error mapping in `lib/api/data-migration-errors.ts`
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.6, 1.7, 1.8, 2.1, 2.3, 2.9, 3.4, 3.5_
  - [x] 13.2 Add run routes and Error_File download
    - `plans/[id]/dry-run`, `plans/[id]/runs`, `runs/[id]`, `runs/[id]/cancel`, `retry`, `rollback`, and `runs/[id]/steps/[stepId]/errors` streamed as an attachment
    - _Requirements: 6.1, 10.1, 10.3, 10.6, 10.7, 12.1, 12.2, 13.2, 13.3_
  - [x] 13.3 Add comparison routes
    - `comparisons`, `comparisons/[id]`, `comparisons/[id]/export`, and `comparisons/[id]/copy`
    - _Requirements: 15.1, 15.12, 15.13, 16.1_
  - [x] 13.4 Write route tests in sample mode
    - Happy paths, every error code, the Host and Origin guard on downloads, plan locking, and target busy
    - _Requirements: 1.8, 10.3, 13.1, 13.3, 13.5, 16.4_

- [x] 14. Data_Migration_Screen
  - [x] 14.1 Add the page, plan list, and plan basics
    - `app/(workspace)/data/page.tsx` with Plans, Runs, and Compare tabs, the plan list, create, duplicate, and delete, and a "Data" navigation link
    - _Requirements: 1.1, 1.2, 1.6, 1.7_
  - [x] 14.2 Add the plan editor
    - Object picker, field tables with status reasons, filter box with Check, Operation and External_Id_Field choice, Lookup_Rule rows with defaults, Masking_Rule rows with suggestions, and the Load_Order panel with deferred badges
    - _Requirements: 2.1, 2.4, 2.5, 2.6, 2.9, 2.10, 3.5, 4.1, 4.2, 4.3, 4.4, 5.1, 5.8_
  - [x] 14.3 Add the run panel
    - Dry run report, Run with a typed-label dialog for production targets, live Run_Step rows, Error_File downloads, Retry, Cancel, and Rollback with preview and the updated-records notice
    - _Requirements: 6.2, 6.3, 6.4, 10.1, 12.1, 12.3, 13.2, 13.3_
  - [x] 14.4 Add the Compare tab
    - Start from a plan or one object, choose the Match_Key, category counts, paged differences, CSV export, and "Copy missing records"
    - _Requirements: 15.1, 15.2, 15.4, 15.5, 15.12, 15.13, 16.1_
  - [x] 14.5 Write component tests for the screen
    - _Requirements: 1.1, 3.5, 5.8, 6.2, 10.1, 12.1, 12.3, 13.2, 15.12, 16.1_

- [x] 15. Agent access
  - [x] 15.1 Add the gate and value stripping
    - `migrationToolGate`, the `data-nonprod-write` category in `mcp/access`, `production_migration_ui_only` in `mcp/errors.ts`, and `stripValues` for row error messages
    - _Requirements: 14.2, 14.3, 14.4, 14.6_
  - [x] 15.2 Write property test for the agent migration gate
    - **Property 21: Agent migration gate**
    - **Validates: Requirements 14.2, 14.3, 14.4**
  - [x] 15.3 Write property test for value-free agent outputs
    - **Property 22: Agent outputs carry no field values**
    - **Validates: Requirements 14.6**
  - [x] 15.4 Add MCP data migration tools
    - `mcp/tools/data-migration.ts` with the seven tools, output schemas without field values, and annotations; register them and update `catalog.snapshot.json` and the README tool table
    - _Requirements: 14.1, 14.5, 14.6, 14.7, 14.8_
  - [x] 15.5 Add Deployment_Assistant tools
    - The same seven tools in `lib/deployment-assistant.ts`, calling the service with an agent actor and the same gate
    - _Requirements: 14.1, 14.6, 14.7_
  - [x] 15.6 Write MCP tests
    - Catalog snapshot without plan editing, retry, rollback, or copy tools; idempotent run replay; audit entries; and a sample-mode run started by an agent
    - _Requirements: 14.1, 14.5, 14.7, 14.8_

- [x] 16. Integration and documentation
  - [x] 16.1 Write sample-mode integration tests
    - A full plan with Account, Contact, Opportunity, and self-referencing Account.ParentId with shuffled results; retry after injected failures; rerun with skip; rollback; restart mid-load; comparison followed by copy missing
    - _Requirements: 3.3, 7.4, 8.5, 8.6, 9.1, 10.6, 11.2, 12.2, 15.8, 16.2, 16.5_
  - [x] 16.2 Add the comparison scale test
    - 2,000,000 generated rows per side through the ScratchIndex with heap usage under 512 MB, in the integration test config
    - _Requirements: 15.15_
  - [x] 16.3 Update the README
    - The Data_Migration_Screen, plan setup, masking, dry runs, rollback limits, comparison, the agent tools, and the retention periods
    - _Requirements: 12.3, 13.9, 14.1, 15.18_

- [x] 17. Final checkpoint: run `pnpm test`, `pnpm test:integration`, `pnpm typecheck`, and `pnpm lint`, and make sure all checks pass. Ask the user if questions arise.

- [x] 18. Follow-up fixes
  - [x] 18.1 Add the "Skip migrated records" toggle to the plan editor
    - A checkbox in the plan editor bound to `options.skipMigrated`, on by default for new plans, saved with the plan, and disabled while the plan is locked; component test
    - _Requirements: 11.2, 11.5_
  - [x] 18.2 Delete comparison rows in the retention sweep
    - `dataComparisons.deleteFinishedBefore(cutoff)` in both storage implementations, contract tests, and `deleteComparisonsBefore` wired into `sweepMigrationRetention` in `lib/startup.ts`
    - _Requirements: 15.18_
  - [x] 18.3 Refuse a second retry of the same run
    - `retry` refuses a run that already has a retry child that is active or finished without being rolled back, naming that child so the user retries it instead; service and route tests
    - _Requirements: 10.6_
  - [x] 18.4 Fill parent-run lookups during a Retry_Run
    - Keep the parent run's `pending/` lookup source ids (no field values) until the rollback window ends; after a Retry_Run loads records, run a deferred update on parent-loaded records whose deferred or blanked nillable In_Plan_Lookups now resolve through the ID_Map; executor tests
    - _Requirements: 9.2, 10.6, 13.8_
  - [x] 18.5 Retry temporary gateway failures in the JobWaiter
    - Classify temporary CLI failures (network errors, command timeouts) and retry them up to 3 times with backoff; expired sessions and other errors stay final; unit tests with an injected sleep
    - _Requirements: 7.3, 8.4_
  - [x] 18.6 Switch agent message stripping to an allowlist
    - Agent-facing row and step messages keep only the Salesforce status code and field names and drop all other text; update `agent-views.ts`, the MCP and Deployment_Assistant outputs, and the Property 22 test
    - _Requirements: 14.6_
  - [x] 18.7 Update design.md for implementation changes
    - Document the `src:` Error_File columns for match-by-field External_Lookups, schema migration 7, the CLI flag differences (`--wait 0`, resume flags), the stopping rule for a failed Load_Job, and the follow-up behaviours from 18.2 to 18.6
    - _Requirements: 10.2, 10.6_
  - [x] 18.8 Stabilize the project-root property test timeout
    - Raise the timeout or lower the run count of `lib/salesforce/cli-gateway.project-root.property.test.ts` so it does not time out under full-suite load, keeping at least 100 runs if possible
    - _Requirements: 17.1_
  - [x] 18.9 Verify workspace file modes on Linux
    - Run the 0700/0600 workspace mode tests under WSL or Docker if available, fix any failures, and report if neither is available
    - _Requirements: 13.7_
  - [x] 18.10 Check the Data_Migration_Screen in a browser in sample mode
    - Walk through plan editing, dry run, run, retry, rollback, comparison, and copy missing with Playwright against a sample-mode dev server; fix defects found
    - _Requirements: 1.1, 6.2, 10.1, 12.1, 15.12, 16.1_
  - [x] 18.11 Checkpoint: run `pnpm test`, `pnpm test:integration`, `pnpm typecheck`, and `pnpm lint`, and make sure all checks pass. Ask the user if questions arise.

## Notes

- Tasks marked `*` are optional property tests and can be skipped for a faster first version.
- Each property test maps one-to-one to a property in the design and runs at least 100 iterations.
- The "Data" navigation link goes next to the "Orgs" link from `org-lifecycle-management`. If that spec is not implemented yet, it goes next to the Settings link.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.4", "1.6", "2.1", "2.4", "3.1", "3.8", "6.1", "7.1"] },
    { "id": 1, "tasks": ["1.2", "1.5", "2.2", "2.3", "2.5", "2.6", "3.2", "3.3", "3.9", "4.1", "6.2", "6.5", "7.2", "8.1"] },
    { "id": 2, "tasks": ["1.3", "2.7", "3.4", "3.5", "4.2", "4.3", "6.3", "6.4", "8.2", "8.3"] },
    { "id": 3, "tasks": ["3.6", "3.7", "4.4", "4.5", "4.6", "4.7", "8.4", "8.5"] },
    { "id": 4, "tasks": ["5"] },
    { "id": 5, "tasks": ["9.1", "10.1"] },
    { "id": 6, "tasks": ["9.2", "10.2", "10.3"] },
    { "id": 7, "tasks": ["9.3", "9.4", "10.4", "10.5"] },
    { "id": 8, "tasks": ["9.5", "9.6", "10.6", "11.1"] },
    { "id": 9, "tasks": ["11.2", "11.3"] },
    { "id": 10, "tasks": ["12"] },
    { "id": 11, "tasks": ["13.1", "13.2", "13.3", "15.1"] },
    { "id": 12, "tasks": ["13.4", "14.1", "15.2", "15.3", "15.4", "15.5"] },
    { "id": 13, "tasks": ["14.2", "14.3", "14.4", "15.6"] },
    { "id": 14, "tasks": ["14.5", "16.1", "16.2"] },
    { "id": 15, "tasks": ["16.3"] },
    { "id": 16, "tasks": ["17"] },
    { "id": 17, "tasks": ["18.1", "18.2", "18.3", "18.5", "18.6"] },
    { "id": 18, "tasks": ["18.4", "18.8", "18.9"] },
    { "id": 19, "tasks": ["18.7", "18.10"] },
    { "id": 20, "tasks": ["18.11"] }
  ]
}
```

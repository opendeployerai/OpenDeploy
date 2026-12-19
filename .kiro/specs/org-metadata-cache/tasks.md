# Implementation Plan: Org Metadata Cache

## Overview

Build from the inside out: the detail kinds and storage, the OrgDetailService, the CLI_Runner scheduler, then move each gateway onto the service, add live reads and invalidation hooks, update the routes, then the shared screen state and each screen, and finally the MCP tools and docs. All code is TypeScript in the existing Next.js app. Tests use `vitest` and `fast-check` with at least 100 runs per property.

## Tasks

- [x] 1. Detail kinds and storage
  - [x] 1.1 Add `lib/org-details/kinds.ts` with kinds, freshness limits, keys, and codecs
    - `DetailKind`, `FRESHNESS_MS`, key builders per kind, and a zod-checked codec per kind whose `sanitize` keeps only allowed fields (Org_List entries without tokens; Object_Describe without `urls`, `childRelationships`, and `supportedScopes`)
    - Example test pinning the freshness table
    - _Requirements: 1.2, 1.6, 2.5_
  - [x] 1.2 Write property test for no secrets stored
    - **Property 5: No secrets are stored**
    - **Validates: Requirements 1.6**
  - [x] 1.3 Add Schema_Migration 8 and the `OrgDetailStore` interface
    - `MIGRATION_8_SQL` creating `org_details` and its scope index; `OrgDetailRow` and `OrgDetailStore` in `lib/storage/types.ts`; update `migrate.test.ts` for version 8
    - _Requirements: 1.1, 1.2, 1.4, 1.5_
  - [x] 1.4 Implement the SQLite and in-memory stores
    - `lib/storage/sqlite/org-details.ts` and `lib/storage/memory-org-details.ts`: get, put (clears lease and error), takeLease (conditional update), releaseLease with redacted error, markStale, deleteScopesNotIn; wire into both `Storage` implementations
    - _Requirements: 1.1, 1.3, 1.5, 1.7, 1.8_
  - [x] 1.5 Add storage contract tests for both stores
    - Put and get, lease taken once and expiring, markStale, deleteScopesNotIn, mode separation, and a reopened SQLite file keeping its rows
    - _Requirements: 1.1, 1.3, 1.4, 1.7, 1.8_
  - [x] 1.6 Write property test for key isolation
    - **Property 2: Key isolation**
    - **Validates: Requirements 1.2, 1.8**
  - [x] 1.7 Write property test for purging removed orgs
    - **Property 6: Removed orgs are purged**
    - **Validates: Requirements 1.7**

- [x] 2. OrgDetailService
  - [x] 2.1 Implement `lib/org-details/service.ts`
    - `get` with the freshness decision, `refresh` and `awaitStale` options, background refresh, in-process single flight, cross-process lease with polling, `DetailReadError` carrying the stored copy, background errors recorded in `last_error_*`; `peek`, `invalidate`, `mergeObjectFlags`; Org_List writes purge removed usernames; `resolveUsername` with one Refresh for unknown names; injected clock; `getOrgDetailService()` on `globalThis`
    - _Requirements: 1.1, 1.3, 1.7, 2.1, 2.2, 2.3, 2.4, 2.6, 2.7, 3.6, 4.5, 5.4, 8.4_
  - [x] 2.2 Write property test for the stored copy round trip and failed reads
    - **Property 1: Stored copy round trip and failed reads**
    - **Validates: Requirements 1.1, 1.3, 2.4**
  - [x] 2.3 Write property test for the freshness decision
    - **Property 3: Freshness decision**
    - **Validates: Requirements 2.1, 2.2, 2.3, 2.7, 3.6, 5.4**
  - [x] 2.4 Write property test for single flight
    - **Property 4: Single flight**
    - **Validates: Requirements 2.6**
  - [x] 2.5 Write property test for describe merging into the object list
    - **Property 8: Describe updates the object list**
    - **Validates: Requirements 4.5**
  - [x] 2.6 Write property test for unknown org resolution
    - **Property 11: Unknown org refreshes once**
    - **Validates: Requirements 8.4**

- [x] 3. CLI_Runner scheduler
  - [x] 3.1 Add command classes and the reserved interactive slot
    - Required `class` on `CliCommand`, `MAX_BATCH_SF = 2`, separate interactive and batch queues with interactive served first, a pure `nextToStart` state function, `queueTimeoutMs` (30 s default) failing with the new `busy` error kind, and the timeout timer starting at spawn; map `busy` to 503 in `lib/api/errors.ts` and to an MCP error with a retry hint
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6_
  - [x] 3.2 Classify every `runSf` call site
    - Pass `class` at each call in the Salesforce, org lifecycle, data, and project gateways following the design's table; fix the type errors the required field reveals
    - _Requirements: 6.1_
  - [x] 3.3 Write scheduler example tests with fake timers
    - Timeout starts at spawn; an interactive command fails with `busy` after waiting 30 s with the running count in the message; canceling a queued command frees its place
    - _Requirements: 6.4, 6.5_
  - [x] 3.4 Write property test for the scheduler invariants
    - **Property 9: CLI scheduler invariants**
    - **Validates: Requirements 6.2, 6.3, 6.6**

- [x] 4. Checkpoint: run `pnpm test` and `pnpm typecheck`, and make sure all tests pass. Ask the user if questions arise.

- [x] 5. Move gateways onto the service
  - [x] 5.1 Share one Org_List
    - Make the `org_list` detail the only source for the environment registry, the Salesforce gateway's `knownOrg`, the org lifecycle service, and the data gateway's `knownOrg`; remove their in-memory org list caches; store the org's `instanceApiVersion` when the CLI reports it
    - _Requirements: 8.1, 8.2, 8.4_
  - [x] 5.2 Move namespaces, tracking support, and change listings
    - `namespace_context` and `tracking_support` details in the Salesforce gateway, `change_listing` keyed by window days in `lib/environments` changes, and remove the 60 s route cache
    - _Requirements: 1.1, 2.1, 2.2_
  - [x] 5.3 Move the Dev Hub quota, scratch org list, and sandbox list
    - Replace the 60 s quota cache and direct list calls in `lib/orgs/service.ts` with `dev_hub_quota`, `scratch_org_list`, and `sandbox_list` details
    - _Requirements: 1.1, 2.1, 2.2_
  - [x] 5.4 Read the object list with describe global
    - `parseDescribeGlobal`, a `rawJson` option in the CLI_Runner for `sf api request rest`, `object_list` and `object_describe` details in the data gateway with `mergeObjectFlags` after each describe, the per-object fallback as batch commands when the command is unavailable, and fake-runner tests that count commands and cover unparsable output
    - _Requirements: 4.1, 4.2, 4.4, 4.5_
  - [x] 5.5 Write property test for describe global equivalence
    - **Property 7: Describe global offers the same objects**
    - **Validates: Requirements 4.3**
  - [x] 5.6 Use the service in sample mode
    - Route the sample gateways' results through the service with `mode: 'sample'`; extend the no-child-process smoke tests to the new modules
    - _Requirements: 1.8, 10.4_

- [x] 6. Live reads and invalidation
  - [x] 6.1 Read live before changes
    - `refresh: true` for describes in run and rollback prepare and comparison prepare, and for the Org_List at validation and deployment start; `awaitStale: true` for describes in `savePlan`; example tests for each
    - _Requirements: 5.1, 5.2, 5.3, 5.4_
  - [x] 6.2 Add invalidation hooks
    - `deployedObjectNames`; on deployment success invalidate the target's Change_Listing, Object_List, and deployed object describes; refresh the Org_List after login, logout, scratch org create and delete, and sandbox authorization; invalidate quota and scratch org list after scratch org changes and the Sandbox_List after sandbox changes; example tests
    - _Requirements: 8.3, 9.1, 9.2, 9.3, 9.4_
  - [x] 6.3 Write property test for deployed object names
    - **Property 12: Deployed objects are marked stale**
    - **Validates: Requirements 9.2**

- [x] 7. API routes
  - [x] 7.1 Return Read_Time and stored copies from the routes
    - Add `detail: { readAt, stale, refreshing, refreshError? }` and `?refresh=1` to the environment, change, org, Dev Hub, quota, scratch org, sandbox, data objects (older Read_Time of the two orgs), and data describe routes; return 200 with the copy on `DetailReadError`
    - _Requirements: 2.4, 3.1, 3.6, 3.8, 7.1_
  - [x] 7.2 Write route tests
    - Fresh, stale, missing, refresh, and failed-with-copy responses for each route in sample mode, with a fake clock
    - _Requirements: 2.1, 2.2, 2.3, 3.6, 3.8, 7.1_

- [x] 8. Checkpoint: run `pnpm test` and `pnpm typecheck`, and make sure all tests pass. Ask the user if questions arise.

- [x] 9. Screens
  - [x] 9.1 Add the shared screen state, status component, and hook
    - `lib/org-details/view-state.ts` with `detailViewState` and `formatReadTime`; `components/org-detail-status.tsx` with the Read_Time, Refresh button, refreshing indicator, warning, and Retry; `components/use-org-detail.ts` over `useSWR` with `keepPreviousData` and `refresh()`
    - _Requirements: 3.6, 3.7, 3.8, 3.9, 7.1, 7.2, 7.3, 7.5_
  - [x] 9.2 Write property test for the screen state
    - **Property 10: Screen state**
    - **Validates: Requirements 7.1, 7.2, 7.3, 7.5**
  - [x] 9.3 Update the Dashboard, new-deployment dialog, and environment settings
    - Move `use-environments.ts`, `pipeline-board.tsx`, `new-deployment-dialog.tsx`, and `environment-settings-screen.tsx` to the hook and status component with an Org_List Refresh control
    - _Requirements: 3.3, 7.4_
  - [x] 9.4 Update change selection and the Orgs screen
    - Change_Listing Refresh on the change selection screen; Dev_Hub_Quota, Scratch_Org_List, and Sandbox_List Refresh on the Orgs screen; replace the function-valued `refreshInterval` in `orgs/use-orgs-data.ts` and `sandboxes-section.tsx` with `usePolledSWR`
    - _Requirements: 3.4, 3.5, 7.4_
  - [x] 9.5 Update the Data plan editor
    - Object picker Refresh with the older Read_Time of the two orgs, and a Refresh on each object card that re-reads its describe in both orgs
    - _Requirements: 3.1, 3.2, 7.4_
  - [x] 9.6 Fix polling on the deployment screens
    - Replace the function-valued `refreshInterval` in `deployment-console.tsx` and `deployment-review-screen.tsx` with `usePolledSWR`, with a regression test
    - _Requirements: 7.2, 7.5_
  - [x] 9.7 Write component tests for the screens
    - Each updated screen renders the loading, ready, ready-with-warning, and error states, and its Refresh control requests the route with `?refresh=1`; `formatReadTime` boundaries
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.7, 3.8, 3.9, 7.4_

- [x] 10. MCP tools and documentation
  - [x] 10.1 Add Read_Time and refresh to the MCP tools
    - `readAt` and `stale` in the output and summary of `list_environments`, `list_changes`, `get_dev_hub`, and `list_scratch_orgs`; an optional `refresh` input on the first three list tools and Org_List refresh with `refreshQuota`; one sentence in each description; update `catalog.snapshot.json` and the contract fixtures; MCP tests
    - _Requirements: 10.1, 10.2, 10.3_
  - [x] 10.2 Write integration tests
    - The web app and the MCP server process share one stored copy, and three Org_List consumers cause one `sf org list`, in `*.integration.test.ts`
    - _Requirements: 1.5, 8.1, 8.2_
  - [x] 10.3 Update the README
    - Stored org details, Freshness_Limits, Refresh controls, the reserved CLI slot and `busy` error, and the MCP `refresh` inputs; run `pnpm docs:mcp`
    - _Requirements: 2.5, 3.6, 6.5, 10.3_

- [x] 11. Final checkpoint: run `pnpm test`, `pnpm test:integration`, `pnpm typecheck`, and `pnpm lint`, and make sure all checks pass. Ask the user if questions arise.

## Notes

- Tasks marked `*` are optional property tests and can be skipped for a faster first version.
- Each property test maps one-to-one to a property in the design and runs at least 100 iterations.
- Task 5.4 fixes the reported Data screen timeouts. It needs tasks 1 to 3 and 5.1, so it can ship before the screen work in task 9 if needed.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.3"] },
    { "id": 1, "tasks": ["1.2", "1.4", "3.1"] },
    { "id": 2, "tasks": ["1.5", "1.6", "1.7", "2.1", "3.2", "3.3", "3.4"] },
    { "id": 3, "tasks": ["2.2", "2.3", "2.4", "2.5", "2.6"] },
    { "id": 4, "tasks": ["4"] },
    { "id": 5, "tasks": ["5.1"] },
    { "id": 6, "tasks": ["5.2", "5.3", "5.4", "5.6"] },
    { "id": 7, "tasks": ["5.5", "6.1", "6.2"] },
    { "id": 8, "tasks": ["6.3", "7.1"] },
    { "id": 9, "tasks": ["7.2"] },
    { "id": 10, "tasks": ["8"] },
    { "id": 11, "tasks": ["9.1", "10.1"] },
    { "id": 12, "tasks": ["9.2", "9.3", "9.4", "9.5", "9.6", "10.2"] },
    { "id": 13, "tasks": ["9.7", "10.3"] },
    { "id": 14, "tasks": ["11"] }
  ]
}
```

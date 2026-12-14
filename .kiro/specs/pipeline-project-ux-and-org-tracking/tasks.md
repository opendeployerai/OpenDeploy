# Implementation Plan: Pipeline Diagram, Project Page, Namespaces, and Org History Tracking

## Overview

Build the pure rules first (pipeline graph and layout, namespaces, file classification, tracking selection, audit mapping, sync planning), then storage, server modules, routes, the UI, and integration. All code is TypeScript in the existing Next.js app. Tests use `vitest` and `fast-check` with at least 100 runs per property. Implement the `compare-retrieve-errors` fix before task 9, because syncs and hybrid comparisons retrieve many components at once.

## Tasks

- [x] 1. Pipeline graph rules
  - [x] 1.1 Implement `lib/pipeline/graph.ts`
    - `validatePipelineGraph`, `productionStage`, `higherStages`, `lowerStages`, `distanceToProduction`, and `fromLinear`
    - _Requirements: 2.3, 2.4, 2.5, 2.6, 2.8_
  - [x] 1.2 Write property test for graph validation
    - **Property 1: Pipeline graph validation**
    - **Validates: Requirements 2.3, 2.4, 2.5**
  - [x] 1.3 Write property test for linear conversion
    - **Property 2: Linear pipelines convert unchanged**
    - **Validates: Requirements 2.6, 2.8**
  - [x] 1.4 Write property test for reachability
    - **Property 3: Reachability relations**
    - **Validates: Requirements 2.7, 2.8**
  - [x] 1.5 Implement `lib/pipeline/diagram.ts`
    - `layoutPipeline` (columns, centered rows, elbow connectors with shared joins, label anchors), `stageCounts`, and `stageStatus`
    - _Requirements: 1.3, 1.4, 1.5, 1.9_
  - [x] 1.6 Write property test for the diagram layout
    - **Property 4: Diagram layout**
    - **Validates: Requirements 1.3, 1.4**
  - [x] 1.7 Write property test for ahead and behind counts
    - **Property 5: Ahead and behind counts**
    - **Validates: Requirements 1.5**
  - [x] 1.8 Write property test for stage status
    - **Property 6: Stage status**
    - **Validates: Requirements 1.9**

- [x] 2. Branching pipelines in storage and promotion logic
  - [x] 2.1 Add the Schema_Migration for stages and tracking tables
    - Add `stage_type` and `destination_stage_id` to `pipeline_stages`, with the `fromLinear` data step
    - Create `tracking_settings`, `tracking_sync_points`, `tracked_components`, and `org_syncs` with the one-active index
    - Use the next free migration number
    - _Requirements: 2.1, 2.6, 9.7, 9.9_
  - [x] 2.2 Update pipeline types and storage
    - Add `stageType` and `destinationStageId` to `PipelineStage` and `NewStage` in SQLite and memory storage
    - Validate with `validatePipelineGraph` in `pipelines.save` and return `pipeline_invalid` with issues
    - Refuse destination changes while a Promotion from that stage is active
    - _Requirements: 2.1, 2.3, 2.4, 2.5, 2.10_
  - [x] 2.3 Switch promotion and back-promotion rules to destinations and reachability
    - Replace position arithmetic in the promotion runner, stories, missing-stories, and back-promotion code with `destinationStageId`, `higherStages`, and `lowerStages`
    - Offer every non-production stage as a starting stage
    - Keep all existing pipeline tests passing on linear pipelines
    - _Requirements: 2.7, 2.8, 2.9_
  - [x] 2.4 Write a migration test that upgrades a linear pipeline and validates the result
    - _Requirements: 2.6_

- [x] 3. Namespaces and installed components
  - [x] 3.1 Implement `lib/changes/namespace.ts`
    - `detectNamespace`, `isInstalledComponent`, `displayName`, `matchesSearch`, and `filterChangeList`
    - _Requirements: 6.1, 6.2, 6.4, 6.5, 6.6, 7.1, 7.2, 7.3, 7.4, 7.7_
  - [x] 3.2 Write property test for namespace detection
    - **Property 12: Namespace detection**
    - **Validates: Requirements 6.1, 6.2, 6.5, 7.1, 7.7**
  - [x] 3.3 Write property test for Display_Name
    - **Property 13: Display_Name**
    - **Validates: Requirements 6.4**
  - [x] 3.4 Write property test for installed filtering
    - **Property 14: Installed filtering and namespace counts**
    - **Validates: Requirements 7.2, 7.3, 7.4**
  - [x] 3.5 Enrich Changes in the gateways and Change_Finder
    - Parse `namespacePrefix` and `manageableState` in `parseMetadataList`
    - Read installed and own namespaces (`sf package installed list`, the Organization query) with a 10-minute per-org cache
    - Add `namespace`, `displayName`, and `installed` to `OrgChange` in the CLI and sample gateways
    - Add `showManagedComponents` to `Settings` (default false)
    - _Requirements: 6.1, 6.2, 6.7, 7.1, 7.6, 15.2_

- [x] 4. Project files and highlighting
  - [x] 4.1 Implement `lib/projects/files.ts`
    - `listDir`, `searchFiles`, `readFileView`, `classifyContent`, and the language map, with real-path containment in Package_Directories and component info from `component-map.ts`
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.6, 5.8, 5.9_
  - [x] 4.2 Write property test for file search
    - **Property 9: File search**
    - **Validates: Requirements 5.3**
  - [x] 4.3 Write property test for content classification
    - **Property 10: Content classification**
    - **Validates: Requirements 5.8**
  - [x] 4.4 Write property test for path containment
    - **Property 11: File path containment**
    - **Validates: Requirements 5.9**
  - [x] 4.5 Implement `lib/projects/highlight.ts` with Shiki
    - Add the `shiki` dependency, create a lazy highlighter with the JavaScript regex engine and the listed grammars, and add line numbers
    - Test escaping of HTML in file content
    - _Requirements: 5.5_
  - [x] 4.6 Add file routes
    - `GET /api/projects/[id]/files`, `files/search`, `files/content`, and `files/diff` (baseline from the Retrieve_Snapshot or `git show HEAD:<path>`)
    - _Requirements: 4.3, 5.1, 5.2, 5.3, 5.5, 5.7, 5.9_

- [x] 5. Checkpoint: run `pnpm test` and `pnpm typecheck`, and make sure all tests pass. Ask the user if questions arise.

- [x] 6. Pipeline_Diagram UI
  - [x] 6.1 Add `GET /api/pipelines` and extend the pipeline response
    - Return stage type, destination, Stage_Status, counts with story ids, and availability per stage
    - _Requirements: 1.5, 1.9, 1.10, 1.11_
  - [x] 6.2 Build `components/pipeline-diagram.tsx`
    - Header with the pipeline selector, scrollable canvas, SVG connectors, Stage_Cards, and count pills that open the promote and back-promote dialogs prefiltered; a stage side sheet; SWR refresh at 3 s while runs are active
    - Replace the board in `pipeline-board-screen.tsx`
    - _Requirements: 1.1, 1.2, 1.4, 1.6, 1.7, 1.8, 1.10, 1.11, 1.12, 1.13_
  - [x] 6.3 Update the pipeline setup screen
    - "Promotes into" and "Stage type" selects, inline graph issues, disabled save while invalid, and a live diagram preview
    - _Requirements: 2.2, 2.3, 2.4, 2.5_
  - [x] 6.4 Write component tests for the diagram and setup screen
    - Use the reference shape: DEV → INT → TESTING → PROD and HOTFIX → PROD
    - _Requirements: 1.1, 1.2, 1.6, 1.7, 1.8, 1.10, 1.11, 1.12, 2.2_

- [x] 7. Project_Page
  - [x] 7.1 Implement page state and the shell
    - `projectPageState` parse and serialize, `ProjectHeader`, `ProjectTabs` (hide Git, User stories, and Pipeline without Version_Control), and `ProjectSummary`
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5_
  - [x] 7.2 Write property test for page state
    - **Property 7: Page state round trip**
    - **Validates: Requirements 3.5**
  - [x] 7.3 Build the Local changes tab
    - `groupLocalChanges` and `filterLocalChanges`, the baseline line, filters, the Source_Viewer split with side-by-side and inline diffs, and stage, unstage, commit, add-to-story, deploy, and refresh actions
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 6.3_
  - [x] 7.4 Write property test for local changes filtering
    - **Property 8: Local changes filtering**
    - **Validates: Requirements 4.4, 6.6**
  - [x] 7.5 Build the Files tab and Source_Viewer
    - Lazy File_Tree with change marks, file search, highlighted viewer with line numbers, component details and sibling files, "Show changes", copy path and contents, and too-large and binary states
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 5.10_
  - [x] 7.6 Build the Git, User stories, Pipeline, and Settings tabs
    - Split `git-panel` into Branches, Working tree and commit, and Remote panels; Fetch, Pull, and Push only with a Remote; move label, Version_Control, Remote, and remove actions into Settings
    - _Requirements: 3.6, 3.7_
  - [x] 7.7 Write component tests for the Project_Page
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 4.1, 4.5, 5.1, 5.4, 5.8_

- [x] 8. Namespace UI
  - [x] 8.1 Add `ComponentName` and namespace controls
    - Render Display_Name with a namespace badge and full-name tooltip in change selection, deployment review, Local changes, and the Source_Viewer
    - Add the namespace filter, hidden-count notice with a show toggle stored in settings, and the installed-component warning on selection
    - _Requirements: 6.3, 6.6, 7.2, 7.3, 7.4, 7.5, 7.6_
  - [x] 8.2 Write component tests for namespace display and filtering
    - _Requirements: 6.3, 7.3, 7.5_

- [x] 9. Org_Tracker rules
  - [x] 9.1 Implement `lib/org-history/selection.ts`
    - `validateSelection`, `isTracked`, and `trackedTypes`
    - _Requirements: 8.2, 8.3, 8.5, 8.8_
  - [x] 9.2 Write property test for tracking selection
    - **Property 15: Tracking selection**
    - **Validates: Requirements 8.2, 8.5, 8.8**
  - [x] 9.3 Implement `lib/org-history/audit-map.ts`
    - `SECTION_TYPES` covering the sections in R13.1, `OBJECT_LEVEL_TYPES`, and `affectedTypes` with unmapped sections
    - _Requirements: 10.2, 10.3, 13.1, 13.2, 13.3, 13.4_
  - [x] 9.4 Write property test for audit mapping
    - **Property 16: Audit sections map safely to types**
    - **Validates: Requirements 10.2, 10.3, 13.2, 13.3**
  - [x] 9.5 Implement `lib/org-history/plan.ts`
    - `planSync` and `advanceSyncPoint`
    - _Requirements: 8.6, 10.4, 10.5, 10.7, 10.8, 10.9, 10.11_
  - [x] 9.6 Write property test for sync planning
    - **Property 17: Sync planning**
    - **Validates: Requirements 10.4, 10.5, 10.7, 8.6**
  - [x] 9.7 Write property test for the Sync_Point
    - **Property 18: Sync_Point advances only on success**
    - **Validates: Requirements 10.8, 10.9**

- [x] 10. Org_Tracker services
  - [x] 10.1 Implement `lib/org-history/repo.ts`
    - Create the History_Repository with a root commit and local identity, create branches and worktrees per Environment, copy files by recorded paths, add, commit only on change, log, show, and remove branch and worktree, all through the Git_Runner with no Remote
    - _Requirements: 9.1, 9.2, 9.4, 9.5, 9.6, 9.8_
  - [x] 10.2 Write property test for history read-back
    - **Property 20: History reads equal the retrieve they came from**
    - **Validates: Requirements 11.6**
  - [x] 10.3 Implement storage for tracking
    - Repositories for `tracking_settings`, `tracking_sync_points`, `tracked_components`, and `org_syncs` in SQLite and memory storage, with contract tests
    - _Requirements: 9.7, 9.9_
  - [x] 10.4 Implement `lib/org-history/tracker.ts`
    - Audit query with paging, type listings, SourceMember changes, retrieve of candidates, commit with audit lines, Sync_Point update, Sync records, `syncNow` (manual and full), `ensureFresh` with a budget, `readComponent`, `history`, and `deleteHistory`
    - _Requirements: 8.6, 8.7, 9.3, 9.4, 9.7, 9.8, 10.1, 10.4, 10.5, 10.6, 10.7, 10.8, 10.9, 10.10, 10.11, 12.1, 12.2, 12.3_
  - [x] 10.5 Add the `TrackerScheduler` under the Monitor_Lease
    - 30-second tick, due Environments by interval, at most 2 concurrent Syncs, and a startup sweep that fails Syncs left running by a dead owner
    - _Requirements: 9.7, 10.1_
  - [x] 10.6 Implement `SampleOrgTracker`
    - Simulated Audit_Entries and content edits in a separate sample repository, without starting `sf`
    - _Requirements: 15.3_

- [x] 11. Hybrid comparison
  - [x] 11.1 Add `historySides` to `compareChanges`
    - Per-side planner: live flag, tracking state, `ensureFresh`, and the tracked and rest partition; merge history reads with live retrieves; add `origins` to `ChangeComparison`
    - Pass it from the review route, the change source route, and the MCP comparison tools
    - _Requirements: 11.1, 11.2, 11.3, 11.5, 11.6, 14.1_
  - [x] 11.2 Write property test for side origins
    - **Property 19: Each compared side has one origin per Change**
    - **Validates: Requirements 11.2, 11.3, 11.5**
  - [x] 11.3 Add a test that deployment staging still retrieves live
    - _Requirements: 11.7_

- [x] 12. Checkpoint: run `pnpm test` and `pnpm typecheck`, and make sure all tests pass. Ask the user if questions arise.

- [x] 13. Tracking UI, version history, and agent tool
  - [x] 13.1 Add tracking routes
    - `GET/PUT /api/environments/[id]/tracking`, `tracking/sync`, `tracking/history` (DELETE), `history`, and `history/version`
    - _Requirements: 8.1, 9.8, 10.10, 10.11, 12.1, 12.2_
  - [x] 13.2 Build the tracking sheet in environment settings
    - On/off switch, interval, selection editor with type chips, component picker, and the explicit "All supported metadata" checkbox with a live count; Sync list; Sync now, Full resync, and Delete history with confirmation
    - Add "Track selected" to the change selection bar
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 9.8, 10.10, 10.11_
  - [x] 13.3 Show origins and version history in comparisons
    - "History · synced <time>" and "Live" chips, a "Compare live" button, a version list with a diff between two versions, version pickers per side, and "Track this component" for untracked components
    - _Requirements: 11.4, 11.5, 12.1, 12.2, 12.3, 12.4_
  - [x] 13.4 Add the `get_tracking_status` MCP tool
    - Update `catalog.snapshot.json` and the README tool table
    - _Requirements: 14.2, 14.3_
  - [x] 13.5 Write component and MCP tests for tracking and history
    - _Requirements: 8.1, 8.3, 11.4, 12.4, 14.2, 14.3_

- [x] 14. Sample mode and integration
  - [x] 14.1 Seed the sample branching pipeline and namespaced sample Changes
    - _Requirements: 15.1, 15.2_
  - [x] 14.2 Write integration tests
    - With temporary Git repositories and a fake CLI: first Sync, an incremental Sync after an Audit_Entry, a deleted component, a removed selection item, tracking off, Delete history, two Environments syncing in parallel, a hybrid comparison with a failed `ensureFresh`, history versions, and pipeline refresh after a run status change
    - _Requirements: 1.13, 8.6, 8.7, 9.1, 9.3, 9.4, 9.5, 9.8, 10.6, 11.1, 11.3, 12.1_
  - [x] 14.3 Add smoke tests
    - The History_Repository has no Remote, and sample mode starts no `sf` process
    - _Requirements: 9.6, 15.3_
  - [x] 14.4 Update the README
    - Branching pipelines, the Project_Page, namespaces, org history tracking, and the SetupAuditTrail permission it needs
    - _Requirements: 2.2, 8.1, 10.1_

- [x] 15. Final checkpoint: run `pnpm test`, `pnpm test:integration`, `pnpm typecheck`, and `pnpm lint`, and make sure all checks pass. Ask the user if questions arise.

## Notes

- Tasks marked `*` are optional property tests. Each maps one-to-one to a design property and runs at least 100 iterations.
- The Schema_Migration number in task 2.1 depends on which other specs have landed; use the next free number.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "3.1", "4.1", "9.1", "9.3"] },
    { "id": 1, "tasks": ["1.2", "1.3", "1.4", "1.5", "2.1", "3.2", "3.3", "3.4", "3.5", "4.2", "4.3", "4.4", "4.5", "9.2", "9.4", "9.5"] },
    { "id": 2, "tasks": ["1.6", "1.7", "1.8", "2.2", "4.6", "9.6", "9.7", "10.1", "10.3"] },
    { "id": 3, "tasks": ["2.3", "2.4", "10.2", "10.4"] },
    { "id": 4, "tasks": ["5"] },
    { "id": 5, "tasks": ["6.1", "7.1", "8.1", "10.5", "10.6", "11.1"] },
    { "id": 6, "tasks": ["6.2", "6.3", "7.2", "7.3", "7.5", "7.6", "8.2", "11.2", "11.3"] },
    { "id": 7, "tasks": ["6.4", "7.4", "7.7"] },
    { "id": 8, "tasks": ["12"] },
    { "id": 9, "tasks": ["13.1", "13.4", "14.1"] },
    { "id": 10, "tasks": ["13.2", "13.3"] },
    { "id": 11, "tasks": ["13.5", "14.2", "14.3"] },
    { "id": 12, "tasks": ["14.4"] },
    { "id": 13, "tasks": ["15"] }
  ]
}
```

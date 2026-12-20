# Implementation Plan: Project page UX

## Overview

Fix the retrieve status first (server route and polling), then build the Retrieve_Panel, then the Project_Page layout, then canvas editing. Pure modules come before their components so property tests can run early. TypeScript, React 19, Next.js, vitest, fast-check, and jsdom with `@testing-library/react`.

## Tasks

- [x] 1. Retrieve_Job status
  - [x] 1.1 Add `lib/projects/retrieve-job-view.ts` and the Retrieve_Job_Route
    - `RetrieveJobView`, `toRetrieveJobView`, `visibleJob`; `app/api/projects/[id]/retrieve/[jobId]/route.ts` answering 200 `{ job }` or 404 `job_not_found`
    - _Requirements: 1.1, 1.2_
  - [x] 1.2 Write property test for job view and access
    - **Property 1: Job view and access**
    - **Validates: Requirements 1.1, 1.2**
  - [x] 1.3 Write route tests for the Retrieve_Job_Route
    - Sample mode: running, succeeded, failed with redacted message and `filesUnchanged`, and 404 for unknown id, other project, and other mode
    - _Requirements: 1.1, 1.2_
  - [x] 1.4 Add the Retrieve_Status reducer and hook
    - `lib/projects/retrieve-status.ts` (`retrieveStatusReducer`, `jobPollInterval`, `elapsedLabel`, `RETRIEVE_JOB_POLL_MS`) with example tests; `components/project/use-retrieve-job.ts` over `usePolledSWR` calling `onFinished` once
    - _Requirements: 1.3, 1.7, 1.10, 1.11_
  - [x] 1.5 Add `components/project/retrieve-status.tsx` and wire it into the Project_Page
    - Running, succeeded, failed, and lost banners with a polite live region; replace the snapshot-timeout polling in `project-page.tsx`; disable Retrieve while running; reload detail and Local_Changes on success
    - _Requirements: 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 1.10, 1.11, 6.3_

- [x] 2. Retrieve_Panel
  - [x] 2.1 Add `lib/projects/retrieve-selection.ts`
    - `visibleChanges`, `changeTypes`, `headerState`, `selectVisible`, `clearVisible`, `toggleChange`, with example tests
    - _Requirements: 2.5, 2.6, 2.7, 2.8, 2.9_
  - [x] 2.2 Write property test for the Change filter
    - **Property 2: Change filter**
    - **Validates: Requirements 2.5, 2.6**
  - [x] 2.3 Write property test for header checkbox selection
    - **Property 3: Header checkbox selection**
    - **Validates: Requirements 2.7, 2.8, 2.9**
  - [x] 2.4 Add the sheet variant and the shared status pill
    - A right-aligned full-height `sheet` variant of `DialogContent` in `components/ui/dialog.tsx`; `components/ui/status-pill.tsx`
    - _Requirements: 2.1, 6.1, 6.2, 6.4_
  - [x] 2.5 Build `components/project/retrieve-panel.tsx`
    - Environment radio list with status pills and disabled reasons; Change table with header checkbox, type filter, search, last modified columns; `useOrgDetail` with Read_Time and Refresh; `ErrorNotice` with Retry; counts; refusal keeps the selection; `initial` for Retry; replace `RetrievePickerDialog`; make sure the changes route returns last modified fields
    - _Requirements: 1.8, 2.1, 2.2, 2.3, 2.4, 2.10, 2.11, 2.12, 2.13, 2.14, 2.15, 2.16_
  - [x] 2.6 Write DOM tests for the Retrieve_Panel and Retrieve_Status
    - Disabled environment, filtering, header checkbox, deleted rows, refusal, start closes and returns focus, Retry reopens with the same selection; running to succeeded reloads, running to failed, 404 to lost
    - _Requirements: 1.6, 1.7, 1.8, 1.10, 2.2, 2.7, 2.9, 2.12, 2.14, 2.15, 2.16_

- [x] 3. Checkpoint: run `pnpm test` and `pnpm typecheck`, and make sure all tests pass. Ask the user if questions arise.

- [x] 4. Project_Page layout
  - [x] 4.1 Redesign the Project_Header and add the overview strip
    - Branch icon and status pills in `project-header.tsx`; Retrieve and Pipeline buttons; new `project-overview.tsx` replacing `ProjectSummary`, with the unavailable hint
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.8, 3.13_
  - [x] 4.2 Reorder the tabs and add the change count
    - `visibleProjectTabs` order Files, Local changes, User stories, Pipeline, Git, Settings, default `files`; `counts` on `ProjectTabs`; update `project-page-state` tests
    - _Requirements: 3.5, 3.6, 3.7, 3.13_
  - [x] 4.3 Restyle the tab contents
    - File tree icons and indentation; Local changes table with status pills; User stories table with stage pills; Settings label and value list; keep search, diff, commit-to-story, and settings actions
    - _Requirements: 3.9, 3.10, 3.11, 3.12_
  - [x] 4.4 Write DOM tests for the Project_Page layout
    - Header pills and buttons, overview strip, unavailable state, tab order with Version_Control on and off, tab count, old `tab=changes` URL
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8_

- [x] 5. Pipeline_Canvas editing
  - [x] 5.1 Add `lib/pipeline/canvas-edit.ts`
    - `addPositions`, `availableEnvironments`, `proposeBranch`, `insertStage`, `removeStage`, `addBlocker`, `removeBlocker`, and `activeFromKeys` from diagram stages, with example tests
    - _Requirements: 4.1, 4.4, 4.5, 4.6, 4.7, 4.9, 5.3, 5.5, 5.6_
  - [x] 5.2 Write property test for add positions
    - **Property 4: Add positions**
    - **Validates: Requirements 4.1**
  - [x] 5.3 Write property test for offered environments
    - **Property 5: Offered environments**
    - **Validates: Requirements 4.4**
  - [x] 5.4 Write property test for the proposed branch
    - **Property 6: Proposed branch**
    - **Validates: Requirements 4.5**
  - [x] 5.5 Write property test for inserting a stage
    - **Property 7: Inserting a stage**
    - **Validates: Requirements 4.6, 4.7**
  - [x] 5.6 Write property test for removing a stage
    - **Property 8: Removing a stage**
    - **Validates: Requirements 5.3**
  - [x] 5.7 Write property test for edit blockers
    - **Property 9: Edit blockers**
    - **Validates: Requirements 4.9, 5.5, 5.6**
  - [x] 5.8 Add plus and remove controls to the Pipeline_Canvas
    - `editing` prop on `PipelineDiagramCanvas`; plus buttons on connectors and before source cards with accessible names and disabled reasons; remove button on non-production `StageCard`s; pass `editing` only from the Project_Page Pipeline tab; none without a saved pipeline
    - _Requirements: 4.1, 4.2, 4.3, 4.9, 4.12, 5.1, 5.5, 5.6, 6.2, 6.4_
  - [x] 5.9 Add the Add_Stage_Dialog and remove confirmation
    - `components/pipeline/add-stage-dialog.tsx` and `remove-stage-dialog.tsx`; save with `buildSaveBody`; missing-branch prompt; refusals keep the dialog; focus the new or destination card; live-region announcements
    - _Requirements: 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 4.10, 4.11, 5.2, 5.3, 5.4, 5.7, 5.8, 6.3_
  - [x] 5.10 Write DOM and integration tests for canvas editing
    - Plus buttons and names, add on a connector and before a stage sends the right body and focuses the card, refused save keeps the dialog, remove confirmation text and body, disabled controls, no controls without a pipeline; sample-mode route test that removing a stage keeps its branch
    - _Requirements: 4.1, 4.2, 4.6, 4.7, 4.8, 4.11, 4.12, 5.2, 5.3, 5.4, 5.5, 5.7, 5.8_

- [x] 6. Final checkpoint: run `pnpm test`, `pnpm test:integration`, `pnpm typecheck`, and `pnpm lint`, and make sure all checks pass. Ask the user if questions arise.

## Notes

- Tasks marked `*` are optional property tests.
- Each property test runs at least 100 iterations and is tagged `Feature: project-page-ux, Property N`.
- DOM tests opt into jsdom with `// @vitest-environment jsdom`.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.4", "2.1", "2.4", "5.1"] },
    { "id": 1, "tasks": ["1.2", "1.3", "2.2", "2.3", "5.2", "5.3", "5.4", "5.5", "5.6", "5.7"] },
    { "id": 2, "tasks": ["1.5"] },
    { "id": 3, "tasks": ["2.5"] },
    { "id": 4, "tasks": ["2.6"] },
    { "id": 5, "tasks": ["3"] },
    { "id": 6, "tasks": ["4.1", "5.8"] },
    { "id": 7, "tasks": ["4.2", "5.9"] },
    { "id": 8, "tasks": ["4.3", "5.10"] },
    { "id": 9, "tasks": ["4.4"] },
    { "id": 10, "tasks": ["6"] }
  ]
}
```

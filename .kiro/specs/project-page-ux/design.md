# Design Document

## Overview

This design covers three changes to the Project_Page:

1. **Retrieve fix and redesign.** A new Retrieve_Job_Route exposes the job that `ProjectRetrieveService.getJob` already keeps in memory. The page polls it instead of waiting a fixed time for a new Retrieve_Snapshot. The small dialog becomes a side sheet with a Change table, filters, and select-all.
2. **Project_Page layout.** The header, overview strip, tab order, and tab content follow the OpenDeployer demo (`domain/components/demo/screens/project-detail.tsx`), using this repo's components and data.
3. **Pipeline_Canvas editing.** Plus buttons on connectors and before each first stage add a stage. A remove control on each non-production Stage_Card removes one. Both build a new stage list with pure helpers and save it through the existing `POST /api/projects/[id]/pipeline`, so every server rule (graph validity, `promotion_in_progress`, branch checks) still applies.

### Key decisions

- **Poll the job, not the snapshot.** The current page compares `lastRetrieve.finishedAt` and gives up after `RETRIEVE_POLL_TIMEOUT_MS`. A failed retrieve never writes a snapshot, so it is never shown. The job already holds `status`, `message`, and `filesUnchanged`; the fix is a read route plus a client reducer.
- **Jobs live in memory.** `getJob` keeps the last `MAX_KEPT_JOBS` jobs per process. After a restart the route answers 404, which the page shows as "result no longer available" (R1.10). Persisting jobs is out of scope.
- **Edit the canvas through drafts.** The Pipeline setup page already has `draftsFromPipeline`, `removeDraft`, `buildSaveBody`, and `checkDrafts`. Canvas edits add two pure helpers, `insertOnConnector` and `insertBefore`, and reuse the rest, so the canvas and setup page cannot disagree on what a saved pipeline means.
- **Client blockers are hints, the server decides.** The canvas disables controls for known Active_Promotions and the 2-stage minimum. The save route still refuses with `promotion_in_progress` and other codes, which the dialogs show (R4.8, R5.7).
- **Side sheet built on the existing dialog.** `components/ui/dialog.tsx` wraps Base UI's dialog. A `sheet` variant of `DialogContent` (right-aligned, full height, `max-w-3xl`) gives the Retrieve_Panel focus trapping and focus return without a new dependency.
- **Shared status pill.** A small `components/ui/status-pill.tsx`, modeled on the demo's `status-pill.tsx`, is used for availability, Version_Control, Local_Change classes, and Retrieve_Job status.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    PP[ProjectPage] --> PH[ProjectHeader]
    PP --> OS[ProjectOverview]
    PP --> RS[RetrieveStatus]
    PP --> RP[RetrievePanel sheet]
    PP --> Tabs[ProjectTabs]
    Tabs --> PC[PipelinePanel / Pipeline_Canvas]
    PC --> ASD[AddStageDialog]
    PC --> RSD[RemoveStageDialog]
    RS --> UJ[useRetrieveJob]
    RP --> RSel[retrieve-selection.ts]
    PC --> CE[canvas-edit.ts]
  end
  subgraph Server
    JR["GET /api/projects/[id]/retrieve/[jobId]"] --> RSvc[ProjectRetrieveService.getJob]
    SR["POST /api/projects/[id]/retrieve"] --> RSvc
    LR["GET .../retrieve/changes"] --> Finder[change finder + org details]
    PR["POST /api/projects/[id]/pipeline"] --> PSvc[pipelines.save]
  end
  UJ --> JR
  RP --> SR
  RP --> LR
  ASD --> PR
  RSD --> PR
```

Retrieve sequence:

```mermaid
sequenceDiagram
  participant U as Local_User
  participant P as RetrievePanel
  participant S as POST retrieve
  participant R as RetrieveStatus
  participant J as GET retrieve/[jobId]
  U->>P: select Changes, Retrieve
  P->>S: { sourceEnvId, changeIds }
  S-->>P: 202 { job }
  P->>R: start(job)
  loop every 2 s while running
    R->>J: GET
    J-->>R: job
  end
  R-->>U: succeeded (counts, link) or failed (message, Retry)
```

## Components and Interfaces

### Server

**`app/api/projects/[id]/retrieve/[jobId]/route.ts`** (new)

```ts
export async function GET(_req: Request, { params }: { params: Promise<{ id: string; jobId: string }> }): Promise<Response>
// 200 { job: RetrieveJobView } | 404 { error: { code: 'job_not_found', message } }
```

**`lib/projects/retrieve-job-view.ts`** (new, pure)

```ts
export type RetrieveJobView = {
  id: string
  status: RetrieveJobStatus
  startedAt: string
  finishedAt: string | null
  sourceEnvId: string
  sourceLabel: string
  selection: ProjectRetrieveSelection
  selectedCount: number        // changeIds.length or metadataTypes.length, 1 for a manifest
  componentCount: number       // componentIds.length
  fileCount: number            // files.length
  message: string | null       // already redacted by the service
  filesUnchanged: boolean
}
export function toRetrieveJobView(job: ProjectRetrieveJob): RetrieveJobView
/** The job when it belongs to this project and mode; otherwise null (R1.2). */
export function visibleJob(job: ProjectRetrieveJob | null, projectId: string, mode: OrgSourceMode): ProjectRetrieveJob | null
```

`getJob` already filters by mode. `visibleJob` adds the project check and repeats the mode check so the route does not depend on that detail. The view never includes `files` or the raw `CliError`.

### Retrieve UI

**`lib/projects/retrieve-status.ts`** (new, pure): a reducer for the Retrieve_Status.

```ts
export type RetrieveStatusState =
  | { kind: 'idle' }
  | { kind: 'running'; job: RetrieveJobView }
  | { kind: 'succeeded'; job: RetrieveJobView }
  | { kind: 'failed'; job: RetrieveJobView }
  | { kind: 'lost'; jobId: string }           // 404 while polling (R1.10)
export type RetrieveStatusEvent =
  | { type: 'started'; job: RetrieveJobView }
  | { type: 'polled'; job: RetrieveJobView }
  | { type: 'not_found' }
  | { type: 'dismissed' }
export function retrieveStatusReducer(state: RetrieveStatusState, event: RetrieveStatusEvent): RetrieveStatusState
export const RETRIEVE_JOB_POLL_MS = 2_000
export function jobPollInterval(state: RetrieveStatusState): number // 2000 while running, else 0
export function elapsedLabel(startedAt: string, now: number): string // "12 s", "3 min 4 s"
```

**`components/project/use-retrieve-job.ts`** (new): holds the reducer, polls `GET .../retrieve/[jobId]` through `usePolledSWR` with `jobPollInterval`, dispatches `polled` or `not_found`, and calls `onFinished(job)` once when the status leaves `running`. The page uses `onFinished` to `mutate` the project detail and Local_Changes (R1.7).

**`components/project/retrieve-status.tsx`** (new): a banner under the header.
- Running: spinner, "Retrieving N changes from <env>", elapsed time updated each second.
- Succeeded: "Retrieved N components (M files) from <env>", "View local changes" link (sets `tab=changes`), Dismiss.
- Failed: the message, a "Some project files may have changed" line when `filesUnchanged` is false, Retry, Dismiss.
- Lost: "The result of this retrieve is no longer available.", Dismiss.
- Every transition writes to a polite live region (R6.3).

**`lib/projects/retrieve-selection.ts`** (new, pure; replaces `filterChanges` and `toggleId` use in the picker)

```ts
export type PickerChange = { id: string; type: string; name: string; deleted: boolean; lastModifiedDate: string | null; lastModifiedByName: string | null }
export type PickerFilter = { query: string; type: string | null }
export function visibleChanges<T extends PickerChange>(changes: readonly T[], filter: PickerFilter): T[]
export function changeTypes(changes: readonly PickerChange[]): string[]            // sorted, distinct
export function headerState(selected: ReadonlySet<string>, visible: readonly PickerChange[]): 'none' | 'some' | 'all'
export function selectVisible(selected: ReadonlySet<string>, visible: readonly PickerChange[]): Set<string>
export function clearVisible(selected: ReadonlySet<string>, visible: readonly PickerChange[]): Set<string>
export function toggleChange(selected: ReadonlySet<string>, change: PickerChange): Set<string> // no-op for deleted
```

The existing `filterChanges` stays for other callers.

**`components/project/retrieve-panel.tsx`** (new; replaces `RetrievePickerDialog`)
- Props: `projectId`, `open`, `onOpenChange`, `initial?: { sourceEnvId: string; changeIds: string[] }` (for Retry, R1.8), `onStarted(job: RetrieveJobView)`.
- Environment list: a radio group of every environment from `useEnvironments`, each with a status pill; unavailable ones are disabled and show `unavailableReason` (R2.2).
- Change listing: `useOrgDetail` over `.../retrieve/changes?sourceEnvId=…` with `requestJson` as fetcher, so `?refresh=1`, `detail`, and `failure` work. `OrgDetailStatus` shows the Read_Time and Refresh (R2.4). With no data and an error, `ErrorNotice` shows the CLI title, install link, and Retry (R2.13).
- Filters: a search box and a type `<select>` from `changeTypes` (R2.5, R2.6).
- Table: header checkbox (`indeterminate` for `some`), type, name, last modified, modified by. Deleted rows show "Deleted in the org" and a disabled checkbox. Checkbox names are "Select <type> <name>" (R2.16).
- Footer: "N of M selected", Cancel, and Retrieve (disabled while nothing is selected or a start is running).
- On a refusal the sheet stays open with the selection and shows the message (R2.14). On success it closes, and focus returns to the opener through the dialog (R2.15, R2.16).

The changes route must return `lastModifiedDate` and `lastModifiedByName`. The finder's `Change` already carries them; the design only checks the route keeps them and adds them to the client type if missing.

### Project_Page layout

**`components/project/project-header.tsx`** (changed): label as `h1`; a line with the Project_Root (mono) and, with Version_Control on, a `GitBranch` icon and branch; status pills for availability and Version_Control; buttons on the right: Retrieve (primary, disabled while unavailable or running) and Pipeline (link button to `tab=pipeline`, Version_Control only). "← All projects" stays as a breadcrumb.

**`components/project/project-overview.tsx`** (new; replaces the right-column `ProjectSummary`): a 3-cell strip (`grid sm:grid-cols-3`, stacked below `sm`):
- Package directories: the default directory and "+N more" with a tooltip list.
- Last retrieve: source label and relative time, or "Never".
- Local changes: the count and the added/modified/deleted breakdown, linking to the tab.
While unavailable, the strip shows the availability hint instead (R3.8).

**`lib/projects/project-page-state.ts`** (changed): `visibleProjectTabs` returns `files, changes, stories, pipeline, git, settings`, removing `stories`, `pipeline`, `git` while Version_Control is off (R3.5). The default tab becomes `files`. Existing URLs with `tab=changes` keep working.

**`components/project/project-tabs.tsx`** (changed): accepts `counts?: Partial<Record<ProjectTab, number>>` and renders a count badge after the label (R3.6). The tab bar keeps `overflow-x-auto` (R3.13).

**Tab content** (changed, data sources unchanged):
- Files: tree rows get `Folder`/`FolderOpen`/`FileText` icons and the demo's indentation; search and diff stay (R3.9).
- Local changes: the change groups render as a table with a checkbox, type, name, and a status pill per class (R3.10). Commit-to-story and diff panels stay.
- User stories: a table with id, title, feature branch, component count, and stage pills from the board (R3.11).
- Settings: a `<dl>` of folder path, Version_Control, branch, and remote above the existing actions (R3.12).

### Pipeline_Canvas editing

**`lib/pipeline/canvas-edit.ts`** (new, pure)

```ts
export type AddPosition =
  | { kind: 'connector'; fromKey: string; toKey: string }
  | { kind: 'before'; targetKey: string }
export function addPositions(drafts: readonly StageDraft[]): AddPosition[]
export function availableEnvironments<E extends { id: string }>(environments: readonly E[], drafts: readonly StageDraft[]): E[]
export function proposeBranch(label: string, taken: readonly string[]): string
export function insertStage(drafts: readonly StageDraft[], position: AddPosition, stage: { key: string; environmentId: string; envBranch: string }): ResolvedDraft[]
export function removeStage(drafts: readonly StageDraft[], key: string): ResolvedDraft[] // removeDraft by key
export type EditBlocker = { reason: string } | null
export function addBlocker(position: AddPosition, ctx: EditContext): EditBlocker
export function removeBlocker(key: string, ctx: EditContext): EditBlocker
export type EditContext = { drafts: readonly StageDraft[]; activeFromKeys: ReadonlySet<string> }
```

Rules:
- `addPositions`: one `connector` per draft with a destination, and one `before` per draft that no other draft promotes into.
- `insertStage` on `connector A→B`: the new row has `destinationKey = B`, type `test`; A's `destinationKey` becomes the new key. On `before S`: the new row has `destinationKey = S`, type `build` when S was a source, otherwise `test`; no other row changes. The row is inserted just before its destination in the array so `resolveDrafts` ordering stays stable.
- `proposeBranch`: lowercase the label, replace runs of characters outside `[a-z0-9._-]` with `-`, trim `-` and `.`, prefix `env-` if the result is empty or has a reserved prefix (`hasReservedPrefix`), and append `-2`, `-3`, … until it is not in `taken`. The result passes `isValidBranchName`.
- `removeBlocker`: "Production stage" for the Production_Stage; "A pipeline needs at least 2 stages." when `drafts.length <= MIN_STAGES`; "A promotion from <name> is running." when the stage or any stage promoting into it is in `activeFromKeys`.
- `addBlocker` on `connector A→B`: active promotion from A.
- `activeFromKeys` comes from each `DiagramStage`'s `recentRuns`: promotions with status `running` or `awaiting_confirmation` whose source is the stage.

**`components/pipeline-diagram.tsx`** (changed):
- `PipelineDiagramCanvas` takes optional `editing?: { positions: AddPosition[]; onAdd(position); onRemove(stageId); addBlocker(position); removeBlocker(stageId) }`.
- A 24 px round plus button is placed at each connector's midpoint, offset above the count pill, and one is placed `CARD.colGap / 2` left of each source card. Each has an accessible name such as "Add a stage between Dev and QA" or "Add a stage before Dev" (R4.1, R4.2). Disabled ones carry the reason in `title` and `aria-describedby`.
- `StageCard` gains a small `X` remove button in its top-right corner for non-production stages (R5.1). It stops click propagation so the card's open action still works.
- Layout reserves room for the leading plus by adding `CARD.colGap / 2` to the left padding while editing.
- Only the Project_Page Pipeline tab passes `editing`; the setup preview does not.

**`components/pipeline/add-stage-dialog.tsx`** (new): environment `<select>` from `availableEnvironments`, branch input prefilled with `proposeBranch` (editable; a `checkDrafts` issue on the new row shows inline), and a stage type `<select>` (Build/Test) that defaults to the rule above. Save calls `POST pipeline` with `buildSaveBody(insertStage(...))`. On `missingBranches`, the dialog switches to the existing "create missing branches" prompt (`missingBranchesPrompt`, `POST .../pipeline/branches`) (R4.10). On success it closes, the diagram `mutate`s, and focus moves to the new card by `data-stage-id` (R4.11).

**`components/pipeline/remove-stage-dialog.tsx`** (new): a confirmation naming the stage, the stages that will promote into its destination, and its story count from the board. It states that the environment and branch are kept (R5.2, R5.4). Confirm saves `buildSaveBody(removeStage(...))`. On success focus moves to the destination card (R5.8).

The page's announcer writes "Added QA to the pipeline." or "Removed QA from the pipeline." (R6.3).

## Data Models

No storage changes. New wire type:

```ts
// GET /api/projects/[id]/retrieve/[jobId]
type RetrieveJobResponse = { job: RetrieveJobView }
```

`POST /api/projects/[id]/retrieve` keeps its `{ job }` body; the client maps it through the same `RetrieveJobView` fields it reads (`id`, `status`, `startedAt`, `sourceLabel`, `selection`).

## Error Handling

| Situation | Behaviour |
|---|---|
| Job id unknown, other project, other mode | 404 `job_not_found`; Retrieve_Status shows "lost" and stops polling |
| Polling request fails (network, 5xx) | `usePolledSWR` keeps the last job and retries on the next interval; the banner shows "Checking the retrieve…" |
| Retrieve refused (`retrieve_running`, `environment_unavailable`, …) | Panel stays open with the selection and shows the message |
| Change listing fails with data | `OrgDetailStatus` warning; table stays |
| Change listing fails without data | `ErrorNotice` with CLI title, install link, Retry |
| Pipeline save refused (`promotion_in_progress`, `duplicate_branch`, …) | Add dialog stays open with values; remove dialog stays open; message shown |
| Save succeeds with missing branches | Branch creation prompt; declining leaves the saved pipeline and marks stages not runnable as today |
| Client blocker wrong (run started elsewhere) | Server refusal shown as above |

## Testing Strategy

- **Property tests** (fast-check, ≥100 runs each, file names `*.property.test.ts`, tagged `Feature: project-page-ux, Property N`) for the pure modules: `retrieve-job-view.ts`, `retrieve-selection.ts`, `canvas-edit.ts`.
- **Route tests** for the Retrieve_Job_Route in sample mode: running, succeeded, failed (redacted message, `filesUnchanged`), 404 for unknown id, other project, and other mode.
- **Reducer example tests** for `retrieveStatusReducer` and `jobPollInterval`, including `not_found` while running and dismiss.
- **DOM tests** (jsdom, `@testing-library/react`, as in `components/org-detail-screens.dom.test.tsx`):
  - Retrieve_Panel: environment list with a disabled one, filtering, header checkbox select/clear, deleted rows, refusal keeps selection, start closes and focus returns, Retry reopens with the same selection.
  - Retrieve_Status: running → succeeded reloads detail and changes; running → failed shows message and Retry; 404 → lost.
  - Project_Page: header pills and buttons, overview strip, tab order with Version_Control on and off, tab count.
  - Pipeline_Canvas: plus buttons present with names, add on a connector saves the right body and focuses the new card, refused save keeps the dialog, remove confirmation text, remove saves the right body, disabled controls with reasons, no controls without a pipeline.
- **Integration**: an existing sample-mode pipeline route test is extended to remove a stage and check the branch still exists (R5.4).
- Not automated: side sheet width and the narrow-viewport stacking (R2.1, R3.13), and visual token use (R6.1, R6.2); checked by review.

## Correctness Properties

### Property 1: Job view and access

*For any* generated Retrieve_Job and any lookup `(projectId, mode)`, `visibleJob` returns the job exactly when the job's project and mode match the lookup, and `toRetrieveJobView` of a returned job has `componentCount = componentIds.length`, `fileCount = files.length`, `selectedCount` equal to the selection's size, the same status, times, and message, and no `files` or `error` field.

**Validates: Requirements 1.1, 1.2**

### Property 2: Change filter

*For any* list of Changes and any filter `(query, type)`, `visibleChanges` returns exactly the Changes whose type or name contains the trimmed query ignoring case and, when `type` is set, whose type equals it, in their original order.

**Validates: Requirements 2.5, 2.6**

### Property 3: Header checkbox selection

*For any* Changes, selection, and visible subset, `selectVisible` returns the selection plus every non-deleted visible Change, `clearVisible` returns the selection minus every visible Change, neither changes a hidden Change's membership, and after any sequence of `toggleChange`, `selectVisible`, and `clearVisible` the selection contains no deleted Change.

**Validates: Requirements 2.7, 2.8, 2.9**

### Property 4: Add positions

*For any* valid pipeline graph, `addPositions` returns exactly one `connector` per stage with a destination and one `before` per stage that no stage promotes into, with no duplicates.

**Validates: Requirements 4.1**

### Property 5: Offered environments

*For any* environments and stage list, `availableEnvironments` returns exactly the environments whose id is not a stage's environment, in their original order.

**Validates: Requirements 4.4**

### Property 6: Proposed branch

*For any* label string and set of taken branch names, `proposeBranch` returns a name that passes `isValidBranchName`, has no reserved prefix, and is not in the taken set.

**Validates: Requirements 4.5**

### Property 7: Inserting a stage

*For any* valid pipeline graph, any position from `addPositions`, and a new environment not in the pipeline, `insertStage` returns a valid graph with one more stage. On `connector A→B` the new stage promotes into B and A promotes into the new stage; on `before S` the new stage promotes into S. Every other stage's destination is unchanged.

**Validates: Requirements 4.6, 4.7**

### Property 8: Removing a stage

*For any* valid pipeline graph and any non-production stage S, `removeStage` returns a valid graph without S in which every stage that promoted into S promotes into S's destination and every other destination is unchanged. Inserting a stage on any position and then removing it returns the original destinations.

**Validates: Requirements 5.3**

### Property 9: Edit blockers

*For any* valid pipeline graph and set of stages with an Active_Promotion, `removeBlocker(S)` is non-null exactly when S is the Production_Stage, the graph has at most 2 stages, or S or a stage promoting into S has an Active_Promotion; and `addBlocker(connector A→B)` is non-null exactly when A has an Active_Promotion.

**Validates: Requirements 4.9, 5.5, 5.6**

# Design Document: Pipeline Diagram, Project Page, Namespaces, and Org History Tracking

## Overview

This feature has four parts that share the existing CLI, Git, storage, and change-feed layers:

1. **Pipeline_Diagram and branching pipelines.** Pipeline_Stages gain a `stageType` and a `destinationStageId`. A pure layout function turns the stage tree into card positions and connector paths. The diagram renders cards as HTML and connectors as SVG, with Ahead_Count and Behind_Count computed from Story_Stage_Status.
2. **Project_Page.** The page is rebuilt as a header, a summary panel, and URL-addressable tabs. New file routes serve a lazy File_Tree, file search, and file contents. The Source_Viewer highlights code on the server and reuses the existing side-by-side diff component.
3. **Namespaces.** Changes gain `namespace` and `installed` fields, from the CLI's `namespacePrefix` and `manageableState`, plus the org's installed package namespaces. A pure `displayName` function strips the prefix. Lists hide Installed_Components by default and gain a namespace filter.
4. **Org_Tracker.** An OpenDeploy-managed Git repository holds one History_Branch per tracked Environment. A Sync reads SetupAuditTrail since the Sync_Point, maps sections to metadata types, lists those types to find changed Tracked_Components by last-modified date, retrieves only those, and commits. `compareChanges` reads tracked components from History_Branches and retrieves only the rest.

It depends on the `compare-retrieve-errors` fix: syncs and comparisons can retrieve many components in one call, and need the manifest fallback and the created package directory.

### Key decisions

1. **A tree pipeline with one destination per stage.** Each non-production stage has exactly one `destinationStageId`. Several stages may share it. This covers the reference picture (TESTING and HOTFIX both into PROD) without introducing merge rules for one stage feeding two destinations. Promotions, Back_Promotions, and "missing stories" use reachability along destination links instead of `position`. `position` stays as the stacking order within a diagram column and for stable ordering.
2. **Layout is a pure function, and rendering is dumb.** `layoutPipeline(stages)` returns columns, card rectangles, and connector paths with label anchors. Tests check geometry rules without a browser. Cards are positioned HTML elements, so text wraps and stays accessible, and connectors are one SVG layer under them.
3. **Server-side highlighting with Shiki.** The Source_Viewer must highlight Apex, Visualforce, and the web languages. Shiki includes TextMate grammars for `apex`, `html`, `xml`, `javascript`, `typescript`, `css`, `json`, `yaml`, and `markdown`. It runs in the file content route, using the JavaScript regex engine (no WASM), with only those grammars loaded. It returns escaped HTML, so the browser bundle does not grow. This is one new dependency (`shiki`). The alternative, a hand-written tokenizer, would need its own grammar for Apex and is harder to get right.
4. **One History_Repository, one branch and worktree per Environment.** The repository is `<Data_Directory>/org-history/repo` and is created with `git init` and an empty root commit. Each History_Branch `org/<Environment id>` starts from that root and is checked out in its own worktree at `<Data_Directory>/org-history/worktrees/<Environment id>`. Syncs of different Environments then write in parallel without switching branches. The repository has no Remote (R9.6) and its own local `user.name` and `user.email`. It is never the Local_User's repository.
5. **History files are stored exactly as a retrieve writes them.** A Sync retrieves into a Staging_Project with `--output-dir`, the same way `compareChanges` does. It then copies the files to the worktree under the same retrieve-relative paths. `tracked_components.paths` records those paths. A comparison side read from history is therefore byte-for-byte the input a live retrieve would have given `compareChange` (R11.6).
6. **SetupAuditTrail narrows, last-modified dates decide.** An Audit_Entry's `Section` maps to metadata types through a shipped table. An unknown section counts as "all tracked types" (R10.3, R13.3), so a gap in the table costs a type listing rather than leaving history stale. For each affected type, `sf org list metadata` gives every component's `lastModifiedDate`. A Tracked_Component is re-retrieved when its date moved past the stored one, or when it is new. On orgs with Source_Tracking, `SourceMember` adds exact names (R10.5).
7. **Comparisons check freshness first, within a time budget.** Before a comparison, `ensureFresh(env)` runs an audit check and a sync of the affected components, with a 30-second budget per Environment. If the check fails or runs out of time, that side falls back to a live retrieve for all its Changes (R11.3). The screen labels each side's origin (R11.4).
8. **Deployments never read history** (R11.7). The Deploy_Runner is unchanged.

## Architecture

```mermaid
flowchart TB
  subgraph UI
    PD[Pipeline_Diagram]
    PP[Project_Page tabs]
    SV[Source_Viewer]
    CL[Change lists + review]
    TS[Environment tracking settings]
  end
  subgraph Server
    PG[lib/pipeline/graph.ts<br/>validate, reach, layout, counts]
    PF[lib/projects/files.ts<br/>tree, search, content]
    HL[lib/projects/highlight.ts<br/>Shiki]
    NS[lib/changes/namespace.ts]
    CF[Change_Finder]
    OT[lib/org-history/tracker.ts]
    AM[lib/org-history/audit-map.ts]
    HR[lib/org-history/repo.ts<br/>Git_Runner]
    CMP[lib/salesforce/compare.ts<br/>hybrid sides]
    MON[Monitor_Lease holder<br/>sync scheduler]
  end
  GW[CliOrgGateway]
  DB[(Local_Database)]
  REPO[(org-history/repo<br/>org/&lt;env id&gt; branches)]

  PD --> PG --> DB
  PP --> PF --> HL
  SV --> PF
  CL --> CF --> NS --> GW
  TS --> OT
  MON --> OT
  OT --> AM
  OT --> GW
  OT --> HR --> REPO
  OT --> DB
  CMP --> OT
  CMP --> HR
  CMP --> GW
```

### Sync sequence

```mermaid
sequenceDiagram
  participant T as Org_Tracker
  participant G as Gateway (sf)
  participant R as History_Repository
  participant D as Local_Database
  T->>D: read Tracking_Selection, Sync_Point, tracked_components
  T->>G: data query SetupAuditTrail WHERE CreatedDate > auditAt
  T->>T: affected types = map(sections) ∩ tracked types
  loop each affected type
    T->>G: org list metadata --metadata-type T
  end
  opt org has Source_Tracking
    T->>G: SourceMember changed since syncedAt
  end
  T->>T: candidates (changed or new), deleted
  T->>G: project retrieve start (candidates) into Staging_Project
  T->>R: copy files into worktree, remove deleted, git add, commit if changed
  T->>D: update tracked_components and Sync_Point (successes only), record Sync
```

## Components and Interfaces

### Pipeline graph (`lib/pipeline/graph.ts`, new)

```ts
export type StageType = 'build' | 'test' | 'production'
export type StageNode = { id: string; position: number; destinationStageId: string | null; stageType: StageType }

export type GraphIssue =
  | { kind: 'production_count'; count: number }            // R2.3
  | { kind: 'loop'; stageIds: string[] }                   // R2.4
  | { kind: 'production_type'; stageId: string }           // R2.5: Production type on a non-production stage, or other type on it
  | { kind: 'unknown_destination'; stageId: string }

export function validatePipelineGraph(stages: readonly StageNode[]): GraphIssue[]
export function productionStage(stages: readonly StageNode[]): StageNode
export function higherStages(stages: readonly StageNode[], stageId: string): Set<string>   // R2.8
export function lowerStages(stages: readonly StageNode[], stageId: string): Set<string>
export function distanceToProduction(stages: readonly StageNode[], stageId: string): number
export function fromLinear(stages: readonly { id: string; position: number }[]): StageNode[]  // R2.6
```

- `validatePipelineGraph` reports every issue, so the setup screen can show them together.
- `fromLinear` sets the destination of each stage to the stage at the next position. It sets `production` on the last stage, `build` on the first stage, and `test` on the stages between. A one-stage pipeline has a single `production` stage.
- Promotion code (`lib/pipeline/promotion-runner.ts`, `stories.ts`, the back-promotion service) replaces `position + 1` with `destinationStageId`, and replaces `position >` and `position <` comparisons with `higherStages` and `lowerStages` (R2.7, R2.8).
- Changing a stage's destination is refused while `promotions.listActive()` holds a Promotion whose source is that stage (R2.10).

### Diagram layout and counts (`lib/pipeline/diagram.ts`, new)

```ts
export const CARD = { width: 200, height: 72, colGap: 96, rowGap: 16 } as const
export type CardBox = { stageId: string; column: number; row: number; x: number; y: number; w: number; h: number }
export type Connector = { from: string; to: string; path: string /* SVG d */; label: { x: number; y: number } }
export function layoutPipeline(stages: readonly StageNode[]): { width: number; height: number; cards: CardBox[]; connectors: Connector[] }

export function stageCounts(
  stages: readonly StageNode[],
  presence: ReadonlyMap<string, ReadonlySet<string>>,   // stageId -> User_Story ids present
): Map<string, { ahead: string[]; behind: string[] }>    // keyed by source stage id
export function stageStatus(latestRunIntoStage: { status: PipelineRunStatus } | null): 'succeeded' | 'running' | 'failed' | 'none'
```

- **Columns.** A stage's column is `maxDistance − distanceToProduction(stage)`, so production is the rightmost column (R1.3). Stages in one column are ordered by `position` and stacked with `rowGap` (R1.4).
- **Rows.** Each column is centered vertically on the rows of the stages it feeds. Production is centered on all its inputs, as in the picture.
- **Connectors.** Each one runs from the right edge of the source card to the left edge of the destination card, with an elbow at the midpoint of the column gap. Connectors into the same destination share the vertical segment, which is the join in R1.4. The label anchor sits on the horizontal segment just right of the source card, where the "13 → 1 ←" pill goes (R1.5).
- **Counts.** `ahead = present(s) − present(dest(s))`. `behind = (present(dest(s)) ∪ ⋃ present(h) for h in higherStages(dest(s))) − present(s)` (R1.5). Presence follows the existing rule: the starting stage, or a Story_Stage_Status of deployed.
- **Status.** `succeeded` maps to succeeded. `running` maps to running. `failed` and `blocked` map to failed. `canceled` and no run map to none (R1.9).

### Pipeline_Diagram UI (`components/pipeline-diagram.tsx`, new; replaces the board in `pipeline-board-screen.tsx`)

- A header with the rocket icon, the "Pipeline" label, and a `<select>` of projects that have a Pipeline (`GET /api/pipelines`) (R1.11).
- A scroll container with `overflow-x: auto` and a fixed inner width from the layout (R1.12). The SVG is absolutely positioned under the cards.
- Each card is a button showing the status icon (`CircleCheck`, `Loader` spinning, `CircleX`, or nothing), `LABEL`, `Branch <envBranch>`, and `Stage <Build|Test|Production> Stage`. It is dimmed and shows an "Unavailable: reason" line when the Environment is unavailable (R1.2, R1.9, R1.10).
- The count pill has two buttons, `n →` and `m ←`, that open the existing `PromoteDialog` or `BackPromoteDialog` prefiltered to those stories (R1.6, R1.7).
- Clicking a card opens a side sheet with the stage's stories and the latest 5 Pipeline_Runs into it (R1.8).
- Data comes through SWR with a 3-second refresh while any run is active and 15 seconds otherwise, plus a refresh on change-feed events for `pipeline_run` (R1.13).

### Pipeline setup (`components/pipeline-setup-screen.tsx`)

Each stage row gains a "Promotes into" select (other stages, or "Production (end)") and a "Stage type" select. The production stage's type is fixed to Production. The issues from `validatePipelineGraph` show inline, and saving is disabled while any issue remains (R2.2 to R2.5). A preview renders the Pipeline_Diagram from the unsaved stages.

### Project_Page (`app/(workspace)/projects/[id]/page.tsx`, `components/project/*`)

| Component | Content |
| --- | --- |
| `ProjectHeader` | label, Project_Root, Available and Version control badges, current branch chip, Retrieve button (R3.1) |
| `ProjectTabs` | Local changes, Files, Git, User stories, Pipeline, Settings. Git, User stories, and Pipeline are hidden while Version_Control is off (R3.2, R3.3) |
| `ProjectSummary` | Package_Directories and last Project_Retrieve. It is a right column at `lg` and wider, and stacks above the tabs below that (R3.4) |
| `LocalChangesTab` | grouped list, baseline line, filters, selection actions, and Source_Viewer split pane (R4) |
| `FilesTab` | File_Tree, search box, and Source_Viewer (R5) |
| `GitTab` | the existing `git-panel` split into Branches, Working tree and commit, and Remote panels. Fetch, Pull, and Push render only with a Remote (R3.7) |
| `StoriesTab`, `PipelineTab` | the existing stories screen and the new Pipeline_Diagram |
| `SettingsTab` | label, Version_Control toggle, Remote settings, remove project (R3.6) |

The URL state is `?tab=<changes|files|git|stories|pipeline|settings>&path=<root-relative file>`, encoded and decoded by `projectPageState.parse` and `projectPageState.serialize`. Unknown values fall back to `changes` (R3.5).

### Local changes (`components/project/local-changes-tab.tsx`, `lib/projects/local-changes-view.ts`)

- `groupLocalChanges(changes)` groups by metadata type, sorted by type and then Display_Name, with an added, modified, or deleted chip and a namespace badge (R4.1).
- `filterLocalChanges(changes, { text, types, kinds, namespaces })` applies all non-empty filters with AND. Text matches the full name or the Display_Name, ignoring case (R4.4, R6.6).
- Selecting a change loads `GET /api/projects/[id]/files/diff?path=` for each of its files and shows them in the existing `side-by-side-diff`, with an inline mode toggle (R4.3).
- The actions bar has Stage and Unstage (the existing `git/stage` route with the component's paths), Commit (the existing commit route), Add to user story (the existing story commit route), and Deploy selected (opens `new-deployment-dialog` with a project source and the selected ids) (R4.5, R4.6). Refresh calls `getLocalChanges` again (R4.7).

### Files (`lib/projects/files.ts`, new) and routes

```ts
export type FileEntry = { name: string; path: string; kind: 'dir' | 'file'; size?: number; changeKind?: 'added' | 'modified' | 'deleted' }
export async function listDir(project: LocalProject, relDir: string): Promise<FileEntry[]>          // R5.1, R5.2, R5.4
export async function searchFiles(project: LocalProject, query: string, limit = 200): Promise<string[]> // R5.3
export async function readFileView(project: LocalProject, relPath: string): Promise<FileView>           // R5.5–R5.8
export function classifyContent(bytes: Buffer, size: number): 'text' | 'binary' | 'too_large'           // R5.8
```

- Every function resolves paths with `resolveProjectPath`, then `realpath`, and requires the result to lie inside one Package_Directory's real path (R5.9). `relDir = ''` lists the Package_Directories themselves.
- `classifyContent` returns `too_large` above 2 MB. It returns `binary` when the first 8 KB contains a NUL byte or is not valid UTF-8. Otherwise it returns `text`.
- `readFileView` returns `{ path, size, kind, language, html?, text?, component?: { type, fullName, displayName, namespace, files } }`. The `component` field comes from the existing `component-map.ts` (R5.6). `language` comes from the file extension: `.cls` and `.trigger` → apex, `.page` and `.component` → html, `.js` → javascript, `.ts` → typescript, `.html` → html, `.css` → css, `*-meta.xml` and `.xml` → xml, `.json` → json, `.yaml` and `.yml` → yaml, `.md` → markdown. Anything else is plain text.
- `searchFiles` walks the Package_Directories breadth-first, matches the path's base name and relative path against the query (case-insensitive substring), skips `node_modules` and dot-folders, and stops after `limit` matches.
- `lib/projects/highlight.ts` creates one Shiki highlighter per process, lazily, with the JavaScript regex engine, the listed grammars, and the `github-light` theme. `highlight(text, lang)` returns HTML with line numbers added through a transformer (R5.5).

| Route | Purpose |
| --- | --- |
| `GET /api/projects/[id]/files?dir=` | `listDir` |
| `GET /api/projects/[id]/files/search?q=` | `searchFiles` |
| `GET /api/projects/[id]/files/content?path=` | `readFileView` |
| `GET /api/projects/[id]/files/diff?path=` | baseline and current text of one file. The baseline is the Retrieve_Snapshot copy or `git show HEAD:<path>` |

The Source_Viewer has Copy path and Copy contents buttons that use the Clipboard API (R5.10). For a changed file it has a "Show changes" toggle (R5.7).

### Namespaces (`lib/changes/namespace.ts`, new)

```ts
export type NamespaceContext = { installed: ReadonlySet<string>; own: string | null }   // lower-cased prefixes
export function detectNamespace(change: { type: string; fullName: string; namespacePrefix?: string | null }, ctx: NamespaceContext): string | null
export function isInstalledComponent(change: { manageableState?: string | null; namespace: string | null }, ctx: NamespaceContext): boolean
export function displayName(type: string, fullName: string, namespace: string | null): string
export function matchesSearch(change: { fullName: string; displayName: string }, text: string): boolean
```

- `detectNamespace` uses the CLI's `namespacePrefix` when it is non-empty (R6.1). Otherwise it splits the full name into parts on `.` and `/`, and for `Layout` also on the first `-`. It returns the first known prefix (installed or own) that some part starts with, followed by `__`, compared ignoring case (R6.2). It never changes the change id (R6.5).
- `isInstalledComponent` is true when `manageableState` is `installed`, `installedEditable`, `deprecated`, or `deprecatedEditable`. Otherwise it is true when the namespace is in `ctx.installed` and is not `ctx.own` (R7.1, R7.7).
- `displayName` strips `<ns>__` from the start of each part, compared ignoring case. It keeps the separators and any `__c`, `__r`, or `__mdt` suffix (R6.4).
- The context comes from `sf package installed list --target-org <org>` (`SubscriberPackageNamespace` values) and `sf data query --query "SELECT NamespacePrefix FROM Organization"`, cached per org for 10 minutes (R6.7).
- `OrgChange` (`SourceChange`) gains `namespace: string | null`, `displayName: string`, and `installed: boolean`. `parseMetadataList` reads `namespacePrefix` and `manageableState`. `parseSourceMembers` has neither, so it relies on detection.
- `filterChangeList(changes, { showInstalled, namespaces })` returns `{ visible, hiddenInstalledCount, namespaceCounts }` (R7.2 to R7.4). `namespaceCounts` includes a `null` key for "No namespace".
- The "Show managed package components" setting is stored as `Settings.showManagedComponents` (default `false`) (R7.6). Selecting an Installed_Component shows an inline warning (R7.5).
- The change selection screen, deployment review, and Local changes render `<ComponentName displayName namespace />`. The full name is available in a tooltip (R6.3).

### Org_Tracker (`lib/org-history/*`, new)

```ts
// selection.ts
export type TrackingSelection = { all: boolean; types: string[]; components: string[] }      // Type:FullName
export function validateSelection(s: TrackingSelection): Result<TrackingSelection>             // R8.2, R8.5
export function isTracked(s: TrackingSelection, changeId: string): boolean                     // R8.2, R8.8
export function trackedTypes(s: TrackingSelection): Set<string>                                // all → SUPPORTED_METADATA_TYPES

// audit-map.ts
export const SECTION_TYPES: Record<string, readonly string[]>   // e.g. 'Apex Class' → ['ApexClass'], 'Flows' → ['Flow']
export const OBJECT_LEVEL_TYPES = ['CustomObject', 'CustomField', 'ValidationRule', 'Layout', 'RecordType'] as const
export function affectedTypes(entries: readonly AuditEntry[], tracked: ReadonlySet<string>): { types: Set<string>; unmappedSections: string[] }

// plan.ts
export function planSync(input: {
  selection: TrackingSelection
  stored: ReadonlyMap<string, { lastModified: string }>          // tracked_components
  listings: ReadonlyMap<string, ReadonlyMap<string, string>>     // type -> fullName -> lastModifiedDate
  sourceTrackingChanged: ReadonlySet<string>
  full: boolean
}): { retrieve: string[]; delete: string[] }

export function advanceSyncPoint(prev: SyncPoint, processed: { entries: AuditEntry[]; succeeded: Map<string, string> }): SyncPoint

// tracker.ts
export interface OrgTracker {
  getStatus(envId: string): Promise<TrackingStatus>
  saveSettings(envId: string, input: { enabled: boolean; intervalMinutes: number; selection: TrackingSelection }): Promise<Result<TrackingStatus>>
  syncNow(envId: string, kind: 'manual' | 'full'): Promise<Result<SyncRecord>>
  ensureFresh(envId: string, budgetMs: number): Promise<{ ok: true; syncedAt: string } | { ok: false; reason: string }>
  readComponent(envId: string, changeId: string, commit?: string): Promise<Map<string, string> | null>
  history(envId: string, changeId: string): Promise<HistoryVersion[]>
  deleteHistory(envId: string): Promise<Result<null>>
}
```

- **Audit query.** `SELECT Id, CreatedDate, CreatedBy.Name, Action, Section, Display FROM SetupAuditTrail WHERE CreatedDate > <auditAt ISO> ORDER BY CreatedDate ASC, Id ASC LIMIT 2000`, repeated from the last row while 2,000 rows come back (R10.1). The ISO date is generated by OpenDeploy, not user input.
- **`affectedTypes`.** A section in `SECTION_TYPES` adds its types. A section that starts with `Customize ` or equals `Custom Objects` adds `OBJECT_LEVEL_TYPES` (R13.2). Any other section adds every tracked type and is reported in `unmappedSections` (R10.3, R13.3, R13.4). The result is always intersected with the tracked types. The table covers at least the sections for Apex classes, triggers, pages, Lightning components, flows, objects and fields, validation rules, layouts, permission sets, and profiles (R13.1).
- **`planSync`.** For each affected type `T`, and for each component `c` of `T` in `listings[T]` with `isTracked(selection, c)`: `c` is retrieved when `stored[c]` is missing or `listings[T][c] > stored[c].lastModified`. Stored components of `T` that are absent from `listings[T]` are deleted (R10.4, R10.7). `sourceTrackingChanged ∩ tracked` is added to the retrieve set (R10.5). With `full`, every tracked component in the listings is retrieved (R10.11). Components removed from the selection are deleted (R8.6). The first Sync is `full` (R9.3).
- **Retrieve and commit.** The candidates are retrieved with `gateway.retrieve` into a Staging_Project's `out` folder (R10.6). For each retrieved component, the Org_Tracker deletes its old `paths` from the worktree, copies the new files, and records the new paths. It then runs `git add -A`, and runs `git commit` only when `git status --porcelain` is non-empty (R9.4, R9.5). The commit message is `Sync <env label>: <n> changed, <m> deleted`, followed by the changed ids and the Audit_Entry lines (`<date> <user> <section>: <display>`).
- **Sync_Point.** `advanceSyncPoint` moves `auditAt` to the newest processed entry and stores `lastModified` only for components whose retrieve succeeded. Failed components keep their old dates, so they are selected again (R10.8). A failed Sync stores nothing new and records the error (R10.9).
- **Scheduling.** A `TrackerScheduler` runs in the Monitor_Lease holder. Every 30 seconds it starts Syncs for Environments whose `lastCheckAt + intervalMinutes` has passed, with at most 2 concurrent Syncs. `org_syncs` has a partial unique index allowing one active Sync per Environment (R9.7). "Sync now" and "Full resync" insert a Sync directly (R10.10, R10.11).
- **`ensureFresh`.** If a Sync is active for the Environment, it waits for it. Otherwise it runs a `pre_compare` Sync. It gives up after `budgetMs`, and the Sync keeps running in the background.
- **History.** `history` runs `git log --format=%H%x09%cI%x09%s -- <paths>` on the History_Branch, and parses the Audit_Entry users from the commit body (R12.1). `readComponent(env, id, commit)` runs `git show <commit>:<path>` for each recorded path (R12.2, R12.3).
- **Delete.** `deleteHistory` removes the worktree (`git worktree remove --force`), deletes the branch, and deletes the database rows (R9.8). Turning tracking off keeps everything (R8.7).

### Hybrid comparison (`lib/salesforce/compare.ts`)

`CompareChangesOptions` gains:

```ts
historySides?: {
  source?: { envId: string }; target?: { envId: string }
  live?: boolean                       // "Compare live" (R11.5)
  tracker?: OrgTracker
}
```

For each side:

1. If `live` is set, or the Environment has no tracking, retrieve every id (R11.3, R11.5).
2. Otherwise run `ensureFresh(env, 30_000)`. On failure, retrieve every id and set `origin = { kind: 'live', reason }` (R11.1, R11.3).
3. On success, partition the ids into `tracked` (`isTracked` and a `tracked_components` row exists) and `rest`. Read `tracked` with `readComponent` and retrieve `rest` with the existing `retrieveSide`. Merge the two `SideResult` maps (R11.2).

Each `ChangeComparison` gains `origins: { source: Origin; target: Origin }`, where `Origin = { kind: 'history'; syncedAt } | { kind: 'live' }`. The review screen and the change source dialog show "History · synced 10:42" or "Live" chips (R11.4). The comparison itself still runs through `compareChange`, so equal inputs give equal results (R11.6). `deployments/service.ts` keeps calling `gateway.retrieve` directly (R11.7).

### Tracking settings UI and routes

- On the environment settings screen, each Environment row gets a "Tracking" button that opens a sheet. The sheet has an On/Off switch, the interval (5 to 1,440 minutes), a selection editor (type chips from the supported types, a component picker using `listChanges`, and an "All supported metadata" checkbox that shows a live count before saving), the last Syncs with result and counts, and the Sync now, Full resync, and Delete history buttons, with confirmation for the last one (R8.1 to R8.3, R9.8, R10.10, R10.11).
- The change selection screen has "Track selected" in its selection bar (R8.4). The change source dialog has a "Track this component" link when the component is untracked (R12.4).
- Routes: `GET/PUT /api/environments/[id]/tracking`, `POST /api/environments/[id]/tracking/sync` (`{ full?: boolean }`), `DELETE /api/environments/[id]/tracking/history`, `GET /api/environments/[id]/history?changeId=`, and `GET /api/environments/[id]/history/version?changeId=&commit=`.

### MCP (`mcp/tools/environments.ts`)

`get_change_diff` and the other comparison tools pass `historySides`, using the same rules as the screens (R14.1). A new read tool, `get_tracking_status { environment }`, returns `{ enabled, selection: { all, types, componentCount }, lastSync: { at, status, changed } | null }` and needs `read-only` (R14.2). No mutating tracking tool is added (R14.3).

### Sample mode

The sample pipeline seeds DEV (build) → INT (build) → TESTING (test) → PROD, and HOTFIX (test) → PROD (R15.1). Sample Changes include `CHANNEL_ORDERS__` classes (installed) and `myns__` components (own namespace) (R15.2). `SampleOrgTracker` generates Audit_Entries on a timer, edits sample component content, and writes to `<Data_Directory>/org-history-sample`. It never starts `sf` (R15.3).

## Data Models

These tables are added in the next free Schema_Migration (number 7 if `org-lifecycle-management` and `bulk-data-migration` land first):

```sql
ALTER TABLE pipeline_stages ADD COLUMN stage_type TEXT NOT NULL DEFAULT 'test'
  CHECK (stage_type IN ('build', 'test', 'production'));
ALTER TABLE pipeline_stages ADD COLUMN destination_stage_id TEXT REFERENCES pipeline_stages(id);
-- Data step (R2.6): destination = next position; last stage production; first stage build.

CREATE TABLE tracking_settings (
  env_id TEXT PRIMARY KEY REFERENCES environments(id),
  enabled INTEGER NOT NULL,
  interval_minutes INTEGER NOT NULL CHECK (interval_minutes BETWEEN 5 AND 1440),
  selection_json TEXT NOT NULL,
  last_check_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE tracking_sync_points (
  env_id TEXT PRIMARY KEY REFERENCES environments(id),
  audit_at TEXT,                 -- newest processed Audit_Entry CreatedDate
  audit_id TEXT,                 -- its Id, for ties at the same CreatedDate
  synced_at TEXT NOT NULL
);

CREATE TABLE tracked_components (
  env_id TEXT NOT NULL REFERENCES environments(id),
  change_id TEXT NOT NULL,       -- Type:FullName
  last_modified TEXT NOT NULL,
  paths_json TEXT NOT NULL,      -- retrieve-relative paths in the worktree
  last_commit TEXT NOT NULL,
  PRIMARY KEY (env_id, change_id)
);

CREATE TABLE org_syncs (
  id TEXT PRIMARY KEY,
  env_id TEXT NOT NULL REFERENCES environments(id),
  kind TEXT NOT NULL CHECK (kind IN ('scheduled', 'manual', 'full', 'pre_compare', 'initial')),
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  changed_count INTEGER NOT NULL DEFAULT 0,
  deleted_count INTEGER NOT NULL DEFAULT 0,
  unmapped_sections_json TEXT NOT NULL DEFAULT '[]',
  commit_sha TEXT,
  error_message TEXT,
  owner_id TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE UNIQUE INDEX org_syncs_one_active ON org_syncs (env_id) WHERE status = 'running';
```

`Settings` gains `showManagedComponents: boolean` (default `false`). The existing settings row stores it, so no table change is needed. `PipelineStage` and `NewStage` gain `stageType` and `destinationStageId`. `pipelines.save` validates with `validatePipelineGraph` before writing. Environments are mode-scoped, so sample-mode tracking rows never mix with CLI rows.

## Error Handling

| Code | When | HTTP |
| --- | --- | --- |
| `pipeline_invalid` | `validatePipelineGraph` issues (listed) | 400 |
| `promotion_in_progress` | destination change while a Promotion runs | 409 |
| `path_outside_project` | file route path escapes the Package_Directories | 400 |
| `file_not_found` | missing file | 404 |
| `invalid_tracking_selection` | bad id or unsupported type | 400 |
| `sync_in_progress` | Sync now while one runs (returns the running Sync) | 409 |
| `audit_unavailable` | SetupAuditTrail query refused (for example missing "View Setup and Configuration") | Sync fails and the message is shown. Comparisons fall back to live |
| `history_missing` | the worktree or branch is missing or corrupt | the tracker recreates the worktree from the branch, or marks the Environment for a full resync |

A failed Sync never blocks a comparison. That side is retrieved live and labeled with the reason.

## Testing Strategy

- **Property tests** with `fast-check` 4 on `vitest` 5, at least 100 runs each. Files are tagged `Feature: pipeline-project-ux-and-org-tracking, Property N`. There is one test per property below.
- **Unit and example tests**: `fromLinear` for one-stage and five-stage pipelines. Audit query paging with fixtures. The `SECTION_TYPES` coverage list (R13.1). Language detection by extension (R5.5). Shiki output escaping of `<script>` in file content. `sf package installed list` and Organization parsers. The installed-namespace cache with a fake clock (R6.7). Stage status icons (R1.9). Commit-only-on-change with a temporary Git repository (R9.5).
- **Component tests**: the Pipeline_Diagram for the reference shape (5 stages with a HOTFIX branch), with count buttons opening the right dialogs (R1.1, R1.2, R1.6 to R1.8, R1.10 to R1.12). Project_Page tabs hidden without Version_Control (R3.3). The Local changes actions bar (R4.5, R4.6). The File_Tree expanding and marks (R5.1, R5.2, R5.4). The Source_Viewer too-large and binary states (R5.8). Namespace badges and the hidden count (R6.3, R7.3, R7.5). The tracking sheet (R8.1 to R8.3).
- **Integration (temporary Git repositories, fake CLI)**: first Sync, an incremental Sync after an Audit_Entry, a deleted component, a removed selection item, Delete history, and two Environments syncing in parallel (R8.6, R8.7, R9.1 to R9.8, R10.6, R10.10, R10.11). A hybrid comparison with a mix of tracked and untracked ids and a failed `ensureFresh` (R11.1 to R11.5). History versions and a diff between two commits (R12.1 to R12.3). Deployment staging still calls `gateway.retrieve` (R11.7). Pipeline refresh after a run status change (R1.13).
- **Migration test**: a database at the previous version with a linear pipeline upgrades and passes `validatePipelineGraph` (R2.6).
- **Smoke**: the History_Repository has no Remote after any operation (R9.6). The MCP catalog snapshot includes `get_tracking_status` and no mutating tracking tool (R14.2, R14.3). Sample mode starts no `sf` process (R15.3).

## Correctness Properties

### Property 1: Pipeline graph validation

*For all* generated stage sets (random destinations, including self loops, longer loops, dangling ids, zero or several stages without a destination, and random stage types), `validatePipelineGraph` returns no issues if and only if exactly one stage has no destination, every destination id exists, following destinations from any stage reaches that stage without repeating a stage, and the `production` type is on that stage and only that stage.

**Validates: Requirements 2.3, 2.4, 2.5**

### Property 2: Linear pipelines convert unchanged

*For all* linear pipelines of 1 to 10 stages, `fromLinear` produces a graph with no validation issues. For every stage, `higherStages` equals the set of stages with a greater position and `lowerStages` equals the set with a smaller position.

**Validates: Requirements 2.6, 2.8**

### Property 3: Reachability relations

*For all* valid generated tree pipelines, `higherStages(s)` is exactly the set of stages reached by following destinations from `s` one or more times. `t ∈ higherStages(s)` holds if and only if `s ∈ lowerStages(t)`. The production stage has no Higher_Stage, and the promotion destination of `s` is the first stage on that chain.

**Validates: Requirements 2.7, 2.8**

### Property 4: Diagram layout

*For all* valid generated tree pipelines, `layoutPipeline` places every stage in column `maxDistance − distanceToProduction`. Stages that share a destination are in the same column. Cards in the same column do not overlap. Every connector starts at its source card's right edge and ends at its destination card's left edge, in a column further right. The total width and height contain every card.

**Validates: Requirements 1.3, 1.4**

### Property 5: Ahead and behind counts

*For all* valid tree pipelines and generated presence maps, for every non-production stage `s` with destination `d`, `stageCounts` gives `ahead(s) = present(s) − present(d)` and `behind(s) = (present(d) ∪ ⋃_{h ∈ higherStages(d)} present(h)) − present(s)`, computed by a reference set implementation.

**Validates: Requirements 1.5**

### Property 6: Stage status

*For all* generated lists of Pipeline_Runs, the Stage_Status of a stage is derived from the run with the latest start time whose destination is that stage: `succeeded` for succeeded, `running` for running, `failed` for failed or blocked, and `none` for canceled or when no run targets the stage.

**Validates: Requirements 1.9**

### Property 7: Page state round trip

*For all* tabs and root-relative paths, including spaces, `#`, `&`, `%`, and non-ASCII characters, `projectPageState.parse(projectPageState.serialize(state))` equals `state`. Any unknown tab parses to `changes`.

**Validates: Requirements 3.5**

### Property 8: Local changes filtering

*For all* generated Local_Change lists and filter combinations, `filterLocalChanges` returns exactly the changes that satisfy every non-empty filter. Text matches the full name or the Display_Name ignoring case, and type, kind, and namespace match by membership. The result preserves the input order.

**Validates: Requirements 4.4, 6.6**

### Property 9: File search

*For all* generated file trees and queries, `searchFiles` returns at most 200 paths. Every returned path is a file inside a Package_Directory whose name or relative path contains the query ignoring case. When fewer than 200 files match, it returns all of them.

**Validates: Requirements 5.3**

### Property 10: Content classification

*For all* generated byte buffers and sizes, `classifyContent` returns `too_large` exactly when the size is over 2 MB. Otherwise it returns `binary` exactly when the first 8 KB contains a NUL byte or is not valid UTF-8, and `text` otherwise.

**Validates: Requirements 5.8**

### Property 11: File path containment

*For all* generated relative paths (with `..`, absolute paths, drive letters, encoded separators, and symlinks to folders outside the Package_Directories created in a temporary project), `listDir`, `readFileView`, and the diff route accept a path if and only if its real path is inside a Package_Directory of the project. Rejected paths read nothing.

**Validates: Requirements 5.9**

### Property 12: Namespace detection

*For all* generated changes (types, full names with zero or more namespaced parts, optional `namespacePrefix`, optional `manageableState`) and namespace contexts, `detectNamespace` returns the CLI prefix when one is given. Otherwise it returns a known prefix that starts some part followed by `__`, or null when no part does. `isInstalledComponent` is true exactly under the rule in R7.1 and R7.7. The change id is unchanged.

**Validates: Requirements 6.1, 6.2, 6.5, 7.1, 7.7**

### Property 13: Display_Name

*For all* types, full names, and namespaces, `displayName` removes `<ns>__` (ignoring case) only at the start of each part, keeps every separator and suffix, and is idempotent. Re-inserting the prefix at the stripped positions gives back the original full name. With a null namespace it returns the full name unchanged.

**Validates: Requirements 6.4**

### Property 14: Installed filtering and namespace counts

*For all* generated change lists, `filterChangeList` with `showInstalled = false` hides exactly the Installed_Components and reports their number as `hiddenInstalledCount`. With `showInstalled = true` it hides none. The namespace filter keeps exactly the changes whose namespace is selected (null for "No namespace"). The sum of `namespaceCounts` equals the number of changes considered.

**Validates: Requirements 7.2, 7.3, 7.4**

### Property 15: Tracking selection

*For all* generated selections and change ids, `validateSelection` rejects exactly the selections that contain an invalid `Type:FullName` id or an unsupported type. `isTracked(s, c)` holds exactly when `s.all` is set and `c`'s type is supported, or `c`'s type is in `s.types`, or `c` is in `s.components`. An Environment with tracking off tracks nothing.

**Validates: Requirements 8.2, 8.5, 8.8**

### Property 16: Audit sections map safely to types

*For all* generated Audit_Entry lists (known sections, `Customize <Object>` sections, and random unknown sections) and tracked type sets, `affectedTypes` returns a subset of the tracked types. It contains every tracked type whenever some section is unknown, and contains the tracked object-level types whenever some section is an object customization section. The unknown sections are exactly those reported in `unmappedSections`.

**Validates: Requirements 10.2, 10.3, 13.2, 13.3**

### Property 17: Sync planning

*For all* generated selections, stored component dates, type listings, and Source_Tracking change sets, `planSync` retrieves exactly the tracked components of affected types that are new or have a later listing date, plus the tracked Source_Tracking changes. It deletes exactly the stored components that are missing from their type's listing or no longer tracked. No component is in both sets, and with `full` every tracked listed component is retrieved.

**Validates: Requirements 10.4, 10.5, 10.7, 8.6**

### Property 18: Sync_Point advances only on success

*For all* previous Sync_Points and processed outcomes (a mix of successful and failed component retrieves), `advanceSyncPoint` never moves `auditAt` backwards, sets it to the newest processed entry, updates `lastModified` only for successful components, and leaves failed components' dates unchanged. A failed Sync leaves the Sync_Point equal to the previous one.

**Validates: Requirements 10.8, 10.9**

### Property 19: Each compared side has one origin per Change

*For all* id lists, tracking states, tracked component sets, `ensureFresh` outcomes, and `live` flags, the hybrid side planner reads each id from history if and only if `live` is off, `ensureFresh` succeeded, and the id is tracked with a stored row. Otherwise it retrieves the id. Every id is read exactly once per side, and the reported origin matches the source used.

**Validates: Requirements 11.2, 11.3, 11.5**

### Property 20: History reads equal the retrieve they came from

*For all* generated retrieve outputs (component ids mapped to files with retrieve-relative paths and contents), storing them in a temporary History_Branch through the Org_Tracker's copy step and reading them back with `readComponent` gives the same path-to-content maps. `compareChange` on the read-back files gives the same status and file differences as on the original files.

**Validates: Requirements 11.6**

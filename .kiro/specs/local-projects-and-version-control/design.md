# Design Document: Local Projects and Version Control

## Overview

This feature extends OpenDeploy so that a deployment's source can be Salesforce
source on the Local_User's disk, not only another org, and so that a project can
be put under Git with a Copado-style pipeline of environment branches, user
stories, and promotions. It reuses everything the `salesforce-cli-integration`
spec built: the Storage_Interface, the CLI_Runner, the Org_Gateway, the
comparison in `lib/salesforce/compare.ts`, the run gate, the Job_Monitor, and
the production safeguards. Nothing in the org-to-org flow changes behaviour.

The design is organised in three layers, each built on the one before it. The
section headings carry the layer label:

- **Part 1, local projects (R1–R6, R2's path rules, the data side of R12).**
  Registration and path containment, retrieve, local changes against a
  Retrieve_Snapshot, compare-against-org, and deploy from a project.
- **Part 2a, version control (R7–R12, R24).** The Git_Runner, ref and argument
  validation, the Version_Control toggle (init, adopt, clone), repository
  operations, the Git identity flow, and migration 3's Git table.
- **Part 2b, pipelines (R13–R23, and R16/R17 as they touch Git).** Pipeline
  setup, user stories with feature branches, promotions and back-promotions
  through promotion branches in an internal Git worktree, story stage status and
  the board, Pipeline_Run records and logs, auto-validate, sample-mode Git, and
  the assistant tools; migration 3's pipeline tables.

The capabilities, and what each reuses:

| Capability | What it adds | Reuses |
|---|---|---|
| Local projects | Create or register a Salesforce DX project folder, list and remove registrations | CLI_Runner (`sf project generate`), Storage_Interface |
| Retrieve into a project | Pull selected Changes from an org into a project's default Package_Directory, then record a Retrieve_Snapshot | Change_Finder, Org_Gateway `retrieve`, staging |
| Local changes | Show a project's added/modified/deleted components against its last Retrieve_Snapshot, without contacting an org | metadata-types, SQLite |
| Project as a Deployment_Source | Compare a project against a target org, then deploy from the project with every existing gate | `compareChanges`, deployment service, run gate, Job_Monitor |
| Version control | Per-project Git mode; branches, status, diff, stage, commit, fetch, pull, push through a safe Git_Runner | CLI_Runner's safety model (no shell, timeouts, redaction) |
| User stories | `US-0001` stories with `feature/US-0001` branches from the Main_Branch; commit selected components to a story | Git_Runner, Local_Change walker, Project_Retrieve |
| Pipelines and promotions | Ordered stages (Environment + Environment_Branch); promote stories through `promotion/P0001-<env>` branches with `--no-ff` merges, validate and deploy, then merge into the Environment_Branch; back-promote; board with per-stage story status | Deployment service, run gate, Job_Monitor, `copySelectionIntoStaging` |
| Sample mode | A seeded sample repo and local bare Remote under the Data_Directory; simulated Salesforce steps | SampleOrgGateway, real `git` |

Everything new is a server module with typed results and no UI coupling, so the
later MCP layer (`.kiro/specs/mcp-server`) can call the same services. Long
operations (Project_Retrieve, compare, deploy) stay jobs tracked through the
existing deployment record and Job_Monitor, as the MCP spec requires (its
`retrieve_to_project`, `compare_deployment`, and `deploy` tools return an
Agent_Job id for exactly these operations).

### Key decisions

1. **Create a project with `sf project generate`, register an existing one by
   parsing its `sfdx-project.json`.** R1.1 names `sf project generate`
   explicitly, so creation goes through the CLI_Runner rather than writing files
   by hand; this gets a correct, versioned `sfdx-project.json` and the standard
   `force-app/main/default` tree without OpenDeploy tracking CLI defaults. Verified
   flags (`sf project generate --help`): `--name` (required), `--output-dir`
   (default `.`), `--default-package-dir` (default `force-app`), `--template`
   (`standard|empty|analytics`). OpenDeploy runs it with `--name <label-derived>
   --output-dir <parent>`; the generated folder is then registered. Registration
   of an existing folder never runs the CLI: it reads and parses
   `sfdx-project.json` directly (R1.2, R1.3).
2. **Project_Root is stored as a realpath-resolved absolute path, and every file
   access is checked against it.** R2.1 requires an absolute normalized path;
   R2.2 requires refusing any resolved path outside the root. Storing the
   realpath (symlinks and Windows junctions resolved) means the containment
   check compares real paths to real paths, so a symlink inside the project
   cannot smuggle a write outside it. A single helper, `resolveProjectPath`,
   is the only way project files are addressed.
3. **Retrieve runs in place, with `cwd` set to the Project_Root, not into
   staging.** `sf project retrieve start` writes new components into the default
   Package_Directory of the project it runs in, and its `--output-dir` flag
   *fails* when the target matches a package directory (confirmed in
   `--help`: "If the target directory matches one of the package directories in
   your sfdx-project.json file, the command fails"). Retrieving into staging and
   copying back would duplicate the CLI's own placement logic and risk clobbering
   unrelated files. Running in place lets the CLI write only the retrieved
   components into the default package directory (R3.2, R3.7) and leave every
   other file untouched. `--metadata` lists the selected Changes; `--manifest`
   is passed through for manifest retrieves (R3.3).
4. **A Retrieve_Snapshot is a set of sha256 file hashes over every Package_Directory,
   stored in SQLite after a successful retrieve.** R3.4 and R4 need a local,
   org-free baseline. Hashing every file in every package directory at retrieve
   time gives a baseline that a later filesystem walk can diff cheaply and
   entirely offline (R4.6).
5. **Local changes come from a filesystem walk diffed against the snapshot, then
   mapped to `Type:FullName`.** R4 classifies each file as added, modified, or
   deleted by comparing the current file hash to the snapshot hash. A small local
   path→component mapping (built from `SUPPORTED_METADATA_TYPES`) folds files
   into components so the view lists `Type:FullName`, matching the org side's ids.
6. **Compare reuses `compareChanges` with a project source side.** R5 reuses the
   existing comparison; only the source side changes: instead of retrieving the
   source org into `source/`, the project's files for each Change are read
   directly off disk into the same per-Change map shape `compareChange` expects.
   The target side is still retrieved into staging. Org-to-org compare is
   untouched (R5.5).
7. **Deploy from a project copies the selected files into a Staging_Project and
   deploys that.** R6.2 deploys with `sf project deploy start`. Deploying the
   live working tree would deploy half-edited files if the Local_User edits
   during a run; copying the selected components' files into a fresh
   Staging_Project isolates the run. The selection hash for the run gate includes
   the file *content* hashes, so editing a file after a successful validation
   invalidates the validation (the gate's `validation_stale` reason fires).
8. **`Deployment_Source` is a tagged union stored on the deployment.** R6.1 and
   R12.5 require each deployment to record whether its source is an org or a
   project and to live in the same list. A `source_kind` column plus a nullable
   `source_project_id` keeps org-to-org rows exactly as they are today while
   adding the project case. A promotion is a third case of the same union
   (`kind: 'promotion'`), whose files come from the Promotion_Worktree (Part 2b
   decision 3).

### How the layers fit together

Part 1 creates the `projects.version_control` column (default off) and the data
it reads, but no Git behaviour. Part 2a adds the Git_Runner, ref/argument
validation, the Version_Control toggle, repository operations, the Git identity
flow, migration 3's Git table, and the Git routes and screens. Part 2b adds
pipelines, user stories, promotions, back-promotions, story stage status,
Pipeline_Run records, auto-validate, sample-mode Git, and the assistant tools,
and implements the `promotion` case of the Deployment_Source union. Part 2b's
key decisions are listed at the start of its Components section. The changes
to requirements.md that these decisions required are listed in "Requirement
amendments (applied)" at the end.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[Projects, project detail, review, deploy screens]
  end

  subgraph Server["Next.js server on 127.0.0.1"]
    Routes[API routes /api/projects, /api/deployments]
    ProjReg[Project_Registry]
    PathGuard[resolveProjectPath containment]
    Snap[Snapshot + Local_Change walker]
    MapTypes[path to Type:FullName mapping]
    Compare[compareChanges project source]
    Service[Deployment service]
    Gate[run-gate]
    Monitor[Job_Monitor]
    Gateway{{Org_Gateway}}
    Storage{{Storage_Interface}}
    Staging[Staging manager]
  end

  CliGw[CliOrgGateway] --> CLI[CLI_Runner] --> SF[(sf CLI)] --> Orgs[(Salesforce orgs)]
  Sqlite[SqliteStorage] --> DB[(opendeploy.db, migration 2)]
  Memory[MemoryStorage - tests]
  FS[(Project_Root on disk)]

  UI --> Routes
  Routes --> ProjReg & Service & Snap & Compare
  ProjReg --> PathGuard --> FS
  Snap --> PathGuard
  Snap --> MapTypes
  ProjReg --> CLI
  Service --> Gate & Gateway & Staging
  Compare --> Gateway & Staging
  Compare --> PathGuard
  Monitor --> Gateway
  ProjReg & Snap & Service --> Storage
  Storage -.sqlite.-> Sqlite
  Storage -.tests.-> Memory
```

Request flow for the Part 1 operations:

- **Create/register** → `Project_Registry` → (`sf project generate` for create) →
  `resolveProjectPath`/parse → `storage.projects.create`.
- **Retrieve** → `Change_Finder` lists Changes → deployment-style job retrieves
  with `cwd = Project_Root` → on success, walk + hash → `storage.retrieveSnapshots.save`.
- **Local changes** → walk every Package_Directory → hash → diff against the
  stored snapshot → map to components. No org, no CLI.
- **Compare** → review screen for a project-source deployment → `compareChanges`
  with a project source side reading files off disk, target side retrieved into
  staging.
- **Deploy** → copy selected files into `staging/<deploymentId>/source` → existing
  `start` flow, run gate, Job_Monitor, cancel, restart.

### Module layout (new and changed)

```
lib/projects/
  types.ts            Local_Project, Package_Directory, Retrieve_Snapshot, Deployment_Source types
  path.ts             expandHome, realpath resolution, resolveProjectPath containment (R2)
  sfdx-project.ts     parse sfdx-project.json, package directories, default dir
  registry.ts         Project_Registry: create, register, list, get, remove, availability
  snapshot.ts         walkPackageDirs, hashFile, buildSnapshot, diffSnapshot (R3.4, R4)
  component-map.ts    filePathToComponentId / componentIdToFiles for supported types (R4)
  project-source.ts   read a project's files for a Change into compareChange maps; copy selection into staging (R5, R6)
lib/salesforce/
  compare.ts          (changed) compareChanges accepts a source side provider
lib/deployments/
  service.ts          (changed) create() accepts a Deployment_Source; start()/validate() use the project source when set
  run-gate.ts         (unchanged logic) selection hash now fed content hashes for project sources
lib/storage/
  types.ts            (changed) Storage gains `projects` and `retrieveSnapshots`; Deployment gains source fields
  sqlite/migrations.ts (changed) migration 2
  memory.ts           (changed) MemoryStorage implements the new namespaces
app/api/projects/...  routes (see Components and Interfaces)
app/(workspace)/projects/... screens
```

## Components and Interfaces

### Project paths and containment (`lib/projects/path.ts`)

Every read or write of a Local_Project's files goes through this module (R2.1,
R2.2, R2.4). It is the project-side analogue of `staging.ts`.

```ts
/** Thrown when a path falls outside its Project_Root or is otherwise rejected (R2.2, R2.3). */
export class ProjectPathError extends Error {}

/** Expands a leading `~` to the home directory before any resolution (R2.4). */
export function expandHome(input: string): string

/**
 * Resolves `input` to an absolute, normalized, symlink-/junction-resolved path.
 * Used to compute and store Project_Root (R2.1). On Windows, resolves junctions
 * and symlinks via fs.realpath so the stored root is the real location.
 */
export function realProjectRoot(input: string): Promise<string>

/**
 * Resolves `rel` (a path relative to `root`, or absolute) and guarantees the
 * result sits inside `root`. Throws ProjectPathError otherwise. `root` is a
 * realpath; `rel` is resolved and, when it exists, realpath-checked so a symlink
 * inside the project cannot escape it. The single helper every caller uses.
 */
export function resolveProjectPath(root: string, rel: string): Promise<string>

/** True when `candidate` resolves inside the Data_Directory's staging folder (R2.3). */
export function isInsideStaging(candidate: string, dataDir: string): boolean
```

- `resolveProjectPath` computes `resolved = path.resolve(root, rel)`, then
  `relative = path.relative(root, resolved)`; it rejects when `relative` is
  empty-escaping (`''` is allowed only for the root itself), starts with `..`, or
  is absolute. When `resolved` exists it is passed through `fs.realpath` and the
  containment check is repeated on the real path, closing the symlink hole.
- Registration rejects a Project_Root that `isInsideStaging` reports true for
  (R2.3), and rejects a root equal to or inside another project's root.

### sfdx-project.json parsing (`lib/projects/sfdx-project.ts`)

```ts
export type PackageDirectory = {
  /** Path relative to Project_Root, normalized with `/` separators. */
  path: string
  default: boolean
}

export type ParsedSfdxProject = {
  packageDirectories: PackageDirectory[]
  /** The directory marked default; the first when none is marked (sf behaviour). */
  defaultPackageDir: PackageDirectory
  sourceApiVersion: string | null
}

/** Parses the file text. Returns a typed error rather than throwing for callers to map to R1.3. */
export function parseSfdxProject(text: string):
  | { ok: true; project: ParsedSfdxProject }
  | { ok: false; reason: 'invalid_json' | 'no_package_directories' }

/** Reads and parses `<root>/sfdx-project.json` through resolveProjectPath. */
export function readSfdxProject(root: string):
  Promise<{ ok: true; project: ParsedSfdxProject } | { ok: false; reason: 'missing' | 'invalid_json' | 'no_package_directories' }>
```

- Multiple package directories are supported (R5.6, R6.7). `defaultPackageDir`
  follows the CLI: the entry with `default: true`, else the first entry.

### Component mapping (`lib/projects/component-map.ts`)

Maps file paths inside a package directory to a `Type:FullName` id and back,
for the supported metadata types only (R4). Mirrors the source-format layout the
sample gateway already writes.

```ts
/**
 * The component id a source-format file belongs to, or null for files that are
 * not part of a supported component ("unknown component" in the changes view).
 * `rel` is relative to a package directory, with `/` separators.
 * Examples: `main/default/classes/X.cls` and `.../X.cls-meta.xml` → `ApexClass:X`;
 *           `main/default/lwc/x/x.js` (any file under `lwc/x/`) → `LightningComponentBundle:x`;
 *           `main/default/objects/Acc__c/fields/F__c.field-meta.xml` → `CustomField:Acc__c.F__c`.
 */
export function filePathToComponentId(rel: string): string | null

/** All files currently on disk (relative to Project_Root) that belong to `id`, across every package dir. */
export function componentIdToFiles(root: string, packageDirs: PackageDirectory[], id: string): Promise<string[]>
```

- The mapping table is keyed by the folder marker for each `SupportedMetadataType`
  (`classes/`→ApexClass, `triggers/`→ApexTrigger, `pages/`→ApexPage, `lwc/`→
  LightningComponentBundle, `flows/`→Flow, `objects/<o>/`→CustomObject,
  `objects/<o>/fields/`→CustomField, `objects/<o>/validationRules/`→ValidationRule,
  `permissionsets/`→PermissionSet). Both a component's main file and its
  `-meta.xml` sibling map to the same id (so every file of a component maps to one
  id, see Property 4). Unmatched files map to `null` and are grouped under a
  single "unknown component" entry in the view.

### Retrieve_Snapshot and Local_Change walker (`lib/projects/snapshot.ts`)

```ts
export type FileHash = { path: string; sha256: string }          // path relative to Project_Root, `/` separators
export type SnapshotContent = { files: FileHash[] }               // sorted by path

export type LocalChangeClass = 'added' | 'modified' | 'deleted'
export type LocalChange = {
  id: string                 // `Type:FullName`, or `unknown:<path>` for unmapped files
  type: string
  fullName: string
  class: LocalChangeClass
  files: { path: string; class: LocalChangeClass }[]
}

/** Walks every package directory and hashes every file. Paths are contained by resolveProjectPath. */
export function buildSnapshot(root: string, packageDirs: PackageDirectory[]): Promise<SnapshotContent>

/**
 * Classifies each file against the snapshot (added = on disk only, deleted =
 * snapshot only, modified = both but different sha256), then folds files into
 * components via filePathToComponentId. A component is `deleted` only when all
 * its files are deleted; otherwise `modified`; `added` when all its files are
 * added and none were in the snapshot (R4.1, R4.4).
 */
export function diffSnapshot(snapshot: SnapshotContent, current: SnapshotContent): LocalChange[]
```

- `buildSnapshot` and `diffSnapshot` never contact an org (R4.6). A refresh in
  the changes view recomputes `current` from disk rather than reusing a prior
  result (R4.5).

### Project source for compare and deploy (`lib/projects/project-source.ts`)

```ts
/** Per-Change file contents read off disk, shaped exactly like compare's source side. */
export function readProjectChangeFiles(
  root: string,
  packageDirs: PackageDirectory[],
  changeIds: string[],
): Promise<{ files: Map<string, Map<string, string>>; problems: Map<string, string> }>

/**
 * Copies the files of the selected Changes into `destDir` (inside a
 * Staging_Project), preserving their package-relative layout, so the live
 * working tree is never deployed (decision 7). Returns the ids whose files were
 * missing on disk (R6.5).
 */
export function copySelectionIntoStaging(
  root: string,
  packageDirs: PackageDirectory[],
  changeIds: string[],
  destDir: string,
): Promise<{ copied: string[]; missing: string[] }>
```

- `readProjectChangeFiles` keys the inner map by a path relative to the retrieve
  folder, matching the target side so `compareChange` compares like for like.
- A Change whose files are absent on disk becomes a `problems` entry → the review
  marks it "Could not compare" (R5.4); for deploy it is reported as missing and
  blocks the run (R6.5).

### Project_Registry (`lib/projects/registry.ts`)

```ts
export type ProjectAvailability =
  | { available: true }
  | { available: false; reason: 'missing_root' | 'not_a_project' }   // R1.7

export function validateProjectLabel(label: string, existing: string[]):
  | { ok: true; label: string }
  | { ok: false; rule: 'empty' | 'too_long' | 'duplicate' }          // R1.4

export interface ProjectRegistry {
  /** Runs `sf project generate` then registers the generated folder (R1.1, R1.5). */
  create(input: { parentDir: string; label: string }): Promise<CreateProjectResult>
  /** Parses sfdx-project.json and registers an existing folder (R1.2, R1.3). */
  register(input: { root: string; label: string }): Promise<RegisterProjectResult>
  list(): Promise<LocalProjectView[]>                                 // R1.6, with availability + VC flag
  get(id: string): Promise<LocalProject | null>
  /** Deletes only the registration, never files on disk (R1.8). */
  remove(id: string): Promise<void>
  availability(project: LocalProject): Promise<ProjectAvailability>
}
```

- `create` rejects a non-empty existing target folder (R1.5), derives a CLI
  `--name`/`--output-dir` from `parentDir` + label, and runs the CLI_Runner.
- `register` rejects when `sfdx-project.json` is missing or has no package
  directories (R1.3), and validates the label (R1.4).
- `list` reports each project's label, Project_Root, default Package_Directory,
  Version_Control flag, and on-disk availability (R1.6); unavailable projects are
  blocked from retrieve, compare, and deploy (R1.7) by the routes checking
  `availability` first.

### Deployment service changes (`lib/deployments/service.ts`)

`create` gains a Deployment_Source; the rest of the flow is reused.

```ts
export type DeploymentSourceInput =
  | { kind: 'org'; sourceEnvId: string }
  | { kind: 'project'; projectId: string }
  // Part 2b: files come from a worktree at the promotion branch tip, not the live checkout
  | { kind: 'promotion'; projectId: string; promotionId: string; worktree: string }

// create({ name, target, source: DeploymentSourceInput })
```

- For a `project` source, the snapshot usernames/labels record the project label;
  `sourceEnvId` is not used. `validate` and `start` take their files from
  `copySelectionIntoStaging` instead of `gateway.retrieve`; everything after
  (startValidation, markRunning, startDeploy/quickDeploy, Job_Monitor, cancel,
  restart) is unchanged (R6.3, R6.4).
- The selection hash for a project source is computed over `id + contentHash`
  per selected file, so editing a file after validation changes the hash and the
  run gate reports `validation_stale` (decision 7, reuses `run-gate.ts`).
- Org-to-org deployments keep calling `gateway.retrieve` and behave exactly as
  today (R6.6, R5.5).

### Compare changes (`lib/salesforce/compare.ts`)

`compareChanges` gains an optional source-side provider. When given, the source
map comes from the provider (the project files) instead of a source-org retrieve;
the target side still retrieves into `target/`. The default provider is the
current source-org retrieve, so existing callers are unchanged.

```ts
export type CompareSourceProvider =
  (changeIds: string[]) => Promise<{ files: Map<string, Map<string, string>>; problems: Map<string, string> }>

// compareChanges(input, { ...existing, source?: CompareSourceProvider })
```

### API routes (Part 1)

All routes follow the existing conventions: `runtime = 'nodejs'`, Zod body
parsing through `parseOptionalJsonBody`/`withApiErrors`, typed view resources,
and the 127.0.0.1 guard in `proxy.ts`. Every route resolves the current
`OrgSourceMode` so `sample` and `cli` projects stay separate (R16.6, data side).

| Method & path | Purpose | Service call | Requirements |
|---|---|---|---|
| `GET /api/projects` | List projects with availability and VC flag | `registry.list()` | R1.6, R12 |
| `POST /api/projects` | Create (`{ kind: 'create', parentDir, label }`) or register (`{ kind: 'register', root, label }`) | `registry.create` / `register` | R1.1–R1.5 |
| `GET /api/projects/[id]` | Project detail: package dirs, last retrieve, availability | `registry.get` + snapshot meta | R1.6, R1.7 |
| `DELETE /api/projects/[id]` | Remove registration only | `registry.remove` | R1.8 |
| `GET /api/projects/[id]/changes` | Local_Changes vs the Retrieve_Snapshot (`?refresh=1` recomputes) | `snapshot.diffSnapshot` | R4.1, R4.3–R4.6 |
| `POST /api/projects/[id]/retrieve` | Start a Project_Retrieve (`{ sourceEnvId, changeIds | metadataTypes | manifest }`) | retrieve job + snapshot save | R3.1–R3.7 |
| `GET /api/projects/[id]/retrieve/changes` | List a source Environment's Changes for selection | `Change_Finder.listChanges` | R3.1 |

Deployment routes gain the project source; the existing deployment routes are
reused unchanged for the rest of the lifecycle:

| Method & path | Change | Requirements |
|---|---|---|
| `POST /api/deployments` | Body accepts a `source` union (`org` or `project`) | R6.1, R12.5 |
| `GET /api/deployments/[id]/compare` | When the source is a project, compare uses the project source provider | R5.1–R5.4, R5.6 |
| `POST /api/deployments/[id]/validate`, `/start`, `/cancel` | Unchanged entry points; the service uses the project staging copy for a project source | R6.2–R6.7 |

The retrieve, compare, validate, and deploy routes respond `202` with a
deployment/job resource (matching today's validate route), so the Job_Monitor
and the later MCP Agent_Job layer observe one consistent job model.

### Screens (Part 1)

- **Projects list** (`app/(workspace)/projects/page.tsx`): every Local_Project
  with label, Project_Root, default Package_Directory, Version_Control state
  (read-only in Part 1; the toggle is Part 2a), and an available/unavailable
  badge (R1.6, R1.7, R12.3). Create and register dialogs.
- **Project detail** (`app/(workspace)/projects/[id]/page.tsx`): package
  directories, last retrieve (source Environment, time), Local_Changes grouped
  by component with per-file add/modify/delete classification and a refresh
  action (R4), and a "Retrieve" action opening the source-Environment Change
  picker (R3). When no snapshot exists it states there is no baseline and offers
  a retrieve (R4.3).
- **Deployment review** (existing `deployment-review-screen.tsx`): for a
  project-source deployment, shows per-Change new/modified/unchanged and per-file
  line diffs, with "Could not compare" rows where applicable (R5.1–R5.4).
- **Deploy**: reuses the existing review → validate → start flow and console;
  the deployment list labels each row with its Deployment_Source (R12.5).

Part 1 renders Version_Control state read-only and does not show Git, User_Story,
or Pipeline features (R12.3). Part 2a enables the Version_Control toggle and the
Git panel (below); Part 2b adds the User_Story and Pipeline screens.

## Components and Interfaces (Part 2a: version control)

These modules are the Git-side analogue of the `lib/salesforce/` CLI stack. The
Git_Runner mirrors the CLI_Runner's safety model (no shell, argument list,
per-command timeout, process-tree kill, bounded concurrency, redaction) and the
locator mirrors `cli-locate.ts`. Everything is a server module with typed
results and no UI coupling, so the later MCP layer and the pipeline code (Part 2b
sections below) call the same services.

### Git discovery (`lib/git/locate.ts`)

Mirrors `cli-locate.ts`: find a spawnable `git` once per process, overridable for
tests, returning null when Git is absent so callers can map to a typed
`not_installed` error (R8.1, and the "Git required" sample message in R16.5,
see "Sample-mode Git").

```ts
export type GitLocation = { executable: string; prefixArgs: string[] }

export type GitLocateOptions = {
  gitPath: string | null          // OPENDEPLOY_GIT_PATH override; null to search PATH
  pathEnv: string | undefined
  platform: NodeJS.Platform
  isFile?: (file: string) => boolean
}

/** Pure discovery. Returns null when `git` cannot be found (R8.1). */
export function locateGit(options: GitLocateOptions): GitLocation | null

/** Process-wide location, discovered once and cached. Null when Git is not installed. */
export function getGitLocation(): GitLocation | null

/** Test helper: forget the cached location. */
export function resetGitLocationForTests(): void
```

- Unlike `sf`, `git` is a real executable on every platform (`git.exe` on
  Windows, found on `PATH`), so there is no shim-to-entry-point resolution: the
  located file is spawned directly with no `prefixArgs`.
- **Rationale.** A separate locator (not a shared one) keeps the Git override
  env var, caching, and "not installed" handling parallel to the CLI without
  coupling the two stacks; the sample Git flows (Sample-mode Git) need exactly this null
  result to show R16.5's message while keeping other sample flows alive.

### Git_Runner (`lib/git/runner.ts`)

Runs one `git` command as a child process with an argument list and no command
shell (R8.1), its working directory pinned to a Local_Project's Project_Root
(R8.2), a per-command timeout (R8.5), and redacted output (R8.7). It never
throws; every failure is a typed `GitError`.

```ts
export type GitCommandClass = 'local' | 'network'   // network = clone, fetch, pull, push

export type GitCommand = {
  /** The subcommand and its arguments, without the executable. Validated against the allow-list. */
  args: string[]
  /**
   * Must resolve inside a registered Project_Root (R8.2), or inside that project's
   * Promotion_Worktree folder `<dataDir>/worktrees/<projectId>/` (amended R8.2, Part 2b).
   * For clone the parent is checked instead.
   */
  cwd: string
  /** 'local' → 30 s, 'network' → 300 s unless overridden (R8.5). */
  class: GitCommandClass
  timeoutMs?: number
}

export type GitErrorKind =
  | 'not_installed'       // git not found (R8.1)
  | 'timeout'             // exceeded the command timeout (R8.5)
  | 'auth_failed'         // remote rejected credentials (R11.4)
  | 'not_a_repo'          // cwd is not a Git_Repository
  | 'conflict'            // merge/pull produced conflicts (R11.5, R21)
  | 'non_fast_forward'    // pull/push not a fast-forward (R11)
  | 'dirty_tree'          // switch/operation refused by uncommitted changes (R10.7)
  | 'command_failed'      // any other non-zero exit (R8.6)

export type GitError = { kind: GitErrorKind; message: string }   // message already redacted

export type GitRunResult =
  | { ok: true; stdout: string; stderr: string; warnings: string[] }
  | { ok: false; error: GitError }

/** Runs one git command. Never throws; every failure is a GitError (R8.1, R8.5, R8.6, R8.7). */
export function runGit(command: GitCommand): Promise<GitRunResult>
```

Fixed execution model, matching `cli-runner.ts`:

- **Spawn**: `spawn(location.executable, [...baseFlags, ...command.args], { shell: false, windowsHide: true, detached: !isWindows, cwd, env })`. `baseFlags`
  are always `['-c', 'core.quotepath=off', '-c', 'color.ui=false']` so paths come
  back verbatim and no ANSI colour leaks into parsing or storage.
- **Environment**: inherits `process.env` plus a fixed non-interactive overlay —
  `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=never` (never prompt for
  credentials, R8.8), `LC_ALL=C` (stable, parseable English messages for the
  error classifier), and `GIT_OPTIONAL_LOCKS=0` added for `status` so a
  read-only status never takes the index lock. Credentials come only from the
  Local_User's own git credential helper (R8.8, R11.4); OpenDeploy never sets
  one.
- **Concurrency**: its own semaphore, `MAX_CONCURRENT_GIT = 3`, independent of
  the CLI semaphore, acquired/released exactly as `cli-runner.ts` does.
- **Timeout and kill**: `local` commands time out at 30 s, `network` commands
  (`clone`, `fetch`, `pull`, `push`) at 300 s (R8.5). On expiry the whole process
  tree is killed, reusing the same `killTree` approach as the CLI runner
  (`taskkill /PID <pid> /T /F` on Windows, `SIGKILL` to the detached process
  group elsewhere), then a `timeout` error is returned.
- **Redaction**: `stdout` and `stderr` pass through `redactText` *extended with a
  remote-URL userinfo pattern* (see `lib/git/redact.ts` below) before they are
  interpreted, returned, logged, or stored (R8.7).
- **Error classification**: on a non-zero exit, the redacted `stderr` is matched
  against `LC_ALL=C` message fragments to pick a `GitErrorKind`
  (`could not read Username`/`Authentication failed`/`terminal prompts disabled`
  → `auth_failed`; `not a git repository` → `not_a_repo`; `CONFLICT`/`Automatic
  merge failed` → `conflict`; `Not possible to fast-forward`/`non-fast-forward`
  → `non_fast_forward`; `would be overwritten`/`Your local changes` → `dirty_tree`);
  anything else is `command_failed` carrying the redacted first line (R8.6).

#### Argument allow-list (`lib/git/allow.ts`)

`runGit` rejects any command whose first arg is not an allowed subcommand, or
that carries a forbidden flag, *before* spawning (R8.8). This is defence in depth
on top of the higher-level API: callers build args from the typed functions
below, but the allow-list is the single checkpoint every command passes.

```ts
/** The only subcommands the runner may spawn. */
export const ALLOWED_SUBCOMMANDS = [
  'init', 'clone', 'config', 'rev-parse', 'status', 'branch', 'switch',
  'add', 'restore', 'commit', 'diff', 'fetch', 'pull', 'push',
  'for-each-ref', 'check-ref-format',
  // Used by the pipeline engine (Part 2b): promotion merges, ancestry checks, internal worktrees.
  'merge', 'merge-base', 'rev-list', 'worktree',
] as const

/** Flags that must never appear on any git command, anywhere in args (R8.8). */
export const FORBIDDEN_FLAGS = [
  '--force', '-f', '--force-with-lease', '--hard', '--squash',
  '-D', '--delete',           // forced/branch deletion
] as const

/** Subcommands that must never be spawned at all (R8.8). */
export const FORBIDDEN_SUBCOMMANDS = [
  'reset', 'rebase', 'filter-branch', 'clean', 'gc', 'reflog', 'stash',
] as const

export type AllowCheck =
  | { ok: true }
  | { ok: false; reason: 'subcommand_not_allowed' | 'forbidden_subcommand' | 'forbidden_flag'; detail: string }

/** Pure check applied to every GitCommand before spawn. */
export function checkGitArgs(args: string[]): AllowCheck
```

- `reset` is forbidden outright, so `reset --hard` can never run; `push --force`,
  `-f`, and `--force-with-lease` are blocked by `FORBIDDEN_FLAGS`; `rebase`,
  `filter-branch`, `clean`, and `merge --squash` are blocked by subcommand or
  flag. `branch -D` is blocked by the `-D` flag. The check scans *all* args, not
  only the first, so a forbidden flag anywhere fails.
- **Rationale.** R8.8 lists history-rewriting and work-discarding commands that
  must never run. An allow-list of subcommands (default-deny) plus a
  forbidden-flag scan is stricter than a deny-list alone: a subcommand nobody
  anticipated cannot slip through, and the dangerous *modes* of otherwise-allowed
  commands (`switch --discard-changes`, `push --force`) are rejected too. Flags
  used by OpenDeploy were each verified with `git <cmd> -h` locally.

### Git output redaction (`lib/git/redact.ts`)

Extends the CLI redaction to cover credentials embedded in remote URLs (R8.7),
which the Salesforce `redactText` does not know about.

```ts
/**
 * Replaces the userinfo of any URL (`scheme://user:token@host/...` → `scheme://[redacted]@host/...`)
 * in text, then applies the shared `redactText` for SFDX auth URLs and session ids.
 * Used for all git stdout/stderr and before any Remote URL is stored or logged.
 */
export function redactGitText(text: string): string

/** Redacts the userinfo of a single Remote URL for storage/display (R8.7). */
export function redactRemoteUrl(url: string): string
```

- The userinfo pattern matches `://` followed by `userinfo@` and replaces the
  `userinfo` with `[redacted]`, covering `https://user:token@host`, and
  `ssh://user@host` (leaving a bare `user@` SCP form, which carries no secret,
  intact only when there is no password). It runs before the shared `redactText`
  so both URL credentials and SFDX secrets are removed.
- **Rationale.** R8.7 names exactly the userinfo portion of a URL such as
  `https://user:token@host/repo`. Keeping this in a small Git-specific module
  (rather than editing the shared Salesforce `redact.ts`) leaves the base spec's
  redaction untouched while every Git path gets URL redaction for free.

### Ref and argument validation (`lib/git/refs.ts`)

Validates branch names, remote names, and remote URLs before they become command
arguments (R8.3, R8.4), and owns the reserved-prefix and story-branch naming
rules the pipeline features depend on (R13.4, R19.3).

```ts
export type RefCheck = { ok: true } | { ok: false; reason: string }

/**
 * A valid Git branch name per `git check-ref-format --branch` rules that also
 * does not begin with a hyphen (R8.3): no leading `-`, no `..`, no ASCII control
 * chars, no space, none of ` ~^:?*[\ `, no leading/trailing `/`, no `//`, no
 * trailing `.lock`, not `@`, no `@{`. Implemented in TypeScript (not by shelling
 * out) so it is a pure, fast, testable check; the rules are mirrored from
 * check-ref-format, which was consulted with `git check-ref-format -h`.
 */
export function isValidBranchName(name: string): RefCheck

/** Letters, digits, `_`, `-`, `.`, not starting with `-` (R8.4). */
export function isValidRemoteName(name: string): RefCheck

/** The reserved prefixes OpenDeploy owns. Environment_Branch names may not use them (R13.4). */
export const RESERVED_BRANCH_PREFIXES = ['feature/', 'promotion/'] as const

/** True when `name` begins with a reserved prefix (R13.4). */
export function hasReservedPrefix(name: string): boolean

/** The Feature_Branch name of a User_Story id, e.g. `US-0001` → `feature/US-0001` (R19.3, used by stories.ts). */
export function featureBranchName(userStoryId: string): string

/** The Promotion_Branch name, e.g. (`P0001`, `uat`) → `promotion/P0001-uat` (R14.2, used by the Promotion_Runner). */
export function promotionBranchName(promotionId: string, destEnvBranch: string): string

export type RemoteUrlKind = 'https' | 'ssh' | 'scp' | 'file'

/**
 * Accepts `https://…`, `ssh://…`, and scp-like `user@host:path`; accepts
 * `file://…` only when `allowFile` is true (sample mode's local bare Remote,
 * R16.1). Rejects everything else so a crafted URL cannot select a transport
 * OpenDeploy does not intend. Returns the detected kind on success.
 */
export function validateRemoteUrl(url: string, opts: { allowFile: boolean }):
  | { ok: true; kind: RemoteUrlKind }
  | { ok: false; reason: string }
```

- A Branch name is accepted as a command argument only when `isValidBranchName`
  passes (R8.3); because no accepted name begins with `-`, a name can never be
  read as a flag. Remote names follow the same no-leading-hyphen rule (R8.4).
- **Rationale.** Validating refs in TypeScript (rather than calling
  `git check-ref-format` per name) keeps the hot paths free of a child process
  and makes the rule set a pure property (Property 14). `validateRemoteUrl`
  gates `file://` behind an explicit flag so only sample mode (Sample-mode Git) can use a
  local bare repository as a Remote, and real projects are limited to https/ssh.

### Version control mode (`lib/git/vc-mode.ts`)

Owns turning Version_Control on and off for a Local_Project (R7) and the Git
identity flow (R24). It is the only module that writes the
`projects.version_control` flag's behaviour.

```ts
export type EnableVcInput =
  | { kind: 'init'; projectId: string }                         // R7.2
  | { kind: 'adopt'; projectId: string }                        // R7.3
  | { kind: 'clone'; parentDir: string; label: string; remoteUrl: string }  // R7.4 + register

export type EnableVcResult =
  | { ok: true; projectId: string; mainBranch: string }
  | { ok: false; reason: 'not_empty' | 'already_repo' | 'not_a_repo' | 'invalid_remote'; message: string }

export interface VersionControlService {
  /** Turns VC on one of three ways; see below. Sets projects.version_control = 1 on success (R7.1, R7.2–R7.4). */
  enable(input: EnableVcInput): Promise<EnableVcResult>
  /** Turns VC off: flips the flag only; never touches `.git`, files, or stored pipeline data (R7.5). */
  disable(projectId: string): Promise<void>
  /** Reads effective user.name/user.email for the repo (R24.1). */
  readIdentity(projectId: string): Promise<{ name: string | null; email: string | null }>
  /** Writes identity to local config only, after validation (R24.3, R24.5). */
  setIdentity(projectId: string, name: string, email: string): Promise<SetIdentityResult>
}

export type SetIdentityResult =
  | { ok: true }
  | { ok: false; reason: 'empty_name' | 'bad_email'; message: string }   // R24.5
```

The three ways to start (R7.2–R7.4):

- **init**: the Project_Root is not yet a Git_Repository →
  `git init -b main` (the default Main_Branch name is `main`, R13.2), then an
  initial commit of the current tree on `main` so other branches can later be
  created from it (R13.7, R19.4 depend on `main` having a commit). The initial
  commit needs an identity, so `enable` first ensures one is set (R24): when it
  is missing, it returns a state the route surfaces as the identity prompt before
  retrying.
- **adopt**: the Project_Root is already a Git_Repository (detected with
  `git rev-parse --is-inside-work-tree`) → adopt it without reinitializing
  (R7.3); the current branch becomes whatever the repo already has, and the
  stored Main_Branch name is read from it.
- **clone**: an empty chosen parent folder plus a remote URL → validate the URL
  (`validateRemoteUrl`, https/ssh only outside sample mode), `git clone <url>
  <dest>` into a new folder under the parent (a `network` command), then register
  the cloned folder as a Local_Project (R7.4). The parent must be empty for the
  destination name, matching Part 1's non-empty-folder rule (R1.5).

Toggling off and back on (R7.5, R7.6, R12.4):

- `disable` flips `projects.version_control` to 0 and nothing else: `.git`, the
  working tree, and all stored Pipelines, User_Stories, Promotions, and
  Pipeline_Runs (the migration 3 pipeline tables) are left in place, so the project stays usable
  as a Deployment_Source through its last-retrieve baseline (R7.6) and a later
  re-enable via **adopt** finds everything intact (R12.4).

Git identity (R24):

- `readIdentity` runs `git config --get user.name` and `git config --get
  user.email` (effective values, so a global identity counts, R24.1). When either
  is missing, the commit/merge flow refuses to proceed and the UI asks for the
  missing values (R24.2).
- `setIdentity` validates first (`name` non-empty after trim; `email` contains
  exactly one `@`, R24.5), then writes with `git config --local user.name <name>`
  and `git config --local user.email <email>` (R24.3). It never uses `--global`
  or `--system`, so the Local_User's machine-wide Git config is untouched (R24.4,
  Property 16).
- **Rationale.** Keeping the toggle and identity in one module means the single
  place that can enable Git is also the single place that guarantees a committable
  identity, so the "first commit fails because no identity" case (R24) cannot
  arise from any entry path. Writing identity only with `--local` is both an API
  rule and a tested property because it is the one Git write that could surprise
  the Local_User's other repositories.

### Repository operations (`lib/git/repo.ts`)

The typed surface the Git panel and the pipeline engine (Part 2b) call. Each
function builds a `GitCommand`, runs it through `runGit` (so every call is
allow-list-checked, redacted, and timed), and returns parsed typed data (R9–R11).

```ts
export type BranchInfo = { name: string; current: boolean; upstream: string | null }

export type FileStatus = {
  path: string                 // relative to Project_Root, `/` separators
  index: StatusCode            // staged side
  worktree: StatusCode         // unstaged side
  kind: 'tracked' | 'untracked' | 'ignored'
}
export type StatusCode = ' ' | 'M' | 'A' | 'D' | 'R' | 'C' | 'U' | '?' | '!'

export type WorkingTreeStatus = {
  currentBranch: string | null     // null when unborn (no commits yet, R9.5)
  upstream: string | null
  ahead: number
  behind: number
  hasCommits: boolean              // false on an unborn branch (R9.5)
  staged: FileStatus[]
  changed: FileStatus[]            // tracked, unstaged changes
  untracked: FileStatus[]
}

/** `for-each-ref` over refs/heads with upstream, plus the current branch from rev-parse (R9.1). */
export function listBranches(root: string): Promise<BranchInfo[]>

/** `git -c core.quotepath=off status --porcelain=v2 -z --branch --untracked-files=all`, parsed (R9.2, R9.5). */
export function readStatus(root: string): Promise<WorkingTreeStatus>

/** `git diff -z [--staged] -- <path>` for one file (R9.3). */
export function diffFile(root: string, path: string, opts: { staged: boolean }): Promise<string>

/** `git diff` between two refs, optionally limited to paths (used by compare/promotion review). */
export function diffRefs(root: string, from: string, to: string, paths?: string[]): Promise<string>

/** `git add -- <paths>`; every path is resolveProjectPath-contained first (R10.1). */
export function stage(root: string, paths: string[]): Promise<void>

/** `git restore --staged -- <paths>` to unstage (R10, inverse of stage). */
export function unstage(root: string, paths: string[]): Promise<void>

/** `git commit -m <message>`. Caller guarantees a non-empty message and staged changes (R10.2–R10.4). */
export function commit(root: string, message: string): Promise<CommitResult>

/** `git switch -c <name>` from the current branch (R10.5). Name validated by isValidBranchName. */
export function createBranch(root: string, name: string): Promise<void>

/** `git switch <name>` (R10.6). Returns a dirty_tree error when uncommitted changes block it (R10.7). */
export function switchBranch(root: string, name: string): Promise<SwitchResult>

/** `git fetch <remote>` (network); reports updated refs (R11.1). */
export function fetch(root: string, remote: string): Promise<FetchResult>

/** `git pull --ff-only` for the current branch's upstream (R11.2). Non-fast-forward → non_fast_forward error. */
export function pull(root: string): Promise<PullResult>

/** `git push` to the upstream, or `git push --set-upstream <remote> <branch>` when none is set (R11.3). */
export function push(root: string, opts: { setUpstream?: { remote: string } }): Promise<PushResult>
```

Design points, each tied to a requirement:

- **Status parsing (R9.2, R9.5).** `readStatus` uses porcelain v2 with `-z` and
  `--branch`. Porcelain v2 is a documented, stable grammar (verified with
  `git status -h`): `# branch.*` header lines give the branch, upstream, and
  ahead/behind; `1`/`2` lines are ordinary/renamed changes with separate index
  and worktree status codes; `u` lines are unmerged; `?` lines are untracked;
  `!` lines are ignored. `-z` makes entries NUL-terminated so paths with spaces
  or newlines parse unambiguously (and renames carry two NUL-separated paths).
  On an unborn branch the header reads `# branch.oid (initial)` and
  `# branch.head <name>`, which the parser maps to `hasCommits: false` while
  still returning the untracked/staged lists (R9.5). The parser is pure and
  round-trips against a serializer in tests (Property 15).
- **Pull is `--ff-only` by default (R11.2).** OpenDeploy never rebases or creates
  a merge on pull; a non-fast-forward upstream yields a `non_fast_forward` error
  the UI explains, leaving the Local_User to reconcile with their own tools. This
  also keeps pull within the no-history-rewriting rule (R8.8) — `--rebase` is not
  used, and the allow-list has no `rebase` subcommand anyway.
- **Push never forces (R11.3, R8.8).** `push` uses the configured upstream, or,
  only when the Local_User confirms and none is set, `--set-upstream <remote>
  <branch>`. `--force`/`-f`/`--force-with-lease` are blocked by the allow-list,
  so a forced push is impossible even if a caller asked for one.
- **Switch protects uncommitted work (R10.7).** `switchBranch` never passes
  `--force` or `--discard-changes` (both forbidden); when Git refuses because the
  switch would overwrite local changes, the `dirty_tree` error is returned and
  nothing is discarded.
- **Staging is path-contained (R10.1).** `stage`/`unstage` resolve every path
  through `resolveProjectPath` (Part 1) before adding it, so a crafted path
  cannot stage files outside the Project_Root.
- **Remote credentials stay with the user (R11.4, R8.8).** No command sets a
  credential helper; `GIT_TERMINAL_PROMPT=0`/`GCM_INTERACTIVE=never` turn an
  auth failure into a clean `auth_failed` error (rather than a hung prompt) whose
  message tells the Local_User that Git credentials are managed by their own Git
  configuration.
- **No Remote disables sync (R11.6).** The routes check for a configured Remote
  (via `listRemotes`, a thin `git config --get-regexp ^remote\.` reader) and
  disable fetch/pull/push when there is none.

### API routes (Part 2a)

All Git routes follow the Part 1 conventions: `runtime = 'nodejs'`, Zod body
parsing, the 127.0.0.1 guard, and typed view resources. Every route first
resolves the Local_Project and its `availability` (R1.7) and rejects when the
project is unavailable or Version_Control is off (R12.3). Each route runs through
the Git_Runner, so every response is already redacted (R8.7).

| Method & path | Purpose | Service call | Requirements |
|---|---|---|---|
| `POST /api/projects/[id]/vc` | Turn Version_Control on (`{ kind: 'init' \| 'adopt' }`) or off (`{ kind: 'off' }`) | `vcService.enable` / `disable` | R7.1–R7.3, R7.5–R7.7 |
| `POST /api/projects` (extended) | `{ kind: 'clone', parentDir, label, remoteUrl }` clones then registers | `vcService.enable({kind:'clone'})` | R7.4 |
| `GET /api/projects/[id]/git` | Current branch, branch list with upstreams, Working_Tree_Status, Remote presence, identity-set flag (`?refresh=1` re-queries) | `listBranches` + `readStatus` | R9.1, R9.2, R9.4, R9.5, R11.6 |
| `GET /api/projects/[id]/git/diff?path=&staged=` | Line diff of one file | `diffFile` | R9.3 |
| `POST /api/projects/[id]/git/stage` | Stage/unstage (`{ op: 'stage' \| 'unstage', paths }`) | `stage` / `unstage` | R10.1 |
| `POST /api/projects/[id]/git/commit` | Commit staged changes (`{ message }`); 400 on empty message or nothing staged | identity check + `commit` | R10.2–R10.4, R24 |
| `POST /api/projects/[id]/git/branch` | Create (`{ op: 'create', name }`) or switch (`{ op: 'switch', name }`) | `createBranch` / `switchBranch` | R10.5–R10.7 |
| `POST /api/projects/[id]/git/fetch` | Fetch a Remote (`{ remote }`) | `fetch` | R11.1 |
| `POST /api/projects/[id]/git/pull` | Pull current branch `--ff-only` | `pull` | R11.2, R11.5 |
| `POST /api/projects/[id]/git/push` | Push current branch (`{ setUpstream?: { remote } }`) | `push` | R11.3 |
| `GET /api/projects/[id]/git/identity` | Read effective identity | `readIdentity` | R24.1, R24.2 |
| `POST /api/projects/[id]/git/identity` | Set identity (`{ name, email }`); 400 on bad name/email | `setIdentity` | R24.3–R24.5 |

- The commit route reads the effective identity first; when `user.name` or
  `user.email` is missing it returns a typed `identity_required` result the UI
  turns into the identity prompt, and does not commit (R24.2). Network routes
  (fetch/pull/push) return the `auth_failed`/`non_fast_forward`/`conflict` error
  kinds with the Git message and the "credentials are yours" note (R11.4, R11.5).

Routes for pipelines, user stories, promotions, back-promotions, and the
sample-mode Git flows are defined under "API routes (Part 2b)" below.

### Screens (Part 2a)

- **Projects list / detail — Version_Control toggle.** The read-only badge from
  Part 1 becomes an enable/disable control (R7). Enabling offers the three ways
  (init, adopt an existing repo, clone a URL into an empty parent) and, when a
  first commit needs one, the identity prompt (R24.2). Disabling states that Git
  history and pipeline data are kept (R7.5).
- **Git panel (project detail, Version_Control on).** Shown only when
  Version_Control is on (R12.2, R12.3). It presents: the current branch and the
  branch list with each branch's upstream (R9.1); the Working_Tree_Status as
  changed / staged / untracked lists with per-file diff on demand (R9.2, R9.3); a
  refresh action that re-queries Git (R9.4); stage/unstage, a commit box that
  disables commit on an empty message or nothing staged (R10.2–R10.4), and
  create/switch-branch controls with a clear "working tree has uncommitted
  changes" message when a switch is refused (R10.7); and fetch / pull / push
  actions that are disabled with a "no Remote configured" note when the project
  has no Remote (R11.6). An unborn repository shows "no commits yet" while still
  showing the status (R9.5).
- **Identity prompt.** A small form asking for name and email, shown before the
  first commit or merge when the identity is missing (R24.2), with inline
  validation for an empty name or an email without exactly one `@` (R24.5).

The pipeline board, user-story screens, and promotion/run views are defined
under "Screens (Part 2b)" below.

## Components and Interfaces (Part 2b: pipelines)

The pipeline layer turns a Version_Control project into a Copado-style release
pipeline. It is built from server modules with typed results, so the assistant
tools (R17) and the later MCP layer call the same services the screens call; the
Promotion_Runner and auto-validate poller are the only long-running operations,
and both run as jobs tracked by the existing Job_Monitor.

### Part 2b key decisions

1. **User-story ids are sequenced per project (`US-0001`), and a feature branch
   is created from the Main_Branch at creation (R19).** `stories.ts` allocates
   the next id by reading the project's current maximum and incrementing under
   the Project_Lock, so two concurrent creates cannot collide. `feature/US-0001`
   is always branched from the Main_Branch tip (`git switch -c feature/US-0001
   main`), never from a lower Environment_Branch, so a story carries only its own
   commits and promotes independently (R19.3, the R19 rationale). A story's
   change list grows by union as components are committed (R19.8); nothing is
   ever removed from it, and deleted Local_Changes are rejected from a selection
   (R19.9). *Rationale:* per-project sequencing keeps ids stable and human-
   readable across modes, and branching from main is the invariant the whole
   promotion model depends on.

2. **A Pipeline is an ordered list of stages, each an Environment plus an
   Environment_Branch, with the last stage on the Main_Branch; missing env
   branches are created only at setup, with confirmation (R13).** `pipelines.ts`
   validates the order before saving: at least two stages (R13.1), each
   Environment and each Environment_Branch unique within the pipeline (R13.3), no
   Environment_Branch using a reserved prefix (`feature/`, `promotion/`, via
   `hasReservedPrefix`, R13.4), and the last stage's branch is the Main_Branch
   (R13.2). Branches that do not exist are listed at save time and created from
   the Main_Branch tip only after the Local_User confirms (R13.5, R13.6);
   promotion never creates an Environment_Branch silently (R13 rationale). A
   stage whose Environment_Branch is missing, or whose Environment is removed or
   unavailable, is marked not runnable and blocked from promotion into or out of
   it (R13.8, R13.11). *Rationale:* creating long-lived branches is a
   repository-shaping act the user approves once, up front.

3. **Promotion work runs in an internal Git worktree under the Data_Directory,
   not in the Local_User's checkout (R14, R21).** The Promotion_Runner adds a
   worktree with `git worktree add <dataDir>/worktrees/<projectId>/<promotionId>
   <promotion branch>` and performs every merge, validation-copy, and the final
   Environment_Branch merge inside it. See "Where promotion work runs" below for
   the full rationale, the clean-tree and return-to-branch handling, the
   conflict-resolution flow, and worktree cleanup.

4. **The promotion is a persisted state machine driven by a Promotion_Runner, so
   it resumes after a restart (R14, R20, R21).** Each Promotion stores a `state`
   column; the Promotion_Runner advances it one legal transition at a time and
   the existing Job_Monitor tracks the Salesforce validation and deploy jobs. All
   promotion merges use `git merge --no-ff` (R20); the Environment_Branch is
   merged only after a successful deploy (R14.6), and a failed deploy leaves it
   untouched (R14.7). One active promotion per project is enforced with a partial
   unique index. See "The promotion state machine" below.

5. **Back-promotion reuses the promotion machinery with a lower destination;
   missing stories for a stage are computed from Story_Stage_Status, cross-
   checked with merge-base ancestry (R22).** See "Back-promotion and missing
   stories" below.

6. **Story stage status is stored per (story, stage) and drives a board (R23).**
   See "Story stage status and the board" below.

7. **Auto-validate is an opt-in, per-stage poller that only ever runs a
   check-only validation (R18).** Off by default; see "Auto-validate" below.

8. **Sample mode seeds a real Git repository and a local bare Remote under the
   Data_Directory and drives Salesforce steps through the SampleOrgGateway
   (R16).** See "Sample-mode Git" below.

### User stories (`lib/pipeline/stories.ts`)

```ts
export type StoryChangeId = string   // a Type:FullName component id

export type UserStory = {
  id: string                 // `US-0001`, sequenced per project (R19.1)
  projectId: string
  title: string              // 1..80 chars (R19.2)
  startStageId: string       // defaults to the first Pipeline_Stage (R19.1)
  changeList: StoryChangeId[]  // union of committed components; never shrinks (R19.8)
  createdAt: string
}

export type CreateStoryResult =
  | { ok: true; story: UserStory }
  | { ok: false; reason: 'invalid_title' | 'no_pipeline' | 'main_missing_commit'; message: string }

export type CommitStoryResult =
  | { ok: true; story: UserStory; committed: StoryChangeId[] }
  | { ok: false; reason: 'empty_message' | 'nothing_selected' | 'deleted_selected'
        | 'dirty_conflict' | 'identity_required' | 'git_error'; message: string; detail?: string[] }

export interface StoryService {
  list(projectId: string): Promise<UserStory[]>                               // R17.1, R17.2
  /** Allocates the next `US-NNNN`, creates feature/<id> from Main_Branch (R19.1, R19.3, R19.4). */
  create(input: { projectId: string; title: string; startStageId?: string }): Promise<CreateStoryResult>
  /**
   * Commits selected Local_Changes to the story's Feature_Branch (R19.5): switch to
   * feature/<id>, stage only the selected components' files, commit with a message
   * beginning with the story id, then add the committed Type:FullName ids to the
   * change list (R19.8) and push the Feature_Branch when a Remote is configured (R19.10).
   */
  commitLocal(input: { storyId: string; componentIds: StoryChangeId[]; message: string }): Promise<CommitStoryResult>
  /** Same as commitLocal but first runs a Project_Retrieve of selected org Changes (R19.6, R19.7). */
  commitFromOrg(input: { storyId: string; sourceEnvId: string; changeIds: string[]; message: string }): Promise<CommitStoryResult>
}
```

- `create` rejects a title that is empty or longer than 80 characters (R19.2),
  rejects when the project has no Pipeline, and rejects when the Main_Branch has
  no commit (R19.4) — the Feature_Branch cannot be branched from an unborn main.
  The id is allocated as `US-%04d` from the project's current maximum, under the
  Project_Lock so concurrent creates do not collide.
- `commitLocal` refuses a selection that includes a `deleted` Local_Change
  (R19.9), an empty message (R19.3 of R10 reused), and a selection that resolves
  to no staged files. It stages exactly the selected components' files via
  `repo.stage` (each path `resolveProjectPath`-contained) and no others.
  Committing needs a Git_Identity, so a missing identity returns
  `identity_required` for the UI prompt (R24.2).
- `commitFromOrg` first checks that the retrieve would not overwrite files with
  uncommitted changes and refuses with the file list if it would (R19.7), then
  runs the Part 1 Project_Retrieve into the Feature_Branch checkout before
  staging and committing.
- A story with an empty change list is blocked from inclusion in a Promotion
  (R19.11); the Promotion_Runner checks this before starting.

### Pipeline setup (`lib/pipeline/pipelines.ts`)

```ts
export type PipelineStage = {
  id: string
  pipelineId: string
  position: number           // 0-based order; the last position is the Production_Stage (R13.2)
  environmentId: string      // a saved Environment of this mode
  envBranch: string          // Environment_Branch name; last stage = Main_Branch (R13.2)
}

export type Pipeline = {
  id: string
  projectId: string
  mainBranch: string         // = the last stage's envBranch; defaults to 'main'
  autoValidate: boolean      // pipeline-level default off (R18.2)
  stages: PipelineStage[]    // in position order
}

export type StageRunnability =
  | { runnable: true }
  | { runnable: false; reason: 'branch_missing' | 'env_removed' | 'env_unavailable' }  // R13.8, R13.11

export type SavePipelineResult =
  | { ok: true; pipeline: Pipeline; missingBranches: string[] }  // missingBranches offered for creation (R13.5)
  | { ok: false; reason: 'too_few_stages' | 'duplicate_environment' | 'duplicate_branch'
        | 'reserved_prefix' | 'main_missing_commit' | 'last_stage_not_main'; message: string }

export interface PipelineService {
  get(projectId: string): Promise<Pipeline | null>              // R17.2
  /** Validates order and names, saves stages; reports missing Environment_Branches (R13.1–R13.4, R13.7). */
  save(input: { projectId: string; stages: NewStage[]; mainBranch: string }): Promise<SavePipelineResult>
  /** Creates each confirmed missing Environment_Branch from the Main_Branch tip (R13.6). */
  createMissingBranches(projectId: string, branches: string[]): Promise<{ created: string[]; errors: string[] }>
  /** Reorders stages, recomputing the Production_Stage from the new last position (R13.9). */
  reorder(projectId: string, orderedStageIds: string[]): Promise<Pipeline>
  runnability(stage: PipelineStage): Promise<StageRunnability>  // R13.8, R13.10, R13.11
  setAutoValidate(pipelineId: string, on: boolean): Promise<void>   // R18.2
}
```

- `save` rejects fewer than two stages (R13.1), a duplicate Environment or
  Environment_Branch within the pipeline (R13.3), any Environment_Branch with a
  reserved prefix (R13.4), and a last stage whose branch is not the Main_Branch
  (R13.2). When the Main_Branch has no commit it rejects with
  `main_missing_commit` (R13.7). It never creates branches; it only reports which
  Environment_Branches are missing so the UI can offer creation (R13.5).
- `createMissingBranches` creates each confirmed branch from the Main_Branch's
  latest commit with `git branch <env> main` (R13.6), and is the only path that
  creates an Environment_Branch.
- `reorder` saves the new order and treats the new last stage as the
  Production_Stage (R13.9).

### Where promotion work runs (`lib/pipeline/worktree.ts`)

A promotion must merge feature branches, check out their file versions, run a
deploy from them, and then merge into the Environment_Branch — all without
disturbing the Local_User's working tree, while also letting the Local_User
resolve conflicts on the Promotion_Branch with their own tools (R21).

**Decision: run every promotion step in a dedicated internal worktree**, added
with `git worktree add <dataDir>/worktrees/<projectId>/<promotionId> <promotion
branch>`, rather than switching the Local_User's own checkout.

The two options weighed:

- *Use the Local_User's checkout.* R14.10 requires a clean working tree to start,
  and R14.12 requires returning to the original branch at the end. Driving the
  promotion by switching the user's checkout would meet R14.12 by remembering and
  restoring the original branch, but it blocks the user's editor for the whole
  run, risks leaving them on the Promotion_Branch if the process dies mid-run,
  and forbids them from doing anything in their checkout (including resolving a
  conflict) while a run is in progress.
- *Use an internal worktree (chosen).* A linked worktree shares the one `.git`
  object store but has its own `HEAD`, index, and checkout directory. The
  promotion branch is checked out there, so the Local_User's checkout is never
  touched: their current branch and working tree stay exactly as they were, which
  satisfies R14.12 "switch back to the branch that was checked out before the
  Promotion" trivially — the user's checkout never moved. R14.10's clean-tree
  rule is still enforced against the *user's* checkout before starting (a dirty
  checkout means uncommitted work that promotion history should not race), via a
  `repo.readStatus` check. See the amendment below.

How this meets the specific criteria:

- **R14.10 clean tree.** Before creating the worktree, the Promotion_Runner reads
  the user's working-tree status; a dirty tree refuses the promotion with "the
  working tree must be clean". The internal worktree is always clean because it
  is freshly created at the branch tip.
- **R14.12 return to original branch.** Nothing to undo in the user's checkout;
  the worktree is removed at the end (`git worktree remove`), so there is no
  branch to switch back. The Promotion_Runner records the user's original branch
  name in the Pipeline_Run for display and asserts it is unchanged.
- **R21 conflict resolution with the user's own tools.** When a feature-branch
  merge conflicts, the Runner aborts that merge in the worktree (`git merge
  --abort`), keeps the Promotion_Branch with the merges that already succeeded
  (R21.1), and blocks the run (R21.2). The Promotion_Branch is a normal branch in
  the shared object store, so the Local_User can check it out in *their own*
  checkout (or any other worktree), merge the conflicting feature branch, resolve
  and commit, and optionally push. On retry the Runner reads the Promotion_Branch
  tip afresh from the shared store (recreating the internal worktree at that tip)
  and uses `git merge-base --is-ancestor` to detect which feature branches are
  already contained (R21.3–R21.6). Because the Promotion_Branch lives in the
  shared `.git`, a resolution the user commits in their checkout is immediately
  visible to the next retry.

```ts
export type Worktree = { projectId: string; promotionId: string; dir: string; branch: string }

export interface WorktreeManager {
  /** `git worktree add <dir> <branch>`; `<dir>` is <dataDir>/worktrees/<projectId>/<promotionId>. */
  add(projectId: string, promotionId: string, branch: string): Promise<Worktree>
  /** Reuse the existing worktree dir for a retry, resetting its checkout to the branch tip. */
  reuse(projectId: string, promotionId: string, branch: string): Promise<Worktree>
  /** `git worktree remove --force <dir>` then delete the dir; tolerant of an already-gone dir. */
  remove(projectId: string, promotionId: string): Promise<void>
  /** `git worktree prune` plus removal of orphaned <dataDir>/worktrees/* dirs with no live promotion. */
  pruneAtStartup(): Promise<void>
}
```

- **Cleanup.** A worktree is removed when its Promotion reaches `completed`,
  `failed`, or `canceled`; a `blocked` promotion keeps its worktree so a retry
  can reuse it. `resolveProjectPath`'s containment rule is extended so the
  Git_Runner accepts a `cwd` inside `<dataDir>/worktrees/<projectId>/` as well as
  the Project_Root (amended R8.2).
- **Startup prune.** At process start, `pruneAtStartup` runs `git worktree prune`
  for every Version_Control project and deletes any `<dataDir>/worktrees/*`
  directory that has no promotion in a non-final state, clearing worktrees left
  by a crash. The Promotion_Runner's resume (below) recreates a worktree for any
  promotion still in a mid-run state.
- `file://` worktree paths never involve a Remote; worktrees are local-only and
  carry no credentials.

### The promotion state machine (`lib/pipeline/promotion-runner.ts`)

A Promotion is a persisted state machine. The `promotions.state` column holds the
current state; the Promotion_Runner advances it one legal transition at a time,
persisting after each step so a restart resumes from the stored state (R14, R20,
R21).

```mermaid
stateDiagram-v2
  [*] --> created
  created --> branch_created : worktree add + promotion branch from dest env branch (R14.2)
  branch_created --> merging : begin feature-branch merges
  merging --> conflict : a feature merge conflicts, abort it (R21.1, R21.2)
  merging --> merged : every feature branch merged --no-ff (R14.3, R20.1)
  conflict --> merging : retry; merge only not-yet-contained feature branches (R21.3, R21.5)
  merged --> validating : create deployment from worktree, run Check_Only_Validation (R14.4, R14.5)
  validating --> validated : validation succeeded
  validating --> failed : validation failed (R14.7)
  validated --> awaiting_confirmation : production destination only (R14.5)
  validated --> deploying : non-production destination
  awaiting_confirmation --> deploying : typed-label confirmation + quick deploy (R14.5)
  deploying --> deployed : deploy reached succeeded (R14.6)
  deploying --> failed : deploy failed or canceled; env branch unchanged (R14.7)
  deployed --> merging_env : switch to dest env branch, merge promotion branch --no-ff (R14.6, R20.2)
  merging_env --> pushing : env-branch merge clean
  merging_env --> blocked_merge : env-branch merge conflicts, abort (R14.8)
  pushing --> completed : push dest env branch when Remote set (R14.9)
  completed --> [*]
  failed --> [*]
  blocked_merge --> [*]
  created --> canceled : user cancels
  merging --> canceled
  validating --> canceled
  deploying --> canceled
  canceled --> [*]
```

```ts
export type PromotionState =
  | 'created' | 'branch_created' | 'merging' | 'conflict' | 'merged'
  | 'validating' | 'validated' | 'awaiting_confirmation' | 'deploying'
  | 'deployed' | 'merging_env' | 'pushing' | 'completed'
  | 'failed' | 'blocked_merge' | 'canceled'

export type Promotion = {
  id: string                 // `P0001`, sequenced per project (R14.1)
  projectId: string
  sourceStageId: string
  destStageId: string
  storyIds: string[]         // included User_Stories, in US id order (R14.3)
  branch: string             // promotion/<id>-<destEnvBranch> (R14.2)
  state: PromotionState
  isBackPromotion: boolean   // destination lower than the stories' current stage (R22)
  deploymentId: string | null
  createdAt: string
}

export interface PromotionRunner {
  /** Creates the Promotion and the first Pipeline_Run, then drives it to its next pause state. */
  start(input: { projectId: string; sourceStageId: string; destStageId: string;
                 storyIds: string[]; backPromotion?: boolean }): Promise<StartPromotionResult>
  /** Resumes a promotion after conflict resolution (R21.3–R21.6). */
  retry(promotionId: string): Promise<RetryResult>
  /** Supplies the typed-label confirmation for a production destination (R14.5). */
  confirm(promotionId: string, typedLabel: string): Promise<ConfirmResult>
  cancel(promotionId: string): Promise<void>                    // R14 cancellation
  /** Re-attaches to every non-final promotion at startup and advances it (resume). */
  resumeAll(): Promise<void>
}
```

Mechanics, each tied to a requirement:

- **Start and branch (R14.1, R14.2).** `start` allocates `P%04d` per project,
  rejects when another promotion for the project is active (partial unique
  index), rejects stories with an empty change list (R19.11), refuses a dirty
  user checkout (R14.10), then creates the worktree and the Promotion_Branch from
  the destination Environment_Branch and switches the worktree to it.
- **Feature merges (R14.3, R20.1, R20.3).** In US id order, each Feature_Branch
  is merged into the Promotion_Branch with `git merge --no-ff -m "<US id> into
  <P id>"`. A conflict aborts that one merge (`git merge --abort`), sets the run
  `blocked`, lists the conflicting files and stories, and stops (R21.1, R21.2).
  Because feature branches come from main, the Promotion_Branch holds the feature
  file versions, not the source stage's branch (R14.3).
- **What is deployed (R14.4).** When every feature branch is merged, the Runner
  builds the deployment selection as the union of the included stories' change
  lists and copies those components' files **from the worktree checkout** into a
  Staging_Project by reusing Part 1's `copySelectionIntoStaging` with a
  `promotion` Deployment_Source. The deployment target is the destination stage's
  Environment.
- **Validation, gates, deploy (R14.5).** The deployment runs the existing
  Check_Only_Validation, test levels, Deploy_Job monitoring, and cancellation.
  For a production destination the existing production safeguards apply: a prior
  successful validation of the current selection hash, RunLocalTests, typed-label
  confirmation (`awaiting_confirmation` → `confirm`), and quick deploy when
  eligible.
- **Env-branch merge after success (R14.6, R20.2).** Only when the deployment
  reaches `succeeded` does the Runner, in the worktree, switch to the destination
  Environment_Branch and merge the Promotion_Branch with `git merge --no-ff`. A
  failed or canceled deploy leaves the Environment_Branch unchanged (R14.7). An
  env-branch merge conflict is aborted and the run set `blocked_merge` with
  "deployed, but the Environment_Branch was not updated" (R14.8).
- **Push (R14.9).** When a Remote is configured, the Promotion_Branch is pushed
  after the feature merges and the Environment_Branch is pushed after its merge,
  so the Local_User can open pull requests in their hosting tool.
- **Retry after conflict (R21.3–R21.6).** `retry` reuses the existing
  Promotion_Branch (R21.3). When a Remote is set it first fetches and
  fast-forward-only updates the local Promotion_Branch (R21.4), and sets
  `blocked` if local and remote have diverged (R21.7). It then recreates the
  worktree at the Promotion_Branch tip and, for each included Feature_Branch,
  runs `git merge-base --is-ancestor <feature tip> <promotion branch>`: an
  ancestor is already contained and skipped (R21.5); only not-yet-contained
  branches are merged. When all are contained it continues to validation and
  deploy (R21.6).
- **One active promotion per project.** Enforced by a partial unique index on
  `promotions (project_id) where state not in ('completed','failed','canceled',
  'blocked_merge')`, matching R14.11's "while a Pipeline_Run is running … reject
  other Promotions and other Git actions". The Project_Lock (shared with the MCP
  spec) also guards Git actions for the project while a run is active.
- **Resume (R14, R15).** `resumeAll` loads every promotion not in a final state
  and re-drives it: a promotion interrupted in `merging`/`validating`/`deploying`
  is resumed by re-reading the worktree and the Job_Monitor's record of the
  validation/deploy job; a promotion in `conflict`/`blocked`/`blocked_merge`
  waits for a `retry`.

### Back-promotion and missing stories (`lib/pipeline/missing.ts`)

A Back_Promotion brings a Lower_Stage in line with higher ones by promoting into
it stories that already reached a Higher_Stage (R22). It reuses the
Promotion_Runner with the Lower_Stage as the destination (`backPromotion: true`,
R22.3), so all the merge, validation, deploy, and merge-into-env mechanics of
R14, R20, and R21 apply unchanged.

**Missing-stories computation.** For a target stage, the missing stories are the
stories present in any Higher_Stage minus those already present in the target
stage (R22.2). "Present" means the stage is the story's starting Pipeline_Stage
or the story's Story_Stage_Status there is `deployed` (R22.1).

```ts
/**
 * Stories present in some Higher_Stage but not present in `stageId` (R22.1, R22.2).
 * Source of truth is Story_Stage_Status, cross-checked with merge-base ancestry:
 * a story is only offered when its Feature_Branch tip is an ancestor of some
 * Higher_Stage's Environment_Branch, so status and Git agree before a back-promotion.
 */
export function missingStories(
  pipeline: Pipeline, stageId: string,
  statuses: StoryStageStatus[], stories: UserStory[],
  isAncestor: (featureTip: string, envBranch: string) => Promise<boolean>,
): Promise<UserStory[]>
```

- **Why Story_Stage_Status is the source of truth, cross-checked with Git.**
  Status is the authoritative record of what OpenDeploy deployed where (R23); it
  is updated only when a promotion's deploy succeeds (R23.3), so it reflects
  intent and outcome. But status alone could drift from the repository if a user
  merged branches by hand, so the candidate set is intersected with a
  merge-base ancestry check (`git merge-base --is-ancestor <feature tip> <higher
  env branch>`): a story is offered for back-promotion only when both agree it is
  deployed higher and absent here. This keeps the board honest without making Git
  history the primary store (which would be slow to scan and could not represent
  "in promotion").
- `start` for a back-promotion rejects a story already present in the
  destination or not present in any Higher_Stage (R22.5). On success it records
  each included story as `deployed` in the destination stage and leaves each
  story's current stage unchanged (R22.4) — a back-promotion fills a lower stage
  without changing where the story "is" (its current stage stays the highest).

### Story stage status and the board (`lib/pipeline/status.ts`)

```ts
export type StageStatusValue = 'not_present' | 'in_promotion' | 'deployed'

export type StoryStageStatus = {
  storyId: string
  stageId: string
  value: StageStatusValue          // defaults to not_present (R23.1)
  promotionId: string | null       // the promotion that last set it (R23.3)
  updatedAt: string | null
  priorValue: StageStatusValue | null   // while in_promotion: the value before the promotion (R23.4)
  priorPromotionId: string | null       // while in_promotion: the promotion id before it
}

/** A story's current stage is the last stage, in pipeline order, where it is present (R23.5). */
export function currentStage(pipeline: Pipeline, statuses: StoryStageStatus[], story: UserStory): PipelineStage

export type BoardColumn = {
  stage: PipelineStage
  cards: Array<{ story: UserStory; statusHere: StageStatusValue }>  // stories whose current stage is this stage
  missing: UserStory[]              // present in a Higher_Stage, missing here (R22.2, R23.6)
}

/** One column per stage in order; each story appears as a card under its current stage (R23.6). */
export function buildBoard(pipeline: Pipeline, stories: UserStory[], statuses: StoryStageStatus[]): BoardColumn[]
```

- Status transitions follow R23: including a story in a promotion whose latest
  run is running or blocked sets the destination-stage status to `in_promotion`
  (R23.2); a successful deploy sets it to `deployed` with the promotion id and
  finish time (R23.3); a failed or canceled run returns it to its prior value
  (R23.4). "Present" = starting stage or `deployed` (R22.1), and a story's
  current stage is the last present stage (R23.5).
- The board shows one column per stage in order, each story as a card in its
  current-stage column, every stage's per-story status, and the missing-story
  badges from `missingStories` (R23.6, R22.2) — a Copado-style board.

### Pipeline runs and logs (`lib/pipeline/runs.ts`)

```ts
export type PipelineRunStatus = 'running' | 'blocked' | 'failed' | 'succeeded' | 'canceled'  // R15.2

export type PipelineRunLog = {
  runId: string
  seq: number
  step: string                 // e.g. 'merge feature/US-0001', 'validate', 'deploy', 'merge int'
  level: 'info' | 'warn' | 'error'
  message: string              // redacted (redactGitText); capped length
  at: string
}

export type PipelineRun = {
  id: string
  promotionId: string
  projectId: string
  sourceStageId: string
  destStageId: string
  storyIds: string[]
  branch: string
  mergeResults: Array<{ storyId: string; result: 'merged' | 'conflict' | 'already_contained' }>  // R15.3
  deploymentId: string | null
  validationResult: 'passed' | 'failed' | null
  envMergeResult: 'merged' | 'conflict' | null
  status: PipelineRunStatus
  startedAt: string
  finishedAt: string | null
}
```

- A Pipeline_Run is created when a Promotion starts or is retried, recording the
  promotion, project, stages, stories, branch, and start time (R15.1). It stores
  each Feature_Branch merge result, the deployment id, the validation result, the
  Environment_Branch merge result, and the step log (R15.3). A Promotion shows
  its latest run's status and is marked completed once a run succeeds (R15.4).
  Runs are kept after reaching a final status so the history remains (R15.6).
- **Log redaction and capping (R15).** Every log line passes through
  `redactGitText` before it is stored, so no Remote-URL credential or SFDX secret
  is ever written (R8.7 reused). Logs are appended per step, each message capped
  at `LOG_MESSAGE_MAX` characters and the per-run log capped at `LOG_LINES_MAX`
  lines (oldest-beyond-cap dropped), so a runaway step cannot grow storage
  without bound.

### Auto-validate (`lib/pipeline/auto-validate.ts`)

```ts
export interface AutoValidatePoller {
  /** For each auto-validate-enabled stage, detect an un-validated commit on its Environment_Branch head. */
  check(pipelineId: string): Promise<Array<{ stageId: string; envBranch: string; headCommit: string }>>
  /** Runs a Check_Only_Validation for one stage head; never deploys (R18.2, R18.3). */
  validate(stageId: string): Promise<ValidateResult>
}
```

- Auto-validate is off by default and set per pipeline (R18.2); a stage is polled
  only when the pipeline's `autoValidate` flag is on. The poller watches each
  enabled stage's Environment_Branch head, triggered by a fetch interval or a
  local ref change (not a background scheduler that acts on its own); when the
  head has a commit that has not been validated and the Local_User refreshes the
  Pipeline view, OpenDeploy offers to run a Check_Only_Validation for that stage
  (R18.2). It never starts a deployment; a deployment always needs a separate
  explicit action (R18.3, R18.1). *Rationale:* this keeps the "user-triggered,
  never deploys behind your back" guarantee of R18 while still surfacing stale
  environment branches.

### Sample-mode Git (`lib/pipeline/sample.ts`)

- **Seeded repository and bare Remote (R16.1).** In `sample` mode OpenDeploy
  creates, under the Data_Directory, a real sample Local_Project Git_Repository
  and a local **bare** repository configured as its Remote. Both are real `git`
  repositories operated through the Git_Runner; `validateRemoteUrl` allows the
  `file://` URL of the bare repo **only** in sample mode (`allowFile: true`),
  and rejects `file://` everywhere else (Part 2a `refs.ts`).
- **Seeded branches and stories (R16.2, R16.3).** The sample repository is seeded
  with the Environment_Branches `dev1`, `int`, `uat`, and `main` and with sample
  User_Stories whose commits come from the existing sample changes
  (`lib/source-org.ts` via the sample data). The sample Pipeline maps these
  branches to the four sample Environments (`dev`, `qa`, `uat`, `prod`) exposed by
  `SampleOrgGateway`. The Local_User can run the full flow — create a story,
  commit to its Feature_Branch, promote, and back-promote — with real Git against
  the sample repo and its bare Remote (R16.3).
- **Simulated Salesforce steps (R16.4).** Project_Retrieve, Local_Project
  deployment, and the validation and deploy steps of a Promotion run through the
  existing simulated jobs of `SampleOrgGateway`; no `sf` process starts.
- **Git missing (R16.5).** When `locateGit` returns null in sample mode,
  OpenDeploy states that Git is required for the version control sample and keeps
  the other sample flows (org-to-org deployments, project retrieve/compare/deploy
  simulations that do not need Git) available.
- **Mode isolation (R16.6, R16.7).** Only `sample`-mode Local_Projects,
  User_Stories, Promotions, and Pipeline_Runs are listed in sample mode, matching
  how deployments are already separated by mode; in `cli` mode every project,
  Git, story, and pipeline operation goes through the CLI_Runner and Git_Runner.

### Assistant tools (`lib/deployment-assistant.ts` changes)

The Deployment_Assistant gains read tools and exactly one creating tool, and is
blocked from every mutating Git or pipeline action (R17).

New tools (each calls the same services the screens call):

| Tool | Purpose | Service | Requirement |
|---|---|---|---|
| `listProjects` | List Local_Projects with availability and VC flag | `registry.list` | R17.1 |
| `showLocalChanges` | A project's Local_Changes | `snapshot.diffSnapshot` / `repo.readStatus` | R17.1 |
| `showGit` | Branches and Working_Tree_Status | `listBranches` + `readStatus` | R17.1 |
| `listUserStories` | User_Stories of a project | `stories.list` | R17.2 |
| `listPipelineStages` | Stages and each stage's Story_Stage_Statuses | `pipelines.get` + `status` | R17.2 |
| `showPromotionStatus` | Promotions and their Pipeline_Run status | `runs` / `promotions` | R17.2 |
| `createUserStory` | Create a story and its Feature_Branch through the screen rules | `stories.create` | R17.3 |

- `createUserStory` is the only new mutating tool, and it does exactly what the
  screen does (R17.3, R19): allocate the id, create `feature/<id>` from the
  Main_Branch, validate the title. The assistant creates no other branch (R17.5).
- Forbidden actions, enforced by the assistant simply not exposing a tool for
  them (R17.5): **commit, merge, push, start a Promotion or Back_Promotion, start
  a deployment from a Local_Project, create or delete any branch other than the
  Feature_Branch of a story it creates, and turn Version_Control on or off.** If
  asked to deploy from a project, the assistant runs the Check_Only_Validation
  only and tells the Local_User to start the deployment on the review screen
  (R17.4). The assistant never includes Remote URL credentials, org tokens,
  refresh tokens, or SFDX auth URLs in a model request (R17.6, reusing the
  existing redaction before any tool result is returned to the model).

### API routes (Part 2b)

All routes follow the Part 1/2a conventions: `runtime = 'nodejs'`, Zod body
parsing, the 127.0.0.1 guard, typed view resources, and a project
availability + Version_Control-on check first. Long operations (a Promotion's
run, a story commit-from-org retrieve) respond `202` with a job/run resource so
the Job_Monitor and the later MCP Agent_Job layer observe one job model.

| Method & path | Purpose | Service | Requirements |
|---|---|---|---|
| `GET /api/projects/[id]/stories` | List User_Stories with change lists and current stage | `stories.list` | R17.2, R23 |
| `POST /api/projects/[id]/stories` | Create a story (`{ title, startStageId? }`) and its Feature_Branch | `stories.create` | R19.1–R19.4 |
| `POST /api/projects/[id]/stories/[sid]/commit` | Commit selected components (`{ source: 'local' \| 'org', componentIds \| {sourceEnvId, changeIds}, message }`) | `stories.commitLocal` / `commitFromOrg` | R19.5–R19.11 |
| `GET /api/projects/[id]/pipeline` | Pipeline, stages, runnability, and the board | `pipelines.get` + `status.buildBoard` | R13.10, R23.6 |
| `POST /api/projects/[id]/pipeline` | Save/validate the stage list (`{ stages, mainBranch }`); returns missing branches | `pipelines.save` | R13.1–R13.4, R13.7 |
| `POST /api/projects/[id]/pipeline/branches` | Create confirmed missing Environment_Branches | `pipelines.createMissingBranches` | R13.5, R13.6 |
| `POST /api/projects/[id]/pipeline/reorder` | Reorder stages (`{ orderedStageIds }`) | `pipelines.reorder` | R13.9 |
| `POST /api/projects/[id]/pipeline/auto-validate` | Toggle auto-validate (`{ on, stageId? }`) | `pipelines.setAutoValidate` | R18.2 |
| `POST /api/projects/[id]/pipeline/validate` | Offer/run a stage's Check_Only_Validation (never deploys) | `autoValidate.validate` | R18.2, R18.3 |
| `POST /api/projects/[id]/promotions` | Start a Promotion (`{ sourceStageId, destStageId, storyIds }`) | `promotionRunner.start` | R14.1–R14.5, R14.10, R14.11 |
| `POST /api/projects/[id]/promotions/[pid]/retry` | Retry a blocked Promotion | `promotionRunner.retry` | R21.3–R21.7 |
| `POST /api/projects/[id]/promotions/[pid]/confirm` | Production typed-label confirmation (`{ typedLabel }`) | `promotionRunner.confirm` | R14.5 |
| `POST /api/projects/[id]/promotions/[pid]/cancel` | Cancel a Promotion | `promotionRunner.cancel` | R14, R15.2 |
| `POST /api/projects/[id]/back-promotions` | Start a Back_Promotion into a lower stage (`{ destStageId, storyIds }`) | `promotionRunner.start({backPromotion:true})` | R22.3–R22.5 |
| `GET /api/projects/[id]/promotions` | List Promotions with latest-run status | `promotions.list` + `runs` | R15.4, R17.2 |
| `GET /api/projects/[id]/runs/[rid]` | One Pipeline_Run: stages, stories, merge results, validation, deploy status, log | `pipelineRuns.get` + `logs` | R15.5 |

- The promotion and retry routes return the Promotion's current `state` and the
  latest Pipeline_Run so the UI can show progress; a production destination
  reaching `awaiting_confirmation` surfaces the typed-label prompt, and only the
  confirm route advances it (R14.5). Starting a deployment is never implicit in
  any auto-validate route (R18.3).

### Screens (Part 2b)

Shown only when a Local_Project has Version_Control on (R12.2, R12.3).

- **User stories.** A list of the project's User_Stories with id, title, change
  list, and current stage; a create form validating the title (R19.2); and a
  commit panel that reuses the Local_Changes view to pick components (deletions
  shown but not selectable, R19.9) and commit them to the story's Feature_Branch,
  with the identity prompt when needed (R24.2).
- **Pipeline setup.** An ordered stage editor (Environment + Environment_Branch
  per stage), with inline validation for the order rules (R13.1–R13.4), a
  "missing branches" prompt offering creation from the Main_Branch (R13.5), a
  drag-to-reorder control (R13.9), per-stage runnability badges (R13.8, R13.10,
  R13.11), and a per-pipeline/per-stage auto-validate toggle (R18.2).
- **Pipeline board (R23.6).** A Copado-style board: one column per stage in
  order, each User_Story shown as a card under its current stage, every stage's
  per-story status (`not present` / `in promotion` / `deployed`), and a
  missing-story badge per stage listing stories present in a Higher_Stage but
  absent here (R22.2). A card's promote action opens the promotion dialog; a
  stage's missing badge opens the back-promotion dialog.
- **Promotion and run views.** A promotion dialog to pick stories and confirm;
  a live run view showing the state-machine progress, each Feature_Branch merge
  result, the validation result, the deployment status and console (reusing the
  existing deployment review/console), the Environment_Branch merge result, and
  the step log (R15.5); a retry action on a blocked run with the conflicting
  files and the instruction to resolve on the Promotion_Branch with the user's
  own tools (R21); and, for a production destination, the typed-label
  confirmation (R14.5).
- **Sample mode.** The same screens run against the seeded sample project; when
  Git is not installed, a banner states that Git is required for the version
  control sample while the other sample flows stay available (R16.5).

## Data Models

### Domain types (`lib/projects/types.ts` and changes to storage types)

```ts
export type LocalProject = {
  id: string                       // UUID
  mode: OrgSourceMode              // 'cli' | 'sample', isolates sample projects (R16.6)
  label: string                    // 1..40 chars, unique per mode (R1.4)
  root: string                     // absolute realpath Project_Root (R2.1)
  defaultPackageDir: string        // relative path, from sfdx-project.json
  versionControl: boolean          // per-project flag, default false (R7.1); behaviour is Part 2a
  createdAt: string
}

export type NewLocalProject = Pick<LocalProject, 'mode' | 'label' | 'root' | 'defaultPackageDir'>

export type RetrieveSnapshot = {
  projectId: string
  sourceEnvId: string | null       // the Environment retrieved from
  sourceLabel: string
  componentIds: string[]           // Type:FullName ids retrieved (R3.4)
  files: FileHash[]                // every file in every package dir, sorted by path
  finishedAt: string
}

/** Stored on each Deployment (R6.1). Org-to-org rows use { kind: 'org' }. */
export type DeploymentSource =
  | { kind: 'org' }                                  // sourceEnvId already on the row
  | { kind: 'project'; projectId: string; projectLabel: string }
  /** A promotion deploys files checked out in the Promotion_Worktree at the promotion branch tip. */
  | { kind: 'promotion'; projectId: string; projectLabel: string; promotionId: string; worktree: string }
```

For a `kind: 'promotion'` source the deployment's files are taken from the
Promotion_Worktree checkout (not the live project tree); the selection is the
union of the included stories' change lists, and `copySelectionIntoStaging`
copies those components' files out of the worktree into the Staging_Project.

The `Deployment` type (storage) gains a `source: DeploymentSource`. For
`kind: 'org'` the existing `sourceEnvId`/`sourceUsername`/`sourceLabel` fields are
authoritative; for `kind: 'project'` `sourceEnvId` references the project's last
retrieve Environment only for display and the project files are the real source.

### SQLite schema (migration 2)

Appended to `MIGRATIONS` in `lib/storage/sqlite/migrations.ts` as
`{ version: 2, name: 'local_projects', sql: MIGRATION_2_SQL }`. Migration 1 is
never edited (the migration runner applies 2 on top; Property: migrations apply
in order, already covered by the base spec).

```sql
create table projects (
  id text primary key,
  mode text not null check (mode in ('cli','sample')),
  label text not null check (length(label) between 1 and 40),
  root text not null,                         -- absolute realpath Project_Root (R2.1)
  default_package_dir text not null,
  version_control integer not null default 0 check (version_control in (0,1)),  -- R7.1; Part 2a uses it
  created_at text not null
);
-- Labels unique per mode (R1.4); Project_Root unique per mode so one folder is registered once.
create unique index projects_label_active on projects (mode, lower(label));
create unique index projects_root_active on projects (mode, root);

create table retrieve_snapshots (
  project_id text primary key references projects(id) on delete cascade,  -- last-retrieve baseline (R3.4)
  source_env_id text,                         -- nullable; the Environment may be removed later
  source_label text not null,
  component_ids text not null default '[]' check (json_type(component_ids) = 'array'),
  files text not null default '[]' check (json_type(files) = 'array'),    -- JSON FileHash[]
  finished_at text not null
);

-- Deployment_Source columns (R6.1, R12.5). Existing rows default to an org source.
alter table deployments add column source_kind text not null default 'org'
  check (source_kind in ('org','project','promotion'));
alter table deployments add column source_project_id text references projects(id);
alter table deployments add column source_project_label text;
```

- `retrieve_snapshots` keyed by `project_id` keeps exactly one baseline per
  project (R3.4); a new retrieve replaces it; a failed retrieve leaves it
  unchanged (R3.5) because the row is written only after the CLI succeeds.
- `on delete cascade` removes a project's snapshot when its registration is
  removed; deployments keep a nullable `source_project_id` so historical
  project-source rows survive a project removal (they show the stored
  `source_project_label`).

### SQLite schema (migration 3, Git part)

Appended to `MIGRATIONS` as `{ version: 3, name: 'version_control', sql:
MIGRATION_3_SQL }`. Migrations 1 and 2 are never edited; the runner applies 3 on
top (versions ascending and unique, per the base spec). Part 2a adds only the
per-project Git settings table; the pipeline tables are Part 2b (below).

```sql
-- Per-project Git settings. One row per project that has had Version_Control on.
-- version_control itself stays on the projects table (migration 2, R7.1); this
-- row caches the Git facts the UI shows without shelling out on every render.
create table project_git (
  project_id text primary key references projects(id) on delete cascade,
  remote_name text,                    -- e.g. 'origin'; null when no Remote (R11.6)
  remote_url text,                     -- stored already redacted (R8.7); null when no Remote
  main_branch text not null default 'main',   -- Main_Branch name (R13.2 default); set at enable
  identity_set integer not null default 0 check (identity_set in (0,1)),  -- R24: a local identity has been written
  updated_at text not null
);
```

- `project_git` is keyed by `project_id` and cascades on project removal, so
  removing a registration drops its Git settings (the on-disk `.git` is never
  touched — removal only deletes registration data, R1.8, R7.5).
- `remote_url` is always stored through `redactRemoteUrl`, so a token embedded in
  a clone URL is never written to the database (R8.7, Property 13).
- `identity_set` records that `setIdentity` wrote a local identity (R24.3); it is
  a cache of "we have asked and stored", while `readIdentity` remains the source
  of truth before any commit (R24.1).
- Turning Version_Control off does not delete this row (R7.5); re-enabling via
  adopt reuses it.

### SQLite schema (migration 3, pipeline tables)

The remainder of `MIGRATION_3_SQL` adds the pipeline tables, in the same
migration 3 so the Git foundation and the pipeline tables ship together.
Migrations 1 and 2 are never edited. Story, promotion, and run ids are sequenced
per project (not globally), so the sequencing counters live with the project.

```sql
create table user_stories (
  id text not null,                       -- `US-0001`, sequenced per project (R19.1)
  project_id text not null references projects(id) on delete cascade,
  title text not null check (length(title) between 1 and 80),   -- R19.2
  start_stage_id text not null,
  change_list text not null default '[]' check (json_type(change_list) = 'array'),  -- Type:FullName[] (R19.8)
  created_at text not null,
  primary key (project_id, id)
);

create table story_changes (
  project_id text not null,
  story_id text not null,
  component_id text not null,             -- Type:FullName; one row per committed component
  added_at text not null,
  primary key (project_id, story_id, component_id),
  foreign key (project_id, story_id) references user_stories(project_id, id) on delete cascade
);

create table pipelines (
  id text primary key,
  project_id text not null references projects(id) on delete cascade,
  main_branch text not null default 'main',          -- R13.2
  auto_validate integer not null default 0 check (auto_validate in (0,1)),  -- R18.2, off by default
  created_at text not null
);
-- One pipeline per project.
create unique index pipelines_one_per_project on pipelines (project_id);

create table pipeline_stages (
  id text primary key,
  pipeline_id text not null references pipelines(id) on delete cascade,
  position integer not null,              -- 0-based; last position is the Production_Stage (R13.2)
  environment_id text not null,           -- a saved Environment of the project's mode
  env_branch text not null,               -- Environment_Branch; last stage = main_branch
  auto_validate integer not null default 0 check (auto_validate in (0,1)),  -- per-stage (R18.2)
  check (env_branch not like 'feature/%' and env_branch not like 'promotion/%')  -- R13.4
);
-- Each Environment and each Environment_Branch appears once per pipeline (R13.3).
create unique index pipeline_stages_env on pipeline_stages (pipeline_id, environment_id);
create unique index pipeline_stages_branch on pipeline_stages (pipeline_id, env_branch);
create unique index pipeline_stages_position on pipeline_stages (pipeline_id, position);

create table promotions (
  id text not null,                       -- `P0001`, sequenced per project (R14.1)
  project_id text not null references projects(id) on delete cascade,
  source_stage_id text not null,
  dest_stage_id text not null,
  story_ids text not null default '[]' check (json_type(story_ids) = 'array'),  -- US ids in order (R14.3)
  branch text not null,                   -- promotion/<id>-<destEnvBranch> (R14.2)
  state text not null check (state in (
    'created','branch_created','merging','conflict','merged','validating','validated',
    'awaiting_confirmation','deploying','deployed','merging_env','pushing','completed',
    'failed','blocked_merge','canceled')),
  is_back_promotion integer not null default 0 check (is_back_promotion in (0,1)),  -- R22
  deployment_id text references deployments(id),
  created_at text not null,
  primary key (project_id, id)
);
-- One active promotion per project (R14.11): a project may have at most one promotion
-- that is not in a final state.
create unique index promotions_one_active_per_project on promotions (project_id)
  where state not in ('completed','failed','canceled','blocked_merge');

create table promotion_stories (
  project_id text not null,
  promotion_id text not null,
  story_id text not null,
  position integer not null,              -- merge order = US id order (R14.3)
  primary key (project_id, promotion_id, story_id),
  foreign key (project_id, promotion_id) references promotions(project_id, id) on delete cascade
);

create table pipeline_runs (
  id text primary key,
  promotion_id text not null,
  project_id text not null references projects(id) on delete cascade,
  source_stage_id text not null,
  dest_stage_id text not null,
  story_ids text not null default '[]' check (json_type(story_ids) = 'array'),
  branch text not null,
  merge_results text not null default '[]' check (json_type(merge_results) = 'array'),  -- R15.3
  deployment_id text references deployments(id),
  validation_result text check (validation_result in ('passed','failed')),
  env_merge_result text check (env_merge_result in ('merged','conflict')),
  status text not null check (status in ('running','blocked','failed','succeeded','canceled')),  -- R15.2
  started_at text not null,
  finished_at text
);
create index pipeline_runs_promotion on pipeline_runs (promotion_id, started_at desc);

create table pipeline_run_logs (
  run_id text not null references pipeline_runs(id) on delete cascade,
  seq integer not null,                   -- append order within the run
  step text not null,
  level text not null check (level in ('info','warn','error')),
  message text not null,                  -- already redacted; capped length (R15, R8.7)
  at text not null,
  primary key (run_id, seq)
);

create table story_stage_status (
  project_id text not null references projects(id) on delete cascade,
  story_id text not null,
  stage_id text not null,
  value text not null default 'not_present' check (value in ('not_present','in_promotion','deployed')),  -- R23.1
  promotion_id text,                      -- the promotion that last set it (R23.3)
  updated_at text,
  prior_value text,                       -- while in_promotion: value before the promotion (R23.4)
  prior_promotion_id text,                -- while in_promotion: promotion id before it
  primary key (project_id, story_id, stage_id)
);
```

- `promotions_one_active_per_project` is the partial unique index that enforces
  one active promotion per project (R14.11, Property 22); the terminal states are
  excluded so completed/failed/canceled/blocked-merge promotions do not block a
  new one.
- `promotion` is added to the `deployments.source_kind` check in migration 2 (it
  already lists `'promotion'`); the `source_project_id`/`source_project_label`
  columns carry the promotion's project, and the worktree path is derived, not
  stored on the deployment.
- Per-project composite primary keys (`user_stories`, `promotions`) let ids be
  sequenced per project while staying unique in the table; `pipeline_runs` keeps
  a global UUID `id` because a promotion can have several runs (retries).
- All JSON columns use `json_type(...) = 'array'` checks, matching migration 2's
  style, so a malformed list cannot be written.

### Storage_Interface extension (`lib/storage/types.ts`)

New namespaces added to the `Storage` interface — `projects` and
`retrieveSnapshots` (Part 1), and `projectGit` (Part 2a). `MemoryStorage` and
`SqliteStorage` implement all of them and stay equivalent (Properties 5, 11, 17).

```ts
interface Storage {
  // ...existing environments, deployments, conversations, messages, settings...
  projects: {
    list(filter: { mode: OrgSourceMode }): Promise<LocalProject[]>
    get(id: string): Promise<LocalProject | null>
    create(input: NewLocalProject): Promise<LocalProject>   // throws StorageConstraintError on dup label/root
    setVersionControl(id: string, on: boolean): Promise<void>   // stored in Part 1, driven by Part 2a
    remove(id: string): Promise<void>                       // cascades to retrieve_snapshots
  }
  retrieveSnapshots: {
    get(projectId: string): Promise<RetrieveSnapshot | null>
    save(snapshot: RetrieveSnapshot): Promise<void>         // upsert: replaces the project's baseline
  }
  deployments: {
    // create() now accepts source fields; a new helper sets the project source:
    // create(input: NewDeploymentRecord & { source: DeploymentSource }): Promise<Deployment>
  }
  // Part 2a: per-project Git settings (project_git table).
  projectGit: {
    get(projectId: string): Promise<ProjectGitSettings | null>
    /** Upsert. remoteUrl is stored already redacted. */
    save(settings: ProjectGitSettings): Promise<void>
    /** Clears cached Git settings without touching version_control or pipeline data. */
    remove(projectId: string): Promise<void>
  }
}
```

```ts
export type ProjectGitSettings = {
  projectId: string
  remoteName: string | null     // null when no Remote (R11.6)
  remoteUrl: string | null      // already redacted (R8.7)
  mainBranch: string            // defaults to 'main' (R13.2)
  identitySet: boolean          // a local Git identity has been written (R24)
  updatedAt: string
}
```

- `projects.create` enforces unique label and root per mode, matching the SQLite
  indexes, so the Memory implementation rejects the same inputs (Property 5).
- `deployments.list` keeps filtering by mode; the stored `source_*` columns ride
  along in the `Deployment` resource so the list can label each row (R12.5).
- `projectGit` is implemented by both `MemoryStorage` and `SqliteStorage` and
  stays equivalent (Property 17); `remoteUrl` is redacted by the caller
  (`vc-mode`) before `save`, so storage never sees a raw credential.

The `Storage` interface also gains the pipeline namespaces. `MemoryStorage` and
`SqliteStorage` implement all of them and stay equivalent (Property 28).

```ts
interface Storage {
  // ...projects, retrieveSnapshots, projectGit (above)...
  userStories: {
    list(projectId: string): Promise<UserStory[]>
    get(projectId: string, id: string): Promise<UserStory | null>
    /** Allocates the next `US-NNNN` for the project atomically and inserts the row (R19.1). */
    create(input: { projectId: string; title: string; startStageId: string }): Promise<UserStory>
    /** Unions componentIds into the change list and records them in story_changes (R19.8). */
    addChanges(projectId: string, id: string, componentIds: string[]): Promise<UserStory>
  }
  pipelines: {
    get(projectId: string): Promise<Pipeline | null>
    save(input: { projectId: string; mainBranch: string; stages: NewStage[] }): Promise<Pipeline>  // throws on dup env/branch
    setAutoValidate(pipelineId: string, on: boolean, stageId?: string): Promise<void>
    reorder(pipelineId: string, orderedStageIds: string[]): Promise<Pipeline>
  }
  promotions: {
    list(projectId: string): Promise<Promotion[]>
    get(projectId: string, id: string): Promise<Promotion | null>
    /** Allocates `P-NNNN`; throws StorageConstraintError when a promotion is already active (R14.11). */
    create(input: NewPromotion): Promise<Promotion>
    /** Advances the persisted state machine; only the runner calls this. */
    setState(projectId: string, id: string, state: PromotionState, patch?: Partial<Promotion>): Promise<Promotion>
    /** Promotions not in a final state, for resume at startup. */
    listActive(): Promise<Promotion[]>
  }
  storyStageStatuses: {
    forProject(projectId: string): Promise<StoryStageStatus[]>
    set(status: StoryStageStatus): Promise<void>            // upsert (R23.2–R23.4)
  }
  pipelineRuns: {
    create(input: NewPipelineRun): Promise<PipelineRun>     // R15.1
    get(id: string): Promise<PipelineRun | null>
    /** Promotion ids are unique per project only, so the lookup is project-scoped. */
    listForPromotion(projectId: string, promotionId: string): Promise<PipelineRun[]>  // latest first (R15.4)
    update(id: string, patch: Partial<PipelineRun>): Promise<PipelineRun>  // R15.3
    /** Appends one redacted, length-capped log line; drops oldest beyond the per-run cap (R15). */
    appendLog(runId: string, line: Omit<PipelineRunLog, 'runId' | 'seq'>): Promise<void>
    logs(runId: string): Promise<PipelineRunLog[]>
  }
}
```

- `userStories.create` and `promotions.create` allocate per-project sequential
  ids inside the same transaction as the insert, matching the composite primary
  keys, so both the Memory and SQLite implementations produce the same next id
  and reject a second active promotion identically (Properties 19, 22, 28).
- `storyStageStatuses.set` is an upsert keyed by (project, story, stage), so the
  status transitions of R23 are idempotent per key.
- `pipelineRuns.appendLog` redacts and caps before writing (R15), so storage
  never holds an un-redacted or unbounded log, and both implementations enforce
  the same caps (Property 27).

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all
valid executions of a system — essentially, a formal statement about what the
system should do. Properties serve as the bridge between human-readable
specifications and machine-verifiable correctness guarantees.*

These properties cover the Part 1 testable criteria. After the prework analysis
they were reflected for redundancy: the component-level classification (R4.4)
folds into the snapshot-diff property; the multi-package criteria (R5.6, R6.7)
are one mapping property; and the several storage round-trip criteria (R6.1,
R12.4, R12.5) are one storage-equivalence property, matching how the base spec
consolidated its storage property.

Part 2a adds Properties 12–18, covering the Git_Runner argument allow-list,
credential redaction, ref/name validity and reserved prefixes, the porcelain v2
status parser, the `--local`-only identity write, Git-settings storage
equivalence, and identity input validation. After the prework reflection, the
branch and remote name rules combine into one validity property (14); the two
identity criteria about `--local` combine into one (16); and the no-data-loss
toggle folds into the Git-settings storage-equivalence property (17).

Part 2b adds Properties 19–32, covering id sequencing, pipeline-order validity,
branch naming, one-active-promotion, the promotion state machine (legal
transitions, `--no-ff` merges, failed-deploy never moving the Environment_Branch),
retry detection by ancestry, missing-stories presence, the promotion selection
and change-list unions, log redaction and capping, pipeline-table storage
equivalence, auto-validate never deploying, story-title validation, the
assistant's forbidden-action tool set, and status revert on failure. After the
prework reflection, the four pipeline-order criteria (R13.1–R13.4) are one
property; the US and P id sequencing criteria are one; the several merge and
state criteria (R14.3, R14.6, R14.7, R20.1–R20.3, R21.1) are one state-machine
property; and the presence/missing/current-stage criteria (R22.1, R22.2, R22.5,
R23.5) are one property.

### Property 1: Project paths never escape the Project_Root

*For all* Project_Root paths and relative inputs — including inputs with `..`
segments, absolute paths, drive letters, mixed separators, and unicode —
`resolveProjectPath(root, rel)` either throws `ProjectPathError` or returns a
path that lies inside `root` (its `path.relative(root, result)` is non-empty,
does not start with `..`, and is not absolute).

**Validates: Requirements 2.2**

### Property 2: sfdx-project.json parsing selects the default package directory

*For all* `sfdx-project.json` objects that contain at least one package
directory, `parseSfdxProject` succeeds and its `defaultPackageDir` is the entry
marked `default: true` when one exists, otherwise the first entry; and every
listed package directory appears in `packageDirectories`.

**Validates: Requirements 1.2, 5.6**

### Property 3: Project labels are validated by explicit rules

*For all* label strings and lists of existing labels, `validateProjectLabel`
accepts if and only if the trimmed label is 1–40 characters and matches no
existing label case-insensitively. A rejection names `empty`, `too_long`, or
`duplicate` according to the first rule broken.

**Validates: Requirements 1.4**

### Property 4: Every file of a component maps to the same component id

*For all* supported components placed anywhere in any package directory, every
file that belongs to the component (its main source file and its `-meta.xml`
sibling, or every file under an LWC bundle folder) maps through
`filePathToComponentId` to the one `Type:FullName` id of that component, and
`componentIdToFiles` returns exactly those files regardless of which package
directory holds them.

**Validates: Requirements 5.6, 6.7**

### Property 5: A snapshot records every file with its hash, and is stable

*For all* file trees over the package directories, `buildSnapshot` returns one
`FileHash` per file present, each with the sha256 of that file's bytes, sorted
by path; and building the snapshot again over an unchanged tree returns an equal
snapshot (idempotence).

**Validates: Requirements 3.4**

### Property 6: Local-change classification matches the snapshot diff

*For all* pairs of snapshots `(baseline, current)`, `diffSnapshot` classifies
each file as `added` when it appears only in `current`, `deleted` when it
appears only in `baseline`, and `modified` when it appears in both with
different hashes; a component is reported `deleted` only when all of its files
are deleted, `added` only when all of its files are added, and `modified`
otherwise. Files identical in both snapshots appear in no Local_Change.

**Validates: Requirements 4.1, 4.4**

### Property 7: Retrieving touches only the retrieved components' files

*For all* starting file trees and sets of retrieved component ids, after a
retrieve every file on disk that does not belong to one of the retrieved
components has an unchanged sha256 (the retrieve writes only the default
package directory's files for the retrieved components).

**Validates: Requirements 3.7**

### Property 8: Project-source comparison matches the shared comparison

*For all* project file maps and target file maps, comparing a Change through the
project source provider produces the same classification and per-file result as
`compareChange(sourceMap, targetMap)` applied to the project's files and the
target's files.

**Validates: Requirements 5.2**

### Property 9: The selection hash changes when selected file content changes

*For all* project selections, the deployment selection hash computed over the
selected files' ids and content hashes changes whenever the content of any
selected file changes, so a validation recorded before the edit no longer
matches the current selection hash (the run gate reports it stale).

**Validates: Requirements 6.4**

### Property 10: Missing selected components are reported exactly

*For all* project trees and selections, `copySelectionIntoStaging` returns a
`missing` set equal to exactly the selected component ids that have no files on
disk, and copies the files of every other selected component into the staging
folder.

**Validates: Requirements 6.5**

### Property 11: SQLite and in-memory storage behave alike for projects and sources

*For all* generated sequences of the new Storage_Interface operations —
`projects.create` (with duplicate-label and duplicate-root rejections),
`projects.setVersionControl`, `projects.remove` (cascading to snapshots),
`retrieveSnapshots.save`/`get`, and `deployments.create` with an `org` or
`project` Deployment_Source — applying the sequence to `SqliteStorage` and to
`MemoryStorage` gives equal results for every operation and equal final states
from the list and get methods. In particular a saved Deployment_Source reads
back exactly, `deployments.list({ mode })` returns both org and project
deployments each with its stored source, and `setVersionControl` changes only
the `version_control` field and nothing else.

**Validates: Requirements 6.1, 12.4, 12.5**

### Property 12: Forbidden git commands are always rejected

*For all* argument arrays, `checkGitArgs` rejects the array when its first
element is not in `ALLOWED_SUBCOMMANDS`, when any element is in
`FORBIDDEN_SUBCOMMANDS`, or when any element (at any position) is a forbidden
flag (`--force`, `-f`, `--force-with-lease`, `--hard`, `--squash`, `-D`,
`--delete`); and accepts only when the first element is an allowed subcommand and
no element is a forbidden subcommand or flag. In particular `reset --hard`,
`rebase`, `push --force`, `push -f`, `push --force-with-lease`, `filter-branch`,
`merge --squash`, `branch -D`, and `clean` are rejected for every surrounding
argument list.

**Validates: Requirements 8.8**

### Property 13: Credentials are redacted from URLs and output

*For all* text containing one or more URLs of the form
`scheme://userinfo@host/path` (and any SFDX auth URLs or session ids),
`redactGitText` returns text in which every `userinfo` is replaced by
`[redacted]` and no original credential substring remains, while the scheme,
host, and path are preserved; and `redactRemoteUrl` is idempotent
(`redactRemoteUrl(redactRemoteUrl(u)) == redactRemoteUrl(u)`), so a URL stored
after redaction carries no credential.

**Validates: Requirements 8.7**

### Property 14: Branch and remote names are valid and non-flaglike

*For all* strings, `isValidBranchName` accepts if and only if the string obeys
the `git check-ref-format` branch rules (no leading `-`, no `..`, no ASCII
control characters, no space, none of `` ~^:?*[\ ``, no leading or trailing `/`,
no `//`, no trailing `.lock`, not exactly `@`, no `@{`); `isValidRemoteName`
accepts if and only if the string is non-empty, composed only of letters,
digits, `_`, `-`, and `.`, and does not begin with `-`; and for every accepted
branch or remote name the first character is not `-`, so an accepted name can
never be parsed as a flag. For every string beginning with `feature/` or
`promotion/`, `hasReservedPrefix` returns true.

**Validates: Requirements 8.3, 8.4, 13.4**

### Property 15: The porcelain v2 status parser round-trips

*For all* Working_Tree_Status models — including an unborn branch (no commits),
staged-only, worktree-only, renamed, unmerged, untracked, and ignored entries,
and paths containing spaces or unicode — rendering the model to
`status --porcelain=v2 -z --branch` text and parsing it back yields an equal
model: the branch, upstream, ahead/behind, `hasCommits`, and the staged,
changed, and untracked file lists with their status codes are preserved.

**Validates: Requirements 9.2, 9.5**

### Property 16: Git identity is only ever written with --local

*For all* name and email inputs that pass validation, the config command
`setIdentity` builds to persist the Git_Identity contains the `--local` flag and
contains neither `--global` nor `--system`, so writing an identity never changes
the Local_User's global or system Git configuration.

**Validates: Requirements 24.3, 24.4**

### Property 17: SQLite and in-memory storage behave alike for Git settings

*For all* generated sequences of `projectGit.save`/`get`/`remove`,
`projects.setVersionControl`, and `projects.remove`, applying the sequence to
`SqliteStorage` and to `MemoryStorage` gives equal results and equal final
states. In particular a saved `ProjectGitSettings` reads back exactly (with its
already-redacted `remoteUrl`), `projects.remove` cascades to the project's Git
settings, and `setVersionControl` changes only the `version_control` field while
every other stored field — including Git settings and any pipeline data — is
unchanged, so toggling Version_Control loses no data.

**Validates: Requirements 7.7, 12.4**

### Property 18: Identity input validation follows the stated rules

*For all* name and email strings, `setIdentity` accepts if and only if the name
is non-empty after trimming and the email contains exactly one `@`; a rejection
names `empty_name` when the name is blank and `bad_email` when the email does not
contain exactly one `@`.

**Validates: Requirements 24.5**

### Property 19: Story and promotion ids are sequenced per project

*For all* sequences of `userStories.create` and `promotions.create` within one
project, the allocated ids are `US-0001, US-0002, …` and `P-0001, P-0002, …` in
strictly increasing order with no gaps and no reuse, independent of other
projects' sequences; and a story's initial change list is empty with its start
stage defaulting to the first Pipeline_Stage.

**Validates: Requirements 14.1, 19.1**

### Property 20: Pipeline stage order is valid

*For all* proposed stage lists, `pipelines.save` accepts if and only if the list
has at least two stages, every Environment appears at most once, every
Environment_Branch appears at most once, no Environment_Branch begins with
`feature/` or `promotion/`, and the last stage's Environment_Branch equals the
Main_Branch; a rejection names exactly the first rule broken
(`too_few_stages`, `duplicate_environment`, `duplicate_branch`,
`reserved_prefix`, or `last_stage_not_main`).

**Validates: Requirements 13.1, 13.2, 13.3, 13.4**

### Property 21: Feature and promotion branch names are derived correctly

*For all* User_Story ids and Promotion ids and destination Environment_Branch
names, `featureBranchName(id)` equals `feature/<id>`, `promotionBranchName(pid,
env)` equals `promotion/<pid>-<env>`, and every name produced is accepted by
`isValidBranchName` and begins with a reserved prefix (so `hasReservedPrefix` is
true), so a derived branch name can never be read as a flag and never collides
with an Environment_Branch name.

**Validates: Requirements 14.2, 19.3**

### Property 22: At most one active promotion per project

*For all* sequences of `promotions.create` and `promotions.setState`, a project
has at most one Promotion whose state is not terminal
(`completed`, `failed`, `canceled`, `blocked_merge`) at any time: a `create`
while another promotion is active is rejected, and a create succeeds only after
the previous promotion reaches a terminal state.

**Validates: Requirements 14.11**

### Property 23: Promotion state transitions are legal and merge-safe

*For all* promotions driven by the Promotion_Runner, every state change is one of
the edges in the promotion state diagram (no other transition occurs); every
Feature_Branch→Promotion_Branch and Promotion_Branch→Environment_Branch merge the
Runner issues uses `git merge --no-ff` (never fast-forward, never `--squash`);
the destination Environment_Branch tip changes only on the `deployed →
merging_env` edge, which is reached only after the deployment reaches the
Final_Status succeeded; and for every run whose deployment fails, is canceled, or
fails validation, the destination Environment_Branch tip is identical before and
after the run.

**Validates: Requirements 14.3, 14.6, 14.7, 20.1, 20.2, 20.3, 21.1**

### Property 24: Retry merges exactly the not-yet-contained feature branches

*For all* blocked promotions on retry, a Feature_Branch is treated as already
resolved if and only if `git merge-base --is-ancestor <feature tip> <promotion
branch>` holds; the Runner merges exactly the included Feature_Branches for which
it does not hold, and when it holds for every included Feature_Branch the
promotion advances to validation without any further merge.

**Validates: Requirements 21.5, 21.6**

### Property 25: Missing-stories presence is a correct set difference

*For all* pipelines, stories, and Story_Stage_Status sets, a story is "present"
in a stage exactly when that stage is its start stage or its status there is
`deployed`; the missing stories offered for a stage are exactly the stories
present in some Higher_Stage and not present in that stage; a story's current
stage is the last stage in pipeline order in which it is present; and a
back-promotion rejects any included story that is already present in the
destination or not present in any Higher_Stage.

**Validates: Requirements 22.1, 22.2, 22.5, 23.5**

### Property 26: Promotion selection and story change lists are correct unions

*For all* sets of included User_Stories, the promotion deployment's selected
Changes equal the set union of the included stories' change lists; and *for all*
commits to a story, the story's change list after the commit equals the union of
its prior change list with the committed components' `Type:FullName` ids (it
never shrinks, and re-committing the same components leaves it unchanged), while
the files staged for that commit are exactly the files of the selected
components and no others.

**Validates: Requirements 14.4, 19.5, 19.8**

### Property 27: Pipeline-run logs are redacted and capped

*For all* log lines appended to a Pipeline_Run, the stored message contains no
Remote-URL userinfo, SFDX auth URL, or session id (it equals `redactGitText` of
the input), each stored message is at most `LOG_MESSAGE_MAX` characters, and the
number of stored lines for a run never exceeds `LOG_LINES_MAX` (appending beyond
the cap drops the oldest lines).

**Validates: Requirements 15.3, 8.7**

### Property 28: SQLite and in-memory storage behave alike for pipeline tables

*For all* generated sequences of the pipeline Storage operations —
`userStories.create`/`addChanges`, `pipelines.save`/`reorder`/`setAutoValidate`,
`promotions.create`/`setState`, `storyStageStatuses.set`, and
`pipelineRuns.create`/`update`/`appendLog` — applying the sequence to
`SqliteStorage` and to `MemoryStorage` gives equal results and equal final
states: per-project id sequencing matches, a second active-promotion `create` is
rejected by both, list queries filter by mode identically (R16.6), and a saved
Pipeline_Run with its merge results, deployment id, validation result,
Environment_Branch merge result, and status reads back exactly (R15.1, R15.3).

**Validates: Requirements 15.1, 15.3, 16.6, 19.1, 23.1**

### Property 29: Auto-validate never starts a deployment

*For all* auto-validate poller runs over any Environment_Branch head state, the
poller starts at most a Check_Only_Validation and never creates or starts a
deployment; starting any deployment requires a separate explicit action, and no
Promotion or Back_Promotion is ever started by the poller, a scheduler, a
file-system watcher, or a webhook.

**Validates: Requirements 18.1, 18.3**

### Property 30: Story titles are validated by explicit rules

*For all* title strings, `stories.create` accepts if and only if the trimmed
title is 1–80 characters; a rejection is reported as `invalid_title`.

**Validates: Requirements 19.2**

### Property 31: The assistant tool set excludes every forbidden action

*For all* tools exposed by the Deployment_Assistant, none performs a forbidden
action: there is no tool that commits, merges, pushes, starts a Promotion or
Back_Promotion, starts a deployment from a Local_Project, turns Version_Control
on or off, or creates or deletes any branch other than the Feature_Branch of a
story created through `createUserStory`; and the only mutating pipeline tool is
`createUserStory`.

**Validates: Requirements 17.5**

### Property 32: A failed or canceled promotion restores prior stage status

*For all* promotions that reach `failed` or `canceled`, each included User_Story's
Story_Stage_Status in the destination stage equals the value it had immediately
before the promotion set it to `in_promotion`; a successful promotion instead
leaves each included story `deployed` in the destination with the promotion id
recorded, and a back-promotion leaves each included story's current stage
unchanged.

**Validates: Requirements 23.4**

## Error Handling

Part 1 rows. All CLI-derived text continues to pass through `redact` before it
is returned, logged, or stored.

| Situation | Behavior |
|---|---|
| Register a folder with no readable `sfdx-project.json` | `register` returns `not_a_project`; route 400 "This folder is not a Salesforce DX project." (R1.3) |
| `sfdx-project.json` present but invalid JSON or no package directories | `invalid_json` / `no_package_directories`; route 400 naming the problem (R1.3) |
| Invalid project label (empty, >40, duplicate) | `validateProjectLabel` rejection; route 400 naming the broken rule (R1.4) |
| Create into a non-empty existing folder | `create` returns `folder_not_empty`; route 409 "The folder already contains files." (R1.5) |
| Project_Root resolves inside the staging folder | `register` rejected; route 400 "A project cannot live inside the staging folder." (R2.3) |
| Resolved file path escapes the Project_Root | `ProjectPathError`; the operation is refused and the route returns 400 with a path error (R2.2) |
| Project unavailable (root missing or no longer a DX project) | `availability` false; retrieve/compare/deploy routes return 409 "The project is unavailable." (R1.7) |
| Retrieve target Environment unavailable | reuse of the existing availability gate; 409 with the login command (R3.6) |
| Project_Retrieve fails (CLI error) | job finishes failed with the redacted CLI message; the prior Retrieve_Snapshot and files are left unchanged (R3.5) |
| Changes view with no Retrieve_Snapshot (VC off) | route returns a "no baseline" result that offers a retrieve (R4.3) |
| A selected Change has no files on disk (compare) | that Change is marked "Could not compare"; the others are still compared (R5.4) |
| A selected Change has no files on disk (deploy) | `start`/`validate` blocked; 409 listing the missing component ids (R6.5) |
| Edit of a selected file after a successful validation | selection hash changes; the run gate returns `validation_stale` on start (R6.4) |
| `projects.create` duplicate label or root | `StorageConstraintError`; route 409 (R1.4) |

Part 2a Git rows. All Git stdout/stderr passes through `redactGitText` before it
is returned, logged, or stored (R8.7).

| Situation | Behavior |
|---|---|
| `git` not installed | `runGit` returns `not_installed`; route 409 stating Git is required and where to install it (R8.1) |
| A `git` command exceeds its timeout (30 s local, 300 s network) | the process tree is killed; `timeout` error; route 504 "The Git command timed out." (R8.5) |
| `cwd` outside any registered Project_Root | `runGit` refuses before spawning; route 400 path error (R8.2) |
| An argument fails the allow-list (forbidden subcommand/flag) | `checkGitArgs` rejects before spawn; route 400 "That Git operation is not allowed." (R8.8) |
| A branch or remote name is invalid or flaglike | `refs` validation rejects; route 400 naming the rule (R8.3, R8.4) |
| Environment_Branch name begins with `feature/` or `promotion/` | rejected; route 400 "Those prefixes are reserved." (R13.4, enforced in Part 2a validation) |
| `git` exits non-zero (generic) | `command_failed` with the redacted first line of stderr; route 400/500 with the message (R8.6) |
| Working directory is not a Git_Repository | `not_a_repo`; route 409 (R8.6) |
| Commit with an empty message | route 400 "A commit message is required." (R10.3) |
| Commit with nothing staged | route 400 "There is nothing staged to commit." (R10.4) |
| Commit/merge with no Git_Identity set | `identity_required` result; route 409 prompting for name and email; no commit made (R24.2) |
| Invalid identity (empty name, or email without exactly one `@`) | `setIdentity` rejection; route 400 naming the rule (R24.5) |
| Switch refused by uncommitted changes | `dirty_tree`; route 409 "The working tree has uncommitted changes."; nothing discarded (R10.7) |
| Fetch/pull/push authentication failure | `auth_failed`; route 401 with the Git message and "Git credentials are managed by your own Git configuration." (R11.4) |
| Pull is not a fast-forward | `non_fast_forward`; route 409 explaining the branches diverged and must be reconciled by the Local_User (R11.2) |
| Pull/merge reports a conflict | `conflict`; route 409 listing the conflicting files; OpenDeploy does not resolve them (R11.5) |
| Fetch/pull/push with no configured Remote | the action is disabled; route 409 "No Remote is configured." (R11.6) |

Part 2b pipeline rows. All Git stdout/stderr and every stored log line passes
through `redactGitText` first (R8.7, R15).

| Situation | Behavior |
|---|---|
| Pipeline with fewer than two stages | `save` returns `too_few_stages`; route 400 "A pipeline needs at least two stages." (R13.1) |
| Duplicate Environment or Environment_Branch in a pipeline | `duplicate_environment` / `duplicate_branch`; route 400 "Each environment and each branch can appear once per pipeline." (R13.3) |
| Environment_Branch name begins with `feature/` or `promotion/` | `reserved_prefix`; route 400 "Those prefixes are reserved." (R13.4) |
| Last stage's branch is not the Main_Branch | `last_stage_not_main`; route 400 (R13.2) |
| Save a pipeline while the Main_Branch has no commit | `main_missing_commit`; route 409 "The main branch needs at least one commit first." (R13.7) |
| Confirm creation of a missing Environment_Branch | `createMissingBranches` creates it from the Main_Branch tip; the only path that creates one (R13.5, R13.6) |
| Promote into/out of a stage with a missing branch or removed/unavailable Environment | stage not runnable; route 409 naming the reason (R13.8, R13.11) |
| Create a story with an empty or >80-char title | `invalid_title`; route 400 naming the rule (R19.2) |
| Create a story when the Main_Branch has no commit | `main_missing_commit`; route 409 (R19.4) |
| Select a `deleted` Local_Change for a story commit | `deleted_selected`; route 400 "Deletions are out of scope." (R19.9) |
| Retrieve for a story would overwrite uncommitted files | refused; route 409 listing those files (R19.7) |
| Include a story with an empty change list in a promotion | rejected before start; route 400 "This story has no committed changes." (R19.11) |
| Trigger a promotion with a dirty user working tree | refused; route 409 "The working tree must be clean." (R14.10) |
| A promotion is already active for the project | `promotions.create` throws `StorageConstraintError`; route 409 "A promotion is already running for this project." (R14.11) |
| A Feature_Branch merge conflicts | that merge aborted (`git merge --abort`); run `blocked`; route 409 listing conflicting files and stories; validation/deploy prevented (R21.1, R21.2) |
| Promotion deploy fails, is canceled, or fails validation | Environment_Branch left unchanged; Promotion_Branch kept; run `failed`; route shows validation/deploy errors (R14.7) |
| Env-branch merge conflicts after a successful deploy | merge aborted; run `blocked_merge`; route 409 "Deployed, but the environment branch was not updated." (R14.8) |
| Retry when local and remote Promotion_Branch have diverged | run `blocked`; route 409 "The branches must be reconciled by you." (R21.7) |
| Back-promote a story already present in the destination or not present in any higher stage | rejected; route 400 naming why (R22.5) |
| `git` not installed in sample mode | route 409 "Git is required for the version control sample."; other sample flows stay available (R16.5) |
| `file://` remote URL outside sample mode | `validateRemoteUrl` rejects; route 400 "That remote URL is not allowed." (R16.1, refs) |
| A worktree directory is left by a crash | `pruneAtStartup` runs `git worktree prune` and removes orphaned dirs; no user-facing error (worktree cleanup) |

## Testing Strategy

Part 1 items. Vitest with [fast-check](https://fast-check.dev/); each property
test runs at least 100 generated cases (`{ numRuns: 100 }`) and carries a tag
comment `// Feature: local-projects-and-version-control, Property N: <name>`.
Unit tests cover specific examples and edge cases; property tests cover the
universal properties above.

- **Path containment (Property 1).** fast-check generates adversarial `rel`
  inputs (`..` chains, absolute paths, `C:\`, mixed `/`\\ separators, unicode)
  against generated roots; assert the throw-or-contained invariant. Symlink and
  Windows-junction examples use a temp directory.
- **sfdx-project parsing (Property 2).** Generate project objects with varying
  package-directory counts and default flags.
- **Label validation (Property 3)** and **snapshot/diff (Properties 5, 6)**,
  **component mapping (Property 4)**, **retrieve isolation (Property 7)**,
  **compare equivalence (Property 8)**, **selection hash (Property 9)**, and
  **missing-selection (Property 10)** are pure-function property tests over
  generated file trees and selections.
- **Storage equivalence (Property 11).** Extend the existing shared
  `storage.contract.test.ts` to drive the new `projects`, `retrieveSnapshots`,
  and project-source `deployments.create` operations against both
  `MemoryStorage` and `SqliteStorage` (temp file per test), asserting equal
  results and final states.
- **Registry examples.** Create into an empty temp folder (with a fake/sample
  CLI), register an existing temp project, remove a registration and assert the
  files remain on disk (R1.1, R1.2, R1.8); unavailable projects block retrieve,
  compare, and deploy (R1.7).
- **Retrieve examples.** With the sample gateway, assert the retrieve runs with
  `cwd` at the Project_Root and that a snapshot is saved on success and left
  unchanged on failure (R3.2, R3.4, R3.5); `--metadata` and `--manifest`
  argument assembly (R3.3).
- **Local-changes examples.** No-baseline path offers a retrieve (R4.3); a
  refresh recomputes after a file edit (R4.5); the walker runs with a gateway
  that throws if called, proving it is org-free (R4.6).
- **Compare/deploy integration.** Route-level tests with `SampleOrgGateway`,
  `MemoryStorage`, and a temp project: project-source review shows
  new/modified/unchanged with per-file diffs (R5.1–R5.4); a project-source
  deployment runs create → compare → validate → start → monitor → succeeded with
  the existing gates, and the deployment list labels each row with its
  Deployment_Source (R6.2–R6.7, R12.5). Existing org-to-org route tests continue
  to pass unchanged (R5.5, R6.6, R12.1).
- UI wording and layout are not property-tested.

Part 2a Git items. Git tests run **real `git`** in temporary repositories
(created and torn down per test), using a local **bare repository** in a temp
directory as the Remote for fetch/pull/push, so no network or hosted host is
needed. Pure-function property tests (Properties 12–14, 16, 18) need no repo;
the status parser (Property 15) round-trips rendered text; storage equivalence
(Property 17) extends the shared storage contract test.

- **Allow-list (Property 12).** fast-check generates argument arrays mixing
  allowed subcommands, forbidden subcommands (`reset`, `rebase`, `clean`,
  `filter-branch`), and forbidden flags (`--force`, `-f`, `--force-with-lease`,
  `--hard`, `--squash`, `-D`) at arbitrary positions; assert the accept/reject
  rule. Explicit examples for `reset --hard`, `push --force`, `merge --squash`,
  `branch -D`.
- **Redaction (Property 13).** Generate text with `scheme://user:token@host`
  URLs (https, ssh) and SFDX secrets; assert `redactGitText` removes userinfo and
  leaves no credential substring, and `redactRemoteUrl` is idempotent.
- **Ref/name validity (Property 14).** Generate adversarial branch and remote
  names (leading `-`, `..`, control chars, spaces, `~^:?*[`, trailing `.lock`,
  `@{`); assert acceptance matches the rules and that `feature/`/`promotion/`
  prefixes are detected. Cross-check a sample of accepted/rejected branch names
  against real `git check-ref-format --branch` in a temp repo.
- **Status parser round trip (Property 15).** Generate `WorkingTreeStatus`
  models (including an unborn branch, renames, unmerged, untracked, ignored, and
  paths with spaces/unicode), render `--porcelain=v2 -z --branch` text, parse,
  and assert equality. Plus integration: build a real temp repo in known states
  and assert `readStatus` matches.
- **Identity `--local` only (Property 16)** and **identity validation
  (Property 18).** Pure tests over generated names/emails; integration asserts
  `setIdentity` writes the repo-local config and leaves a temp `HOME`/global
  config untouched (R24.4) and that a missing identity blocks commit (R24.2).
- **Git-settings storage equivalence (Property 17).** Extend
  `storage.contract.test.ts` to drive `projectGit.save/get/remove`,
  `setVersionControl`, and cascading `projects.remove` against both
  `MemoryStorage` and `SqliteStorage`, asserting equal results and that
  `setVersionControl` changes only the one field.
- **Runner behaviour (examples).** A command whose argument contains shell
  metacharacters is passed literally (no shell) (R8.1); a tiny-timeout command is
  killed and reports `timeout` (R8.5); a command in a non-repo reports
  `not_a_repo`/`command_failed` (R8.6); a `cwd` outside every root is refused
  (R8.2).
- **Version control mode (integration).** Enable on an empty temp project →
  `git init`, branch `main`, one initial commit (R7.2); adopt a pre-existing repo
  without reinit, HEAD unchanged (R7.3); clone from a temp bare remote into an
  empty parent and register it (R7.4); disable keeps `.git`, files, and stored
  rows, flag off (R7.5); a second project's flag and the org-to-org flow are
  unaffected (R7.7, R12.1).
- **Repository operations (integration).** Temp repo examples for branch listing
  with upstream (R9.1), file diff (R9.3), refresh re-querying (R9.4), unborn-repo
  status (R9.5), stage-exactly-selected (R10.1), commit (R10.2), empty-message
  and nothing-staged rejections (R10.3, R10.4), create/switch branch (R10.5,
  R10.6), dirty-tree switch refusal with no data loss (R10.7).
- **Remote sync (integration, bare remote).** Fetch reports updated refs (R11.1);
  fast-forward pull succeeds and a divergent pull returns `non_fast_forward`
  (R11.2, R11.5); push with no upstream + confirm sets the upstream and updates
  the bare remote (R11.3); a URL with prompts disabled returns `auth_failed`
  (R11.4); a repo with no Remote disables the three actions (R11.6).
- UI wording and layout are not property-tested.

Part 2b pipeline items. Pure-function property tests (Properties 19–21, 25, 26,
30, 31) need no repository; the state-machine, retry, and merge properties
(Properties 23, 24, 32) and all integration tests run **real `git`** in
temporary repositories with a temp **bare repository** as the Remote; storage
equivalence (Property 28) and log redaction/capping (Property 27) extend the
shared storage contract test.

- **Id sequencing (Property 19).** Generate interleaved `create` calls across
  several projects; assert per-project `US-%04d`/`P-%04d` with no gaps or reuse.
- **Pipeline order (Property 20)** and **branch naming (Property 21)** and
  **story title (Property 30)** are pure property tests over generated stage
  lists, ids, and titles; naming is cross-checked against `isValidBranchName` and
  `hasReservedPrefix`.
- **Missing-stories/presence (Property 25).** Generate pipelines, stories, and
  status sets plus a stub ancestry oracle; assert presence, the missing set
  difference, current stage, and back-promotion candidate rejection.
- **Selection and change-list unions (Property 26).** Generate story change
  lists and selections; assert the promotion selection and the post-commit change
  list are the expected unions, re-commit idempotence, and that staged files are
  exactly the selected components' files (integration in a temp repo).
- **State-machine legality and merge safety (Property 23).** A model-based test
  drives the Promotion_Runner against a temp repo with scripted deploy outcomes;
  assert every transition is a diagram edge, every merge command carries
  `--no-ff` and never `--squash`/fast-forward, and the destination
  Environment_Branch tip is unchanged across every failed/canceled/validation-
  failed run and changes only after a success.
- **Retry detection (Property 24).** Build a conflict in a temp repo, resolve it
  on the Promotion_Branch in a second worktree/checkout, commit, and assert the
  retry merges exactly the not-yet-contained feature branches (verified with
  `git merge-base --is-ancestor`) and then advances.
- **One active promotion (Property 22).** Drive `create`/`setState` sequences
  against both storages; assert a second active create is rejected until the
  first reaches a terminal state.
- **Log redaction and capping (Property 27).** Generate log inputs with
  credential-bearing URLs and over-long/over-many lines; assert stored messages
  are redacted, length-capped, and line-capped.
- **Storage equivalence (Property 28).** Extend `storage.contract.test.ts` with
  the pipeline namespaces against `MemoryStorage` and `SqliteStorage`, asserting
  equal results, equal id sequencing, equal active-promotion rejection, and
  mode-filtered lists.
- **Auto-validate never deploys (Property 29).** Drive the poller with a gateway
  that fails the test if a deploy is started; assert only a Check_Only_Validation
  can run and no promotion is auto-started.
- **Assistant tool set (Property 31).** Assert the exposed tool registry contains
  no commit/merge/push/promote/back-promote/deploy-start/VC-toggle/branch
  create-delete tool, and that `createUserStory` is the only mutating pipeline
  tool; a deploy-from-project request runs validation only (R17.4).
- **Status revert (Property 32).** Integration: set a story `in_promotion`, fail
  the run, assert the destination status returns to its prior value; succeed,
  assert `deployed` with the promotion id; back-promote, assert current stage
  unchanged.
- **Pipeline setup (integration).** Save valid/invalid stage lists (R13.1–R13.4,
  R13.7); confirm missing-branch creation from main (R13.6); reorder changes the
  Production_Stage (R13.9); runnability badges for missing branch / removed env
  (R13.8, R13.11).
- **Promotion happy path and gates (integration).** Non-production promotion:
  feature merges `--no-ff`, deploy succeeds, Environment_Branch merged `--no-ff`
  and pushed to the bare remote (R14.3, R14.6, R14.9, R20); production
  destination requires typed-label confirmation and quick deploy (R14.5); cancel
  mid-run leaves the Environment_Branch unchanged (R14.7); one-stage-at-a-time,
  no auto-continue (R14.13); the user's checkout branch is unchanged throughout
  (R14.12).
- **Sample-mode end-to-end (integration, required).** With `SampleOrgGateway` and
  real `git` against the seeded sample repo and its local bare Remote: create a
  User_Story and commit to its Feature_Branch; promote it to `int` (feature
  merge, simulated validation + deploy, Environment_Branch merge, push);
  introduce a second story that conflicts, promote it to `int` to force a
  Feature_Branch conflict (run `blocked`), resolve the conflict on the
  Promotion_Branch in a separate checkout and commit, then **retry** and assert
  the run completes (R21); promote to `main` with the typed-label confirmation
  (R14.5); finally **back-promote** a story that reached a higher stage into a
  lower stage that lacks it and assert its destination status becomes `deployed`
  with the current stage unchanged (R22). Asserts the worktree is removed on
  completion and `pruneAtStartup` clears a simulated crashed-run worktree.
- **Worktree lifecycle (integration).** A worktree is created under
  `<dataDir>/worktrees/<projectId>/<promotionId>`, removed on a final status, and
  reused on retry; `git worktree prune` plus orphan-dir cleanup runs at startup.
- UI wording and layout are not property-tested.

## Requirement Coverage (Part 1)

| Requirement | Covered by |
|---|---|
| 1.1, 1.5, 1.6 | Project_Registry `create`/`list`; registry and route examples |
| 1.2 | Property 2; `parseSfdxProject`/`register` |
| 1.3 | Error table; parsing edge-case examples |
| 1.4 | Property 3; `validateProjectLabel` |
| 1.7 | `availability`; route examples |
| 1.8 | Registry remove example |
| 2.1, 2.4 | `realProjectRoot`, `expandHome`; path examples |
| 2.2 | Property 1 |
| 2.3 | `isInsideStaging`; error-table example |
| 2.5 | Storage_Interface (architectural; Property 11 exercises it) |
| 3.1 | Change_Finder reuse; wiring example |
| 3.2, 3.3, 3.6 | Retrieve flow with `cwd = Project_Root`; examples |
| 3.4 | Property 5; snapshot save |
| 3.5 | Error table; failure example |
| 3.7 | Property 7 |
| 4.1, 4.4 | Property 6 |
| 4.3, 4.5, 4.6 | Local-changes examples |
| 4.2 | Part 2a `readStatus` (Working_Tree_Status) folded to components via `component-map` |
| 5.1, 5.3, 5.4 | `compareChanges` with a project source; integration and examples |
| 5.2 | Property 8 |
| 5.5 | Regression; existing tests |
| 5.6 | Property 4 |
| 6.1 | Property 11 |
| 6.2, 6.3 | Deployment service reuse; route integration |
| 6.4 | Property 9; run-gate reuse |
| 6.5 | Property 10; error table |
| 6.6 | Regression; existing tests |
| 6.7 | Property 4 |
| 12.1, 12.3 | Screen/data examples |
| 12.2 | Git panel screen; VC-on routing examples |
| 12.4 (storage) | Property 17; Property 11 |
| 12.5 | Property 11 |

### Requirement Coverage (Part 2a: version control)

| Requirement | Covered by |
|---|---|
| 7.1 | `projects.version_control` column; storage example |
| 7.2, 7.3, 7.4 | `vc-mode` enable (init/adopt/clone); integration examples |
| 7.5, 7.6 | `vc-mode` disable; non-destruction examples |
| 7.7 | Property 17; isolation example |
| 8.1 | Git_Runner spawn model; literal-argument example |
| 8.2 | `runGit` cwd containment (Part 1 Property 1); example |
| 8.3, 8.4 | Property 14 |
| 8.5 | Timeout/kill; example |
| 8.6 | Error classification; non-repo example |
| 8.7 | Property 13 |
| 8.8 | Property 12 |
| 9.1 | `listBranches`; integration example |
| 9.2, 9.5 | Property 15; status integration example |
| 9.3 | `diffFile`; example |
| 9.4 | Refresh example |
| 10.1 | `stage` path containment; example |
| 10.2 | `commit`; example |
| 10.3, 10.4 | Commit rejection examples |
| 10.5, 10.6 | `createBranch`/`switchBranch`; examples |
| 10.7 | `dirty_tree`; no-data-loss example |
| 11.1 | `fetch`; bare-remote example |
| 11.2, 11.5 | `pull --ff-only`; `non_fast_forward`/conflict examples |
| 11.3 | `push`; set-upstream example |
| 11.4 | `auth_failed`; example |
| 11.6 | No-Remote disable example |
| 24.1, 24.2 | `readIdentity`; identity-required example |
| 24.3, 24.4 | Property 16; local-config integration example |
| 24.5 | Property 18 |
| 13.4 (reserved prefixes, ref-level) | Property 14; `refs` |

### Requirement Coverage (Part 2b: pipelines)

| Requirement | Covered by |
|---|---|
| 13.1, 13.2, 13.3, 13.4 | Property 20; `pipelines.save` |
| 13.5, 13.7 | Pipeline-setup examples; error table |
| 13.6 | `createMissingBranches`; setup integration |
| 13.8, 13.10, 13.11 | `runnability`; setup integration |
| 13.9 | `reorder`; reorder example |
| 14.1 | Property 19; `promotions.create` |
| 14.2 | Property 21; promotion integration |
| 14.3, 14.6, 14.7, 20.1, 20.2, 20.3, 21.1 | Property 23 |
| 14.4, 19.5, 19.8 | Property 26 |
| 14.5 | Promotion gates integration (reuses run-gate, Job_Monitor) |
| 14.8 | Error table; env-merge-conflict integration |
| 14.9 | Promotion integration (bare remote) |
| 14.10 | Error table; dirty-tree example |
| 14.11 | Property 22; partial unique index |
| 14.12 | Worktree decision; checkout-unchanged integration |
| 14.13 | One-stage-at-a-time example |
| 15.1, 15.3 | Property 28; run storage |
| 15.2, 15.4, 15.5, 15.6 | Run views; run-history examples |
| 15 (log redaction/capping) | Property 27 |
| 16.1, 16.2, 16.3, 16.4 | Sample-mode end-to-end integration |
| 16.5 | `locateGit` null example; error table |
| 16.6 | Property 28 (mode-filtered lists) |
| 16.7 | Architectural; CLI_Runner/Git_Runner routing |
| 17.1, 17.2 | Assistant read tools; examples |
| 17.3 | `createUserStory`; assistant example |
| 17.4 | Assistant deploy-from-project example |
| 17.5 | Property 31 |
| 17.6 | Existing redaction; Property 13 |
| 18.1, 18.3 | Property 29 |
| 18.2 | Auto-validate poller; offer example |
| 19.1 | Property 19 |
| 19.2 | Property 30 |
| 19.3 | Property 21; story integration |
| 19.4, 19.7, 19.9, 19.11 | Story examples; error table |
| 19.6 | `commitFromOrg`; story integration |
| 19.8 | Property 26 |
| 19.10 | Push-after-commit integration (bare remote) |
| 21.2, 21.3, 21.7 | Conflict/retry examples; error table |
| 21.4 | Retry-fetch integration |
| 21.5, 21.6 | Property 24 |
| 22.1, 22.2, 22.5, 23.5 | Property 25 |
| 22.3 | Back-promotion reuse; end-to-end integration |
| 22.4, 23.4 | Property 32 |
| 23.1 | Property 28 |
| 23.2, 23.3 | Status-transition examples; Property 32 |
| 23.6 | Pipeline board screen |

## Requirement amendments (applied)

These changes were approved and applied to requirements.md. Part 1 needed none.

- **Glossary: added Promotion_Worktree**, the linked worktree under
  `<Data_Directory>/worktrees/<Local_Project id>/<Promotion id>` where a
  Promotion's merges, checkout, and deployment-source copy happen (Part 2b
  decision 3, "Where promotion work runs").
- **R8.2 amended:** the Git_Runner's working directory may be the Project_Root
  or a Promotion_Worktree of that Local_Project; any other directory is rejected.
- **R11.2 revised:** pull runs `git pull --ff-only`, because R8.8 forbids rebase
  and pull must not auto-merge.
- **R11.7 added:** a pull against a diverged upstream reports that the Branches
  have diverged and must be reconciled by the Local_User, with no automatic merge
  or rebase. R11.5 still covers merge conflicts.
- **R14.12 clarified:** a Promotion runs in a Promotion_Worktree, so the
  Local_User's own checkout and current Branch are never changed. R14.10's
  clean-tree check still applies to the Local_User's checkout.

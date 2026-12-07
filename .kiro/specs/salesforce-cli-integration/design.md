# Design Document: Salesforce CLI Integration and Local Persistence

## Overview

OpenDeploy becomes a single-user application that runs on the developer's machine. Three external dependencies are replaced:

| Today | After this feature |
|---|---|
| Supabase Postgres for deployments and chats | Embedded SQLite file in the Data_Directory, reached only through a Storage_Interface |
| Supabase Auth with email sign-in | No sign-in; the server listens on 127.0.0.1 and rejects non-local requests |
| Hard-coded sample metadata (`lib/source-org.ts`) | The local Salesforce CLI (`sf`), with the sample data kept as `sample` mode |
| Vercel AI Gateway model string | Optional assistant using the user's own provider key or a local OpenAI-compatible server |

### Key decisions

1. **SQLite through Node's built-in `node:sqlite`.** It needs no native build step and no install, so the app stays "clone, `pnpm install`, `pnpm start`". It is a release candidate (stability 1.2) in Node 24.15 and later, with no experimental warning ([Node.js 24.15.0 release notes](https://nodejs.org/zh-cn/blog/release/v24.15.0)). The risk of an API change is contained: only `lib/storage/sqlite/` imports it, and the alternative, `better-sqlite3`, has a near-identical synchronous API. `package.json` sets `"engines": { "node": ">=24.15" }`.
2. **An asynchronous Storage_Interface even though SQLite is synchronous.** Every method returns a Promise, so a future remote implementation (Postgres, Supabase, and so on) fits the same interface without touching callers.
3. **An Org_Gateway interface with two implementations.** `CliOrgGateway` calls the CLI; `SampleOrgGateway` wraps today's sample data and simulates deploy jobs. Routes, screens, and the assistant depend only on the interface. The mode is fixed per server start by `OPENDEPLOY_ORG_SOURCE`.
4. **Deploy and validation jobs are asynchronous and polled on the server.** The CLI starts each job with `--async` and returns a job id that is stored immediately. A single in-process Job_Monitor polls `sf project deploy report` and writes results to storage. Because the job id is persisted, a restart resumes tracking (Requirement 10.10).
5. **Startup work runs in Next.js `instrumentation.ts`.** Its `register()` hook runs once per server start in the Node.js runtime. It creates the Data_Directory, runs migrations, cleans stale staging folders, and starts the Job_Monitor.
6. **Changes come from `SourceMember` for tracked orgs.** `sf project retrieve preview` needs a local project that already holds tracking state, which a fresh staging folder does not have. Querying the Tooling API `SourceMember` object directly gives the org's tracked changes, with who changed them and whether the component was deleted. Orgs that reject that query fall back to `sf org list metadata` filtered by `lastModifiedDate`.
7. **The CLI is spawned without a shell.** On Windows `sf` is a `.cmd` shim, which Node refuses to spawn without a shell. The CLI_Runner resolves the shim to the CLI's JavaScript entry point (`node_modules/@salesforce/cli/bin/run.js`) and runs it with the current Node executable. `OPENDEPLOY_SF_PATH` overrides discovery.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[Pages and Ask AI panel]
  end

  subgraph Server["Next.js server on 127.0.0.1"]
    Guard[proxy.ts request guard]
    Routes[API routes]
    Assistant[Deployment_Assistant]
    Services[Deployment service]
    Registry[Org_Registry]
    Finder[Change_Finder]
    Runner[Deploy_Runner]
    Monitor[Job_Monitor]
    Gateway{{Org_Gateway}}
    Storage{{Storage_Interface}}
    Staging[Staging manager]
  end

  CliGw[CliOrgGateway] --> CLI[CLI_Runner] --> SF[(sf CLI)] --> Orgs[(Salesforce orgs)]
  SampleGw[SampleOrgGateway]
  Sqlite[SqliteStorage] --> DB[(opendeploy.db)]
  Memory[MemoryStorage - tests]

  UI --> Guard --> Routes
  Routes --> Services
  Routes --> Assistant --> Services
  Services --> Registry & Finder & Runner
  Monitor --> Runner
  Registry & Finder & Runner --> Gateway
  Gateway -.cli.-> CliGw
  Gateway -.sample.-> SampleGw
  Services & Monitor & Assistant --> Storage
  Storage -.sqlite.-> Sqlite
  Storage -.tests.-> Memory
  CliGw --> Staging
```

### Module layout

```
instrumentation.ts            startup: data dir, migrations, staging cleanup, Job_Monitor
proxy.ts                      Host and Origin guard for /api/*
lib/config.ts                 parses and validates every OPENDEPLOY_* variable once
lib/storage/
  types.ts                    Storage_Interface and domain types
  index.ts                    getStorage(): picks the implementation from config
  memory.ts                   MemoryStorage (tests and reference model)
  sqlite/index.ts             SqliteStorage, the only importer of node:sqlite
  sqlite/migrations.ts        ordered migrations as embedded SQL strings
  sqlite/migrate.ts           migration runner
lib/salesforce/
  cli-runner.ts               spawn, timeouts, JSON parsing, redaction
  cli-locate.ts               finds the sf entry point
  args.ts                     org and metadata argument validators, change ids
  redact.ts                   secret removal
  gateway.ts                  Org_Gateway interface and getOrgGateway()
  cli-gateway.ts              CliOrgGateway
  sample-gateway.ts           SampleOrgGateway (wraps lib/source-org.ts)
  staging.ts                  staging path resolution, creation, cleanup
  report.ts                   deploy report to progress, errors, and status
lib/deployments/
  service.ts                  create, select, queue, validate, start, cancel
  run-gate.ts                 pure checks deciding whether a run may start
  job-monitor.ts              polling loop
lib/environments/registry.ts  Org_Registry
lib/changes/finder.ts         Change_Finder, with a 60-second cache
lib/ai/model.ts               builds the model from Model_Provider_Settings
```

### What is removed

- `lib/supabase/*`, `app/api/auth/*`, `app/auth/*`, `app/login`, `app/signup`, `components/auth-form.tsx`, `components/sign-out-button.tsx`, the `supabase/` folder, and the `@supabase/*` dependencies.
- The sign-in check in `app/(workspace)/layout.tsx`.
- `app/page.tsx` now redirects to `/dashboard`.

## Components and Interfaces

### Configuration (`lib/config.ts`)

Read once and validated at startup. An invalid value stops the server with a message naming the variable.

```ts
type AppConfig = {
  dataDir: string                 // OPENDEPLOY_DATA_DIR, default ~/.opendeploy
  database: 'sqlite'              // OPENDEPLOY_DATABASE; any other value is a startup error (Req 3.5)
  orgSource: 'cli' | 'sample'     // OPENDEPLOY_ORG_SOURCE, default 'cli' (Req 5.3)
  sfPath: string | null           // OPENDEPLOY_SF_PATH, optional override
  ai: AiSettings | null           // null when OPENDEPLOY_AI_PROVIDER is unset (Req 12.1)
}
type AiSettings = {
  provider: 'openai' | 'anthropic' | 'openai-compatible'
  model: string
  apiKey: string | null           // optional for local servers such as Ollama
  baseUrl: string | null          // required for 'openai-compatible'
}
// Safe to send to the browser: never contains apiKey (Req 12.4)
type PublicConfig = { orgSource: 'cli' | 'sample'; assistantEnabled: boolean; aiProvider: string | null }
```

### Request guard (`proxy.ts`)

Replaces the Supabase session proxy and matches `/api/:path*`.

```ts
function checkRequest(input: {
  method: string; host: string | null; origin: string | null; port: number
}): { ok: true } | { ok: false; status: 403; reason: string }
```

- `host` must equal `127.0.0.1:<port>` or `localhost:<port>`. This blocks DNS-rebinding attacks, where a malicious website points its own domain name at 127.0.0.1.
- For `POST`, `PUT`, `PATCH`, and `DELETE`, `origin` must be present and equal `http://<host>`. This blocks cross-site requests from other websites open in the same browser.
- `GET` and `HEAD` requests without an `Origin` header are allowed.

The `dev` and `start` scripts become `next dev -H 127.0.0.1` and `next start -H 127.0.0.1` (Req 1.2).

### Storage_Interface (`lib/storage/types.ts`)

```ts
interface Storage {
  environments: {
    list(): Promise<Environment[]>                          // ordered by position
    get(id: string): Promise<Environment | null>
    create(input: NewEnvironment): Promise<Environment>
    update(id: string, patch: { label?: string }): Promise<Environment>
    reorder(idsInOrder: string[]): Promise<void>
    remove(id: string): Promise<void>                       // sets removedAt, keeps the row
  }
  deployments: {
    list(filter: { mode: OrgSourceMode }): Promise<Deployment[]>
    listRunning(): Promise<Deployment[]>                    // includes running validations
    get(id: string): Promise<Deployment | null>
    create(input: NewDeploymentRecord): Promise<Deployment>
    // Each mutation is one transaction and checks the expected status (compare-and-set).
    saveSelection(id: string, changes: SelectedChange[]): Promise<MutationResult>   // clears validation (Req 9.8)
    queue(id: string): Promise<MutationResult>
    markRunning(id: string, startedAt: string): Promise<MutationResult | { ok: false; reason: 'target_busy'; runningId: string }>
    recordJob(id: string, kind: 'deploy' | 'validation', jobId: string): Promise<void>
    recordProgress(id: string, progress: JobProgress): Promise<void>
    finish(id: string, result: DeployOutcome): Promise<void>
    startValidation(id: string, input: { testLevel: TestLevel; selectionHash: string }): Promise<MutationResult>
    finishValidation(id: string, result: ValidationOutcome): Promise<void>
  }
  conversations: {
    list(): Promise<ChatConversation[]>
    get(id: string): Promise<ChatConversation | null>
    create(): Promise<ChatConversation>
    touch(id: string, title?: string): Promise<void>
    remove(id: string): Promise<boolean>                    // cascades to messages
  }
  messages: {
    list(conversationId: string, limit?: number): Promise<ChatMessageRecord[]>
    // Returns 'duplicate' rather than overwriting an existing client message id.
    insert(input: NewChatMessage): Promise<'inserted' | 'duplicate'>
  }
  settings: {
    get<K extends keyof Settings>(key: K): Promise<Settings[K]>
    set<K extends keyof Settings>(key: K, value: Settings[K]): Promise<void>
  }
}
type MutationResult = { ok: true; deployment: Deployment } | { ok: false; reason: 'not_found' | 'wrong_status' }
type Settings = { recentChangesWindowDays: number }        // default 30 (Req 7.5)
```

`getStorage()` returns a process-wide singleton selected by `config.database`. ESLint `no-restricted-imports` blocks `node:sqlite` everywhere except `lib/storage/sqlite/**`, and blocks `lib/storage/sqlite` and `lib/storage/memory` everywhere except `lib/storage/index.ts` and tests (Req 3.2).

### SqliteStorage and migrations

- The connection opens `<dataDir>/opendeploy.db` and runs `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`, and `PRAGMA busy_timeout = 5000`.
- Migrations are an ordered array `{ version: number; name: string; sql: string }[]`, embedded as strings so the Next.js bundler includes them.
- `migrate(db, migrations)` works as follows:
  1. Create `schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)` if missing.
  2. If the highest recorded version is above the highest shipped version, throw `DatabaseTooNewError` (Req 2.5).
  3. For each unrecorded migration in ascending order: `BEGIN IMMEDIATE`, execute the SQL, insert the record, `COMMIT`. On error, `ROLLBACK` and throw `MigrationFailedError(version, name, cause)` (Req 2.4).
- Mutations use `BEGIN IMMEDIATE` transactions and `UPDATE … WHERE id = ? AND status = ?` compare-and-set statements.
- `.gitignore` gains `*.db`, `*.db-wal`, `*.db-shm`, and `.opendeploy/` (Req 2.9).

### MemoryStorage

A plain-object implementation of the same interface, used by unit tests and as the reference model for the storage equivalence property. It enforces the same rules as the SQLite schema: unique labels, one running deployment per target, and duplicate message ids.

### CLI_Runner (`lib/salesforce/cli-runner.ts`)

```ts
type CliCommand = {
  args: string[]           // never includes the executable; '--json' is appended
  timeoutMs: number
  cwd?: string             // a Staging_Project, checked by staging.ts
}
type CliResult<T> = { ok: true; result: T; warnings: string[] } | { ok: false; error: CliError }
type CliError = {
  kind: 'not_installed' | 'timeout' | 'command_failed' | 'bad_output'
  name: string             // CLI error name, such as INVALID_TYPE
  message: string          // already redacted
}

function runSf<T>(command: CliCommand): Promise<CliResult<T>>
```

- **Spawning.** `child_process.spawn(nodePath, [entryScript, ...args, '--json'], { shell: false, windowsHide: true, env })`. The environment is `process.env` plus `SF_DISABLE_TELEMETRY=true`, `SF_AUTOUPDATE_DISABLE=true`, `SF_SKIP_NEW_VERSION_CHECK=true`, and `FORCE_COLOR=0` (Req 4.1, 4.4).
- **Locating the CLI (`cli-locate.ts`).** Use `OPENDEPLOY_SF_PATH` if set. Otherwise search `PATH` for `sf` (or `sf.cmd` on Windows). If the match is a shim, look for `node_modules/@salesforce/cli/bin/run.js` next to it (npm installs) or `../client/bin/run.js` (the Salesforce installer). If nothing is found, every command returns `not_installed` (Req 4.8). The result is cached per process.
- **Timeouts.** On timeout the runner kills the process tree (`taskkill /T /F` on Windows, `SIGKILL` elsewhere) and returns `timeout` (Req 4.5). Defaults: `org list` 30 s, queries and metadata listing 60 s, retrieve 300 s, async start, report, and cancel 60 s.
- **Errors.** stdout is parsed as JSON. A non-zero `status` or exit code returns `command_failed` with the CLI's `name` and `message` (Req 4.6).
- **Redaction.** Every stdout and stderr string goes through `redact()` before it is parsed, returned, logged, or stored (Req 4.7).
- **Concurrency.** A semaphore allows at most 3 concurrent CLI processes.

### Argument validators (`lib/salesforce/args.ts`)

```ts
const METADATA_ID = /^[A-Za-z][A-Za-z0-9]*:[A-Za-z0-9_][A-Za-z0-9_.\/-]*$/
function isValidMetadataId(value: string): boolean         // Req 4.3
function formatChangeId(type: string, fullName: string): string   // `${type}:${fullName}` (Req 7.7)
function parseChangeId(id: string): { type: string; fullName: string } | null
function assertKnownOrg(value: string, orgs: AuthorizedOrg[]): string   // Req 4.2; throws UnknownOrgError
```

The full-name character class excludes spaces, quotes, `;`, `|`, `&`, `$`, backticks, and a leading `-`, so no value can be read as a flag or shell syntax. Every gateway method validates its inputs before building arguments.

### Redaction (`lib/salesforce/redact.ts`)

`redact(value: unknown): unknown` deep-copies the value and replaces with `"[redacted]"`:
- any property named `accessToken`, `refreshToken`, `sfdxAuthUrl`, `password`, `clientSecret`, or `authCode` (compared case-insensitively);
- any string matching an SFDX auth URL (`force://…@…`) or a Salesforce session id (`00D` followed by 12–15 characters, then `!` and 40 or more token characters).

A string variant, `redactText`, applies the pattern replacements to raw output.

### Org_Gateway (`lib/salesforce/gateway.ts`)

```ts
interface OrgGateway {
  readonly mode: 'cli' | 'sample'
  listOrgs(): Promise<AuthorizedOrg[]>
  listChanges(org: string, options: { windowDays: number; now: Date }): Promise<ChangeListing>
  retrieve(org: string, changeIds: string[], outputDir: string): Promise<RetrieveResult>
  startValidation(input: JobInput): Promise<{ jobId: string }>
  startDeploy(input: JobInput): Promise<{ jobId: string }>
  quickDeploy(input: { targetOrg: string; validationJobId: string }): Promise<{ jobId: string }>
  report(input: { targetOrg: string; jobId: string }): Promise<DeployReport>
  cancel(input: { targetOrg: string; jobId: string }): Promise<void>
}
type JobInput = { targetOrg: string; sourceDir: string; testLevel: TestLevel }
type ChangeListing = { tracking: boolean; changes: OrgChange[] }
```

Errors surface as `OrgGatewayError` carrying a `CliError`.

#### CliOrgGateway command mapping

| Operation | Command (all with `--json`) |
|---|---|
| listOrgs | `org list` (flattens `nonScratchOrgs`, `sandboxes`, `scratchOrgs`, and `other`, deduplicated by username) |
| listChanges, tracked | `data query --use-tooling-api --target-org <o> --query "SELECT MemberType, MemberName, IsNameObsolete, LastModifiedDate, LastModifiedBy.Name FROM SourceMember"` |
| listChanges, untracked | for each supported type, `org list metadata --metadata-type <T> --target-org <o>`, at most 3 in parallel |
| retrieve | `project retrieve start --target-org <o> --metadata <id>… --output-dir <dir>` with `cwd` set to the Staging_Project |
| startValidation | `project deploy validate --source-dir <dir> --target-org <o> --test-level <L> --async` |
| startDeploy | `project deploy start --source-dir <dir> --target-org <o> --test-level <L> --async` |
| quickDeploy | `project deploy quick --job-id <v> --target-org <o> --async` |
| report | `project deploy report --job-id <j> --target-org <o>` |
| cancel | `project deploy cancel --job-id <j> --target-org <o> --async` |

**Detecting source tracking (Req 7.12).** If the `SourceMember` query fails with `INVALID_TYPE` or a "not supported" message, the org is untracked and the gateway uses the metadata-listing path. The result is cached per org for the server's lifetime. Other query errors are reported as errors rather than treated as "untracked".

**Mapping changes.** Tracked rows map to `{ id: formatChangeId(MemberType, MemberName), type, name, modifiedBy, lastModified, kind: IsNameObsolete ? 'deleted' : 'changed' }`, keeping only supported types and the newest row per id. Untracked rows from `list metadata` map `type`, `fullName`, `lastModifiedByName`, and `lastModifiedDate`, and then go through `filterRecent` (Req 7.2).

**Supported types (Req 7.4).** ApexClass, ApexTrigger, ApexPage, LightningComponentBundle, Flow, CustomObject, CustomField, ValidationRule, PermissionSet.

#### SampleOrgGateway

- Exposes the existing sample data as four orgs: `sample-dev`, `sample-qa` and `sample-uat` (sandboxes) and `sample-prod` (production).
- `listChanges` returns the sample changes, re-keyed to `Type:FullName` ids.
- `retrieve` writes the sample bodies into the output folder.
- Jobs are simulated: the job id encodes the start time, and `report` derives progress from elapsed time, reproducing today's simulated four-step run.
- It never imports `child_process` (Req 5.2).

### Org_Registry (`lib/environments/registry.ts`)

```ts
function classifyOrg(org: { isScratch?: boolean; isSandbox?: boolean }): 'scratch' | 'sandbox' | 'production'   // Req 6.4
function validateLabel(label: string, existing: string[]): { ok: true; label: string } | { ok: false; rule: 'empty' | 'too_long' | 'duplicate' }  // Req 6.3
function availability(env: Environment, orgs: AuthorizedOrg[]):
  | { available: true }
  | { available: false; reason: 'removed' | 'not_authorized' | 'disconnected'; loginCommand: string | null }   // Req 6.8
```

- `classifyOrg` returns scratch when `isScratch` is true, otherwise sandbox when `isSandbox` is true, otherwise production.
- `validateLabel` trims the label. Labels must be 1–40 characters and are compared to existing labels case-insensitively.
- `availability` builds the login command from the org's alias, falling back to its username, and adds `--instance-url https://test.salesforce.com` for sandboxes.
- `listOrgsWithStatus()` combines `gateway.listOrgs()` with the saved Environments for the settings screen (Req 6.1). Org lists are cached for 30 seconds, and the settings screen has a refresh button.

### Change_Finder (`lib/changes/finder.ts`)

```ts
function filterRecent(items: OrgChange[], windowDays: number, now: Date): OrgChange[]   // Req 7.2
function validateWindow(days: unknown): { ok: true; days: number } | { ok: false }     // integer in 1..365 (Req 7.6)
async function listChanges(envId: string, options: { refresh: boolean }): Promise<ChangeListing & { fetchedAt: string }>
```

- **Cache.** Results are cached per Environment id for 60 seconds. `refresh: true` bypasses and replaces the cache entry (Req 7.9, 7.10). The cache is a `Map` on `globalThis`, so it survives hot reloads.
- **Selection.** Saving a selection resolves each id against the current listing. It rejects unknown ids and deleted changes (Req 7.8). If the listing fails, it returns the error and leaves the saved selection as it was (Req 7.11).

### Comparison (`lib/salesforce/compare.ts`)

1. Create a comparison Staging_Project.
2. Retrieve the selected ids from the source org into `source/` and from the target org into `target/`.
3. Group the retrieved files by Change, using the `fileProperties` (`fullName`, `type`, `fileName`) in each retrieve result.
4. Call `compareChange` for each Change.
5. Delete the staging folder in a `finally` block (Req 15.4).

```ts
function compareChange(source: Map<string, string>, target: Map<string, string>): {
  status: 'new' | 'modified' | 'unchanged'
  files: { path: string; status: 'added' | 'modified' | 'unchanged' | 'removed'; lines: DiffLine[] }[]
}
```

- `status` is `new` when the target map is empty, `unchanged` when the maps have the same keys and identical contents, and `modified` otherwise (Req 8.2).
- `files` covers every path in either map, sorted by path, and reuses `diffLines` (Req 8.3).
- If a retrieve fails for a Change, only that Change is marked "Could not compare" with the message (Req 8.4).
- The source dialog's version history list is hidden in `cli` mode and shows "Version history is not available from the Salesforce CLI" (Req 8.5).

### Deploy_Runner and deployment service (`lib/deployments/service.ts`)

```ts
function selectTestLevel(target: OrgType, requested: TestLevel | undefined): TestLevel   // Req 9.3, 9.4, 11.2
function selectionHash(changeIds: string[]): string        // sha256 of the sorted ids
function checkRunGate(input: RunGateInput): { ok: true; plan: 'deploy' | 'quick' } | { ok: false; reasons: RunGateReason[] }
```

`selectTestLevel` returns `RunLocalTests` for production targets. For other targets it returns the requested level, defaulting to `NoTestRun`.

`RunGateInput` carries the deployment's status, the two environment availabilities, whether the target is busy, the target org type, the stored validation (status, selection hash, quick-deploy eligibility), the current selection hash, and the label the user typed. `checkRunGate` allows a run only when all of these hold:
- the deployment is queued;
- neither Environment is removed or unavailable (Req 6.9, 6.11);
- the target is not busy (Req 10.11);
- for a production target: the stored validation succeeded, its hash equals the current selection hash, and the typed label equals the target label exactly (Req 11.1, 11.4, 11.5).

The plan is `quick` only for a production target whose validation is quick-deploy eligible (Req 11.3). This pure function backs the start route, the validation route (status and availability parts only), and the assistant.

**Validation flow (Req 9).**
1. Run the existing four checks with live listings.
2. If every check passes, retrieve into the deployment's Staging_Project, call `startValidation`, `recordJob(id, 'validation', jobId)`, and set `validation.status = 'running'`.
3. The Job_Monitor finishes the validation.

**Start flow (Req 10).**
1. Run `checkRunGate`.
2. Call `markRunning`. A unique-index conflict becomes `environment_busy` with the running deployment's name (Req 10.11).
3. For `quick`, call `quickDeploy`.
4. Otherwise retrieve into `staging/<deploymentId>/source`. On failure, `finish(failed, error)` (Req 10.3). Then call `startDeploy`.
5. `recordJob(id, 'deploy', jobId)` (Req 10.2).

**Cancel (Req 10.8).** Calls `gateway.cancel`. The status becomes `canceled` only when a later report says so (Req 10.9).

### Job_Monitor (`lib/deployments/job-monitor.ts`)

- Started from `instrumentation.ts` and stored on `globalThis` so hot reloads don't start a second copy.
- Each tick, every second, loads `storage.deployments.listRunning()`. Any deployment or validation not polled in the last 5 seconds gets `gateway.report()` (Req 10.4).
- Reports are mapped by `mapReport` and written with `recordProgress`, `finish`, or `finishValidation`.
- On a final status it deletes `staging/<deploymentId>` (Req 10.12).
- Because the loop reads running jobs from storage, it resumes automatically after a restart (Req 10.10).
- Report errors are retried with backoff. After 10 consecutive failures the deployment is marked failed with the last error.

### Report mapping (`lib/salesforce/report.ts`)

```ts
type DeployReport = {
  status: 'Pending' | 'InProgress' | 'Canceling' | 'Succeeded' | 'SucceededPartial' | 'Failed' | 'Canceled'
  numberComponentsTotal: number; numberComponentsDeployed: number; numberComponentErrors: number
  numberTestsTotal: number; numberTestsCompleted: number; numberTestErrors: number
  checkOnly: boolean
  componentFailures: ComponentError[]; testFailures: TestFailure[]
}
function mapReport(report: DeployReport): {
  outcome: 'running' | 'succeeded' | 'failed' | 'canceled'
  steps: StepView[]                 // always the four DEPLOY_STEPS
  errors: ComponentError[]; testFailures: TestFailure[]
}
```

| CLI status | Outcome | Active step |
|---|---|---|
| Pending | running | "Validate package" |
| InProgress, components not all deployed | running | "Deploy components (d/t)" |
| InProgress, components done, tests remaining | running | "Run tests (c/t)" |
| InProgress, components and tests done | running | "Confirm" |
| Canceling | running | unchanged |
| Succeeded | succeeded | all steps done |
| SucceededPartial or Failed | failed | the step where it stopped is marked failed |
| Canceled | canceled | the step where it stopped is marked canceled |

Counts shown in labels are clamped to `0..total`. `ComponentError` holds `{ component, type, fileName, line, column, problem }`. `TestFailure` holds `{ className, methodName, message, stackTrace }` (Req 9.5, 9.6, 10.7).

### Staging manager (`lib/salesforce/staging.ts`)

```ts
function stagingRoot(dataDir: string): string                          // <dataDir>/staging (Req 15.1)
function resolveStagingPath(root: string, name: string): string        // throws StagingPathError (Req 15.2, 15.3)
async function createStagingProject(name: string): Promise<string>     // writes a minimal sfdx-project.json
async function removeStagingProject(name: string): Promise<void>
function selectStaleFolders(folders: { name: string; mtimeMs: number }[], runningIds: Set<string>, now: number): string[]   // Req 15.5
```

- `resolveStagingPath` accepts a `name` only if it is a UUID. The resolved path is then checked with `path.relative(root, resolved)`: it must not start with `..`, must not be absolute, and must not be empty.
- `createStagingProject` writes `{"packageDirectories":[{"path":"force-app","default":true}],"sourceApiVersion":"62.0"}`.
- `selectStaleFolders` returns folders older than 24 hours whose names are not running deployment ids. It runs at startup.

### Deployment_Assistant (`lib/deployment-assistant.ts`, `lib/ai/model.ts`)

- **Model.** `createModel(settings)` returns `createOpenAI({ apiKey })(model)`, `createAnthropic({ apiKey })(model)`, or `createOpenAICompatible({ name: 'local', baseURL, apiKey })(model)` (Req 12.2). New dependencies: `@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/openai-compatible`.
- **Tools.** Tools call the deployment service, Org_Registry, and Change_Finder with no database or CLI access of their own (Req 13.1). Tool inputs name Environments by label and are resolved through the registry; unknown labels return an error listing the valid labels (Req 13.2).
- **Production.** `validateAndDeploy` runs the validation for a production target and returns `{ deployed: false, needsConfirmation: true, reviewUrl }` without calling start (Req 13.3).
- **Redaction.** Tool results pass through `redact()` before they are returned to the model (Req 12.6).
- **Route.** `/api/assistant` keeps the current design: it accepts only a plain-text user message, loads history from storage, and saves the reply in `onEnd` through `storage.messages.insert` (Req 13.5, 13.6). It returns 503 when `config.ai` is null (Req 12.1). Provider errors become a message naming the provider (Req 12.5).
- **UI.** `AssistantPanelProvider` receives `assistantEnabled` from `PublicConfig`. When it is false, the provider renders children only, with no button and no shortcut.

## Data Models

### SQLite schema (migration 1)

```sql
create table environments (
  id text primary key,                       -- UUID
  username text not null,
  alias text,
  label text not null,
  org_type text not null check (org_type in ('production','sandbox','scratch')),
  instance_url text,
  position integer not null,
  mode text not null check (mode in ('cli','sample')),
  created_at text not null,
  removed_at text
);
create unique index environments_label_active on environments (mode, lower(label)) where removed_at is null;
create unique index environments_username_active on environments (mode, username) where removed_at is null;

create table deployments (
  id text primary key,
  mode text not null check (mode in ('cli','sample')),
  name text not null check (length(name) between 1 and 80),
  source_env_id text not null references environments(id),
  target_env_id text not null references environments(id),
  source_username text not null,             -- snapshot at creation (Req 14.1)
  target_username text not null,
  source_label text not null,
  target_label text not null,
  target_org_type text not null,
  status text not null check (status in ('draft','queued','running','succeeded','failed','canceled')),
  changes text not null default '[]',        -- JSON SelectedChange[] (Req 14.2)
  selection_hash text not null,
  deploy_job_id text,
  progress text,                             -- JSON StepView[]
  errors text not null default '[]',         -- JSON ComponentError[]
  test_failures text not null default '[]',  -- JSON TestFailure[]
  failure_message text,
  validation_status text not null default 'none' check (validation_status in ('none','running','succeeded','failed')),
  validation_job_id text,
  validation_test_level text,
  validation_selection_hash text,
  validation_quick_deploy integer not null default 0,
  validation_errors text not null default '[]',
  validation_test_failures text not null default '[]',
  validation_finished_at text,
  created_at text not null,
  started_at text,
  finished_at text,
  last_polled_at text,
  check (source_env_id <> target_env_id)
);
create index deployments_mode_created on deployments (mode, created_at desc);
-- Req 2.7: one running deployment per target environment
create unique index deployments_one_running_per_target on deployments (target_env_id) where status = 'running';

create table conversations (
  id text primary key, title text not null default 'New conversation',
  created_at text not null, updated_at text not null
);
create table messages (
  id text primary key,
  conversation_id text not null references conversations(id) on delete cascade,
  client_message_id text not null,
  role text not null check (role in ('user','assistant')),
  content text not null default '',
  parts text not null default '[]' check (json_type(parts) = 'array'),
  created_at text not null,
  unique (conversation_id, client_message_id)
);
create index messages_conversation_created on messages (conversation_id, created_at);

create table settings (key text primary key, value text not null);
```

### Domain types (changes to `lib/deployment-types.ts`)

- `EnvironmentId` (the fixed union) is replaced by `Environment { id, username, alias, label, orgType, instanceUrl, position, mode, removedAt }`.
- `DeploymentStatus` gains `failed` and `canceled` (Req 14.3).
- `SourceChange` gains `kind: 'changed' | 'deleted'`, and its `id` is the `Type:FullName` string.
- `Deployment` gains the snapshot fields, `selectionHash`, `deployJobId`, `errors`, `testFailures`, `failureMessage`, and a `validation` object. `steps` comes from the stored `progress` instead of being computed from elapsed time.
- `ChatConversation` and `ChatMessageRecord` keep their shape, with `user_id` removed.

## Error Handling

| Situation | Behavior |
|---|---|
| CLI not installed | `not_installed`; the dashboard shows "Salesforce CLI is not installed" with a link to the setup guide; the routes that need the CLI return 503 (Req 4.8) |
| CLI timeout | Command killed; the route returns 504 with "The Salesforce CLI did not respond in time" |
| CLI command failed | Route returns 502 with the redacted CLI message; for listings, the saved selection is untouched (Req 7.11) |
| Environment unavailable or removed | Run gate fails; returns 409 with each reason and the login command (Req 6.8, 6.9, 6.11) |
| Target busy | Unique index conflict; returns 409 "Another deployment (<name>) is running on <label>" (Req 10.11) |
| Production label mismatch | 400; the deployment stays queued (Req 11.5) |
| Retrieve failed during start | Deployment set to failed with the message; no job started (Req 10.3) |
| Report polling keeps failing | Backoff, then failed after 10 attempts |
| Migration failed or database too new | Server stops with a named error (Req 2.4, 2.5) |
| Unsupported `OPENDEPLOY_DATABASE` | Server stops (Req 3.5) |
| Staging path escapes root | `StagingPathError`; operation refused and logged (Req 15.3) |
| AI not configured | 503, and the panel is hidden (Req 12.1) |
| AI provider error | Message naming the provider; the user's message stays saved (Req 12.5) |
| Request from a non-local host or a foreign origin | 403 from `proxy.ts` (Req 1.5, 1.6) |

All CLI-derived text in logs, responses, and storage has gone through `redact`.

## Testing Strategy

- **Unit and property tests.** Vitest with [fast-check](https://fast-check.dev/) (new dev dependency). Each property test runs at least 100 generated cases (`{ numRuns: 100 }`) and is tagged with a comment `// Feature: salesforce-cli-integration, Property N: <name>`.
- **Storage tests.** One shared suite, `storage.contract.test.ts`, runs against both `MemoryStorage` and `SqliteStorage`. The SQLite run uses a temporary file per test.
- **CLI_Runner tests.** A fake `sf` entry script (a small Node file in `test/fixtures/fake-sf.mjs`) that prints canned JSON, exits with a chosen code, or sleeps. These cover spawning without a shell, the `--json` flag, environment variables, timeouts, and error parsing.
- **Gateway parsing tests.** Recorded JSON fixtures, redacted, for `org list`, the `SourceMember` query, `org list metadata`, `retrieve start`, and `deploy report` in success, failure, and canceled states.
- **Integration tests.** Route-level tests with `SampleOrgGateway` and `MemoryStorage`, covering create → select → validate → start → monitor → succeeded and the production confirmation flow.
- **Manual smoke checklist** (in the README), run against the developer's own orgs (for example `iceecoresand` → `iceecoreeprod`): list orgs, save environments, list changes, compare, validate, deploy to the sandbox, cancel, restart during a run.
- UI rendering, the README, and model reply wording are not property-tested.

## Correctness Properties

### Property 1: Request guard admits only local, same-origin requests

*For all* methods, Host values, Origin values, and ports, `checkRequest` returns ok if and only if the host is exactly `127.0.0.1:<port>` or `localhost:<port>`, and either the method is GET or HEAD, or the origin equals `http://<host>`.

**Validates: Requirements 1.5, 1.6**

### Property 2: Migrations apply each pending version exactly once, in order

*For all* migration lists of length n and every already-applied prefix k ≤ n, running `migrate` applies exactly versions k+1..n in ascending order, records them, and leaves the recorded version at n. Running `migrate` a second time applies nothing.

**Validates: Requirements 2.2, 2.3**

### Property 3: At most one running deployment per target

*For all* sequences of create, queue, markRunning, and finish operations over generated deployments and environments, run against either Storage_Interface implementation, no state ever contains two deployments with status `running` and the same target Environment. A `markRunning` call that would create such a state returns `target_busy` with the id of the running deployment.

**Validates: Requirements 2.7, 10.11**

### Property 4: SQLite storage behaves like the in-memory reference

*For all* generated sequences of Storage_Interface operations (environment create, update, reorder, and remove; deployment create, saveSelection, queue, markRunning, startValidation, finishValidation, and finish; conversation and message operations; settings), applying the sequence to `SqliteStorage` and to `MemoryStorage` gives equal results for every operation and equal final states from the list methods. In particular, saving a selection always clears the stored validation, and stored selected changes read back exactly as written.

**Validates: Requirements 3.6, 9.8, 14.2, 6.7**

### Property 5: Org arguments are limited to authorized orgs

*For all* strings s and lists of Authorized_Orgs, `assertKnownOrg(s, orgs)` succeeds if and only if s equals the username or alias of some org in the list.

**Validates: Requirements 4.2**

### Property 6: Change ids round-trip and only safe ids validate

*For all* metadata type names t and full names n made of allowed characters, `parseChangeId(formatChangeId(t, n))` equals `{ type: t, fullName: n }` and `isValidMetadataId(formatChangeId(t, n))` is true. *For all* strings containing a space, a quote, `;`, `|`, `&`, `$`, a backtick, or a newline, or that start with `-`, `isValidMetadataId` is false.

**Validates: Requirements 4.3, 7.7**

### Property 7: Redaction removes every secret and keeps everything else

*For all* JSON values with secret-named properties at any depth, and with embedded auth URLs or session-id strings, `redact(value)` serializes to text that contains none of the secret values. Every non-secret property path keeps its original value.

**Validates: Requirements 4.7, 12.6**

### Property 8: Deployments are isolated by org data source

*For all* sets of deployments created under a mix of `cli` and `sample` modes, `deployments.list({ mode: m })` returns exactly the deployments created under m.

**Validates: Requirements 5.4, 5.5**

### Property 9: Environment labels are validated by explicit rules

*For all* label strings and lists of existing labels, `validateLabel` accepts if and only if the trimmed label is 1–40 characters and matches no existing label case-insensitively. A rejection names `empty`, `too_long`, or `duplicate` according to the first rule broken.

**Validates: Requirements 6.3**

### Property 10: Org type comes only from CLI flags

*For all* org records with any alias, username, and label text, `classifyOrg` returns scratch when `isScratch` is true, otherwise sandbox when `isSandbox` is true, and otherwise production. Changing the alias, username, or label never changes the result.

**Validates: Requirements 6.4**

### Property 11: The run gate allows a run only when every safeguard holds

*For all* generated `RunGateInput` values, `checkRunGate` returns ok if and only if all of these hold: the status is queued; both Environments are available and not removed; the target is not busy; and, when the target is production, the validation succeeded, its selection hash equals the current hash, and the typed label equals the target label exactly. When it returns ok, the plan is `quick` exactly when the target is production and the validation is quick-deploy eligible. When it fails, `reasons` lists every condition that does not hold.

**Validates: Requirements 6.8, 6.9, 6.11, 11.1, 11.3, 11.4, 11.5**

### Property 12: Recent-change filtering selects exactly the window

*For all* lists of metadata records, windows of 1–365 days, and reference times, `filterRecent` returns exactly the records whose type is supported and whose last modified time lies in `[now − window, now]`, in input order.

**Validates: Requirements 7.2, 7.4**

### Property 13: Comparison classification matches the retrieved files

*For all* pairs of file maps (source, target), `compareChange` reports `new` if and only if the target is empty, `unchanged` if and only if both maps have the same paths and contents, and `modified` otherwise. Its `files` list contains each path from either map exactly once.

**Validates: Requirements 8.2, 8.3**

### Property 14: Test level is forced for production

*For all* target org types and requested test levels (including none), `selectTestLevel` returns `RunLocalTests` when the target is production. Otherwise it returns the requested level, or `NoTestRun` when none was requested.

**Validates: Requirements 9.3, 9.4, 11.2**

### Property 15: Deploy reports map to consistent progress and outcomes

*For all* generated deploy reports, `mapReport` returns exactly four steps, at most one of them active, with every step before the active or stopped step done and every step after it pending. The outcome is `succeeded` exactly for `Succeeded`, `canceled` exactly for `Canceled`, `failed` exactly for `Failed` and `SucceededPartial`, and `running` otherwise. Counts shown in labels never exceed their totals.

**Validates: Requirements 10.5, 10.6, 10.9**

### Property 16: Staging paths never leave the staging root

*For all* candidate names, including `..` segments, absolute paths, drive letters, mixed separators, and unicode, `resolveStagingPath(root, name)` either throws `StagingPathError` or returns a path strictly inside `root` whose final segment is a UUID.

**Validates: Requirements 15.1, 15.2, 15.3**

### Property 17: Startup cleanup removes only stale, idle folders

*For all* folder lists with modification times and sets of running deployment ids, `selectStaleFolders` returns exactly the folders older than 24 hours whose names are not in the running set.

**Validates: Requirements 15.5**

## Requirement Coverage

| Requirement | Covered by |
|---|---|
| 1.1–1.4, 1.7, 1.8 | Removal of Supabase; scripts; `instrumentation.ts`; README; smoke checks |
| 1.5, 1.6 | `proxy.ts`, Property 1 |
| 2.1–2.6, 2.8, 2.9 | SqliteStorage, migrate, Property 2, examples for rollback, a newer database, and WAL |
| 2.7 | Partial unique index, Property 3 |
| 3.1–3.5 | Storage_Interface, `getStorage`, ESLint restrictions, config tests |
| 3.6 | Shared contract suite, Property 4 |
| 4.1, 4.4–4.6, 4.8 | CLI_Runner with fake-sf tests |
| 4.2, 4.3, 4.7 | Properties 5, 6, 7 |
| 5.1–5.3, 5.6 | `getOrgGateway`, config, banner; examples |
| 5.4, 5.5 | Property 8 |
| 6.1, 6.2, 6.5, 6.6, 6.10 | Org_Registry, routes, UI; examples |
| 6.3, 6.4 | Properties 9, 10 |
| 6.7 | Property 4 |
| 6.8, 6.9, 6.11 | `availability`, Property 11 |
| 7.1, 7.3, 7.5, 7.8–7.12 | Change_Finder and CliOrgGateway; fixture and fake-clock examples |
| 7.2, 7.4 | Property 12 |
| 7.6 | `validateWindow` edge cases |
| 7.7 | Property 6 |
| 8.1, 8.4, 8.5 | Comparison flow; integration and examples |
| 8.2, 8.3 | Property 13 |
| 9.1, 9.2, 9.5–9.7 | Validation flow; report fixtures |
| 9.3, 9.4 | Property 14 |
| 9.8 | Property 4 |
| 10.1–10.4, 10.7, 10.8, 10.10, 10.12 | Start flow, Job_Monitor; examples |
| 10.5, 10.6, 10.9 | Property 15 |
| 10.11 | Property 3 |
| 11.1, 11.3–11.5 | Property 11 |
| 11.2 | Property 14 |
| 12.1–12.5 | `lib/ai/model.ts`, config, route; examples |
| 12.6 | Property 7, tool-result redaction example |
| 13.1–13.6 | Assistant tools and route; examples |
| 14.1, 14.3, 14.4 | Schema and types; storage contract examples |
| 14.2 | Property 4 |
| 15.1–15.3 | Property 16 |
| 15.4 | Comparison cleanup example |
| 15.5 | Property 17 |

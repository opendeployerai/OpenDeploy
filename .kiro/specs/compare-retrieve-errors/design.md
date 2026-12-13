# Design Document: Compare and Retrieve Errors

## Overview

This fix removes the three causes of "Could not compare" described in the bugfix requirements:

1. **Long argument lists** (1.1, 1.2). `CliOrgGateway.retrieve` and `retrieveToProject` pass one `--metadata <Type:FullName>` pair per Change. On Windows, `spawn` calls `CreateProcess`, which accepts at most 32,767 characters for the whole command line. A few hundred Changes go over that limit. The fix measures the command line before spawning. When it would exceed a safe budget, the gateway writes a `package.xml` manifest and passes `--manifest <file>` instead.
2. **Wrong error classification** (1.3). `spawnSf` in `lib/salesforce/cli-runner.ts` wraps the `spawn(...)` call in a `try` block whose `catch` always returns `notInstalled(...)`. Node throws `ENAMETOOLONG` (Windows) or `E2BIG` (POSIX) synchronously from `spawn`, so that path tells the user to install the CLI. The fix classifies by `error.code` in both the synchronous `catch` and the `child.on('error')` handler. Only `ENOENT` and `EACCES` mean "not installed".
3. **Missing package directory** (1.4). `createStagingProject` writes `sfdx-project.json` with `packageDirectories: [{ path: 'force-app' }]` but does not create `force-app`. Current Salesforce CLI versions resolve package directories before a retrieve and fail when one is missing. The fix creates every declared package directory.

No behavior changes for short selections (3.1), for metadata-type and user-manifest Project_Retrieves (3.7), or for the parsing of retrieve results (3.2).

## Glossary

- **Staging_Project**: A temporary Salesforce DX project under `<Data_Directory>/staging/<uuid>`, created by `createStagingProject`.
- **Command_Line_Budget**: The largest command line length OpenDeploy will pass to `spawn`: 24,000 characters on Windows and 200,000 elsewhere.
- **Manifest_Fallback**: Passing the selected Changes to `sf project retrieve start` as a generated `package.xml` with `--manifest`, instead of one `--metadata` pair per Change.
- **Change**, **Project_Retrieve**, **Project_Root**, and **Local_User** keep their meaning from the earlier specs.

## Bug Details

| Clause | Where | Trigger | Observed |
| --- | --- | --- | --- |
| 1.1 | `CliOrgGateway.retrieve` (used by `compareChanges`, the change source route, and deployment staging) | Several hundred selected Changes on Windows | `spawn ENAMETOOLONG`, and every Change is "Could not compare" |
| 1.2 | `CliOrgGateway.retrieveToProject`, selection `changes` | Same, from a Project_Retrieve | The Project_Retrieve fails |
| 1.3 | `spawnSf`, synchronous `catch` around `spawn` | Any synchronous spawn error | "could not be started ... Install it from ..." |
| 1.4 | `createStagingProject` | Any retrieve into a Staging_Project with a CLI that checks package directories | `The path "force-app", specified in sfdx-project.json, does not exist` |

Clause 1.4 is not caused by many Changes: the screenshot shows it for a single Flow in the change source dialog.

## Hypothesized Root Cause

1. **Unbounded argument list.** The CLI runs as `node <run.js> project retrieve start --target-org <org> --metadata <id> ... --output-dir <dir> --json`, because `cli-locate.ts` resolves the `.cmd` shim to `run.js`. Each Change adds about 15 + its name length characters. At about 600 Changes of 40 characters, the line passes 32,767 characters, and `CreateProcess` refuses it. Node reports this as `ENAMETOOLONG`, thrown synchronously from `spawn`.
2. **Catch-all classification.** The synchronous `catch` in `spawnSf` does not look at `error.code` and always returns `notInstalled`. The asynchronous `child.on('error')` handler already distinguishes `ENOENT` and `EACCES`, so the two paths disagree.
3. **Declared but absent package directory.** `SFDX_PROJECT_JSON` declares `force-app`, but `createStagingProject` creates only the project folder. Older CLI versions created output folders on demand. Current versions resolve every package directory when they load the project and fail when one is missing, even with `--output-dir`.

These hypotheses are confirmed by the exploration tests in task 1. Each one must fail on the unfixed code for the reason stated.

## Expected Behavior

- Retrieves of any number of Changes start the CLI successfully. Selections that fit the Command_Line_Budget use the same arguments as today. Larger ones use the Manifest_Fallback (2.1, 2.2, 3.1).
- A spawn failure other than a missing or non-executable CLI is reported as a command failure that names the error, without an install hint (2.3, 3.4).
- Every Staging_Project contains the package directories its `sfdx-project.json` declares (2.4).

## Architecture

```mermaid
flowchart LR
  CMP[compareChanges / change source route / deploy staging] --> R[CliOrgGateway.retrieve]
  PR[Project_Retrieve] --> RP[CliOrgGateway.retrieveToProject]
  R --> SEL[metadataSelection ids, location]
  RP --> SEL
  SEL -->|fits budget| ARGS["--metadata id ..."]
  SEL -->|over budget| MAN[writeManifest<br/>staging/&lt;uuid&gt;/manifests/retrieve.xml]
  MAN --> MARG["--manifest file"]
  ARGS --> RUN[runSf]
  MARG --> RUN
  RUN --> SP[spawnSf<br/>classifySpawnError]
  ST[createStagingProject] --> DIRS[mkdir each package directory]
```

## Fix Implementation

### Command line budget (`lib/salesforce/command-line.ts`, new)

```ts
/** Safe upper bound for the whole command line, leaving room under each OS limit. */
export const COMMAND_LINE_BUDGET: Record<'win32' | 'other', number> = { win32: 24_000, other: 200_000 }

/** Length of the command line `spawn` will build: each part plus quotes and a separator. */
export function commandLineLength(parts: readonly string[]): number

export function fitsCommandLine(parts: readonly string[], platform: NodeJS.Platform): boolean
```

`commandLineLength` counts `part.length + 3` for each part, which covers the quotes and the separating space that Windows quoting may add. Backslash escaping before quotes is rare in these arguments and is covered by the budget margin. The parts are `[location.executable, ...location.prefixArgs, ...args, '--json']`. On Windows the 24,000 budget leaves more than 8,000 characters below the 32,767 limit. On other platforms 200,000 stays far below the usual `ARG_MAX` of at least 2 MB.

### Manifest builder (`lib/salesforce/manifest.ts`, new)

```ts
/** package.xml for `ids` (already validated `Type:FullName`), grouped by type, sorted, XML-escaped. */
export function buildPackageXml(ids: readonly string[], apiVersion: string): string

/** Inverse used by tests: the `Type:FullName` ids a package.xml lists. */
export function parsePackageXml(xml: string): string[]

/** Writes `<stagingProject>/manifests/<uuid>.xml` and returns its absolute path. */
export async function writeManifest(stagingProject: string, ids: readonly string[], uuid?: () => string): Promise<string>
```

- The members of each type are the `FullName` parts after the first colon. This is the same split `parseChangeId` uses, so `CustomField:Account.Region__c` becomes type `CustomField` with member `Account.Region__c`.
- `apiVersion` is `SFDX_PROJECT_JSON.sourceApiVersion` (`62.0`).
- Member and type names are escaped for `&`, `<`, `>`, `"`, and `'`. Validated ids cannot contain most of these, but escaping keeps the builder safe if the id pattern changes.

### Gateway changes (`lib/salesforce/cli-gateway.ts`)

A private helper decides the selection arguments:

```ts
private async changeSelectionArgs(
  base: string[],             // ['project','retrieve','start','--target-org',target]
  ids: string[],
  tail: string[],             // e.g. ['--output-dir', dir] or []
  manifestHome: () => Promise<string>,  // staging folder to write the manifest in
): Promise<string[]>
```

1. It builds `candidate = [...base, ...ids.flatMap((id) => ['--metadata', id]), ...tail]`.
2. If `fitsCommandLine([location.executable, ...location.prefixArgs, ...candidate, '--json'], process.platform)` is true, it returns `candidate`. This is the unchanged path (3.1).
3. Otherwise it writes the manifest in `await manifestHome()` and returns `[...base, '--manifest', manifestPath, ...tail]` (2.1, 2.2).

The platform and location are injected through `CliOrgGatewayOptions` (`platform?`, `sfLocation?`), so tests can force the Windows budget on any machine.

- **`retrieve`** uses the Staging_Project it already resolves (`project`) as the manifest home. The manifest goes in `<project>/manifests/`, which is deleted with the Staging_Project (3.6).
- **`retrieveToProject`** (selection kind `changes` only) uses a temporary Staging_Project created with `createStagingProject(stagingRoot, randomUUID())`. That folder is removed in a `finally` block after the command finishes. The CLI still runs with `cwd = Project_Root`, and nothing is written into the Project_Root (3.5). The `types` and `manifest` selections keep calling `buildProjectRetrieveArgs` unchanged (3.7).
- `parseRetrieveResult(result, ids, dir)` is called with the same `ids` in both paths, so file-to-Change mapping and per-Change problems are unchanged (3.2). With `--manifest`, the CLI reports `fileProperties` and `messages` in the same shape as with `--metadata`.
- Validation of ids (`parseChangeId`) still runs before any argument or manifest is built (3.3).

### Spawn error classification (`lib/salesforce/cli-runner.ts`)

```ts
export function classifySpawnError(error: NodeJS.ErrnoException): CliResult<never>
```

- `ENOENT` and `EACCES` return the existing `notInstalled(...)` result (3.4).
- Any other code returns `{ kind: 'command_failed', name: 'SfSpawnError', message }`, where `message` is `The Salesforce CLI command could not be started (<code>): <redacted message>.` For `ENAMETOOLONG` and `E2BIG`, the message adds `The command line was too long.` (2.3).
- Both the synchronous `catch` around `spawn` and the `child.on('error')` handler call it, so the two paths agree.

### Staging projects (`lib/salesforce/staging.ts`)

`createStagingProject` creates `path.join(dir, pkg.path)` with `mkdir(..., { recursive: true })` for each entry in `SFDX_PROJECT_JSON.packageDirectories`, after writing `sfdx-project.json` (2.4). `resolveStagingPath`, naming, and removal are unchanged (3.6). The deployment flow's `rm(dir)` of its `source` or `target` subfolder is unaffected, because those folders are siblings of `force-app`.

## Data Models

No storage or schema changes. The only new files are manifests under `<Data_Directory>/staging/<uuid>/manifests/`, which are removed with their Staging_Project.

## Error Handling

| Situation | Before | After |
| --- | --- | --- |
| Command line over the budget | `spawn ENAMETOOLONG`, every Change "Could not compare" with an install hint | Retrieve runs with `--manifest`, and Changes compare normally |
| Command line over the OS limit despite the budget (unexpected) | install hint | `SfSpawnError` naming `ENAMETOOLONG` and saying the command line was too long |
| `sf` missing | install hint | install hint (unchanged) |
| Missing `force-app` in Staging_Project | CLI error about `sfdx-project.json` | folder exists, so retrieve proceeds |
| Manifest cannot be written (disk full, permissions) | n/a | the retrieve fails with the file system error, and the existing per-Change "Could not compare" handling shows it |

## Testing Strategy

The work follows the bugfix order: exploration tests that fail on the unfixed code, preservation tests that pass on the unfixed code, the fix, then regression runs.

- **Exploration (fail before the fix):**
  - With `platform: 'win32'` and 1,000 generated valid ids, `retrieve` must call the runner with `--manifest` and no `--metadata`. The unfixed gateway passes 2,000 extra arguments.
  - A fake `spawn` that throws `{ code: 'ENAMETOOLONG' }` must give `kind: 'command_failed'` and no install link. The unfixed runner returns `not_installed`.
  - `createStagingProject` must leave `<dir>/force-app` as an existing directory. The unfixed code does not create it.
- **Preservation (pass before and after):** the argument lists for short selections, `types` and user `manifest` selections, `ENOENT` and `EACCES` classification, Project_Root contents, and staging containment. These are listed as properties below. The existing `cli-gateway.test.ts` argv assertions must keep passing unchanged.
- **Unit tests:** `buildPackageXml` output for a fixture, including `CustomField:Account.X__c`, `Layout:Account-Account Layout`, and `Report:Folder/Name`. Manifest cleanup when the retrieve throws.
- **Integration (sample and fake CLI):** `compareChanges` with 800 Change ids on the forced Windows budget returns comparisons instead of "Could not compare". The change source route returns a comparison for one Flow with a fake CLI that rejects missing package directories.
- **Property tests** use `fast-check` 4 on `vitest` 5 with at least 100 runs. Files are tagged `Feature: compare-retrieve-errors, Property N`.

## Correctness Properties

### Property 1: The command line stays within the budget

*For all* sets of valid Change ids (from 1 to 5,000, with full names up to 200 characters), executable paths, and platforms, the argument list returned by `changeSelectionArgs` makes `commandLineLength` at most the platform's budget. It uses `--manifest` if and only if the `--metadata` form would exceed the budget.

**Validates: Requirements 2.1, 2.2**

### Property 2: Manifest round trip

*For all* sets of valid Change ids, `parsePackageXml(buildPackageXml(ids, v))` returns the same set of ids, and the XML is well formed with types and members sorted.

**Validates: Requirements 2.1, 3.2**

### Property 3: Short selections keep their arguments

*For all* sets of valid Change ids whose `--metadata` form fits the budget, `retrieve` and `retrieveToProject` call the runner with exactly the argument list the unfixed code builds. This is checked against a copy of the old builder kept in the test. `types` and user `manifest` selections are unchanged for all inputs.

**Validates: Requirements 3.1, 3.7**

### Property 4: Spawn error classification

*For all* error codes (from the Node errno list plus random strings), `classifySpawnError` returns `not_installed` if and only if the code is `ENOENT` or `EACCES`. Every other result is `command_failed`, names the code, and does not contain the installation URL.

**Validates: Requirements 2.3, 3.4**

### Property 5: The Project_Root is never written

*For all* Project_Retrieves of generated Change sets, on either side of the budget, run against a fake runner, the file listing and contents of the Project_Root are the same after the call as before, apart from files the fake retrieve writes. Every manifest path is inside the staging root, and its folder is gone after the call.

**Validates: Requirements 3.5, 3.6, 2.2**

### Property 6: Invalid ids are still rejected first

*For all* id lists that contain at least one string that is not a valid `Type:FullName` id, `retrieve` and `retrieveToProject` throw `InvalidGatewayArgumentError` without calling the runner or writing a manifest.

**Validates: Requirements 3.3**

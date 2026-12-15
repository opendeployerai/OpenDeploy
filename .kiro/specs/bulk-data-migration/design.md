# Design Document: Bulk Data Migration and Comparison

## Overview

The Data_Migrator copies records between two saved Environments and compares records between them. It is built from pure, testable stages (describe, plan graph, transform, fingerprint, pair, categorize) and a persisted executor that drives Bulk API 2.0 jobs through the Salesforce_CLI. All work runs locally. Records pass through files in the Data_Directory and never go to a hosted service or to the AI model.

The feature adds `lib/data-migration/**`, a `DataGateway` with CLI and sample implementations, Schema_Migration 7, a `MigrationExecutor` that runs under the Monitor_Lease, API routes under `app/api/data/**`, a Data_Migration_Screen at `/data`, and MCP and Deployment_Assistant tools. No new runtime dependency is added. CSV handling is a small streaming RFC 4180 module, and the comparison index uses the `node:sqlite` module that storage already uses.

### Key decisions

1. **Only CLI bulk commands are used.** Exports use `sf data export bulk`. Loads use `sf data import bulk`, `sf data upsert bulk`, and `sf data update bulk`. Rollback uses `sf data delete bulk`. Results come from `sf data bulk results`. Each has a matching `resume` command ([plugin-data command list](https://github.com/salesforcecli/plugin-data/blob/main/README.md)). OpenDeploy never reads an access token, which keeps the existing rule that tokens are removed from all CLI output.
2. **Jobs start with `--wait 0`, then a background waiter calls `resume`.** Current `sf data ... bulk` commands have no `--async` flag; `--wait 0` starts the job and returns without waiting. The job id is stored as soon as the start command returns. A waiter in the Monitor_Lease holder runs `resume --job-id <id>` in a loop until the job finishes (ingest resumes add `--wait 30`; `data export resume` takes no wait flag). When the CLI reports that its wait expired, the waiter calls resume again. After a restart, the new lease holder starts a waiter for every stored running job (R7.4, R8.5, R15.16). The "wait expired" check is one function, `isStillRunning(cliError)`, covered by recorded fixtures. A CLI_Runner timeout of a resume command also counts as "still running", because the job keeps running in the org.
3. **Every row is paired by content, not only rows of Mapped_Objects.** Bulk API 2.0 does not keep row order in results ([Salesforce docs](https://developer.salesforce.com/docs/platform/api-asynch/guide/get-job-successful-results.html)), and the result files echo the uploaded values. The pairer builds a multiset index from Row_Fingerprint to a FIFO queue of source rows, then takes one source row per result row. Pairing every object gives source ids for Error_Files (R8.10) and the ID_Map for skip-on-rerun (R11), at the cost of hashing every row.
4. **Identical rows are paired in file order.** Rows in one Load_Job with the same fingerprint have the same value in every loaded field. Their In_Plan_Lookups are already rewritten, and Deferred_Lookups are blank. Any one-to-one pairing therefore yields a target graph that is the same up to renaming identical records (R8.7). Deferred_Lookups set in the second pass follow the same pairing, so they stay consistent.
5. **Exact match first, then a normalized match.** If Salesforce echoes a value in a different form than it was sent (for example `TRUE` and `true`, or `1.0` and `1`), the exact fingerprint misses. The pairer then tries a normalized fingerprint (trim, lower-case booleans, canonical numbers, ISO dates in UTC). Result rows that still do not match are counted as unmapped (R8.8). Their target ids stay in the run's Rollback data, so Rollback still deletes them.
6. **Deferral picks every deferrable edge inside a cycle.** Tarjan's algorithm finds strongly connected components of the In_Plan_Lookup graph. Inside each component with a cycle (including self loops), every nillable, non-master-detail edge becomes a Deferred_Lookup. If the remaining edges inside the component still contain a cycle, the plan is rejected and the cycle is named (R3.3, R3.4). A minimal set of edges to defer is NP-hard to find. Deferring all deferrable edges inside a cycle is simple, deterministic, and only adds second-pass updates.
7. **Comparison and validity checks use a disposable SQLite index file.** Comparisons of up to 2,000,000 records per org (R15.15) and the "target record still exists" check (R11.3) stream exported CSVs into `<workspace>/index.db` with indexed key columns. They then stream joined rows back out, so memory stays bounded. The index module lives in `lib/storage/sqlite/scratch-index.ts`, because that folder is the only place allowed to import `node:sqlite`. It is exposed through a small `ScratchIndex` interface.
8. **Error_Files hold enough data for retries.** An Error_File is `errors/<seq>-<object>-<kind>.csv` (`seq` padded to three digits). Its columns are `od:sourceId`, `od:outcome` (`failed` or `unprocessed`), `od:error`, the transformed (masked) values in load header order, and one `src:<field>` column per In_Plan_Lookup and per match-by-field External_Lookup, holding the source id before rewriting. A Retry_Run reads these rows and resolves those lookups again: In_Plan_Lookups through the current ID_Map, and match-by-field External_Lookups through the Retry_Run's own match maps (R10.6). Exported and transformed files can then be deleted when the run finishes (R13.8), and unmasked values are never kept (R5.10).
9. **The ID_Map is permanent and Rollback data expires.** `id_map` keeps one active row per source org, target org, object, and source id. `run_records` is the Rollback data: which target ids a run touched and whether they were created. Rows in `run_records` are deleted after 30 days (R12.7, R13.9). ID_Map entries stay so that skip-on-rerun keeps working. Their validity is rechecked against the target org at the start of each run (R11.3).

## Architecture

```mermaid
flowchart TB
  subgraph Browser
    UI[Data_Migration_Screen /data]
  end
  subgraph Server
    API[/app/api/data/*/]
    SVC[DataMigrationService]
    PLAN[plan.ts / filter.ts / describe.ts]
    GRAPH[graph.ts Load_Order]
    XF[transform.ts<br/>mask, lookups, fingerprint]
    PAIR[pair.ts]
    CMP[compare.ts]
    EXE[MigrationExecutor<br/>under Monitor_Lease]
    WAIT[JobWaiter]
    FS[workspace.ts<br/>contained files]
    IDX[ScratchIndex<br/>node:sqlite file]
  end
  MCP[mcp/tools/data-migration.ts]
  AST[Deployment_Assistant tools]
  GW{{DataGateway}}
  CLI[CliDataGateway]
  SAMPLE[SampleDataGateway]
  DB[(Local_Database<br/>plans, runs, steps,<br/>id_map, run_records, comparisons)]
  SF[[sf data ... bulk]]

  UI --> API --> SVC
  MCP --> SVC
  AST --> SVC
  SVC --> PLAN
  SVC --> GRAPH
  SVC --> DB
  SVC --> EXE
  EXE --> XF
  EXE --> PAIR
  EXE --> CMP
  EXE --> WAIT
  EXE --> FS
  CMP --> IDX
  EXE --> DB
  WAIT --> GW
  SVC --> GW
  GW --> CLI --> SF
  GW --> SAMPLE
```

### Migration_Run state machine

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> running: lease holder picks it up
  running --> running: next Run_Step
  state running {
    [*] --> prepare
    prepare --> export: describe both orgs, Load_Order, Lookup_Rule maps, ID_Map validity
    export --> load: all exports finished
    load --> load: next object in Load_Order
    load --> deferred: all loads finished and Deferred_Lookups exist
    load --> finish: no Deferred_Lookups
    deferred --> finish
  }
  running --> succeeded: no failed rows
  running --> partially_succeeded: some rows failed
  running --> failed: a Run_Step could not run
  running --> canceled: cancel requested, running job finished
  succeeded --> [*]
  partially_succeeded --> [*]
  failed --> [*]
  canceled --> [*]
```

A Dry_Run follows `prepare` and `export`, then a `transform-only` stage, and ends. A Rollback has a single `delete` stage over objects in reverse Load_Order. A Data_Comparison has `prepare`, `export-both`, `index`, and `categorize` stages.

## Components and Interfaces

### Module layout

| Path | Responsibility |
| --- | --- |
| `lib/data-migration/types.ts` | `MigrationPlan`, `PlanObject`, `LookupRule`, `MaskingRule`, `RunOptions`, `MigrationRun`, `RunStep`, `IdMapEntry`, `DataComparison`, and result types. |
| `lib/data-migration/plan.ts` | `validatePlanName`, `validatePlan`, `serializePlan` and `parsePlan` (zod schema), and `duplicatePlan`. |
| `lib/data-migration/describe.ts` | Parse `sobject describe` and `sobject list` output, `offeredObjects`, `fieldSelection`, and the `COMPATIBLE` type table. |
| `lib/data-migration/filter.ts` | `checkSoqlFilter`, `buildExportQuery`, and `buildCountQuery`. |
| `lib/data-migration/graph.ts` | `classifyLookups`, `planLoadOrder` (Tarjan, deferral, topological order), and `mappedObjects`. |
| `lib/data-migration/lookups.ts` | `defaultLookupRule`, `buildMatchMap` (match by field), and `resolveExternal`. |
| `lib/data-migration/masking.ts` | `applyMask(rule, value, sourceId, maxLength, random)`, and `suggestMasks`. |
| `lib/data-migration/csv.ts` | Streaming `CsvReader` and `CsvWriter` (RFC 4180, LF, comma, UTF-8, no BOM). |
| `lib/data-migration/fingerprint.ts` | `exactFingerprint(values)` and `normalizedFingerprint(values, types)`. |
| `lib/data-migration/transform.ts` | `transformRow` (mask, rewrite In_Plan_Lookups, resolve External_Lookups, blank Deferred_Lookups, and drop `Id`). |
| `lib/data-migration/chunk.ts` | `chunkRows`, which splits CSVs into parts of at most 100 MB. |
| `lib/data-migration/pair.ts` | `createPairer(sourceRows)` and `pair(resultRow)`. |
| `lib/data-migration/status.ts` | `foldRunStatus(steps)`, `retrySet`, `rollbackPlan`, and `deferredUpdateSet`. |
| `lib/data-migration/compare.ts` | `defaultMatchKey`, `valuesEqual`, `categorize` (streaming over a ScratchIndex), and `exportComparisonCsv`. |
| `lib/data-migration/workspace.ts` | `migrationWorkspace(runId)`, `comparisonWorkspace(id)`, containment checks, file modes, and retention sweep. |
| `lib/data-migration/gateway.ts` | `DataGateway` interface (types only). |
| `lib/data-migration/cli-data-gateway.ts` | CLI implementation over `runSf`. |
| `lib/data-migration/sample-data-gateway.ts` | Sample orgs, records, and simulated jobs that return results in a shuffled order. |
| `lib/data-migration/executor.ts` | `MigrationExecutor` and `JobWaiter`. |
| `lib/data-migration/service.ts` | `DataMigrationService`, the entry point for routes, MCP, and the assistant. |
| `lib/storage/sqlite/scratch-index.ts` | `openScratchIndex(path)`, which returns a `ScratchIndex`. |
| `app/(workspace)/data/**`, `components/data-migration/**` | Data_Migration_Screen. |
| `app/api/data/**` | Routes. |
| `mcp/tools/data-migration.ts` | Agent tools. |

### DataGateway (`lib/data-migration/gateway.ts`)

```ts
export type SObjectSummary = { name: string; label: string; createable: boolean; queryable: boolean }
export type FieldInfo = {
  name: string; type: string; length: number | null
  createable: boolean; updateable: boolean; nillable: boolean
  externalId: boolean; referenceTo: string[]; relationshipOrder: number | null // 0/1 = master-detail
}
export type IngestOp = 'insert' | 'upsert' | 'update' | 'delete'
export type IngestStart = { org: string; sobject: string; file: string; op: IngestOp; externalId?: string }
export type JobOutcome = { done: true } | { done: false } // false: CLI wait expired, call again
export type IngestResultFiles = { success: string | null; failed: string | null; unprocessed: string | null; processed: number; failedCount: number }

export interface DataGateway {
  readonly mode: OrgSourceMode
  listObjects(org: string): Promise<SObjectSummary[]>             // sf sobject list + describe-global flags
  describe(org: string, sobject: string): Promise<FieldInfo[]>    // sf sobject describe
  count(org: string, query: string): Promise<number>              // sf data query (SELECT COUNT())
  userId(org: string, username: string): Promise<string>          // sf data query on User
  startExport(input: { org: string; query: string; outputFile: string }): Promise<{ jobId: string }>
  waitExport(input: { org: string; jobId: string }): Promise<JobOutcome>
  startIngest(input: IngestStart): Promise<{ jobId: string }>
  waitIngest(input: { org: string; jobId: string; op: IngestOp }): Promise<JobOutcome>
  ingestResults(input: { org: string; jobId: string; dir: string }): Promise<IngestResultFiles>
}
```

`DataGateway` is not an `OrgGateway`. It is selected from `config.orgSource` by `getDataGateway()`, the same way the other gateways are selected. The sample implementation never loads `child_process` (R17.1).

### CLI commands

The CLI_Runner appends `--json`. Every `org` argument passes `assertKnownOrg`. Every object and field name passes `isDescribedName(name, describe)` (R13.10). File paths pass `assertInWorkspace` (R13.6).

| Use | Arguments | Timeout |
| --- | --- | --- |
| List objects | `sobject list --sobject all --target-org <o>`, then `sobject describe` for flags of candidates | 60 s each |
| Describe | `sobject describe --sobject <S> --target-org <o>` | 60 s |
| Count | `data query --query "SELECT COUNT() FROM <S> WHERE (<cond>)" --target-org <o>` | 120 s |
| Running user | `data query --query "SELECT Id FROM User WHERE Username = '<u>'" --target-org <o>` (`u` from `sf org list`, rejected if it contains `'`, `\`, or whitespace) | 60 s |
| Export start | `data export bulk --query <q> --output-file <f> --result-format csv --column-delimiter COMMA --line-ending LF --wait 0 --target-org <o>` | 120 s |
| Export wait | `data export resume --job-id <id>` (no `--wait` or `--target-org`: the CLI's job cache holds the org and the output file) | 32 min |
| Insert start | `data import bulk --file <f> --sobject <S> --line-ending LF --wait 0 --target-org <o>` | 300 s |
| Upsert start | `data upsert bulk --file <f> --sobject <S> --external-id <F> --line-ending LF --wait 0 --target-org <o>` | 300 s |
| Update start | `data update bulk --file <f> --sobject <S> --line-ending LF --wait 0 --target-org <o>` | 300 s |
| Delete start | `data delete bulk --file <f> --sobject <S> --line-ending LF --wait 0 --target-org <o>` | 300 s |
| Ingest wait | `data <import\|upsert\|update\|delete> resume --job-id <id> --wait 30` (no `--target-org`) | 32 min |
| Results | `data bulk results --job-id <id> --target-org <o>`, cwd = the chunk's folder under workspace `results/` | 300 s |

Start commands use `--wait 0` (key decision 2). Job ids must match the Bulk API 2.0 pattern (18 characters starting with `750`) before they are passed to `resume` or `bulk results`.

An ingest `resume` that fails with `FailedRecordDetailsError`, `NoProcessedRecordsError`, `JobFailedError`, or `JobAbortedError` (or the matching messages) reports a finished job, not a failed wait. `isIngestFinished(cliError)` treats these as `{ done: true }`, and the rows are then read with `bulk results` and counted as failed or unprocessed like any other result rows. When `bulk results` reports that the job processed no records, the gateway returns no result files, and every row of the chunk goes to the Error_File as unprocessed with "No result was returned for this row." (see Pairing).

`buildExportQuery(object, fields, filter)` returns `SELECT Id, <fields> FROM <Object>` plus ` WHERE (<cond>)` when a condition exists and ` LIMIT <n>` when a limit exists. The condition is wrapped in parentheses, so a valid condition cannot change the meaning of the rest of the query.

### SOQL_Filter guard (`lib/data-migration/filter.ts`)

`checkSoqlFilter(cond: string): { ok: true } | { ok: false; reason }` scans the condition once with a small tokenizer:

- Single-quoted strings, with `\'` and `\\` escapes, are skipped as one token. An unterminated string is rejected.
- Outside strings, it rejects `;`. It rejects the words `SELECT`, `FROM`, `GROUP`, `HAVING`, `ORDER`, `LIMIT`, `OFFSET`, `FOR`, `WITH`, `UPDATE`, and `TYPEOF` as whole words, case-insensitive. `SELECT` is how a subquery appears. It also rejects unbalanced parentheses.
- The condition may be at most 4,000 characters, and `limit` must be an integer from 1 to 10,000,000 (R2.7, R2.8).

The guard is a defense against breaking out of the `WHERE` clause. Salesforce still validates field names and the condition when the `COUNT()` check runs (R2.9).

### Describe and selection (`lib/data-migration/describe.ts`)

- `offeredObjects(src, tgt)` keeps names present in both lists where the target is createable and the source is queryable. It removes the fixed exclusions and the suffixes in R2.2 (R2.1, R2.2).
- `fieldSelection(src, tgt)` returns, for each field name in either describe, one of: `selectable` (in both, `createable` in the target, and type compatible), `not_createable`, `incompatible`, `source_only`, or `target_only`, with a reason. New Plan_Objects preselect every `selectable` field except `Id` (R2.4 to R2.6). The same function lists Compared_Fields for comparisons, ignoring `createable` (R15.6).
- `COMPATIBLE[sourceType]` lists target types that accept the value without conversion. Same type is always compatible. `string`, `email`, `phone`, `url`, and `picklist` can go to `string` and `textarea`. Numeric types (`int`, `double`, `currency`, `percent`) can go to each other. A `reference` is compatible only with a target `reference` whose `referenceTo` list shares at least one object with the source's list; two reference fields that point at different objects are `incompatible`, and the reason names both lists. A `reference` never goes to or from another type. Everything else must match exactly.

### Load_Order (`lib/data-migration/graph.ts`)

```ts
type Edge = { from: string /* child object */; field: string; to: string /* parent object */; deferrable: boolean }
type LoadOrderResult =
  | { ok: true; order: string[]; deferred: Edge[]; mapped: Set<string> }
  | { ok: false; cycle: Edge[] }
export function planLoadOrder(objects: string[], edges: Edge[]): LoadOrderResult
```

1. `classifyLookups` makes an edge for each selected `reference` field whose `referenceTo` contains a Plan_Object (R3.1). A field that references several objects (polymorphic, for example `WhatId`) gives one edge per referenced Plan_Object. `deferrable` is true when the target field is nillable and `relationshipOrder` is null, which means it is not master-detail.
2. Tarjan's algorithm finds the strongly connected components. In each component that has more than one node or a self loop, every deferrable edge inside the component is deferred (R3.3).
3. If the non-deferred edges inside a component still contain a cycle, the result is `{ ok: false, cycle }`, with the cycle found by DFS (R3.4).
4. Kahn's topological sort orders the objects. Ties are broken by the Local_User's object order in the plan, so the order is stable (R3.2).
5. `mapped` is the set of objects that any edge points to, deferred or not.

### Transform pipeline (`lib/data-migration/transform.ts`)

For each exported source row of object `S`, `transformRow` runs these steps in order:

1. **Skip.** If the run skips migrated records and `S`'s source id has a valid ID_Map entry, the row is skipped and counted (R11.2, R11.4).
2. **Mask.** Each field with a Masking_Rule gets `applyMask`. Values are truncated to the target field's `length` (R5.2 to R5.7, R5.9).
3. **External_Lookups.** The field's Lookup_Rule map gives a target id. A rule that finds nothing uses its fallback: blank, or fail the row with a reason (R4.5, R4.6).
4. **In_Plan_Lookups.** Non-deferred edges are rewritten through the ID_Map (memory for small objects, the ScratchIndex for large ones). A missing entry gives blank when the field is nillable, and otherwise fails the row (R3.6, R3.7). Deferred edges are blanked, and their source ids are kept for the second pass.
5. **Output.** The output is the CSV row without `Id`, the exact and normalized fingerprints, and a side record `{ sourceId, srcLookups }` written to `pending/<object>.jsonl` in the workspace for pairing and retries. A row that fails here goes to the Error_File with its masked values and its `src:<field>` source ids (key decision 8).

A Retry_Run transforms the rows it reads from Error_Files with the same steps, except masking, because those values are already masked. It resolves In_Plan_Lookups and match-by-field External_Lookups from the `src:<field>` columns.

`applyMask` uses an injected `random: () => number` (`crypto.randomInt` in production), so tests can make it deterministic. Masked email is `masked+${sourceId.toLowerCase()}@example.invalid` (R5.4).

### Pairing (`lib/data-migration/pair.ts`)

```ts
export function createPairer(rows: Iterable<{ sourceId: string; exact: string; normalized: string }>): {
  pair(result: { exact: string; normalized: string }): string | null  // returns a sourceId or null (unmapped)
  remaining(): string[]                                               // source ids never paired
}
```

`exact` and `normalized` each map a fingerprint to a FIFO queue of source ids in file order (R8.7). `pair` takes from the `exact` queue first, then from the `normalized` queue, and removes the taken id from both. Success rows go to the ID_Map and `run_records` (`created` from `sf__Created`) (R8.6, R8.9). Failed and unprocessed rows are paired the same way to name their source ids in the Error_File (R8.10). Source ids still in `remaining()` after all result files are processed are written to the Error_File as "no result returned".

The fingerprint is SHA-256 over `JSON.stringify(values)`, where `values` are the CSV cell strings in header order. Results are read by header name, so differences in column order in Salesforce's result files do not matter.

### Executor (`lib/data-migration/executor.ts`)

- `MigrationExecutor` ticks every second while `shouldTick()` is true (Monitor_Lease holder only). It picks up `pending` runs, advances each run one stage at a time, and writes every transition to storage before running the next CLI command. A restart therefore resumes from the last stored stage.
- A `JobWaiter` keeps one `waitExport` or `waitIngest` call in flight per stored job id. When the call returns `{ done: false }` it calls again. Stored jobs are re-attached on startup (R7.4, R8.5, R15.16).
- The `JobWaiter` retries temporary gateway failures. `isTemporaryGatewayError` is true for a thrown CLI_Runner timeout and for network errors (`ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, `socket hang up`, and similar, in the error name or message). Such a failure is retried up to 3 times in a row (`MAX_TEMPORARY_RETRIES`), after 2 s, 4 s, and 8 s. Any answer from the gateway resets the count. Expired or revoked sessions (`INVALID_SESSION_ID`, `RefreshTokenAuthError`, `invalid_grant`, and similar), a missing CLI, bad output, every other command failure, and a temporary failure after the last retry are final: the job fails with the CLI's message (R7.3, R8.4). The backoff sleep ends early on cancel, and the Monitor_Lease check runs before and after it.
- Exports run up to 3 at a time, bounded by the CLI_Runner's `MAX_CONCURRENT_SF`. Loads run one object at a time in Load_Order. An object's chunks run one after another, so the Bulk API's per-object locking does not cause failures (R7.2, R8.3).
- An export failure fails its step and the run, and no load starts (R7.3).
- A Load_Job that fails as a whole stops the run. This covers a start command that fails and a wait that ends in a final failure. The load step is set to `failed` with the message, no later chunk or object is loaded, every Run_Step that did not run (later loads and all deferred updates) is set to `skipped` with "Not run: an earlier step failed.", and `foldRunStatus` gives `failed`. Row failures do not stop the run: failed and unprocessed rows go to the Error_File, later objects still load, and the run ends `partially_succeeded` (R10.4, R10.5). A job that the CLI reports as finished with failed rows, no processed rows, or a failed or aborted state is a finished job, so its rows count as row failures (see CLI commands).
- Cancel sets `cancel_requested`. The executor starts no new job, waits for the running job's results, and then sets the run to canceled (R10.7).
- The working ID_Map is a ScratchIndex (`index.db`). Entries the run itself wrote are always seeded, so a restart keeps them. Stored entries of other runs are seeded when "Skip migrated records" is on, and always for a Retry_Run and a `copy_missing` run, because their rows point at records that earlier runs loaded or the comparison matched. A seeded entry of another run is used only when its target record is still in the target-id export (R11.2, R11.3).
- A Dry_Run gives every row that would load a placeholder target id (`000000000000000AAA`) in the working ID_Map, so lookups to records of the same run resolve as they would in a real run. The placeholder is never sent to an org and never written to stored `id_map` (R6.1, R6.6).
- At Final_Status, the executor writes the lookup sidecars (see Retry_Runs and lookup sidecars), then keeps `errors/` and `lookups/` and deletes everything else in the workspace, including `export/`, `transformed/`, `pending/`, `results/`, and `index.db` (R13.8). Dry_Runs delete everything and write no sidecar (R6.5).

#### Retry_Runs and lookup sidecars

- `retry` refuses a run that already has a Retry_Run that is active, or finished and not rolled back. It returns `nothing_to_retry` with `rule: 'already_retried'` and a message naming that Retry_Run, so the user retries the newest Retry_Run instead and no row loads twice (R10.6). A Retry_Run counts as rolled back when a succeeded Rollback is a child of it, or a succeeded Rollback that started after it finished is a child of a run it descends from through `parent_run_id` (a Rollback deletes the whole run family).
- At Final_Status, every run of kind `run`, `retry`, or `copy_missing` writes `lookups/<object>.jsonl` for each loaded object. One line `{ sourceId, targetId, fields }` is written per record the run wrote to the ID_Map whose In_Plan_Lookups are still blank in the target org: a lookup whose source id has no target id in the working ID_Map, or a Deferred_Lookup whose deferred_update step did not succeed. `fields` maps each such field to the source id it should point at. The sidecars hold Salesforce ids only, never field values (R5.10). They are kept with `errors/` after Final_Status and deleted by the 30-day retention sweep (R13.8, R13.9). A failure to write them never changes the Final_Status.
- A Retry_Run reads the sidecars of its run family (the root found through `parent_run_id`, and every Retry_Run and copy run below it) in prepare. It adds a deferred_update step for each object whose sidecars list a field that is updateable and nillable in the target. In the deferred stage, those family records join the Retry_Run's own rows in `deferredUpdateSet`, so lookups whose referenced records the retry has now loaded are set (R9.2, R10.6). Fields an update set are removed from the family sidecars, so a later retry does not set them again.
- These family updates add no `run_records`, so a Rollback still deletes exactly the records the family inserted.
- Known limitation: only Retry_Runs fill these lookups. A new Migration_Run that later loads the referenced records does not update records of an earlier run. A lookup that is not updateable or not nillable in the target is never filled this way. A Rollback does not restore the blank value on records the family updated rather than inserted (`created = 0`). After the 30-day sweep deletes the sidecars, the remaining lookups stay blank.

### Statuses and plans (`lib/data-migration/status.ts`)

- `foldRunStatus(steps)`: `failed` when any step has `status = 'failed'`. Otherwise `partially_succeeded` when any step has failed or unprocessed rows. Otherwise `succeeded` (R10.5). Canceled runs are set directly.
- `retrySet(run)`: the union of failed and unprocessed rows in the run's Error_Files, per object (R10.6).
- `deferredUpdateSet(rows, idMap)`: rows with a target id where at least one deferred source id maps (R9.2).
- `rollbackPlan(runs, loadOrder)`: for the run and its Retry_Runs and copy runs, the `run_records` with `created = 1`, grouped per object in reverse Load_Order. Updated records are counted separately and not deleted (R12.2, R12.3). Delete failures with `ENTITY_IS_DELETED` or `INVALID_CROSS_REFERENCE_KEY` count as already deleted (R12.4).

### Comparison (`lib/data-migration/compare.ts`)

- `defaultMatchKey(planObject, idMapCount)` returns the External_Id_Field for upsert, `id_map` when entries exist, and `null` otherwise (R15.4, R15.5).
- Both orgs are exported with `Id`, the key fields, and the Compared_Fields (R15.7). The target uses its own filter when one is given, otherwise the source filter (R15.3).
- The exports are streamed into a ScratchIndex with tables `src(key, id, vals)` and `tgt(key, id, vals)`, indexed on `key`. For `id_map`, the source key is the mapped target id from a temporary `map` table, or `unmapped:<sourceId>`. The target key is its `Id`. For a Composite_Key, the key is `JSON.stringify` of the normalized key values.
- `categorize` runs one query for duplicate keys (`GROUP BY key HAVING COUNT(*) > 1` on each side) (R15.9). It then streams `src FULL OUTER JOIN tgt` on non-duplicate keys, written as two `LEFT JOIN`s with `UNION ALL`. Each key gets exactly one Comparison_Category (R15.8). For matched pairs, `valuesEqual(type, a, b)` compares each Compared_Field after lookup translation (R15.10, R15.11). Differences go to `diff.jsonl`, and counts go to storage.
- `valuesEqual` treats blank and null as equal, trims text, compares numbers as decimals with `Number` (and as strings when they are more than 15 significant digits), and compares date-times as UTC epoch milliseconds.
- `exportComparisonCsv` writes one row per key with category, source id, target id, and the differing field names (R15.13).
- Copy missing (R16): the service checks that `finished_at` is within 24 hours (R16.4). It writes matched Composite_Key and External_Id_Field pairs to `id_map` with `origin = 'comparison'` (R16.3). It then creates a Migration_Run of kind `copy_missing` with `onlySourceIds` per object, taken from the `only_in_source` rows (R16.2). All plan rules and safety checks apply (R16.5).

### Workspace (`lib/data-migration/workspace.ts`)

- Roots are `<dataDir>/migrations` and `<dataDir>/comparisons`. A folder name must match the run or comparison UUID pattern. `assertInWorkspace(p)` resolves real paths and refuses anything outside the root (R13.6, R15.17).
- On Linux and macOS, folders are created with mode `0o700` and files with mode `0o600`. On Windows, the Data_Directory is under the user profile, and no ACL change is made (R13.7).
- The startup sweep (`sweepMigrationRetention`, called from `lib/startup.ts`) deletes Error_Files, lookup sidecars in `lookups/`, and `run_records` older than 30 days (R13.9). It deletes comparison folders older than 7 days and, through `dataComparisons.deleteFinishedBefore(cutoff)`, the `data_comparisons` rows with a final status that finished more than 7 days ago (R15.18). Active comparisons are never deleted. A comparison that a Migration_Run references (`comparison_id` of a `copy_missing` run) keeps its row, so the run's history keeps its link and the foreign key holds. The comparison row delete writes no change feed entry.

### DataMigrationService (`lib/data-migration/service.ts`)

```ts
interface DataMigrationService {
  listPlans(): Promise<PlanSummary[]>
  getPlan(id: string): Promise<MigrationPlan | null>
  savePlan(input: PlanInput): Promise<Result<MigrationPlan>>            // R1.2–1.5, R2, R3.4, R4.7, R5.6
  duplicatePlan(id: string, name: string): Promise<Result<MigrationPlan>>
  deletePlan(id: string): Promise<Result<null>>                        // R1.7, R1.8
  offeredObjects(planOrEnvs): Promise<Result<SObjectSummary[]>>
  describeObject(input): Promise<Result<FieldSelectionView>>
  checkFilter(input): Promise<Result<{ count: number }>>               // R2.9
  loadOrder(planId: string): Promise<Result<LoadOrderView>>            // R3.5
  startDryRun(planId: string, actor: Actor): Promise<Result<MigrationRun>>
  startRun(planId: string, input: { typedLabel?: string; idempotencyKey?: string }, actor: Actor): Promise<Result<MigrationRun>>
  retry(runId: string, typedLabel?: string): Promise<Result<MigrationRun>>
  cancel(runId: string): Promise<Result<MigrationRun>>
  rollbackPreview(runId: string): Promise<Result<RollbackPreview>>     // R12.1
  rollback(runId: string, typedLabel?: string): Promise<Result<MigrationRun>>
  getRun(runId: string): Promise<RunView | null>
  errorFile(runId: string, stepId: string): Promise<Result<{ path: string }>>
  startComparison(input: ComparisonInput, actor: Actor): Promise<Result<DataComparison>>
  getComparison(id: string, page?: Page): Promise<ComparisonView | null>
  exportComparison(id: string): Promise<Result<{ path: string }>>
  copyMissing(comparisonId: string, typedLabel?: string): Promise<Result<MigrationRun>>
}
```

Every `start*`, `retry`, `rollback`, and `copyMissing` call checks these in order. Both Environments must be saved and available (R13.1). A Production_Environment target needs `typedLabel === target.label` for user actors (R13.2, R13.3) and is refused for agent actors (R14.4). No other non-dry run may be pending or running for the target Environment, which the storage index enforces (R13.5). The plan is locked while a run is active (R1.8).

### API routes (`app/api/data/**`)

| Route | Methods |
| --- | --- |
| `/api/data/plans` | GET, POST |
| `/api/data/plans/[id]` | GET, PUT, DELETE |
| `/api/data/plans/[id]/duplicate` | POST |
| `/api/data/plans/[id]/load-order` | GET |
| `/api/data/plans/[id]/dry-run` | POST |
| `/api/data/plans/[id]/runs` | GET, POST |
| `/api/data/objects` | GET `?source=&target=` |
| `/api/data/describe` | GET `?source=&target=&object=` |
| `/api/data/filter-check` | POST |
| `/api/data/runs/[id]` | GET |
| `/api/data/runs/[id]/cancel`, `/retry`, `/rollback` | POST (`/rollback` also GET for the preview) |
| `/api/data/runs/[id]/steps/[stepId]/errors` | GET, streams the CSV with `Content-Disposition: attachment` (R10.3) |
| `/api/data/comparisons` | GET, POST |
| `/api/data/comparisons/[id]` | GET (paged differences) |
| `/api/data/comparisons/[id]/export` | GET |
| `/api/data/comparisons/[id]/copy` | POST |

All routes use `withApiErrors` and the existing Host and Origin guard.

### Data_Migration_Screen

- **Plans tab.** A plan list (R1.1) and a plan editor. The editor has the Environment pickers, an object picker (R2.1), per-object field tables with status chips and reasons (R2.4 to R2.6), a filter box with a "Check" button that shows the count (R2.9), the Operation and External_Id_Field choice (R2.10), Lookup_Rule rows with defaults (R4.1 to R4.4), Masking_Rule rows with suggestions when copying from production to non-production (R5.8), and a Load_Order panel with deferred badges (R3.5).
- **Run panel.** Dry run results (R6.2 to R6.4), a Run button with a typed-label dialog for production targets (R13.2), live Run_Step rows with counts (R10.1), Error_File downloads, and Retry, Cancel, and Rollback buttons with a preview and the updated-records notice (R12.1, R12.3).
- **Compare tab.** Start a comparison from a plan or for one object (R15.1, R15.2), the Match_Key choice (R15.4, R15.5), category counts, a paged list of differences with source and target values (R15.12), CSV export, and "Copy missing records" (R16.1).
- Navigation: a "Data" link next to "Orgs".

### Agent tools (`mcp/tools/data-migration.ts`)

| Tool | Category | Levels needed | Annotations |
| --- | --- | --- | --- |
| `list_migration_plans` | read | `read-only` on each listed plan's source and target; other plans are hidden | `readOnlyHint`, `idempotentHint` |
| `get_migration_plan` | read | `read-only` on source and target | `readOnlyHint`, `idempotentHint` |
| `start_migration_dry_run` | read | `read-only` on source and target | `readOnlyHint`, `openWorldHint` |
| `start_migration_run` | data-nonprod-write | source `read-only`, target `non-production`; production target refused | `openWorldHint` (Idempotency_Key required) |
| `get_migration_run` | read | `read-only` on source and target | `readOnlyHint`, `idempotentHint` |
| `start_data_comparison` | read | `read-only` on source and target | `readOnlyHint`, `openWorldHint` |
| `get_data_comparison` | read | `read-only` on source and target | `readOnlyHint`, `idempotentHint` |

`migrationToolGate(input)` is a pure function. It returns `allow`, `permission_denied`, or `production_migration_ui_only` (R14.2 to R14.4). Tool outputs use zod schemas that contain only ids, labels, object names, field names, counts, statuses, and error messages. `agentRunView`, `agentComparisonView`, and `agentPlanView` in `lib/data-migration/agent-views.ts` build these outputs for both the MCP tools and the Deployment_Assistant tools. They drop Error_File paths (keeping only `hasErrorFile`), comparison differences, SOQL_Filter conditions, and masking replacement values.

Every message an agent gets (step and run messages, Dry_Run problems, excluded-field reasons, and service error messages) passes through `stripValues(message, knownNames)`, which works from an allowlist (R14.6):

1. A message passes unchanged when it is one of OpenDeploy's own constant messages, such as "Not run: an earlier step failed." or "The Load_Job failed.".
2. A message also passes when it fills one of OpenDeploy's message templates and every slot holds only an allowed token. `{name}` slots must hold a name from `knownNames` (the object and field names of the plan or the error). Other slots hold numbers, `source` or `target`, an Environment label, or a login command. A trailing nested message in a template is itself passed through `stripValues`.
3. Any other message, such as a Salesforce row error, is reduced part by part (split at `;` and line breaks) to its leading status code (upper case with at least one underscore, such as `STRING_TOO_LONG`) and the known names it mentions. For example, `FIELD_CUSTOM_VALIDATION_EXCEPTION:Some free text:Field__c` becomes `FIELD_CUSTOM_VALIDATION_EXCEPTION: Field__c`. All other text is dropped, whatever its wording.
4. When nothing is left, the agent gets `WITHHELD_MESSAGE`: "The details of this message were withheld because they can contain record values. The user can read them in OpenDeployer."

`stripValues` is pure and idempotent for the same `knownNames`. The Local_User still sees the full messages on the Data_Migration_Screen. The Deployment_Assistant gets the same seven tools and the same views (R14.1). The catalog snapshot shows that no plan editing, retry, rollback, or copy tool exists (R14.7). Idempotency and audit come from the existing MCP pipeline (R14.5, R14.8).

## Data Models

Schema_Migration 7, `data_migration` (version 6 is `org_lifecycle`, which shipped first):

```sql
CREATE TABLE migration_plans (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('cli', 'sample')),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  name_key TEXT NOT NULL,                       -- lower(trim(name))
  source_env_id TEXT NOT NULL REFERENCES environments(id),
  target_env_id TEXT NOT NULL REFERENCES environments(id),
  plan_json TEXT NOT NULL CHECK (json_valid(plan_json)), -- objects, filters, fields, operations, rules, options
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  CHECK (source_env_id <> target_env_id)
);
CREATE UNIQUE INDEX migration_plans_name ON migration_plans (mode, name_key) WHERE deleted_at IS NULL;

CREATE TABLE migration_runs (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('cli', 'sample')),
  plan_id TEXT NOT NULL REFERENCES migration_plans(id),
  kind TEXT NOT NULL CHECK (kind IN ('dry_run', 'run', 'retry', 'copy_missing', 'rollback')),
  parent_run_id TEXT REFERENCES migration_runs(id),
  comparison_id TEXT REFERENCES data_comparisons(id),
  plan_snapshot_json TEXT NOT NULL CHECK (json_valid(plan_snapshot_json)), -- the plan as it was when the run started
  -- Retry and copy runs: the only source ids to load, per object (R10.6, R16.2)
  only_source_ids_json TEXT CHECK (only_source_ids_json IS NULL OR json_type(only_source_ids_json) = 'object'),
  source_env_id TEXT NOT NULL, target_env_id TEXT NOT NULL,
  source_org_id TEXT NOT NULL, target_org_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'partially_succeeded', 'failed', 'canceled')),
  stage TEXT NOT NULL CHECK (stage IN ('prepare', 'export', 'transform-only', 'load', 'deferred', 'delete', 'finish')),
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  actor TEXT NOT NULL CHECK (actor IN ('user', 'agent')),
  totals_json TEXT CHECK (totals_json IS NULL OR json_valid(totals_json)),
  error_message TEXT,
  started_at TEXT NOT NULL, finished_at TEXT
);
CREATE UNIQUE INDEX migration_runs_one_active_per_target
  ON migration_runs (mode, target_env_id) WHERE status IN ('pending', 'running') AND kind <> 'dry_run';
CREATE INDEX migration_runs_plan ON migration_runs (plan_id, started_at DESC);
CREATE INDEX migration_runs_parent ON migration_runs (parent_run_id) WHERE parent_run_id IS NOT NULL;
CREATE INDEX migration_runs_status ON migration_runs (mode, status);

CREATE TABLE run_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES migration_runs(id),
  seq INTEGER NOT NULL,
  object TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('export', 'load', 'deferred_update', 'delete', 'compare')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'skipped')),
  jobs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(jobs_json) = 'array'),     -- [{ jobId, op, org, chunk, state }]
  counts_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(counts_json) = 'object'), -- exported, skipped, processed, succeeded, failed, unprocessed, unmapped, alreadyDeleted
  error_message TEXT, error_file TEXT,
  UNIQUE (run_id, seq)
);

CREATE TABLE id_map (
  mode TEXT NOT NULL CHECK (mode IN ('cli', 'sample')),
  source_org_id TEXT NOT NULL, target_org_id TEXT NOT NULL,
  object TEXT NOT NULL, source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  run_id TEXT,                                  -- null when origin = 'comparison'
  origin TEXT NOT NULL CHECK (origin IN ('run', 'comparison')),
  created_at TEXT NOT NULL,
  rolled_back_at TEXT,
  PRIMARY KEY (mode, source_org_id, target_org_id, object, source_id),
  CHECK ((origin = 'run') = (run_id IS NOT NULL))
);
CREATE INDEX id_map_target ON id_map (mode, target_org_id, object, target_id);

CREATE TABLE run_records (                       -- Rollback data, kept 30 days
  run_id TEXT NOT NULL REFERENCES migration_runs(id),
  object TEXT NOT NULL, target_id TEXT NOT NULL,
  created INTEGER NOT NULL CHECK (created IN (0, 1)), -- sf__Created
  PRIMARY KEY (run_id, target_id)
);
CREATE INDEX run_records_object ON run_records (run_id, object);

CREATE TABLE data_comparisons (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('cli', 'sample')),
  plan_id TEXT REFERENCES migration_plans(id),
  source_env_id TEXT NOT NULL, target_env_id TEXT NOT NULL,
  spec_json TEXT NOT NULL CHECK (json_valid(spec_json)), -- objects, fields, filters, match keys
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'canceled')),
  stage TEXT NOT NULL CHECK (stage IN ('prepare', 'export-both', 'index', 'categorize', 'finish')),
  jobs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_type(jobs_json) = 'array'),
  counts_json TEXT CHECK (counts_json IS NULL OR json_type(counts_json) = 'object'),
  error_message TEXT,
  actor TEXT NOT NULL CHECK (actor IN ('user', 'agent')),
  started_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX data_comparisons_started ON data_comparisons (mode, started_at DESC);
```

The migration also adds change feed triggers: writes to `migration_runs` and `run_steps` feed `migration_run` (keyed by run id), and writes to `data_comparisons` feed `data_comparison`.

An `id_map` write is an upsert on its primary key. A newer run replaces the target id and clears `rolled_back_at`. The Storage_Interface gains `migrationPlans`, `migrationRuns`, `runSteps`, `idMap` (with streaming `forObject` and batched `putMany`), `runRecords` (with `deleteForRunsFinishedBefore` for the 30-day sweep), and `dataComparisons` (with `deleteFinishedBefore` for the 7-day sweep). These are implemented for SQLite and in memory and covered by the shared contract suite.

`MigrationPlan` (stored in `plan_json`, validated by zod):

```ts
type PlanObject = {
  object: string
  fields: string[]
  filter: { condition: string | null; limit: number | null }
  operation: { kind: 'insert' } | { kind: 'upsert'; externalIdField: string }
  lookupRules: Record<string, LookupRule>     // by field name, External_Lookups only
  maskingRules: Record<string, MaskingRule>   // by field name
}
type LookupRule =
  | { kind: 'match'; matchField: string; fallback: 'blank' | 'fail' }
  | { kind: 'fixed'; targetId: string }
  | { kind: 'blank' }
type MaskingRule = { kind: 'fixed'; value: string } | { kind: 'scramble' } | { kind: 'masked_email' } | { kind: 'blank' }
type RunOptions = { skipMigrated: boolean }   // default true (R11.5)
```

## Error Handling

| Code | When | HTTP |
| --- | --- | --- |
| `invalid_plan_name`, `same_environment`, `invalid_filter`, `invalid_operation`, `invalid_lookup_rule`, `invalid_masking_rule`, `unknown_field`, `unknown_object` | plan validation | 400 |
| `plan_cycle` | a cycle with no deferrable field (names the objects and fields) | 400 |
| `environment_unavailable` | source or target unavailable or removed | 409 |
| `confirmation_mismatch` | production typed label differs | 400 |
| `target_busy` | another run for the target Environment (names it) | 409 |
| `plan_locked` | edit or delete during an active run | 409 |
| `rollback_expired`, `comparison_stale` | retention or 24 h freshness passed | 410 |
| `nothing_to_retry`, `nothing_to_copy` | empty retry or copy set; `nothing_to_retry` with `rule: 'already_retried'` when the run already has a Retry_Run that is active, or finished and not rolled back (names that Retry_Run) | 409 |
| `production_migration_ui_only` | agent asks for a production target | MCP Error_Code |
| `cli_error` | any CliError, redacted | 502 (`not_installed`: 503) |

Row-level failures are not route errors. They are counted on the Run_Step and written to its Error_File. A Load_Job that fails as a whole fails its step and stops the run (see Executor). An unexpected exception in the executor fails the current step with the message, and the run status is then folded as usual. Agents get every message through `stripValues` (see Agent tools).

## Testing Strategy

- **Property tests** with `fast-check` 4 on `vitest` 5, at least 100 runs each. Files are named `*.property.test.ts` and tagged `Feature: bulk-data-migration, Property N: <title>`. There is one test per property below.
- **Example tests**: parsers for `sobject describe`, `sobject list`, export and ingest start and resume output, `bulk results` files, and the "wait expired" error, all from recorded fixtures. Also tested: Lookup_Rule defaults (R4.2 to R4.4), masking rule validation (R5.1, R5.6), Operation validation (R2.10, R2.11), Dry_Run with a spy gateway showing no ingest calls (R6.1, R6.6), executor stage order with a fake gateway (R7.2, R7.3, R8.3, R9.1, R10.4, R10.7), a failed load step stopping later loads, JobWaiter retries of temporary failures with an injected sleep (R7.3, R8.4), Retry_Runs filling family lookups from the sidecars (R9.2, R10.6), the second-retry refusal (R10.6), and retention and freshness edge cases, including the comparison row sweep (R12.7, R15.18, R16.4).
- **Storage contract tests** for all new tables in both implementations, including the name index, one active run per target, and the `id_map` upsert.
- **Route tests** in sample mode for every route and error code, the Host and Origin guard on Error_File downloads (R10.3), and plan locking (R1.8).
- **Component tests** for the plan editor, Load_Order panel, dry run report, run panel, typed-label dialog, rollback preview, and comparison views.
- **Integration (sample mode)**: a full run of Account, Contact, Opportunity, and a self-referencing Account.ParentId plan with shuffled results. A retry after injected row failures. A rerun with skip. A rollback. Restarting the executor mid-load (R7.4, R8.5). A comparison followed by copy missing (R16.2, R16.5).
- **Scale test** (integration config, not in the default run): a generated 2,000,000-row CSV per side through the ScratchIndex comparison, with heap usage asserted under 512 MB (R15.15).
- **Smoke**: the sample module graph does not load `child_process` (R17.1). The MCP catalog snapshot (R14.1, R14.7). Every gateway call goes through `runSf` (R13.12).

## Correctness Properties

### Property 1: Plan name validation

*For all* strings `n` and lists of other plan names `E`, `validatePlanName(n, E)` accepts `n` if and only if `trim(n)` has 1 to 80 characters and no element of `E` equals it ignoring case and surrounding spaces.

**Validates: Requirements 1.3**

### Property 2: Plan serialization round trip

*For all* generated valid `MigrationPlan` values, `parsePlan(serializePlan(p))` equals `p`, and the stored plan read back from either storage implementation equals the plan that was saved.

**Validates: Requirements 1.5**

### Property 3: Offered objects

*For all* pairs of generated object lists, `offeredObjects(src, tgt)` contains a name if and only if it is in both lists, queryable in the source, createable in the target, not in the fixed exclusion list, and not ending in an excluded suffix.

**Validates: Requirements 2.1, 2.2**

### Property 4: Field selection

*For all* pairs of generated Field_Describes, each field name in either describe gets exactly one `fieldSelection` status. The status is `selectable` if and only if the field is in both, createable in the target, and the types are compatible: for non-reference types, `COMPATIBLE[srcType]` contains the target type; for reference fields, both fields are `reference` and their `referenceTo` lists share at least one object. The preselected fields are exactly the `selectable` fields other than `Id`. Compared_Fields are the fields in both with compatible types, regardless of `createable`.

**Validates: Requirements 2.4, 2.5, 2.6, 15.6**

### Property 5: SOQL filter guard and query building

*For all* conditions generated from a safe grammar (comparisons, `AND`, `OR`, `NOT`, `IN` lists, `LIKE`, parentheses, and quoted strings that may contain any forbidden keyword or `;`), `checkSoqlFilter` accepts. *For all* such conditions with a forbidden keyword, `;`, an unbalanced parenthesis, or an unterminated string inserted outside quotes, it rejects. For every accepted condition, `buildExportQuery` returns `SELECT Id, <fields> FROM <Object> WHERE (<condition>)` with an optional ` LIMIT n`. It refuses any object or field name that is not in the given describe.

**Validates: Requirements 2.7, 2.8, 13.10, 13.11**

### Property 6: Load_Order and deferral

*For all* generated plans (objects, In_Plan_Lookup edges including self loops and multi-object cycles, and random deferrable flags), `planLoadOrder` either returns an order or a cycle. An order contains each object once and places every object after the targets of its non-deferred edges. Every deferred edge is deferrable and lies on a cycle of the original graph, and the non-deferred edges form an acyclic graph. The result is a rejection if and only if the non-deferrable edges alone contain a cycle, and the returned cycle consists of such edges.

**Validates: Requirements 3.1, 3.2, 3.3, 3.4**

### Property 7: In_Plan_Lookup rewrite

*For all* rows, edge sets, nillable flags, and ID_Maps, `transformRow` sets each non-deferred In_Plan_Lookup to `idMap(value)` when present. Otherwise it leaves the field blank when it is nillable, and otherwise marks the row failed with the "not migrated" reason. Each Deferred_Lookup is blank in the output and its source id is kept in `srcLookups`.

**Validates: Requirements 3.6, 3.7**

### Property 8: Match-by-field Lookup_Rule

*For all* generated source and target record sets with match field values, `buildMatchMap` maps a source id to a target id if and only if exactly one target record has an equal match value. Source ids with zero or several target matches get the rule's fallback, and the counts of affected rows equal the number of such source ids referenced by rows.

**Validates: Requirements 4.5, 4.6**

### Property 9: Masking strategies

*For all* strings `v`, source ids `s`, and lengths `L ≥ 1`: `scramble` returns a string of the same length (before truncation) where each letter keeps its case, each digit stays a digit, and every other character is unchanged. `masked_email` returns `masked+${s.toLowerCase()}@example.invalid` for non-blank `v`. `fixed` returns its value for non-blank `v`. `blank` returns the empty string. Every result has at most `L` characters.

**Validates: Requirements 5.2, 5.3, 5.4, 5.5, 5.7**

### Property 10: No unmasked values leak

*For all* rows and Masking_Rules where the original value of a masked field differs from its masked value, the original value does not appear in the transformed CSV, the fingerprint input, the Error_File rows, or the captured log lines for that row. The fingerprint is computed over the masked values.

**Validates: Requirements 5.9, 5.10**

### Property 11: CSV round trip

*For all* generated tables of strings (including commas, quotes, CR, LF, CRLF, leading and trailing spaces, empty strings, and non-ASCII characters), writing with `CsvWriter` and reading with `CsvReader` returns the same header and rows. Reading a valid RFC 4180 file and writing it again gives a file that reads back to the same rows.

**Validates: Requirements 8.1**

### Property 12: Chunking

*For all* generated row sets and byte limits, `chunkRows` returns chunks that each start with the header and are at most the limit in UTF-8 bytes. Concatenating the chunks' data rows in order gives the input rows in order. A single row larger than the limit is reported as an error rather than split.

**Validates: Requirements 8.2**

### Property 13: Result pairing

*For all* multisets of source rows (with repeated fingerprints), any split of their values into success, failed, and unprocessed result rows, any permutation of each result file, and any set of extra result rows: every result row whose values equal an unpaired source row's values is paired with a source row that has the same fingerprint. Each source row is paired at most once. The rows that cannot be paired are exactly the extra rows, which are counted as unmapped. Success pairs record `sf__Created` for Rollback.

**Validates: Requirements 8.6, 8.7, 8.8, 8.9, 8.10**

### Property 14: Deferred update set

*For all* loaded rows with deferred source ids and ID_Maps, `deferredUpdateSet` contains a row if and only if the row has a target id and at least one of its deferred source ids has a target id. Each included row's update sets exactly the deferred fields whose source ids map.

**Validates: Requirements 9.2**

### Property 15: Run status fold

*For all* generated lists of Run_Step outcomes, `foldRunStatus` returns `failed` exactly when some step failed to run. Otherwise it returns `partially_succeeded` exactly when some step has failed or unprocessed rows. Otherwise it returns `succeeded`.

**Validates: Requirements 10.5**

### Property 16: Retry set

*For all* finished runs with generated Error_File rows, `retrySet` contains exactly the failed and unprocessed rows per object, each once. The retried rows' In_Plan_Lookups are rewritten from their `src:<field>` source ids through the current ID_Map.

**Validates: Requirements 10.6**

### Property 17: Skip migrated records

*For all* source rows, ID_Map entries (some rolled back, some for other org pairs or objects), and sets of existing target ids, with skip on, the skipped rows are exactly those whose source id has an entry for the same source org, target org, and object that is not rolled back and whose target id exists. The skipped rows' entries are available for lookup rewriting. With skip off, no row is skipped.

**Validates: Requirements 11.2, 11.3, 11.4**

### Property 18: Rollback plan

*For all* run families (a run with its Retry_Runs and copy runs) with generated `run_records` and Load_Orders, `rollbackPlan` deletes exactly the records with `created = 1`, grouped by object in reverse Load_Order, and never includes a record with `created = 0`. In the delete results, failures with `ENTITY_IS_DELETED` or `INVALID_CROSS_REFERENCE_KEY` are counted as already deleted and others as failed.

**Validates: Requirements 12.2, 12.3, 12.4**

### Property 19: Read-only orgs

*For all* generated plans executed against a recording fake gateway, every call to the source org during a Migration_Run is a describe, count, user lookup, or export. Every call to either org during a Dry_Run or Data_Comparison is one of those kinds, and no ingest call is made.

**Validates: Requirements 6.6, 13.4, 15.14**

### Property 20: Workspace containment

*For all* generated path segments (including `..`, absolute paths, drive letters, and symlinks created in a temporary folder), `assertInWorkspace` accepts a path if and only if its resolved real path is inside the given run or comparison folder under its root. Workspace names that do not match the UUID pattern are refused.

**Validates: Requirements 13.6, 15.17**

### Property 21: Agent migration gate

*For all* combinations of source level, target level, target org type, and tool, `migrationToolGate` allows read tools, Dry_Runs, and comparisons if and only if both levels are at least `read-only`. It allows `start_migration_run` if and only if the source level is at least `read-only`, the target level is at least `non-production`, and the target is not a Production_Environment. A production target returns `production_migration_ui_only` and never creates an approval request.

**Validates: Requirements 14.2, 14.3, 14.4**

### Property 22: Agent outputs carry no field values

*For all* generated runs, steps, comparisons, and plans whose record values are random marker strings, `agentRunView`, `agentComparisonView`, and `agentPlanView` return none of the markers. Markers are placed wherever record values can reach these objects: error messages in any wording (Salesforce shapes, custom validation free text, and text with no status code, in any case, quoted or not, around `:`, `;`, and line breaks), nested messages inside OpenDeploy templates, Dry_Run problems and excluded-field reasons, plan filter conditions and fixed masking values, Error_File paths, and comparison filters, keys, and differences. Every message in the output is an allowlisted constant, a filled template whose `{name}` slots hold known names, a list of status codes and known names, or `WITHHELD_MESSAGE`.

**Validates: Requirements 14.6**

### Property 23: Comparison matches a reference model

*For all* generated source and target record sets (with duplicate keys, missing keys, and lookup fields), Match_Keys (ID_Map, External_Id_Field, or Composite_Key), and ID_Maps, the ScratchIndex categorization gives the same category counts and the same per-key categories as a naive in-memory reference implementation. Every key is in exactly one category, duplicate keys are never compared, and lookup fields with untranslatable source ids are marked not comparable.

**Validates: Requirements 15.8, 15.9, 15.10**

### Property 24: Value equality

*For all* field types and generated values, `valuesEqual` is reflexive and symmetric. It treats blank and null as equal, text values that differ only in surrounding whitespace as equal, numeric strings with the same decimal value as equal, and date-time strings with the same UTC instant as equal. Values outside these cases are equal only when their strings are equal.

**Validates: Requirements 15.11**

### Property 25: Copy missing selection

*For all* finished comparisons, the copy run's `onlySourceIds` per object equals the set of source ids in the only in source category. The ID_Map gains exactly the matched Composite_Key and External_Id_Field pairs with `origin = 'comparison'`, and no row in another category is loaded.

**Validates: Requirements 16.2, 16.3**

### Property 26: Sample results arrive out of order

*For all* sample ingest jobs with at least two rows, the sample gateway's result rows are a permutation of the rows sent, each with its echoed values, and their order differs from the order sent.

**Validates: Requirements 17.2**

### Property 27: Mode isolation

*For all* plans, runs, comparisons, and ID_Map entries written in both `cli` and `sample` modes, every list and get in mode `m` returns all of the records written in mode `m` and no others.

**Validates: Requirements 17.4**

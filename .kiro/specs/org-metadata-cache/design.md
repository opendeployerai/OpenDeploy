# Design Document: Org Metadata Cache

## Overview

OpenDeployer reads org details through the Salesforce CLI each time a screen loads and keeps the results in memory for 30 seconds to 10 minutes. This design adds a Detail_Store in the Local_Database, one service that every part of the app reads org details through, a two-class CLI scheduler, a one-call object list, and a shared way for screens to show stored data, refresh status, and retry status.

Key decisions:

1. **One table, typed payloads.** All Org_Details go into one `org_details` table keyed by `(mode, kind, scope, key)`. Each kind has a codec (encode, decode, and a schema check), so adding a kind needs no migration. Org_Details are small JSON documents; the largest, an Object_Describe of a big object, is about 150 KB.
2. **Stale while refresh.** `getDetail` returns a fresh Stored_Copy at once, returns a stale one at once and starts a Background_Refresh, and reads from the org only when there is no copy. `refresh: true` always reads. This replaces each module's own in-memory cache.
3. **Single flight across processes.** In one process, concurrent reads of the same key share one promise. Across the web app and the MCP server, a `refreshing_until` lease column in the same row stops both from running the same read; the second process returns the Stored_Copy and does not wait.
4. **Live reads where a change follows.** Run prepare stages, validations, and deployments call with `refresh: true`. A stored copy is never the last check before an org changes (R5).
5. **Describe global in one call.** The Object_List comes from `sf api request rest /services/data/v{api}/sobjects`, one call per org, which returned 1,242 objects in 5 s in testing. `sf sobject describe` runs only when a plan needs an object's fields. If the installed CLI lacks `api request rest`, the gateway falls back to the existing per-object describes.
6. **Reserved interactive slot.** The CLI_Runner keeps its limit of 3 processes, but batch commands may hold at most 2. Interactive commands wait in their own queue, which is served first, and their timeout starts when the process starts.
7. **Screen state as a pure function.** A `detailViewState(data, error, isValidating, retryCount)` function decides what a screen shows. Every listed screen uses it through one hook, so a failure with data on screen never replaces the data with an error.

## Architecture

```mermaid
flowchart TD
  subgraph UI[Screens]
    D[Dashboard pipeline]
    E[Environment settings]
    N[New-deployment dialog]
    C[Change selection]
    O[Orgs screen]
    M[Data plan editor]
  end
  UI -->|GET ?refresh=1| R[API routes]
  MCP[MCP tools] --> S
  R --> S[OrgDetailService]
  S -->|read and write| T[(org_details table)]
  S -->|loader| G1[Salesforce gateway]
  S -->|loader| G2[Org lifecycle gateway]
  S -->|loader| G3[Data gateway]
  G1 & G2 & G3 --> CR[CLI_Runner scheduler]
  CR -->|interactive queue| SF[sf processes, max 3]
  CR -->|batch queue, max 2| SF
  X[Deployments, scratch orgs, sandboxes, logins] -->|invalidate / refresh| S
```

Request flow for `getDetail(kind, scope, key, { refresh })`:

```mermaid
sequenceDiagram
  participant Caller
  participant Service as OrgDetailService
  participant Store as org_details
  participant Loader
  Caller->>Service: getDetail(kind, key)
  Service->>Store: read row
  alt fresh and not refresh
    Service-->>Caller: copy, readAt, stale=false
  else stale and not refresh
    Service-->>Caller: copy, readAt, stale=true, refreshing=true
    Service->>Store: take lease
    Service->>Loader: load (background)
    Loader-->>Service: value
    Service->>Store: write value, readAt, clear lease
  else missing or refresh
    Service->>Store: take lease (or join running read)
    Service->>Loader: load
    alt success
      Service->>Store: write value, readAt
      Service-->>Caller: value, readAt
    else failure
      Service->>Store: clear lease, keep row
      Service-->>Caller: error, with stored copy if any
    end
  end
```

## Components and Interfaces

### Detail kinds and freshness

`lib/org-details/kinds.ts`:

```ts
export type DetailKind =
  | 'org_list' | 'object_list' | 'object_describe' | 'namespace_context'
  | 'tracking_support' | 'change_listing' | 'dev_hub_quota'
  | 'scratch_org_list' | 'sandbox_list'

/** Freshness_Limits in milliseconds (R2.5). */
export const FRESHNESS_MS: Record<DetailKind, number> = {
  org_list: 5 * MINUTE,
  object_list: DAY,
  object_describe: DAY,
  namespace_context: DAY,
  tracking_support: 7 * DAY,
  change_listing: 5 * MINUTE,
  dev_hub_quota: 5 * MINUTE,
  scratch_org_list: 5 * MINUTE,
  sandbox_list: 15 * MINUTE,
}
```

Key rules (R1.2):

| Kind | `scope` | `key` |
| --- | --- | --- |
| `org_list` | `''` | `''` |
| `object_list`, `namespace_context`, `tracking_support`, `dev_hub_quota`, `scratch_org_list`, `sandbox_list` | org username | `''` |
| `object_describe` | org username | object API name |
| `change_listing` | org username | change window in days, as a decimal string |

The scope is always the **username**, never an alias, so an alias and its username share one copy. `resolveUsername(target)` maps an alias through the Org_List Stored_Copy and refreshes it once when the alias is unknown (R8.4).

Each kind has a codec:

```ts
interface DetailCodec<T> {
  kind: DetailKind
  /** zod schema of the stored payload; a row that fails it is treated as missing. */
  schema: z.ZodType<T>
  /** Removes anything that must not be stored (R1.6). Pure. */
  sanitize(value: T): T
}
```

`org_list.sanitize` keeps only the fields `AuthorizedOrg` already exposes (username, alias, org id, instance URL, type flags, connected status, Dev Hub fields). `sf org list` output also has `accessToken`; the parser already drops it, and the codec's schema rejects any extra key, so a future parser change cannot store it.

### OrgDetailService

`lib/org-details/service.ts`:

```ts
export interface DetailEnvelope<T> {
  value: T
  readAt: string           // ISO 8601 Read_Time (R2.4)
  stale: boolean           // older than its Freshness_Limit
  refreshing: boolean      // a read is running for this key
  refreshError?: { kind: CliErrorKind; message: string } // last failed read, if newer than readAt
}

export interface GetOptions {
  /** Read from the org regardless of the copy's age (Refresh, R3.6, R5). */
  refresh?: boolean
}

export interface OrgDetailService {
  get<T>(kind: DetailKind, scope: string, key: string, load: () => Promise<T>, options?: GetOptions): Promise<DetailEnvelope<T>>
  peek<T>(kind: DetailKind, scope: string, key: string): Promise<DetailEnvelope<T> | null>
  /** Marks copies stale without deleting them (R9). */
  invalidate(kind: DetailKind, scope: string, key?: string): Promise<void>
  /** Updates one cached object's flags in an Object_List (R4.5). */
  mergeObjectFlags(username: string, summary: SObjectSummary): Promise<void>
}
```

Behaviour of `get`:

| Stored row | `refresh` | Result | Loader |
| --- | --- | --- | --- |
| fresh | false | the copy, `stale: false` | not called (R2.1) |
| stale | false | the copy, `stale: true`, `refreshing: true` | started in the background (R2.2) |
| missing | any | the loaded value | awaited (R2.3) |
| any | true | the loaded value | awaited (R3.6) |

- **Failure.** When an awaited load fails and a copy exists, `get` throws a `DetailReadError` that carries the copy envelope, so routes can return the copy with a `refreshError` and HTTP 200. With no copy it throws the gateway error as today. The row is not changed except its `last_error` columns (R1.3).
- **Single flight (R2.6).** An in-process `Map<string, Promise>` keyed by `mode|kind|scope|key` joins concurrent calls. Before loading, the service sets `refreshing_until = now + loaderTimeout` with a conditional `UPDATE … WHERE refreshing_until IS NULL OR refreshing_until < now`. If another process holds the lease, a background refresh is skipped and an awaited read polls the row every 250 ms until the lease clears or 60 s pass, then loads itself.
- **Background errors** are stored in `last_error_*` and never thrown or logged with org data.
- **Purge (R1.7).** Writing an `org_list` row deletes every row of the same mode whose `scope` is not a username in the new list. `org_list` itself has scope `''` and is kept.
- **Mode (R1.8).** `mode` comes from `config.orgSource` at call time and is part of every key.

### Storage

`lib/storage/types.ts` gains:

```ts
export interface OrgDetailRow {
  mode: OrgSourceMode
  kind: DetailKind
  scope: string
  key: string
  payload: string          // JSON from the codec
  readAt: string
  staleAt: string | null   // set by invalidate; a row is stale when now >= min(readAt + limit, staleAt)
  refreshingUntil: string | null
  lastErrorAt: string | null
  lastErrorKind: string | null
  lastErrorMessage: string | null
}

export interface OrgDetailStore {
  get(mode, kind, scope, key): Promise<OrgDetailRow | null>
  put(row: Omit<OrgDetailRow, 'refreshingUntil' | 'lastError…'>): Promise<void>  // clears lease and error
  takeLease(mode, kind, scope, key, until: string, now: string): Promise<boolean>
  releaseLease(mode, kind, scope, key, error?: { kind; message; at }): Promise<void>
  markStale(mode, kind, scope, key: string | null, at: string): Promise<number>
  deleteScopesNotIn(mode, usernames: string[]): Promise<number>
}
```

Implemented in `lib/storage/sqlite/org-details.ts` and `lib/storage/memory-org-details.ts`, with shared contract tests, following the data migration storage pattern.

### CLI_Runner scheduler

`lib/salesforce/cli-runner.ts`:

```ts
export type CommandClass = 'interactive' | 'batch'
export type CliCommand = {
  args: string[]
  timeoutMs: number
  class: CommandClass            // required (R6.1)
  signal?: AbortSignal
  /** Interactive only: fail with `busy` after waiting this long for a slot. Default 30 s (R6.5). */
  queueTimeoutMs?: number
}
export const MAX_CONCURRENT_SF = 3          // unchanged (R6.6)
export const MAX_BATCH_SF = 2               // one slot kept for interactive commands (R6.2)
```

Scheduling rules, implemented as a small pure state machine `nextToStart(state)` plus the side effects around it:

1. A process may start only when `running < MAX_CONCURRENT_SF`.
2. A batch command may start only when `runningBatch < MAX_BATCH_SF`.
3. When a slot frees, waiting interactive commands start first, then batch commands (R6.3).
4. An interactive command that waits longer than `queueTimeoutMs` resolves with `{ kind: 'busy', message: 'The Salesforce CLI is busy with N commands. Try again in a moment.' }` (R6.5). `CliErrorKind` gains `'busy'`.
5. The command timeout timer starts after the process spawns (R6.4). It already does; a test pins it.

Classification (R6.1). `class` is required, so TypeScript finds every call site:

| Interactive | Batch |
| --- | --- |
| `org list`, `org display`, `sobject describe`, `api request rest …/sobjects`, `data query` for counts, users, SourceMember, namespaces, `package installed list`, `org list limits`, sandbox and scratch org queries, `project deploy report` | `org list metadata` (change listing fan-out), `project retrieve start`, `project deploy start`, `project deploy quick`, data export and import start, resume, and `bulk results`, `project generate`, scratch org create and delete, sandbox create, refresh, delete, push, `apex run test` |

`describe` fan-out in the data gateway's fallback path (decision 5) runs as batch, so it can never fill all 3 slots.

### Gateways

All three gateways stop keeping their own org list and describe caches and read through `OrgDetailService`:

- **Salesforce gateway** (`lib/salesforce/cli-gateway.ts`): `listOrgs()` becomes the `org_list` loader. `namespaceContext` and the `untracked` set become `namespace_context` and `tracking_support` details. `listChanges` keeps its own body as the `change_listing` loader; the route-level 60 s cache in `lib/environments` is removed in favour of the service.
- **Org lifecycle gateway** (`lib/orgs/cli-gateway.ts`, `lib/orgs/service.ts`): its `org list` call is replaced by the shared `org_list` detail (R8.1). The 60 s quota cache becomes `dev_hub_quota`; scratch org and sandbox lists become `scratch_org_list` and `sandbox_list`.
- **Data gateway** (`lib/data-migration/cli-data-gateway.ts`): `knownOrg` uses the shared `org_list`. `listObjects` loads `object_list` with describe global. `describe` loads `object_describe`; after each describe it calls `mergeObjectFlags` (R4.5). The 10-minute in-memory maps are removed.

Describe global (R4.1):

```ts
// args: ['api', 'request', 'rest', `/services/data/v${apiVersion}/sobjects`, '--target-org', target]
export function parseDescribeGlobal(raw: unknown): SObjectSummary[]   // name, label, custom, queryable, createable
```

- `apiVersion` is the org's `instanceApiVersion` from the Org_List when the CLI reports it, otherwise `DESCRIBE_GLOBAL_API_VERSION = '62.0'`.
- `sf api request rest` prints the response body, not the usual `--json` envelope. The gateway parses stdout as JSON itself; the CLI_Runner gets a `rawJson: true` option that skips envelope unwrapping. Unparsable output fails with `bad_output` and the CLI's first line (R4.4).
- **Fallback.** If the command fails with a "not a sf command" error, the gateway marks the CLI as lacking it for the process lifetime and uses per-object describes, as batch commands, with the existing parallelism.

`offeredObjects` is unchanged; it receives the same `SObjectSummary[]` from either path (R4.3).

### Live reads before changes (R5)

| Caller | Change |
| --- | --- |
| Run prepare (`run-stages.ts`, `prepareStage`, `prepareRollbackStage`) and comparison prepare (`compare.ts`) | describe with `{ refresh: true }` |
| Deployment and validation start (`lib/deployments` gate, `assertKnownOrg` before `deploy start`) | `org_list` with `{ refresh: true }` |
| Plan save (`service.ts` `savePlan`) | default `get`, so fresh copies are reused and stale ones are read and awaited; `savePlan` passes `awaitStale: true`, a service option that loads a stale copy instead of returning it (R5.4) |

`awaitStale` is added to `GetOptions`: when true, a stale copy is treated like a missing one.

### Invalidation hooks (R8.3, R9)

| Event | Action |
| --- | --- |
| Org login (`sf org login web` finished), logout, scratch org created or deleted, sandbox authorized | `get(org_list, refresh: true)` |
| Deployment succeeded to org U | `invalidate(change_listing, U)`, `invalidate(object_list, U)`, and `invalidate(object_describe, U, name)` for each object in `deployedObjectNames(components)` |
| Scratch org created or deleted under Dev Hub H | `invalidate(dev_hub_quota, H)`, `invalidate(scratch_org_list, H)` |
| Sandbox created, refreshed, or deleted under production P | `invalidate(sandbox_list, P)` |

```ts
/** Object API names whose describe a deployment may change: CustomObject:X, CustomField:X.Y,
 *  ValidationRule:X.Y, RecordType:X.Y, FieldSet:X.Y, ListView:X.Y. Pure. */
export function deployedObjectNames(componentIds: readonly string[]): string[]
```

### API routes

Every route that returns an Org_Detail:

- accepts `?refresh=1` (most already do through `wantsRefresh`);
- returns `{ …data, detail: { readAt, stale, refreshing, refreshError? } }`; for lists the `detail` object sits next to the list;
- on `DetailReadError` with a copy, returns 200 with the copy and `refreshError` instead of 5xx.

Routes: `GET /api/environments`, `/api/environments/[id]/changes`, `/api/orgs`, `/api/orgs/dev-hub`, `/api/orgs/dev-hub/quota`, `/api/orgs/scratch`, `/api/orgs/sandboxes`, `/api/data/objects`, `/api/data/describe`. `/api/data/objects` returns the older `readAt` of the two orgs (R3.1).

### Screen state and controls

`lib/org-details/view-state.ts` (pure, shared by the screens):

```ts
export type DetailView =
  | { kind: 'loading' }
  | { kind: 'ready'; readAt: string; refreshing: boolean }
  | { kind: 'ready-with-warning'; readAt: string; message: string; retrying: boolean }
  | { kind: 'error'; message: string; retrying: boolean }

export function detailViewState(input: {
  hasData: boolean
  readAt: string | null
  refreshing: boolean
  error: string | null          // SWR error or detail.refreshError
  retrying: boolean             // SWR isValidating after an error
}): DetailView
```

Rules: data on screen plus an error gives `ready-with-warning` (R7.1); no data plus an error gives `error` with a Retry control (R7.3); `retrying` shows "Retrying…" (R7.2); a later success with no error gives `ready` (R7.5).

`components/org-detail-status.tsx` renders the `DetailView`: "Read 3 minutes ago" with the exact time in a `title` and `<time dateTime>` (R3.9), a Refresh button that calls `mutate` on the route with `?refresh=1` (R3.6), a spinner while refreshing (R3.7), and the warning text next to the button (R3.8). `formatReadTime(readAt, now)` is pure.

`components/use-org-detail.ts` wraps `useSWR` with `keepPreviousData: true`, exposes `refresh()`, and returns the `DetailView`. These screens move to it (R3.1–3.5, R7.4):

| Screen | File | Control |
| --- | --- | --- |
| Dashboard pipeline | `components/pipeline-board.tsx`, `components/use-environments.ts` | Org_List |
| New-deployment dialog | `components/new-deployment-dialog.tsx` | Org_List |
| Environment settings | `components/environment-settings-screen.tsx` | Org_List |
| Change selection | `components/change-selection-screen.tsx` | Change_Listing |
| Orgs screen | `components/orgs/*` (Dev Hub, scratch orgs, sandboxes sections) | Dev_Hub_Quota, Scratch_Org_List, Sandbox_List |
| Data plan editor | `components/data-migration/plan-editor/*`, `use-plan-editor.ts` | Object_List (picker), Object_Describe (each object card) |

The `refreshInterval` function bug found in the data migration screen (a function passed to SWR's `refreshInterval` is read once) is fixed in the same pass for `deployment-console.tsx`, `deployment-review-screen.tsx`, `orgs/use-orgs-data.ts`, and `sandboxes-section.tsx`, using `usePolledSWR`, because those screens poll the same routes.

### MCP tools (R10)

- `list_environments`, `list_changes`, `get_dev_hub`, and `list_scratch_orgs` add `readAt` and `stale` to their structured output and summary (R10.1).
- `list_environments`, `list_changes`, and `list_scratch_orgs` gain an optional `refresh: boolean` input; `get_dev_hub` keeps `refreshQuota` and also refreshes the Org_List entry for the Dev Hub (R10.2).
- Each of these tools' descriptions gains one sentence: "Results can come from OpenDeployer's stored copy; pass refresh true to read the org again." (R10.3). The catalog snapshot and the README tool table are regenerated with `pnpm docs:mcp`.

### Sample mode (R10.4)

Sample gateways are loaders like the CLI ones. Their results go through the same service with `mode: 'sample'`, so sample screens show Read_Times and Refresh buttons too. The existing no-child-process smoke tests cover the new modules.

## Data Models

Schema_Migration 8, `org_details`:

```sql
create table org_details (
  mode text not null check (mode in ('cli', 'sample')),
  kind text not null,
  scope text not null,
  key text not null,
  payload text not null check (json_valid(payload)),
  read_at text not null,
  stale_at text,
  refreshing_until text,
  last_error_at text,
  last_error_kind text,
  last_error_message text,
  primary key (mode, kind, scope, key)
) without rowid;

create index org_details_scope on org_details (mode, scope);
```

- `kind` is not checked in SQL, so a new kind needs no migration; the service rejects unknown kinds.
- `last_error_message` is passed through `redact()` before it is stored, like every other CLI message.
- Row size: Object_Describe payloads are stored without the describe's unused properties (picklist value lists are kept, since plans use them for validation; `urls`, `childRelationships`, and `supportedScopes` are dropped). Expected total size for one production org with 50 described objects is under 10 MB.
- No change-feed trigger: screens poll routes, and the MCP server reads rows directly.
- Migration 8 creates the table empty. Existing in-memory caches simply stop being used; the first request after upgrade reads from the org once.

## Error Handling

| Situation | Behaviour |
| --- | --- |
| Load fails, copy exists | Route returns 200 with the copy and `refreshError`; the screen shows `ready-with-warning`; row keeps its payload and records `last_error_*` (R1.3, R3.8, R7.1) |
| Load fails, no copy | Route returns the mapped error as today (503 for `not_installed`, 504 for `timeout`, 502 otherwise, 503 for `busy`); the screen shows `error` with Retry (R7.3) |
| Interactive command waits over 30 s | `busy` error naming the running count (R6.5) |
| Stored payload fails its schema (older format, manual edit) | Treated as missing and read again; the bad row is overwritten |
| Lease held by a crashed process | Leases expire at `refreshing_until`, which is at most the loader's timeout plus 30 s |
| Describe global unavailable in the installed CLI | Falls back to per-object describes as batch commands; logged once per process |
| Unknown org alias | One Org_List Refresh, then `UnknownOrgError` as today (R8.4) |

## Testing Strategy

Property-based tests use `fast-check` with vitest, at least 100 runs each, in the existing `*.property.test.ts` style, and each is tagged `Feature: org-metadata-cache, Property N`. The store properties run against both the SQLite and memory implementations through the existing contract harness. Time is injected everywhere, so no test sleeps.

Other tests:

- **Contract tests** (`lib/storage/org-details.contract.test.ts`): put, get, lease, markStale, deleteScopesNotIn on both stores; a reopened SQLite file keeps rows (R1.4).
- **Integration** (`*.integration.test.ts`): the web app and the MCP server share one copy, and three consumers of the Org_List cause one `sf org list` (R1.5, R8.1, R8.2).
- **Examples:** the freshness table (R2.5); describe global uses one command and describes only on demand, with a fake runner (R4.1, R4.2); parser failures (R4.4); live reads in run prepare and deployment start (R5.1–5.4); timeout starts at spawn and the busy failure, with fake timers (R6.4, R6.5); invalidation hooks (R8.3, R9.1, R9.3, R9.4); MCP output and `refresh` inputs (R10.1, R10.2).
- **Components:** each listed screen renders `ready`, `ready-with-warning`, `error`, and refreshing states, and the Refresh button calls the route with `?refresh=1` (R3, R7.4), in the repo's `renderToStaticMarkup` style. `formatReadTime` boundaries (R3.9).
- **Smoke:** every `runSf` call site passes a `class` (enforced by the type; R6.1); the catalog snapshot shows the new descriptions (R10.3); sample-mode modules load no `child_process` (R10.4).

## Correctness Properties

### Property 1: Stored copy round trip and failed reads

*For any* detail kind, key, value, and clock time, after a successful load `get` with no refresh returns that value and its Read_Time; and *for any* failing loader, the stored value and Read_Time stay exactly as they were.

**Validates: Requirements 1.1, 1.3, 2.4**

### Property 2: Key isolation

*For any* two keys `(mode, kind, scope, key)` that differ in at least one part, writing, invalidating, or refreshing one never changes what `get` or `peek` returns for the other; and equal keys always read the same row.

**Validates: Requirements 1.2, 1.8**

### Property 3: Freshness decision

*For any* stored copy age, `refresh` flag, `awaitStale` flag, and Freshness_Limit, the loader is called and awaited exactly when the copy is missing, `refresh` is true, or the copy is stale and `awaitStale` is true; it is started in the background without awaiting exactly when the copy is stale and both flags are false; and it is not called otherwise. After any started load succeeds, the next `get` returns its value.

**Validates: Requirements 2.1, 2.2, 2.3, 2.7, 3.6, 5.4**

### Property 4: Single flight

*For any* number of concurrent `get` calls for the same key while one load is running, the loader runs once and every awaited caller gets the same result; calls for different keys run their own loads.

**Validates: Requirements 2.6**

### Property 5: No secrets are stored

*For any* generated `sf org list` result whose entries carry access tokens, refresh tokens, passwords, or unknown extra fields, the stored Org_List payload contains none of those fields or their values.

**Validates: Requirements 1.6**

### Property 6: Removed orgs are purged

*For any* set of stored rows across usernames and kinds and *any* new Org_List, after the Org_List is written exactly the rows whose scope is `''` or a username in the new list remain, in that mode, and rows of the other mode are untouched.

**Validates: Requirements 1.7**

### Property 7: Describe global offers the same objects

*For any* generated set of org objects with names, labels, and custom, queryable, and createable flags, `offeredObjects` over the summaries parsed from a describe-global response equals `offeredObjects` over the summaries parsed from per-object describe responses of the same objects.

**Validates: Requirements 4.3**

### Property 8: Describe updates the object list

*For any* stored Object_List and *any* describe summary of one object, after `mergeObjectFlags` that object's queryable and createable flags equal the describe's, every other entry is unchanged, and an object not yet in the list is added.

**Validates: Requirements 4.5**

### Property 9: CLI scheduler invariants

*For any* sequence of interactive and batch submissions and completions, at no point do more than 3 commands run or more than 2 batch commands run; and whenever a slot is free for a waiting interactive command, that command starts before any waiting batch command.

**Validates: Requirements 6.2, 6.3, 6.6**

### Property 10: Screen state

*For any* combination of has-data, Read_Time, refreshing, error, and retrying, `detailViewState` returns `error` exactly when there is no data and an error, returns a state with data whenever there is data, shows a warning exactly when there is an error, shows retrying exactly when retrying is true, and returns `ready` with no warning when there is data and no error.

**Validates: Requirements 7.1, 7.2, 7.3, 7.5**

### Property 11: Unknown org refreshes once

*For any* stored Org_List and *any* org name, resolving the name runs no Org_List load when the name is a username or alias in the list, and exactly one Refresh when it is not, after which it resolves or reports the org as unknown.

**Validates: Requirements 8.4**

### Property 12: Deployed objects are marked stale

*For any* list of deployed component ids, `deployedObjectNames` returns exactly the distinct object names of `CustomObject` components and the parent object names of `CustomField`, `ValidationRule`, `RecordType`, `FieldSet`, and `ListView` components, and nothing else.

**Validates: Requirements 9.2**

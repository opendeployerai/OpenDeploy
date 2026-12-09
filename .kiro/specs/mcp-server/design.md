# Design Document: MCP Server

## Overview

This feature lets an AI coding agent run OpenDeploy's deployment process through
the Model Context Protocol. OpenDeploy becomes an MCP server with two
transports: stdio (`opendeploy mcp`, the main path) and Streamable HTTP at
`/mcp` (optional, off by default). Both call the same domain services as the
screens: `lib/environments`, `lib/changes`, `lib/deployments` (service, run
gate, Job_Monitor), `lib/projects`, `lib/git`, and `lib/pipeline`. Nothing in
the web flows changes behaviour. Every new rule applies only to calls that
arrive through the MCP_Server (R27).

Every tool call, on either transport, passes through one dispatch pipeline
(`mcp/pipeline.ts`): access gate, input validation, target authorization, rate
limit, idempotency, execution, redaction, the 64 KB cap, and the audit write.
The sections below follow the flow of a call:

- **Foundations (R1–R9, R27).** SDK and protocol choice, process model, the
  Monitor_Lease and database Project_Lock, Agent_Access resolution,
  Approval_Requests, the HTTP guard and token.
- **The tool surface (R10–R19).** The tool framework, the 46-tool catalog,
  result size and pagination, the Error_Code mapping, Agent_Jobs and
  `wait_for_job`, idempotency, and redaction.
- **Limits, content, and record (R20–R23).** The rate limiter, prompts,
  resources, and the Agent_Activity_Log.
- **UI, setup, sample mode (R5, R24–R26).** Agent access and approvals screens,
  client configuration commands, and the sample-mode flow.
- **Storage, properties, tests (R28).** Migration 4, Correctness Properties,
  and the test inventory.

### State of the code this design builds on

Checked against the workspace when this part was written:

| Module | State | Consequence |
|---|---|---|
| `lib/deployments/{service,run-gate,job-monitor}.ts` | exists | Called directly. `startJobMonitor` is process-global via `globalThis`. |
| `lib/environments/registry.ts`, `lib/changes/finder.ts` | exist | Called directly. |
| `lib/projects/*` (registry, snapshot, retrieve, lock, path) | exist | `lock.ts` is the in-process Project_Lock behind an async interface. |
| `lib/git/*` (runner, repo, refs, vc-mode, redact) | exist | Called through `Git_Runner` only (R9.6). |
| `lib/pipeline/*` (stories, pipelines, promotion-runner, runs) | exist | Promotion approval attaches to `awaiting_confirmation`. |
| `lib/storage/sqlite/migrations.ts` | versions 1 to 3 | This feature adds **migration 4**. |
| `lib/salesforce/redact.ts` | exists | `redact` and `redactText` are reused. The MCP_Token pattern is added. |
| `lib/request-guard.ts`, `proxy.ts` | exist; matcher is `/api/:path*` | Extended for `/mcp` (decision 6). |

Because the LPVC modules exist, project, Git, story, and pipeline tools are
registered unconditionally. Each one still checks at call time that its
service is wired (`getProjectRegistry`, `getPromotionRunner`, and so on) and
returns `not_available` when it is not (R17.5). The check is a function
`serviceAvailable(area)` in `mcp/availability.ts`, so the contract test can
force it off. The same function drives the Workflow_Guide text (R15.7).

### Key decisions

1. **Official TypeScript SDK `@modelcontextprotocol/sdk`, v1 line, pinned at
   `^1.32.2`; protocol revision 2025-11-25, floor 2025-06-18.**
   `npm view @modelcontextprotocol/sdk version` returns 1.32.2 and the `latest`
   dist-tag is 1.32.2 (checked in this run). Its `zod` dependency is
   `^3.25 || ^4.0`, which accepts the `zod@^4.6.7` already in `package.json`,
   so no second copy of zod is installed. A v2 line is documented at
   [ts.sdk.modelcontextprotocol.io/v2](https://ts.sdk.modelcontextprotocol.io/v2/)
   but is not the `latest` tag, so it is not adopted.
   2025-11-25 is the newest revision that the 1.x line speaks
   ([spec](https://modelcontextprotocol.io/specification/2025-11-25)). A later
   revision, 2026-07-28, removes sessions and the initialize handshake
   ([changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog)).
   This design does not target it. Section "SDK and protocol" records the
   consequences and how to migrate.
2. **Tools are dispatched by our own `tools/call` handler, not by
   `registerTool` callbacks.** The SDK's `registerTool` is the documented way
   to register a tool with `inputSchema`, `outputSchema`, and `annotations`
   ([tools docs](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/servers/tools.md)).
   OpenDeploy needs one pipeline around every call: Agent_Access check,
   input validation that yields `invalid_input` with field names (R10.4),
   rate limit, idempotency replay, audit write, redaction, the 64 KB cap, and
   output validation. A `registerTool` callback runs after the SDK's own
   validation, so the SDK would answer bad input with its own message and no
   Error_Code. One `defineTool` catalog feeds `tools/list` and `tools/call`
   through `server.setRequestHandler`, and the same catalog drives the README
   table and the contract tests (R28.2, R28.3). The advertised tool shape is
   the one `registerTool` produces (`name`, `title`, `description`,
   `inputSchema`, `outputSchema`, `annotations`), so clients see no difference.
   Resources and prompts use `McpServer.registerResource` and
   `registerPrompt` ("Prompts and resources").
3. **`opendeploy mcp` is a separate Node process that imports the domain
   services in-process. It does not call the web app over HTTP.** R1.6 requires
   it to work with no Web_App running. An HTTP hop would also need port
   discovery and a second token, and would make the web app the single point
   of failure for agent work. The cost is two processes on one SQLite file,
   which decision 5 handles (lease, database lock, shared sample state).
4. **The stdio entry is built with esbuild into one file,
   `dist/cli/opendeploy.mjs`.** Next.js builds the web app only, and it does
   not emit a standalone CLI. Alternatives: (a) run TypeScript with `tsx` at
   launch, which adds a runtime dependency and about a second of start-up per
   client launch; (b) Node's built-in type stripping, which is not usable
   because `lib/` imports extensionless paths and `@/` aliases; (c) esbuild
   bundle. (c) wins: one file, no runtime dependency beyond Node 24 (the
   `engines` floor), `node:sqlite` stays external automatically with
   `platform: 'node'`, and esbuild reads the `paths` in `tsconfig.json` so the
   `@/lib/...` imports resolve. It adds one devDependency (`esbuild`). The
   `bin` entry `bin/opendeploy.mjs` is a 5-line launcher that imports the
   bundle. MCP code never imports `lib/api/*`, which pulls in `next/server`.
5. **Cross-process safety is carried by the Local_Database, not by memory.**
   WAL plus a 5 s busy timeout (already set in `openDatabase`) lets two
   processes share the file. The Job_Monitor is gated by a lease row. The
   Project_Lock moves to a table with a 60 s expiry. Simulated job
   cancellations in sample mode move to a table.
6. **HTTP uses session mode, in the Web_App, on the Node.js runtime.** Stateless
   mode would be simpler (a fresh transport per request), but it breaks three
   requirements. Elicitation (R8) needs the client's answer to return on the
   same session. Per-session limits (R20.1 to R20.4) need a session identity.
   Resource subscriptions (R22) need a stream that outlives one request. The
   8-session cap (R20.4) bounds the memory cost. When the project moves to the
   2026-07-28 revision, sessions disappear from the protocol and this choice
   is revisited (decision 1).
7. **The agent can never approve.** No tool approves, rejects, or answers an
   Approval_Request (R8.7). Approval is a UI route that passes the Host and
   Origin guard and requires the typed label. The optional elicitation path is
   off by default and is described honestly as weaker (R8.6).
8. **Approvals are bound by value, and re-checked on read.** A stored binding
   is compared with live state every time an approval is read or acted on. Hooks
   on state changes only make the status change sooner. A missed hook can never
   let a stale approval through.
9. **`awaiting_approval` is a derived view status, not a stored status.**
   `deployments.status` and `pipeline_runs.status` keep their `CHECK`
   constraints. The MCP and UI layers compute `awaiting_approval` from a
   pending Approval_Request. SQLite cannot alter a `CHECK`, and rebuilding
   `pipeline_runs` inside the migration transaction would cascade-delete
   `pipeline_run_logs` (`on delete cascade`, and `PRAGMA foreign_keys` cannot
   be changed inside a transaction).


## Architecture

```mermaid
flowchart LR
  subgraph Client["MCP_Client (Claude Code, Cursor, Kiro, VS Code)"]
    A[Agent]
  end
  subgraph P1["Process 1: opendeploy mcp (stdio)"]
    S1[McpServer + tool pipeline]
    L1[LeaseKeeper]
  end
  subgraph P2["Process 2: Next.js Web_App"]
    H["/mcp route handler\n(Streamable HTTP, sessions)"]
    S2[McpServer + tool pipeline]
    UI[Screens and /api routes]
    L2[LeaseKeeper]
  end
  A -- "stdin/stdout (MCP frames only)" --> S1
  A -- "HTTP + Bearer token" --> H --> S2
  S1 & S2 & UI --> D["Domain services\nenvironments, changes, deployments,\nprojects, git, pipeline"]
  D --> DB[("Local_Database\nSQLite, WAL, busy_timeout 5 s")]
  L1 & L2 -- "monitor_lease" --> DB
  D -- "CLI_Runner / Git_Runner" --> EXT["sf CLI, git"]
  UI -- "approve (typed label)" --> AP[ApprovalService]
  S1 & S2 -- "request approval" --> AP
  AP --> DB
```

Both processes hold the full domain layer. Exactly one runs the Job_Monitor at
a time (the lease). Everything the agent and the Local_User see is read from
the Local_Database, so a write in one process shows in the other on its next
read (R4.13).

### Module layout (new and changed)

```
bin/opendeploy.mjs                  launcher: imports dist/cli/opendeploy.mjs
scripts/build-cli.mjs               esbuild bundle (platform node, format esm)
cli/
  main.ts                           argument parsing: mcp | mcp config | mcp install | mcp token rotate
  mcp-config.ts                     client snippets (R5)
mcp/
  server.ts                         createMcpServer({ transport, session })
  stdio.ts                          stdio entry, stdout guard, shutdown
  tool.ts                           defineTool, ToolContext, ToolResult
  pipeline.ts                       the per-call dispatch pipeline
  access/
    levels.ts                       AgentAccessLevel, lowest(), tool categories
    authorize.ts                    authorize(tool, context) and typed denials
    protected-branches.ts           environment-branch guard
    file-allow-list.ts              readable path check
  approvals/
    binding.ts                      Approval_Binding and selection of live values
    service.ts                      ApprovalService (request, approve, reject, sweep)
    elicitation.ts                  optional elicitation flow
  http/
    guard.ts                        checkMcpRequest (pure)
    token.ts                        generate, hash, verify, rotate
    sessions.ts                     session map, limits, idle close
app/mcp/route.ts                    GET, POST, DELETE adapter (Node runtime)
lib/deployments/monitor-lease.ts    LeaseKeeper
lib/projects/lock.ts                (changed) database-backed ProjectLock
lib/salesforce/sample-gateway.ts    (changed) cancellations through a store
lib/salesforce/redact.ts            (changed) MCP_Token pattern
lib/storage/{types,memory}.ts       (changed) new namespaces
lib/storage/sqlite/                 (changed) migration 4 and sqlite namespaces
lib/startup.ts, instrumentation.ts  (changed) start LeaseKeeper instead of startJobMonitor
lib/request-guard.ts, proxy.ts      (changed) /mcp
```

```
mcp/
  tools/
    index.ts                        the catalog: every ToolDefinition in one array
    environments.ts                 list_environments, list_changes
    deployments.ts                  create_deployment ... cancel_deployment, compare, diffs
    projects.ts                     list_projects ... read_project_file
    git.ts                          get_repository_status ... push_branch
    stories.ts                      user story tools
    pipelines.ts                    pipeline and promotion tools
    approvals.ts                    approval, settings, access, guide tools
    jobs.ts                         get_job, wait_for_job, cancel_job
  schema.ts                         zod to JSON Schema, error-shape union, shared field types
  results.ts                        envelope, summary clip, capResult, paginate, cursors
  errors.ts                         toToolError and the Error_Code table
  redact.ts                         redactResult (walks strings and secret keys)
  idempotency.ts                    IdempotencyGate over storage.idempotency
  rate-limit.ts                     SessionLimiter (concurrency slots and sliding window)
  jobs/
    service.ts                      AgentJobService: start, view, wait, cancel, sweeps
    fold.ts                         pure status fold over linked records
  audit.ts                          AuditWriter (truncate, redact, append) and retention sweep
  resources.ts                      resource templates, readers, change detector
  prompts.ts                        the four prompts and the Workflow_Guide text
  availability.ts                   serviceAvailable(area)
  origins.ts                        records which Client_Identity created a deployment, story, promotion
cli/mcp-config.ts                   client snippets and installer (R5)
cli/mcp-install.ts                  backup, merge, own-entry-only write
app/api/agent/**                    settings, access levels, token, sessions, activity (R24, R25)
app/api/approvals/**                list, get, approve, reject (R25)
app/(workspace)/settings/agent/     Agent access screen
app/(workspace)/approvals/          Approvals_Inbox and detail
components/agent-access-screen.tsx, approvals-inbox.tsx, approval-detail.tsx,
  agent-badge.tsx, agent-activity-feed.tsx, approvals-link.tsx
```

## SDK and protocol

**Protocol revision.** The server supports 2025-11-25 and 2025-06-18. The
floor is 2025-06-18 because that revision introduced `outputSchema`,
`structuredContent`, and elicitation, and R1.7 needs all three. The server
passes `supportedProtocolVersions: ['2025-11-25', '2025-06-18']` in the
protocol options. A client that asks for an older revision gets 2025-11-25 in
the `initialize` result and, per the specification's version negotiation, is
expected to disconnect. The stdio entry writes one line to stderr naming the
revision the client asked for. A test pins the option name against the
installed SDK (an implementation task checks that `ProtocolOptions` accepts it
in the pinned version; if it does not, the floor is enforced in
`oninitialized` by closing the transport).

**Resolved (task 1.1):** SDK 1.32.2 has no `supportedProtocolVersions` in
`ProtocolOptions`, and its server echoes any revision in its own
`SUPPORTED_PROTOCOL_VERSIONS` (back to 2024-10-07). The floor is therefore
enforced in `oninitialized`: the transport adapters read the revision the
client requested and close the transport when it is older than 2025-06-18.
`mcp/sdk-protocol.test.ts` pins this behaviour.

**Server construction.** `new McpServer({ name: 'opendeploy', version }, { instructions, capabilities })` with
`capabilities = { tools: { listChanged: false }, resources: { subscribe: true, listChanged: false }, prompts: { listChanged: false }, logging: {} }`.
Declaring `tools` up front lets the tool handlers be installed on
`mcpServer.server` (the low-level `Server`) without calling `registerTool`.
`instructions` states the Org_Data_Source and points to `get_workflow_guide`
(R1.9).

**Tool shape.** Each catalog entry is
`{ name, title, description, inputSchema, outputSchema, annotations }`:

- `inputSchema` and `outputSchema` are `zod` v4 `z.object(...)` schemas. The
  JSON Schema sent in `tools/list` is generated with `z.toJSONSchema(schema,
  { io: 'input' | 'output' })`, which ships with zod 4. A catalog test fails
  if any schema uses a construct that does not convert (`transform`,
  `refine` on the advertised shape, `z.custom`). Rules that need `refine` run
  in the handler after parsing and surface as `invalid_input`.
- `annotations` always carries all four hints (R10.6). The contract test
  derives expected values from the tool's declared side effects.
- A successful result is `{ content: [{ type: 'text', text: summary }],
  structuredContent }`. The text is at most 500 characters (R10.3). A failed
  call is `{ isError: true, content: [text], structuredContent: { errorCode,
  message, nextAction, details? } }` (R17.1). Unknown tool names and malformed
  JSON-RPC stay protocol errors.

**Progress.** A call that carries `_meta.progressToken` can send
`notifications/progress` through the handler's `extra.sendNotification`.
`wait_for_job` uses it at most once per second (R16.6). On HTTP the
notification travels on that request's own stream.

**Resource subscriptions.** The server declares `resources.subscribe`. Each
session keeps the set of subscribed URIs. A change detector in the process
polls the relevant rows every 2 s and calls `sendResourceUpdated` for changed
URIs, which meets the 5 s visibility rule for status changes made by the other
process (R4.13). Detail is in "Resources".

**Elicitation.** `server.server.elicitInput({ message, requestedSchema })` with
a flat object schema holding one string property, `label`. It is called only
when the client declared an `elicitation` capability that includes form mode
(an empty `elicitation: {}` counts as form mode in 2025-06-18; a capability
object with only `url` does not). The call is made inside the tool call that
created the Approval_Request, and it is abandoned after 45 s so the tool call
still returns before the roughly 60 s timeout many clients apply.

**When a client lacks a capability.**

| Missing capability | Behaviour |
|---|---|
| `elicitation` | No elicitation request is sent. The result names the approval screen address (R8.5). |
| Progress token not sent | `wait_for_job` sends no progress notifications. |
| Resource support (client never calls `resources/*`) | Tools return the same data. Resources are an addition, not a requirement. |
| `structuredContent` support (client ignores it) | The 500-character text summary is still returned and carries the key fields: status, next action, and screen address. |
| Protocol 2025-06-18 or newer | Required (floor above). |

**Moving to 2026-07-28 later.** That revision removes `initialize`, the
`Mcp-Session-Id` header, `resources/subscribe`, and server-initiated requests
(elicitation moves to a multi round-trip result,
[changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog)).
The code keeps the three things that change behind seams so the move is
local: the transport adapters (`mcp/stdio.ts`, `app/mcp/route.ts`), the
session map (`mcp/http/sessions.ts`), and `mcp/approvals/elicitation.ts`.
Tool handlers hold no session state, apart from the limiter keyed by
`sessionId`, which "Rate limiter" defines.

Sources: [SDK repository and docs](https://github.com/modelcontextprotocol/typescript-sdk),
[SDK v2 docs (not adopted)](https://ts.sdk.modelcontextprotocol.io/v2/),
[MCP 2025-11-25 specification](https://modelcontextprotocol.io/specification/2025-11-25),
[2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog),
and the npm registry (`npm view @modelcontextprotocol/sdk`). Content from web
sources was rephrased for compliance with licensing restrictions.

## Components and Interfaces

### Process model: stdio entry and CLI (`cli/main.ts`, `mcp/stdio.ts`) (R1, R5)

`package.json` additions:

```json
{
  "bin": { "opendeploy": "bin/opendeploy.mjs" },
  "scripts": {
    "build:cli": "node scripts/build-cli.mjs",
    "opendeploy": "pnpm build:cli && node bin/opendeploy.mjs",
    "build": "next build && pnpm build:cli"
  },
  "dependencies": { "@modelcontextprotocol/sdk": "^1.32.2" },
  "devDependencies": { "esbuild": "^0.25.0" }
}
```

(`pnpm opendeploy` rebuilds first so a checkout never runs a stale bundle. The
`esbuild` range is a placeholder; the implementation task pins the current
release.) No argument-parsing dependency is added. The CLI has four
subcommands, so `cli/main.ts` reads `process.argv` with a small switch and
`node:util` `parseArgs` for flags.

```ts
// cli/main.ts
export type CliCommand =
  | { kind: 'mcp' }
  | { kind: 'mcp-config'; client: McpClientName; http: boolean }
  | { kind: 'mcp-install'; client: McpClientName; http: boolean; yes: boolean }
  | { kind: 'mcp-token-rotate' }
export function parseCli(argv: readonly string[]): CliCommand | { kind: 'usage'; message: string }
export async function main(argv: readonly string[]): Promise<number> // exit code
```

`scripts/build-cli.mjs` calls esbuild with `entryPoints: ['cli/main.ts']`,
`bundle: true`, `platform: 'node'`, `format: 'esm'`, `target: 'node24'`,
`outfile: 'dist/cli/opendeploy.mjs'`, `banner` that defines `require` through
`createRequire` (some CommonJS dependencies of the SDK use it), and
`sourcemap: 'linked'`. `dist/` is added to `.gitignore` if missing.

**stdio start-up (`opendeploy mcp`)**, in order:

1. **Protect stdout.** Before any import runs side effects, replace
   `console.log`, `console.info`, `console.debug`, and `console.warn` with
   functions that write to stderr, and capture the real
   `process.stdout.write` for the SDK transport only. A stray `console.log` in
   a domain module then cannot corrupt a frame (R1.3). A test spawns the
   bundle, triggers a code path that logs, and asserts that every stdout line
   parses as JSON-RPC.
2. **Load config** with `parseConfig(process.env)`, the same variables as the
   Web_App (R1.4). A `ConfigError` prints the named variable on stderr and
   exits 1.
3. **Open storage** through `getStorage()`. It creates the Data_Directory,
   opens in WAL, applies pending migrations, and throws `DatabaseTooNewError`
   when the database is newer. That error prints its message on stderr and
   exits 1 (R1.5). `MigrationFailedError` does the same.
4. **Start the LeaseKeeper** (next section) and the sweeps (approval expiry).
   It does not run the web start-up work that is not agent-related: promotion
   resumption and auto-validate stay with the Web_App, because they are
   long-running background duties that already have an owner. Sample-mode
   seeding runs because the MCP tools need the sample repository to exist
   (`seedSampleGit` is idempotent).
5. **Connect `StdioServerTransport`** to `createMcpServer({ transport: 'stdio' })`.
6. **Shut down** on stdin close, `SIGINT`, or `SIGTERM`: close the transport,
   release the Monitor_Lease, release every Project_Lock this process holds,
   close the database, and exit 0 (R1.10). A second signal during shutdown
   exits at once. Running validations, deployments, and Pipeline_Run steps
   tracked by the Job_Monitor keep running in the org (R16.8); local retrieve
   and comparison jobs get a 10 s grace period and are then canceled (R16.9,
   see "stdio shutdown and local jobs"). Org jobs are
   tracked again by whichever process holds the lease next.

`opendeploy mcp token rotate` opens storage, calls `tokenService.rotate()`, and
prints the new token once on stdout. It is the only CLI command that writes the
token to stdout, and it is not an MCP transport, so the frame rule does not
apply.

### Monitor lease and Job_Monitor start (`lib/deployments/monitor-lease.ts`) (R4.3 to R4.8)

Today `startJobMonitor` keeps one monitor per process on `globalThis`. With two
processes it needs a gate. The monitor code itself does not change, except that
a tick skips its work when the lease is not held (a guard against a long event
loop stall, below).

```ts
export const LEASE_RENEW_MS = 5_000      // R4.5: renew at least this often
export const LEASE_TTL_MS = 15_000       // R4.5: expiry
export const LEASE_CHECK_MS = 5_000      // R4.6: non-owner check period

export type MonitorLeaseRecord = {
  ownerId: string          // random per process start, not the pid
  ownerKind: 'web' | 'mcp-stdio'
  pid: number
  acquiredAt: number       // ms since epoch
  renewedAt: number
  expiresAt: number
}

export interface LeaseKeeper {
  /** Tries to take the lease now, then starts the periodic check. Idempotent. */
  start(): Promise<void>
  /** True while this process owns an unexpired lease (by its own clock). */
  readonly isOwner: boolean
  /** Stops the timer, stops the Job_Monitor if owned, and releases the lease. Idempotent. */
  release(): Promise<void>
}

export type LeaseKeeperDeps = {
  storage?: () => Storage
  ownerKind: 'web' | 'mcp-stdio'
  now?: () => number
  setInterval?: (cb: () => void, ms: number) => unknown
  clearInterval?: (h: unknown) => void
  startMonitor?: () => JobMonitor   // defaults to startJobMonitor
  stopMonitor?: () => void          // defaults to stopJobMonitor
  ownerId?: string                  // defaults to crypto.randomUUID()
}
export function createLeaseKeeper(deps: LeaseKeeperDeps): LeaseKeeper
/** The process-wide keeper, kept on globalThis like the Job_Monitor. */
export function startLeaseKeeper(deps: LeaseKeeperDeps): Promise<LeaseKeeper>
```

The storage side is one atomic statement (SQLite serializes writers, so the
check and the write are one step):

```sql
insert into monitor_lease (id, owner_id, owner_kind, pid, acquired_at, renewed_at, expires_at)
values (1, :owner, :kind, :pid, :now, :now, :now + 15000)
on conflict (id) do update set
  owner_id    = excluded.owner_id,
  owner_kind  = excluded.owner_kind,
  pid         = excluded.pid,
  acquired_at = case when monitor_lease.owner_id = excluded.owner_id
                     then monitor_lease.acquired_at else excluded.acquired_at end,
  renewed_at  = excluded.renewed_at,
  expires_at  = excluded.expires_at
where monitor_lease.owner_id = excluded.owner_id
   or monitor_lease.expires_at <= :now;
-- changes() = 1: this process now owns the lease. changes() = 0: someone else does.
```

The same statement is the acquire, the renew, and the take-over. Release is
`delete from monitor_lease where id = 1 and owner_id = :owner`.

```mermaid
stateDiagram-v2
    [*] --> Standby : process starts
    Standby --> Owner : acquire succeeds\n(no row, or row expired)
    Standby --> Standby : check every 5 s, row unexpired
    Owner --> Owner : renew every 5 s (expiry 15 s)
    Owner --> Standby : renew changes() = 0\n(another process took over)
    Owner --> Standby : own clock says lease lapsed\n(stalled loop): monitor stopped
    Owner --> [*] : normal shutdown\nrelease row, stop monitor
    Standby --> [*] : shutdown
```

```mermaid
sequenceDiagram
    participant W as Web_App (LeaseKeeper)
    participant DB as monitor_lease
    participant M as stdio process (LeaseKeeper)
    W->>DB: upsert (acquire) at t=0
    DB-->>W: changes=1, owner
    W->>W: startJobMonitor()
    M->>DB: upsert at t=1 (acquire)
    DB-->>M: changes=0, standby
    loop every 5 s
        W->>DB: upsert (renew), expires = now + 15 s
        M->>DB: upsert (check)
        DB-->>M: changes=0
    end
    Note over W: Web_App is killed (no release)
    M->>DB: upsert at t >= last renew + 15 s
    DB-->>M: changes=1, owner
    M->>M: startJobMonitor()
```

Rules:

- **Who calls `startJobMonitor`.** Only the LeaseKeeper, on acquiring the lease.
  `lib/startup.ts` step 6 changes from `startJobMonitor()` to
  `startLeaseKeeper({ ownerKind: 'web' })`, and `StartupResult.monitor` becomes
  `lease`. A failure to reach the database still stops the Web_App, as before.
  `opendeploy mcp` calls the same function with `ownerKind: 'mcp-stdio'`. The
  existing `startJobMonitor` stays unchanged for tests.
- **What a non-owner does.** It reads state only: tools and screens call the
  storage namespaces, never `report()` on the gateway for another process's
  jobs. A job it starts is stored with status `running`; the owner's one-second
  tick calls `deployments.listRunning()` and finds it, so tracking begins within
  about 1 s of the write, inside the 20 s bound (R4.8).
- **Take-over latency.** A dead owner's row expires 15 s after its last renew.
  A standby checks every 5 s, so take-over happens within 20 s. Job polling is
  idempotent (`recordProgress`, `finish`, `finishValidation` write the report
  the gateway returns), so a short overlap while an owner is still unwinding
  does no harm.
- **Event-loop stalls.** The keeper records `lastRenewOkAt` from its own clock.
  If `now - lastRenewOkAt >= LEASE_TTL_MS` the keeper treats the lease as lost:
  it calls `stopMonitor()` and demotes itself to standby, then tries a normal
  acquire. `JobMonitor.tick` is wrapped with `if (!lease.isOwner) return`. A
  stalled owner therefore stops writing before a second owner can start.
- **Hot reload.** The keeper is kept on `globalThis` under
  `Symbol.for('opendeploy.leaseKeeper')`, like the monitor, so Next dev reloads
  do not start two keepers in one process. The `ownerId` is created once per
  process.
- **Clocks.** Both processes run on one machine, so `Date.now()` is a shared
  clock. The row stores epoch milliseconds as integers so the comparison is
  numeric.
- **Failures.** A busy or failed database call during renew counts as a missed
  renew. The keeper logs once per minute to stderr or the server log and keeps
  trying.

### Database-backed Project_Lock (`lib/projects/lock.ts`) (R4.9 to R4.11)

The existing interface in `lib/projects/lock.ts` is kept exactly. Its header
comment already reserves this swap. Callers do not change.

```ts
// Unchanged interface (already exported): ProjectLock, ProjectLockHandle, ProjectBusy,
//   AcquireResult, WithLockResult, ProjectLockHolder.
// New: renewal and the database-backed factory.
export const PROJECT_LOCK_TTL_MS = 60_000     // R4.11
export const PROJECT_LOCK_RENEW_MS = 15_000   // a held lock renews well inside the TTL

export type ProjectLockDeps = {
  storage?: () => Storage
  now?: () => number
  ownerId?: string                              // per process, as for the lease
  setInterval?: (cb: () => void, ms: number) => unknown
  clearInterval?: (h: unknown) => void
}
export function createDatabaseProjectLock(deps?: ProjectLockDeps): ProjectLock
// getProjectLock() returns the database-backed lock outside tests.
// createInProcessProjectLock stays exported for unit tests of callers.
```

The interface a replacement must satisfy, restated from the file's header and
tests: `acquire` never waits; a second `acquire` for the same project returns
`{ ok: false, reason: 'project_busy', heldBy }` naming the operation;
`handle.release()` is idempotent and frees only its own holder; `holder()`
returns `null` when free; `withLock` always releases, including when `fn`
throws, and rethrows. The database lock adds two rules: an expired row counts
as free, and a handle renews its row every 15 s while held, so a long retrieve
or merge is never treated as abandoned while its process lives.

Storage statements (`projectLocks` namespace):

```sql
-- acquire: succeeds when no row exists or the row has expired
insert into project_locks (project_id, holder_id, operation, acquired_at, renewed_at, expires_at)
values (:project, :holder, :op, :now, :now, :now + 60000)
on conflict (project_id) do update set
  holder_id = excluded.holder_id, operation = excluded.operation,
  acquired_at = excluded.acquired_at, renewed_at = excluded.renewed_at,
  expires_at = excluded.expires_at
where project_locks.expires_at <= :now;
-- changes() = 0: busy. Read the row to fill `heldBy`.
-- renew:   update project_locks set renewed_at = :now, expires_at = :now + 60000
--          where project_id = :project and holder_id = :holder;
-- release: delete from project_locks where project_id = :project and holder_id = :holder;
```

`holder_id` is unique per handle (`ownerId` plus a counter), so a handle that
outlived its expiry cannot release a later holder's row. On normal shutdown the
process releases every handle it holds (R1.10). A crashed process leaves rows
that expire 60 s after the last renewal (R4.11). The web `project_busy`
screens already use `describeProjectBusy`; they keep working.

### Sample-job state (`lib/salesforce/sample-gateway.ts`) (R4.12)

Sample job ids already encode the start time
(`sample-<kind>-<startedAt>-<components>-<tests>-<suffix>`), so progress is a
pure function of the id and the clock. The only state held in memory is the
`canceled` map. It moves behind a small store:

```ts
export interface SampleCancellationStore {
  get(jobId: string): Promise<number | null>   // canceled-at in ms
  set(jobId: string, canceledAt: number): Promise<void> // first write wins
}
```

`SampleOrgGateway` takes the store in its options; the default implementation
is `storage.sampleJobs`, backed by the `sample_job_cancellations` table. The
gateway's `report` and `cancel` become reads and writes through the store, so
a cancel issued in one process is reported by the other. The in-memory default
used by existing gateway tests stays available (`createMemoryCancellationStore`).

### Access control (`mcp/access/`) (R6, R9)

**Model.** Global `Agent_Access` (boolean, default off) plus one
Agent_Access_Level per Environment and per Local_Project, read from the
database on every call (R6.3).

```ts
export type AgentAccessLevel = 'off' | 'read-only' | 'non-production' | 'full-with-approval'
export const LEVEL_ORDER = ['off', 'read-only', 'non-production', 'full-with-approval'] as const
export function lowest(levels: readonly AgentAccessLevel[]): AgentAccessLevel // empty -> 'full-with-approval'
export function rank(level: AgentAccessLevel): number

export type ToolCategory =
  | 'meta'              // get_workflow_guide, get_agent_access: allowed with Agent_Access off (R6.2)
  | 'read'              // readOnlyHint true
  | 'write-local'       // changes only the Local_Database, project files, or the local Git_Repository
  | 'write-remote'      // pushes to a Remote
  | 'org-nonprod-write' // validate or deploy to a non-production Environment
  | 'org-prod-validate' // Check_Only_Validation against a Production_Environment
  | 'org-prod-write'    // Approval_Gated_Action

export type TargetFacts = {
  environments: { id: string; label: string; orgType: OrgType; level: AgentAccessLevel }[]
  projects: { id: string; label: string; level: AgentAccessLevel }[]
  /** Set when the call touches an Environment_Branch or a Production_Stage. */
  branch?: { name: string; kind: 'environment-branch' | 'promotion-branch' | 'feature-branch' | 'other'; inPromotion: boolean }
  destinationIsProductionStage?: boolean
}

export type AuthorizeContext = {
  settings: { enabled: boolean }
  targets: TargetFacts
  client: ClientIdentity
}

export type Denial =
  | { code: 'not_enabled'; errorCode: 'agent_access_off'; settingsAddress: string }
  | { code: 'not_found'; errorCode: 'not_found'; scope: 'environment' | 'project'; label: string }
  | { code: 'access_denied'; errorCode: 'permission_denied'; scope: 'environment' | 'project'; label: string; level: AgentAccessLevel; needs: AgentAccessLevel }
  | { code: 'protected_branch'; errorCode: 'protected_branch'; branch: string }
export type Decision =
  | { allow: true; effective: AgentAccessLevel; route: 'direct' | 'approval' }
  | { allow: false; denial: Denial }

export function authorize(tool: ToolDescriptor, ctx: AuthorizeContext): Decision
```

`ToolDescriptor` carries `{ name, category, annotations }`. The three names in
the brief map to the requirement codes: `not_enabled` is `agent_access_off`,
`access_denied` is `permission_denied`, and `protected_branch` is itself.
`authorize` is a pure function. A separate `loadTargetFacts(tool, input)` reads
the database and resolves labels; it runs first, so the pure function can be
property-tested.

**Resolution rules** (R6.2 to R6.12):

1. If `Agent_Access` is off and the tool is not `meta`: deny `not_enabled`.
2. If any named Environment or Local_Project has level `off`: deny `not_found`
   (it is omitted from lists and looks absent, R6.7). This applies before any
   other denial so a hidden target is never confirmed by a different error.
3. `effective = lowest(levels of every Environment and Local_Project the call reads or changes)`.
   A call that names no target has `full-with-approval`.
4. The call needs the level in the table below. If `rank(effective) < rank(needs)`:
   deny `access_denied` naming the lowest-level target.
5. Branch guard: if `branch.kind === 'environment-branch'` and the tool is a
   commit, push, merge, or branch switch and `branch.inPromotion` is false:
   deny `protected_branch` (R9.5). The guard runs for every effective level.
6. For `org-prod-write`, an allowed decision has `route: 'approval'`: the
   handler must create an Approval_Request and may not start the work (R6.10).

**Decision table.** Rows are tool categories. Columns are the effective level.
"Org type" is the target Environment's type (or the destination stage's
Environment for a Promotion).

| Tool category | Target org type | `off` | `read-only` | `non-production` | `full-with-approval` |
|---|---|---|---|---|---|
| `meta` | any | allow | allow | allow | allow |
| `read` | any | not_found | allow | allow | allow |
| `write-local` | none or non-production | not_found | access_denied | allow | allow |
| `write-remote` (push) | none | not_found | access_denied | allow | allow |
| `org-nonprod-write` | sandbox, scratch | not_found | access_denied | allow | allow |
| `org-nonprod-write` (`cancel_job` and `cancel_deployment` only) | production (or Production_Stage) | not_found | access_denied | allow | allow, route `direct` (R6.13) |
| `org-prod-validate` | production | not_found | access_denied | access_denied | allow |
| `org-prod-write` | production (or Production_Stage) | not_found | access_denied | access_denied | allow, route `approval` |

`meta` tools skip the Agent_Access switch (R6.2). The `off` column shows what
the caller sees, which is `not_found` once a named target is hidden. A tool
that names no Environment or project (for example `list_environments`) is
filtered, not denied: hidden items are dropped from its result (R6.7).
`non-production` allows a production Check_Only_Validation only through
`full-with-approval` (open question 4, R6.10).

**Protected branches (`mcp/access/protected-branches.ts`).**

```ts
export type BranchClass = 'environment-branch' | 'promotion-branch' | 'feature-branch' | 'other'
/** Environment_Branch names come from the project's pipeline stages; Main_Branch counts as one. */
export async function classifyBranch(projectId: string, branch: string): Promise<BranchClass>
export const BRANCH_GUARDED_TOOLS: ReadonlySet<string> // commit_files, push_branch, pull_branch, switch_branch (and create_branch when it would branch from and then change an Environment_Branch)
```

The guard rejects an agent action on an Environment_Branch (including the
Main_Branch when a pipeline stage uses it) when the action is a commit, push,
merge, or a switch followed by a change. Promotions are not agent actions on
that branch: `PromotionRunner` merges and pushes the Environment_Branch itself
inside its own Project_Lock, and the tool for a promotion only calls the
runner. A story's Feature_Branch and the promotion branch are not protected for
reads. For a project without a pipeline, only the Main_Branch listed in
`ProjectGitSettings` is guarded when any pipeline exists; with no pipeline
there are no Environment_Branches and nothing is guarded. The Git_Runner's own
refusal of history rewriting and work-discarding stays in force underneath
(R9.6).

**File read allow-list (`mcp/access/file-allow-list.ts`).**

```ts
export type PathDecision = { ok: true; absolutePath: string } | { ok: false; reason: 'path_not_allowed' | 'not_found' }
export async function resolveReadablePath(
  project: LocalProject, relativePath: string, deps?: { realpath?: typeof fs.realpath },
): Promise<PathDecision>
```

It reuses `resolveProjectPath` from `lib/projects/path.ts`, which resolves
symlinks and Windows junctions and checks containment against the stored
Project_Root realpath (R9.8). On top of containment, a path is refused when any
segment equals `.git` (case-insensitive, for Windows and macOS file systems)
or when the final segment starts with `.env` (so `.env`, `.env.local`,
`.envrc`) (R9.9). The check runs on the resolved path, so a symlink named
`readme.txt` that points at `.env` is refused too. The tool reads at most 256
KB and marks the file truncated beyond that (paging is in "Result size, truncation, and pagination").

### Production approval (`mcp/approvals/`) (R7, R8)

**Approval_Request record.**

```ts
export type ApprovalKind = 'deployment' | 'promotion'
export type ApprovalStatus =
  | 'pending' | 'approved' | 'consumed'
  | 'rejected' | 'expired' | 'invalidated' | 'canceled' | 'failed_to_start'

export type ApprovalBinding = {
  deploymentId: string
  selectionHash: string          // Deployment.selectionHash (project sources: file-content hash)
  validationId: string           // Deployment.validation.jobId of the successful Check_Only_Validation
  targetEnvironmentId: string
  targetLabel: string            // what the Local_User must type
  testLevel: TestLevel           // RunLocalTests or stronger for production
  promotion?: { projectId: string; promotionId: string; branchCommit: string } // head of the Promotion_Branch
}

export type ApprovalRequest = {
  id: string                     // 'AP' + zero-padded counter, e.g. AP0001
  kind: ApprovalKind
  status: ApprovalStatus
  binding: ApprovalBinding
  bindingHash: string            // sha256 of the canonical JSON of `binding`
  clientIdentity: { name: string; version: string } | null
  agentJobId: string | null
  requestedAt: string            // ISO-8601
  expiresAt: string              // requestedAt + 24 h (R7.3)
  decidedAt: string | null
  approverChannel: 'ui' | 'mcp-elicitation' | null
  failureReasons: string[]       // run gate reasons when failed_to_start (R7.10)
  invalidatedBy: ApprovalInvalidation | null
}
export type ApprovalInvalidation = 'selection' | 'validation' | 'target' | 'test_level' | 'branch_commit' | 'deployment_gone'
```

**State machine.**

```mermaid
stateDiagram-v2
    [*] --> pending : Agent asks (validated, within access)
    pending --> pending : same binding asked again\n(returns the existing record, R7.6)
    pending --> approved : approve(typed label matches,\nbinding still equal, not expired)
    pending --> rejected : Local_User rejects
    pending --> expired : now >= expiresAt (24 h)
    pending --> invalidated : a bound value changed
    pending --> canceled : deployment or promotion canceled
    approved --> consumed : deployment started
    approved --> failed_to_start : run gate refuses (R7.10)
    rejected --> [*]
    expired --> [*]
    invalidated --> [*]
    canceled --> [*]
    consumed --> [*]
    failed_to_start --> [*]
```

`approved` is a short-lived state inside one `approve` call. Only `pending`
requests can move anywhere except `approved`. Final states never change. R7.15
lists `canceled` and "failed to start"; this design adds `consumed` (see
amendments). Statuses are stored as snake_case (`failed_to_start`).

**Service interface.**

```ts
export interface ApprovalService {
  /** Creates a pending request for a validated Approval_Gated_Action, or returns the existing identical one (R7.3, R7.6). */
  request(input: RequestApprovalInput): Promise<RequestApprovalResult>
  /** Reads with lazy re-check: expires and invalidates in place before returning (decision 8). */
  get(id: string): Promise<ApprovalRequest | null>
  list(filter?: { status?: ApprovalStatus[]; deploymentId?: string }): Promise<ApprovalRequest[]>
  /** UI path. Typed label, binding re-check, run gate, start. One transaction up to the start call (R7.7 to R7.10). */
  approve(id: string, typedLabel: string, channel: ApprovalChannel): Promise<ApproveResult>
  reject(id: string): Promise<{ ok: true; request: ApprovalRequest } | { ok: false; reason: 'not_found' | 'not_pending' }>
  /** Hook: re-evaluates every pending request for a deployment. Called from state changes. */
  recheckForDeployment(deploymentId: string): Promise<void>
  /** Marks every pending request past its expiry as expired. Called by the sweep. Returns the count. */
  expireDue(): Promise<number>
}

export type RequestApprovalInput = {
  kind: ApprovalKind
  deploymentId: string
  promotion?: { projectId: string; promotionId: string }
  client: ClientIdentity | null
  agentJobId: string | null
}
export type RequestApprovalResult =
  | { ok: true; request: ApprovalRequest; created: boolean }
  | { ok: false; reason: 'validation_required'; nextAction: 'call validate_deployment' }   // R7.2
  | { ok: false; reason: 'not_found' | 'wrong_status' | 'target_not_production' }

export type ApprovalChannel = { kind: 'ui' } | { kind: 'mcp-elicitation'; client: ClientIdentity }
export type ApproveResult =
  | { ok: true; request: ApprovalRequest; deployment: Deployment; plan: 'deploy' | 'quick' }
  | { ok: false; reason: 'not_found' | 'not_pending' | 'label_mismatch' | 'expired' }
  | { ok: false; reason: 'invalidated'; invalidatedBy: ApprovalInvalidation }
  | { ok: false; reason: 'failed_to_start'; request: ApprovalRequest; gateReasons: string[] }
```

**Binding values and where they come from.** `captureBinding(deploymentId)`
reads live state: the deployment's `selectionHash` (for project sources the hash
that `fileSelectionHash` computes over the files on disk, through the same
`currentHash` path the deployment service uses, so on-disk edits count), the
`validation.jobId` when `validation.status === 'succeeded'` and
`validation.selectionHash` equals the current hash, the target Environment id
and label, the validation's `testLevel` (production requires `RunLocalTests`
or stronger through `selectTestLevel`), and for a promotion the commit id at
the head of the Promotion_Branch (`git rev-parse` through the Git_Runner in the
promotion's worktree). Two bindings are equal when their `bindingHash` values
are equal; the hash is over a fixed key order so it is stable.

**Detecting invalidation on every state change.** Two mechanisms, as in
decision 8:

1. *Authoritative, on read.* `get`, `list`, `approve`, and the Approvals_Inbox
   query call `evaluate(request)`: if the status is `pending` and
   `now >= expiresAt`, set `expired`; else recompute `captureBinding` and, if
   the hash differs from `bindingHash`, set `invalidated` with the first
   changed field in `invalidatedBy`. A deployment that no longer exists gives
   `deployment_gone`. The write is a compare-and-set on `status = 'pending'`.
2. *Eager, on write.* `recheckForDeployment(id)` is called, after the change is
   stored, from `deploymentService.saveSelection`, `validate`, `cancel`, and
   `queue`, from the Job_Monitor when a validation finishes or fails, and from
   `PromotionRunner` when it moves a promotion to `merging`, `conflict`,
   `canceled`, or `failed` or changes the Promotion_Branch head. These call
   sites are one line each and run in whichever process made the change, so
   both transports see the same result. If a hook call is missed, mechanism 1
   still catches the change before any approval is accepted.

**Approval (UI) path, with no window between approval and start.**

```mermaid
sequenceDiagram
    participant UI as Approvals_Inbox (browser)
    participant R as POST /api/approvals/[id]/approve
    participant A as ApprovalService
    participant DB as Local_Database
    participant S as deploymentService.start
    UI->>R: typedLabel (Host + Origin guard applies)
    R->>A: approve(id, typedLabel, ui)
    A->>A: evaluate(): expire / invalidate lazily
    A->>A: typedLabel === binding.targetLabel ? else label_mismatch
    A->>DB: BEGIN IMMEDIATE
    A->>A: captureBinding() equals stored bindingHash ?
    A->>DB: UPDATE status 'approved' WHERE id AND status='pending' AND expires_at > now
    A->>DB: COMMIT
    A->>S: start(deploymentId, { typedLabel, testLevel })
    S->>S: checkRunGate (validation of current hash, RunLocalTests, quick deploy)
    alt gate passes
        S-->>A: ok, plan
        A->>DB: status 'consumed', record approver channel and time on the deployment
    else gate refuses
        S-->>A: gate_failed / target_busy / ...
        A->>DB: status 'failed_to_start', failure_reasons
    end
    A-->>R: ApproveResult
```

The same `typedLabel` is passed to `deploymentService.start`, which already
requires the exact label for a production target (the existing rule behind
R7.7 and `salesforce-cli-integration` R11.5). The approval does not replace the
run gate; it calls it. The gate re-compares the validation with the current
selection hash, so a change between the binding check and the start still
stops the deployment (the gate is the second check, the binding is the first).
A crash after `approved` and before `consumed` leaves an `approved` row. The
sweep resolves rows `approved` for more than 60 s: if the deployment is
`running` or final, set `consumed`; otherwise set `failed_to_start` with the
reason "interrupted before start", and the deployment stays `queued` (R7.10).
`recordApprover` stores the channel and time on the approval row; the
deployment view reads it through `approvals.getByDeployment(deploymentId)`, so
`deployments` gets no new column.

A Promotion approval calls `PromotionRunner.confirm(projectId, promotionId,
typedLabel)` in place of `deploymentService.start`. `confirm` already moves
`awaiting_confirmation` to `deploying` and runs the same gate. A rejection sets
the promotion's run to `failed` with the reason "rejected by the Local_User"
(R7.11) through `PromotionRunner.cancel`-style helper `failRun`, and leaves the
deployment `queued`.

**Optional elicitation approval (`mcp/approvals/elicitation.ts`).**

```ts
export async function tryElicitApproval(args: {
  server: Server                       // SDK low-level server for this session
  request: ApprovalRequest
  settings: { elicitationApproval: boolean }
  capabilities: ClientCapabilities | undefined
  approvals: ApprovalService
  signal: AbortSignal                  // aborted after 45 s or on session close
}): Promise<{ outcome: 'approved' | 'kept_pending' | 'not_offered'; result?: ApproveResult }>
```

Flow, for a call that just created a pending request:

1. If `elicitationApproval` is false or the client declared no form-mode
   `elicitation` capability: return `not_offered`. No request is sent (R8.5).
2. Otherwise call `elicitInput` with a message that states the action, the
   target label, the Environment's org type, the number of components, the
   test level, and the validation result. The message passes through
   `redactText` (R19.4). The `requestedSchema` is one required string,
   `label`.
3. On `action: 'accept'` with a `label` that equals `binding.targetLabel`
   exactly, call `approvals.approve(id, label, { kind: 'mcp-elicitation',
   client })`. The same binding re-check, run gate, and start apply (R8.3).
4. On decline, cancel, abort, timeout, an error, or a mismatched label: return
   `kept_pending`. The request stays pending for the UI (R8.4).

Why the agent cannot approve for the human: no tool, resource, or prompt
accepts a label or a decision, so the only inputs that can approve are (a) a
browser POST that passes the Host and Origin guard, and (b) the answer to the
server-to-client elicitation request. Path (b) is meant for the person using
the client. Some clients auto-answer or let the model answer; OpenDeploy
cannot detect that, which is why the switch is off by default and the setting
screen says so (R8.6). A test with a fake client that always answers with the
label confirms that the path works only while the switch is on, and that
`tools/list` contains no approving tool (R8.7).

**Expiry, enforced lazily and by a sweep.** Every `get` and `list` evaluates
expiry (mechanism 1 above), so an approval older than 24 h can never be
accepted even if no sweep has run. The sweep, `expireDue()`, runs every 60 s
in whichever process holds the Monitor_Lease (it is started and stopped with
the lease, so the work is not done twice), and also once at start-up. It
updates `status = 'expired'` for pending rows with `expires_at <= now`, and
for a promotion approval sets the Pipeline_Run to `failed` with the reason
"approval expired" (the deployment stays queued).

**How `awaiting_approval` appears.** It is a derived view status:

- `DeploymentView.approval: { id, status, expiresAt, address } | null` and
  `DeploymentView.displayStatus`, which is `'awaiting_approval'` when the
  deployment is `queued` and has a `pending` Approval_Request, else the stored
  status. The stored `DeploymentStatus` is unchanged.
- `PipelineRunView.status` is typed `PipelineRunStatus | 'awaiting_approval'`.
  `runs.ts` derives it: the run's stored status is `running` or `blocked`, the
  promotion is in `awaiting_confirmation`, and a pending Approval_Request is
  bound to it. This is the amendment to LPVC R15.2.
- Agent_Jobs report `awaiting_approval` as their status while the request is
  pending (R16.3); the job record is in "Agent_Jobs and `wait_for_job`".
- The board and story status in `status.ts` show the stage as "awaiting
  approval" from the same derived value.

### HTTP transport (`app/mcp/route.ts`, `mcp/http/`) (R2, R3, R20.4)

**Route adapter.** `app/mcp/route.ts` exports `GET`, `POST`, and `DELETE`,
with `export const runtime = 'nodejs'` and `export const dynamic =
'force-dynamic'`. The Node runtime is required: the domain layer uses
`node:sqlite`, `child_process`, and `fs`, none of which exist on the edge
runtime. `instrumentation.ts` already imports startup only under
`NEXT_RUNTIME === 'nodejs'`.

The SDK's classic `StreamableHTTPServerTransport` wants Node
`IncomingMessage` and `ServerResponse` objects, which a Next route handler does
not receive. SDK 1.x ships a web-standard transport,
`WebStandardStreamableHTTPServerTransport`, that exposes
`handleRequest(request: Request): Promise<Response>`, which matches the route
handler signature, and the classic transport is built on it. The adapter is:

```ts
// mcp/http/sessions.ts
export const MAX_HTTP_SESSIONS = 8   // R20.4
export const SESSION_IDLE_MS = 30 * 60_000

export interface HttpSessions {
  /** Handles one request: finds or creates the session, applies limits, delegates to the transport. */
  handle(request: Request): Promise<Response>
  closeAll(reason: string): Promise<void>      // R3.6: within 5 s of http_enabled turning off
  readonly size: number
}
export function getHttpSessions(): HttpSessions   // kept on globalThis (dev reloads)
```

`handle` rules:

- `POST` without `Mcp-Session-Id` and with an `initialize` body: if
  `size >= 8`, answer 429 with `Retry-After` and the `rate_limited` shape of
  "Rate limiter". Otherwise create a transport with `sessionIdGenerator:
  randomUUID`, build `createMcpServer({ transport: 'http' })`, connect them,
  store the pair under the new id in `onsessioninitialized`, and delegate.
- A request with a known `Mcp-Session-Id` is delegated to that session's
  transport. An unknown id gets 404 (the client must re-initialize).
- `DELETE` closes the session and removes it. `transport.onclose` removes it too.
- Sessions idle for 30 min are closed by a timer.
- Response headers add `Cache-Control: no-cache, no-transform` on event
  streams so Next's compression does not buffer them. A test streams a
  progress notification through a real `next start` response to check that it
  arrives before the call ends.
- `DNS rebinding`: the SDK option `enableDnsRebindingProtection` is left off
  because the Host and Origin checks are done by `checkMcpRequest` first.
- A watcher in the web process reads `agent_settings.http_enabled` every 2 s
  and calls `closeAll('http transport turned off')` when it turns false. The
  route also re-reads the setting per request, so no request is served after
  the switch, and the 5 s bound in R3.6 holds.

**The request guard for `/mcp`.** The decision is a pure function so the
matrix can be property-tested (R28.6).

```ts
// mcp/http/guard.ts
export type McpGuardInput = {
  method: string
  host: string | null
  origin: string | null
  authorization: string | null          // raw header value
  port: number
  httpEnabled: boolean
  /** sha256 hex of the current MCP_Token, or null when none exists. */
  tokenHash: string | null
}
export type McpGuardResult =
  | { ok: true }
  | { ok: false; status: 403 | 404 | 401; reason: 'host' | 'disabled' | 'origin' | 'token' }

export function checkMcpRequest(input: McpGuardInput): McpGuardResult
```

Order, which fixes the answer when several rules fail at once:

1. Host not `127.0.0.1:<port>` or `localhost:<port>`: `403 host` (R2.4). The
   existing `allowedHosts` is reused. This runs first so that DNS-rebinding
   probes learn nothing about whether the endpoint is on.
2. `httpEnabled` false: `404 disabled` (R2.2).
3. `origin` present and not equal to `http://<host>`: `403 origin`, even with a
   valid token (R2.7). The literal `null` is foreign.
4. No `Authorization: Bearer <token>`, or the token's hash does not match:
   `401 token`, with `WWW-Authenticate: Bearer` and no body (R2.5).
5. Otherwise `ok`. A request with a valid token and no `Origin` passes (R2.6).
   A valid token with an own-origin `Origin` also passes.

The Origin rule differs from `checkRequest` on purpose. For `/api/*` a state
change must carry an own Origin. For `/mcp` an absent Origin is the normal case
for a non-browser client, and it is safe only because the token is also
required: a browser always sends an Origin on cross-site POSTs, and cannot add
an `Authorization` header to a simple cross-site request.

Where the pieces run:

- `proxy.ts` matcher becomes `['/api/:path*', '/mcp']`. For `/mcp` the proxy
  runs only step 1 (a new exported `checkHost(host, port)` split out of
  `checkRequest`) and otherwise passes through, because the proxy has no
  database access and must stay fast. The existing `/api` behaviour is
  untouched (R2.8), and `request-guard.property.test.ts` keeps passing.
- `app/mcp/route.ts` loads `{ httpEnabled, tokenHash }` from storage per
  request and calls `checkMcpRequest` with all inputs, including steps 1 to 5,
  before it touches the body or any session. The route result is authoritative;
  step 1 in the proxy is an early filter.
- The matcher change is the only way `/mcp` is added; the `/api/mcp-token`
  and settings routes remain under `/api` and keep the strict Origin rule
  (R24.7).

**Token (`mcp/http/token.ts`).**

```ts
export const TOKEN_PREFIX = 'odmcp_'
export interface TokenService {
  /** Creates a token when none exists and returns it once. Returns null when one already exists. */
  ensure(): Promise<{ token: string } | null>
  /** Replaces the hash and returns the new token once. The old token fails at once (R3.4). */
  rotate(): Promise<{ token: string }>
  /** Constant-time verification of a bearer value. */
  verify(presented: string | null): Promise<boolean>
}
export function generateToken(randomBytes?: (n: number) => Uint8Array): string // 32 bytes -> 'odmcp_' + base64url
export function hashToken(token: string): string                              // sha256, hex
export function safeEqualHex(a: string, b: string): boolean                   // timingSafeEqual on equal-length buffers
```

- **Strength (R3.1).** `crypto.randomBytes(32)` gives 256 bits, encoded as
  base64url with the prefix `odmcp_`. The prefix lets the redactor find it.
- **Storage (R3.2).** Only `sha256(token)` is stored, in the `mcp_token` table
  (single row). A plain SHA-256 is enough because the input has 256 bits of
  entropy, so a slow password hash adds nothing. The row is written inside one
  transaction on rotate, so there is no moment with two valid tokens.
- **Show once (R3.3).** `ensure` and `rotate` return the plaintext to their
  caller. The settings route displays it in the response of that one request
  and never stores it; there is no read endpoint.
- **Comparison (R2.9).** `verify` hashes the presented value and compares the
  two 32-byte digests with `crypto.timingSafeEqual`. Hashing first makes the
  compared buffers the same length, so the comparison needs no early length
  return.
- **Redaction (R3.5, R19.5).** `redactText` gains the pattern
  `odmcp_[A-Za-z0-9_-]{43}` and `Authorization:\s*Bearer\s+\S+`. The proxy and
  route never log headers. The audit writer never receives the
  `Authorization` header.
- **Where it lives.** The table, as amended R3.2 words it (it was a file
  before). The amendment list records the change and the reason: the row is
  read by both processes, and rotation is atomic with the same transaction
  machinery.
- **No file-permission protection (deliberate).** The earlier restricted-file
  permission on the hash was dropped on purpose: only a hash is stored, and the
  database is in the Local_User's Data_Directory.

**Per-session limits (R20).** The limiter keys on `sessionId`:
for stdio it is the process's single session id, for HTTP the
`Mcp-Session-Id`. The HTTP session cap above (8) is enforced there. The other
limits (4 concurrent calls, 2 `wait_for_job`, 30 mutating calls per minute)
are defined in "Rate limiter".

### Tool framework and the dispatch pipeline (`mcp/tool.ts`, `mcp/pipeline.ts`, `mcp/schema.ts`) (R10, R19)

**Definition.** Every tool is one `ToolDefinition`. The catalog array in
`mcp/tools/index.ts` is the only place tools are registered. It feeds
`tools/list`, `tools/call`, the README table, and the contract tests.

```ts
export type ToolGroup = 'environment' | 'deployment' | 'project' | 'git' | 'story' | 'pipeline' | 'approval' | 'job' | 'meta'
export type ServiceArea = 'projects' | 'git' | 'pipeline'   // the local-projects-and-version-control services

export type ToolAnnotations = {                 // all four are always present (R10.6)
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

export type ToolDefinition<I extends z.ZodObject = z.ZodObject, O extends z.ZodObject = z.ZodObject> = {
  name: string                                  // snake_case, verb first (R10.1)
  title: string
  description: string                           // states what changes and whether it can start an Approval_Request (R10.5)
  group: ToolGroup
  category: ToolCategory                        // base category, see mcp/access/authorize.ts
  needs: readonly ServiceArea[]                 // empty for tools that work on the current app (R17.5)
  input: I                                      // the idempotencyKey field is added by defineTool when mutating
  output: O
  annotations: ToolAnnotations
  /** Labels this call reads or changes, so authorize can resolve their levels (R6.6). */
  targets(input: z.infer<I>): TargetRef[]
  /** Raises the category once the target is known, for example validate_deployment against production. */
  categoryFor?(input: z.infer<I>, facts: TargetFacts): ToolCategory
  /** Output fields that may be cut when the cap is hit, by JSON path (R19.3). */
  truncatable?: readonly string[]
  summarize(output: z.infer<O>): string         // clipped to 500 characters (R10.3)
  handler(input: z.infer<I>, ctx: ToolContext): Promise<HandlerResult<z.infer<O>>>
}

export type TargetRef =
  | { scope: 'environment'; label: string }
  | { scope: 'project'; label: string }
  | { scope: 'deployment'; id: string }         // resolved to its source and target Environments
  | { scope: 'job' | 'approval' | 'promotion' | 'story'; id: string }   // resolved to their Environment or project

export type ToolContext = {
  session: { id: string; transport: 'stdio' | 'http'; client: ClientIdentity | null; capabilities: ClientCapabilities | undefined }
  signal: AbortSignal                           // the SDK's request signal
  now(): Date
  services: McpServices                         // injected domain services, so tests use fakes
  progress(update: { step: string; done?: number; total?: number }): void   // no-op without a progress token
  elicit: ElicitationPort
}

export type HandlerResult<T> =
  | { ok: true; value: T; related?: RelatedIds; summary?: string }
  | { ok: false; failure: ErrorSource }          // mapped by toToolError; throwing is also allowed
export type RelatedIds = { deploymentId?: string; promotionId?: string; pipelineRunId?: string; storyId?: string; approvalId?: string; jobId?: string }
```

`McpServices` is one object (`getMcpServices()`) holding `deployments`,
`registry`, `finder`, `projects`, `retrieve`, `localChanges`, `repo` (the
`lib/git/repo.ts` functions), `stories`, `pipelines`, `promotions`, `runs`,
`approvals`, `jobs`, `storage`, and `clock`. The `projects`, `stories`,
`pipelines`, and `promotions` members are `null` when `serviceAvailable` says
the area is missing, so `defineTool` can answer `not_available` before the
handler runs (R17.5).

**JSON Schema generation.** `defineTool` takes zod 4 objects and calls
`z.toJSONSchema(schema, { io: 'input' | 'output', target: 'draft-2020-12', unrepresentable: 'throw' })`.
Three adjustments are applied by `mcp/schema.ts`:

1. Every object gets `additionalProperties: false`, so an agent that invents a
   field gets `invalid_input` naming it rather than silent acceptance.
2. The advertised **output schema is the success shape unioned with the error
   shape** at the root: `{ type: 'object', anyOf: [success, ToolErrorShape] }`.
   The reason is in the SDK: its `Client.callTool` validates
   `structuredContent` against `outputSchema` whenever the content is present,
   including when `isError` is true ([client source](https://github.com/modelcontextprotocol/typescript-sdk/blob/v1.x/src/client/index.ts)).
   A bare success schema would make every error result fail client-side
   validation with a protocol error and hide the Error_Code. The root keeps
   `type: 'object'`, which the specification requires of an output schema. The
   success branch has no `errorCode` property and the error branch requires
   it, so a result matches exactly one branch.
3. Fields that need a refinement (cross-field rules such as "exactly one of
   `changeIds`, `types`, or `manifest`") are declared as optional in the schema
   and checked in `validate` after parsing, producing `invalid_input` with the
   field names. The catalog test fails when a schema uses `transform`,
   `refine`, or `z.custom` on its advertised shape (it would not convert).

`ToolErrorShape` is `{ errorCode: ErrorCode (enum), message: string, nextAction: string, details?: object }`.

**Result envelope.** Success: `content: [{ type: 'text', text: summary }]`,
`structuredContent: value`. Failure: `isError: true`, the same text content
carrying `message` and `nextAction`, and `structuredContent` of the error shape
(R17.1). The summary always includes the status, the next action when there is
one, and the screen address for anything about a deployment, Promotion, or
Approval_Request (R10.12). Output types carry an `address: string` field for
those, built by `mcp/addresses.ts` from the Web_App origin
(`http://127.0.0.1:<port>`) and the screen paths that already exist
(`/deployments/<id>`, `/projects/<id>/pipeline`, `/approvals/<id>`).

**The pipeline.** `mcp/pipeline.ts` exports `dispatch(tool, rawArgs, extra)`.
Stages run in this order. Stages 1 to 4 can refuse, and every refusal is
audited (stage 9).

```mermaid
sequenceDiagram
    participant C as MCP_Client
    participant T as tools/call handler
    participant G as 1 Access gate
    participant V as 2 Validate
    participant A as 3 Authorize
    participant L as 4 Rate limit
    participant I as 5 Idempotency
    participant H as 6 Handler (domain services)
    participant R as 7 Redact
    participant K as 8 Cap
    participant U as 9 Audit
    C->>T: tools/call name, arguments
    T->>G: settings.enabled? meta tool?
    G-->>T: agent_access_off (refuse)
    T->>V: zod parse, cross-field rules
    V-->>T: invalid_input with field names (refuse)
    T->>A: loadTargetFacts, authorize, serviceAvailable
    A-->>T: permission_denied, not_found, not_available, protected_branch (refuse)
    T->>L: acquire slot, check 30 per minute window
    L-->>T: rate_limited with retryAfterSeconds (refuse)
    alt mutating and Idempotency_Key given
        T->>I: begin(key, tool, argsHash)
        I-->>T: replay stored result, or idempotency_conflict, or wait on in-flight
    end
    T->>H: handler(input, ctx)
    H-->>T: value or failure (thrown errors are caught)
    T->>I: complete(key, result) on success, release key on failure
    T->>R: redactResult(text, structuredContent)
    T->>K: capResult(result, 64 KB), then validate against output schema
    K-->>T: result, or result_too_large
    T->>U: append(entry) always, even for refusals
    T-->>C: CallToolResult
    Note over L,H: slot released in a finally block after stage 8
```

Order and reasons:

1. **Access gate.** Reads `agent_settings.enabled` and, when off, refuses every
   tool except the two `meta` tools with `agent_access_off` (R6.2). It runs
   before validation so a switched-off server confirms nothing about its
   schemas.
2. **Validate.** `input.safeParse`. Zod issues become `invalid_input` with the
   failing field paths in `details.fields` (R10.4). Unknown fields fail
   (`additionalProperties: false`).
3. **Authorize.** `serviceAvailable` for `tool.needs`, then
   `loadTargetFacts(tool.targets(input))`, then `authorize` ("Access control"). Both
   need parsed input to know which labels are named, so this stage follows
   validation. An unknown label returns `not_found` with the valid labels
   listed (R10.11).
4. **Rate limit.** Before idempotency on purpose: a call refused for rate must
   not leave a `running` key behind, and a replayed call still counts as a call
   from the session's point of view.
5. **Idempotency.** Only for tools with `readOnlyHint: false` (R18.1).
6. **Handler.** Calls domain services. A thrown error goes to
   `toToolError({ from: 'thrown' })`; the server keeps serving (R17.6).
7. **Redact.** The final serialized text and every string in
   `structuredContent` pass through `redactResult` (R19.4, R19.5). It runs
   before the cap so the cap measures what is sent, and before idempotency
   storage so no secret is stored. The stored copy is the redacted copy.
8. **Cap and validate.** `capResult` (next section), then the result is checked
   against the output schema in non-production builds and tests (a mismatch is
   a bug, so it throws in tests and is logged to stderr in production).
9. **Audit.** `AuditWriter.append` in a `finally`. A failing audit write never
   changes the tool result (it logs to stderr).

**Redaction (`mcp/redact.ts`).** One function, applied to tool results,
resource contents, prompt text, progress messages, and elicitation messages
(R19.4):

```ts
export function redactResult<T>(value: T): T          // deep walk; strings go through redactGitText (which calls redactText)
export const SECRET_KEYS: ReadonlySet<string>         // accesstoken, refreshtoken, sfdxauthurl, password, authorization, mcptoken, token, secret, clientsecret
```

String values pass through `redactGitText`, which removes Remote URL userinfo
and then applies `redactText` (access and refresh tokens, SFDX auth URLs,
`odmcp_` tokens, bearer headers; the last two are added with the token service). Object keys in
`SECRET_KEYS` (compared case-insensitively, ignoring `_` and `-`) have their
values replaced by `"[redacted]"`. Handlers do not return such keys on
purpose. The key rule is a second line of defence for a future field. The
function is pure and idempotent, so applying it twice, as the progress path
and the result path sometimes do, changes nothing.

### Tool catalog (`mcp/tools/*`) (R10 to R16)

46 tools. Columns: **Cat** is the base `ToolCategory` (`*` means `categoryFor`
raises it for a production target: `org-prod-validate` for a production
Check_Only_Validation, `org-prod-write` for an Approval_Gated_Action).
**R D I O** is `readOnlyHint destructiveHint idempotentHint openWorldHint`
(T true, F false). **Needs** is the LPVC service area that must be wired,
otherwise the call returns `not_available`.

| Tool | Group | Cat | R D I O | Domain call | Needs |
|---|---|---|---|---|---|
| `list_environments` | environment | read | T F T F | `registry.listEnvironments()`, filtered by level | none |
| `list_changes` | environment | read | T F T T | `finder.listChanges(envId, { refresh })` | none |
| `list_deployments` | deployment | read | T F T F | `storage.deployments.list()` | none |
| `get_deployment` | deployment | read | T F T F | `storage.deployments.get`, `toDeploymentResource`, `approvals.list({ deploymentId })` | none |
| `create_deployment` | deployment | write-local | F F F F | `deployments.create` | `projects` only when the source is a project |
| `select_changes` | deployment | write-local | F F T T | `deployments.saveSelection` | none |
| `validate_deployment` | deployment | org-nonprod-write* | F F F T | `deployments.validate` | none |
| `deploy` | deployment | org-nonprod-write* | F T F T | non-production: `deployments.queue` then `deployments.start`; production: `approvals.request` | none |
| `cancel_deployment` | deployment | org-nonprod-write | F F T T | `deployments.cancel` (R6.13) | none |
| `compare_deployment` | deployment | write-local | F F F T | `deployments.compareSource` then `compareChanges` | none |
| `get_change_diff` | deployment | read | T F T F | stored comparison of the deployment | none |
| `list_projects` | project | read | T F T F | `projects.list()`, filtered by level | `projects` |
| `create_project` | project | write-local | F F F F | `projects.create` | `projects` |
| `register_project` | project | write-local | F F F F | `projects.register` | `projects` |
| `retrieve_to_project` | project | write-local | F T F T | `retrieve.start` | `projects` |
| `list_local_changes` | project | read | T F T F | `getLocalChanges(projectId)` | `projects` |
| `read_project_file` | project | read | T F T F | `resolveReadablePath`, then `fs.readFile` (256 KB) | `projects` |
| `get_repository_status` | git | read | T F T F | `repo.readStatus` | `git` |
| `list_branches` | git | read | T F T F | `repo.listBranches` | `git` |
| `get_file_diff` | git | read | T F T F | `repo.diffFile` | `git` |
| `commit_files` | git | write-local | F T F F | `repo.stage`, `repo.commit` under the Project_Lock | `git` |
| `create_branch` | git | write-local | F F F F | `repo.createBranch` | `git` |
| `switch_branch` | git | write-local | F F T F | `repo.switchBranch` | `git` |
| `fetch_remote` | git | write-local | F F T T | `repo.fetch` | `git` |
| `pull_branch` | git | write-local | F T T T | `repo.pull` | `git` |
| `push_branch` | git | write-remote | F T T T | `repo.push` | `git` |
| `list_user_stories` | story | read | T F T F | `stories.list` | `pipeline` |
| `get_user_story` | story | read | T F T F | `stories.list`, story status fold | `pipeline` |
| `create_user_story` | story | write-local | F F F F | `stories.create` | `pipeline` |
| `commit_to_user_story` | story | write-local | F T F T | `stories.commitLocal` or `stories.commitFromOrg` | `pipeline` |
| `list_pipelines` | pipeline | read | T F T F | `pipelines.get` per accessible project | `pipeline` |
| `get_pipeline` | pipeline | read | T F T F | `pipelines.describe`, board status | `pipeline` |
| `list_missing_stories` | pipeline | read | T F T F | `missingStories` | `pipeline` |
| `promote_user_stories` | pipeline | org-nonprod-write* | F T F T | `promotions.start`, `promotions.validate`, then approval or `promotions.confirm` | `pipeline` |
| `back_promote_user_stories` | pipeline | org-nonprod-write | F T F T | same runner with `direction: 'back'`; a Back_Promotion never targets the Production_Stage, so it never starts an Approval_Request | `pipeline` |
| `retry_promotion` | pipeline | org-nonprod-write* | F T F T | `promotions.retry` | `pipeline` |
| `get_promotion` | pipeline | read | T F T F | `runs.detail`, `runs.history` | `pipeline` |
| `get_approval_request` | approval | read | T F T F | `approvals.get` | none |
| `list_approval_requests` | approval | read | T F T F | `approvals.list` | none |
| `cancel_approval_request` | approval | write-local | F F T F | `approvals.transition(canceled)`, same Client_Identity only | none |
| `get_settings` | approval | read | T F T F | `storage.settings`, `agentSettings` | none |
| `get_agent_access` | meta | meta | T F T F | `agentSettings`, `accessLevels` | none |
| `get_workflow_guide` | meta | meta | T F T F | `buildWorkflowGuide(mode, access, availability)` | none |
| `get_job` | job | read | T F T F | `jobs.view` | none |
| `wait_for_job` | job | read | T F T F | `jobs.wait` | none |
| `cancel_job` | job | org-nonprod-write | F F T T | `jobs.cancel` (R16.10) | none |

Rationale for the less obvious cells:

- **Read tools are `idempotentHint: true`.** A repeated read has no additional
  effect (R10.10). Mutating tools are idempotent only when the call assigns
  state named in its arguments (`select_changes`, `switch_branch`, the three
  `cancel_*` tools) or when a second identical call finds nothing to do
  (`fetch_remote`, `pull_branch`, `push_branch`). Tools that start work or
  create records are not (`deploy`, `create_*`, `commit_files`).
- **`destructiveHint: true` (R10.8)** is set for `deploy`, the three promotion
  tools, `commit_files`, `commit_to_user_story`, `pull_branch`, and
  `push_branch`. `retrieve_to_project` is also marked destructive because it
  overwrites project files, although R10.8 does not require it; the dirty-tree
  refusal (R12.4) is the guard. `validate_deployment` is a check-only run and
  changes nothing in the org, so it is not destructive.
- **`openWorldHint: true` (R10.9)** marks tools that reach an org or a Remote.
  `list_environments` is false: it reads the CLI's local list of authorized
  orgs and does not contact Salesforce. `commit_to_user_story` is true
  because it can push to the Remote and can retrieve from an org. `cancel_job`
  is true because a validation or deployment cancel goes to the org.
- **`cancel_deployment` (R6.13) is `org-nonprod-write` with no `*`.**
  `categoryFor` never raises it for a production target. Canceling is
  protective and is never an Approval_Gated_Action, so canceling a production
  deployment needs `non-production` or higher on the target Environment and
  never creates an Approval_Request. A `read-only` Environment cannot be
  changed by cancel either.
- **`cancel_job` (R16.10, R6.13).** One verb for any Agent_Job instead of
  four tool-specific cancels. It delegates to the same services as
  `cancel_deployment`, `PromotionRunner.cancel`, and
  `cancel_approval_request`. Its category is `org-nonprod-write` with no `*`:
  `categoryFor` never raises it for a production target, so canceling a
  production job needs `non-production` or higher and never creates an
  Approval_Request (R6.13). Canceling only reduces risk, so it is not gated.
  For a retrieve or comparison job the targets are the job's Local_Project
  and Environment, and the needed level equals `write-local`'s.
- **Production routing.** `categoryFor` returns `org-prod-validate` for
  `validate_deployment` when the target Environment's `orgType` is
  `production`, and `org-prod-write` for `deploy` when it is production and for
  the promotion tools when the destination stage is a Production_Stage
  (`facts.destinationIsProductionStage`). With `org-prod-write`, `authorize`
  returns `route: 'approval'` and the handler calls
  `approvals.request` instead of starting work (R7).
- **Where the `not_available` check lives.** `tool.needs` is checked in stage 3
  with `serviceAvailable(area)`. The tool stays in `tools/list` so the contract
  test and the README are the same before and after LPVC ships (R17.5).

**Representative types.** Shared fragments first, then four tools.

```ts
// mcp/schema.ts
export const IdempotencyKey = z.string().min(1).max(128).regex(/^[\x20-\x7E]+$/)   // R18.1
export const PageInput = z.object({ cursor: z.string().max(512).optional(), limit: z.number().int().min(1).max(200).default(50) })
export type Page<T> = { items: T[]; nextCursor: string | null; total?: number; pageShortened?: boolean }   // R19.2
export type Truncated = { truncated?: { fields: string[]; fullAt: string } }          // R19.3: fullAt is a resource URI or a tool call string
export const TestLevelSchema = z.enum(['NoTestRun', 'RunLocalTests', 'RunAllTestsInOrg'])
```

```ts
// list_changes (read, paginated)
type ListChangesInput = {
  environment: string                       // Environment label
  name?: string; type?: string; modifier?: string
  refresh?: boolean
  cursor?: string; limit?: number           // default 50, max 200
}
type ListChangesOutput = Page<{
  id: string                                // 'ApexClass:MyClass', the form select_changes accepts
  type: string; fullName: string; modifiedBy: string | null; modifiedAt: string | null
  class: 'new' | 'modified' | 'deleted'; selectable: boolean   // deleted: visible, not selectable (R9.7)
}> & { environment: string; fetchedAt: string; cached: boolean }

// create_deployment (mutating)
type CreateDeploymentInput = {
  name: string; target: string              // Environment label
  source: { environment: string } | { project: string }          // exactly one key, checked after parsing
  idempotencyKey?: string
}
type CreateDeploymentOutput = { deploymentId: string; status: 'draft'; source: string; target: string; address: string }

// validate_deployment (starts an Agent_Job)
type ValidateDeploymentInput = { deploymentId: string; testLevel?: 'NoTestRun' | 'RunLocalTests' | 'RunAllTestsInOrg'; idempotencyKey?: string }
type JobStarted = { jobId: string; kind: AgentJobKind; status: AgentJobStatus; step: string | null; nextAction: string; address: string }
type ValidateDeploymentOutput = JobStarted & { deploymentId: string; testLevel: TestLevel }

// deploy (starts an Agent_Job, or an Approval_Request for production)
type DeployInput = { deploymentId: string; testLevel?: TestLevel; idempotencyKey?: string }
type DeployOutput =
  | (JobStarted & { deploymentId: string; plan: 'deploy' | 'quick' })
  | (JobStarted & { deploymentId: string; status: 'awaiting_approval'; approval: ApprovalSummary })
type ApprovalSummary = { id: string; status: ApprovalStatus; expiresAt: string; targetLabel: string; address: string }

// get_deployment (read)
type GetDeploymentOutput = {
  deploymentId: string; name: string; status: DeploymentStatus; displayStatus: DeploymentStatus | 'awaiting_approval'
  step: string | null; progress: { components: [done: number, total: number] | null; tests: [done: number, total: number] | null }
  source: string; target: string; startedBy: { kind: 'user' } | { kind: 'agent'; client: string; version: string }
  validation: { status: ValidationStatus; testLevel: TestLevel | null; quickDeployEligible: boolean; finishedAt: string | null; current: boolean }
  errors: Array<ComponentError>; testFailures: Array<TestFailure>      // capped, see "Result size"
  approval: ApprovalSummary | null; changeCount: number; address: string
} & Truncated

// commit_files (mutating, destructive)
type CommitFilesInput = { project: string; paths: string[]; message: string; idempotencyKey?: string }
type CommitFilesOutput = { project: string; branch: string | null; commit: string; files: string[]; address: string }
```

`startedBy` comes from `agent_origins` (see "Data Models"), because the
`deployments` table keeps its shape (key decision 9). `current` in the
validation summary is `validation.selectionHash === deployment.selectionHash`,
the same test the run gate uses.

### Result size, truncation, and pagination (`mcp/results.ts`) (R19.1 to R19.3, R10.3)

**Limits.** `RESULT_CAP_BYTES = 65_536`, measured as the UTF-8 byte length of
`JSON.stringify(structuredContent)` after redaction. `SUMMARY_MAX_CHARS = 500`.
`PAGE_DEFAULT = 50`, `PAGE_MAX = 200`. A `limit` above 200 fails the input
schema (`invalid_input`), so no silent clamping hides a mistake.

**Summary.** `clipSummary(text)` collapses whitespace, cuts at 500 characters,
and ends with `…` when it cut. The summary builder of each tool puts the status
and next action first, so a clip never removes them.

**Cursors.** Opaque, URL-safe base64 of
`{ v: 1, t: toolName, f: filterHash, k: keyset }`:

- `k` is a keyset (the sort key of the last item returned), not an offset, for
  lists backed by storage (`list_deployments`, `list_user_stories`,
  `list_approval_requests`, activity). Rows inserted between pages do not shift
  or duplicate items.
- For `list_changes` the list is a cached snapshot of one org listing, sorted
  by id. `k` is `{ after: lastId, listingAt: fetchedAt }`. When the cache has
  expired and the new listing has a different `fetchedAt`, the cursor is
  refused with `invalid_input`, `details.cursor = 'stale'`, and the next action
  "call list_changes again without a cursor". An agent that wants a stable
  walk sets `refresh: false`, which is the default.
- `f` is a hash of the filters. A cursor reused with other filters or on
  another tool gets `invalid_input` (`details.cursor = 'mismatch'`).

```ts
export function paginate<T>(
  items: readonly T[],                                    // already in a total order
  key: (item: T) => string,                               // unique, sortable, stable
  page: { cursor?: string; limit: number },
  scope: { tool: string; filterHash: string; listingAt?: string },
): { ok: true; page: Page<T> } | { ok: false; reason: 'bad_cursor' | 'stale_cursor' | 'cursor_mismatch' }
export function encodeCursor(c: CursorBody): string
export function decodeCursor(s: string): CursorBody | null       // null for anything malformed or tampered
```

**Cap algorithm (`capResult`).** Runs once on the redacted `structuredContent`.

1. If the size is within the cap, return it unchanged.
2. **Shorten text fields.** Candidates are the fields the tool lists in
   `truncatable` (for example `errors[].problem`, `testFailures[].stackTrace`,
   file `content`, diff `patch`) plus any string longer than 4 KB. Try string
   caps of 16 KB, 4 KB, 1 KB, then 256 bytes, cutting each long string at a
   UTF-8 boundary and appending `… [truncated]`. After each round, re-measure
   and stop as soon as it fits. Every item changed gets
   `truncated: { fields: [...], fullAt }`. `fullAt` points to where the full
   content can be read in pages: `opendeploy://jobs/<id>/log` for logs,
   `read_project_file` with a byte range for files (the tool takes `offset`
   and `maxBytes`), `get_change_diff` with `file` and `cursor` for diffs.
3. **Shorten the page.** If the result is a `Page` and still too large, drop
   items from the end until it fits, set `nextCursor` to the cursor of the
   first dropped item, and set `pageShortened: true`. Because the cursor is a
   keyset of the last kept item, the dropped items appear first on the next
   page and the walk stays complete.
4. **Refuse.** If a single non-list result, or one page item, still exceeds
   the cap after step 2, return `result_too_large` with
   `details: { sizeBytes, capBytes, fullAt }`. This is the only case where a
   successful call becomes an error because of size.

A truncated result is never silent: either an item carries `truncated`, the
page carries `pageShortened`, or the call fails with `result_too_large`.
`read_project_file` serves files up to 256 KB (R12.6), which is larger than the
cap, so it returns at most `maxBytes` per call (default 48 KB, maximum 60 KB)
plus `nextOffset`; the agent reads a 256 KB file in up to six calls. Bytes past
256 KB are never served, and the result says `truncated` with the file size.
`opendeploy://jobs/{id}/log` pages at 48 KB so a page with its JSON wrapper
stays under 64 KB (R22.3).

### Error mapping (`mcp/errors.ts`) (R17)

**Why not reuse `lib/api/errors.ts` directly.** It imports `next/server`
(`NextResponse`) at module level, and the stdio bundle must not (key decision
4). Its mapping logic is moved, not copied:

- New `lib/errors/domain.ts` (no framework imports) exports the CLI messages
  and install URL (`SF_CLI_INSTALL_URL`, `CLI_TIMEOUT_MESSAGE`,
  `CLI_NOT_INSTALLED_MESSAGE`), `classifyKnownError(error)`, and
  `cliErrorClass(kind)`. `classifyKnownError` recognizes the same thrown types
  as `errorToResponse` (`OrgGatewayError`, `UnknownOrgError`,
  `ProjectPathError`, `StorageNotFoundError`, `StorageConstraintError`,
  `ChangeFinderError`) and returns `{ class, message, details }`.
- `lib/api/errors.ts` re-exports the constants and implements `errorToResponse`
  and `cliErrorResponse` on top of `classifyKnownError`, with the HTTP status
  chosen from the class. The existing status table in its header comment does
  not change, and its tests keep passing.
- `lib/api/deployment-errors.ts` already splits cleanly. Its
  `describeGateReason` lives in `lib/deployments/service.ts` and is imported
  directly by `mcp/errors.ts`. Its status function is HTTP-only and is not
  reused.

```ts
export const ERROR_CODES = [ /* the 27 codes of the table below, in this order */ ] as const
export type ErrorCode = typeof ERROR_CODES[number]
export type ToolFailure = { errorCode: ErrorCode; message: string; nextAction: string; details?: Record<string, unknown> }

export type ErrorSource =
  | { from: 'service'; failure: ServiceFailure; labels?: { source: string; target: string } }
  | { from: 'registry'; error: RegistryError }
  | { from: 'cli'; error: CliError }
  | { from: 'git'; error: GitError | RepoError }
  | { from: 'story'; failure: StoryFailure }            // lib/pipeline/stories.ts Fail<...> results
  | { from: 'promotion'; failure: PromotionFailure }    // lib/pipeline/promotion-runner.ts results
  | { from: 'project_busy'; busy: ProjectBusy }
  | { from: 'approval'; result: ApprovalFailure }       // RequestApprovalResult / ApproveResult failures, rejected, expired, invalidated
  | { from: 'denial'; denial: Denial }                  // mcp/access
  | { from: 'path'; decision: PathDecision & { ok: false } }
  | { from: 'limit'; kind: 'rate' | 'concurrency'; retryAfterSeconds: number }
  | { from: 'idempotency'; kind: 'conflict' | 'in_flight_timeout' }
  | { from: 'size'; sizeBytes: number; fullAt: string }
  | { from: 'unavailable'; area: ServiceArea }
  | { from: 'thrown'; error: unknown }

export function toToolError(source: ErrorSource): ToolFailure     // total: every input yields exactly one code
```

`toToolError` is a total function over `ErrorSource`. TypeScript's exhaustive
`switch` and a `never` check make adding a failure reason without a mapping a
compile error. `{ from: 'thrown' }` first tries `classifyKnownError`, otherwise
returns `internal_error` with `redactText(error.message)` and logs the stack to
stderr (R17.6). Every message and `details` string passes through `redactResult`
in the pipeline, so mappers need not redact twice.

Where a failure carries several reasons (`gate_failed`), exactly one code is
chosen (R17.3) by this priority, and all reasons go into `details.reasons`:
`not_queued` → `invalid_input`; any of `source_removed`, `source_unavailable`,
`target_removed`, `target_unavailable` → `environment_unavailable`;
`target_busy` → `target_busy`; `validation_required`, `validation_stale` →
`validation_required`; `confirmation_mismatch` → `internal_error` (an agent
never types a label, and the approval path passes the exact stored label, so
this reason signals a bug).

| Error_Code | Message pattern | Next action | Maps from |
|---|---|---|---|
| `agent_access_off` | `Agent access is off in OpenDeploy.` | "ask the Local_User to turn on Agent access at `<settings address>`" | `authorize` `not_enabled` |
| `permission_denied` | `<label> is at level <level>; this tool needs <needs>.` | "only the Local_User can raise the level for `<label>` in Settings → Agent access" | `authorize` `access_denied` |
| `invalid_input` | `Invalid input: <field>: <reason>.` | "fix the named fields and call again" | zod issues; `invalid_name`, `same_environment`, `no_changes`, `unknown_changes`, `deleted_changes`, `source_not_supported`, `missing_changes`, `wrong_status`, `no_job`, `checks_failed` (selection or state check), `project_unavailable` (not removed); registry `invalid_label`, `invalid_order`, `org_already_saved`; git `invalid_branch`, `invalid_remote`, `invalid_ref`, `empty_message`, `nothing_staged`; story `invalid_title`, `deleted_selected`; bad or stale cursor; `not_queued` |
| `not_found` | `<kind> "<label or id>" was not found. Valid labels: <list>.` | "call `list_environments`, `list_projects`, or the matching list tool" | `not_found`, `environment_not_saved`, registry `not_found`, finder `environment_not_found`, `StorageNotFoundError`, `project_unavailable` `removed`, a target at level `off`, unknown job, approval, or promotion id |
| `not_available` | `<area> tools need local-projects-and-version-control, which is not set up.` | "use the org-to-org flow in `get_workflow_guide`" | `serviceAvailable(area)` false (R17.5) |
| `validation_required` | `No successful Check_Only_Validation of the current selection.` | "call `validate_deployment`" | approval `validation_required`; gate `validation_required`, `validation_stale` |
| `awaiting_approval` | `Waiting for the Local_User to approve <action> on <target>.` | "ask the user to approve in OpenDeploy at `<approval address>`" | continuing an action with a `pending` Approval_Request (R7.14) |
| `approval_rejected` | `The Local_User rejected approval <id>.` | "ask the Local_User, or change the selection and call `deploy` again" | approval status `rejected` |
| `approval_expired` | `Approval <id> expired after 24 hours.` | "call `validate_deployment`, then `deploy` again" | approval status `expired` |
| `approval_invalidated` | `Approval <id> no longer matches the deployment (<field> changed).` | "call `validate_deployment`, then `deploy` again" | approval status `invalidated`, `ApproveResult` `invalidated`, `deployment_gone` |
| `environment_unavailable` | `Environment "<label>" is not available: <removed, not authorized, or disconnected>.` | "ask the Local_User to run `<login command>`" (omitted for a removed Environment) | `environment_unavailable`, `environment_removed`, gate source/target removed or unavailable, `checks_failed` (source or target check), registry `org_not_authorized`, `UnknownOrgError`, finder `environment_removed`, approval `failed_to_start` for those reasons |
| `target_busy` | `Deployment "<name>" is already running on <target>.` | "call `wait_for_job` on that deployment's job, or `cancel_deployment`" | `target_busy`, gate `target_busy` |
| `project_busy` | `Project <label> is busy with <operation>.` | "call `wait_for_job`, then try again" | `ProjectBusy` from the Project_Lock (R4.10), retrieve reason `project_busy` |
| `working_tree_dirty` | `Uncommitted changes would be overwritten: <files>.` | "commit or discard those files with your own tools, then call again" | git `dirty_tree`; story `dirty_conflict`; retrieve dirty-tree refusal (R12.4) |
| `merge_conflict` | `Merge conflict in <files> for stories <ids>.` | "resolve the conflict on the Promotion_Branch, commit, then call `retry_promotion`" for promotions; "resolve the conflict, commit, then call `pull_branch` again" otherwise | git `conflict`; promotion `blocked_merge` or `conflict` (R14.9) |
| `protected_branch` | `<branch> is an Environment_Branch; agents cannot <action> on it.` | "use a User_Story's Feature_Branch, or `promote_user_stories`" | `authorize` `protected_branch` |
| `path_not_allowed` | `<path> is outside the project or is a protected file.` | "read a path inside the project's package directories" | `resolveReadablePath`; git `invalid_path`, `bad_cwd` |
| `git_identity_missing` | `Git user name or email is not set for project <label>.` | "ask the Local_User to set the Git identity in OpenDeploy, then call again" | story `identity_required`; commit identity check (R13.4) |
| `git_auth_failed` | `The Remote rejected the credentials.` | "ask the Local_User to fix Git credentials for `<remote>`" | git `auth_failed` |
| `git_failed` | `Git <operation> failed: <redacted message>.` | per `details.kind`: "install Git" (`not_installed`), "call `pull_branch`, then retry" (`non_fast_forward`), "add a Remote in OpenDeploy" (`no_remote`), "set an upstream with `push_branch` and `remote`" (`no_upstream`), "retry" (`timeout`), otherwise "read the message and fix the cause" | git `not_installed`, `not_allowed`, `timeout`, `not_a_repo`, `non_fast_forward`, `no_remote`, `no_upstream`, `no_commits`, `detached_head`, `command_failed`; story `git_error`; promotion `run_failed` |
| `cli_not_installed` | `The Salesforce CLI is not installed or could not be found.` | "ask the Local_User to install it (`<install url>`) or set `OPENDEPLOY_SF_PATH`" | CLI `not_installed` |
| `cli_timeout` | `The Salesforce CLI did not respond in time.` | "retry once; if it repeats, tell the Local_User" | CLI `timeout` |
| `cli_failed` | `The Salesforce CLI command failed: <redacted message>.` | "read the message; fix the input or tell the Local_User" | CLI `command_failed`, `bad_output`; `listing_failed`, `cli_error`, `job_start_failed`, `retrieve_failed`; story `retrieve_failed` |
| `idempotency_conflict` | `Idempotency key <key> was used with different arguments or another tool.` | "use a new idempotencyKey for a different call" | `idempotency.begin` `conflict` (R18.3) |
| `rate_limited` | `Limit reached: <4 calls at a time, 2 waits, 30 changes a minute, or 8 HTTP sessions>.` | "wait `<retryAfterSeconds>` seconds, then call again" (details: `retryAfterSeconds`, `limit`) | `SessionLimiter`; HTTP session cap; an idempotent call still in flight past 45 s |
| `result_too_large` | `The result is <n> KB; the limit is 64 KB.` | "read it in pages with `<fullAt>`" | `capResult` phase 4 |
| `internal_error` | `Something went wrong in OpenDeploy: <redacted message>.` | "retry once; if it repeats, tell the Local_User and check the OpenDeploy log" | any unrecognized thrown error; `confirmation_mismatch` |

The table is also the README table (R17.4). `ERROR_CODES` is generated from
a single constant used by `ToolErrorShape` (enum), `toToolError`, and the
README generator `scripts/gen-mcp-docs.mjs`. The catalog test compares the
list with a committed snapshot, so a rename fails CI (R28.3).

### Agent_Jobs and `wait_for_job` (`mcp/jobs/`) (R16)

**What an Agent_Job is.** A row in `agent_jobs` that gives one long operation a
stable id and a single status, whatever domain record does the work. For
validations, deployments, and promotions the row is a **link** to the existing
record and the status is **derived** from it, so the row never disagrees with
the screens. For project retrieves and comparisons, which have no
cross-process record today (`ProjectRetrieveService` keeps jobs in memory,
`MAX_KEPT_JOBS = 100`), the row is the record: the starting process writes
step, progress, and result into it.

```ts
export type AgentJobKind = 'retrieve' | 'compare' | 'validation' | 'deployment' | 'promotion'
export type AgentJobStatus = 'running' | 'awaiting_approval' | 'succeeded' | 'failed' | 'canceled'
export type AgentJobPhase = 'starting' | 'tracking' | 'done'

export type AgentJobRecord = {
  id: string                         // 'job_' + 12 base32 characters, minted with crypto.randomBytes
  kind: AgentJobKind
  mode: OrgSourceMode
  phase: AgentJobPhase               // 'starting' while the starter process still runs the first call
  ownerId: string                    // the process that started it (random per process, as the lease ownerId)
  heartbeatAt: number                // epoch ms, renewed every 5 s while phase is 'starting' or the job is local work
  cancelRequested: boolean           // polled by local retrieve and compare work every 2 s
  deploymentId: string | null
  validationJobId: string | null     // the CLI job this row tracks, for kind 'validation'
  promotionId: string | null
  projectId: string | null
  pipelineRunId: string | null
  approvalId: string | null
  step: string | null                // retrieve and compare only
  progress: { done: number; total: number | null } | null
  storedStatus: 'running' | 'succeeded' | 'failed' | 'canceled'   // authoritative for retrieve and compare, fallback otherwise
  result: JobResult | null           // redacted, at most 16 KB, for retrieve and compare
  errorCode: ErrorCode | null
  errorMessage: string | null
  clientName: string | null; clientVersion: string | null; sessionId: string | null
  createdAt: string; updatedAt: string; finishedAt: string | null
}

export type AgentJobView = {
  id: string; kind: AgentJobKind
  status: AgentJobStatus             // derived, see the fold below
  step: string | null
  progress: { components: [number, number] | null; tests: [number, number] | null; done?: number; total?: number | null }
  deploymentId: string | null; promotionId: string | null; approvalId: string | null; pipelineRunId: string | null
  result: JobResult | null           // present when status is final
  error: { errorCode: ErrorCode; message: string; nextAction: string } | null
  nextAction: string | null          // for awaiting_approval, failures with a recovery step, and stdio-shutdown cancels (R16.9)
  address: string                    // the deployment, promotion, or approval screen
  startedAt: string; finishedAt: string | null
}
```

**Status fold (`mcp/jobs/fold.ts`, pure).** `foldJob(record, linked)` where
`linked` holds the freshly read deployment, approval, and Pipeline_Run:

| Kind | Source of truth | Mapping |
|---|---|---|
| `validation` | `deployment.validation` | `running` → `running`; `succeeded` → `succeeded`; `failed` → `failed`; `validation.jobId` no longer equals the row's `validationJobId` → `canceled` (superseded) |
| `deployment` | `deployment.status` and the Approval_Request bound to it | `queued` with a `pending` approval → `awaiting_approval`; `queued` with an approval in `rejected`, `expired`, `invalidated`, or `failed_to_start` → `failed` with `approval_rejected`, `approval_expired`, `approval_invalidated`, or the gate's code; `queued` with an approval `canceled` → `canceled`; `queued` with no approval and `phase: 'starting'` → `running`; `running` → `running`; `succeeded`, `failed`, `canceled` → same |
| `promotion` | `PipelineRun.status`, plus a `pending` approval bound to the Promotion | pending approval → `awaiting_approval`; `running` → `running`; `blocked` → `failed` with `merge_conflict`, next action "resolve the conflict on the Promotion_Branch, commit, then call retry_promotion"; `failed`, `succeeded`, `canceled` → same |
| `retrieve`, `compare` | `storedStatus` | the stored value; a `running` row whose `heartbeatAt` is more than 30 s old → `failed` with `internal_error` and the reason "the process running it stopped" |

`awaiting_approval` is never stored (key decision 9 still holds). A
`starting` row whose heartbeat is more than 30 s old is also `failed`. The
fold is a total function over the table above, so every job has exactly one
status at any moment, and the three final statuses are absorbing (a final
linked record never maps back to `running`).

**Starting a job inside 5 seconds (R16.1).** Some starts take longer than 5 s.
`deployments.start` retrieves the source before it submits the job, and a
project retrieve runs for the whole operation. Tools therefore never await the
long call to completion.

```ts
export const START_RACE_MS = 4_000                      // leaves 1 s of margin under R16.1
export interface AgentJobService {
  /** Creates the row, runs `run` in the background, and returns within START_RACE_MS. */
  start(input: { kind: AgentJobKind; links: JobLinks; ctx: ToolContext }, run: (job: JobHandle) => Promise<JobRunOutcome>): Promise<StartedJob>
  view(id: string): Promise<AgentJobView | null>
  wait(id: string, opts: WaitOptions): Promise<WaitResult>
  cancel(id: string, ctx: ToolContext): Promise<CancelJobOutcome>
  sweep(): Promise<number>                               // marks stale rows failed; run by the lease owner every 30 s
}
export type StartedJob =
  | { settledEarly: true; job: AgentJobView }            // the call finished or failed inside the window
  | { settledEarly: false; job: AgentJobView }           // still starting; the job id is returned
export type JobHandle = { id: string; setLinks(l: Partial<JobLinks>): Promise<void>; progress(p: JobProgressUpdate): Promise<void>; signal: AbortSignal }
export type JobRunOutcome = { ok: true; result?: JobResult } | { ok: false; failure: ErrorSource }
```

`start` writes the row (`phase: 'starting'`), starts `run` without awaiting it,
and `Promise.race`s it against a `START_RACE_MS` timer. If `run` settles first
with a failure (for example `validation_required`, a gate failure, or a CLI
error), the handler gets the failure and returns it as the tool error. This is
the common case, and it keeps fast refusals synchronous. If the timer wins, the
tool returns the job id with `status: 'running'`, and when `run` settles later
the service records the outcome on the row (`storedStatus`, `errorCode`,
`phase: 'tracking'` or `'done'`). A deployment started this way is tracked by
the Job_Monitor after it has a CLI job id, so a later process stop does not
lose it. The same race wraps `deployments.validate`, `deployments.start`,
`retrieve.start`, `promotions.start`, and `compareChanges`.

**`get_job`** returns `AgentJobView`. **`wait_for_job`**:

```ts
type WaitForJobInput = { jobId: string; timeoutSeconds?: number }       // 1 to 120, default 50 (amended R16.4)
type WaitForJobOutput = {
  job: AgentJobView
  settled: boolean                                  // true only for succeeded, failed, canceled
  reason: 'settled' | 'awaiting_approval' | 'timeout'
  waitedSeconds: number
  nextAction: string | null                         // 'call wait_for_job again' on timeout (R16.5)
}
export const WAIT_DEFAULT_S = 50, WAIT_MIN_S = 1, WAIT_MAX_S = 120, WAIT_POLL_MS = 1_000
```

```ts
async function wait(id, { timeoutMs, signal, now, sleep, onProgress }): Promise<WaitResult> {
  const startedAt = now(), deadline = startedAt + timeoutMs
  let last = ''                                      // fingerprint of step and counts
  for (;;) {
    const job = await view(id)                        // reads the Local_Database only
    if (job === null) return notFound
    if (isSettled(job.status))        return done(job, 'settled')
    if (job.status === 'awaiting_approval') return done(job, 'awaiting_approval')
    const fp = fingerprint(job); if (fp !== last && now() - lastNotifiedAt >= 1_000) { onProgress(job); last = fp }
    const remaining = deadline - now()
    if (remaining <= 0) return done(job, 'timeout')   // settled: false, next action 'call wait_for_job again'
    if (signal.aborted) throw new WaitAborted()       // the caller is gone; the job is untouched
    await sleep(Math.min(WAIT_POLL_MS, remaining), signal)
  }
}
```

Properties of this loop that matter:

- **Never past the timeout.** Each sleep is `min(poll, remaining)`, and the
  final read happens when `remaining <= 0`. The call returns at
  `startedAt + timeoutMs` plus one database read. The default of 50 s leaves
  headroom under the roughly 60 s limit many clients apply, and 120 s is for
  clients that reset their timeout on progress notifications (which the SDK
  supports with `resetTimeoutOnProgress`). The result is returned as
  `settled: false` rather than letting the client time out (R16.5).
- **A wait is a reader.** It writes nothing and holds no lock on the job.
  When the MCP_Session closes or the client cancels the request, the SDK
  aborts `signal`, the loop throws `WaitAborted` (no response is sent), and the
  job keeps running. For a deployment, validation, or Pipeline_Run step, the
  Job_Monitor owns the run (R16.8). For a retrieve or comparison started by an HTTP session, the
  Web_App process keeps running it. For one started by the stdio process,
  see "stdio shutdown" below.
- **Progress notifications (R16.6).** When the request carries
  `_meta.progressToken`, `onProgress` sends `notifications/progress` with an
  increasing `progress` counter, `message` set to the redacted step text, and
  `total` when the job reports one. At most one per second, and only when the
  step or counts changed.
- **Approval pause.** On `awaiting_approval` the call returns at once with the
  next action "ask the user to approve in OpenDeploy at `<address>`" (R16.3).
  After approval the same job id continues; the agent calls `wait_for_job`
  again.
- **Polling cost.** One indexed primary-key read plus up to two more per
  second. Cross-process changes are visible on the next read because both
  processes use the same WAL database (R4.13).

**stdio shutdown and local jobs.** On stdin close, `AgentJobService` waits up to
10 s for local retrieve and comparison work started by this process. It then
aborts what is left through the same `AbortController` that `cancel_job` uses,
writes `storedStatus: 'canceled'` with `nextAction` "the OpenDeploy MCP process
stopped; start the operation again" (`JOB_STOPPED_NEXT_ACTION`), and releases
the Project_Lock (R1.10, R16.9). A canceled job carries no Error_Code, because
cancellation is not a failure; the next action is on the view's `nextAction`.
Validations, deployments, and Pipeline_Run steps already handed to the org are
untouched and tracked by the next lease owner (R16.8). A retrieve whose process
crashed without this shutdown still folds to `failed` through the 30 s
heartbeat rule.

**`cancel_job`.** Delegates by kind and returns the job's new view:

| Kind | Action |
|---|---|
| `validation`, `deployment` | `deployments.cancel(deploymentId)`; if the job is `awaiting_approval`, also `approvals.transition(pending → canceled)` when the Client_Identity matches (same rule as `cancel_approval_request`) |
| `promotion` | `promotions.cancel(projectId, promotionId)`; the Environment_Branch is never changed (LPVC R14.7) |
| `retrieve`, `compare` | same process: abort the `AbortController`; another process: set `cancelRequested`, which the owner polls every 2 s |

These are the same calls the OpenDeploy screens make (R16.10). `cancel` only
requests cancellation; the returned view comes from `foldJob` over the
freshly read records, so the job shows `canceled` only once the deployment,
Pipeline_Run, or job row says `canceled`. Until then it shows `running`, and
the result's `nextAction` is "call wait_for_job". A job already final returns
its view unchanged (idempotent).

**Sweeps.** The lease owner runs `jobs.sweep()` every 30 s with the approval
expiry sweep (one timer, started and stopped with the lease). Finished rows
older than the audit retention period are deleted in the same sweep.

### Idempotency (`mcp/idempotency.ts`) (R18)

```ts
export const IDEMPOTENCY_TTL_MS = 24 * 3_600_000
export const IDEMPOTENCY_IN_FLIGHT_WAIT_MS = 45_000
export const IDEMPOTENCY_STALE_RUNNING_MS = 120_000

export type StoredToolResult = {
  isError: false
  text: string                                      // already redacted
  structuredContent: Record<string, unknown>        // already redacted and capped
  related?: RelatedIds
}
export type IdempotencyBegin =
  | { state: 'new' }
  | { state: 'replay'; result: StoredToolResult }
  | { state: 'conflict' }
  | { state: 'in_flight' }
export type IdempotencyRecord = { key: string; toolName: string; argsHash: string; state: 'running' | 'done'; result: StoredToolResult | null; createdAt: string; completedAt: string | null }

export function fingerprint(toolName: string, args: Record<string, unknown>): string   // sha256 hex
export function createIdempotencyGate(deps): { run(tool, args, key, execute): Promise<GateOutcome> }
```

**Fingerprint.** `sha256(canonicalJson({ tool, args }))`, where `args` is the
parsed input without `idempotencyKey`, and `canonicalJson` sorts object keys
recursively and drops `undefined`. Defaults are applied before hashing, so
`{ limit: 50 }` and `{}` match. Array order is kept, because the order of
`select_changes` ids is part of the call.

**Algorithm (`storage.idempotency.begin`, one transaction, `BEGIN IMMEDIATE`).**

1. `insert into idempotency_keys (key, tool_name, args_hash, state, created_at) values (..., 'running', now) on conflict (key) do nothing`.
   One row inserted → `new`.
2. Otherwise read the row. If `created_at` is more than 24 h old (the purge
   has not run yet) delete it and insert fresh → `new`.
3. If `tool_name` or `args_hash` differs → `conflict` (R18.3).
4. If `state = 'done'` → `replay` with the stored result (R18.2).
5. If `state = 'running'` and `created_at` is more than 120 s old, the first
   caller died. Delete and insert fresh → `new`. A mutating tool returns within
   about 60 s even when it waits on elicitation (45 s), so 120 s is safe.
6. Otherwise `in_flight`. The gate polls the row every 250 ms for up to 45 s
   (R18.4). When it turns `done`, the gate returns the stored result. If it
   disappears (the first call failed and released it), the gate starts over
   from step 1. After 45 s it returns `rate_limited` with
   `details.reason = 'idempotent_call_in_progress'`, which tells the agent to
   retry later.

**What is stored.** Only successful results (`isError: false`), after
redaction and the cap, at most 64 KB. When the handler fails, `release(key)`
deletes the row so a retry after fixing the cause (for example after calling
`validate_deployment`) runs again instead of replaying the refusal. A refusal
is cheap and has no effect, so re-running it is safe. The approval-pending
response of `deploy` on production is a success and is stored, so a retry with
the same key returns the same `awaiting_approval` result (consistent with
R7.6, which would return the same Approval_Request anyway).

**Scope.** Keys are global across tools and transports because the primary key
is the key alone (R18.5), and they are not scoped to a Client_Identity, since
that is self-reported. The same key with another tool or other arguments is a
conflict, which also catches an agent that reuses one constant key.
Replays are audited as normal calls with `outcome: 'replayed'` (see "Audit
log"), and a replayed call does not run the handler, so a replay can never
start a second deployment (R18.2). The 24 h purge runs with the other sweeps and
at start-up.

### Rate limiter (`mcp/rate-limit.ts`) (R20)

```ts
export const LIMITS = { concurrentCalls: 4, concurrentWaits: 2, mutatingPerMinute: 30, httpSessions: 8 } as const
export const WINDOW_MS = 60_000

export interface SessionLimiter {
  /** Takes a slot or refuses. `release` must be called in a finally block. */
  acquire(tool: { name: string; mutating: boolean; isWait: boolean }): { ok: true; release(): void } | { ok: false; limit: 'calls' | 'waits' | 'mutations'; retryAfterSeconds: number }
}
export function createSessionLimiter(deps: { now(): number }): SessionLimiter     // one per MCP_Session
```

- **Concurrent calls.** An integer counter. `wait_for_job` is counted
  separately (R20.1, R20.2), so an agent that waits on two jobs can still call
  `get_job` and other tools. A refusal reports `retryAfterSeconds: 1`.
- **Mutating calls per minute.** A **sliding-window log** per session: an array
  of the timestamps of accepted mutating calls from the last 60 s. A new call
  is accepted when, after dropping entries older than `now - 60_000`, fewer
  than 30 remain. The refusal's `retryAfterSeconds` is
  `ceil((oldest + 60_000 - now) / 1000)`, which is exact.
- **Why a window and not a token bucket.** A bucket with capacity 30 and a
  refill of 30 per minute allows 30 calls at once and then about one every two
  seconds, so up to 60 calls fit in the first minute. R20.3 says at most 30 per
  minute. The window log guarantees that no 60-second interval holds more than
  30 accepted calls, and its memory is at most 30 timestamps per session.
- **What counts.** A call counts when it passes stages 1 to 3 and is a
  mutating tool (`readOnlyHint: false`). Calls refused earlier do not count.
  Idempotent replays count (they are calls). `release` for concurrency runs in
  `finally`, including when the client disconnects (the handler's `signal`
  aborts, the handler returns, the slot frees).
- **HTTP session cap (R20.4).** Enforced in `HttpSessions.handle` with
  the `429` response that carries the same `rate_limited` body shape, because
  the refusal happens before an MCP session exists.
- **Existing limits (R20.6).** Not re-implemented. One running deployment per
  target is `markRunning`'s `target_busy`, and one Pipeline_Run per project is
  the Project_Lock. Both surface as `target_busy` and `project_busy`.

**Why in memory is acceptable.** Every limit is per MCP_Session, and a session
lives in exactly one process: the stdio process for stdio, the Web_App for
HTTP. No other process can see or serve the session, so there is nothing to
share. Counters vanish only when the process restarts, which also ends its
sessions. The limits protect the machine and the org APIs from a runaway
agent, not security boundaries; the actual safety rails (access levels,
approval, the run gate, the Project_Lock, one deployment per target) are all
stored in the Local_Database. An agent that opens many stdio sessions needs the
Local_User to launch each client process, and each one is still bound by the
database-backed rails. The one cross-session limit, 8 HTTP sessions, sits in the
single process that serves HTTP.

### Prompts (`mcp/prompts.ts`) (R21)

Four prompts, registered with `registerPrompt`. MCP prompt arguments are
strings, so the handlers parse them and return an `invalid_input`-style
`McpError` (`InvalidParams`) that lists valid values (Environment labels, stage
names) when one is unknown. Each prompt builds a `user` message; the text is
produced by pure functions so it can be snapshot-tested.

| Prompt | Arguments | Text includes |
|---|---|---|
| `get_started` | none | `buildWorkflowGuide(...)` output (R21.5) |
| `deploy_changes_to_environment` | `target` (Environment label), `source?` (Environment or project label) | the steps `create_deployment`, `list_changes`, `select_changes`, `validate_deployment`, `deploy`, `wait_for_job`, with the labels filled in (R21.2) |
| `promote_story_to_stage` | `storyId`, `stage` (stage name), `project?` | check `get_user_story`, `list_missing_stories`, then `promote_user_stories` one stage at a time with `wait_for_job` after each (R21.3) |
| `fix_failed_deployment` | `deploymentId` | the deployment's component errors and test failures (redacted, capped at 24 KB with a pointer to `get_deployment`), and the steps to fix files, commit, validate again (R21.4) |

When the target Environment's `orgType` is `production`, or the destination
stage is a Production_Stage, the text states: "This step pauses until the Local_User approves it in OpenDeploy. Do not
try to approve it yourself" (R21.6). The check reads the live Environment, not
the argument text. Prompt text passes through `redactResult` (R19.4).
Environments and projects at level `off` do not appear in the argument
completions or the text. While Agent_Access is off, `prompts/list` still lists
the four prompts and `get_started` returns the Workflow_Guide, which tells the
reader that access is off (the guide is a `meta` tool's twin).

**Workflow_Guide (`buildWorkflowGuide`).** One pure function
`(mode, settings, accessLevels, availability) => string`, shared by the
`get_workflow_guide` tool, the `get_started` prompt, and the server
instructions. It always describes the org-to-org flow (create deployment,
select changes, validate, deploy, check). When `serviceAvailable('projects')`,
`('git')`, and `('pipeline')` are all true it adds the version control flow
(retrieve, change files, commit to a User_Story, promote, deploy, check)
(R15.6, R15.7). It lists each Environment with its level and says "pauses for
approval" for each Production_Environment and Production_Stage the agent may
reach at `full-with-approval`, and "not reachable" below that.

### Resources (`mcp/resources.ts`) (R22)

Registered with `registerResource` and `ResourceTemplate`. Every read goes
through `authorize` as a `read` call on the resource's targets (R22.5), and the
result is redacted.

| URI template | MIME | Content | Source |
|---|---|---|---|
| `opendeploy://deployments/{id}` | `application/json` | the `get_deployment` output | deployment row, approval, origin |
| `opendeploy://jobs/{id}` | `application/json` | `AgentJobView` | `jobs.view` |
| `opendeploy://jobs/{id}/log{?cursor}` | `text/plain` | the redacted step log, one line per entry, pages of 48 KB; the last line of a page names the next `cursor` | deployment `progress` steps and errors, `pipeline_run_logs`, or the retrieve or compare step lines |
| `opendeploy://approvals/{id}` | `application/json` | the Approval_Request with its Approval_Binding summary | `approvals.get` |
| `opendeploy://pipelines/{id}` | `application/json` | `get_pipeline` output (stages, Story_Stage_Status) | pipeline service |
| `opendeploy://promotions/{id}` | `application/json` | the Promotion, its latest run, and merge results | `runs.detail` |
| `opendeploy://projects/{id}/sfdx-project.json` | `application/json` | the file text, redacted | `resolveReadablePath` |

Notes:

- **Promotion ids.** Story and promotion ids are sequenced per project (LPVC
  migration 3 uses `(project_id, id)` keys), so `P0001` alone is ambiguous. The
  `{id}` in the promotions resource is `<projectId>:<promotionId>`,
  percent-encoded in the URI (`opendeploy://promotions/<projectId>%3A<promotionId>`).
  Tool outputs include this reference as `promotionRef`, and `get_promotion`
  takes `{ project, promotionId }`.
- **Listing.** `resources/list` returns up to 50 recent resources: each
  accessible Pipeline, the 20 latest deployments, and every running or
  awaiting-approval job. `resources/templates/list` returns the seven templates
  (R22.2). While Agent_Access is off, `resources/list` is empty and `resources/read` fails with
  `ResourceNotFound`.
- **Not found.** An id that does not exist, or a target at level `off`, gives the
  same `ResourceNotFound` error, so a hidden object is not confirmed (R6.7).

**Subscriptions and the change detector.** The server declares
`resources.subscribe`. Each MCP_Session keeps the set of URIs it subscribed to.
Resources change in another process (the Web_App writes an approval, the stdio
process writes a deployment), so the detector reads a **cursor in the
database**, not process memory.

Migration 4 adds a `change_feed` table and triggers (see "Data Models"). Any
write to `deployments`, `approvals`, `agent_jobs`, `pipeline_runs`,
`promotions`, `story_stage_status`, `pipelines`, or `pipeline_stages` upserts
`(entity, entity_id)` into `change_feed` with the next value of a global
sequence. Triggers fire for every process that writes the file, with no hook in
domain code. The memory Storage appends to its own feed in the same methods.

```ts
export interface ChangeDetector {
  start(): void                                   // one timer per process, 2 s
  stop(): void
  subscribe(sessionId: string, uri: string): void
  unsubscribe(sessionId: string, uri: string): void
  dropSession(sessionId: string): void
}
// Each tick:
//   const rows = await storage.changeFeed.since(cursor)          // select ... where seq > :cursor order by seq
//   cursor = max(seq of rows)                                     // advances only after notifying
//   for each row, uris = affectedUris(row)                        // see below
//   for each session with a matching subscribed uri: server.sendResourceUpdated({ uri })
//   for each subscribed project file: compare mtime and size, notify on change
```

`affectedUris` maps a feed row to URIs: `deployment` → the deployment URI plus
the job URIs and log URIs of every `agent_jobs` row whose `deployment_id`
matches; `approval` → the approval URI plus the job and deployment URIs it is
bound to; `promotion` and `pipeline_run` → the promotion URI plus linked jobs;
`story_stage_status`, `pipelines`, and `pipeline_stages` (feed entity `project`)
→ the project's pipeline URI. The first tick reads the current maximum and
notifies nothing, so a new process does not replay history. Latency is the
tick (2 s) plus the writer's commit, inside the 5 s bound (R22.4, R4.13). The
cost is one `select max(seq)` per tick (an index lookup) when nothing changed.
The feed holds one row per entity, so it is bounded by the number of rows in
the source tables, and a sweep deletes feed rows older than 7 days.

### Audit log (`mcp/audit.ts`) (R23)

Every `tools/call` ends with one `agent_audit` row, written in a `finally`
after the result is final (stage 9), including refusals (`denied`), failures
(`error`), idempotent replays (`replayed`), and successes (`ok`). Approval
lifecycle events are rows of `kind: 'approval'`.

```ts
export type AuditOutcome = 'ok' | 'error' | 'denied' | 'replayed'
export type ApprovalEvent = 'created' | 'approved' | 'rejected' | 'expired' | 'invalidated' | 'canceled' | 'failed_to_start'

export type NewAuditEntry = {
  kind: 'tool' | 'approval'
  at: string                         // ISO-8601, set by the writer
  transport: 'stdio' | 'http' | null // null for approvals decided in the UI
  sessionId: string | null
  clientName: string | null; clientVersion: string | null
  toolName: string | null            // kind 'tool'
  category: ToolCategory | null
  approvalEvent: ApprovalEvent | null
  channel: 'ui' | 'mcp-elicitation' | 'agent' | 'system' | null   // who caused an approval event; 'system' for expiry and invalidation
  outcome: AuditOutcome
  errorCode: ErrorCode | null
  argumentsJson: string              // redacted, at most 4096 bytes of valid JSON
  argumentsTruncated: boolean
  durationMs: number | null
  environmentIds: string[]; projectId: string | null
  deploymentId: string | null; promotionId: string | null; pipelineRunId: string | null
  storyId: string | null; approvalId: string | null; jobId: string | null
  summary: string                    // redacted, at most 500 characters
}
export type AuditEntry = NewAuditEntry & { id: number }
export type AuditFilter = { client?: string; tool?: string; outcome?: AuditOutcome; since?: string; until?: string; relatedId?: string; kind?: 'tool' | 'approval'; cursor?: string; limit: number }
```

- **Arguments (R23.2).** `truncateArguments(args)`: deep `redactResult`, then
  serialize. If the UTF-8 length is above 4096 bytes: cut strings longer than
  256 characters to a prefix plus `…(<n> chars)`, keep the first 20 items of
  arrays with a final `"…(<n> more)"`, and serialize again. If it is still
  above 4096 bytes, store `{"_truncated":true,"preview":"<first 3500 bytes of the
  serialized text, escaped>"}`. The result is always valid JSON of at most
  4096 bytes, and `argumentsTruncated` records that something was cut.
  Idempotency keys are kept (they are not secrets). The `Authorization` header
  and the token never reach the writer: the pipeline hands it only the
  `params.arguments` of the call (R3.5).
- **Related ids (R23.1).** Handlers return `related` in `HandlerResult`; the
  pipeline copies it. A refusal before the handler runs stores the ids it could
  resolve from the arguments (`TargetRef`s).
- **Approval entries (R23.3).** `ApprovalService` is the only writer of approval
  status. `storage.approvals.create` and `storage.approvals.transition` take an
  optional `audit: NewAuditEntry` that the SQLite implementation inserts in the
  same transaction as the status change, so an approval cannot change without
  its entry. `channel` is `ui` or `mcp-elicitation` for an approval, `agent`
  for `cancel_approval_request`, and `system` for expiry and invalidation. The
  Local_User's reject in the UI is `ui`.
- **Never blocks the call.** A failing append is logged once per minute on
  stderr and does not change the tool result. The failed audit is the one case
  where R23.1 can be missed, and the log line says so.
- **Retention (R23.4 to R23.6).** `agent_settings.audit_retention_days`
  (default 90, `check between 1 and 3650`). `PATCH /api/agent/settings` rejects
  a value outside the range with 400 `invalid_retention` and keeps the stored
  value (R23.5). `AuditRetentionSweep.run(now)` computes
  `cutoff = now - days * 86_400_000` and deletes rows with `at < cutoff`, so a
  row exactly at the cutoff is kept. It runs at process start and every 24 h in
  both the Web_App and the stdio process (deleting is idempotent, so no lease is
  needed). The same sweep applies the same period to finished `agent_jobs`,
  `idempotency_keys` older than 24 h, terminal `approvals`, and `agent_origins`
  rows whose entity is gone. Approvals older than the period are not purged
  while `pending`.
- **Through the Storage_Interface (R23.7).** `storage.agentAudit.append`, `list`
  (newest first, keyset cursor on `id`), and `purgeOlderThan`.

### Agent access settings, approvals, and activity in the UI (R24, R25)

The screens follow the existing conventions: a server page under
`app/(workspace)/...` that renders a client `components/*-screen.tsx`; route
handlers in `app/api/**/route.ts` with `export const runtime = 'nodejs'`, a zod
schema for the body parsed by `parseJsonBody`, and `withApiErrors` around the
body, with `jsonError(status, code, message)` for refusals. Every route is
under `/api`, so `proxy.ts` already applies the Host check and the strict
Origin rule (R24.7). No route reads or returns the MCP_Token except the one
response that creates it.

**Routes.**

| Route | Method | Body or query | Result | Notes |
|---|---|---|---|---|
| `/api/agent/settings` | GET | none | `{ enabled, httpEnabled, elicitationApproval, auditRetentionDays, httpAddress, tokenExists }` | |
| `/api/agent/settings` | PATCH | any of `enabled`, `httpEnabled`, `elicitationApproval`, `auditRetentionDays` | the settings, plus `token: string \| null` | Turning `enabled` on calls `accessLevels.fillMissing` for every Environment and project (R6.5). Turning `httpEnabled` on calls `tokenService.ensure()`; the new token is in this one response only (R3.3). Turning it off calls `getHttpSessions().closeAll()` (R3.6). `auditRetentionDays` outside 1 to 3650 gives 400 `invalid_retention` and changes nothing (R23.5). |
| `/api/agent/token/rotate` | POST | none | `{ token }` | Shown once (R3.4). |
| `/api/agent/access` | GET | none | `{ environments: [{ id, label, orgType, isProduction, level }], projects: [{ id, label, level }], productionStages: [{ projectId, stageName, environmentLabel }] }` | Production flags come from `orgType` and the Pipeline's last stage (R24.3). |
| `/api/agent/access/[scope]/[id]` | PUT | `{ level }` | `{ scope, id, level }` | `scope` is `environment` or `project`; unknown id gives 404. |
| `/api/agent/sessions` | GET | none | `{ sessions: [{ id, transport, clientName, clientVersion, startedAt }] }` | Reads `agent_sessions` (below), rows with a heartbeat in the last 30 s (R24.6). |
| `/api/agent/config` | GET | `client`, `transport=stdio\|http` | `{ client, snippet, filePath, notes[] }` | Same code as the CLI (below), so the screen and `opendeploy mcp config` print the same text (R24.5). |
| `/api/agent/activity` | GET | `client`, `tool`, `outcome`, `since`, `until`, `relatedId`, `cursor`, `limit` | `{ items: AuditEntry[], nextCursor }` | Newest first (R25.6, R25.7). |
| `/api/approvals` | GET | `status` (repeatable), `countOnly=1` | `{ approvals: ApprovalView[] }` or `{ pending: number }` | Runs `evaluate` on each pending request first, so expired ones do not count. |
| `/api/approvals/[id]` | GET | none | `ApprovalDetailView` | Changes, comparison link, validation, test level, quick deploy eligibility, promotion stories and branch (R25.3). |
| `/api/approvals/[id]/approve` | POST | `{ typedLabel }` | `{ approval, deployment }` | `approvals.approve(id, typedLabel, { kind: 'ui' })`. Mismatch gives 400 `confirmation_mismatch`; `expired`, `invalidated`, `not_pending` give 409; `failed_to_start` gives 409 with the gate reasons from `serviceFailureResponse`. |
| `/api/approvals/[id]/reject` | POST | none | `{ approval }` | |

Agent access is switched on by a PATCH from the screen only. No MCP tool can
reach these routes: the MCP_Server runs in another process, never calls the
Web_App over HTTP, and the routes require the browser's own Origin.

**Sessions table.** The Web_App can list its own HTTP sessions from memory but
not the stdio sessions that live in other processes. `agent_sessions`
(`session_id`, `transport`, `client_name`, `client_version`, `owner_id`,
`started_at`, `heartbeat_at`) is written when a session initializes,
heartbeated every 10 s, and deleted on close. Rows with a heartbeat older than
30 s are ignored by the API and deleted by the sweep, so a crashed process
disappears from the list.

**Agent access screen** (`app/(workspace)/settings/agent/page.tsx`,
`components/agent-access-screen.tsx`). Reached from a new header link
`AgentAccessLink` next to `SettingsLink`. Sections, top to bottom:

1. **Agent access** switch, with a one-line state ("Off. Agents get
   `agent_access_off` from every tool except the guide.").
2. **Transports.** stdio is always listed ("started by your MCP client"). HTTP
   has a switch and shows `http://127.0.0.1:<port>/mcp` while on.
3. **Token** (visible while HTTP is on): a one-time reveal panel with a copy
   button when the token is just created or rotated, plus a Rotate button with
   a confirmation ("the old token stops working at once"). After the panel is
   closed, the screen shows only "A token exists. Created <time>."
4. **Levels.** A table of Environments, each with org type, a "Production"
   chip, and a select for the four levels; then the Local_Projects, each with a
   select; then a read-only list of Production_Stages ("approval required
   here"). A change is one PUT and takes effect on the next tool call (R6.3).
5. **Approvals.** The Elicitation_Approval switch with the reason text: "Some
   MCP clients let an agent answer prompts automatically, so a label typed into
   a prompt is weaker proof than typing it here." (R8.6).
6. **Audit retention.** A number input, 1 to 3650 days, default 90.
7. **Connect a client.** Tabs for `claude-code`, `claude-desktop`, `cursor`,
   `kiro`, `vscode`, `generic`, each with a copy button, the file path, and a
   stdio or HTTP selector (HTTP only while on, and not for `claude-desktop`).
8. **Open sessions.** The `/api/agent/sessions` table, refreshed every 10 s.

**Approvals inbox** (`app/(workspace)/approvals/page.tsx`,
`components/approvals-inbox.tsx`, `components/approval-detail.tsx`). The list
shows target label, kind (deployment or promotion), Client_Identity, requested
time, and a countdown to expiry (R25.2). The detail screen shows the data in
R25.3 and an Approve form that reuses the typed-label rule of the existing
review screen: it takes `canConfirm(typed, label)` from
`deployment-review-screen.tsx`, moved to `lib/deployments/confirm.ts` so both
screens import one function (`promotion-detail.tsx` has its own
`typedLabelMatches`, which becomes a re-export of the same function). Approve
is disabled until the typed text matches exactly (R7.7). The server still
re-checks it.

**Header badge.** `components/approvals-link.tsx` shows "Approvals" with a count
badge from `GET /api/approvals?status=pending&countOnly=1`, fetched on mount,
every 10 s, and on window focus (R25.1). It sits in the dashboard header next
to `ProjectsLink` and `SettingsLink`, and also on pages that render a header
(`projects`, `settings`). `lib/dashboard-banners.ts` gains a banner
`pending_approvals`, so the dashboard also says so in text.

**Agent labels and activity.** `lib/agent/origins.ts` exposes
`originsFor(entity, ids)`, a read of `agent_origins`. The deployments list and
detail routes, the promotions routes, and the stories routes add
`startedBy: { kind: 'agent', client, version } | null` to each item.
`components/agent-badge.tsx` renders "Agent · <client name>" and is placed in
list rows and detail headers (R25.5). The deployment review and promotion
screens add an **Agent activity** panel that calls
`/api/agent/activity?relatedId=<id>` (R25.7). The global feed is
`app/(workspace)/settings/agent/activity/page.tsx`, with filters for client,
tool, outcome, and date (R25.6).

**Interaction with a human start.** When the Local_User deploys the same
deployment from the screens (R7.16), `deployments.start` calls
`approvals.recheckForDeployment`. A deployment that is no longer `queued`
cancels its pending Approval_Requests (status `canceled`, event channel
`system`), so an old agent request cannot be approved after the human acted.

**Existing code that changes.**

| File | Change |
|---|---|
| `app/(workspace)/dashboard/page.tsx` | header gains `AgentAccessLink` and `ApprovalsLink` |
| `components/deployment-list.tsx`, `deployment-console.tsx` | Agent badge; `awaiting_approval` display status |
| `components/deployment-review-screen.tsx` | `canConfirm` moved to `lib/deployments/confirm.ts`; a banner when an Approval_Request is pending; Agent activity panel |
| `components/promotion-detail.tsx` | `awaiting_approval` run status; Agent badge; Agent activity panel |
| `components/stories-screen.tsx` | Agent badge on stories created by an Agent |
| `components/status-indicator.tsx`, `pipeline-board.tsx`, `lib/pipeline/status.ts` | the derived `awaiting_approval` state |
| `lib/deployments/view.ts` | `DeploymentView.approval` and `displayStatus` ("Production approval") |
| `lib/dashboard-banners.ts` | `pending_approvals` banner |
| `app/api/deployments/route.ts`, `[id]/route.ts`, promotion and story routes | `startedBy`, `approval` fields |
| `lib/environments/registry.ts`, `lib/projects/registry.ts` | call `fillMissing` on save while Agent_Access is on; call `remove` on delete ("Storage_Interface additions" cleanup hooks) |

### Client setup commands (`cli/mcp-config.ts`, `cli/mcp-install.ts`) (R5)

```ts
export const MCP_CLIENTS = ['claude-code', 'claude-desktop', 'cursor', 'kiro', 'vscode', 'generic'] as const
export type McpClientName = typeof MCP_CLIENTS[number]

export type ConfigContext = {
  nodePath: string                    // process.execPath, absolute (R5.3)
  entryPath: string                   // realpath of bin/opendeploy.mjs, absolute
  dataDir: string                     // OPENDEPLOY_DATA_DIR in effect
  orgSource: 'cli' | 'sample'         // OPENDEPLOY_ORG_SOURCE in effect
  httpUrl: string                     // http://127.0.0.1:<port>/mcp
  platform: NodeJS.Platform; home: string; cwd: string; appData?: string
}
export type ClientConfig = {
  client: McpClientName
  serversKey: 'mcpServers' | 'servers'                  // VS Code uses 'servers'
  entry: Record<string, unknown>                        // the value stored under serversKey.opendeploy
  document: Record<string, unknown>                     // the whole snippet, valid JSON
  filePath(scope: 'user' | 'project'): string | null
  notes: string[]                                       // printed on stderr, never part of the JSON
}
export function buildClientConfig(client: McpClientName, ctx: ConfigContext, opts: { http: boolean }): ClientConfig | { error: string }
export function renderSnippet(config: ClientConfig): string        // JSON.stringify(document, null, 2) + '\n'
```

`opendeploy mcp config --client <name> [--http]` prints `renderSnippet` to
standard output and `notes` to standard error, so the output pipes into a file
or `jq` unchanged (R5.1). An unknown client name exits 2 with the supported
list. `generic` has the same shape as `cursor` without file hints.

**Shapes and locations** (the web search results behind this table are in
"Sources"):

| Client | Top-level key | stdio entry | HTTP entry | File (user / project) |
|---|---|---|---|---|
| `claude-code` | `mcpServers` | `{ "type": "stdio", "command", "args", "env" }` | `{ "type": "http", "url", "headers": { "Authorization": "Bearer ${OPENDEPLOY_MCP_TOKEN}" } }` | project `.mcp.json` in the repo root; user scope lives in `~/.claude.json` and is added with `claude mcp add-json --scope user` |
| `claude-desktop` | `mcpServers` | `{ "command", "args", "env" }` | not supported; `--http` exits 2 and says use stdio | macOS `~/Library/Application Support/Claude/claude_desktop_config.json`; Windows `%APPDATA%\Claude\claude_desktop_config.json` |
| `cursor` | `mcpServers` | `{ "type": "stdio", "command", "args", "env" }` | `{ "url", "headers": { "Authorization": "Bearer ${env:OPENDEPLOY_MCP_TOKEN}" } }` | user `~/.cursor/mcp.json`; project `.cursor/mcp.json` |
| `kiro` | `mcpServers` | `{ "command", "args", "env", "disabled": false, "autoApprove": [] }` | `{ "url", "headers": { "Authorization": "Bearer <OPENDEPLOY_MCP_TOKEN>" }, "disabled": false, "autoApprove": [] }` | user `~/.kiro/settings/mcp.json`; workspace `.kiro/settings/mcp.json` |
| `vscode` | `servers` | `{ "type": "stdio", "command", "args", "env" }` | `{ "type": "http", "url", "headers": { "Authorization": "Bearer ${input:opendeploy-token}" } }` plus a top-level `inputs` entry (`promptString`, `password: true`) | workspace `.vscode/mcp.json`; user profile via the command "MCP: Open User Configuration" |
| `generic` | `mcpServers` | `{ "command", "args", "env" }` | `{ "url", "headers": { "Authorization": "Bearer <OPENDEPLOY_MCP_TOKEN>" } }` | none |

Design points:

- **stdio entry values.** `command` is the absolute Node path, `args` is
  `[entryPath, "mcp"]`, and `env` is
  `{ OPENDEPLOY_DATA_DIR: <dataDir>, OPENDEPLOY_ORG_SOURCE: <orgSource> }`
  (R5.3). `JSON.stringify` escapes Windows backslashes. The command is `node`
  by absolute path, so the `cmd /c` wrapper that Claude Code needs on native
  Windows for `npx` is not needed.
- **HTTP entries never contain the token** (R5.4). They use each client's own
  secret mechanism: environment-variable expansion where the client documents
  it (Claude Code `${VAR}`, Cursor `${env:VAR}`), a prompted input for VS Code,
  and a visible placeholder otherwise. The settings screen shows the real token
  once, next to the placeholder, with the instruction to put it in that
  variable.
- **Kiro `autoApprove` is empty.** Kiro prompts for each tool call. The README
  suggests adding the read-only tools if the Local_User wants fewer prompts.
  OpenDeploy does not add any, because an auto-approved mutating tool would
  skip the client-side confirmation the Local_User may rely on.
- **Notes** (stderr) name the file path for each scope and warn that the
  snippet contains absolute paths from this machine, so a project-scope file
  should not be committed.

**`opendeploy mcp install --client <name> [--scope user|project] [--http] [--yes]`.**
The target is `filePath(scope)`. Default scope is `user`, except `claude-code`,
where only `project` writes a file; its `user` scope prints the
`claude mcp add-json --scope user opendeploy '<json>'` command instead of
editing `~/.claude.json`, which Claude Code itself rewrites often. Steps:

1. Read the file (absent is fine: it will be created, with parent folders).
2. Parse with `jsonc-parser` (`parse(text, errors, { allowTrailingComma: true })`).
   Several of these files allow comments (VS Code `mcp.json`), so a strict
   `JSON.parse` would reject valid files. Any parse error leaves the file
   untouched, prints the snippet and the file path, and exits 2 (R5.8).
3. If `<serversKey>.opendeploy` already deep-equals the new entry, print "already
   up to date", write nothing, make no backup, exit 0 (R5.7).
4. Show the file path and the entry that will be added or replaced (old and new
   when replacing). Ask `Write this change? [y/N]` on stdin. Without a TTY and
   without `--yes`, refuse and exit 2. `--yes` skips the question only (R5.5).
5. Copy the file to `<file>.opendeploy-backup-<YYYYMMDDHHmmss>` in the same
   folder (R5.6). No backup when the file did not exist.
6. Locate the edit with `jsonc-parser`'s `parseTree` and `findNodeAtLocation`,
   and apply it with `applyEdits` as one text insertion (new server or new
   `<serversKey>` object) or one value replacement (existing `opendeploy`
   entry), indented to match the file, so every other byte, including comments
   and other servers, stays as it was (R5.6). `modify` is not used: with
   `formattingOptions` it re-indents the neighbouring lines, and without them it
   writes the entry as one compact line. For VS Code with HTTP, the `inputs` entry is added
   the same way, only when no input with the same `id` exists.
7. Write to a temporary file in the same folder, then rename over the target.
8. Re-parse the result and check that, with `opendeploy` removed, it deep-equals
   the original parse. If not, restore the backup and exit 1.

`applyEntry(text, serversKey, entry)` is a pure function so it can be tested
with generated documents.

**Sources.** File locations and shapes were checked against these pages. Content
from web sources was rephrased for compliance with licensing restrictions.

- Kiro: [MCP configuration](https://kiro.dev/docs/mcp/configuration/) documents
  `mcpServers`, `command`, `args`, `env`, `disabled`, `autoApprove`, remote
  `url` and `headers`, and the two files `.kiro/settings/mcp.json` and
  `~/.kiro/settings/mcp.json`, with the workspace file taking precedence.
- VS Code: [MCP configuration reference](http://code.visualstudio.com/docs/copilot/reference/mcp-configuration)
  describes a top-level `servers` object in `mcp.json` in the workspace or user
  profile, and [Add MCP servers in VS Code](https://code.visualstudio.com/docs/agent-customization/mcp-servers)
  describes the `MCP: Add Server` flow. A newer workspace-root `.mcp.json` is
  also read by recent versions; this design writes `.vscode/mcp.json` because it
  is the documented, long-standing location.
- Cursor: [Cursor MCP docs](https://docs.cursor.com/advanced/model-context-protocol)
  and [MCP integrations](https://cursor.com/help/customization/mcp). The
  `mcpServers` object with `command`, `args`, `env` (stdio) and `url` (remote),
  global `~/.cursor/mcp.json` and project `.cursor/mcp.json`, and `${env:NAME}`
  interpolation come from the secondary guides [mcp.so](https://mcp.so/blog/cursor-mcp-setup)
  and [eseospace](https://eseospace.com/blog/cursor-mcp-json-setup/), which the
  Cursor pages summarize. The implementation task re-checks them against the
  current Cursor documentation.
- Claude Desktop: [Connect to local MCP servers](https://modelcontextprotocol.io/docs/2026-07-28/develop/connect-local-servers)
  and the location guides ([macOS and Windows paths](https://claude-media.com/articles/claude-desktop-mcp-config)).
  The Windows Store (MSIX) build of Claude Desktop can read a virtualized copy
  of this file, so the notes tell the user to open it with Settings → Developer
  → Edit Config when the plain path has no effect
  ([picassoia](https://blog.picassoia.com/claude-desktop-mcp-config-file-location-json-example-and-setup)).
- Claude Code: the `.mcp.json` project file, the `mcpServers` object, the
  `type` field (`stdio`, `http`, `sse`), scopes, and `claude mcp add` come from
  the official docs at code.claude.com/docs/en/mcp as summarized by
  [this guide](https://dev.to/giuliano_buzetti_e1ce3412/adding-mcp-servers-to-claude-code-remote-local-and-team-setups-that-actually-connect-dj0)
  and [this one](https://www.host-tracker.com/en/learn/ai-assistants/claude-code-mcp-json-config).
  The official page could not be fetched in this run, so the implementation task
  checks the `.mcp.json` shape once against it.

New dependency: `jsonc-parser` (MIT, no dependencies), used by the CLI bundle
only.

### Sample mode (`mcp/`, `lib/salesforce/sample-gateway.ts`) (R26)

Sample mode needs no new MCP code paths. `OPENDEPLOY_ORG_SOURCE=sample` makes
`getOrgGateway()` return `SampleOrgGateway` (`lib/salesforce/index.ts`), so the
domain services the tools call never start the Salesforce_CLI (R26.3). The
MCP-specific pieces are:

- **No CLI process.** The sample-mode test builds the services with a
  `CliRunner` that throws on use and asserts the full flow in "Testing"
  completes with zero calls. `serviceAvailable` and the tools never construct
  `CliOrgGateway` in sample mode.
- **Data.** The stdio start-up runs the same sample seeding as the Web_App
  (`seedSampleGit`, start-up step 4). It creates the sample Local_Project, the
  Pipeline `dev1 → int → uat → main` over the Environments Dev, QA, UAT, and
  Production (`SAMPLE_STAGES` in `lib/pipeline/sample.ts`), and the sample
  stories. Because it is idempotent, whichever process starts first seeds. The
  implementation task confirms that seeding also saves the four sample orgs as
  Environments and fills their Agent_Access_Levels (R6.5), and adds the save if
  it does not.
- **`sample-prod` is production.** The Environment labelled Production uses the
  org `sample-prod`. Its `orgType` comes from `classifyOrg` on the sample org
  record (not a sandbox, not a scratch org), so it is `production` through the
  normal path with no special case in MCP code (R26.2). A test asserts
  `orgType === 'production'` for it.
- **Mode isolation (R26.4).** Every storage read the tools make is filtered by
  `mode` (`deployments.list`, `projects.list`, stories, `environments`), as the
  screens do. `agent_jobs` carries `mode`, and `jobs.view` returns `not_found`
  for a row of the other mode.
- **Instructions (R26.5).** `buildServerInstructions` prefixes "Sample data is
  in use: no Salesforce org is contacted." when the mode is `sample`.

**How two processes share simulated jobs.** A sample job id encodes its start
time, component count, and test count, so its progress is a function of the id
and the clock (`sample-<kind>-<startedAt>-<components>-<tests>-<suffix>`).
Both processes compute the same progress with no shared memory. The only
mutable part, cancellation, is in `sample_job_cancellations` ("Sample-job state"), written
by `cancel`. The Job_Monitor (whichever process holds the lease) writes the
resulting status into `deployments`; the other process reads it from there.
Agent_Jobs, Approval_Requests, and the change feed are database rows, so an
approval typed in the Web_App is seen by the stdio process's `wait_for_job`
within one poll (about 1 s).

```mermaid
sequenceDiagram
    participant A as Agent (MCP_Client)
    participant S as opendeploy mcp (stdio, holds the lease)
    participant DB as Local_Database
    participant W as Web_App (browser user)
    A->>S: create_deployment Dev to Production, select_changes
    A->>S: validate_deployment
    S->>DB: deployment.validation running, Agent_Job
    S->>S: Job_Monitor tick reads sample report, writes succeeded
    A->>S: wait_for_job, then deploy
    S->>DB: ApprovalService.request, Approval_Request AP0001 pending
    S-->>A: status awaiting_approval, approval address
    A->>S: wait_for_job returns reason awaiting_approval
    W->>DB: POST /api/approvals/AP0001/approve with typed label "Production"
    W->>DB: deployments.start, deployment running, approval consumed
    S->>S: Job_Monitor tick reads sample report, writes succeeded
    A->>S: wait_for_job returns settled true, succeeded
```


### Storage_Interface additions (`lib/storage/types.ts`, `memory.ts`, `sqlite/`)

New namespaces on `Storage`. Each has a memory implementation and a SQLite
implementation that pass one shared contract test
(`mcp.equivalence.property.test.ts`), as the LPVC tables do.

```ts
export type AccessScope = 'environment' | 'project'

export type AgentSettings = {
  enabled: boolean               // Agent_Access, default false
  httpEnabled: boolean           // default false
  elicitationApproval: boolean   // default false
  auditRetentionDays: number     // 1 to 3650, default 90 (R23.4, R23.5); set() rejects values outside the range
}

export interface AgentStorage {
  agentSettings: {
    get(): Promise<AgentSettings>
    set(patch: Partial<AgentSettings>): Promise<AgentSettings>
  }
  accessLevels: {
    get(scope: AccessScope, scopeId: string): Promise<AgentAccessLevel | null>
    list(scope?: AccessScope): Promise<{ scope: AccessScope; scopeId: string; level: AgentAccessLevel }[]>
    set(scope: AccessScope, scopeId: string, level: AgentAccessLevel): Promise<void>
    /** Gives `full-with-approval` to every id without a stored level (R6.5). Returns the ids it set. */
    fillMissing(scope: AccessScope, ids: readonly string[]): Promise<string[]>
    remove(scope: AccessScope, scopeId: string): Promise<void>
  }
  mcpToken: {
    get(): Promise<{ hash: string; createdAt: string; rotatedAt: string | null } | null>
    /** Replaces the hash in one transaction. */
    replace(hash: string, now: string): Promise<void>
  }
  approvals: {
    /** `audit` is inserted in the same transaction as the change (R23.3). */
    create(input: NewApprovalRequest, audit?: NewAuditEntry): Promise<ApprovalRequest>
    get(id: string): Promise<ApprovalRequest | null>
    /** The pending request with this bindingHash, if any (R7.6). */
    findPendingByBinding(bindingHash: string): Promise<ApprovalRequest | null>
    list(filter?: { status?: ApprovalStatus[]; deploymentId?: string; limit?: number }): Promise<ApprovalRequest[]>
    /** Compare-and-set on `from`. Returns null when the current status is not in `from`. */
    transition(id: string, from: readonly ApprovalStatus[], to: ApprovalStatus, patch?: ApprovalPatch, audit?: NewAuditEntry): Promise<ApprovalRequest | null>
    dueForExpiry(now: string): Promise<ApprovalRequest[]>
  }
  idempotency: {
    begin(key: string, toolName: string, argsHash: string, now: string): Promise<IdempotencyBegin>
    complete(key: string, result: StoredToolResult, now: string): Promise<void>
    /** Deletes a `running` row after a failed first call, so a retry runs again. */
    release(key: string): Promise<void>
    get(key: string): Promise<IdempotencyRecord | null>
    purgeOlderThan(cutoff: string): Promise<number>
  }
  agentAudit: {
    append(entry: NewAuditEntry): Promise<AuditEntry>
    list(filter: AuditFilter): Promise<{ items: AuditEntry[]; nextCursor: string | null }>   // newest first
    /** Deletes rows with `at < cutoff` (strictly older). Returns the count. */
    purgeOlderThan(cutoff: string): Promise<number>
  }
  agentJobs: {
    create(record: NewAgentJob): Promise<AgentJobRecord>
    get(id: string): Promise<AgentJobRecord | null>
    update(id: string, patch: Partial<AgentJobPatch>): Promise<AgentJobRecord | null>
    heartbeat(id: string, ownerId: string, now: number): Promise<void>
    findByDeployment(deploymentId: string): Promise<AgentJobRecord[]>
    listActive(): Promise<AgentJobRecord[]>                  // stored_status = 'running'
    purgeFinishedOlderThan(cutoff: string): Promise<number>
  }
  agentOrigins: {
    record(entity: 'deployment' | 'promotion' | 'story', projectId: string, entityId: string, client: ClientIdentity | null, sessionId: string | null): Promise<void>
    get(entity: 'deployment' | 'promotion' | 'story', projectId: string, ids: readonly string[]): Promise<Map<string, ClientIdentity>>
  }
  agentSessions: {
    upsert(row: AgentSessionRow): Promise<void>
    heartbeat(sessionId: string, now: number): Promise<void>
    remove(sessionId: string): Promise<void>
    listLive(now: number, maxAgeMs: number): Promise<AgentSessionRow[]>
    purgeStale(now: number, maxAgeMs: number): Promise<number>
  }
  changeFeed: {
    currentSeq(): Promise<number>
    since(seq: number): Promise<{ entity: string; entityId: string; seq: number }[]>   // ascending by seq
    purgeOlderThan(cutoffSeq: number): Promise<number>
  }
  monitorLease: {
    /** The single upsert shown above. Returns true when `ownerId` owns the lease afterwards. */
    acquireOrRenew(input: { ownerId: string; ownerKind: 'web' | 'mcp-stdio'; pid: number; now: number; ttlMs: number }): Promise<boolean>
    release(ownerId: string): Promise<void>
    get(): Promise<MonitorLeaseRecord | null>
  }
  projectLocks: {
    acquire(input: { projectId: string; holderId: string; operation: string; now: number; ttlMs: number }): Promise<{ ok: true } | { ok: false; heldBy: ProjectLockHolder }>
    renew(projectId: string, holderId: string, now: number, ttlMs: number): Promise<boolean>
    release(projectId: string, holderId: string): Promise<void>
    holder(projectId: string, now: number): Promise<ProjectLockHolder | null>
  }
  sampleJobs: {
    getCanceledAt(jobId: string): Promise<number | null>
    setCanceled(jobId: string, canceledAt: number): Promise<void>   // first write wins
  }
}
// Storage = Storage & AgentStorage
```

`IdempotencyBegin` is `{ state: 'new' } | { state: 'replay'; result } | { state: 'conflict' } | { state: 'in_flight' }`.
The types `NewAuditEntry`, `AuditEntry`, and `AuditFilter` are in "Audit log",
`StoredToolResult` and `IdempotencyRecord` are in "Idempotency", and
`AgentJobRecord` is in "Agent_Jobs and `wait_for_job`".

Cleanup hooks (no cascade, because scope ids are polymorphic): removing an
Environment calls `accessLevels.remove('environment', id)`, removing a
Local_Project calls `accessLevels.remove('project', id)`, and saving an
Environment or Local_Project while `enabled` calls `fillMissing` (R6.5). A
project the agent creates calls `accessLevels.set('project', id,
'full-with-approval')` explicitly (R6.12). Both memory and SQLite
`monitorLease.acquireOrRenew` and `projectLocks.acquire` implement the same
"free or expired or mine" rule; the memory versions take a clock argument so
the equivalence test controls time.

## Data Models

### SQLite schema (migration 4)

`lib/storage/sqlite/migrations.ts` has versions 1 to 3, so this is
**migration 4**, `name: 'mcp_server'`. It only adds tables and indexes, so it
is safe inside the runner's transaction and needs no table rebuild. All
timestamps that are compared in SQL (`lease`, `lock`) are integer epoch
milliseconds. Display timestamps are ISO-8601 text, like the other tables.

```sql
-- Global agent settings (R6.1, R2.1, R8.1). One row.
create table agent_settings (
  id integer primary key check (id = 1),
  enabled integer not null default 0 check (enabled in (0, 1)),
  http_enabled integer not null default 0 check (http_enabled in (0, 1)),
  elicitation_approval integer not null default 0 check (elicitation_approval in (0, 1)),
  audit_retention_days integer not null default 90 check (audit_retention_days between 1 and 3650), -- R23.4, R23.5
  updated_at text not null
);
insert into agent_settings (id, updated_at) values (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- Per-Environment and per-project Agent_Access_Level (R6.4). scope_id is polymorphic, so no foreign key.
create table agent_access_levels (
  scope text not null check (scope in ('environment', 'project')),
  scope_id text not null,
  level text not null check (level in ('off', 'read-only', 'non-production', 'full-with-approval')),
  updated_at text not null,
  primary key (scope, scope_id)
);

-- The hash of the MCP_Token (R3.2). One row; absent until the HTTP transport is first turned on.
create table mcp_token (
  id integer primary key check (id = 1),
  token_hash text not null check (length(token_hash) = 64),
  created_at text not null,
  rotated_at text
);

-- Approval_Requests (R7).
create table approval_counters (
  id integer primary key check (id = 1),
  next_value integer not null
);
insert into approval_counters (id, next_value) values (1, 1);

create table approvals (
  id text primary key,                                   -- 'AP0001'
  kind text not null check (kind in ('deployment', 'promotion')),
  status text not null check (status in
    ('pending','approved','consumed','rejected','expired','invalidated','canceled','failed_to_start')),
  deployment_id text not null,
  project_id text,                                       -- promotions
  promotion_id text,
  selection_hash text not null,
  validation_id text not null,
  target_environment_id text not null,
  target_label text not null,
  test_level text not null check (test_level in ('NoTestRun','RunLocalTests','RunAllTestsInOrg')),
  branch_commit text,                                    -- Promotion_Branch head, promotions only
  binding_hash text not null check (length(binding_hash) = 64),
  client_name text,
  client_version text,
  agent_job_id text,
  requested_at text not null,
  expires_at text not null,
  decided_at text,
  approver_channel text check (approver_channel is null or approver_channel in ('ui', 'mcp-elicitation')),
  approver_client text,
  failure_reasons text not null default '[]' check (json_type(failure_reasons) = 'array'),
  invalidated_by text check (invalidated_by is null or invalidated_by in
    ('selection','validation','target','test_level','branch_commit','deployment_gone'))
);
create index approvals_status_expiry on approvals (status, expires_at);
create index approvals_deployment on approvals (deployment_id, requested_at desc);
-- At most one pending request per binding (R7.6): enforced by the database, not only by code.
create unique index approvals_one_pending_per_binding on approvals (binding_hash) where status = 'pending';

-- Idempotency_Keys (R18). Retention 24 h, purged by the sweep.
create table idempotency_keys (
  key text primary key check (length(key) between 1 and 128),
  tool_name text not null,
  args_hash text not null check (length(args_hash) = 64),
  state text not null check (state in ('running', 'done')),
  result text,                                           -- JSON StoredToolResult, redacted, when done
  created_at text not null,
  completed_at text
);
create index idempotency_created on idempotency_keys (created_at);

-- Agent_Activity_Log (R23): one row per tool call and per approval lifecycle event.
create table agent_audit (
  id integer primary key autoincrement,
  kind text not null check (kind in ('tool', 'approval')),
  at text not null,                                      -- ISO-8601
  transport text check (transport is null or transport in ('stdio', 'http')),
  session_id text,
  client_name text,
  client_version text,
  tool_name text,                                        -- kind 'tool'
  category text,
  approval_event text check (approval_event is null or approval_event in
    ('created','approved','rejected','expired','invalidated','canceled','failed_to_start')),
  channel text check (channel is null or channel in ('ui','mcp-elicitation','agent','system')),
  outcome text not null check (outcome in ('ok', 'error', 'denied', 'replayed')),
  error_code text,
  arguments_json text not null check (json_valid(arguments_json) and length(cast(arguments_json as blob)) <= 4096),
  arguments_truncated integer not null default 0 check (arguments_truncated in (0, 1)),
  duration_ms integer,
  environment_ids text not null default '[]' check (json_type(environment_ids) = 'array'),
  project_id text,
  deployment_id text,
  promotion_id text,
  pipeline_run_id text,
  story_id text,
  approval_id text,
  job_id text,
  summary text not null                                  -- redacted, at most 500 characters
);
create index agent_audit_at on agent_audit (at desc);
create index agent_audit_deployment on agent_audit (deployment_id, at desc) where deployment_id is not null;
create index agent_audit_promotion on agent_audit (promotion_id, at desc) where promotion_id is not null;
create index agent_audit_approval on agent_audit (approval_id, at desc) where approval_id is not null;
create index agent_audit_tool on agent_audit (tool_name, at desc);

-- Agent_Jobs (R16). Validations, deployments, and promotions are links; retrieve and compare rows are the record.
create table agent_jobs (
  id text primary key,                                   -- 'job_' + 12 base32 characters
  kind text not null check (kind in ('retrieve', 'compare', 'validation', 'deployment', 'promotion')),
  mode text not null check (mode in ('cli', 'sample')),
  phase text not null check (phase in ('starting', 'tracking', 'done')),
  owner_id text not null,
  heartbeat_at integer not null,
  cancel_requested integer not null default 0 check (cancel_requested in (0, 1)),
  deployment_id text,
  validation_job_id text,
  promotion_id text,
  project_id text,
  pipeline_run_id text,
  approval_id text,
  step text,
  progress_done integer,
  progress_total integer,
  stored_status text not null check (stored_status in ('running', 'succeeded', 'failed', 'canceled')),
  result text check (result is null or (json_valid(result) and length(cast(result as blob)) <= 16384)),
  error_code text,
  error_message text,
  client_name text,
  client_version text,
  session_id text,
  created_at text not null,
  updated_at text not null,
  finished_at text
);
create index agent_jobs_deployment on agent_jobs (deployment_id) where deployment_id is not null;
create index agent_jobs_approval on agent_jobs (approval_id) where approval_id is not null;
create index agent_jobs_active on agent_jobs (stored_status, heartbeat_at) where stored_status = 'running';

-- Which Client_Identity created a deployment, promotion, or user story (R25.5, R11.11).
-- A separate table so the domain tables keep their shape (decision 9).
create table agent_origins (
  entity text not null check (entity in ('deployment', 'promotion', 'story')),
  project_id text not null default '',                   -- '' for deployments; stories and promotions are per project
  entity_id text not null,
  client_name text not null,
  client_version text,
  session_id text,
  created_at text not null,
  primary key (entity, project_id, entity_id)
);

-- Open MCP_Sessions across processes (R24.6). Rows with an old heartbeat are ignored and swept.
create table agent_sessions (
  session_id text primary key,
  transport text not null check (transport in ('stdio', 'http')),
  client_name text,
  client_version text,
  owner_id text not null,
  started_at text not null,
  heartbeat_at integer not null
);

-- Change feed for resource subscriptions (R22.4, R4.13). One row per entity, with the latest sequence number.
create table change_feed (
  entity text not null,                                  -- 'deployment', 'approval', 'job', 'promotion', 'pipeline_run', 'project'
  entity_id text not null,
  seq integer not null,
  primary key (entity, entity_id)
);
create index change_feed_seq on change_feed (seq);
-- One trigger shape per source table, for insert and update. Example for deployments:
create trigger change_feed_deployments_u after update on deployments begin
  insert or replace into change_feed (entity, entity_id, seq)
  values ('deployment', new.id, (select coalesce(max(seq), 0) + 1 from change_feed));
end;
-- Also: deployments (insert), approvals, agent_jobs, pipeline_runs, promotions (entity_id = project_id || ':' || id),
-- and story_stage_status, pipelines, pipeline_stages (entity 'project', entity_id = project_id).

-- The Monitor_Lease (R4.3 to R4.7). One row.
create table monitor_lease (
  id integer primary key check (id = 1),
  owner_id text not null,
  owner_kind text not null check (owner_kind in ('web', 'mcp-stdio')),
  pid integer not null,
  acquired_at integer not null,
  renewed_at integer not null,
  expires_at integer not null
);

-- The database-backed Project_Lock (R4.9 to R4.11). A row past expires_at counts as free.
create table project_locks (
  project_id text primary key,
  holder_id text not null,
  operation text not null,
  acquired_at integer not null,
  renewed_at integer not null,
  expires_at integer not null
);

-- Simulated-job cancellations in sample mode (R4.12). Job ids encode their start time, so nothing else is needed.
create table sample_job_cancellations (
  job_id text primary key,
  canceled_at integer not null
);
```

Notes:

- `approval_counters` follows the pattern of the story and promotion counters
  (`US-0001`, `P0001`): the id is read and incremented in the same transaction
  as the insert, so two processes never mint the same id.
- `approvals_one_pending_per_binding` is a partial unique index. A second
  `create` with the same `binding_hash` while one is pending fails the
  constraint, and `request` catches that and returns the existing row, which
  makes R7.6 race-free across processes.
- No foreign keys to `deployments`: an approval must outlive a removed
  deployment long enough to report `deployment_gone`. Approvals older than 90
  days are purged by the sweep (the period is `audit_retention_days`).
- `Storage` memory implementation keeps the same constraints in code: counter,
  one-pending-per-binding, first-write-wins on sample cancellations,
  compare-and-set on `transition`, and the "free or expired or mine" rule.
- `agent_access_levels` rows for removed Environments or projects are removed
  by the cleanup hooks. A dangling row is harmless: nothing reads a level
  without first resolving the Environment or project.

Additional notes for the job, audit, origin, session, and feed tables:

- **`agent_audit` payload.** The columns are the `NewAuditEntry` fields in
  "Audit log". `arguments_json` is checked for valid JSON and 4096 bytes by the
  table itself, so a writer bug cannot store an oversized or malformed value
  (R23.2). `environment_ids` is a JSON array because a call can touch two
  Environments.
- **Idempotency result shape.** `idempotency_keys.result` holds the
  `StoredToolResult` of "Idempotency": `{ isError: false, text,
  structuredContent, related? }`, already redacted and capped. It is `null`
  while `state = 'running'`.
- **`agent_jobs` ids** are random, not sequenced, so two processes never need a
  counter transaction. `stored_status` is authoritative only for `retrieve` and
  `compare` rows. For the other kinds the fold in "Agent_Jobs" ignores it
  unless the linked record is gone.
- **Retention.** One setting, `audit_retention_days`, drives the sweep for
  `agent_audit`, finished `agent_jobs`, terminal `approvals`, and orphaned
  `agent_origins`. `idempotency_keys` use their fixed 24 h, `agent_sessions` 30 s
  after the last heartbeat, and `change_feed` 7 days.
- **Triggers and the migration runner.** The runner executes each migration in
  one transaction, and `create trigger` is allowed inside it. The triggers only
  write `change_feed`, which no domain code reads, so they cannot change
  domain behaviour. Dropping `change_feed` and the triggers in a later migration
  fully removes the feature.
- **Migration 4 is final when the first implementation task that creates it is
  merged.** Until then these definitions may change inside migration 4 without
  a migration 5.


## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

This feature is suitable for property-based testing in its logic layer: the
lease, the project lock, `authorize`, the approval binding and state machine,
the HTTP guard, the tool contract, `capResult`, `paginate`, `toToolError`,
`redactResult`, the idempotency gate, the session limiter, the job fold, the
audit truncation and retention, the client configuration builder, and the
storage namespaces are pure or storage-backed functions whose behaviour should
hold for every input. It is not used for the screens (rendering and layout), the
approve-route wiring, the README, the real `sf` and `git` processes, or the
two-process lease test; those use example and integration tests (see Testing
Strategy).

The properties were reduced from the prework analysis by merging overlapping
cases. The four guard-matrix criteria (2.2, 2.4 to 2.7) became one property over
the full input space; the three catalog-exclusion criteria (9.1 to 9.3) became
one property, which Property 9 evaluates against the final 46-tool catalog, so
"no tool approves or changes permissions" needs no second property; the lease
criteria (4.3 to 4.4, 4.6 to 4.7) became one property over a sequence of
operations; the invalidation criteria (7.12 to 7.13) became one property;
the catalog criteria (10.1, 10.2, 10.6, 10.7, 18.1) became Property 25; the
limiter criteria (20.1 to 20.3) became Property 35; and the wait criteria
(16.3, 16.5) became Property 37. Properties 1 to 24 cover the foundations and
Properties 25 to 56 cover the tool surface, in requirement order.

### Property 1: The Monitor_Lease has at most one owner, and acquire succeeds exactly when the row is absent, expired, or already mine

For any sequence of `acquireOrRenew` and `release` calls from any number of
owner ids, interleaved with any advancing clock, at every point in time at
most one owner id satisfies `expires_at > now`, and a call from owner `o`
returns `true` if and only if, immediately before the call, no row exists, or
the existing row's `expires_at <= now`, or the existing row's `owner_id`
equals `o`.

**Validates: Requirements 4.3, 4.4, 4.6, 4.7**

### Property 2: The Project_Lock has at most one holder per project, and is free exactly when unheld, released, or expired

For any Local_Project and any sequence of `acquire`, `renew`, and `release`
calls from any number of holder ids with an advancing clock, at every point in
time at most one holder id has `expires_at > now` for that project, a second
`acquire` while one is held returns `project_busy` naming the current holder's
operation, and the project becomes acquirable again exactly when the holder
releases or when `now >= renewed_at + 60000` for the current holder.

**Validates: Requirements 4.9, 4.10, 4.11**

### Property 3: Sample job cancellation is visible to every reader and is monotone

For any job id and any sequence of `setCanceled` calls with varying timestamps
from any number of store instances backed by the same database (memory or
SQLite), `getCanceledAt` returns the timestamp of the first call that set it,
regardless of which instance reads or writes, and a later `setCanceled` call
for an already-canceled job does not change the stored timestamp.

**Validates: Requirements 4.12**

### Property 4: Agent_Access resolution is monotone: the lowest applicable level governs, and `off` always hides

For any non-empty set of Agent_Access_Levels drawn from Environments and
Local_Projects named by a call, `lowest` returns the minimum level by the
order `off < read-only < non-production < full-with-approval`, independent of
the order the levels are supplied in, and whenever any named level is `off`
the call is denied `not_found` before any other rule is evaluated.

**Validates: Requirements 6.6, 6.7**

### Property 5: A tool category is allowed at an effective level exactly as the decision table states

For any tool category, target organization type, and effective
Agent_Access_Level, `authorize` returns `allow` if and only if the cell for
that (category, level) pair in the design's decision table is `allow`, and
when it is `allow` for `org-prod-write` the result carries `route: 'approval'`
and never `route: 'direct'`.

**Validates: Requirements 6.8, 6.9, 6.10, 6.13**

### Property 6: An access denial always names the denying target and its level

For any call denied with `access_denied`, the denial's `label` and `level`
equal the label and Agent_Access_Level of a target among the call's named
Environments and Local_Projects whose level is the effective (lowest) level.

**Validates: Requirements 6.11**

### Property 7: `fillMissing` sets exactly the ids with no stored level, and never changes an existing one

For any set of scope ids, any subset already holding a stored level, and any
values those existing levels hold, calling `fillMissing` on the whole set
results in every previously unset id holding `full-with-approval` and every
previously set id holding its original value, and the ids returned are
exactly the ones that were unset beforehand.

**Validates: Requirements 6.5**

### Property 8: While Agent_Access is off, every tool except the two meta tools is denied `agent_access_off`

For any tool name other than `get_workflow_guide` and `get_agent_access`, and
any target facts, `authorize` with `settings.enabled = false` returns
`not_enabled`; for the two meta tools it returns `allow` regardless of
`enabled`.

**Validates: Requirements 6.2**

### Property 9: The MCP tool catalog contains no tool able to weaken a safeguard

For the full registered tool catalog, no tool's declared effect or input
schema lets it change `Agent_Access`, an Agent_Access_Level, `Elicitation_Approval`,
the HTTP_Transport switch, the MCP_Token, a rate limit, audit retention, an
Environment, a Pipeline or Pipeline_Stage, an org login, or the
Version_Control toggle, and no tool approves, rejects, or answers an
Approval_Request.

**Validates: Requirements 9.1, 9.2, 9.3, 8.7**

### Property 10: The protected-branch guard rejects exactly the guarded actions on Environment_Branches taken outside a promotion

For any branch name, any classification of that branch (`environment-branch`,
`promotion-branch`, `feature-branch`, `other`), and any guarded tool call,
`authorize` denies `protected_branch` if and only if the branch classifies as
`environment-branch` and the call is not issued by the promotion runner on its
own promotion.

**Validates: Requirements 9.5**

### Property 11: File reads are confined to the Project_Root and exclude `.git` and `.env*`

For any relative path requested against a Local_Project's Project_Root,
`resolveReadablePath` returns `ok: true` if and only if the path's resolved
real path lies inside the Project_Root's resolved real path, no path segment
equals `.git` in any letter case, and the final segment does not start with
`.env`; otherwise it returns `path_not_allowed` (or `not_found` when nothing
exists at the resolved path, checked only after the allow-list passes).

**Validates: Requirements 9.8, 9.9**

### Property 12: Token verification accepts exactly the current token, and comparison never short-circuits on length

For any generated token and any presented string, `verify` returns true if
and only if the presented string equals the token exactly; the comparison
function pads or rejects differing lengths before any byte comparison, so no
early return depends on where the strings first differ.

**Validates: Requirements 2.9, 3.4**

### Property 13: Only a hash of the token is ever persisted, and rotation invalidates the previous token at once

For any sequence of `ensure` and `rotate` calls, every value written to the
`mcp_token` table equals `sha256` of a token that was returned to a caller,
the plaintext token never appears in any stored row, and immediately after a
`rotate` call the token returned by the previous `rotate` or `ensure` call
fails `verify` while the new one succeeds.

**Validates: Requirements 3.1, 3.2, 3.4**

### Property 14: The HTTP guard matrix is total and matches the stated rules for every input combination

For any combination of method, host, origin, authorization header,
`httpEnabled`, and token state, `checkMcpRequest` returns exactly one of
`{ ok: true }`, `403 host`, `404 disabled`, `403 origin`, or `401 token`,
chosen by evaluating the host rule, then the enabled rule, then the origin
rule, then the token rule, in that fixed order, matching the design's ordered
rule list for every combination, including an absent `Origin` header, which
never by itself causes a denial once the host, enabled, and token rules pass.

**Validates: Requirements 2.2, 2.4, 2.5, 2.6, 2.7, 2.9**

### Property 15: Redaction removes every MCP_Token and bearer header occurrence from any text

For any string built by inserting a generated token, an `odmcp_`-prefixed
value, or an `Authorization: Bearer <token>` header at an arbitrary position
inside arbitrary surrounding text, `redactText` applied to that string
contains neither the inserted token nor the literal word `Bearer` followed by
that token.

**Validates: Requirements 3.5, 19.5**

### Property 16: Approval creation succeeds exactly when a successful Check_Only_Validation matches the current selection hash

For any deployment state (selection hash, validation status, validation's
recorded selection hash), `ApprovalService.request` returns `ok: true` if and
only if the validation status is `succeeded` and its recorded selection hash
equals the deployment's current selection hash; otherwise it returns
`validation_required`.

**Validates: Requirements 7.1, 7.2**

### Property 17: An Approval_Binding equals the live values at capture time, and its expiry is exactly 24 hours after the request time

For any deployment and validation state at the moment a request is created,
every field of the stored `ApprovalBinding` equals the corresponding live
value read by `captureBinding`, and `expiresAt` equals `requestedAt` plus
exactly 86,400,000 milliseconds.

**Validates: Requirements 7.3**

### Property 18: A repeated request for the same binding returns the existing pending request and creates no second row

For any Approval_Gated_Action requested twice in succession with no change to
any bound value between the two requests, both calls return an
`ApprovalRequest` with the same id, and the `approvals` table holds exactly
one row for that `binding_hash`.

**Validates: Requirements 7.6**

### Property 19: `evaluate` marks a pending approval expired or invalidated exactly when its clock or its binding says so, and leaves it pending otherwise

For any pending `ApprovalRequest` and any later point in time, `evaluate`
returns `expired` if `now >= expiresAt`; otherwise, for any recomputed live
binding, it returns `invalidated` naming the first field (in a fixed check
order: selection, validation, target, test level, branch commit) whose
recomputed value differs from the stored binding, or `deployment_gone` when
the deployment no longer exists; and it leaves the request `pending` if and
only if `now < expiresAt` and every recomputed field equals its stored value.

**Validates: Requirements 7.12, 7.13**

### Property 20: Approval only succeeds with an exact label match on a still-valid binding, and never leaves a window where the binding can change unnoticed

For any pending `ApprovalRequest` and any typed string, `approve` returns
`label_mismatch` whenever the typed string is not byte-for-byte equal to
`binding.targetLabel`; and whenever the typed string matches, the binding
re-check performed inside the same transaction as the status write to
`approved` uses a binding captured no earlier than that transaction's start,
so any change committed before the transaction began is seen as `invalidated`
or `expired` rather than approved.

**Validates: Requirements 7.7, 7.8**

### Property 21: Every reachable Approval_Request status sequence follows the declared state machine, and final states never change

For any sequence of service calls (`request`, `approve`, `reject`, a run-gate
outcome, `recheckForDeployment`, `expireDue`) applied to one Approval_Request,
every status transition it undergoes is an edge of the diagram in "Production
approval," and once it reaches `rejected`, `expired`, `invalidated`,
`canceled`, `consumed`, or `failed_to_start`, no later call changes its
status.

**Validates: Requirements 7.15**

### Property 22: Elicitation approval is offered exactly when enabled and the client declared form-mode elicitation, and only an exact matching label approves through it

For any combination of the `elicitationApproval` setting and declared client
capabilities, an elicitation request is sent if and only if the setting is on
and the capabilities include form-mode `elicitation`; and for any elicitation
response, the bound Approval_Request becomes `approved` through that channel
if and only if the response's action is `accept` and its `label` field is
byte-for-byte equal to `binding.targetLabel`, otherwise the request remains
`pending`.

**Validates: Requirements 8.2, 8.3, 8.4, 8.5**

### Property 23: `awaiting_approval` is shown exactly when a bound request is pending

For any Deployment or Pipeline_Run and any Approval_Request bound to it, the
derived display status equals `awaiting_approval` if and only if an
Approval_Request bound to that Deployment or Promotion has status `pending`;
once that request leaves `pending`, the derived status reverts to the stored
status.

**Validates: Requirements 7.5**

### Property 24: Every new Storage_Interface namespace behaves identically on the memory and SQLite backends

For any sequence of calls to `agentSettings`, `accessLevels`, `mcpToken`,
`approvals`, `monitorLease`, `projectLocks`, or `sampleJobs` applied in the
same order to a memory `Storage` and a SQLite `Storage`, both backends return
equal results after each call and hold equal visible state at the end of the
sequence.

**Validates: Requirements 4.3, 4.9, 4.12, 6.4**

### Property 25: Every catalog tool has a well-formed contract

For any tool in the registered catalog: its name is lowercase `snake_case` with a verb first; its input and output schemas convert to JSON Schema objects (the output with root `type: 'object'` and an `anyOf` of the success shape and the error shape); all four annotations are present as booleans; `readOnlyHint` is true if and only if the tool's category is `read` or `meta`; and its input schema contains `idempotencyKey` (1 to 128 printable ASCII characters) if and only if `readOnlyHint` is false.

**Validates: Requirements 10.1, 10.2, 10.6, 10.7, 18.1, 28.2**

### Property 26: Invalid input is refused with `invalid_input` naming the failing fields

For any tool and any input that violates the tool's schema (a missing required field, a wrong type, an unknown field, an `idempotencyKey` outside the allowed pattern or length, a `limit` above 200, a `wait_for_job` timeout that is not an integer from 1 to 120, or a `create_deployment` source with zero or two keys), the call returns an error result with `errorCode: 'invalid_input'` whose `details.fields` includes the path of each offending field, and the handler is not invoked.

**Validates: Requirements 10.4, 11.5, 16.4, 18.1**

### Property 27: A successful result carries a summary of at most 500 characters and structured content that conforms to the output schema

For any tool and any value its handler can return, the envelope's text is at most 500 characters, and `structuredContent` validates against the tool's advertised output schema.

**Validates: Requirements 10.3**

### Property 28: A result never exceeds 64 KB, and any change made to fit is flagged

For any structured result, including nested objects, long strings, and lists of large items, `capResult` returns either a value whose serialized UTF-8 size is at most 65,536 bytes or the `result_too_large` error. If the returned value differs from the input, then every shortened item carries `truncated` with the `fullAt` pointer, or the page carries `pageShortened: true` and a `nextCursor` that begins at the first dropped item.

**Validates: Requirements 19.1, 19.3**

### Property 29: Pagination covers every item exactly once

For any ordered list of items with unique keys, any page size from 1 to 200, and any starting point of no cursor, following `nextCursor` until it is null returns every item exactly once and in order, no page exceeds the page size, the final page has no `nextCursor`, and a cursor that was altered, issued by another tool, or issued for other filters is refused. For any text and any byte limit, splitting it into pages of at most that many bytes and concatenating the pages returns the original text.

**Validates: Requirements 19.2, 22.3**

### Property 30: Every failure source maps to exactly one Error_Code with a message and a next action

For any `ErrorSource` (every `ServiceFailure` reason, `RegistryError` code, `CliError` kind, `GitErrorKind`, `RepoErrorKind`, story and promotion failure, approval failure, access denial, limit, idempotency, size, availability, and thrown error), `toToolError` returns one `errorCode` from the 27-code list, a non-empty message, and a non-empty `nextAction`; the same source always gives the same code; and a `gate_failed` failure maps to the same code for any ordering of its reasons, chosen by the stated priority.

**Validates: Requirements 17.1, 17.2, 17.3, 13.5, 20.5**

### Property 31: A tool whose service area is unavailable answers `not_available` without running

For any tool with a non-empty `needs` list and any availability map in which at least one of those areas is unavailable, the call returns `not_available` and the handler is not invoked; for a tool whose areas are all available, the call reaches the handler.

**Validates: Requirements 17.5**

### Property 32: An unexpected error becomes a redacted `internal_error` and does not stop the server

For any error thrown by a handler, including errors whose messages contain generated secrets, the result is `internal_error` with a message that contains none of those secrets, and the next tool call on the same session is served normally.

**Validates: Requirements 17.6**

### Property 33: Redaction removes every secret from every output channel

For any value built by placing generated access tokens, refresh tokens, SFDX auth URLs, Remote URLs with credentials, `odmcp_` tokens, and bearer headers in any string, and generated secret values under secret-named keys, `redactResult` returns a value with none of those secrets in any string, and `redactResult(redactResult(x))` equals `redactResult(x)`. The same holds for tool results, resource contents, prompt text, progress messages, and elicitation messages built from such values.

**Validates: Requirements 19.4, 19.5, 21.4**

### Property 34: A repeated call with the same key runs once, and a reused key with other arguments conflicts

For any mutating tool, arguments, and `idempotencyKey`, calling it any number of times within 24 hours with the same tool and arguments (key order and defaults aside) runs the handler exactly once and returns the first call's result every time, including across two Storage instances on the same database; calling it with the same key and a different tool or different arguments returns `idempotency_conflict` and does not run the handler; a failed first call releases the key, so the next call runs the handler.

**Validates: Requirements 18.2, 18.3, 18.5**

### Property 35: The session limiter never admits more than its limits

For any sequence of acquire, release, and clock-advance operations on one session, the number of held non-wait calls never exceeds 4, the number of held waits never exceeds 2, and in every 60-second interval no more than 30 mutating calls are admitted; each refusal carries a `retryAfterSeconds` of at least 1, and a call made after that many seconds is admitted if no other call intervened.

**Validates: Requirements 20.1, 20.2, 20.3, 20.5**

### Property 36: The HTTP session count never exceeds 8

For any sequence of session initializations and closes, the number of open HTTP sessions never exceeds 8, and an initialization that would make it 9 is refused with the `rate_limited` shape.

**Validates: Requirements 20.4**

### Property 37: `wait_for_job` never runs past its timeout and reports why it returned

For any scripted job whose status changes at generated times and any timeout from 1 to 120 seconds, `wait` returns no later than the timeout (on the injected clock) plus one read; it returns `reason: 'settled'` when a final status is reached first, `reason: 'awaiting_approval'` when that status is reached first, and otherwise `reason: 'timeout'` with `settled: false` and the next action "call wait_for_job again"; and aborting the wait changes no stored job or deployment record.

**Validates: Requirements 16.3, 16.5, 16.8**

### Property 38: Progress notifications are rate-limited, changed-only, and increasing

For any sequence of timestamped job states observed during a wait with a progress token, at most one notification is sent in any 1,000 ms interval, a notification is sent only when the step or counts differ from the last one sent, and the `progress` values increase; with no progress token, none are sent.

**Validates: Requirements 16.6**

### Property 39: A job id is returned within 5 seconds whatever the operation's duration

For any run duration, `AgentJobService.start` returns at or before 4,000 ms on the injected clock: with the settled outcome when the run finished sooner, or with a job id and a `running` status when it did not, and an outcome that arrives later is recorded on the same job row.

**Validates: Requirements 16.1**

### Property 40: The job status fold is total, and final statuses are absorbing

For any job record and any linked deployment, validation, approval, and Pipeline_Run state, `foldJob` returns exactly one of `running`, `awaiting_approval`, `succeeded`, `failed`, `canceled`; it returns `awaiting_approval` if and only if a pending Approval_Request is bound to the job's deployment or Promotion; and when the linked record is final, the status stays that final status for every later heartbeat time.

**Validates: Requirements 16.2, 16.10, 7.4**

### Property 41: An unknown-label error lists exactly the accessible labels

For any set of Environments and Local_Projects with Agent_Access_Levels and any label that names none of the accessible ones, the `not_found` result lists every accessible label and no label at level `off`, and a label at level `off` gives the same result as a label that does not exist.

**Validates: Requirements 10.11, 6.7**

### Property 42: Every tool call is recorded exactly once

For any tool and any outcome (success, validation refusal, access denial, rate limit, handler failure, idempotent replay), the call appends exactly one `agent_audit` entry with kind `tool`, the tool name, the Client_Identity, the session id, the outcome, and the Error_Code when it failed, and a failing audit write does not change the tool result.

**Validates: Requirements 23.1**

### Property 43: Stored arguments are valid JSON of at most 4 KB with no secrets

For any argument value, including very long strings, large arrays, and deep nesting, `truncateArguments` returns text that parses as JSON, has a UTF-8 length of at most 4,096 bytes, contains none of the generated secrets in the input, equals the redacted input when that is already within 4,096 bytes, and sets the truncated flag if and only if it cut something.

**Validates: Requirements 23.2**

### Property 44: Approval lifecycle entries match the status transitions

For any sequence of ApprovalService calls on one Approval_Request, the `agent_audit` entries of kind `approval` for that request, in order, name exactly the status transitions that took place, each with its channel, and no entry exists for a call that changed nothing.

**Validates: Requirements 23.3**

### Property 45: Only a retention period from 1 to 3650 days is accepted

For any integer, `agentSettings.set({ auditRetentionDays })` stores it if and only if it is between 1 and 3650, and otherwise rejects it and leaves the stored value unchanged.

**Validates: Requirements 23.4, 23.5**

### Property 46: The retention sweep removes exactly the expired entries

For any set of audit entries with timestamps, any retention period from 1 to 3650 days, and any current time, the sweep deletes the entries with `at` strictly earlier than the current time minus the period and keeps every other entry; running it twice gives the same result as running it once.

**Validates: Requirements 23.6**

### Property 47: Printed client configuration is valid JSON that follows the stated shape

For any client name, either transport that client supports, and any configuration context (paths, data directory, org source, platform, port), the printed document parses as JSON; a stdio entry has an absolute `command`, `args` ending in `mcp`, and an `env` holding `OPENDEPLOY_DATA_DIR` and `OPENDEPLOY_ORG_SOURCE` equal to the context; and an HTTP document never contains a generated MCP_Token.

**Validates: Requirements 5.1, 5.2, 5.3, 5.4**

### Property 48: Installing a client entry changes only that entry, is idempotent, and leaves unparsable files alone

For any JSON or JSON-with-comments document and any entry, `applyEntry` returns a document whose parse equals the original with only the `opendeploy` server entry added or replaced, with every other key, server, and comment preserved; applying it twice gives the same text as applying it once and reports "unchanged" the second time; and for any text that does not parse, the file is left unchanged.

**Validates: Requirements 5.6, 5.7, 5.8**

### Property 49: `cancel_approval_request` succeeds exactly for a pending request from the same client

For any Approval_Request status and any pair of Client_Identities, the cancel succeeds if and only if the status is `pending` and the caller's identity equals the identity that created it, and no other status or field changes.

**Validates: Requirements 15.2**

### Property 50: The Workflow_Guide matches the access levels and the available services

For any Environment set with levels and any availability of the projects, git, and pipeline areas, the guide includes the version control flow if and only if all three areas are available; it always includes the org-to-org flow; and for every Production_Environment it says the step pauses for approval if the Environment is at `full-with-approval` and does not present it as reachable when the level is lower.

**Validates: Requirements 15.6, 15.7**

### Property 51: A prompt states the approval pause exactly when its target is a production step

For any generated target Environment (any org type) or destination stage, the text of `deploy_changes_to_environment` and `promote_story_to_stage` contains the approval-pause sentence if and only if the target is a Production_Environment or a Production_Stage.

**Validates: Requirements 21.6**

### Property 52: Resource subscribers are notified once per change and never for unsubscribed resources

For any sequence of change-feed writes, subscriptions, and unsubscriptions across sessions, each detector tick sends a resource-updated notification for every subscribed URI affected by a feed row written since the previous tick, at most one per URI per tick, and none for a URI the session has not subscribed to; the first tick of a new process sends none.

**Validates: Requirements 22.4, 4.13**

### Property 53: Every list tool returns only records of the current mode

For any mix of Environments, deployments, projects, stories, and jobs stored under both `cli` and `sample` modes, every list and read tool run in one mode returns only records of that mode, and a read of an id from the other mode returns `not_found`.

**Validates: Requirements 26.4**

### Property 54: `validate_deployment` uses the test level the run gate rules select

For any target org type and any requested test level (or none), the validation is started with `RunLocalTests` for a production target and otherwise with the requested level, defaulting to `NoTestRun`.

**Validates: Requirements 11.7**

### Property 55: The activity feed returns exactly the matching entries, newest first

For any set of audit entries and any filter on client, tool, outcome, date range, and related id, `agentAudit.list` returns every entry that matches all given filters and no other, ordered newest first, and following its cursor returns each match exactly once.

**Validates: Requirements 25.5, 25.6, 25.7**

### Property 56: The remaining Storage_Interface namespaces behave identically on the memory and SQLite backends

For any sequence of calls to `idempotency`, `agentAudit`, `agentJobs`, `agentOrigins`, `agentSessions`, and `changeFeed` applied in the same order to a memory `Storage` and a SQLite `Storage`, both backends return equal results after each call and hold equal visible state at the end, including the `release` of a key, the strict cutoff of `purgeOlderThan`, and the sequence order of the change feed.

**Validates: Requirements 16.7, 18.5, 23.7, 24.6, 25.5**

## Error Handling

| Condition | Error_Code / status | Source | Next action shown |
|---|---|---|---|
| Agent_Access is off, non-meta tool | `agent_access_off` | `authorize` | "turn on Agent access in Settings → Agent access" |
| Named Environment/Local_Project at level `off` | `not_found` | `authorize` | "list_environments / list_projects for valid labels" |
| Effective level below what the tool needs | `permission_denied` | `authorize` | "ask the Local_User to raise the level for `<label>` (`<level>`) in Settings" |
| Commit, push, merge, or branch switch on an Environment_Branch outside a promotion | `protected_branch` | `mcp/access/protected-branches.ts` | "use a User_Story's Feature_Branch, or start a Promotion" |
| Read path escapes the Project_Root, hits `.git`, or starts with `.env` | `path_not_allowed` | `resolveReadablePath` | "read a path inside the project's package directory" |
| Approval_Gated_Action without a current successful validation | `validation_required` | `ApprovalService.request` | "call validate_deployment" |
| Continuing an action whose Approval_Request is pending | `awaiting_approval` | tool pipeline | "ask the Local_User to approve in OpenDeploy at `<address>`" |
| Approval rejected | `approval_rejected` | `ApprovalService` read path | "ask the Local_User, or change the selection and request again" |
| Approval expired (24 h) | `approval_expired` | `evaluate` | "call validate_deployment and request approval again" |
| Approval invalidated by a binding change | `approval_invalidated` | `evaluate` | "call validate_deployment and request approval again" |
| `/mcp` request to the wrong Host | HTTP 403 | `checkMcpRequest` | none (no MCP body; same guard as `/api/*`) |
| `/mcp` while HTTP_Transport is off | HTTP 404 | `checkMcpRequest` | "turn on the HTTP transport in Settings → Agent access, or use stdio" |
| `/mcp` with a foreign Origin | HTTP 403 | `checkMcpRequest` | none |
| `/mcp` with a missing or wrong bearer token | HTTP 401 | `checkMcpRequest` | "use `opendeploy mcp config --http` for a fresh client snippet" |
| HTTP session cap (8) reached on `initialize` | HTTP 429 | `HttpSessions.handle` | "close another MCP client session, or use stdio" |
| Database newer than this server supports | process exits 1, stderr message | `getStorage` via `DatabaseTooNewError` | "update OpenDeploy" |
| `ConfigError` on an invalid `OPENDEPLOY_*` variable | process exits 1, stderr message | `parseConfig` | "fix the named environment variable" |
| Unexpected error inside a tool handler | `internal_error`, redacted message | tool pipeline | "retry, or check server logs" |

The full mapping from every domain failure to its Error_Code, with message
patterns and next actions, is the table in "Error mapping". The rows below add
the conditions of the tool surface that are not a single domain failure.

| Condition | Error_Code / behaviour | Source | Next action shown |
|---|---|---|---|
| Input fails the schema, an unknown field, or an `idempotencyKey` outside the pattern | `invalid_input`, `details.fields` | validate stage | "fix the named fields" |
| Cursor is malformed, stale, or from another tool or filter | `invalid_input`, `details.cursor` = `bad`, `stale`, or `mismatch` | `paginate` | "call again without a cursor" |
| Tool needs LPVC and the service area is not wired | `not_available` | `serviceAvailable` | "use the org-to-org flow in `get_workflow_guide`" |
| Another deployment runs on the target, or the Project_Lock is held | `target_busy`, `project_busy`, naming the running deployment or operation | service, `ProjectLock` | "call `wait_for_job`, then retry" |
| Retrieve would overwrite uncommitted files | `working_tree_dirty` with the file list | retrieve and story services | "commit or discard them, then call again" |
| Git identity missing | `git_identity_missing` | story and commit paths | "ask the Local_User to set it in OpenDeploy" |
| Git authentication, conflict, or other failure | `git_auth_failed`, `merge_conflict`, `git_failed` with redacted message and files | Git_Runner mapping | per `details.kind` |
| Salesforce CLI missing, slow, or failing | `cli_not_installed`, `cli_timeout`, `cli_failed` | CLI_Runner mapping | per code |
| Idempotency_Key reused with other arguments | `idempotency_conflict` | `IdempotencyGate` | "use a new key" |
| Idempotent call still running after 45 s | `rate_limited`, `details.reason = 'idempotent_call_in_progress'` | `IdempotencyGate` | "retry later with the same key" |
| Concurrency, wait, or per-minute limit reached | `rate_limited`, `retryAfterSeconds` | `SessionLimiter` | "wait that many seconds" |
| Result still above 64 KB after truncation | `result_too_large` with `fullAt` | `capResult` | "read it in pages" |
| `wait_for_job` timeout passes | success result, `settled: false`, not an error | `AgentJobService.wait` | "call `wait_for_job` again" |
| A retrieve or comparison loses its process (no heartbeat for 30 s) | job `failed`, `internal_error`, "the process running it stopped" | `foldJob`, `jobs.sweep` | "start the operation again" |
| A retrieve or comparison started by the stdio process is still running 10 s after stdin closes | job `canceled`, no Error_Code (R16.9) | `AgentJobService` shutdown | "the OpenDeploy MCP process stopped; start the operation again" |
| `cancel_job` requested but the org or runner has not confirmed yet | success result, job still `running` (R16.10) | `AgentJobService.cancel`, `foldJob` | "call wait_for_job" |
| Elicitation times out (45 s), is declined, or fails | request stays `pending`; tool result is `awaiting_approval` | `tryElicitApproval` | "approve in OpenDeploy at `<address>`" |
| Audit append fails | tool result unchanged; one stderr line per minute | `AuditWriter` | none |
| Change detector cannot read the feed | notifications pause; the next tick retries; one stderr line per minute | `ChangeDetector` | none |
| `opendeploy mcp install` cannot parse the file, or the post-write check fails | file untouched (or backup restored); snippet printed; exit 2 or 1 | `cli/mcp-install.ts` | "add the snippet by hand" |
| Retention value outside 1 to 3650 | HTTP 400 `invalid_retention`; stored value kept | `PATCH /api/agent/settings` | "enter 1 to 3650" |
| Approve route: label mismatch | HTTP 400 `confirmation_mismatch` | `POST /api/approvals/[id]/approve` | "type the target label exactly" |
| Approve route: expired, invalidated, not pending, failed to start | HTTP 409 with reasons | same | "ask the agent to request approval again" |

## Testing Strategy

**Unit and integration tests** for the foundations (process model, lease, lock, access, approvals, HTTP):

- `cli/main.ts`: argument parsing for all four subcommands and the usage
  error path (unit).
- `mcp/stdio.ts`: a spawned-process test asserts every stdout line parses as
  JSON-RPC while a code path logs through `console.log` (integration); a
  `DatabaseTooNewError` and a `ConfigError` each exit 1 with the expected
  stderr text (integration, 1 example each).
- `scripts/build-cli.mjs`: a build smoke test runs the bundle and calls
  `opendeploy mcp config --client generic` to check the bundle executes
  (integration, 1 example).
- SDK wiring: an in-memory `InMemoryTransport` pair (client and server) checks
  `initialize` negotiates 2025-11-25 or 2025-06-18 and refuses an older
  version by closing the transport (integration, 2 examples).
- `monitor-lease.ts`: a two-process test (two `node:child_process` instances
  sharing one SQLite file) checks only one logs Job_Monitor ticks, and that
  the other starts ticking within 20 s after the first is killed (R28.7,
  integration, 1 example, slow — run outside the default `vitest run` watch
  loop budget).
- `lib/projects/lock.ts` (database-backed): existing caller tests
  (`service.project.test.ts`, promotion tests) continue to pass unchanged
  against the new default; a dedicated test confirms the in-process factory
  stays available for unit tests of callers.
- `mcp/http/sessions.ts` and `app/mcp/route.ts`: a `next start` integration
  test exercises `initialize`, a tool call, a progress-bearing streamed
  response, the 8-session cap, and `DELETE` (R28.6, integration).
- `ApprovalService`: integration tests for the end-to-end sample-mode flow
  named in R28.4 (non-production success, then a production deployment that
  reaches `awaiting_approval`, is approved through the UI route, and
  succeeds), and for the three cases in R28.5 (invalidated by a selection
  change, rejected by a mismatched label, expired after 24 h using a fake
  clock).
- `TokenService`: unit tests for `ensure` returning `null` the second time,
  and for the exact 401/403/404 status per R28.6's four HTTP cases.

**Property-based tests** (`fast-check`, already a devDependency, minimum 100
runs; each tagged with its design property number and text):

- Property 1 (lease): generate a random interleaving of `acquireOrRenew` and
  `release` calls from 2 to 4 synthetic owner ids over a simulated clock;
  check the single-owner invariant after every step and that the boolean
  result matches the "absent, expired, or mine" rule. Uses the memory
  implementation of `monitorLease` with an injected clock (fast; the
  real-process test above covers the integration case separately).
- Property 2 (project lock): same shape, parameterized over `projectId` and
  `holderId` strings, checking the single-holder invariant and the 60 s
  expiry boundary.
- Property 3 (sample cancellation): generate job ids and an ordered list of
  `setCanceled` calls with random timestamps and random store instances
  (memory and SQLite share the equivalence harness); check first-write-wins.
- Property 4 (lowest level): generate random non-empty lists of
  `AgentAccessLevel` and random permutations; check `lowest` is order-
  independent and equals the minimum by rank.
- Property 5 (decision table): generate random (category, orgType, level)
  triples; check against a literal copy of the table encoded as test data,
  independent of the `authorize` implementation.
- Property 6 (denial naming): generate random sets of targets with random
  levels; check the denial names a target whose level equals the computed
  effective level.
- Property 7 (`fillMissing`): generate random id sets and random pre-existing
  levels; check the postcondition.
- Property 8 (access off): generate random tool names (from the catalog plus
  synthetic names) and random `enabled`; check the exemption is exactly the
  two meta tools.
- Property 9 (catalog safety): iterate the full registered catalog (not
  random) against the deny-list; this is closer to an exhaustive check than a
  generated one, but is still expressed as "for all tools in the catalog,"
  so it stays a property over the catalog rather than one example per tool.
- Property 10 (protected branch): generate random branch names, random
  classifications, random guarded/unguarded tools, and random
  inside/outside-promotion flags.
- Property 11 (file allow-list): generate random relative paths, including
  ones with `..`, symlink indirection (constructed in a temp directory),
  mixed-case `.git` segments, and `.env`-prefixed names; check against the
  real file system in a temp Project_Root.
- Property 12 (token compare): generate random token/candidate string pairs,
  including same-length and different-length strings and near-miss strings
  that share a long prefix; check acceptance is exact-equality and that
  `safeEqualHex`'s code path does not read past the shorter buffer (checked
  by running on buffers of deliberately mismatched length and asserting no
  exception, only `false`).
- Property 13 (token storage/rotation): generate random rotation sequences;
  check the hash invariant and the invalidation of every previously issued
  token after a later rotation.
- Property 14 (HTTP guard matrix): generate random combinations of the six
  input dimensions (method, host validity, origin value, token validity,
  `httpEnabled`, header presence); check the result against a reference
  implementation of the ordered rule list written independently in the test
  file.
- Property 15 (redaction): generate random surrounding text and random
  insertion points for a generated token or a constructed `Authorization`
  header.
- Property 16 (approval gate): generate random validation states (status,
  recorded hash) and random current hashes.
- Property 17 (binding capture): generate random deployment/validation field
  values; check field-by-field equality and the expiry arithmetic.
- Property 18 (dedup): generate random bindings and request each twice with
  random unrelated calls interleaved; check row count and id stability.
- Property 19 (evaluate): generate random pending requests, random clocks
  relative to `expiresAt`, and random single-field or no-field binding
  deltas; check the fixed check order and the returned reason.
- Property 20 (approve atomicity): generate random typed strings (including
  near-misses differing by case or whitespace) and random concurrent binding
  changes timed around the transaction boundary.
- Property 21 (state machine): generate random call sequences from the
  service's public methods and random run-gate outcomes; check every
  transition against `PROMOTION`-style transition table for approvals
  (`APPROVAL_TRANSITIONS`, defined alongside `ApprovalStatus`) and that final
  states are absorbing.
- Property 22 (elicitation gating): generate random settings/capability
  combinations and random response bodies (accept/decline/cancel, matching
  and non-matching labels).
- Property 23 (derived status): generate random stored statuses and random
  bound-approval states.
- Property 24 (storage equivalence): generate random call sequences against
  the shared contract harness (`storage.contract.test.ts` pattern), run
  against both backends, and diff the results and the final dumped state.

**Harness (R28.1).** `mcp/testing/harness.ts` exports
`createTestHarness({ mode: 'sample', storage: createMemoryStorage(), now })`. It
builds `createMcpServer`, then connects an SDK `Client` through
`InMemoryTransport.createLinkedPair()` (from
`@modelcontextprotocol/sdk/inMemory.js`), so the full `initialize`,
`tools/list`, and `tools/call` path runs with no process or socket. It
injects a fake clock, a deterministic id source, and a `CliRunner` and
`GitRunner` spy. The harness exposes `callTool(name, args)`, `listTools()`,
`readResource(uri)`, `getPrompt(name, args)`, a `human` object with
`approve(id, typedLabel)` and `reject(id)` that call the same route handlers
(`POST /api/approvals/[id]/approve`) with a valid Host and Origin, and
`advance(ms)` to move the clock and run Job_Monitor ticks. The same harness
takes `{ clientCapabilities: { elicitation: {} } }` and a scripted elicitation
responder for the fake MCP_Client (R28.8). A second factory,
`createHttpHarness`, calls the route handler `POST` and `DELETE` functions with
`Request` objects for the HTTP cases.

**Per-tool contract tests (R28.2).** `mcp/tools/contract.test.ts` loops over
the catalog (so a new tool is covered automatically). For each tool it checks:
the advertised `inputSchema` and `outputSchema` are valid JSON Schema (compiled
with the SDK's validator); the four annotations equal the values in the catalog
table above; a valid sample input produces a result whose `structuredContent`
validates against the `outputSchema`; and each of its documented failure
inputs (`invalid_input`, `permission_denied`, `not_found`, `not_available`)
produces an error result that validates against the error branch. Sample inputs
come from a per-tool fixture next to the tool (`fixtures` field of the
`ToolDefinition` used only by tests). The same file asserts Properties 25, 26,
and 27 on the real catalog.

**Catalog and Error_Code regression (R28.3).** `mcp/catalog.snapshot.test.ts`
compares `tools/list` names with `mcp/catalog.snapshot.json`, and
`ERROR_CODES` with a committed list. Adding a tool, removing one, or renaming
an Error_Code fails until the snapshot is edited on purpose. The README tool
table and error table are generated from the same data by
`scripts/gen-mcp-docs.mjs`, and a test fails when the committed README sections
differ from the generated text.

**Sample-mode end-to-end agent flow (R28.4, R26).**
`mcp/e2e.sample.test.ts` runs, in one test, with the spy runners asserting zero
`sf` calls (R26.3):

1. `initialize`; assert the server instructions mention sample data (R26.5).
2. `get_workflow_guide`, `list_environments` (Dev, QA, UAT, Production; check
   Production's `orgType` is `production`, R26.2).
3. `create_deployment` Dev to QA, `list_changes`, `select_changes`,
   `validate_deployment`, `wait_for_job` (advance the clock), `deploy`,
   `wait_for_job`: succeeded.
4. `create_deployment` Dev to Production, `select_changes`,
   `validate_deployment`, `wait_for_job`: succeeded with `RunLocalTests`.
5. `deploy`: result `awaiting_approval` with an Approval_Request id and
   address; `wait_for_job` returns `reason: 'awaiting_approval'`.
6. `human.approve(id, 'Production')`; `wait_for_job` returns `settled: true`,
   `succeeded`.
7. Assert the audit log has one entry per call, the three approval lifecycle
   entries (`created`, `approved`, then consumed through the deployment), and
   that no tool in `tools/list` approves.

**Approval tests (R28.5).** Examples: a selection change after the request marks
it `invalidated` (`approval_invalidated` on the next tool call); a mismatched
typed label returns `label_mismatch` and leaves the request `pending`; advancing
the fake clock 24 h marks it `expired`. These complement Properties 19 and 20.

**HTTP guard tests (R28.6).** Table-driven examples through
`createHttpHarness` for a missing token (401), a wrong token (401), a foreign
Origin with a valid token (403), a valid token without `Origin` (200 and a
working `initialize`), the off switch (404), a foreign Host (403), and the
ninth session (429). Property 14 covers the full matrix.

**Two-process lease test (R28.7).** Two `node:child_process`
instances over one SQLite file, one holds the lease and ticks, the other takes
over within 20 s after the first is killed. It also checks that an Agent_Job
started in process A is visible through `get_job` in process B, and that a
resource subscriber in B is notified within 5 s of a change made in A. It runs in a
separate Vitest project (`vitest.integration.config.ts`) so the default
`vitest run` stays fast.

**Further example and integration tests.**

- `cli/mcp-config.test.ts`: one snapshot per client and transport (12 snapshots
  in all, counting the unsupported Claude Desktop HTTP as an error case).
- `cli/mcp-install.test.ts`: a temporary directory per case: new file, existing
  file with other servers and comments, same entry again (no change, no backup),
  a changed entry (backup made), unparsable file (untouched), no TTY without
  `--yes` (refused), and the Claude Code user scope (prints the `claude mcp
  add-json` command).
- `mcp/prompts.test.ts`: snapshots of the four prompts for a sandbox target and
  a production target; `get_started` equals `buildWorkflowGuide`.
- `mcp/resources.test.ts`: every template reads on sample data; a hidden target
  gives `ResourceNotFound`; `jobs/{id}/log` pages join to the whole log.
- `app/api/agent/**` and `app/api/approvals/**` route tests in the existing
  style (`route.test.ts` next to the route): settings PATCH with the show-once
  token, rotate, level PUT, approvals approve with a wrong, right, expired, and
  invalidated request, and the retention 400.
- Component tests in the style of `projects-screen.test.ts` for the pure helpers
  of the new screens (retention input check, snippet tab selection, countdown
  text). Layout and visuals are not tested, as for the existing screens.
- Job tests: `get_job` and `cancel_job` for each job kind with fake services;
  the stdio shutdown grace period (10 s) with a fake clock, asserting a
  leftover retrieve ends `canceled` with the "start the operation again" next
  action while a tracked validation is untouched (R16.8, R16.9); `cancel_job`
  on a production deployment at level `non-production` is allowed with no
  Approval_Request (R6.13), and the job shows `running` until the fake
  deployment record turns `canceled` (R16.10).

**Property-based tests for Properties 25 to 56** (`fast-check`, at least 100
runs each, tagged `Feature: mcp-server, Property N: <title>`):

- 25, 26, 27: generate over the catalog (`fc.constantFrom(...tools)`) and over
  inputs derived from each schema (valid fixture, then one mutation from a
  list: delete a required field, change a type, add an unknown field, lengthen
  a string past its limit).
- 28: generate nested values with strings of 0 to 200 KB and lists of 0 to 400
  items; check the size, the flags, and that every dropped item is reachable
  through the new cursor.
- 29: generate lists (0 to 500 items) with unique keys, page sizes 1 to 200, and
  text with multi-byte characters for the byte-limit case; mutate one cursor
  character for the tamper case.
- 30, 31, 32: enumerate every reason by generating from a union arbitrary, so a
  new reason that has no arbitrary fails the exhaustive check at compile time.
- 33, 43: generate secrets from the `redactText` patterns (token, `force://`
  auth URL, URL userinfo, `odmcp_` plus 43 URL-safe characters) and embed them
  in generated text, keys, and nested values.
- 34: a counting handler behind the real `IdempotencyGate` and the memory
  storage; generate call sequences with repeats, key reuse, and failures.
- 35, 36, 39, 37, 38: injected clock and scripted collaborators. No real timers.
- 40: generate record and linked-state combinations from the fold table.
- 41, 53: generate Environments and projects with levels and modes in the memory
  storage; read through the real tools.
- 42, 44, 55, 56: generate call sequences against the memory storage and, for 56
  and 55, a SQLite storage in a temporary file, using the shared contract
  harness pattern of `storage.contract.test.ts`.
- 45, 46: generate integers (including 0, 1, 3650, 3651, negatives, non-integers)
  and entry timestamps around the cutoff.
- 47, 48: generate contexts (including Windows paths with backslashes and
  spaces) and JSON-with-comments documents built from a small grammar, with
  other servers, comments, and trailing commas.
- 49, 50, 51, 52, 54: generate their inputs from small enumerations (statuses,
  identities, org types, levels, availability maps, feed writes).

**Manual verification (not automated).** Connecting a real Claude Code, Cursor,
Kiro, and VS Code client to `opendeploy mcp` in sample mode, and checking that
a tool call, a `wait_for_job` with progress, and the approval pause behave as
described. The checklist lives in the README's setup section.

## Requirement Coverage

| Requirement | Design section |
|---|---|
| 1.1–1.10 | Process model: stdio entry and CLI |
| 2.1–2.9 | HTTP transport; Error Handling |
| 3.1–3.6 | Token; Error Handling |
| 4.1–4.13 | Monitor lease; Database-backed Project_Lock; Sample-job state |
| 6.1–6.13 | Access control (6.13: `cancel_job` and `cancel_deployment` row of the decision table) |
| 7.1–7.16 | Production approval |
| 8.1–8.7 | Optional elicitation approval |
| 9.1–9.10 | Access control (catalog exclusions, protected branches, file allow-list) |
| 5.1–5.9 | Client setup commands; Properties 47, 48; README table generated by `scripts/gen-mcp-docs.mjs` |
| 10.1–10.12 | Tool framework; Tool catalog; Properties 25, 26, 27, 41 |
| 11.1–11.11 | Tool catalog (environment and deployment rows); Property 54; sample-mode end-to-end test |
| 12.1–12.8 | Tool catalog (project and compare rows); Property 11 (file reads); Error mapping (`working_tree_dirty`) |
| 13.1–13.6 | Tool catalog (git rows); Error mapping; Property 30 |
| 14.1–14.9 | Tool catalog (story and pipeline rows); Agent_Jobs fold (`blocked` to `merge_conflict`); Properties 30, 40 |
| 15.1–15.7 | Tool catalog (approval, settings, meta rows); Workflow_Guide; Properties 49, 50 |
| 16.1–16.10 | Agent_Jobs and `wait_for_job`; stdio shutdown and local jobs (16.9); `cancel_job` (16.10); Properties 37, 38, 39, 40, 56 |
| 17.1–17.6 | Error mapping; Properties 30, 31, 32 |
| 18.1–18.5 | Idempotency; Properties 25, 26, 34, 56 |
| 19.1–19.5 | Result size and pagination; Redaction; Properties 28, 29, 33 |
| 20.1–20.6 | Rate limiter; HTTP transport (session cap); Properties 35, 36 |
| 21.1–21.6 | Prompts; Properties 33, 51 |
| 22.1–22.5 | Resources; change detector; Properties 29, 52 |
| 23.1–23.7 | Audit log; Properties 42, 43, 44, 45, 46, 56 |
| 24.1–24.7 | Agent access settings screen and routes; Properties 45, 47 |
| 25.1–25.7 | Approvals inbox, badge, labels, activity feed; Properties 55, 56 |
| 26.1–26.5 | Sample mode; Property 53; sample-mode end-to-end test |
| 27.1–27.3 | Key decision 7; Property 9 (catalog safety regression); README comparison table generated with the tool table |
| 28.1–28.8 | Testing Strategy: harness, contract tests, catalog snapshot, end-to-end flow, approval tests, HTTP tests, two-process test, idempotency, limiter, and elicitation tests |

## Open question resolutions

1. **Approval starts the deployment at once.** Adopted as worded (Requirement
   7.9; "Production approval" sequence diagram). No separate "hand back to the
   agent" step exists.
2. **`wait_for_job` timeout.** Default 50 seconds, maximum 120 seconds (R16.4
   as amended). Few MCP_Clients hold a tool call open longer than about 60 to 90
   seconds, and 120 s leaves room for clients that reset their timeout on
   progress notifications without encouraging a pattern most clients cannot
   complete. "Agent_Jobs and `wait_for_job`" implements it.
3. **HTTP_Transport lives in the Web_App at `/mcp`.** Adopted (key decision 6;
   "HTTP transport" section).
4. **`non-production` does not allow production validation.** Adopted (the
   decision table; Property 5).
5. **Agent-created/registered Local_Projects get `full-with-approval`.**
   Adopted (R6.12; `accessLevels.set` call at project creation).
6. **The in-app assistant does not adopt the Agent_Access model in this
   spec.** Adopted; Requirement 27 and Property 9 keep the two models
   separate. No design change follows from this question.

## Requirement amendments (applied)

Four amendments from this design were approved by the Local_User and applied to
`requirements.md`:

1. R16.4: the `wait_for_job` maximum timeout is 120 seconds (was 600).
2. R3.2: the MCP_Token hash is stored in the Local_Database (was a file in the
   Data_Directory).
3. R7.15: the Approval_Request statuses include `consumed`.
4. The "Open Questions" section became "Resolved decisions", with the
   recommended answers and the 120-second maximum for question 2.

A second round, listed in "Resolved decisions" below, narrowed R16.8 and added
R16.9, R16.10, and R6.13.

## Resolved decisions

The Local_User accepted these outcomes for the former open questions:

1. **`cancel_job` is kept.** Added as R16.10 (cancel through the same path as
   the UI; report `canceled` only when the underlying record says so) and
   R6.13 (a production target needs `non-production` or higher and no
   approval, because canceling only reduces risk).
2. **R16.8 is narrowed** to validations, deployments, and Pipeline_Run steps
   tracked by the Job_Monitor. New R16.9: a retrieve or comparison started by
   the stdio process and still running 10 s after stdin closes is canceled,
   with the next action "start the operation again".
3. **Token hash in the database is accepted** (R3.2 as amended); file-permission
   protection is deliberately dropped (see "Token" under "HTTP transport").
4. **Sample-mode seeding of Environments** is an implementation check below.
5. **Claude Code and Cursor config formats** are an implementation check below.

## Implementation checks

Not requirement changes. The tasks phase turns each into a task.

1. **Sample Environments.** Confirm that sample-mode seeding saves the four
   sample orgs as Environments, which the sample-mode flow assumes; add the
   save if it is missing.
2. **Client file formats.** Check Claude Code's `.mcp.json` shape and Cursor's
   `${env:NAME}` interpolation against the official client documentation once
   (they were confirmed from secondary sources only), and fix the
   `opendeploy mcp config` and `install` output if either differs.

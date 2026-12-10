# Design Document

## Overview

This feature adds two distributions and a release pipeline on top of the existing OpenDeploy Next.js app, without changing how the app itself works.

- **Server_Bundle**: one production build (`next build` with `output: 'standalone'`) that both distributions run with a plain `node server.js`. Today the repo runs `next start`, which Next.js refuses under standalone output and which does not run the standalone `server.js` instrumentation. Moving to the standalone server is the key enabling change.
- **Npm_Package**: an assembled package folder containing the Server_Bundle and the CLI_Bundle, published to npm. A new `opendeploy start` command starts the standalone server and opens the browser.
- **Desktop_App**: an Electron shell that embeds the same Server_Bundle and a Bundled_Node runtime, starts the server on 127.0.0.1, and shows it in a frameless window. Packaged as a per-user NSIS Installer for Windows x64 by electron-builder, with auto-update via electron-updater reading GitHub Releases.
- **Release_Workflow**: a manual GitHub Actions workflow that checks, builds, smoke-tests, optionally signs, and publishes both artifacts.

The design keeps the security model intact: the server binds to 127.0.0.1 only, and the existing Host and Origin request guards apply unchanged to both distributions.

### Key decisions

1. **Standalone server over `next start`.** `next build` with `output: 'standalone'` emits `.next/standalone/server.js` with only the files the server needs. Both distributions execute that file directly. This fixes the "next start does not work with output: standalone" warning and ensures `instrumentation.ts` runs. The standalone server reads `PORT` and `HOSTNAME` from the environment, which both the Start_Command and the Desktop_Shell set. ([Next.js output: standalone docs](https://nextjs.org/docs/app/api-reference/config/next-config-js/output))

2. **Electron over Tauri or a plain launcher.** The app needs to ship a Node runtime regardless (the server, SQLite via `node:sqlite`, and the Salesforce/Git child processes are all Node). Electron gives a mature NSIS installer, frameless window, and electron-updater with signed delta/full updates and SHA-512 verification. Tauri would still bundle Node as a sidecar and adds a Rust toolchain. A browser-tab launcher fails the "no localhost URL" requirement.

3. **Bundled_Node runs the server, not the Electron binary.** `lib/salesforce/cli-runner.ts` starts Windows `sf` shims with `process.execPath` as the Node executable. Inside Electron's main process `execPath` is the Electron binary, which would break shim execution. The Desktop_Shell therefore spawns the Server_Process as a **separate child process using a bundled `node.exe`**, not inside Electron's own Node. That child's `process.execPath` is a real Node, so shim execution, MCP stdio config, and everything else behave exactly as the npm version.

4. **Single assembled package folder.** `npm publish` excludes nested `node_modules`, and the standalone output's `node_modules` is exactly what the server needs at runtime. So the Npm_Package is assembled in a staging folder (`dist/pkg/`) where the standalone `node_modules` is relocated to a path npm will include (bundled as top-level package files, not under `node_modules`), and a generated `package.json` lists runtime deps. This is produced by a build script and validated with `npm pack --dry-run`.

5. **Pure cores, thin shells.** Electron main-process code, the CLI start command, and the workflow logic are split into pure functions (navigation classification, update decision, release preflight, window-bounds fitting, env building, log tail, checksum file round-trip) that are unit- and property-tested, wrapped by thin adapters that call Electron/child_process/GitHub APIs and are exercised by integration smoke tests in CI.

## Architecture

```mermaid
flowchart TD
  subgraph npm[Npm_Package path]
    SC[opendeploy start] --> SUP1[ServerSupervisor]
  end
  subgraph desk[Desktop_App path]
    DS[Desktop_Shell main] --> SUP2[ServerSupervisor]
    DS --> AW[App_Window]
    DS --> UP[Update_Checker]
    UP --> GH[(GitHub Releases)]
  end
  SUP1 --> SP[Server_Process: node server.js]
  SUP2 --> SP
  SP --> NEXT[Next.js standalone server + instrumentation]
  NEXT --> API[/api + /mcp routes/]
  API --> DB[(SQLite in Data_Directory)]
  API --> SF[Salesforce CLI child]
  API --> GIT[Git child]
  AW -->|http://127.0.0.1:port| NEXT
  subgraph ci[Release_Workflow]
    PF[preflight] --> BLD[build + checks] --> PKG[npm tarball]
    BLD --> INST[Windows Installer] --> SIGN[optional sign]
    PKG --> SMK[smoke tests] --> PUB[publish npm + GitHub Release]
    INST --> SMK
  end
  PUB --> GH
```

### Process model

- **Npm**: `opendeploy start` (CLI_Bundle) runs in the user's Node. It spawns `node <bundle>/server.js` as a child (the Server_Process), waits for Ready, prints and opens the Server_Origin. On signal it stops the child.
- **Desktop**: the Electron main process (Desktop_Shell) spawns `<resources>/node/node.exe <resources>/server/server.js` as the Server_Process over a child IPC/stdio pipe, shows Splash_Window, then App_Window. The Update_Checker runs in the main process. The App_Window renderer is sandboxed and only loads the Server_Origin.

Both paths share one **ServerSupervisor** module (pure state machine + injected spawner) so lifecycle rules (Ready detection, timeouts, graceful-then-force shutdown, restart) are implemented and tested once.

## Components and interfaces

### 1. Build: Server_Bundle (`scripts/build-server.mjs`)
- Adds `output: 'standalone'` to `next.config.mjs`.
- After `next build`, assembles `dist/server/`: copies `.next/standalone/*`, `.next/static` into `.next/standalone/.next/static`, `public/` into `.next/standalone/public`, and the CLI_Bundle (`dist/cli/` + `bin/`). Verifies `server.js` exists.
- Exposes a pure `includeInServerBundle(relPath): boolean` (Property target for R1.4) that the copy walk consults, excluding `.env*`, `**/*.test.*`, test route files, `.next/cache`, and `.opendeploy/`.

### 2. Build: Npm_Package (`scripts/build-npm.mjs`)
- Assembles `dist/pkg/` from the Server_Bundle, README, LICENSE (a LICENSE file is added in this feature).
- Generates `dist/pkg/package.json` with `name` (`@opendeployerai/opendeploy`), `version` copied from root, `private: false`, `bin: { opendeploy: "bin/opendeploy.mjs" }`, `engines.node: ">=24.15"`, `files`, and runtime `dependencies` taken from the standalone `node_modules`.
- The `opendeploy` launcher resolves `start` to the bundled `server/server.js` relative to its own location (R1.7).
- Validated by a test that runs `npm pack --dry-run --json` and asserts the file manifest (R2.2, R2.3).

### 3. CLI: Start_Command (`cli/start.ts`, dispatched from `cli/main.ts`)
```ts
export type StartOptions = { port: number; open: boolean }
export function parseStart(args: readonly string[]): StartOptions | CliUsage  // R3.2,3.3,3.6,3.12
export function checkNodeVersion(v: string): { ok: true } | { ok: false; message: string } // R3.9
export function buildChildEnv(parentEnv: Env, port: number): Env  // R3.11 (shared with desktop)
export async function runStart(opts, deps): Promise<number>  // uses ServerSupervisor + opener + stdout
```
- `deps` injects the spawner, a browser opener, stdout, and a clock so `runStart` is testable without real processes.
- `opendeploy start` is added to `USAGE`, `parseCli`, and the handler map; existing `mcp*` commands are untouched (R4.2).

### 4. Shared: ServerSupervisor (`lib/desktop/supervisor.ts`)
```ts
type SupervisorEvent =
  | { kind: 'spawned'; pid: number }
  | { kind: 'ready'; origin: string }
  | { kind: 'exit'; code: number | null; requested: boolean }
  | { kind: 'timeout' }
type SupervisorState = 'starting' | 'ready' | 'stopping' | 'stopped' | 'failed'
```
- Pure reducer `reduce(state, event)` plus an adapter that spawns the child, watches readiness by polling the root URL (Ready = HTTP status < 500), and implements graceful shutdown (request, wait 10 s, then force via `taskkill /T /F`, matching the existing kill-tree helper). Covers R5.2–5.6, R7.1,7.3,7.5, R8.2–8.4.
- The Ready timeout is an injected `startTimeoutMs`. Its default, 60 s, is what the Start_Command uses; the Desktop_Shell passes 120 s (R5.6) because the first launch after an install can take over a minute while antivirus scans the newly installed server files.

### 5. Desktop_Shell (`desktop/main/*`) — Electron main
- `app.requestSingleInstanceLock()` for R8.1; on second instance, focus the window.
- Spawns the Server_Process with Bundled_Node (`windowsHide: true`), inheriting `PATH` and `OPENDEPLOY_*` via `buildChildEnv` (R5.7, R9.1–9.3), with a 120 s Ready timeout (R5.6).
- Pure helpers: `classifyNavigation(url, origin)` → `in-app | external | block` (R6.3–6.5); `fitBounds(saved, displays)` (R6.9); `tailLines(text, 50)` (R7.1).
- `windows.ts`: Splash, App (frameless, `webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }`, permission handler returns false), Startup_Error (loads a local HTML with Retry/Open Logs/Quit). `setWindowOpenHandler` + `will-navigate` route through `classifyNavigation` and `shell.openExternal`.
- `menu.ts`: Reload, Zoom, Check for Updates, Open Logs Folder, About, Quit, and an auto-update toggle (R6.7, R12.15).
- Server_Log writing + 5 MB rotation at start (R5.10, R5.11).
- Quit confirmation reads `/api/deployments` and blocks on any `queued`/`running` via pure `needsQuitConfirmation(deployments)` (R8.6).

### 6. Server self-exit on parent loss (`lib/desktop/parent-watch.ts`)
- When started with an IPC channel or a `--watch-parent` flag, the Server_Process detects `process.disconnect`/parent exit and exits within 5 s (R8.5). Imported from the standalone server via a tiny wrapper entry only when the env flag is set, so `pnpm start` and npm `start` are unaffected unless desktop sets it.

### 7. Update_Checker (`desktop/main/updater.ts`)
- Wraps `electron-updater` `autoUpdater` pointed at the GitHub provider; electron-updater performs the SHA-512 verification of R12.8/12.9 and the staged install of R12.10.
- Pure `shouldOffer({ current, candidate, isPrerelease, skipped, manual })` implements R12.4,12.5,12.11,12.12 against a reference semver comparison.
- Desktop_Settings (`settings.ts`): JSON in `app.getPath('userData')`, `{ autoUpdate: boolean, skippedVersion: string | null, windowState }`, default `autoUpdate: true` (R12.3), with round-trippable load/save (R6.8 target).

### 8. electron-builder config (`electron-builder.yml`)
- `win.target: nsis`, `nsis.oneClick: false`, `perMachine: false` (R11.1), `allowToChangeInstallationDirectory: false`, desktop shortcut option, `runAfterFinish: true`, `publish: github`. `extraResources` ships `node/node.exe` and `server/`. `buildVersion`/`extraMetadata.version` embed Release_Version (R14.10).

### 9. Release_Workflow (`.github/workflows/release.yml` + `scripts/release/*.mjs`)
- `on: workflow_dispatch` with inputs `dry_run`, `publish_npm`, `prerelease`; `concurrency: release` (R13.1,13.2,13.8).
- Jobs: `preflight` → `build` (ubuntu: checks + npm tarball) and `build-win` (windows: installer + optional sign) → `smoke` → `publish` (GitHub environment `release`). Third-party actions pinned to commit SHAs (R17.1,17.2,17.4,17.5).
- Pure logic modules, unit/property tested:
  - `isValidReleaseVersion(v)` (R13.4)
  - `releasePreflight(state)` → `proceed | fail(reason) | resume` over `{ version, isPrerelease, prereleaseInput, dryRun, publishNpm, releaseExists, npmPublished, draftExists }` (R13.5–13.7, R16.8)
  - `nodeHashFor(shasums, filename)` (R14.5,14.6)
  - `distTag(isPrerelease)` (R16.4,16.5)
  - `renderChecksums(map)` / `parseChecksums(text)` round trip (R16.10)
  - `renderReleaseNotes(...)` and `renderSummary(...)` (R15.3,15.4,16.9,16.11)

## Data models

- **Desktop_Settings** (JSON, Electron userData): `{ autoUpdate: boolean, skippedVersion: string | null, windowState: { x, y, width, height, maximized } | null }`.
- **Generated npm `package.json`**: name, version, private=false, bin, engines, files, dependencies.
- **Checksum map**: `Map<filename, sha256Hex>` serialized as `SHA256SUMS.txt` (`<hash>␠␠<name>` lines).
- No changes to the Local_Database or its schema.

## Error handling

- Start_Command: invalid `--port` → exit 2 naming the value; port in use → exit 1 suggesting `--port`; child startup exit → print stderr, exit 1; Node too old → exit 1 naming versions.
- Desktop_Shell: Ready timeout (120 s) or non-zero startup exit → Startup_Error_Window with last 50 stderr lines, Retry/Open Logs/Quit; unexpected exit while running → replace App_Window content; all paths log to Server_Log.
- Update_Checker: automatic failures logged to `desktop-updater.log` silently; manual failures show a dialog; failed hash verification deletes the file and warns.
- Release_Workflow: preflight failures stop before building with a named reason; node hash mismatch fails; npm publish failure leaves the GitHub_Release as a draft and fails the run.

## Testing strategy

- **Property-based** (fast-check, already a dev dependency; ≥100 runs each) for the pure cores listed below.
- **Example/table** unit tests for CLI parsing, menu/window option objects, settings defaults, dist-tags, notes/summary rendering.
- **Integration smoke** in CI (not property): assemble bundle, global-install the npm tarball into a clean folder and `opendeploy start --no-open` in sample mode; silent-install the Installer and start its Server_Process; both must be Ready within 120 s. Also an integration test that the Server_Process exits within 5 s of parent disconnect.
- **Manual checklist** for installer UX, window chrome, and signed-build SmartScreen behavior.
- Existing suites (`request-guard`, `mcp-config`, `config`, CLI) must keep passing to cover R4.

## Correctness Properties

Each property maps to one design pure function and is derived only from PROPERTY-classified acceptance criteria.

### Property 1: Bundle inclusion filter excludes forbidden paths
For every generated relative path, if it matches `.env*`, a test file, `.next/cache`, or `.opendeploy/`, then `includeInServerBundle(path)` is false; otherwise it may be true.
**Validates: Requirements 1.4, 2.3**

### Property 2: Port parsing round trip over the valid range
For every integer `n` in 1..65535, `parseStart(['--port', String(n)])` yields `{ port: n }`.
**Validates: Requirements 3.2**

### Property 3: Invalid ports are rejected with exit code 2
For every string that is not the canonical decimal of an integer in 1..65535, `parseStart(['--port', s])` returns a usage error with `exitCode === 2` naming `s`.
**Validates: Requirements 3.3**

### Property 4: Node version gate matches reference comparison
For every version triple, `checkNodeVersion` returns ok iff the version is ≥ 24.15.0 under a reference semver compare.
**Validates: Requirements 3.9**

### Property 5: Child env preserves OPENDEPLOY_* and PATH
For every parent env map, `buildChildEnv` output contains every `OPENDEPLOY_*` key and `PATH` with unchanged values.
**Validates: Requirements 3.11, 5.7, 9.2, 9.3**

### Property 6: Navigation classification is total and origin-correct
For every URL and server origin: same-origin → `in-app`; different-origin `http:`/`https:` → `external`; any other scheme with a different origin → `block`.
**Validates: Requirements 6.3, 6.4, 6.5**

### Property 7: Window state save/load round trip
For every valid window state, `loadSettings(saveSettings(s))` equals `s`.
**Validates: Requirements 6.8**

### Property 8: Off-screen bounds are corrected onto a display
For every saved bounds and non-empty display list, `fitBounds` returns bounds intersecting some display; if the input already lies within a display it is returned unchanged.
**Validates: Requirements 6.9**

### Property 9: Log tail returns the last 50 lines in order
For every text with `n` lines, `tailLines(text, 50)` equals the last `min(50, n)` lines in original order.
**Validates: Requirements 7.1**

### Property 10: Child registry kills exactly live children
For every sequence of register/unregister operations, `liveChildren()` equals the set of registered-and-not-unregistered pids that `killAll` targets.
**Validates: Requirements 8.7**

### Property 11: Update offer decision is correct
For every `{ current, candidate, isPrerelease, skipped, manual }`: offer is true iff `candidate > current` (reference semver), and when `current` is stable `candidate` is not a prerelease, and (`candidate !== skipped` or `manual` is true).
**Validates: Requirements 12.4, 12.5, 12.11, 12.12**

### Property 12: Release version validator accepts exactly valid SemVer
For every generated valid SemVer core with optional prerelease, `isValidReleaseVersion` is true; for malformed strings it is false.
**Validates: Requirements 13.4**

### Property 13: Release preflight decision honors all rules
For every generated release state, `releasePreflight` returns `proceed`/`resume` only when every stated rule permits it, and otherwise `fail` with a reason; `resume` only when a draft exists and the npm version is already published.
**Validates: Requirements 13.5, 13.6, 13.7, 16.8**

### Property 14: Checksum file round trip
For every checksum map, `parseChecksums(renderChecksums(map))` equals `map`.
**Validates: Requirements 16.10**

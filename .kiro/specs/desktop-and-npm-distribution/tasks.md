# Implementation Plan

## Overview

Implementation-only plan for the npm and desktop distributions and the manual release pipeline. Work proceeds: standalone build and bundle assembly → shared server supervisor and the `opendeploy start` command (npm distribution) → Electron shell, updater, and installer (desktop distribution) → release workflow logic and YAML → documentation. Property tests map one-to-one to the 14 design correctness properties; installers and publishing are covered by CI smoke tests and a manual checklist.

## Tasks

- [x] 1. Switch production build to standalone output and add a license
  - Add `output: 'standalone'` to `next.config.mjs`; keep existing options.
  - Add a `LICENSE` file at the repo root.
  - Confirm `pnpm build` still produces `.next/standalone/server.js` and the CLI_Bundle; confirm `pnpm dev`, `pnpm test`, `pnpm lint`, `pnpm typecheck` are unaffected.
  - _Requirements: 1.1, 4.1_

- [x] 2. Server_Bundle assembly
- [x] 2.1 Write `includeInServerBundle(relPath)` with its unit tests
  - Pure predicate excluding `.env*`, `**/*.test.*`, test route files, `.next/cache`, `.opendeploy/`.
  - _Requirements: 1.4_
- [x] 2.2 Property test: bundle inclusion filter excludes forbidden paths (Property 1)
  - Generate relative paths (including forbidden patterns) and assert excluded paths return false.
  - _Requirements: 1.4, 2.3_
- [x] 2.3 Implement `scripts/build-server.mjs`
  - Assemble `dist/server/` from `.next/standalone`, `.next/static`, `public/`, and the CLI_Bundle using the filter; verify `server.js` exists.
  - _Requirements: 1.1, 1.3_
- [x] 2.4 Verify standalone server honors PORT/HOSTNAME and runs instrumentation
  - Example test/asserts on the entry invocation; start the assembled server in sample mode in a temp Data_Directory and confirm the database is created.
  - _Requirements: 1.5, 1.6_
- [x] 2.5 Resolve MCP launcher path from the bundle folder
  - Update `webAppEntryPath`/entry resolution so the launcher path points into the Server_Bundle, not the caller's cwd; add an example test.
  - _Requirements: 1.7_

- [x] 3. Npm_Package assembly and metadata
- [x] 3.1 Implement `scripts/build-npm.mjs`
  - Assemble `dist/pkg/`; generate `package.json` (name `@opendeployerai/opendeploy`, version from root, `private:false`, `bin`, `engines`, `files`, runtime `dependencies`); copy README and LICENSE.
  - _Requirements: 2.1, 2.2, 2.6_
- [x] 3.2 Validate package contents with `npm pack --dry-run`
  - Test asserts the manifest includes the bundle/README/LICENSE and excludes sources, tests, `.env*`, `.kiro/`, `.github/`, data.
  - _Requirements: 2.2, 2.3_
- [x] 4. Add `pnpm build:server`, `pnpm build:npm`, and update `pnpm build`
  - Wire the scripts; keep `build:cli` and existing scripts intact.
  - _Requirements: 1.1, 4.1_

- [x] 5. Checkpoint: bundles build and run
  - Run `pnpm build`; global-install the packed tarball into a temp folder; confirm the package layout. (Starting it is covered after the Start_Command.)
  - _Requirements: 1.1, 2.4_

- [x] 6. Shared child env builder
- [x] 6.1 Implement `buildChildEnv(parentEnv, port)`
  - Set `HOSTNAME=127.0.0.1` and `PORT`; pass `OPENDEPLOY_*` and `PATH` through unchanged.
  - _Requirements: 3.11, 5.7_
- [x] 6.2 Property test: child env preserves OPENDEPLOY_* and PATH (Property 5)
  - _Requirements: 3.11, 5.7, 9.2, 9.3_

- [x] 7. ServerSupervisor
- [x] 7.1 Implement the pure `reduce(state, event)` state machine
  - States starting/ready/stopping/stopped/failed; events spawned/ready/exit/timeout.
  - _Requirements: 5.5, 5.6, 7.3, 7.5, 8.2_
- [x] 7.2 Implement the spawn/readiness/shutdown adapter
  - Spawn child, poll root URL for Ready (status < 500), start timeout (default 60 s; the desktop passes 120 s), graceful-then-force (10 s) shutdown reusing the kill-tree helper.
  - _Requirements: 5.2, 5.6, 8.3, 8.4_
- [x] 7.3 Unit tests for supervisor reducer and adapter with fakes
  - _Requirements: 5.5, 5.6, 7.3, 7.5, 8.2, 8.3, 8.4_

- [x] 8. Start_Command
- [x] 8.1 Implement `parseStart` and `checkNodeVersion`
  - Parse `--port`, `--no-open`, `--help`; node version gate.
  - _Requirements: 3.2, 3.3, 3.9, 3.12_
- [x] 8.2 Property test: port parsing round trip over valid range (Property 2)
  - _Requirements: 3.2_
- [x] 8.3 Property test: invalid ports rejected with exit code 2 (Property 3)
  - _Requirements: 3.3_
- [x] 8.4 Property test: node version gate matches reference comparison (Property 4)
  - _Requirements: 3.9_
- [x] 8.5 Implement `runStart` using ServerSupervisor, opener, stdout, clock
  - Bind 127.0.0.1; on Ready print and open Server_Origin; `--no-open` skips opening; handle port-in-use (exit 1), startup exit (exit 1), SIGINT/SIGTERM (stop, exit 0).
  - _Requirements: 3.1, 3.4, 3.5, 3.6, 3.7, 3.8, 3.10_
- [x] 8.6 Wire `opendeploy start` into `cli/main.ts`
  - Add to USAGE, `parseCli`, handler map; keep `mcp*` commands unchanged.
  - _Requirements: 2.5, 4.2_
- [x] 8.7 Unit tests for `runStart` dispatch and handlers with fakes
  - _Requirements: 3.1, 3.4, 3.5, 3.6, 3.7, 3.8, 3.10, 3.12_

- [x] 9. Checkpoint: npm distribution end to end (local)
  - Global-install the tarball; run `opendeploy start --no-open` in sample mode; confirm Ready and correct Server_Origin output; `opendeploy mcp config` prints the bundle launcher path.
  - _Requirements: 2.4, 2.5, 1.7_

- [x] 10. Parent-loss self-exit for the server
  - Add `lib/desktop/parent-watch.ts`; when enabled by env flag/IPC, exit within 5 s of parent disconnect; wrap the standalone entry so npm/`pnpm start` are unaffected.
  - _Requirements: 8.5_

- [x] 11. Desktop pure helpers
- [x] 11.1 Implement `classifyNavigation`, `fitBounds`, `tailLines`, `needsQuitConfirmation`, child registry
  - _Requirements: 6.3, 6.4, 6.5, 6.9, 7.1, 8.6, 8.7_
- [x] 11.2 Property test: navigation classification total and origin-correct (Property 6)
  - _Requirements: 6.3, 6.4, 6.5_
- [x] 11.3 Property test: off-screen bounds corrected onto a display (Property 8)
  - _Requirements: 6.9_
- [x] 11.4 Property test: log tail returns last 50 lines in order (Property 9)
  - _Requirements: 7.1_
- [x] 11.5 Property test: child registry kills exactly live children (Property 10)
  - _Requirements: 8.7_
- [x] 11.6 Unit test `needsQuitConfirmation` over deployment status tables
  - _Requirements: 8.6_

- [x] 12. Desktop_Settings
- [x] 12.1 Implement settings load/save in Electron userData with defaults
  - `{ autoUpdate:true, skippedVersion:null, windowState:null }`.
  - _Requirements: 12.3, 6.8_
- [x] 12.2 Property test: window state save/load round trip (Property 7)
  - _Requirements: 6.8_

- [x] 13. Electron shell
- [x] 13.1 Add `electron`, `electron-builder`, `electron-updater` dev deps and the `desktop/` main/preload scaffolding
  - _Requirements: 5.1_
- [x] 13.2 Implement server lifecycle in the main process
  - Single-instance lock; spawn Server_Process with Bundled_Node (`windowsHide:true`) and `buildChildEnv`; splash; on Ready open App_Window; 120 s timeout; Server_Log write + 5 MB rotation; quit stops server; quit-confirm when deployments active.
  - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.8, 5.9, 5.10, 5.11, 8.1, 8.2, 8.6_
- [x] 13.3 Implement windows and navigation isolation
  - Frameless App_Window titled "OpenDeploy"; sandbox/contextIsolation/no nodeIntegration; permission handler denies all; `setWindowOpenHandler`/`will-navigate` via `classifyNavigation` and `shell.openExternal`.
  - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6_
- [x] 13.4 Implement Startup_Error_Window and unexpected-exit handling
  - Retry/Open Logs/Quit; last 50 lines; version and log path; replace App_Window content on unexpected exit.
  - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 7.6_
- [x] 13.5 Implement the application menu and window-state restore
  - Reload/Zoom/Check for Updates/Open Logs/About/Quit + auto-update toggle; restore bounds via `fitBounds`.
  - _Requirements: 6.7, 6.8, 6.9, 12.15_
- [x] 13.6 Ensure Bundled_Node execPath and PATH reach the server; MCP config uses desktop paths
  - Confirm stdio config command is Bundled_Node and arg is the desktop CLI launcher; HTTP config uses the bound port; banner link opens in browser.
  - _Requirements: 9.1, 9.2, 9.3, 9.4, 10.1, 10.2, 10.4_

- [x] 14. Update_Checker
- [x] 14.1 Implement `shouldOffer` decision function
  - _Requirements: 12.4, 12.5, 12.11, 12.12_
- [x] 14.2 Property test: update offer decision is correct (Property 11)
  - _Requirements: 12.4, 12.5, 12.11, 12.12_
- [x] 14.3 Wire electron-updater (GitHub provider) and dialogs
  - First-open and 24 h checks when enabled; dialog with version/notes/Download/Later/Skip; background download progress; SHA-512 verify; Restart and Update stops server and runs installer; manual check includes skipped and reports up to date; log automatic failures silently, show manual failures.
  - _Requirements: 12.1, 12.2, 12.6, 12.7, 12.8, 12.9, 12.10, 12.13, 12.14_

- [x] 15. electron-builder packaging
- [x] 15.1 Add `electron-builder.yml` and `pnpm build:desktop`
  - NSIS per-user (`oneClick:false`, `perMachine:false`), desktop-shortcut option, `runAfterFinish`, GitHub publish; `extraResources` for `node/node.exe` and `server/`; embed version in file name, About, and exe properties; register in Installed apps; keep Data_Directory on uninstall.
  - _Requirements: 10.3, 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7, 11.8, 11.9, 14.10_
- [x] 15.2 Local installer smoke on Windows
  - Silent-install, start the Server_Process with Bundled_Node offline, confirm Ready within 120 s.
  - _Requirements: 5.12, 14.7_

- [x] 16. Checkpoint: desktop app runs from an installed build
  - Build the installer locally; install; confirm splash→window, external links open in browser, menu actions, quit stops the server, and a stale server exits on parent loss.
  - _Requirements: 5.5, 6.4, 8.2, 8.5_

- [x] 17. Release_Workflow pure logic
- [x] 17.1 Implement `isValidReleaseVersion`, `releasePreflight`, `nodeHashFor`, `distTag`, `renderChecksums`/`parseChecksums`, `renderReleaseNotes`, `renderSummary`
  - _Requirements: 13.4, 13.5, 13.6, 13.7, 14.5, 14.6, 15.3, 15.4, 16.4, 16.5, 16.8, 16.9, 16.10, 16.11_
- [x] 17.2 Property test: release version validator accepts exactly valid SemVer (Property 12)
  - _Requirements: 13.4_
- [x] 17.3 Property test: release preflight decision honors all rules (Property 13)
  - _Requirements: 13.5, 13.6, 13.7, 16.8_
- [x] 17.4 Property test: checksum file round trip (Property 14)
  - _Requirements: 16.10_
- [x] 17.5 Unit tests for `nodeHashFor`, `distTag`, notes and summary rendering
  - _Requirements: 14.5, 14.6, 16.4, 16.5, 16.9, 16.11_

- [x] 18. Release_Workflow YAML
- [x] 18.1 Author `.github/workflows/release.yml`
  - `workflow_dispatch` inputs `dry_run`/`publish_npm`/`prerelease`; `concurrency: release`; preflight→build→build-win→smoke→publish; `release` environment; per-job least-privilege permissions; third-party actions pinned to SHAs; frozen lockfile; lint/typecheck/test; download+verify Bundled_Node; sign when secret present else warn; upload artifacts on every run incl. dry run; draft-then-npm-then-publish ordering with provenance and dist-tags; resume skips npm; no rebuild in publish jobs; secrets never logged.
  - _Requirements: 13.1, 13.2, 13.3, 13.8, 14.1, 14.2, 14.3, 14.4, 14.9, 15.1, 15.2, 15.5, 16.1, 16.2, 16.3, 16.6, 16.7, 17.1, 17.2, 17.3, 17.4, 17.5_
- [x] 18.2 Add a workflow-structure test
  - Parse the YAML and assert triggers, inputs, concurrency, permissions, pinned SHAs, release environment, and that publish jobs contain no build steps.
  - _Requirements: 13.1, 13.2, 13.8, 17.1, 17.2, 17.4, 17.5_
- [x] 18.3 CI smoke steps for installer and npm tarball
  - Add the 120 s Ready checks for both artifacts to the workflow.
  - _Requirements: 14.7, 14.8_

- [x] 19. Documentation
  - Update the README: npm install and `opendeploy start` (`--port`, `--no-open`, Node version); installer download/SmartScreen/uninstall-keeps-data; prerequisites per distribution; how a maintainer runs the Release_Workflow, its inputs/secrets, and resuming a draft.
  - _Requirements: 18.1, 18.2, 18.3, 18.4_

## Notes

- Tasks marked `- [ ]` are optional: the two CI/local smoke checks for the installer and npm tarball. The suite passes without them, but they are recommended before a real release.
- Checkpoints (tasks 5, 9, 16) are integration boundaries: the bundles build, the npm distribution runs end to end, and the installed desktop app runs.
- New dev dependencies (`electron`, `electron-builder`, `electron-updater`) are added in task 13.1; no runtime dependencies change.
- Do not execute these tasks as part of spec creation.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1"] },
    { "id": 1, "tasks": ["2.1", "6.1", "11.1", "17.1"] },
    { "id": 2, "tasks": ["2.2", "2.3", "6.2", "11.2", "11.3", "11.4", "11.5", "11.6", "12.1", "17.2", "17.3", "17.4", "17.5"] },
    { "id": 3, "tasks": ["2.4", "2.5", "3.1", "7.1", "12.2", "10"] },
    { "id": 4, "tasks": ["3.2", "4", "7.2", "7.3", "8.1"] },
    { "id": 5, "tasks": ["5", "8.2", "8.3", "8.4", "8.5"] },
    { "id": 6, "tasks": ["8.6"] },
    { "id": 7, "tasks": ["8.7", "9"] },
    { "id": 8, "tasks": ["13.1"] },
    { "id": 9, "tasks": ["13.2", "13.3", "13.4", "13.5", "13.6", "14.1"] },
    { "id": 10, "tasks": ["14.2", "14.3"] },
    { "id": 11, "tasks": ["15.1"] },
    { "id": 12, "tasks": ["15.2", "16"] },
    { "id": 13, "tasks": ["18.1"] },
    { "id": 14, "tasks": ["18.2", "18.3"] },
    { "id": 15, "tasks": ["19"] }
  ]
}
```

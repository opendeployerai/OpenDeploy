# Implementation Plan: Compare and Retrieve Errors

## Overview

Write exploration tests that fail on the current code, write preservation tests that pass on it, then fix the CLI runner, the staging project, and the gateway's selection arguments, and finish with regression and integration runs. All code is TypeScript; tests use `vitest` and `fast-check`.

## Tasks

- [x] 1. Write exploration tests that fail on the unfixed code
  - [x] 1.1 Long selection on Windows uses a manifest
    - In `lib/salesforce/cli-gateway.exploration.test.ts`, build `CliOrgGateway` with `platform: 'win32'` and a fake runner, call `retrieve` with 1,000 valid ids, and assert the argv contains `--manifest` and no `--metadata`
    - Do the same for `retrieveToProject` with a `changes` selection
    - Confirm both fail on the unfixed code because 2,000 `--metadata` arguments are passed
    - _Bugfix: 1.1, 1.2, 2.1, 2.2_
  - [x] 1.2 Synchronous spawn errors are not "not installed"
    - In `lib/salesforce/cli-runner.exploration.test.ts`, inject a `spawn` that throws `{ code: 'ENAMETOOLONG' }` and assert `kind: 'command_failed'` and that the message does not contain the install URL
    - Confirm it fails on the unfixed code with `kind: 'not_installed'`
    - _Bugfix: 1.3, 2.3_
  - [x] 1.3 Staging projects contain their package directory
    - In `lib/salesforce/staging.exploration.test.ts`, call `createStagingProject` and assert `<dir>/force-app` is a directory
    - Confirm it fails on the unfixed code
    - _Bugfix: 1.4, 2.4_

- [x] 2. Write preservation tests that pass on the unfixed code
  - [x] 2.1 Write property test for unchanged short selections
    - **Property 3: Short selections keep their arguments**
    - Keep a copy of the current argument builders in the test as the reference
    - **Validates: Requirements 3.1, 3.7**
  - [x] 2.2 Write property test for invalid ids rejected first
    - **Property 6: Invalid ids are still rejected first**
    - **Validates: Requirements 3.3**
  - [x] 2.3 Write property test for an untouched Project_Root
    - **Property 5: The Project_Root is never written**
    - Run it now for selections under the budget; it covers the fallback path after task 4.3
    - **Validates: Requirements 3.5, 3.6, 2.2**
  - [x] 2.4 Add example tests for `ENOENT` and `EACCES` still reporting "not installed"
    - _Bugfix: 3.4_

- [x] 3. Checkpoint: run `pnpm test` and confirm the task 1 tests fail for the stated reasons and the task 2 tests pass. Ask the user if questions arise.

- [x] 4. Implement the fix
  - [x] 4.1 Classify spawn errors by code
    - Add `classifySpawnError` to `lib/salesforce/cli-runner.ts` and call it from the synchronous `catch` and from `child.on('error')`; allow injecting `spawn` for tests
    - _Bugfix: 2.3, 3.4_
  - [x] 4.2 Write property test for spawn error classification
    - **Property 4: Spawn error classification**
    - **Validates: Requirements 2.3, 3.4**
  - [x] 4.3 Create package directories in Staging_Projects
    - In `createStagingProject`, create each `SFDX_PROJECT_JSON.packageDirectories` path after writing `sfdx-project.json`
    - _Bugfix: 2.4, 3.6_
  - [x] 4.4 Add the command line budget and manifest builder
    - New `lib/salesforce/command-line.ts` (`COMMAND_LINE_BUDGET`, `commandLineLength`, `fitsCommandLine`) and `lib/salesforce/manifest.ts` (`buildPackageXml`, `parsePackageXml`, `writeManifest`)
    - Unit tests for `CustomField:Account.X__c`, `Layout:Account-Account Layout`, `Report:Folder/Name`, and XML escaping
    - _Bugfix: 2.1, 2.2_
  - [x] 4.5 Write property test for the manifest round trip
    - **Property 2: Manifest round trip**
    - **Validates: Requirements 2.1, 3.2**
  - [x] 4.6 Use the Manifest_Fallback in the gateway
    - Add `platform` and `sfLocation` options to `CliOrgGatewayOptions` and the private `changeSelectionArgs` helper
    - `retrieve`: write the manifest in `<Staging_Project>/manifests/`
    - `retrieveToProject` (`changes` only): write it in a temporary Staging_Project removed in `finally`, keep `cwd` at the Project_Root
    - Keep `parseRetrieveResult` calls unchanged
    - _Bugfix: 2.1, 2.2, 3.1, 3.2, 3.3, 3.5, 3.6, 3.7_
  - [x] 4.7 Write property test for the command line budget
    - **Property 1: The command line stays within the budget**
    - **Validates: Requirements 2.1, 2.2**

- [x] 5. Verify the fix and guard against regressions
  - [x] 5.1 Re-run the exploration tests from task 1 and confirm they pass
    - _Bugfix: 2.1, 2.2, 2.3, 2.4_
  - [x] 5.2 Add integration tests
    - `compareChanges` with 800 ids on the forced Windows budget returns comparisons, not "Could not compare"
    - The change source route returns a comparison for one Flow with a fake CLI that rejects missing package directories
    - Manifest folders are gone after both calls, including when the fake retrieve throws
    - _Bugfix: 2.1, 2.4, 3.2, 3.6_
  - [x] 5.3 Confirm the existing `cli-gateway.test.ts`, `staging` property tests, and `compare` tests pass without changes to their expectations
    - _Bugfix: 3.1, 3.2, 3.6, 3.7_

- [x] 6. Final checkpoint: run `pnpm test`, `pnpm typecheck`, and `pnpm lint`, and make sure all checks pass. Ask the user if questions arise.

## Notes

- Tasks marked `*` are optional property tests; each maps one-to-one to a design property and runs at least 100 iterations.
- Task 2.3 is written before the fix and re-run after task 4.6, when it also exercises the manifest path.
- Tasks run in order from top to bottom.

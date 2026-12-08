# Implementation Plan: Local Projects and Version Control

## Overview

The work goes bottom-up in the design's three layers. Part 1 comes first: migration 2 storage, project paths and registration, the file-to-component mapping and snapshots, then retrieve, compare, and deploy from a project. Part 2a adds the safe Git_Runner, the version control mode, repository operations, and migration 3's Git table. Part 2b adds migration 3's pipeline tables, user stories, pipeline setup, the Promotion_Runner with back-promotion and runs, auto-validate, sample-mode Git, and the assistant tools. Routes and screens come after all services exist, followed by the sample-mode end-to-end tests and the README.

Every service is a server module with typed results and no UI coupling, tested with `MemoryStorage`, `SqliteStorage` on a temp file, `SampleOrgGateway`, and real `git` in temporary repositories with a temporary bare repository as the Remote. No real org is needed.

Language: TypeScript (Next.js 16, Node.js 24.15 or later). Tests: Vitest with fast-check, at least 100 runs per property.

## Tasks

- [x] 1. Add migration 2 and project storage
  - [x] 1.1 Define project domain types and extend the Storage_Interface
    - Create `lib/projects/types.ts` with `LocalProject`, `NewLocalProject`, `RetrieveSnapshot`, `FileHash`, `SnapshotContent`, and the `DeploymentSource` union (`org`, `project`, `promotion`)
    - Add the `projects` and `retrieveSnapshots` namespaces to `Storage` in `lib/storage/types.ts`, add `source: DeploymentSource` to `Deployment`, and let `deployments.create` accept a source
    - _Requirements: 2.5, 6.1, 7.1, 12.5_
  - [x] 1.2 Add migration 2 to `lib/storage/sqlite/migrations.ts`
    - Append `{ version: 2, name: 'local_projects', sql: MIGRATION_2_SQL }` with the `projects` and `retrieve_snapshots` tables, the per-mode label and root unique indexes, and the `source_kind`, `source_project_id`, and `source_project_label` columns on `deployments`; leave migration 1 unchanged
    - Add example tests: a new database applies versions 1 and 2, and a version-1 database upgrades with existing deployments read back as `{ kind: 'org' }`
    - _Requirements: 3.4, 6.1, 7.1, 12.5_
  - [x] 1.3 Implement the project namespaces in `MemoryStorage`
    - Enforce unique labels (case-insensitive) and unique roots per mode with `StorageConstraintError`; `setVersionControl` changes only that field
    - Make `projects.remove` cascade to the Retrieve_Snapshot while project-source deployments keep their stored `source_project_label`
    - Make `retrieveSnapshots.save` an upsert that replaces the project's baseline; round-trip every Deployment_Source; keep `deployments.list` filtered by mode
    - _Requirements: 1.4, 1.8, 3.4, 12.4, 12.5, 16.6_
  - [x] 1.4 Implement the project namespaces in `SqliteStorage`
    - Use prepared statements, JSON columns for `component_ids` and `files`, one transaction per mutation, and map unique-index conflicts to `StorageConstraintError`
    - _Requirements: 2.5, 3.4, 6.1, 12.5_
  - [x] 1.5 Extend the shared storage contract suite
    - Add cases to `lib/storage/storage.contract.test.ts` for project create, duplicate label and root, version-control flag, remove with snapshot cascade, snapshot upsert, and org and project deployment sources, run against both storages
    - _Requirements: 1.4, 1.8, 3.4, 6.1, 12.5_
  - [x] 1.6 Write property test for project and source storage equivalence
    - **Property 11: SQLite and in-memory storage behave alike for projects and sources**
    - **Validates: Requirements 6.1, 12.4, 12.5**

- [x] 2. Register and create local projects
  - [x] 2.1 Implement project path containment in `lib/projects/path.ts`
    - Add `ProjectPathError`, `expandHome`, `realProjectRoot` (realpath, resolving symlinks and Windows junctions), `resolveProjectPath` (the `path.relative` check repeated on the realpath when the target exists), and `isInsideStaging`
    - Add symlink and junction examples in a temp directory
    - _Requirements: 2.1, 2.2, 2.3, 2.4_
  - [x] 2.2 Write property test for path containment
    - **Property 1: Project paths never escape the Project_Root**
    - **Validates: Requirements 2.2**
  - [x] 2.3 Implement `sfdx-project.json` parsing in `lib/projects/sfdx-project.ts`
    - Add `parseSfdxProject` returning `invalid_json` or `no_package_directories`, and `readSfdxProject` returning `missing`; select the `default: true` entry, else the first; normalize paths to `/`
    - _Requirements: 1.2, 1.3, 5.6_
  - [x] 2.4 Write property test for package directory parsing
    - **Property 2: sfdx-project.json parsing selects the default package directory**
    - **Validates: Requirements 1.2, 5.6**
  - [x] 2.5 Implement the Project_Registry in `lib/projects/registry.ts`
    - Add `validateProjectLabel` (`empty`, `too_long`, `duplicate`), `register` (parse `sfdx-project.json`, reject a root inside staging or equal to or inside another project's root), and `create` (reject a non-empty target folder, then run `sf project generate --name <name> --output-dir <parent>` through the CLI_Runner and register the result)
    - Add `list` with label, root, default Package_Directory, Version_Control flag, and availability (`missing_root`, `not_a_project`); add `get`, `remove` (registration only), and `availability`
    - Extend `test/fixtures/fake-sf.mjs` for `project generate`; add examples for create into an empty folder, register, a non-project folder, and remove leaving files on disk
    - _Requirements: 1.1, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 2.3, 16.7_
  - [x] 2.6 Write property test for project label validation
    - **Property 3: Project labels are validated by explicit rules**
    - **Validates: Requirements 1.4**

- [x] 3. Map files to components and compute local changes
  - [x] 3.1 Implement the component mapping in `lib/projects/component-map.ts`
    - Add `filePathToComponentId` keyed by the folder marker of each `SupportedMetadataType` (main file and `-meta.xml` sibling to one id, every LWC bundle file to the bundle id, unmatched files to `null`)
    - Add `componentIdToFiles` across every package directory
    - _Requirements: 4.1, 5.6, 6.7_
  - [x] 3.2 Write property test for component mapping
    - **Property 4: Every file of a component maps to the same component id**
    - **Validates: Requirements 5.6, 6.7**
  - [x] 3.3 Implement the snapshot walker in `lib/projects/snapshot.ts`
    - Add `buildSnapshot` (sha256 of every file in every package directory, sorted by path, each path contained by `resolveProjectPath`) and `diffSnapshot` (file classes folded into components, with `unknown:<path>` entries for unmapped files)
    - _Requirements: 3.4, 4.1, 4.4, 4.6_
  - [x] 3.4 Write property test for snapshot stability
    - **Property 5: A snapshot records every file with its hash, and is stable**
    - **Validates: Requirements 3.4**
  - [x] 3.5 Write property test for local-change classification
    - **Property 6: Local-change classification matches the snapshot diff**
    - **Validates: Requirements 4.1, 4.4**
  - [x] 3.6 Implement the local changes service in `lib/projects/local-changes.ts`
    - Add `getLocalChanges(projectId)` that returns a `no_baseline` result when no Retrieve_Snapshot exists, and otherwise rebuilds the current snapshot from disk on every call and diffs it
    - Add examples for no baseline, a refresh after a file edit, and a run with a gateway that throws if called
    - _Requirements: 4.3, 4.5, 4.6_

- [x] 4. Retrieve, compare, and deploy from a project
  - [x] 4.1 Implement Project_Retrieve in `lib/projects/retrieve.ts`
    - List the source Environment's Changes through the Change_Finder; refuse an unavailable Environment or project
    - Add a project retrieve to the Org_Gateway: `CliOrgGateway` runs `sf project retrieve start` with `cwd` set to the Project_Root and `--metadata` for Changes or types, or `--manifest`; `SampleOrgGateway` writes sample bodies into the default Package_Directory without spawning `sf`
    - Track it as a job; on success save a new Retrieve_Snapshot with the source Environment, component ids, and finish time; on failure return the redacted CLI message and leave files and baseline unchanged
    - Add examples for argument assembly, `cwd`, snapshot save on success, and no change on failure
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 16.4_
  - [x] 4.2 Write property test for retrieve isolation
    - **Property 7: Retrieving touches only the retrieved components' files**
    - **Validates: Requirements 3.7**
  - [x] 4.3 Implement the project source in `lib/projects/project-source.ts`
    - Add `readProjectChangeFiles` (per-Change file maps keyed like the target side, with a `problems` entry for a Change with no files) and `copySelectionIntoStaging` (copy the selected components' files into a Staging_Project, preserving the package-relative layout, and return `copied` and `missing`)
    - _Requirements: 5.4, 5.6, 6.5, 6.7_
  - [x] 4.4 Write property test for missing selected components
    - **Property 10: Missing selected components are reported exactly**
    - **Validates: Requirements 6.5**
  - [x] 4.5 Add a source-side provider to `lib/salesforce/compare.ts`
    - Add the optional `CompareSourceProvider`; when given, take the source map from it and still retrieve only the target into staging; keep the source-org retrieve as the default so existing callers and tests are unchanged
    - Mark a Change with a provider problem "Could not compare" and compare the rest
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5_
  - [x] 4.6 Write property test for project-source comparison
    - **Property 8: Project-source comparison matches the shared comparison**
    - **Validates: Requirements 5.2**
  - [x] 4.7 Extend the deployment service for a project source
    - Accept `DeploymentSourceInput` in `create`, recording the project label in the snapshot fields; accept the `promotion` variant in the type now (it is implemented in 12.8)
    - In `validate` and `start`, build the Staging_Project with `copySelectionIntoStaging` instead of `gateway.retrieve`, and block the run listing the missing ids when any selected component has no files
    - Compute the selection hash over each selected file's id and content hash so an edit after validation makes the run gate return `validation_stale`
    - Add integration tests with `MemoryStorage`, `SampleOrgGateway`, and a temp project: create → compare → validate → start → monitor → succeeded; existing org-to-org tests stay unchanged
    - _Requirements: 5.5, 6.2, 6.3, 6.4, 6.5, 6.6, 12.1, 12.5_
  - [x] 4.8 Write property test for the selection hash
    - **Property 9: The selection hash changes when selected file content changes**
    - **Validates: Requirements 6.4**

- [x] 5. Checkpoint: local projects
  - Ensure all tests pass, ask the user if questions arise.

- [x] 6. Build the safe Git_Runner
  - [x] 6.1 Implement Git discovery in `lib/git/locate.ts`
    - Add `locateGit`, `getGitLocation` (cached per process), and `resetGitLocationForTests`; return null when Git is absent
    - Parse `OPENDEPLOY_GIT_PATH` in `lib/config.ts`
    - _Requirements: 8.1, 16.5_
  - [x] 6.2 Implement the argument allow-list in `lib/git/allow.ts`
    - Add `ALLOWED_SUBCOMMANDS`, `FORBIDDEN_SUBCOMMANDS`, `FORBIDDEN_FLAGS`, and `checkGitArgs`, scanning every argument
    - _Requirements: 8.8_
  - [x] 6.3 Write property test for the allow-list
    - **Property 12: Forbidden git commands are always rejected**
    - **Validates: Requirements 8.8**
  - [x] 6.4 Implement Git redaction in `lib/git/redact.ts`
    - Add `redactGitText` (URL userinfo replaced by `[redacted]`, then the shared `redactText`) and `redactRemoteUrl`
    - _Requirements: 8.7, 17.6_
  - [x] 6.5 Write property test for credential redaction
    - **Property 13: Credentials are redacted from URLs and output**
    - **Validates: Requirements 8.7**
  - [x] 6.6 Implement ref and argument validation in `lib/git/refs.ts`
    - Add `isValidBranchName`, `isValidRemoteName`, `RESERVED_BRANCH_PREFIXES`, `hasReservedPrefix`, `featureBranchName`, `promotionBranchName`, and `validateRemoteUrl` (`file://` only with `allowFile`)
    - _Requirements: 8.3, 8.4, 13.4, 14.2, 16.1, 19.3_
  - [x] 6.7 Write property test for branch and remote names
    - **Property 14: Branch and remote names are valid and non-flaglike**
    - Cross-check a sample of names against real `git check-ref-format --branch`
    - **Validates: Requirements 8.3, 8.4, 13.4**
  - [x] 6.8 Implement `runGit` in `lib/git/runner.ts`
    - Run `checkGitArgs` and the `cwd` containment check (a registered Project_Root, or `<dataDir>/worktrees/<projectId>/` once 12.1 lands) before spawning; spawn with `shell: false`, the `core.quotepath=off` and `color.ui=false` base flags, and the `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, and `LC_ALL=C` overlay (`GIT_OPTIONAL_LOCKS=0` for `status`)
    - Add a 3-process semaphore, 30-second local and 300-second network timeouts with the shared process-tree kill, redaction of all output, and `GitErrorKind` classification from stderr
    - Add examples for shell metacharacters passed literally, a tiny timeout, a non-repo folder, a `cwd` outside every root, and `not_installed`
    - _Requirements: 8.1, 8.2, 8.5, 8.6, 8.7, 8.8_

- [x] 7. Add version control mode and repository operations
  - [x] 7.1 Add migration 3's Git part and the `projectGit` namespace
    - Append `{ version: 3, name: 'version_control', sql: MIGRATION_3_SQL }` with the `project_git` table; add `ProjectGitSettings` and the `projectGit` namespace to `lib/storage/types.ts`
    - Implement it in `MemoryStorage` and `SqliteStorage` (cascade on project removal, kept when Version_Control is turned off) and extend the contract suite
    - _Requirements: 7.5, 7.7, 8.7, 12.4, 24.3_
  - [x] 7.2 Write property test for Git settings storage equivalence
    - **Property 17: SQLite and in-memory storage behave alike for Git settings**
    - **Validates: Requirements 7.7, 12.4**
  - [x] 7.3 Implement the porcelain v2 status parser in `lib/git/status.ts`
    - Add `parseStatusV2` for `-z --branch` output (branch headers, `1`, `2`, `u`, `?`, and `!` entries, rename pairs, and the unborn `(initial)` header as `hasCommits: false`) and a `renderStatusV2` serializer for tests
    - _Requirements: 9.2, 9.5_
  - [x] 7.4 Write property test for the status parser
    - **Property 15: The porcelain v2 status parser round-trips**
    - **Validates: Requirements 9.2, 9.5**
  - [x] 7.5 Implement repository operations in `lib/git/repo.ts`
    - Add `listBranches`, `readStatus`, `diffFile`, `diffRefs`, `stage` and `unstage` (each path contained by `resolveProjectPath`), `commit`, `createBranch`, `switchBranch` (returns `dirty_tree`, never discards), `fetch`, `pull --ff-only` (`non_fast_forward` when diverged, conflicting files on `conflict`), `push` (with `--set-upstream` only when asked), and `listRemotes`
    - Add integration tests in temp repos with a temp bare Remote for each operation, including an unborn repo, a divergent pull, an `auth_failed` URL, and a repo with no Remote
    - _Requirements: 9.1, 9.3, 9.4, 9.5, 10.1, 10.2, 10.5, 10.6, 10.7, 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7_
  - [x] 7.6 Implement the version control mode in `lib/git/vc-mode.ts`
    - Add `enable` for `init` (`git init -b main` and an initial commit, prompting for identity first when missing), `adopt` (no reinit, Main_Branch read from the repo), and `clone` (validate the URL, clone into an empty parent, register the folder, store the redacted Remote URL)
    - Add `disable` (flag only; `.git`, files, and stored data stay), `readIdentity`, and `setIdentity` (validate, then `git config --local`)
    - Add integration tests for each path, a temp `HOME` whose global config is untouched, and a second project that is unaffected
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 12.4, 24.1, 24.2, 24.3, 24.4, 24.5_
  - [x] 7.7 Write property test for local-only identity writes
    - **Property 16: Git identity is only ever written with --local**
    - **Validates: Requirements 24.3, 24.4**
  - [x] 7.8 Write property test for identity validation
    - **Property 18: Identity input validation follows the stated rules**
    - **Validates: Requirements 24.5**
  - [x] 7.9 Implement the Project_Lock in `lib/projects/lock.ts`
    - Add a per-project lock behind a small interface, taken by every Git action and Pipeline_Run step, that refuses a second holder with a `project_busy` result naming the holding operation
    - _Requirements: 14.11_
  - [x] 7.10 Use the Working_Tree_Status for local changes when Version_Control is on
    - Extend `getLocalChanges` to fold the changed, staged, and untracked files from `readStatus` into components through `filePathToComponentId`
    - _Requirements: 4.2, 4.4_

- [x] 8. Checkpoint: Git layer
  - Ensure all tests pass, ask the user if questions arise.

- [x] 9. Add the pipeline tables and storage
  - [x] 9.1 Define pipeline domain types and storage namespaces
    - Create `lib/pipeline/types.ts` with `UserStory`, `Pipeline`, `PipelineStage`, `Promotion`, `PromotionState`, `StoryStageStatus`, `PipelineRun`, `PipelineRunStatus`, `PipelineRunLog`, `LOG_MESSAGE_MAX`, and `LOG_LINES_MAX`
    - Add the `userStories`, `pipelines`, `promotions`, `storyStageStatuses`, and `pipelineRuns` namespaces to `lib/storage/types.ts`
    - _Requirements: 2.5, 15.2_
  - [x] 9.2 Append the pipeline tables to migration 3
    - Add `user_stories`, `story_changes`, `pipelines`, `pipeline_stages`, `promotions` (with `promotions_one_active_per_project`), `promotion_stories`, `pipeline_runs`, `pipeline_run_logs`, and `story_stage_status` to `MIGRATION_3_SQL`
    - _Requirements: 13.3, 13.4, 14.11, 15.1, 15.3, 19.1, 23.1_
  - [x] 9.3 Implement the pipeline namespaces in `MemoryStorage`
    - Allocate `US-0001` and `P0001` ids per project inside the insert; reject a second active promotion; union change lists in `addChanges`; upsert stage statuses with `not_present` as the default
    - Make `appendLog` store `redactGitText` of the message, capped at `LOG_MESSAGE_MAX`, dropping the oldest lines beyond `LOG_LINES_MAX`; keep runs after a final status; filter project lists by mode
    - _Requirements: 14.1, 14.11, 15.1, 15.3, 15.6, 16.6, 19.1, 19.8, 23.1_
  - [x] 9.4 Implement the pipeline namespaces in `SqliteStorage`
    - Allocate ids in the same transaction as the insert and map the active-promotion index conflict to `StorageConstraintError`
    - _Requirements: 2.5, 14.11, 15.1, 15.3_
  - [x] 9.5 Extend the contract suite with the pipeline namespaces
    - _Requirements: 15.1, 15.3, 15.6, 19.1, 23.1_
  - [x] 9.6 Write property test for pipeline storage equivalence
    - **Property 28: SQLite and in-memory storage behave alike for pipeline tables**
    - **Validates: Requirements 15.1, 15.3, 16.6, 19.1, 23.1**

- [x] 10. Create user stories
  - [x] 10.1 Implement story creation in `lib/pipeline/stories.ts`
    - Add `validateStoryTitle`, `list`, and `create`: reject `invalid_title`, `no_pipeline`, and `main_missing_commit`; allocate the id under the Project_Lock; create `feature/<id>` from the Main_Branch tip; default the start stage to the first Pipeline_Stage
    - _Requirements: 17.3, 19.1, 19.2, 19.3, 19.4_
  - [x] 10.2 Implement story commits
    - Add `commitLocal`: reject `deleted_selected`, `empty_message`, `nothing_selected`, and `identity_required`; switch to the Feature_Branch, stage exactly the selected components' files, commit with a message starting with the story id, union the ids into the change list, and push when a Remote is configured
    - Add `commitFromOrg`: refuse with the file list when the retrieve would overwrite uncommitted files, then run the Project_Retrieve before staging and committing
    - Add integration tests in a temp repo with a temp bare Remote
    - _Requirements: 19.5, 19.6, 19.7, 19.8, 19.9, 19.10, 24.2_
  - [x] 10.3 Write property test for id sequencing
    - **Property 19: Story and promotion ids are sequenced per project**
    - **Validates: Requirements 14.1, 19.1**
  - [x] 10.4 Write property test for derived branch names
    - **Property 21: Feature and promotion branch names are derived correctly**
    - **Validates: Requirements 14.2, 19.3**
  - [x] 10.5 Write property test for story title validation
    - **Property 30: Story titles are validated by explicit rules**
    - **Validates: Requirements 19.2**

- [x] 11. Set up pipelines
  - [x] 11.1 Implement pipeline setup in `lib/pipeline/pipelines.ts`
    - Add `save` with the rules in order (`too_few_stages`, `duplicate_environment`, `duplicate_branch`, `reserved_prefix`, `last_stage_not_main`, `main_missing_commit`), returning the missing Environment_Branches without creating them
    - Add `createMissingBranches` (`git branch <env> main`, the only path that creates an Environment_Branch), `reorder` (the new last stage is the Production_Stage), `runnability` (`branch_missing`, `env_removed`, `env_unavailable`), and `setAutoValidate` (off by default)
    - Add integration tests for valid and invalid lists, confirmed branch creation, reorder, and runnability
    - _Requirements: 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.7, 13.8, 13.9, 13.10, 13.11, 18.2_
  - [x] 11.2 Write property test for pipeline stage order
    - **Property 20: Pipeline stage order is valid**
    - **Validates: Requirements 13.1, 13.2, 13.3, 13.4**

- [x] 12. Run promotions and back-promotions
  - [x] 12.1 Implement the Promotion_Worktree manager in `lib/pipeline/worktree.ts`
    - Add `add` (`git worktree add <dataDir>/worktrees/<projectId>/<promotionId> <branch>`), `reuse`, `remove`, and `pruneAtStartup` (`git worktree prune` and removal of orphaned folders with no non-final promotion)
    - Extend the `runGit` containment check to accept a `cwd` inside the project's worktree folder
    - _Requirements: 8.2, 14.12_
  - [x] 12.2 Implement Pipeline_Run recording in `lib/pipeline/runs.ts`
    - Create a run on start and on retry; record merge results, deployment id, validation result, Environment_Branch merge result, status, and step log lines through `appendLog`
    - Report each Promotion with its latest run's status, mark it completed once a run succeeds, and keep finished runs
    - _Requirements: 15.1, 15.2, 15.3, 15.4, 15.5, 15.6_
  - [x] 12.3 Write property test for run log redaction and caps
    - **Property 27: Pipeline-run logs are redacted and capped**
    - **Validates: Requirements 15.3, 8.7**
  - [x] 12.4 Implement story stage status and the board in `lib/pipeline/status.ts`
    - Add presence (start stage or `deployed`), `currentStage`, `buildBoard`, and the transitions: `in_promotion` on inclusion (remembering the prior value), `deployed` with the promotion id on success, and the prior value on failure or cancel
    - _Requirements: 22.1, 23.1, 23.2, 23.3, 23.4, 23.5, 23.6_
  - [x] 12.5 Implement missing stories in `lib/pipeline/missing.ts`
    - Add `missingStories`: stories present in a Higher_Stage and not in the target stage, intersected with an injected `merge-base --is-ancestor` check
    - _Requirements: 22.1, 22.2_
  - [x] 12.6 Write property test for missing-stories presence
    - **Property 25: Missing-stories presence is a correct set difference**
    - **Validates: Requirements 22.1, 22.2, 22.5, 23.5**
  - [x] 12.7 Implement promotion start and feature merges in `lib/pipeline/promotion-runner.ts`
    - Add `start`: allocate the Promotion id, reject an active promotion, a story with an empty change list, a non-runnable stage, and a dirty user checkout; create the worktree and the Promotion_Branch from the destination Environment_Branch
    - Merge each Feature_Branch with `git merge --no-ff` in User_Story id order; on conflict run `git merge --abort`, keep the successful merges, set the run `blocked`, and list the conflicting files and stories; push the Promotion_Branch when a Remote is set
    - Persist the state after every transition and set each included story `in_promotion` in the destination stage
    - _Requirements: 14.1, 14.2, 14.3, 14.9, 14.10, 14.11, 19.11, 20.1, 20.3, 21.1, 21.2, 23.2_
  - [x] 12.8 Implement validation, deploy, and the Environment_Branch merge
    - Implement the `promotion` Deployment_Source: the selection is the union of the stories' change lists, copied from the worktree with `copySelectionIntoStaging`, targeting the destination stage's Environment
    - Run the existing validation, test levels, production safeguards (`awaiting_confirmation` until `confirm` gets the typed label, quick deploy when eligible), Job_Monitor, and cancel
    - On `succeeded` only, merge the Promotion_Branch into the Environment_Branch with `--no-ff` in the worktree, push it when a Remote is set, and complete; on failure or cancel leave the Environment_Branch unchanged; on an Environment_Branch conflict abort and set `blocked_merge`
    - Remove the worktree on a final state, update story statuses, and stop after one stage
    - Add integration tests for the non-production happy path, the production confirmation, cancel mid-run, an Environment_Branch conflict, and the user's checkout branch unchanged throughout
    - _Requirements: 14.4, 14.5, 14.6, 14.7, 14.8, 14.9, 14.12, 14.13, 20.2, 23.3, 23.4_
  - [x] 12.9 Implement retry and resume
    - Add `retry`: reuse the Promotion_Branch, fetch and fast-forward it when a Remote is set (blocked when diverged), recreate the worktree at its tip, merge only Feature_Branches that are not ancestors, then continue to validation
    - Add `resumeAll` and call it with `pruneAtStartup` from `lib/startup.ts`
    - Add an integration test that resolves a conflict on the Promotion_Branch in a second checkout and retries
    - _Requirements: 21.3, 21.4, 21.5, 21.6, 21.7_
  - [x] 12.10 Implement back-promotion
    - Start with `backPromotion: true` into a Lower_Stage; reject a story already present in the destination or not present in any Higher_Stage; on success record each story `deployed` in the destination and leave its current stage unchanged
    - _Requirements: 22.3, 22.4, 22.5_
  - [x] 12.11 Write property test for one active promotion
    - **Property 22: At most one active promotion per project**
    - **Validates: Requirements 14.11**
  - [x] 12.12 Write property test for promotion state transitions
    - **Property 23: Promotion state transitions are legal and merge-safe**
    - **Validates: Requirements 14.3, 14.6, 14.7, 20.1, 20.2, 20.3, 21.1**
  - [x] 12.13 Write property test for retry ancestry detection
    - **Property 24: Retry merges exactly the not-yet-contained feature branches**
    - **Validates: Requirements 21.5, 21.6**
  - [x] 12.14 Write property test for selection and change-list unions
    - **Property 26: Promotion selection and story change lists are correct unions**
    - **Validates: Requirements 14.4, 19.5, 19.8**
  - [x] 12.15 Write property test for status restore on failure
    - **Property 32: A failed or canceled promotion restores prior stage status**
    - **Validates: Requirements 23.4**

- [x] 13. Add auto-validate
  - [x] 13.1 Implement the poller in `lib/pipeline/auto-validate.ts`
    - Add `check` (enabled stages whose Environment_Branch head has no validation) and `validate` (Check_Only_Validation only), run when the Local_User refreshes the Pipeline view; never create or start a deployment, Promotion, or Back_Promotion
    - _Requirements: 18.1, 18.2, 18.3_
  - [x] 13.2 Write property test for auto-validate
    - **Property 29: Auto-validate never starts a deployment**
    - **Validates: Requirements 18.1, 18.3**

- [x] 14. Checkpoint: pipeline services
  - Ensure all tests pass, ask the user if questions arise.

- [x] 15. Seed sample-mode Git
  - [x] 15.1 Implement the sample repository in `lib/pipeline/sample.ts`
    - In `sample` mode, create under the Data_Directory a sample Local_Project Git_Repository with a local bare Remote (a `file://` URL allowed only here), the branches `dev1`, `int`, `uat`, and `main`, sample User_Stories committed from the sample changes, and a sample Pipeline mapped to the sample Environments
    - Make seeding idempotent and call it from `lib/startup.ts`; when Git is missing, return a `git_required` state and skip seeding
    - _Requirements: 16.1, 16.2, 16.3, 16.5_
  - [x] 15.2 Write sample-mode example tests
    - Cover seeding, a second seeding that changes nothing, Git missing with org-to-org flows still working, mode-isolated lists, and no `sf` process started
    - _Requirements: 16.4, 16.5, 16.6, 16.7_

- [x] 16. Extend the assistant
  - [x] 16.1 Add the project and pipeline tools to `lib/deployment-assistant.ts`
    - Add `listProjects`, `showLocalChanges`, `showGit`, `listUserStories`, `listPipelineStages`, `showPromotionStatus`, and `createUserStory`, each calling the same services as the screens; pass every result through `redact` and `redactGitText`
    - For a deploy-from-project request, run the Check_Only_Validation only and point to the review screen
    - _Requirements: 17.1, 17.2, 17.3, 17.4, 17.6_
  - [x] 16.2 Write property test for the assistant tool set
    - **Property 31: The assistant tool set excludes every forbidden action**
    - **Validates: Requirements 17.5**

- [x] 17. Add the API routes
  - [x] 17.1 Add the project routes
    - Add `GET`/`POST /api/projects` (create and register), `GET`/`DELETE /api/projects/[id]`, `GET /api/projects/[id]/changes?refresh=1`, `POST /api/projects/[id]/retrieve` (202), and `GET /api/projects/[id]/retrieve/changes`
    - Check availability first and map errors as in the design's Part 1 error table
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 2.2, 2.3, 3.1, 3.5, 3.6, 4.1, 4.2, 4.3, 4.5_
  - [x] 17.2 Extend the deployment routes for the project source
    - Accept the `source` union in `POST /api/deployments`; use the project source in compare; return 409 with the missing ids from validate and start; include the source in list resources
    - _Requirements: 5.1, 5.4, 6.1, 6.2, 6.5, 12.5_
  - [x] 17.3 Add the Git routes
    - Add `POST /api/projects/[id]/vc`, the `clone` kind on `POST /api/projects`, and the `git`, `git/diff`, `git/stage`, `git/commit`, `git/branch`, `git/fetch`, `git/pull`, `git/push`, and `git/identity` routes
    - Reject when the project is unavailable, Version_Control is off, or the Project_Lock is held; map errors as in the Part 2a error table
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 9.1, 9.2, 9.3, 9.4, 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7, 12.3, 14.11, 24.1, 24.2, 24.3, 24.5_
  - [x] 17.4 Add the story, pipeline, and promotion routes
    - Add the `stories`, `stories/[sid]/commit`, `pipeline`, `pipeline/branches`, `pipeline/reorder`, `pipeline/auto-validate`, `pipeline/validate`, `promotions`, `promotions/[pid]/retry`, `promotions/[pid]/confirm`, `promotions/[pid]/cancel`, `back-promotions`, and `runs/[rid]` routes
    - Return 202 with the Promotion state and latest run for long operations; map errors as in the Part 2b error table
    - _Requirements: 13.1, 13.5, 13.9, 13.10, 14.1, 14.5, 15.4, 15.5, 18.2, 18.3, 19.1, 19.5, 21.3, 22.3, 23.6_

- [x] 18. Update the screens
  - [x] 18.1 Build the projects list
    - Create `app/(workspace)/projects/page.tsx` with label, Project_Root, default Package_Directory, availability badge, the Version_Control toggle (init, adopt, clone), and create and register dialogs; add a navigation link
    - _Requirements: 1.6, 1.7, 7.1, 7.5, 12.3_
  - [x] 18.2 Build the project detail screen
    - Create `app/(workspace)/projects/[id]/page.tsx` with package directories, the last retrieve, Local_Changes grouped by component with per-file classes and refresh, the no-baseline message, and the Retrieve Change picker
    - _Requirements: 3.1, 3.3, 4.1, 4.3, 4.4, 4.5_
  - [x] 18.3 Build the Git panel and identity prompt
    - Show branches with upstreams, changed, staged, and untracked lists with per-file diffs, refresh, stage and unstage, the commit box, create and switch branch, and fetch, pull, and push (disabled with no Remote); show only when Version_Control is on
    - Add the identity prompt with inline validation
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5, 10.3, 10.4, 10.7, 11.6, 12.2, 24.2, 24.5_
  - [x] 18.4 Update the review screen and deployment list
    - Show project-source comparisons with "Could not compare" rows, reuse the validate and start flow, and label each deployment row with its Deployment_Source; keep org-to-org screens unchanged
    - _Requirements: 5.1, 5.3, 5.4, 6.3, 12.1, 12.5_
  - [x] 18.5 Build the user stories screen
    - Add the story list with id, title, change list, and current stage; a create form validating the title; and a commit panel that reuses the Local_Changes view with deletions unselectable
    - _Requirements: 19.1, 19.2, 19.5, 19.6, 19.9_
  - [x] 18.6 Build the pipeline setup screen
    - Add the ordered stage editor with inline rule messages, the missing-branches prompt, drag reordering, runnability badges, and the auto-validate toggle with its validation offer
    - _Requirements: 13.1, 13.5, 13.8, 13.9, 13.10, 13.11, 18.2_
  - [x] 18.7 Build the pipeline board and promotion views
    - Add the board (one column per stage, cards under the current stage, per-stage status, missing-story badges), the promotion and back-promotion dialogs, the run view with merge results, validation, deployment console, Environment_Branch merge, and step log, the retry action with conflicting files, and the typed-label confirmation
    - _Requirements: 14.5, 15.4, 15.5, 21.2, 22.2, 22.3, 23.6_
  - [x] 18.8 Add the sample-mode Git banner
    - State that Git is required for the version control sample when Git is missing in `sample` mode
    - _Requirements: 16.5_

- [x] 19. Write sample-mode end-to-end tests
  - [x] 19.1 Write the pipeline end-to-end route test
    - With `SampleOrgGateway` and real `git` against the seeded sample repo and its bare Remote: create a story and commit to its Feature_Branch; promote it to `int` (feature merge, simulated validation and deploy, Environment_Branch merge, push)
    - Promote a second, conflicting story to `int`, assert the run is `blocked`, resolve on the Promotion_Branch in a separate checkout, commit, retry, and assert it completes
    - Promote one stage at a time to `main` with the typed-label confirmation; back-promote a story present in a Higher_Stage into a lower stage that lacks it and assert `deployed` there with the current stage unchanged
    - Assert worktrees are removed on completion and `pruneAtStartup` clears a simulated crashed-run worktree
    - _Requirements: 14.5, 14.13, 16.1, 16.2, 16.3, 16.4, 21.2, 21.3, 21.6, 22.3, 22.4_
  - [x] 19.2 Write the project-source end-to-end route test
    - Register a temp project → retrieve → local changes → create a project-source deployment → compare → validate → start → succeeded; assert the deployment list labels org and project rows and the existing org-to-org route tests still pass
    - _Requirements: 3.2, 3.4, 4.1, 5.1, 6.2, 6.3, 12.1, 12.5_

- [x] 20. Update the README
  - [x] 20.1 Document local projects and version control
    - Document registering and creating projects, retrieve and local changes, deploying from a project, the Git requirement and `OPENDEPLOY_GIT_PATH`, that Git credentials come from the Local_User's own Git configuration, the blocked Git operations, pipelines and promotions, the worktrees folder under the Data_Directory, and the sample-mode Git repository
    - _Requirements: 8.1, 8.8, 11.4, 16.1, 16.5_

- [x] 21. Final checkpoint
  - Ensure all tests pass, ask the user if questions arise.

## Notes

- Tasks marked `*` are optional property tests and can be skipped for a faster first version; the example and integration tests in the other tasks still cover the behavior.
- Each property test maps one-to-one to a property in the design and runs at least 100 cases, tagged `// Feature: local-projects-and-version-control, Property N: <name>`.
- Every service (Project_Registry, Project_Retrieve, local changes, Git repo operations, version control mode, stories, pipelines, Promotion_Runner, runs, auto-validate) is a server module with typed results and no UI coupling, so the later MCP spec (`.kiro/specs/mcp-server`) can call it directly. Long operations stay jobs on the existing deployment record and Job_Monitor so they map to MCP Agent_Jobs.
- The Project_Lock in 7.9 is in-process behind an interface; the MCP spec replaces it with the database-backed lock that expires after 60 seconds.
- Migration 3 is built in two steps (7.1 Git table, 9.2 pipeline tables). It is unreleased until this feature ships, so 9.2 appends to the same `MIGRATION_3_SQL`; delete any local development database created between the two steps.
- Promotion ids follow requirements.md (`P0001`); the design's Property 19 and storage comment write `P-0001`, which the implementation should treat as `P0001`.
- Org-to-org deployments, routes, and screens must behave exactly as before at every checkpoint (R5.5, R6.6, R12.1).
- Real-org and real-hosting checks are manual and are not part of these tasks.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1", "2.3"] },
    { "id": 1, "tasks": ["1.2", "1.3", "2.2", "2.4", "3.1"] },
    { "id": 2, "tasks": ["1.4", "2.5", "3.2", "3.3", "4.3"] },
    { "id": 3, "tasks": ["1.5", "2.6", "3.4", "3.5", "3.6", "4.4", "4.5"] },
    { "id": 4, "tasks": ["1.6", "4.1", "4.6", "4.7"] },
    { "id": 5, "tasks": ["4.2", "4.8"] },
    { "id": 6, "tasks": ["5"] },
    { "id": 7, "tasks": ["6.1", "6.2", "6.4", "6.6", "7.3", "7.9"] },
    { "id": 8, "tasks": ["6.3", "6.5", "6.7", "6.8", "7.1", "7.4"] },
    { "id": 9, "tasks": ["7.2", "7.5"] },
    { "id": 10, "tasks": ["7.6", "7.10"] },
    { "id": 11, "tasks": ["7.7", "7.8"] },
    { "id": 12, "tasks": ["8"] },
    { "id": 13, "tasks": ["9.1"] },
    { "id": 14, "tasks": ["9.2", "9.3"] },
    { "id": 15, "tasks": ["9.4"] },
    { "id": 16, "tasks": ["9.5"] },
    { "id": 17, "tasks": ["9.6", "10.1", "11.1", "12.1", "12.2", "12.4"] },
    { "id": 18, "tasks": ["10.2", "10.3", "10.4", "10.5", "11.2", "12.3", "12.5"] },
    { "id": 19, "tasks": ["12.6", "12.7"] },
    { "id": 20, "tasks": ["12.8"] },
    { "id": 21, "tasks": ["12.9"] },
    { "id": 22, "tasks": ["12.10"] },
    { "id": 23, "tasks": ["12.11", "12.12", "12.13", "12.14", "12.15", "13.1"] },
    { "id": 24, "tasks": ["13.2"] },
    { "id": 25, "tasks": ["14"] },
    { "id": 26, "tasks": ["15.1", "16.1", "17.1", "17.2", "17.3"] },
    { "id": 27, "tasks": ["15.2", "16.2", "17.4", "18.1"] },
    { "id": 28, "tasks": ["18.2", "18.4", "18.5", "18.6", "18.7"] },
    { "id": 29, "tasks": ["18.3", "18.8"] },
    { "id": 30, "tasks": ["19.1", "19.2", "20.1"] },
    { "id": 31, "tasks": ["21"] }
  ]
}
```

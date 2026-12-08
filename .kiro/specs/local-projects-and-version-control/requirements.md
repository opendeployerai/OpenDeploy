# Requirements Document

## Introduction

This feature extends OpenDeploy from an org-to-org deployment tool into one that also works with Salesforce source on the Local_User's disk and, optionally, with Git version control and branch-based pipelines. It builds on the completed `salesforce-cli-integration` spec and reuses its terminology, storage interface, CLI runner, comparison, validation, deployment, and production safeguards.

Three new capabilities are added, each layered on the existing deployment engine:

- **Local projects.** The Local_User can create a new Salesforce DX project folder on disk, register an existing one, retrieve (pull) selected metadata from an org into a project, see what changed in the project, and use a project as a deployment source with the same validation, production gate, and job monitoring that org-to-org deployments already use.
- **Version control mode.** A per-project toggle. When on, the project folder is a Git repository. OpenDeploy shows branches, working-tree status, and diffs, and runs Git actions (init, open, clone, stage, commit, branch, switch, fetch, pull, push, merge) through a safe Git runner that mirrors the CLI_Runner's safety rules.
- **Pipelines with user stories.** Pipelines follow Copado's branching strategy. Every pipeline stage is a saved Environment with one long-lived environment branch (for example `dev1` → `int` → `uat` → `main`), and the last (production) stage uses the main branch. Work is grouped into user stories, each with its own feature branch created from the main branch. A promotion moves one or more user stories to the next stage: OpenDeploy creates a promotion branch from the destination environment branch, merges the stories' feature branches into it, validates and deploys it to the destination Environment with the existing gates, and only after a successful deployment merges it into the destination environment branch. Back-promotion uses the same mechanics to bring lower stages in line with higher ones. Promotions are recorded with status and logs.

The pipeline model follows Copado: when a user story is promoted, a promotion branch is created from the destination branch and the feature branches of the promoted user stories are merged into it, using the file versions from the feature branches rather than from the source org branch. Sources: [Copado, A Guide to DevOps Branching Strategies](https://www.copado.com/resources/blog/devops-branching-strategies) and [Copado documentation on pipeline promotions](https://docs.copado.com/articles/?_escaped_fragment_=copado-pipelines-publication/modify-user-story-deployment-steps-in-salesforce-source-format-pipelines-promotion). Content was rephrased for compliance with licensing restrictions.

The app stays local-only, single-user, and bound to 127.0.0.1. It does not become a code editor; the Local_User edits files with their own tools. Git and Salesforce credentials stay with the Local_User's own tooling, the same way `sf org login` stays in the terminal today.

### In scope

- Creating, registering, listing, and removing Local_Projects.
- Retrieving metadata from an org into a Local_Project, and listing a Local_Project's local changes.
- Comparing a Local_Project against a target Environment before deployment, across all of its Package_Directories.
- Deploying from a Local_Project as a deployment source, with all existing safeguards.
- A per-project Version_Control toggle and Git operations through a safe Git_Runner.
- Pipelines of Environment_Branches mapped to saved Environments, User_Stories with Feature_Branches, user-triggered Promotion and Back_Promotion through Promotion_Branches, per-stage story status, and Pipeline_Run history.
- Sample-mode equivalents so every new flow can be tried without an org or a hosted remote.
- Path containment for all project and Git file access.

### Out of scope (deferred)

- Hosted or remote CI runners. Pipelines run locally on the Local_User's machine only.
- Pull-request integrations with GitHub, GitLab, Bitbucket, or other hosting APIs. These are deferred to a later phase. OpenDeploy pushes Feature_Branches, Promotion_Branches, and Environment_Branches to the configured Remote so the Local_User can open pull requests in their hosting tool themselves.
- Scheduled or webhook-driven pipeline runs. Pipelines run on user action (with an optional auto-validate described in Requirement 18); there is no background scheduler or server-side webhook listener.
- Destructive Salesforce changes (deleting metadata in the target org) stay out of scope, as in the existing spec. Deletions are shown but not selectable, and `destructiveChanges` manifests are not generated.
- Resolving Git merge conflicts inside OpenDeploy. Conflicts block a Promotion with a clear message; the Local_User resolves them on the Promotion_Branch with their own tools and then retries the Promotion (Requirement 21).
- Git history rewriting (rebase, reset --hard, force push, filter-branch, squash merges) and submodule management.
- Multiple Salesforce DX projects in one Git repository. Each Local_Project's Project_Root is the top level of its own Git_Repository. Multiple Package_Directories inside one project are in scope (Requirements 3, 4, 5, and 6).

## Glossary

Terms defined in the `salesforce-cli-integration` requirements (OpenDeploy, Local_User, Data_Directory, Local_Database, Storage_Interface, Schema_Migration, CLI_Runner, Org_Registry, Change_Finder, Deploy_Runner, Deployment_Assistant, Salesforce_CLI, Authorized_Org, Environment, Production_Environment, Source_Tracking, Change, Staging_Project, Check_Only_Validation, Deploy_Job, Org_Data_Source, Final_Status) keep their meaning here. New terms:

- **Local_Project**: A Salesforce DX project folder on the Local_User's disk that OpenDeploy has registered, identified by a stored absolute Project_Root path and a label. It contains an `sfdx-project.json` file and at least one Package_Directory.
- **Project_Root**: The absolute path to the top folder of a Local_Project, the folder that contains its `sfdx-project.json`.
- **Project_Registry**: The OpenDeploy module that creates, registers, lists, and removes Local_Projects and stores their metadata.
- **Package_Directory**: A source folder declared in a Local_Project's `sfdx-project.json` that holds metadata in source format. The default Package_Directory is the one marked default in that file.
- **Project_Retrieve**: An operation that retrieves selected metadata from an Environment into a Local_Project's default Package_Directory using `sf project retrieve start`.
- **Retrieve_Snapshot**: A stored record, taken when a Project_Retrieve finishes, of the relative path and content hash of every file in every Package_Directory of a Local_Project.
- **Local_Change**: A metadata component in a Local_Project whose files differ from a chosen baseline (the Retrieve_Snapshot or the Git working tree).
- **Deployment_Source**: The origin of a deployment's metadata, either a source Environment (as today) or a Local_Project (new).
- **Version_Control**: A per-project mode in which a Local_Project's Project_Root is a Git repository that OpenDeploy reads and operates through the Git_Runner.
- **Git_Runner**: The OpenDeploy server module that runs Git commands as child processes with an argument list and no command shell, mirroring the CLI_Runner's safety rules.
- **Git_Repository**: A Git working tree whose top level is a Local_Project's Project_Root.
- **Branch**: A named Git branch in a Git_Repository.
- **Working_Tree_Status**: The set of changed, staged, and untracked files that Git reports for a Git_Repository at a point in time.
- **Remote**: A named Git remote (such as `origin`) configured in a Git_Repository, with a fetch/push URL.
- **Git_Identity**: The `user.name` and `user.email` values that Git uses as the author and committer of a commit in a Git_Repository.
- **Pipeline**: An ordered list of Pipeline_Stages for a single Local_Project in Version_Control mode.
- **Pipeline_Stage**: One position in a Pipeline, made of one saved Environment and one Environment_Branch (for example `uat` → the UAT sandbox).
- **Environment_Branch**: The long-lived Branch of a Pipeline_Stage that holds the metadata deployed to that stage's Environment (for example `dev1`, `int`, `uat`, `main`).
- **Production_Stage**: The last Pipeline_Stage in a Pipeline.
- **Main_Branch**: The Environment_Branch of the Production_Stage, named `main` by default.
- **Higher_Stage**: A Pipeline_Stage that comes later in the Pipeline order than a given Pipeline_Stage; a Lower_Stage comes earlier.
- **User_Story**: A stored unit of work in a Local_Project with an id of the form `US-0001`, a title, a starting Pipeline_Stage, and a change list of `Type:FullName` component identifiers.
- **Feature_Branch**: The Branch of a User_Story, named `feature/<User_Story id>` (for example `feature/US-0001`) and created from the Main_Branch.
- **Promotion**: A stored, user-triggered action with an id of the form `P0001` that moves one or more User_Stories from a source Pipeline_Stage into a destination Pipeline_Stage through a Promotion_Branch.
- **Promotion_Branch**: The Branch of a Promotion, named `promotion/<Promotion id>-<destination Environment_Branch>` (for example `promotion/P0001-uat`) and created from the destination stage's Environment_Branch.
- **Promotion_Worktree**: A linked Git worktree that OpenDeploy creates at `<Data_Directory>/worktrees/<Local_Project id>/<Promotion id>`, checked out at a Promotion_Branch, in which all of a Promotion's merges, file-version checkout, and deployment-source copy happen, so the Local_User's own checkout is never modified.
- **Back_Promotion**: A Promotion whose destination Pipeline_Stage is a Lower_Stage than the stages the included User_Stories have already reached.
- **Story_Stage_Status**: The stored state of one User_Story in one Pipeline_Stage: not present, in promotion, or deployed.
- **Pipeline_Run**: A stored record of one attempt to run a Promotion, with its Git merge results, validation result, deployment reference, status, and log.
- **Project_Data_Source**: The reuse of the existing Org_Data_Source setting so that `sample` mode supplies simulated projects, Salesforce behavior, and a local sample Git setup without touching any org or hosted remote.

## Requirements

### Requirement 1: Register and manage local projects

**User Story:** As a developer, I want to create a new Salesforce project or register one I already have, so that OpenDeploy can work with metadata on my disk.

#### Acceptance Criteria

1. WHEN the Local_User asks to create a new Local_Project with a target folder path and a label, THE Project_Registry SHALL generate a Salesforce DX project at that folder using `sf project generate` through the CLI_Runner and register it with its Project_Root and label.
2. WHEN the Local_User asks to register an existing folder as a Local_Project with a label, THE Project_Registry SHALL verify that the folder contains a readable `sfdx-project.json` with at least one Package_Directory and register it with its Project_Root and label.
3. IF the folder the Local_User asks to register does not contain a readable `sfdx-project.json`, THEN THE Project_Registry SHALL reject the registration and state that the folder is not a Salesforce DX project.
4. IF the Local_User enters a Local_Project label that is empty, longer than 40 characters, or already used by another Local_Project, THEN THE Project_Registry SHALL reject the label and explain the rule that was broken.
5. IF the Local_User asks to create a new Local_Project in a folder that already exists and is not empty, THEN THE Project_Registry SHALL reject the request and state that the folder already contains files.
6. WHEN the Local_User opens the projects list, THE Project_Registry SHALL show every Local_Project with its label, Project_Root, default Package_Directory, whether Version_Control is on, and whether its Project_Root is currently present on disk.
7. IF a registered Local_Project's Project_Root is no longer present on disk or no longer contains a readable `sfdx-project.json`, THEN THE OpenDeploy SHALL mark the Local_Project as unavailable and prevent retrieval, comparison, and deployment that use it.
8. WHEN the Local_User removes a Local_Project, THE Project_Registry SHALL delete only the Local_Project's registration and SHALL NOT delete the Project_Root folder or its files from disk.

### Requirement 2: Contain all project file access within project roots

**User Story:** As a developer, I want OpenDeploy to touch only the project folders I registered, so that using the app cannot read or change files elsewhere on my machine.

#### Acceptance Criteria

1. THE Project_Registry SHALL store each Project_Root as an absolute, normalized path.
2. IF a resolved file path for a Local_Project operation falls outside that Local_Project's Project_Root, THEN THE OpenDeploy SHALL refuse the operation and report a path error.
3. THE OpenDeploy SHALL reject a Project_Root path that resolves inside the Data_Directory's `staging` folder.
4. WHEN the Local_User provides a folder path that contains a `~`, THE Project_Registry SHALL expand it to the Local_User's home directory before resolving and storing it.
5. THE OpenDeploy SHALL perform every read and write of Local_Projects, Retrieve_Snapshots, Pipelines, Pipeline_Stages, User_Stories, Story_Stage_Statuses, Promotions, and Pipeline_Runs through the Storage_Interface.

### Requirement 3: Retrieve metadata from an org into a project

**User Story:** As a developer, I want to pull selected changes from an org into my local project, so that I can work with that metadata on disk.

#### Acceptance Criteria

1. WHEN the Local_User chooses a source Environment and a target Local_Project for a Project_Retrieve, THE Change_Finder SHALL list the available Changes for that Environment using the same tracked and untracked methods it uses today.
2. WHEN the Local_User selects Changes and starts a Project_Retrieve, THE Deploy_Runner SHALL retrieve the selected Changes from the Environment into the Local_Project's default Package_Directory using `sf project retrieve start` through the CLI_Runner.
3. WHERE the Local_User chooses to retrieve by metadata type or by a manifest instead of by individual Changes, THE Deploy_Runner SHALL pass the chosen types or manifest to `sf project retrieve start`.
4. WHEN a Project_Retrieve finishes, THE OpenDeploy SHALL record the source Environment, the retrieved component identifiers, the finish time, and a new Retrieve_Snapshot as the Local_Project's last-retrieve baseline.
5. IF a Project_Retrieve fails, THEN THE OpenDeploy SHALL show the CLI error message and SHALL leave the Local_Project's files and last-retrieve baseline unchanged.
6. WHILE the selected target Environment is unavailable, THE OpenDeploy SHALL prevent a Project_Retrieve that uses it.
7. WHERE a Local_Project declares more than one Package_Directory, THE Deploy_Runner SHALL write retrieved metadata into the default Package_Directory only.

> Decision and rationale: Retrieve writes into the default Package_Directory because `sf project retrieve start` places new components there; compare and deploy cover every Package_Directory because the Salesforce_CLI handles them natively.

### Requirement 4: Show a project's local changes

**User Story:** As a developer, I want to see what changed in my local project, so that I know what I would deploy.

#### Acceptance Criteria

1. WHEN the Local_User opens the changes view for a Local_Project that has Version_Control off, THE OpenDeploy SHALL list the components in every Package_Directory whose files are added, changed, or missing compared with the content hashes in the last Retrieve_Snapshot, each identified by its `Type:FullName`.
2. WHEN the Local_User opens the changes view for a Local_Project that has Version_Control on, THE OpenDeploy SHALL list the components whose files appear in the Git Working_Tree_Status as changed, staged, or untracked.
3. WHERE no Retrieve_Snapshot exists and Version_Control is off, THE OpenDeploy SHALL state that there is no baseline to compare against and offer a Project_Retrieve.
4. THE OpenDeploy SHALL classify each Local_Change as added, modified, or deleted relative to the chosen baseline.
5. WHEN the Local_User asks to refresh the changes view, THE OpenDeploy SHALL recompute the Local_Changes from the current files instead of reusing an earlier result.
6. THE OpenDeploy SHALL compute the Local_Changes of a Local_Project with Version_Control off from local files and the Retrieve_Snapshot only, without contacting any Environment.

> Decision and rationale: With Version_Control off, the baseline is the last Project_Retrieve, measured with file hashes recorded at retrieve time. This is local and fast. Comparing against an org stays a separate, explicit action (Requirement 5).

### Requirement 5: Compare a local project against a target org before deployment

**User Story:** As a reviewer, I want to compare my local project with the target org, so that I know exactly what a deployment from the project will change.

#### Acceptance Criteria

1. WHEN the Local_User opens the review screen for a deployment whose Deployment_Source is a Local_Project, THE OpenDeploy SHALL retrieve each selected Change from the target Environment into a Staging_Project and compare it against the Local_Project's files.
2. THE OpenDeploy SHALL classify each compared Change as new when it exists only in the Local_Project, modified when its files differ, and unchanged when its files are identical, reusing the existing comparison.
3. WHEN a compared Change consists of more than one file, THE OpenDeploy SHALL show the line differences for each file separately.
4. IF a Change cannot be read from the Local_Project or retrieved from the target Environment, THEN THE OpenDeploy SHALL mark that Change as "Could not compare" with the error message and SHALL still show the comparison for the other Changes.
5. THE OpenDeploy SHALL continue to compare org-to-org deployments exactly as it does today, without change.
6. THE OpenDeploy SHALL find each selected Change's files in any Package_Directory listed in the Local_Project's `sfdx-project.json`.

### Requirement 6: Deploy from a local project

**User Story:** As a release manager, I want to deploy my local project's metadata to an org, so that I can release work I prepared on disk with the same safeguards as org-to-org deployments.

#### Acceptance Criteria

1. THE OpenDeploy SHALL let a deployment's Deployment_Source be either a source Environment or a Local_Project, and SHALL record which one it is with the deployment.
2. WHEN the Local_User starts a queued deployment whose Deployment_Source is a Local_Project, THE Deploy_Runner SHALL deploy the selected Changes from the Local_Project to the target Environment using `sf project deploy start` through the CLI_Runner.
3. THE Deploy_Runner SHALL apply the existing run checks, Check_Only_Validation, test levels, job monitoring, cancellation, and restart tracking to Local_Project deployments without change.
4. WHERE the target of a Local_Project deployment is a Production_Environment, THE Deploy_Runner SHALL apply every production safeguard (prior successful validation of the current selection, RunLocalTests, typed-label confirmation, and quick deploy when eligible).
5. IF the Local_Project is unavailable or its selected Changes no longer exist in its files, THEN THE OpenDeploy SHALL prevent the deployment from being validated or started and state which Changes are missing.
6. THE OpenDeploy SHALL continue to support deployments whose Deployment_Source is a source Environment exactly as it does today.
7. THE Deploy_Runner SHALL include selected Changes from every Package_Directory listed in the Local_Project's `sfdx-project.json` in a Local_Project deployment.

### Requirement 7: Turn version control on or off for a project

**User Story:** As a developer, I want to switch a project into version control mode, so that I can work with Git branches and pipelines for that project.

#### Acceptance Criteria

1. THE OpenDeploy SHALL store a Version_Control flag per Local_Project, defaulting to off.
2. WHEN the Local_User turns Version_Control on for a Local_Project whose Project_Root is not yet a Git_Repository, THE Git_Runner SHALL initialize a Git_Repository at the Project_Root using `git init`.
3. WHEN the Local_User turns Version_Control on for a Local_Project whose Project_Root is already a Git_Repository, THE OpenDeploy SHALL adopt the existing Git_Repository without reinitializing it.
4. WHERE the Local_User provides a remote repository URL when turning Version_Control on for an empty Project_Root, THE Git_Runner SHALL clone that URL into the Project_Root using `git clone`.
5. WHEN the Local_User turns Version_Control off for a Local_Project, THE OpenDeploy SHALL stop showing Git and Pipeline features for that Local_Project and SHALL NOT delete the `.git` folder, the project files, or stored Pipelines, User_Stories, Promotions, or Pipeline_Runs.
6. WHILE Version_Control is off for a Local_Project, THE OpenDeploy SHALL keep that Local_Project usable as a Deployment_Source through its last-retrieve baseline.
7. THE OpenDeploy SHALL treat the Version_Control flag as per-project, so that turning it on or off for one Local_Project does not change any other Local_Project or any org-to-org deployment.

### Requirement 8: Run Git commands safely

**User Story:** As a developer, I want OpenDeploy to run Git safely on my machine, so that using the app cannot run unintended commands or leak my repository credentials.

#### Acceptance Criteria

1. WHEN OpenDeploy needs Git data or a Git action, THE Git_Runner SHALL run `git` as a child process with an argument list and an explicit working directory, without passing arguments through a command shell.
2. THE Git_Runner SHALL run each `git` process with its working directory set to a Local_Project's Project_Root or to a Promotion_Worktree of that Local_Project, and SHALL reject any other working directory.
3. THE Git_Runner SHALL accept a Branch name as a command argument only when it is a valid Git reference name and does not begin with a hyphen.
4. THE Git_Runner SHALL accept a Remote name as a command argument only when it is composed of letters, digits, underscores, hyphens, and periods and does not begin with a hyphen.
5. IF a `git` process runs longer than the timeout set for its command, THEN THE Git_Runner SHALL stop the process and report that the command timed out.
6. IF a `git` command exits with a non-zero status, THEN THE Git_Runner SHALL return the command's error output to the caller.
7. THE Git_Runner SHALL remove credentials embedded in Remote URLs (the userinfo portion of a URL such as `https://user:token@host/repo`) from Git output before returning it, logging it, or storing it.
8. THE Git_Runner SHALL NOT run commands that rewrite history or discard work (`reset --hard`, `rebase`, `push --force`, `clean`, `filter-branch`, `merge --squash`), and SHALL NOT prompt for or store Git credentials, relying instead on the Local_User's own Git credential configuration.

### Requirement 9: Show branches and working-tree status

**User Story:** As a developer, I want to see my project's branches and what I have changed, so that I can understand the repository state without leaving OpenDeploy.

#### Acceptance Criteria

1. WHEN the Local_User opens the version control view for a Local_Project with Version_Control on, THE OpenDeploy SHALL show the current Branch, the list of local Branches, and each Branch's configured upstream when one exists, using `git` through the Git_Runner.
2. THE OpenDeploy SHALL show the Working_Tree_Status as the lists of changed, staged, and untracked files reported by `git status`.
3. WHEN the Local_User asks to see the diff of a changed file, THE OpenDeploy SHALL show the line differences from `git diff` for that file.
4. WHEN the Local_User asks to refresh the version control view, THE OpenDeploy SHALL query Git again instead of reusing an earlier result.
5. IF the Git_Repository has no commits yet, THEN THE OpenDeploy SHALL show that there are no commits and still show the Working_Tree_Status.

### Requirement 10: Stage, commit, and manage branches

**User Story:** As a developer, I want to stage changes, commit, and create or switch branches, so that I can record my work in Git from OpenDeploy.

#### Acceptance Criteria

1. WHEN the Local_User stages selected files, THE Git_Runner SHALL stage exactly those files with `git add` using paths contained within the Project_Root.
2. WHEN the Local_User commits with a message, THE Git_Runner SHALL create a commit of the staged changes with that message using `git commit`.
3. IF the Local_User commits with an empty message, THEN THE OpenDeploy SHALL reject the commit and state that a message is required.
4. IF the Local_User commits with no staged changes, THEN THE OpenDeploy SHALL reject the commit and state that there is nothing staged.
5. WHEN the Local_User creates a Branch with a name, THE Git_Runner SHALL create that Branch from the current Branch using `git branch` or `git switch -c`.
6. WHEN the Local_User switches to an existing Branch, THE Git_Runner SHALL switch to it with `git switch`.
7. IF switching Branches would overwrite uncommitted changes and Git refuses the switch, THEN THE OpenDeploy SHALL report that the working tree has uncommitted changes and SHALL NOT discard them.

### Requirement 11: Synchronize with a remote

**User Story:** As a developer, I want to fetch, pull, and push against my remote, so that I can share and retrieve commits from where my team stores them.

#### Acceptance Criteria

1. WHEN the Local_User asks to fetch, THE Git_Runner SHALL run `git fetch` for the chosen Remote and report the updated refs.
2. WHEN the Local_User asks to pull the current Branch, THE Git_Runner SHALL run `git pull --ff-only` for the Branch's configured upstream.
3. WHEN the Local_User asks to push the current Branch, THE Git_Runner SHALL run `git push` to the Branch's configured upstream or, when none is set and the Local_User confirms, set the upstream to the chosen Remote with `git push --set-upstream`.
4. IF a fetch, pull, or push fails because of authentication, THEN THE OpenDeploy SHALL show the Git error message and state that Git credentials are managed by the Local_User's own Git configuration.
5. IF a pull cannot complete because of a merge conflict, THEN THE OpenDeploy SHALL report the conflicting files and SHALL NOT attempt to resolve them.
6. WHILE a Local_Project has no configured Remote, THE OpenDeploy SHALL disable fetch, pull, and push for that Local_Project and state that no Remote is configured.
7. IF a pull cannot fast-forward because the current Branch and its configured upstream have diverged, THEN THE OpenDeploy SHALL report that the Branches have diverged and must be reconciled by the Local_User and SHALL NOT merge or rebase automatically.

### Requirement 12: Distinguish org mode from version control mode

**User Story:** As a user, I want a clear distinction between the org-to-org flow and the version control flow, so that I understand which actions apply and nothing is lost when I switch.

#### Acceptance Criteria

1. THE OpenDeploy SHALL present org-to-org deployments and their pipeline board unchanged, independent of any Local_Project's Version_Control flag.
2. WHERE a Local_Project has Version_Control on, THE OpenDeploy SHALL show that Local_Project's Git, User_Story, and Pipeline features in addition to its deployment features.
3. WHERE a Local_Project has Version_Control off, THE OpenDeploy SHALL hide that Local_Project's Git, User_Story, and Pipeline features while keeping its project and deployment features.
4. WHEN the Local_User toggles a Local_Project's Version_Control flag, THE OpenDeploy SHALL preserve all existing deployments, Local_Projects, Pipelines, User_Stories, Promotions, and Pipeline_Runs with no data loss.
5. THE OpenDeploy SHALL keep org-to-org deployments and Local_Project deployments in the same deployment list, each labeled with its Deployment_Source.

### Requirement 13: Set up a pipeline of environment branches

**User Story:** As a release manager, I want each pipeline stage to be an environment with its own long-lived branch, so that every org has a branch that shows exactly what was deployed to it.

#### Acceptance Criteria

1. WHEN the Local_User defines a Pipeline for a Local_Project with Version_Control on, THE OpenDeploy SHALL store an ordered list of at least two Pipeline_Stages, each made of one saved Environment and one Environment_Branch.
2. THE OpenDeploy SHALL treat the last Pipeline_Stage as the Production_Stage and its Environment_Branch as the Main_Branch, proposing `main` as the Main_Branch name.
3. IF a Pipeline_Stage uses an Environment or an Environment_Branch already used by another Pipeline_Stage in the same Pipeline, THEN THE OpenDeploy SHALL reject the stage and state that each Environment and each Environment_Branch can appear once per Pipeline.
4. IF an Environment_Branch name begins with `feature/` or `promotion/`, THEN THE OpenDeploy SHALL reject the name and state that those prefixes are reserved for Feature_Branches and Promotion_Branches.
5. WHEN the Local_User saves a Pipeline whose Environment_Branches include Branches that do not exist in the Git_Repository, THE OpenDeploy SHALL list the missing Environment_Branches and offer to create them from the Main_Branch.
6. WHEN the Local_User explicitly confirms the creation of missing Environment_Branches, THE Git_Runner SHALL create each confirmed Environment_Branch from the Main_Branch's latest commit.
7. IF the Main_Branch does not exist or has no commits when the Local_User saves a Pipeline, THEN THE OpenDeploy SHALL state that the Main_Branch needs at least one commit before other Environment_Branches can be created from it.
8. WHILE a Pipeline_Stage's Environment_Branch does not exist, THE OpenDeploy SHALL mark that Pipeline_Stage as not runnable, prevent Promotion into or out of it, and state that the Environment_Branch can be created from the Pipeline setup.
9. WHEN the Local_User reorders Pipeline_Stages, THE OpenDeploy SHALL save the new order and treat the new last Pipeline_Stage as the Production_Stage.
10. THE OpenDeploy SHALL show the Pipeline_Stages in their saved order with each stage's Environment_Branch, Environment label, and Environment availability.
11. IF a mapped Environment is removed or becomes unavailable, THEN THE OpenDeploy SHALL mark that Pipeline_Stage as not runnable and prevent Promotion into it.

> Decision and rationale: Missing Environment_Branches are created only at Pipeline setup with explicit confirmation, and a Promotion never creates an Environment_Branch silently. Creating long-lived branches is a repository-shaping action that the Local_User should see and approve once, up front.

### Requirement 14: Promote user stories through a promotion branch

**User Story:** As a release manager, I want to promote selected user stories to the next stage through a promotion branch, so that only those stories move forward and the next environment branch changes only after a successful deployment.

#### Acceptance Criteria

1. WHEN the Local_User selects one or more User_Stories whose current stage is a source Pipeline_Stage and triggers a Promotion to the next Pipeline_Stage, THE OpenDeploy SHALL create a Promotion with the next unused id in the Local_Project (`P0001`, `P0002`, and so on), the source and destination Pipeline_Stages, and the selected User_Stories.
2. WHEN a Promotion starts for the first time, THE Git_Runner SHALL create the Promotion_Branch `promotion/<Promotion id>-<destination Environment_Branch>` from the destination stage's Environment_Branch and switch to it.
3. WHEN the Promotion_Branch is checked out, THE Git_Runner SHALL merge each included User_Story's Feature_Branch into the Promotion_Branch, one User_Story at a time in User_Story id order, so that the Promotion_Branch holds the Feature_Branch file versions and not the source stage's Environment_Branch.
4. WHEN every included Feature_Branch is merged into the Promotion_Branch, THE Deploy_Runner SHALL create a deployment whose Deployment_Source is the Local_Project with the Promotion_Branch checked out, whose selected Changes are the combined change lists of the included User_Stories, and whose target is the destination stage's Environment.
5. THE OpenDeploy SHALL run the created deployment through the existing Check_Only_Validation, test levels, production safeguards (prior successful validation, RunLocalTests, typed-label confirmation, and quick deploy when eligible), Deploy_Job monitoring, and cancellation.
6. WHEN the deployment created by a Promotion reaches the Final_Status succeeded, THE Git_Runner SHALL switch to the destination stage's Environment_Branch and merge the Promotion_Branch into it.
7. IF the deployment created by a Promotion fails, is canceled, or fails its Check_Only_Validation, THEN THE OpenDeploy SHALL leave the destination stage's Environment_Branch unchanged, keep the Promotion_Branch, and show the validation or deployment errors.
8. IF merging the Promotion_Branch into the destination stage's Environment_Branch reports a conflict after a successful deployment, THEN THE OpenDeploy SHALL abort the merge with `git merge --abort`, set the Pipeline_Run status to blocked, and state that the deployment succeeded but the Environment_Branch was not updated.
9. WHERE the Local_Project has a configured Remote, THE Git_Runner SHALL push the Promotion_Branch after its Feature_Branch merges and push the destination Environment_Branch after the Promotion_Branch is merged into it, so the Local_User can open pull requests in their hosting tool.
10. IF the Git_Repository has uncommitted changes when the Local_User triggers a Promotion, THEN THE OpenDeploy SHALL refuse to start the Promotion and state that the working tree must be clean.
11. WHILE a Pipeline_Run is running for a Local_Project, THE OpenDeploy SHALL reject other Promotions and other Git actions for that Local_Project.
12. WHEN a Pipeline_Run reaches a final status, THE Git_Runner SHALL switch back to the Branch that was checked out before the Promotion started. Because a Promotion runs in a Promotion_Worktree, the Local_User's own checkout and its current Branch are never changed by a Promotion, which satisfies the requirement to return to the originally checked-out Branch.
13. THE OpenDeploy SHALL promote only one stage at a time and SHALL NOT automatically continue to the following stage after a successful Promotion.

### Requirement 15: Record promotions and pipeline runs

**User Story:** As a release manager, I want a history of promotions and their runs, so that I can see which user stories were promoted where, when, and whether it succeeded.

#### Acceptance Criteria

1. WHEN a Promotion is started or retried, THE OpenDeploy SHALL create a Pipeline_Run recording the Promotion id, the Local_Project, the source and destination Pipeline_Stages, the included User_Stories, the Promotion_Branch, and the start time.
2. THE OpenDeploy SHALL support the Pipeline_Run statuses running, blocked, failed, succeeded, and canceled.
3. THE OpenDeploy SHALL store, with each Pipeline_Run, the result of each Feature_Branch merge, the created deployment's id, the Check_Only_Validation result, the result of the merge into the Environment_Branch, and a log of its steps.
4. THE OpenDeploy SHALL show each Promotion with the status of its latest Pipeline_Run and mark a Promotion as completed once one of its Pipeline_Runs succeeds.
5. WHEN the Local_User opens a Pipeline_Run, THE OpenDeploy SHALL show its stages, included User_Stories, merge results, validation result, deployment status, and step log.
6. THE OpenDeploy SHALL keep each Promotion and Pipeline_Run after it reaches a final status so that the history remains available.

### Requirement 16: Provide sample-mode equivalents

**User Story:** As a developer, I want to try local projects, version control, user stories, and pipelines without an org or a hosted remote, so that I can evaluate the flows safely.

#### Acceptance Criteria

1. WHILE the Org_Data_Source is `sample`, THE OpenDeploy SHALL supply a built-in sample Local_Project whose Git_Repository lives in the Data_Directory, with a local bare Git repository in the Data_Directory configured as its Remote, and SHALL NOT start any Salesforce_CLI process.
2. WHILE the Org_Data_Source is `sample`, THE OpenDeploy SHALL supply a sample Pipeline whose Environment_Branches exist in the sample Git_Repository and whose Pipeline_Stages use sample Environments.
3. WHILE the Org_Data_Source is `sample`, THE OpenDeploy SHALL let the Local_User run the full flow of creating a User_Story, committing to its Feature_Branch, promoting it through the Pipeline, and back-promoting it, using real Git operations against the sample Git_Repository and its local bare Remote.
4. WHILE the Org_Data_Source is `sample`, THE OpenDeploy SHALL simulate Project_Retrieve, Local_Project deployment, and the validation and deployment steps of a Promotion using the existing simulated validation and deployment jobs.
5. IF Git is not installed while the Org_Data_Source is `sample`, THEN THE OpenDeploy SHALL state that Git is required for the version control sample and SHALL keep the other sample flows available.
6. WHILE the Org_Data_Source is `sample`, THE OpenDeploy SHALL list only Local_Projects, User_Stories, Promotions, and Pipeline_Runs created in `sample` mode, consistent with how it already separates deployments by mode.
7. WHILE the Org_Data_Source is `cli`, THE OpenDeploy SHALL perform every project, Git, User_Story, and Pipeline operation through the CLI_Runner and the Git_Runner.

### Requirement 17: Extend the assistant only where safe

**User Story:** As a developer, I want the assistant to help with projects, user stories, and pipelines without gaining risky new powers, so that automation stays safe.

#### Acceptance Criteria

1. THE Deployment_Assistant SHALL be able to list Local_Projects, show a Local_Project's Local_Changes, and show its Branches and Working_Tree_Status through the same Project_Registry and Git_Runner the screens use.
2. THE Deployment_Assistant SHALL be able to list User_Stories, Pipeline_Stages, each stage's Story_Stage_Statuses, and the status of Promotions and Pipeline_Runs.
3. WHEN the Local_User asks the Deployment_Assistant to create a User_Story, THE Deployment_Assistant SHALL create the User_Story and its Feature_Branch through the same rules the screens use (Requirement 19).
4. IF the Local_User asks the Deployment_Assistant to deploy from a Local_Project, THEN THE Deployment_Assistant SHALL run the Check_Only_Validation only and SHALL tell the Local_User to start the deployment on the review screen.
5. THE Deployment_Assistant SHALL NOT commit, merge, push, start a Promotion or Back_Promotion, start a deployment from a Local_Project, create or delete Branches other than the Feature_Branch of a User_Story it creates, or turn Version_Control on or off, and SHALL direct the Local_User to perform those actions themselves.
6. THE Deployment_Assistant SHALL NOT include Remote URL credentials, org access tokens, refresh tokens, or SFDX auth URLs in any model request.

### Requirement 18: Trigger pipelines by user action

**User Story:** As a release manager, I want pipelines to run only when I choose, so that no deployment happens behind my back.

#### Acceptance Criteria

1. THE OpenDeploy SHALL start a Promotion or Back_Promotion only in response to an explicit Local_User action and SHALL NOT start one from a background scheduler, a file-system watcher, or a server-side webhook.
2. WHERE the Local_User enables auto-validate for a Pipeline_Stage, WHEN the stage's Environment_Branch has a commit that has not been validated and the Local_User refreshes the Pipeline view, THE OpenDeploy SHALL offer to run a Check_Only_Validation for that stage without starting a deployment.
3. THE OpenDeploy SHALL require a separate explicit Local_User action to start any deployment, even when auto-validate is enabled.

> Decision and rationale: Pipelines are user-triggered, with an optional auto-validate that only runs a check-only validation and never deploys. OpenDeploy is a local, single-user, foreground app with no background worker; a scheduler or watcher that deploys on its own would conflict with the production safeguards (which require a person to type the target label) and could surprise the Local_User. Keeping Promotion behind an explicit action preserves those safeguards and keeps deployments predictable.

### Requirement 19: Create user stories with feature branches

**User Story:** As a developer, I want each piece of work to be a user story with its own feature branch, so that I can promote it on its own without carrying unrelated work.

#### Acceptance Criteria

1. WHEN the Local_User creates a User_Story with a title in a Local_Project that has a Pipeline, THE OpenDeploy SHALL store the User_Story with the next unused id in the Local_Project (`US-0001`, `US-0002`, and so on), the title, the Local_Project, an empty change list, and a starting Pipeline_Stage that defaults to the first Pipeline_Stage.
2. IF the Local_User enters a User_Story title that is empty or longer than 80 characters, THEN THE OpenDeploy SHALL reject the title and explain the rule that was broken.
3. WHEN a User_Story is created, THE Git_Runner SHALL create its Feature_Branch `feature/<User_Story id>` from the Main_Branch's latest commit.
4. IF the Main_Branch does not exist or has no commits, THEN THE OpenDeploy SHALL reject the User_Story and state that the Main_Branch needs at least one commit.
5. WHEN the Local_User selects Local_Changes for a User_Story and commits them, THE Git_Runner SHALL switch to the User_Story's Feature_Branch, stage only the files of the selected components, and commit them with a message that begins with the User_Story id.
6. WHEN the Local_User selects Changes from an Environment for a User_Story and commits them, THE OpenDeploy SHALL switch to the User_Story's Feature_Branch, run a Project_Retrieve of the selected Changes, stage only the retrieved components' files, and commit them with a message that begins with the User_Story id.
7. IF a Project_Retrieve for a User_Story would write files that have uncommitted changes, THEN THE OpenDeploy SHALL refuse the retrieve and list those files.
8. WHEN a commit to a Feature_Branch succeeds, THE OpenDeploy SHALL add the committed components' `Type:FullName` identifiers to the User_Story's change list.
9. IF the Local_User selects a Local_Change classified as deleted for a User_Story, THEN THE OpenDeploy SHALL reject the selection and state that deletions are out of scope.
10. WHERE the Local_Project has a configured Remote, THE Git_Runner SHALL push the Feature_Branch after each commit to it.
11. WHILE a User_Story has an empty change list, THE OpenDeploy SHALL prevent the User_Story from being included in a Promotion.

> Decision and rationale: Feature_Branches are always created from the Main_Branch so that a User_Story carries only its own changes and can be promoted independently of other work in lower stages.

### Requirement 20: Use merge commits for promotions

**User Story:** As a release manager, I want every promotion merge to create a merge commit, so that the history shows which user stories were promoted to which stage.

#### Acceptance Criteria

1. THE Git_Runner SHALL merge each Feature_Branch into a Promotion_Branch with `git merge --no-ff` and a merge commit message that names the User_Story id and the Promotion id.
2. THE Git_Runner SHALL merge each Promotion_Branch into its destination Environment_Branch with `git merge --no-ff` and a merge commit message that names the Promotion id and the included User_Story ids.
3. THE Git_Runner SHALL use neither fast-forward nor squash merges for Feature_Branch or Promotion_Branch merges.

> Decision and rationale: Merge commits without fast-forward or squash keep each User_Story's commits intact and leave a visible record of every Promotion on every Environment_Branch.

### Requirement 21: Block promotions on merge conflicts

**User Story:** As a release manager, I want a conflicting promotion to stop safely and tell me what conflicts, so that I can resolve it with my own tools and retry.

#### Acceptance Criteria

1. IF merging a Feature_Branch into a Promotion_Branch reports a conflict, THEN THE Git_Runner SHALL abort that merge with `git merge --abort` and keep the Promotion_Branch with the merges that already succeeded.
2. IF a Feature_Branch merge into a Promotion_Branch conflicts, THEN THE OpenDeploy SHALL set the Pipeline_Run status to blocked, list the conflicting files and the User_Stories involved, and prevent validation and deployment of the Promotion.
3. WHEN the Local_User retries a blocked Promotion, THE OpenDeploy SHALL reuse the existing Promotion_Branch instead of creating a new one.
4. WHERE the Local_Project has a configured Remote, WHEN the Local_User retries a blocked Promotion, THE Git_Runner SHALL fetch the Promotion_Branch from the Remote and update the local Promotion_Branch with a fast-forward-only merge.
5. WHEN the Local_User retries a blocked Promotion, THE Git_Runner SHALL treat each included Feature_Branch whose latest commit is already contained in the Promotion_Branch as resolved and merge only the Feature_Branches that are not yet contained.
6. WHEN every included Feature_Branch is contained in the Promotion_Branch on a retry, THE OpenDeploy SHALL continue the Promotion with validation and deployment as in Requirement 14.
7. IF the local Promotion_Branch and its Remote counterpart have diverged on a retry, THEN THE OpenDeploy SHALL set the Pipeline_Run status to blocked and state that the two Branches must be reconciled by the Local_User.

> Decision and rationale: Resolving conflicts inside OpenDeploy stays out of scope. The Local_User merges and resolves on the Promotion_Branch with their own tools, commits or pushes the result, and the retry detects the resolution from Git history.

### Requirement 22: Back-promote user stories to lower stages

**User Story:** As a release manager, I want to back-promote stories that already reached a higher stage into lower stages that lack them, so that my lower environments stay in sync with production.

#### Acceptance Criteria

1. THE OpenDeploy SHALL treat a User_Story as present in a Pipeline_Stage when that stage is the User_Story's starting Pipeline_Stage or when the User_Story's Story_Stage_Status in that stage is deployed.
2. WHEN the Local_User opens the Pipeline view, THE OpenDeploy SHALL show, for each Pipeline_Stage, the User_Stories that are present in at least one Higher_Stage and not present in that stage.
3. WHEN the Local_User selects one or more of a Pipeline_Stage's missing User_Stories and triggers a Back_Promotion into that stage, THE OpenDeploy SHALL run a Promotion with that stage as the destination, following Requirements 14, 20, and 21.
4. WHEN a Back_Promotion succeeds, THE OpenDeploy SHALL record each included User_Story as deployed in the destination stage and SHALL leave each User_Story's current stage unchanged.
5. IF the Local_User includes in a Back_Promotion a User_Story that is already present in the destination stage or not present in any Higher_Stage, THEN THE OpenDeploy SHALL reject that User_Story and state why.

### Requirement 23: Track user story status per stage

**User Story:** As a release manager, I want to see which stage each user story has reached, so that I know where every piece of work is deployed.

#### Acceptance Criteria

1. THE OpenDeploy SHALL store a Story_Stage_Status for each User_Story in each Pipeline_Stage, defaulting to not present.
2. WHEN a User_Story is included in a Promotion whose latest Pipeline_Run is running or blocked, THE OpenDeploy SHALL set the User_Story's Story_Stage_Status in the destination stage to in promotion.
3. WHEN a Promotion's deployment succeeds, THE OpenDeploy SHALL set each included User_Story's Story_Stage_Status in the destination stage to deployed and record the Promotion id and the finish time.
4. IF a Promotion's Pipeline_Run fails or is canceled, THEN THE OpenDeploy SHALL return each included User_Story's Story_Stage_Status in the destination stage to the value it had before the Promotion.
5. THE OpenDeploy SHALL define a User_Story's current stage as the last Pipeline_Stage, in Pipeline order, in which the User_Story is present.
6. WHEN the Local_User opens the Pipeline view, THE OpenDeploy SHALL show a board with one column per Pipeline_Stage in Pipeline order, each listing the User_Stories whose current stage is that stage, and SHALL show each User_Story's Story_Stage_Status in every Pipeline_Stage.

### Requirement 24: Set a Git identity before committing

**User Story:** As a developer, I want OpenDeploy to ask for my Git name and email when they are missing, so that my first commit does not fail.

#### Acceptance Criteria

1. WHEN OpenDeploy is about to create the first commit or merge commit in a Git_Repository, THE Git_Runner SHALL read the effective `user.name` and `user.email` values for that Git_Repository.
2. IF `user.name` or `user.email` is not set for the Git_Repository, THEN THE OpenDeploy SHALL ask the Local_User for the missing values and SHALL refuse to commit or merge until both are set.
3. WHEN the Local_User enters a Git_Identity, THE Git_Runner SHALL save it to the Git_Repository's local Git config with `git config --local`.
4. THE Git_Runner SHALL leave the Local_User's global and system Git config unchanged.
5. IF the Local_User enters an empty name or an email that does not contain exactly one `@`, THEN THE OpenDeploy SHALL reject the value and explain the rule that was broken.

> Decision and rationale: Saving the Git_Identity only to the repository's local config fixes the failing commit without changing the Local_User's machine-wide Git setup.

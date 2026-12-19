<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/rocket-logo-horizontal-white.svg">
  <img alt="OpenDeployer" src="brand/rocket-logo-horizontal.svg" width="360">
</picture>

# OpenDeployer

OpenDeployer is a local web app for moving Salesforce metadata between orgs. It runs on your own machine, uses the Salesforce CLI (`sf`) for every org operation, and stores its data in a SQLite file. There are no accounts, no sign-in, and no hosted services. An AI assistant is available if you configure a model provider.

## Ways to install

| Distribution | For | What you get |
|---|---|---|
| [npm package](#npm-package) | Technical users with Node.js | The `opendeploy` command. `opendeploy start` runs the server and opens it in your browser |
| [Windows desktop app](#windows-desktop-app) | Everyone on Windows 10 or 11 (x64) | A normal Windows app with its own window. Node.js is included |
| [From a clone](#from-a-clone) | Contributors | The repository build, run with pnpm |

All three run the same server, use the same Data_Directory (`~/.opendeploy` unless `OPENDEPLOY_DATA_DIR` is set), and read the same [configuration](#configuration) variables. Data created by one is visible to the others.

## Prerequisites

| Prerequisite | npm package | Desktop app | From a clone |
|---|---|---|---|
| Salesforce CLI (`sf`) on `PATH` | Required | Required | Required |
| Git on `PATH` | Optional | Optional | Optional |
| Node.js 24.15 or later | Required | Not needed (included) | Required |
| pnpm | Not needed | Not needed | Required |

- **The Salesforce CLI** (`sf`), installed from <https://developer.salesforce.com/tools/salesforcecli>. No distribution includes it.
- **Git** (optional). No distribution includes it. Needed only for version control, user stories, and pipelines. Org-to-org deployments and local projects without version control work without it. See [Version control](#version-control).
- **Node.js 24.15 or later** (npm package and clone only). OpenDeployer uses the built-in `node:sqlite` module, so no native build step is needed.
- **pnpm** (clone only). The version is pinned in `package.json` (`packageManager`). Running `corepack enable` installs it.
- **At least one authorized org.** OpenDeployer does not sign in to orgs. Authorize them in a terminal:

  ```sh
  # Production or Developer Edition org
  sf org login web --alias <alias>

  # Sandbox
  sf org login web --alias <alias> --instance-url https://test.salesforce.com
  ```

  Run `sf org list` to check that the orgs show as `Connected`.

## Install and run

### npm package

Install the package globally with Node.js 24.15 or later:

```sh
npm install -g @opendeployerai/opendeploy
opendeploy start
```

Or run it once without installing: `npx @opendeployerai/opendeploy start`. Prerelease versions are published under the npm dist-tag `next`; install one with `npm install -g @opendeployerai/opendeploy@next` or by exact version (`@opendeployerai/opendeploy@<version>`). The package bundles its runtime dependencies, so installing compiles nothing and runs no build step.

`opendeploy start [--port <n>] [--no-open]` starts the server on `127.0.0.1`, prints its address (for example `http://127.0.0.1:3000`) when it is ready, and opens that address in your default browser. Press Ctrl+C to stop the server.

| Option | Effect |
|---|---|
| none | Uses port 3000. If port 3000 is busy, it prints a note and uses a free port chosen by the operating system |
| `--port <n>` | Uses port `<n>` (an integer from 1 to 65535). If that port is busy, it prints a message naming the port and exits with code 1. An invalid value exits with code 2 |
| `--no-open` | Does not open a browser. Use the printed address |
| `--help` | Prints the usage |

If the running Node.js is older than 24.15, `opendeploy start` names both versions and exits with code 1. If the server fails during startup, it prints the server's error output and exits with code 1. The server gets the `OPENDEPLOY_*` variables of the shell you start it from, so set [configuration](#configuration) variables there. The same `opendeploy` command runs the [MCP server](#mcp-server) commands (`opendeploy mcp ...`).

### Windows desktop app

1. Download `OpenDeploy-Setup-<version>.exe` from the latest release on [GitHub Releases](https://github.com/opendeployerai/OpenDeploy/releases).
2. Run it. It installs for your Windows user only, so no administrator rights are needed, into `%LOCALAPPDATA%\Programs\OpenDeploy`. It adds an **OpenDeployer** Start menu shortcut, and a desktop shortcut if you tick that box on the last page.
3. Open **OpenDeployer** from the Start menu. A small window shows while the server starts, then OpenDeployer opens in its own window. There is no address to type and no browser involved; links to other sites open in your default browser.

**SmartScreen.** Unless a release says it is signed, the installer is unsigned, and Windows SmartScreen may say "Windows protected your PC". Choose **More info**, then **Run anyway**. The `SHA256SUMS.txt` file on each release lists the installer's SHA-256 hash; check a download with `Get-FileHash .\OpenDeploy-Setup-<version>.exe`.

The app includes its own Node.js, so you do not install Node.js. You still install the Salesforce CLI, and Git if you want version control (see [Prerequisites](#prerequisites)). The app finds them on `PATH` like the other distributions. To set [configuration](#configuration) variables, such as `OPENDEPLOY_DATA_DIR` or the `OPENDEPLOY_AI_*` variables, add them as Windows user environment variables and restart the app.

- **Menus.** File has Open Logs Folder and Quit. View has Reload and zoom. Help has Check for Updates, Check for Updates Automatically, and About OpenDeployer (which shows the version).
- **Updates.** The app checks GitHub Releases for a newer version when it opens and every 24 hours after that. A dialog offers **Download and Install**, **Later**, or **Skip This Version**. A downloaded installer is verified against the release's SHA-512 hash before it runs, and **Restart and Update** stops the server first. Turn automatic checks off with Help → Check for Updates Automatically. Help → Check for Updates checks right away, including skipped versions. A stable install ignores prereleases.
- **Logs.** Server output goes to `<Data_Directory>/logs/desktop-server.log` (renamed to `desktop-server.1.log` once it passes 5 MB), and update checks to `desktop-updater.log` in the same folder. File → Open Logs Folder opens it. If the server cannot start, a window shows the last lines of its error output, the log path, and Retry, Open Logs Folder, and Quit.
- **Quitting.** Closing the window or choosing Quit stops the server. If a deployment is still queued or running, the app asks first; the deployment continues in Salesforce, and OpenDeployer resumes tracking it on the next start. Opening the app again while it runs brings back the existing window.
- **Uninstall.** Use Windows Settings → Apps → Installed apps → OpenDeployer → Uninstall. This removes the program files and shortcuts. It keeps the Data_Directory (`~/.opendeploy`, or the folder in `OPENDEPLOY_DATA_DIR`) with your database and logs, and the app's window and update settings in `%APPDATA%\OpenDeploy`. Delete those folders yourself if you want them gone. Close the app before installing a new version or uninstalling; the installer asks you to.

### From a clone

```sh
pnpm install
pnpm build
pnpm start
```

Open <http://127.0.0.1:3000>. For development with hot reload, run `pnpm dev` instead of `pnpm build` and `pnpm start`.

Every distribution binds the server to `127.0.0.1`, so it is not reachable from other machines. API routes also reject requests whose `Host` header is not `127.0.0.1:<port>` or `localhost:<port>`, and state-changing requests from another origin, with status 403.

On first start, OpenDeployer creates the Data_Directory, creates the database, and applies its schema migrations. If startup fails (an invalid environment variable, a failed migration, or a database created by a newer OpenDeployer version), the server prints a message naming the cause and exits.

### First steps

1. To authorize an org without the terminal, open **Orgs** (`/orgs`) and click **Connect org**. See [Orgs](#orgs).
2. Open the environment settings with the **Environments** link in the header (`/settings/environments`). It lists every org from `sf org list` with its alias, username, instance URL, type, and connection status.
3. Save the orgs you deploy between, give each a label (1 to 40 characters, unique), and put them in pipeline order.
4. Create a deployment on the dashboard, pick a source and target, and select changes.

## Data_Directory

All local data lives in one folder, `~/.opendeploy` by default (for example `C:\Users\<you>\.opendeploy` on Windows). Set `OPENDEPLOY_DATA_DIR` to use another folder.

| Path | Contents |
|---|---|
| `opendeploy.db` | The SQLite database: environments, deployments, assistant conversations, settings, and [stored org details](#stored-org-details) |
| `opendeploy.db-wal`, `opendeploy.db-shm` | Write-ahead-log files. The database runs in WAL mode, so these exist while the server is running |
| `staging/` | Temporary Salesforce DX projects used to compare and deploy components. Each is deleted when its comparison or deployment finishes; folders older than 24 hours that belong to no running deployment are deleted at startup |
| `worktrees/<projectId>/<promotionId>/` | Internal Git worktrees where promotions are merged and validated. See [Pipelines and promotions](#pipelines-and-promotions). Removed when the promotion finishes; leftovers with no live promotion are pruned |
| `sample-git/` | The sample-mode Git repository and its bare remote. See [Sample mode and Git](#sample-mode-and-git) |
| `org-history/` | The History_Repository: one Git branch per tracked environment. See [Org history tracking](#org-history-tracking). Sample mode uses `org-history-sample/` instead |
| `scratch-defs/default.json` | The Default_Definition for new scratch orgs, written when missing or invalid. See [Scratch orgs](#scratch-orgs) |
| `migrations/<runId>/` | The Migration_Workspace of a data migration run: exported, transformed, and result files while it runs, then only its Error_Files in `errors/`. See [Data migration](#data-migration) |
| `comparisons/<comparisonId>/` | The Comparison_Workspace of a Data_Comparison: exports and result files. See [Data migration](#data-migration) |
| `logs/` | Desktop app only: `desktop-server.log` (server output) and `desktop-updater.log` (update checks). See [Windows desktop app](#windows-desktop-app) |

**Backups.** Stop the server, then copy `opendeploy.db` together with any `-wal` and `-shm` files next to it. Copying only `opendeploy.db` while the server runs can miss recent writes. The `staging/`, `migrations/`, and `comparisons/` folders do not need a backup.

The repository's `.gitignore` excludes `*.db`, `*.db-wal`, `*.db-shm`, and `.opendeploy/`, so a Data_Directory inside the project folder is not committed.

## Configuration

OpenDeployer reads these variables from the environment. Next.js also loads them from `.env` or `.env.local` in the project folder (both are git-ignored). Values are trimmed, and a blank value counts as unset. An invalid value stops the server with a message naming the variable.

| Variable | Default | Allowed values | Purpose |
|---|---|---|---|
| `OPENDEPLOY_DATA_DIR` | `~/.opendeploy` | Any folder path. A leading `~` means your home directory; relative paths are resolved from the folder the server starts in | Location of the Data_Directory |
| `OPENDEPLOY_DATABASE` | `sqlite` | `sqlite` | Storage implementation. Only `sqlite` is supported in this version |
| `OPENDEPLOY_ORG_SOURCE` | `cli` | `cli`, `sample` | Use the Salesforce CLI, or the built-in sample data |
| `OPENDEPLOY_SF_PATH` | unset (search `PATH`) | Path to an `sf` executable, an `sf.cmd`/`sf.ps1` shim, or the CLI's `run.js` | Use a specific Salesforce CLI instead of the one found on `PATH` |
| `OPENDEPLOY_GIT_PATH` | unset (search `PATH`) | Path to a `git` executable | Use a specific Git instead of the one found on `PATH` |
| `OPENDEPLOY_AI_PROVIDER` | unset (assistant off) | `openai`, `anthropic`, `openai-compatible` | Model provider for the assistant |
| `OPENDEPLOY_AI_MODEL` | none | Any model id the provider accepts | Model to use. Required when `OPENDEPLOY_AI_PROVIDER` is set |
| `OPENDEPLOY_AI_API_KEY` | unset | Any string | Provider API key. Optional for local servers such as Ollama |
| `OPENDEPLOY_AI_BASE_URL` | unset (provider default) | An `http://` or `https://` URL | Provider endpoint. Required for `openai-compatible`, optional for the others |

When `OPENDEPLOY_SF_PATH` is unset, OpenDeployer searches `PATH` for `sf` (on Windows: `sf.cmd`, `sf.ps1`, `sf.exe`). Windows shims are resolved to the CLI's `run.js` and started with the current Node.js executable, so no shell is used. Every CLI process runs with `SF_DISABLE_TELEMETRY=true` and `SF_AUTOUPDATE_DISABLE=true`.

If the CLI cannot be found, the dashboard shows "Salesforce CLI is not installed" with a link to the installation guide.

Other settings, such as the number of days to look back for changes in orgs without source tracking (default 30, allowed 1 to 365), are changed in the app and stored in the database.

### Sample mode

Set `OPENDEPLOY_ORG_SOURCE=sample` to try OpenDeployer without the Salesforce CLI or an org. The app then uses five built-in orgs (`sample-dev`, `sample-qa`, `sample-uat`, `sample-hotfix`, `sample-prod`) and simulated validation and deployment jobs, and never starts an `sf` process. The dashboard shows the banner "Sample data is in use".

Deployments are tied to the mode they were created in: `cli` mode lists only `cli` deployments, and `sample` mode lists only `sample` deployments. Both share the same database file.

## Stored org details

OpenDeployer keeps the org details it reads through the CLI in the `org_details` table of the database (schema migration 8), so screens open without waiting for `sf`. The web app, the MCP server, and the desktop app share these copies, and they survive restarts. They hold no record values, access tokens, or passwords. Sample mode stores its own copies under the same rules and never starts `sf`.

| Detail | Kept per | Freshness limit |
| --- | --- | --- |
| Authorized orgs (`sf org list`) | mode | 5 minutes |
| Object list (one describe-global call) | org | 24 hours |
| Object describe (fields) | org and object | 24 hours |
| Namespaces (own and installed) | org | 24 hours |
| Source tracking support | org | 7 days |
| Change list | org and change window | 5 minutes |
| Dev Hub quota | Dev Hub | 5 minutes |
| Scratch org list | Dev Hub | 5 minutes |
| Sandbox list | production org | 15 minutes |

- **Stored copy first.** A copy younger than its limit is returned without running `sf`. An older copy is returned at once and read again in the background, so the next request gets the new result. Only a missing copy waits for the org. A failed read keeps the previous copy.
- **Read time and Refresh.** The Dashboard, the environment settings, the new-deployment dialog, the change selection screen, the Orgs screen (Dev Hub quota, scratch orgs, sandboxes), and the Data plan editor (offered objects, and each object card) show when the copy was read, for example "Read 3 minutes ago" (the exact time on hover), next to a **Refresh** button that reads the org again. API routes take `?refresh=1` for the same. If a read fails while data is on screen, the data stays with a notice next to Refresh, and "Retrying…" while a retry runs; without data, the screen shows the error and **Retry**.
- **Live reads before changes.** Validations and deployments read `sf org list` live to check both orgs. Migration_Runs, Dry_Runs, Retry_Runs, and Data_Comparisons describe their objects live when they start. Saving a plan reads any describe older than its limit. Stored copies are never the last check before an org changes.
- **Updates after changes.** A login, a scratch org creation or deletion, or a sandbox authorization reads the org list again. A successful deployment marks the target's change list, object list, and the describes of deployed custom objects as old. Scratch org changes do the same for the Dev Hub quota and scratch org list, and sandbox changes for the sandbox list. A removed org's copies are deleted at the next org list read.

**CLI slots.** At most 3 `sf` processes run at once, and long-running commands (deployments, retrieves, data exports and loads, metadata listings across many types, scratch org and sandbox jobs) hold at most 2, so one slot stays free for quick screen reads. Waiting quick reads start first, and their timeout starts when the process starts. A quick read that waits more than 30 seconds for a slot fails with "The Salesforce CLI is busy with N commands. Try again in a moment." (status 503 from the API).

## Orgs

Open **Orgs** in the header (`/orgs`). The screen has three sections: Connected orgs, Scratch orgs, and Sandboxes, followed by the list of org operations.

### Connect an org

**Connect org** runs `sf org login web` for you. The Salesforce login page opens in your system browser; when you finish logging in there, the org appears in the list. The CLI stores the authorization as it does in the terminal. OpenDeployer never sees your password or tokens.

- **Login type.** Production (`https://login.salesforce.com`), Sandbox (`https://test.salesforce.com`), or Custom domain. A custom domain must be an `https://` URL on a Salesforce domain, such as `https://<name>.my.salesforce.com`.
- **Alias.** 1 to 80 characters (letters, digits, `_`, `.`, `-`), starting with a letter or digit.
- **One login at a time.** While a login waits, the other Connect and Reconnect buttons are disabled. A login that does not finish within 5 minutes stops; **Cancel** stops it sooner.
- **Reconnect.** An unavailable environment on the environment settings (`/settings/environments`) has a **Reconnect** button next to the `sf org login web --alias <alias>` command, which starts the same login for its alias.

### Dev Hub

Pick one Dev Hub enabled org (one the CLI reports as `isDevHub`) as the Dev Hub for creating and listing scratch orgs. OpenDeployer stores this choice itself, once per mode (`cli` or `sample`), and never runs `sf config set`, so your CLI's default Dev Hub is unchanged. The section shows the active and daily scratch org quota from `sf org list limits`, stored for 5 minutes (see [Stored org details](#stored-org-details)); **Refresh** reads it again.

### Scratch orgs

- **Create.** Choose a definition: OpenDeployer's Default_Definition (a Developer edition org with no extra features, written to `<Data_Directory>/scratch-defs/default.json`) or a JSON file inside a local project. Picking a project preselects its `config/project-scratch-def.json` when it exists. The duration is 1 to 30 days (default 7). You can save the new org as an environment and, with a project chosen, push the project's source to it once it is ready.
- **List.** The section lists the Dev Hub's scratch orgs with their expiration dates. Badges mark orgs that are expiring soon or expired, and orgs that OpenDeployer created ("Created by OpenDeployer").
- **Delete.** Delete a scratch org with the CLI, or delete its record in the Dev Hub when the CLI no longer has it. **Clean up expired** removes every expired one in a single action.
- **Push and pull.** Push a local project's source to a scratch org (`sf project deploy start`), or pull the org's changes into the project (`sf project retrieve start`). Both run in the project folder, so source tracking sends only what changed. When the CLI reports conflicts, the operation lists the conflicting components, and you can rerun it to overwrite them.
- **Apex tests.** Run all local tests (`RunLocalTests`) or the classes you name in a scratch org. The result shows the test counts, code coverage, and each failure.

### Sandboxes

Choose a connected production org to list its sandboxes, with license type and status.

- **Create.** Enter a name (1 to 10 letters and digits, starting with a letter) and a license type (Developer, Developer Pro, Partial, or Full), then confirm. The CLI does not report how many sandbox licenses remain, so check Setup > Sandboxes in the production org first; a creation over the limit fails with the Salesforce error.
- **Refresh and delete.** Both ask you to type the sandbox name.
- **Ready.** When a creation or refresh finishes, OpenDeployer authorizes the sandbox. Its username is the production username with `.<name>` appended.

### Org operations

Each long-running action is an org operation, listed with its status, start time, and result: scratch org creation and deletion, push, pull, Apex test runs, and sandbox creation, refresh, and deletion. A background monitor polls them (scratch org operations every 10 seconds, test runs every 5 seconds, sandboxes every 60 seconds) and resumes polling after a restart.

**Sample mode.** `sample-prod` is the Dev Hub and the production org, with a simulated quota, scratch orgs, sandboxes, and timed progress. No `sf` process starts.

## Local projects

A local project is a Salesforce DX project folder on your disk. Use it as a deployment source instead of an org. Open **Projects** in the header (`/projects`).

- **Create or register.** Create runs `sf project generate` in a parent folder you choose. Register points at an existing folder and reads its `sfdx-project.json` (which needs valid JSON and at least one package directory). A leading `~` in a path means your home directory. OpenDeployer stores the real path (symlinks and junctions resolved) and refuses to read or write anything outside it. It rejects roots inside the `staging/` folder, and roots equal to or inside another registered project. Removing a project only deletes the registration, never your files.
- **Retrieve.** Pick changes from an org and retrieve them into the project. OpenDeployer runs `sf project retrieve start` inside the project, so the CLI writes new components into the default package directory and leaves other files alone. After a successful retrieve, OpenDeployer saves a snapshot of file hashes for every package directory.
- **Project page.** The header shows the label, the folder, the availability and version control badges, the current branch, and Retrieve. The tabs are Local changes (the default), Files, Git, User stories, Pipeline, and Settings. Git, User stories, and Pipeline are hidden while version control is off. The selected tab and file are kept in the page address, so a reload or a shared link opens the same view.
- **Files and source viewer.** The Files tab shows each package directory as a tree that loads folders as you expand them, marks changed files, and searches file names (up to 200 matches). Selecting a file opens a read-only source viewer with line numbers and syntax highlighting for Apex, Visualforce, JavaScript, TypeScript, HTML, CSS, XML, JSON, YAML, and Markdown. For a changed file it can show the differences from the baseline, side by side or inline. Files over 2 MB and binary files show only their size and type. Only files inside the project's package directories are served.
- **Local changes.** The project page lists components added, modified, or deleted since the last retrieve, by comparing current file hashes to the snapshot. This needs no org and no CLI. Files that do not belong to a supported component appear as one "unknown component" entry.
- **Deploy from a project.** Create a deployment with the project as the source, pick a target org, and select components. The review screen compares the project's files with the target. Starting a run copies the selected files into a staging project and deploys that copy, so edits made during the run are not deployed. Every existing gate applies, including the production safeguards. Editing a selected file after a validation makes the validation stale, and you validate again. Project and org deployments share one list.

## Version control

Version control is a per-project switch, off by default. It requires Git. OpenDeployer looks for `git` on `PATH`; set `OPENDEPLOY_GIT_PATH` to use a specific executable. If Git is missing, the switch and every Git feature report that Git is not installed, and nothing else is affected.

- **Turn it on.** On the project page, enable version control. If the folder is not a Git repository, OpenDeployer runs `git init`. If it is one already, OpenDeployer adopts it. To start from a remote, clone into a new folder and register the result.
- **Identity.** A commit needs a name and email. OpenDeployer reads the effective Git identity, including your global one. If either is missing, it asks for them before the first commit or merge and saves them to the repository's local config only.
- **Git tab.** With version control on, the project page's Git tab shows the current branch and its upstream, the branch list, and working-tree status. You can switch or create branches, view diffs, stage and unstage files, commit, and fetch, pull, and push. Fetch, pull, and push are disabled when the repository has no remote. Pull is fast-forward only. Push uses the configured upstream, and sets one only when you confirm.
- **Credentials.** OpenDeployer never stores, sets, or prompts for Git credentials. Remotes authenticate through your own Git configuration (credential helper, SSH keys). If authentication fails, the error says so, and OpenDeployer does not retry. Credentials embedded in remote URLs are removed from all output.
- **Safety rules.** Every Git command passes an allow-list before it runs. These never run: `reset`, `rebase`, `stash`, `clean`, `gc`, `reflog`, `filter-branch`, force or force-with-lease push, `--hard`, `--squash`, and branch deletion. Switching branches never discards uncommitted changes. If Git would overwrite them, the switch fails and nothing is lost. Git runs without a shell and with a timeout.

## User stories

With version control on, a project can hold user stories. Each story gets a sequential id (`US-0001`, `US-0002`, and so on) and a feature branch (`feature/US-0001`) created from the main branch. Open **Stories** on the project page to create a story and commit selected components, such as changes you retrieved, to its branch.

## Pipelines and promotions

A pipeline is a set of stages. Each stage pairs an environment with an environment branch. Set it up at `/projects/<id>/pipeline/setup` and use the diagram at `/projects/<id>/pipeline`.

- **Branching.** Each stage has a Stage_Type (Build, Test, or Production) and a **Promotes into** stage. Several stages can promote into the same stage, for example a test lane and a hotfix lane that both lead to production. Exactly one stage, the production stage, promotes into nothing, and only it has the Production type. Setup rejects a pipeline with no production stage or more than one, and names the stages of any loop. A destination cannot change while a promotion from that stage is in progress. Pipelines created before this version become a straight line in their old order.
- **Pipeline_Diagram.** Each stage is a card with its latest run status, environment label, branch, and type, placed in columns with production on the right. Each arrow to a destination shows how many stories are ready to promote (→) and how many could be back-promoted (←); click a number to open the matching dialog. Click a card to see its stories and latest runs. The diagram scrolls sideways when it is wider than the window, refreshes within 5 seconds of a run status change, and has a selector to switch between projects with a pipeline.
- **Promotion.** Choose stories to move to the stage's destination. OpenDeployer creates a promotion branch (`promotion/P0001-<env>`) in an internal worktree under `<Data_Directory>/worktrees/` and merges each story's feature branch with `git merge --no-ff`, in story id order. Your own working folder is not touched. It then validates and deploys with the same gates as any deployment, and merges the promotion into the stage's environment branch when the deployment succeeds. When a remote is set, the promotion branch is pushed.
- **Merge conflicts.** On a conflict OpenDeployer aborts that merge, keeps the merges that succeeded, marks the run blocked, and lists the conflicting files and stories. Retry merges only the feature branches not yet contained in the promotion branch.
- **Back-promotion.** Move stories to an earlier stage with the same mechanism. OpenDeployer flags stories missing from a stage, using Git ancestry checks.
- **Run records.** Each run keeps a state and a log, which persist across restarts.
- **Auto-validate.** An opt-in setting per pipeline, off by default. OpenDeployer watches the environment branch of each enabled stage. When it finds a commit that has not been validated and you refresh the pipeline view, it offers a check-only validation for that stage. It never deploys. A deployment always needs a separate action from you.

The assistant can read projects, stories, and pipelines, and can create a story. It cannot run any other Git or pipeline action.

## Namespaces and managed packages

Components that belong to a namespace show the name without the `<prefix>__` part, with the namespace as a separate badge, in change lists, the deployment review, Local changes, and the source viewer. Selection, retrieve, deployment, and storage still use the full `Type:FullName`, and search matches both names. OpenDeployer reads installed package namespaces with `sf package installed list` and stores the result for 24 hours (see [Stored org details](#stored-org-details)).

Components of installed managed packages are hidden from change lists by default. The list says how many are hidden; **Show managed package components** shows them, and the choice is saved. A namespace filter lists "No namespace" and each namespace with its count. Selecting an installed component for a deployment shows a warning, because such components usually cannot be retrieved or deployed. Components in the org's own namespace are not treated as installed.

## Org history tracking

Tracking is off for every environment until you turn it on. Open **Environments**, click **Tracking** on an environment, and choose what to track: individual components (`Type:FullName`), whole metadata types, or **All supported metadata**, which shows how many components it covers before you save. You can also add selected changes from a change list. The check interval is 15 minutes by default, and you can set 5 to 1,440 minutes.

- **History_Repository.** OpenDeployer keeps the last retrieved version of each tracked component in a Git repository at `<Data_Directory>/org-history` (`org-history-sample` in sample mode), on one branch per environment (`org/<environment id>`, source format under `force-app`). The repository is local only: OpenDeployer never adds a remote to it.
- **Syncs.** Turning tracking on runs a first sync of every tracked component. After that, each check reads SetupAuditTrail entries newer than the last sync, works out which tracked metadata types they may affect, lists those types with `sf org list metadata`, and retrieves only components with a newer last-modified date (plus source-tracking changes, where the org has source tracking). Each sync with changes is one commit; a sync with no changes makes none. A failed sync keeps the previous sync point and retries at the next interval. The tracking sheet shows recent syncs and has **Sync now**, **Full resync** (retrieve everything tracked), and **Delete history** (deletes the environment's branch and sync point, after confirmation). Turning tracking off stops syncing and keeps the history.
- **Hybrid comparisons.** Before a comparison, OpenDeployer checks each tracked environment for new audit entries and syncs what they affect, within 30 seconds. Tracked components are then read from history, and everything else is retrieved live, as is any side whose check failed. The review screen and the change source view show each side's origin ("History" with its sync time, or "Live"). **Compare live** retrieves both sides from the orgs and ignores history. Validations and deployments always retrieve the source components live, never from history.
- **Version history.** For a tracked component, the change source view and the review screen list the commits that changed it, with time, audit users, and files. Pick two versions to see their differences, or an earlier version on either side of a comparison. An untracked component offers to add itself to tracking.
- **Agents.** The MCP tool `get_tracking_status` reads whether tracking is on, a selection summary, and the last sync, at `read-only` or higher. Comparison tools use history under the same rules as the screens. No tool changes tracking or deletes history.

The connected user needs the "View Setup and Configuration" permission to read SetupAuditTrail. Without it, syncs fail with the message shown in the tracking sheet, and comparisons fall back to live retrieves.

## Data migration

Copy records between two saved environments with their relationships intact, or compare the records of two orgs. Open **Data** on the dashboard (`/data`). The screen has three tabs: **Plans**, **Runs**, and **Compare**. The tab and the selected plan are kept in the page address. The tables come with schema migration 7 (`data_migration`), applied at startup like the others.

- **Plans.** A Migration_Plan has a name (1 to 80 characters, unique ignoring case), a source and a different target environment, and a list of objects. Only objects that exist in both orgs and are createable in the target are offered; users, groups, record types, profiles, permission sets, files and attachments, and `__mdt`, `__e`, `__b`, `__x`, History, Share, and Feed objects are not. Fields that exist in both orgs with a compatible type and are createable in the target are preselected. Each object has an optional `WHERE` condition and record limit (1 to 10,000,000), checked with a `SELECT COUNT()` in the source org; semicolons, subqueries, and keywords such as `FROM`, `LIMIT`, or `ORDER BY` outside quoted strings are refused. Each object is inserted, or upserted on an External ID field that exists in both orgs. Plans can be duplicated, and cannot be edited or deleted while one of their runs is active.
- **Relationships.** OpenDeployer orders the objects so parents load before children, rewrites lookups between plan objects to the new target ids, and shows the Load_Order. Self-references and cycles are broken with Deferred_Lookups, set by a second-pass update after every object has loaded; a cycle of only master-detail or required fields is refused. Each lookup to an object outside the plan needs a Lookup_Rule: match by a field, a fixed target record id, or blank. The defaults are `DeveloperName` for `RecordTypeId`, the target's own user for `OwnerId` and other `User` lookups, and blank otherwise.
- **Masking.** A string, textarea, email, phone, or URL field can have one Masking_Rule: a fixed value, scramble (random letters and digits, same length and punctuation), masked email (`masked+<source id>@example.invalid`), or blank. Masked values are cut to the target field length. From a production org to a non-production one, the plan editor suggests rules for email, phone, and name fields. Masking happens before anything is written to disk, and unmasked values of masked fields never reach an Error_File, a log, or a tool result.
- **Dry_Run.** Exports and transforms every object without loading anything, then reports per object the records exported, skipped, that would load, and that would fail, the excluded fields, the number of Load_Jobs, and any problem that would stop a run. Its files are deleted when it finishes.
- **Migration_Run.** Exports every object first, then loads them in Load_Order with Bulk API 2.0 jobs of at most 100 MB of CSV each. Bulk API returns results in no particular order, so OpenDeployer matches each result row to its source row by a fingerprint of the values sent and stores the pairs in the ID_Map. With **Skip migrated records** on (the default for new plans, set in the plan editor), a run skips source records the ID_Map says are already in the target (and still exist there). The Runs tab shows each step's processed, succeeded, and failed counts while it runs, and offers each step's Error_File (source id, error, and transformed values) for download. A run ends as succeeded, partially succeeded, failed, or canceled. Cancel starts no further jobs and waits for the running one.
- **Retry_Run.** Loads only the rows that failed or were not processed in a finished run, with their lookups rewritten from the ID_Map.
- **Rollback.** Deletes the records a run and its retries inserted, in reverse Load_Order. Records an upsert updated keep their migrated values. Records already gone count as deleted. Rollback is possible for 30 days after a run finishes; after that the Rollback data has expired.
- **Data_Comparison.** On the Compare tab, compare all objects of a plan or one object between any two saved environments. Records are matched by a Match_Key: the ID_Map, an External ID field, or a Composite_Key of one to three fields. Each record key is counted as only in source, only in target, identical, different, or duplicate key, and each different record lists its differing fields. Text is trimmed, numbers compare by value, date-times in UTC, and blank equals null. Fields with a Masking_Rule are left out unless you add them. The result can be exported as CSV. A comparison only reads both orgs and handles up to 2,000,000 records per org without holding them all in memory.
- **Copy missing.** For a comparison started from a plan, **Copy missing records** starts a run that loads only the records found only in the source, with the plan's masking, lookup, and safety rules. Pairs matched by an External ID field or Composite_Key are added to the ID_Map first, so copied children can point at matched parents. A comparison older than 24 hours must be run again before copying.

Safety rules:

- A run, retry, rollback, or copy into a production org requires typing the target environment's label exactly. Only one run, retry, or rollback at a time can write to a target; another is refused with the name of the running one. An unavailable or removed source or target blocks every action of the plan.
- The source org, and both orgs in a comparison, only get describe, query, and export commands. Every object and field name is checked against the org's describe before it goes into a command, and file paths must stay inside the run's workspace.
- Workspaces are under the Data_Directory: `migrations/<runId>/` and `comparisons/<comparisonId>/`, named only from the id. On Linux and macOS, folders get mode 0700 and files 0600; on Windows the Data_Directory is under your user profile and no ACL is changed. When a run finishes, only its Error_Files are kept.
- At startup, OpenDeployer deletes Error_Files and Rollback data (`run_records`) older than 30 days and comparison results older than 7 days.

**Salesforce CLI commands.** All run through the CLI_Runner, without a shell:

| Step | Command |
| --- | --- |
| Objects and fields | `sf api request rest /services/data/v<api>/sobjects` (one call per org; with a CLI that lacks it, `sf sobject list --sobject all` and one `sf sobject describe` per object), then `sf sobject describe` only for the objects a plan uses. Both are [stored](#stored-org-details) for 24 hours |
| Counts and lookups | `sf data query` |
| Export | `sf data export bulk --result-format csv --wait 0`, then `sf data export resume --job-id <id>` |
| Load | `sf data import bulk` (insert), `sf data upsert bulk --external-id <field>`, `sf data update bulk` (Deferred_Lookups), `sf data delete bulk` (Rollback), each with `--wait 0`, then `sf data <op> resume --job-id <id> --wait 30` |
| Results | `sf data bulk results --job-id <id>` |

`--wait 0` starts a job and returns its id at once; current CLI versions have no `--async` flag. The job id is stored, so a restart picks up the same job. When `resume` stops waiting while the job still runs, OpenDeployer calls it again. When a load job finishes with failed rows, no processed rows, or a failed or aborted state, `resume` reports an error; OpenDeployer treats that as finished and reads the rows with `bulk results`.

**Sample mode.** With `OPENDEPLOY_ORG_SOURCE=sample`, the SampleDataGateway gives every sample org built-in Account (with `ParentId`), Contact, Opportunity, `Project__c` (master-detail to Account), and User records, and simulates exports, loads, results, and deletes without starting `sf`. Results come back out of order, and the other orgs have records that are missing, identical, or different compared with `sample-prod`. Plans, runs, comparisons, and ID_Map entries are listed only in the mode they were created in.

**Agents.** The seven `data` tools in the [MCP server](#mcp-server) tool table list and read plans, start Dry_Runs, Migration_Runs, and Data_Comparisons, and read runs and comparison counts. Reading, Dry_Runs, and comparisons need `read-only` on both environments; `start_migration_run` needs `read-only` on the source, `non-production` on the target, and an `idempotencyKey`. A run into a production org returns `production_migration_ui_only` and creates no approval request; start it on the Data screen. Results hold counts, statuses, and error messages, never record values. No tool creates, edits, or deletes a plan, retries, rolls back, or copies missing records. The in-app assistant has the same seven tools (`listMigrationPlans`, `getMigrationPlan`, `startMigrationDryRun`, `startMigrationRun`, `getMigrationRun`, `startDataComparison`, `getDataComparison`) behind the same gate, so they need Agent access on and follow its levels.

## Sample mode and Git

With `OPENDEPLOY_ORG_SOURCE=sample`, OpenDeployer creates a real sample project and a local bare repository as its remote, both in `<Data_Directory>/sample-git/`. They are seeded with the branches `dev1`, `int`, `uat`, `hotfix`, and `main`, sample stories, and a branching pipeline mapped to the five sample orgs: Dev → QA → UAT → Production, plus a HOTFIX stage that promotes straight into Production. The sample changes include namespaced components: `CHANNEL_ORDERS__` ones from an installed managed package (hidden by default) and `myns__` ones in the org's own namespace. Org history tracking is simulated with generated audit entries and never starts `sf`. You can run the full flow with real Git: create a story, commit, promote, and back-promote. Retrieve, validation, and deployment steps are simulated and never start `sf`. Only sample-mode projects, stories, promotions, and runs are listed in sample mode. Without Git, the sample says Git is required for the version control sample, and the other sample flows keep working.

## Known limitations

- **Auto-validate needs the stage branch checked out.** The check-only validation reads the project's working folder, so it works only while that stage's environment branch is the branch checked out in the project.
- **Retrieve isolation with the real CLI.** Because the CLI writes into the default package directory, OpenDeployer guarantees that a retrieve leaves other files untouched only for new components in non-default package directories. Components that already exist are updated where they are, and the CLI decides the placement of the others.
- **SetupAuditTrail is coarse.** An audit entry names a Setup section, not a component, so a sync lists every possibly affected type and compares last-modified dates. Entries whose section OpenDeployer does not recognize make it check every tracked type, and each sync records those sections. Salesforce keeps about 180 days of SetupAuditTrail; after a longer gap, run **Full resync**.
- **Reconnect needs an alias.** An environment whose org has no alias uses its username as the alias for Reconnect, and usernames fail the alias rules (the `@` is not allowed), so Reconnect fails for it. Set an alias in the terminal (`sf alias set <alias>=<username>`) or use **Connect org** with a new alias.
- **Sample sandboxes are not authorized.** In sample mode, the built-in sandboxes of `sample-prod` are not shown as authorized in the Sandboxes section.
- **Sample org operations do not survive a restart.** Sample scratch org, sandbox, and test jobs run in memory, so an operation in progress when the server stops does not finish after a restart. Real CLI operations resume.
- **Windows file symlink test skipped.** The test for file symlinks escaping a project root is skipped on Windows, where creating file symlinks needs elevated rights. Junction and directory handling are still tested.

## AI assistant (optional)

The assistant is off until `OPENDEPLOY_AI_PROVIDER` is set. While it is off, the Ask AI button is hidden, Ctrl+I does nothing, and the assistant API returns 503.

Example settings (use your own key in place of the placeholder):

```sh
# OpenAI
OPENDEPLOY_AI_PROVIDER=openai
OPENDEPLOY_AI_MODEL=<model-id>
OPENDEPLOY_AI_API_KEY=<your-openai-api-key>

# Anthropic
OPENDEPLOY_AI_PROVIDER=anthropic
OPENDEPLOY_AI_MODEL=<model-id>
OPENDEPLOY_AI_API_KEY=<your-anthropic-api-key>

# Any OpenAI-compatible server
OPENDEPLOY_AI_PROVIDER=openai-compatible
OPENDEPLOY_AI_MODEL=<model-id>
OPENDEPLOY_AI_BASE_URL=https://<host>/v1
OPENDEPLOY_AI_API_KEY=<your-api-key>

# Local Ollama (no API key needed)
OPENDEPLOY_AI_PROVIDER=openai-compatible
OPENDEPLOY_AI_MODEL=llama3.1
OPENDEPLOY_AI_BASE_URL=http://localhost:11434/v1
```

The API key is read from the environment on the server only. It is not stored in the database, not sent to the browser, and not written to logs. The model receives Salesforce metadata only as results of tools it calls, and access tokens, refresh tokens, and SFDX auth URLs are removed from all CLI output first.

The assistant uses the same environments, change list, validation, and deployment logic as the screens, and refers to environments by their saved labels. When asked to deploy to a production org, it only runs the validation and tells you to confirm the deployment on the review screen.

## MCP server

OpenDeployer includes an MCP server, so an AI coding agent (Claude Code, Claude Desktop, Cursor, Kiro, VS Code, or any MCP client) can list environments, build and validate deployments, work with local projects, stories, and pipelines, and deploy. The agent uses the same services, database, and safeguards as the screens. Nothing reaches production without your approval in OpenDeployer.

For the day-to-day process of moving work across several orgs with an agent, see [Working with your coding agent over MCP](docs/agent-workflow.md).

The server runs on stdio, started by your MCP client. An optional HTTP endpoint is served by the web app. Both read the same `OPENDEPLOY_*` variables as the web app and work whether or not the web app is running. Approvals and the Agent access settings are screens in the web app, so start it (`pnpm dev` or `pnpm start`) to use them.

Agent access is **off** after installation. Turn it on first in **Settings → Agent access** (`/settings/agent`). While it is off, every tool except `get_workflow_guide` and `get_agent_access` returns `agent_access_off`.

### Commands

With the [npm package](#npm-package), the `opendeploy` command is ready after install. In a clone, build the CLI once with `pnpm build:cli` (or run any command through `pnpm opendeploy`, which builds first); the entry script is `bin/opendeploy.mjs`. The [desktop app](#windows-desktop-app) adds no `opendeploy` command to `PATH`. Copy its client configuration from **Connect a client** in Settings → Agent access, which names the app's own Node.js and its copy of `bin/opendeploy.mjs` (both keep their paths across updates) and the port the app is using.

| Command | What it does |
| --- | --- |
| `opendeploy mcp` | Starts the MCP server on stdio. MCP clients run this; you do not run it by hand. Only MCP messages go to stdout; logs go to stderr. |
| `opendeploy mcp config --client <name> [--http]` | Prints the configuration snippet for a client on stdout and the file paths and notes on stderr, so `> file` captures only the JSON. |
| `opendeploy mcp install --client <name> [--scope user\|project] [--http] [--yes]` | Adds the `opendeploy` entry to the client's configuration file. The default scope is `user`. |
| `opendeploy mcp token rotate` | Replaces the HTTP token and prints the new one on stdout, once. The previous token stops working. |

Client names: `claude-code`, `claude-desktop`, `cursor`, `kiro`, `vscode`, and `generic` (plain JSON for any other client).

The printed configuration runs Node by absolute path with the absolute path of `bin/opendeploy.mjs`, and sets `OPENDEPLOY_DATA_DIR` and `OPENDEPLOY_ORG_SOURCE` to the values in effect when you ran the command. Run `mcp config` or `mcp install` with the same variables you use for the web app, for example `OPENDEPLOY_ORG_SOURCE=sample` for sample mode. The snippet holds paths from your machine, so do not commit a project or workspace file that contains it.

`mcp install` works like this:

1. It shows the file it will change and the entry it will add (or the old and new entry when it replaces one), then asks `Write this change? [y/N]`. `--yes` skips the question. Without a terminal and without `--yes`, it writes nothing.
2. Before writing, it copies the existing file to `<file>.opendeploy-backup-<YYYYMMDDHHmmss>` in the same folder.
3. It changes only the `opendeploy` entry. Comments, formatting, and other servers stay as they were.
4. Running it again with the same settings prints "already up to date" and writes nothing.
5. If the file cannot be parsed, it leaves the file unchanged and prints the snippet for you to add by hand.

For Claude Code with `--scope user`, it does not edit `~/.claude.json` (Claude Code rewrites that file itself). It prints a `claude mcp add-json --scope user opendeploy '<json>'` command for you to run instead. Use `--scope project` to write `.mcp.json`.

### Client configuration

The snippets below come from `opendeploy mcp config` with placeholder paths. Replace `/path/to/node` with the output of `node -p process.execPath`, `/path/to/opendeploy` with this repository's folder, and the data folder with your Data_Directory. On Windows, paths in JSON need doubled backslashes, which `mcp config` writes for you. Running `mcp config` yourself is the easiest way to get the exact values.

| Client | Configuration file | Top-level key |
| --- | --- | --- |
| Claude Code | project: `.mcp.json` in the repository root; user: run the printed `claude mcp add-json --scope user` command | `mcpServers` |
| Claude Desktop | macOS `~/Library/Application Support/Claude/claude_desktop_config.json`; Windows `%APPDATA%\Claude\claude_desktop_config.json`; Linux `~/.config/Claude/claude_desktop_config.json` | `mcpServers` |
| Cursor | user `~/.cursor/mcp.json`; project `.cursor/mcp.json` | `mcpServers` |
| Kiro | user `~/.kiro/settings/mcp.json`; workspace `.kiro/settings/mcp.json` (the workspace file wins) | `mcpServers` |
| VS Code | workspace `.vscode/mcp.json`; user: run the command "MCP: Open User Configuration" | `servers` |
| Generic | your client's own file | `mcpServers` |

Claude Desktop installed from the Microsoft Store can read a virtualized copy of its file. If editing the path above has no effect, open the file with Settings → Developer → Edit Config.

**Claude Code** (`.mcp.json`):

```json
{
  "mcpServers": {
    "opendeploy": {
      "type": "stdio",
      "command": "/path/to/node",
      "args": [
        "/path/to/opendeploy/bin/opendeploy.mjs",
        "mcp"
      ],
      "env": {
        "OPENDEPLOY_DATA_DIR": "/home/you/.opendeploy",
        "OPENDEPLOY_ORG_SOURCE": "cli"
      }
    }
  }
}
```

**Claude Desktop** (`claude_desktop_config.json`). Claude Desktop supports stdio only, so `--http` is refused for it.

```json
{
  "mcpServers": {
    "opendeploy": {
      "command": "/path/to/node",
      "args": [
        "/path/to/opendeploy/bin/opendeploy.mjs",
        "mcp"
      ],
      "env": {
        "OPENDEPLOY_DATA_DIR": "/home/you/.opendeploy",
        "OPENDEPLOY_ORG_SOURCE": "cli"
      }
    }
  }
}
```

**Cursor** (`~/.cursor/mcp.json` or `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "opendeploy": {
      "type": "stdio",
      "command": "/path/to/node",
      "args": [
        "/path/to/opendeploy/bin/opendeploy.mjs",
        "mcp"
      ],
      "env": {
        "OPENDEPLOY_DATA_DIR": "/home/you/.opendeploy",
        "OPENDEPLOY_ORG_SOURCE": "cli"
      }
    }
  }
}
```

**Kiro** (`~/.kiro/settings/mcp.json` or `.kiro/settings/mcp.json`):

```json
{
  "mcpServers": {
    "opendeploy": {
      "command": "/path/to/node",
      "args": [
        "/path/to/opendeploy/bin/opendeploy.mjs",
        "mcp"
      ],
      "env": {
        "OPENDEPLOY_DATA_DIR": "/home/you/.opendeploy",
        "OPENDEPLOY_ORG_SOURCE": "cli"
      },
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

**VS Code** (`.vscode/mcp.json`):

```json
{
  "servers": {
    "opendeploy": {
      "type": "stdio",
      "command": "/path/to/node",
      "args": [
        "/path/to/opendeploy/bin/opendeploy.mjs",
        "mcp"
      ],
      "env": {
        "OPENDEPLOY_DATA_DIR": "/home/you/.opendeploy",
        "OPENDEPLOY_ORG_SOURCE": "cli"
      }
    }
  }
}
```

**Generic**: the Claude Desktop shape above (`command`, `args`, `env` under `mcpServers.opendeploy`), added to your client's own file.

#### Kiro: auto-approve read-only tools

Kiro asks before every tool call while `autoApprove` is empty, and OpenDeployer leaves it empty. If you want fewer prompts, add the tools that change nothing (those with `readOnlyHint` in the tool table below):

```json
"autoApprove": [
  "list_environments", "list_changes", "get_tracking_status", "list_deployments", "get_deployment",
  "get_change_diff", "list_projects", "list_local_changes", "read_project_file",
  "get_repository_status", "list_branches", "get_file_diff",
  "list_user_stories", "get_user_story", "list_pipelines", "get_pipeline",
  "list_missing_stories", "get_promotion", "get_approval_request",
  "list_approval_requests", "get_settings", "get_agent_access",
  "get_workflow_guide", "get_job", "wait_for_job",
  "get_dev_hub", "list_scratch_orgs", "get_org_operation"
]
```

Keep tools that change things out of the list. For them, Kiro's prompt is the only check before a commit, a push, or a deployment to a non-production org.

### HTTP endpoint

Use HTTP for clients that connect to a URL instead of starting a command. It is off by default, and `/mcp` answers 404 while it is off.

1. Start the web app and open **Settings → Agent access** (`/settings/agent`).
2. Turn on **HTTP**. The first time, OpenDeployer creates a token and shows it once, next to the matching client snippet. Copy it then; OpenDeployer stores only a hash and cannot show it again.
3. Print the HTTP snippet with `opendeploy mcp config --client <name> --http`, or copy it from **Connect a client** on the same screen. The address is `http://127.0.0.1:<port>/mcp`, on the web app's own port (3000 by default, or `PORT`).
4. Give the token to the client as the snippet says.

The snippets never contain the token. Each client uses its own secret mechanism:

| Client | Where the token goes |
| --- | --- |
| Claude Code | the `OPENDEPLOY_MCP_TOKEN` environment variable, read as `${OPENDEPLOY_MCP_TOKEN}` |
| Cursor | the `OPENDEPLOY_MCP_TOKEN` environment variable, read as `${env:OPENDEPLOY_MCP_TOKEN}` |
| VS Code | a password prompt the first time the server starts; VS Code stores it |
| Kiro, Generic | replace the `<OPENDEPLOY_MCP_TOKEN>` placeholder in the file; do not commit that file |
| Claude Desktop | not supported; use stdio |

Example for Claude Code (`opendeploy mcp config --client claude-code --http`):

```json
{
  "mcpServers": {
    "opendeploy": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer ${OPENDEPLOY_MCP_TOKEN}"
      }
    }
  }
}
```

Tokens look like `odmcp_` followed by 43 characters (256 random bits). To replace a lost or leaked token, click **Rotate token** on the Agent access screen or run `opendeploy mcp token rotate`. The new token is shown once, and the old one is rejected on the next request, so update every HTTP client. The token and the `Authorization` header are kept out of logs, the activity log, error messages, and tool results.

Request rules for `/mcp`:

| Request | Answer |
| --- | --- |
| Host is not `127.0.0.1:<port>` or `localhost:<port>` | 403 |
| HTTP is off | 404 |
| `Origin` header present and not the web app's own origin | 403, even with a valid token |
| Missing or wrong `Authorization: Bearer <token>` | 401 with no body |
| Valid token and no `Origin` header | accepted |

At most 8 HTTP sessions are open at once; a ninth gets `rate_limited` with a retry time. A session idle for 30 minutes is closed. Turning HTTP off closes open HTTP sessions within 5 seconds.

### Agent access levels

The Agent access screen sets one level for each environment and each local project. When you turn Agent access on, every environment and project without a level gets **Full, production needs approval**; so does a project an agent creates or registers. Lower the levels you want restricted. Changes apply on the agent's next call, with no restart.

A call's level is the lowest level of every environment and project it reads or changes. For example, a deployment from a sandbox at `full-with-approval` to an org at `read-only` runs at `read-only`.

| Level | What the agent can do |
| --- | --- |
| `off` (Off, hidden from agents) | Nothing. The environment or project is left out of results, and calls that name it get `not_found`. |
| `read-only` (Read only) | Tools that change nothing (`readOnlyHint` in the tool table). |
| `non-production` (Non-production changes) | Also local changes (projects, commits, branches, stories), pushes, and validations, deployments, and promotions to non-production targets. Canceling a job or deployment is allowed on any target, including production, because canceling only reduces risk. |
| `full-with-approval` (Full, production needs approval) | Also check-only validations against production. Deployments to production and promotions into a production stage wait for your approval. |

A call above its level gets `permission_denied`, naming the environment or project and its level. Only you can change levels or turn Agent access on, from the screen; no tool can. The same screen lists open sessions and sets how long the audit log is kept.

### Approvals

An agent cannot deploy to production or promote into a production stage on its own:

1. The agent validates the deployment (check-only). Without a successful validation of the current selection, `deploy` returns `validation_required`.
2. The agent calls `deploy` (or a promotion reaches a production stage). OpenDeployer creates an approval request and the call returns `awaiting_approval` with the request id, a job id, and the approval address. Asking again returns the same request.
3. The **Approvals** link in the header shows a count of pending requests. Open it (`/approvals`), review the changes, validation, and test level, and type the target environment's label to approve, or reject.
4. On approval, OpenDeployer checks that nothing changed and starts the deployment through the usual gate, with RunLocalTests and quick deploy when eligible. The agent sees the result through `wait_for_job` or `get_deployment`.

A request expires 24 hours after it was made. It becomes invalid if the selection, validation, target, test level, or promotion branch changes before you approve. In both cases the agent validates and calls `deploy` again. Rejecting leaves the deployment queued and fails a promotion with "rejected by the Local_User". No tool approves, rejects, or answers a request; an agent can only cancel a pending request its own client made, with `cancel_approval_request`. Production deployments you start from the screens keep the typed-label confirmation and create no request.

**Approve in the MCP client** (off by default) lets you approve by typing the label into a prompt your MCP client shows, when the client supports elicitation. Some clients let an agent answer prompts automatically, so a label typed there is weaker proof than one typed in OpenDeployer. Any other answer leaves the request pending for the Approvals screen.

### Assistant and agent permissions

The in-app assistant (Ask AI) and an MCP agent follow separate rules:

| Area | In-app assistant | MCP agent |
| --- | --- | --- |
| Reads | Environments, changes, deployments, projects, local changes, Git status, stories, pipeline stages, and promotion status. | Everything in the `readOnlyHint` tools of the tool table, at `read-only` or higher. Environments and projects at `off` are hidden. |
| Deployments (non-production) | Creates a deployment, selects changes, validates, and deploys from an org when you ask. A deployment from a local project only gets a validation; you start it on the review screen. | Creates, selects, validates, deploys, and cancels, at `non-production` or higher, from an org or a local project. |
| Production deployments | Runs only the check-only validation. You confirm the deployment on the review screen by typing the label. | Validates at `full-with-approval`. `deploy` creates an approval request and waits for you. |
| Approvals | None. | Reads requests and cancels its own pending ones. No tool approves or rejects. |
| Git | Reads branches, remotes, and status. Creating a story creates its feature branch. No commit, push, pull, or switch. | Commits, creates and switches branches, fetches, pulls, and pushes, at `non-production` or higher. The safety rules in [Version control](#version-control) apply to both. |
| Pipelines and promotions | Reads stages and promotion status, and creates a story. Cannot promote, back-promote, or retry. | Promotes, back-promotes, and retries at `non-production` or higher. Promotion into a production stage waits for approval. |
| Scratch orgs | The same seven scratch org actions as an MCP agent, behind the same gate, including the Agent access levels. See [Scratch org tools](#scratch-org-tools). | Reads the Dev Hub and its scratch orgs; creates, deletes, pushes to, and runs tests in scratch orgs OpenDeployer created. See [Scratch org tools](#scratch-org-tools). |
| Data migration | The same seven data migration tools as an MCP agent, behind the same gate, including Agent access and its levels. See [Data migration](#data-migration). | Lists and reads plans, starts Dry_Runs and Data_Comparisons at `read-only`, and starts runs into non-production targets at `non-production`. A production target returns `production_migration_ui_only`. No plan editing, retry, rollback, or copy missing. |
| Org login, Dev Hub, sandboxes | None. | None. |
| Settings (Agent access, tokens, `OPENDEPLOY_ORG_SOURCE`) | None. | Reads its own levels (`get_agent_access`) and the org source, change window, and MCP-client approval switch (`get_settings`). Cannot change Agent access, levels, tokens, the org source, or any safeguard. |

Agent access, its levels, and approval requests apply only to calls through the MCP server. They never change what the screens or the in-app assistant may do, with two exceptions: the assistant's scratch org tools and data migration tools follow the Agent access levels too. `mcp/safety.test.ts` checks this.

### Scratch org tools

Seven tools in the `org` group of the tool table work with scratch orgs: `get_dev_hub`, `list_scratch_orgs`, and `get_org_operation` read; `create_scratch_org`, `delete_scratch_org`, `push_to_scratch_org`, and `start_apex_tests` change things (access category `scratch-org-write`). They run the same operations as the [Orgs](#orgs) screen.

- **Dev Hub as an environment.** Every scratch org tool needs a designated Dev Hub that is saved as an environment; otherwise the call returns `devhub_not_saved`. The read tools need that environment at `read-only` or higher.
- **Changes need `non-production`.** Creating, deleting, pushing, and running tests need `non-production` or higher on the Dev Hub environment, and on the scratch org's environment when it has one. A push also needs it on the local project. These calls never create an approval request.
- **Only OpenDeployer's scratch orgs.** An agent can delete, push to, or run tests in only scratch orgs OpenDeployer created. Any other org returns `not_managed_scratch_org`.
- **Idempotent creation.** `create_scratch_org` requires an `idempotencyKey`. Calling it again with the same key returns the earlier org operation instead of starting another creation. Follow progress with `get_org_operation`.
- **Screens only.** No tool logs in to an org, designates the Dev Hub, or creates, refreshes, or deletes a sandbox.

The in-app assistant has the same seven tools behind the same gate. Unlike its other tools, they respect the Agent access levels.

### Stored org details for agents

`list_environments`, `list_changes`, `get_dev_hub`, and `list_scratch_orgs` read the same [stored org details](#stored-org-details) as the screens, and return `readAt` (the Read_Time) and `stale` (older than its freshness limit) with their results. Pass `refresh: true` to `list_environments`, `list_changes`, or `list_scratch_orgs`, or `refreshQuota: true` to `get_dev_hub`, to read the org again. `refreshQuota` also reads the org list again for the Dev Hub. Tools that validate or deploy always read the org live.

### Sample mode with MCP

With `OPENDEPLOY_ORG_SOURCE=sample` in the client configuration, the MCP server uses the sample orgs, project, and pipeline described in [Sample mode](#sample-mode) and [Sample mode and Git](#sample-mode-and-git), and never starts `sf`. The environments are Dev, QA, UAT, Hotfix, and Production; Production (`sample-prod`) counts as production, so approvals work as above. The server's instructions to the agent start with "Sample data is in use: no Salesforce org is contacted." Only sample-mode records are visible, as in the screens. For the scratch org tools, designate `sample-prod` as the Dev Hub on the Orgs screen; it is already saved as the Production environment.

### Manual checklist for real clients

Run this before relying on a build with a given client. Use sample mode for steps 1 to 6, so no org changes.

1. **Connect.** For each client you use (Claude Code, Claude Desktop, Cursor, Kiro, VS Code), add the server with `opendeploy mcp install --client <name>` or the snippet above, restart or reload the client, and check that it shows `opendeploy` as connected.
2. **List tools.** The client lists the tools in the table below. With Agent access off, a call such as `list_environments` returns `agent_access_off`; turn Agent access on and it lists Dev, QA, UAT, and Production.
3. **Guide.** Ask the agent to call `get_workflow_guide` and check that it describes the flow for sample mode.
4. **Deploy to QA.** Ask the agent to create a deployment from Dev to QA, select changes, validate, and deploy. It finishes without an approval, and the deployment shows on the dashboard.
5. **Deploy to Production.** Ask for the same from Dev to Production. The agent validates, then `deploy` returns `awaiting_approval` with an `/approvals/<id>` address, and the Approvals badge shows 1.
6. **Approve.** Open the request, type `Production`, and approve. The agent's `wait_for_job` reports the deployment finished.
7. **HTTP.** Turn on HTTP, copy the token, configure one client with `--http`, and repeat step 2. Then rotate the token and check that the client gets 401 until you give it the new one.

The table below is generated from the tool catalog. Run `pnpm docs:mcp` after changing a tool.

<!-- mcp-tools:start -->

| Tool | Group | What it changes | Annotations set to true |
| --- | --- | --- | --- |
| `list_environments` | environment | Changes nothing (reads the local list of authorized orgs and does not contact Salesforce). | `readOnlyHint`, `idempotentHint` |
| `list_changes` | environment | Changes nothing (queries the org read-only). | `readOnlyHint`, `idempotentHint`, `openWorldHint` |
| `get_tracking_status` | environment | Changes nothing (reads the Local_Database and does not contact Salesforce). | `readOnlyHint`, `idempotentHint` |
| `list_deployments` | deployment | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `get_deployment` | deployment | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `create_deployment` | deployment | Changes the Local_Database only; nothing reaches an org. | none |
| `select_changes` | deployment | Changes the Local_Database only (reads the source org listing). | `idempotentHint`, `openWorldHint` |
| `validate_deployment` | deployment | Changes nothing in the org (check-only) and records the result in the Local_Database. | `openWorldHint` |
| `deploy` | deployment | Changes metadata in the target org. | `destructiveHint`, `openWorldHint` |
| `cancel_deployment` | deployment | Changes the org job and the Local_Database. | `idempotentHint`, `openWorldHint` |
| `compare_deployment` | deployment | Changes nothing in either org (retrieves into a temporary folder). | `openWorldHint` |
| `get_change_diff` | deployment | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `list_projects` | project | Changes nothing (reads the local registry and the project folders). | `readOnlyHint`, `idempotentHint` |
| `create_project` | project | Changes the local disk and the project registry; does not contact an org. | none |
| `register_project` | project | Changes only the project registry; no files are written. | none |
| `retrieve_to_project` | project | Changes project files; reads the org and changes nothing in it. | `destructiveHint`, `openWorldHint` |
| `list_local_changes` | project | Changes nothing (reads the project folder and Git status). | `readOnlyHint`, `idempotentHint` |
| `read_project_file` | project | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `get_repository_status` | git | Changes nothing (reads the local Git_Repository). | `readOnlyHint`, `idempotentHint` |
| `list_branches` | git | Changes nothing (reads the local Git_Repository). | `readOnlyHint`, `idempotentHint` |
| `get_file_diff` | git | Changes nothing (reads the local Git_Repository). | `readOnlyHint`, `idempotentHint` |
| `commit_files` | git | Changes the Git_Repository (a new commit). | `destructiveHint` |
| `create_branch` | git | Changes the Git_Repository (a new branch and the checkout). | none |
| `switch_branch` | git | Changes the Git_Repository (the checkout and project files). | `idempotentHint` |
| `fetch_remote` | git | Changes only remote-tracking refs in the Git_Repository; no branch or file changes. | `idempotentHint`, `openWorldHint` |
| `pull_branch` | git | Changes the Git_Repository and project files. | `destructiveHint`, `idempotentHint`, `openWorldHint` |
| `push_branch` | git | Changes the Remote and the upstream setting. | `destructiveHint`, `idempotentHint`, `openWorldHint` |
| `list_user_stories` | story | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `get_user_story` | story | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `create_user_story` | story | Changes the local repository only (no push, no org). | none |
| `commit_to_user_story` | story | Changes the local repository and may push to the Remote; reads the org only. | `destructiveHint`, `openWorldHint` |
| `list_pipelines` | pipeline | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `get_pipeline` | pipeline | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `list_missing_stories` | pipeline | Changes nothing (reads the local Git_Repository). | `readOnlyHint`, `idempotentHint` |
| `promote_user_stories` | pipeline | Changes the Git_Repository, the Remote when one is set, metadata in the stage's org, and the Local_Database. | `destructiveHint`, `openWorldHint` |
| `back_promote_user_stories` | pipeline | Changes the Git_Repository, the Remote when one is set, metadata in the stage's org, and the Local_Database. | `destructiveHint`, `openWorldHint` |
| `retry_promotion` | pipeline | Changes the Git_Repository, the Remote when one is set, metadata in the stage's org, and the Local_Database. | `destructiveHint`, `openWorldHint` |
| `get_promotion` | pipeline | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `get_approval_request` | approval | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `list_approval_requests` | approval | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `cancel_approval_request` | approval | Changes the Local_Database only (the request status and the audit log). | `idempotentHint` |
| `get_settings` | approval | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `get_agent_access` | meta | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `get_workflow_guide` | meta | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `get_job` | job | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `wait_for_job` | job | Changes nothing and does not stop the job. | `readOnlyHint`, `idempotentHint` |
| `cancel_job` | job | Changes the org job and the Local_Database. | `idempotentHint`, `openWorldHint` |
| `get_dev_hub` | org | Changes nothing. | `readOnlyHint`, `idempotentHint`, `openWorldHint` |
| `list_scratch_orgs` | org | Changes nothing. | `readOnlyHint`, `idempotentHint`, `openWorldHint` |
| `create_scratch_org` | org | Changes the Dev Hub org and the Local_Database. | `openWorldHint` |
| `delete_scratch_org` | org | Changes the scratch org, the Dev Hub org, and the Local_Database. | `destructiveHint`, `idempotentHint`, `openWorldHint` |
| `push_to_scratch_org` | org | Changes the scratch org and the Local_Database. | `openWorldHint` |
| `start_apex_tests` | org | Changes the scratch org, where the tests run, and the Local_Database. | `openWorldHint` |
| `get_org_operation` | org | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `list_migration_plans` | data | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `get_migration_plan` | data | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `start_migration_dry_run` | data | Changes nothing in either org; the Dry_Run and its report are stored in the Local_Database. | `readOnlyHint`, `openWorldHint` |
| `start_migration_run` | data | Changes the target org and the Local_Database. | `openWorldHint` |
| `get_migration_run` | data | Changes nothing. | `readOnlyHint`, `idempotentHint` |
| `start_data_comparison` | data | Changes nothing in either org; the comparison is stored in the Local_Database. | `readOnlyHint`, `openWorldHint` |
| `get_data_comparison` | data | Changes nothing. | `readOnlyHint`, `idempotentHint` |

<!-- mcp-tools:end -->

### Error codes

Every failed tool call returns one of these codes with a message and a next action. The table below is generated from `mcp/errors.ts`. Run `pnpm docs:mcp` after changing a code.

<!-- mcp-errors:start -->

| Error_Code | Message | Next action |
| --- | --- | --- |
| `agent_access_off` | Agent access is off in OpenDeployer. | ask the Local_User to turn on Agent access at `<settings address>` |
| `permission_denied` | &lt;label&gt; is at level &lt;level&gt;; this tool needs &lt;needs&gt;. | only the Local_User can raise the level for `<label>` in Settings → Agent access |
| `invalid_input` | Invalid input: &lt;field&gt;: &lt;reason&gt;. | fix the named fields and call again |
| `not_found` | &lt;kind&gt; "&lt;label or id&gt;" was not found. Valid labels: &lt;list&gt;. | call `list_environments`, `list_projects`, or the matching list tool |
| `not_available` | &lt;area&gt; tools need local-projects-and-version-control, which is not set up. | use the org-to-org flow in `get_workflow_guide` |
| `validation_required` | No successful Check_Only_Validation of the current selection. | call `validate_deployment` |
| `awaiting_approval` | Waiting for the Local_User to approve &lt;action&gt; on &lt;target&gt;. | ask the user to approve in OpenDeployer at `<approval address>` |
| `approval_rejected` | The Local_User rejected approval &lt;id&gt;. | ask the Local_User, or change the selection and call `deploy` again |
| `approval_expired` | Approval &lt;id&gt; expired after 24 hours. | call `validate_deployment`, then `deploy` again |
| `approval_invalidated` | Approval &lt;id&gt; no longer matches the deployment (&lt;field&gt; changed). | call `validate_deployment`, then `deploy` again |
| `environment_unavailable` | Environment "&lt;label&gt;" is not available: &lt;removed, not authorized, or disconnected&gt;. | ask the Local_User to run `<login command>` (omitted for a removed Environment) |
| `devhub_not_saved` | The Dev Hub must be saved as an Environment before agents can use scratch org tools. | ask the Local_User to designate a Dev Hub and save it as an Environment in OpenDeployer |
| `not_managed_scratch_org` | Scratch org "&lt;org&gt;" was not created by OpenDeployer; agents can delete, push to, or test only those. | call `list_scratch_orgs` and use a scratch org marked as managed, or `create_scratch_org` |
| `production_migration_ui_only` | Environment "&lt;label&gt;" is a production org; production data migrations must be started on the Data_Migration_Screen. | ask the Local_User to start the run on the Data_Migration_Screen at `<data address>`, or pick a non-production target |
| `target_busy` | Deployment "&lt;name&gt;" is already running on &lt;target&gt;. | call `wait_for_job` on that deployment's job, or `cancel_deployment` |
| `project_busy` | Project &lt;label&gt; is busy with &lt;operation&gt;. | call `wait_for_job`, then try again |
| `working_tree_dirty` | Uncommitted changes would be overwritten: &lt;files&gt;. | commit or discard those files with your own tools, then call again |
| `merge_conflict` | Merge conflict in &lt;files&gt; for stories &lt;ids&gt;. | for promotions: resolve the conflict on the Promotion_Branch, commit, then call `retry_promotion`; otherwise: resolve the conflict, commit, then call `pull_branch` again |
| `protected_branch` | &lt;branch&gt; is an Environment_Branch; agents cannot &lt;action&gt; on it. | use a User_Story's Feature_Branch, or `promote_user_stories` |
| `path_not_allowed` | &lt;path&gt; is outside the project or is a protected file. | read a path inside the project's package directories |
| `git_identity_missing` | Git user name or email is not set for project &lt;label&gt;. | ask the Local_User to set the Git identity in OpenDeployer, then call again |
| `git_auth_failed` | The Remote rejected the credentials. | ask the Local_User to fix Git credentials for `<remote>` |
| `git_failed` | Git &lt;operation&gt; failed: &lt;redacted message&gt;. | per `details.kind`: install Git (`not_installed`), call `pull_branch`, then retry (`non_fast_forward`), add a Remote in OpenDeployer (`no_remote`), set an upstream with `push_branch` and `remote` (`no_upstream`), retry (`timeout`), otherwise read the message and fix the cause |
| `cli_not_installed` | The Salesforce CLI is not installed or could not be found. | ask the Local_User to install it (`<install url>`) or set `OPENDEPLOY_SF_PATH` |
| `cli_timeout` | The Salesforce CLI did not respond in time. | retry once; if it repeats, tell the Local_User |
| `cli_failed` | The Salesforce CLI command failed: &lt;redacted message&gt;. | read the message; fix the input or tell the Local_User |
| `idempotency_conflict` | Idempotency key &lt;key&gt; was used with different arguments or another tool. | use a new idempotencyKey for a different call |
| `rate_limited` | Limit reached: &lt;4 calls at a time, 2 waits, 30 changes a minute, or 8 HTTP sessions&gt;. | wait `<retryAfterSeconds>` seconds, then call again |
| `result_too_large` | The result is &lt;n&gt; KB; the limit is 64 KB. | read it in pages with `<fullAt>` |
| `internal_error` | Something went wrong in OpenDeployer: &lt;redacted message&gt;. | retry once; if it repeats, tell the Local_User and check the OpenDeployer log |

<!-- mcp-errors:end -->

## Production safeguards

An environment counts as production when the CLI reports its org as neither a sandbox nor a scratch org. The label and alias are not used. For a production target:

- A deployment can start only after a successful validation (check-only deployment) of its current selection. Changing the selection discards the validation result.
- Validations and deployments run with the test level `RunLocalTests`. Other targets let you choose `NoTestRun` (default), `RunLocalTests`, or `RunAllTestsInOrg`.
- Starting the deployment requires typing the target environment's label exactly. A mismatch leaves the deployment queued.
- When the validation is eligible for quick deploy, OpenDeployer deploys with `sf project deploy quick` using the validation's job id.

For every target, only one deployment can run at a time, and environments that are removed or not connected cannot be used for a validation or deployment.

## Scope limits

- **No destructive changes.** Deleted components are shown in the change list but cannot be selected.
- **No version history.** The Salesforce CLI does not provide metadata history, so the review screen shows only the current source and target versions.
- **Browser login only.** **Connect org** and **Reconnect** run `sf org login web`. JWT login, device login, SFDX auth URL import, and logging out stay in the terminal. Unavailable orgs still show the `sf org login web --alias <alias>` command.
- **Changes are found two ways.** Orgs with source tracking list the components their `SourceMember` records show as changed. Other orgs list components of the supported types (ApexClass, ApexTrigger, ApexPage, LightningComponentBundle, Flow, CustomObject, CustomField, ValidationRule, PermissionSet) modified within the lookback window.
- **Local database only.** Remote databases are not supported in this version.

## Manual smoke checklist

Run this against your own orgs before relying on a build, for example a sandbox such as `iceecoresand` as the source and a production org such as `iceecoreeprod` as the target. Use components you are allowed to deploy.

1. **List orgs.** Open the environment settings (`/settings/environments`). Every org from `sf org list` appears with the right alias, username, instance URL, type (sandbox vs. production), and status.
2. **Save environments.** Save the sandbox and the production org with labels. Try an empty label, one over 40 characters, and a duplicate, and check each is rejected with the rule. Reorder them and reload; the order is kept and matches the dashboard pipeline.
3. **List changes (tracked).** Create a deployment from a source with source tracking. Changed components appear with type, name, user, and date, and deletions appear but cannot be selected. Refresh fetches again and updates the "last fetched" time.
4. **List changes (untracked).** Use a source without source tracking (or a production org as source). Components modified within the lookback window appear. Change the window in settings and check that the list follows it.
5. **Compare.** Select a few changes and open the review screen. Each change shows as new, modified, or unchanged, with per-file differences, and the notice that version history is not available.
6. **Validate with errors.** Select a component that will fail in the target (for example an Apex class referencing a missing field). Validation shows the component, file, line, and problem text. A failing Apex test shows the class, method, and message.
7. **Deploy to a sandbox.** Fix the selection, validate, and start. Progress moves through Validate package, Deploy components (with counts), Run tests, and Confirm, and ends as succeeded. Check the component in the target org.
8. **Cancel.** Start a deployment that takes a while (for example with `RunLocalTests`) and cancel it. The status ends as canceled.
9. **Production deploy.** With the production org as target, check that start is blocked before validation and that the test level is fixed to `RunLocalTests`. Validate, then start: typing a wrong label keeps the deployment queued, and the exact label starts it. When the validation is eligible, the deployment is a quick deploy.
10. **Restart during a deployment.** Start a deployment, stop the server while it is running, and start it again. The deployment keeps tracking the same job and reaches its final status.
11. **CLI not installed.** Start the server with `OPENDEPLOY_SF_PATH` pointing to a file that does not exist. The dashboard shows "Salesforce CLI is not installed" with the installation link.

### Org lifecycle checklist

The automated tests use hand-written CLI output, so run this against a real Dev Hub org and a production org where you may create a Developer sandbox. Scratch orgs and sandboxes count against your org's limits.

1. **Connect.** On `/orgs`, click **Connect org** with the Production type and a new alias. The browser opens the login page; after login the org appears. Start another login and click **Cancel**; then let one run for 5 minutes without logging in and check that it times out. Try a custom domain that is not `https://` or not a Salesforce domain, and check it is rejected.
2. **Reconnect.** Log out of a saved environment's org in the terminal (`sf org logout --target-org <alias>`). Its **Reconnect** button on `/settings/environments` opens the browser and makes it available again.
3. **Open in the browser.** Open an org from the Connected orgs section. Check that `sf org open --json` still opens the browser with the current CLI version.
4. **Dev Hub.** Designate the Dev Hub. The active and daily quota match `sf org list limits --target-org <devhub>`, and `sf config get target-dev-hub` is unchanged.
5. **Create a scratch org.** Create one with the Default_Definition and 1 day, saved as an environment. The operation reaches succeeded within a few minutes, the org is listed as "Created by OpenDeployer", and the quota drops by one. Create another from a project's `config/project-scratch-def.json` with a follow-up push.
6. **Push, pull, and tests.** Change a class in the project and push; only the change is deployed. Change a component in the scratch org and pull it. Change both sides of one component and check that the conflict is listed and the rerun overwrites it. Run Apex tests and check counts, coverage, and failures.
7. **Restart.** Start a scratch org creation, stop the server, and start it again. The operation still reaches its final status.
8. **Delete.** Delete a scratch org, and use **Clean up expired** after one expires. Both disappear from `sf org list --all`.
9. **CLI output.** While doing steps 4 to 8, compare the screens with the JSON of `sf org list --json`, `sf org list limits --json`, `sf org create scratch --json`, `sf project deploy start --json`, `sf project retrieve start --json`, and `sf apex run test --json`. Fields the screens show should match the CLI.
10. **Sandbox.** For the production org, create a Developer sandbox. When it is ready, OpenDeployer authorizes it, and its username is `<production username>.<sandbox name>`. Refresh it and delete it, typing the name each time.
11. **Agents.** With Agent access on and the Dev Hub saved at `non-production`, ask an MCP agent to create a scratch org, push a project, run tests, and delete the org. Lower the Dev Hub to `read-only` and check that creation returns `permission_denied`.

## Development

```sh
pnpm test        # Vitest, single run
pnpm test:watch  # Vitest in watch mode
pnpm lint        # ESLint
pnpm typecheck   # TypeScript, no emit
```

Property-based tests use [fast-check](https://fast-check.dev/) and run at least 100 cases each. Tests use the in-memory storage and the sample org data, so they need no org and no Salesforce CLI.

All persistence goes through the storage interface in `lib/storage/index.ts`. ESLint blocks `node:sqlite` outside `lib/storage/sqlite/`, and blocks importing the storage implementations directly outside `lib/storage/index.ts` and tests.

### Building the distributions locally

```sh
pnpm build          # Next.js build, CLI bundle (dist/cli), server bundle (dist/server), npm package folder (dist/pkg)
pnpm build:desktop  # Windows installer in dist/installer. Run pnpm build first
pnpm desktop:dev    # Runs the desktop shell against dist/server without packaging. Run pnpm build first
```

`pnpm build:desktop` downloads the Node.js runtime the app ships and checks it against that Node.js version's `SHASUMS256.txt`. It builds an unsigned installer unless `CSC_LINK` and `CSC_KEY_PASSWORD` are set. To try the npm package, run `npm pack ./dist/pkg`.

The smoke scripts check a built artifact end to end in sample mode, with a temporary Data_Directory:

```sh
# Installs the tarball into a clean global prefix and runs `opendeploy start --no-open`
node scripts/smoke-npm.mjs --tarball <file.tgz> [--timeout <seconds>]

# Windows only: silent install, server start with the bundled Node.js, silent uninstall
node scripts/smoke-installer.mjs [--installer <file.exe>] [--timeout <seconds>] [--skip-shell]
```

`smoke-installer.mjs` refuses to run if OpenDeployer is already installed for your Windows user.

## Releasing

Releases are built and published by the **Release** workflow ([`.github/workflows/release.yml`](https://github.com/opendeployerai/OpenDeploy/blob/main/.github/workflows/release.yml)). It runs only when a maintainer starts it by hand. It publishes the npm package `@opendeployerai/opendeploy` and a GitHub release with the Windows installer, which the desktop app's update check reads.

1. Bump `version` in `package.json` (semantic version, for example `1.2.0` or `1.3.0-beta.1`) and merge it. The workflow reads the version from `package.json` on the commit it runs on; the tag is `v<version>`.
2. Open **Actions → Release → Run workflow**, pick the branch or tag, set the inputs, and run it.
3. If the `release` environment requires approval, approve the **Publish** job when it waits.

| Input | Default | Effect |
|---|---|---|
| `dry_run` | `false` | Builds and checks everything and uploads the artifacts, but creates no tag, no GitHub release, and no npm publish. Use it to try a release |
| `publish_npm` | `true` | Publishes the npm package. Set it to `false` to publish only the GitHub release |
| `prerelease` | `false` | Marks the GitHub release as a prerelease and publishes npm under the dist-tag `next` instead of `latest`. Required for a version with a suffix such as `-beta.1` |

**What a run does.** Preflight validates the version and stops before building if it is not a valid semantic version, has a prerelease suffix without `prerelease`, already has a published GitHub release, or is already on npm with no draft to resume (the last two are not checked in a dry run). The build job installs with the frozen lockfile and runs `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build`, then packs the npm tarball. A Windows job builds the installer with a hash-checked Node.js. The smoke job runs both smoke scripts and writes `SHA256SUMS.txt`. Unless `dry_run` is set, the **Publish** job then creates a draft GitHub release with the assets, publishes the same npm tarball with provenance, and publishes the draft. Nothing is rebuilt for publishing.

**Artifacts.** Every run, including a dry run, uploads `npm-tarball` (the `.tgz`), `installer` (`OpenDeploy-Setup-<version>.exe`, its `.blockmap`, and `latest.yml`, the update metadata), and `sha256sums` (`SHA256SUMS.txt` with the hashes of the installer and the tarball). The GitHub release gets the installer, the block map, `latest.yml`, and `SHA256SUMS.txt`. Its notes list the commits since the previous release, the npm install command, the download, and the prerequisites.

**Secrets and environment.**

| Name | Where | Needed |
|---|---|---|
| `release` environment | Settings → Environments | The Publish job runs in it. Add required reviewers there to approve each publish |
| `NPM_TOKEN` | Repository secret, or a secret of the `release` environment | An npm automation token that can publish `@opendeployerai/opendeploy`. Leave it unset if the package uses npm trusted publishing for this workflow |
| `CSC_LINK`, `CSC_KEY_PASSWORD` | Repository secrets (the Windows build job is not in the `release` environment) | Optional. A Windows code-signing certificate (base64 `.pfx` or URL) and its password. When set, the app, uninstaller, and installer are signed with a timestamp and the signatures are checked. When unset, the installer is unsigned, the run summary warns about it, and the release notes mention SmartScreen. Setting `CSC_LINK` without `CSC_KEY_PASSWORD` fails the run |

**Resuming a draft.** If the npm publish fails, the GitHub release stays a draft and the run fails naming the step. Fix the cause and run the workflow again on the same commit with the same version: it reuses the draft and publishes npm, then the release. If npm was published but the release is still a draft (for example, the last step failed), run it again the same way: it skips npm and publishes the draft. If the run reports several drafts for the tag, delete all but one and run it again.

**Concurrency.** Only one release runs at a time. A second run waits for the first instead of cancelling it. The run summary shows the version, the release and npm links, and whether the installer is signed.

## Upgrading from the Supabase version

Earlier versions used Supabase for sign-in and storage. That code is gone, and existing Supabase data is not migrated. Any Supabase variables left in your `.env` (`NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, or `NEXT_PUBLIC_SUPABASE_ANON_KEY` in older setups) are no longer read and can be deleted.

## License

Copyright (C) 2026 opendeployer.dev

OpenDeployer is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version (`AGPL-3.0-or-later`). See [LICENSE](https://github.com/opendeployerai/OpenDeploy/blob/main/LICENSE) for the full text.

This license applies to all of OpenDeployer's source code, including every earlier commit in this repository.

You may use, change and redistribute it. If you distribute a changed version, or let other people use a changed version over a network, you must make that version's complete source code available to them under the same license.

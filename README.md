# OpenDeploy

OpenDeploy is a local web app for moving Salesforce metadata between orgs. It runs on your own machine, uses the Salesforce CLI (`sf`) for every org operation, and stores its data in a SQLite file. There are no accounts, no sign-in, and no hosted services. An AI assistant is available if you configure a model provider.

## Prerequisites

- **Node.js 24.15 or later.** OpenDeploy uses the built-in `node:sqlite` module, so no native build step is needed.
- **pnpm.** The version is pinned in `package.json` (`packageManager`). Running `corepack enable` installs it.
- **The Salesforce CLI** (`sf`), installed from <https://developer.salesforce.com/tools/salesforcecli>.
- **Git** (optional). Needed only for version control, user stories, and pipelines. Org-to-org deployments and local projects without version control work without it. See [Version control](#version-control).
- **At least one authorized org.** OpenDeploy does not sign in to orgs. Authorize them in a terminal:

  ```sh
  # Production or Developer Edition org
  sf org login web --alias <alias>

  # Sandbox
  sf org login web --alias <alias> --instance-url https://test.salesforce.com
  ```

  Run `sf org list` to check that the orgs show as `Connected`.

## Install and run

```sh
pnpm install
pnpm build
pnpm start
```

Open <http://127.0.0.1:3000>. For development with hot reload, run `pnpm dev` instead of `pnpm build` and `pnpm start`.

Both `pnpm dev` and `pnpm start` bind the server to `127.0.0.1`, so it is not reachable from other machines. API routes also reject requests whose `Host` header is not `127.0.0.1:<port>` or `localhost:<port>`, and state-changing requests from another origin, with status 403.

On first start, OpenDeploy creates the Data_Directory, creates the database, and applies its schema migrations. If startup fails (an invalid environment variable, a failed migration, or a database created by a newer OpenDeploy version), the server prints a message naming the cause and exits.

### First steps

1. Open the environment settings with the **Environments** link in the header (`/settings/environments`). It lists every org from `sf org list` with its alias, username, instance URL, type, and connection status.
2. Save the orgs you deploy between, give each a label (1 to 40 characters, unique), and put them in pipeline order.
3. Create a deployment on the dashboard, pick a source and target, and select changes.

## Data_Directory

All local data lives in one folder, `~/.opendeploy` by default (for example `C:\Users\<you>\.opendeploy` on Windows). Set `OPENDEPLOY_DATA_DIR` to use another folder.

| Path | Contents |
|---|---|
| `opendeploy.db` | The SQLite database: environments, deployments, assistant conversations, and settings |
| `opendeploy.db-wal`, `opendeploy.db-shm` | Write-ahead-log files. The database runs in WAL mode, so these exist while the server is running |
| `staging/` | Temporary Salesforce DX projects used to compare and deploy components. Each is deleted when its comparison or deployment finishes; folders older than 24 hours that belong to no running deployment are deleted at startup |
| `worktrees/<projectId>/<promotionId>/` | Internal Git worktrees where promotions are merged and validated. See [Pipelines and promotions](#pipelines-and-promotions). Removed when the promotion finishes; leftovers with no live promotion are pruned |
| `sample-git/` | The sample-mode Git repository and its bare remote. See [Sample mode and Git](#sample-mode-and-git) |

**Backups.** Stop the server, then copy `opendeploy.db` together with any `-wal` and `-shm` files next to it. Copying only `opendeploy.db` while the server runs can miss recent writes. The `staging/` folder does not need a backup.

The repository's `.gitignore` excludes `*.db`, `*.db-wal`, `*.db-shm`, and `.opendeploy/`, so a Data_Directory inside the project folder is not committed.

## Configuration

OpenDeploy reads these variables from the environment. Next.js also loads them from `.env` or `.env.local` in the project folder (both are git-ignored). Values are trimmed, and a blank value counts as unset. An invalid value stops the server with a message naming the variable.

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

When `OPENDEPLOY_SF_PATH` is unset, OpenDeploy searches `PATH` for `sf` (on Windows: `sf.cmd`, `sf.ps1`, `sf.exe`). Windows shims are resolved to the CLI's `run.js` and started with the current Node.js executable, so no shell is used. Every CLI process runs with `SF_DISABLE_TELEMETRY=true` and `SF_AUTOUPDATE_DISABLE=true`.

If the CLI cannot be found, the dashboard shows "Salesforce CLI is not installed" with a link to the installation guide.

Other settings, such as the number of days to look back for changes in orgs without source tracking (default 30, allowed 1 to 365), are changed in the app and stored in the database.

### Sample mode

Set `OPENDEPLOY_ORG_SOURCE=sample` to try OpenDeploy without the Salesforce CLI or an org. The app then uses four built-in orgs (`sample-dev`, `sample-qa`, `sample-uat`, `sample-prod`) and simulated validation and deployment jobs, and never starts an `sf` process. The dashboard shows the banner "Sample data is in use".

Deployments are tied to the mode they were created in: `cli` mode lists only `cli` deployments, and `sample` mode lists only `sample` deployments. Both share the same database file.

## Local projects

A local project is a Salesforce DX project folder on your disk. Use it as a deployment source instead of an org. Open **Projects** in the header (`/projects`).

- **Create or register.** Create runs `sf project generate` in a parent folder you choose. Register points at an existing folder and reads its `sfdx-project.json` (which needs valid JSON and at least one package directory). A leading `~` in a path means your home directory. OpenDeploy stores the real path (symlinks and junctions resolved) and refuses to read or write anything outside it. It rejects roots inside the `staging/` folder, and roots equal to or inside another registered project. Removing a project only deletes the registration, never your files.
- **Retrieve.** Pick changes from an org and retrieve them into the project. OpenDeploy runs `sf project retrieve start` inside the project, so the CLI writes new components into the default package directory and leaves other files alone. After a successful retrieve, OpenDeploy saves a snapshot of file hashes for every package directory.
- **Local changes.** The project page lists components added, modified, or deleted since the last retrieve, by comparing current file hashes to the snapshot. This needs no org and no CLI. Files that do not belong to a supported component appear as one "unknown component" entry.
- **Deploy from a project.** Create a deployment with the project as the source, pick a target org, and select components. The review screen compares the project's files with the target. Starting a run copies the selected files into a staging project and deploys that copy, so edits made during the run are not deployed. Every existing gate applies, including the production safeguards. Editing a selected file after a validation makes the validation stale, and you validate again. Project and org deployments share one list.

## Version control

Version control is a per-project switch, off by default. It requires Git. OpenDeploy looks for `git` on `PATH`; set `OPENDEPLOY_GIT_PATH` to use a specific executable. If Git is missing, the switch and every Git feature report that Git is not installed, and nothing else is affected.

- **Turn it on.** On the project page, enable version control. If the folder is not a Git repository, OpenDeploy runs `git init`. If it is one already, OpenDeploy adopts it. To start from a remote, clone into a new folder and register the result.
- **Identity.** A commit needs a name and email. OpenDeploy reads the effective Git identity, including your global one. If either is missing, it asks for them before the first commit or merge and saves them to the repository's local config only.
- **Git panel.** With version control on, the project page shows the current branch and its upstream, the branch list, and working-tree status. You can switch or create branches, view diffs, stage and unstage files, commit, and fetch, pull, and push. Fetch, pull, and push are disabled when the repository has no remote. Pull is fast-forward only. Push uses the configured upstream, and sets one only when you confirm.
- **Credentials.** OpenDeploy never stores, sets, or prompts for Git credentials. Remotes authenticate through your own Git configuration (credential helper, SSH keys). If authentication fails, the error says so, and OpenDeploy does not retry. Credentials embedded in remote URLs are removed from all output.
- **Safety rules.** Every Git command passes an allow-list before it runs. These never run: `reset`, `rebase`, `stash`, `clean`, `gc`, `reflog`, `filter-branch`, force or force-with-lease push, `--hard`, `--squash`, and branch deletion. Switching branches never discards uncommitted changes. If Git would overwrite them, the switch fails and nothing is lost. Git runs without a shell and with a timeout.

## User stories

With version control on, a project can hold user stories. Each story gets a sequential id (`US-0001`, `US-0002`, and so on) and a feature branch (`feature/US-0001`) created from the main branch. Open **Stories** on the project page to create a story and commit selected components, such as changes you retrieved, to its branch.

## Pipelines and promotions

A pipeline is an ordered list of stages. Each stage pairs an environment with an environment branch. Set it up at `/projects/<id>/pipeline/setup` and use the board at `/projects/<id>/pipeline`, which shows each story's status per stage.

- **Promotion.** Choose stories to move to the next stage. OpenDeploy creates a promotion branch (`promotion/P0001-<env>`) in an internal worktree under `<Data_Directory>/worktrees/` and merges each story's feature branch with `git merge --no-ff`, in story id order. Your own working folder is not touched. It then validates and deploys with the same gates as any deployment, and merges the promotion into the stage's environment branch when the deployment succeeds. When a remote is set, the promotion branch is pushed.
- **Merge conflicts.** On a conflict OpenDeploy aborts that merge, keeps the merges that succeeded, marks the run blocked, and lists the conflicting files and stories. Retry merges only the feature branches not yet contained in the promotion branch.
- **Back-promotion.** Move stories to an earlier stage with the same mechanism. OpenDeploy flags stories missing from a stage, using Git ancestry checks.
- **Run records.** Each run keeps a state and a log, which persist across restarts.
- **Auto-validate.** An opt-in setting per pipeline, off by default. OpenDeploy watches the environment branch of each enabled stage. When it finds a commit that has not been validated and you refresh the pipeline view, it offers a check-only validation for that stage. It never deploys. A deployment always needs a separate action from you.

The assistant can read projects, stories, and pipelines, and can create a story. It cannot run any other Git or pipeline action.

## Sample mode and Git

With `OPENDEPLOY_ORG_SOURCE=sample`, OpenDeploy creates a real sample project and a local bare repository as its remote, both in `<Data_Directory>/sample-git/`. They are seeded with the branches `dev1`, `int`, `uat`, and `main`, sample stories, and a pipeline mapped to the four sample orgs. You can run the full flow with real Git: create a story, commit, promote, and back-promote. Retrieve, validation, and deployment steps are simulated and never start `sf`. Only sample-mode projects, stories, promotions, and runs are listed in sample mode. Without Git, the sample says Git is required for the version control sample, and the other sample flows keep working.

## Known limitations

- **Auto-validate needs the stage branch checked out.** The check-only validation reads the project's working folder, so it works only while that stage's environment branch is the branch checked out in the project.
- **Retrieve isolation with the real CLI.** Because the CLI writes into the default package directory, OpenDeploy guarantees that a retrieve leaves other files untouched only for new components in non-default package directories. Components that already exist are updated where they are, and the CLI decides the placement of the others.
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

## Production safeguards

An environment counts as production when the CLI reports its org as neither a sandbox nor a scratch org. The label and alias are not used. For a production target:

- A deployment can start only after a successful validation (check-only deployment) of its current selection. Changing the selection discards the validation result.
- Validations and deployments run with the test level `RunLocalTests`. Other targets let you choose `NoTestRun` (default), `RunLocalTests`, or `RunAllTestsInOrg`.
- Starting the deployment requires typing the target environment's label exactly. A mismatch leaves the deployment queued.
- When the validation is eligible for quick deploy, OpenDeploy deploys with `sf project deploy quick` using the validation's job id.

For every target, only one deployment can run at a time, and environments that are removed or not connected cannot be used for a validation or deployment.

## Scope limits

- **No destructive changes.** Deleted components are shown in the change list but cannot be selected.
- **No version history.** The Salesforce CLI does not provide metadata history, so the review screen shows only the current source and target versions.
- **Org login stays in the terminal.** OpenDeploy shows the `sf org login web --alias <alias>` command for an unavailable org but does not run it.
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

## Development

```sh
pnpm test        # Vitest, single run
pnpm test:watch  # Vitest in watch mode
pnpm lint        # ESLint
pnpm typecheck   # TypeScript, no emit
```

Property-based tests use [fast-check](https://fast-check.dev/) and run at least 100 cases each. Tests use the in-memory storage and the sample org data, so they need no org and no Salesforce CLI.

All persistence goes through the storage interface in `lib/storage/index.ts`. ESLint blocks `node:sqlite` outside `lib/storage/sqlite/`, and blocks importing the storage implementations directly outside `lib/storage/index.ts` and tests.

## Upgrading from the Supabase version

Earlier versions used Supabase for sign-in and storage. That code is gone, and existing Supabase data is not migrated. Any Supabase variables left in your `.env` (`NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, or `NEXT_PUBLIC_SUPABASE_ANON_KEY` in older setups) are no longer read and can be deleted.

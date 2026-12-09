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

## MCP server

OpenDeploy includes an MCP server, so an AI coding agent (Claude Code, Claude Desktop, Cursor, Kiro, VS Code, or any MCP client) can list environments, build and validate deployments, work with local projects, stories, and pipelines, and deploy. The agent uses the same services, database, and safeguards as the screens. Nothing reaches production without your approval in OpenDeploy.

The server runs on stdio, started by your MCP client. An optional HTTP endpoint is served by the web app. Both read the same `OPENDEPLOY_*` variables as the web app and work whether or not the web app is running. Approvals and the Agent access settings are screens in the web app, so start it (`pnpm dev` or `pnpm start`) to use them.

Agent access is **off** after installation. Turn it on first in **Settings → Agent access** (`/settings/agent`). While it is off, every tool except `get_workflow_guide` and `get_agent_access` returns `agent_access_off`.

### Commands

Build the CLI once with `pnpm build:cli` (or run any command through `pnpm opendeploy`, which builds first). The entry script is `bin/opendeploy.mjs`.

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

Kiro asks before every tool call while `autoApprove` is empty, and OpenDeploy leaves it empty. If you want fewer prompts, add the tools that change nothing (those with `readOnlyHint` in the tool table below):

```json
"autoApprove": [
  "list_environments", "list_changes", "list_deployments", "get_deployment",
  "get_change_diff", "list_projects", "list_local_changes", "read_project_file",
  "get_repository_status", "list_branches", "get_file_diff",
  "list_user_stories", "get_user_story", "list_pipelines", "get_pipeline",
  "list_missing_stories", "get_promotion", "get_approval_request",
  "list_approval_requests", "get_settings", "get_agent_access",
  "get_workflow_guide", "get_job", "wait_for_job"
]
```

Keep tools that change things out of the list. For them, Kiro's prompt is the only check before a commit, a push, or a deployment to a non-production org.

### HTTP endpoint

Use HTTP for clients that connect to a URL instead of starting a command. It is off by default, and `/mcp` answers 404 while it is off.

1. Start the web app and open **Settings → Agent access** (`/settings/agent`).
2. Turn on **HTTP**. The first time, OpenDeploy creates a token and shows it once, next to the matching client snippet. Copy it then; OpenDeploy stores only a hash and cannot show it again.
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
2. The agent calls `deploy` (or a promotion reaches a production stage). OpenDeploy creates an approval request and the call returns `awaiting_approval` with the request id, a job id, and the approval address. Asking again returns the same request.
3. The **Approvals** link in the header shows a count of pending requests. Open it (`/approvals`), review the changes, validation, and test level, and type the target environment's label to approve, or reject.
4. On approval, OpenDeploy checks that nothing changed and starts the deployment through the usual gate, with RunLocalTests and quick deploy when eligible. The agent sees the result through `wait_for_job` or `get_deployment`.

A request expires 24 hours after it was made. It becomes invalid if the selection, validation, target, test level, or promotion branch changes before you approve. In both cases the agent validates and calls `deploy` again. Rejecting leaves the deployment queued and fails a promotion with "rejected by the Local_User". No tool approves, rejects, or answers a request; an agent can only cancel a pending request its own client made, with `cancel_approval_request`. Production deployments you start from the screens keep the typed-label confirmation and create no request.

**Approve in the MCP client** (off by default) lets you approve by typing the label into a prompt your MCP client shows, when the client supports elicitation. Some clients let an agent answer prompts automatically, so a label typed there is weaker proof than one typed in OpenDeploy. Any other answer leaves the request pending for the Approvals screen.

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
| Settings (Agent access, tokens, `OPENDEPLOY_ORG_SOURCE`) | None. | Reads its own levels (`get_agent_access`) and the org source, change window, and MCP-client approval switch (`get_settings`). Cannot change Agent access, levels, tokens, the org source, or any safeguard. |

Agent access, its levels, and approval requests apply only to calls through the MCP server. They never change what the screens or the in-app assistant may do. `mcp/safety.test.ts` checks this.

### Sample mode with MCP

With `OPENDEPLOY_ORG_SOURCE=sample` in the client configuration, the MCP server uses the sample orgs, project, and pipeline described in [Sample mode](#sample-mode) and [Sample mode and Git](#sample-mode-and-git), and never starts `sf`. The environments are Dev, QA, UAT, and Production; Production (`sample-prod`) counts as production, so approvals work as above. The server's instructions to the agent start with "Sample data is in use: no Salesforce org is contacted." Only sample-mode records are visible, as in the screens.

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

<!-- mcp-tools:end -->

### Error codes

Every failed tool call returns one of these codes with a message and a next action. The table below is generated from `mcp/errors.ts`. Run `pnpm docs:mcp` after changing a code.

<!-- mcp-errors:start -->

| Error_Code | Message | Next action |
| --- | --- | --- |
| `agent_access_off` | Agent access is off in OpenDeploy. | ask the Local_User to turn on Agent access at `<settings address>` |
| `permission_denied` | &lt;label&gt; is at level &lt;level&gt;; this tool needs &lt;needs&gt;. | only the Local_User can raise the level for `<label>` in Settings → Agent access |
| `invalid_input` | Invalid input: &lt;field&gt;: &lt;reason&gt;. | fix the named fields and call again |
| `not_found` | &lt;kind&gt; "&lt;label or id&gt;" was not found. Valid labels: &lt;list&gt;. | call `list_environments`, `list_projects`, or the matching list tool |
| `not_available` | &lt;area&gt; tools need local-projects-and-version-control, which is not set up. | use the org-to-org flow in `get_workflow_guide` |
| `validation_required` | No successful Check_Only_Validation of the current selection. | call `validate_deployment` |
| `awaiting_approval` | Waiting for the Local_User to approve &lt;action&gt; on &lt;target&gt;. | ask the user to approve in OpenDeploy at `<approval address>` |
| `approval_rejected` | The Local_User rejected approval &lt;id&gt;. | ask the Local_User, or change the selection and call `deploy` again |
| `approval_expired` | Approval &lt;id&gt; expired after 24 hours. | call `validate_deployment`, then `deploy` again |
| `approval_invalidated` | Approval &lt;id&gt; no longer matches the deployment (&lt;field&gt; changed). | call `validate_deployment`, then `deploy` again |
| `environment_unavailable` | Environment "&lt;label&gt;" is not available: &lt;removed, not authorized, or disconnected&gt;. | ask the Local_User to run `<login command>` (omitted for a removed Environment) |
| `target_busy` | Deployment "&lt;name&gt;" is already running on &lt;target&gt;. | call `wait_for_job` on that deployment's job, or `cancel_deployment` |
| `project_busy` | Project &lt;label&gt; is busy with &lt;operation&gt;. | call `wait_for_job`, then try again |
| `working_tree_dirty` | Uncommitted changes would be overwritten: &lt;files&gt;. | commit or discard those files with your own tools, then call again |
| `merge_conflict` | Merge conflict in &lt;files&gt; for stories &lt;ids&gt;. | for promotions: resolve the conflict on the Promotion_Branch, commit, then call `retry_promotion`; otherwise: resolve the conflict, commit, then call `pull_branch` again |
| `protected_branch` | &lt;branch&gt; is an Environment_Branch; agents cannot &lt;action&gt; on it. | use a User_Story's Feature_Branch, or `promote_user_stories` |
| `path_not_allowed` | &lt;path&gt; is outside the project or is a protected file. | read a path inside the project's package directories |
| `git_identity_missing` | Git user name or email is not set for project &lt;label&gt;. | ask the Local_User to set the Git identity in OpenDeploy, then call again |
| `git_auth_failed` | The Remote rejected the credentials. | ask the Local_User to fix Git credentials for `<remote>` |
| `git_failed` | Git &lt;operation&gt; failed: &lt;redacted message&gt;. | per `details.kind`: install Git (`not_installed`), call `pull_branch`, then retry (`non_fast_forward`), add a Remote in OpenDeploy (`no_remote`), set an upstream with `push_branch` and `remote` (`no_upstream`), retry (`timeout`), otherwise read the message and fix the cause |
| `cli_not_installed` | The Salesforce CLI is not installed or could not be found. | ask the Local_User to install it (`<install url>`) or set `OPENDEPLOY_SF_PATH` |
| `cli_timeout` | The Salesforce CLI did not respond in time. | retry once; if it repeats, tell the Local_User |
| `cli_failed` | The Salesforce CLI command failed: &lt;redacted message&gt;. | read the message; fix the input or tell the Local_User |
| `idempotency_conflict` | Idempotency key &lt;key&gt; was used with different arguments or another tool. | use a new idempotencyKey for a different call |
| `rate_limited` | Limit reached: &lt;4 calls at a time, 2 waits, 30 changes a minute, or 8 HTTP sessions&gt;. | wait `<retryAfterSeconds>` seconds, then call again |
| `result_too_large` | The result is &lt;n&gt; KB; the limit is 64 KB. | read it in pages with `<fullAt>` |
| `internal_error` | Something went wrong in OpenDeploy: &lt;redacted message&gt;. | retry once; if it repeats, tell the Local_User and check the OpenDeploy log |

<!-- mcp-errors:end -->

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

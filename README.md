# OpenDeploy

OpenDeploy is a local web app for moving Salesforce metadata between orgs. It runs on your own machine, uses the Salesforce CLI (`sf`) for every org operation, and stores its data in a SQLite file. There are no accounts, no sign-in, and no hosted services. An AI assistant is available if you configure a model provider.

## Prerequisites

- **Node.js 24.15 or later.** OpenDeploy uses the built-in `node:sqlite` module, so no native build step is needed.
- **pnpm.** The version is pinned in `package.json` (`packageManager`). Running `corepack enable` installs it.
- **The Salesforce CLI** (`sf`), installed from <https://developer.salesforce.com/tools/salesforcecli>.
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

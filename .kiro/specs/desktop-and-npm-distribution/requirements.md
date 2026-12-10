# Requirements Document

## Introduction

OpenDeploy runs today only from a clone of the repository: the Local_User installs pnpm, runs `pnpm install`, `pnpm build`, and `pnpm start`, and opens `http://127.0.0.1:3000` in a browser. This feature adds two ways to install and run OpenDeploy without a clone, plus a manual pipeline that builds and publishes new releases.

- **Npm_Package**, for technical users. The Local_User installs it with `npm install -g` (or runs it with `npx`) on their own Node.js 24.15 or later and starts OpenDeploy with `opendeploy start`. The Start_Command starts the server and opens the default browser at the right address, so the Local_User does not type a URL.
- **Desktop_App**, for non-technical users. The Local_User downloads a Windows Installer from a GitHub_Release, runs it, and opens OpenDeploy from the Start menu. The Desktop_App ships its own Node.js runtime, starts the server in the background, and shows OpenDeploy in its own App_Window with no address bar. The Local_User never sees or opens a `localhost` URL.
- **Release_Workflow**, for maintainers. A GitHub Actions workflow, started by hand, checks the code, builds the Npm_Package and the Installer, optionally signs the Installer, publishes the Npm_Package to the npm registry, and publishes the Installer on a GitHub_Release. The Desktop_App's Update_Checker reads those GitHub_Releases.

Both distributions run the same Server_Bundle, use the same Data_Directory (`~/.opendeploy` by default), and keep the existing security model: the server listens only on 127.0.0.1 and the existing Host and Origin checks apply unchanged.

### Dependencies

- Builds on `salesforce-cli-integration`, `local-projects-and-version-control`, and `mcp-server`. Their behaviour, configuration variables, and Data_Directory layout are unchanged.
- The Salesforce_CLI and Git stay external prerequisites. The Local_User installs them separately. The existing "Salesforce CLI is not installed" banner covers a missing Salesforce_CLI.

### Out of scope (deferred)

- Installers for macOS and Linux. The Release_Workflow and Desktop_App target Windows x64 only.
- Bundling the Salesforce_CLI or Git inside the Installer.
- A "Connect org" button that runs `sf org login web` from the app. Orgs are still authorized in a terminal.
- A settings screen for the AI provider. The assistant is still configured with `OPENDEPLOY_AI_*` environment variables.
- Any authentication between the App_Window and the server beyond the existing Host and Origin checks.
- Publishing to the Microsoft Store, winget, or Chocolatey.
- Automatic releases on push or tag. Releases start only by hand.
- Update checks for the Npm_Package.

## Glossary

Terms defined in `salesforce-cli-integration` (OpenDeploy, Local_User, Data_Directory, Local_Database, Salesforce_CLI, CLI_Runner, Deploy_Job, Job_Monitor), in `local-projects-and-version-control` (Git_Runner), and in `mcp-server` (OpenDeploy_CLI, MCP_Client, Stdio_Transport, HTTP_Transport, Web_App) keep their meaning here. New terms:

- **Server_Bundle**: The production build of the Web_App, produced by the build, that runs with a plain `node` command and needs no build tools, TypeScript, or pnpm at run time.
- **CLI_Bundle**: The existing bundled OpenDeploy_CLI (`dist/cli/opendeploy.mjs`) with its launcher `bin/opendeploy.mjs`.
- **Npm_Package**: The OpenDeploy package published to the npm registry. It contains the Server_Bundle and the CLI_Bundle and exposes the `opendeploy` command.
- **Start_Command**: The OpenDeploy_CLI command `opendeploy start`, which starts the Server_Bundle and opens the Web_App in the default browser.
- **Server_Process**: One running instance of the Server_Bundle, started by the Start_Command, the Desktop_Shell, or `pnpm start`.
- **Ready**: The state of a Server_Process that has finished startup and answers an HTTP request to its root path with any status below 500.
- **Desktop_App**: The installed Windows application that runs OpenDeploy in its own window.
- **Desktop_Shell**: The Desktop_App's main process. It starts and stops the Server_Process and manages the windows.
- **Bundled_Node**: The Node.js runtime, version 24.15 or later, that ships inside the Desktop_App and runs the Server_Process and the CLI_Bundle.
- **App_Window**: The Desktop_App window that shows the Web_App. It has no address bar.
- **Splash_Window**: The small window the Desktop_Shell shows while the Server_Process is starting.
- **Startup_Error_Window**: The window the Desktop_Shell shows when the Server_Process fails to start or stops unexpectedly.
- **Server_Origin**: The scheme, host, and port of the running Server_Process, for example `http://127.0.0.1:3000`.
- **Preferred_Port**: Port 3000, the port the Start_Command and the Desktop_Shell use when no other port is requested.
- **Server_Log**: The log file in which the Desktop_Shell records the Server_Process output, at `<Data_Directory>/logs/desktop-server.log`.
- **Installer**: The Windows setup program (`OpenDeploy-Setup-<version>.exe`) that installs the Desktop_App.
- **Release_Workflow**: The GitHub Actions workflow in this repository that builds and publishes a release. It starts only when a maintainer runs it by hand.
- **Maintainer**: A person with permission to run the Release_Workflow in the GitHub repository.
- **Release_Version**: The semantic version (`MAJOR.MINOR.PATCH`, with an optional prerelease suffix such as `-beta.1`) read from the `version` field of `package.json` on the commit the Release_Workflow runs on.
- **Release_Tag**: The Git tag `v<Release_Version>`.
- **GitHub_Release**: A release in this repository's GitHub Releases, named after its Release_Tag, that holds the Release_Assets.
- **Release_Assets**: The files attached to a GitHub_Release: the Installer, the update metadata the Update_Checker reads, the Installer's block map, and a `SHA256SUMS.txt` file.
- **Dry_Run**: A Release_Workflow run that builds and checks everything but publishes nothing.
- **Signing_Certificate**: A Windows code-signing certificate stored in the repository's GitHub Actions secrets.
- **Update_Checker**: The Desktop_App component that looks for a newer Desktop_App version on GitHub_Releases and installs it when the Local_User agrees.
- **Desktop_Settings**: The Desktop_App's own settings file, stored in the Desktop_App's per-user application data folder, separate from the Local_Database.

## Requirements

### Requirement 1: Server_Bundle build

**User Story:** As a maintainer, I want one production build that both distributions run, so that the npm and desktop versions behave the same.

#### Acceptance Criteria

1. WHEN a Maintainer runs `pnpm build`, THE build SHALL produce the Server_Bundle and the CLI_Bundle.
2. THE Server_Bundle SHALL start with a single `node` command on Node.js 24.15 or later, without pnpm, TypeScript, esbuild, or any other development dependency installed.
3. THE Server_Bundle SHALL include the compiled pages, the static files from `public/`, and the CLI_Bundle, and SHALL declare every runtime dependency the Web_App loads in its own `package.json`.
4. THE Server_Bundle SHALL exclude `.env` and `.env.*` files, test files, the `.next/cache` folder, and any Data_Directory content.
5. THE Server_Process SHALL read its listening port from the `PORT` environment variable and its listening address from the `HOSTNAME` environment variable.
6. THE Server_Process SHALL run the existing startup steps of `instrumentation.ts` (configuration, Data_Directory, migrations, staging cleanup, Job_Monitor) on every start, as `pnpm start` does today.
7. WHILE a Server_Process runs from the Server_Bundle, THE Web_App SHALL resolve the CLI_Bundle launcher used in MCP client configuration from the Server_Bundle's own folder, not from the folder the Local_User started the command in.

### Requirement 2: Npm_Package contents and metadata

**User Story:** As a technical user, I want to install OpenDeploy with npm, so that I can run it without cloning or building the repository.

#### Acceptance Criteria

1. THE Npm_Package SHALL declare a package name owned by the project on the npm registry, `"private": false`, the `opendeploy` command in `bin`, and `"node": ">=24.15"` in `engines`.
2. THE Npm_Package SHALL contain the Server_Bundle, the CLI_Bundle, the README, and the license file.
3. THE Npm_Package SHALL exclude source TypeScript files, test files, `.env` and `.env.*` files, `.kiro/`, `.github/`, and Data_Directory content.
4. WHEN the Local_User runs `npm install -g <package name>` on Node.js 24.15 or later, THE Npm_Package SHALL install without compiling native code and without running a build step.
5. WHEN the Local_User runs `npx <package name> start`, THE Npm_Package SHALL run the Start_Command.
6. THE Npm_Package SHALL have the same version as the Release_Version it was published from.

### Requirement 3: Start_Command

**User Story:** As a technical user, I want one command that starts OpenDeploy and opens it, so that I don't have to start a server and type a URL.

#### Acceptance Criteria

1. WHEN the Local_User runs `opendeploy start`, THE Start_Command SHALL start a Server_Process bound to 127.0.0.1 on the Preferred_Port.
2. WHERE the Local_User passes `--port <n>`, THE Start_Command SHALL bind the Server_Process to port `<n>` instead of the Preferred_Port.
3. IF the value passed to `--port` is not an integer from 1 to 65535, THEN THE Start_Command SHALL print a message naming the invalid value and exit with code 2 without starting a Server_Process.
4. WHEN the Server_Process becomes Ready, THE Start_Command SHALL print the Server_Origin to standard output.
5. WHEN the Server_Process becomes Ready, THE Start_Command SHALL open the Server_Origin in the default browser.
6. WHERE the Local_User passes `--no-open`, THE Start_Command SHALL not open a browser.
7. IF the requested port is already in use, THEN THE Start_Command SHALL print a message naming the port and suggesting `--port`, and exit with code 1.
8. IF the Server_Process exits during startup, THEN THE Start_Command SHALL print the Server_Process error output and exit with code 1.
9. IF the running Node.js version is lower than 24.15, THEN THE Start_Command SHALL print a message naming the running version and the required version, and exit with code 1 without starting a Server_Process.
10. WHEN the Local_User presses Ctrl+C or the Start_Command receives SIGTERM, THE Start_Command SHALL stop the Server_Process and exit with code 0.
11. THE Start_Command SHALL pass the `OPENDEPLOY_*` environment variables of its own process to the Server_Process unchanged.
12. WHEN the Local_User runs `opendeploy start --help`, THE Start_Command SHALL print its usage, including `--port` and `--no-open`, and exit with code 0.

### Requirement 4: Existing workflows stay unchanged

**User Story:** As a developer of OpenDeploy, I want the repository workflows to keep working, so that this feature doesn't disturb development.

#### Acceptance Criteria

1. THE build SHALL keep `pnpm dev`, `pnpm start`, `pnpm test`, `pnpm lint`, and `pnpm typecheck` working with their current behaviour.
2. THE OpenDeploy_CLI SHALL keep the `opendeploy mcp`, `opendeploy mcp config`, `opendeploy mcp install`, and `opendeploy mcp token rotate` commands with their current arguments and exit codes.
3. THE Server_Process SHALL keep the existing `OPENDEPLOY_*` environment variables, their defaults, and their validation.
4. THE Server_Process SHALL keep the existing Host and Origin checks on `/api/*` and `/mcp` requests.

### Requirement 5: Desktop server lifecycle

**User Story:** As a non-technical user, I want OpenDeploy to open like any other app, so that I never have to start a server or open a URL.

#### Acceptance Criteria

1. WHEN the Local_User opens the Desktop_App, THE Desktop_Shell SHALL show the Splash_Window.
2. WHEN the Local_User opens the Desktop_App, THE Desktop_Shell SHALL start a Server_Process with the Bundled_Node, bound to 127.0.0.1.
3. WHEN the Desktop_Shell starts a Server_Process and the Preferred_Port is free, THE Desktop_Shell SHALL bind the Server_Process to the Preferred_Port.
4. IF the Preferred_Port is in use when the Desktop_Shell starts a Server_Process, THEN THE Desktop_Shell SHALL bind the Server_Process to a free port chosen by the operating system.
5. WHEN the Server_Process becomes Ready, THE Desktop_Shell SHALL close the Splash_Window and open the App_Window at the Server_Origin.
6. IF the Server_Process is not Ready within 120 seconds of being started, THEN THE Desktop_Shell SHALL stop the Server_Process and show the Startup_Error_Window.
7. THE Desktop_Shell SHALL pass the `OPENDEPLOY_*` environment variables of its own process to the Server_Process unchanged.
8. THE Desktop_Shell SHALL start the Server_Process without a visible console window.
9. THE Server_Process started by the Desktop_Shell SHALL use the same Data_Directory as the Npm_Package and the repository build, `~/.opendeploy` unless `OPENDEPLOY_DATA_DIR` is set.
10. THE Desktop_Shell SHALL write the standard output and standard error of the Server_Process to the Server_Log.
11. WHEN the Server_Log exceeds 5 MB at Desktop_App start, THE Desktop_Shell SHALL rename it to `desktop-server.1.log`, replacing any older copy, before writing new output.
12. THE Desktop_App SHALL include the Server_Bundle with every runtime dependency installed, so that the Server_Process starts without network access.

### Requirement 6: App_Window behaviour and isolation

**User Story:** As a non-technical user, I want the app window to show only OpenDeploy and open other links in my browser, so that it behaves like a normal desktop app.

#### Acceptance Criteria

1. THE App_Window SHALL show the Web_App with no address bar and the title "OpenDeploy".
2. THE App_Window SHALL run web content with Node.js integration disabled, context isolation enabled, and the renderer sandbox enabled.
3. WHEN content in the App_Window navigates to a URL whose origin is the Server_Origin, THE App_Window SHALL load it in place.
4. WHEN content in the App_Window navigates to, or opens a new window for, an `http:` or `https:` URL whose origin is not the Server_Origin, THE Desktop_Shell SHALL open that URL in the default browser and keep the App_Window on its current page.
5. IF content in the App_Window navigates to, or opens a new window for, a URL with a scheme other than `http:` or `https:` and an origin other than the Server_Origin, THEN THE Desktop_Shell SHALL block the navigation.
6. THE App_Window SHALL deny every permission request from web content (camera, microphone, geolocation, notifications, and similar).
7. THE Desktop_Shell SHALL provide a menu with Reload, Zoom In, Zoom Out, Reset Zoom, Check for Updates, Open Logs Folder, About OpenDeploy, and Quit.
8. WHEN the Local_User closes the App_Window and later opens the Desktop_App, THE Desktop_Shell SHALL restore the App_Window's previous size, position, and maximized state from Desktop_Settings.
9. IF the restored App_Window position is outside every connected display, THEN THE Desktop_Shell SHALL place the App_Window centered on the primary display.

### Requirement 7: Startup errors and unexpected exits

**User Story:** As a non-technical user, I want a clear message when OpenDeploy can't start, so that I know what went wrong and what to send for help.

#### Acceptance Criteria

1. WHEN the Server_Process exits with a non-zero code before it is Ready, THE Desktop_Shell SHALL show the Startup_Error_Window with the last 50 lines of the Server_Process error output.
2. THE Startup_Error_Window SHALL offer the actions Retry, Open Logs Folder, and Quit.
3. WHEN the Local_User selects Retry, THE Desktop_Shell SHALL close the Startup_Error_Window and start a new Server_Process as in Requirement 5.
4. WHEN the Local_User selects Open Logs Folder, THE Desktop_Shell SHALL open the folder containing the Server_Log in the file explorer.
5. IF the Server_Process exits while the App_Window is open and the Desktop_Shell did not request the stop, THEN THE Desktop_Shell SHALL replace the App_Window content with the Startup_Error_Window content.
6. THE Startup_Error_Window SHALL show the Desktop_App version and the Server_Log path.

### Requirement 8: Single instance and quitting

**User Story:** As a non-technical user, I want opening OpenDeploy twice to bring back the existing window, and closing it to stop everything, so that no hidden processes are left behind.

#### Acceptance Criteria

1. WHILE the Desktop_App is running, WHEN the Local_User opens the Desktop_App again, THE Desktop_Shell SHALL focus the existing window and not start another Server_Process.
2. WHEN the Local_User closes the last Desktop_App window or selects Quit, THE Desktop_Shell SHALL stop the Server_Process and exit.
3. WHEN the Desktop_Shell stops the Server_Process, THE Desktop_Shell SHALL request a graceful shutdown and wait up to 10 seconds for the Server_Process to exit.
4. IF the Server_Process has not exited 10 seconds after the shutdown request, THEN THE Desktop_Shell SHALL force the Server_Process and its child processes to terminate.
5. IF the Desktop_Shell process ends without stopping the Server_Process, THEN THE Server_Process SHALL detect the closed connection to the Desktop_Shell and exit within 5 seconds.
6. WHILE any deployment has the status `queued` or `running`, WHEN the Local_User selects Quit or closes the last window, THE Desktop_Shell SHALL ask for confirmation and state that the deployment continues in Salesforce and that OpenDeploy resumes tracking it on the next start.
7. WHEN the Server_Process shuts down, THE Server_Process SHALL stop every Salesforce_CLI and Git process it started before it exits.

### Requirement 9: External tools under the Bundled_Node

**User Story:** As a non-technical user, I want the desktop app to find my Salesforce CLI and Git, so that it works the same as the npm version.

#### Acceptance Criteria

1. THE Server_Process started by the Desktop_Shell SHALL report the Bundled_Node executable as its Node.js executable, so that the CLI_Runner starts Windows Salesforce_CLI shims with the Bundled_Node.
2. THE Desktop_Shell SHALL give the Server_Process the `PATH` of the Desktop_Shell process unchanged, so that the existing Salesforce_CLI and Git search applies.
3. WHERE `OPENDEPLOY_SF_PATH` or `OPENDEPLOY_GIT_PATH` is set, THE Server_Process started by the Desktop_Shell SHALL use those paths as the repository build does.
4. IF the Salesforce_CLI cannot be found, THEN THE Web_App in the App_Window SHALL show the existing "Salesforce CLI is not installed" banner, and its installation link SHALL open in the default browser.

### Requirement 10: MCP access from a desktop install

**User Story:** As a user who installed the Desktop_App, I want MCP clients to start OpenDeploy over stdio, so that AI agents work without an npm install.

#### Acceptance Criteria

1. THE Desktop_App SHALL include the CLI_Bundle.
2. WHILE the Web_App runs inside the Desktop_App, THE Web_App SHALL generate stdio MCP client configuration whose command is the Bundled_Node executable and whose first argument is the Desktop_App's CLI_Bundle launcher.
3. THE Bundled_Node executable and the CLI_Bundle launcher SHALL keep the same paths when the Desktop_App is updated to a newer version.
4. WHILE the Web_App runs inside the Desktop_App, THE Web_App SHALL generate HTTP_Transport client configuration with the port the Server_Process is bound to.

### Requirement 11: Windows Installer

**User Story:** As a non-technical user, I want a normal Windows setup program, so that I can install and remove OpenDeploy like other apps.

#### Acceptance Criteria

1. THE Installer SHALL install the Desktop_App for the current Windows user without administrator rights.
2. THE Installer SHALL run on Windows 10 and Windows 11, x64.
3. WHEN installation completes, THE Installer SHALL create a Start menu shortcut named "OpenDeploy".
4. WHERE the Local_User selects the option during installation, THE Installer SHALL create a desktop shortcut named "OpenDeploy".
5. WHEN installation completes, THE Installer SHALL offer to open the Desktop_App.
6. THE Installer SHALL register the Desktop_App in Windows "Installed apps" with its name, version, and publisher.
7. WHEN the Local_User uninstalls the Desktop_App, THE uninstaller SHALL remove the installed program files and shortcuts.
8. WHEN the Local_User uninstalls the Desktop_App, THE uninstaller SHALL keep the Data_Directory and its contents.
9. IF the Desktop_App is running when the Local_User installs a new version or uninstalls, THEN THE Installer SHALL ask the Local_User to close it before continuing.

### Requirement 12: Update_Checker

**User Story:** As a non-technical user, I want the app to tell me about new versions and install them, so that I stay up to date without visiting GitHub.

#### Acceptance Criteria

1. WHERE automatic update checks are on in Desktop_Settings, WHEN the App_Window first opens after Desktop_App start, THE Update_Checker SHALL check GitHub_Releases for a newer version.
2. WHERE automatic update checks are on in Desktop_Settings, WHILE the Desktop_App is running, THE Update_Checker SHALL check again every 24 hours.
3. THE Desktop_Settings SHALL have automatic update checks on by default.
4. THE Update_Checker SHALL consider only GitHub_Releases that are published and not drafts.
5. WHILE the installed Desktop_App version has no prerelease suffix, THE Update_Checker SHALL ignore GitHub_Releases marked as prerelease.
6. WHEN the Update_Checker finds a newer version, THE Desktop_Shell SHALL show a dialog with the new version number, a link to its release notes, and the actions Download and Install, Later, and Skip This Version.
7. WHEN the Local_User selects Download and Install, THE Update_Checker SHALL download the new Installer in the background and show download progress.
8. WHEN the Update_Checker downloads an Installer, THE Update_Checker SHALL verify the downloaded file against the SHA-512 hash in the GitHub_Release's update metadata before running it.
9. IF the downloaded Installer fails hash verification, THEN THE Update_Checker SHALL delete the file and show a message that the update could not be verified.
10. WHEN the download is verified, THE Desktop_Shell SHALL offer Restart and Update, which stops the Server_Process as in Requirement 8 and runs the new Installer.
11. WHEN the Local_User selects Skip This Version, THE Update_Checker SHALL store that version in Desktop_Settings and not show automatic update dialogs for it.
12. WHEN the Local_User selects Check for Updates in the menu, THE Update_Checker SHALL check immediately, including versions previously skipped, and report "OpenDeploy is up to date" when no newer version exists.
13. IF an update check fails because of a network or GitHub error, THEN THE Update_Checker SHALL write the error to the Server_Log folder's `desktop-updater.log` and show no message for an automatic check.
14. IF an update check started from the menu fails, THEN THE Desktop_Shell SHALL show a message that the check failed.
15. THE Desktop_Shell SHALL provide a menu option that turns automatic update checks on or off in Desktop_Settings.

### Requirement 13: Release_Workflow start and validation

**User Story:** As a maintainer, I want to start a release by hand from GitHub, so that I decide when a new version ships.

#### Acceptance Criteria

1. THE Release_Workflow SHALL start only from a manual run (`workflow_dispatch`) by a Maintainer.
2. THE Release_Workflow SHALL accept the inputs `dry_run` (default `false`), `publish_npm` (default `true`), and `prerelease` (default `false`), and run on the branch or tag the Maintainer selects.
3. WHEN the Release_Workflow starts, THE Release_Workflow SHALL read the Release_Version from `package.json` on the selected commit.
4. IF the Release_Version is not a valid semantic version, THEN THE Release_Workflow SHALL fail before building, with a message naming the value.
5. IF a published GitHub_Release with the Release_Tag already exists and `dry_run` is `false`, THEN THE Release_Workflow SHALL fail before building, with a message naming the Release_Tag.
6. IF `publish_npm` is `true`, `dry_run` is `false`, and the npm registry already has the Release_Version of the Npm_Package, THEN THE Release_Workflow SHALL fail before building, unless a draft GitHub_Release for the same Release_Tag exists from an earlier run of the same commit.
7. IF the Release_Version has a prerelease suffix and `prerelease` is `false`, THEN THE Release_Workflow SHALL fail before building, with a message that prerelease versions need the `prerelease` input.
8. THE Release_Workflow SHALL allow only one run at a time and queue later runs.

### Requirement 14: Release checks and builds

**User Story:** As a maintainer, I want every release to pass the project's checks and be built in a clean environment, so that broken builds are never published.

#### Acceptance Criteria

1. THE Release_Workflow SHALL install dependencies with the frozen `pnpm-lock.yaml` and fail if the lockfile is out of date.
2. THE Release_Workflow SHALL run `pnpm lint`, `pnpm typecheck`, and `pnpm test`, and fail if any of them fails.
3. WHEN the checks pass, THE Release_Workflow SHALL build the Npm_Package as an npm tarball.
4. WHEN the checks pass, THE Release_Workflow SHALL build the Installer on a Windows runner.
5. THE Release_Workflow SHALL download the Bundled_Node from nodejs.org at the Node.js version pinned in the repository and verify it against the SHA-256 hash in that version's `SHASUMS256.txt`.
6. IF the Bundled_Node download fails hash verification, THEN THE Release_Workflow SHALL fail.
7. WHEN the Installer is built, THE Release_Workflow SHALL install it silently on the Windows runner, start the Desktop_App's Server_Process in sample mode with the Bundled_Node, and fail if it is not Ready within 120 seconds.
8. WHEN the npm tarball is built, THE Release_Workflow SHALL install it globally into a clean folder, run `opendeploy start --no-open` in sample mode, and fail if the Server_Process is not Ready within 120 seconds.
9. THE Release_Workflow SHALL upload the npm tarball, the Installer, and the other Release_Assets as workflow artifacts on every run, including a Dry_Run.
10. THE Release_Workflow SHALL embed the Release_Version in the Installer file name, the Desktop_App's About dialog, and the Windows file properties of the Desktop_App executable.

### Requirement 15: Optional Installer signing

**User Story:** As a maintainer, I want the Installer signed when a certificate is configured, so that Windows trusts it, while unsigned builds still work before we have a certificate.

#### Acceptance Criteria

1. WHERE a Signing_Certificate and its password are configured as repository secrets, THE Release_Workflow SHALL sign the Desktop_App executable, the uninstaller, and the Installer with the Signing_Certificate and an RFC 3161 timestamp.
2. WHERE a Signing_Certificate is configured, THE Release_Workflow SHALL verify each signature after signing and fail if a signature is invalid.
3. WHERE no Signing_Certificate is configured, THE Release_Workflow SHALL build the Installer unsigned and add a warning to the workflow summary that the Installer is unsigned.
4. WHERE no Signing_Certificate is configured, THE GitHub_Release notes SHALL state that the Installer is unsigned and that Windows SmartScreen may show a warning.
5. THE Release_Workflow SHALL never write the Signing_Certificate, its password, or the npm token to logs, artifacts, or Release_Assets.

### Requirement 16: Publishing

**User Story:** As a maintainer, I want publishing to happen in a safe order, so that a failure halfway doesn't leave a broken public release.

#### Acceptance Criteria

1. WHILE `dry_run` is `true`, THE Release_Workflow SHALL not create a Release_Tag, a GitHub_Release, or an npm publish.
2. WHEN all builds and checks pass and `dry_run` is `false`, THE Release_Workflow SHALL create a draft GitHub_Release for the Release_Tag on the selected commit and attach the Release_Assets.
3. WHEN the draft GitHub_Release has its Release_Assets and `publish_npm` is `true`, THE Release_Workflow SHALL publish the npm tarball built in Requirement 14.3 to the npm registry with provenance.
4. WHERE `prerelease` is `true`, THE Release_Workflow SHALL publish the Npm_Package under the npm dist-tag `next`.
5. WHERE `prerelease` is `false`, THE Release_Workflow SHALL publish the Npm_Package under the npm dist-tag `latest`.
6. WHEN the npm publish succeeds, or `publish_npm` is `false`, THE Release_Workflow SHALL publish the draft GitHub_Release, marked as prerelease when `prerelease` is `true`.
7. IF the npm publish fails, THEN THE Release_Workflow SHALL leave the GitHub_Release as a draft and fail with a message naming the failed step.
8. WHEN a Maintainer reruns the Release_Workflow for a commit whose draft GitHub_Release exists and whose Npm_Package version is already published, THE Release_Workflow SHALL skip the npm publish and publish the draft GitHub_Release.
9. THE GitHub_Release notes SHALL list the Release_Version, the commits since the previous published GitHub_Release, the npm install command, the Installer download, and the prerequisites (Salesforce_CLI, optional Git).
10. THE `SHA256SUMS.txt` Release_Asset SHALL list the SHA-256 hash of the Installer and of the npm tarball.
11. WHEN the Release_Workflow finishes, THE Release_Workflow SHALL write a summary with the Release_Version, the GitHub_Release link, the npm package link, and whether the Installer is signed.

### Requirement 17: Release_Workflow security

**User Story:** As a maintainer, I want the pipeline to use least privilege and trusted inputs, so that a release can't be tampered with.

#### Acceptance Criteria

1. THE Release_Workflow SHALL give each job only the GitHub token permissions it needs, with `contents: write` only in the job that creates the GitHub_Release and `id-token: write` only in the job that publishes to npm.
2. THE Release_Workflow SHALL pin every third-party GitHub Action to a full commit SHA.
3. THE Release_Workflow SHALL read the npm token and the Signing_Certificate only from repository or environment secrets.
4. THE Release_Workflow SHALL run its publishing jobs in a GitHub environment named `release`, so that the repository can require approval before publishing.
5. THE Release_Workflow SHALL publish exactly the files it built and checked in the same run, without rebuilding them in the publishing jobs.

### Requirement 18: Documentation

**User Story:** As a user, I want the README to explain each way to install OpenDeploy, so that I can pick the right one.

#### Acceptance Criteria

1. THE README SHALL describe installing and running the Npm_Package, including `opendeploy start`, `--port`, `--no-open`, and the Node.js version required.
2. THE README SHALL describe downloading and running the Installer, the SmartScreen warning for unsigned builds, uninstalling, and that uninstalling keeps the Data_Directory.
3. THE README SHALL state that the Salesforce_CLI and, optionally, Git must be installed separately for every distribution.
4. THE README SHALL describe how a Maintainer runs the Release_Workflow, its inputs, the secrets it uses, and how to resume a release left as a draft.

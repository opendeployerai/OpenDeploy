# Requirements Document

## Introduction

OpenDeploy becomes a self-contained application that a developer runs on their own machine to manage Salesforce deployments without any external service. Today it depends on Supabase for sign-in and storage, and on hard-coded sample metadata in `lib/source-org.ts`. This feature replaces both:

- The locally installed Salesforce CLI (`sf`) becomes the engine behind every org operation. Environments come from the orgs authorized in the CLI, changes are read from those orgs, and validations and deployments run as real `sf project deploy` jobs.
- An embedded SQLite database file, packaged with the app, stores all data. All storage goes through one storage interface so a remote database can be added later without changing the rest of the app.
- Sign-in is removed. The app serves one local user on 127.0.0.1.
- The AI assistant becomes optional. It works only when the user configures a model provider, either with their own API key or a local model server.

The existing sample data stays available as a separate mode for tests and for running without the CLI.

Scope decisions:
- Destructive changes (deleting metadata in the target org) are out of scope. Deletions are shown but cannot be selected.
- Authorizing orgs (`sf org login`) stays in the terminal. OpenDeploy shows the command to run but does not run it. *Superseded by `org-lifecycle-management`:* org login (`sf org login web`) is now available from the Orgs_Screen ("Connect org") and from a Reconnect button on the environment settings. The command shown for unavailable Environments (Requirement 6.8) stays.
- Metadata version history is not available from the CLI, so CLI environments show only the current source and target versions.
- Connecting to a remote database is out of scope. Only the storage interface that will make it possible is in scope.
- Existing data in the Supabase project is not migrated. Supabase code, configuration, and dependencies are removed.

## Glossary

- **OpenDeploy**: The Next.js application in this repository, including its server routes and pages.
- **Local_User**: The single person using an OpenDeploy installation on their own machine.
- **Data_Directory**: The folder holding OpenDeploy's database file and staging folders, which defaults to `.opendeploy` in the Local_User's home directory and can be changed through the `OPENDEPLOY_DATA_DIR` environment variable.
- **Local_Database**: The SQLite database file `opendeploy.db` in the Data_Directory.
- **Storage_Interface**: The set of OpenDeploy server functions through which all reads and writes of environments, deployments, conversations, messages, and settings pass.
- **Schema_Migration**: A numbered, versioned change to the Local_Database structure that ships with OpenDeploy.
- **CLI_Runner**: The OpenDeploy server module that runs Salesforce CLI commands and parses their JSON output.
- **Org_Registry**: The OpenDeploy module that reads authorized orgs from the CLI and manages the Local_User's saved environments.
- **Change_Finder**: The OpenDeploy module that lists the metadata changes available to deploy from a source environment.
- **Deploy_Runner**: The OpenDeploy module that runs check-only validations, deployments, status checks, and cancellations through the CLI_Runner.
- **Deployment_Assistant**: The AI assistant in the Ask AI panel that manages deployments through tools.
- **Model_Provider_Settings**: The provider name, model id, API key, and optional base URL that the Local_User configures for the Deployment_Assistant.
- **Salesforce_CLI**: The `sf` command-line tool installed on the Local_User's machine.
- **Authorized_Org**: A Salesforce org returned by `sf org list`, identified by its username and optional alias.
- **Environment**: An Authorized_Org that the Local_User saved in OpenDeploy with a label, so it can be a deployment source or target.
- **Production_Environment**: An Environment whose org the Salesforce_CLI reports as neither a sandbox nor a scratch org.
- **Source_Tracking**: The Salesforce feature, available in sandboxes and scratch orgs that enable it, that records which metadata changed in the org.
- **Change**: One metadata component that can be deployed, identified by its metadata type and full name in the form `Type:FullName`.
- **Recent_Changes_Window**: The number of days back that the Change_Finder looks for modified components in orgs without Source_Tracking.
- **Staging_Project**: A temporary Salesforce DX project folder in the Data_Directory into which OpenDeploy retrieves components before comparing or deploying them.
- **Check_Only_Validation**: A deployment run with `sf project deploy validate` that compiles and tests components in the target org without saving them.
- **Deploy_Job**: An asynchronous Salesforce deployment identified by the job id that the Salesforce_CLI returns.
- **Org_Data_Source**: The OpenDeploy setting, read from the `OPENDEPLOY_ORG_SOURCE` environment variable, that selects whether org operations use the Salesforce_CLI (`cli`) or the built-in sample data (`sample`).
- **Final_Status**: A deployment status of succeeded, failed, or canceled.

## Requirements

### Requirement 1: Run as a self-contained local application

**User Story:** As a developer, I want to install and start OpenDeploy with no accounts or hosted services, so that I can manage deployments entirely on my own machine.

#### Acceptance Criteria

1. THE OpenDeploy SHALL start with a single command after its dependencies are installed, without requiring any external database, authentication service, or hosted API.
2. THE OpenDeploy `dev` and `start` scripts SHALL bind the Next.js server to the address 127.0.0.1.
3. THE OpenDeploy SHALL serve every page and API route without a sign-in step.
4. THE OpenDeploy SHALL NOT include the Supabase client libraries, Supabase environment variables, sign-in pages, sign-up pages, or authentication API routes.
5. WHEN a request reaches an OpenDeploy API route with a `Host` header other than `127.0.0.1:<port>` or `localhost:<port>`, THE OpenDeploy SHALL reject the request with status 403.
6. WHEN a state-changing request reaches an OpenDeploy API route with an `Origin` header that is not the OpenDeploy server's own origin, THE OpenDeploy SHALL reject the request with status 403.
7. WHEN the OpenDeploy server starts, THE OpenDeploy SHALL create the Data_Directory if it does not exist.
8. THE OpenDeploy README SHALL document the prerequisites (Node.js, pnpm, and the Salesforce_CLI), the start command, the Data_Directory location, and every supported environment variable.

### Requirement 2: Persist data in a local database

**User Story:** As a developer, I want my environments, deployments, and conversations saved in a file on my machine, so that they survive restarts without any database server.

#### Acceptance Criteria

1. THE OpenDeploy SHALL store all environments, deployments, assistant conversations, assistant messages, and settings in the Local_Database.
2. WHEN the OpenDeploy server starts and the Local_Database file does not exist, THE OpenDeploy SHALL create it and apply every Schema_Migration.
3. WHEN the OpenDeploy server starts, THE OpenDeploy SHALL apply, in version order, each Schema_Migration that the Local_Database has not yet recorded, and SHALL record each one after it is applied.
4. IF a Schema_Migration fails, THEN THE OpenDeploy SHALL roll back that migration, leave the Local_Database at the last successfully applied version, and stop the server with an error message naming the failed migration.
5. IF the Local_Database records a Schema_Migration version newer than any version shipped with the running OpenDeploy, THEN THE OpenDeploy SHALL refuse to start and state that the database was created by a newer version.
6. THE OpenDeploy SHALL write each state change of a deployment (selection, status, job ids, errors, and test failures) to the Local_Database in a single transaction.
7. THE OpenDeploy SHALL enforce, in the Local_Database, that at most one deployment is running per target Environment.
8. THE OpenDeploy SHALL run the Local_Database in write-ahead-log mode so that page requests can read while a deployment status is being written.
9. THE OpenDeploy SHALL keep the Local_Database file and its write-ahead-log files out of version control.

### Requirement 3: Isolate storage behind an interface

**User Story:** As a maintainer, I want all persistence to go through one storage interface, so that a remote database can be supported later without rewriting the app.

#### Acceptance Criteria

1. THE OpenDeploy SHALL perform every read and write of environments, deployments, conversations, messages, and settings through the Storage_Interface.
2. THE OpenDeploy pages, API routes, Org_Registry, Change_Finder, Deploy_Runner, and Deployment_Assistant SHALL NOT import the SQLite library or issue SQL statements directly.
3. THE Storage_Interface SHALL express its operations in OpenDeploy domain types and SHALL NOT expose SQL strings, database connections, or SQLite-specific types to its callers.
4. THE OpenDeploy SHALL select the Storage_Interface implementation from the `OPENDEPLOY_DATABASE` environment variable, which defaults to `sqlite`.
5. IF `OPENDEPLOY_DATABASE` is set to a value other than `sqlite`, THEN THE OpenDeploy SHALL refuse to start and state that only `sqlite` is supported in this version.
6. THE OpenDeploy SHALL provide an in-memory Storage_Interface implementation for automated tests that passes the same storage test suite as the SQLite implementation.

### Requirement 4: Run Salesforce CLI commands safely

**User Story:** As a developer, I want OpenDeploy to run the Salesforce CLI safely on my machine, so that using the app cannot run unintended commands or leak my org credentials.

#### Acceptance Criteria

1. WHEN OpenDeploy needs org data or a deployment action, THE CLI_Runner SHALL run the Salesforce_CLI as a child process with an argument list and the `--json` flag, without passing arguments through a command shell.
2. THE CLI_Runner SHALL accept an org identifier as a command argument only when it equals the username or alias of an Authorized_Org returned by the most recent `sf org list`.
3. THE CLI_Runner SHALL accept a metadata identifier as a command argument only when it matches the pattern of a Salesforce metadata type name followed by a colon and a component full name made of letters, digits, underscores, periods, hyphens, and forward slashes.
4. THE CLI_Runner SHALL set the environment variables `SF_DISABLE_TELEMETRY=true` and `SF_AUTOUPDATE_DISABLE=true` for every Salesforce_CLI process.
5. IF a Salesforce_CLI process runs longer than the timeout set for its command, THEN THE CLI_Runner SHALL stop the process and report that the command timed out.
6. IF a Salesforce_CLI command exits with a non-zero status, THEN THE CLI_Runner SHALL return the error name and message from the CLI's JSON output to the caller.
7. THE CLI_Runner SHALL remove access tokens, refresh tokens, and SFDX auth URLs from CLI output before returning it, logging it, or storing it.
8. IF the Salesforce_CLI executable cannot be found, THEN THE OpenDeploy SHALL show a message on the dashboard stating that the Salesforce CLI is not installed, with a link to the installation instructions.

### Requirement 5: Choose the org data source

**User Story:** As a developer, I want to switch between my real orgs and sample data, so that I can try OpenDeploy or run tests without touching an org.

#### Acceptance Criteria

1. WHERE the Org_Data_Source is `cli`, THE OpenDeploy SHALL perform every environment, change, comparison, validation, and deployment operation through the CLI_Runner.
2. WHERE the Org_Data_Source is `sample`, THE OpenDeploy SHALL use the built-in sample environments and changes and SHALL NOT start any Salesforce_CLI process.
3. WHEN the Org_Data_Source is not configured, THE OpenDeploy SHALL use `cli`.
4. WHILE the Org_Data_Source is `cli`, THE OpenDeploy SHALL list only deployments created in `cli` mode.
5. WHILE the Org_Data_Source is `sample`, THE OpenDeploy SHALL list only deployments created in `sample` mode.
6. WHILE the Org_Data_Source is `sample`, THE OpenDeploy SHALL show a banner stating that sample data is in use.

### Requirement 6: Use authorized CLI orgs as environments

**User Story:** As a release manager, I want to pick which of my authorized orgs appear in OpenDeploy and name them, so that the pipeline matches how my team refers to each org.

#### Acceptance Criteria

1. WHEN the Local_User opens the environment settings, THE Org_Registry SHALL list every Authorized_Org with its alias, username, instance URL, org type (production, sandbox, or scratch), connection status, and whether it is already saved as an Environment.
2. WHEN the Local_User saves an Authorized_Org as an Environment with a label, THE Org_Registry SHALL store the org username, the label, the org type, and the Environment's position in the pipeline.
3. IF the Local_User enters an Environment label that is empty, longer than 40 characters, or already used by another Environment, THEN THE Org_Registry SHALL reject the label and explain the rule that was broken.
4. THE Org_Registry SHALL determine the org type of an Environment from the sandbox and scratch org fields that the Salesforce_CLI reports, and SHALL NOT infer it from the label or alias.
5. THE OpenDeploy SHALL offer only saved Environments as deployment sources and targets.
6. THE OpenDeploy SHALL show the Environments on the pipeline board in their saved pipeline order.
7. WHEN the Local_User changes the pipeline order of Environments, THE Org_Registry SHALL save the new order.
8. IF an Environment's org no longer appears in `sf org list` or its connection status is not `Connected`, THEN THE OpenDeploy SHALL mark the Environment as unavailable and show the command `sf org login web --alias <alias>` needed to authorize it again.
9. WHILE an Environment is unavailable, THE OpenDeploy SHALL prevent the Local_User from starting a validation or deployment that uses it.
10. WHEN the Local_User removes an Environment, THE Org_Registry SHALL keep the existing deployments that reference it and show their source or target as "Removed environment".
11. IF a deployment references a removed Environment, THEN THE OpenDeploy SHALL prevent that deployment from being queued, validated, or started.

### Requirement 7: Find changes in a source environment

**User Story:** As a developer, I want OpenDeploy to show what changed in my source org, so that I can choose what to deploy without exporting metadata by hand.

#### Acceptance Criteria

1. WHEN the Local_User opens change selection for a source Environment that has Source_Tracking, THE Change_Finder SHALL list the components that the org's Source_Tracking records as changed (the Tooling API `SourceMember` records, read with `sf data query --use-tooling-api`), each with its metadata type, full name, the name of the user who changed it, the change date, and whether it was changed or deleted.
2. WHEN the Local_User opens change selection for a source Environment that does not have Source_Tracking, THE Change_Finder SHALL list the components of the supported metadata types whose last modified date falls within the Recent_Changes_Window, using `sf org list metadata`.
3. THE Change_Finder SHALL include, for each Change listed from an org without Source_Tracking, the name of the user who last modified it and the last modified date.
4. THE Change_Finder SHALL support at least the metadata types ApexClass, ApexTrigger, ApexPage, LightningComponentBundle, Flow, CustomObject, CustomField, ValidationRule, and PermissionSet.
5. THE Change_Finder SHALL use a Recent_Changes_Window of 30 days unless the Local_User sets a different value.
6. IF the Local_User sets a Recent_Changes_Window outside 1 to 365 days, THEN THE OpenDeploy SHALL reject the value and keep the previous window.
7. THE Change_Finder SHALL identify each Change by the string `Type:FullName`.
8. WHEN the Change_Finder lists a Change that Source_Tracking reports as deleted, THE OpenDeploy SHALL show it as a deletion that cannot be selected.
9. WHEN the Local_User asks to refresh the change list, THE Change_Finder SHALL query the org again instead of reusing earlier results.
10. WHEN the change list for the same Environment is requested again within 60 seconds without a refresh, THE Change_Finder SHALL return the earlier result without starting a Salesforce_CLI process.
11. IF the Change_Finder cannot query the source org, THEN THE OpenDeploy SHALL show the CLI error message and keep the deployment's saved selection unchanged.
12. THE Change_Finder SHALL treat a source Environment as having Source_Tracking when a Tooling API query of `SourceMember` succeeds for its org, and as not having Source_Tracking when the org rejects that query.

### Requirement 8: Compare components between source and target

**User Story:** As a reviewer, I want to see how each selected component differs between the source and target orgs, so that I know exactly what a deployment will change.

#### Acceptance Criteria

1. WHEN the Local_User opens the review screen for a deployment, THE OpenDeploy SHALL retrieve each selected Change from the source and target orgs into a Staging_Project and compare the retrieved files.
2. THE OpenDeploy SHALL classify each compared Change as new when it exists only in the source org, modified when its files differ, and unchanged when its files are identical.
3. WHEN a compared Change consists of more than one file, THE OpenDeploy SHALL show the line differences for each file separately.
4. IF a Change cannot be retrieved from the source or target org, THEN THE OpenDeploy SHALL mark that Change as "Could not compare" with the CLI error message and SHALL still show the comparison for the other Changes.
5. WHILE the Org_Data_Source is `cli`, THE OpenDeploy SHALL show only the current source and target versions of a Change and state that version history is not available from the Salesforce CLI.

### Requirement 9: Validate a deployment in the target org

**User Story:** As a release manager, I want to run a check-only deployment before deploying, so that compile errors and test failures appear before anything changes in the target org.

#### Acceptance Criteria

1. WHEN the Local_User runs validation for a deployment, THE OpenDeploy SHALL run the existing checks (changes selected, changes exist in the source, deployment can run, target is free) using current data from the source and target orgs.
2. WHEN every existing check passes and the Local_User runs validation, THE Deploy_Runner SHALL run a Check_Only_Validation of the selected Changes against the target Environment.
3. WHERE the target is a Production_Environment, THE Deploy_Runner SHALL run the Check_Only_Validation with the test level RunLocalTests.
4. WHERE the target is not a Production_Environment, THE Deploy_Runner SHALL run the Check_Only_Validation with the test level the Local_User chose, defaulting to NoTestRun.
5. IF the Check_Only_Validation reports component errors, THEN THE OpenDeploy SHALL show each error with its component, file name, line number, and problem text.
6. IF the Check_Only_Validation reports test failures, THEN THE OpenDeploy SHALL show each failure with its test class, test method, and message.
7. WHEN a Check_Only_Validation finishes, THE OpenDeploy SHALL store its result, job id, test level, and finish time with the deployment.
8. WHEN the Local_User changes a deployment's selected Changes, THE OpenDeploy SHALL discard the deployment's stored Check_Only_Validation result.

### Requirement 10: Deploy to the target org

**User Story:** As a release manager, I want OpenDeploy to run the real deployment through the CLI and show its progress, so that I can deploy and monitor from one place.

#### Acceptance Criteria

1. WHEN the Local_User starts a queued deployment, THE Deploy_Runner SHALL retrieve the selected Changes from the source org into a new Staging_Project.
2. WHEN the retrieve into the Staging_Project succeeds, THE Deploy_Runner SHALL start an asynchronous Deploy_Job to the target Environment with `sf project deploy start --async` and store the job id with the deployment.
3. IF the retrieve into the Staging_Project fails, THEN THE Deploy_Runner SHALL set the deployment status to failed with the CLI error message and SHALL NOT start a Deploy_Job.
4. WHILE a deployment is running, THE OpenDeploy SHALL update its progress from `sf project deploy report` no more often than once every 5 seconds per deployment.
5. THE OpenDeploy SHALL show a running deployment's progress as four steps: "Validate package" while components are retrieved and packaged, "Deploy components" with components deployed out of the total, "Run tests" with tests completed out of the total, and "Confirm" when the Deploy_Job finishes.
6. WHEN the Deploy_Job succeeds, THE OpenDeploy SHALL set the deployment status to succeeded and store the finish time.
7. WHEN the Deploy_Job fails, THE OpenDeploy SHALL set the deployment status to failed and store the component errors and test failures that the Salesforce_CLI reports.
8. WHEN the Local_User cancels a running deployment, THE Deploy_Runner SHALL request cancellation with `sf project deploy cancel` for its job id.
9. WHEN the Salesforce_CLI reports that a Deploy_Job was canceled, THE OpenDeploy SHALL set the deployment status to canceled.
10. IF the OpenDeploy server restarts while a deployment is running, THEN THE OpenDeploy SHALL continue tracking the Deploy_Job using the job id stored in the Local_Database.
11. IF a deployment to the same target Environment is already running, THEN THE OpenDeploy SHALL refuse to start another deployment to that target and say which deployment is running.
12. WHEN a deployment reaches a Final_Status, THE OpenDeploy SHALL delete its Staging_Project folder.

### Requirement 11: Protect production deployments

**User Story:** As a release manager, I want extra safeguards for production, so that nobody deploys untested or unintended changes to the production org.

#### Acceptance Criteria

1. WHERE the target is a Production_Environment, THE Deploy_Runner SHALL start a deployment only when the deployment has a successful Check_Only_Validation of its current selection.
2. WHERE the target is a Production_Environment, THE Deploy_Runner SHALL deploy with the test level RunLocalTests.
3. WHERE the target is a Production_Environment and the successful Check_Only_Validation is eligible for quick deploy, THE Deploy_Runner SHALL deploy with `sf project deploy quick` using the validation's job id.
4. WHERE the target is a Production_Environment, WHEN the Local_User starts the deployment, THE OpenDeploy SHALL require the Local_User to type the target Environment's label before the deployment starts.
5. IF the typed label does not exactly match the target Environment's label, THEN THE OpenDeploy SHALL keep the deployment queued and not start a Deploy_Job.

### Requirement 12: Optional AI assistant with the user's own model

**User Story:** As a developer, I want to turn on the assistant with my own model provider or a local model, so that OpenDeploy works fully offline when I do not need it.

#### Acceptance Criteria

1. WHILE no Model_Provider_Settings are configured, THE OpenDeploy SHALL hide the Ask AI button, disable the Ctrl+I shortcut, and reject requests to the assistant API with status 503.
2. THE OpenDeploy SHALL accept Model_Provider_Settings for the providers OpenAI, Anthropic, and any OpenAI-compatible server reached through a base URL, including a local Ollama server.
3. THE OpenDeploy SHALL read Model_Provider_Settings from the environment variables `OPENDEPLOY_AI_PROVIDER`, `OPENDEPLOY_AI_MODEL`, `OPENDEPLOY_AI_API_KEY`, and `OPENDEPLOY_AI_BASE_URL`.
4. THE OpenDeploy SHALL NOT store the AI API key in the Local_Database, send it to the browser, or include it in logs.
5. IF the configured model provider returns an error, THEN THE Deployment_Assistant SHALL show a message naming the provider and stating that the request failed, and SHALL keep the user's message in the conversation.
6. THE Deployment_Assistant SHALL send Salesforce metadata to the model provider only as tool results the model requested, and SHALL NOT include org access tokens, refresh tokens, or SFDX auth URLs in any model request.

### Requirement 13: Deployment assistant uses the CLI

**User Story:** As a developer, I want the AI assistant to work with my real orgs, so that I can prepare and validate deployments by describing them.

#### Acceptance Criteria

1. THE Deployment_Assistant SHALL list environments, find changes, select changes, validate, and deploy through the same Org_Registry, Change_Finder, and Deploy_Runner that the OpenDeploy screens use.
2. THE Deployment_Assistant SHALL refer to Environments by their saved labels and SHALL accept only saved Environments as sources and targets.
3. IF the Local_User asks the Deployment_Assistant to deploy to a Production_Environment, THEN THE Deployment_Assistant SHALL run the Check_Only_Validation, SHALL NOT start the Deploy_Job, and SHALL tell the Local_User to confirm the deployment on the review screen.
4. WHEN a Check_Only_Validation or Deploy_Job started by the Deployment_Assistant reports component errors or test failures, THE Deployment_Assistant SHALL report each one in plain language.
5. THE OpenDeploy SHALL store assistant conversations and messages in the Local_Database through the Storage_Interface.
6. THE OpenDeploy SHALL save assistant replies on the server, and the assistant API SHALL accept only plain-text user messages from the browser.

### Requirement 14: Store real deployment results

**User Story:** As a release manager, I want each deployment's org details and results saved, so that I can review what happened after the fact.

#### Acceptance Criteria

1. THE OpenDeploy SHALL store, with each deployment, the source and target org usernames and the Environment labels at the time the deployment was created.
2. THE OpenDeploy SHALL store each selected Change as its `Type:FullName` identifier together with the details shown when it was selected.
3. THE OpenDeploy SHALL support the deployment statuses draft, queued, running, succeeded, failed, and canceled.
4. THE OpenDeploy SHALL store, with each deployment, the Org_Data_Source it was created under, the Deploy_Job id, the latest Check_Only_Validation job id, the component errors, and the test failures.

### Requirement 15: Manage staging folders

**User Story:** As a developer, I want OpenDeploy to keep its temporary Salesforce project folders tidy and isolated, so that they do not fill my disk or touch my own projects.

#### Acceptance Criteria

1. THE OpenDeploy SHALL create every Staging_Project inside the `staging` folder of the Data_Directory.
2. THE OpenDeploy SHALL name each Staging_Project folder only from a deployment id or a generated UUID.
3. IF a resolved Staging_Project path is outside the `staging` folder of the Data_Directory, THEN THE OpenDeploy SHALL refuse to create, write, or delete it.
4. WHEN a source and target comparison finishes, THE OpenDeploy SHALL delete the Staging_Project folder used for that comparison.
5. WHEN the OpenDeploy server starts, THE OpenDeploy SHALL delete Staging_Project folders older than 24 hours that belong to no running deployment.

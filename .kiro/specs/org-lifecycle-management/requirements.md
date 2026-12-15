# Requirements Document

## Introduction

Today a developer must leave OpenDeploy and use the terminal to authorize an org (`sf org login web`), and OpenDeploy has no way to create or remove the orgs that features are built and tested in. This feature moves the org lifecycle into OpenDeploy:

- **Connect an org with a button.** OpenDeploy runs `sf org login web` for the Local_User, which opens the Salesforce login page in the system browser, and picks up the new org when login finishes.
- **Dev Hub and scratch orgs.** The Local_User designates one Dev Hub enabled org as the Designated_Dev_Hub. OpenDeploy shows its scratch org quota (active and daily), lists its scratch orgs, creates new ones from a definition file, and deletes or cleans up old ones.
- **Build and test a feature in a scratch org.** The Local_User pushes a Local_Project's source into a scratch org, pulls changes made in the org back, and runs Apex tests there. A new scratch org can also be saved as an Environment and used as a normal deployment target.
- **Sandboxes.** From a production org, the Local_User creates a sandbox of a chosen license type, follows its copy progress, and has it authorized automatically when it is ready. Existing sandboxes can be refreshed or deleted.
- **Agent access.** The Deployment_Assistant and MCP Agents can read the Dev Hub quota, list, create, and delete scratch orgs, push source, and run tests, under the existing Agent_Access_Levels.

This feature builds on the `salesforce-cli-integration`, `local-projects-and-version-control`, and `mcp-server` specs.

Scope decisions:
- This feature replaces the earlier scope decision in `salesforce-cli-integration` that org authorization stays in the terminal. The `sf org login web` command shown for unavailable Environments (Requirement 6.8 of that spec) stays, next to a new Reconnect button.
- Only browser-based web login is in scope. JWT login, device login, SFDX auth URL import, and logging out of orgs are out of scope.
- Enabling Dev Hub in an org, scratch org shapes and snapshots, and second-generation packaging are out of scope.
- Salesforce does not expose remaining sandbox license counts through the CLI or API, so OpenDeploy shows existing sandboxes but not the number of licenses left. A creation that exceeds the licenses fails with the Salesforce error.
- Org login, Dev Hub designation, and sandbox creation, refresh, and deletion are available only on the OpenDeploy screens, never to Agents. Org login needs a browser on the Local_User's machine, and the sandbox operations act on a production org.
- Bulk data migration between orgs is a separate spec (`bulk-data-migration`).

## Glossary

Terms defined in the `salesforce-cli-integration` requirements (OpenDeploy, Local_User, Local_Database, Storage_Interface, CLI_Runner, Org_Registry, Deploy_Runner, Deployment_Assistant, Salesforce_CLI, Authorized_Org, Environment, Production_Environment, Source_Tracking, Org_Data_Source, Final_Status), the `local-projects-and-version-control` requirements (Local_Project, Project_Root, Package_Directory), and the `mcp-server` requirements (MCP_Server, Agent, Agent_Access, Agent_Access_Level, Effective_Access_Level, Agent_Activity_Log, Idempotency_Key, Error_Code, Job_Monitor, Monitor_Lease, Project_Lock) keep their meaning here.

- **Org_Lifecycle_Manager**: The OpenDeploy server module that runs org logins, reads Dev Hub limits, and creates, tracks, refreshes, and deletes scratch orgs and sandboxes through the CLI_Runner.
- **Orgs_Screen**: The OpenDeploy screen with three sections: Connected orgs, Scratch orgs, and Sandboxes.
- **Login_Request**: One run of `sf org login web` started from OpenDeploy, from the moment the browser opens until the login succeeds, fails, times out, or is canceled.
- **Login_Type**: The kind of login page a Login_Request opens: Production (`https://login.salesforce.com`), Sandbox (`https://test.salesforce.com`), or Custom domain (a My Domain URL the Local_User enters).
- **Org_Alias**: A local name for an Authorized_Org, 1 to 80 characters long, made of letters, digits, underscores, periods, and hyphens, and starting with a letter or digit.
- **Dev_Hub**: An Authorized_Org that the Salesforce_CLI reports as Dev Hub enabled (`isDevHub`).
- **Designated_Dev_Hub**: The one Dev_Hub that the Local_User chose in OpenDeploy for creating and listing scratch orgs.
- **Scratch_Org**: A temporary Salesforce org created from a Dev_Hub, which expires after a set number of days.
- **Managed_Scratch_Org**: A Scratch_Org that OpenDeploy created, recorded in the Local_Database with its username, org id, Dev_Hub, and expiration date.
- **Scratch_Org_Quota**: The `ActiveScratchOrgs` and `DailyScratchOrgs` limits of the Designated_Dev_Hub, each with its maximum and remaining count, as reported by `sf org list limits`.
- **Scratch_Org_Definition**: The JSON file passed to `sf org create scratch` that sets the scratch org edition, features, and settings.
- **Default_Definition**: The Scratch_Org_Definition that ships with OpenDeploy, which requests a Developer edition org with no extra features.
- **Scratch_Org_Duration**: The number of days, from 1 to 30, after which a new Scratch_Org expires.
- **Scratch_Push**: An operation that deploys a Local_Project's source to a Scratch_Org with `sf project deploy start`, run in the Project_Root so that Source_Tracking sends only the changed source.
- **Scratch_Pull**: An operation that retrieves the changes made in a Scratch_Org into a Local_Project with `sf project retrieve start`, run in the Project_Root.
- **Source_Conflict**: A component that changed both in the Local_Project and in the Scratch_Org since the last Scratch_Push or Scratch_Pull, as reported by the Salesforce_CLI.
- **Test_Run**: An asynchronous Apex test run started with `sf apex run test` and identified by the test run id that the Salesforce_CLI returns.
- **Production_Org**: An Authorized_Org that the Salesforce_CLI reports as neither a sandbox nor a scratch org, whether or not it is saved as an Environment.
- **Sandbox**: A copy of a Production_Org, created and refreshed from that Production_Org.
- **Sandbox_Name**: The name of a Sandbox, 1 to 10 letters and digits, starting with a letter, unique within its Production_Org.
- **Sandbox_License_Type**: The kind of Sandbox to create: Developer, Developer Pro, Partial, or Full.
- **Org_Operation**: A stored record of one long-running org action started from OpenDeploy: a scratch org creation, a scratch org deletion, a Scratch_Push, a Scratch_Pull, a Test_Run, a Sandbox creation, a Sandbox refresh, or a Sandbox deletion.
- **Active_Org_Operation**: An Org_Operation whose status is pending or running.

## Requirements

### Requirement 1: Connect an org with a button

**User Story:** As a developer, I want to authorize a Salesforce org by clicking a button, so that I do not have to switch to the terminal to add an org.

#### Acceptance Criteria

1. THE Orgs_Screen SHALL show a "Connect org" button in the Connected orgs section.
2. WHEN the Local_User clicks "Connect org", THE OpenDeploy SHALL ask for a Login_Type and an Org_Alias.
3. WHEN the Local_User submits a valid Login_Type and Org_Alias, THE Org_Lifecycle_Manager SHALL start a Login_Request by running `sf org login web` with the alias and the instance URL of the Login_Type.
4. WHEN a Login_Request starts, THE Org_Lifecycle_Manager SHALL let the Salesforce_CLI open the Salesforce login page in the Local_User's default browser.
5. IF the Local_User enters an Org_Alias that does not follow the Org_Alias rules or equals the alias of another Authorized_Org, THEN THE OpenDeploy SHALL reject the alias and explain the rule that was broken.
6. IF the Local_User enters a Custom domain URL that does not use `https`, contains a user name, password, query, or fragment, or has a host that does not end in `.salesforce.com`, `.force.com`, or `.salesforce.mil`, THEN THE OpenDeploy SHALL reject the URL and explain the rule that was broken.
7. WHILE a Login_Request is waiting, THE OpenDeploy SHALL show that it is waiting for the browser login and show a Cancel button.
8. WHEN the Local_User clicks Cancel on a waiting Login_Request, THE Org_Lifecycle_Manager SHALL stop the `sf org login web` process and mark the Login_Request as canceled.
9. IF a Login_Request does not finish within 5 minutes, THEN THE Org_Lifecycle_Manager SHALL stop the `sf org login web` process and report that the login timed out.
10. IF a Login_Request is already waiting, THEN THE Org_Lifecycle_Manager SHALL refuse to start another Login_Request and state the alias of the one that is waiting.
11. WHEN a Login_Request succeeds, THE Org_Registry SHALL read `sf org list` again without using its cache.
12. WHEN a Login_Request succeeds, THE OpenDeploy SHALL show the new Authorized_Org with its alias, username, and org type, and offer to save it as an Environment.
13. WHEN a Login_Request succeeds for an org that is a Dev_Hub, THE OpenDeploy SHALL offer to make it the Designated_Dev_Hub.
14. IF a Login_Request fails, THEN THE OpenDeploy SHALL show the error message that the Salesforce_CLI reported.
15. THE Org_Lifecycle_Manager SHALL NOT store, log, or send to the browser any access token, refresh token, or SFDX auth URL produced by a Login_Request.

### Requirement 2: Reconnect an unavailable org

**User Story:** As a developer, I want to reconnect an org whose login expired with one click, so that I can keep using its Environment without typing a command.

#### Acceptance Criteria

1. WHILE an Environment is unavailable because its org is not authorized or not connected, THE OpenDeploy SHALL show a Reconnect button next to the `sf org login web` command for that Environment.
2. WHEN the Local_User clicks Reconnect, THE Org_Lifecycle_Manager SHALL start a Login_Request with the Environment's alias, or its username when it has no alias.
3. WHEN the Local_User clicks Reconnect for an Environment whose org type is sandbox, THE Org_Lifecycle_Manager SHALL start the Login_Request with the Sandbox Login_Type.
4. WHEN the Local_User clicks Reconnect for an Environment whose org type is production, THE Org_Lifecycle_Manager SHALL start the Login_Request with the Production Login_Type.
5. WHEN the Local_User clicks Reconnect for an Environment that has a stored instance URL, THE Org_Lifecycle_Manager SHALL start the Login_Request with that instance URL as a Custom domain.
6. IF a reconnect Login_Request succeeds with an org whose username differs from the Environment's username, THEN THE OpenDeploy SHALL keep the Environment unavailable and state that a different org was authorized.

### Requirement 3: Designate a Dev Hub

**User Story:** As a developer, I want to mark one of my orgs as the Dev Hub, so that OpenDeploy knows where to create scratch orgs.

#### Acceptance Criteria

1. THE Org_Registry SHALL report, for each Authorized_Org, whether the Salesforce_CLI reports it as a Dev_Hub.
2. THE Orgs_Screen SHALL mark each Dev_Hub in the Connected orgs section and show a "Use as Dev Hub" action for it.
3. WHEN the Local_User chooses "Use as Dev Hub" for a Dev_Hub, THE OpenDeploy SHALL store that org's username as the Designated_Dev_Hub in the Local_Database, replacing any previous Designated_Dev_Hub.
4. IF the Local_User asks to designate an Authorized_Org that is not a Dev_Hub, THEN THE OpenDeploy SHALL reject it and state that Dev Hub must be enabled in that org's Setup.
5. THE OpenDeploy SHALL NOT change the Salesforce_CLI's `target-dev-hub` configuration.
6. WHEN the Local_User clears the Designated_Dev_Hub, THE OpenDeploy SHALL remove the designation and keep the stored Managed_Scratch_Org records.
7. IF the Designated_Dev_Hub no longer appears in `sf org list` or its connection status is not `Connected`, THEN THE OpenDeploy SHALL mark the Designated_Dev_Hub as unavailable and show the Reconnect button.
8. WHILE no Designated_Dev_Hub is set, THE Orgs_Screen SHALL show, in the Scratch orgs section, a message asking the Local_User to choose a Dev_Hub and SHALL disable scratch org creation.
9. WHILE the Designated_Dev_Hub is unavailable, THE Orgs_Screen SHALL disable scratch org creation and deletion.

### Requirement 4: Show the scratch org quota

**User Story:** As a developer, I want to see how many scratch orgs my Dev Hub still allows, so that I know whether I can create another one.

#### Acceptance Criteria

1. WHEN the Local_User opens the Scratch orgs section with an available Designated_Dev_Hub, THE Org_Lifecycle_Manager SHALL read the Scratch_Org_Quota with `sf org list limits` for the Designated_Dev_Hub.
2. THE Orgs_Screen SHALL show, for both the active and the daily limit, the maximum, the number used, and the number remaining.
3. WHEN the Scratch_Org_Quota is requested again within 60 seconds without a refresh, THE Org_Lifecycle_Manager SHALL return the earlier result without starting a Salesforce_CLI process.
4. WHEN the Local_User asks to refresh the Scratch_Org_Quota, THE Org_Lifecycle_Manager SHALL read the limits again instead of reusing the earlier result.
5. WHEN a scratch org creation or deletion reaches a Final_Status, THE Org_Lifecycle_Manager SHALL discard the stored Scratch_Org_Quota result.
6. IF the remaining active or daily count is 0, THEN THE Orgs_Screen SHALL disable scratch org creation and state which limit was reached.
7. IF the Scratch_Org_Quota cannot be read, THEN THE Orgs_Screen SHALL show the error message that the Salesforce_CLI reported and still show the scratch org list.

### Requirement 5: List scratch orgs

**User Story:** As a developer, I want to see all scratch orgs of my Dev Hub with their expiry dates, so that I can tell which ones I still need.

#### Acceptance Criteria

1. WHEN the Local_User opens the Scratch orgs section with an available Designated_Dev_Hub, THE Org_Lifecycle_Manager SHALL list the Designated_Dev_Hub's `ActiveScratchOrg` records with `sf data query`.
2. THE Orgs_Screen SHALL show, for each listed Scratch_Org, its username, org id, edition, creator, creation date, expiration date, and local alias when it has one.
3. THE Orgs_Screen SHALL show, for each listed Scratch_Org, whether it is authorized in the Salesforce_CLI, whether it is a Managed_Scratch_Org, and whether it is saved as an Environment.
4. WHILE a listed Scratch_Org expires within 24 hours, THE Orgs_Screen SHALL mark it as expiring soon.
5. WHEN `sf org list` reports a Scratch_Org as expired or deleted, THE Orgs_Screen SHALL show it as expired in the Scratch orgs section.
6. WHEN the Local_User clicks "Open" for a Scratch_Org that is authorized in the Salesforce_CLI, THE Org_Lifecycle_Manager SHALL run `sf org open` for that org so that the Salesforce_CLI opens the org in the Local_User's default browser.
7. THE Org_Lifecycle_Manager SHALL NOT send to the browser any org login URL that contains a session id.

### Requirement 6: Create a scratch org

**User Story:** As a developer, I want to create a scratch org from OpenDeploy, so that I have a clean org to build and test a feature in.

#### Acceptance Criteria

1. WHEN the Local_User clicks "Create scratch org", THE OpenDeploy SHALL ask for an Org_Alias, a Scratch_Org_Definition, a Scratch_Org_Duration, whether to save the org as an Environment with a label, and an optional Local_Project to push after creation.
2. THE OpenDeploy SHALL offer as the Scratch_Org_Definition either the Default_Definition or a JSON file inside a registered Local_Project's Project_Root.
3. WHEN the Local_User chooses a Local_Project, THE OpenDeploy SHALL preselect its `config/project-scratch-def.json` file as the Scratch_Org_Definition when that file exists.
4. THE OpenDeploy SHALL use a Scratch_Org_Duration of 7 days unless the Local_User sets a different value.
5. IF the Local_User sets a Scratch_Org_Duration outside 1 to 30 days, THEN THE OpenDeploy SHALL reject the value and explain the allowed range.
6. IF the chosen Scratch_Org_Definition file resolves to a path outside its Local_Project's Project_Root, THEN THE OpenDeploy SHALL reject the file.
7. IF the chosen Scratch_Org_Definition file is not valid JSON or has no `edition` value, THEN THE OpenDeploy SHALL reject the file and explain what is missing.
8. IF the Local_User asks to save the new org as an Environment with a label that breaks the Environment label rules, THEN THE OpenDeploy SHALL reject the label before starting the creation.
9. IF the remaining active or daily Scratch_Org_Quota is 0, THEN THE Org_Lifecycle_Manager SHALL refuse to start the creation and state which limit was reached.
10. WHEN the Local_User submits valid creation details, THE Org_Lifecycle_Manager SHALL start the creation with `sf org create scratch --async` against the Designated_Dev_Hub and store an Org_Operation with the job id the Salesforce_CLI returns.
11. WHILE a scratch org creation is running, THE Org_Lifecycle_Manager SHALL read the creation's `ScratchOrgInfo` record from the Designated_Dev_Hub no more often than once every 10 seconds.
12. WHEN the creation's `ScratchOrgInfo` status becomes Active, THE Org_Lifecycle_Manager SHALL complete the creation with `sf org resume scratch`, which authorizes the new org in the Salesforce_CLI.
13. WHEN a scratch org creation succeeds, THE Org_Lifecycle_Manager SHALL store a Managed_Scratch_Org with the new org's username, org id, Designated_Dev_Hub username, and expiration date.
14. WHEN a scratch org creation succeeds and the Local_User asked to save it as an Environment, THE Org_Registry SHALL save the new org as an Environment with the given label.
15. WHEN a scratch org creation succeeds and the Local_User chose a Local_Project to push, THE Org_Lifecycle_Manager SHALL start a Scratch_Push of that Local_Project to the new org.
16. IF a scratch org creation fails, THEN THE Org_Lifecycle_Manager SHALL set the Org_Operation status to failed with the error message that the Salesforce_CLI reported.

### Requirement 7: Delete and clean up scratch orgs

**User Story:** As a developer, I want to delete scratch orgs I no longer need and clear out expired ones, so that I free up quota and keep my org list tidy.

#### Acceptance Criteria

1. WHEN the Local_User clicks Delete for one or more Scratch_Orgs, THE OpenDeploy SHALL ask for confirmation and list the alias and username of each org to be deleted.
2. WHEN the Local_User confirms the deletion of a Scratch_Org that is authorized in the Salesforce_CLI, THE Org_Lifecycle_Manager SHALL run `sf org delete scratch --no-prompt` for that org.
3. WHEN the Local_User confirms the deletion of a Scratch_Org that is not authorized in the Salesforce_CLI, THE Org_Lifecycle_Manager SHALL delete that org's `ActiveScratchOrg` record in the Designated_Dev_Hub with `sf data delete record`.
4. WHEN the Local_User confirms the deletion of several Scratch_Orgs, THE Org_Lifecycle_Manager SHALL delete each one separately and report the result for each org.
5. IF a deployment, Scratch_Push, Scratch_Pull, or Test_Run that uses a Scratch_Org is running, THEN THE Org_Lifecycle_Manager SHALL refuse to delete that Scratch_Org and name the running operation.
6. WHEN a Scratch_Org is deleted, THE Org_Registry SHALL remove the Environment saved for that org, keeping the existing deployments that reference it.
7. WHEN a Scratch_Org is deleted, THE OpenDeploy SHALL mark its Managed_Scratch_Org record as deleted.
8. WHEN the Local_User clicks "Clean up expired", THE Org_Lifecycle_Manager SHALL run `sf org list --clean --no-prompt` to remove the local authorizations of expired and deleted Scratch_Orgs.
9. WHEN a "Clean up expired" run finishes, THE Org_Registry SHALL remove the Environments of the Scratch_Orgs whose authorizations were removed, and THE OpenDeploy SHALL report how many orgs were cleaned up.
10. IF a Scratch_Org deletion fails, THEN THE OpenDeploy SHALL show the error message that the Salesforce_CLI reported and keep the org's Environment and Managed_Scratch_Org record unchanged.

### Requirement 8: Push and pull source between a Local_Project and a scratch org

**User Story:** As a developer, I want to push my project's source into a scratch org and pull back what I changed in the org, so that I can build my feature there.

#### Acceptance Criteria

1. THE OpenDeploy SHALL offer Scratch_Push and Scratch_Pull only for orgs that the Salesforce_CLI reports as scratch orgs.
2. WHEN the Local_User starts a Scratch_Push of a Local_Project to a Scratch_Org, THE Org_Lifecycle_Manager SHALL run `sf project deploy start` with the Project_Root as the working directory and the Scratch_Org as the target org.
3. WHEN a Scratch_Push finishes, THE OpenDeploy SHALL show the deployed components and, for each component error, the component, file name, line number, and problem text.
4. WHEN the Local_User starts a Scratch_Pull from a Scratch_Org into a Local_Project, THE Org_Lifecycle_Manager SHALL run `sf project retrieve start` with the Project_Root as the working directory and the Scratch_Org as the target org.
5. WHEN a Scratch_Pull finishes, THE OpenDeploy SHALL show each retrieved file with its path relative to the Project_Root.
6. IF the Salesforce_CLI reports Source_Conflicts for a Scratch_Push or Scratch_Pull, THEN THE OpenDeploy SHALL list the conflicting components and offer to run the operation again with the CLI's ignore-conflicts flag.
7. WHEN the Local_User confirms a rerun that ignores Source_Conflicts, THE Org_Lifecycle_Manager SHALL run the same Scratch_Push or Scratch_Pull with `--ignore-conflicts`.
8. IF a Project_Lock is held for the Local_Project, THEN THE Org_Lifecycle_Manager SHALL refuse to start a Scratch_Push or Scratch_Pull for it and state which operation holds the lock.
9. WHILE a Scratch_Push or Scratch_Pull runs, THE Org_Lifecycle_Manager SHALL hold a Project_Lock for the Local_Project.

### Requirement 9: Run Apex tests in a scratch org or sandbox

**User Story:** As a developer, I want to run Apex tests in my scratch org or sandbox from OpenDeploy, so that I can check my feature before deploying it further.

#### Acceptance Criteria

1. THE OpenDeploy SHALL offer a Test_Run only for orgs that the Salesforce_CLI reports as scratch orgs or sandboxes.
2. WHEN the Local_User starts a Test_Run, THE OpenDeploy SHALL ask for either the RunLocalTests test level or a list of Apex test class names.
3. IF a given Apex test class name is not 1 to 255 characters made of letters, digits, and underscores, starting with a letter, THEN THE OpenDeploy SHALL reject it.
4. WHEN the Local_User submits a valid Test_Run, THE Org_Lifecycle_Manager SHALL start it with `sf apex run test` without waiting and store an Org_Operation with the test run id.
5. WHILE a Test_Run is running, THE Org_Lifecycle_Manager SHALL read its progress from the org's `ApexTestRunResult` record no more often than once every 5 seconds.
6. WHEN a Test_Run finishes, THE Org_Lifecycle_Manager SHALL read its results with `sf apex get test`.
7. WHEN a Test_Run finishes, THE OpenDeploy SHALL show the number of tests passed, failed, and skipped, and the overall code coverage percentage.
8. WHEN a Test_Run reports test failures, THE OpenDeploy SHALL show each failure with its test class, test method, message, and stack trace.

### Requirement 10: Create a sandbox

**User Story:** As a release manager, I want to create a sandbox from OpenDeploy and have it connected when it is ready, so that I do not have to do it in Setup and log in afterwards.

#### Acceptance Criteria

1. WHEN the Local_User opens the Sandboxes section for a connected Production_Org, THE Org_Lifecycle_Manager SHALL list that org's existing Sandboxes from the Tooling API `SandboxInfo` records with their Sandbox_Name, Sandbox_License_Type, and description.
2. THE Orgs_Screen SHALL show, for each listed Sandbox, its latest status and copy progress from the Tooling API `SandboxProcess` records.
3. WHEN the Local_User clicks "Create sandbox", THE OpenDeploy SHALL ask for a Sandbox_Name, a Sandbox_License_Type, an optional description, an optional Org_Alias, an optional existing Sandbox to clone, and whether to save the Sandbox as an Environment with a label.
4. IF the Local_User enters a Sandbox_Name that does not follow the Sandbox_Name rules or matches an existing Sandbox of the same Production_Org ignoring case, THEN THE OpenDeploy SHALL reject the name and explain the rule that was broken.
5. WHEN the Local_User submits valid sandbox details, THE OpenDeploy SHALL ask for confirmation naming the Production_Org, the Sandbox_Name, and the Sandbox_License_Type.
6. WHEN the Local_User confirms the creation, THE Org_Lifecycle_Manager SHALL start it with `sf org create sandbox --async --no-prompt` against the Production_Org and store an Org_Operation with the Sandbox_Name and Production_Org.
7. WHILE a Sandbox creation is running, THE Org_Lifecycle_Manager SHALL read its status and copy progress from `SandboxProcess` no more often than once every 60 seconds.
8. WHEN a Sandbox creation reaches the status Completed, THE Org_Lifecycle_Manager SHALL authorize the new Sandbox in the Salesforce_CLI with `sf org resume sandbox`.
9. WHEN a new Sandbox is authorized and the Local_User asked to save it as an Environment, THE Org_Registry SHALL save it as an Environment with the given label.
10. IF a Sandbox creation fails, THEN THE Org_Lifecycle_Manager SHALL set the Org_Operation status to failed with the error message that Salesforce reported.
11. THE Orgs_Screen SHALL state that the number of remaining sandbox licenses is not available from the Salesforce_CLI.

### Requirement 11: Refresh and delete sandboxes

**User Story:** As a release manager, I want to refresh or delete a sandbox from OpenDeploy, so that I can reset test environments without opening Setup.

#### Acceptance Criteria

1. WHEN the Local_User clicks Refresh for a Sandbox, THE OpenDeploy SHALL warn that all metadata and data in the Sandbox will be replaced and require the Local_User to type the Sandbox_Name.
2. WHEN the typed Sandbox_Name matches and the Local_User confirms the refresh, THE Org_Lifecycle_Manager SHALL start it with `sf org refresh sandbox --async --no-prompt` against the Production_Org and store an Org_Operation.
3. WHILE a Sandbox refresh is running, THE Org_Lifecycle_Manager SHALL read its status and copy progress from `SandboxProcess` no more often than once every 60 seconds.
4. WHEN a Sandbox refresh reaches the status Completed, THE Org_Lifecycle_Manager SHALL authorize the refreshed Sandbox again with `sf org resume sandbox`.
5. WHEN the Local_User clicks Delete for a Sandbox, THE OpenDeploy SHALL warn that the Sandbox and all its data will be deleted and require the Local_User to type the Sandbox_Name.
6. WHEN the typed Sandbox_Name matches and the Local_User confirms the deletion, THE Org_Lifecycle_Manager SHALL run `sf org delete sandbox --no-prompt` for the Sandbox.
7. IF the Sandbox to delete is not authorized in the Salesforce_CLI, THEN THE OpenDeploy SHALL state that the Sandbox must be connected before it can be deleted and show the Reconnect button.
8. WHEN a Sandbox is deleted, THE Org_Registry SHALL remove the Environment saved for that Sandbox, keeping the existing deployments that reference it.
9. IF the typed Sandbox_Name does not exactly match, THEN THE OpenDeploy SHALL not start the refresh or deletion.
10. IF a deployment, Test_Run, or Active_Org_Operation uses a Sandbox, THEN THE Org_Lifecycle_Manager SHALL refuse to refresh or delete that Sandbox and name the running operation.
11. IF Salesforce rejects a Sandbox refresh or deletion, THEN THE OpenDeploy SHALL show the error message that Salesforce reported.

### Requirement 12: Track org operations

**User Story:** As a developer, I want long-running org actions to keep going and stay visible even if I close the page or restart OpenDeploy, so that I never lose track of a scratch org or sandbox being created.

#### Acceptance Criteria

1. THE OpenDeploy SHALL store each Org_Operation in the Local_Database with its kind, target org, Designated_Dev_Hub or Production_Org, parameters, status, job id or Sandbox_Name, start time, finish time, and error message.
2. THE OpenDeploy SHALL support the Org_Operation statuses pending, running, succeeded, failed, and canceled.
3. THE Orgs_Screen SHALL list Org_Operations with the most recently started first.
4. IF an Active_Org_Operation already uses the same target org or Sandbox_Name, THEN THE Org_Lifecycle_Manager SHALL refuse to start another Org_Operation for it and name the running one.
5. IF the OpenDeploy server restarts while a scratch org creation, Test_Run, Sandbox creation, or Sandbox refresh is running, THEN THE Org_Lifecycle_Manager SHALL continue tracking it from the job id, test run id, or Sandbox_Name stored in the Local_Database.
6. THE Org_Lifecycle_Manager SHALL check the status of running Org_Operations only from the process that holds the Monitor_Lease.
7. WHEN an Org_Operation reaches a Final_Status, THE OpenDeploy SHALL store the finish time.
8. IF the OpenDeploy server restarts while a Scratch_Push, Scratch_Pull, scratch org deletion, or Sandbox deletion is running, THEN THE Org_Lifecycle_Manager SHALL set that Org_Operation's status to failed and state that it was interrupted and can be run again.

### Requirement 13: Agent access to scratch orgs

**User Story:** As a developer who codes with an AI agent, I want my agent to create a scratch org, push my feature, run tests, and delete the org afterwards, so that it can test its own work without touching shared orgs.

#### Acceptance Criteria

1. THE MCP_Server and the Deployment_Assistant SHALL offer tools to read the Designated_Dev_Hub and its Scratch_Org_Quota, list Scratch_Orgs, create a Scratch_Org, delete a Managed_Scratch_Org, run a Scratch_Push, and start and read a Test_Run.
2. THE Org_Lifecycle_Manager SHALL run each Agent scratch org tool through the same operations that the Orgs_Screen uses.
3. IF the Designated_Dev_Hub is not saved as an Environment, THEN THE MCP_Server SHALL reject Agent scratch org tool calls with an Error_Code stating that the Dev Hub must be saved as an Environment.
4. THE MCP_Server SHALL allow the read tools only when the Designated_Dev_Hub Environment's Agent_Access_Level is `read-only` or higher.
5. THE MCP_Server SHALL allow creating or deleting a Scratch_Org only when the Designated_Dev_Hub Environment's Agent_Access_Level is `non-production` or higher, without an approval request.
6. THE MCP_Server SHALL allow an Agent to delete, push to, or run tests in only Managed_Scratch_Orgs.
7. THE MCP_Server SHALL allow a Scratch_Push only when the Effective_Access_Level of the Local_Project, the Designated_Dev_Hub Environment, and the Scratch_Org's Environment when it has one is `non-production` or higher.
8. WHEN an Agent creates a Scratch_Org with an Idempotency_Key that it used before for a creation, THE MCP_Server SHALL return the earlier Org_Operation instead of starting another creation.
9. THE MCP_Server and the Deployment_Assistant SHALL NOT offer tools for org login, Dev Hub designation, or Sandbox creation, refresh, or deletion.
10. THE MCP_Server SHALL record each scratch org tool call in the Agent_Activity_Log.

### Requirement 14: Run org lifecycle commands safely

**User Story:** As a developer, I want the new org commands to follow the same safety rules as the existing ones, so that using these screens cannot run unintended commands.

#### Acceptance Criteria

1. THE Org_Lifecycle_Manager SHALL run every Salesforce_CLI command of this feature through the CLI_Runner.
2. THE Org_Lifecycle_Manager SHALL accept an Org_Alias, Sandbox_Name, Apex test class name, or Custom domain URL as a command argument only after it passes the validation rules in this document.
3. THE Org_Lifecycle_Manager SHALL accept an existing org as a command argument only when it equals the username or alias of an Authorized_Org returned by the most recent `sf org list`.
4. THE Org_Lifecycle_Manager SHALL accept a Salesforce record id as a command argument only when it is 15 or 18 letters and digits.
5. THE Org_Lifecycle_Manager SHALL pass a Scratch_Org_Definition to the Salesforce_CLI only as a file path inside a Local_Project's Project_Root or inside OpenDeploy's own Default_Definition location.
6. THE Org_Lifecycle_Manager SHALL set a timeout for each command of this feature and report a timeout through the CLI_Runner's timeout error.

### Requirement 15: Sample mode

**User Story:** As a developer, I want to try the org lifecycle screens with sample data, so that I can explore them and run tests without a Dev Hub or production org.

#### Acceptance Criteria

1. WHERE the Org_Data_Source is `sample`, THE Org_Lifecycle_Manager SHALL simulate org login, Dev Hub designation, Scratch_Org_Quota, scratch org creation and deletion, Scratch_Push, Scratch_Pull, Test_Runs, and Sandbox creation, refresh, and deletion without starting a Salesforce_CLI process.
2. WHERE the Org_Data_Source is `sample`, THE Org_Lifecycle_Manager SHALL decrease the simulated remaining Scratch_Org_Quota by one for each simulated scratch org creation.
3. WHERE the Org_Data_Source is `sample`, THE Org_Lifecycle_Manager SHALL store Org_Operations and Managed_Scratch_Orgs with the `sample` mode and list only records of the current mode.

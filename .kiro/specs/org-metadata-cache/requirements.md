# Requirements Document

## Introduction

Several OpenDeployer screens read details about Salesforce orgs through the Salesforce CLI every time they load. Most of these details change rarely: the list of authorized orgs, the objects in an org, an object's fields, installed namespaces, whether an org has source tracking, and Dev Hub and sandbox lists. The results are kept only in memory for between 30 seconds and 10 minutes, so every restart or expiry runs the commands again.

The worst case is the object picker on the Data_Migration_Screen. It runs one `sf sobject describe` per object to learn whether each object can be queried and created, about 1,300 commands for a production org, three at a time. That takes 15 to 20 minutes per org, holds every CLI slot, and makes other screens' commands time out. Meanwhile the dashboard shows "Could not load environments" while it retries in the background without saying so, and then shows the data when a retry succeeds.

This feature stores org details in the Local_Database, shows the stored copy immediately with when it was read, adds Refresh controls, replaces the per-object describe fan-out with one call, keeps quick screen reads from waiting behind long batches, and shows stored data and retry status instead of a bare error.

## Glossary

- **OpenDeployer**: the local web app, its MCP server, and the desktop app, sharing one Local_Database.
- **Local_Database**: OpenDeployer's SQLite database in the Data_Directory.
- **CLI_Runner**: the module that runs Salesforce CLI (`sf`) commands with a concurrency limit and a timeout.
- **Org_Detail**: a piece of information read from an org or from the Salesforce CLI that OpenDeployer reuses across requests. The kinds are Org_List, Object_List, Object_Describe, Namespace_Context, Tracking_Support, Change_Listing, Dev_Hub_Quota, Scratch_Org_List, and Sandbox_List.
- **Org_List**: the authorized orgs reported by `sf org list`.
- **Object_List**: an org's objects with name, label, custom flag, queryable flag, and createable flag.
- **Object_Describe**: one object's field describe in one org.
- **Namespace_Context**: an org's own namespace and its installed package namespaces.
- **Tracking_Support**: whether an org supports source tracking queries.
- **Change_Listing**: the list of recently changed components in an org, shown when selecting changes.
- **Dev_Hub_Quota**: the Designated_Dev_Hub's scratch org limits.
- **Scratch_Org_List**: the scratch orgs of the Designated_Dev_Hub.
- **Sandbox_List**: the sandboxes of a production org.
- **Detail_Store**: the part of the Local_Database that holds Org_Details.
- **Stored_Copy**: the most recent Org_Detail of one kind and key saved in the Detail_Store, with the time it was read.
- **Read_Time**: the time a Stored_Copy was read from the org or the CLI.
- **Freshness_Limit**: how old a Stored_Copy of one kind may be before OpenDeployer reads it again on its own.
- **Refresh**: a read requested by the Local_User or an agent that replaces a Stored_Copy regardless of its age.
- **Background_Refresh**: a read OpenDeployer starts on its own because a Stored_Copy is older than its Freshness_Limit, while the Stored_Copy is still shown.
- **Interactive_Command**: a CLI command whose result a screen or tool call is waiting for and that is expected to finish within the CLI_Runner's short timeouts, such as `sf org list` or a single describe.
- **Batch_Command**: a CLI command that is part of a long or many-command operation, such as data exports and loads, deployments, retrieves, and metadata listings across many types.
- **Data_Directory**: the folder that holds the Local_Database, `~/.opendeploy` unless `OPENDEPLOY_DATA_DIR` is set.
- **Designated_Dev_Hub**: the Dev Hub org chosen on the Orgs screen for scratch orgs.
- **Migration_Run, Dry_Run, Retry_Run, Data_Comparison**: the data migration runs and comparisons defined in the bulk-data-migration spec.
- **Data_Migration_Screen**: the `/data` screen.
- **Dashboard**: the `/dashboard` screen with the pipeline and deployment list.
- **Local_User**: the person using OpenDeployer.

## Requirements

### Requirement 1: Store org details in the Local_Database

**User Story:** As a Local_User, I want org details kept between restarts, so that screens open without waiting for the Salesforce CLI.

#### Acceptance Criteria

1. WHEN OpenDeployer reads an Org_Detail successfully, THE Detail_Store SHALL save it as the Stored_Copy for its kind and key with its Read_Time.
2. THE Detail_Store SHALL key Org_List by mode, Object_List, Namespace_Context, Tracking_Support, Dev_Hub_Quota, Scratch_Org_List, and Sandbox_List by mode and org username, Object_Describe by mode, org username, and object name, and Change_Listing by mode, org username, and change window in days.
3. WHEN a read of an Org_Detail fails, THE Detail_Store SHALL keep the existing Stored_Copy unchanged.
4. THE Detail_Store SHALL keep Stored_Copies across restarts of the web app, the MCP server, and the desktop app.
5. THE Detail_Store SHALL be shared by the web app and the MCP server through the Local_Database.
6. THE Detail_Store SHALL never store record values, access tokens, or passwords.
7. WHEN an org is no longer in the Org_List, THE Detail_Store SHALL delete that org's Stored_Copies at the next successful Org_List read.
8. WHILE OpenDeployer runs in sample mode, THE Detail_Store SHALL keep sample-mode Stored_Copies separate from cli-mode Stored_Copies.

### Requirement 2: Serve stored details first

**User Story:** As a Local_User, I want a screen to show the last known details immediately, so that I am not blocked by a slow or busy CLI.

#### Acceptance Criteria

1. WHEN a screen or tool requests an Org_Detail and a Stored_Copy exists that is younger than its Freshness_Limit, THE OpenDeployer SHALL return the Stored_Copy without running a CLI command.
2. WHEN a screen or tool requests an Org_Detail and the Stored_Copy is older than its Freshness_Limit, THE OpenDeployer SHALL return the Stored_Copy and start a Background_Refresh.
3. WHEN a screen or tool requests an Org_Detail and no Stored_Copy exists, THE OpenDeployer SHALL read it from the org and return the result.
4. THE OpenDeployer SHALL return the Read_Time with every Org_Detail it returns.
5. THE OpenDeployer SHALL use these Freshness_Limits: Org_List 5 minutes, Object_List 24 hours, Object_Describe 24 hours, Namespace_Context 24 hours, Tracking_Support 7 days, Change_Listing 5 minutes, Dev_Hub_Quota 5 minutes, Scratch_Org_List 5 minutes, and Sandbox_List 15 minutes.
6. WHILE a Background_Refresh or Refresh of one kind and key is running, THE OpenDeployer SHALL not start another read of the same kind and key, and SHALL give later requests the result of the running read.
7. WHEN a Background_Refresh finishes, THE OpenDeployer SHALL replace the Stored_Copy so the next request returns the new result.

### Requirement 3: Refresh controls

**User Story:** As a Local_User, I want Refresh buttons where org details are shown, so that I can see changes I just made in an org.

#### Acceptance Criteria

1. THE Data_Migration_Screen plan editor SHALL show a Refresh control for the offered objects of the plan's source and target orgs, with the older Read_Time of the two.
2. THE Data_Migration_Screen plan editor SHALL show a Refresh control on each object card that reads that object's Object_Describe again in both orgs.
3. THE Dashboard, the environment settings screen, and the new-deployment dialog SHALL each show a Refresh control for the Org_List with its Read_Time.
4. THE change selection screen SHALL show a Refresh control for the Change_Listing with its Read_Time.
5. THE Orgs screen SHALL show a Refresh control for the Dev_Hub_Quota, the Scratch_Org_List, and the Sandbox_List, each with its Read_Time.
6. WHEN the Local_User activates a Refresh control, THE OpenDeployer SHALL perform a Refresh of that Org_Detail and show the new result and Read_Time.
7. WHILE a Refresh is running, THE screen SHALL show that it is refreshing and keep showing the Stored_Copy.
8. IF a Refresh fails, THEN THE screen SHALL keep showing the Stored_Copy and show the failure message next to the Refresh control.
9. THE OpenDeployer SHALL show each Read_Time as a relative time, such as "Read 3 minutes ago", with the exact time available on hover or focus.

### Requirement 4: Read the object list in one call

**User Story:** As a Local_User, I want the Data_Migration_Screen object picker to load in seconds, so that I can build a plan without waiting for every object to be described.

#### Acceptance Criteria

1. WHEN OpenDeployer reads an Object_List in cli mode, THE OpenDeployer SHALL read the name, label, custom flag, queryable flag, and createable flag of every object with one describe-global CLI command per org.
2. THE OpenDeployer SHALL run `sf sobject describe` for an object only when an Object_Describe of that object is needed.
3. THE OpenDeployer SHALL offer the same objects from the one-call Object_List as from per-object describes, given the same org responses.
4. IF the describe-global response cannot be parsed, THEN THE OpenDeployer SHALL report the failure with the CLI's message and keep the existing Stored_Copy.
5. WHEN an Object_Describe is read, THE OpenDeployer SHALL update that object's queryable and createable flags in the Object_List Stored_Copy if they differ.

### Requirement 5: Validate against the org before changes

**User Story:** As a Local_User, I want runs and deployments checked against the org at the time they start, so that stored details never cause a change based on outdated information.

#### Acceptance Criteria

1. WHEN a Migration_Run, Dry_Run, Retry_Run, or Data_Comparison starts its prepare stage, THE OpenDeployer SHALL read the Object_Describes it uses from the orgs instead of from Stored_Copies.
2. WHEN a validation or deployment starts, THE OpenDeployer SHALL read the Org_List from the CLI instead of from the Stored_Copy to check that the source and target orgs are authorized.
3. WHEN a read in criterion 5.1 or 5.2 succeeds, THE Detail_Store SHALL save it as the new Stored_Copy.
4. WHEN a plan is saved, THE OpenDeployer SHALL validate it against Stored_Copies of the Object_Describes that are younger than their Freshness_Limit and read any older ones from the orgs.

### Requirement 6: Keep quick screen reads from waiting behind batches

**User Story:** As a Local_User, I want a page to load while a data migration or a long listing runs, so that one long operation does not freeze the app.

#### Acceptance Criteria

1. THE CLI_Runner SHALL classify every command it runs as an Interactive_Command or a Batch_Command.
2. THE CLI_Runner SHALL reserve at least one of its process slots for Interactive_Commands.
3. WHILE Batch_Commands hold every non-reserved slot, THE CLI_Runner SHALL start a waiting Interactive_Command in a reserved slot.
4. THE CLI_Runner SHALL start an Interactive_Command's timeout when its process starts, not when it starts waiting for a slot.
5. WHEN an Interactive_Command waits more than 30 seconds for a slot, THE CLI_Runner SHALL fail it with a message that the Salesforce CLI is busy, naming the number of commands running.
6. THE CLI_Runner SHALL keep the existing total limit on Salesforce CLI processes running at once.

### Requirement 7: Show stored data and retry status instead of a bare error

**User Story:** As a Local_User, I want screens to keep showing what they last loaded and to tell me when they are retrying, so that a temporary failure does not look final.

#### Acceptance Criteria

1. IF a request for an Org_Detail fails and the screen already has data for it, THEN THE screen SHALL keep showing that data and show a notice that it could not be refreshed.
2. WHILE a screen is retrying a failed request in the background, THE screen SHALL show that it is retrying.
3. IF a request fails and the screen has no data for it, THEN THE screen SHALL show the error message and a Retry control.
4. THE Dashboard pipeline, the new-deployment dialog, the environment settings screen, the change selection screen, the Orgs screen, and the Data_Migration_Screen object picker SHALL follow criteria 7.1 to 7.3.
5. WHEN a retried request succeeds, THE screen SHALL remove the failure notice.

### Requirement 8: Share one Org_List across the app

**User Story:** As a Local_User, I want OpenDeployer to read my authorized orgs once and reuse the result everywhere, so that screens do not run `sf org list` separately.

#### Acceptance Criteria

1. THE OpenDeployer SHALL serve the Org_List to the environment registry, the org lifecycle service, and the data migration gateway from the same Stored_Copy.
2. WHEN any part of OpenDeployer reads the Org_List successfully, THE Detail_Store SHALL update the shared Stored_Copy.
3. WHEN an org login, logout, scratch org creation, scratch org deletion, or sandbox authorization finishes, THE OpenDeployer SHALL perform a Refresh of the Org_List.
4. IF an org name is not in the Stored_Copy of the Org_List, THEN THE OpenDeployer SHALL perform one Refresh of the Org_List before reporting the org as unknown.

### Requirement 9: Keep stored details in step with changes OpenDeployer makes

**User Story:** As a Local_User, I want details to update after OpenDeployer changes an org, so that I do not see outdated lists right after an action.

#### Acceptance Criteria

1. WHEN a deployment to an org succeeds, THE OpenDeployer SHALL mark that org's Change_Listing and Object_List Stored_Copies as older than their Freshness_Limit.
2. WHEN a deployment to an org succeeds, THE OpenDeployer SHALL mark the Object_Describes of the deployed custom objects in that org as older than their Freshness_Limit.
3. WHEN a scratch org creation or deletion finishes, THE OpenDeployer SHALL mark the Dev_Hub_Quota and Scratch_Org_List Stored_Copies as older than their Freshness_Limit.
4. WHEN a sandbox creation, refresh, or deletion finishes, THE OpenDeployer SHALL mark that production org's Sandbox_List Stored_Copy as older than its Freshness_Limit.

### Requirement 10: Agents and sample mode

**User Story:** As a Local_User working with an agent, I want agents to get stored details quickly and to be able to ask for fresh ones, so that tool calls are fast and still accurate when needed.

#### Acceptance Criteria

1. THE MCP tools `list_environments`, `list_changes`, `get_dev_hub`, and `list_scratch_orgs` SHALL return the Read_Time of the Org_Details they return.
2. WHERE an MCP tool has a `refresh` input, THE MCP tool SHALL perform a Refresh when `refresh` is true.
3. THE MCP server SHALL describe in each tool's description that results may come from a Stored_Copy and how to request a Refresh.
4. WHILE OpenDeployer runs in sample mode, THE OpenDeployer SHALL store and serve sample Org_Details through the same Detail_Store rules, without starting a Salesforce CLI process.

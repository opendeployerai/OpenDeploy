# Requirements Document

## Introduction

This feature improves four parts of OpenDeploy that users work with every day:

- **Pipeline view.** The project pipeline becomes a diagram like the reference picture. Each stage is a card with its status, Environment label, branch, and stage type. Arrows connect each stage to the stage it promotes into, and each arrow shows how many User_Stories are ready to promote forward and how many could be back-promoted. Pipelines can branch: several stages, such as a testing lane and a hotfix lane, can promote into the same stage.
- **Project page.** The Local_Project page is reorganized into tabs, with Local changes as the main tab. A Files tab shows the project's files as a tree, and a source viewer shows a file's contents with syntax highlighting and its differences from the baseline.
- **Namespaces.** Components that belong to a namespace show the namespace as a separate badge and their name without the namespace prefix. Components of installed managed packages are hidden by default, and lists can be filtered by namespace.
- **Org history tracking.** Today every comparison retrieves every compared component from both orgs. With this feature, the Local_User chooses components, metadata types, or explicitly all supported metadata to track for an Environment. OpenDeploy keeps the last retrieved version of each tracked component on that Environment's branch of an OpenDeploy-managed Git repository. When SetupAuditTrail shows new changes, it refreshes only the affected components. Comparisons then read tracked components from these branches and retrieve only what is untracked or stale, and tracked components gain a version history.

This feature builds on the `salesforce-cli-integration`, `local-projects-and-version-control`, and `mcp-server` specs.

Scope decisions:
- The pipeline diagram replaces the project Pipeline view. The dashboard's environment pipeline board is not changed by this feature.
- Each Pipeline_Stage promotes into at most one Destination_Stage. Several stages can share a Destination_Stage, which makes a pipeline a tree that ends in the one Production_Stage. Splitting one stage into several destinations is out of scope.
- The source viewer is read-only. Editing files in OpenDeploy is out of scope.
- Deployments and validations keep retrieving the source components live from the source org. Org history is used for comparisons, the change source view, and version history only, so a stale snapshot can never change what is deployed.
- OpenDeploy does not track metadata unless the Local_User selects it. "All supported metadata" must be chosen explicitly.
- SetupAuditTrail does not name every changed component. OpenDeploy uses it to decide which tracked metadata types may have changed, and then compares last-modified dates to find the components to refresh (Requirement 13).

## Glossary

Terms defined in the `salesforce-cli-integration` requirements (OpenDeploy, Local_User, Data_Directory, Local_Database, Storage_Interface, Schema_Migration, CLI_Runner, Change_Finder, Deploy_Runner, Salesforce_CLI, Authorized_Org, Environment, Production_Environment, Source_Tracking, Change, Staging_Project, Org_Data_Source), the `local-projects-and-version-control` requirements (Local_Project, Project_Root, Package_Directory, Retrieve_Snapshot, Local_Change, Version_Control, Git_Runner, Pipeline, Pipeline_Stage, Environment_Branch, Production_Stage, User_Story, Promotion, Back_Promotion, Story_Stage_Status, Pipeline_Run), and the `mcp-server` requirements (MCP_Server, Agent, Agent_Access_Level) keep their meaning here, except where this glossary redefines them.

- **Pipeline_Diagram**: The project Pipeline view that draws Pipeline_Stages as Stage_Cards connected by Stage_Connectors.
- **Stage_Card**: The box for one Pipeline_Stage in the Pipeline_Diagram.
- **Stage_Type**: The role of a Pipeline_Stage shown on its Stage_Card: Build, Test, or Production.
- **Stage_Status**: The status shown on a Stage_Card, from the latest Pipeline_Run whose destination is that stage: succeeded, running, failed, or none.
- **Destination_Stage**: The one Pipeline_Stage that a Pipeline_Stage promotes into. The Production_Stage has no Destination_Stage.
- **Production_Stage**: Redefined: the one Pipeline_Stage of a Pipeline that has no Destination_Stage.
- **Higher_Stage**: Redefined: a Pipeline_Stage that can be reached from a given Pipeline_Stage by following Destination_Stage links one or more times. A Lower_Stage is a stage from which the given stage can be reached in the same way.
- **Stage_Connector**: The arrow from a Pipeline_Stage to its Destination_Stage in the Pipeline_Diagram.
- **Ahead_Count**: The number on a Stage_Connector of User_Stories present in the source stage and not present in its Destination_Stage.
- **Behind_Count**: The number on a Stage_Connector of User_Stories present in the Destination_Stage or in any of its Higher_Stages, and not present in the source stage.
- **Project_Page**: The page of one Local_Project.
- **File_Tree**: The tree of folders and files of a Local_Project's Package_Directories on the Project_Page.
- **Source_Viewer**: The read-only panel that shows one file's contents with syntax highlighting, and optionally its differences from a baseline.
- **Namespace**: The prefix of a managed or unmanaged package, written before a component name as `<prefix>__`.
- **Display_Name**: A component's full name with each Namespace prefix removed.
- **Installed_Component**: A component that belongs to a managed package installed in the org, as reported by the Salesforce_CLI's `manageableState` or by membership in the org's installed package Namespaces.
- **Org_Tracker**: The OpenDeploy module that keeps the tracked metadata of each Environment in the History_Repository and refreshes it.
- **History_Repository**: The Git repository at `<Data_Directory>/org-history` that OpenDeploy creates and manages.
- **History_Branch**: The branch of the History_Repository that holds one Environment's tracked metadata, named `org/<Environment id>`.
- **Tracking_Selection**: The set of metadata that the Local_User chose to track for one Environment: individual components (`Type:FullName`), whole metadata types, or all supported metadata.
- **Tracked_Component**: A component that the Tracking_Selection of an Environment includes.
- **Sync**: One run of the Org_Tracker for one Environment that finds and retrieves changed Tracked_Components and commits them to the History_Branch.
- **Sync_Point**: The time of the newest SetupAuditTrail entry and the last-modified dates that a Sync has processed for an Environment.
- **Audit_Entry**: One record of the org's `SetupAuditTrail` object, with its date, user, action, section, and display text.

## Requirements

### Requirement 1: Draw the pipeline as a diagram

**User Story:** As a release manager, I want to see my pipeline as connected stage cards, so that I can tell at a glance where each change is and what is waiting to move.

#### Acceptance Criteria

1. WHEN the Local_User opens the Pipeline view of a Local_Project, THE Pipeline_Diagram SHALL draw one Stage_Card for each Pipeline_Stage and one Stage_Connector from each Pipeline_Stage to its Destination_Stage.
2. THE Stage_Card SHALL show the Stage_Status icon, the Environment label in capital letters, the Environment_Branch, and the Stage_Type.
3. THE Pipeline_Diagram SHALL place each Pipeline_Stage in a column by its number of Destination_Stage links to the Production_Stage, with the stage farthest from production on the left and the Production_Stage on the right.
4. WHEN several Pipeline_Stages share a Destination_Stage, THE Pipeline_Diagram SHALL stack them in the same column and join their Stage_Connectors before they reach the Destination_Stage.
5. THE Pipeline_Diagram SHALL show the Ahead_Count with a right arrow and the Behind_Count with a left arrow on each Stage_Connector.
6. WHEN the Local_User clicks an Ahead_Count, THE OpenDeploy SHALL open the promote dialog for that Stage_Connector with those User_Stories listed.
7. WHEN the Local_User clicks a Behind_Count, THE OpenDeploy SHALL open the back-promote dialog for the source stage of that Stage_Connector with those User_Stories listed.
8. WHEN the Local_User clicks a Stage_Card, THE OpenDeploy SHALL show the stage's User_Stories with their Story_Stage_Status and the stage's latest Pipeline_Runs.
9. THE Stage_Card SHALL show the succeeded icon when the latest Pipeline_Run into that stage succeeded, a progress icon while it is running, the failed icon when it failed or was blocked, and no status icon when no Pipeline_Run has targeted the stage.
10. IF an Environment of a Pipeline_Stage is unavailable, THEN THE Stage_Card SHALL mark the stage as unavailable and show the reason.
11. THE Pipeline view SHALL show a pipeline selector listing the Local_Projects that have a Pipeline, and SHALL switch the Pipeline_Diagram when the Local_User selects another one.
12. WHILE the Pipeline_Diagram is wider than the window, THE Pipeline view SHALL let the Local_User scroll it horizontally without shrinking the Stage_Cards.
13. THE Pipeline_Diagram SHALL refresh its Stage_Status icons and counts within 5 seconds of a Pipeline_Run status change.

### Requirement 2: Support branching pipelines

**User Story:** As a release manager, I want a hotfix lane next to my normal test lane that both lead to production, so that urgent fixes do not wait for the regular release.

#### Acceptance Criteria

1. THE OpenDeploy SHALL store, for each Pipeline_Stage, its Stage_Type and its Destination_Stage, which is empty only for the Production_Stage.
2. WHEN the Local_User sets up a Pipeline, THE pipeline setup screen SHALL let the Local_User choose the Destination_Stage and the Stage_Type of each Pipeline_Stage.
3. IF a Pipeline has no Production_Stage or more than one, THEN THE OpenDeploy SHALL reject the Pipeline and state how many stages have no Destination_Stage.
4. IF following Destination_Stage links from a Pipeline_Stage returns to that stage, THEN THE OpenDeploy SHALL reject the Pipeline and name the stages in the loop.
5. THE OpenDeploy SHALL set the Stage_Type of the Production_Stage to Production, and SHALL reject the Production Stage_Type for any other stage.
6. WHEN a Schema_Migration upgrades a Pipeline created before this feature, THE OpenDeploy SHALL set each stage's Destination_Stage to the stage at the next position, set the Production_Stage's Stage_Type to Production, and set every other stage's Stage_Type to Build for the first stage and Test for the rest.
7. WHEN the Local_User triggers a Promotion from a Pipeline_Stage, THE OpenDeploy SHALL use that stage's Destination_Stage as the Promotion's destination.
8. THE OpenDeploy SHALL use the redefined Higher_Stage and Lower_Stage relations in every rule of the `local-projects-and-version-control` requirements that refers to them, including Back_Promotion and the missing User_Stories of a stage.
9. WHEN the Local_User creates a User_Story, THE OpenDeploy SHALL offer every non-production Pipeline_Stage as its starting stage.
10. IF the Local_User changes a Destination_Stage while a Promotion from that stage is in progress, THEN THE OpenDeploy SHALL reject the change and name the Promotion.

### Requirement 3: Organize the Project_Page

**User Story:** As a developer, I want the project page organized around my local changes, so that I can find what I need without scrolling through every section.

#### Acceptance Criteria

1. THE Project_Page SHALL show a header with the project label, the Project_Root, the availability and Version_Control badges, the current Git branch when Version_Control is on, and the Retrieve action.
2. THE Project_Page SHALL show the tabs Local changes, Files, Git, User stories, Pipeline, and Settings, and SHALL open on the Local changes tab.
3. WHILE Version_Control is off for a Local_Project, THE Project_Page SHALL hide the Git, User stories, and Pipeline tabs.
4. THE Project_Page SHALL show the Package_Directories and the last Project_Retrieve in a summary panel next to the tab content on wide screens and above it on narrow screens.
5. THE Project_Page SHALL keep the selected tab and the selected file in the page address, so that reloading or sharing the address opens the same view.
6. THE Settings tab SHALL contain the project's label, Version_Control setting, Remote settings, and the remove project action.
7. THE Git tab SHALL group branch actions, the working tree with commit, and Remote actions into separate panels, and SHALL show Fetch, Pull, and Push only when the project has a Remote.

### Requirement 4: Work with local changes

**User Story:** As a developer, I want to see my local changes grouped and open any of them to read the code, so that I know exactly what I am about to commit or deploy.

#### Acceptance Criteria

1. THE Local changes tab SHALL list each Local_Change grouped by metadata type, with its Display_Name, Namespace badge, and whether it was added, modified, or deleted.
2. THE Local changes tab SHALL show which baseline the changes are compared with: the Retrieve_Snapshot, or the Git working tree and branch.
3. WHEN the Local_User selects a Local_Change, THE Source_Viewer SHALL show each file of the component with its differences from the baseline, side by side or inline as the Local_User chooses.
4. THE Local changes tab SHALL let the Local_User filter by text, metadata type, change kind, and Namespace.
5. WHILE Version_Control is on, THE Local changes tab SHALL let the Local_User stage and unstage the files of selected Local_Changes, commit them, and add them to a User_Story.
6. THE Local changes tab SHALL let the Local_User start a deployment from the selected Local_Changes.
7. WHEN the Local_User asks to refresh, THE Local changes tab SHALL compute the Local_Changes again.

### Requirement 5: Browse files and view source code

**User Story:** As a developer, I want to browse the project's files and read any of them with highlighting, so that I can check code without opening another editor.

#### Acceptance Criteria

1. THE Files tab SHALL show the File_Tree of every Package_Directory, with folders collapsed except the path to the selected file.
2. THE File_Tree SHALL load the entries of a folder when the Local_User expands it.
3. THE Files tab SHALL let the Local_User search file names in the Package_Directories and show up to 200 matching paths.
4. THE File_Tree SHALL mark each file that belongs to a Local_Change with its change kind.
5. WHEN the Local_User selects a file, THE Source_Viewer SHALL show its contents with line numbers and with syntax highlighting for Apex classes and triggers, Visualforce, JavaScript, TypeScript, HTML, CSS, XML, JSON, YAML, and Markdown.
6. WHEN the Local_User selects a file that belongs to a component, THE Source_Viewer SHALL show the component's metadata type and Display_Name, and list the component's other files.
7. WHEN the Local_User selects a file that belongs to a Local_Change, THE Source_Viewer SHALL offer to show its differences from the baseline.
8. IF a file is larger than 2 MB or contains binary data, THEN THE Source_Viewer SHALL show the file size and type instead of its contents.
9. THE OpenDeploy SHALL serve file contents only for paths whose real path is inside a Package_Directory of the Local_Project, and SHALL reject any other path.
10. THE Source_Viewer SHALL let the Local_User copy a file's path and its contents.

### Requirement 6: Show namespaces separately

**User Story:** As a developer, I want namespaced components to show the namespace as a badge and a clean name, so that long prefixed names are easier to read and scan.

#### Acceptance Criteria

1. THE Change_Finder SHALL record, for each Change, its Namespace when the Salesforce_CLI reports a `namespacePrefix` for it.
2. WHERE the Salesforce_CLI does not report a namespace for a Change, THE Change_Finder SHALL record a Namespace when the component's full name, or a dot-separated part of it, starts with `<prefix>__` for a prefix of a package installed in the org or the org's own namespace.
3. THE OpenDeploy SHALL show each namespaced component with its Display_Name as the main text and its Namespace as a separate badge in change lists, the deployment review, Local changes, the File_Tree details, and the Source_Viewer.
4. THE OpenDeploy SHALL compute the Display_Name by removing the `<prefix>__` of the recorded Namespace, compared ignoring case, from the start of the full name and from the start of each part separated by `.` or `/` or by the first `-` of a Layout name, keeping custom suffixes such as `__c`.
5. THE OpenDeploy SHALL keep using the full `Type:FullName` id for selection, retrieval, deployment, and storage.
6. WHEN the Local_User searches a change list, THE OpenDeploy SHALL match the search text against both the full name and the Display_Name.
7. THE OpenDeploy SHALL read the Namespaces of installed packages with `sf package installed list` and reuse the result for 10 minutes.

### Requirement 7: Hide installed managed package components by default

**User Story:** As a developer, I want components from installed managed packages hidden unless I ask for them, so that my change lists show only what I can actually deploy.

#### Acceptance Criteria

1. THE Change_Finder SHALL mark a Change as an Installed_Component when the Salesforce_CLI reports its `manageableState` as `installed`, `installedEditable`, `deprecated`, or `deprecatedEditable`, or when its Namespace belongs to an installed package.
2. THE OpenDeploy SHALL hide Installed_Components from change lists unless the Local_User turns on "Show managed package components".
3. WHILE Installed_Components are hidden, THE change list SHALL state how many components are hidden and offer to show them.
4. THE change list SHALL offer a Namespace filter listing "No namespace" and each Namespace found in the list, with the number of components in each.
5. WHEN the Local_User selects an Installed_Component for a deployment, THE OpenDeploy SHALL warn that components of installed managed packages usually cannot be retrieved or deployed.
6. THE OpenDeploy SHALL store the "Show managed package components" choice per Local_User in the Local_Database.
7. THE OpenDeploy SHALL NOT treat a component with the org's own namespace as an Installed_Component unless the Salesforce_CLI reports it as installed.

### Requirement 8: Choose what to track for an Environment

**User Story:** As a release manager, I want to choose which components or metadata types OpenDeploy keeps a history of for each org, so that tracking stays fast and focused on what matters.

#### Acceptance Criteria

1. THE environment settings SHALL let the Local_User turn on tracking for an Environment and edit its Tracking_Selection.
2. THE OpenDeploy SHALL let the Local_User add to a Tracking_Selection individual components by `Type:FullName`, whole metadata types from the supported metadata types, or "All supported metadata".
3. THE OpenDeploy SHALL add "All supported metadata" to a Tracking_Selection only when the Local_User selects it explicitly, and SHALL show the number of components it currently covers before it is saved.
4. WHEN the Local_User selects Changes in a change list, THE OpenDeploy SHALL offer to add them to the source Environment's Tracking_Selection.
5. IF the Local_User adds an id that is not a valid `Type:FullName` identifier or a metadata type that is not supported, THEN THE OpenDeploy SHALL reject it.
6. WHEN the Local_User removes items from a Tracking_Selection, THE Org_Tracker SHALL stop syncing them and SHALL delete their files from the History_Branch in the next Sync, keeping their earlier versions in the branch history.
7. WHEN the Local_User turns tracking off for an Environment, THE Org_Tracker SHALL stop syncing it and keep its History_Branch until the Local_User deletes the history.
8. THE OpenDeploy SHALL NOT track any metadata for an Environment whose tracking is off.

### Requirement 9: Keep org history in a managed Git repository

**User Story:** As a release manager, I want each org's tracked metadata kept as a Git branch, so that OpenDeploy can compare orgs quickly and show how components changed over time.

#### Acceptance Criteria

1. WHEN tracking is first turned on for any Environment, THE Org_Tracker SHALL create the History_Repository at `<Data_Directory>/org-history` if it does not exist.
2. THE Org_Tracker SHALL keep each Environment's Tracked_Components on its own History_Branch named `org/<Environment id>`, in Salesforce DX source format under a `force-app` folder.
3. WHEN tracking is turned on for an Environment, THE Org_Tracker SHALL run a first Sync that retrieves every Tracked_Component and commits them to the History_Branch.
4. WHEN a Sync retrieves changed Tracked_Components, THE Org_Tracker SHALL commit the changed files to the History_Branch in one commit whose message lists the changed components and the Audit_Entries that caused the Sync.
5. WHEN a Sync finds no changed files, THE Org_Tracker SHALL NOT create a commit.
6. THE Org_Tracker SHALL write History_Branch files only through the Git_Runner, and SHALL never add a Remote to the History_Repository.
7. THE Org_Tracker SHALL run at most one Sync per Environment at a time.
8. WHEN the Local_User deletes an Environment's history, THE Org_Tracker SHALL delete its History_Branch and its stored Sync_Point after confirmation.
9. THE OpenDeploy SHALL store, for each Environment with tracking, its Tracking_Selection, the Sync_Point, and the time, result, and changed component count of each Sync in the Local_Database.

### Requirement 10: Refresh tracked metadata from SetupAuditTrail

**User Story:** As a release manager, I want OpenDeploy to notice changes in an org and refresh only the affected components, so that the history stays current without retrieving everything.

#### Acceptance Criteria

1. WHILE tracking is on for an Environment, THE Org_Tracker SHALL query the org's SetupAuditTrail for Audit_Entries newer than the Sync_Point every 15 minutes, or at the interval the Local_User sets from 5 to 1,440 minutes.
2. WHEN new Audit_Entries are found, THE Org_Tracker SHALL determine the tracked metadata types they may affect from each entry's section and action.
3. WHEN an Audit_Entry's section cannot be matched to a metadata type, THE Org_Tracker SHALL treat every tracked metadata type as possibly affected.
4. WHEN a metadata type is possibly affected, THE Org_Tracker SHALL list its components with `sf org list metadata` and select the Tracked_Components whose last-modified date is later than the one stored at the Sync_Point or that are new to a tracked type.
5. WHEN the Environment's org has Source_Tracking, THE Org_Tracker SHALL also select the Tracked_Components that Source_Tracking reports as changed since the Sync_Point.
6. WHEN Tracked_Components are selected, THE Org_Tracker SHALL retrieve only those components and update the History_Branch.
7. WHEN a Tracked_Component no longer exists in the org, THE Org_Tracker SHALL delete its files from the History_Branch.
8. WHEN a Sync finishes, THE Org_Tracker SHALL advance the Sync_Point only for the Audit_Entries and components it processed successfully.
9. IF a Sync fails, THEN THE Org_Tracker SHALL keep the previous Sync_Point, record the error message, and retry at the next interval.
10. WHEN the Local_User clicks "Sync now" for an Environment, THE Org_Tracker SHALL start a Sync immediately.
11. WHEN the Local_User clicks "Full resync" for an Environment, THE Org_Tracker SHALL retrieve every Tracked_Component regardless of the Sync_Point.

### Requirement 11: Compare using tracked history

**User Story:** As a reviewer, I want comparisons to use the tracked history when it is current, so that reviewing a deployment takes seconds instead of a full retrieve.

#### Acceptance Criteria

1. WHEN a comparison between two Environments starts, THE Org_Tracker SHALL check each Environment that has tracking for Audit_Entries newer than its Sync_Point and SHALL sync the affected Tracked_Components before the comparison continues.
2. WHEN a compared Change is a Tracked_Component of an Environment whose check found no failure, THE OpenDeploy SHALL read that side of the comparison from the History_Branch instead of retrieving it.
3. WHEN a compared Change is not a Tracked_Component of an Environment, or that Environment's check failed, THE OpenDeploy SHALL retrieve that side of the comparison from the org as before.
4. THE review screen and the change source view SHALL show, for each compared Change, whether each side came from tracked history with its Sync time or from a live retrieve.
5. WHEN the Local_User chooses "Compare live", THE OpenDeploy SHALL retrieve every compared Change from both orgs and ignore the tracked history.
6. THE OpenDeploy SHALL produce the same comparison statuses and file differences from tracked history as from a live retrieve of the same component versions.
7. THE Deploy_Runner SHALL retrieve the source components of a validation or deployment from the source org and SHALL NOT read them from tracked history.

### Requirement 12: Show version history of tracked components

**User Story:** As a reviewer, I want to see earlier versions of a tracked component, so that I can tell when and how it changed in an org.

#### Acceptance Criteria

1. WHEN the Local_User opens a Tracked_Component in the change source view or the review screen, THE OpenDeploy SHALL list the History_Branch commits that changed it, with commit time, the Audit_Entry users, and the changed files.
2. WHEN the Local_User selects two versions of a Tracked_Component, THE Source_Viewer SHALL show the differences between them.
3. WHEN the Local_User compares a Tracked_Component between two tracked Environments, THE OpenDeploy SHALL let the Local_User pick an earlier version on either side.
4. WHILE a component is not a Tracked_Component of an Environment, THE OpenDeploy SHALL state that version history is available after tracking it, and offer to add it to the Tracking_Selection.

### Requirement 13: Map SetupAuditTrail entries to metadata types

**User Story:** As a maintainer, I want the audit-to-metadata mapping to be explicit and safe, so that missed mappings cause extra work rather than stale history.

#### Acceptance Criteria

1. THE Org_Tracker SHALL map Audit_Entry sections to metadata types with a table that ships with OpenDeploy and covers at least Apex classes, Apex triggers, Visualforce pages, Lightning components, flows, custom objects and fields, validation rules, page layouts, permission sets, and profiles.
2. WHEN an Audit_Entry's section maps to an object customization section, such as "Customize Accounts" or a custom object's section, THE Org_Tracker SHALL treat the tracked object-level types (CustomObject, CustomField, ValidationRule, Layout, and RecordType) as possibly affected.
3. THE Org_Tracker SHALL treat every Audit_Entry whose section the table does not contain as possibly affecting every tracked metadata type.
4. THE Org_Tracker SHALL record, with each Sync, the Audit_Entry sections that the table did not contain.

### Requirement 14: Agent access to org history

**User Story:** As a developer who codes with an AI agent, I want my agent to use tracked history for fast comparisons, so that it can check differences without slow retrieves.

#### Acceptance Criteria

1. THE MCP_Server SHALL use tracked history in its comparison tools under the same rules as the OpenDeploy screens.
2. THE MCP_Server SHALL offer a tool to read the tracking status of an Environment: whether tracking is on, the Tracking_Selection summary, and the last Sync time and result, when the Environment's Agent_Access_Level is `read-only` or higher.
3. THE MCP_Server SHALL NOT offer tools to change a Tracking_Selection, turn tracking on or off, or delete history.

### Requirement 15: Sample mode

**User Story:** As a developer, I want to try the new pipeline, project page, namespaces, and tracking with sample data, so that I can explore them without real orgs.

#### Acceptance Criteria

1. WHERE the Org_Data_Source is `sample`, THE OpenDeploy SHALL include a sample branching Pipeline with Build, Test, hotfix, and Production stages.
2. WHERE the Org_Data_Source is `sample`, THE Change_Finder SHALL include sample Changes with a Namespace, including Installed_Components.
3. WHERE the Org_Data_Source is `sample`, THE Org_Tracker SHALL simulate Audit_Entries and Syncs without starting a Salesforce_CLI process, and SHALL keep the sample History_Repository separate from the `cli` one.

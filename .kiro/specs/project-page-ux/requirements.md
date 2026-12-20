# Requirements Document

## Introduction

This feature fixes and redesigns the retrieve flow on the Project_Page, gives the Project_Page a clearer layout modeled on the OpenDeployer demo (https://www.opendeployer.dev/demo#/projects/project-sample, source in the `domain` workspace), and lets the Local_User add and remove pipeline stages directly on the Pipeline_Canvas.

Today a Retrieve_Job reports its outcome only on the server. The Project_Page waits a fixed time for a new Retrieve_Snapshot, so a failed retrieve is never shown and a slow one looks finished. The Retrieve_Panel is a small dialog with a plain checkbox list. Stages can only be added or removed on the separate Pipeline setup page.

Existing behavior that stays the same: the retrieve writes only the selected components' files, refused retrieves keep their current error codes, the stage list is saved through the existing pipeline save route with its validation, and the Pipeline setup page keeps working.

## Glossary

- **Project_Page**: The screen at `/projects/[id]` with the project header, tabs, and tab content.
- **Project_Header**: The top of the Project_Page with the project label, Project_Root, branch, availability, and primary actions.
- **Project_Root**: The project's folder on disk.
- **Retrieve_Panel**: The panel where the Local_User chooses a source Environment and the Changes to retrieve into the project.
- **Retrieve_Job**: One run of `sf project retrieve start` into the project, with status `running`, `succeeded`, or `failed`.
- **Retrieve_Job_Route**: `GET /api/projects/[id]/retrieve/[jobId]`, which returns one Retrieve_Job.
- **Retrieve_Status**: The part of the Project_Page that shows the current or most recent Retrieve_Job.
- **Retrieve_Snapshot**: The record of the last successful retrieve, used as the baseline for Local_Changes.
- **Change**: A component that differs in the source Environment, listed by type and name with its last modified date and user.
- **Local_Change**: A file in the project that differs from its baseline.
- **Environment**: A saved Salesforce org connection.
- **Pipeline_Canvas**: The pipeline diagram on the Project_Page Pipeline tab.
- **Stage_Card**: One stage's card on the Pipeline_Canvas.
- **Production_Stage**: The last stage of the pipeline, whose branch is the Main_Branch.
- **Add_Stage_Control**: A plus button on the Pipeline_Canvas that starts adding a stage at its position.
- **Add_Stage_Dialog**: The dialog that collects the new stage's Environment, branch, and stage type.
- **Active_Promotion**: A promotion from a stage that has not finished.
- **Main_Branch**: The Production_Stage's branch.
- **Environment_Branch**: A stage's Git branch.
- **Version_Control**: Whether the project is a Git repository that OpenDeployer manages.
- **Package_Directories**: The `packageDirectories` listed in the project's `sfdx-project.json`.
- **Read_Time**: When a stored org detail was last read from the org.
- **Local_User**: The person using OpenDeployer.

## Requirements

### Requirement 1: Retrieve_Job status

**User Story:** As a Local_User, I want to see whether my retrieve is running, finished, or failed, so that I never wait on a retrieve that already failed.

#### Acceptance Criteria

1. WHEN the Retrieve_Job_Route receives a job id of the project in the current org source mode, THE Retrieve_Job_Route SHALL return the Retrieve_Job's status, start time, finish time, source Environment label, component count, file count, and redacted failure message.
2. IF the job id is unknown, belongs to another project, or belongs to the other org source mode, THEN THE Retrieve_Job_Route SHALL respond 404.
3. WHEN a Retrieve_Job starts, THE Project_Page SHALL poll the Retrieve_Job_Route every 2 seconds until the job's status is `succeeded` or `failed`.
4. WHILE a Retrieve_Job is `running`, THE Retrieve_Status SHALL show the source Environment, the number of selected Changes, and the elapsed time.
5. WHILE a Retrieve_Job is `running`, THE Project_Header SHALL disable the Retrieve button.
6. WHEN a Retrieve_Job succeeds, THE Retrieve_Status SHALL show the number of components and files retrieved, and a link that opens the Local changes tab.
7. WHEN a Retrieve_Job succeeds, THE Project_Page SHALL reload the project detail and the Local_Changes.
8. WHEN a Retrieve_Job fails, THE Retrieve_Status SHALL show the redacted failure message and a Retry action that reopens the Retrieve_Panel with the same Environment and Changes selected.
9. IF a failed Retrieve_Job could not restore every file, THEN THE Retrieve_Status SHALL say that some project files may have changed.
10. IF the Retrieve_Job_Route responds 404 while the Project_Page polls, THEN THE Retrieve_Status SHALL say the retrieve's result is no longer available and stop polling.
11. WHEN the Local_User dismisses a finished Retrieve_Status, THE Project_Page SHALL hide it.

### Requirement 2: Retrieve_Panel

**User Story:** As a Local_User, I want a clear panel for choosing what to retrieve, so that I can find and select the right Changes quickly.

#### Acceptance Criteria

1. WHEN the Local_User selects Retrieve, THE Project_Page SHALL open the Retrieve_Panel as a side sheet wide enough to show the Change table.
2. THE Retrieve_Panel SHALL list every Environment with its availability, and SHALL disable each unavailable Environment with the reason.
3. THE Retrieve_Panel SHALL show the source Environment's Changes in a table with the columns type, name, last modified date, and last modified by.
4. THE Retrieve_Panel SHALL show the Change listing's Read_Time with a Refresh control.
5. WHEN the Local_User types in the filter box, THE Retrieve_Panel SHALL show only Changes whose type or name contains the text, ignoring case.
6. WHEN the Local_User chooses a metadata type in the type filter, THE Retrieve_Panel SHALL show only Changes of that type.
7. WHEN the Local_User selects the header checkbox, THE Retrieve_Panel SHALL select every selectable Change that the filters show.
8. WHEN the Local_User clears the header checkbox, THE Retrieve_Panel SHALL deselect every Change that the filters show and keep other selections.
9. THE Retrieve_Panel SHALL show deleted Changes as not selectable, with the reason "Deleted in the org".
10. THE Retrieve_Panel SHALL show the number of selected Changes and the number of Changes in the listing.
11. WHILE no Change is selected, THE Retrieve_Panel SHALL disable the Retrieve action.
12. WHEN the Local_User changes the source Environment, THE Retrieve_Panel SHALL clear the selection.
13. IF the Change listing fails with no data, THEN THE Retrieve_Panel SHALL show the error, the CLI error title and install link when the CLI is missing, and a Retry action.
14. IF the retrieve is refused, THEN THE Retrieve_Panel SHALL stay open with the selection kept and show the refusal message.
15. WHEN a Retrieve_Job starts, THE Retrieve_Panel SHALL close and THE Project_Page SHALL show the Retrieve_Status.
16. THE Retrieve_Panel SHALL be operable with the keyboard, SHALL return focus to the control that opened it when it closes, and SHALL give every checkbox an accessible name that includes the Change's type and name.

### Requirement 3: Project_Page layout

**User Story:** As a Local_User, I want the Project_Page to be easy to scan, so that I can see the project's state and act on it without hunting.

#### Acceptance Criteria

1. THE Project_Header SHALL show the project label, the Project_Root, and, while Version_Control is on, the current branch with a branch icon.
2. THE Project_Header SHALL show the availability and Version_Control state as status pills.
3. THE Project_Header SHALL show the Retrieve action as the primary button, and, while Version_Control is on, a Pipeline action that opens the Pipeline tab.
4. THE Project_Page SHALL show an overview strip under the Project_Header with the Package_Directories, the last retrieve's source and time, and the number of Local_Changes.
5. THE Project_Page SHALL order the tabs Files, Local changes, User stories, Pipeline, Git, Settings, and SHALL hide the Git, User stories, and Pipeline tabs while Version_Control is off.
6. THE Project_Page SHALL show the number of Local_Changes as a count on the Local changes tab.
7. THE Project_Page SHALL keep the active tab and the selected file in the address, as it does today.
8. WHILE the project folder is unavailable, THE Project_Page SHALL show the reason and the recovery hint in the overview strip and disable the Retrieve action.
9. THE Files tab SHALL show the file tree with folder and file icons beside the file viewer, and SHALL keep its search and diff features.
10. THE Local changes tab SHALL show Local_Changes in a table with a checkbox, the type, the name, and a status pill for added, modified, or deleted.
11. THE User stories tab SHALL show stories in a table with the id, title, feature branch, component count, and the stages that contain each story.
12. THE Settings tab SHALL show the folder path, Version_Control state, branch, and remote as a label and value list, with the existing settings actions below it.
13. WHERE the viewport is narrower than 768 pixels, THE Project_Page SHALL stack the overview strip items and let the tab bar scroll horizontally.

### Requirement 4: Add a stage on the Pipeline_Canvas

**User Story:** As a Local_User, I want to add an Environment to the pipeline by clicking a plus button on the canvas, so that I do not have to leave the pipeline to change it.

#### Acceptance Criteria

1. WHILE a pipeline is saved, THE Pipeline_Canvas SHALL show an Add_Stage_Control on each connector between two stages and one before each stage that has no incoming connector.
2. THE Add_Stage_Control SHALL have an accessible name that names its position, such as "Add a stage between Dev and QA".
3. WHEN the Local_User selects an Add_Stage_Control, THE Pipeline_Canvas SHALL open the Add_Stage_Dialog.
4. THE Add_Stage_Dialog SHALL offer only saved Environments that are not already a stage in the pipeline.
5. WHEN the Local_User chooses an Environment, THE Add_Stage_Dialog SHALL propose a branch name derived from the Environment label and a stage type of Test.
6. WHEN the Local_User confirms an Add_Stage_Control on a connector from stage A to stage B, THE Pipeline_Canvas SHALL save the pipeline with the new stage promoting into B and A promoting into the new stage.
7. WHEN the Local_User confirms an Add_Stage_Control before a stage S, THE Pipeline_Canvas SHALL save the pipeline with the new stage promoting into S and every other destination unchanged.
8. IF the save is refused, THEN THE Add_Stage_Dialog SHALL stay open with its values kept and show the refusal message.
9. IF stage A has an Active_Promotion, THEN THE Add_Stage_Control on the connector from stage A SHALL be disabled with the reason.
10. WHEN the save succeeds and reports missing Environment_Branches, THE Pipeline_Canvas SHALL offer to create them from the Main_Branch, as the Pipeline setup page does.
11. WHEN the save succeeds, THE Pipeline_Canvas SHALL show the new Stage_Card and move focus to it.
12. WHILE no pipeline is saved, THE Pipeline_Canvas SHALL show the existing link to Pipeline setup and no Add_Stage_Control.

### Requirement 5: Remove a stage on the Pipeline_Canvas

**User Story:** As a Local_User, I want to remove an Environment from the pipeline on the canvas, so that I can keep the pipeline current without leaving it.

#### Acceptance Criteria

1. THE Stage_Card of every stage except the Production_Stage SHALL show a remove control with the accessible name "Remove <stage label> from the pipeline".
2. WHEN the Local_User selects a remove control, THE Pipeline_Canvas SHALL ask for confirmation, naming the stage, the stages that will promote into its destination instead, and the number of stories in the stage.
3. WHEN the Local_User confirms removing a stage S, THE Pipeline_Canvas SHALL save the pipeline without S, with every stage that promoted into S promoting into S's destination.
4. THE Pipeline_Canvas SHALL leave the stage's Environment, its branch, and the branch's commits unchanged when it removes a stage.
5. IF the pipeline has only the minimum number of stages, THEN THE Pipeline_Canvas SHALL disable every remove control with the reason "A pipeline needs at least 2 stages."
6. IF the stage or a stage promoting into it has an Active_Promotion, THEN THE Pipeline_Canvas SHALL disable its remove control with the reason.
7. IF the save is refused, THEN THE Pipeline_Canvas SHALL keep the stage and show the refusal message.
8. WHEN the removal succeeds, THE Pipeline_Canvas SHALL move focus to the stage that the removed stage promoted into.

### Requirement 6: Visual consistency and accessibility

**User Story:** As a Local_User, I want the redesigned screens to look and behave consistently, so that they are easy to learn and usable with a keyboard and screen reader.

#### Acceptance Criteria

1. THE Project_Page, Retrieve_Panel, and Pipeline_Canvas SHALL use the existing button, dialog, and status-pill components and the existing color tokens.
2. THE Project_Page, Retrieve_Panel, and Pipeline_Canvas SHALL show a visible focus ring on every interactive element.
3. WHEN a Retrieve_Job changes status or a stage is added or removed, THE Project_Page SHALL announce the change in a polite live region.
4. THE Project_Page, Retrieve_Panel, and Pipeline_Canvas SHALL mark every icon that has a text label as hidden from assistive technology.

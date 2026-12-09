# Requirements Document

## Introduction

This feature makes OpenDeploy usable by AI coding agents through the Model Context Protocol (MCP). The target user is a developer who builds Salesforce apps with an AI agent (Claude Code, Cursor, Kiro, VS Code, and similar clients) and wants that agent to run a reliable deployment process: retrieve metadata, commit work to a user story, promote it through the pipeline, deploy, and check the result.

OpenDeploy exposes an MCP_Server with two transports:

- **stdio**, started with `opendeploy mcp`. This is the main path. The MCP_Client launches it as a child process.
- **Streamable HTTP** at `/mcp` on the existing 127.0.0.1 server. It is off by default and requires a bearer token.

Both transports call the same domain services as the screens (Org_Registry, Change_Finder, the deployment service and its run gate, Deploy_Runner, Job_Monitor, and, once implemented, Project_Registry, Git_Runner, and the pipeline services). They use the same Local_Database and the same redaction. The app stays local-only and single-user.

Authority model, chosen by the Local_User ("full control, human approves production"):

- Over MCP, an Agent may create User_Stories, retrieve, commit, push, promote, and validate and deploy to non-production Environments by itself.
- Any deployment to a Production_Environment, and any Promotion into a Production_Stage, pauses in an "awaiting approval" state until the Local_User approves it. The Local_User approves in the OpenDeploy UI by typing the target label exactly, as today. Where the Local_User turns it on, the Local_User can instead type the label into an MCP elicitation prompt in their MCP_Client.
- The Agent may run the production Check_Only_Validation itself before asking for approval.
- The Agent can never bypass the existing gates: a successful Check_Only_Validation of the current selection, RunLocalTests, and quick deploy where eligible.
- The Agent has no tool that approves, and cannot change permissions or safeguards.

This permission model applies to MCP Agents only. The in-app Deployment_Assistant keeps the narrower rules of `local-projects-and-version-control` Requirement 17 (Requirement 27 below).

### Dependencies

- This spec builds on `salesforce-cli-integration` (implemented) and `local-projects-and-version-control` (requirements only).
- Environment, change, deployment, approval, job, settings, and audit tools work on the current app.
- Project, compare-from-project, version control, User_Story, and pipeline tools become available when `local-projects-and-version-control` is implemented. Until then those tools are listed but return the error code `not_available` (Requirement 17).
- The Pipeline_Run status `awaiting_approval` (Requirement 7) extends the statuses in `local-projects-and-version-control` Requirement 15.2.

### Out of scope (deferred)

- Remote or hosted MCP access. The MCP_Server listens only on stdio and on 127.0.0.1.
- OAuth or any MCP authorization flow other than the single local MCP_Token.
- Multi-user permissions, roles, or per-person approval.
- MCP sampling, meaning OpenDeploy calling the MCP_Client's model.
- Destructive Salesforce changes. Deletions stay visible but not selectable, as in the existing specs.
- Tools that write project files. The Agent edits files with its own tools; OpenDeploy writes project files only through Project_Retrieve and Git operations.
- Tools that edit Environments, Pipelines, org logins, or settings.

## Glossary

Terms defined in `salesforce-cli-integration` (OpenDeploy, Local_User, Data_Directory, Local_Database, Storage_Interface, Schema_Migration, CLI_Runner, Org_Registry, Change_Finder, Deploy_Runner, Deployment_Assistant, Salesforce_CLI, Authorized_Org, Environment, Production_Environment, Change, Recent_Changes_Window, Staging_Project, Check_Only_Validation, Deploy_Job, Org_Data_Source, Final_Status) and in `local-projects-and-version-control` (Local_Project, Project_Root, Project_Registry, Package_Directory, Project_Retrieve, Local_Change, Deployment_Source, Version_Control, Git_Runner, Git_Repository, Branch, Working_Tree_Status, Remote, Git_Identity, Pipeline, Pipeline_Stage, Environment_Branch, Production_Stage, Main_Branch, Higher_Stage, User_Story, Feature_Branch, Promotion, Promotion_Branch, Back_Promotion, Story_Stage_Status, Pipeline_Run) keep their meaning here. New terms:

- **MCP**: The Model Context Protocol, an open protocol through which an AI application calls tools, reads resources, and uses prompts offered by a server.
- **MCP_Server**: The OpenDeploy component that implements MCP and exposes OpenDeploy's tools, resources, and prompts.
- **MCP_Client**: An application that connects to the MCP_Server on behalf of an Agent, such as Claude Code, Cursor, Kiro, or VS Code.
- **Agent**: The AI model that calls MCP_Server tools through an MCP_Client.
- **Client_Identity**: The client name and version that an MCP_Client reports when it initializes a session. It is self-reported and not authenticated.
- **MCP_Session**: One initialized connection between an MCP_Client and the MCP_Server, over either transport.
- **OpenDeploy_CLI**: The `opendeploy` command-line entry point that ships with OpenDeploy.
- **Stdio_Transport**: The MCP transport in which the MCP_Client starts `opendeploy mcp` as a child process and exchanges messages over its standard input and output.
- **HTTP_Transport**: The MCP Streamable HTTP transport served at the path `/mcp` of the OpenDeploy web server on 127.0.0.1.
- **Web_App**: The OpenDeploy Next.js server process that serves the pages and API routes.
- **MCP_Token**: The bearer token that the HTTP_Transport requires on every request.
- **Agent_Access**: The setting that turns MCP access on or off for the whole installation. It is off by default.
- **Agent_Access_Level**: The access an Agent has to one Environment or one Local_Project. The levels, from lowest to highest, are `off`, `read-only`, `non-production`, and `full-with-approval`.
- **Effective_Access_Level**: The lowest of the Agent_Access_Levels that apply to one tool call (Requirement 6).
- **Approval_Gated_Action**: A deployment whose target is a Production_Environment, or a Promotion whose destination is a Production_Stage, when requested by an Agent.
- **Approval_Request**: A stored request, created when an Agent asks for an Approval_Gated_Action, that waits for the Local_User to approve or reject it.
- **Approval_Binding**: The values an Approval_Request is bound to: the deployment id, the Selection_Hash, the id of the successful Check_Only_Validation, the target Environment, and the test level, plus, for a Promotion, the Promotion id and the commit id at the head of the Promotion_Branch.
- **Selection_Hash**: The hash of a deployment's selected Change identifiers that OpenDeploy stores with the deployment and its validation.
- **Elicitation_Approval**: The optional setting that lets the Local_User approve an Approval_Request by typing the target label into an MCP elicitation prompt shown by the MCP_Client. It is off by default.
- **Approvals_Inbox**: The OpenDeploy screen that lists pending Approval_Requests.
- **Agent_Job**: A stored record, with an id, of one long-running operation started through the MCP_Server: a Project_Retrieve, a comparison, a Check_Only_Validation, a deployment, or a Pipeline_Run.
- **Monitor_Lease**: A record in the Local_Database that names the one process allowed to run the Job_Monitor, with an expiry time.
- **Job_Monitor**: The OpenDeploy module that polls running Check_Only_Validations and Deploy_Jobs and writes their results to the Local_Database.
- **Project_Lock**: A record in the Local_Database that marks a Local_Project as busy with a Git or Pipeline_Run operation, so that no other process starts a conflicting one.
- **Idempotency_Key**: A client-chosen string, sent with a mutating tool call, that lets the MCP_Server recognize a repeated call.
- **Error_Code**: A stable, machine-readable string that identifies the kind of failure in a tool result.
- **Tool_Annotations**: The MCP hints `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` that describe a tool's side effects.
- **Agent_Activity_Log**: The stored record of every MCP tool call.
- **Workflow_Guide**: The text, served as a tool result and as an MCP prompt, that describes the recommended end-to-end flow for the current Org_Data_Source and the Agent's access.

## Requirements

### Requirement 1: Launch the MCP server over stdio

**User Story:** As a developer who codes with an AI agent, I want to add OpenDeploy to my MCP client as a local command, so that my agent can use OpenDeploy without any extra service.

#### Acceptance Criteria

1. THE OpenDeploy SHALL provide the OpenDeploy_CLI, runnable from the repository with `pnpm opendeploy` and through the package's executable entry.
2. WHEN an MCP_Client runs `opendeploy mcp`, THE MCP_Server SHALL start an MCP_Session on the Stdio_Transport.
3. THE MCP_Server SHALL write only MCP messages to standard output and SHALL write all logs to standard error.
4. WHEN the MCP_Server starts, THE MCP_Server SHALL read the same `OPENDEPLOY_*` environment variables as the Web_App, create the Data_Directory if it does not exist, and apply pending Schema_Migrations under the rules of `salesforce-cli-integration` Requirement 2.
5. IF the Local_Database records a Schema_Migration version newer than the running MCP_Server supports, THEN THE MCP_Server SHALL exit with a message on standard error stating that the database was created by a newer version.
6. THE MCP_Server SHALL start and serve tools whether or not the Web_App is running.
7. THE MCP_Server SHALL negotiate the MCP protocol version during initialization and SHALL support a protocol version that includes tool output schemas, structured tool results, tool annotations, and elicitation.
8. WHEN an MCP_Client initializes a session, THE MCP_Server SHALL record the Client_Identity for that MCP_Session.
9. WHEN an MCP_Client initializes a session, THE MCP_Server SHALL return server instructions that state the Org_Data_Source in use and point the Agent to the Workflow_Guide.
10. WHEN the MCP_Client closes standard input, THE MCP_Server SHALL release the Monitor_Lease and any Project_Lock it holds and exit.

### Requirement 2: Offer an optional HTTP endpoint

**User Story:** As a developer whose MCP client connects over HTTP, I want an optional local endpoint, so that I can use OpenDeploy from clients that do not launch commands.

#### Acceptance Criteria

1. THE OpenDeploy SHALL keep the HTTP_Transport off until the Local_User turns it on in the Agent access settings.
2. WHILE the HTTP_Transport is off, THE Web_App SHALL answer every request to `/mcp` with status 404.
3. WHILE the HTTP_Transport is on, THE Web_App SHALL serve the MCP Streamable HTTP transport at `/mcp` on its existing 127.0.0.1 address and port.
4. WHEN a request reaches `/mcp`, THE Web_App SHALL apply the existing Host check of `salesforce-cli-integration` Requirement 1.5.
5. IF a request to `/mcp` does not carry an `Authorization: Bearer` header whose token equals the current MCP_Token, THEN THE Web_App SHALL reject the request with status 401 and no MCP response body.
6. WHEN a request to `/mcp` carries a valid MCP_Token and no `Origin` header, THE Web_App SHALL accept the request.
7. IF a request to `/mcp` carries an `Origin` header that is not the Web_App's own origin, THEN THE Web_App SHALL reject the request with status 403, even with a valid MCP_Token.
8. THE Web_App SHALL keep the existing Origin rule of `salesforce-cli-integration` Requirement 1.6 for every API route other than `/mcp`.
9. THE Web_App SHALL compare MCP_Tokens in constant time.

### Requirement 3: Manage the MCP token

**User Story:** As a developer, I want the HTTP token to be strong, shown once, and replaceable, so that another program on my machine or a website cannot use my OpenDeploy endpoint.

#### Acceptance Criteria

1. WHEN the Local_User turns the HTTP_Transport on and no MCP_Token exists, THE OpenDeploy SHALL generate an MCP_Token with at least 256 bits of randomness from a cryptographically secure source.
2. THE OpenDeploy SHALL store only a hash of the MCP_Token, in the Local_Database.
3. WHEN an MCP_Token is generated, THE OpenDeploy SHALL show the MCP_Token and the matching client configuration snippet to the Local_User once.
4. WHEN the Local_User rotates the MCP_Token in the UI or with `opendeploy mcp token rotate`, THE OpenDeploy SHALL replace the stored hash, show the new MCP_Token once, and reject the previous MCP_Token on every later request.
5. THE OpenDeploy SHALL exclude the MCP_Token and the `Authorization` header from logs, the Agent_Activity_Log, error messages, and tool results.
6. WHEN the Local_User turns the HTTP_Transport off, THE OpenDeploy SHALL close open HTTP MCP_Sessions within 5 seconds.

### Requirement 4: Share state safely with the web app

**User Story:** As a developer, I want the MCP server and the web app to run at the same time, so that my agent and I see the same deployments without corrupting data.

#### Acceptance Criteria

1. THE MCP_Server SHALL call the same domain services, Storage_Interface, CLI_Runner, Git_Runner, and redaction as the Web_App, and SHALL NOT keep a separate copy of OpenDeploy data.
2. THE MCP_Server and the Web_App SHALL open the Local_Database in write-ahead-log mode with a busy timeout of at least 5 seconds.
3. THE OpenDeploy SHALL allow at most one process at a time to run the Job_Monitor, decided by the Monitor_Lease in the Local_Database.
4. WHEN a process starts and no unexpired Monitor_Lease exists, THE OpenDeploy SHALL take the Monitor_Lease in a single transaction and start the Job_Monitor.
5. WHILE a process holds the Monitor_Lease, THE OpenDeploy SHALL renew the Monitor_Lease at least every 5 seconds with an expiry of 15 seconds.
6. WHILE a process does not hold the Monitor_Lease, THE OpenDeploy SHALL check at least every 5 seconds whether the Monitor_Lease has expired and take it over when it has.
7. WHEN a process that holds the Monitor_Lease shuts down normally, THE OpenDeploy SHALL release the Monitor_Lease.
8. WHEN a validation, deployment, or Pipeline_Run is started from either process, THE Job_Monitor SHALL begin tracking it within 20 seconds, regardless of which process holds the Monitor_Lease.
9. THE OpenDeploy SHALL take a Project_Lock in the Local_Database before any Git action or Pipeline_Run step on a Local_Project and release it when the action ends.
10. IF a Project_Lock for a Local_Project is held by another operation, THEN THE OpenDeploy SHALL refuse the new Git action or Pipeline_Run step and report which operation holds the Project_Lock.
11. IF the process holding a Project_Lock stops without releasing it, THEN THE OpenDeploy SHALL treat the Project_Lock as expired 60 seconds after its last renewal.
12. WHILE the Org_Data_Source is `sample`, THE OpenDeploy SHALL store the state of simulated jobs, including cancellations, in the Local_Database so that every process reports the same status for a simulated job.
13. WHEN a status change is written by one process, THE MCP_Server and the Web_App SHALL show the new status within 5 seconds.

### Requirement 5: Set up MCP clients

**User Story:** As a developer, I want ready-made configuration for my MCP client, so that I can connect my agent to OpenDeploy without reading protocol docs.

#### Acceptance Criteria

1. WHEN the Local_User runs `opendeploy mcp config --client <name>`, THE OpenDeploy_CLI SHALL print the configuration for that MCP_Client to standard output.
2. THE OpenDeploy_CLI SHALL support at least the client names `claude-code`, `claude-desktop`, `cursor`, `kiro`, and `vscode`, plus `generic` for a plain JSON configuration.
3. THE printed configuration SHALL start the MCP_Server with absolute paths to the Node.js executable and the OpenDeploy_CLI entry script, and SHALL set `OPENDEPLOY_DATA_DIR` and `OPENDEPLOY_ORG_SOURCE` to the values in effect for the command.
4. WHERE the Local_User adds `--http` to `opendeploy mcp config`, THE OpenDeploy_CLI SHALL print an HTTP_Transport configuration with a placeholder for the MCP_Token instead of the MCP_Token itself.
5. WHEN the Local_User runs `opendeploy mcp install --client <name>`, THE OpenDeploy_CLI SHALL show the configuration file it will change and the entry it will add, and SHALL write it only after the Local_User confirms.
6. WHEN `opendeploy mcp install` writes a client configuration file, THE OpenDeploy_CLI SHALL first save a backup copy next to it and SHALL change only the `opendeploy` server entry.
7. WHEN `opendeploy mcp install` runs again with the same settings, THE OpenDeploy_CLI SHALL leave the client configuration file unchanged.
8. IF a client configuration file cannot be parsed, THEN THE OpenDeploy_CLI SHALL leave the file unchanged and print the configuration for the Local_User to add by hand.
9. THE OpenDeploy README SHALL document the copy-paste configuration for each supported MCP_Client, the HTTP_Transport setup, and the `opendeploy mcp` commands.

### Requirement 6: Control agent access per environment and project

**User Story:** As a developer, I want to decide what my agent may do in each environment and project, so that it can move fast in sandboxes and stays limited where I want.

#### Acceptance Criteria

1. THE OpenDeploy SHALL keep Agent_Access off for a new installation.
2. WHILE Agent_Access is off, THE MCP_Server SHALL answer every tool call except `get_workflow_guide` and `get_agent_access` with the Error_Code `agent_access_off` and the address of the Agent access settings screen.
3. THE MCP_Server SHALL read Agent_Access and every Agent_Access_Level from the Local_Database for each tool call, so that a change takes effect on the next call without restarting.
4. THE OpenDeploy SHALL store one Agent_Access_Level per Environment and one per Local_Project.
5. WHEN an Environment or Local_Project is saved while Agent_Access is on, or when the Local_User turns Agent_Access on, THE OpenDeploy SHALL give each Environment and Local_Project without a stored level the Agent_Access_Level `full-with-approval`.
6. THE OpenDeploy SHALL compute the Effective_Access_Level of a tool call as the lowest of the levels of every Environment and Local_Project that the call reads or changes.
7. WHILE an Environment or Local_Project has the Agent_Access_Level `off`, THE MCP_Server SHALL omit it from tool results and resources and SHALL answer calls that name it with the Error_Code `not_found`.
8. WHILE the Effective_Access_Level of a call is `read-only`, THE MCP_Server SHALL allow only tools whose `readOnlyHint` is true.
9. WHILE the Effective_Access_Level of a call is `non-production`, THE MCP_Server SHALL allow mutating tools whose targets are neither a Production_Environment nor a Production_Stage.
10. WHERE the Effective_Access_Level of a call is `full-with-approval`, THE MCP_Server SHALL allow Check_Only_Validations against a Production_Environment and SHALL route every Approval_Gated_Action through an Approval_Request.
11. IF a tool call needs a higher Effective_Access_Level than it has, THEN THE MCP_Server SHALL refuse the call with the Error_Code `permission_denied`, name the Environment or Local_Project and its level, and state that only the Local_User can change it in OpenDeploy.
12. WHEN an Agent creates or registers a Local_Project, THE OpenDeploy SHALL give the Local_Project the Agent_Access_Level `full-with-approval`.
13. WHILE the Effective_Access_Level of a call is `non-production` or `full-with-approval`, THE MCP_Server SHALL allow `cancel_job` for an Agent_Job whose target is a Production_Environment or a Production_Stage, and `cancel_deployment` for a deployment whose target is a Production_Environment, without an Approval_Request.

> Decision and rationale for 13: canceling only reduces risk, so `cancel_job` and `cancel_deployment` on a production target need the same level as on a non-production target (`non-production` or higher) and never wait for approval.

### Requirement 7: Pause production actions for human approval

**User Story:** As a developer, I want my agent's production deployments and production promotions to wait for me, so that nothing reaches production without my explicit yes.

#### Acceptance Criteria

1. WHEN an Agent asks to deploy a deployment whose target is a Production_Environment, or to run a Promotion whose destination is a Production_Stage, THE MCP_Server SHALL require a successful Check_Only_Validation of the current Selection_Hash before creating an Approval_Request.
2. IF an Agent asks for an Approval_Gated_Action without a successful Check_Only_Validation of the current Selection_Hash, THEN THE MCP_Server SHALL refuse with the Error_Code `validation_required` and the next action "call validate_deployment".
3. WHEN an Agent asks for an Approval_Gated_Action that has a successful current Check_Only_Validation, THE OpenDeploy SHALL create an Approval_Request with its Approval_Binding, the Client_Identity, the request time, and an expiry 24 hours after the request time.
4. WHEN an Approval_Request is created, THE MCP_Server SHALL return the status `awaiting_approval`, the Approval_Request id, the Agent_Job id, and the address of the approval screen in OpenDeploy.
5. WHILE a Promotion into a Production_Stage waits for approval, THE OpenDeploy SHALL set its Pipeline_Run status to `awaiting_approval` after the Feature_Branch merges and the Check_Only_Validation succeed.
6. WHEN an Agent repeats the request for an Approval_Gated_Action that already has a pending Approval_Request with the same Approval_Binding, THE MCP_Server SHALL return the existing Approval_Request instead of creating another.
7. WHEN the Local_User approves an Approval_Request in OpenDeploy, THE OpenDeploy SHALL require the Local_User to type the target Environment's label and SHALL accept the approval only when the typed label exactly matches, as in `salesforce-cli-integration` Requirement 11.5.
8. WHEN the Local_User approves an Approval_Request, THE OpenDeploy SHALL check in the same transaction that the Approval_Binding still matches the deployment and, for a Promotion, the Promotion_Branch head commit.
9. WHEN an approval is accepted, THE Deploy_Runner SHALL start the deployment through the existing run gate with RunLocalTests and quick deploy when eligible, and SHALL record the approver channel and time with the deployment.
10. IF the run gate refuses the deployment after an approval, THEN THE OpenDeploy SHALL mark the Approval_Request as failed to start with the run gate's reasons and leave the deployment queued.
11. WHEN the Local_User rejects an Approval_Request, THE OpenDeploy SHALL mark it rejected, leave the deployment queued, and set the Pipeline_Run of a Promotion to failed with the reason "rejected by the Local_User".
12. WHEN the selection, the Check_Only_Validation, the target Environment, or the Promotion_Branch head commit of a pending Approval_Request changes, THE OpenDeploy SHALL mark the Approval_Request invalidated.
13. WHEN a pending Approval_Request reaches its expiry, THE OpenDeploy SHALL mark it expired.
14. IF an Agent calls a tool that would continue an Approval_Gated_Action whose Approval_Request is pending, THEN THE MCP_Server SHALL answer with the Error_Code `awaiting_approval` and the next action "ask the user to approve in OpenDeploy at <approval address>".
15. THE OpenDeploy SHALL support the Approval_Request statuses pending, approved, consumed, rejected, expired, invalidated, canceled, and failed to start.
16. WHEN the Local_User starts a production deployment from the OpenDeploy screens, THE OpenDeploy SHALL apply the existing typed-label confirmation without creating an Approval_Request.

### Requirement 8: Approve through MCP elicitation when enabled

**User Story:** As a developer, I want the option to approve a production action from inside my MCP client, so that I do not have to switch to the browser, while understanding that this is weaker than the UI.

#### Acceptance Criteria

1. THE OpenDeploy SHALL keep Elicitation_Approval off by default, so that approvals happen only in the OpenDeploy UI.
2. WHERE Elicitation_Approval is on and the MCP_Client declared the elicitation capability, WHEN an Approval_Request is created, THE MCP_Server SHALL send an elicitation request that describes the Approval_Gated_Action and asks for the target Environment's label.
3. WHERE Elicitation_Approval is on, WHEN the elicitation response contains a label that exactly matches the target Environment's label, THE OpenDeploy SHALL approve the Approval_Request under Requirement 7.8 and 7.9 and record the channel as MCP elicitation with the Client_Identity.
4. IF the elicitation response is declined, canceled, missing, or contains a label that does not match exactly, THEN THE OpenDeploy SHALL keep the Approval_Request pending for approval in the OpenDeploy UI.
5. WHERE Elicitation_Approval is off, or the MCP_Client did not declare the elicitation capability, THE MCP_Server SHALL send no elicitation request and SHALL direct the Agent to the approval screen address.
6. THE Agent access settings screen SHALL state, next to the Elicitation_Approval switch, that some MCP_Clients let an Agent answer prompts automatically, so an approval typed through elicitation is weaker than an approval in the OpenDeploy UI.
7. THE MCP_Server SHALL offer no tool that approves, rejects, or answers an Approval_Request.

> Decision and rationale: Elicitation is a server-to-client prompt meant for the human using the MCP_Client, so an answer typed there comes from the Local_User and not from the Agent. Some clients auto-approve or let the Agent answer prompts, and OpenDeploy cannot tell the difference. The UI path is the only one OpenDeploy controls end to end, so it is the default.

### Requirement 9: Keep safeguards out of the agent's reach

**User Story:** As a developer, I want my agent to be unable to weaken OpenDeploy's protections, so that a confused or manipulated agent cannot get around them.

#### Acceptance Criteria

1. THE MCP_Server SHALL offer no tool that changes Agent_Access, Agent_Access_Levels, Elicitation_Approval, the HTTP_Transport, the MCP_Token, rate limits, or audit retention.
2. THE MCP_Server SHALL offer no tool that creates, removes, renames, or reorders Environments, runs or changes org logins, or changes Pipelines or Pipeline_Stages.
3. THE MCP_Server SHALL offer no tool that turns Version_Control on or off.
4. THE MCP_Server SHALL apply to every Agent deployment the existing gates: the run checks, a successful Check_Only_Validation of the current selection for Production_Environment targets, RunLocalTests for Production_Environment targets, and quick deploy when eligible.
5. IF an Agent asks to commit to, push, merge into, or switch to and change an Environment_Branch outside a Promotion, THEN THE MCP_Server SHALL refuse with the Error_Code `protected_branch`.
6. THE MCP_Server SHALL run Git only through the Git_Runner, keeping its refusal of history-rewriting and work-discarding commands.
7. THE MCP_Server SHALL accept only non-deleted Changes and non-deleted Local_Changes in selections and commits, consistent with the destructive-change scope limit.
8. WHEN an Agent asks to read a file, THE MCP_Server SHALL read only files whose resolved path is inside a registered Project_Root of a Local_Project the Agent can access.
9. IF an Agent asks to read a file inside a `.git` folder or a file whose name starts with `.env`, THEN THE MCP_Server SHALL refuse with the Error_Code `path_not_allowed`.
10. WHEN an Agent creates or registers a Local_Project, THE Project_Registry SHALL apply the rules of `local-projects-and-version-control` Requirements 1 and 2, including rejecting folders inside the Data_Directory.

### Requirement 10: Follow common conventions for every tool

**User Story:** As an agent developer, I want small, predictable tools with typed inputs and outputs, so that an agent can call them correctly without guessing.

#### Acceptance Criteria

1. THE MCP_Server SHALL name each tool in lowercase `snake_case` with a verb first, such as `list_environments` or `validate_deployment`.
2. THE MCP_Server SHALL declare a JSON Schema input schema and a JSON Schema output schema for every tool.
3. WHEN a tool call succeeds, THE MCP_Server SHALL return structured content that conforms to the tool's output schema, plus a text summary of at most 500 characters.
4. THE MCP_Server SHALL validate every tool input against its input schema and refuse invalid input with the Error_Code `invalid_input` and the failing field names.
5. THE MCP_Server SHALL state in each tool description what the tool changes (nothing, the Local_Database, project files, the Git_Repository, a Remote, or an org) and whether it can start an Approval_Request.
6. THE MCP_Server SHALL set all four Tool_Annotations explicitly on every tool.
7. THE MCP_Server SHALL set `readOnlyHint` true exactly for tools that change nothing except the Agent_Activity_Log.
8. THE MCP_Server SHALL set `destructiveHint` true for tools that can overwrite metadata in an org, commit, merge, or push.
9. THE MCP_Server SHALL set `openWorldHint` true for tools that contact an org or a Remote, and false for tools that use only local data.
10. THE MCP_Server SHALL set `idempotentHint` true only for tools whose repeated call with the same arguments has no additional effect.
11. THE MCP_Server SHALL name Environments by their saved labels and Local_Projects by their labels in tool inputs and outputs, and SHALL list the valid labels when a label is unknown.
12. THE MCP_Server SHALL include, in every result about a deployment, Promotion, or Approval_Request, the address of its screen in OpenDeploy.

### Requirement 11: Provide environment, change, and deployment tools

**User Story:** As a developer, I want my agent to create, validate, and deploy deployments, so that it can ship my changes the same way I do in the UI.

#### Acceptance Criteria

1. THE MCP_Server SHALL provide the read-only tools `list_environments`, `list_changes`, `list_deployments`, and `get_deployment`.
2. THE `list_environments` tool SHALL return each accessible Environment's label, org type, availability, login command when unavailable, pipeline position, and Agent_Access_Level.
3. THE `list_changes` tool SHALL accept an Environment label with optional name, type, and modifier filters and a refresh flag, using the Change_Finder's existing caching.
4. THE MCP_Server SHALL provide the mutating tools `create_deployment`, `select_changes`, `validate_deployment`, `deploy`, and `cancel_deployment`.
5. THE `create_deployment` tool SHALL accept a name, a target Environment label, and a Deployment_Source given as either a source Environment label or a Local_Project label.
6. THE `select_changes` tool SHALL replace the deployment's selection with the given Change identifiers through the deployment service.
7. THE `validate_deployment` tool SHALL start a Check_Only_Validation through the deployment service and return an Agent_Job id, using RunLocalTests for a Production_Environment target and the requested test level, defaulting to NoTestRun, otherwise.
8. WHEN an Agent calls `deploy` for a deployment whose target is not a Production_Environment, THE MCP_Server SHALL queue the deployment when it is a draft, start it through the run gate, and return an Agent_Job id.
9. WHEN an Agent calls `deploy` for a deployment whose target is a Production_Environment, THE MCP_Server SHALL follow Requirement 7.
10. THE `cancel_deployment` tool SHALL request cancellation of a running deployment through the Deploy_Runner.
11. THE `get_deployment` tool SHALL return the status, current step, progress counts, validation result, component errors, test failures, Deployment_Source, and who started the deployment.

### Requirement 12: Provide project and compare tools

**User Story:** As a developer, I want my agent to work with my local Salesforce project, so that it can pull metadata and see what it changed.

#### Acceptance Criteria

1. THE MCP_Server SHALL provide the tools `list_projects`, `create_project`, `register_project`, `retrieve_to_project`, `list_local_changes`, and `read_project_file`.
2. THE `create_project` and `register_project` tools SHALL call the Project_Registry with the same validation as the screens.
3. THE `retrieve_to_project` tool SHALL start a Project_Retrieve of the given Change identifiers, metadata types, or manifest from an Environment into a Local_Project and return an Agent_Job id.
4. IF a Project_Retrieve would overwrite files with uncommitted changes in a Local_Project with Version_Control on, THEN THE MCP_Server SHALL refuse with the Error_Code `working_tree_dirty` and list those files.
5. THE `list_local_changes` tool SHALL return the Local_Changes computed by the rules of `local-projects-and-version-control` Requirement 4.
6. THE `read_project_file` tool SHALL return the text of one file of at most 256 KB under Requirement 9.8 and 9.9, with redaction applied.
7. THE MCP_Server SHALL provide the tool `compare_deployment`, which starts the source and target comparison of a deployment's selection and returns an Agent_Job id.
8. WHEN a comparison finishes, THE MCP_Server SHALL return each compared Change with its classification (new, modified, unchanged, or could not compare) and SHALL provide the line differences of one Change through `get_change_diff`.

### Requirement 13: Provide version control tools

**User Story:** As a developer, I want my agent to commit and sync my work in Git, so that the pipeline has the commits it needs.

#### Acceptance Criteria

1. THE MCP_Server SHALL provide the read-only tools `get_repository_status`, `list_branches`, and `get_file_diff`.
2. THE MCP_Server SHALL provide the mutating tools `commit_files`, `create_branch`, `switch_branch`, `fetch_remote`, `pull_branch`, and `push_branch`.
3. THE `commit_files` tool SHALL stage exactly the given paths inside the Project_Root and commit them with the given message through the Git_Runner.
4. IF the Git_Identity of the Git_Repository is not set, THEN THE MCP_Server SHALL refuse the commit with the Error_Code `git_identity_missing` and state that the Local_User sets it in OpenDeploy.
5. IF a Git action fails because of authentication, a merge conflict, or uncommitted changes, THEN THE MCP_Server SHALL return the Error_Codes `git_auth_failed`, `merge_conflict`, or `working_tree_dirty` with the redacted Git message and the affected files.
6. THE `push_branch` tool SHALL push only the current Branch to its configured upstream, or set the upstream to the named Remote when none is set.

### Requirement 14: Provide user story and pipeline tools

**User Story:** As a developer, I want my agent to create user stories and promote them through my pipeline, so that my work moves from development to production in order.

#### Acceptance Criteria

1. THE MCP_Server SHALL provide the tools `list_user_stories`, `get_user_story`, `create_user_story`, and `commit_to_user_story`.
2. THE `create_user_story` tool SHALL create a User_Story and its Feature_Branch under `local-projects-and-version-control` Requirement 19.
3. THE `commit_to_user_story` tool SHALL accept either Local_Change identifiers or Change identifiers from an Environment and commit them to the User_Story's Feature_Branch under `local-projects-and-version-control` Requirement 19.5 and 19.6.
4. THE MCP_Server SHALL provide the tools `list_pipelines`, `get_pipeline`, `list_missing_stories`, `promote_user_stories`, `back_promote_user_stories`, `retry_promotion`, and `get_promotion`.
5. THE `get_pipeline` tool SHALL return the Pipeline_Stages in order with their Environment labels, Environment_Branches, runnability, and the Story_Stage_Status of each User_Story.
6. THE `list_missing_stories` tool SHALL return, for a Pipeline_Stage, the User_Stories present in a Higher_Stage and not present in that stage.
7. THE `promote_user_stories` and `back_promote_user_stories` tools SHALL start a Promotion through the pipeline service under `local-projects-and-version-control` Requirements 14, 20, 21, and 22 and return an Agent_Job id for its Pipeline_Run.
8. WHEN a Promotion's destination is a Production_Stage, THE MCP_Server SHALL follow Requirement 7.
9. IF a Promotion is blocked by a merge conflict, THEN THE MCP_Server SHALL report the Error_Code `merge_conflict`, the conflicting files, the User_Stories involved, and the next action "resolve the conflict on the Promotion_Branch, commit, then call retry_promotion".

### Requirement 15: Provide approval, settings, and guidance tools

**User Story:** As a developer, I want my agent to see approval status and my settings without changing them, so that it can explain what it is waiting for.

#### Acceptance Criteria

1. THE MCP_Server SHALL provide the read-only tools `get_approval_request` and `list_approval_requests`, which return each Approval_Request's status, Approval_Binding summary, expiry, and approval screen address.
2. THE MCP_Server SHALL provide the tool `cancel_approval_request`, which withdraws a pending Approval_Request that was created by the same Client_Identity.
3. THE MCP_Server SHALL provide the read-only tool `get_settings`, which returns the Org_Data_Source, the Recent_Changes_Window, and whether Elicitation_Approval is on.
4. THE MCP_Server SHALL provide the read-only tool `get_agent_access`, which returns whether Agent_Access is on and the Agent_Access_Level of each accessible Environment and Local_Project.
5. THE MCP_Server SHALL provide the read-only tool `get_workflow_guide`, which returns the Workflow_Guide.
6. THE Workflow_Guide SHALL describe the version control flow (retrieve, change files, commit to a User_Story, promote, deploy, check) and the org-to-org flow (create deployment, select changes, validate, deploy, check), and SHALL state where approval pauses apply under the current Agent_Access_Levels.
7. WHILE `local-projects-and-version-control` is not implemented, THE Workflow_Guide SHALL describe only the org-to-org flow.

### Requirement 16: Run long operations as jobs the agent can wait on

**User Story:** As an agent developer, I want long operations to return at once and offer a blocking wait, so that the agent does not poll in tight loops or hit client timeouts.

#### Acceptance Criteria

1. WHEN a tool starts a Project_Retrieve, comparison, Check_Only_Validation, deployment, or Pipeline_Run, THE MCP_Server SHALL create an Agent_Job and return its id within 5 seconds, without waiting for the operation to finish.
2. THE MCP_Server SHALL provide the read-only tool `get_job`, which returns an Agent_Job's kind, status, current step, progress, related deployment, Promotion, or Approval_Request ids, and result when finished.
3. THE MCP_Server SHALL provide the tool `wait_for_job`, which waits until the Agent_Job reaches a final status, reaches `awaiting_approval`, or the given timeout passes.
4. THE `wait_for_job` tool SHALL accept a timeout from 1 to 120 seconds, defaulting to 50 seconds.
5. WHEN the `wait_for_job` timeout passes before the Agent_Job settles, THE MCP_Server SHALL return the current status with `settled: false` and the next action "call wait_for_job again".
6. WHERE the MCP_Client sends a progress token with a `wait_for_job` call, THE MCP_Server SHALL send a progress notification each time the Agent_Job's step or progress counts change, at most once per second.
7. THE OpenDeploy SHALL store Agent_Jobs in the Local_Database so that they survive a restart of either process.
8. WHEN an MCP_Session closes, THE OpenDeploy SHALL keep running each of the session's Agent_Jobs for a Check_Only_Validation, a deployment, or a Pipeline_Run step that the Job_Monitor tracks.
9. IF a Project_Retrieve or comparison Agent_Job started by the MCP_Server on the Stdio_Transport is still running 10 seconds after the MCP_Client closes standard input (Requirement 1.10), THEN THE MCP_Server SHALL cancel the Project_Retrieve or comparison and record the Agent_Job as canceled with the message "the OpenDeploy MCP process stopped; start the operation again".
10. WHEN an Agent calls `cancel_job` for a running Agent_Job, THE MCP_Server SHALL request cancellation through the same path as the OpenDeploy screens (the deployment service's cancel for a Check_Only_Validation or deployment Agent_Job, the Pipeline_Run cancel for a Pipeline_Run Agent_Job, and cancellation of the Project_Retrieve or comparison for any other Agent_Job) and SHALL report the Agent_Job as canceled only when the underlying deployment, Pipeline_Run, or Agent_Job record has the status canceled.

### Requirement 17: Return typed errors with a next action

**User Story:** As an agent developer, I want every failure to have a stable code and a suggested next step, so that the agent can recover without guessing.

#### Acceptance Criteria

1. WHEN a tool call fails, THE MCP_Server SHALL return a tool result marked as an error whose structured content contains an Error_Code, a human-readable message, a suggested next action, and optional details.
2. THE MCP_Server SHALL use at least the Error_Codes `agent_access_off`, `permission_denied`, `invalid_input`, `not_found`, `not_available`, `validation_required`, `awaiting_approval`, `approval_rejected`, `approval_expired`, `approval_invalidated`, `environment_unavailable`, `target_busy`, `project_busy`, `working_tree_dirty`, `merge_conflict`, `protected_branch`, `path_not_allowed`, `git_identity_missing`, `git_auth_failed`, `git_failed`, `cli_not_installed`, `cli_timeout`, `cli_failed`, `idempotency_conflict`, `rate_limited`, `result_too_large`, and `internal_error`.
3. THE MCP_Server SHALL map each run gate failure, CLI_Runner error, and Git_Runner error to exactly one Error_Code.
4. THE MCP_Server SHALL keep each Error_Code's meaning unchanged across releases and SHALL document every Error_Code with its next action in the README.
5. WHEN an Agent calls a project, Git, User_Story, or pipeline tool before `local-projects-and-version-control` is implemented, THE MCP_Server SHALL return the Error_Code `not_available`.
6. IF an unexpected error occurs in a tool, THEN THE MCP_Server SHALL return the Error_Code `internal_error` with a redacted message and SHALL keep serving other calls.

### Requirement 18: Make mutating calls safe to retry

**User Story:** As an agent developer, I want to retry a mutating call after a timeout without doing the work twice, so that a dropped response does not start two deployments.

#### Acceptance Criteria

1. THE MCP_Server SHALL accept an optional Idempotency_Key of 1 to 128 printable ASCII characters on every tool whose `readOnlyHint` is false.
2. WHEN a mutating tool is called with an Idempotency_Key already used for the same tool with the same arguments within the last 24 hours, THE MCP_Server SHALL return the stored result of the first call without repeating its effects.
3. IF a mutating tool is called with an Idempotency_Key already used within the last 24 hours with a different tool or different arguments, THEN THE MCP_Server SHALL refuse with the Error_Code `idempotency_conflict`.
4. WHILE the first call with an Idempotency_Key is still running, THE MCP_Server SHALL answer a repeated call with the same key by waiting for and returning the first call's result.
5. THE OpenDeploy SHALL store Idempotency_Keys and their results in the Local_Database so that they apply across both transports and across restarts.

### Requirement 19: Limit result size and redact output

**User Story:** As an agent developer, I want results that fit in the agent's context and never contain secrets, so that large orgs do not flood the agent and credentials never reach the model.

#### Acceptance Criteria

1. THE MCP_Server SHALL keep each tool result at or below 64 KB of serialized structured content.
2. THE MCP_Server SHALL paginate every list result with an opaque cursor, a default page size of 50, and a maximum page size of 200.
3. IF a single item of a result exceeds the size limit, THEN THE MCP_Server SHALL truncate that item's text fields, mark the item as truncated, and point to the resource or tool that returns the full content in pages.
4. THE MCP_Server SHALL pass every tool result, resource content, prompt text, progress message, and elicitation message through the existing redaction before sending it.
5. THE MCP_Server SHALL remove access tokens, refresh tokens, SFDX auth URLs, Remote URL credentials, and the MCP_Token from every Salesforce_CLI and Git message it returns.

### Requirement 20: Limit request rates per client

**User Story:** As a developer, I want limits on how hard an agent can drive OpenDeploy, so that a runaway agent cannot overload my machine or my orgs.

#### Acceptance Criteria

1. THE MCP_Server SHALL run at most 4 tool calls at a time per MCP_Session, not counting `wait_for_job`.
2. THE MCP_Server SHALL run at most 2 `wait_for_job` calls at a time per MCP_Session.
3. THE MCP_Server SHALL accept at most 30 calls to mutating tools per minute per MCP_Session.
4. THE Web_App SHALL accept at most 8 open HTTP_Transport MCP_Sessions at a time.
5. IF a call exceeds a limit, THEN THE MCP_Server SHALL refuse it with the Error_Code `rate_limited` and the number of seconds after which a retry can succeed.
6. THE MCP_Server SHALL keep the existing limits of at most one running deployment per target Environment and at most one Pipeline_Run per Local_Project.

### Requirement 21: Offer workflow prompts

**User Story:** As a developer, I want ready-made prompts for common tasks, so that I can ask my agent to deploy or promote in one step.

#### Acceptance Criteria

1. THE MCP_Server SHALL provide the MCP prompts `get_started`, `deploy_changes_to_environment`, `promote_story_to_stage`, and `fix_failed_deployment`.
2. THE `deploy_changes_to_environment` prompt SHALL accept a target Environment label and an optional source and SHALL produce instructions to create a deployment, select changes, validate, deploy, and wait for the result.
3. THE `promote_story_to_stage` prompt SHALL accept a User_Story id and a destination Pipeline_Stage and SHALL produce instructions to check the story's status, promote it one stage at a time, and wait for each Pipeline_Run.
4. THE `fix_failed_deployment` prompt SHALL accept a deployment id and SHALL include the deployment's redacted component errors and test failures.
5. THE `get_started` prompt SHALL contain the Workflow_Guide.
6. WHEN a prompt mentions a production step, THE MCP_Server SHALL state in the prompt text that the step pauses for the Local_User's approval.

### Requirement 22: Expose read-only state as resources

**User Story:** As an agent developer, I want stable resource addresses for deployments, pipelines, and logs, so that the agent and client can read and watch state without calling tools.

#### Acceptance Criteria

1. THE MCP_Server SHALL expose read-only resources at `opendeploy://deployments/{id}`, `opendeploy://jobs/{id}`, `opendeploy://jobs/{id}/log`, `opendeploy://approvals/{id}`, `opendeploy://pipelines/{id}`, `opendeploy://promotions/{id}`, and `opendeploy://projects/{id}/sfdx-project.json`.
2. THE MCP_Server SHALL list resource templates for each resource address pattern.
3. THE `opendeploy://jobs/{id}/log` resource SHALL return the redacted step log of an Agent_Job in pages of at most 64 KB.
4. WHERE the MCP_Client subscribes to a resource, WHEN that resource's status changes, THE MCP_Server SHALL send a resource-updated notification within 5 seconds.
5. THE MCP_Server SHALL apply Agent_Access_Levels to resources in the same way as to read-only tools.

### Requirement 23: Record every agent action

**User Story:** As a developer, I want a record of everything my agent did in OpenDeploy, so that I can review and trust its actions.

#### Acceptance Criteria

1. WHEN the MCP_Server finishes a tool call, THE OpenDeploy SHALL store an Agent_Activity_Log entry with the time, transport, Client_Identity, MCP_Session id, tool name, redacted arguments, outcome, Error_Code when failed, duration, and related deployment, Promotion, Pipeline_Run, User_Story, and Approval_Request ids.
2. THE OpenDeploy SHALL store the arguments of an Agent_Activity_Log entry truncated to 4 KB.
3. THE OpenDeploy SHALL record the creation, approval, rejection, expiry, invalidation, and cancellation of every Approval_Request in the Agent_Activity_Log with the approval channel.
4. THE OpenDeploy SHALL keep Agent_Activity_Log entries for 90 days unless the Local_User sets a different retention period.
5. IF the Local_User sets a retention period outside 1 to 3650 days, THEN THE OpenDeploy SHALL reject the value and keep the previous period.
6. WHEN the Web_App or MCP_Server starts, and every 24 hours while running, THE OpenDeploy SHALL delete Agent_Activity_Log entries older than the retention period.
7. THE OpenDeploy SHALL write Agent_Activity_Log entries through the Storage_Interface.

### Requirement 24: Manage agent access in the UI

**User Story:** As a developer, I want one settings screen for agent access, so that I can turn MCP on, choose limits, and copy my client config.

#### Acceptance Criteria

1. THE OpenDeploy SHALL provide an Agent access settings screen reachable from the header.
2. THE Agent access settings screen SHALL let the Local_User turn Agent_Access on or off, turn the HTTP_Transport on or off, turn Elicitation_Approval on or off, and set the audit retention period.
3. THE Agent access settings screen SHALL let the Local_User set the Agent_Access_Level of each Environment and each Local_Project, and SHALL show which Environments are Production_Environments and which Pipeline_Stages are Production_Stages.
4. THE Agent access settings screen SHALL let the Local_User generate and rotate the MCP_Token under Requirement 3.
5. THE Agent access settings screen SHALL show the configuration snippet for each supported MCP_Client for the Stdio_Transport and, while it is on, the HTTP_Transport.
6. THE Agent access settings screen SHALL list the open MCP_Sessions with their transport, Client_Identity, and start time.
7. THE OpenDeploy SHALL change Agent access settings only through Web_App requests that pass the existing Host and Origin checks.

### Requirement 25: Show approvals and agent activity in the UI

**User Story:** As a developer, I want a clear inbox of what my agent is waiting on and a feed of what it did, so that I can approve quickly and see agent work at a glance.

#### Acceptance Criteria

1. THE OpenDeploy SHALL show a badge with the number of pending Approval_Requests in the header while at least one is pending.
2. THE Approvals_Inbox SHALL list pending Approval_Requests with the target, the Client_Identity, the request time, and the time left before expiry.
3. WHEN the Local_User opens an Approval_Request, THE OpenDeploy SHALL show the selected Changes, a link to the comparison, the Check_Only_Validation result and test level, whether quick deploy applies, and, for a Promotion, the included User_Stories and Promotion_Branch.
4. THE OpenDeploy SHALL offer Approve, with the typed-label confirmation of Requirement 7.7, and Reject on each pending Approval_Request.
5. THE OpenDeploy SHALL label each deployment, Promotion, and User_Story created by an Agent with "Agent" and the Client_Identity name in lists and detail screens.
6. THE OpenDeploy SHALL provide an agent activity feed that lists Agent_Activity_Log entries newest first, filterable by client, tool, outcome, and date.
7. WHEN the Local_User opens a deployment or Promotion, THE OpenDeploy SHALL show the Agent_Activity_Log entries related to it.

### Requirement 26: Support the full agent flow in sample mode

**User Story:** As a developer, I want to try agent-driven deployments with no orgs, so that I can see how it works before pointing an agent at real orgs.

#### Acceptance Criteria

1. WHILE the Org_Data_Source is `sample`, THE MCP_Server SHALL offer every tool, resource, and prompt using the sample Environments, sample changes, simulated jobs, and, once available, the sample Local_Project and sample Pipeline.
2. WHILE the Org_Data_Source is `sample`, THE OpenDeploy SHALL treat `sample-prod` as a Production_Environment, so that an Agent deployment to it creates an Approval_Request.
3. WHILE the Org_Data_Source is `sample`, THE MCP_Server SHALL start no Salesforce_CLI process.
4. WHILE the Org_Data_Source is `sample`, THE MCP_Server SHALL return only data created in `sample` mode, consistent with how deployments are separated by mode.
5. WHEN an MCP_Session initializes in `sample` mode, THE MCP_Server SHALL state in the server instructions that sample data is in use.

### Requirement 27: Keep the in-app assistant's rules separate

**User Story:** As a developer, I want the in-app assistant and MCP agents to follow clearly separate rules, so that I know exactly what each one can do.

#### Acceptance Criteria

1. THE Deployment_Assistant SHALL keep the permissions of `salesforce-cli-integration` Requirement 13 and `local-projects-and-version-control` Requirement 17, independent of Agent_Access and Agent_Access_Levels.
2. THE OpenDeploy SHALL apply Agent_Access, Agent_Access_Levels, and Approval_Requests only to calls received through the MCP_Server.
3. THE OpenDeploy README SHALL include a table comparing what the Deployment_Assistant and an MCP Agent may do.

> Decision and rationale: The in-app assistant runs on a model the Local_User may not fully control, inside a chat the Local_User is watching, and was scoped to suggest rather than act. MCP Agents are tools the Local_User deliberately connects and grants access to per Environment, with approval and audit around production. Keeping the two models separate avoids silently widening the in-app assistant. Aligning them later is listed as an open question.

### Requirement 28: Test the MCP server

**User Story:** As a maintainer, I want automated tests for the MCP surface, so that tool contracts and safety rules do not break silently.

#### Acceptance Criteria

1. THE OpenDeploy test suite SHALL include an in-process MCP client harness that connects to the MCP_Server over an in-memory transport with the sample Org_Data_Source and an in-memory Storage_Interface.
2. THE OpenDeploy test suite SHALL include a contract test for every tool that checks its input schema, output schema, Tool_Annotations, and that its successful results conform to its output schema.
3. THE OpenDeploy test suite SHALL include a test that fails when a tool is added without an entry in the documented tool catalog or when an Error_Code is renamed.
4. THE OpenDeploy test suite SHALL include an end-to-end sample-mode test in which the harness creates a deployment to a non-production Environment, validates, deploys, and waits for success, then validates and requests a deployment to `sample-prod`, receives `awaiting_approval`, approves through the UI approval route, and waits for success.
5. THE OpenDeploy test suite SHALL include tests that an Approval_Request is invalidated by a selection change, rejected by a mismatched typed label, and expired after 24 hours.
6. THE OpenDeploy test suite SHALL include tests of the HTTP_Transport for a missing token, a wrong token, a foreign Origin, and a valid token without an Origin.
7. THE OpenDeploy test suite SHALL include a test with two processes sharing one Local_Database file that checks only one process runs the Job_Monitor and that the other takes over after the first stops.
8. THE OpenDeploy test suite SHALL include tests for Idempotency_Key replay and conflict, rate limits, permission refusals at each Agent_Access_Level, and the Elicitation_Approval path with a fake MCP_Client.

## Resolved decisions

The Local_User accepted the recommended answer to each question that this spec raised.

1. **Approval starts the deployment at once** (Requirement 7.9). The typed label is the same action as starting a production deployment today, and no window remains in which the Agent could change the selection after approval.
2. **`wait_for_job` accepts 1 to 120 seconds, default 50** (Requirement 16.4, 16.5). Many MCP_Clients time out a tool call after about 60 seconds, so a 600-second maximum would invite a pattern most clients cannot complete. The tool always returns `settled: false` before the timeout.
3. **The HTTP_Transport lives in the Web_App at `/mcp`** (Requirement 2.3). It reuses the Host guard and port, and the stdio path covers users who do not run the Web_App.
4. **`non-production` does not allow production validation** (Requirement 6.10). A production Check_Only_Validation runs RunLocalTests in the production org, so it needs `full-with-approval`.
5. **Agent-created or Agent-registered Local_Projects get `full-with-approval`** (Requirement 6.12). The Local_User can lower the level, and every commit and push is in the Agent_Activity_Log.
6. **The in-app Deployment_Assistant keeps its own rules** (Requirement 27). Aligning it with the Agent_Access model is deferred until the MCP permission model has been used.

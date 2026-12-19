# Working with your coding agent over MCP

This guide is for a team that already has its orgs connected in OpenDeployer and the MCP server added to their coding agent (Claude Code, Cursor, Kiro, VS Code, or Claude Desktop). It shows the day-to-day process for moving work across several orgs. The [README](../README.md#mcp-server) has the full reference.

## The org landscape

A typical setup, and the access level to give each org in **Settings → Agent access**:

| Environment | Role | Agent access level |
| --- | --- | --- |
| Dev-1, Dev-2 | One developer sandbox per person or team | Non-production changes |
| QA | Testing | Non-production changes |
| UAT | Business sign-off | Non-production changes, or Read only if only you deploy there |
| Hotfix | Urgent fixes against production | Non-production changes |
| Production | Live | Full, production needs approval |

You set this once. When a call touches two orgs, the lower of the two levels applies, so a deployment from Dev-1 into a Read only UAT is refused.

```mermaid
flowchart LR
  D1[Dev-1] --> QA
  D2[Dev-2] --> QA
  QA --> UAT --> P[Production]
  H[Hotfix] --> P
  H -. back-promote .-> QA
```

## The daily loop

Every change follows the same four steps. You talk; the agent does the work; you approve production.

### 1. Tell the agent what and where

Name the change and the orgs by their environment labels.

> "Add a Discount__c percent field to Opportunity. Build it in Dev-1 and take it to QA."

At the start of a session the agent should call `get_workflow_guide` (or you run the `get_started` prompt) so it knows the rules.

### 2. Build

The agent edits your Salesforce DX project as usual. If part of the work was done in Setup, it pulls it in first:

> "List what changed in Dev-1 this week and retrieve it into the project."

### 3. Move it to the next org

There are two ways to move work. Use the one your team has set up.

**Org to org.** For teams without a pipeline:

> "Deploy these changes from Dev-1 to QA."

The agent validates (check-only), deploys, and reports the result.

**Through the pipeline.** For teams with stories and a pipeline (Dev → QA → UAT → Production):

> "Commit this to a new story and promote it to QA."

Later: "Promote US-0007 to UAT." The agent moves one stage at a time and waits for each to finish.

### 4. Approve production

> "Deploy US-0007 to Production."

The agent validates, then reports that it's waiting for your approval with a link to `/approvals/<id>`. Open it, check the components and the validation, and type `Production` to approve. The agent reports when the deployment finishes. An agent can never approve its own request.

## Common multi-org situations

| Situation | What to say to the agent |
| --- | --- |
| Two developers in separate sandboxes | Each works in their own Dev org: "Deploy my changes from Dev-2 to QA." Validation in QA catches conflicts with the other developer's work. |
| Check before deploying | "Compare this deployment with UAT and tell me what would change." |
| Something is in QA but not UAT | "Which stories are in QA but not in UAT?" |
| Urgent production fix | "Build the fix in Hotfix, deploy it to Production." After approval: "Back-promote it to QA and UAT so the fix isn't lost." |
| A deployment failed | "Why did the last deployment to QA fail? Fix it and validate again." (or the `fix_failed_deployment` prompt) |
| Need test data in QA | "Dry-run the Accounts-to-QA migration plan, then run it." Plans are created on the **Data** screen. |
| Test in a clean org | "Create a scratch org, push the project, and run the Apex tests." Needs a Dev Hub saved as an environment. |

## Two agents, two features at once

Two agents can work in parallel. They share one OpenDeployer, so both see the same orgs, stories, and approvals. Give each agent **its own working folder** and, ideally, **its own dev org**.

| | Agent A | Agent B |
| --- | --- | --- |
| Feature | US-0007 (discount field) | US-0008 (approval flow) |
| Working folder | `sales-app` | a second clone, `sales-app-b` |
| Dev org | Dev-1 | Dev-2 |
| Moves work to | QA → UAT → Production | QA → UAT → Production |

What to say to each:

- Agent A: "Work only on US-0007 in Dev-1. Deploy to QA when it validates."
- Agent B: "Work only on US-0008 in Dev-2. Deploy to QA when it validates."
- When both are ready, ask **one** agent: "Promote US-0007 and US-0008 to UAT." Then they don't compete for the pipeline.

What OpenDeployer handles for you:

- **One deployment per org at a time.** If both agents deploy to QA together, the second gets `target_busy` and waits for the first.
- **One Git action per project at a time.** A second agent gets `project_busy` and tries again after a moment.
- **Promotions don't touch your folders.** Stories are merged in an internal Git folder. If both features change the same file, the promotion stops and lists the conflicting files and stories.
- **Production still needs you.** Each deployment gets its own request on the Approvals screen.

Why separate folders matter: a project has one working folder with one branch checked out. If both agents edit the same folder, one agent switching to its story branch changes the files under the other. OpenDeployer refuses a switch that would throw away uncommitted changes, but the agents would still get in each other's way.

The second clone has its own stories and no pipeline of its own, because stories and pipelines belong to a project. Until you set up a pipeline for it, use one of these:

- Deploy org to org from the second folder's dev org: "Deploy my changes from Dev-2 to QA."
- Have agent B push its feature branch to the shared remote, and run the story and promotion steps from the main project.

## What stays with you

The agent cannot do these; they're on the OpenDeployer screens:

- Approve or reject production deployments and promotions
- Change access levels or turn Agent access on or off
- Log in to orgs, refresh sandboxes, or choose the Dev Hub
- Create pipelines
- Edit data migration plans, run them into production, retry, or roll back

## If the agent gets stuck

| The agent reports | What it means |
| --- | --- |
| `permission_denied` | The org's level is too low for that action. Raise it only if you want the agent to do it |
| `not_found` | The org is set to Off, or the label is misspelled |
| `awaiting_approval` | Approve or reject at `/approvals` |
| `agent_access_off` | Agent access was turned off in Settings |

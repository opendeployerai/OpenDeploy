# Bugfix Requirements Document

## Introduction

Comparing components between two orgs fails in two ways on a real installation:

- **Many components.** On the deployment review screen, every selected component shows "Could not compare" with the message `The Salesforce CLI could not be started: spawn ENAMETOOLONG. Install it from https://developer.salesforce.com/tools/salesforcecli.` The retrieve passes every component as its own `--metadata` argument. With a few hundred components the command line goes past the Windows limit of 32,767 characters, and the process cannot be created. OpenDeploy then reports this as a missing CLI, which is wrong: the CLI is installed.
- **Any component, newer CLI.** In the change source dialog ("Source" on the change selection screen), comparing one Flow fails with `Could not compare: The path "force-app", specified in sfdx-project.json, does not exist. Be sure this directory is included in your project root.` The Staging_Project's `sfdx-project.json` declares a `force-app` package directory, but OpenDeploy never creates that folder. Current Salesforce CLI versions check that package directories exist before a retrieve.

Both defects come from code shared by the deployment review comparison, the change source dialog, and the deployment's staging retrieve. The `retrieve` method in `lib/salesforce/cli-gateway.ts` builds the argument list. `createStagingProject` in `lib/salesforce/staging.ts` creates the Staging_Project. `spawnSf` in `lib/salesforce/cli-runner.ts` classifies spawn errors. The same long argument list is built for `retrieveToProject` when a Project_Retrieve selects many Changes.

## Bug Analysis

### Current Behavior (Defect)

1.1 WHEN a retrieve is requested for a set of Changes whose `--metadata` arguments make the full command line longer than the operating system allows THEN the system fails to start the Salesforce_CLI process and marks every Change in that retrieve as "Could not compare"

1.2 WHEN a Project_Retrieve is requested for a set of Changes whose `--metadata` arguments make the full command line longer than the operating system allows THEN the system fails to start the Salesforce_CLI process and the Project_Retrieve fails

1.3 WHEN starting the Salesforce_CLI process fails with a spawn error other than "file not found" or "permission denied", such as `ENAMETOOLONG` or `E2BIG` THEN the system reports the error as "The Salesforce CLI could not be started" with the instruction to install the CLI

1.4 WHEN a comparison, change source view, validation, or deployment retrieves Changes into a Staging_Project with a Salesforce_CLI version that checks package directories THEN the system fails the retrieve with "The path "force-app", specified in sfdx-project.json, does not exist"

### Expected Behavior (Correct)

2.1 WHEN a retrieve is requested for a set of Changes whose `--metadata` arguments would make the command line longer than the safe command line budget THEN the system SHALL write the Changes to a `package.xml` manifest inside the Staging_Project and run the retrieve with `--manifest`, so that every Change is retrieved by one command

2.2 WHEN a Project_Retrieve is requested for a set of Changes whose `--metadata` arguments would make the command line longer than the safe command line budget THEN the system SHALL write the Changes to a `package.xml` manifest in a staging folder outside the Project_Root and run the retrieve with `--manifest`

2.3 WHEN starting the Salesforce_CLI process fails with a spawn error other than `ENOENT` or `EACCES` THEN the system SHALL report it as a command failure that names the error code, and SHALL NOT tell the Local_User to install the Salesforce_CLI

2.4 WHEN the system creates a Staging_Project THEN the system SHALL create every package directory that its `sfdx-project.json` declares, so that the retrieve succeeds with Salesforce_CLI versions that check package directories

### Unchanged Behavior (Regression Prevention)

3.1 WHEN a retrieve or Project_Retrieve is requested for a set of Changes whose `--metadata` arguments fit within the safe command line budget THEN the system SHALL CONTINUE TO pass each Change as a `--metadata` argument, with the same argument list as before

3.2 WHEN a retrieve finishes THEN the system SHALL CONTINUE TO map each retrieved file to its `Type:FullName` change id and report per-Change problems, whether the Changes were passed as arguments or in a manifest

3.3 WHEN a Change id is not a valid `Type:FullName` identifier THEN the system SHALL CONTINUE TO reject it before any command or manifest is built

3.4 WHEN the Salesforce_CLI executable is missing or not executable (`ENOENT` or `EACCES`) THEN the system SHALL CONTINUE TO report that the Salesforce_CLI is not installed, with the link to the installation instructions

3.5 WHEN a Project_Retrieve runs THEN the system SHALL CONTINUE TO run the Salesforce_CLI with the Project_Root as the working directory and SHALL NOT write any manifest or other file into the Project_Root

3.6 WHEN a Staging_Project is created, compared, or deleted THEN the system SHALL CONTINUE TO keep it inside the staging folder of the Data_Directory, named only by a deployment id or UUID, and delete it when the comparison or deployment finishes

3.7 WHEN a Project_Retrieve uses a manifest selected by the Local_User or selects metadata types THEN the system SHALL CONTINUE TO use the same argument list as before

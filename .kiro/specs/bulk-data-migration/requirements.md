# Requirements Document

## Introduction

Developers and release managers often need real records in a sandbox or scratch org to test a feature: accounts with their contacts, opportunities, and custom child records, with the relationships between them intact. Today this means exporting CSVs, loading them in the right order, and fixing lookup IDs by hand, because every record gets a new ID in the target org.

This feature adds a Data_Migrator to OpenDeploy. The Local_User saves a Migration_Plan that names a source and target Environment, the objects to copy, a filter and field list for each object, and masking rules for sensitive fields. OpenDeploy then:

- reads each object's fields from both orgs and orders the objects so that parents load before children,
- exports the records from the source with Bulk API 2.0 (`sf data export bulk`),
- masks sensitive fields, rewrites lookup fields to the new target IDs, and loads the records with Bulk API 2.0 (`sf data import bulk` or `sf data upsert bulk`),
- records which target record came from which source record (the ID_Map) by matching each Bulk API result row to its source row by content, and
- reports per-record errors, lets the Local_User retry failed records, and can roll back the records a run inserted.

The Local_User can also compare data between two orgs without changing either one. A Data_Comparison exports an object from both orgs, matches records by a Match_Key, and reports which records exist only in the source, only in the target, or in both with the same or different field values. The records that exist only in the source can then be copied with a Migration_Run.

This feature builds on the `salesforce-cli-integration` and `mcp-server` specs and follows the background-operation and Monitor_Lease patterns of the `org-lifecycle-management` spec.

Scope decisions:
- Bulk API 2.0 does not return results in the order the rows were sent. OpenDeploy matches result rows to source rows by the Row_Fingerprint of the values sent, and it does not add fields to the target org. When several rows in one Load_Job have the same fingerprint, they are identical in every loaded field. Pairing them with their result rows in any one-to-one order gives the same target data, so OpenDeploy pairs them in file order (Requirement 8.7).
- Only insert and upsert on an existing external ID field are supported. Update-only loads, hard deletes, and clearing target records before a load are out of scope.
- Files, attachments, and content (`ContentVersion`, `Attachment`, `Document`), metadata, users, and setup objects are out of scope. Users and record types can be lookup targets through Lookup_Rules, but they are not copied.
- Rollback deletes only the records that a run inserted. Records that an upsert updated are not restored to their earlier values.
- A Dry_Run exports and transforms data but loads nothing.
- Agents can list plans, run Dry_Runs and Data_Comparisons, and run plans whose target is not a Production_Environment. Creating, editing, and deleting plans, retries, rollback, and any run against a Production_Environment are available only on the OpenDeploy screens.
- A Data_Comparison only reads both orgs. Updating target records whose values differ from the source (a sync) is out of scope. Only the records that exist only in the source can be copied from a comparison.

## Glossary

Terms defined in the `salesforce-cli-integration` requirements (OpenDeploy, Local_User, Data_Directory, Local_Database, Storage_Interface, CLI_Runner, Org_Registry, Deployment_Assistant, Salesforce_CLI, Authorized_Org, Environment, Production_Environment, Org_Data_Source, Final_Status) and the `mcp-server` requirements (MCP_Server, Agent, Agent_Access_Level, Effective_Access_Level, Agent_Activity_Log, Idempotency_Key, Error_Code, Monitor_Lease) keep their meaning here.

- **Data_Migrator**: The OpenDeploy server module that validates Migration_Plans and runs Dry_Runs, Migration_Runs, retries, and Rollbacks through the CLI_Runner.
- **Data_Migration_Screen**: The OpenDeploy screen where the Local_User creates, edits, dry-runs, runs, retries, and rolls back Migration_Plans.
- **Migration_Plan**: A stored, named plan with a source Environment, a target Environment, a list of Plan_Objects, Masking_Rules, Lookup_Rules, and run options.
- **Plan_Object**: One object in a Migration_Plan, identified by its API name, with a SOQL_Filter, a list of selected fields, and an Operation.
- **SOQL_Filter**: The optional `WHERE` condition and optional record limit that select which source records of a Plan_Object are exported.
- **Operation**: How a Plan_Object's records are written to the target org: insert, or upsert on an External_Id_Field.
- **External_Id_Field**: A field marked as External ID in the target object that exists with the same API name in the source object.
- **Field_Describe**: The field list of an object in one org, read with `sf sobject describe`, with each field's name, type, length, createable flag, updateable flag, nillable flag, external ID flag, and referenced objects.
- **In_Plan_Lookup**: A selected lookup or master-detail field of a Plan_Object whose referenced object is also a Plan_Object of the same Migration_Plan.
- **External_Lookup**: A selected lookup or master-detail field of a Plan_Object whose referenced object is not a Plan_Object of the same Migration_Plan.
- **Lookup_Rule**: The rule for one External_Lookup: match the referenced record by a field whose value is the same in both orgs, use one fixed target record id, or leave the field blank.
- **Load_Order**: The order in which Plan_Objects are loaded, in which every Plan_Object comes after the Plan_Objects that its non-deferred In_Plan_Lookups reference.
- **Deferred_Lookup**: An In_Plan_Lookup that is left blank during the first load and set by a second-pass update after the referenced records exist, used for self-references and dependency cycles.
- **Mapped_Object**: A Plan_Object that at least one In_Plan_Lookup references, so its target IDs must be known before the records that reference it can load.
- **ID_Map**: The stored pairs of source record id and target record id, per Plan_Object, produced by the Migration_Runs between one source org and one target org.
- **Row_Fingerprint**: A hash of the field values of one row exactly as they are written to a Load_Job's CSV file, in header order.
- **Masking_Rule**: A rule that changes the values of one selected string, textarea, email, phone, or URL field before they are loaded: replace with a fixed value, scramble, replace with a masked email, or set blank.
- **Dry_Run**: A run of a Migration_Plan that describes, counts, exports, masks, and rewrites the records and checks the result, but loads nothing into the target org.
- **Migration_Run**: A stored execution of a Migration_Plan against the target org, made of Run_Steps.
- **Retry_Run**: A Migration_Run that loads only the rows that failed or were not processed in an earlier Migration_Run.
- **Run_Step**: One stage of a Migration_Run for one Plan_Object: export, load, or deferred update.
- **Load_Job**: One Bulk API 2.0 ingest job started by a Run_Step.
- **Error_File**: A CSV file of the rows that failed in a Run_Step, with the source record id, the error message, and the transformed field values of each row.
- **Rollback**: An operation that deletes, in reverse Load_Order, the target records that a Migration_Run and its Retry_Runs inserted.
- **Migration_Workspace**: The folder `<Data_Directory>/migrations/<Migration_Run id>` that holds a run's exported, transformed, and result files.
- **Data_Comparison**: A stored, read-only comparison of the records of one or more objects between a source Environment and a target Environment, started from a Migration_Plan or for a single object.
- **Match_Key**: The way a Data_Comparison pairs a source record with a target record for one object: the ID_Map, an External_Id_Field, or a Composite_Key.
- **Composite_Key**: A list of one to three fields, chosen by the Local_User, whose combined values identify a record in both orgs.
- **Compared_Fields**: The fields of an object whose values a Data_Comparison compares for each matched pair of records.
- **Comparison_Category**: The result for one record key in a Data_Comparison: only in source, only in target, identical, different, or duplicate key.
- **Comparison_Workspace**: The folder `<Data_Directory>/comparisons/<Data_Comparison id>` that holds a comparison's exported and result files.

## Requirements

### Requirement 1: Create and save Migration_Plans

**User Story:** As a developer, I want to save a reusable plan for copying data between two orgs, so that I can seed a new sandbox or scratch org the same way every time.

#### Acceptance Criteria

1. THE Data_Migration_Screen SHALL list the saved Migration_Plans with their name, source Environment label, target Environment label, number of Plan_Objects, and the status and finish time of their latest Migration_Run.
2. WHEN the Local_User creates a Migration_Plan, THE Data_Migrator SHALL require a name, a source Environment, and a target Environment.
3. IF the Local_User enters a Migration_Plan name that is empty, longer than 80 characters, or used by another Migration_Plan ignoring case, THEN THE Data_Migrator SHALL reject the name and explain the rule that was broken.
4. IF the source and target of a Migration_Plan are the same Environment, THEN THE Data_Migrator SHALL reject the Migration_Plan.
5. WHEN the Local_User saves a Migration_Plan, THE Data_Migrator SHALL store its name, Environments, Plan_Objects, Masking_Rules, Lookup_Rules, and run options in the Local_Database.
6. WHEN the Local_User duplicates a Migration_Plan, THE Data_Migrator SHALL store a copy with a new name and the same contents.
7. WHEN the Local_User deletes a Migration_Plan, THE Data_Migrator SHALL remove the plan and keep its Migration_Runs, ID_Map entries, and Error_Files until their retention ends.
8. WHILE a Migration_Run of a Migration_Plan is running, THE Data_Migrator SHALL prevent the Local_User from editing or deleting that Migration_Plan.

### Requirement 2: Choose objects, filters, and fields

**User Story:** As a developer, I want to pick which objects, records, and fields to copy, so that I move only the data my test needs.

#### Acceptance Criteria

1. WHEN the Local_User adds a Plan_Object, THE Data_Migrator SHALL offer the objects that exist in both the source and target orgs and are createable in the target org.
2. THE Data_Migrator SHALL exclude from the offered objects `User`, `Group`, `RecordType`, `Profile`, `PermissionSet`, `ContentVersion`, `ContentDocument`, `Attachment`, and `Document`, and every object whose API name ends in `__mdt`, `__e`, `__b`, `__x`, `History`, `Share`, or `Feed`.
3. WHEN the Local_User adds a Plan_Object, THE Data_Migrator SHALL read the Field_Describe of the object in both orgs.
4. THE Data_Migrator SHALL preselect, for a new Plan_Object, every field that exists in both orgs with the same API name and a compatible type and that is createable in the target org.
5. THE Data_Migrator SHALL NOT offer for selection a field that is not createable in the target org, and SHALL show why the field cannot be selected.
6. IF a selected field's type in the source org is not compatible with its type in the target org, THEN THE Data_Migrator SHALL mark the field as incompatible and exclude it from the load.
7. THE Data_Migrator SHALL accept, for each Plan_Object, a SOQL_Filter made of a `WHERE` condition and an optional record limit from 1 to 10,000,000.
8. IF a SOQL_Filter condition contains a semicolon, a subquery, or one of the keywords `FROM`, `GROUP BY`, `HAVING`, `ORDER BY`, `LIMIT`, `OFFSET`, `FOR UPDATE`, or `WITH` outside a quoted string, THEN THE Data_Migrator SHALL reject the filter and explain what is not allowed.
9. WHEN the Local_User saves a SOQL_Filter, THE Data_Migrator SHALL run a `SELECT COUNT()` query with that filter in the source org and show the record count or the error that Salesforce reported.
10. THE Data_Migrator SHALL let the Local_User choose, for each Plan_Object, the insert Operation or the upsert Operation with an External_Id_Field.
11. IF the Local_User chooses upsert with a field that is not marked as External ID in the target object or does not exist in the source object, THEN THE Data_Migrator SHALL reject the choice.

### Requirement 3: Resolve relationships and Load_Order

**User Story:** As a developer, I want OpenDeploy to work out the load order and keep relationships between the records I copy, so that child records point to the right parents in the target org.

#### Acceptance Criteria

1. THE Data_Migrator SHALL classify each selected lookup and master-detail field of each Plan_Object as an In_Plan_Lookup or an External_Lookup from the source org's Field_Describe.
2. THE Data_Migrator SHALL compute a Load_Order in which every Plan_Object comes after each Plan_Object that its non-deferred In_Plan_Lookups reference.
3. WHEN the In_Plan_Lookups of a Migration_Plan form a cycle, including a field that references its own object, THE Data_Migrator SHALL make nillable, non-master-detail fields of the cycle Deferred_Lookups until the remaining In_Plan_Lookups form no cycle.
4. IF a cycle of In_Plan_Lookups contains only fields that are master-detail or not nillable in the target org, THEN THE Data_Migrator SHALL reject the Migration_Plan and name the objects and fields in the cycle.
5. THE Data_Migration_Screen SHALL show the Load_Order and mark each Deferred_Lookup.
6. WHEN a Plan_Object's rows are transformed for loading, THE Data_Migrator SHALL replace the value of each non-deferred In_Plan_Lookup with the target record id that the ID_Map holds for the source id in that field.
7. IF a non-deferred In_Plan_Lookup value has no entry in the ID_Map, THEN THE Data_Migrator SHALL leave the field blank when it is nillable in the target org and otherwise fail that row with a message stating that the referenced record was not migrated.

### Requirement 4: Resolve lookups to records outside the plan

**User Story:** As a developer, I want to say how lookups to users, record types, and other objects that I am not copying are filled, so that the copied records are valid in the target org.

#### Acceptance Criteria

1. THE Data_Migrator SHALL require a Lookup_Rule for each selected External_Lookup.
2. THE Data_Migrator SHALL use, as the default Lookup_Rule for `RecordTypeId`, a match on `DeveloperName` among the record types of the same object.
3. THE Data_Migrator SHALL use, as the default Lookup_Rule for `OwnerId` and other lookups to `User`, the fixed id of the user that the target Environment is authorized as.
4. THE Data_Migrator SHALL use, as the default Lookup_Rule for every other External_Lookup, leaving the field blank when it is nillable in the target org.
5. WHEN a Lookup_Rule matches by a field, THE Data_Migrator SHALL query the referenced object in both orgs for record ids and match field values, and replace each source id with the target id whose match field value is equal.
6. IF a match-by-field Lookup_Rule finds no target record or more than one target record for a source value, THEN THE Data_Migrator SHALL apply the rule's fallback, which is either leave blank or fail the row, and count the affected rows.
7. IF a fixed-id Lookup_Rule names a value that is not a 15 or 18 character Salesforce id of a record of the referenced object in the target org, THEN THE Data_Migrator SHALL reject the rule.

### Requirement 5: Mask sensitive data

**User Story:** As a release manager, I want to mask personal data when I copy records from production to a sandbox, so that test orgs do not hold real customer details.

#### Acceptance Criteria

1. THE Data_Migrator SHALL let the Local_User add one Masking_Rule to each selected field whose type is string, textarea, email, phone, or URL.
2. WHERE a Masking_Rule replaces with a fixed value, THE Data_Migrator SHALL load that value in place of every non-blank source value of the field.
3. WHERE a Masking_Rule scrambles, THE Data_Migrator SHALL replace each letter with a random letter of the same case and each digit with a random digit, and keep every other character and the value length.
4. WHERE a Masking_Rule replaces with a masked email, THE Data_Migrator SHALL load `masked+<lower-case source record id>@example.invalid` in place of every non-blank source value of the field.
5. WHERE a Masking_Rule sets blank, THE Data_Migrator SHALL load an empty value for the field.
6. IF a Masking_Rule would set blank a field that is not nillable in the target org, THEN THE Data_Migrator SHALL reject the rule.
7. IF a masked value is longer than the target field's length, THEN THE Data_Migrator SHALL truncate it to the field length.
8. WHERE the source Environment is a Production_Environment and the target Environment is not, THE Data_Migration_Screen SHALL suggest Masking_Rules for selected email and phone fields and for the standard name fields of `Contact`, `Lead`, and person accounts.
9. THE Data_Migrator SHALL apply Masking_Rules before it computes Row_Fingerprints and before it writes transformed rows to the Migration_Workspace.
10. THE Data_Migrator SHALL NOT write the unmasked value of a field that has a Masking_Rule to an Error_File, a log, or a tool result.

### Requirement 6: Dry run

**User Story:** As a developer, I want to check a plan without loading anything, so that I find mapping problems before I touch the target org.

#### Acceptance Criteria

1. WHEN the Local_User starts a Dry_Run, THE Data_Migrator SHALL read the Field_Describes, compute the Load_Order, export the records of every Plan_Object, and apply Masking_Rules and Lookup_Rules, without starting any Load_Job.
2. WHEN a Dry_Run finishes, THE Data_Migration_Screen SHALL show, for each Plan_Object, the number of records exported, the number of rows that would be loaded, the excluded and incompatible fields, and the number of rows whose External_Lookups would be left blank or would fail.
3. WHEN a Dry_Run finishes, THE Data_Migration_Screen SHALL show the total number of rows that would be loaded and the number of Load_Jobs that would be started.
4. IF a Dry_Run finds a problem that would stop a Migration_Run, THEN THE Data_Migration_Screen SHALL list the problem with its Plan_Object and field.
5. WHEN a Dry_Run finishes, THE Data_Migrator SHALL delete the Dry_Run's exported and transformed files.
6. THE Data_Migrator SHALL NOT start any command that writes to the target org during a Dry_Run.

### Requirement 7: Export source records

**User Story:** As a developer, I want OpenDeploy to export large numbers of records reliably, so that the migration works for real data volumes.

#### Acceptance Criteria

1. WHEN a Migration_Run or Dry_Run exports a Plan_Object, THE Data_Migrator SHALL run `sf data export bulk` against the source org with a query of the `Id` field, the selected fields, the match fields its Lookup_Rules need, and the SOQL_Filter, writing CSV output to the Migration_Workspace.
2. THE Data_Migrator SHALL export every Plan_Object of a Migration_Run before it starts the run's first Load_Job.
3. IF an export fails, THEN THE Data_Migrator SHALL set the Run_Step to failed with the error message that the Salesforce_CLI reported and SHALL NOT start any Load_Job of that Migration_Run.
4. IF the OpenDeploy server restarts while an export runs, THEN THE Data_Migrator SHALL continue the export from the Bulk API job id stored in the Local_Database.

### Requirement 8: Load records and build the ID_Map

**User Story:** As a developer, I want OpenDeploy to load records in bulk and keep track of their new IDs, so that child records can point to the right parents.

#### Acceptance Criteria

1. WHEN a Migration_Run loads a Plan_Object, THE Data_Migrator SHALL write the transformed rows, without the source `Id` column, to CSV files in the Migration_Workspace and start Load_Jobs with `sf data import bulk` for insert or `sf data upsert bulk` for upsert.
2. THE Data_Migrator SHALL split a Plan_Object's rows into Load_Jobs of at most 100 MB of CSV data each.
3. THE Data_Migrator SHALL load Plan_Objects in Load_Order and start loading a Plan_Object only after every Plan_Object that it depends on has finished loading.
4. WHEN a Load_Job finishes, THE Data_Migrator SHALL read its successful, failed, and unprocessed results with `sf data bulk results`.
5. IF the OpenDeploy server restarts while a Load_Job runs, THEN THE Data_Migrator SHALL continue tracking the Load_Job from the Bulk API job id stored in the Local_Database.
6. WHEN a Load_Job of a Mapped_Object finishes, THE Data_Migrator SHALL match each successful result row to a source row of that Load_Job with the same Row_Fingerprint, computed from the result row's echoed values, and store the source id and the result row's `sf__Id` in the ID_Map.
7. WHEN several source rows of one Load_Job have the same Row_Fingerprint, THE Data_Migrator SHALL pair them with the result rows of that Row_Fingerprint one to one, in file order.
8. IF a result row matches no unpaired source row of its Load_Job, THEN THE Data_Migrator SHALL record its target id as unmapped, count it, and show the count in the Run_Step.
9. WHEN a Load_Job finishes, THE Data_Migrator SHALL store the `sf__Id` and `sf__Created` values of each successful row for Rollback.
10. WHEN a Load_Job finishes, THE Data_Migrator SHALL match each failed and unprocessed result row to its source row in the same way as successful rows, so that each Error_File row names its source record id.

### Requirement 9: Set Deferred_Lookups

**User Story:** As a developer, I want self-references and circular references between copied objects set after all records exist, so that hierarchies like parent accounts survive the copy.

#### Acceptance Criteria

1. WHEN every Plan_Object of a Migration_Run has finished loading, THE Data_Migrator SHALL run, for each Plan_Object with Deferred_Lookups, a second-pass update with `sf data update bulk` that sets each Deferred_Lookup to the target id that the ID_Map holds.
2. THE Data_Migrator SHALL include in a second-pass update only the records that have a target id in the ID_Map and at least one Deferred_Lookup value whose source id has a target id in the ID_Map.
3. IF a second-pass update row fails, THEN THE Data_Migrator SHALL record the failure in the Run_Step's Error_File and keep the record that was already loaded.

### Requirement 10: Show progress and errors, and retry failed records

**User Story:** As a developer, I want to see how a migration is going and fix failed records without starting over, so that one bad record does not cost me the whole run.

#### Acceptance Criteria

1. WHILE a Migration_Run is running, THE Data_Migration_Screen SHALL show each Run_Step with its Plan_Object, kind, status, and the numbers of rows processed, succeeded, and failed.
2. WHEN a Run_Step has failed or unprocessed rows, THE Data_Migrator SHALL write an Error_File with the source record id, the error message, and the transformed field values of each such row.
3. WHEN the Local_User downloads an Error_File, THE OpenDeploy SHALL serve the file only to requests that pass the existing Host and Origin checks.
4. THE Data_Migrator SHALL continue to load later Plan_Objects after a Run_Step has failed rows.
5. WHEN every Run_Step of a Migration_Run has finished, THE Data_Migrator SHALL set the Migration_Run status to succeeded when no row failed, to partially succeeded when some rows failed, and to failed when a Run_Step could not run.
6. WHEN the Local_User retries a finished Migration_Run that has failed or unprocessed rows, THE Data_Migrator SHALL start a Retry_Run that loads only those rows, rewrites their In_Plan_Lookups from the ID_Map, and adds its results to the ID_Map.
7. WHEN the Local_User cancels a running Migration_Run, THE Data_Migrator SHALL start no further Load_Jobs, record the results of the Load_Job that is running when it finishes, and set the Migration_Run status to canceled.

### Requirement 11: Skip records that were already migrated

**User Story:** As a developer, I want to run the same plan again without creating duplicates, so that I can top up a sandbox with new records.

#### Acceptance Criteria

1. THE Data_Migrator SHALL store each ID_Map entry with the source org id, the target org id, the Plan_Object, and the Migration_Run that created it.
2. WHERE the "Skip migrated records" run option is on, WHEN a Migration_Run starts, THE Data_Migrator SHALL skip each source record that has a valid ID_Map entry for the same source org, target org, and object.
3. THE Data_Migrator SHALL treat an ID_Map entry as valid only when it has not been rolled back and its target record still exists in the target org at the start of the Migration_Run.
4. WHEN a Migration_Run skips records, THE Data_Migrator SHALL use their ID_Map entries to rewrite the In_Plan_Lookups of other records and show the number of skipped records per Plan_Object.
5. THE Data_Migrator SHALL turn the "Skip migrated records" option on for new Migration_Plans.

### Requirement 12: Roll back a Migration_Run

**User Story:** As a developer, I want to undo a migration that went wrong, so that I can clean the target org and try again.

#### Acceptance Criteria

1. WHEN the Local_User asks to roll back a finished Migration_Run, THE Data_Migration_Screen SHALL show, for each Plan_Object, the number of records that the run and its Retry_Runs inserted and the number of records they updated.
2. WHEN the Local_User confirms a Rollback, THE Data_Migrator SHALL delete the records that the Migration_Run and its Retry_Runs inserted, with `sf data delete bulk`, in reverse Load_Order.
3. THE Data_Migrator SHALL NOT delete or change the records that an upsert updated during the Migration_Run, and the Data_Migration_Screen SHALL state that those records keep their migrated values.
4. WHEN a record that a Rollback deletes no longer exists in the target org, THE Data_Migrator SHALL count it as already deleted rather than failed.
5. WHEN a Rollback finishes, THE Data_Migrator SHALL mark the deleted records' ID_Map entries as rolled back.
6. IF a Rollback fails for some records, THEN THE Data_Migrator SHALL write an Error_File of those records and keep their ID_Map entries active.
7. IF the stored Rollback data of a Migration_Run has passed its retention, THEN THE Data_Migrator SHALL refuse to roll it back and state that the Rollback data has expired.

### Requirement 13: Run migrations safely

**User Story:** As a release manager, I want data migrations to follow strict safety rules, so that nobody overwrites production data by accident and copied data does not linger on disk.

#### Acceptance Criteria

1. IF the source or target Environment of a Migration_Plan is unavailable or removed, THEN THE Data_Migrator SHALL prevent Dry_Runs, Migration_Runs, Retry_Runs, and Rollbacks of that plan and show the reason.
2. WHERE the target Environment is a Production_Environment, WHEN the Local_User starts a Migration_Run, Retry_Run, or Rollback, THE Data_Migration_Screen SHALL require the Local_User to type the target Environment's label.
3. IF the typed label does not exactly match the target Environment's label, THEN THE Data_Migrator SHALL NOT start the Migration_Run, Retry_Run, or Rollback.
4. THE Data_Migrator SHALL run only describe, query, and export commands against the source org.
5. IF a Migration_Run, Retry_Run, or Rollback with the same target Environment is running, THEN THE Data_Migrator SHALL refuse to start another one and name the running one.
6. THE Data_Migrator SHALL create each Migration_Workspace inside the `migrations` folder of the Data_Directory, name it only from the Migration_Run id, and refuse any file path that resolves outside it.
7. WHERE OpenDeploy runs on Linux or macOS, THE Data_Migrator SHALL create Migration_Workspace folders with mode 0700 and files with mode 0600.
8. WHEN a Migration_Run reaches a Final_Status, THE Data_Migrator SHALL delete its exported and transformed files and keep its Error_Files and Rollback data.
9. WHEN the OpenDeploy server starts, THE Data_Migrator SHALL delete Error_Files and Rollback data older than 30 days.
10. THE Data_Migrator SHALL accept an object or field API name as part of a command or query only when it appears in the Field_Describe of the org that the command runs against.
11. THE Data_Migrator SHALL put a SOQL_Filter into a query only after it passes the checks in Requirement 2.8.
12. THE Data_Migrator SHALL run every Salesforce_CLI command of this feature through the CLI_Runner.

### Requirement 14: Agent access to data migration

**User Story:** As a developer who codes with an AI agent, I want my agent to seed a test org from a saved plan, so that it can prepare test data for the feature it is building.

#### Acceptance Criteria

1. THE MCP_Server and the Deployment_Assistant SHALL offer tools to list Migration_Plans, read one Migration_Plan, start a Dry_Run, start a Migration_Run, read a Migration_Run, start a Data_Comparison, and read a Data_Comparison's counts.
2. THE MCP_Server SHALL allow the list and read tools, Dry_Runs, and Data_Comparisons only when the Effective_Access_Level of the source and target Environments is `read-only` or higher.
3. THE MCP_Server SHALL allow an Agent to start a Migration_Run only when the source Environment's Agent_Access_Level is `read-only` or higher and the target Environment's Agent_Access_Level is `non-production` or higher.
4. IF an Agent asks to start a Migration_Run whose target is a Production_Environment, THEN THE MCP_Server SHALL refuse with an Error_Code stating that production data migrations must be started on the Data_Migration_Screen, and SHALL NOT create an approval request.
5. WHEN an Agent starts a Migration_Run with an Idempotency_Key that it used before for a Migration_Run, THE MCP_Server SHALL return the earlier Migration_Run instead of starting another.
6. THE MCP_Server and the Deployment_Assistant SHALL return counts, statuses, and error messages in migration tool results, and SHALL NOT return record field values.
7. THE MCP_Server and the Deployment_Assistant SHALL NOT offer tools to create, edit, or delete Migration_Plans, start Retry_Runs, roll back Migration_Runs, or copy records from a Data_Comparison.
8. THE MCP_Server SHALL record each migration tool call in the Agent_Activity_Log.

### Requirement 15: Compare data between orgs

**User Story:** As a developer, I want to compare the records of an object between two orgs, so that I can see what is missing or different before I migrate or test.

#### Acceptance Criteria

1. THE Data_Migration_Screen SHALL let the Local_User start a Data_Comparison either for all Plan_Objects of a Migration_Plan or for one object between any two saved Environments.
2. WHEN the Local_User starts a Data_Comparison for one object, THE Data_Migrator SHALL ask for the object, the Compared_Fields, a SOQL_Filter, and a Match_Key.
3. THE Data_Migrator SHALL apply the same SOQL_Filter in both orgs unless the Local_User enters a separate filter for the target org.
4. THE Data_Migrator SHALL use, as the default Match_Key of an object, the Plan_Object's External_Id_Field when its Operation is upsert, otherwise the ID_Map when it has entries for that object between the two orgs, otherwise no default.
5. IF an object has no Match_Key, THEN THE Data_Migrator SHALL require the Local_User to choose an External_Id_Field or a Composite_Key before the Data_Comparison starts.
6. THE Data_Migrator SHALL offer as Compared_Fields only the fields that exist in both orgs' Field_Describes with compatible types, and SHALL exclude fields that have a Masking_Rule unless the Local_User includes them.
7. WHEN a Data_Comparison runs, THE Data_Migrator SHALL export the object from both orgs with `sf data export bulk`, using the `Id` field, the Match_Key fields, and the Compared_Fields.
8. THE Data_Migrator SHALL put every exported source record key and target record key in exactly one Comparison_Category: only in source, only in target, identical, different, or duplicate key.
9. IF a Match_Key value occurs more than once among the exported records of one org, THEN THE Data_Migrator SHALL put that key in the duplicate key category and SHALL NOT compare its records.
10. WHEN a Data_Comparison compares an In_Plan_Lookup or External_Lookup field, THE Data_Migrator SHALL translate the source id to a target id through the ID_Map or the field's Lookup_Rule before comparing, and SHALL mark the field as not comparable for a record whose source id cannot be translated.
11. THE Data_Migrator SHALL compare field values after trimming text, comparing numbers by numeric value, comparing date-times in UTC, and treating blank and null as equal.
12. WHEN a Data_Comparison finishes, THE Data_Migration_Screen SHALL show the number of record keys in each Comparison_Category per object, and for each different record the fields whose values differ with the source and target values.
13. WHEN the Local_User exports a Data_Comparison, THE Data_Migrator SHALL produce a CSV file with one row per record key, its Comparison_Category, the source and target record ids, and the names of the fields that differ.
14. THE Data_Migrator SHALL run only describe, query, and export commands against both orgs during a Data_Comparison.
15. THE Data_Migrator SHALL compare objects of up to 2,000,000 records per org without holding all exported records in memory at once.
16. IF the OpenDeploy server restarts while a Data_Comparison runs, THEN THE Data_Migrator SHALL continue its exports from the Bulk API job ids stored in the Local_Database.
17. THE Data_Migrator SHALL create each Comparison_Workspace inside the `comparisons` folder of the Data_Directory with the same naming, containment, and file mode rules as a Migration_Workspace.
18. WHEN the OpenDeploy server starts, THE Data_Migrator SHALL delete Data_Comparison results older than 7 days.

### Requirement 16: Copy missing records from a comparison

**User Story:** As a developer, I want to copy the records that a comparison found only in the source org, so that I can fill the gaps without migrating everything again.

#### Acceptance Criteria

1. WHEN a Data_Comparison started from a Migration_Plan has records only in the source, THE Data_Migration_Screen SHALL offer to copy them.
2. WHEN the Local_User confirms the copy, THE Data_Migrator SHALL start a Migration_Run of that Migration_Plan that loads only the source records in the only in source category, and that rewrites their In_Plan_Lookups from the ID_Map.
3. WHEN a Data_Comparison matched records through a Composite_Key or External_Id_Field, THE Data_Migrator SHALL add the matched pairs to the ID_Map before the copy starts, so that copied child records can reference matched parents.
4. IF the Data_Comparison finished more than 24 hours before the Local_User asks to copy, THEN THE Data_Migrator SHALL require a new Data_Comparison before copying.
5. THE Data_Migrator SHALL apply the Migration_Plan's Masking_Rules, Lookup_Rules, and the safety rules of Requirement 13 to a copy from a Data_Comparison.

### Requirement 17: Sample mode

**User Story:** As a developer, I want to try data migration and comparison with sample orgs, so that I can learn the screens and run tests without touching a real org.

#### Acceptance Criteria

1. WHERE the Org_Data_Source is `sample`, THE Data_Migrator SHALL use built-in sample objects, Field_Describes, and records, and simulate exports, Load_Jobs, results, and deletions without starting a Salesforce_CLI process.
2. WHERE the Org_Data_Source is `sample`, THE Data_Migrator SHALL return simulated Bulk API results in an order different from the order of the rows sent.
3. WHERE the Org_Data_Source is `sample`, THE Data_Migrator SHALL give the sample target org records that are missing, identical, and different compared with the sample source org.
4. WHERE the Org_Data_Source is `sample`, THE Data_Migrator SHALL store Migration_Plans, Migration_Runs, Data_Comparisons, and ID_Map entries with the `sample` mode and list only records of the current mode.

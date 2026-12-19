// Schema migrations for the Local_Database.
//
// Migrations are embedded as strings so the Next.js bundler includes them.
// Versions must be unique and ascending. Never edit a shipped migration; add a
// new one instead.

export type Migration = {
  version: number
  name: string
  sql: string
}

const MIGRATION_1_SQL = `
create table environments (
  id text primary key,
  username text not null,
  alias text,
  label text not null,
  org_type text not null check (org_type in ('production','sandbox','scratch')),
  instance_url text,
  position integer not null,
  mode text not null check (mode in ('cli','sample')),
  created_at text not null,
  removed_at text
);
create unique index environments_label_active on environments (mode, lower(label)) where removed_at is null;
create unique index environments_username_active on environments (mode, username) where removed_at is null;

create table deployments (
  id text primary key,
  mode text not null check (mode in ('cli','sample')),
  name text not null check (length(name) between 1 and 80),
  source_env_id text not null references environments(id),
  target_env_id text not null references environments(id),
  source_username text not null,
  target_username text not null,
  source_label text not null,
  target_label text not null,
  target_org_type text not null check (target_org_type in ('production','sandbox','scratch')),
  status text not null check (status in ('draft','queued','running','succeeded','failed','canceled')),
  changes text not null default '[]' check (json_type(changes) = 'array'),
  selection_hash text not null,
  deploy_job_id text,
  progress text check (progress is null or json_type(progress) = 'array'),
  errors text not null default '[]' check (json_type(errors) = 'array'),
  test_failures text not null default '[]' check (json_type(test_failures) = 'array'),
  failure_message text,
  validation_status text not null default 'none' check (validation_status in ('none','running','succeeded','failed')),
  validation_job_id text,
  validation_test_level text check (validation_test_level is null or validation_test_level in ('NoTestRun','RunLocalTests','RunAllTestsInOrg')),
  validation_selection_hash text,
  validation_quick_deploy integer not null default 0 check (validation_quick_deploy in (0, 1)),
  validation_errors text not null default '[]' check (json_type(validation_errors) = 'array'),
  validation_test_failures text not null default '[]' check (json_type(validation_test_failures) = 'array'),
  validation_finished_at text,
  created_at text not null,
  started_at text,
  finished_at text,
  last_polled_at text,
  check (source_env_id <> target_env_id)
);
create index deployments_mode_created on deployments (mode, created_at desc);
-- Requirement 2.7: one running deployment per target environment.
create unique index deployments_one_running_per_target on deployments (target_env_id) where status = 'running';

create table conversations (
  id text primary key,
  title text not null default 'New conversation',
  created_at text not null,
  updated_at text not null
);

create table messages (
  id text primary key,
  conversation_id text not null references conversations(id) on delete cascade,
  client_message_id text not null,
  role text not null check (role in ('user','assistant')),
  content text not null default '',
  parts text not null default '[]' check (json_type(parts) = 'array'),
  created_at text not null,
  unique (conversation_id, client_message_id)
);
create index messages_conversation_created on messages (conversation_id, created_at);

create table settings (
  key text primary key,
  value text not null
);
`

// Local projects (Requirements 1.4, 2.1, 3.4, 6.1, 7.1, 12.5).
const MIGRATION_2_SQL = `
create table projects (
  id text primary key,
  mode text not null check (mode in ('cli','sample')),
  label text not null check (length(label) between 1 and 40),
  root text not null,
  default_package_dir text not null,
  version_control integer not null default 0 check (version_control in (0, 1)),
  created_at text not null
);
-- Labels unique per mode (case-insensitive); one registration per Project_Root per mode.
create unique index projects_label_active on projects (mode, lower(label));
create unique index projects_root_active on projects (mode, root);

-- One last-retrieve baseline per project (Requirement 3.4).
create table retrieve_snapshots (
  project_id text primary key references projects(id) on delete cascade,
  source_env_id text,
  source_label text not null,
  component_ids text not null default '[]' check (json_type(component_ids) = 'array'),
  files text not null default '[]' check (json_type(files) = 'array'),
  finished_at text not null
);

-- Deployment_Source columns (Requirements 6.1, 12.5). Existing rows default to an org source.
-- source_project_id is set to null when the project is removed so historical rows
-- survive and keep showing source_project_label.
alter table deployments add column source_kind text not null default 'org'
  check (source_kind in ('org','project','promotion'));
alter table deployments add column source_project_id text references projects(id) on delete set null;
alter table deployments add column source_project_label text;
`

// Migration 3, Git part: per-project Git settings (Requirements 7.5, 8.7, 24.3).
// version_control itself stays on the projects table (migration 2, R7.1); this
// row caches the Git facts the UI shows. The row cascades on project removal
// and is kept when Version_Control is turned off (R7.5).
const MIGRATION_3_GIT_SQL = `
create table project_git (
  project_id text primary key references projects(id) on delete cascade,
  remote_name text,
  remote_url text,
  main_branch text not null default 'main',
  identity_set integer not null default 0 check (identity_set in (0, 1)),
  updated_at text not null
);
`

// Migration 3, deployment source part: the promotion id of a promotion-source
// deployment (R12.4). The worktree path is derived, not stored.
const MIGRATION_3_DEPLOYMENT_SOURCE_SQL = `
alter table deployments add column source_promotion_id text;
`

// Migration 3, pipeline part (Part 2b): user stories, pipelines and stages,
// promotions, pipeline runs and logs, and story stage status (R13.3, R13.4,
// R14.11, R15.1, R15.3, R19.1, R23.1). Story and promotion ids are sequenced
// per project, so those tables use (project_id, id) primary keys; pipeline runs
// keep a global id because a promotion can have several runs (retries).
const MIGRATION_3_PIPELINE_SQL = `
create table user_stories (
  id text not null,
  project_id text not null references projects(id) on delete cascade,
  title text not null check (length(title) between 1 and 80),
  start_stage_id text not null,
  change_list text not null default '[]' check (json_type(change_list) = 'array'),
  created_at text not null,
  primary key (project_id, id)
);

create table story_changes (
  project_id text not null,
  story_id text not null,
  component_id text not null,
  added_at text not null,
  primary key (project_id, story_id, component_id),
  foreign key (project_id, story_id) references user_stories(project_id, id) on delete cascade
);

create table pipelines (
  id text primary key,
  project_id text not null references projects(id) on delete cascade,
  main_branch text not null default 'main',
  auto_validate integer not null default 0 check (auto_validate in (0, 1)),
  created_at text not null
);
create unique index pipelines_one_per_project on pipelines (project_id);

-- Each Environment and each Environment_Branch appears once per pipeline (R13.3);
-- Environment_Branches never use the feature/ or promotion/ prefixes (R13.4).
create table pipeline_stages (
  id text primary key,
  pipeline_id text not null references pipelines(id) on delete cascade,
  position integer not null,
  environment_id text not null,
  env_branch text not null,
  auto_validate integer not null default 0 check (auto_validate in (0, 1)),
  check (env_branch not like 'feature/%' and env_branch not like 'promotion/%')
);
create unique index pipeline_stages_env on pipeline_stages (pipeline_id, environment_id);
create unique index pipeline_stages_branch on pipeline_stages (pipeline_id, env_branch);
create unique index pipeline_stages_position on pipeline_stages (pipeline_id, position);

create table promotions (
  id text not null,
  project_id text not null references projects(id) on delete cascade,
  source_stage_id text not null,
  dest_stage_id text not null,
  story_ids text not null default '[]' check (json_type(story_ids) = 'array'),
  branch text not null,
  state text not null check (state in (
    'created','branch_created','merging','conflict','merged','validating','validated',
    'awaiting_confirmation','deploying','deployed','merging_env','pushing','completed',
    'failed','blocked_merge','canceled')),
  is_back_promotion integer not null default 0 check (is_back_promotion in (0, 1)),
  deployment_id text references deployments(id),
  created_at text not null,
  primary key (project_id, id)
);
-- One active promotion per project (R14.11). The excluded states match
-- INACTIVE_PROMOTION_STATES in lib/pipeline/types.ts.
create unique index promotions_one_active_per_project on promotions (project_id)
  where state not in ('completed','failed','canceled','blocked_merge');

create table promotion_stories (
  project_id text not null,
  promotion_id text not null,
  story_id text not null,
  position integer not null,
  primary key (project_id, promotion_id, story_id),
  foreign key (project_id, promotion_id) references promotions(project_id, id) on delete cascade
);

-- Pipeline_Run records (R15.1) with each Feature_Branch merge result (R15.3).
create table pipeline_runs (
  id text primary key,
  promotion_id text not null,
  project_id text not null references projects(id) on delete cascade,
  source_stage_id text not null,
  dest_stage_id text not null,
  story_ids text not null default '[]' check (json_type(story_ids) = 'array'),
  branch text not null,
  merge_results text not null default '[]' check (json_type(merge_results) = 'array'),
  deployment_id text references deployments(id),
  validation_result text check (validation_result in ('passed','failed')),
  env_merge_result text check (env_merge_result in ('merged','conflict')),
  status text not null check (status in ('running','blocked','failed','succeeded','canceled')),
  started_at text not null,
  finished_at text
);
create index pipeline_runs_promotion on pipeline_runs (promotion_id, started_at desc);

create table pipeline_run_logs (
  run_id text not null references pipeline_runs(id) on delete cascade,
  seq integer not null,
  step text not null,
  level text not null check (level in ('info','warn','error')),
  message text not null,
  at text not null,
  primary key (run_id, seq)
);

-- Story_Stage_Status per (project, story, stage), not_present by default (R23.1).
create table story_stage_status (
  project_id text not null references projects(id) on delete cascade,
  story_id text not null,
  stage_id text not null,
  value text not null default 'not_present' check (value in ('not_present','in_promotion','deployed')),
  promotion_id text,
  updated_at text,
  -- The value and promotion id before in_promotion, restored on failure or cancel (R23.4).
  prior_value text check (prior_value is null or prior_value in ('not_present','in_promotion','deployed')),
  prior_promotion_id text,
  primary key (project_id, story_id, stage_id)
);
`

// Migration 3 is assembled from parts: the Git table, the promotion deployment
// source column, and the pipeline tables.
const MIGRATION_3_SQL = [
  MIGRATION_3_GIT_SQL,
  MIGRATION_3_DEPLOYMENT_SOURCE_SQL,
  MIGRATION_3_PIPELINE_SQL,
].join('\n')

// Migration 4, agent tables (MCP server): settings, access levels, the
// MCP_Token hash, Approval_Requests, Idempotency_Keys, the
// Agent_Activity_Log, Agent_Jobs, origins, and sessions (R2.1, R3.2, R6.1,
// R6.4, R7, R8.1, R16, R18, R23, R24.6, R25.5). It only adds tables, indexes,
// and triggers. Timestamps compared in SQL are integer epoch milliseconds;
// display timestamps are ISO-8601 text.
const MIGRATION_4_AGENT_SQL = `
-- Global agent settings (R2.1, R6.1, R8.1, R23.4). One row; every switch is off.
create table agent_settings (
  id integer primary key check (id = 1),
  enabled integer not null default 0 check (enabled in (0, 1)),
  http_enabled integer not null default 0 check (http_enabled in (0, 1)),
  elicitation_approval integer not null default 0 check (elicitation_approval in (0, 1)),
  audit_retention_days integer not null default 90 check (audit_retention_days between 1 and 3650),
  updated_at text not null
);
insert into agent_settings (id, updated_at) values (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- Per-Environment and per-project Agent_Access_Level (R6.4). scope_id is polymorphic, so no foreign key.
create table agent_access_levels (
  scope text not null check (scope in ('environment', 'project')),
  scope_id text not null,
  level text not null check (level in ('off', 'read-only', 'non-production', 'full-with-approval')),
  updated_at text not null,
  primary key (scope, scope_id)
);

-- The hash of the MCP_Token (R3.2). One row; absent until the HTTP transport is first turned on.
create table mcp_token (
  id integer primary key check (id = 1),
  token_hash text not null check (length(token_hash) = 64),
  created_at text not null,
  rotated_at text
);

-- Approval_Requests (R7). The id counter is read and incremented in the insert transaction.
create table approval_counters (
  id integer primary key check (id = 1),
  next_value integer not null
);
insert into approval_counters (id, next_value) values (1, 1);

-- No foreign key to deployments: an approval outlives a removed deployment to report deployment_gone.
create table approvals (
  id text primary key,
  kind text not null check (kind in ('deployment', 'promotion')),
  status text not null check (status in
    ('pending','approved','consumed','rejected','expired','invalidated','canceled','failed_to_start')),
  deployment_id text not null,
  project_id text,
  promotion_id text,
  selection_hash text not null,
  validation_id text not null,
  target_environment_id text not null,
  target_label text not null,
  test_level text not null check (test_level in ('NoTestRun','RunLocalTests','RunAllTestsInOrg')),
  branch_commit text,
  binding_hash text not null check (length(binding_hash) = 64),
  client_name text,
  client_version text,
  agent_job_id text,
  requested_at text not null,
  expires_at text not null,
  decided_at text,
  approver_channel text check (approver_channel is null or approver_channel in ('ui', 'mcp-elicitation')),
  approver_client text,
  failure_reasons text not null default '[]' check (json_type(failure_reasons) = 'array'),
  invalidated_by text check (invalidated_by is null or invalidated_by in
    ('selection','validation','target','test_level','branch_commit','deployment_gone'))
);
create index approvals_status_expiry on approvals (status, expires_at);
create index approvals_deployment on approvals (deployment_id, requested_at desc);
-- At most one pending request per binding (R7.6), enforced by the database.
create unique index approvals_one_pending_per_binding on approvals (binding_hash) where status = 'pending';

-- Idempotency_Keys (R18). Retention 24 h, purged by the sweep.
create table idempotency_keys (
  key text primary key check (length(key) between 1 and 128),
  tool_name text not null,
  args_hash text not null check (length(args_hash) = 64),
  state text not null check (state in ('running', 'done')),
  result text,
  created_at text not null,
  completed_at text
);
create index idempotency_created on idempotency_keys (created_at);

-- Agent_Activity_Log (R23): one row per tool call and per approval lifecycle event.
create table agent_audit (
  id integer primary key autoincrement,
  kind text not null check (kind in ('tool', 'approval')),
  at text not null,
  transport text check (transport is null or transport in ('stdio', 'http')),
  session_id text,
  client_name text,
  client_version text,
  tool_name text,
  category text,
  approval_event text check (approval_event is null or approval_event in
    ('created','approved','rejected','expired','invalidated','canceled','failed_to_start')),
  channel text check (channel is null or channel in ('ui','mcp-elicitation','agent','system')),
  outcome text not null check (outcome in ('ok', 'error', 'denied', 'replayed')),
  error_code text,
  arguments_json text not null check (json_valid(arguments_json) and length(cast(arguments_json as blob)) <= 4096),
  arguments_truncated integer not null default 0 check (arguments_truncated in (0, 1)),
  duration_ms integer,
  environment_ids text not null default '[]' check (json_type(environment_ids) = 'array'),
  project_id text,
  deployment_id text,
  promotion_id text,
  pipeline_run_id text,
  story_id text,
  approval_id text,
  job_id text,
  summary text not null
);
create index agent_audit_at on agent_audit (at desc);
create index agent_audit_deployment on agent_audit (deployment_id, at desc) where deployment_id is not null;
create index agent_audit_promotion on agent_audit (promotion_id, at desc) where promotion_id is not null;
create index agent_audit_approval on agent_audit (approval_id, at desc) where approval_id is not null;
create index agent_audit_tool on agent_audit (tool_name, at desc);

-- Agent_Jobs (R16). Validations, deployments, and promotions are links; retrieve and compare rows are the record.
create table agent_jobs (
  id text primary key,
  kind text not null check (kind in ('retrieve', 'compare', 'validation', 'deployment', 'promotion')),
  mode text not null check (mode in ('cli', 'sample')),
  phase text not null check (phase in ('starting', 'tracking', 'done')),
  owner_id text not null,
  heartbeat_at integer not null,
  cancel_requested integer not null default 0 check (cancel_requested in (0, 1)),
  deployment_id text,
  validation_job_id text,
  promotion_id text,
  project_id text,
  pipeline_run_id text,
  approval_id text,
  step text,
  progress_done integer,
  progress_total integer,
  stored_status text not null check (stored_status in ('running', 'succeeded', 'failed', 'canceled')),
  result text check (result is null or (json_valid(result) and length(cast(result as blob)) <= 16384)),
  error_code text,
  error_message text,
  client_name text,
  client_version text,
  session_id text,
  created_at text not null,
  updated_at text not null,
  finished_at text
);
create index agent_jobs_deployment on agent_jobs (deployment_id) where deployment_id is not null;
create index agent_jobs_approval on agent_jobs (approval_id) where approval_id is not null;
create index agent_jobs_active on agent_jobs (stored_status, heartbeat_at) where stored_status = 'running';

-- Which Client_Identity created a deployment, promotion, or user story (R25.5, R11.11).
create table agent_origins (
  entity text not null check (entity in ('deployment', 'promotion', 'story')),
  project_id text not null default '',
  entity_id text not null,
  client_name text not null,
  client_version text,
  session_id text,
  created_at text not null,
  primary key (entity, project_id, entity_id)
);

-- Open MCP_Sessions across processes (R24.6). Rows with an old heartbeat are ignored and swept.
create table agent_sessions (
  session_id text primary key,
  transport text not null check (transport in ('stdio', 'http')),
  client_name text,
  client_version text,
  owner_id text not null,
  started_at text not null,
  heartbeat_at integer not null
);
`

// Migration 4, change feed (R4.13, R22.4): one row per entity with the latest
// global sequence number, kept current by triggers on insert and update of
// each source table so every process that writes the file feeds it. The
// triggers use an upsert, so a domain write never fails because of the feed.
const CHANGE_FEED_NEXT_SEQ = '(select coalesce(max(seq), 0) + 1 from change_feed)'

/** A trigger pair (insert, update) that upserts `(entity, entityIdExpr)` into change_feed. */
function changeFeedTriggers(table: string, entity: string, entityIdExpr: string): string {
  return (['insert', 'update'] as const)
    .map(
      (event) => `create trigger change_feed_${table}_${event[0]} after ${event} on ${table} begin
  insert into change_feed (entity, entity_id, seq)
  values ('${entity}', ${entityIdExpr}, ${CHANGE_FEED_NEXT_SEQ})
  on conflict (entity, entity_id) do update set seq = excluded.seq;
end;`,
    )
    .join('\n')
}

/** pipeline_stages has no project_id; it is read from the parent pipeline. */
function pipelineStageFeedTriggers(): string {
  return (['insert', 'update'] as const)
    .map(
      (event) => `create trigger change_feed_pipeline_stages_${event[0]} after ${event} on pipeline_stages begin
  insert into change_feed (entity, entity_id, seq)
  select 'project', p.project_id, ${CHANGE_FEED_NEXT_SEQ} from pipelines p where p.id = new.pipeline_id
  on conflict (entity, entity_id) do update set seq = excluded.seq;
end;`,
    )
    .join('\n')
}

const MIGRATION_4_CHANGE_FEED_SQL = `
create table change_feed (
  entity text not null,
  entity_id text not null,
  seq integer not null,
  primary key (entity, entity_id)
);
create index change_feed_seq on change_feed (seq);
${changeFeedTriggers('deployments', 'deployment', 'new.id')}
${changeFeedTriggers('approvals', 'approval', 'new.id')}
${changeFeedTriggers('agent_jobs', 'job', 'new.id')}
${changeFeedTriggers('pipeline_runs', 'pipeline_run', 'new.id')}
${changeFeedTriggers('promotions', 'promotion', "new.project_id || ':' || new.id")}
${changeFeedTriggers('story_stage_status', 'project', 'new.project_id')}
${changeFeedTriggers('pipelines', 'project', 'new.project_id')}
${pipelineStageFeedTriggers()}
`

// Migration 4, cross-process coordination: the Monitor_Lease (R4.3 to R4.7),
// the database-backed Project_Lock (R4.9 to R4.11), and sample-mode job
// cancellations (R4.12).
const MIGRATION_4_COORDINATION_SQL = `
create table monitor_lease (
  id integer primary key check (id = 1),
  owner_id text not null,
  owner_kind text not null check (owner_kind in ('web', 'mcp-stdio')),
  pid integer not null,
  acquired_at integer not null,
  renewed_at integer not null,
  expires_at integer not null
);

-- A row past expires_at counts as free.
create table project_locks (
  project_id text primary key,
  holder_id text not null,
  operation text not null,
  acquired_at integer not null,
  renewed_at integer not null,
  expires_at integer not null
);

-- Job ids encode their start time, so only the cancellation is stored.
create table sample_job_cancellations (
  job_id text primary key,
  canceled_at integer not null
);
`

const MIGRATION_4_SQL = [
  MIGRATION_4_AGENT_SQL,
  MIGRATION_4_CHANGE_FEED_SQL,
  MIGRATION_4_COORDINATION_SQL,
].join('\n')

// Migration 5, pipeline graph part (pipeline-project-ux-and-org-tracking,
// R2.1, R2.6): each stage gets a Stage_Type and a Destination_Stage. The data
// step converts existing linear pipelines exactly as `fromLinear` in
// lib/pipeline/graph.ts does: within each pipeline, a stage promotes into the
// stage at the next position; the last stage is production, the first build,
// and the ones between test. A one-stage pipeline is a single production stage.
// Positions are unique per pipeline (pipeline_stages_position), so "next
// position" is well defined.
const MIGRATION_5_PIPELINE_GRAPH_SQL = `
alter table pipeline_stages add column stage_type text not null default 'test'
  check (stage_type in ('build', 'test', 'production'));
alter table pipeline_stages add column destination_stage_id text references pipeline_stages(id);

update pipeline_stages set
  destination_stage_id = (
    select n.id from pipeline_stages n
    where n.pipeline_id = pipeline_stages.pipeline_id and n.position > pipeline_stages.position
    order by n.position limit 1
  ),
  stage_type = case
    when not exists (
      select 1 from pipeline_stages n
      where n.pipeline_id = pipeline_stages.pipeline_id and n.position > pipeline_stages.position
    ) then 'production'
    when not exists (
      select 1 from pipeline_stages p
      where p.pipeline_id = pipeline_stages.pipeline_id and p.position < pipeline_stages.position
    ) then 'build'
    else 'test'
  end;
`

// Migration 5, org tracking part (R9.7, R9.9): per-Environment Org_Tracking
// settings, the Audit_Trail sync point, the tracked components and their last
// commit, and the Sync records. At most one Sync runs per Environment.
const MIGRATION_5_TRACKING_SQL = `
create table tracking_settings (
  env_id text primary key references environments(id),
  enabled integer not null check (enabled in (0, 1)),
  interval_minutes integer not null check (interval_minutes between 5 and 1440),
  selection_json text not null check (json_valid(selection_json)),
  last_check_at text,
  updated_at text not null
);

-- audit_at is the CreatedDate of the newest processed Audit_Entry; audit_id
-- breaks ties at the same CreatedDate.
create table tracking_sync_points (
  env_id text primary key references environments(id),
  audit_at text,
  audit_id text,
  synced_at text not null
);

-- change_id is Type:FullName; paths_json lists retrieve-relative paths in the worktree.
create table tracked_components (
  env_id text not null references environments(id),
  change_id text not null,
  last_modified text not null,
  paths_json text not null check (json_type(paths_json) = 'array'),
  last_commit text not null,
  primary key (env_id, change_id)
);

create table org_syncs (
  id text primary key,
  env_id text not null references environments(id),
  kind text not null check (kind in ('scheduled', 'manual', 'full', 'pre_compare', 'initial')),
  status text not null check (status in ('running', 'succeeded', 'failed')),
  changed_count integer not null default 0,
  deleted_count integer not null default 0,
  unmapped_sections_json text not null default '[]' check (json_type(unmapped_sections_json) = 'array'),
  commit_sha text,
  error_message text,
  owner_id text,
  started_at text not null,
  finished_at text
);
-- One running Sync per Environment.
create unique index org_syncs_one_active on org_syncs (env_id) where status = 'running';
`

const MIGRATION_5_SQL = [MIGRATION_5_PIPELINE_GRAPH_SQL, MIGRATION_5_TRACKING_SQL].join('\n')

// Migration 6, org lifecycle (org-lifecycle-management, R12.1, R12.2, R12.4,
// R15.3). The design calls this "Schema_Migration 5"; version 5 was already
// taken by pipeline_graph_and_org_tracking, so it ships as version 6.
// - dev_hubs: one Designated_Dev_Hub per Org_Data_Source mode.
// - org_operations: long-running org actions. The partial unique index allows
//   one Active_Org_Operation (pending or running) per (mode, target_key).
// - managed_scratch_orgs: scratch orgs OpenDeployer created.
// Writes to org_operations feed the change feed under entity 'org_operation'.
const MIGRATION_6_SQL = `
create table dev_hubs (
  mode text primary key check (mode in ('cli', 'sample')),
  username text not null,
  designated_at text not null
);

create table org_operations (
  id text primary key,
  mode text not null check (mode in ('cli', 'sample')),
  kind text not null check (kind in ('scratch_create', 'scratch_delete', 'push', 'pull', 'test_run',
                                     'sandbox_create', 'sandbox_refresh', 'sandbox_delete')),
  status text not null check (status in ('pending', 'running', 'succeeded', 'failed', 'canceled')),
  target_key text not null,
  -- JSON array of target keys the operation also uses.
  related_keys text not null default '[]' check (json_type(related_keys) = 'array'),
  -- Alias, username, or sandbox name for display.
  target_label text not null,
  -- Designated_Dev_Hub or Production_Org username.
  parent_org text,
  project_id text,
  -- Validated inputs; never secrets.
  params_json text not null check (json_valid(params_json)),
  -- ScratchOrgInfo id, test run id, or sandbox name.
  job_ref text,
  progress_json text check (progress_json is null or json_valid(progress_json)),
  result_json text check (result_json is null or json_valid(result_json)),
  error_message text,
  actor text not null check (actor in ('user', 'agent')),
  -- The process that runs a non-resumable kind.
  owner_id text,
  last_polled_at integer,
  next_attempt_at integer,
  poll_failures integer not null default 0,
  started_at text not null,
  finished_at text
);
-- One Active_Org_Operation per target (R12.4).
create unique index org_operations_one_active
  on org_operations (mode, target_key) where status in ('pending', 'running');
create index org_operations_started on org_operations (mode, started_at desc);

create table managed_scratch_orgs (
  id text primary key,
  mode text not null check (mode in ('cli', 'sample')),
  username text not null,
  org_id text not null,
  alias text,
  dev_hub_username text not null,
  expiration_date text not null,
  operation_id text references org_operations(id),
  created_at text not null,
  deleted_at text,
  unique (mode, username)
);

${changeFeedTriggers('org_operations', 'org_operation', 'new.id')}
`

// Migration 7, data migration (bulk-data-migration, R1.5, R1.7, R11.1, R13.5).
// The design calls this "Schema_Migration 6"; version 6 was already taken by
// org_lifecycle, so it ships as version 7.
// - migration_plans: saved Migration_Plans. Soft delete keeps runs and the
//   ID_Map (R1.7); names are unique per mode ignoring case among live plans.
// - migration_runs: one row per Dry_Run, run, Retry_Run, copy, or Rollback.
//   The partial unique index allows one pending or running non-dry run per
//   target Environment (R13.5).
// - run_steps: the export, load, deferred update, delete, and compare steps.
// - id_map: source id to target id per org pair and object (R11.1). One row
//   per key; a newer run replaces it.
// - run_records: Rollback data, the target ids a run touched, kept 30 days.
// - data_comparisons: Data_Comparisons and their category counts.
// Writes to migration_runs and run_steps feed the change feed under
// 'migration_run' (keyed by run id); data_comparisons feed 'data_comparison'.
const MIGRATION_7_SQL = `
create table migration_plans (
  id text primary key,
  mode text not null check (mode in ('cli', 'sample')),
  name text not null check (length(trim(name)) between 1 and 80),
  -- lower(trim(name)), for the case-insensitive name rule (R1.3).
  name_key text not null,
  source_env_id text not null references environments(id),
  target_env_id text not null references environments(id),
  -- Plan_Objects, filters, fields, operations, rules, and run options (R1.5).
  plan_json text not null check (json_valid(plan_json)),
  created_at text not null,
  updated_at text not null,
  deleted_at text,
  check (source_env_id <> target_env_id)
);
create unique index migration_plans_name on migration_plans (mode, name_key) where deleted_at is null;

create table migration_runs (
  id text primary key,
  mode text not null check (mode in ('cli', 'sample')),
  plan_id text not null references migration_plans(id),
  kind text not null check (kind in ('dry_run', 'run', 'retry', 'copy_missing', 'rollback')),
  parent_run_id text references migration_runs(id),
  comparison_id text references data_comparisons(id),
  -- The plan as it was when the run started.
  plan_snapshot_json text not null check (json_valid(plan_snapshot_json)),
  -- Retry and copy runs: the only source ids to load, per object (R10.6, R16.2).
  only_source_ids_json text check (only_source_ids_json is null or json_type(only_source_ids_json) = 'object'),
  source_env_id text not null,
  target_env_id text not null,
  source_org_id text not null,
  target_org_id text not null,
  status text not null check (status in ('pending', 'running', 'succeeded', 'partially_succeeded', 'failed', 'canceled')),
  stage text not null check (stage in ('prepare', 'export', 'transform-only', 'load', 'deferred', 'delete', 'finish')),
  cancel_requested integer not null default 0 check (cancel_requested in (0, 1)),
  actor text not null check (actor in ('user', 'agent')),
  totals_json text check (totals_json is null or json_valid(totals_json)),
  error_message text,
  started_at text not null,
  finished_at text
);
-- One pending or running non-dry run per target Environment (R13.5).
create unique index migration_runs_one_active_per_target
  on migration_runs (mode, target_env_id) where status in ('pending', 'running') and kind <> 'dry_run';
create index migration_runs_plan on migration_runs (plan_id, started_at desc);
create index migration_runs_parent on migration_runs (parent_run_id) where parent_run_id is not null;
create index migration_runs_status on migration_runs (mode, status);

create table run_steps (
  id text primary key,
  run_id text not null references migration_runs(id),
  seq integer not null,
  object text not null,
  kind text not null check (kind in ('export', 'load', 'deferred_update', 'delete', 'compare')),
  status text not null check (status in ('pending', 'running', 'succeeded', 'failed', 'skipped')),
  -- [{ jobId, op, org, chunk, state }]
  jobs_json text not null default '[]' check (json_type(jobs_json) = 'array'),
  -- exported, skipped, processed, succeeded, failed, unprocessed, unmapped, alreadyDeleted
  counts_json text not null default '{}' check (json_type(counts_json) = 'object'),
  error_message text,
  error_file text,
  unique (run_id, seq)
);

create table id_map (
  mode text not null check (mode in ('cli', 'sample')),
  source_org_id text not null,
  target_org_id text not null,
  object text not null,
  source_id text not null,
  target_id text not null,
  -- Null when origin = 'comparison'.
  run_id text,
  origin text not null check (origin in ('run', 'comparison')),
  created_at text not null,
  rolled_back_at text,
  primary key (mode, source_org_id, target_org_id, object, source_id),
  check ((origin = 'run') = (run_id is not null))
);
create index id_map_target on id_map (mode, target_org_id, object, target_id);

-- Rollback data, kept 30 days (R12.7, R13.9).
create table run_records (
  run_id text not null references migration_runs(id),
  object text not null,
  target_id text not null,
  -- sf__Created: 1 when inserted, 0 when an upsert updated the record.
  created integer not null check (created in (0, 1)),
  primary key (run_id, target_id)
);
create index run_records_object on run_records (run_id, object);

create table data_comparisons (
  id text primary key,
  mode text not null check (mode in ('cli', 'sample')),
  plan_id text references migration_plans(id),
  source_env_id text not null,
  target_env_id text not null,
  -- Objects, compared fields, filters, and match keys.
  spec_json text not null check (json_valid(spec_json)),
  status text not null check (status in ('pending', 'running', 'succeeded', 'failed', 'canceled')),
  stage text not null check (stage in ('prepare', 'export-both', 'index', 'categorize', 'finish')),
  jobs_json text not null default '[]' check (json_type(jobs_json) = 'array'),
  counts_json text check (counts_json is null or json_type(counts_json) = 'object'),
  error_message text,
  actor text not null check (actor in ('user', 'agent')),
  started_at text not null,
  finished_at text
);
create index data_comparisons_started on data_comparisons (mode, started_at desc);

${changeFeedTriggers('migration_runs', 'migration_run', 'new.id')}
${changeFeedTriggers('run_steps', 'migration_run', 'new.run_id')}
${changeFeedTriggers('data_comparisons', 'data_comparison', 'new.id')}
`

// Migration 8, org metadata cache (org-metadata-cache, R1.1, R1.2, R1.4, R1.5).
// One row per Stored_Copy keyed by (mode, kind, scope, key). `kind` is not
// checked in SQL so a new kind needs no migration; the service rejects unknown
// kinds. `refreshing_until` is the cross-process refresh lease. The table is
// created empty; no change-feed trigger.
const MIGRATION_8_SQL = `
create table org_details (
  mode text not null check (mode in ('cli', 'sample')),
  kind text not null,
  scope text not null,
  key text not null,
  payload text not null check (json_valid(payload)),
  read_at text not null,
  stale_at text,
  refreshing_until text,
  last_error_at text,
  last_error_kind text,
  last_error_message text,
  primary key (mode, kind, scope, key)
) without rowid;

create index org_details_scope on org_details (mode, scope);
`

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'initial_schema', sql: MIGRATION_1_SQL },
  { version: 2, name: 'local_projects', sql: MIGRATION_2_SQL },
  { version: 3, name: 'version_control', sql: MIGRATION_3_SQL },
  { version: 4, name: 'mcp_server', sql: MIGRATION_4_SQL },
  { version: 5, name: 'pipeline_graph_and_org_tracking', sql: MIGRATION_5_SQL },
  { version: 6, name: 'org_lifecycle', sql: MIGRATION_6_SQL },
  { version: 7, name: 'data_migration', sql: MIGRATION_7_SQL },
  { version: 8, name: 'org_details', sql: MIGRATION_8_SQL },
]

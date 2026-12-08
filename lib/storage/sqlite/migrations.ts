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

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'initial_schema', sql: MIGRATION_1_SQL },
  { version: 2, name: 'local_projects', sql: MIGRATION_2_SQL },
  { version: 3, name: 'version_control', sql: MIGRATION_3_SQL },
]

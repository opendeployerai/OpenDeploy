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

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'initial_schema', sql: MIGRATION_1_SQL },
]

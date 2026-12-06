-- Stores deployments per user. Replaces the in-memory store in lib/deployment-store.ts.
begin;

create table public.deployments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  source text not null check (source in ('dev', 'qa', 'uat', 'prod')),
  target text not null check (target in ('dev', 'qa', 'uat', 'prod')),
  status text not null default 'draft' check (status in ('draft', 'queued', 'running', 'succeeded')),
  changes jsonb not null default '[]'::jsonb check (jsonb_typeof(changes) = 'array'),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  constraint deployments_distinct_environments check (source <> target)
);

create index deployments_user_created_idx on public.deployments (user_id, created_at desc);

-- At most one running deployment per target environment for each user.
-- startDeployment relies on this to reject concurrent runs atomically.
create unique index deployments_one_running_per_target_idx
  on public.deployments (user_id, target)
  where status = 'running';

alter table public.deployments enable row level security;
grant select, insert, update on public.deployments to authenticated;

create policy deployments_select_own on public.deployments
  for select to authenticated using ((select auth.uid()) = user_id);
create policy deployments_insert_own on public.deployments
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy deployments_update_own on public.deployments
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

commit;

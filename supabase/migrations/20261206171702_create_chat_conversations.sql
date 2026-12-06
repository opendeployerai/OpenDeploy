-- Already applied to the remote project. Copied from supabase_migrations.schema_migrations.
begin;
create table public.chat_conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null default 'New conversation' check (char_length(title) between 1 and 120),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index chat_conversations_user_updated_idx on public.chat_conversations (user_id, updated_at desc);
alter table public.chat_conversations enable row level security;
grant select, insert, update, delete on public.chat_conversations to authenticated;
create policy chat_conversations_select_own on public.chat_conversations for select to authenticated using (auth.uid() = user_id);
create policy chat_conversations_insert_own on public.chat_conversations for insert to authenticated with check (auth.uid() = user_id);
create policy chat_conversations_update_own on public.chat_conversations for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy chat_conversations_delete_own on public.chat_conversations for delete to authenticated using (auth.uid() = user_id);
create table public.chat_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.chat_conversations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content text not null default '',
  parts jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  constraint chat_messages_parts_array check (jsonb_typeof(parts) = 'array')
);
create index chat_messages_conversation_created_idx on public.chat_messages (conversation_id, created_at);
alter table public.chat_messages enable row level security;
grant select, insert, update, delete on public.chat_messages to authenticated;
create policy chat_messages_select_own on public.chat_messages for select to authenticated using (auth.uid() = user_id and exists (select 1 from public.chat_conversations c where c.id = conversation_id and c.user_id = auth.uid()));
create policy chat_messages_insert_own on public.chat_messages for insert to authenticated with check (auth.uid() = user_id and exists (select 1 from public.chat_conversations c where c.id = conversation_id and c.user_id = auth.uid()));
create policy chat_messages_update_own on public.chat_messages for update to authenticated using (auth.uid() = user_id and exists (select 1 from public.chat_conversations c where c.id = conversation_id and c.user_id = auth.uid())) with check (auth.uid() = user_id and exists (select 1 from public.chat_conversations c where c.id = conversation_id and c.user_id = auth.uid()));
create policy chat_messages_delete_own on public.chat_messages for delete to authenticated using (auth.uid() = user_id and exists (select 1 from public.chat_conversations c where c.id = conversation_id and c.user_id = auth.uid()));
commit;

-- Already applied to the remote project. Copied from supabase_migrations.schema_migrations.
begin;
alter table public.chat_messages add column client_message_id text;
update public.chat_messages set client_message_id = id::text where client_message_id is null;
alter table public.chat_messages alter column client_message_id set not null;
create unique index chat_messages_conversation_client_id_idx on public.chat_messages (conversation_id, client_message_id);
commit;

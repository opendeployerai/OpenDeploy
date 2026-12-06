-- 1. Wrap auth.uid() in a subquery so Postgres evaluates it once per query
--    instead of once per row (Supabase advisor: auth_rls_initplan).
-- 2. Make chat messages append-only. The app never edits or deletes single
--    messages; they are removed only by the cascade from chat_conversations,
--    which does not go through RLS.
-- 3. Only allow users to insert role = 'user' messages.
-- 4. Index chat_messages.user_id (Supabase advisor: unindexed_foreign_keys).
begin;

drop policy chat_conversations_select_own on public.chat_conversations;
drop policy chat_conversations_insert_own on public.chat_conversations;
drop policy chat_conversations_update_own on public.chat_conversations;
drop policy chat_conversations_delete_own on public.chat_conversations;

create policy chat_conversations_select_own on public.chat_conversations
  for select to authenticated using ((select auth.uid()) = user_id);
create policy chat_conversations_insert_own on public.chat_conversations
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy chat_conversations_update_own on public.chat_conversations
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
create policy chat_conversations_delete_own on public.chat_conversations
  for delete to authenticated using ((select auth.uid()) = user_id);

drop policy chat_messages_select_own on public.chat_messages;
drop policy chat_messages_insert_own on public.chat_messages;
drop policy chat_messages_update_own on public.chat_messages;
drop policy chat_messages_delete_own on public.chat_messages;

revoke update, delete on public.chat_messages from authenticated;

create policy chat_messages_select_own on public.chat_messages
  for select to authenticated using (
    (select auth.uid()) = user_id
    and exists (
      select 1 from public.chat_conversations c
      where c.id = conversation_id and c.user_id = (select auth.uid())
    )
  );
-- Users can only write their own messages. Assistant replies are saved by the
-- server with the service role, which bypasses RLS, so users cannot forge them.
create policy chat_messages_insert_own on public.chat_messages
  for insert to authenticated with check (
    role = 'user'
    and (select auth.uid()) = user_id
    and exists (
      select 1 from public.chat_conversations c
      where c.id = conversation_id and c.user_id = (select auth.uid())
    )
  );

create index chat_messages_user_id_idx on public.chat_messages (user_id);

commit;

-- Safely replace a stale Grey conversation mapping while the current
-- BusinessFlow message owns the conversation-processing lease.
create or replace function public.businessflow_reset_stale_grey_conversation(
  p_conversation_id uuid,
  p_message_id uuid,
  p_processing_token uuid,
  p_stale_grey_conversation_id text,
  p_user_id uuid
) returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_conversation public.businessflow_conversations;
begin
  if auth.uid() is null or auth.uid() is distinct from p_user_id then
    raise exception 'user_identity_mismatch' using errcode = '42501';
  end if;

  select c.* into v_conversation
  from public.businessflow_conversations c
  join public.businessflow_profiles p on p.id = c.business_id
  where c.id = p_conversation_id
    and c.created_by = p_user_id
    and p.owner_user_id = p_user_id
  for update of c;

  if not found then
    raise exception 'conversation_not_found' using errcode = '42501';
  end if;

  if v_conversation.grey_conversation_id is distinct from p_stale_grey_conversation_id then
    return false;
  end if;

  if not exists (
    select 1
    from public.businessflow_conversation_processing_leases l
    where l.conversation_id = p_conversation_id
      and l.message_id = p_message_id
      and l.user_id = p_user_id
      and l.token = p_processing_token
      and l.lease_expires_at > clock_timestamp()
    for update
  ) then
    raise exception 'conversation_processing_lease_lost' using errcode = '55000';
  end if;

  if not exists (
    select 1
    from public.businessflow_messages m
    where m.id = p_message_id
      and m.conversation_id = p_conversation_id
      and m.created_by = p_user_id
      and m.role = 'user'
      and m.workspace_context is not null
  ) then
    raise exception 'stale_grey_reset_message_not_ready' using errcode = '22023';
  end if;

  if exists (
    select 1
    from public.businessflow_messages earlier
    where earlier.conversation_id = p_conversation_id
      and earlier.role = 'user'
      and earlier.conversation_sequence < (
        select current_message.conversation_sequence
        from public.businessflow_messages current_message
        where current_message.id = p_message_id
      )
      and not exists (
        select 1 from public.businessflow_messages reply
        where reply.reply_to_message_id = earlier.id
      )
  ) then
    raise exception 'conversation_message_out_of_order' using errcode = '55000';
  end if;

  update public.businessflow_conversations
  set grey_conversation_id = null,
      grey_initialization_message_id = p_message_id,
      grey_initialization_token = null,
      grey_initialization_expires_at = null
  where id = p_conversation_id
    and created_by = p_user_id
    and grey_conversation_id = p_stale_grey_conversation_id;

  return found;
end;
$function$;

revoke all on function public.businessflow_reset_stale_grey_conversation(uuid, uuid, uuid, text, uuid)
  from public, anon, authenticated;
grant execute on function public.businessflow_reset_stale_grey_conversation(uuid, uuid, uuid, text, uuid)
  to authenticated;

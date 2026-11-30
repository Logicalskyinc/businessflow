-- Enforce FIFO message processing and fence expired workers at reply commit time.
-- This migration is additive to the initial processing-lease migration.

-- The original conversation migration predates assistant_mode. Ensure clean installs
-- have the same column/default already present in the current production schema.
alter table public.businessflow_messages
  add column if not exists assistant_mode text not null default 'businessflow';

-- Assign a monotonically increasing sequence while holding the conversation row lock.
-- Existing user messages are backfilled in their historical timestamp/ID order.
alter table public.businessflow_conversations
  add column if not exists next_message_sequence bigint not null default 0;

alter table public.businessflow_messages
  add column if not exists conversation_sequence bigint;

with ranked_user_messages as (
  select
    id,
    row_number() over (
      partition by conversation_id
      order by created_at asc, id asc
    )::bigint as sequence_number
  from public.businessflow_messages
  where role = 'user'
)
update public.businessflow_messages m
set conversation_sequence = ranked_user_messages.sequence_number
from ranked_user_messages
where m.id = ranked_user_messages.id
  and m.conversation_sequence is null;

alter table public.businessflow_messages
  add constraint businessflow_messages_user_sequence_check
  check (role <> 'user' or conversation_sequence is not null);

create unique index if not exists businessflow_messages_conversation_sequence_unique
  on public.businessflow_messages (conversation_id, conversation_sequence)
  where role = 'user';

update public.businessflow_conversations c
set next_message_sequence = greatest(
  c.next_message_sequence,
  coalesce((
    select max(m.conversation_sequence)
    from public.businessflow_messages m
    where m.conversation_id = c.id
      and m.role = 'user'
  ), 0)
);


create or replace function public.businessflow_enqueue_conversation_message(
  p_conversation_id uuid,
  p_client_message_id uuid,
  p_content text,
  p_user_id uuid
) returns public.businessflow_messages
language plpgsql
security definer
set search_path = ''
as $enqueue$
declare
  v_user_id uuid := auth.uid();
  v_message public.businessflow_messages;
  v_sequence bigint;
begin
  if v_user_id is null or p_user_id is distinct from v_user_id then
    raise exception 'authentication_required' using errcode = '42501';
  end if;
  if p_content is null or char_length(btrim(p_content)) not between 1 and 4000
     or p_client_message_id is null then
    raise exception 'invalid_user_message' using errcode = '22023';
  end if;

  -- This row lock defines the durable enqueue order for concurrent requests.
  perform 1
  from public.businessflow_conversations c
  join public.businessflow_profiles p on p.id = c.business_id
  where c.id = p_conversation_id
    and c.created_by = v_user_id
    and p.owner_user_id = v_user_id
  for update of c;

  if not found then
    raise exception 'conversation_not_found' using errcode = '42501';
  end if;

  -- Idempotent retries must reuse the original sequence, not consume a new one.
  select * into v_message
  from public.businessflow_messages
  where conversation_id = p_conversation_id
    and client_message_id = p_client_message_id;

  if found then
    return v_message;
  end if;

  update public.businessflow_conversations
  set next_message_sequence = next_message_sequence + 1
  where id = p_conversation_id
  returning next_message_sequence into v_sequence;

  insert into public.businessflow_messages
    (conversation_id, created_by, role, content, client_message_id,
     assistant_mode, created_at, conversation_sequence)
  values
    (p_conversation_id, v_user_id, 'user', btrim(p_content), p_client_message_id,
     'grey', clock_timestamp(), v_sequence)
  returning * into v_message;

  return v_message;
end;
$enqueue$;

revoke all on function public.businessflow_enqueue_conversation_message(uuid, uuid, text, uuid) from public, anon;
grant execute on function public.businessflow_enqueue_conversation_message(uuid, uuid, text, uuid) to authenticated;

create or replace function public.businessflow_claim_conversation_message(
  p_conversation_id uuid,
  p_message_id uuid,
  p_user_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_token uuid := gen_random_uuid();
  v_conversation_id uuid;
  v_message_sequence bigint;
begin
  if v_user_id is null or p_user_id is distinct from v_user_id then
    raise exception 'authentication_required' using errcode = '42501';
  end if;

  -- Serialize claim decisions for this conversation. The row lock is held
  -- only for this RPC transaction, not while Grey is processing.
  select c.id into v_conversation_id
  from public.businessflow_conversations c
  join public.businessflow_profiles p on p.id = c.business_id
  where c.id = p_conversation_id
    and c.created_by = v_user_id
    and p.owner_user_id = v_user_id
  for update of c;

  if not found then
    raise exception 'conversation_not_found' using errcode = '42501';
  end if;

  select m.conversation_sequence into v_message_sequence
  from public.businessflow_messages m
  where m.id = p_message_id
    and m.conversation_id = p_conversation_id
    and m.role = 'user'
    and m.created_by = v_user_id;

  if not found or v_message_sequence is null then
    raise exception 'conversation_message_not_found' using errcode = '42501';
  end if;

  if exists (
    select 1
    from public.businessflow_messages m
    where m.reply_to_message_id = p_message_id
  ) then
    return jsonb_build_object('status', 'completed');
  end if;

  -- Strict FIFO among persisted user messages. A failed earlier message
  -- intentionally blocks later messages until the earlier message is retried
  -- successfully or explicitly resolved by an operator.
  if exists (
    select 1
    from public.businessflow_messages earlier
    where earlier.conversation_id = p_conversation_id
      and earlier.role = 'user'
      and earlier.conversation_sequence < v_message_sequence
      and not exists (
        select 1
        from public.businessflow_messages reply
        where reply.reply_to_message_id = earlier.id
      )
  ) then
    return jsonb_build_object('status', 'busy', 'reason', 'earlier_message_pending');
  end if;

  insert into public.businessflow_conversation_processing_leases
    (conversation_id, message_id, user_id, token, lease_expires_at)
  values
    (p_conversation_id, p_message_id, v_user_id, v_token, clock_timestamp() + interval '120 seconds')
  on conflict (conversation_id) do update
    set message_id = excluded.message_id,
        user_id = excluded.user_id,
        token = excluded.token,
        lease_expires_at = excluded.lease_expires_at,
        created_at = clock_timestamp()
    where public.businessflow_conversation_processing_leases.lease_expires_at <= clock_timestamp()
  returning token into v_token;

  if v_token is null then
    return jsonb_build_object('status', 'busy');
  end if;

  return jsonb_build_object('status', 'claimed', 'token', v_token);
end;
$$;

create or replace function public.businessflow_complete_conversation_message(
  p_conversation_id uuid,
  p_message_id uuid,
  p_token uuid,
  p_content text,
  p_assistant_mode text,
  p_user_id uuid
) returns public.businessflow_messages
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_lease public.businessflow_conversation_processing_leases;
  v_message public.businessflow_messages;
  v_reply public.businessflow_messages;
begin
  if v_user_id is null or p_user_id is distinct from v_user_id then
    raise exception 'authentication_required' using errcode = '42501';
  end if;

  if p_content is null or char_length(p_content) not between 1 and 8000
     or p_assistant_mode is null or char_length(p_assistant_mode) > 40 then
    raise exception 'invalid_assistant_message' using errcode = '22023';
  end if;

  -- Atomically verify and extend the lease while acquiring its row lock.
  -- This prevents expiry/reclaim between validation and the assistant INSERT.
  update public.businessflow_conversation_processing_leases l
  set lease_expires_at = clock_timestamp() + interval '30 seconds'
  where l.conversation_id = p_conversation_id
    and l.message_id = p_message_id
    and l.user_id = v_user_id
    and l.token = p_token
    and l.lease_expires_at > clock_timestamp()
  returning l.* into v_lease;

  if not found then
    raise exception 'conversation_processing_lease_lost' using errcode = '55000';
  end if;

  if not exists (
    select 1
    from public.businessflow_conversations c
    join public.businessflow_profiles p on p.id = c.business_id
    where c.id = p_conversation_id
      and c.created_by = v_user_id
      and p.owner_user_id = v_user_id
  ) then
    raise exception 'conversation_not_found' using errcode = '42501';
  end if;

  select m.* into v_message
  from public.businessflow_messages m
  where m.id = p_message_id
    and m.conversation_id = p_conversation_id
    and m.created_by = v_user_id
    and m.role = 'user'
  for update;

  if not found then
    raise exception 'user_message_not_found' using errcode = '42501';
  end if;

  -- Re-check FIFO at the write boundary as defense in depth.
  if exists (
    select 1
    from public.businessflow_messages earlier
    where earlier.conversation_id = p_conversation_id
      and earlier.role = 'user'
      and earlier.conversation_sequence < v_message.conversation_sequence
      and not exists (
        select 1
        from public.businessflow_messages reply
        where reply.reply_to_message_id = earlier.id
      )
  ) then
    raise exception 'conversation_message_out_of_order' using errcode = '55000';
  end if;

  insert into public.businessflow_messages
    (conversation_id, created_by, role, content, reply_to_message_id, assistant_mode)
  values
    (p_conversation_id, v_user_id, 'assistant', p_content, p_message_id, p_assistant_mode)
  on conflict (reply_to_message_id) do nothing
  returning * into v_reply;

  if v_reply.id is null then
    select * into v_reply
    from public.businessflow_messages
    where reply_to_message_id = p_message_id;
  end if;

  delete from public.businessflow_conversation_processing_leases
  where conversation_id = p_conversation_id
    and message_id = p_message_id
    and user_id = v_user_id
    and token = p_token;

  return v_reply;
end;
$$;

revoke all on function public.businessflow_claim_conversation_message(uuid, uuid, uuid) from public, anon;
revoke all on function public.businessflow_complete_conversation_message(uuid, uuid, uuid, text, text, uuid) from public, anon;
grant execute on function public.businessflow_claim_conversation_message(uuid, uuid, uuid) to authenticated;
grant execute on function public.businessflow_complete_conversation_message(uuid, uuid, uuid, text, text, uuid) to authenticated;

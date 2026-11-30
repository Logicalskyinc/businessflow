-- Serialize assistant processing within a conversation across API instances.
-- A crashed worker releases the conversation automatically when the lease expires.

create table if not exists public.businessflow_conversation_processing_leases (
  conversation_id uuid primary key
    references public.businessflow_conversations(id) on delete cascade,
  message_id uuid not null
    references public.businessflow_messages(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  token uuid not null,
  lease_expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

alter table public.businessflow_conversation_processing_leases enable row level security;
revoke all on public.businessflow_conversation_processing_leases from public, anon, authenticated, service_role;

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
begin
  if v_user_id is null or p_user_id is distinct from v_user_id then
    raise exception 'authentication_required' using errcode = '42501';
  end if;

  if not exists (
    select 1
    from public.businessflow_conversations c
    join public.businessflow_profiles p on p.id = c.business_id
    join public.businessflow_messages m on m.conversation_id = c.id
    where c.id = p_conversation_id
      and m.id = p_message_id
      and m.role = 'user'
      and m.created_by = v_user_id
      and p.owner_user_id = v_user_id
  ) then
    raise exception 'conversation_message_not_found' using errcode = '42501';
  end if;

  if exists (
    select 1 from public.businessflow_messages
    where reply_to_message_id = p_message_id
  ) then
    return jsonb_build_object('status', 'completed');
  end if;

  insert into public.businessflow_conversation_processing_leases
    (conversation_id, message_id, user_id, token, lease_expires_at)
  values
    (p_conversation_id, p_message_id, v_user_id, v_token, now() + interval '120 seconds')
  on conflict (conversation_id) do update
    set message_id = excluded.message_id,
        user_id = excluded.user_id,
        token = excluded.token,
        lease_expires_at = excluded.lease_expires_at,
        created_at = now()
    where public.businessflow_conversation_processing_leases.lease_expires_at <= now()
  returning token into v_token;

  if v_token is null then
    return jsonb_build_object('status', 'busy');
  end if;

  return jsonb_build_object('status', 'claimed', 'token', v_token);
end;
$$;

create or replace function public.businessflow_release_conversation_message(
  p_conversation_id uuid,
  p_token uuid,
  p_user_id uuid
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_deleted integer;
begin
  if v_user_id is null or p_user_id is distinct from v_user_id then
    raise exception 'authentication_required' using errcode = '42501';
  end if;

  delete from public.businessflow_conversation_processing_leases
  where conversation_id = p_conversation_id
    and token = p_token
    and user_id = v_user_id;

  get diagnostics v_deleted = row_count;
  return v_deleted = 1;
end;
$$;

revoke all on function public.businessflow_claim_conversation_message(uuid, uuid, uuid) from public, anon;
revoke all on function public.businessflow_release_conversation_message(uuid, uuid, uuid) from public, anon;
grant execute on function public.businessflow_claim_conversation_message(uuid, uuid, uuid) to authenticated;
grant execute on function public.businessflow_release_conversation_message(uuid, uuid, uuid) to authenticated;

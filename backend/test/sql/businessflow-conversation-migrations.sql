-- Executes against the throwaway PostgreSQL service in GitHub Actions.
-- The migration functions are exercised using a Supabase-compatible auth.uid() claim.

do $test$
declare
  v_user_id constant uuid := '10000000-0000-4000-8000-000000000001';
  v_business_id constant uuid := '20000000-0000-4000-8000-000000000001';
  v_conversation_id uuid;
  v_first public.businessflow_messages%rowtype;
  v_first_retry public.businessflow_messages%rowtype;
  v_second public.businessflow_messages%rowtype;
  v_reply public.businessflow_messages%rowtype;
  v_claim jsonb;
  v_old_token uuid;
  v_new_token uuid;
  v_stale_rejected boolean := false;
  v_column_default text;
  v_column_nullable text;
begin
  perform set_config('request.jwt.claim.sub', v_user_id::text, false);

  insert into auth.users (id) values (v_user_id)
  on conflict (id) do nothing;

  insert into public.businessflow_profiles (id, owner_user_id, name)
  values (v_business_id, v_user_id, 'Migration test workspace');

  insert into public.businessflow_conversations (business_id, created_by, title)
  values (v_business_id, v_user_id, 'FIFO migration test')
  returning id into v_conversation_id;

  select column_default, is_nullable
  into v_column_default, v_column_nullable
  from information_schema.columns
  where table_schema = 'public'
    and table_name = 'businessflow_messages'
    and column_name = 'assistant_mode';

  if v_column_default is null
     or position('businessflow' in v_column_default) = 0
     or v_column_nullable <> 'NO' then
    raise exception 'assistant_mode missing or has an unexpected default/nullability: %, %',
      v_column_default, v_column_nullable;
  end if;

  select * into v_first
  from public.businessflow_enqueue_conversation_message(
    v_conversation_id,
    '30000000-0000-4000-8000-000000000001',
    'First queued message',
    v_user_id
  );

  select * into v_first_retry
  from public.businessflow_enqueue_conversation_message(
    v_conversation_id,
    '30000000-0000-4000-8000-000000000001',
    'Different content must not overwrite the original',
    v_user_id
  );

  if v_first.id is null
     or v_first_retry.id <> v_first.id
     or v_first_retry.content <> 'First queued message'
     or v_first.conversation_sequence <> 1
     or v_first.assistant_mode <> 'grey' then
    raise exception 'enqueue/idempotency/default-mode assertion failed';
  end if;

  select * into v_second
  from public.businessflow_enqueue_conversation_message(
    v_conversation_id,
    '30000000-0000-4000-8000-000000000002',
    'Second queued message',
    v_user_id
  );

  if v_second.conversation_sequence <> 2 then
    raise exception 'message sequence is not monotonically increasing';
  end if;

  v_claim := public.businessflow_claim_conversation_message(
    v_conversation_id, v_second.id, v_user_id
  );
  if v_claim ->> 'status' <> 'busy'
     or v_claim ->> 'reason' <> 'earlier_message_pending' then
    raise exception 'FIFO claim allowed the second message to overtake the first: %', v_claim;
  end if;

  v_claim := public.businessflow_claim_conversation_message(
    v_conversation_id, v_first.id, v_user_id
  );
  if v_claim ->> 'status' <> 'claimed' then
    raise exception 'first message was not claimable: %', v_claim;
  end if;

  v_reply := public.businessflow_complete_conversation_message(
    v_conversation_id,
    v_first.id,
    (v_claim ->> 'token')::uuid,
    'First assistant reply',
    'grey',
    v_user_id
  );

  if v_reply.role <> 'assistant'
     or v_reply.reply_to_message_id <> v_first.id then
    raise exception 'first assistant completion was not persisted correctly';
  end if;

  v_claim := public.businessflow_claim_conversation_message(
    v_conversation_id, v_second.id, v_user_id
  );
  if v_claim ->> 'status' <> 'claimed' then
    raise exception 'second message did not become claimable after first completion: %', v_claim;
  end if;

  v_reply := public.businessflow_complete_conversation_message(
    v_conversation_id,
    v_second.id,
    (v_claim ->> 'token')::uuid,
    'Second assistant reply',
    'grey',
    v_user_id
  );

  if v_reply.reply_to_message_id <> v_second.id then
    raise exception 'second assistant reply was not persisted';
  end if;

  -- A worker must not commit after its lease has expired and been replaced.
  select * into v_first
  from public.businessflow_enqueue_conversation_message(
    v_conversation_id,
    '30000000-0000-4000-8000-000000000003',
    'Lease fencing test message',
    v_user_id
  );

  v_claim := public.businessflow_claim_conversation_message(
    v_conversation_id, v_first.id, v_user_id
  );
  if v_claim ->> 'status' <> 'claimed' then
    raise exception 'lease fencing test message was not claimable';
  end if;
  v_old_token := (v_claim ->> 'token')::uuid;

  update public.businessflow_conversation_processing_leases
  set lease_expires_at = clock_timestamp() - interval '1 second'
  where conversation_id = v_conversation_id
    and token = v_old_token;

  v_claim := public.businessflow_claim_conversation_message(
    v_conversation_id, v_first.id, v_user_id
  );
  if v_claim ->> 'status' <> 'claimed' then
    raise exception 'expired lease was not reclaimable: %', v_claim;
  end if;
  v_new_token := (v_claim ->> 'token')::uuid;

  if v_new_token = v_old_token then
    raise exception 'lease reclaim did not issue a new fencing token';
  end if;

  begin
    perform public.businessflow_complete_conversation_message(
      v_conversation_id,
      v_first.id,
      v_old_token,
      'This stale response must be rejected',
      'grey',
      v_user_id
    );
  exception
    when sqlstate '55000' then
      v_stale_rejected := true;
  end;

  if not v_stale_rejected then
    raise exception 'stale worker was allowed to commit an assistant response';
  end if;

  v_reply := public.businessflow_complete_conversation_message(
    v_conversation_id,
    v_first.id,
    v_new_token,
    'Fresh response after lease reclaim',
    'grey',
    v_user_id
  );

  if v_reply.reply_to_message_id <> v_first.id
     or v_reply.content <> 'Fresh response after lease reclaim' then
    raise exception 'new lease owner could not commit the response';
  end if;

  if exists (
    select 1
    from public.businessflow_messages
    where role = 'assistant'
      and reply_to_message_id = v_first.id
      and content = 'This stale response must be rejected'
  ) then
    raise exception 'stale assistant response was persisted';
  end if;

  if exists (
    select 1 from public.businessflow_conversation_processing_leases
    where conversation_id = v_conversation_id
  ) then
    raise exception 'completed conversation retained an active processing lease';
  end if;

  if not has_function_privilege(
    'authenticated',
    'public.businessflow_enqueue_conversation_message(uuid,uuid,text,uuid)',
    'EXECUTE'
  ) or has_function_privilege(
    'anon',
    'public.businessflow_enqueue_conversation_message(uuid,uuid,text,uuid)',
    'EXECUTE'
  ) then
    raise exception 'enqueue RPC grants do not match the intended roles';
  end if;

  if not has_function_privilege(
    'authenticated',
    'public.businessflow_claim_conversation_message(uuid,uuid,uuid)',
    'EXECUTE'
  ) or has_function_privilege(
    'anon',
    'public.businessflow_claim_conversation_message(uuid,uuid,uuid)',
    'EXECUTE'
  ) then
    raise exception 'claim RPC grants do not match the intended roles';
  end if;

  if not has_function_privilege(
    'authenticated',
    'public.businessflow_complete_conversation_message(uuid,uuid,uuid,text,text,uuid)',
    'EXECUTE'
  ) or has_function_privilege(
    'anon',
    'public.businessflow_complete_conversation_message(uuid,uuid,uuid,text,text,uuid)',
    'EXECUTE'
  ) then
    raise exception 'completion RPC grants do not match the intended roles';
  end if;
end;
$test$;

select 'BusinessFlow conversation migration assertions passed' as result;

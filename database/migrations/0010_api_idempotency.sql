create table public.api_idempotency_records (
  api_key_id uuid not null references public.api_keys(id) on delete cascade,
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_hash text not null check (request_hash ~ '^[a-f0-9]{64}$'),
  state text not null check (state in ('pending','completed')),
  response_status integer check (response_status between 200 and 299),
  response_body jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now()+interval '10 minutes',
  primary key(api_key_id,idempotency_key),
  check ((state='pending' and response_status is null and response_body is null) or (state='completed' and response_status is not null and response_body is not null))
);
alter table public.api_idempotency_records enable row level security;
revoke all on table public.api_idempotency_records from public,anon,authenticated;
create index api_idempotency_expiry_idx on public.api_idempotency_records(expires_at);

create or replace function public.begin_api_idempotency(p_api_key_id uuid,p_idempotency_key text,p_request_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare record public.api_idempotency_records%rowtype; inserted integer;
begin
  if p_idempotency_key !~ '^[A-Za-z0-9._:-]{8,128}$' or p_request_hash !~ '^[a-f0-9]{64}$' then raise exception 'INVALID_IDEMPOTENCY_REQUEST' using errcode='22023'; end if;
  if not exists(select 1 from public.api_keys where id=p_api_key_id and revoked_at is null) then raise exception 'API_KEY_NOT_ACTIVE' using errcode='42501'; end if;
  delete from public.api_idempotency_records where api_key_id=p_api_key_id and expires_at<=now();
  insert into public.api_idempotency_records(api_key_id,idempotency_key,request_hash,state)
    values(p_api_key_id,p_idempotency_key,p_request_hash,'pending') on conflict(api_key_id,idempotency_key) do nothing;
  get diagnostics inserted=row_count;
  if inserted=1 then return jsonb_build_object('state','started'); end if;
  select * into record from public.api_idempotency_records where api_key_id=p_api_key_id and idempotency_key=p_idempotency_key for update;
  if not found then raise exception 'IDEMPOTENCY_RECORD_UNAVAILABLE' using errcode='40001'; end if;
  if record.request_hash<>p_request_hash then return jsonb_build_object('state','conflict'); end if;
  if record.state='completed' then return jsonb_build_object('state','replay','response_status',record.response_status,'response_body',record.response_body); end if;
  return jsonb_build_object('state','in_progress');
end $$;

create or replace function public.complete_api_idempotency(p_api_key_id uuid,p_idempotency_key text,p_status integer,p_body jsonb)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_status not between 200 and 299 or p_body is null then raise exception 'INVALID_IDEMPOTENCY_RESPONSE' using errcode='22023'; end if;
  update public.api_idempotency_records set state='completed',response_status=p_status,response_body=p_body,expires_at=now()+interval '24 hours'
    where api_key_id=p_api_key_id and idempotency_key=p_idempotency_key and state='pending' and expires_at>now();
  if not found then raise exception 'IDEMPOTENCY_RECORD_UNAVAILABLE' using errcode='40001'; end if;
end $$;

create or replace function public.release_api_idempotency(p_api_key_id uuid,p_idempotency_key text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.api_idempotency_records where api_key_id=p_api_key_id and idempotency_key=p_idempotency_key and state='pending';
end $$;

create or replace function public.purge_expired_api_idempotency(p_batch integer default 1000)
returns integer language plpgsql security definer set search_path = '' as $$
declare deleted_count integer;
begin
  with expired as(select api_key_id,idempotency_key from public.api_idempotency_records where expires_at<=now() order by expires_at limit least(greatest(p_batch,1),5000))
    delete from public.api_idempotency_records r using expired e where r.api_key_id=e.api_key_id and r.idempotency_key=e.idempotency_key;
  get diagnostics deleted_count=row_count;
  return deleted_count;
end $$;

revoke all on function public.begin_api_idempotency(uuid,text,text) from public,anon,authenticated;
revoke all on function public.complete_api_idempotency(uuid,text,integer,jsonb) from public,anon,authenticated;
revoke all on function public.release_api_idempotency(uuid,text) from public,anon,authenticated;
revoke all on function public.purge_expired_api_idempotency(integer) from public,anon,authenticated;
grant execute on function public.begin_api_idempotency(uuid,text,text) to service_role;
grant execute on function public.complete_api_idempotency(uuid,text,integer,jsonb) to service_role;
grant execute on function public.release_api_idempotency(uuid,text) to service_role;
grant execute on function public.purge_expired_api_idempotency(integer) to service_role;

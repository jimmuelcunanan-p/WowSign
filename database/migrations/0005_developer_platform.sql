-- API keys and database-backed webhook delivery. Secrets are never persisted.
-- Apply once only. If api_keys already exists, do not rerun this file: inspect
-- the remaining objects and reconcile migration history or add a follow-up
-- migration instead of dropping production tables to make this script pass.
create table public.api_keys (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  name text not null check (char_length(name) between 1 and 80),
  key_prefix text not null,
  key_hash text not null unique check (key_hash ~ '^[a-f0-9]{64}$'),
  environment text not null check (environment in ('test','live')),
  scopes text[] not null default array['documents:read','documents:write'],
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index api_keys_org_idx on public.api_keys(organization_id,created_at desc);
alter table public.api_keys enable row level security;
create policy api_keys_select_developer on public.api_keys for select to authenticated using (
  exists(select 1 from public.organization_members m where m.organization_id=api_keys.organization_id and m.user_id=(select auth.uid()) and m.role in ('owner','administrator','developer'))
);
grant select(id,organization_id,name,key_prefix,environment,scopes,last_used_at,revoked_at,created_at) on public.api_keys to authenticated;

create table public.api_usage_logs (
  id bigint generated always as identity primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  api_key_id uuid references public.api_keys(id) on delete set null,
  request_id text not null,
  method text not null,
  path text not null,
  status_code integer not null,
  created_at timestamptz not null default now()
);
create index api_usage_org_time_idx on public.api_usage_logs(organization_id,created_at desc);
alter table public.api_usage_logs enable row level security;
create policy api_usage_select_developer on public.api_usage_logs for select to authenticated using (
  exists(select 1 from public.organization_members m where m.organization_id=api_usage_logs.organization_id and m.user_id=(select auth.uid()) and m.role in ('owner','administrator','developer'))
);
grant select on public.api_usage_logs to authenticated;

create table public.webhook_endpoints (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  url text not null check (url ~ '^https://'),
  environment text not null default 'live' check (environment in ('test','live')),
  secret_hash text not null check (secret_hash ~ '^[a-f0-9]{64}$'),
  secret_ciphertext text not null,
  events text[] not null check (cardinality(events)>0),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create table public.webhook_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  event_type text not null,
  payload jsonb not null check (pg_column_size(payload)<=32768),
  created_at timestamptz not null default now()
);
create index webhook_events_org_time_idx on public.webhook_events(organization_id,created_at desc);
create table public.webhook_deliveries (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.webhook_events(id) on delete cascade,
  endpoint_id uuid not null references public.webhook_endpoints(id) on delete cascade,
  attempt_count integer not null default 0 check (attempt_count between 0 and 6),
  next_attempt_at timestamptz not null default now(),
  last_status integer,
  last_error text,
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  unique(event_id,endpoint_id)
);
create index webhook_delivery_due_idx on public.webhook_deliveries(next_attempt_at) where delivered_at is null;
alter table public.webhook_endpoints enable row level security;
alter table public.webhook_events enable row level security;
alter table public.webhook_deliveries enable row level security;
create policy webhook_endpoints_developer on public.webhook_endpoints for all to authenticated using (
  exists(select 1 from public.organization_members m where m.organization_id=webhook_endpoints.organization_id and m.user_id=(select auth.uid()) and m.role in ('owner','administrator','developer'))
) with check (
  exists(select 1 from public.organization_members m where m.organization_id=webhook_endpoints.organization_id and m.user_id=(select auth.uid()) and m.role in ('owner','administrator','developer'))
);
create policy webhook_events_developer on public.webhook_events for select to authenticated using (
  exists(select 1 from public.organization_members m where m.organization_id=webhook_events.organization_id and m.user_id=(select auth.uid()) and m.role in ('owner','administrator','developer'))
);
create policy webhook_deliveries_developer on public.webhook_deliveries for select to authenticated using (
  exists(select 1 from public.webhook_endpoints e join public.organization_members m on m.organization_id=e.organization_id where e.id=webhook_deliveries.endpoint_id and m.user_id=(select auth.uid()) and m.role in ('owner','administrator','developer'))
);
grant select(id,organization_id,url,environment,events,active,created_at) on public.webhook_endpoints to authenticated;
grant select on public.webhook_events,public.webhook_deliveries to authenticated;

-- Worker-only API key authentication and webhook queue functions.
create or replace function public.authenticate_api_key(p_key_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare k public.api_keys%rowtype;
begin
  select * into k from public.api_keys where key_hash=p_key_hash and revoked_at is null for update;
  if not found then return null; end if;
  if not exists(select 1 from public.organization_members m where m.organization_id=k.organization_id and m.user_id=k.created_by and m.role in ('owner','administrator','developer')) then return null; end if;
  update public.api_keys set last_used_at=now() where id=k.id;
  return jsonb_build_object('id',k.id,'user_id',k.created_by,'organization_id',k.organization_id,'environment',k.environment,'scopes',k.scopes);
end $$;
create or replace function public.dispatch_webhook_event(p_org uuid,p_type text,p_payload jsonb,p_environment text default 'live')
returns uuid language plpgsql security definer set search_path = '' as $$
declare event_id uuid;
begin
  if p_type not in ('document.created','document.sent','document.viewed','document.signed','document.partially_signed','document.completed','document.declined','document.expired','document.voided') then raise exception 'INVALID_EVENT'; end if;
  insert into public.webhook_events(organization_id,event_type,payload) values(p_org,p_type,p_payload) returning id into event_id;
  insert into public.webhook_deliveries(event_id,endpoint_id)
    select event_id,id from public.webhook_endpoints where organization_id=p_org and active and environment=p_environment and p_type=any(events);
  return event_id;
end $$;
revoke all on function public.authenticate_api_key(text) from public;
revoke all on function public.dispatch_webhook_event(uuid,text,jsonb,text) from public;
grant execute on function public.authenticate_api_key(text) to service_role;
grant execute on function public.dispatch_webhook_event(uuid,text,jsonb,text) to service_role;

create or replace function public.rotate_api_key(p_old_id uuid,p_org uuid,p_user uuid,p_new_hash text,p_new_prefix text)
returns setof public.api_keys language plpgsql security definer set search_path = '' as $$
declare prior public.api_keys%rowtype;
begin
  select * into prior from public.api_keys where id=p_old_id and organization_id=p_org and revoked_at is null for update;
  if not found then raise exception 'API_KEY_NOT_FOUND' using errcode='P0002'; end if;
  if not exists(select 1 from public.organization_members m where m.organization_id=p_org and m.user_id=p_user and m.role in ('owner','administrator','developer')) then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  if p_new_hash !~ '^[a-f0-9]{64}$' then raise exception 'INVALID_API_KEY_HASH' using errcode='22023'; end if;
  return query insert into public.api_keys(organization_id,created_by,name,key_prefix,key_hash,environment,scopes)
    values(p_org,p_user,prior.name,p_new_prefix,p_new_hash,prior.environment,prior.scopes) returning *;
  update public.api_keys set revoked_at=now() where id=prior.id;
end $$;
revoke all on function public.rotate_api_key(uuid,uuid,uuid,text,text) from public;
grant execute on function public.rotate_api_key(uuid,uuid,uuid,text,text) to service_role;

create or replace function public.claim_webhook_deliveries(p_batch integer default 10)
returns table(delivery_id uuid,event_id uuid,endpoint_id uuid,url text,secret_ciphertext text,payload jsonb,event_type text,attempt integer)
language plpgsql security definer set search_path = '' as $$
begin
  return query
  with due as (
    select d.id from public.webhook_deliveries d
    where d.delivered_at is null and d.attempt_count<6 and d.next_attempt_at<=now()
      and exists(select 1 from public.webhook_endpoints e where e.id=d.endpoint_id and e.active)
    order by d.next_attempt_at,d.created_at limit least(greatest(p_batch,1),25) for update skip locked
  ), claimed as (
    update public.webhook_deliveries d set attempt_count=d.attempt_count+1,next_attempt_at=now()+interval '10 minutes'
    from due where d.id=due.id returning d.id,d.event_id,d.endpoint_id,d.attempt_count
  )
  select c.id,c.event_id,c.endpoint_id,e.url,e.secret_ciphertext,ev.payload,ev.event_type,c.attempt
  from claimed c join public.webhook_endpoints e on e.id=c.endpoint_id and e.active
  join public.webhook_events ev on ev.id=c.event_id;
end $$;

create or replace function public.finish_webhook_delivery(p_delivery uuid,p_status integer,p_error text,p_delivered boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare attempts integer;
begin
  select attempt_count into attempts from public.webhook_deliveries where id=p_delivery for update;
  if not found then return; end if;
  update public.webhook_deliveries set last_status=p_status,last_error=left(coalesce(p_error,''),500),
    delivered_at=case when p_delivered then now() else null end,
    next_attempt_at=case when p_delivered then next_attempt_at when attempts>=6 then now()+interval '100 years' else now()+make_interval(secs=>least(3600,60*power(2,attempts-1)::integer)) end
  where id=p_delivery;
end $$;
revoke all on function public.claim_webhook_deliveries(integer) from public;
revoke all on function public.finish_webhook_delivery(uuid,integer,text,boolean) from public;
grant execute on function public.claim_webhook_deliveries(integer) to service_role;
grant execute on function public.finish_webhook_delivery(uuid,integer,text,boolean) to service_role;

create or replace function public.enqueue_document_webhook()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  event_name text;
  event_environment text;
begin
  if tg_table_name='documents' and tg_op='INSERT' then
    perform public.dispatch_webhook_event(new.organization_id,'document.created',jsonb_build_object('documentId',new.id,'title',new.title,'status',new.status,'apiEnvironment',new.api_environment),new.api_environment);
    return new;
  end if;
  if tg_table_name='audit_logs' then
    event_name:=case new.event_type
      when 'document.sent' then 'document.sent'
      when 'document.viewed' then 'document.viewed'
      when 'document.signed' then 'document.signed'
      when 'document.completed' then 'document.completed'
      when 'document.declined' then 'document.declined'
      when 'document.voided' then 'document.voided'
      else null end;
    if event_name is not null and new.document_id is not null then
      select api_environment into event_environment from public.documents where id=new.document_id;
      if event_environment is not null then perform public.dispatch_webhook_event(new.organization_id,event_name,jsonb_build_object('documentId',new.document_id,'actorId',new.actor_id,'actorEmail',new.actor_email,'data',new.event_data,'apiEnvironment',event_environment),event_environment); end if;
    end if;
    return new;
  end if;
  if tg_op='UPDATE' and new.status is distinct from old.status then
    event_name:=case new.status::text when 'partially_signed' then 'document.partially_signed' when 'expired' then 'document.expired' else null end;
    if event_name is not null then perform public.dispatch_webhook_event(new.organization_id,event_name,jsonb_build_object('documentId',new.id,'status',new.status,'apiEnvironment',new.api_environment),new.api_environment); end if;
  end if;
  return new;
end $$;

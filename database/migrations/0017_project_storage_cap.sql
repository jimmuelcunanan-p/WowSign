-- Stop new DigSign storage writes below the Supabase Free project ceiling.
-- Operators can tune this cap in platform_resource_limits.
alter table public.platform_resource_limits
  add column project_storage_cap_bytes bigint not null default 838860800
  check (project_storage_cap_bytes between 1048576 and 1073741824);

create table public.project_storage_reservations (
  reservation_id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  bucket text not null check (bucket in ('signature-assets','signed-documents','completion-certificates')),
  object_path text not null check (char_length(object_path) between 3 and 1024),
  reserved_bytes bigint not null check (reserved_bytes between 1 and 10485760),
  expires_at timestamptz not null default now() + interval '15 minutes',
  created_at timestamptz not null default now(),
  unique(bucket,object_path)
);
alter table public.project_storage_reservations enable row level security;
revoke all on public.project_storage_reservations from public,anon,authenticated,service_role;
grant select on public.organization_storage_reservations,public.project_storage_reservations to service_role;

create or replace function public.enforce_document_storage_cap()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  used_bytes bigint;
  document_limit integer;
  project_limit bigint;
  document_count bigint;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('digsign-global-storage-cap'));
  perform 1 from public.organizations where id=new.organization_id and deleted_at is null for update;
  if not found then raise exception 'ORGANIZATION_NOT_FOUND' using errcode='P0002'; end if;
  select max_documents_per_organization,project_storage_cap_bytes
    into document_limit,project_limit
    from public.platform_resource_limits where singleton=true;
  if document_limit is null or project_limit is null then raise exception 'RESOURCE_LIMITS_NOT_CONFIGURED' using errcode='55000'; end if;
  select count(*) into document_count from public.documents
    where organization_id=new.organization_id and deleted_at is null;
  if document_count>=document_limit then raise exception 'ORGANIZATION_DOCUMENT_LIMIT' using errcode='54000'; end if;

  delete from public.organization_storage_reservations where expires_at<=now();
  delete from public.project_storage_reservations where expires_at<=now();
  select
    coalesce((select sum(case when o.metadata->>'size' ~ '^[0-9]+$' then (o.metadata->>'size')::bigint else 0 end) from storage.objects o),0)
    + coalesce((select sum(d.file_size) from public.documents d where d.deleted_at is null and not exists(
        select 1 from storage.objects o where o.bucket_id='original-documents' and o.name=d.storage_path)),0)
    + coalesce((select sum(r.file_size) from public.organization_storage_reservations r where r.expires_at>now() and r.document_id<>new.id and not exists(
        select 1 from public.documents d where d.id=r.document_id and d.deleted_at is null)),0)
    + coalesce((select sum(r.reserved_bytes) from public.project_storage_reservations r where r.expires_at>now()),0)
    into used_bytes;
  if used_bytes+new.file_size>project_limit then raise exception 'PROJECT_STORAGE_LIMIT' using errcode='54000'; end if;

  select coalesce(sum(d.file_size),0) into used_bytes from public.documents d
    where d.organization_id=new.organization_id and d.deleted_at is null;
  select used_bytes+coalesce(sum(r.file_size),0) into used_bytes from public.organization_storage_reservations r
    where r.organization_id=new.organization_id and r.expires_at>now() and r.document_id<>new.id
      and not exists(select 1 from public.documents d where d.id=r.document_id and d.deleted_at is null);
  if used_bytes+new.file_size>200*1024*1024 then raise exception 'ORGANIZATION_STORAGE_LIMIT' using errcode='54000'; end if;
  return new;
end;
$$;

create or replace function public.reserve_project_storage(
  p_reservation uuid,p_org uuid,p_bucket text,p_object_path text,p_bytes bigint
)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  used_bytes bigint;
  project_limit bigint;
  existing public.project_storage_reservations%rowtype;
begin
  if p_reservation is null or p_org is null or p_bucket is null or p_object_path is null or p_bytes is null
    or p_bytes not between 1 and 10485760
    or p_bucket not in ('signature-assets','signed-documents','completion-certificates')
    or left(p_object_path,char_length(p_org::text)+1)<>(p_org::text||'/') then
    raise exception 'INVALID_STORAGE_RESERVATION' using errcode='22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('digsign-global-storage-cap'));
  perform 1 from public.organizations where id=p_org and deleted_at is null for update;
  if not found then raise exception 'ORGANIZATION_NOT_FOUND' using errcode='P0002'; end if;
  delete from public.project_storage_reservations where expires_at<=now();
  select * into existing from public.project_storage_reservations where reservation_id=p_reservation;
  if found then
    if existing.organization_id=p_org and existing.bucket=p_bucket and existing.object_path=p_object_path and existing.reserved_bytes=p_bytes and existing.expires_at>now() then return; end if;
    raise exception 'STORAGE_RESERVATION_CONFLICT' using errcode='23505';
  end if;
  select project_storage_cap_bytes into project_limit from public.platform_resource_limits where singleton=true;
  if project_limit is null then raise exception 'RESOURCE_LIMITS_NOT_CONFIGURED' using errcode='55000'; end if;
  select
    coalesce((select sum(case when o.metadata->>'size' ~ '^[0-9]+$' then (o.metadata->>'size')::bigint else 0 end) from storage.objects o),0)
    + coalesce((select sum(d.file_size) from public.documents d where d.deleted_at is null and not exists(
        select 1 from storage.objects o where o.bucket_id='original-documents' and o.name=d.storage_path)),0)
    + coalesce((select sum(r.file_size) from public.organization_storage_reservations r where r.expires_at>now() and not exists(
        select 1 from public.documents d where d.id=r.document_id and d.deleted_at is null)),0)
    + coalesce((select sum(r.reserved_bytes) from public.project_storage_reservations r where r.expires_at>now()),0)
    into used_bytes;
  if used_bytes+p_bytes>project_limit then raise exception 'PROJECT_STORAGE_LIMIT' using errcode='54000'; end if;
  insert into public.project_storage_reservations(reservation_id,organization_id,bucket,object_path,reserved_bytes)
    values(p_reservation,p_org,p_bucket,p_object_path,p_bytes);
end;
$$;

create or replace function public.release_project_storage(p_reservation uuid)
returns void
language sql security definer
set search_path = ''
as $$
  delete from public.project_storage_reservations where reservation_id=p_reservation;
$$;

revoke all on function public.reserve_project_storage(uuid,uuid,text,text,bigint) from public,anon,authenticated;
revoke all on function public.release_project_storage(uuid) from public,anon,authenticated;
grant execute on function public.reserve_project_storage(uuid,uuid,text,text,bigint) to service_role;
grant execute on function public.release_project_storage(uuid) to service_role;

create or replace function public.purge_expired_storage_reservations(p_batch integer default 1000)
returns integer
language plpgsql security definer
set search_path = ''
as $$
declare deleted_count integer := 0; batch_deleted integer;
begin
  if p_batch<1 or p_batch>5000 then raise exception 'INVALID_BATCH' using errcode='22023'; end if;
  with expired as (
    select document_id from public.organization_storage_reservations
    where expires_at<=now() order by expires_at limit p_batch
  )
  delete from public.organization_storage_reservations r using expired e where r.document_id=e.document_id;
  get diagnostics batch_deleted=row_count;
  deleted_count:=deleted_count+batch_deleted;
  with expired as (
    select reservation_id from public.project_storage_reservations
    where expires_at<=now() order by expires_at limit p_batch
  )
  delete from public.project_storage_reservations r using expired e where r.reservation_id=e.reservation_id;
  get diagnostics batch_deleted=row_count;
  deleted_count:=deleted_count+batch_deleted;
  return deleted_count;
end;
$$;
revoke all on function public.purge_expired_storage_reservations(integer) from public,anon,authenticated;
grant execute on function public.purge_expired_storage_reservations(integer) to service_role;

create or replace function public.get_platform_resource_usage()
returns jsonb
language sql security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'database_bytes',pg_catalog.pg_database_size(pg_catalog.current_database()),
    'storage_bytes',coalesce((
      select sum(case when o.metadata->>'size' ~ '^[0-9]+$' then (o.metadata->>'size')::bigint else 0 end)
      from storage.objects o
    ),0),
    'reserved_storage_bytes',
      coalesce((select sum(r.file_size) from public.organization_storage_reservations r where r.expires_at>now()),0)
      + coalesce((select sum(r.reserved_bytes) from public.project_storage_reservations r where r.expires_at>now()),0),
    'storage_objects',(select count(*) from storage.objects),
    'organizations',(select count(*) from public.organizations where deleted_at is null),
    'documents',(select count(*) from public.documents where deleted_at is null),
    'api_requests_30d',(select count(*) from public.api_usage_logs where created_at>=now()-interval '30 days'),
    'webhook_deliveries_30d',(select count(*) from public.webhook_deliveries where created_at>=now()-interval '30 days')
  );
$$;
revoke all on function public.get_platform_resource_usage() from public,anon,authenticated;
grant execute on function public.get_platform_resource_usage() to service_role;

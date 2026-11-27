-- Application-level per-organization document cap; operators may adjust it
-- with SQL without changing application code or enabling paid infrastructure.
create table public.platform_resource_limits (
  singleton boolean primary key default true check (singleton),
  max_documents_per_organization integer not null default 1000 check (max_documents_per_organization between 1 and 100000),
  updated_at timestamptz not null default now()
);
insert into public.platform_resource_limits(singleton) values(true) on conflict(singleton) do nothing;
alter table public.platform_resource_limits enable row level security;
revoke all on public.platform_resource_limits from public,anon,authenticated;
grant select,update on public.platform_resource_limits to service_role;

create or replace function public.enforce_document_storage_cap()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  used_bytes bigint;
  document_limit integer;
  document_count bigint;
begin
  perform 1 from public.organizations where id=new.organization_id and deleted_at is null for update;
  if not found then raise exception 'ORGANIZATION_NOT_FOUND' using errcode='P0002'; end if;
  select max_documents_per_organization into document_limit
  from public.platform_resource_limits where singleton=true;
  if document_limit is null then raise exception 'RESOURCE_LIMITS_NOT_CONFIGURED' using errcode='55000'; end if;
  select count(*) into document_count from public.documents
  where organization_id=new.organization_id and deleted_at is null;
  if document_count>=document_limit then raise exception 'ORGANIZATION_DOCUMENT_LIMIT' using errcode='54000'; end if;

  delete from public.organization_storage_reservations
  where organization_id=new.organization_id and expires_at<=now();
  select coalesce(sum(d.file_size),0) into used_bytes from public.documents d
  where d.organization_id=new.organization_id and d.deleted_at is null;
  select used_bytes+coalesce(sum(r.file_size),0) into used_bytes
  from public.organization_storage_reservations r
  where r.organization_id=new.organization_id and r.expires_at>now()
    and r.document_id<>new.id
    and not exists(select 1 from public.documents d where d.id=r.document_id and d.deleted_at is null);
  if used_bytes+new.file_size>200*1024*1024 then
    raise exception 'ORGANIZATION_STORAGE_LIMIT' using errcode='54000';
  end if;
  return new;
end;
$$;

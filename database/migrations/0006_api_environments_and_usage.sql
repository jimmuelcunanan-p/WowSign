-- Test and live API keys operate on isolated document sets.
alter table public.documents add column api_environment text not null default 'live'
  check (api_environment in ('test','live'));
alter table public.documents add column upload_ready boolean not null default false;
create index documents_org_environment_created_idx on public.documents(organization_id,api_environment,created_at desc)
  where deleted_at is null;

drop policy if exists documents_insert_org_editor on public.documents;
create policy documents_insert_org_editor on public.documents for insert to authenticated with check (
  api_environment='live' and status in ('draft','preparing') and created_by=(select auth.uid())
  and public.has_org_role(organization_id,array['owner','administrator','developer','member']::public.organization_role[])
  and exists(select 1 from public.organizations o where o.id=organization_id and o.deleted_at is null)
);

create or replace function public.enqueue_document_webhook()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  event_name text;
  event_environment text;
begin
  if tg_table_name='documents' and tg_op='UPDATE' and not old.upload_ready and new.upload_ready then
    delete from public.organization_storage_reservations where document_id=new.id;
    perform public.dispatch_webhook_event(new.organization_id,'document.created',jsonb_build_object('documentId',new.id,'title',new.title,'status',new.status,'apiEnvironment',new.api_environment),new.api_environment);
    return new;
  end if;
  if tg_table_name='audit_logs' then
    event_name:=case new.event_type
      when 'document.sent' then 'document.sent' when 'document.viewed' then 'document.viewed'
      when 'document.signed' then 'document.signed' when 'document.completed' then 'document.completed'
      when 'document.declined' then 'document.declined' when 'document.voided' then 'document.voided' else null end;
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
drop trigger if exists documents_enqueue_created_webhook on public.documents;
create trigger documents_enqueue_created_webhook after update of upload_ready on public.documents
for each row execute function public.enqueue_document_webhook();
drop trigger if exists documents_enqueue_status_webhook on public.documents;
create trigger documents_enqueue_status_webhook after update of status on public.documents
for each row execute function public.enqueue_document_webhook();
drop trigger if exists audit_logs_enqueue_document_webhook on public.audit_logs;
create trigger audit_logs_enqueue_document_webhook after insert on public.audit_logs
for each row execute function public.enqueue_document_webhook();

create or replace function public.mark_document_upload_ready(p_document uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare doc public.documents%rowtype;
begin
  select * into doc from public.documents where id=p_document and deleted_at is null for update;
  if not found then raise exception 'DOCUMENT_NOT_FOUND' using errcode='P0002'; end if;
  if not public.has_org_role(doc.organization_id,array['owner','administrator','developer','member']::public.organization_role[]) then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  if doc.status not in ('draft','preparing') or not exists(select 1 from storage.objects o where o.bucket_id='original-documents' and o.name=doc.storage_path) then raise exception 'UPLOAD_NOT_AVAILABLE' using errcode='55000'; end if;
  update public.documents set upload_ready=true where id=p_document;
end $$;
revoke all on function public.mark_document_upload_ready(uuid) from public;
grant execute on function public.mark_document_upload_ready(uuid) to authenticated;

create table public.organization_storage_reservations(
  document_id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  file_size bigint not null check(file_size between 1 and 10485760),
  expires_at timestamptz not null default now()+interval '15 minutes',
  created_at timestamptz not null default now()
);
alter table public.organization_storage_reservations enable row level security;

create or replace function public.reserve_document_storage(p_org uuid,p_document uuid,p_file_size bigint,p_actor uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare used_bytes bigint; existing public.organization_storage_reservations%rowtype;
begin
  if p_file_size not between 1 and 10485760 then raise exception 'INVALID_FILE_SIZE' using errcode='22023'; end if;
  if auth.uid() is not null and auth.uid()<>p_actor then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  if not exists(select 1 from public.organization_members m where m.organization_id=p_org and m.user_id=p_actor and m.role in ('owner','administrator','developer','member')) then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  perform 1 from public.organizations where id=p_org and deleted_at is null for update;
  if not found then raise exception 'ORGANIZATION_NOT_FOUND' using errcode='P0002'; end if;
  delete from public.organization_storage_reservations where organization_id=p_org and expires_at<=now();
  select * into existing from public.organization_storage_reservations where document_id=p_document;
  if found then
    if existing.organization_id=p_org and existing.file_size=p_file_size and existing.expires_at>now() then return; end if;
    raise exception 'DOCUMENT_RESERVATION_CONFLICT' using errcode='23505';
  end if;
  select coalesce(sum(d.file_size),0) into used_bytes from public.documents d where d.organization_id=p_org and d.deleted_at is null;
  select used_bytes+coalesce(sum(r.file_size),0) into used_bytes from public.organization_storage_reservations r
    where r.organization_id=p_org and r.expires_at>now()
      and not exists(select 1 from public.documents d where d.id=r.document_id and d.deleted_at is null);
  if used_bytes+p_file_size>200*1024*1024 then raise exception 'ORGANIZATION_STORAGE_LIMIT' using errcode='54000'; end if;
  insert into public.organization_storage_reservations(document_id,organization_id,file_size) values(p_document,p_org,p_file_size);
end $$;

create or replace function public.release_document_storage_reservation(p_document uuid,p_org uuid,p_actor uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is not null and auth.uid()<>p_actor then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  if not exists(select 1 from public.organization_members m where m.organization_id=p_org and m.user_id=p_actor and m.role in ('owner','administrator','developer','member')) then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  delete from public.organization_storage_reservations where document_id=p_document and organization_id=p_org;
end $$;

create or replace function public.enforce_document_storage_cap()
returns trigger language plpgsql security definer set search_path = '' as $$
declare used_bytes bigint;
begin
  perform 1 from public.organizations where id=new.organization_id and deleted_at is null for update;
  if not found then raise exception 'ORGANIZATION_NOT_FOUND' using errcode='P0002'; end if;
  delete from public.organization_storage_reservations where organization_id=new.organization_id and expires_at<=now();
  select coalesce(sum(d.file_size),0) into used_bytes from public.documents d
    where d.organization_id=new.organization_id and d.deleted_at is null;
  select used_bytes+coalesce(sum(r.file_size),0) into used_bytes from public.organization_storage_reservations r
    where r.organization_id=new.organization_id and r.expires_at>now() and r.document_id<>new.id
      and not exists(select 1 from public.documents d where d.id=r.document_id and d.deleted_at is null);
  if used_bytes+new.file_size>200*1024*1024 then raise exception 'ORGANIZATION_STORAGE_LIMIT' using errcode='54000'; end if;
  return new;
end $$;
create trigger documents_enforce_storage_cap before insert on public.documents
for each row execute function public.enforce_document_storage_cap();

revoke all on function public.reserve_document_storage(uuid,uuid,bigint,uuid) from public;
revoke all on function public.release_document_storage_reservation(uuid,uuid,uuid) from public;
grant execute on function public.reserve_document_storage(uuid,uuid,bigint,uuid) to authenticated,service_role;
grant execute on function public.release_document_storage_reservation(uuid,uuid,uuid) to authenticated,service_role;

revoke update(signing_mode,expires_at) on public.documents from authenticated;
create or replace function public.set_document_signing_mode(p_document uuid,p_mode text)
returns void language plpgsql security definer set search_path = '' as $$
declare doc public.documents%rowtype;
begin
  if p_mode not in ('sequential','parallel') then raise exception 'INVALID_SIGNING_MODE' using errcode='22023'; end if;
  select * into doc from public.documents where id=p_document and deleted_at is null for update;
  if not found then raise exception 'DOCUMENT_NOT_FOUND' using errcode='P0002'; end if;
  if not public.has_org_role(doc.organization_id,array['owner','administrator','developer','member']::public.organization_role[]) then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  if doc.status not in ('draft','preparing') then raise exception 'DOCUMENT_NOT_PREPARABLE' using errcode='55000'; end if;
  update public.documents set signing_mode=p_mode where id=p_document;
end $$;
revoke all on function public.set_document_signing_mode(uuid,text) from public;
grant execute on function public.set_document_signing_mode(uuid,text) to authenticated;

create or replace function public.get_org_usage(p_org uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare result jsonb;
begin
  if auth.uid() is not null and not public.is_org_member(p_org) then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  select jsonb_build_object(
    'documents',count(d.id),
    'document_bytes',coalesce(sum(d.file_size),0),
    'api_requests_30d',(select count(*) from public.api_usage_logs l where l.organization_id=p_org and l.created_at>=now()-interval '30 days'),
    'webhook_deliveries_30d',(select count(*) from public.webhook_deliveries w join public.webhook_endpoints e on e.id=w.endpoint_id where e.organization_id=p_org and w.created_at>=now()-interval '30 days'),
    'completed_documents',count(d.id) filter(where d.status='completed')
  ) into result from public.documents d where d.organization_id=p_org and d.deleted_at is null;
  return result;
end $$;
revoke all on function public.get_org_usage(uuid) from public;
grant execute on function public.get_org_usage(uuid) to authenticated,service_role;

create or replace function public.void_document(p_document uuid,p_org uuid,p_actor uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare doc public.documents%rowtype;
begin
  select * into doc from public.documents where id=p_document and organization_id=p_org and deleted_at is null for update;
  if not found then raise exception 'DOCUMENT_NOT_FOUND' using errcode='P0002'; end if;
  if not exists(select 1 from public.organization_members m where m.organization_id=p_org and m.user_id=p_actor and m.role in ('owner','administrator','developer','member')) then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  if doc.status in ('completed','declined','expired','voided') then raise exception 'DOCUMENT_NOT_VOIDABLE' using errcode='55000'; end if;
  update public.signing_invitations i set revoked_at=now() from public.document_signers s where s.id=i.signer_id and s.document_id=p_document and i.used_at is null and i.revoked_at is null;
  delete from public.document_processing_locks where document_id=p_document;
  update public.documents set status='voided' where id=p_document;
  insert into public.audit_logs(organization_id,document_id,actor_type,actor_id,event_type) values(p_org,p_document,'user',p_actor,'document.voided');
  return jsonb_build_object('document_id',p_document,'status','voided');
end $$;
revoke all on function public.void_document(uuid,uuid,uuid) from public;
grant execute on function public.void_document(uuid,uuid,uuid) to service_role;

create table public.platform_maintenance_runs(
  task text primary key,
  last_ran_at timestamptz not null default '-infinity'::timestamptz
);
-- Maintenance timestamps are for trusted Worker/admin service-role calls only.
-- No client-facing policy is defined, so RLS denies anon/authenticated access.
alter table public.platform_maintenance_runs enable row level security;
create or replace function public.purge_expired_platform_logs()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare usage_count integer; event_count integer;
begin
  insert into public.platform_maintenance_runs(task) values('log-retention') on conflict do nothing;
  perform 1 from public.platform_maintenance_runs where task='log-retention' for update;
  if (select last_ran_at from public.platform_maintenance_runs where task='log-retention')>now()-interval '6 hours' then return jsonb_build_object('skipped',true); end if;
  update public.platform_maintenance_runs set last_ran_at=now() where task='log-retention';
  with old_rows as (select id from public.api_usage_logs where created_at<now()-interval '30 days' order by created_at limit 5000)
    delete from public.api_usage_logs l using old_rows o where l.id=o.id;
  get diagnostics usage_count=row_count;
  with old_events as (select id from public.webhook_events where created_at<now()-interval '30 days' order by created_at limit 1000)
    delete from public.webhook_events e using old_events o where e.id=o.id;
  get diagnostics event_count=row_count;
  return jsonb_build_object('usage_rows_deleted',usage_count,'events_deleted',event_count);
end $$;
revoke all on function public.purge_expired_platform_logs() from public;
grant execute on function public.purge_expired_platform_logs() to service_role;

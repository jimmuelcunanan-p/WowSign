-- Queue every private object for deletion when an organization document is
-- soft-deleted. Storage objects are removed by the Worker service role; RLS
-- clients never receive access to the signed-artifact buckets.
create table public.storage_cleanup_jobs (
  id uuid primary key default gen_random_uuid(),
  bucket_id text not null check (bucket_id in (
    'original-documents','signed-documents','signature-assets','completion-certificates'
  )),
  object_path text not null check (char_length(object_path) between 1 and 1024),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  retry_at timestamptz not null default now(),
  locked_until timestamptz,
  last_error_code text check (last_error_code is null or last_error_code in (
    'STORAGE_DELETE_FAILED','STORAGE_DELETE_TIMEOUT'
  )),
  created_at timestamptz not null default now(),
  unique (bucket_id, object_path)
);
create index storage_cleanup_due_idx on public.storage_cleanup_jobs(retry_at, created_at, locked_until);
alter table public.storage_cleanup_jobs enable row level security;

create or replace function public.enqueue_document_storage_cleanup()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.deleted_at is null and new.deleted_at is not null then
    insert into public.storage_cleanup_jobs(bucket_id, object_path)
      values ('original-documents', old.storage_path)
      on conflict (bucket_id, object_path) do nothing;
    if old.signing_pdf_path is not null then
      insert into public.storage_cleanup_jobs(bucket_id, object_path)
        values ('signed-documents', old.signing_pdf_path)
        on conflict (bucket_id, object_path) do nothing;
    end if;
    if old.completed_pdf_path is not null then
      insert into public.storage_cleanup_jobs(bucket_id, object_path)
        values ('signed-documents', old.completed_pdf_path)
        on conflict (bucket_id, object_path) do nothing;
    end if;
    insert into public.storage_cleanup_jobs(bucket_id, object_path)
      select 'signature-assets', s.asset_path from public.signatures s
      join public.document_signers signer on signer.id = s.signer_id
      where signer.document_id = old.id and s.asset_path is not null
      on conflict (bucket_id, object_path) do nothing;
    insert into public.storage_cleanup_jobs(bucket_id, object_path)
      select 'signed-documents', s.completed_pdf_path from public.signatures s
      join public.document_signers signer on signer.id = s.signer_id
      where signer.document_id = old.id and s.completed_pdf_path is not null
      on conflict (bucket_id, object_path) do nothing;
    insert into public.storage_cleanup_jobs(bucket_id, object_path)
      select 'completion-certificates', c.storage_path from public.completion_certificates c
      where c.document_id = old.id
      on conflict (bucket_id, object_path) do nothing;
  end if;
  return new;
end;
$$;

create trigger documents_enqueue_storage_cleanup
  after update of deleted_at on public.documents
  for each row execute function public.enqueue_document_storage_cleanup();

-- Backfill rows soft-deleted before this migration existed.
insert into public.storage_cleanup_jobs(bucket_id, object_path)
  select 'original-documents', d.storage_path from public.documents d where d.deleted_at is not null
  on conflict (bucket_id, object_path) do nothing;
insert into public.storage_cleanup_jobs(bucket_id, object_path)
  select 'signed-documents', d.signing_pdf_path from public.documents d
  where d.deleted_at is not null and d.signing_pdf_path is not null
  on conflict (bucket_id, object_path) do nothing;
insert into public.storage_cleanup_jobs(bucket_id, object_path)
  select 'signed-documents', d.completed_pdf_path from public.documents d
  where d.deleted_at is not null and d.completed_pdf_path is not null
  on conflict (bucket_id, object_path) do nothing;
insert into public.storage_cleanup_jobs(bucket_id, object_path)
  select 'signature-assets', s.asset_path from public.signatures s
  join public.document_signers signer on signer.id = s.signer_id
  join public.documents d on d.id = signer.document_id
  where d.deleted_at is not null and s.asset_path is not null
  on conflict (bucket_id, object_path) do nothing;
insert into public.storage_cleanup_jobs(bucket_id, object_path)
  select 'signed-documents', s.completed_pdf_path from public.signatures s
  join public.document_signers signer on signer.id = s.signer_id
  join public.documents d on d.id = signer.document_id
  where d.deleted_at is not null and s.completed_pdf_path is not null
  on conflict (bucket_id, object_path) do nothing;
insert into public.storage_cleanup_jobs(bucket_id, object_path)
  select 'completion-certificates', c.storage_path from public.completion_certificates c
  join public.documents d on d.id = c.document_id
  where d.deleted_at is not null
  on conflict (bucket_id, object_path) do nothing;

create or replace function public.claim_storage_cleanup_jobs(p_batch integer default 10)
returns table(id uuid, bucket_id text, object_path text, attempt_count integer)
language plpgsql security definer set search_path = '' as $$
begin
  if p_batch < 1 or p_batch > 50 then raise exception 'INVALID_BATCH' using errcode = '22023'; end if;
  return query
    with due as (
      select j.id from public.storage_cleanup_jobs j
      where j.retry_at <= now() and (j.locked_until is null or j.locked_until <= now())
      order by j.retry_at, j.created_at
      limit p_batch
      for update skip locked
    )
    update public.storage_cleanup_jobs j
      set locked_until = now() + interval '5 minutes', attempt_count = j.attempt_count + 1
      from due where j.id = due.id
      returning j.id, j.bucket_id, j.object_path, j.attempt_count;
end;
$$;

create or replace function public.finish_storage_cleanup_job(
  p_id uuid, p_deleted boolean, p_error_code text default null
) returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_deleted then
    delete from public.storage_cleanup_jobs where id = p_id;
    return;
  end if;
  if p_error_code is null or p_error_code not in ('STORAGE_DELETE_FAILED','STORAGE_DELETE_TIMEOUT') then
    raise exception 'INVALID_STORAGE_CLEANUP_ERROR' using errcode = '22023';
  end if;
  update public.storage_cleanup_jobs
    set locked_until = null,
        retry_at = now() + make_interval(secs => least(3600, 10 * (2 ^ least(attempt_count, 8))::integer)),
        last_error_code = p_error_code
    where id = p_id;
end;
$$;

revoke all on table public.storage_cleanup_jobs from public, anon, authenticated;
revoke all on function public.claim_storage_cleanup_jobs(integer) from public, anon, authenticated;
revoke all on function public.finish_storage_cleanup_job(uuid, boolean, text) from public, anon, authenticated;
grant select, insert, update, delete on public.storage_cleanup_jobs to service_role;
grant execute on function public.claim_storage_cleanup_jobs(integer) to service_role;
grant execute on function public.finish_storage_cleanup_job(uuid, boolean, text) to service_role;

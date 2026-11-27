-- DigSign Phase 2 document metadata and private Supabase Storage.
create type public.document_status as enum (
  'draft', 'preparing', 'sent', 'viewed', 'partially_signed', 'completed',
  'declined', 'expired', 'voided'
);

create table public.documents (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 200),
  file_name text not null check (char_length(file_name) between 1 and 255),
  storage_path text not null unique,
  content_type text not null check (content_type = 'application/pdf'),
  file_size bigint not null check (file_size between 1 and 10485760),
  status public.document_status not null default 'preparing',
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint documents_storage_path_matches_id check (
    storage_path = organization_id::text || '/' || id::text || '/original.pdf'
  )
);

create index documents_org_created_idx on public.documents(organization_id, created_at desc) where deleted_at is null;
create index documents_org_status_idx on public.documents(organization_id, status) where deleted_at is null;
create index documents_created_by_idx on public.documents(created_by);

create table public.document_versions (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents(id) on delete cascade,
  version_number integer not null check (version_number > 0),
  storage_path text not null,
  content_type text not null check (content_type = 'application/pdf'),
  file_size bigint not null check (file_size between 1 and 10485760),
  sha256 text,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  unique (document_id, version_number),
  unique (storage_path)
);

create index document_versions_document_idx on public.document_versions(document_id, version_number desc);

create or replace function public.record_initial_document_version()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.document_versions(document_id, version_number, storage_path, content_type, file_size, created_by)
  values (new.id, 1, new.storage_path, new.content_type, new.file_size, new.created_by);
  return new;
end;
$$;

create trigger documents_record_initial_version after insert on public.documents
for each row execute function public.record_initial_document_version();

create or replace function public.set_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger documents_set_updated_at before update on public.documents
for each row execute function public.set_updated_at();

alter table public.documents enable row level security;
alter table public.document_versions enable row level security;

create policy documents_select_org_member on public.documents
for select to authenticated
using (public.is_org_member(organization_id) and deleted_at is null);

create policy documents_insert_org_editor on public.documents
for insert to authenticated
with check (
  created_by = (select auth.uid())
  and public.has_org_role(organization_id, array['owner', 'administrator', 'developer', 'member']::public.organization_role[])
  and exists (select 1 from public.organizations o where o.id = organization_id and o.deleted_at is null)
);

create policy documents_update_org_editor on public.documents
for update to authenticated
using (
  public.has_org_role(organization_id, array['owner', 'administrator', 'developer', 'member']::public.organization_role[])
  and deleted_at is null
  and exists (select 1 from public.organizations o where o.id = organization_id and o.deleted_at is null)
)
with check (
  public.has_org_role(organization_id, array['owner', 'administrator', 'developer', 'member']::public.organization_role[])
  and exists (select 1 from public.organizations o where o.id = organization_id and o.deleted_at is null)
);

create policy document_versions_select_org_member on public.document_versions
for select to authenticated
using (
  exists (
    select 1 from public.documents d
    where d.id = document_id and public.is_org_member(d.organization_id) and d.deleted_at is null
  )
);

grant select, insert on public.documents to authenticated;
grant update(title, deleted_at) on public.documents to authenticated;
grant select on public.document_versions to authenticated;

-- All four buckets are private. Only originals receive member-scoped direct
-- browser policies. Signed PDFs, signatures, and certificates are backend-only.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values
  ('original-documents', 'original-documents', false, 10485760, array['application/pdf']),
  ('signed-documents', 'signed-documents', false, 10485760, array['application/pdf']),
  ('signature-assets', 'signature-assets', false, 2097152, array['image/png']),
  ('completion-certificates', 'completion-certificates', false, 10485760, array['application/pdf'])
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

create policy original_documents_select_org_member on storage.objects
for select to authenticated
using (
  bucket_id = 'original-documents'
  and exists (
    select 1 from public.organizations o
    where o.id::text = split_part(name, '/', 1)
      and public.is_org_member(o.id)
      and o.deleted_at is null
  )
);

create policy original_documents_insert_org_editor on storage.objects
for insert to authenticated
with check (
  bucket_id = 'original-documents'
  and array_length(string_to_array(name, '/'), 1) = 3
  and split_part(name, '/', 3) = 'original.pdf'
  and exists (
    select 1 from public.organizations o
    where o.id::text = split_part(name, '/', 1)
      and public.has_org_role(o.id, array['owner', 'administrator', 'developer', 'member']::public.organization_role[])
      and o.deleted_at is null
  )
  and exists (
    select 1 from public.documents d
    where d.organization_id::text = split_part(name, '/', 1)
      and d.id::text = split_part(name, '/', 2)
      and d.storage_path = name
      and d.created_by = (select auth.uid())
      and d.deleted_at is null
  )
);

create policy original_documents_delete_org_editor on storage.objects
for delete to authenticated
using (
  bucket_id = 'original-documents'
  and exists (
    select 1 from public.organizations o
    where o.id::text = split_part(name, '/', 1)
      and public.has_org_role(o.id, array['owner', 'administrator', 'developer', 'member']::public.organization_role[])
  )
);

-- No authenticated policies are created for the other three buckets. They are
-- accessed only by future server code after it verifies membership/permissions.

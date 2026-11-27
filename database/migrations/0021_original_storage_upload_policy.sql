-- Restore the authenticated upload policy for private original PDFs.
-- This is forward-only for projects where migration 0002 was only partly applied.
begin;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('original-documents', 'original-documents', false, 10485760, array['application/pdf'])
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

grant insert on table storage.objects to authenticated;

drop policy if exists original_documents_insert_org_editor on storage.objects;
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

commit;

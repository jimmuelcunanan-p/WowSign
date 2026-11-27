-- Serializes PDF updates for parallel signing while allowing signers to sign in
-- any order. Rendering happens outside a database transaction; this lease keeps
-- two workers from concurrently replacing the in-progress PDF.
create table public.document_processing_locks (
  document_id uuid primary key references public.documents(id) on delete cascade,
  signer_id uuid not null references public.document_signers(id) on delete cascade,
  lock_hash text not null check (lock_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
alter table public.document_processing_locks enable row level security;
alter table public.signatures alter column asset_path drop not null;
alter table public.document_signers add constraint document_signers_free_workflow_limit check (signing_order between 1 and 10);

create or replace function public.release_signing_attempt(p_document_id uuid, p_lock_hash text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.document_processing_locks where document_id=p_document_id and lock_hash=p_lock_hash;
  return;
end;
$$;

create or replace function public.get_signing_status(p_token_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  invitation public.signing_invitations%rowtype;
  signer public.document_signers%rowtype;
  doc public.documents%rowtype;
begin
  select * into invitation from public.signing_invitations where token_hash=p_token_hash and revoked_at is null;
  if not found then raise exception 'INVITATION_INVALID' using errcode='P0002'; end if;
  select * into signer from public.document_signers where id=invitation.signer_id;
  select * into doc from public.documents where id=signer.document_id and deleted_at is null;
  if not found then raise exception 'DOCUMENT_UNAVAILABLE' using errcode='P0002'; end if;
  return jsonb_build_object('document_id',doc.id,'document_status',doc.status,'signer_id',signer.id,
    'signer_status',signer.status,'expires_at',invitation.expires_at,'expired',invitation.expires_at<=now(),
    'used',invitation.used_at is not null);
end;
$$;

create or replace function public.record_signer_decline(p_token_hash text, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  invitation public.signing_invitations%rowtype;
  signer public.document_signers%rowtype;
  doc public.documents%rowtype;
begin
  select * into invitation from public.signing_invitations
    where token_hash=p_token_hash and used_at is null and revoked_at is null and expires_at>now() for update;
  if not found then raise exception 'INVITATION_INVALID' using errcode='P0002'; end if;
  select * into signer from public.document_signers where id=invitation.signer_id for update;
  select * into doc from public.documents where id=signer.document_id and deleted_at is null for update;
  if not found or doc.status in ('voided','expired','declined','completed') or signer.status='signed' then raise exception 'DOCUMENT_UNAVAILABLE' using errcode='55000'; end if;
  if p_reason is null or char_length(p_reason)>500 then raise exception 'INVALID_DECLINE_REASON' using errcode='22023'; end if;
  update public.document_signers set status='declined',declined_at=now(),updated_at=now() where id=signer.id;
  update public.documents set status='declined' where id=doc.id;
  update public.signing_invitations set used_at=now() where id=invitation.id;
  delete from public.document_processing_locks where document_id=doc.id;
  insert into public.audit_logs(organization_id,document_id,actor_type,actor_id,actor_email,event_type,event_data)
    values(doc.organization_id,doc.id,'signer',signer.id,signer.email,'document.declined',jsonb_build_object('reason',p_reason));
  return jsonb_build_object('document_id',doc.id,'status','declined','signer_id',signer.id);
end;
$$;

create or replace function public.claim_signing_attempt(p_token_hash text, p_lock_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  inv public.signing_invitations%rowtype;
  signer public.document_signers%rowtype;
  doc public.documents%rowtype;
  first_order integer;
begin
  if p_lock_hash is null or p_lock_hash !~ '^[a-f0-9]{64}$' then raise exception 'INVALID_LOCK' using errcode = '22023'; end if;
  select * into inv from public.signing_invitations
    where token_hash = p_token_hash and used_at is null and revoked_at is null and expires_at > now()
    for update;
  if not found then raise exception 'INVITATION_INVALID' using errcode = 'P0002'; end if;
  select * into signer from public.document_signers where id = inv.signer_id for update;
  select * into doc from public.documents where id = signer.document_id and deleted_at is null for update;
  if not found or doc.status in ('voided', 'expired', 'declined', 'completed') then raise exception 'DOCUMENT_UNAVAILABLE' using errcode = '55000'; end if;
  if doc.expires_at is not null and doc.expires_at <= now() then raise exception 'INVITATION_EXPIRED' using errcode = '55000'; end if;
  if signer.status = 'signed' then raise exception 'SIGNER_ALREADY_COMPLETED' using errcode = '55000'; end if;
  if not exists (select 1 from public.signing_consents where signer_id = signer.id and consented) then raise exception 'CONSENT_REQUIRED' using errcode = '42501'; end if;
  if doc.signing_mode = 'sequential' then
    select min(signing_order) into first_order from public.document_signers where document_id = doc.id and status <> 'signed';
    if first_order is not null and signer.signing_order <> first_order then raise exception 'SIGNING_SEQUENCE_PENDING' using errcode = '55000'; end if;
  end if;
  delete from public.document_processing_locks where document_id = doc.id and expires_at <= now();
  if exists (select 1 from public.document_processing_locks where document_id = doc.id) then raise exception 'DOCUMENT_PROCESSING' using errcode = '55P03'; end if;
  insert into public.document_processing_locks(document_id, signer_id, lock_hash, expires_at)
  values (doc.id, signer.id, p_lock_hash, now() + interval '3 minutes');
  return jsonb_build_object(
    'document_id', doc.id, 'organization_id', doc.organization_id, 'signer_id', signer.id,
    'signer_email', signer.email, 'signer_name', signer.display_name,
    'document_title', doc.title, 'document_status', doc.status,
    'source_bucket', case when doc.signing_pdf_path is null then 'original-documents' else 'signed-documents' end,
    'source_path', coalesce(doc.signing_pdf_path, doc.storage_path),
    'signing_mode', doc.signing_mode, 'expires_at', inv.expires_at
  );
end;
$$;

create table public.completion_certificates (
  document_id uuid primary key references public.documents(id) on delete cascade,
  storage_path text not null unique,
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  certificate_data jsonb not null check (pg_column_size(certificate_data) <= 32768),
  created_at timestamptz not null default now()
);
alter table public.completion_certificates enable row level security;
create policy completion_certificates_select_org_member on public.completion_certificates
for select to authenticated using (
  exists(select 1 from public.documents d where d.id = document_id and d.deleted_at is null and public.is_org_member(d.organization_id))
);
grant select on public.completion_certificates to authenticated;

create or replace function public.record_signer_signature(
  p_token_hash text,
  p_lock_hash text,
  p_method public.signature_method,
  p_typed_name text,
  p_asset_path text,
  p_pdf_path text,
  p_sha256 text,
  p_field_values jsonb,
  p_certificate_path text,
  p_certificate_sha256 text,
  p_certificate_data jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  inv public.signing_invitations%rowtype;
  signer public.document_signers%rowtype;
  doc public.documents%rowtype;
  signed_count integer;
  total_count integer;
  field_count integer;
begin
  select * into inv from public.signing_invitations
    where token_hash = p_token_hash and used_at is null and revoked_at is null and expires_at > now() for update;
  if not found then raise exception 'INVITATION_INVALID' using errcode = 'P0002'; end if;
  select * into signer from public.document_signers where id = inv.signer_id for update;
  select * into doc from public.documents where id = signer.document_id and deleted_at is null for update;
  if not found or doc.status in ('voided', 'expired', 'declined', 'completed') then raise exception 'DOCUMENT_UNAVAILABLE' using errcode = '55000'; end if;
  if not exists (select 1 from public.document_processing_locks l where l.document_id = doc.id and l.signer_id = signer.id and l.lock_hash = p_lock_hash and l.expires_at > now()) then
    raise exception 'SIGNING_LOCK_INVALID' using errcode = '55P03';
  end if;
  if signer.status = 'signed' or exists(select 1 from public.signatures where signer_id = signer.id) then raise exception 'SIGNER_ALREADY_COMPLETED' using errcode = '23505'; end if;
  if not exists(select 1 from public.signing_consents where signer_id = signer.id and consented) then raise exception 'CONSENT_REQUIRED' using errcode = '42501'; end if;
  if jsonb_typeof(p_field_values) <> 'array' then raise exception 'INVALID_FIELD_VALUES' using errcode = '22023'; end if;
  if exists(select 1 from public.document_fields f where f.signer_id = signer.id and f.required and f.completed_value is null
    and not exists(select 1 from jsonb_array_elements(p_field_values) v where v->>'field_id' = f.id::text)) then
    raise exception 'REQUIRED_FIELDS_MISSING' using errcode = '23514';
  end if;
  if exists(select 1 from jsonb_array_elements(p_field_values) v
    where coalesce(v->>'field_id','') !~* '^[0-9a-f-]{36}$' or length(coalesce(v->>'value','')) > 4000
      or not exists(select 1 from public.document_fields f where f.id=(v->>'field_id')::uuid and f.signer_id=signer.id and f.completed_value is null)) then
    raise exception 'INVALID_FIELD_VALUES' using errcode = '22023';
  end if;
  select count(*) into field_count from jsonb_array_elements(p_field_values);
  if field_count <> (select count(distinct v->>'field_id') from jsonb_array_elements(p_field_values) v) then raise exception 'DUPLICATE_FIELD_VALUE' using errcode = '22023'; end if;
  update public.document_fields f set completed_value = v->>'value', completed_at = now(), updated_at = now()
    from jsonb_array_elements(p_field_values) v where f.id = (v->>'field_id')::uuid and f.signer_id = signer.id;
  if p_method = 'typed' and (p_typed_name is null or char_length(p_typed_name) not between 1 and 120) then raise exception 'INVALID_TYPED_SIGNATURE' using errcode = '22023'; end if;
  if p_method = 'drawn' and p_typed_name is not null then raise exception 'INVALID_DRAWN_SIGNATURE' using errcode = '22023'; end if;
  if (p_method='drawn' and p_asset_path is null) or p_pdf_path is null or p_sha256 is null or p_sha256 !~ '^[a-f0-9]{64}$' then raise exception 'INVALID_SIGNATURE_ARTIFACT' using errcode = '22023'; end if;
  insert into public.signatures(signer_id, method, typed_name, asset_path, completed_pdf_path, document_sha256)
    values(signer.id, p_method, p_typed_name, p_asset_path, p_pdf_path, p_sha256);
  update public.document_signers set status='signed', signed_at=now(), updated_at=now() where id=signer.id;
  update public.signing_invitations set used_at=now() where id=inv.id;
  select count(*) into total_count from public.document_signers where document_id=doc.id;
  select count(*) into signed_count from public.document_signers where document_id=doc.id and status='signed';
  if signed_count = total_count then
    if p_certificate_path is null or p_certificate_sha256 is null or p_certificate_sha256 !~ '^[a-f0-9]{64}$'
      or jsonb_typeof(p_certificate_data) <> 'object' or pg_column_size(p_certificate_data)>32768 then
      raise exception 'COMPLETION_CERTIFICATE_REQUIRED' using errcode='23514';
    end if;
    update public.signatures set completed_pdf_path=p_pdf_path, document_sha256=p_sha256
      where signer_id in (select id from public.document_signers where document_id=doc.id);
    update public.documents set status='completed', signing_pdf_path=null, completed_pdf_path=p_pdf_path,
      completed_sha256=p_sha256, completed_at=now() where id=doc.id;
    insert into public.completion_certificates(document_id,storage_path,sha256,certificate_data)
      values(doc.id,p_certificate_path,p_certificate_sha256,p_certificate_data);
  else
    if p_certificate_path is not null or p_certificate_sha256 is not null or p_certificate_data is not null then
      raise exception 'CERTIFICATE_TOO_EARLY' using errcode='22023';
    end if;
    update public.documents set status='partially_signed', signing_pdf_path=p_pdf_path where id=doc.id;
  end if;
  delete from public.document_processing_locks where document_id=doc.id and lock_hash=p_lock_hash;
  select count(*) into total_count from public.document_signers where document_id=doc.id;
  select count(*) into signed_count from public.document_signers where document_id=doc.id and status='signed';
  insert into public.audit_logs(organization_id, document_id, actor_type, actor_id, actor_email, event_type, event_data)
    values(doc.organization_id, doc.id, 'signer', signer.id, signer.email, 'document.signed', jsonb_build_object('method', p_method));
  if signed_count = total_count then
    insert into public.audit_logs(organization_id,document_id,actor_type,event_type,event_data)
      values(doc.organization_id,doc.id,'system','document.completed',jsonb_build_object('sha256',p_sha256,'certificate_sha256',p_certificate_sha256));
  end if;
  return jsonb_build_object('document_id', doc.id, 'signer_id', signer.id, 'status', case when signed_count=total_count then 'completed' else 'partially_signed' end, 'signed_count', signed_count, 'total_count', total_count, 'ready_to_finalize', signed_count = total_count);
end;
$$;

create or replace function public.finalize_signed_document(
  p_document_id uuid, p_pdf_path text, p_sha256 text,
  p_certificate_path text, p_certificate_sha256 text, p_certificate_data jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  doc public.documents%rowtype;
  signed_count integer;
  total_count integer;
begin
  select * into doc from public.documents where id=p_document_id and deleted_at is null for update;
  if not found or doc.status in ('voided','expired','declined','completed') then raise exception 'DOCUMENT_UNAVAILABLE' using errcode='55000'; end if;
  select count(*) into total_count from public.document_signers where document_id=doc.id;
  select count(*) into signed_count from public.document_signers where document_id=doc.id and status='signed';
  if total_count=0 or signed_count<>total_count then raise exception 'SIGNING_INCOMPLETE' using errcode='55000'; end if;
  if p_pdf_path is null or p_sha256 is null or p_sha256 !~ '^[a-f0-9]{64}$'
     or p_certificate_path is null or p_certificate_sha256 is null or p_certificate_sha256 !~ '^[a-f0-9]{64}$'
     or jsonb_typeof(p_certificate_data) <> 'object' or pg_column_size(p_certificate_data)>32768 then
    raise exception 'INVALID_COMPLETION_ARTIFACT' using errcode='22023';
  end if;
  update public.signatures s set completed_pdf_path=p_pdf_path, document_sha256=p_sha256
    from public.document_signers signer where signer.id=s.signer_id and signer.document_id=doc.id;
  update public.documents set status='completed', signing_pdf_path=null, completed_pdf_path=p_pdf_path, completed_sha256=p_sha256, completed_at=now() where id=doc.id;
  insert into public.completion_certificates(document_id, storage_path, sha256, certificate_data)
    values(doc.id, p_certificate_path, p_certificate_sha256, p_certificate_data);
  insert into public.audit_logs(organization_id, document_id, actor_type, event_type, event_data)
    values(doc.organization_id,doc.id,'system','document.completed',jsonb_build_object('sha256',p_sha256,'certificate_sha256',p_certificate_sha256));
  return jsonb_build_object('document_id',doc.id,'status','completed','signed_count',signed_count,'total_count',total_count,'sha256',p_sha256,'certificate_sha256',p_certificate_sha256);
end;
$$;

revoke all on function public.claim_signing_attempt(text,text) from public;
revoke all on function public.release_signing_attempt(uuid,text) from public;
revoke all on function public.get_signing_status(text) from public;
revoke all on function public.record_signer_decline(text,text) from public;
revoke all on function public.record_signer_signature(text,text,public.signature_method,text,text,text,text,jsonb,text,text,jsonb) from public;
revoke all on function public.finalize_signed_document(uuid,text,text,text,text,jsonb) from public;
grant execute on function public.claim_signing_attempt(text,text) to service_role;
grant execute on function public.release_signing_attempt(uuid,text) to service_role;
grant execute on function public.get_signing_status(text) to service_role;
grant execute on function public.record_signer_decline(text,text) to service_role;
grant execute on function public.record_signer_signature(text,text,public.signature_method,text,text,text,text,jsonb,text,text,jsonb) to service_role;
grant execute on function public.finalize_signed_document(uuid,text,text,text,text,jsonb) to service_role;

drop function if exists public.finalize_signed_document(uuid,text,text);
-- Remove the pre-lock signing RPC: it could record a signature without owning
-- the renderer lock or committing the generated artifact metadata atomically.
drop function if exists public.record_signer_signature(text,public.signature_method,text,text,jsonb);
-- Final artifacts are committed atomically by record_signer_signature now.
drop function if exists public.finalize_signed_document(uuid,text,text,text,text,jsonb);

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('signed-documents','signed-documents',false,10485760,array['application/pdf']),
       ('signature-assets','signature-assets',false,2097152,array['image/png']),
       ('completion-certificates','completion-certificates',false,10485760,array['application/pdf'])
on conflict (id) do update set public=false,file_size_limit=excluded.file_size_limit,allowed_mime_types=excluded.allowed_mime_types;

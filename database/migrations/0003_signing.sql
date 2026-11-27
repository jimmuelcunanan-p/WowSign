-- DigSign Phase 3 signing workflow foundation. Invitation tokens are stored as
-- SHA-256 hex digests; the plaintext is returned once by the Worker only.
create type public.signer_status as enum ('pending', 'viewed', 'signed', 'declined');
create type public.signature_field_type as enum ('signature', 'initials', 'date', 'text', 'checkbox');
create type public.signature_method as enum ('drawn', 'typed');

alter table public.documents
  add column signing_mode text not null default 'sequential' check (signing_mode in ('sequential', 'parallel')),
  add column sent_at timestamptz,
  add column expires_at timestamptz,
  add column signing_pdf_path text,
  add column completed_pdf_path text,
  add column completed_sha256 text check (completed_sha256 is null or completed_sha256 ~ '^[a-f0-9]{64}$'),
  add column completed_at timestamptz;

create table public.document_signers (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents(id) on delete cascade,
  email text not null check (char_length(email) <= 254),
  display_name text not null check (char_length(display_name) between 1 and 120),
  signing_order integer not null default 1 check (signing_order > 0),
  status public.signer_status not null default 'pending',
  invited_at timestamptz,
  viewed_at timestamptz,
  signed_at timestamptz,
  declined_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, document_id),
  unique (document_id, email)
);

create index document_signers_document_idx on public.document_signers(document_id, signing_order, created_at);
create index document_signers_email_idx on public.document_signers(lower(email));

create table public.document_fields (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents(id) on delete cascade,
  signer_id uuid not null,
  field_type public.signature_field_type not null,
  page_number integer not null check (page_number > 0),
  x numeric(7,6) not null check (x >= 0 and x <= 1),
  y numeric(7,6) not null check (y >= 0 and y <= 1),
  width numeric(7,6) not null check (width > 0 and width <= 1),
  height numeric(7,6) not null check (height > 0 and height <= 1),
  label text not null default '',
  required boolean not null default true,
  completed_value text,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint field_inside_page check (x + width <= 1 and y + height <= 1),
  foreign key (signer_id, document_id) references public.document_signers(id, document_id) on delete cascade
);

create index document_fields_document_page_idx on public.document_fields(document_id, page_number);
create index document_fields_signer_idx on public.document_fields(signer_id);

create table public.signing_invitations (
  id uuid primary key default gen_random_uuid(),
  signer_id uuid not null references public.document_signers(id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz not null,
  used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index signing_invitations_active_expiry_idx on public.signing_invitations(expires_at) where used_at is null and revoked_at is null;

create table public.signing_sessions (
  id uuid primary key default gen_random_uuid(),
  signer_id uuid not null references public.document_signers(id) on delete cascade,
  session_hash text not null unique check (session_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz not null,
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table public.signing_consents (
  id uuid primary key default gen_random_uuid(),
  signer_id uuid not null references public.document_signers(id) on delete cascade,
  consent_text_version text not null,
  consent_text text not null check (char_length(consent_text) between 20 and 1000),
  consented boolean not null check (consented),
  consented_at timestamptz not null default now(),
  user_agent text not null default '' check (char_length(user_agent) <= 512),
  unique (signer_id)
);

create table public.signatures (
  id uuid primary key default gen_random_uuid(),
  signer_id uuid not null unique references public.document_signers(id) on delete cascade,
  method public.signature_method not null,
  typed_name text check (typed_name is null or char_length(typed_name) between 1 and 120),
  asset_path text not null,
  completed_pdf_path text,
  document_sha256 text check (document_sha256 is null or document_sha256 ~ '^[a-f0-9]{64}$'),
  signed_at timestamptz not null default now(),
  constraint signature_representation check (
    (method = 'drawn' and typed_name is null)
    or (method = 'typed' and typed_name is not null)
  )
);

create table public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  document_id uuid references public.documents(id) on delete set null,
  actor_type text not null check (actor_type in ('user', 'signer', 'system', 'api')),
  actor_id uuid,
  actor_email text check (actor_email is null or char_length(actor_email) <= 254),
  event_type text not null check (char_length(event_type) between 1 and 100),
  event_data jsonb not null default '{}'::jsonb check (pg_column_size(event_data) <= 8192),
  created_at timestamptz not null default now()
);

create index audit_logs_document_idx on public.audit_logs(document_id, created_at desc);
create index audit_logs_org_idx on public.audit_logs(organization_id, created_at desc);

create or replace function public.create_signing_invitations(
  p_document_id uuid,
  p_actor_id uuid,
  p_entries jsonb,
  p_expires_at timestamptz
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  doc public.documents%rowtype;
  expected_count integer;
  entry_count integer;
  distinct_entry_count integer;
begin
  if jsonb_typeof(p_entries) <> 'array' or jsonb_array_length(p_entries) < 1 or jsonb_array_length(p_entries) > 50 then
    raise exception 'INVALID_SIGNER_LIST' using errcode = '22023';
  end if;
  select * into doc from public.documents where id = p_document_id and deleted_at is null for update;
  if not found or doc.status not in ('draft', 'preparing') then
    raise exception 'DOCUMENT_NOT_PREPARABLE' using errcode = '55000';
  end if;
  if not exists (
    select 1 from public.organization_members m
    where m.organization_id = doc.organization_id and m.user_id = p_actor_id
      and m.role in ('owner', 'administrator', 'developer', 'member')
  ) then
    raise exception 'NOT_AUTHORIZED' using errcode = '42501';
  end if;
  select count(*) into expected_count from public.document_signers where document_id = p_document_id and status = 'pending';
  select count(*) into entry_count from jsonb_array_elements(p_entries);
  select count(distinct e->>'signer_id') into distinct_entry_count from jsonb_array_elements(p_entries) e;
  if expected_count = 0 or expected_count <> entry_count or entry_count <> distinct_entry_count then
    raise exception 'SIGNER_LIST_CHANGED' using errcode = '40001';
  end if;
  if exists (
    select 1 from public.document_signers s
    where s.document_id = p_document_id and s.status = 'pending'
      and not exists (select 1 from jsonb_array_elements(p_entries) e where e->>'signer_id' = s.id::text)
  ) then raise exception 'SIGNER_LIST_CHANGED' using errcode = '40001'; end if;
  if exists (
    select 1 from public.document_signers s
    where s.document_id = p_document_id and not exists (
      select 1 from public.document_fields f where f.document_id = p_document_id and f.signer_id = s.id and f.field_type in ('signature','initials')
    )
  ) then
    raise exception 'SIGNER_HAS_NO_FIELDS' using errcode = '23514';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_entries) e
    where coalesce(e->>'signer_id', '') !~* '^[0-9a-f-]{36}$'
      or coalesce(e->>'token_hash', '') !~ '^[a-f0-9]{64}$'
      or not exists (
        select 1 from public.document_signers s
        where s.id = (e->>'signer_id')::uuid and s.document_id = p_document_id and s.status = 'pending'
      )
  ) then
    raise exception 'INVALID_INVITATION_ENTRY' using errcode = '22023';
  end if;
  if p_expires_at <= now() or p_expires_at > now() + interval '30 days' then
    raise exception 'INVALID_EXPIRATION' using errcode = '22023';
  end if;
  insert into public.signing_invitations(signer_id, token_hash, expires_at)
  select (e->>'signer_id')::uuid, e->>'token_hash', p_expires_at from jsonb_array_elements(p_entries) e;
  update public.document_signers s set invited_at = now(), updated_at = now()
  where s.document_id = p_document_id;
  update public.documents set status = 'sent', sent_at = now(), expires_at = p_expires_at where id = p_document_id;
  insert into public.audit_logs(organization_id, document_id, actor_type, actor_id, event_type)
  values (doc.organization_id, p_document_id, 'user', p_actor_id, 'document.sent');
end;
$$;

create or replace function public.record_signer_view(p_token_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  inv public.signing_invitations%rowtype;
  signer public.document_signers%rowtype;
  doc public.documents%rowtype;
  first_order integer;
begin
  select * into inv from public.signing_invitations
  where token_hash = p_token_hash and used_at is null and revoked_at is null and expires_at > now();
  if not found then raise exception 'INVITATION_INVALID' using errcode = 'P0002'; end if;
  select * into signer from public.document_signers where id = inv.signer_id for update;
  select * into doc from public.documents where id = signer.document_id and deleted_at is null for update;
  if not found or doc.status in ('voided', 'expired', 'declined', 'completed') then
    raise exception 'DOCUMENT_UNAVAILABLE' using errcode = '55000';
  end if;
  if doc.expires_at is not null and doc.expires_at <= now() then
    raise exception 'INVITATION_EXPIRED' using errcode = '55000';
  end if;
  if doc.signing_mode = 'sequential' then
    select min(signing_order) into first_order from public.document_signers
    where document_id = doc.id and status <> 'signed';
    if first_order is not null and signer.signing_order <> first_order then
      raise exception 'SIGNING_SEQUENCE_PENDING' using errcode = '55000';
    end if;
  end if;
  if signer.status = 'signed' then raise exception 'SIGNER_ALREADY_COMPLETED' using errcode = '55000'; end if;
  if signer.status = 'pending' then
    update public.document_signers set status = 'viewed', viewed_at = now(), updated_at = now() where id = signer.id;
    if doc.status = 'sent' then update public.documents set status = 'viewed' where id = doc.id; end if;
    insert into public.audit_logs(organization_id, document_id, actor_type, actor_id, actor_email, event_type)
    values (doc.organization_id, doc.id, 'signer', signer.id, signer.email, 'document.viewed');
  end if;
  return jsonb_build_object('document_id', doc.id, 'signer_id', signer.id, 'organization_id', doc.organization_id,
    'status', case when doc.status = 'sent' then 'viewed' else doc.status::text end);
end;
$$;

create or replace function public.record_signer_consent(
  p_token_hash text,
  p_text_version text,
  p_consent_text text,
  p_user_agent text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  inv public.signing_invitations%rowtype;
  signer public.document_signers%rowtype;
  doc public.documents%rowtype;
  inserted_at timestamptz;
begin
  select * into inv from public.signing_invitations
  where token_hash = p_token_hash and used_at is null and revoked_at is null and expires_at > now() for update;
  if not found then raise exception 'INVITATION_INVALID' using errcode = 'P0002'; end if;
  select * into signer from public.document_signers where id = inv.signer_id for update;
  select * into doc from public.documents where id = signer.document_id and deleted_at is null;
  if not found or signer.status = 'signed' or doc.status in ('voided', 'expired', 'declined', 'completed') then
    raise exception 'DOCUMENT_UNAVAILABLE' using errcode = '55000';
  end if;
  if p_text_version is null or p_consent_text is null or char_length(p_consent_text) not between 20 and 1000 then
    raise exception 'INVALID_CONSENT_RECORD' using errcode = '22023';
  end if;
  if p_user_agent is null or char_length(p_user_agent) > 512 then raise exception 'INVALID_USER_AGENT' using errcode = '22023'; end if;
  insert into public.signing_consents(signer_id, consent_text_version, consent_text, consented, user_agent)
  values (signer.id, p_text_version, p_consent_text, true, p_user_agent)
  on conflict (signer_id) do nothing;
  select consented_at into inserted_at from public.signing_consents where signer_id = signer.id;
  insert into public.audit_logs(organization_id, document_id, actor_type, actor_id, actor_email, event_type)
  select doc.organization_id, doc.id, 'signer', signer.id, signer.email, 'signing.consent'
  where not exists (select 1 from public.audit_logs a where a.document_id = doc.id and a.actor_id = signer.id and a.event_type = 'signing.consent');
  return jsonb_build_object('signer_id', signer.id, 'consented_at', inserted_at);
end;
$$;

create or replace function public.record_signer_signature(
  p_token_hash text,
  p_method public.signature_method,
  p_typed_name text,
  p_asset_path text,
  p_field_values jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  inv public.signing_invitations%rowtype;
  signer public.document_signers%rowtype;
  doc public.documents%rowtype;
  signed_count integer;
  total_count integer;
  next_status public.document_status;
begin
  select * into inv from public.signing_invitations
  where token_hash = p_token_hash and used_at is null and revoked_at is null and expires_at > now() for update;
  if not found then raise exception 'INVITATION_INVALID' using errcode = 'P0002'; end if;
  select * into signer from public.document_signers where id = inv.signer_id for update;
  select * into doc from public.documents where id = signer.document_id and deleted_at is null for update;
  if not found or doc.status in ('voided', 'expired', 'declined', 'completed') then
    raise exception 'DOCUMENT_UNAVAILABLE' using errcode = '55000';
  end if;
  if signer.status = 'signed' or exists(select 1 from public.signatures where signer_id = signer.id) then
    raise exception 'SIGNER_ALREADY_COMPLETED' using errcode = '23505';
  end if;
  if not exists(select 1 from public.signing_consents where signer_id = signer.id and consented) then
    raise exception 'CONSENT_REQUIRED' using errcode = '42501';
  end if;
  if doc.signing_mode = 'sequential' and exists (
    select 1 from public.document_signers prior
    where prior.document_id = doc.id and prior.signing_order < signer.signing_order and prior.status <> 'signed'
  ) then raise exception 'SIGNING_SEQUENCE_PENDING' using errcode = '55000'; end if;
  if jsonb_typeof(p_field_values) <> 'array' then raise exception 'INVALID_FIELD_VALUES' using errcode = '22023'; end if;
  if exists (
    select 1 from public.document_fields f
    where f.signer_id = signer.id and f.required and f.completed_value is null
      and not exists (select 1 from jsonb_array_elements(p_field_values) v where v->>'field_id' = f.id::text)
  ) then raise exception 'REQUIRED_FIELDS_MISSING' using errcode = '23514'; end if;
  if exists (
    select 1 from jsonb_array_elements(p_field_values) v
    where coalesce(v->>'field_id','') !~* '^[0-9a-f-]{36}$'
      or length(coalesce(v->>'value','')) > 4000
      or not exists(select 1 from public.document_fields f where f.id=(v->>'field_id')::uuid and f.signer_id=signer.id and f.completed_value is null)
  ) then raise exception 'INVALID_FIELD_VALUES' using errcode = '22023'; end if;
  update public.document_fields f set completed_value = v->>'value', completed_at = now(), updated_at = now()
  from jsonb_array_elements(p_field_values) v
  where f.id = (v->>'field_id')::uuid and f.signer_id = signer.id;
  if p_method = 'drawn' and (p_asset_path is null or p_typed_name is not null) then
    raise exception 'INVALID_SIGNATURE_METHOD' using errcode = '22023';
  elsif p_method = 'typed' and (p_typed_name is null or p_asset_path is not null) then
    raise exception 'INVALID_SIGNATURE_METHOD' using errcode = '22023';
  end if;
  if p_asset_path is null then raise exception 'INVALID_SIGNATURE_ASSET' using errcode = '22023'; end if;
  insert into public.signatures(signer_id, method, typed_name, asset_path, completed_pdf_path, document_sha256)
  values (signer.id, p_method, p_typed_name, p_asset_path, null, null);
  update public.document_signers set status = 'signed', signed_at = now(), updated_at = now() where id = signer.id;
  update public.signing_invitations set used_at = now() where id = inv.id;
  select count(*) into total_count from public.document_signers where document_id = doc.id;
  select count(*) into signed_count from public.document_signers where document_id = doc.id and status = 'signed';
  next_status := 'partially_signed';
  update public.documents set status = next_status where id = doc.id;
  insert into public.audit_logs(organization_id, document_id, actor_type, actor_id, actor_email, event_type, event_data)
  values (doc.organization_id, doc.id, 'signer', signer.id, signer.email, 'document.signed', jsonb_build_object('method', p_method));
  return jsonb_build_object('document_id', doc.id, 'signer_id', signer.id, 'status', next_status, 'signed_count', signed_count, 'total_count', total_count, 'ready_to_finalize', signed_count = total_count);
end;
$$;

create or replace function public.finalize_signed_document(
  p_document_id uuid,
  p_pdf_path text,
  p_sha256 text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  doc public.documents%rowtype;
  signed_count integer;
  total_count integer;
begin
  select * into doc from public.documents where id = p_document_id and deleted_at is null for update;
  if not found or doc.status in ('voided', 'expired', 'declined', 'completed') then raise exception 'DOCUMENT_UNAVAILABLE' using errcode = '55000'; end if;
  select count(*) into total_count from public.document_signers where document_id = doc.id;
  select count(*) into signed_count from public.document_signers where document_id = doc.id and status = 'signed';
  if total_count = 0 or total_count <> signed_count then raise exception 'SIGNING_INCOMPLETE' using errcode = '55000'; end if;
  if p_pdf_path is null or p_sha256 is null or p_sha256 !~ '^[a-f0-9]{64}$' then raise exception 'INVALID_COMPLETION_FILE' using errcode = '22023'; end if;
  update public.signatures s set completed_pdf_path = p_pdf_path, document_sha256 = p_sha256
  from public.document_signers signer where signer.id = s.signer_id and signer.document_id = doc.id;
  update public.documents set status = 'completed', signing_pdf_path = null, completed_pdf_path = p_pdf_path,
    completed_sha256 = p_sha256, completed_at = now() where id = doc.id;
  insert into public.audit_logs(organization_id, document_id, actor_type, event_type)
  values (doc.organization_id, doc.id, 'system', 'document.completed');
  return jsonb_build_object('document_id', doc.id, 'status', 'completed', 'signed_count', signed_count, 'total_count', total_count, 'sha256', p_sha256);
end;
$$;

revoke all on function public.create_signing_invitations(uuid, uuid, jsonb, timestamptz) from public;
revoke all on function public.record_signer_view(text) from public;
revoke all on function public.record_signer_consent(text, text, text, text) from public;
revoke all on function public.record_signer_signature(text, public.signature_method, text, text, jsonb) from public;
revoke all on function public.finalize_signed_document(uuid, text, text) from public;
grant execute on function public.create_signing_invitations(uuid, uuid, jsonb, timestamptz) to service_role;
grant execute on function public.record_signer_view(text) to service_role;
grant execute on function public.record_signer_consent(text, text, text, text) to service_role;
grant execute on function public.record_signer_signature(text, public.signature_method, text, text, jsonb) to service_role;
grant execute on function public.finalize_signed_document(uuid, text, text) to service_role;

create trigger document_signers_set_updated_at before update on public.document_signers
for each row execute function public.set_updated_at();
create trigger document_fields_set_updated_at before update on public.document_fields
for each row execute function public.set_updated_at();

alter table public.document_signers enable row level security;
alter table public.document_fields enable row level security;
alter table public.signing_invitations enable row level security;
alter table public.signing_sessions enable row level security;
alter table public.signing_consents enable row level security;
alter table public.signatures enable row level security;
alter table public.audit_logs enable row level security;

create policy document_signers_select_org_member on public.document_signers
for select to authenticated using (
  exists (select 1 from public.documents d where d.id = document_id and d.deleted_at is null and public.is_org_member(d.organization_id))
);
create policy document_signers_insert_org_editor on public.document_signers
for insert to authenticated with check (
  status = 'pending' and invited_at is null and signed_at is null
  and exists (
    select 1 from public.documents d
    where d.id = document_id and d.status in ('draft', 'preparing') and d.deleted_at is null
      and public.has_org_role(d.organization_id, array['owner', 'administrator', 'developer', 'member']::public.organization_role[])
  )
);
create policy document_signers_update_org_editor on public.document_signers
for update to authenticated using (
  status = 'pending' and exists (
    select 1 from public.documents d where d.id = document_id and d.status in ('draft', 'preparing')
      and public.has_org_role(d.organization_id, array['owner', 'administrator', 'developer', 'member']::public.organization_role[])
  )
) with check (status = 'pending' and invited_at is null);

create policy document_fields_select_org_member on public.document_fields
for select to authenticated using (
  exists (select 1 from public.documents d where d.id = document_id and d.deleted_at is null and public.is_org_member(d.organization_id))
);
create policy document_fields_insert_org_editor on public.document_fields
for insert to authenticated with check (
  completed_value is null and completed_at is null
  and exists (
    select 1 from public.documents d where d.id = document_id and d.status in ('draft', 'preparing')
      and d.deleted_at is null and public.has_org_role(d.organization_id, array['owner', 'administrator', 'developer', 'member']::public.organization_role[])
  )
);
create policy document_fields_update_org_editor on public.document_fields
for update to authenticated using (
  completed_value is null and completed_at is null
  and exists (select 1 from public.documents d where d.id = document_id and d.status in ('draft', 'preparing')
    and public.has_org_role(d.organization_id, array['owner', 'administrator', 'developer', 'member']::public.organization_role[]))
) with check (
  completed_value is null and completed_at is null
  and exists (select 1 from public.documents d where d.id = document_id and d.status in ('draft', 'preparing')
    and public.has_org_role(d.organization_id, array['owner', 'administrator', 'developer', 'member']::public.organization_role[]))
);
create policy document_fields_delete_org_editor on public.document_fields
for delete to authenticated using (
  completed_value is null and completed_at is null
  and exists (select 1 from public.documents d where d.id = document_id and d.status in ('draft', 'preparing')
    and public.has_org_role(d.organization_id, array['owner', 'administrator', 'developer', 'member']::public.organization_role[]))
);

create policy signatures_select_org_member on public.signatures
for select to authenticated using (
  exists (select 1 from public.document_signers s join public.documents d on d.id = s.document_id
    where s.id = signer_id and d.deleted_at is null and public.is_org_member(d.organization_id))
);
create policy audit_logs_select_org_member on public.audit_logs
for select to authenticated using (public.is_org_member(organization_id));

grant select, insert on public.document_signers to authenticated;
grant update(email, display_name, signing_order) on public.document_signers to authenticated;
grant update(signing_mode, expires_at) on public.documents to authenticated;
grant select, insert, delete on public.document_fields to authenticated;
grant update(signer_id, field_type, page_number, x, y, width, height, label, required) on public.document_fields to authenticated;
grant select on public.signatures, public.audit_logs to authenticated;
-- Invitations, sessions, consents, signature writes, signer state transitions,
-- and audit event writes are server-only. The Worker secret is never sent to web.

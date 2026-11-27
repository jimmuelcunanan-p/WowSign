-- A signer must have an actual signature placement field before an invitation
-- can be issued. Initials are separate text fields and cannot replace signing.
create or replace function public.require_signer_signature_field()
returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (
    select 1 from public.document_fields f
    where f.signer_id = new.signer_id and f.field_type = 'signature'
  ) then
    raise exception 'SIGNATURE_FIELD_REQUIRED' using errcode = '23514';
  end if;
  return new;
end;
$$;

revoke all on function public.require_signer_signature_field() from public, anon, authenticated;
grant execute on function public.require_signer_signature_field() to service_role;

create trigger signing_invitations_require_signature_field
before insert or update of signer_id on public.signing_invitations
for each row execute function public.require_signer_signature_field();

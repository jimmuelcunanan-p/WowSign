-- Restore the intended service-only access to organization invitations.
-- Safe to apply when earlier grants drifted; this changes privileges only.
alter table public.organization_invitations enable row level security;
revoke all on table public.organization_invitations from public, anon, authenticated;

revoke all on function public.create_organization_invitation(
  uuid, uuid, uuid, text, public.organization_role, text, timestamptz
) from public, anon, authenticated;
revoke all on function public.accept_organization_invitation(text, uuid, text)
  from public, anon, authenticated;

grant execute on function public.create_organization_invitation(
  uuid, uuid, uuid, text, public.organization_role, text, timestamptz
) to service_role;
grant execute on function public.accept_organization_invitation(text, uuid, text)
  to service_role;

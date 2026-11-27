-- Treat the existing reversible soft-delete flag as an organization suspension.
-- A suspension must cut off both browser RLS access and API-key authentication.
create or replace function public.is_org_member(target_org uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.organization_members m
    join public.organizations o on o.id = m.organization_id
    where m.organization_id = target_org
      and m.user_id = (select auth.uid())
      and o.deleted_at is null
  );
$$;

create or replace function public.has_org_role(target_org uuid, allowed_roles public.organization_role[])
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.organization_members m
    join public.organizations o on o.id = m.organization_id
    where m.organization_id = target_org
      and m.user_id = (select auth.uid())
      and m.role = any(allowed_roles)
      and o.deleted_at is null
  );
$$;

create or replace function public.authenticate_api_key(p_key_hash text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare k public.api_keys%rowtype;
begin
  select ak.* into k
  from public.api_keys ak
  join public.organizations o on o.id = ak.organization_id and o.deleted_at is null
  where ak.key_hash = p_key_hash and ak.revoked_at is null
  for update of ak;
  if not found then return null; end if;
  if not exists (
    select 1 from public.organization_members m
    where m.organization_id = k.organization_id
      and m.user_id = k.created_by
      and m.role in ('owner','administrator','developer')
  ) then return null; end if;
  update public.api_keys set last_used_at = now() where id = k.id;
  return jsonb_build_object('id',k.id,'user_id',k.created_by,'organization_id',k.organization_id,'environment',k.environment,'scopes',k.scopes);
end;
$$;

revoke all on function public.is_org_member(uuid) from public;
revoke all on function public.has_org_role(uuid, public.organization_role[]) from public;
revoke all on function public.authenticate_api_key(text) from public;
grant execute on function public.is_org_member(uuid) to authenticated;
grant execute on function public.has_org_role(uuid, public.organization_role[]) to authenticated;
grant execute on function public.authenticate_api_key(text) to service_role;

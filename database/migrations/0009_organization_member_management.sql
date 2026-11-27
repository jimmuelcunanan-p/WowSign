create or replace function public.set_organization_member_role(p_org uuid,p_actor uuid,p_user uuid,p_role public.organization_role)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor_role public.organization_role; target_role public.organization_role;
begin
  if auth.uid() is not null and auth.uid()<>p_actor then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  if p_role not in ('administrator','developer','member','viewer') then raise exception 'INVALID_MEMBER_ROLE' using errcode='22023'; end if;
  perform 1 from public.organizations where id=p_org and deleted_at is null for update;
  if not found then raise exception 'ORGANIZATION_NOT_FOUND' using errcode='P0002'; end if;
  select role into actor_role from public.organization_members where organization_id=p_org and user_id=p_actor for update;
  if actor_role is null or actor_role not in ('owner','administrator') then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  select role into target_role from public.organization_members where organization_id=p_org and user_id=p_user for update;
  if not found then raise exception 'MEMBER_NOT_FOUND' using errcode='P0002'; end if;
  if target_role='owner' or p_user=p_actor then raise exception 'OWNER_OR_SELF_PROTECTED' using errcode='42501'; end if;
  if actor_role<>'owner' and p_role='administrator' then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  update public.organization_members set role=p_role where organization_id=p_org and user_id=p_user;
  return jsonb_build_object('organization_id',p_org,'user_id',p_user,'role',p_role);
end $$;

create or replace function public.remove_organization_member(p_org uuid,p_actor uuid,p_user uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare actor_role public.organization_role; target_role public.organization_role;
begin
  if auth.uid() is not null and auth.uid()<>p_actor then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  perform 1 from public.organizations where id=p_org and deleted_at is null for update;
  if not found then raise exception 'ORGANIZATION_NOT_FOUND' using errcode='P0002'; end if;
  select role into actor_role from public.organization_members where organization_id=p_org and user_id=p_actor for update;
  if actor_role is null or actor_role not in ('owner','administrator') then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  select role into target_role from public.organization_members where organization_id=p_org and user_id=p_user for update;
  if not found then raise exception 'MEMBER_NOT_FOUND' using errcode='P0002'; end if;
  if target_role='owner' or p_user=p_actor then raise exception 'OWNER_OR_SELF_PROTECTED' using errcode='42501'; end if;
  delete from public.organization_members where organization_id=p_org and user_id=p_user;
  return jsonb_build_object('organization_id',p_org,'user_id',p_user,'removed',true);
end $$;

revoke all on function public.set_organization_member_role(uuid,uuid,uuid,public.organization_role) from public,anon,authenticated;
revoke all on function public.remove_organization_member(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.set_organization_member_role(uuid,uuid,uuid,public.organization_role) to service_role;
grant execute on function public.remove_organization_member(uuid,uuid,uuid) to service_role;

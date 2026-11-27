-- Apply this migration once only. If organization_invitations already exists,
-- inspect the remaining objects and reconcile migration history or add a
-- follow-up migration; do not drop invitation data to replay this file.
create table public.organization_invitations (
  id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  email text not null check (email=lower(btrim(email)) and char_length(email) between 3 and 254),
  role public.organization_role not null check (role in ('administrator','developer','member','viewer')),
  token_hash text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  invited_by uuid not null references auth.users(id),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  check (expires_at>created_at),
  check (accepted_at is null or revoked_at is null)
);
create index organization_invitations_org_created_idx on public.organization_invitations(organization_id,created_at desc);
alter table public.organization_invitations enable row level security;
revoke all on table public.organization_invitations from public,anon,authenticated;

create or replace function public.create_organization_invitation(
  p_org uuid,p_actor uuid,p_invite_id uuid,p_email text,p_role public.organization_role,p_token_hash text,p_expires_at timestamptz
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare prior public.organization_invitations%rowtype; result_id uuid;
begin
  if auth.uid() is not null and auth.uid()<>p_actor then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  if p_email<>lower(btrim(p_email)) or char_length(p_email) not between 3 and 254 or p_email !~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then raise exception 'INVALID_EMAIL' using errcode='22023'; end if;
  if p_role not in ('administrator','developer','member','viewer') then raise exception 'INVALID_INVITATION_ROLE' using errcode='22023'; end if;
  if p_token_hash !~ '^[a-f0-9]{64}$' or p_expires_at<=now() or p_expires_at>now()+interval '7 days' then raise exception 'INVALID_INVITATION' using errcode='22023'; end if;
  perform 1 from public.organizations where id=p_org and deleted_at is null for update;
  if not found then raise exception 'ORGANIZATION_NOT_FOUND' using errcode='P0002'; end if;
  if not exists(select 1 from public.organization_members where organization_id=p_org and user_id=p_actor and role in ('owner','administrator')) then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  if exists(select 1 from auth.users u join public.organization_members m on m.user_id=u.id where m.organization_id=p_org and lower(u.email)=p_email) then raise exception 'ALREADY_ORGANIZATION_MEMBER' using errcode='23505'; end if;
  select * into prior from public.organization_invitations where organization_id=p_org and email=p_email for update;
  if found then
    if prior.accepted_at is not null then raise exception 'INVITATION_ALREADY_ACCEPTED' using errcode='23505'; end if;
    if prior.revoked_at is null and prior.expires_at>now() then raise exception 'INVITATION_ALREADY_PENDING' using errcode='23505'; end if;
    update public.organization_invitations set id=p_invite_id,role=p_role,token_hash=p_token_hash,invited_by=p_actor,expires_at=p_expires_at,accepted_at=null,revoked_at=null,created_at=now()
      where id=prior.id returning id into result_id;
  else
    insert into public.organization_invitations(id,organization_id,email,role,token_hash,invited_by,expires_at)
      values(p_invite_id,p_org,p_email,p_role,p_token_hash,p_actor,p_expires_at) returning id into result_id;
  end if;
  return jsonb_build_object('id',result_id,'organization_id',p_org,'email',p_email,'role',p_role,'expires_at',p_expires_at);
end $$;

create or replace function public.accept_organization_invitation(p_token_hash text,p_user uuid,p_email text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare invite public.organization_invitations%rowtype;
begin
  if auth.uid() is not null and auth.uid()<>p_user then raise exception 'NOT_AUTHORIZED' using errcode='42501'; end if;
  if p_token_hash !~ '^[a-f0-9]{64}$' or p_email is null then raise exception 'INVITATION_INVALID' using errcode='22023'; end if;
  select * into invite from public.organization_invitations where token_hash=p_token_hash and accepted_at is null and revoked_at is null and expires_at>now() for update;
  if not found then raise exception 'INVITATION_INVALID_OR_EXPIRED' using errcode='P0002'; end if;
  if lower(invite.email)<>lower(p_email) then raise exception 'INVITATION_EMAIL_MISMATCH' using errcode='42501'; end if;
  if not exists(select 1 from public.organizations where id=invite.organization_id and deleted_at is null) then raise exception 'ORGANIZATION_NOT_FOUND' using errcode='P0002'; end if;
  if exists(select 1 from public.organization_members where organization_id=invite.organization_id and user_id=p_user) then raise exception 'ALREADY_ORGANIZATION_MEMBER' using errcode='23505'; end if;
  insert into public.organization_members(organization_id,user_id,role) values(invite.organization_id,p_user,invite.role);
  update public.organization_invitations set accepted_at=now() where id=invite.id;
  return jsonb_build_object('organization_id',invite.organization_id,'role',invite.role);
end $$;

revoke all on function public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz) from public,anon,authenticated;
revoke all on function public.accept_organization_invitation(text,uuid,text) from public,anon,authenticated;
grant execute on function public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz) to service_role;
grant execute on function public.accept_organization_invitation(text,uuid,text) to service_role;

-- DigSign Phase 1 foundation. Apply to a new Supabase PostgreSQL project.
create extension if not exists pgcrypto;

create type public.organization_role as enum ('owner', 'administrator', 'developer', 'member', 'viewer');

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 2 and 120),
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table public.organization_members (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role public.organization_role not null default 'member',
  joined_at timestamptz not null default now(),
  primary key (organization_id, user_id)
);

create index organization_members_user_id_idx on public.organization_members(user_id);
create index organizations_created_by_idx on public.organizations(created_by);

create or replace function public.is_org_member(target_org uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.organization_members m
    where m.organization_id = target_org and m.user_id = (select auth.uid())
  );
$$;

create or replace function public.has_org_role(target_org uuid, allowed_roles public.organization_role[])
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.organization_members m
    where m.organization_id = target_org and m.user_id = (select auth.uid()) and m.role = any(allowed_roles)
  );
$$;

revoke all on function public.is_org_member(uuid) from public;
revoke all on function public.has_org_role(uuid, public.organization_role[]) from public;
grant execute on function public.is_org_member(uuid) to authenticated;
grant execute on function public.has_org_role(uuid, public.organization_role[]) to authenticated;

create or replace function public.add_organization_creator()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  insert into public.organization_members(organization_id, user_id, role)
  values (new.id, new.created_by, 'owner');
  return new;
end;
$$;

create trigger organizations_add_creator
after insert on public.organizations
for each row execute function public.add_organization_creator();

alter table public.profiles enable row level security;
alter table public.organizations enable row level security;
alter table public.organization_members enable row level security;

create policy profiles_select_self on public.profiles
for select to authenticated using (id = (select auth.uid()));
create policy profiles_insert_self on public.profiles
for insert to authenticated with check (id = (select auth.uid()));
create policy profiles_update_self on public.profiles
for update to authenticated using (id = (select auth.uid())) with check (id = (select auth.uid()));

create policy organizations_select_member on public.organizations
for select to authenticated using (public.is_org_member(id) and deleted_at is null);
create policy organizations_insert_self on public.organizations
for insert to authenticated with check (created_by = (select auth.uid()));
create policy organizations_update_admin on public.organizations
for update to authenticated
using (public.has_org_role(id, array['owner', 'administrator']::public.organization_role[]))
with check (public.has_org_role(id, array['owner', 'administrator']::public.organization_role[]));

create policy organization_members_select_member on public.organization_members
for select to authenticated using (public.is_org_member(organization_id));
grant select, insert, update on public.profiles to authenticated;
grant select, insert on public.organizations to authenticated;
grant update(name, deleted_at) on public.organizations to authenticated;
grant select on public.organization_members to authenticated;

-- Deliberately no direct membership insert/delete grant. Invitation/role transfer
-- functions with explicit authorization will be added in the organization phase.

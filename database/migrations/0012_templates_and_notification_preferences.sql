create table public.document_templates (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  name text not null check (char_length(btrim(name)) between 1 and 120),
  description text not null default '' check (char_length(description)<=500),
  signing_mode text not null default 'sequential' check (signing_mode in ('sequential','parallel')),
  field_layout jsonb not null default '[]'::jsonb check (
    case when jsonb_typeof(field_layout)='array' then jsonb_array_length(field_layout)<=100 and pg_column_size(field_layout)<=131072 else false end
  ),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index document_templates_org_updated_idx on public.document_templates(organization_id,updated_at desc) where deleted_at is null;
alter table public.document_templates enable row level security;
create policy document_templates_select_org_member on public.document_templates for select to authenticated using (
  public.is_org_member(organization_id) and deleted_at is null and exists(select 1 from public.organizations o where o.id=organization_id and o.deleted_at is null)
);
create policy document_templates_insert_org_editor on public.document_templates for insert to authenticated with check (
  created_by=(select auth.uid()) and public.has_org_role(organization_id,array['owner','administrator','developer','member']::public.organization_role[])
  and exists(select 1 from public.organizations o where o.id=organization_id and o.deleted_at is null)
);
create policy document_templates_update_org_editor on public.document_templates for update to authenticated using (
  public.has_org_role(organization_id,array['owner','administrator','developer','member']::public.organization_role[]) and deleted_at is null
  and exists(select 1 from public.organizations o where o.id=organization_id and o.deleted_at is null)
) with check (
  public.has_org_role(organization_id,array['owner','administrator','developer','member']::public.organization_role[])
  and exists(select 1 from public.organizations o where o.id=organization_id and o.deleted_at is null)
);
grant select,insert on public.document_templates to authenticated;
grant update(name,description,signing_mode,field_layout,deleted_at) on public.document_templates to authenticated;
create trigger document_templates_set_updated_at before update on public.document_templates for each row execute function public.set_updated_at();

create table public.notification_preferences (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  document_activity boolean not null default true,
  webhook_failures boolean not null default true,
  product_updates boolean not null default false,
  digest_frequency text not null default 'never' check (digest_frequency in ('never','daily','weekly')),
  updated_at timestamptz not null default now(),
  primary key(organization_id,user_id)
);
alter table public.notification_preferences enable row level security;
create policy notification_preferences_select_self on public.notification_preferences for select to authenticated using (
  user_id=(select auth.uid()) and public.is_org_member(organization_id) and exists(select 1 from public.organizations o where o.id=organization_id and o.deleted_at is null)
);
create policy notification_preferences_insert_self on public.notification_preferences for insert to authenticated with check (
  user_id=(select auth.uid()) and public.is_org_member(organization_id) and exists(select 1 from public.organizations o where o.id=organization_id and o.deleted_at is null)
);
create policy notification_preferences_update_self on public.notification_preferences for update to authenticated using (
  user_id=(select auth.uid()) and public.is_org_member(organization_id) and exists(select 1 from public.organizations o where o.id=organization_id and o.deleted_at is null)
) with check (user_id=(select auth.uid()) and public.is_org_member(organization_id) and exists(select 1 from public.organizations o where o.id=organization_id and o.deleted_at is null));
grant select,insert,update on public.notification_preferences to authenticated;
create trigger notification_preferences_set_updated_at before update on public.notification_preferences for each row execute function public.set_updated_at();

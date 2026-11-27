-- Read-only preflight for an existing Supabase project. Returns one result set;
-- it does not select or change application data.
with checks(check_name, actual, expected) as (
  select 'table exists',
         (to_regclass('public.organization_invitations') is not null)::text,
         'true'
  union all
  select 'index exists',
         (to_regclass('public.organization_invitations_org_created_idx') is not null)::text,
         'true'
  union all
  select 'create RPC exists',
         (to_regprocedure('public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz)') is not null)::text,
         'true'
  union all
  select 'accept RPC exists',
         (to_regprocedure('public.accept_organization_invitation(text,uuid,text)') is not null)::text,
         'true'
  union all
  select 'RLS enabled',
         coalesce((
           select c.relrowsecurity::text
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relname = 'organization_invitations' and c.relkind = 'r'
         ), 'false'),
         'true'
  union all
  select 'client RLS policies exist',
         exists(
           select 1 from pg_policies
           where schemaname = 'public'
             and tablename = 'organization_invitations'
             and roles::text[] && array['anon', 'authenticated', 'public']::text[]
         )::text,
         'false'
  union all
  select 'anon can SELECT table',
         coalesce((
           select has_table_privilege('anon', c.oid, 'SELECT')::text
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relname = 'organization_invitations' and c.relkind = 'r'
         ), 'false'),
         'false'
  union all
  select 'authenticated can SELECT table',
         coalesce((
           select has_table_privilege('authenticated', c.oid, 'SELECT')::text
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relname = 'organization_invitations' and c.relkind = 'r'
         ), 'false'),
         'false'
  union all
  select 'anon can execute create RPC',
         case when to_regprocedure('public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz)') is null then 'missing'
              else has_function_privilege('anon','public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz)','EXECUTE')::text end,
         'false'
  union all
  select 'authenticated can execute create RPC',
         case when to_regprocedure('public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz)') is null then 'missing'
              else has_function_privilege('authenticated','public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz)','EXECUTE')::text end,
         'false'
  union all
  select 'service_role can execute create RPC',
         case when to_regprocedure('public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz)') is null then 'missing'
              else has_function_privilege('service_role','public.create_organization_invitation(uuid,uuid,uuid,text,public.organization_role,text,timestamptz)','EXECUTE')::text end,
         'true'
  union all
  select 'anon can execute accept RPC',
         case when to_regprocedure('public.accept_organization_invitation(text,uuid,text)') is null then 'missing'
              else has_function_privilege('anon','public.accept_organization_invitation(text,uuid,text)','EXECUTE')::text end,
         'false'
  union all
  select 'authenticated can execute accept RPC',
         case when to_regprocedure('public.accept_organization_invitation(text,uuid,text)') is null then 'missing'
              else has_function_privilege('authenticated','public.accept_organization_invitation(text,uuid,text)','EXECUTE')::text end,
         'false'
  union all
  select 'service_role can execute accept RPC',
         case when to_regprocedure('public.accept_organization_invitation(text,uuid,text)') is null then 'missing'
              else has_function_privilege('service_role','public.accept_organization_invitation(text,uuid,text)','EXECUTE')::text end,
         'true'
)
select check_name, actual, expected, actual = expected as passed
from checks
order by check_name;

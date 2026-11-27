create or replace function public.get_platform_resource_usage()
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'database_bytes', pg_catalog.pg_database_size(pg_catalog.current_database()),
    'storage_bytes', coalesce((
      select sum(case when o.metadata->>'size' ~ '^[0-9]+$' then (o.metadata->>'size')::bigint else 0 end)
      from storage.objects o
    ), 0),
    'storage_objects', (select count(*) from storage.objects),
    'organizations', (select count(*) from public.organizations where deleted_at is null),
    'documents', (select count(*) from public.documents where deleted_at is null),
    'api_requests_30d', (select count(*) from public.api_usage_logs where created_at >= now() - interval '30 days'),
    'webhook_deliveries_30d', (select count(*) from public.webhook_deliveries where created_at >= now() - interval '30 days')
  );
$$;

revoke all on function public.get_platform_resource_usage() from public, anon, authenticated;
grant execute on function public.get_platform_resource_usage() to service_role;

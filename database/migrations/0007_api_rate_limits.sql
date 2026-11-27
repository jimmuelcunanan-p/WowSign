-- Durable per-key API limits. Counters are transactionally incremented in Postgres,
-- so concurrent requests cannot bypass the application safeguards.
create table public.api_rate_limit_windows (
  api_key_id uuid not null references public.api_keys(id) on delete cascade,
  window_kind text not null check (window_kind in ('minute','day')),
  window_start timestamptz not null,
  request_count integer not null check (request_count > 0),
  primary key (api_key_id,window_kind,window_start)
);
alter table public.api_rate_limit_windows enable row level security;
revoke all on table public.api_rate_limit_windows from public,anon,authenticated;

create or replace function public.consume_api_rate_limit(p_api_key_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  minute_start timestamptz := date_trunc('minute',clock_timestamp());
  day_start timestamptz := date_trunc('day',clock_timestamp() at time zone 'UTC') at time zone 'UTC';
  minute_count integer;
  day_count integer;
  minute_limit constant integer := 60;
  day_limit constant integer := 5000;
  retry_seconds integer := 1;
begin
  if not exists(select 1 from public.api_keys where id=p_api_key_id and revoked_at is null) then
    raise exception 'API_KEY_NOT_ACTIVE' using errcode='42501';
  end if;
  insert into public.api_rate_limit_windows(api_key_id,window_kind,window_start,request_count)
  values(p_api_key_id,'minute',minute_start,1)
  on conflict(api_key_id,window_kind,window_start) do update
    set request_count=least(public.api_rate_limit_windows.request_count+1,minute_limit+1)
  returning request_count into minute_count;
  insert into public.api_rate_limit_windows(api_key_id,window_kind,window_start,request_count)
  values(p_api_key_id,'day',day_start,1)
  on conflict(api_key_id,window_kind,window_start) do update
    set request_count=least(public.api_rate_limit_windows.request_count+1,day_limit+1)
  returning request_count into day_count;
  delete from public.api_rate_limit_windows where api_key_id=p_api_key_id and window_start<clock_timestamp()-interval '2 days';
  if day_count>day_limit then
    retry_seconds:=greatest(1,ceil(extract(epoch from day_start+interval '1 day'-clock_timestamp()))::integer);
  elsif minute_count>minute_limit then
    retry_seconds:=greatest(1,ceil(extract(epoch from minute_start+interval '1 minute'-clock_timestamp()))::integer);
  end if;
  return jsonb_build_object(
    'allowed',minute_count<=minute_limit and day_count<=day_limit,
    'limit',minute_limit,
    'remaining',greatest(0,minute_limit-minute_count),
    'daily_limit',day_limit,
    'daily_remaining',greatest(0,day_limit-day_count),
    'retry_after',retry_seconds
  );
end $$;
revoke all on function public.consume_api_rate_limit(uuid) from public,anon,authenticated;
grant execute on function public.consume_api_rate_limit(uuid) to service_role;

-- Keep the retention task bounded while allowing a small amount of diagnostic history.
create index api_rate_limit_windows_expiry_idx on public.api_rate_limit_windows(window_start);

create or replace function public.purge_expired_platform_logs()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare usage_count integer; event_count integer; rate_count integer;
begin
  insert into public.platform_maintenance_runs(task) values('log-retention') on conflict do nothing;
  perform 1 from public.platform_maintenance_runs where task='log-retention' for update;
  if (select last_ran_at from public.platform_maintenance_runs where task='log-retention')>now()-interval '6 hours' then return jsonb_build_object('skipped',true); end if;
  update public.platform_maintenance_runs set last_ran_at=now() where task='log-retention';
  with old_rows as (select id from public.api_usage_logs where created_at<now()-interval '30 days' order by created_at limit 5000)
    delete from public.api_usage_logs l using old_rows o where l.id=o.id;
  get diagnostics usage_count=row_count;
  with old_events as (select id from public.webhook_events where created_at<now()-interval '30 days' order by created_at limit 1000)
    delete from public.webhook_events e using old_events o where e.id=o.id;
  get diagnostics event_count=row_count;
  with old_rates as (select api_key_id,window_kind,window_start from public.api_rate_limit_windows where window_start<now()-interval '2 days' order by window_start limit 10000)
    delete from public.api_rate_limit_windows r using old_rates o where (r.api_key_id,r.window_kind,r.window_start)=(o.api_key_id,o.window_kind,o.window_start);
  get diagnostics rate_count=row_count;
  return jsonb_build_object('usage_rows_deleted',usage_count,'events_deleted',event_count,'rate_windows_deleted',rate_count);
end $$;
revoke all on function public.purge_expired_platform_logs() from public,anon,authenticated;
grant execute on function public.purge_expired_platform_logs() to service_role;

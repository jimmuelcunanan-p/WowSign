create table public.platform_error_logs (
  id bigint generated always as identity primary key,
  request_id text not null check (char_length(request_id) between 1 and 128),
  source text not null check (source in ('http','cron')),
  code text not null check (char_length(code) between 1 and 80),
  task text check (task is null or char_length(task) between 1 and 80),
  created_at timestamptz not null default now()
);
create index platform_error_logs_created_at_idx on public.platform_error_logs(created_at desc);
alter table public.platform_error_logs enable row level security;
revoke all on public.platform_error_logs from public,anon,authenticated;
grant select,insert on public.platform_error_logs to service_role;
grant usage,select on sequence public.platform_error_logs_id_seq to service_role;

create or replace function public.purge_expired_platform_error_logs(p_batch integer default 1000)
returns integer
language plpgsql security definer
set search_path = ''
as $$
declare deleted_count integer;
begin
  if p_batch < 1 or p_batch > 5000 then raise exception 'INVALID_BATCH' using errcode='22023'; end if;
  with expired as (
    select id from public.platform_error_logs
    where created_at < now() - interval '30 days'
    order by created_at limit p_batch
  )
  delete from public.platform_error_logs logs using expired where logs.id=expired.id;
  get diagnostics deleted_count = row_count;
  return deleted_count;
end;
$$;
revoke all on function public.purge_expired_platform_error_logs(integer) from public,anon,authenticated;
grant execute on function public.purge_expired_platform_error_logs(integer) to service_role;

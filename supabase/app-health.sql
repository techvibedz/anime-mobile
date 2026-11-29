-- All-users app health (2026-11-29). Feeds the admin App Health panel's
-- "كل المستخدمين" (live) view.
--
-- Users' phones do NOT run extra checks. lib/healthTelemetry.ts counts the
-- outcomes of work the app is ALREADY doing for the user (source page loads,
-- WebView fallbacks, server lists, manga pages, AniList/Jikan calls) in
-- memory, and sends one small batch at most every 5 minutes (plus when the
-- app goes to the background). This table keeps only hourly counters per
-- component — no user id, no per-user rows.
--
-- Security model (same as server_health_hourly in fan-features.sql):
--   * RLS on with NO policies → clients can't read or write the tables.
--   * report_app_health(): SECURITY DEFINER, authenticated only, validates
--     every field, caps counts, one batch per user per 4 minutes.
--   * admin_app_health(): SECURITY DEFINER, admin email only.
-- Retention: rows older than 8 days are deleted hourly (pg_cron, if on).

begin;

create table if not exists public.app_health_hourly (
  component text not null check (component ~ '^[a-z0-9:._-]{1,48}$'),
  hour timestamptz not null,
  ok_count integer not null default 0,
  fail_count integer not null default 0,
  ms_sum bigint not null default 0,
  ms_n integer not null default 0,
  -- How many batches mentioned this component (≈ device-reports).
  reports integer not null default 0,
  primary key (component, hour)
);
alter table public.app_health_hourly enable row level security;

create table if not exists public.app_health_limits (
  user_id uuid primary key references auth.users (id) on delete cascade,
  last_report timestamptz not null default now()
);
alter table public.app_health_limits enable row level security;

create or replace function public.report_app_health(p_rows jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_prev timestamptz;
  r jsonb;
  v_c text;
  v_ok integer;
  v_fail integer;
  v_ms bigint;
  v_n integer;
begin
  if v_uid is null then return; end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then return; end if;
  if jsonb_array_length(p_rows) = 0 or jsonb_array_length(p_rows) > 40 then return; end if;

  -- One batch per user per 4 minutes; extra batches are silently dropped.
  select l.last_report into v_prev from public.app_health_limits l where l.user_id = v_uid;
  if v_prev is not null and v_prev > now() - interval '4 minutes' then return; end if;
  insert into public.app_health_limits as l (user_id, last_report) values (v_uid, now())
  on conflict (user_id) do update set last_report = now();

  for r in select * from jsonb_array_elements(p_rows) loop
    if jsonb_typeof(r) <> 'object' then continue; end if;
    v_c := r ->> 'c';
    if v_c is null or v_c !~ '^[a-z0-9:._-]{1,48}$' then continue; end if;
    v_ok := least(greatest(coalesce((r ->> 'ok')::integer, 0), 0), 1000);
    v_fail := least(greatest(coalesce((r ->> 'fail')::integer, 0), 0), 1000);
    if v_ok + v_fail = 0 then continue; end if;
    v_n := least(greatest(coalesce((r ->> 'n')::integer, 0), 0), v_ok);
    v_ms := least(greatest(coalesce((r ->> 'ms')::bigint, 0), 0), v_n::bigint * 120000);
    insert into public.app_health_hourly as h (component, hour, ok_count, fail_count, ms_sum, ms_n, reports)
    values (v_c, date_trunc('hour', now()), v_ok, v_fail, v_ms, v_n, 1)
    on conflict (component, hour) do update set
      ok_count = h.ok_count + excluded.ok_count,
      fail_count = h.fail_count + excluded.fail_count,
      ms_sum = h.ms_sum + excluded.ms_sum,
      ms_n = h.ms_n + excluded.ms_n,
      reports = h.reports + 1;
  end loop;
exception when others then
  return; -- telemetry must never error back to a user's phone
end;
$$;

revoke execute on function public.report_app_health(jsonb) from public;
revoke execute on function public.report_app_health(jsonb) from anon;
grant execute on function public.report_app_health(jsonb) to authenticated;

-- Admin read: per component over the last p_hours (1..168), plus the most
-- recent hour on its own, plus how many users reported in the window.
create or replace function public.admin_app_health(p_hours integer default 24)
returns table (
  component text,
  ok integer, fail integer, avg_ms integer, reports integer,
  recent_ok integer, recent_fail integer,
  reporters_window integer
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_hours integer := least(greatest(coalesce(p_hours, 24), 1), 168);
  v_from timestamptz := date_trunc('hour', now()) - make_interval(hours => v_hours - 1);
  v_reporters integer;
begin
  if not public.device_logs_is_admin() then
    raise exception 'not admin' using errcode = '42501';
  end if;
  select count(*)::int into v_reporters from public.app_health_limits l where l.last_report >= v_from;
  return query
    select
      h.component,
      sum(h.ok_count)::int,
      sum(h.fail_count)::int,
      case when sum(h.ms_n) > 0 then (sum(h.ms_sum) / sum(h.ms_n))::int else null end,
      sum(h.reports)::int,
      coalesce(sum(h.ok_count) filter (where h.hour >= date_trunc('hour', now()) - interval '1 hour'), 0)::int,
      coalesce(sum(h.fail_count) filter (where h.hour >= date_trunc('hour', now()) - interval '1 hour'), 0)::int,
      v_reporters
    from public.app_health_hourly h
    where h.hour >= v_from
    group by h.component;
end;
$$;

revoke execute on function public.admin_app_health(integer) from public;
revoke execute on function public.admin_app_health(integer) from anon;
grant execute on function public.admin_app_health(integer) to authenticated;

commit;

-- Retention (idempotent).
do $$
begin
  if (select exists (select 1 from pg_extension where extname = 'pg_cron')) then
    begin perform cron.unschedule('app_health_cleanup'); exception when others then null; end;
    perform cron.schedule('app_health_cleanup', '17 * * * *',
      'delete from public.app_health_hourly where hour < now() - interval ''8 days''');
  end if;
end $$;

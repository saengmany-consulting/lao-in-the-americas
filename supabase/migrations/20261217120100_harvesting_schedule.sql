-- Harvesting Center, part 2: unavailable-source bookkeeping and the scheduler.

alter table public.harvest_records add column if not exists status_before_unavailable text;

create or replace function public.harvest_mark_missing(rid uuid) returns void
language sql security definer set search_path = public as $$
  update public.harvest_records set missing_since = coalesce(missing_since, now()) where id = rid;
$$;
revoke all on function public.harvest_mark_missing(uuid) from public, anon, authenticated;

-- Hourly tick. The Edge Function decides which sources are due (daily / weekly /
-- monthly), continues unfinished scheduled runs, and does nothing at all while
-- production harvesting is switched off.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

select cron.schedule(
  'laoarchive-harvest-tick',
  '17 * * * *',
  $job$
    select net.http_post(
      url := 'https://trkzwlltoygmrxdstijx.supabase.co/functions/v1/harvest',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-token', (select cron_token from public.harvest_internal where id = 'main')),
      body := '{"action":"scheduled_tick"}'::jsonb,
      timeout_milliseconds := 5000)
  $job$
);

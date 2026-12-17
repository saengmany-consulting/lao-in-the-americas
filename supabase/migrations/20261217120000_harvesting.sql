-- Harvesting Center: metadata harvesting and aggregation (DPLA-style).
--
-- Everything here is PRIVATE to editors. Public records stay in archive_docs;
-- a harvested record only reaches archive_docs when an editor publishes it.
-- Additive only: no existing table, policy or function is changed.

create extension if not exists pg_trgm with schema extensions;

-- ---------------------------------------------------------------------------
-- Settings (single row)
-- ---------------------------------------------------------------------------
create table public.harvest_settings (
  id                 text primary key default 'main' check (id = 'main'),
  production_enabled boolean not null default false,  -- off until the dry run is reviewed
  auto_publish       boolean not null default false,  -- never on by default
  updated_at         timestamptz not null default now(),
  updated_by         text
);
insert into public.harvest_settings (id) values ('main');

-- Private token used only by the database scheduler to call the harvester.
create table public.harvest_internal (
  id         text primary key default 'main' check (id = 'main'),
  cron_token text not null default encode(extensions.gen_random_bytes(32), 'hex')
);
insert into public.harvest_internal (id) values ('main');

-- ---------------------------------------------------------------------------
-- Source institution registry
-- ---------------------------------------------------------------------------
create table public.harvest_sources (
  id                 text primary key check (id ~ '^[a-z0-9][a-z0-9_-]{1,40}$'),
  name               text not null,
  adapter            text not null check (adapter in ('dpla','oai_pmh','rest','iiif','file','manual')),
  institution_url    text,
  config             jsonb not null default '{}'::jsonb,   -- adapter settings (endpoint, metadata prefix, field map...)
  metadata_standard  text,                                -- e.g. "DPLA MAP 5", "oai_dc", "MODS"
  metadata_license   text,                                -- licence of the METADATA (not the objects)
  terms_url          text,
  rate_limit_per_min integer not null default 30 check (rate_limit_per_min between 1 and 600),
  enabled            boolean not null default true,
  schedule           text not null default 'off' check (schedule in ('off','daily','weekly','monthly')),
  next_run_at        timestamptz,
  last_run_at        timestamptz,
  last_success_at    timestamptz,
  notes              text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Search queries per source
-- ---------------------------------------------------------------------------
create table public.harvest_queries (
  id         uuid primary key default gen_random_uuid(),
  source_id  text not null references public.harvest_sources(id) on delete cascade,
  label      text not null,
  q          text not null,
  language   text not null default 'en',        -- language of the search term: en, lo, fr, historical, variant
  filters    jsonb not null default '{}'::jsonb, -- {date_after, date_before, country, state, provider, data_provider, collection, type}
  tier       text not null default 'core' check (tier in ('core','context')), -- context = Laos generally; always reviewed carefully
  enabled    boolean not null default true,
  notes      text,
  created_at timestamptz not null default now()
);
create index on public.harvest_queries (source_id);

-- ---------------------------------------------------------------------------
-- Harvest runs (history, progress, checkpoints)
-- ---------------------------------------------------------------------------
create table public.harvest_runs (
  id           uuid primary key default gen_random_uuid(),
  source_id    text not null references public.harvest_sources(id) on delete cascade,
  mode         text not null check (mode in ('dry_run','harvest')),
  trigger      text not null default 'manual' check (trigger in ('manual','scheduled')),
  status       text not null default 'queued' check (status in ('queued','running','paused','completed','partial','failed','cancelled')),
  max_records  integer not null default 100 check (max_records between 1 and 100000),
  query_ids    uuid[],
  checkpoint   jsonb not null default '{"query_index":0,"page":1}'::jsonb,
  counts       jsonb not null default '{}'::jsonb,
  started_by   text,
  started_at   timestamptz,
  heartbeat_at timestamptz,
  finished_at  timestamptz,
  error        text,
  created_at   timestamptz not null default now()
);
create index on public.harvest_runs (source_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Harvested records: original metadata kept verbatim + normalized copy
-- ---------------------------------------------------------------------------
create table public.harvest_records (
  id                  uuid primary key default gen_random_uuid(),
  source_id           text not null references public.harvest_sources(id) on delete restrict,
  source_record_id    text not null,                 -- id assigned by the source (DPLA id, OAI identifier...)
  raw                 jsonb not null,                -- EXACT metadata as supplied; never edited
  raw_text            text,                          -- verbatim payload for XML/CSV sources
  raw_format          text not null default 'json',
  raw_hash            text not null,                 -- sha-256 of the raw payload, for change detection
  normalized          jsonb not null,                -- common schema (Dublin Core / DPLA MAP informed); null fields stay null
  title_norm          text,
  url_norm            text,
  status              text not null default 'newly_harvested' check (status in
                        ('newly_harvested','needs_review','approved','published','excluded',
                         'potential_duplicate','source_unavailable','withdrawn')),
  is_dry_run          boolean not null default false,
  relevance           text not null default 'uncertain' check (relevance in ('likely','uncertain','unlikely')),
  relevance_score     numeric not null default 0,
  relevance_reasons   jsonb not null default '[]'::jsonb,
  sensitivity_flags   jsonb not null default '[]'::jsonb,
  rights_status       text not null default 'unreviewed' check (rights_status in ('unreviewed','link_only','cleared','restricted')),
  matched_queries     uuid[] not null default '{}',
  source_state        text not null default 'present' check (source_state in ('present','updated','missing','withdrawn','unreachable')),
  source_modified_at  timestamptz,
  first_harvested_at  timestamptz not null default now(),
  last_harvested_at   timestamptz not null default now(),
  last_run_id         uuid references public.harvest_runs(id) on delete set null,
  missing_since       timestamptz,
  change_count        integer not null default 0,
  canonical_id        uuid references public.harvest_records(id) on delete set null, -- set when consolidated
  published_path      text,                          -- archive_docs path once published
  review_note         text,
  reviewed_by         text,
  reviewed_at         timestamptz,
  unique (source_id, source_record_id)
);
create index on public.harvest_records (status);
create index on public.harvest_records (url_norm);
create index harvest_records_title_trgm on public.harvest_records using gin (title_norm extensions.gin_trgm_ops);

-- Every distinct version of the source metadata we have seen.
create table public.harvest_record_versions (
  id           bigserial primary key,
  record_id    uuid not null references public.harvest_records(id) on delete cascade,
  run_id       uuid references public.harvest_runs(id) on delete set null,
  raw          jsonb not null,
  raw_text     text,
  raw_hash     text not null,
  normalized   jsonb not null,
  harvested_at timestamptz not null default now(),
  unique (record_id, raw_hash)
);

-- ---------------------------------------------------------------------------
-- Editorial layer (LaoArchive's additions). Harvests never write here.
-- ---------------------------------------------------------------------------
create table public.harvest_enrichments (
  record_id              uuid primary key references public.harvest_records(id) on delete cascade,
  title_en               text,
  title_lo               text,
  alt_romanizations      text[] not null default '{}',
  display_year           integer check (display_year between 1000 and 2100),
  display_year_end       integer check (display_year_end between 1000 and 2100),
  historical_context     text,
  place_names            jsonb not null default '[]'::jsonb,  -- [{original, corrected, note}]
  added_subjects         text[] not null default '{}',
  community_perspectives text,
  related                jsonb not null default '[]'::jsonb,  -- [{kind: person|organization|event, name, note}]
  citations              text[] not null default '{}',
  editorial_notes        text,
  site_type              text,     -- site record type to publish as (Archive, News, Film...)
  site_category          text,
  site_region            text,
  show_thumbnail         boolean not null default false,       -- link to source thumbnail only if rights allow
  updated_by             text,
  updated_at             timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Duplicate / version / related candidates
-- ---------------------------------------------------------------------------
create table public.harvest_duplicates (
  id          uuid primary key default gen_random_uuid(),
  record_id   uuid not null references public.harvest_records(id) on delete cascade,
  other_kind  text not null check (other_kind in ('harvest','site')),  -- site = existing archive_docs story
  other_id    text not null,                                          -- harvest record uuid or archive_docs id
  relation    text not null check (relation in ('duplicate','version','related')),
  score       numeric not null,
  reasons     jsonb not null default '[]'::jsonb,
  status      text not null default 'suggested' check (status in ('suggested','confirmed','dismissed')),
  decided_by  text,
  decided_at  timestamptz,
  created_at  timestamptz not null default now(),
  unique (record_id, other_kind, other_id)
);

-- ---------------------------------------------------------------------------
-- Errors and link checks
-- ---------------------------------------------------------------------------
create table public.harvest_errors (
  id         bigserial primary key,
  run_id     uuid references public.harvest_runs(id) on delete cascade,
  source_id  text references public.harvest_sources(id) on delete cascade,
  level      text not null default 'error' check (level in ('info','warning','error')),
  message    text not null,
  context    jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index on public.harvest_errors (created_at desc);

create table public.harvest_link_checks (
  id          bigserial primary key,
  record_id   uuid not null references public.harvest_records(id) on delete cascade,
  kind        text not null check (kind in ('record','object','thumbnail')),
  url         text not null,
  http_status integer,
  ok          boolean,
  error       text,
  checked_at  timestamptz not null default now()
);
create index on public.harvest_link_checks (record_id, checked_at desc);

-- ---------------------------------------------------------------------------
-- Timestamps
-- ---------------------------------------------------------------------------
create or replace function public.harvest_touch() returns trigger
language plpgsql set search_path = public as $$
begin new.updated_at := now(); return new; end $$;
create trigger harvest_sources_touch before update on public.harvest_sources for each row execute function public.harvest_touch();
create trigger harvest_enrichments_touch before update on public.harvest_enrichments for each row execute function public.harvest_touch();
create trigger harvest_settings_touch before update on public.harvest_settings for each row execute function public.harvest_touch();

-- ---------------------------------------------------------------------------
-- Row-level security: editors only. The Edge Function uses the service role.
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['harvest_settings','harvest_sources','harvest_queries','harvest_runs','harvest_records',
                           'harvest_record_versions','harvest_enrichments','harvest_duplicates','harvest_errors','harvest_link_checks']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy %I on public.%I for select using (public.archive_is_editor())', t || '_read', t);
  end loop;
end $$;

-- Editors write the editorial layer, queries, sources, settings and review decisions
-- directly; raw metadata is written only by the Edge Function (service role).
create policy harvest_enrichments_write on public.harvest_enrichments for all
  using (public.archive_is_editor()) with check (public.archive_is_editor());
create policy harvest_queries_write on public.harvest_queries for all
  using (public.archive_is_editor()) with check (public.archive_is_editor());
create policy harvest_sources_write on public.harvest_sources for all
  using (public.archive_is_editor()) with check (public.archive_is_editor());
create policy harvest_settings_write on public.harvest_settings for update
  using (public.archive_is_editor()) with check (public.archive_is_editor() and auto_publish = false);
create policy harvest_duplicates_write on public.harvest_duplicates for update
  using (public.archive_is_editor()) with check (public.archive_is_editor());
-- harvest_internal: RLS on, no policies => nobody but the service role / postgres can read it.
alter table public.harvest_internal enable row level security;

-- Editors may change review fields on records, but never the harvested metadata.
create or replace function public.harvest_guard_record() returns trigger
language plpgsql set search_path = public as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' and current_user not in ('postgres','supabase_admin') then
    if new.raw is distinct from old.raw or new.raw_text is distinct from old.raw_text
       or new.normalized is distinct from old.normalized or new.raw_hash is distinct from old.raw_hash
       or new.source_record_id is distinct from old.source_record_id or new.source_id is distinct from old.source_id then
      raise exception 'Harvested metadata is read-only; add changes in the editorial layer';
    end if;
    if new.status = 'published' and old.status <> 'published' then
      raise exception 'Use the Publish action so the public record is created';
    end if;
  end if;
  return new;
end $$;
create trigger harvest_records_guard before update on public.harvest_records
  for each row execute function public.harvest_guard_record();
create policy harvest_records_review on public.harvest_records for update
  using (public.archive_is_editor()) with check (public.archive_is_editor());

-- Scheduler token check (service role only; called by the Edge Function).
create or replace function public.harvest_check_cron_token(t text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.harvest_internal where cron_token = t);
$$;
revoke all on function public.harvest_check_cron_token(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Seed: DPLA source and multilingual queries (editable in the Harvesting Center)
-- ---------------------------------------------------------------------------
insert into public.harvest_sources (id, name, adapter, institution_url, config, metadata_standard, metadata_license, terms_url, rate_limit_per_min, notes)
values ('dpla', 'Digital Public Library of America', 'dpla', 'https://dp.la',
        '{"endpoint":"https://api.dp.la/v2/items","page_size":100}'::jsonb,
        'DPLA Metadata Application Profile (MAP)',
        'CC0 1.0 (DPLA aggregated metadata); objects keep the rights stated by each holding institution',
        'https://pro.dp.la/developers/policies', 30,
        'API key is stored as the Edge Function secret DPLA_API_KEY.');

insert into public.harvest_queries (source_id, label, q, language, tier, notes) values
  ('dpla','Lao American',            '"Lao American" OR "Lao Americans" OR "Lao-American"', 'en', 'core', null),
  ('dpla','Laotian American',        '"Laotian American" OR "Laotian Americans" OR "Laotian-American"', 'en', 'core', null),
  ('dpla','Laotian refugees',        '"Laotian refugees" OR "Laotian refugee" OR "Lao refugees" OR "Lao refugee"', 'en', 'core', null),
  ('dpla','Refugees from Laos',      'refugees AND (Laos OR Laotian)', 'en', 'core', 'Library of Congress subject heading form: Refugees--Laos'),
  ('dpla','Laotians in the U.S.',    'Laotians', 'historical', 'core', 'LCSH uses "Laotians" for the people'),
  ('dpla','Lao community life',      '(Lao OR Laotian) AND (temple OR wat OR "new year" OR community OR association)', 'en', 'core', null),
  ('dpla','Lao script',              'ລາວ', 'lo', 'core', 'Lao-language records'),
  ('dpla','French: Laotiens',        'Laotiens OR "réfugiés laotiens" OR laotien', 'fr', 'core', null),
  ('dpla','Variant spellings',       'Laotion OR Laotien OR "Lao people"', 'variant', 'core', 'Common misspellings and older forms'),
  ('dpla','Royal Lao / Kingdom era', '"Royal Lao" OR "Kingdom of Laos" OR "Royaume du Laos"', 'historical', 'context', 'Historical context; review for diaspora relevance'),
  ('dpla','Thai refugee camps',      '"Nong Khai" OR "Napho" OR "Na Pho" OR "Phanat Nikhom" OR "Ban Vinai"', 'historical', 'context', 'Camps also held Hmong and other refugees; check ethnic Lao scope'),
  ('dpla','Laos (general)',          'Laos', 'en', 'context', 'Broad: most results are about Laos generally, not the ethnic Lao diaspora');

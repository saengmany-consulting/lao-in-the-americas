# Harvesting Center: technical documentation

The Harvesting Center brings in metadata from other institutions, following the
aggregation model used by the Digital Public Library of America (DPLA). Harvested
records are **private** until an editor approves and publishes them. The public
site shows a record's description and a link to the holding institution. It never
copies photographs, films, documents or recordings.

## Architecture

```
 Admin page (index.html → Admin → Harvesting Center, harvest-admin.js)
   │  reads private harvest_* tables through row-level security (editors only)
   │  calls the Edge Function for anything that touches a source or the public site
   ▼
 Supabase Edge Function "harvest"   (supabase/functions/harvest)
   ├─ lib/actions.ts      request handling, editor check, all actions
   ├─ lib/engine.ts       time-boxed runs, checkpoints, change and withdrawal detection
   ├─ adapters/registry.ts  one adapter per source type
   │    └─ adapters/dpla.ts  DPLA REST API (implemented)
   ├─ lib/relevance.ts    ethnic-Lao diaspora screening (never decides alone)
   ├─ lib/sensitivity.ts  flags for refugees' personal data, minors, sacred material…
   ├─ lib/dedupe.ts       duplicate / version / related detection
   ├─ lib/publish.ts      builds the public "stories" record (metadata + links only)
   ├─ lib/export.ts       CSV / JSON exports
   └─ lib/http.ts         rate limiting, retries with backoff, timeouts, hashing
   ▼
 Postgres (harvest_* tables)  ──publish──▶  archive_docs (public site records)
 pg_cron "laoarchive-harvest-tick" (hourly) ──▶ Edge Function scheduled_tick
```

The site itself is still the static `index.html` on Vercel. Nothing about the
public pages, URLs or existing records changed. The admin page gained one tab and loads
`/harvest-admin.js`.

## Security

* **Secrets stay on the server.** `DPLA_API_KEY` is an Edge Function secret
  (Supabase → Edge Functions → Secrets). The browser never sees it. Error text is
  scrubbed of the key before it is logged.
* **Editors only.** Every function action checks the caller's session against
  `archive_editors`. All `harvest_*` tables have row-level security that allows
  only editors to read them. The public `archive_docs` table is untouched.
* **Harvested metadata is read-only to editors.** A trigger rejects any editor
  change to `raw`, `normalized`, `raw_hash` or the source ids. Corrections go
  in the editorial layer.
* **Scheduler token.** `harvest_internal.cron_token` has no RLS policies, so only
  the database itself can read it. pg_cron sends it to the function. The same token
  allows `op_*` operator actions, which are limited to **dry runs**. They can't
  run a production harvest or publish.
* The function is deployed with `verify_jwt = false` because the scheduler has no
  user session. The function does its own authentication on every request.

## Data model

| Table | Purpose |
|---|---|
| `harvest_settings` | `production_enabled` (off by default). `auto_publish` exists but RLS forbids turning it on. |
| `harvest_sources` | Source institution registry: adapter, config, metadata standard, **metadata licence**, terms URL, rate limit, schedule. |
| `harvest_queries` | Search queries per source: term, language of the term (en / lo / fr / historical / variant), filters, tier (`core` diaspora vs `context` Laos generally). |
| `harvest_runs` | One row per run: mode, trigger, status, checkpoint, counts. |
| `harvest_records` | One row per source record. `raw` = **original metadata exactly as supplied** (`raw_text` for XML/CSV sources). `normalized` = common schema. Review status, relevance, sensitivity flags, rights decision, source state. |
| `harvest_record_versions` | Every distinct version of a record's source metadata, by hash. |
| `harvest_enrichments` | LaoArchive's editorial layer. Harvests never write here. |
| `harvest_duplicates` | Suggested duplicate / version / related matches, against other harvested records and against records already on the site. |
| `harvest_errors` | Error log. |
| `harvest_link_checks` | Source link validation results. |

Review statuses: `newly_harvested`, `needs_review`, `approved`, `published`,
`excluded`, `potential_duplicate`, `source_unavailable`, `withdrawn`.

Source states (what the institution did): `present`, `updated`, `missing`,
`withdrawn`, `unreachable`.

### Normalized schema (`laoarchive-harvest/1`)

Informed by Dublin Core and the DPLA Metadata Application Profile. Every field is
copied from the source or left empty. Nothing is inferred.

`title, alt_titles, descriptions, creators, contributors, publishers,
date{display, begin, end, begin_year, end_year}, languages[{name, code}], subjects,
spatial[{name, country, state, county, city, coordinates}], types, formats, extents,
identifiers, contributing_institution, holding_collections[{title, id}],
intermediate_provider, aggregator{name, uri}, aggregating_service, record_url,
object_url, thumbnail_url, aggregator_url, rights{statement_uri, statements},
metadata_license, source_record_id, source_modified`

`begin_year` is only set when the source's own date begins with four digits.

### DPLA field mapping

| Normalized | DPLA |
|---|---|
| title / alt_titles | `sourceResource.title` (first / rest), `sourceResource.alternative` |
| descriptions | `sourceResource.description` |
| creators, contributors, publishers | `sourceResource.creator`, `.contributor`, `.publisher` |
| date | `sourceResource.date[].displayDate / begin / end` |
| languages | `sourceResource.language[].name / iso639_3` |
| subjects | `sourceResource.subject[].name` |
| spatial | `sourceResource.spatial[]` |
| types, formats, extents | `sourceResource.type`, `.format`, `.extent` |
| identifiers | `sourceResource.identifier` |
| contributing_institution | `dataProvider` (holding institution) |
| holding_collections | `sourceResource.collection[]` |
| intermediate_provider | `intermediateProvider` |
| aggregator | `provider` (DPLA hub) |
| record_url | `isShownAt` |
| object_url | `hasView` |
| thumbnail_url | `object` (linked only; never downloaded) |
| rights.statement_uri | `rights` (edm:rights URI) |
| rights.statements | `sourceResource.rights` |
| source_modified | `ingestDate` |
| metadata_license | from the source registry (DPLA metadata: CC0 1.0) |

## How a run works

1. **Start.** From the Harvesting Center, or from the scheduler. Production runs
   are refused while `production_enabled` is off.
2. **Harvest phase.** For each enabled query (or the ones ticked), page through
   results with a fixed page size. Every request goes through the per-source rate
   limiter (default 30/min) and retries with exponential backoff on 429, 5xx and
   network errors (honouring `Retry-After`). A query that keeps failing is logged
   and skipped, and the run ends as `partial`. If a source can't be reached at all,
   the run fails and **no records are changed**.
3. **Checkpointing.** Each Edge Function call works for about 110 seconds, then
   saves `checkpoint` (`query_index`, `page`, phase) and returns `running`. The
   dashboard calls `continue_run` until the run finishes. The scheduler continues
   scheduled runs on its next tick. A run that stopped mid-way can be continued
   from History.
4. **For each record.** SHA-256 of the raw metadata (stable key order) →
   normalize → relevance → sensitivity flags → look up existing:
   * **New:** insert, save version 1, run duplicate detection. Status:
     `potential_duplicate` if a duplicate is suggested, `newly_harvested` if
     relevance is *likely*, otherwise `needs_review`.
   * **Existing, unchanged:** update `last_harvested_at`.
   * **Existing, changed at source:** keep the old version in
     `harvest_record_versions`, store the new raw and normalized metadata, mark
     `source_state = updated`. The editorial layer and the review status are not
     touched. A published record stays published. Republish it to refresh the
     public copy.
5. **Reconcile phase** (complete production runs only: every query finished,
   none skipped, not cut short by the record limit). Records the archive holds that
   no query returned are re-checked one by one:
   * still there → `present` (it simply no longer matches a query)
   * gone (404 / no record) → `withdrawn`. Unpublished records move to status
     `withdrawn`. Published ones keep their status and appear under
     "Changed or removed at source" so an editor decides.
   * can't be reached → `unreachable`. Unpublished records move to
     `source_unavailable`. **Nothing is ever deleted.** When the record
     reappears in a later harvest, its earlier status comes back.

### Dry runs

* Retrieve **live** records from the source. Nothing is simulated.
* Sample every query evenly (`max_records ÷ number of queries` each), so the
  preview shows what each query brings in.
* Insert new records with `is_dry_run = true` into the private queue so they can be
  reviewed like any other record. They **never change records you already have**:
  those are only counted as "unchanged" or "would update".
* Limited to 500 records.
* A later production harvest that finds the same record turns it into a normal
  record (`is_dry_run = false`) and keeps any review work done on it.

## Relevance screening

`assessRelevance` gives each record *likely*, *uncertain* or *unlikely*, with
reasons an editor can read. It **never** publishes or excludes anything by itself.

* Diaspora signals: "Lao/Laotian American(s)", "Lao/Laotian Canadian(s)", refugees
  from Laos (English, LCSH "Refugees--Laos", French "réfugiés laotiens"), Lao
  community life, temples, New Year, baci and so on. Also resettlement and
  migration terms, places in the Americas, and Lao script.
* A record that is only about Laos (geography, the war, the monarchy) is at most
  *uncertain*. Queries in the `context` tier can't produce *likely* without a
  diaspora signal.
* Negative signals: "Lao" as a Chinese name (Lao Tzu, Laozi, Lao She), and records
  centered on Hmong, Iu Mien or Khmu communities without ethnic-Lao terms. Those
  are flagged for a scope decision, not excluded, because the archive covers
  ethnic Lao.

## Sensitivity and rights

* `assessSensitivity` flags: refugees' personal records (case files, registration
  or ID photos, processing centers, manifests), medical and legal records, minors,
  death and trauma, sacred or ceremonial material, identifiable people, and records
  with no rights statement.
* A flagged record can't be published until an editor makes a rights decision:
  **Link only** (description and link, the default for most material), **Cleared**,
  or **Restricted** (blocks publishing).
* **Metadata licence vs object copyright:** `metadata_license` (per source; CC0
  for DPLA metadata) is kept apart from `rights.statement_uri` and
  `rights.statements`, which describe the digital object and stay with the holding
  institution. Both are shown in review, exported, and carried onto the public
  record (`rights`, `rightsStatement`, `rightsText`, `harvest.metadataLicense`).
* Objects are never downloaded or rehosted. Thumbnails are stored only as links.

## Duplicate detection

`lib/dedupe.ts` compares each new record with every harvested record and every
record already on the site (`archive_docs` stories):

| Relation | Rule |
|---|---|
| duplicate (1.0) | same record URL (normalized: no scheme, `www`, fragment, tracking parameters or trailing slash) |
| duplicate (0.95) | same meaningful institutional identifier, same institution |
| duplicate (0.9) | same normalized title, no conflicting creator or date, plus a matching creator or date, same institution |
| version (0.75) | very similar title (≥ 85 % word overlap), no conflicting creator: the same work held or described differently |
| related | 60–85 % title word overlap |

The same DPLA id found by two queries is recognized by `(source_id,
source_record_id)` and recorded once, with both queries in `matched_queries`.

**Consolidation** (confirming a duplicate) keeps both rows. The extra record is
marked `excluded` with `canonical_id` pointing at the kept record. When the kept
record is published, every consolidated record's institution and link go into
`harvest.provenance`, and the public text says "Also held by …". Provenance is
never thrown away.

## Publishing

`publish` requires: production on, status `approved` (or `published`, to update),
no unresolved duplicate, and a rights decision if the record is flagged. It writes
`archive_docs` path `stories/h-<16 hex>`:

* the institution's description **word for word**, then "Description from
  <institution>, via Digital Public Library of America."
* editorial context, community perspectives and citations appended under their own
  headings
* `adminAdded: true`, so the site shows "Added by Administrator"
* `source` = the record at the holding institution, `archive` = the institution
* year: the source's year, or the editor's display year. If neither exists,
  publishing is refused rather than guessing.
* region from the source's places, or the editor's choice. Coordinates only if the
  source supplied them.
* `harvest` block: aggregator, provider, data provider, collections, URLs, metadata
  licence, source modified date, provenance

`unpublish` hides the public record (`hidden: true`) and returns the harvested
record to `approved`. Publishing again un-hides it and refreshes it.

## Scheduling

`harvest_sources.schedule` = `off | daily | weekly | monthly`. The pg_cron job
`laoarchive-harvest-tick` runs hourly at :17. It continues unfinished scheduled
runs and starts due sources (`next_run_at`) as production harvests, capped at
`config.scheduled_max_records` (default 2000). It does nothing while production
harvesting is off.

## Adding another source

1. Write `adapters/<name>.ts` implementing `Adapter` (`fetchPage`, `fetchOne`,
   `normalize`). Keep `raw` exactly as received. For XML or CSV, also set
   `rawText` to the verbatim payload.
2. Register it in `adapters/registry.ts` and set `implemented: true`.
3. Insert a `harvest_sources` row with that adapter, its own `config`
   (endpoint, metadata prefix, set, field map…), metadata standard, metadata licence,
   terms URL and rate limit. Put any key in an Edge Function secret and name it in
   `config.api_key_secret`.
4. Add queries and run a dry run.

Planned adapters, registered but not built yet: OAI-PMH (`ListRecords` with
`from`/`resumptionToken` for incremental harvests, `GetRecord` for withdrawal
checks, `<header status="deleted">`), institutional REST APIs (config-driven field
map), IIIF Presentation manifests, CSV/JSON/XML file import, and manual archival
record entry.

## Exports

CSV (UTF-8 with BOM for Excel, formula-safe cells) or JSON, up to 5,000 records,
filtered by status. Editorial-layer fields are separate columns. JSON can include
the original metadata.

## Development

```sh
# tests (pure logic; fixtures are hand-written, not API responses)
deno test supabase/functions/harvest/tests/

# type check
deno check supabase/functions/harvest/index.ts
```

### Deploying

The function is deployed as two files: a small `index.ts` (creates the Supabase
client) and `actions.js`, an esbuild bundle of `lib/actions.ts` and its imports:

```sh
scripts/build-harvest.sh            # writes .build/harvest/{index.ts,actions.js}
# then deploy .build/harvest/index.ts + actions.js as function "harvest", verify_jwt off
```

Migrations are in `supabase/migrations/` (`20261217120000_harvesting.sql`,
`20261217120100_harvesting_schedule.sql`). Both are additive.

### Operator dry run (database administrators)

From the Supabase SQL editor:

```sql
select net.http_post(
  url := 'https://trkzwlltoygmrxdstijx.supabase.co/functions/v1/harvest',
  headers := jsonb_build_object('Content-Type','application/json',
    'x-cron-token', (select cron_token from public.harvest_internal)),
  body := '{"action":"op_dry_run","source_id":"dpla","max_records":100}'::jsonb,
  timeout_milliseconds := 150000);
```

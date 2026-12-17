-- Proposed thematic collection for harvested records, and the editor's choice.
alter table public.harvest_records add column if not exists proposed_collection text;
alter table public.harvest_records add column if not exists proposed_collection_reason text;
alter table public.harvest_enrichments add column if not exists site_collection text;

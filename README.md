# Lao in the Americas

The website for laoarchive.org: a free digital archive of Lao life in the United States, Canada and South America.

- `index.html` is the whole site (pages, map, timeline, admin area).
- `supabase-bridge.js` connects the page to the Supabase project "Lao Archive" (records, email sign-in, uploads).
- `vendor/supabase.js` is the Supabase JavaScript library (v2.120.0), kept here so the site doesn't depend on another CDN.
- `media/` holds the photos that were on the site before the move. New uploads go to Supabase Storage (bucket `archive-media`).
- `countries.json`, `countries-lo.json`, `states.json` draw the map.
- `harvest-admin.js` is the Harvesting Center in the admin area (editors only). It harvests metadata from DPLA and other institutions into a private review queue. See `docs/harvesting.md`.
- `supabase/` holds the database migrations and the `harvest` Edge Function (with tests).
- `vercel.json` sends photo links to the right place and redirects laoarchive.com to laoarchive.org.

There is no build step. Vercel serves these files as they are.

Editors are the emails listed in the `archive_editors` table in Supabase.

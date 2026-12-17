// LaoArchive Harvesting Center: Edge Function entry point.
// Every action requires a signed-in archive editor, except "scheduled_tick",
// which requires the private scheduler token held in the database.
// API keys (e.g. DPLA_API_KEY) are Edge Function secrets and never reach the browser.

import { createClient } from "npm:@supabase/supabase-js@2";
import { handle } from "./lib/actions.ts";

const env = (k: string) => Deno.env.get(k);
const client = createClient(env("SUPABASE_URL")!, env("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

Deno.serve((req) => handle(req, client, env));

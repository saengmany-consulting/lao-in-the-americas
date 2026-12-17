// Request handling and actions for the Harvesting Center.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { EMPTY_COUNTS, logError, processRun } from "./engine.ts";
import { PublishError, toSiteDoc } from "./publish.ts";
import { type ExportRow, toCsv, toJson } from "./export.ts";
import { politeFetch } from "./http.ts";
import { ADAPTERS } from "../adapters/registry.ts";

let db: SupabaseClient;
let env: (k: string) => string | undefined;
const BUDGET_MS = 110_000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info, x-cron-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
class UserError extends Error {}

async function editorEmail(req: Request): Promise<string | null> {
  const header = req.headers.get("authorization") ?? "";
  const jwt = header.slice(header.indexOf(" ") + 1).trim();
  if (!jwt || jwt === header) return null;
  const { data } = await db.auth.getUser(jwt);
  const email = data?.user?.email?.toLowerCase();
  if (!email) return null;
  const { data: ed } = await db.from("archive_editors").select("email").ilike("email", email).maybeSingle();
  return ed ? email : null;
}

async function settings() {
  const { data } = await db.from("harvest_settings").select("*").eq("id", "main").single();
  return data as { production_enabled: boolean; auto_publish: boolean };
}

const ids = (v: unknown): string[] => {
  if (!Array.isArray(v)) throw new UserError("Pick at least one record.");
  const out = v.map(String).filter((x) => /^[0-9a-f-]{36}$/i.test(x));
  if (!out.length) throw new UserError("Pick at least one record.");
  if (out.length > 500) throw new UserError("Work on 500 records or fewer at a time.");
  return out;
};

export async function handle(req: Request, client: SupabaseClient, envFn: (k: string) => string | undefined): Promise<Response> {
  db = client; env = envFn;
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  let body: any = {};
  try { body = await req.json(); } catch { return json({ error: "Send a JSON body" }, 400); }
  const action = String(body.action ?? "");
  const deadline = Date.now() + BUDGET_MS;

  try {
    if (action === "scheduled_tick") {
      const t = req.headers.get("x-cron-token") ?? "";
      const { data: ok } = await db.rpc("harvest_check_cron_token", { t });
      if (!ok) return json({ error: "Not allowed" }, 403);
      return json(await scheduledTick(deadline));
    }

    // Operator actions for database administrators (same private token as the
    // scheduler). Limited to dry runs: they can never harvest into production or publish.
    if (action.startsWith("op_")) {
      const t = req.headers.get("x-cron-token") ?? "";
      const { data: ok } = await db.rpc("harvest_check_cron_token", { t });
      if (!ok) return json({ error: "Not allowed" }, 403);
      if (action === "op_status") return json({ dpla_key_configured: !!env("DPLA_API_KEY"), settings: await settings() });
      if (action === "op_dry_run") return json(await startRun({ ...body, mode: "dry_run" }, "operator", deadline));
      if (action === "op_continue") {
        const { data: r } = await db.from("harvest_runs").select("mode").eq("id", String(body.run_id)).single();
        if (r?.mode !== "dry_run") return json({ error: "Operators can only continue dry runs" }, 403);
        return json(await processRun({ db, env, deadline }, String(body.run_id)));
      }
      return json({ error: "Unknown operator action" }, 400);
    }

    const me = await editorEmail(req);
    if (!me) return json({ error: "Only the archive's editors can use the Harvesting Center. Sign in again." }, 403);

    switch (action) {
      case "overview": return json(await overview());
      case "set_settings": {
        const patch: Record<string, unknown> = { updated_by: me };
        if (typeof body.production_enabled === "boolean") patch.production_enabled = body.production_enabled;
        await db.from("harvest_settings").update(patch).eq("id", "main");
        return json({ ok: true, settings: await settings() });
      }
      case "start_run": return json(await startRun(body, me, deadline));
      case "continue_run": return json(await processRun({ db, env, deadline }, String(body.run_id)));
      case "cancel_run": {
        await db.from("harvest_runs").update({ status: "cancelled", finished_at: new Date().toISOString() }).eq("id", String(body.run_id)).in("status", ["queued", "running", "paused"]);
        return json({ ok: true });
      }
      case "review": return json(await review(ids(body.ids), String(body.decision), body.note ? String(body.note).slice(0, 1000) : null, me));
      case "set_rights": {
        const rs = String(body.rights_status);
        if (!["unreviewed", "link_only", "cleared", "restricted"].includes(rs)) throw new UserError("Unknown rights decision.");
        const { error } = await db.from("harvest_records").update({ rights_status: rs, reviewed_by: me, reviewed_at: new Date().toISOString() }).in("id", ids(body.ids));
        if (error) throw error;
        return json({ ok: true });
      }
      case "publish": return json(await publish(ids(body.ids), me));
      case "unpublish": return json(await unpublish(ids(body.ids), me));
      case "duplicate_decision": return json(await duplicateDecision(String(body.id), String(body.status), me));
      case "check_links": return json(await checkLinks(body.ids ? ids(body.ids) : null, deadline));
      case "export": return json(await exportRecords(body));
      default: return json({ error: `Unknown action "${action}"` }, 400);
    }
  } catch (e) {
    if (e instanceof UserError || e instanceof PublishError) return json({ error: e.message }, 400);
    const msg = e instanceof Error ? e.message : (e as any)?.message ?? String(e);
    console.error(action, msg);
    try { await logError(db, null, null, "error", `${action}: ${msg}`); } catch { /* ignore */ }
    return json({ error: msg }, 500);
  }
}

// ------------------------------------------------------------------- actions

async function overview() {
  const [st, sources, queries, runs, errors, statusRows] = await Promise.all([
    settings(),
    db.from("harvest_sources").select("*").order("created_at"),
    db.from("harvest_queries").select("*").order("created_at"),
    db.from("harvest_runs").select("*").order("created_at", { ascending: false }).limit(30),
    db.from("harvest_errors").select("*").order("created_at", { ascending: false }).limit(100),
    db.from("harvest_records").select("status, relevance, is_dry_run, rights_status, sensitivity_flags, source_state"),
  ]);
  const counts: Record<string, number> = {};
  let rightsQueue = 0, changed = 0;
  for (const r of statusRows.data ?? []) {
    counts[r.status] = (counts[r.status] ?? 0) + 1;
    if ((r.sensitivity_flags?.length ?? 0) > 0 && r.rights_status === "unreviewed" && r.status !== "excluded") rightsQueue++;
    if (["updated", "withdrawn", "unreachable"].includes(r.source_state)) changed++;
  }
  const { count: dupCount } = await db.from("harvest_duplicates").select("id", { count: "exact", head: true }).eq("status", "suggested").neq("relation", "related");
  return {
    settings: st,
    adapters: ADAPTERS,
    dpla_key_configured: !!env("DPLA_API_KEY"),
    sources: sources.data, queries: queries.data, runs: runs.data, errors: errors.data,
    counts, rights_queue: rightsQueue, changed_at_source: changed, duplicate_suggestions: dupCount ?? 0,
  };
}

async function startRun(body: any, me: string | null, deadline: number, trigger = "manual") {
  const sourceId = String(body.source_id ?? "");
  const mode = body.mode === "harvest" ? "harvest" : "dry_run";
  const max = Math.floor(Number(body.max_records ?? 100));
  if (!(max >= 1 && max <= 100000)) throw new UserError("Choose between 1 and 100,000 records.");
  if (mode === "dry_run" && max > 500) throw new UserError("A dry run is limited to 500 records.");
  const st = await settings();
  if (mode === "harvest" && !st.production_enabled) throw new UserError("Production harvesting is off. Review a dry run, then turn it on under Settings.");
  const { data: src } = await db.from("harvest_sources").select("id, enabled, adapter").eq("id", sourceId).maybeSingle();
  if (!src) throw new UserError("Unknown source.");
  if (!src.enabled) throw new UserError("This source is turned off.");
  if (!ADAPTERS[src.adapter]?.implemented) throw new UserError(`The ${ADAPTERS[src.adapter]?.label ?? src.adapter} adapter is not built yet.`);
  const { data: busy } = await db.from("harvest_runs").select("id, heartbeat_at").eq("source_id", sourceId).in("status", ["queued", "running"]).limit(1);
  if (busy?.length) {
    const stale = !busy[0].heartbeat_at || Date.now() - Date.parse(busy[0].heartbeat_at) > 15 * 60_000;
    if (!stale) throw new UserError("A harvest is already running for this source. Continue or cancel it first.");
    await db.from("harvest_runs").update({ status: "paused" }).eq("id", busy[0].id);
  }
  const queryIds = Array.isArray(body.query_ids) && body.query_ids.length ? body.query_ids.map(String) : null;
  const { data: run, error } = await db.from("harvest_runs").insert({
    source_id: sourceId, mode, trigger, status: "running", max_records: max, query_ids: queryIds,
    started_by: me, started_at: new Date().toISOString(), counts: EMPTY_COUNTS,
    checkpoint: { phase: "harvest", query_index: 0, page: 1, skipped: [] },
  }).select("id").single();
  if (error) throw error;
  return await processRun({ db, env, deadline }, run.id);
}

async function scheduledTick(deadline: number) {
  const st = await settings();
  if (!st.production_enabled) return { ok: true, skipped: "production harvesting is off" };
  const out: unknown[] = [];
  // 1) keep going with scheduled runs that are mid-way
  const { data: running } = await db.from("harvest_runs").select("id").eq("trigger", "scheduled").eq("status", "running").limit(3);
  for (const r of running ?? []) { if (Date.now() < deadline - 20_000) out.push(await processRun({ db, env, deadline }, r.id)); }
  // 2) start runs that are due
  const { data: due } = await db.from("harvest_sources").select("*").eq("enabled", true).neq("schedule", "off")
    .or(`next_run_at.is.null,next_run_at.lte.${new Date().toISOString()}`);
  for (const s of due ?? []) {
    if (Date.now() >= deadline - 20_000) break;
    const days = s.schedule === "daily" ? 1 : s.schedule === "weekly" ? 7 : 30;
    await db.from("harvest_sources").update({ next_run_at: new Date(Date.now() + days * 864e5).toISOString() }).eq("id", s.id);
    try {
      out.push(await startRun({ source_id: s.id, mode: "harvest", max_records: Number(s.config?.scheduled_max_records ?? 2000) }, "scheduler", deadline, "scheduled"));
    } catch (e) {
      await logError(db, null, s.id, "warning", `Scheduled harvest not started: ${e instanceof Error ? e.message : e}`);
    }
  }
  return { ok: true, runs: out.length };
}

async function review(list: string[], decision: string, note: string | null, me: string) {
  const to: Record<string, string> = { approve: "approved", exclude: "excluded", needs_review: "needs_review", restore: "needs_review" };
  if (!to[decision]) throw new UserError("Unknown review decision.");
  const { data: recs } = await db.from("harvest_records").select("id, status").in("id", list);
  const blocked = (recs ?? []).filter((r) => r.status === "published");
  const okIds = (recs ?? []).filter((r) => r.status !== "published").map((r) => r.id);
  if (okIds.length) {
    const patch: Record<string, unknown> = { status: to[decision], reviewed_by: me, reviewed_at: new Date().toISOString() };
    if (note !== null) patch.review_note = note;
    const { error } = await db.from("harvest_records").update(patch).in("id", okIds);
    if (error) throw error;
  }
  return { ok: true, changed: okIds.length, skipped_published: blocked.length };
}

const pathFor = (id: string) => `stories/h-${id.replace(/-/g, "").slice(0, 16)}`;

async function publish(list: string[], me: string) {
  const st = await settings();
  if (!st.production_enabled) throw new UserError("Publishing is off until production harvesting is turned on under Settings.");
  const results: { id: string; ok: boolean; message: string; path?: string }[] = [];
  for (const id of list) {
    const { data: r } = await db.from("harvest_records").select("*").eq("id", id).single();
    if (!r) { results.push({ id, ok: false, message: "Not found" }); continue; }
    try {
      if (!["approved", "published"].includes(r.status)) throw new PublishError("Approve it first.");
      if (r.canonical_id) throw new PublishError("It was consolidated into another record; publish that one.");
      if ((r.sensitivity_flags?.length ?? 0) > 0 && !["cleared", "link_only"].includes(r.rights_status)) throw new PublishError("It has sensitivity or rights flags: finish the rights review first.");
      if (r.rights_status === "restricted") throw new PublishError("Its rights review says restricted.");
      const { data: openDup } = await db.from("harvest_duplicates").select("id").eq("record_id", id).eq("status", "suggested").eq("relation", "duplicate").limit(1);
      if (openDup?.length) throw new PublishError("It has an unresolved possible duplicate.");
      const { data: enr } = await db.from("harvest_enrichments").select("*").eq("record_id", id).maybeSingle();
      const { data: members } = await db.from("harvest_records").select("id, source_id, source_record_id, normalized").or(`id.eq.${id},canonical_id.eq.${id}`);
      const provenance = (members ?? []).map((m: any) => ({
        source_id: m.source_id, source_record_id: m.source_record_id,
        institution: m.normalized?.contributing_institution ?? null, record_url: m.normalized?.record_url ?? null,
        aggregator: m.normalized?.aggregating_service ?? null,
      }));
      const doc = JSON.parse(JSON.stringify(toSiteDoc(r.normalized, enr ?? {}, id, provenance)));
      doc.harvest.collection = enr?.site_collection || r.proposed_collection || null;
      const path = r.published_path ?? pathFor(id);
      const { error } = await db.from("archive_docs").upsert({ path, parent: "stories", id: path.split("/")[1], data: doc }, { onConflict: "path" });
      if (error) throw error;
      await db.from("harvest_records").update({ status: "published", published_path: path, reviewed_by: me, reviewed_at: new Date().toISOString() }).eq("id", id);
      results.push({ id, ok: true, message: "Published", path });
    } catch (e) {
      results.push({ id, ok: false, message: e instanceof Error ? e.message : String(e) });
    }
  }
  return { results };
}

async function unpublish(list: string[], me: string) {
  const { data: recs } = await db.from("harvest_records").select("id, published_path, status").in("id", list);
  let n = 0;
  for (const r of recs ?? []) {
    if (r.status !== "published" || !r.published_path) continue;
    await db.rpc("archive_doc_merge", { p: r.published_path, patch: { hidden: true } });
    await db.from("harvest_records").update({ status: "approved", reviewed_by: me, reviewed_at: new Date().toISOString(), review_note: "Hidden from the public site" }).eq("id", r.id);
    n++;
  }
  return { ok: true, hidden: n };
}

async function duplicateDecision(id: string, status: string, me: string) {
  if (!["confirmed", "dismissed"].includes(status)) throw new UserError("Choose confirm or dismiss.");
  const { data: d } = await db.from("harvest_duplicates").select("*").eq("id", id).single();
  if (!d) throw new UserError("Not found.");
  await db.from("harvest_duplicates").update({ status, decided_by: me, decided_at: new Date().toISOString() }).eq("id", id);
  const { data: rec } = await db.from("harvest_records").select("id, status, relevance").eq("id", d.record_id).single();
  if (!rec) return { ok: true };
  if (status === "confirmed" && d.relation === "duplicate") {
    // Consolidate: keep this record and all its provenance, point it at the record we keep.
    const patch: Record<string, unknown> = { status: "excluded", reviewed_by: me, reviewed_at: new Date().toISOString() };
    if (d.other_kind === "harvest") { patch.canonical_id = d.other_id; patch.review_note = "Consolidated as a duplicate; its holding institution is listed on the kept record."; }
    else patch.review_note = `Already on the site as stories/${d.other_id}.`;
    if (rec.status !== "published") await db.from("harvest_records").update(patch).eq("id", rec.id);
  } else if (status === "dismissed" && rec.status === "potential_duplicate") {
    const { data: open } = await db.from("harvest_duplicates").select("id").eq("record_id", rec.id).eq("status", "suggested").eq("relation", "duplicate").limit(1);
    if (!open?.length) await db.from("harvest_records").update({ status: rec.relevance === "likely" ? "newly_harvested" : "needs_review" }).eq("id", rec.id);
  }
  return { ok: true };
}

async function checkLinks(list: string[] | null, deadline: number) {
  let sel = db.from("harvest_records").select("id, status, status_before_unavailable, normalized");
  if (list) sel = sel.in("id", list);
  else sel = sel.neq("status", "excluded").order("last_harvested_at", { ascending: false }).limit(25);
  const { data: recs } = await sel;
  const results: unknown[] = [];
  for (const r of recs ?? []) {
    if (Date.now() > deadline - 15_000) break;
    const n = r.normalized;
    let recordBroken = false, recordOk = false;
    for (const [kind, url] of [["record", n.record_url], ["object", n.object_url], ["thumbnail", n.thumbnail_url]] as const) {
      if (!url || !/^https?:\/\//.test(url)) continue;
      let status: number | null = null, err: string | null = null;
      try {
        let res = await politeFetch(url, { method: "HEAD", retries: 1, timeoutMs: 12_000, passStatuses: [400, 401, 403, 404, 405, 410, 501] });
        if ([403, 405, 501].includes(res.status)) res = await politeFetch(url, { retries: 1, timeoutMs: 12_000, passStatuses: [400, 401, 403, 404, 410], headers: { Range: "bytes=0-0" } });
        status = res.status; await res.body?.cancel();
      } catch (e) { err = e instanceof Error ? e.message : String(e); }
      const ok = status !== null && status < 400;
      if (kind === "record") { recordBroken = status === 404 || status === 410; recordOk = ok; }
      await db.from("harvest_link_checks").insert({ record_id: r.id, kind, url, http_status: status, ok, error: err });
      results.push({ id: r.id, kind, status, ok, error: err });
    }
    if (recordBroken && !["published", "excluded", "withdrawn", "source_unavailable"].includes(r.status)) {
      await db.from("harvest_records").update({ status: "source_unavailable", status_before_unavailable: r.status }).eq("id", r.id);
    } else if (recordOk && r.status === "source_unavailable") {
      await db.from("harvest_records").update({ status: r.status_before_unavailable ?? "needs_review", status_before_unavailable: null }).eq("id", r.id);
    }
  }
  return { checked: results.length, results };
}

async function exportRecords(body: any) {
  const format = body.format === "json" ? "json" : "csv";
  let sel = db.from("harvest_records").select(`id, status, relevance, is_dry_run, source_id, source_record_id, source_state, rights_status, published_path, first_harvested_at, last_harvested_at, normalized, sensitivity_flags, proposed_collection${body.include_raw ? ", raw" : ""}`).order("first_harvested_at").limit(5000);
  if (body.status && body.status !== "all") sel = sel.eq("status", String(body.status));
  const { data: rows, error } = await sel;
  if (error) throw error;
  const { data: enr } = await db.from("harvest_enrichments").select("*").in("record_id", (rows ?? []).map((r: any) => r.id));
  const byId = new Map((enr ?? []).map((e: any) => [e.record_id, e]));
  const list: ExportRow[] = (rows ?? []).map((r: any) => ({ ...r, enrichment: byId.get(r.id) ?? null }));
  const stamp = new Date().toISOString().slice(0, 10);
  return format === "csv"
    ? { filename: `laoarchive-harvest-${stamp}.csv`, mime: "text/csv", content: toCsv(list) }
    : { filename: `laoarchive-harvest-${stamp}.json`, mime: "application/json", content: toJson(list) };
}

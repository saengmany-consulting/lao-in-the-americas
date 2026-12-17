// Harvest engine: runs a harvest in time-boxed chunks with checkpoints, so a long
// harvest survives Edge Function time limits and can resume after a failure.

import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { Adapter, HarvestedItem, NormalizedRecord, QueryRow, SourceRow } from "./types.ts";
import { sha256Hex, stableStringify } from "./http.ts";
import { assessRelevance } from "./relevance.ts";
import { assessSensitivity } from "./sensitivity.ts";
import { proposeCollection } from "./collections.ts";
import { type Comparable, findMatches, normTitle, normUrl } from "./dedupe.ts";
import { getAdapter } from "../adapters/registry.ts";

type Db = SupabaseClient;

export interface Checkpoint {
  phase?: "harvest" | "reconcile" | "done";
  query_index: number;
  page: number;
  skipped?: string[];
  reconcile_after?: string;
  cut_by_limit?: boolean;
  query_taken?: number;
  query_quota?: number;
  consumed?: Record<string, number>;
  size?: Record<string, number>;
  exhausted?: string[];
  pass?: number;
}

export const EMPTY_COUNTS = {
  fetched: 0, new: 0, updated: 0, unchanged: 0, would_update: 0, pages: 0,
  likely: 0, uncertain: 0, unlikely: 0, potential_duplicates: 0, flagged: 0, errors: 0,
  checked_missing: 0, withdrawn: 0, unreachable: 0, not_matched: 0, total_available: 0,
};

export async function logError(db: Db, runId: string | null, sourceId: string | null, level: string, message: string, context: unknown = {}) {
  await db.from("harvest_errors").insert({ run_id: runId, source_id: sourceId, level, message: message.slice(0, 2000), context });
}

export function comparableFromNormalized(kind: "harvest", id: string, n: NormalizedRecord): Comparable {
  return {
    kind, id, title_norm: normTitle(n.title), url_norm: normUrl(n.record_url),
    creators: n.creators, year: n.date.begin_year, identifiers: n.identifiers,
    institution: n.contributing_institution, formats: n.formats,
  };
}

async function loadPool(db: Db): Promise<Comparable[]> {
  const pool: Comparable[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("harvest_records").select("id, normalized").range(from, from + 999);
    if (error) throw error;
    for (const r of data ?? []) pool.push(comparableFromNormalized("harvest", r.id, r.normalized));
    if (!data || data.length < 1000) break;
  }
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("archive_docs").select("id, data").eq("parent", "stories").range(from, from + 999);
    if (error) throw error;
    for (const r of data ?? []) {
      const d = r.data ?? {};
      if (d.harvest?.recordId) continue; // our own published copies are linked already
      pool.push({
        kind: "site", id: r.id, title_norm: normTitle(d.title), url_norm: normUrl(d.source),
        creators: d.creator ? String(d.creator).split(/;\s*/) : [], year: typeof d.year === "number" ? d.year : null,
        identifiers: [], institution: d.archive ?? null, formats: [],
      });
    }
    if (!data || data.length < 1000) break;
  }
  return pool;
}

export interface RunContext {
  db: Db;
  env: (k: string) => string | undefined;
  deadline: number;
  fetchImpl?: typeof fetch;
}

/** Process a run until it finishes or the time budget runs out. */
export async function processRun(ctx: RunContext, runId: string): Promise<Record<string, unknown>> {
  const { db } = ctx;
  const { data: run, error } = await db.from("harvest_runs").select("*").eq("id", runId).single();
  if (error || !run) throw new Error("Run not found");
  if (!["queued", "running", "paused"].includes(run.status)) return run;

  const { data: source } = await db.from("harvest_sources").select("*").eq("id", run.source_id).single();
  if (!source) throw new Error("Source not found");
  let qsel = db.from("harvest_queries").select("*").eq("source_id", source.id).order("created_at");
  qsel = run.query_ids?.length ? qsel.in("id", run.query_ids) : qsel.eq("enabled", true);
  const { data: queries } = await qsel;
  const qs = (queries ?? []) as QueryRow[];

  const cp: Checkpoint = { phase: "harvest", skipped: [], ...(run.checkpoint ?? {}) };
  const counts: Record<string, number> = { ...EMPTY_COUNTS, ...(run.counts ?? {}) };
  const dry = run.mode === "dry_run";

  const save = async (patch: Record<string, unknown> = {}) => {
    await db.from("harvest_runs").update({ checkpoint: cp, counts, heartbeat_at: new Date().toISOString(), ...patch }).eq("id", runId);
  };

  let adapter: Adapter;
  try {
    adapter = getAdapter(source as SourceRow, ctx.env, ctx.fetchImpl);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await logError(db, runId, source.id, "error", msg);
    await save({ status: "failed", error: msg, finished_at: new Date().toISOString() });
    return { ...run, status: "failed", error: msg };
  }

  await save({ status: "running", started_at: run.started_at ?? new Date().toISOString() });
  const pool = await loadPool(db);
  const pageSize = Math.max(1, Math.min(500, Number(source.config?.page_size ?? 100)));
  const processedOf = () => counts.new + counts.updated + counts.unchanged + counts.would_update;

  // ------------------------------------------------------------ harvest phase
  // Per query we remember how many results were consumed and the page size used,
  // so a query can be resumed exactly where it stopped (after a time-out, or in a
  // later round of a dry run). Page size is fixed per query so offsets line up.
  cp.consumed ??= {}; cp.size ??= {}; cp.exhausted ??= []; cp.pass ??= 1;
  const isActive = (q: QueryRow) => !cp.exhausted!.includes(q.id) && !(cp.skipped ?? []).includes(q.id);

  while (cp.phase === "harvest" && Date.now() < ctx.deadline) {
    const remaining = run.max_records - processedOf();
    if (remaining <= 0) { cp.cut_by_limit = true; cp.phase = "done"; break; }
    if (cp.query_index >= qs.length) {
      // A dry run goes round again, sharing what is left among queries that still
      // have results, until it reaches its limit or every query runs dry.
      if (dry && qs.some(isActive)) { cp.pass++; cp.query_index = 0; cp.query_taken = 0; cp.query_quota = undefined; continue; }
      if (!dry && qs.some((q) => !cp.exhausted!.includes(q.id) && !(cp.skipped ?? []).includes(q.id))) cp.cut_by_limit = true;
      cp.phase = dry || cp.skipped?.length || cp.cut_by_limit ? "done" : "reconcile";
      break;
    }
    const q = qs[cp.query_index];
    if (!isActive(q)) { cp.query_index++; cp.query_taken = 0; cp.query_quota = undefined; continue; }

    // Cancelled from the dashboard?
    const { data: cur } = await db.from("harvest_runs").select("status").eq("id", runId).single();
    if (cur?.status === "cancelled") return { ...run, status: "cancelled" };

    if (cp.query_quota === undefined || cp.query_quota === null) {
      const activeLeft = qs.slice(cp.query_index).filter(isActive).length;
      cp.query_quota = dry ? Math.ceil(remaining / Math.max(1, activeLeft)) : Number.MAX_SAFE_INTEGER;
    }
    if ((cp.query_taken ?? 0) >= cp.query_quota) { cp.query_index++; cp.query_taken = 0; cp.query_quota = undefined; continue; }

    const size = cp.size[q.id] ??= dry ? Math.max(1, Math.min(pageSize, cp.query_quota)) : pageSize;
    const consumed = cp.consumed[q.id] ?? 0;
    const pageNo = Math.floor(consumed / size) + 1;
    const skip = consumed % size;
    cp.page = pageNo;
    let page;
    try {
      page = await adapter.fetchPage(q, pageNo, size);
    } catch (e) {
      counts.errors++;
      await logError(db, runId, source.id, "error", `Query "${q.label}" page ${pageNo} failed: ${e instanceof Error ? e.message : e}`, { query_id: q.id, page: pageNo });
      cp.skipped = [...(cp.skipped ?? []), q.id];
      cp.query_index++; cp.query_taken = 0; cp.query_quota = undefined;
      if (counts.errors >= 3 && processedOf() === 0) {
        await save({ status: "failed", error: "The source could not be reached. No records were changed.", finished_at: new Date().toISOString() });
        await db.from("harvest_sources").update({ last_run_at: new Date().toISOString() }).eq("id", source.id);
        return { ...run, status: "failed" };
      }
      await save();
      continue;
    }
    counts.pages++;
    if (consumed === 0 && page.total !== null) counts.total_available += page.total;

    const items = page.items.slice(skip);
    let stopped = false;
    for (const item of items) {
      if (processedOf() >= run.max_records || (cp.query_taken ?? 0) >= cp.query_quota) { stopped = true; break; }
      try {
        await ingest(db, adapter, source as SourceRow, q, item, run, pool, counts);
      } catch (e) {
        counts.errors++;
        await logError(db, runId, source.id, "error", `Record ${item.sourceRecordId}: ${e instanceof Error ? e.message : e}`, { source_record_id: item.sourceRecordId });
      }
      cp.consumed[q.id] = (cp.consumed[q.id] ?? 0) + 1;
      cp.query_taken = (cp.query_taken ?? 0) + 1;
    }
    if (!stopped && !page.hasMore) cp.exhausted.push(q.id);
    if (stopped || !page.hasMore) { cp.query_index++; cp.query_taken = 0; cp.query_quota = undefined; }
    await save();
  }

  // ---------------------------------------------------------- reconcile phase
  // Only after a complete production harvest: records we hold that no query
  // returned are checked one by one. Nothing is ever deleted.
  while (cp.phase === "reconcile" && Date.now() < ctx.deadline) {
    let sel = db.from("harvest_records").select("id, source_record_id, status, source_state, published_path")
      .eq("source_id", source.id).eq("is_dry_run", false)
      .or(`last_run_id.is.null,last_run_id.neq.${runId}`)
      .neq("source_state", "withdrawn").order("id").limit(20);
    if (cp.reconcile_after) sel = sel.gt("id", cp.reconcile_after);
    const { data: missing } = await sel;
    if (!missing?.length) { cp.phase = "done"; break; }
    for (const r of missing) {
      if (Date.now() >= ctx.deadline) break;
      cp.reconcile_after = r.id;
      counts.checked_missing++;
      const res = await adapter.fetchOne(r.source_record_id);
      const now = new Date().toISOString();
      if (res.state === "present") {
        counts.not_matched++;
        await db.from("harvest_records").update({ last_run_id: runId, source_state: "present", missing_since: null }).eq("id", r.id);
      } else if (res.state === "withdrawn") {
        counts.withdrawn++;
        const patch: Record<string, unknown> = { source_state: "withdrawn", missing_since: now, last_run_id: runId };
        if (r.status !== "published" && r.status !== "excluded") { patch.status = "withdrawn"; patch.status_before_unavailable = r.status; }
        await db.from("harvest_records").update(patch).eq("id", r.id);
        await logError(db, runId, source.id, "warning", `Record ${r.source_record_id} was withdrawn by the source${r.published_path ? " (it is published on the site: review it)" : ""}.`, { record_id: r.id });
      } else {
        counts.unreachable++;
        const patch: Record<string, unknown> = { source_state: "unreachable", last_run_id: runId };
        if (!["published", "excluded", "source_unavailable", "withdrawn"].includes(r.status)) { patch.status = "source_unavailable"; patch.status_before_unavailable = r.status; }
        await db.from("harvest_records").update(patch).eq("id", r.id);
        await db.rpc("harvest_mark_missing", { rid: r.id });
      }
    }
    await save();
  }

  if (cp.phase === "done") {
    const status = cp.skipped?.length ? "partial" : "completed";
    const now = new Date().toISOString();
    await save({ status, finished_at: now });
    await db.from("harvest_sources").update({ last_run_at: now, ...(status === "completed" ? { last_success_at: now } : {}) }).eq("id", source.id);
    return { ...run, status, checkpoint: cp, counts };
  }
  await save({ status: "running" });
  return { ...run, status: "running", checkpoint: cp, counts };
}

async function ingest(db: Db, adapter: Adapter, source: SourceRow, q: QueryRow, item: HarvestedItem, run: any, pool: Comparable[], counts: Record<string, number>) {
  const dry = run.mode === "dry_run";
  const hash = await sha256Hex(item.rawText ?? stableStringify(item.raw));
  const n = adapter.normalize(item, source);
  const rel = assessRelevance(n, q.tier);
  const flags = assessSensitivity(n);
  const col = proposeCollection(n);

  const { data: existing } = await db.from("harvest_records")
    .select("id, raw_hash, status, is_dry_run, last_run_id, matched_queries, change_count, status_before_unavailable")
    .eq("source_id", source.id).eq("source_record_id", item.sourceRecordId).maybeSingle();

  if (existing && existing.last_run_id === run.id) {
    // Already taken in by an earlier query in this run: just note the extra match.
    const mq = [...new Set([...(existing.matched_queries ?? []), q.id])];
    await db.from("harvest_records").update({ matched_queries: mq }).eq("id", existing.id);
    return;
  }
  counts.fetched++;
  counts[rel.level]++;
  if (flags.length) counts.flagged++;
  const now = new Date().toISOString();

  if (!existing) {
    const comp = comparableFromNormalized("harvest", "pending", n);
    const matches = findMatches(comp, pool);
    const isDup = matches.some((m) => m.relation === "duplicate");
    if (isDup) counts.potential_duplicates++;
    const status = isDup ? "potential_duplicate" : rel.level === "likely" ? "newly_harvested" : "needs_review";
    const { data: ins, error } = await db.from("harvest_records").insert({
      source_id: source.id, source_record_id: item.sourceRecordId,
      raw: item.raw ?? {}, raw_text: item.rawText ?? null, raw_format: item.rawFormat, raw_hash: hash,
      normalized: n, title_norm: comp.title_norm, url_norm: comp.url_norm,
      status, is_dry_run: dry,
      relevance: rel.level, relevance_score: rel.score, relevance_reasons: rel.reasons,
      sensitivity_flags: flags, matched_queries: [q.id],
      proposed_collection: col.slug, proposed_collection_reason: col.reason,
      source_modified_at: safeDate(n.source_modified), last_run_id: run.id,
    }).select("id").single();
    if (error) throw error;
    await db.from("harvest_record_versions").insert({ record_id: ins.id, run_id: run.id, raw: item.raw ?? {}, raw_text: item.rawText ?? null, raw_hash: hash, normalized: n });
    if (matches.length) {
      await db.from("harvest_duplicates").insert(matches.map((m) => ({
        record_id: ins.id, other_kind: m.other.kind, other_id: m.other.id, relation: m.relation, score: m.score, reasons: m.reasons,
      })));
    }
    pool.push({ ...comp, id: ins.id });
    counts.new++;
    return;
  }

  // Existing record.
  if (dry) {
    if (existing.raw_hash !== hash) counts.would_update++; else counts.unchanged++;
    return; // a dry run never changes records that are already held
  }
  const patch: Record<string, unknown> = {
    last_run_id: run.id, last_harvested_at: now, missing_since: null,
    matched_queries: [...new Set([...(existing.matched_queries ?? []), q.id])],
    is_dry_run: false,
  };
  if (["withdrawn", "source_unavailable"].includes(existing.status)) {
    patch.status = existing.status_before_unavailable ?? "needs_review";
    patch.status_before_unavailable = null;
  }
  if (existing.raw_hash !== hash) {
    // The source changed its metadata: keep the old version, store the new one.
    // The editorial layer lives in another table and is never touched here.
    Object.assign(patch, {
      raw: item.raw ?? {}, raw_text: item.rawText ?? null, raw_hash: hash, normalized: n,
      title_norm: normTitle(n.title), url_norm: normUrl(n.record_url),
      relevance: rel.level, relevance_score: rel.score, relevance_reasons: rel.reasons, sensitivity_flags: flags,
      proposed_collection: col.slug, proposed_collection_reason: col.reason,
      source_state: "updated", change_count: (existing.change_count ?? 0) + 1,
      source_modified_at: safeDate(n.source_modified),
    });
    await db.from("harvest_record_versions").upsert({ record_id: existing.id, run_id: run.id, raw: item.raw ?? {}, raw_text: item.rawText ?? null, raw_hash: hash, normalized: n }, { onConflict: "record_id,raw_hash", ignoreDuplicates: true });
    counts.updated++;
  } else {
    patch.source_state = "present";
    counts.unchanged++;
  }
  const { error } = await db.from("harvest_records").update(patch).eq("id", existing.id);
  if (error) throw error;
}

const safeDate = (s: string | null) => (s && !isNaN(Date.parse(s)) ? new Date(s).toISOString() : null);

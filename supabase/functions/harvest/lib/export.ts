// CSV and JSON exports of harvested records (with the editorial layer alongside,
// never merged into the institution's metadata).

import type { NormalizedRecord } from "./types.ts";

export interface ExportRow {
  id: string; status: string; relevance: string; is_dry_run: boolean; source_id: string; source_record_id: string;
  source_state: string; rights_status: string; published_path: string | null;
  first_harvested_at: string; last_harvested_at: string;
  normalized: NormalizedRecord; sensitivity_flags: { code: string; label: string }[];
  proposed_collection?: string | null;
  raw?: unknown;
  enrichment?: Record<string, unknown> | null;
}

const COLS: [string, (r: ExportRow) => unknown][] = [
  ["harvest_id", (r) => r.id],
  ["status", (r) => r.status],
  ["relevance", (r) => r.relevance],
  ["proposed_collection", (r) => r.proposed_collection],
  ["dry_run", (r) => (r.is_dry_run ? "yes" : "no")],
  ["source", (r) => r.source_id],
  ["source_record_id", (r) => r.source_record_id],
  ["title", (r) => r.normalized.title],
  ["title_en_editorial", (r) => r.enrichment?.title_en],
  ["title_lo_editorial", (r) => r.enrichment?.title_lo],
  ["description", (r) => r.normalized.descriptions.join(" | ")],
  ["creators", (r) => r.normalized.creators.join(" | ")],
  ["contributors", (r) => r.normalized.contributors.join(" | ")],
  ["date", (r) => r.normalized.date.display.join(" | ")],
  ["date_begin", (r) => r.normalized.date.begin],
  ["date_end", (r) => r.normalized.date.end],
  ["languages", (r) => r.normalized.languages.map((l) => l.name ?? l.code).join(" | ")],
  ["subjects", (r) => r.normalized.subjects.join(" | ")],
  ["places", (r) => r.normalized.spatial.map((s) => s.name).filter(Boolean).join(" | ")],
  ["type", (r) => r.normalized.types.join(" | ")],
  ["format", (r) => r.normalized.formats.join(" | ")],
  ["identifiers", (r) => r.normalized.identifiers.join(" | ")],
  ["contributing_institution", (r) => r.normalized.contributing_institution],
  ["holding_collection", (r) => r.normalized.holding_collections.map((c) => c.title).filter(Boolean).join(" | ")],
  ["aggregating_institution", (r) => [r.normalized.aggregator.name, r.normalized.aggregating_service].filter(Boolean).join(" / ")],
  ["record_url", (r) => r.normalized.record_url],
  ["object_url", (r) => r.normalized.object_url],
  ["thumbnail_url", (r) => r.normalized.thumbnail_url],
  ["aggregator_url", (r) => r.normalized.aggregator_url],
  ["rights_statement", (r) => r.normalized.rights.statement_uri],
  ["rights_text", (r) => r.normalized.rights.statements.join(" | ")],
  ["metadata_license", (r) => r.normalized.metadata_license],
  ["source_modified", (r) => r.normalized.source_modified],
  ["first_harvested", (r) => r.first_harvested_at],
  ["last_harvested", (r) => r.last_harvested_at],
  ["source_state", (r) => r.source_state],
  ["rights_review", (r) => r.rights_status],
  ["sensitivity_flags", (r) => r.sensitivity_flags.map((f) => f.code).join(" | ")],
  ["published_path", (r) => r.published_path],
];

export function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  // Neutralise spreadsheet formulas, then quote.
  const safe = /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
  return /[",\n\r]/.test(safe) || safe !== s ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toCsv(rows: ExportRow[]): string {
  const head = COLS.map((c) => c[0]).join(",");
  const body = rows.map((r) => COLS.map(([, f]) => csvCell(f(r))).join(","));
  return "\uFEFF" + [head, ...body].join("\r\n") + "\r\n";
}

export function toJson(rows: ExportRow[]): string {
  return JSON.stringify(rows.map((r) => ({
    harvest_id: r.id, status: r.status, relevance: r.relevance, proposed_collection: r.proposed_collection ?? null, dry_run: r.is_dry_run,
    source_id: r.source_id, source_record_id: r.source_record_id, source_state: r.source_state,
    rights_review: r.rights_status, sensitivity_flags: r.sensitivity_flags, published_path: r.published_path,
    first_harvested_at: r.first_harvested_at, last_harvested_at: r.last_harvested_at,
    normalized: r.normalized, editorial: r.enrichment ?? null,
    ...(r.raw !== undefined ? { original_metadata: r.raw } : {}),
  })), null, 2);
}

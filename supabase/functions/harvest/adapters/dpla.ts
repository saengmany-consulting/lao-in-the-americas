// DPLA REST API adapter (https://pro.dp.la/developers/api-codex).
// Reads items only; never downloads digital objects.

import type { Adapter, FetchOneResult, HarvestedItem, NormalizedRecord, PageResult, QueryRow, SourceRow } from "../lib/types.ts";
import { HttpError, politeFetch, RateLimiter } from "../lib/http.ts";

/** Friendly filter names → DPLA field names. Keys containing a dot are passed through as-is. */
export const DPLA_FILTERS: Record<string, string> = {
  date_after: "sourceResource.date.after",
  date_before: "sourceResource.date.before",
  country: "sourceResource.spatial.country",
  state: "sourceResource.spatial.state",
  place: "sourceResource.spatial.name",
  provider: "provider.name",
  data_provider: "dataProvider.name",
  collection: "sourceResource.collection.title",
  type: "sourceResource.type",
  language: "sourceResource.language.name",
  subject: "sourceResource.subject.name",
};

export function buildDplaSearchUrl(endpoint: string, apiKey: string, q: QueryRow, page: number, pageSize: number): string {
  const u = new URL(endpoint);
  u.searchParams.set("q", q.q);
  u.searchParams.set("page", String(page));
  u.searchParams.set("page_size", String(Math.min(500, Math.max(1, pageSize))));
  for (const [k, v] of Object.entries(q.filters ?? {})) {
    if (v === undefined || v === null || String(v).trim() === "") continue;
    const field = k.includes(".") ? k : DPLA_FILTERS[k];
    if (!field) throw new Error(`Unknown DPLA filter "${k}"`);
    u.searchParams.set(field, String(v));
  }
  u.searchParams.set("api_key", apiKey);
  return u.toString();
}

/** Remove the API key from any text before it is logged or stored. */
export const redactKey = (s: string, key: string) => (key ? s.split(key).join("[api_key]") : s);

export function dplaAdapter(source: SourceRow, apiKey: string, fetchImpl?: typeof fetch): Adapter {
  if (!apiKey) throw new Error("DPLA_API_KEY is not set. Add it as an Edge Function secret.");
  const endpoint = String(source.config.endpoint ?? "https://api.dp.la/v2/items");
  const limiter = new RateLimiter(source.rate_limit_per_min);

  async function getJson(url: string, pass: number[] = []): Promise<{ status: number; body: any }> {
    try {
      const res = await politeFetch(url, { limiter, passStatuses: pass, fetchImpl, timeoutMs: 45_000 });
      if (pass.includes(res.status)) { await res.body?.cancel(); return { status: res.status, body: null }; }
      return { status: res.status, body: await res.json() };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof HttpError) throw new HttpError(e.status, redactKey(msg, apiKey));
      throw new Error(redactKey(msg, apiKey));
    }
  }

  return {
    async fetchPage(query, page, pageSize): Promise<PageResult> {
      const { body } = await getJson(buildDplaSearchUrl(endpoint, apiKey, query, page, pageSize));
      const docs: any[] = Array.isArray(body?.docs) ? body.docs : [];
      const total = typeof body?.count === "number" ? body.count : null;
      const items = docs.filter((d) => d && d.id).map(toItem);
      const seen = (page - 1) * pageSize + docs.length;
      return { items, total, hasMore: docs.length > 0 && (total === null ? docs.length === pageSize : seen < total), nextPage: page + 1 };
    },
    async fetchOne(id): Promise<FetchOneResult> {
      try {
        const u = new URL(endpoint.replace(/\/$/, "") + "/" + encodeURIComponent(id));
        u.searchParams.set("api_key", apiKey);
        const { status, body } = await getJson(u.toString(), [404, 410]);
        if (status === 404 || status === 410) return { state: "withdrawn" };
        const doc = Array.isArray(body?.docs) ? body.docs[0] : null;
        if (!doc || doc.id !== id) return { state: "withdrawn" };
        return { state: "present", item: toItem(doc) };
      } catch (e) {
        return { state: "unreachable", error: e instanceof Error ? e.message : String(e) };
      }
    },
    normalize: normalizeDpla,
  };
}

const toItem = (d: any): HarvestedItem => ({
  sourceRecordId: String(d.id),
  raw: d,
  rawFormat: "json",
  modifiedAt: typeof d.ingestDate === "string" ? d.ingestDate : null,
});

// ---------------------------------------------------------------- normalize

const arr = (v: unknown): unknown[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const str = (v: unknown): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "number") return String(v);
  if (typeof v === "object" && v && "name" in v) return str((v as any).name);
  return null;
};
const strs = (v: unknown): string[] => uniq(arr(v).map(str).filter((x): x is string => !!x));
const uniq = <T>(a: T[]) => [...new Set(a)];
const yearOf = (s: string | null) => (s && /^\d{4}/.test(s) ? Number(s.slice(0, 4)) : null);

export function normalizeDpla(item: HarvestedItem, source: SourceRow): NormalizedRecord {
  const d = item.raw as any;
  const sr = d?.sourceResource ?? {};
  const titles = strs(sr.title);
  const dates = arr(sr.date) as any[];
  const begins = dates.map((x) => str(x?.begin)).filter(Boolean) as string[];
  const ends = dates.map((x) => str(x?.end)).filter(Boolean) as string[];
  const begin = begins.length ? [...begins].sort()[0] : null;
  const end = ends.length ? [...ends].sort().slice(-1)[0] : null;
  // When the source gives no begin/end, a display date written as an ISO date
  // ("1985", "1985-06", "1985-06-12") is still the source's own date, so its year is
  // used. Free text such as "circa 1985" or "Fall 2001" is never parsed.
  const isoDisplay = dates.map((x) => str(x?.displayDate)).filter((x): x is string => !!x && /^\d{4}(-\d{2}(-\d{2})?)?$/.test(x)).sort();
  const hasView = arr(d?.hasView)[0] as any;
  const provider = d?.provider ?? null;

  return {
    schema: "laoarchive-harvest/1",
    title: titles[0] ?? null,
    alt_titles: titles.slice(1).concat(strs(sr.alternative)),
    descriptions: strs(sr.description),
    creators: strs(sr.creator),
    contributors: strs(sr.contributor),
    publishers: strs(sr.publisher),
    date: {
      display: uniq(dates.map((x) => str(x?.displayDate) ?? (typeof x === "string" ? x : null)).filter(Boolean) as string[]),
      begin, end,
      begin_year: yearOf(begin) ?? yearOf(isoDisplay[0] ?? null),
      end_year: yearOf(end) ?? yearOf(isoDisplay.slice(-1)[0] ?? null),
    },
    languages: (arr(sr.language) as any[]).map((l) => ({ name: str(l?.name ?? l), code: str(l?.iso639_3) })).filter((l) => l.name || l.code),
    subjects: strs(sr.subject),
    spatial: (arr(sr.spatial) as any[]).map((s) => ({
      name: str(s?.name ?? s), country: str(s?.country), state: str(s?.state),
      county: str(s?.county), city: str(s?.city), coordinates: str(s?.coordinates),
    })),
    types: strs(sr.type),
    formats: strs(sr.format),
    extents: strs(sr.extent),
    identifiers: strs(sr.identifier),
    contributing_institution: str(d?.dataProvider),
    holding_collections: (arr(sr.collection) as any[]).map((c) => ({ title: str(c?.title ?? c), id: str(c?.id ?? c?.["@id"]) })).filter((c) => c.title || c.id),
    intermediate_provider: str(d?.intermediateProvider),
    aggregator: { name: str(provider?.name ?? provider), uri: str(provider?.["@id"]) },
    aggregating_service: "Digital Public Library of America",
    record_url: str(d?.isShownAt),
    object_url: str(hasView?.["@id"] ?? hasView),
    thumbnail_url: str(arr(d?.object)[0]),
    aggregator_url: d?.id ? `https://dp.la/item/${d.id}` : null,
    rights: { statement_uri: str(arr(d?.rights)[0]), statements: strs(sr.rights), category: str(d?.rightsCategory) },
    metadata_license: source.metadata_license ?? null,
    source_record_id: String(d?.id ?? item.sourceRecordId),
    source_modified: item.modifiedAt,
  };
}

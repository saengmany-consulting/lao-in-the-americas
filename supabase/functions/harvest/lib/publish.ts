// Builds the public archive_docs "stories" record from a harvested record plus
// LaoArchive's editorial layer. Metadata and links only: digital objects are
// never copied, and the institution's description is kept word for word.

import type { NormalizedRecord } from "./types.ts";

export interface Enrichment {
  title_en?: string | null; title_lo?: string | null; alt_romanizations?: string[];
  display_year?: number | null; display_year_end?: number | null;
  historical_context?: string | null; place_names?: { original?: string; corrected?: string; note?: string }[];
  added_subjects?: string[]; community_perspectives?: string | null;
  related?: { kind?: string; name?: string; note?: string }[]; citations?: string[];
  site_type?: string | null; site_category?: string | null; site_region?: string | null;
}

export interface Provenance { source_id: string; source_record_id: string; institution: string | null; record_url: string | null; aggregator: string | null }

const SITE_TYPES = ["Story", "News", "Event", "Art", "Book", "Research", "Film", "Audio", "Archive", "Writing", "Restaurant", "Market"];
const CATS = ["Achievement", "History", "Journey", "Family", "Community", "Faith", "Food", "Arts", "Justice", "Scholarship", "Today"];
const REG = ["United States", "Canada", "South America", "Laos & Asia"];

export function siteTypeFor(n: NormalizedRecord): string {
  const t = n.types.join(" ").toLowerCase();
  if (/moving image|film|video/.test(t)) return "Film";
  if (/sound|audio/.test(t)) return "Audio";
  return "Archive";
}

export function siteRightsFor(n: NormalizedRecord): string {
  const u = (n.rights.statement_uri ?? "").toLowerCase();
  if (/publicdomain|\/noc-|\/page\/noc|\/vocab\/noc/.test(u)) return "Public domain";
  if (/creativecommons\.org\/licenses/.test(u)) return "Creative Commons; see the source";
  if (/rightsstatements\.org.*(inc|und|cne)/.test(u) || n.rights.statements.length) return "Owned by its creator or holder; see the source";
  return "Rights unknown";
}

export function regionFor(n: NormalizedRecord): string | null {
  const s = n.spatial.map((x) => [x.name, x.country].join(" ")).join(" ").toLowerCase();
  if (!s.trim()) return null;
  if (/canada|ontario|qu[ée]bec|alberta|british columbia|manitoba/.test(s)) return "Canada";
  if (/argentina|brazil|guiana|guyane|chile|peru|colombia|venezuela/.test(s)) return "South America";
  if (/united states|minnesota|california|texas|wisconsin|iowa|illinois|washington|oregon|tennessee|kansas|georgia|carolina|new york|massachusetts|rhode island|michigan|ohio|colorado|nebraska|missouri|virginia|pennsylvania|florida|louisiana/.test(s)) return "United States";
  if (/laos|thailand|vientiane|luang|asia|philippines|bataan/.test(s)) return "Laos & Asia";
  return null;
}

/** Parses "lat, lon" only when the source actually supplied coordinates. */
export function coordsFor(n: NormalizedRecord): { lat: number; lon: number } | null {
  for (const s of n.spatial) {
    const m = s.coordinates?.match(/^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (m) { const lat = +m[1], lon = +m[2]; if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) return { lat, lon }; }
  }
  return null;
}

export class PublishError extends Error {}

export function toSiteDoc(n: NormalizedRecord, e: Enrichment, recordId: string, provenance: Provenance[], now = Date.now()): Record<string, unknown> {
  const title = e.title_en?.trim() || n.title;
  if (!title) throw new PublishError("This record has no title. Add an English title in the editorial layer first.");
  const year = e.display_year ?? n.date.begin_year;
  if (!year || year < 1000 || year > 2100) throw new PublishError("The source gives no usable year. Add a display year in the editorial layer first.");
  const yearEnd = e.display_year_end ?? (n.date.end_year && n.date.end_year !== year ? n.date.end_year : null);

  const type = e.site_type && SITE_TYPES.includes(e.site_type) ? e.site_type : siteTypeFor(n);
  const cat = e.site_category && CATS.includes(e.site_category) ? e.site_category : "History";
  const region = e.site_region && REG.includes(e.site_region) ? e.site_region : (regionFor(n) ?? "United States");
  const corrected = (e.place_names ?? []).find((p) => p.corrected)?.corrected;
  const place = corrected || n.spatial.find((s) => s.name)?.name || "";
  const c = coordsFor(n);

  const parts: string[] = [];
  if (n.descriptions.length) parts.push(n.descriptions.join("\n\n"));
  else parts.push("The holding institution did not supply a description.");
  const inst = n.contributing_institution;
  parts.push(`Description from ${inst ?? "the holding institution"}${n.aggregating_service ? `, via ${n.aggregating_service}` : ""}.`);
  if (e.historical_context?.trim()) parts.push("Context from Lao in the Americas:\n" + e.historical_context.trim());
  if (e.community_perspectives?.trim()) parts.push("Community perspectives:\n" + e.community_perspectives.trim());
  const others = provenance.filter((p) => p.institution && p.institution !== inst);
  if (others.length) parts.push("Also held by: " + [...new Set(others.map((p) => p.institution))].join("; ") + ".");
  if (e.citations?.length) parts.push("Further reading:\n" + e.citations.join("\n"));

  const keywords = [...new Set([...n.subjects, ...(e.added_subjects ?? [])].map((s) => s.trim()).filter(Boolean))].slice(0, 25);
  const lang = n.languages.map((l) => l.name).filter(Boolean).join(", ");

  return {
    title,
    titleLo: e.title_lo || undefined,
    altTitles: [...n.alt_titles, ...(e.alt_romanizations ?? [])].filter(Boolean),
    year, yearEnd,
    type, cat, region, place,
    lat: c ? c.lat : null, lon: c ? c.lon : null,
    body: parts.join("\n\n"),
    creator: n.creators.join("; "),
    publisher: n.publishers.join("; ") || undefined,
    dateText: n.date.display.join("; ") || undefined,
    source: n.record_url || n.aggregator_url || "",
    archive: inst || undefined,
    rights: siteRightsFor(n),
    rightsStatement: n.rights.statement_uri || undefined,
    rightsText: n.rights.statements.join(" ") || undefined,
    language: ["English", "Lao", "French", "Spanish"].includes(lang) ? lang : (lang ? "Other" : ""),
    keywords,
    adminAdded: true,
    uid: null,
    added: now, created: now, approved: now,
    harvest: {
      recordId, sourceRecordId: n.source_record_id,
      aggregator: n.aggregating_service, provider: n.aggregator.name,
      dataProvider: inst, intermediateProvider: n.intermediate_provider,
      collections: n.holding_collections.map((x) => x.title).filter(Boolean),
      recordUrl: n.record_url, aggregatorUrl: n.aggregator_url,
      metadataLicense: n.metadata_license, sourceModified: n.source_modified,
      provenance,
    },
  };
}

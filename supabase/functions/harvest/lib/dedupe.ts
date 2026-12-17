// Duplicate, version and related-record detection.
//  duplicate: the same record of the same item (same source id, URL or identifier,
//             or same title + creator + date)
//  version:   the same work held or described differently (same title, but a
//             different institution, date, format or edition)
//  related:   a different item about the same thing (similar title)

export interface Comparable {
  kind: "harvest" | "site";
  id: string;
  title_norm: string | null;
  url_norm: string | null;
  creators: string[];
  year: number | null;
  identifiers: string[];
  institution: string | null;
  formats: string[];
}

export interface Match {
  other: Comparable;
  relation: "duplicate" | "version" | "related";
  score: number;
  reasons: string[];
}

const STOP = new Set(["a", "an", "the", "of", "and", "in", "on", "at", "to", "for", "le", "la", "les", "de", "du", "des", "et"]);

export function normTitle(s: string | null | undefined): string | null {
  if (!s) return null;
  const t = s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[\[\](){}"'“”‘’.,:;!?/\\|_*#-]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^(the|a|an|le|la|les) /, "");
  return t || null;
}

export function normUrl(s: string | null | undefined): string | null {
  if (!s) return null;
  try {
    const u = new URL(s.trim());
    u.hash = "";
    ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"].forEach((k) => u.searchParams.delete(k));
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const path = u.pathname.replace(/\/+$/, "");
    return `${host}${path}${u.search}`.toLowerCase();
  } catch { return null; }
}

const normName = (s: string) => s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9\u0E80-\u0EFF ]+/g, " ").replace(/\s+/g, " ").trim();
const tokens = (t: string) => new Set(t.split(" ").filter((w) => w.length > 1 && !STOP.has(w)));

export function jaccard(a: string, b: string): number {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let i = 0; for (const x of A) if (B.has(x)) i++;
  return i / (A.size + B.size - i);
}

/** Identifiers too generic to prove two records are the same. */
const meaningfulId = (s: string) => s.replace(/\W/g, "").length >= 6 && !/^(\d{1,4}|image|photo|text)$/i.test(s);

export function compare(a: Comparable, b: Comparable): Match | null {
  const reasons: string[] = [];
  if (a.url_norm && a.url_norm === b.url_norm) return { other: b, relation: "duplicate", score: 1, reasons: ["Same record URL"] };

  const ids = new Set(a.identifiers.filter(meaningfulId).map((x) => x.toLowerCase().trim()));
  const sharedId = b.identifiers.find((x) => ids.has(x.toLowerCase().trim()));
  if (sharedId && (!a.institution || !b.institution || a.institution === b.institution)) {
    return { other: b, relation: "duplicate", score: 0.95, reasons: [`Same institutional identifier (${sharedId})`] };
  }

  if (!a.title_norm || !b.title_norm) return null;
  const sameTitle = a.title_norm === b.title_norm;
  const sim = sameTitle ? 1 : jaccard(a.title_norm, b.title_norm);
  if (sim < 0.6) return null;
  // Two records that each have their own, different URL are different records.
  const bothLinked = !!a.url_norm && !!b.url_norm;
  const shortTitle = tokens(a.title_norm).size < 2;

  const ca = new Set(a.creators.map(normName)), cb = b.creators.map(normName);
  const sameCreator = ca.size > 0 && cb.some((c) => ca.has(c));
  const creatorConflict = ca.size > 0 && cb.length > 0 && !sameCreator;
  const sameYear = a.year !== null && a.year === b.year;
  const yearConflict = a.year !== null && b.year !== null && a.year !== b.year;
  const sameInst = !!a.institution && a.institution === b.institution;

  reasons.push(sameTitle ? "Same title" : `Similar title (${Math.round(sim * 100)}% word overlap)`);
  if (sameCreator) reasons.push("Same creator");
  if (sameYear) reasons.push("Same date");
  if (yearConflict) reasons.push(`Different dates (${a.year} / ${b.year})`);
  if (a.institution && b.institution && !sameInst) reasons.push("Held by different institutions");

  // A one-word title like "Laos" says nothing on its own.
  if (shortTitle && !sameCreator) return null;

  if (!bothLinked && sameTitle && !creatorConflict && !yearConflict && (sameCreator || sameYear) && (sameInst || !a.institution || !b.institution)) {
    return { other: b, relation: "duplicate", score: 0.9, reasons };
  }
  if (bothLinked && sameInst) {
    // Same title, same holder, different record pages: usually separate items in a series.
    reasons.push("Separate records at the same institution, probably items in a series");
    return { other: b, relation: "related", score: Math.round(sim * 50) / 100, reasons };
  }
  if (sim >= 0.85 && !creatorConflict) return { other: b, relation: "version", score: 0.75, reasons };
  return { other: b, relation: "related", score: Math.round(sim * 60) / 100, reasons };
}

export function findMatches(rec: Comparable, pool: Comparable[], limit = 10): Match[] {
  const out: Match[] = [];
  for (const o of pool) {
    if (o.kind === rec.kind && o.id === rec.id) continue;
    const m = compare(rec, o);
    if (m) out.push(m);
  }
  return out.sort((x, y) => y.score - x.score).slice(0, limit);
}

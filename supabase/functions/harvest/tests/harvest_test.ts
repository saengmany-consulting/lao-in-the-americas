// Unit tests for the harvester's pure logic.
// Run: deno test supabase/functions/harvest/tests/
//
// NOTE: the records below are hand-written TEST FIXTURES shaped like the DPLA
// item format. They are not responses from the DPLA API and are never used
// outside these tests.

import nodeAssert from "node:assert/strict";
const assert = (v: unknown) => nodeAssert.ok(v);
const assertEquals = (a: unknown, b: unknown) => nodeAssert.deepStrictEqual(a, b);
// deno-lint-ignore no-explicit-any
const assertThrows = (fn: () => unknown, cls?: any, msg?: string) => nodeAssert.throws(fn, (e: unknown) => (!cls || e instanceof cls) && (!msg || String((e as Error).message).includes(msg)));
import { buildDplaSearchUrl, dplaAdapter, normalizeDpla, redactKey } from "../adapters/dpla.ts";
import { assessRelevance } from "../lib/relevance.ts";
import { assessSensitivity } from "../lib/sensitivity.ts";
import { compare, findMatches, normTitle, normUrl } from "../lib/dedupe.ts";
import { PublishError, siteRightsFor, toSiteDoc } from "../lib/publish.ts";
import { csvCell, toCsv } from "../lib/export.ts";
import { proposeCollection } from "../lib/collections.ts";
import { politeFetch, stableStringify } from "../lib/http.ts";
import type { QueryRow, SourceRow } from "../lib/types.ts";

const SOURCE: SourceRow = { id: "dpla", name: "DPLA", adapter: "dpla", config: { endpoint: "https://api.example.test/v2/items" }, metadata_license: "CC0 1.0", rate_limit_per_min: 600 };
const Q: QueryRow = { id: "q1", label: "t", q: "\"Lao American\"", language: "en", filters: {}, tier: "core" };

const fixture = (over: Record<string, unknown> = {}, sr: Record<string, unknown> = {}) => ({
  id: "fixture0001",
  isShownAt: "https://collections.example.edu/item/42",
  object: "https://collections.example.edu/thumb/42.jpg",
  provider: { name: "Example Hub", "@id": "http://dp.la/api/contributor/example" },
  dataProvider: { name: "Example University Library" },
  rights: "http://rightsstatements.org/vocab/InC/1.0/",
  ingestDate: "2025-03-01T00:00:00Z",
  sourceResource: {
    title: ["Lao American family at a New Year celebration"],
    description: "Photograph of a Lao American family, Minneapolis.",
    date: [{ displayDate: "circa 1985", begin: "1985", end: "1985" }],
    subject: [{ name: "Laotian Americans" }, { name: "Refugees--Laos" }],
    spatial: [{ name: "Minneapolis (Minn.)", state: "Minnesota", country: "United States" }],
    type: "image", identifier: ["EUL-2019-0042"],
    collection: [{ title: "Southeast Asian Community Photographs" }],
    ...sr,
  },
  ...over,
});

const norm = (raw: unknown) => normalizeDpla({ sourceRecordId: "x", raw, rawFormat: "json", modifiedAt: null }, SOURCE);

Deno.test("normalize maps DPLA fields and keeps provenance", () => {
  const n = norm(fixture());
  assertEquals(n.title, "Lao American family at a New Year celebration");
  assertEquals(n.contributing_institution, "Example University Library");
  assertEquals(n.aggregator.name, "Example Hub");
  assertEquals(n.aggregating_service, "Digital Public Library of America");
  assertEquals(n.date.display, ["circa 1985"]);
  assertEquals(n.date.begin_year, 1985);
  assertEquals(n.record_url, "https://collections.example.edu/item/42");
  assertEquals(n.thumbnail_url, "https://collections.example.edu/thumb/42.jpg");
  assertEquals(n.rights.statement_uri, "http://rightsstatements.org/vocab/InC/1.0/");
  assertEquals(n.metadata_license, "CC0 1.0");
  assertEquals(n.aggregator_url, "https://dp.la/item/fixture0001");
  assertEquals(n.holding_collections[0].title, "Southeast Asian Community Photographs");
});

Deno.test("normalize never invents missing metadata", () => {
  const n = norm({ id: "bare1", sourceResource: { title: "Untitled" } });
  assertEquals(n.creators, []);
  assertEquals(n.descriptions, []);
  assertEquals(n.date.begin, null);
  assertEquals(n.date.begin_year, null);
  assertEquals(n.contributing_institution, null);
  assertEquals(n.record_url, null);
  assertEquals(n.rights.statement_uri, null);
  assertEquals(n.languages, []);
});

Deno.test("normalize only parses a year when the source date starts with four digits", () => {
  assertEquals(norm(fixture({}, { date: [{ displayDate: "undated" }] })).date.begin_year, null);
  assertEquals(norm(fixture({}, { date: [{ begin: "1979-05-01", end: "1983" }] })).date.end_year, 1983);
});

Deno.test("search URL maps filters, passes raw DPLA fields and rejects unknown ones", () => {
  const u = new URL(buildDplaSearchUrl("https://api.example.test/v2/items", "KEY", { ...Q, filters: { date_after: "1975", state: "Minnesota", "sourceResource.format": "Photographs" } }, 2, 50));
  assertEquals(u.searchParams.get("sourceResource.date.after"), "1975");
  assertEquals(u.searchParams.get("sourceResource.spatial.state"), "Minnesota");
  assertEquals(u.searchParams.get("sourceResource.format"), "Photographs");
  assertEquals(u.searchParams.get("page"), "2");
  assertEquals(u.searchParams.get("page_size"), "50");
  assertThrows(() => buildDplaSearchUrl("https://x.test/", "K", { ...Q, filters: { nonsense: "1" } }, 1, 10));
});

Deno.test("API key is redacted from error text", () => {
  assertEquals(redactKey("GET https://x/?api_key=abc123 failed", "abc123"), "GET https://x/?api_key=[api_key] failed");
});

Deno.test("adapter pages through results and stops at the total", async () => {
  const calls: string[] = [];
  const fake = (async (url: string) => {
    calls.push(url);
    const page = Number(new URL(url).searchParams.get("page"));
    const docs = page === 1 ? [fixture({ id: "a" }), fixture({ id: "b" })] : [fixture({ id: "c" })];
    return new Response(JSON.stringify({ count: 3, docs }), { status: 200 });
  }) as unknown as typeof fetch;
  const ad = dplaAdapter(SOURCE, "KEY", fake);
  const p1 = await ad.fetchPage(Q, 1, 2);
  assertEquals(p1.items.map((i) => i.sourceRecordId), ["a", "b"]);
  assert(p1.hasMore);
  const p2 = await ad.fetchPage(Q, 2, 2);
  assertEquals(p2.hasMore, false);
  assertEquals(calls.length, 2);
});

Deno.test("fetchOne tells withdrawn records from outages", async () => {
  const gone = dplaAdapter(SOURCE, "KEY", (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch);
  assertEquals((await gone.fetchOne("zzz")).state, "withdrawn");
  const down = dplaAdapter({ ...SOURCE }, "KEY", (async () => { throw new TypeError("network down"); }) as unknown as typeof fetch);
  const r = await down.fetchOne("zzz");
  assertEquals(r.state, "unreachable");
});

Deno.test("adapter refuses to run without a key", () => {
  assertThrows(() => dplaAdapter(SOURCE, ""), Error, "DPLA_API_KEY");
});

Deno.test("politeFetch retries 429 then succeeds", async () => {
  let n = 0;
  const fake = (async () => (++n === 1 ? new Response("slow down", { status: 429, headers: { "retry-after": "0" } }) : new Response("ok"))) as unknown as typeof fetch;
  const res = await politeFetch("https://x.test/", { fetchImpl: fake, retries: 2 });
  assertEquals(await res.text(), "ok");
  assertEquals(n, 2);
});

Deno.test("relevance: diaspora material is likely", () => {
  const r = assessRelevance(norm(fixture()));
  assertEquals(r.level, "likely");
});

Deno.test("relevance: Laos-only war material is not auto-classified as diaspora", () => {
  const r = assessRelevance(norm(fixture({}, {
    title: "Bombing of the Plain of Jars, Laos", description: "Aerial photograph, Vietnam War.",
    subject: [{ name: "Vietnam War, 1961-1975" }], spatial: [{ name: "Laos" }],
  })), "context");
  assert(r.level !== "likely");
  assert(r.reasons.some((x) => /war in Laos/.test(x)));
});

Deno.test("relevance: U.S. policy subjects are not a place in the Americas", () => {
  const r = assessRelevance(norm(fixture({}, {
    title: "The Royal Lao Army and U.S. Army advice and support", description: "",
    subject: [{ name: "United States" }, { name: "Military assistance, American--Laos" }], spatial: [{ name: "Laos" }],
  })), "context");
  assert(!r.reasons.includes("Place is in the Americas"));
  assert(r.level !== "likely");
});

Deno.test("normalize takes a year only from an ISO display date", () => {
  assertEquals(norm(fixture({}, { date: [{ displayDate: "2020-12-19" }] })).date.begin_year, 2020);
  assertEquals(norm(fixture({}, { date: [{ displayDate: "Fall/Winter 2001" }] })).date.begin_year, null);
});

Deno.test("dedupe: same title at the same institution with different pages is a series, not a duplicate", () => {
  const a = { kind: "harvest" as const, id: "1", title_norm: normTitle("Lao refugee women"), url_norm: normUrl("https://digital.example.edu/1711.dl/AAA"), creators: [], year: 1967, identifiers: [], institution: "UW", formats: [] };
  const m = compare(a, { ...a, id: "2", url_norm: normUrl("https://digital.example.edu/1711.dl/BBB") });
  assertEquals(m?.relation, "related");
  assertEquals(compare({ ...a, title_norm: "laos" }, { ...a, id: "3", title_norm: "laos", url_norm: null, institution: "X" }), null);
});

Deno.test("relevance: Lao Tzu is not about Lao people", () => {
  const r = assessRelevance(norm(fixture({}, { title: "Tao Te Ching by Lao Tzu", description: "Chinese classic.", subject: [], spatial: [] })));
  assertEquals(r.level, "unlikely");
});

Deno.test("relevance: Hmong-centered records are flagged for a scope decision", () => {
  const r = assessRelevance(norm(fixture({}, { title: "Hmong refugees arrive in St. Paul from Laos", subject: [{ name: "Hmong Americans" }], description: "" })));
  assert(r.reasons.some((x) => /Hmong/.test(x)));
});

Deno.test("relevance: Lao script counts", () => {
  const r = assessRelevance(norm(fixture({}, { title: "ປະຫວັດສາດລາວ", description: "", subject: [] })));
  assert(r.reasons.includes("Contains Lao script"));
});

Deno.test("sensitivity flags refugee ID photos, minors and missing rights", () => {
  const f = assessSensitivity(norm(fixture({ rights: undefined }, { title: "Refugee identification photo of children at Nong Khai processing center", type: "image" })));
  const codes = f.map((x) => x.code);
  assert(codes.includes("refugee_personal"));
  assert(codes.includes("minors"));
  assert(codes.includes("rights_unknown"));
});

Deno.test("dedupe: same URL is a duplicate; same title elsewhere is a version", () => {
  const base = { kind: "harvest" as const, creators: ["Smith, J."], identifiers: [], formats: [] };
  const a = { ...base, id: "1", title_norm: normTitle("The Lao New Year, 1985"), url_norm: normUrl("https://www.ex.edu/item/1/"), year: 1985, institution: "A" };
  assertEquals(compare(a, { ...a, id: "2", url_norm: normUrl("http://ex.edu/item/1#top") })?.relation, "duplicate");
  const v = compare(a, { ...a, id: "3", url_norm: null, institution: "B", year: 1990 });
  assertEquals(v?.relation, "version");
  const rel = compare({ ...a, title_norm: normTitle("Lao New Year celebration, Minneapolis") }, { ...a, id: "4", url_norm: null, title_norm: normTitle("Lao New Year celebration, Minneapolis, 1990s") , creators: [] });
  assertEquals(rel?.relation, "related");
  assertEquals(compare(a, { ...a, id: "5", url_norm: null, title_norm: normTitle("Rice farming in Iowa") }), null);
});

Deno.test("dedupe: same title + creator + date matches an existing site record", () => {
  const rec = { kind: "harvest" as const, id: "h", title_norm: normTitle("A Lao alphabet poster"), url_norm: null, creators: [], year: 1975, identifiers: [], institution: null, formats: [] };
  const site = { ...rec, kind: "site" as const, id: "arc-1" };
  const m = findMatches(rec, [site]);
  assertEquals(m[0].relation, "duplicate");
});

Deno.test("publish keeps the institution's description verbatim and adds context separately", () => {
  const n = norm(fixture());
  const doc = toSiteDoc(n, { historical_context: "Context note.", title_lo: "ຄອບຄົວ" }, "rec-1", []);
  assert(String(doc.body).startsWith("Photograph of a Lao American family, Minneapolis."));
  assert(String(doc.body).includes("Context from Lao in the Americas:\nContext note."));
  assertEquals(doc.year, 1985);
  assertEquals(doc.adminAdded, true);
  assertEquals(doc.source, "https://collections.example.edu/item/42");
  assertEquals(doc.archive, "Example University Library");
  assertEquals(doc.region, "United States");
  assertEquals(doc.photoId, undefined); // objects are never copied
});

Deno.test("publish refuses records without a usable year", () => {
  assertThrows(() => toSiteDoc(norm(fixture({}, { date: [] })), {}, "r", []), PublishError);
  assertEquals(toSiteDoc(norm(fixture({}, { date: [] })), { display_year: 1987 }, "r", []).year, 1987);
});

Deno.test("rights statements map to the site's rights labels", () => {
  assertEquals(siteRightsFor(norm(fixture({ rights: "http://rightsstatements.org/vocab/NoC-US/1.0/" }))), "Public domain");
  assertEquals(siteRightsFor(norm(fixture({ rights: "https://creativecommons.org/licenses/by/4.0/" }))), "Creative Commons; see the source");
  assertEquals(siteRightsFor(norm(fixture({ rights: undefined }))), "Rights unknown");
});

Deno.test("CSV export neutralises formulas and quotes", () => {
  assertEquals(csvCell("=HYPERLINK(1)"), "\"'=HYPERLINK(1)\"");
  assertEquals(csvCell('a "b", c'), '"a ""b"", c"');
  const n = norm(fixture());
  const csv = toCsv([{ id: "1", status: "needs_review", relevance: "likely", is_dry_run: true, source_id: "dpla", source_record_id: "x", source_state: "present", rights_status: "unreviewed", published_path: null, first_harvested_at: "t", last_harvested_at: "t", normalized: n, sensitivity_flags: [] }]);
  assert(csv.includes("Example University Library"));
});

Deno.test("stable stringify ignores key order (change detection)", () => {
  assertEquals(stableStringify({ b: 1, a: [2, { d: 1, c: 2 }] }), stableStringify({ a: [2, { c: 2, d: 1 }], b: 1 }));
});

Deno.test("collections: proposals follow the site's collections", () => {
  assertEquals(proposeCollection(norm(fixture())).slug, "pimai");
  assertEquals(proposeCollection(norm(fixture({}, { title: "Lao family", description: "", subject: [], spatial: [{ name: "Toronto (Ont.)", country: "Canada" }] }))).slug, "canada");
  assertEquals(proposeCollection(norm(fixture({}, { title: "Interview", description: "", subject: [], type: "sound", spatial: [] }))).slug, "radio");
  assertEquals(proposeCollection(norm(fixture({}, { title: "Lao refugee families arrive", description: "", subject: [], date: [{ begin: "1979" }], spatial: [{ name: "Elgin", state: "Illinois", country: "United States" }] }))).slug, "arrival");
  assertEquals(proposeCollection(norm(fixture({}, { title: "Oral History of a Lao elder", description: "", subject: [], type: "moving image", spatial: [] }))).slug, "radio");
  assertEquals(proposeCollection(norm(fixture({}, { title: "Ideology in the Royal Lao Government era: a thematic study, part 2", description: "", subject: [], type: "text", spatial: [] }))).slug, "books");
  assertEquals(proposeCollection(norm(fixture({}, { title: "Talismans", description: "", subject: [], spatial: [] , type: "image"}))).slug, "archives");
});

// Relevance screening for the ethnic Lao diaspora scope.
//
// This never decides on its own: it sorts records into "likely", "uncertain" and
// "unlikely" with plain-language reasons, and every record still goes to an editor.
// A record that is only about Laos (war, geography, government) is NOT treated as
// diaspora material.

import type { NormalizedRecord } from "./types.ts";

export interface Relevance {
  level: "likely" | "uncertain" | "unlikely";
  score: number;
  reasons: string[];
}

const LAO_SCRIPT = /[\u0E80-\u0EFF]/;
const LAO_WORD = /\b(lao|laos|laotian|laotians|laotien|laotiens|laotienne|laotion)\b/i;

const DIASPORA: [RegExp, number, string][] = [
  [/\b(lao|laotian)[- ]americans?\b/i, 6, "Mentions Lao Americans"],
  [/\b(lao|laotian)[- ]canadians?\b/i, 6, "Mentions Lao Canadians"],
  [/\b(lao|laotian)s? refugees?\b|\brefugees?,? (from )?(lao|laos|laotian)\b|\brefugees?\s*--\s*laos\b/i, 5, "Refers to refugees from Laos"],
  [/\b(r[ée]fugi[ée]s? laotiens?|laotiens? r[ée]fugi[ée]s?)\b/i, 5, "Refers to Lao refugees (French)"],
  [/\blaotians\b(?!.*\bin laos\b)/i, 2, "Uses the term \"Laotians\" for the people"],
  [/\b(lao|laotian) (community|communities|association|families|family|students|youth|veterans|women|elders|immigrants?)\b/i, 4, "Describes Lao community life"],
  [/\b(wat lao|lao (buddhist )?temple|lao new year|pi ?mai|boun|baci|sou ?khuan|soukhouan)\b/i, 4, "Lao cultural or religious life"],
  [/\b(resettle(d|ment)?|sponsor(ed|ship)?|immigra(tion|nts?)|diaspora|naturaliz)/i, 2, "Resettlement or migration context"],
];

const RESETTLEMENT_PLACES = /\b(united states|minnesota|california|texas|washington|wisconsin|illinois|iowa|kansas|tennessee|georgia|north carolina|oregon|rhode island|massachusetts|new york|pennsylvania|virginia|michigan|ohio|colorado|nebraska|missouri|florida|louisiana|canada|ontario|quebec|qu[ée]bec|alberta|british columbia|manitoba|argentina|brazil|french guiana|guyane)\b/i;

const NOT_LAO_PEOPLE: [RegExp, number, string][] = [
  [/\blao[- ]?(tzu|tse|zi)\b|\blaozi\b|\blao she\b|\blao[- ]?tsze\b/i, -8, "\"Lao\" here is a Chinese name (e.g. Lao Tzu, Lao She), not the Lao people"],
];

const OTHER_COMMUNITIES = /\b(hmong|iu ?mien|mien|khmu|kmhmu|tai dam|black tai|lue)\b/i;
const LAO_PEOPLE = /\b(lao|laotian)[- ](american|canadian|people|refugee|community|famil)|\blaotians\b|ethnic lao/i;
const WAR_ONLY = /\b(vietnam war|indochina war|indochinese war|secret war|air america|bombing|ho chi minh trail|pathet lao|cia|army|armed forces|soldiers?|troops|military|royal lao government|neo lao hak xat|usaid)\b/i;

export function textOf(n: NormalizedRecord): string {
  return [
    n.title, ...n.alt_titles, ...n.descriptions, ...n.subjects,
    ...n.spatial.map((s) => [s.name, s.country, s.state, s.city].filter(Boolean).join(" ")),
    ...n.holding_collections.map((c) => c.title ?? ""), ...n.creators,
  ].filter(Boolean).join(" \n ");
}

export function assessRelevance(n: NormalizedRecord, tier: "core" | "context" = "core"): Relevance {
  const t = textOf(n);
  const reasons: string[] = [];
  let score = 0;
  let diaspora = false;

  if (LAO_SCRIPT.test(t)) { score += 3; reasons.push("Contains Lao script"); }
  const mentionsLao = LAO_WORD.test(t) || LAO_SCRIPT.test(t);
  if (mentionsLao) score += 1; else reasons.push("Doesn't mention Lao, Laos or Laotian in its metadata");

  for (const [rx, w, why] of DIASPORA) {
    if (rx.test(t)) { score += w; reasons.push(why); if (w >= 4) diaspora = true; }
  }
  const spatialText = n.spatial.map((s) => [s.name, s.country, s.state].join(" ")).join(" ");
  // Only the record's own place fields count; subjects like "Military assistance,
  // American--Laos" are about U.S. policy in Laos, not about people in the Americas.
  if (mentionsLao && RESETTLEMENT_PLACES.test(spatialText)) {
    score += 2; reasons.push("Place is in the Americas");
  }
  for (const [rx, w, why] of NOT_LAO_PEOPLE) if (rx.test(t)) { score += w; reasons.push(why); }

  if (OTHER_COMMUNITIES.test(t) && !LAO_PEOPLE.test(t)) {
    score -= 2;
    reasons.push("Centers another community from Laos (e.g. Hmong, Iu Mien, Khmu); the archive covers ethnic Lao");
  }
  if (WAR_ONLY.test(t) && !diaspora) reasons.push("About the war in Laos, not the diaspora: needs a judgment call");
  if (tier === "context" && !diaspora) reasons.push("Found by a broad context search");

  if (mentionsLao && !diaspora && !reasons.some((r) => /Americas|Resettlement|Laotians/.test(r))) {
    reasons.push("About Laos or Lao culture, with nothing tying it to Lao people in the Americas");
  }

  let level: Relevance["level"];
  if (score >= 6 && diaspora) level = "likely";
  else if (score >= 2) level = "uncertain";
  else level = "unlikely";
  if (tier === "context" && level === "likely" && !diaspora) level = "uncertain";
  return { level, score, reasons };
}

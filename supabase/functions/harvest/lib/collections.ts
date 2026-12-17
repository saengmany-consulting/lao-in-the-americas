// Proposes one of the site's thematic collections (the COLS list in index.html)
// for a harvested record. A proposal only: editors confirm it when they review.

import type { NormalizedRecord } from "./types.ts";
import { textOf } from "./relevance.ts";

export interface CollectionProposal { slug: string; title: string; reason: string }

export const SITE_COLLECTIONS: Record<string, string> = {
  arrival: "Arrival, 1975–1980", states: "Lao across the 50 states", minnesota: "Lao Minnesota",
  pimai: "Pi Mai: early Lao New Year", achievements: "Achievements", justice: "Justice and hate crimes",
  deportation: "Deported to Laos, 2000–today", arts: "Arts & events", radio: "Radio & podcasts",
  films: "Documentaries", authors: "Books by Lao authors", books: "Books & scholarship",
  southamerica: "Lao South America", canada: "Lao Canada", family: "Family journeys",
  restaurants: "Lao restaurants today", markets: "Lao markets & groceries", archives: "From the archives",
};

const P = (slug: string, reason: string): CollectionProposal => ({ slug, title: SITE_COLLECTIONS[slug], reason });

export function proposeCollection(n: NormalizedRecord): CollectionProposal {
  const t = textOf(n).toLowerCase();
  const place = n.spatial.map((s) => [s.name, s.state, s.country].filter(Boolean).join(" ")).join(" ").toLowerCase();
  const types = n.types.join(" ").toLowerCase();
  const year = n.date.begin_year;

  if (/\bdeport(ed|ation|ee)?s?\b|removal proceedings|immigration detention/.test(t) && (year === null || year >= 2000)) return P("deportation", "Mentions deportation or immigration detention");
  if (/hate crime|vandali[sz]|\battack(ed|s)?\b|murder|discriminat|racis/.test(t)) return P("justice", "Mentions attacks, hate crimes or discrimination");
  if (/\bnew year\b|pi ?mai|boun pi mai|songkran/.test(t)) return P("pimai", "Lao New Year");
  if (/argentin|brazil|french guiana|guyane|posadas|rosario/.test(place + " " + t)) return P("southamerica", "Place is in South America");
  if (/canada|ontario|qu[ée]bec|montr[ée]al|toronto|alberta|british columbia|manitoba/.test(place)) return P("canada", "Place is in Canada");
  if (/oral histor|\binterview/.test(t)) return P("radio", "Recorded oral history or interview");
  if (/sound|audio/.test(types) || /\bradio\b|podcast|broadcast/.test(t)) return P("radio", "Audio or radio material");
  if (/moving image|film|video/.test(types) || /\bdocumentary\b/.test(t)) return P("films", "Film or video");
  if (/minnesota|\bminn\.|\bmn\b/.test(place)) return P("minnesota", "Place is in Minnesota");
  if (year !== null && year >= 1975 && year <= 1980 && /refugee|camp|arriv|resettl|sponsor/.test(t)) return P("arrival", "Refugee arrival, 1975–1980");
  if (/oral histor|family|families|memoir/.test(t) && /refugee|resettl|immigra|journey|escape/.test(t)) return P("family", "Family or personal journey");
  if (/\b(lao|laotian)[- ]american (authors?|poets?|writers?)|\bpoetry\b|\bpoems?\b|\bnovel\b|\bmemoir\b|children's book/.test(t)) return P("authors", "Writing by Lao authors");
  if (/\bweav|khaen|\bmusic|\bdanc|\barts?\b|\bartists?\b|\bexhibit|\bperform|\bfestival|\btheat(er|re)\b|boat race/.test(t)) return P("arts", "Arts, music or events");
  if (/restaurant|cuisine|\bfood\b/.test(t)) return P("restaurants", "Food and restaurants");
  if (/text/.test(types) && /\b(book|thesis|dissertation|report|handbook|study|survey|journal|press)\b/.test(t)) return P("books", "Book, report or study");
  if (/united states|\b(california|texas|wisconsin|illinois|iowa|tennessee|kansas|connecticut|michigan|massachusetts|washington|oregon|georgia|colorado|virginia|new york)\b/.test(place)) return P("states", "Place is in the United States");
  return P("archives", "Archival record with no closer fit");
}

// Flags records that need extra care before publishing. Flags never hide or
// delete anything; they route the record to the Rights review tab.

import type { NormalizedRecord } from "./types.ts";
import { textOf } from "./relevance.ts";

export interface Flag { code: string; label: string }

const RULES: [string, string, RegExp][] = [
  ["refugee_personal", "May identify individual refugees (case files, registration or ID photos)",
    /\b(case file|alien (registration|file)|a-file|registration (card|photo)|identification (card|photo)|id (card|photo)|intake|processing cent(er|re)|refugee (card|number|registration)|manifest|passenger list|sponsorship (form|file))\b/i],
  ["personal_records", "Personal, medical or legal records",
    /\b(medical|x-?ray|tuberculosis|health (screening|record)|immuni[sz]ation|birth certificate|death certificate|passport|visa|naturali[sz]ation|social security|court|arrest|police|prison|detention|deport(ation|ed)?)\b/i],
  ["minors", "May show or name children",
    /\b(child|children|kids?|infant|baby|babies|orphans?|minors?|students?|schoolchildren|youth|teen(ager)?s?|boys?|girls?)\b/i],
  ["death_trauma", "Death, violence or trauma",
    /\b(death|dead|deceased|died|killed|funeral|burial|massacre|casualt(y|ies)|wounded|injured|torture|re-?education camp|seminar camp|bomb(ing|ed)?|unexploded|uxo)\b/i],
  ["sacred_cultural", "Sacred or ceremonial material: check community expectations",
    /\b(baci|sou ?khuan|soukhouan|khuan|ordination|monks?|sangha|ritual|ceremon(y|ies)|spirit|shaman|altar|relics?|funeral rites|sacred)\b/i],
  ["identifiable_people", "Photographs or recordings of identifiable people",
    /\b(portrait|family photo|snapshot|interview|oral history|testimony|home movie|wedding)\b/i],
];

export function assessSensitivity(n: NormalizedRecord): Flag[] {
  const t = textOf(n);
  const flags: Flag[] = [];
  for (const [code, label, rx] of RULES) if (rx.test(t)) flags.push({ code, label });
  const visual = n.types.some((x) => /image|moving|sound|physical/i.test(x));
  if (visual && /\brefugees?\b/i.test(t) && !flags.some((f) => f.code === "identifiable_people")) {
    flags.push({ code: "identifiable_people", label: "Photographs or recordings of identifiable people" });
  }
  if (!n.rights.statement_uri && n.rights.statements.length === 0) {
    flags.push({ code: "rights_unknown", label: "No rights statement supplied by the source" });
  }
  return flags;
}

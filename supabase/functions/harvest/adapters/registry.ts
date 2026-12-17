// Source adapter registry. Each institution gets its own source row with its own
// adapter and config, so no single metadata standard is assumed.
//
// Implemented: dpla
// Planned (same Adapter interface; see docs/harvesting.md): oai_pmh, rest, iiif, file, manual

import type { Adapter, SourceRow } from "../lib/types.ts";
import { dplaAdapter } from "./dpla.ts";

export const ADAPTERS: Record<string, { label: string; implemented: boolean }> = {
  dpla: { label: "DPLA REST API", implemented: true },
  oai_pmh: { label: "OAI-PMH repository", implemented: false },
  rest: { label: "Institutional REST API", implemented: false },
  iiif: { label: "IIIF manifests", implemented: false },
  file: { label: "CSV, JSON or XML import", implemented: false },
  manual: { label: "Manual archival record", implemented: false },
};

export function getAdapter(source: SourceRow, env: (k: string) => string | undefined, fetchImpl?: typeof fetch): Adapter {
  switch (source.adapter) {
    case "dpla":
      return dplaAdapter(source, env(String(source.config.api_key_secret ?? "DPLA_API_KEY")) ?? "", fetchImpl);
    default:
      throw new Error(`The "${ADAPTERS[source.adapter]?.label ?? source.adapter}" adapter is not built yet. Only DPLA is available in this release.`);
  }
}

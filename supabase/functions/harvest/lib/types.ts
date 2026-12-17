// Shared types for the Harvesting Center.

/** Common normalized record, informed by Dublin Core and the DPLA Metadata
 *  Application Profile. Every field is either copied from the source or
 *  null/empty: nothing is inferred or invented. */
export interface NormalizedRecord {
  schema: "laoarchive-harvest/1";
  title: string | null;
  alt_titles: string[];
  descriptions: string[];
  creators: string[];
  contributors: string[];
  publishers: string[];
  date: {
    display: string[];          // dates exactly as the source wrote them
    begin: string | null;       // as supplied (e.g. "1979", "1979-05-01")
    end: string | null;
    begin_year: number | null;  // parsed from begin/end only when they start with 4 digits
    end_year: number | null;
  };
  languages: { name: string | null; code: string | null }[];
  subjects: string[];
  spatial: { name: string | null; country: string | null; state: string | null; county: string | null; city: string | null; coordinates: string | null }[];
  types: string[];          // resource type (DCMI Type as supplied)
  formats: string[];        // digital/physical format as supplied
  extents: string[];
  identifiers: string[];    // institutional identifiers
  contributing_institution: string | null; // dataProvider: the institution holding the item
  holding_collections: { title: string | null; id: string | null }[];
  intermediate_provider: string | null;
  aggregator: { name: string | null; uri: string | null }; // provider (DPLA hub / service hub)
  aggregating_service: string | null;       // e.g. "Digital Public Library of America"
  record_url: string | null;                // isShownAt: the item at the holding institution
  object_url: string | null;                // direct digital object (hasView), when supplied
  thumbnail_url: string | null;             // preview image link; never downloaded
  aggregator_url: string | null;            // e.g. https://dp.la/item/<id>
  rights: {
    statement_uri: string | null;           // edm:rights (RightsStatements.org / Creative Commons URI)
    statements: string[];                   // free-text rights from the institution
    category?: string | null;               // aggregator's rights category, when supplied
  };
  metadata_license: string | null;          // licence of the METADATA, from the source registry
  source_record_id: string;
  source_modified: string | null;           // as supplied by the source
}

export interface HarvestedItem {
  sourceRecordId: string;
  raw: unknown;            // parsed JSON exactly as received
  rawText?: string;        // verbatim payload for non-JSON sources
  rawFormat: "json" | "xml" | "csv";
  modifiedAt: string | null;
}

export interface PageResult {
  items: HarvestedItem[];
  total: number | null;
  hasMore: boolean;
  nextPage: number;
}

export type FetchOneResult =
  | { state: "present"; item: HarvestedItem }
  | { state: "withdrawn" }
  | { state: "unreachable"; error: string };

export interface QueryRow {
  id: string;
  label: string;
  q: string;
  language: string;
  filters: Record<string, string>;
  tier: "core" | "context";
}

export interface SourceRow {
  id: string;
  name: string;
  adapter: string;
  config: Record<string, unknown>;
  metadata_license: string | null;
  rate_limit_per_min: number;
}

export interface Adapter {
  /** Retrieve one page of results for a query. */
  fetchPage(query: QueryRow, page: number, pageSize: number): Promise<PageResult>;
  /** Re-check one record directly, to tell withdrawn records from outages. */
  fetchOne(sourceRecordId: string): Promise<FetchOneResult>;
  /** Map the raw record into the common schema. */
  normalize(item: HarvestedItem, source: SourceRow): NormalizedRecord;
}

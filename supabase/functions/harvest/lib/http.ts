// Polite HTTP: per-source rate limiting, retries with backoff, timeouts.

export class RateLimiter {
  private next = 0;
  constructor(private perMinute: number) {}
  async wait(): Promise<void> {
    const gap = 60_000 / Math.max(1, this.perMinute);
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + gap;
    if (at > now) await sleep(at - now);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export interface FetchOpts {
  limiter?: RateLimiter;
  retries?: number;
  timeoutMs?: number;
  method?: string;
  headers?: Record<string, string>;
  /** statuses returned to the caller instead of retried/thrown (e.g. 404) */
  passStatuses?: number[];
  fetchImpl?: typeof fetch;
}

/** fetch with timeout, rate limit and exponential backoff on 429/5xx/network errors. */
export async function politeFetch(url: string, o: FetchOpts = {}): Promise<Response> {
  const retries = o.retries ?? 4;
  const f = o.fetchImpl ?? fetch;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (o.limiter) await o.limiter.wait();
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), o.timeoutMs ?? 30_000);
    try {
      const res = await f(url, {
        method: o.method ?? "GET",
        headers: { "User-Agent": "LaoArchive-Harvester/1.0 (+https://laoarchive.org)", ...(o.headers ?? {}) },
        signal: ctl.signal,
        redirect: "follow",
      });
      clearTimeout(t);
      if (res.ok || (o.passStatuses ?? []).includes(res.status)) return res;
      if (res.status === 429 || res.status >= 500) {
        const ra = Number(res.headers.get("retry-after"));
        lastErr = new HttpError(res.status, `HTTP ${res.status}`);
        await res.body?.cancel();
        if (attempt < retries) { await sleep(isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : backoff(attempt)); continue; }
        throw lastErr;
      }
      const body = (await res.text()).slice(0, 300);
      throw new HttpError(res.status, `HTTP ${res.status}: ${body}`);
    } catch (e) {
      clearTimeout(t);
      if (e instanceof HttpError && !(e.status === 429 || e.status >= 500)) throw e;
      lastErr = e;
      if (attempt < retries) { await sleep(backoff(attempt)); continue; }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

const backoff = (n: number) => Math.min(30_000, 1000 * 2 ** n) + Math.floor(Math.random() * 400);

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Stable JSON (sorted keys) so the hash only changes when content changes. */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(stableStringify).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).sort().map((k) => JSON.stringify(k) + ":" + stableStringify(o[k])).join(",") + "}";
}

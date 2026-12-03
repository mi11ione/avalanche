import type { WebPage, WebResult } from "../shared/protocol";

export interface WebSource {
  search(query: string, limit: number, sessionId?: string): Promise<WebResult[]>;
  fetchPage(url: string, sessionId?: string): Promise<WebPage>;
}

export class WebError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}

export const KEENABLE_BASE = "https://api.keenable.ai/v1";
export const FETCH_CACHE_CHARS = 50_000;
const SEARCH_CACHE_MS = 10 * 60_000;
const FETCH_CACHE_MS = 10 * 60_000;
const FETCH_STALE_MS = 30 * 60_000;
const FETCH_MAX_AGE_HOURS = 1;
const WARM_EVERY_MS = 8 * 60_000;
const WARM_IDLE_MS = 30 * 60_000;
const WARM_MAX_URLS = 20;
const SNIPPET_CHARS = 400;
const REQUEST_TIMEOUT_MS = 25_000;

export function urlKey(raw: string): string {
  try {
    const u = new URL(raw.trim());
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    let path = u.pathname;
    if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
    return `${host}${path}${u.search}`;
  } catch {
    return raw.trim().toLowerCase();
  }
}

interface KeenableSearchResponse {
  results?: { title?: string; url?: string; snippet?: string }[];
}

interface KeenablePage {
  url: string;
  title?: string;
  content?: string;
  error?: { status?: number; code?: string; message?: string };
}

function clock(): string {
  const d = new Date();
  return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}

export interface KeenableOptions {
  apiKey: string;
  mode?: "pro" | "realtime";
  log?: (s: string) => void;
  warm?: { everyMs?: number; idleMs?: number; maxUrls?: number } | false;
}

export function createKeenable(opts: KeenableOptions): WebSource {
  const searchCache = new Map<string, { at: number; value: Promise<WebResult[]> }>();
  const fetchCache = new Map<string, { at: number; value: Promise<WebPage> }>();
  const log = opts.log ?? ((line: string) => console.log(`${clock()} ${line}`));
  const hot = new Map<string, { url: string; usedAt: number }>();
  const warm = opts.warm || {};
  const warmEveryMs = opts.warm === false ? 0 : (warm.everyMs ?? WARM_EVERY_MS);
  const warmIdleMs = warm.idleMs ?? WARM_IDLE_MS;
  const warmMax = warm.maxUrls ?? WARM_MAX_URLS;

  async function post(path: string, body: unknown, sessionId?: string): Promise<unknown> {
    if (!opts.apiKey) throw new WebError("KEENABLE_API_KEY is not set", 503, "no_api_key");
    const headers: Record<string, string> = { "X-API-Key": opts.apiKey, "Content-Type": "application/json" };
    if (sessionId) headers["X-Keenable-Session-Id"] = sessionId.slice(0, 128);
    const res = await fetch(`${KEENABLE_BASE}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (!res.ok) {
      const err = (json ?? {}) as { code?: string; message?: string; error?: string };
      throw new WebError(`keenable ${path} ${res.status}: ${err.message ?? err.error ?? text.slice(0, 200)}`, res.status, err.code ?? "upstream");
    }
    return json;
  }

  async function doSearch(query: string, limit: number, sessionId?: string): Promise<WebResult[]> {
    const body: Record<string, unknown> = { query, max_results: limit, snippet_max_length: SNIPPET_CHARS };
    if (opts.mode) body.mode = opts.mode;
    const json = (await post("/search", body, sessionId)) as KeenableSearchResponse;
    return (json.results ?? [])
      .filter((r) => typeof r.url === "string" && r.url.length > 0)
      .map((r) => ({ title: r.title ?? r.url ?? "", url: r.url as string, snippet: r.snippet ?? "" }));
  }

  async function doFetch(url: string, sessionId?: string): Promise<WebPage> {
    const body = { urls: [url], content: { max_chars: FETCH_CACHE_CHARS }, retrieval: { max_age_hours: FETCH_MAX_AGE_HOURS } };
    const json = (await post("/fetch", body, sessionId)) as {
      results?: KeenablePage[];
    };
    const page = json.results?.[0];
    if (!page) throw new WebError("keenable fetch returned no result", 502, "empty");
    if (page.error) {
      throw new WebError(
        `could not read ${url}: ${page.error.code ?? "error"} ${page.error.message ?? ""}`.trim(),
        page.error.status ?? 502,
        page.error.code ?? "target_error",
      );
    }
    return { url: page.url || url, title: page.title ?? "", text: page.content ?? "" };
  }

  function touch(key: string, url: string) {
    hot.delete(key);
    hot.set(key, { url, usedAt: Date.now() });
    while (hot.size > warmMax) hot.delete(hot.keys().next().value!);
  }

  const refreshing = new Set<string>();

  async function refresh(key: string, url: string) {
    const started = Date.now();
    try {
      const page = await doFetch(url);
      const value = Promise.resolve(page);
      fetchCache.set(key, { at: Date.now(), value });
      const finalKey = urlKey(page.url);
      if (finalKey !== key) fetchCache.set(finalKey, { at: Date.now(), value });
      log(`keenable refresh ${key.slice(0, 80)} -> ${page.text.length} chars in ${Date.now() - started}ms`);
    } catch (e) {
      log(`keenable refresh ${key.slice(0, 80)} failed after ${Date.now() - started}ms: ${(e as Error).message}`);
    }
  }

  if (warmEveryMs > 0) {
    const timer = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of hot) {
        if (now - entry.usedAt > warmIdleMs) {
          hot.delete(key);
          log(`keenable refresh ${key.slice(0, 80)} dropped: unused for ${Math.round((now - entry.usedAt) / 1000)}s`);
          continue;
        }
        const cached = fetchCache.get(key);
        if (cached && now - cached.at < warmEveryMs / 2) continue;
        void refresh(key, entry.url);
      }
    }, warmEveryMs);
    (timer as { unref?: () => void }).unref?.();
  }

  return {
    search(query, limit, sessionId) {
      const key = `${limit}|${query.trim().toLowerCase()}`;
      const hit = searchCache.get(key);
      if (hit && Date.now() - hit.at < SEARCH_CACHE_MS) return hit.value;
      const value = doSearch(query, limit, sessionId);
      if (hit && Date.now() - hit.at < FETCH_STALE_MS) {
        value.then(
          (results) => searchCache.set(key, { at: Date.now(), value: Promise.resolve(results) }),
          (e: Error) => log(`keenable search "${query.slice(0, 60)}" could not be refreshed, keeping the earlier results: ${e.message}`),
        );
        return hit.value;
      }
      searchCache.set(key, { at: Date.now(), value });
      value.catch(() => searchCache.delete(key));
      return value;
    },
    fetchPage(url, sessionId) {
      const key = urlKey(url);
      touch(key, url);
      const hit = fetchCache.get(key);
      if (hit && Date.now() - hit.at < FETCH_CACHE_MS) return hit.value;
      if (hit && Date.now() - hit.at < FETCH_STALE_MS) {
        if (!refreshing.has(key)) {
          refreshing.add(key);
          log(`keenable serving the ${Math.round((Date.now() - hit.at) / 1000)}s old copy of ${key.slice(0, 80)} while it is fetched again`);
          void refresh(key, url).finally(() => refreshing.delete(key));
        }
        return hit.value;
      }
      const value = doFetch(url, sessionId);
      fetchCache.set(key, { at: Date.now(), value });
      value.then(
        (page) => {
          const finalKey = urlKey(page.url);
          if (finalKey !== key && !fetchCache.has(finalKey)) fetchCache.set(finalKey, { at: Date.now(), value });
        },
        () => fetchCache.delete(key),
      );
      return value;
    },
  };
}
